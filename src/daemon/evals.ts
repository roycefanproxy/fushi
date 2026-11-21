// T17 phase B wired into fushid (docs/m0/walkthroughs/evals.md Q1): an eval run executes inside fushid,
// started by `evals.run` over the console socket, each variant on its own temporary registry with no chat
// adapter (the Replay chat captures every send). This builds a run's parts from the live ones, at the run's
// start: the persona config, packs (tools, knowledge library, topic policy, skills), the repos, the live
// `style` entries, the runtime's login; and fresh model clients for the run from the same runtime module as
// fushid's (the sessions' runtime, the router's model on plain queries, the judge), closed when it ends. The kill switch
// stops a run; its sessions' costs are in its report and the live audit's `eval.run` row.
import { join } from "node:path";
import { replayChat } from "../adapters/replay/index.ts";
import type { AuditLog } from "../core/audit/index.ts";
import type { Paths } from "../core/config/load.ts";
import type { PersonaConfig, ResolvedRepo } from "../core/config/schema.ts";
import { EvalRuns, type EvalStore, type ReplayParts, styleHash } from "../core/evals/index.ts";
import type { Library } from "../core/knowledge/library.ts";
import type { ToolSpec } from "../core/manifests/schema.ts";
import type { EventHub } from "../core/protocol/hub.ts";
import { type Db, isStopped } from "../core/registry/index.ts";
import type { RuntimeModule } from "../core/runtime/module.ts";
import type { Secrets } from "../core/secrets/file.ts";
import type { PersonaMemory, SessionManagerOptions } from "../core/sessions/index.ts";
import { profileModel } from "../core/sessions/profiles.ts";
import type { TopicPolicy } from "../core/topics/policy.ts";

export interface EvalWiring {
  db: Db;
  hub: EventHub;
  audit: Pick<AuditLog, "write">;
  store: EvalStore;
  paths: Paths;
  persona: () => PersonaConfig;
  tools: () => readonly ToolSpec[];
  repos: () => readonly ResolvedRepo[];
  secrets: () => Secrets;
  /** The module map's runtime (as compose's). */
  runtime: RuntimeModule;
  /** The module map's adapter names and the names no session is passed (as compose's). */
  adapters: readonly string[];
  neverPassed: readonly RegExp[];
  memory: Pick<PersonaMemory, "facts">;
  library: () => Library;
  topicPolicy: TopicPolicy;
  packDirs: () => { bundled?: string; knowledge: readonly string[] };
  skills?: SessionManagerOptions["skills"];
  packs: () => Array<{ name: string; version: string; hash: string }>;
  lock: () => string | undefined;
  /** Folders a replay session may read files in: the pinned skill snapshots and the packs. */
  readRoots: () => readonly string[];
  commit?: string;
  log: (message: string) => void;
}

/** The median live turn cost over the last 30 days (`session.turn` rows), or undefined with none. */
export function medianTurnCost(db: Db, now = new Date()): number | undefined {
  const from = new Date(now.getTime() - 30 * 24 * 3600_000).toISOString();
  const rows = db
    .prepare(
      "SELECT refs FROM audit WHERE kind = 'session.turn' AND at >= ? ORDER BY audit_id DESC LIMIT 2000",
    )
    .all(from) as Array<{ refs: string }>;
  const costs = rows
    .map((r) => {
      try {
        return (JSON.parse(r.refs) as { costUsd?: unknown }).costUsd;
      } catch {
        return undefined;
      }
    })
    .filter((c): c is number => typeof c === "number" && Number.isFinite(c) && c >= 0)
    .sort((a, b) => a - b);
  if (costs.length === 0) return undefined;
  const mid = Math.floor(costs.length / 2);
  return costs.length % 2 === 1
    ? (costs[mid] as number)
    : ((costs[mid - 1] as number) + (costs[mid] as number)) / 2;
}

/**
 * The persona an eval replay runs with (safeguards §4): the live one without the owner's taint overrides
 * (`sessions.taint`), so a replay tests the baseline policy; `taintIgnored` lists their keys for run.json.
 */
export function replayPersona(live: PersonaConfig): { persona: PersonaConfig; taintIgnored: string[] } {
  const taintIgnored = Object.keys(live.sessions.taint?.tools ?? {}).sort();
  if (live.sessions.taint === undefined) return { persona: live, taintIgnored };
  const { taint: _ignored, ...sessions } = live.sessions;
  return { persona: { ...live, sessions }, taintIgnored };
}

export function evalRuns(w: EvalWiring): EvalRuns {
  const styles = () =>
    w.memory
      .facts()
      .filter((f) => f.type === "style")
      .map((f) => ({ title: f.title, text: f.text }));
  const parts = (): ReplayParts => {
    const { persona, taintIgnored } = replayPersona(w.persona());
    const onStderr = (what: string) => (t: string) => w.log(`eval ${what}: ${t.trim().slice(0, 300)}`);
    const modelInput = (what: string) => ({
      secrets: w.secrets,
      never: w.neverPassed,
      configDir: w.paths.claudeConfigDir,
      cwd: join(w.paths.personaDir, "router"),
      onStderr: onStderr(what),
      log: w.log,
    });
    const routeModel = w.runtime.routeModel({ ...modelInput("router model"), use: "router", spare: false });
    const judge = w.runtime.judge(modelInput("judge"));
    const lock = w.lock();
    return {
      paths: w.paths,
      persona,
      tools: w.tools,
      repos: w.repos,
      secrets: w.secrets,
      adapters: w.adapters,
      neverPassed: w.neverPassed,
      runtime: w.runtime.sessions(),
      routeModel,
      styleEntries: styles,
      library: w.library,
      topicPolicy: w.topicPolicy,
      packDirs: w.packDirs,
      ...(w.skills ? { skills: w.skills } : {}),
      chat: replayChat,
      readRoots: w.readRoots(),
      log: w.log,
      judge,
      info: {
        ...(w.commit ? { commit: w.commit } : {}),
        models: {
          owner: profileModel("owner").model,
          group: profileModel("group").model,
          router: w.runtime.routerModel,
        },
        packs: w.packs(),
        ...(lock ? { lock } : {}),
        styleHash: styleHash(styles()),
        ...(taintIgnored.length > 0 ? { taintIgnored } : {}),
      },
      close: () => routeModel.close?.(),
    };
  };
  return new EvalRuns({
    store: w.store,
    audit: w.audit,
    tools: w.tools,
    repos: w.repos,
    parts,
    turnCost: () => medianTurnCost(w.db),
    stopped: () => isStopped(w.db),
    progress: (e) =>
      w.hub.publish("eval.progress", {
        ...e,
        ...("report" in e ? { report: e.report.slice(0, 200_000) } : {}),
      }),
    log: w.log,
  });
}
