// Wires the console (T2) into fushid: the event hub over the registry, registry-backed idempotency, the
// kill switch, `daemon.status` reporting, the method handlers, the chats the `fushi` command names (T15)
// and the unix socket. On a limited start the
// console is all that runs; `secrets.set` stores the secret, answers, then calls `secretsChanged()`.

import type { Chat, DaemonStatus } from "../../protocol/v1.ts";
import type { AuditLog } from "../core/audit/index.ts";
import type { Paths } from "../core/config/load.ts";
import type { Acl } from "../core/config/schema.ts";
import { KillSwitch, type StopHooks } from "../core/killswitch/index.ts";
import { buildHandlers, type ChatDirectory, type ConsoleServices } from "../core/protocol/handlers.ts";
import { EventHub, type Subscriber } from "../core/protocol/hub.ts";
import { IdempotencyStore, RegistryIdempotency } from "../core/protocol/server.ts";
import { SocketServer } from "../core/protocol/socket.ts";
import { type Db, getGroup } from "../core/registry/index.ts";
import { writeSecret } from "../core/secrets/file.ts";
import type { Daemon, LifecycleView } from "./lifecycle.ts";
import { daemonStatus, type PackReport, StatusReporter } from "./status.ts";

/**
 * How the console reaches the lifecycle it is started by: the Daemon itself, created after the console;
 * or (fushid) the lifecycle's status provider, created before both, and what to tell once `secrets.set`
 * stored a secret.
 */
export type ConsoleLifecycle =
  | { daemon: () => Pick<Daemon, "snapshot" | "secretsChanged"> }
  | { lifecycle: Pick<LifecycleView, "snapshot">; secretsChanged: () => Promise<void> };

export type ConsoleWiring = ConsoleOptions & ConsoleLifecycle;

export interface ConsoleOptions {
  paths: Pick<Paths, "persona" | "secretsDir" | "secretsFile" | "socketFile">;
  db: Db;
  serverVersion: string;
  /** The event hub, when its services are built before the console; created here otherwise. */
  hub?: EventHub;
  audit?: AuditLog;
  /** T7, T9, T10, T13 provide the stop's effects; none yet. */
  stopHooks?: StopHooks;
  /** Ports of later tasks (sessions, jobs, logins, approvals, memory, chats). */
  ports?: Pick<ConsoleServices, "sessions" | "jobs" | "logins" | "approvals" | "memory" | "chats">;
  /** T14's loaded and refused packs, reported in `daemon.status`. */
  packs?: () => PackReport;
  /** Safeguards §4: the owner's taint overrides (`sessions.taint`), reported in `daemon.status`. */
  taint?: () => DaemonStatus["taint"];
  /**
   * Services that need the event hub (T7's session manager and approvals): built once the hub exists,
   * before the kill switch and the handlers; their stop hooks and ports join the static ones.
   */
  services?: (hub: EventHub) => {
    stopHooks?: StopHooks;
    ports?: Pick<ConsoleServices, "sessions" | "jobs" | "logins" | "approvals" | "memory" | "chats">;
  };
  startedAt?: Date;
  now?: () => Date;
  log?: (message: string) => void;
  /** T16: the checkout's commit, reported in `daemon.status`. */
  commit?: string;
  /** Upgrades: the release, whether on trial, the open upgrade (`daemon.status`), and `releases.fetch`. */
  version?: string;
  trial?: () => boolean;
  upgrade?: () => DaemonStatus["upgrade"];
  releaseCheck?: () => DaemonStatus["releaseCheck"];
  releases?: ConsoleServices["releases"];
  /** Safeguards §5: `daemon.status`'s `research`. */
  research?: () => DaemonStatus["research"];
  /** config.yaml keys still under an old name, for `daemon.status`. */
  configRenamed?: () => DaemonStatus["configRenamed"];
  /** T16, for tests: `daemon.status`'s `supervisor` (fushid reads `XPC_SERVICE_NAME`) and `pid`. */
  supervisor?: "launchd" | "manual";
  pid?: number;
  /** T16: `daemon.shutdown` and `daemon.env`; while shutting down only `daemon.status` answers. */
  shutdown?: ConsoleServices["shutdown"];
  env?: ConsoleServices["env"];
  /** `daemon.hostCheck` (`fushi doctor`), and the last check of pack tools' hosts for `daemon.status`. */
  hostCheck?: ConsoleServices["hostCheck"];
  toolHosts?: () => DaemonStatus["toolHosts"];
  /** `daemon.programCheck` (`fushi doctor`), and the last check of the tools' programs for `daemon.status`. */
  programCheck?: ConsoleServices["programCheck"];
  programs?: () => DaemonStatus["programs"];
  /** Each loaded tool's health, for `daemon.status`. */
  toolHealth?: () => DaemonStatus["toolHealth"];
  /** Calls watched by their own log reader, for `daemon.status`. */
  toolCapture?: () => DaemonStatus["toolCapture"];
  /** Skills and packs: `daemon.skills`. */
  skills?: ConsoleServices["skills"];
  /** Skills management: `skills.available|show|enable|disable`. */
  skillsManage?: ConsoleServices["skillsManage"];
  /** T19: `stats.report`. */
  stats?: ConsoleServices["stats"];
  /** Repo clones: `repos.list`, `repos.fetch`. */
  repos?: ConsoleServices["repos"];
  /** T17: `evals.*`. */
  evals?: ConsoleServices["evals"];
  /** For tests: a shorter hello timeout, fewer connections. */
  helloTimeoutMs?: number;
  maxConnections?: number;
}

export interface Console {
  server: SocketServer;
  hub: EventHub;
  killSwitch: KillSwitch;
  reporter: StatusReporter;
  status: () => ReturnType<typeof daemonStatus>;
}

export function wireConsole(w: ConsoleWiring): Console {
  const hubOptions = w.now ? { now: w.now } : {};
  const hub = w.hub ?? new EventHub(w.db, hubOptions);
  const startedAt = w.startedAt ?? new Date();
  const lifecycle =
    "daemon" in w
      ? { snapshot: () => w.daemon().snapshot(), secretsChanged: () => w.daemon().secretsChanged() }
      : { snapshot: () => w.lifecycle.snapshot(), secretsChanged: () => w.secretsChanged() };
  const status = () =>
    daemonStatus({
      serverVersion: w.serverVersion,
      persona: w.paths.persona,
      startedAt,
      db: w.db,
      snapshot: lifecycle.snapshot,
      ...(w.packs ? { packs: w.packs } : {}),
      ...(w.taint ? { taint: w.taint } : {}),
      ...(w.research ? { research: w.research } : {}),
      ...(w.configRenamed ? { configRenamed: w.configRenamed } : {}),
      ...(w.toolHosts ? { toolHosts: w.toolHosts } : {}),
      ...(w.programs ? { programs: w.programs } : {}),
      ...(w.toolHealth ? { toolHealth: w.toolHealth } : {}),
      ...(w.toolCapture ? { toolCapture: w.toolCapture } : {}),
      ...(w.commit ? { commit: w.commit } : {}),
      ...(w.version ? { version: w.version } : {}),
      ...(w.trial ? { trial: w.trial } : {}),
      ...(w.upgrade ? { upgrade: w.upgrade } : {}),
      ...(w.releaseCheck ? { releaseCheck: w.releaseCheck } : {}),
      ...(w.supervisor ? { supervisor: w.supervisor } : {}),
      ...(w.pid ? { pid: w.pid } : {}),
      ...(w.shutdown ? { shuttingDown: () => w.shutdown?.active() ?? false } : {}),
    });
  const reporter = new StatusReporter(hub, status);
  const late = w.services?.(hub) ?? {};
  const stopHooks = late.stopHooks ?? w.stopHooks;
  const killSwitch = new KillSwitch({
    db: w.db,
    hub,
    status,
    ...(stopHooks ? { hooks: stopHooks } : {}),
    ...(w.audit ? { audit: w.audit } : {}),
    ...(w.now ? { now: w.now } : {}),
  });
  killSwitch.onChange(() => reporter.sync());
  const services: ConsoleServices = {
    db: w.db,
    killSwitch,
    status,
    secrets: {
      store: (name, value) => writeSecret(w.paths.secretsDir, w.paths.secretsFile, name, value),
      changed: lifecycle.secretsChanged,
    },
    ...(w.audit ? { audit: w.audit } : {}),
    ...(w.now ? { now: w.now } : {}),
    ...(w.log ? { log: w.log } : {}),
    ...(w.shutdown ? { shutdown: w.shutdown } : {}),
    ...(w.env ? { env: w.env } : {}),
    ...(w.hostCheck ? { hostCheck: w.hostCheck } : {}),
    ...(w.programCheck ? { programCheck: w.programCheck } : {}),
    ...(w.skills ? { skills: w.skills } : {}),
    ...(w.skillsManage ? { skillsManage: w.skillsManage } : {}),
    ...(w.stats ? { stats: w.stats } : {}),
    ...(w.repos ? { repos: w.repos } : {}),
    ...(w.evals ? { evals: w.evals } : {}),
    ...(w.releases ? { releases: w.releases } : {}),
    ...w.ports,
    ...late.ports,
  };
  const server = new SocketServer({
    path: w.paths.socketFile,
    connection: {
      serverVersion: w.serverVersion,
      handlers: buildHandlers(services),
      idempotency: new IdempotencyStore(
        new RegistryIdempotency(w.db),
        w.now ? () => w.now?.().getTime() ?? Date.now() : Date.now,
      ),
      hub,
      ...(w.helloTimeoutMs === undefined ? {} : { helloTimeoutMs: w.helloTimeoutMs }),
    },
    ...(w.maxConnections === undefined ? {} : { maxConnections: w.maxConnections }),
  });
  return { server, hub, killSwitch, reporter, status };
}

/**
 * `chats.list` (T15): the ACL's groups in its order, named from the `groups` registry rows (T18 records each
 * group's name as fushid last saw it), then the owner's DM once fushid knows it.
 */
export function chatDirectory(o: {
  acl: () => Pick<Acl, "chats">;
  db: Db;
  ownerDmChatId: () => string | undefined;
}): ChatDirectory {
  return {
    list: () => {
      const chats: Chat[] = o.acl().chats.map((c) => {
        const name = getGroup(o.db, c.id)?.name;
        return {
          chatId: c.id,
          ...(name ? { name } : {}),
          ...(c.handle === undefined ? {} : { handle: c.handle }),
          kind: c.kind,
          mode: c.mode,
        };
      });
      const dm = o.ownerDmChatId();
      if (dm !== undefined && !chats.some((c) => c.chatId === dm))
        chats.push({ chatId: dm, kind: "owner_dm", mode: "active" });
      return chats;
    },
  };
}

/** Tells the controls card (`ControlsCard.changed`, coalesced there) about every change it may show. */
export interface ControlsListener {
  changed(): void;
}

/**
 * Before `daemon.start()`, so the change at the end of the start isn't missed: the controls card hears
 * every lifecycle change (limited, running, adapter_disconnected), every kill-switch change and every
 * `session.updated` (a session started or stopped changes the count it shows). Returns the unsubscribe.
 * A kill-switch start's change edits nothing: the owner commands hold the card as the start commits and
 * post a fresh one after the started line (`ControlsCard.hold`, `repost`).
 */
export function reportControls(
  c: Pick<Console, "hub" | "killSwitch">,
  daemon: Pick<Daemon, "onChange">,
  card: ControlsListener,
): () => void {
  const offDaemon = daemon.onChange(() => card.changed());
  const offKill = c.killSwitch.onChange(() => card.changed());
  const sessions: Subscriber = {
    deliver: (m) => {
      if (m.event === "session.updated") card.changed();
    },
    wants: () => false,
  };
  c.hub.add(sessions);
  return () => {
    offDaemon();
    offKill();
    c.hub.remove(sessions);
  };
}

/** After `daemon.start()`: one `daemon.status` at start, then one per lifecycle change. */
export function reportLifecycle(c: Console, daemon: Daemon): void {
  c.reporter.started();
  daemon.onChange(() => c.reporter.changed());
}
