// The agent runtime as fushid wires it (genericity §4.0, §4.2): the sessions' runtime and the small models
// fushid's own components call, made from one module that fushid's entry point puts in its static module map
// (src/daemon/modules.ts) and tests replace with a scripted one. Internal and unversioned, like the port.

import type { JudgeModel } from "../evals/judge.ts";
import type { ResearchModel } from "../research/model.ts";
import type { RouteModel } from "../routing/model.ts";
import type { Secrets } from "../secrets/file.ts";
import type { StickerModel } from "../stickers/describe.ts";
import type { WriterModel } from "../writers/model.ts";
import type { AgentRuntime } from "./port.ts";

/** What each small model is made with. */
export interface SmallModelInput {
  /** The secrets loaded so far, read at each use (stripped from the model process's environment). */
  secrets: () => Secrets;
  /** Names no list passes: FUSHI's own and every adapter module's (envshape.ts `neverPassedFor`). */
  never: readonly RegExp[];
  /** FUSHI's own config folder for the runtime (its login). */
  configDir: string;
  /** The empty folder its calls run in. */
  cwd: string;
  /** Told the model process's stderr. */
  onStderr: (text: string) => void;
  log: (message: string) => void;
}

/** The router's model: `rewarm` parks a fresh spare after the network came back (where it keeps one). */
export interface RuntimeRouteModel extends RouteModel {
  rewarm?(): void;
}

export interface RuntimeModule {
  readonly name: string;
  /** The runtime sessions run on. */
  sessions(): AgentRuntime;
  /** The routing model (on a parked spare when `spare`), or the episode summaries' (plain queries). */
  routeModel(i: SmallModelInput & { use: "router" | "summary"; spare: boolean }): RuntimeRouteModel;
  /** The sticker describer. */
  stickerModel(i: SmallModelInput): StickerModel;
  /** An eval run's judge. */
  judge(i: SmallModelInput): JudgeModel;
  /**
   * The quarantined researcher (safeguards §5): one throwaway run per question with only the runtime's web
   * search and fetch, each call through fushid's gate. Absent: no session is offered `research`.
   */
  researchModel?(i: SmallModelInput): ResearchModel;
  /**
   * The clean writers (owner decision 2026-12-19): one throwaway run per job with only that job's tools,
   * fushid's own handlers. Absent: no pack editor, so a conversation can't change a pack.
   */
  writerModel?(i: SmallModelInput): WriterModel;
  /** The routing model's name, for an eval run's report. */
  readonly routerModel: string;
}
