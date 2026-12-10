// `daemon.status` (T2): the protocol's view of the daemon, built from the lifecycle snapshot, the kill
// switch and registry counts; and the reporter that sends a `daemon.status` event at start and whenever
// the state or an adapter changes (not for count changes).
import type { DaemonState, DaemonStatus, ProgramCheck, ToolHostCheck } from "../../protocol/v1.ts";
import type { HostCheck } from "../core/network/reachability.ts";
import type { ProgramCheck as ProgramRecords } from "../core/packs/fingerprints.ts";
import type { EventHub } from "../core/protocol/hub.ts";
import {
  countAway,
  type Db,
  headSeq,
  killSwitchState,
  schemaFloor,
  schemaVersion,
} from "../core/registry/index.ts";
import type { DaemonSnapshot } from "./lifecycle.ts";

/** First match wins: shutting_down, stopped, limited, adapter_disconnected, running. */
export function protocolState(
  stopped: boolean,
  snap: Pick<DaemonSnapshot, "limited" | "adapters">,
): Exclude<DaemonState, "shutting_down">;
export function protocolState(
  stopped: boolean,
  snap: Pick<DaemonSnapshot, "limited" | "adapters">,
  shuttingDown: boolean,
): DaemonState;
export function protocolState(
  stopped: boolean,
  snap: Pick<DaemonSnapshot, "limited" | "adapters">,
  shuttingDown = false,
): DaemonState {
  if (shuttingDown) return "shutting_down";
  if (stopped) return "stopped";
  if (snap.limited) return "limited";
  return snap.adapters.every((a) => a.connected) ? "running" : "adapter_disconnected";
}

/** The packs loaded at start and those refused (T14), as `daemon.status` reports them. */
export interface PackReport {
  loaded: NonNullable<DaemonStatus["packs"]>;
  refused: NonNullable<DaemonStatus["packsRefused"]>;
}

export interface StatusSource {
  serverVersion: string;
  persona: string;
  startedAt: Date;
  db: Db;
  snapshot(): Pick<DaemonSnapshot, "limited" | "adapters">;
  /** T14's pack loader; without it `daemon.status` has no `packs` or `packsRefused`. */
  packs?: () => PackReport;
  /** Safeguards §4: the owner's taint overrides against the packs loaded now; undefined with none configured. */
  taint?: () => DaemonStatus["taint"];
  /** Safeguards §5: whether `research` is offered, and what's missing when it isn't. */
  research?: () => DaemonStatus["research"];
  /** config.yaml keys still under an old name (read at start). */
  configRenamed?: () => DaemonStatus["configRenamed"];
  /** The last check of pack tools' hosts (src/core/network/reachability.ts); undefined before the first. */
  toolHosts?: () => DaemonStatus["toolHosts"];
  /** The last check of the programs pack tools run (CLI version drift); undefined before the first. */
  programs?: () => DaemonStatus["programs"];
  /** Each loaded tool's health (src/core/packs/health.ts). */
  toolHealth?: () => DaemonStatus["toolHealth"];
  /** Calls watched by their own log reader, and those that ran without one. */
  toolCapture?: () => DaemonStatus["toolCapture"];
  /** T16: the checkout's commit, read once at start. */
  commit?: string;
  /** The release (`v0.3.0`) or `dev <commit>`, read once at start. */
  version?: string;
  /** True while this fushid runs on trial after an upgrade's switch. */
  trial?: () => boolean;
  /** The open upgrade, if any. */
  upgrade?: () => DaemonStatus["upgrade"];
  /** What the last scan of GitHub says about newer releases (kept by the upgrades; no request). */
  releaseCheck?: () => DaemonStatus["releaseCheck"];
  /** T16: true once a clean shutdown began. */
  shuttingDown?: () => boolean;
  /** Defaults: this process, and `supervisorOf(process.env)`. */
  pid?: number;
  supervisor?: "launchd" | "manual";
}

/** A check of pack tools' hosts as the protocol has it (`daemon.status`'s `toolHosts`, `daemon.hostCheck`). */
export function toolHostCheck(c: HostCheck): ToolHostCheck {
  return {
    checkedAt: c.checkedAt.toISOString(),
    hosts: c.hosts.map((h) => ({ host: h.host, reachable: h.reachable })),
    ...(c.tool !== undefined ? { tool: c.tool } : {}),
  };
}

/** A check of the tools' programs as the protocol has it (`daemon.status`'s `programs`, `daemon.programCheck`). */
export function programCheck(c: ProgramRecords): ProgramCheck {
  return {
    checkedAt: c.checkedAt.toISOString(),
    programs: c.programs.map((p) => ({
      ...p,
      tools: [...p.tools],
      ...(p.change ? { change: { ...p.change } } : {}),
      ...(p.expected ? { expected: p.expected.map((e) => ({ ...e })) } : {}),
    })),
  };
}

/** The LaunchAgent labels FUSHI installs start with this (src/cli/launchd.ts). */
export const LABEL_PREFIX = "fushi.fushid.";

/** launchd sets `XPC_SERVICE_NAME` to the job's label; anything else (a terminal) is a start by hand. */
export function supervisorOf(env: NodeJS.ProcessEnv): "launchd" | "manual" {
  return env.XPC_SERVICE_NAME?.startsWith(LABEL_PREFIX) ? "launchd" : "manual";
}

function schemaOf(db: Db): { schema?: number; floor?: number } {
  try {
    const floor = schemaFloor(db);
    return { schema: schemaVersion(db), ...(floor !== undefined ? { floor } : {}) };
  } catch {
    return {};
  }
}

export function daemonStatus(src: StatusSource): DaemonStatus {
  const ks = killSwitchState(src.db);
  const snap = src.snapshot();
  const sessions = src.db
    .prepare(
      "SELECT sum(status = 'active') AS active, sum(status = 'stopped') AS stopped FROM sessions WHERE status IN ('active', 'stopped')",
    )
    .get() as { active: number | null; stopped: number | null };
  const pending = src.db.prepare("SELECT count(*) AS n FROM approvals WHERE status = 'pending'").get() as {
    n: number;
  };
  const status: DaemonStatus = {
    serverVersion: src.serverVersion,
    ...(src.commit ? { commit: src.commit } : {}),
    ...(src.version ? { version: src.version } : {}),
    ...(src.trial ? { trial: src.trial() } : {}),
    ...schemaOf(src.db),
    ...(src.upgrade?.() ? { upgrade: src.upgrade() } : {}),
    ...(src.releaseCheck?.() ? { releaseCheck: src.releaseCheck() } : {}),
    pid: src.pid ?? process.pid,
    supervisor: src.supervisor ?? supervisorOf(process.env),
    persona: src.persona,
    startedAt: src.startedAt.toISOString(),
    state: protocolState(ks.stopped, snap, src.shuttingDown?.() ?? false),
    stopped: ks.stopped,
    limited: snap.limited,
    adapters: snap.adapters.map((a) => ({
      name: a.name,
      connected: a.connected,
      missingSecrets: [...a.missingSecrets],
      ...(a.error === undefined ? {} : { error: a.error }),
    })),
    sessions: { active: sessions.active ?? 0, stopped: sessions.stopped ?? 0 },
    approvalsPending: pending.n,
    arrivedWhileStopped: countAway(src.db),
    headSeq: headSeq(src.db),
  };
  if (ks.stopped) {
    if (ks.changedAt !== undefined) status.stoppedAt = ks.changedAt;
    if (ks.changedBy !== undefined) status.stoppedBy = ks.changedBy;
  }
  const research = src.research?.();
  if (research) status.research = { ...research };
  const hosts = src.toolHosts?.();
  if (hosts) status.toolHosts = { ...hosts, hosts: hosts.hosts.map((h) => ({ ...h })) };
  const programs = src.programs?.();
  if (programs) status.programs = programs;
  const health = src.toolHealth?.();
  if (health) status.toolHealth = health;
  const capture = src.toolCapture?.();
  if (capture) status.toolCapture = capture;
  const renamed = src.configRenamed?.() ?? [];
  if (renamed.length > 0) status.configRenamed = renamed.map((r) => ({ ...r }));
  const packs = src.packs?.();
  if (packs) {
    status.packs = packs.loaded.map((p) => ({ ...p }));
    status.packsRefused = packs.refused.map((p) => ({ ...p }));
  }
  const taint = src.taint?.();
  if (taint)
    status.taint = {
      active: taint.active.map((a) => ({ ...a })),
      problems: taint.problems.map((p) => ({ ...p })),
    };
  return status;
}

/** Sends `daemon.status` when the state or an adapter's connection, secrets or error changes. */
export class StatusReporter {
  readonly #hub: EventHub;
  readonly #status: () => DaemonStatus;
  #last: string | undefined;

  constructor(hub: EventHub, status: () => DaemonStatus) {
    this.#hub = hub;
    this.#status = status;
  }

  /** At start: always sends one (a new `startedAt`). */
  started(): void {
    this.#send(true);
  }

  /** After a lifecycle change: sends only if the reported state or adapters changed. */
  changed(): void {
    this.#send(false);
  }

  /** Someone else (the kill switch) already sent the current status: remember it without sending. */
  sync(): void {
    this.#last = this.#key(this.#status());
  }

  #key(status: DaemonStatus): string {
    return JSON.stringify([status.state, status.stopped, status.limited, status.adapters]);
  }

  #send(always: boolean): void {
    const status = this.#status();
    const key = this.#key(status);
    if (!always && key === this.#last) return;
    this.#last = key;
    this.#hub.publish("daemon.status", { status });
  }
}
