// The live Recorder (T17, docs/m0/walkthroughs/evals.md §1b, §2.3): a tap on the manifest runner that saves
// each session's typed-tool call and its answer at the moment of the answer, by `dataClass`, to
// `~/.fushi/evals/recordings/<date>/<episode>/NN-<tool>.json`. Raw output is kept only for an unshaped
// aggregate or docs tool; a shaped tool keeps the text the session was served, a user-level one nothing. Only session turns are recorded (the session
// manager's `#runManifest` asks for the tap), never the scheduler's condition checks or the desk's approved
// actions. A recording never fails or delays the call: the write is queued and every failure only logged.
import { createHash } from "node:crypto";
import type { AuditLog } from "../audit/index.ts";
import { canonicalJson } from "../canonical.ts";
import type { RunRecord } from "../manifests/run.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import type { SessionProfile } from "../registry/index.ts";
import type { EvalStore, RecordingFile } from "./store.ts";
import { localDate } from "./store.ts";
import { isoWithOffset, type ResolvedWindow, resolveWindow } from "./window.ts";

/** At most this much is recorded per turn (§2.1); past it a call keeps its metadata only. */
export const TURN_RECORD_LIMIT_BYTES = 32 * 1_048_576;
/** At most this much unsaved; past it the oldest recordings go first. */
export const UNSAVED_LIMIT_BYTES = 1024 * 1_048_576;
/** The owner hears about a size prune at most this often. */
const PRUNE_NOTICE_EVERY_MS = 24 * 3600_000;

/** Which session's call this is: from the session manager. */
export interface RecordContext {
  sessionId: string;
  episodeId: string;
  profile: SessionProfile;
  /** `dm`, or the group's kind. */
  chatKind: "dm" | "team" | "oncall";
  dial?: "serious" | "light" | "relaxed";
  /** The running turn (any object, compared by identity): the 32 MiB limit counts per turn. */
  turn: object;
}

/** A live recording file, as §2.3 lists its fields. */
export interface LiveRecording {
  tool: string;
  dataClass: ToolSpec["dataClass"];
  capturedAt: string;
  sessionId: string;
  chatKind: RecordContext["chatKind"];
  dial: RecordContext["dial"] | null;
  manifestHash: string;
  outcome: string;
  /** `user-level`: the argument names only, never their values or the output. */
  argNames?: string[];
  argv?: string[];
  args?: Record<string, string | number>;
  window?: ResolvedWindow | null;
  /** The call's `region` argument, when it has one (the capture shape's field). */
  region?: string | null;
  exitCode?: number | null;
  timedOut?: boolean;
  truncated?: boolean;
  /**
   * `raw` (aggregate, docs) or `served`: the shaped, capped text the session got (code, a tool that shapes its
   * output, or raw dropped).
   */
  stdoutIs?: "raw" | "served";
  stdout?: string;
  stderr?: string;
  reason?: string;
  /** Raw stdout was over 8 MiB, or the turn passed 32 MiB: less than the raw output is kept. */
  rawDropped?: boolean;
  turnLimit?: boolean;
}

export interface RecorderOptions {
  store: EvalStore;
  /** `evals.record` (`/fushi evals on|off`), read live. */
  enabled: () => boolean;
  audit: Pick<AuditLog, "write">;
  /** The owner's notice when unsaved recordings were pruned for size (at most once a day). */
  notifyOwner?: (text: string) => void;
  now?: () => Date;
  log?: (message: string) => void;
  /** Tests: smaller limits. */
  limits?: { turnBytes?: number; unsavedBytes?: number };
}

export class Recorder {
  readonly #o: RecorderOptions;
  readonly #turnBytes = new WeakMap<object, number>();
  #chain: Promise<void> = Promise.resolve();
  #toldAt: number | undefined;

  constructor(o: RecorderOptions) {
    this.#o = o;
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  #log(m: string): void {
    this.#o.log?.(`evals: ${m}`);
  }

  /**
   * The runner's `record` hook for one session call, or undefined when nothing is recorded: the Recorder is
   * off, or the tool is a `fixture` (never recorded live, Defaults 7).
   */
  tap(spec: ToolSpec, ctx: RecordContext): ((r: RunRecord) => void) | undefined {
    try {
      if (!this.#o.enabled() || spec.replay === "fixture") return undefined;
    } catch {
      return undefined;
    }
    return (r) => {
      const job = () => this.#write(spec, ctx, r);
      this.#chain = this.#chain.then(job, job).catch((err: unknown) => {
        this.#log(`recording of ${spec.name} not written: ${(err as Error).message}`);
      });
    };
  }

  /** Resolves once every queued recording is written (or failed). */
  flush(): Promise<void> {
    return this.#chain;
  }

  async #write(spec: ToolSpec, ctx: RecordContext, r: RunRecord): Promise<void> {
    const rec = recordingOf(spec, ctx, r);
    let json = JSON.stringify(rec, null, 2);
    let size = Buffer.byteLength(json, "utf8");
    const limit = this.#o.limits?.turnBytes ?? TURN_RECORD_LIMIT_BYTES;
    const used = this.#turnBytes.get(ctx.turn) ?? 0;
    if (used + size > limit) {
      const { stdout: _o, stderr: _e, ...slim } = rec;
      json = JSON.stringify({ ...slim, rawDropped: true, turnLimit: true }, null, 2);
      size = Buffer.byteLength(json, "utf8");
    }
    this.#turnBytes.set(ctx.turn, used + size);
    await this.#o.store.writeRecording(localDate(r.at), ctx.episodeId, spec.name, `${json}\n`);
    this.#prune();
  }

  /** Past 1 GiB unsaved: the oldest recordings go until it fits; the owner is told at most once a day. */
  #prune(): void {
    const limit = this.#o.limits?.unsavedBytes ?? UNSAVED_LIMIT_BYTES;
    const store = this.#o.store;
    if (store.unsavedBytes() <= limit) return;
    let over = store.unsavedBytes() - limit;
    const drop: RecordingFile[] = [];
    for (const f of store.recordings()) {
      if (over <= 0) break;
      drop.push(f);
      over -= f.bytes;
    }
    const r = store.remove(drop);
    const now = this.#now();
    const tell = this.#toldAt === undefined || now.getTime() - this.#toldAt >= PRUNE_NOTICE_EVERY_MS;
    this.#o.audit.write({
      actor: "fushid",
      kind: "eval.recordings_pruned",
      decision: "size",
      refs: { files: r.files, bytes: r.bytes, told: tell },
    });
    if (!tell) return;
    this.#toldAt = now.getTime();
    this.#o.notifyOwner?.(
      `Eval recordings passed ${Math.round(limit / 1_048_576)} MiB unsaved, so the oldest ${r.files} were deleted. Save a case from its card to keep its recordings; \`/fushi evals off\` stops recording.`,
    );
  }

  /** The hourly sweep: unsaved recordings past their 14 days go. */
  sweep(): void {
    try {
      const r = this.#o.store.expire(this.#now());
      if (r.folders > 0)
        this.#o.audit.write({
          actor: "fushid",
          kind: "eval.recordings_pruned",
          decision: "expired",
          refs: { folders: r.folders, files: r.files },
        });
    } catch (err) {
      this.#log(`sweep failed: ${(err as Error).message}`);
    }
  }
}

/** A stable hash of a tool's manifest entry, so a replay can tell the tool changed since. */
export function manifestHash(spec: ToolSpec): string {
  return createHash("sha256").update(canonicalJson(spec)).digest("hex").slice(0, 16);
}

/** The recording's fields by `dataClass` (§2.3). */
export function recordingOf(spec: ToolSpec, ctx: RecordContext, r: RunRecord): LiveRecording {
  const base: LiveRecording = {
    tool: spec.name,
    dataClass: spec.dataClass,
    capturedAt: isoWithOffset(r.at, -r.at.getTimezoneOffset()),
    sessionId: ctx.sessionId,
    chatKind: ctx.chatKind,
    dial: ctx.dial ?? null,
    manifestHash: manifestHash(spec),
    outcome: r.result.outcome,
  };
  // User-level data is never recorded: the tool and its argument names, so its replay is a coverage gap.
  if (spec.dataClass === "user-level") return { ...base, argNames: Object.keys(r.args) };
  const region = r.args.region;
  // A tool that shapes its output (`reduce`, `project`, `drop`, `jsonStart`) keeps only what the session was
  // served: its raw output and stderr (log lines, dropped fields) are never recorded. A recording made before
  // this rule (`stdoutIs: raw`) is still read and shaped again when served.
  const served =
    spec.dataClass === "code" || spec.output !== undefined || r.shapedOnly === true || r.rawDropped;
  return {
    ...base,
    argv: r.argv,
    args: r.args,
    window: resolveWindow(spec, r.args, r.at) ?? null,
    region: typeof region === "string" ? region : null,
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    truncated: served ? r.result.truncated : r.truncated,
    stdoutIs: served ? "served" : "raw",
    stdout: served ? r.result.text : (r.stdout ?? ""),
    stderr: served ? "" : (r.stderr ?? ""),
    ...(r.result.reason !== undefined ? { reason: r.result.reason } : {}),
    ...(r.rawDropped ? { rawDropped: true } : {}),
  };
}
