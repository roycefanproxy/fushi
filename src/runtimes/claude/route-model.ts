// The router's model on the Claude Agent SDK (T6, walkthrough §3 "Model step"; behind the runtime port
// since T20): a small fast model on the owner's subscription, run through the SDK's prewarmed spare
// (`prewarm()`, alpha) so a decision doesn't wait for a Claude Code process to start. One fresh claim per
// decision: nothing is shared between chats. The summary refresh (src/core/routing/refresh.ts) uses the
// same mechanism without a parked spare.
import { mkdirSync } from "node:fs";
import {
  type Options,
  type Query,
  type SDKMessage,
  type SpareProcess,
  prewarm as sdkPrewarm,
  query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type ModelReply,
  ROUTE_SCHEMA,
  ROUTER_INSTRUCTIONS,
  type RouteModel,
} from "../../core/routing/model.ts";
import { SUMMARY_INSTRUCTIONS, SUMMARY_SCHEMA } from "../../core/routing/refresh.ts";
import type { Secrets } from "../../core/secrets/file.ts";
import { claudeCodeSpawner, sessionEnv } from "./env.ts";

/** The routing model: small and fast. */
export const ROUTER_MODEL = "haiku";

/** The SDK calls the router model uses (tests pass fakes). */
export interface RouterSdk {
  prewarm(params: { options?: Options; initializeTimeoutMs?: number }): Promise<SpareProcess>;
  query(params: { prompt: string; options: Options }): Query;
}

export interface RouterOptionsInput {
  secrets: Secrets;
  /** Names no list passes: FUSHI's own and every adapter module's (envshape.ts `neverPassedFor`). */
  never: readonly RegExp[];
  claudeConfigDir: string;
  baseEnv?: NodeJS.ProcessEnv;
  onStderr?: (text: string) => void;
}

/**
 * The host-level options of the routing model, fixed at `prewarm()`: no tools, no MCP servers, no settings
 * files, no persistence, the fixed instructions and the output schema; the basics-only environment of a
 * group session plus FUSHI's own config folder, started through the shared spawn helper.
 */
export function routerOptions(i: RouterOptionsInput): Options {
  const envInput = {
    profile: "group" as const,
    outside: false,
    secrets: i.secrets,
    never: i.never,
    claudeConfigDir: i.claudeConfigDir,
    ...(i.baseEnv ? { baseEnv: i.baseEnv } : {}),
  };
  return {
    tools: [],
    disallowedTools: [],
    allowedTools: [],
    mcpServers: {},
    strictMcpConfig: true,
    settingSources: [],
    permissionMode: "dontAsk",
    permissionPrompts: "host",
    canUseTool: async () => ({ behavior: "deny", message: "routing uses no tools" }),
    systemPrompt: { type: "custom", prompt: ROUTER_INSTRUCTIONS },
    model: ROUTER_MODEL,
    effort: "low",
    thinking: { type: "disabled" },
    maxTurns: 2,
    outputFormat: { type: "json_schema", schema: ROUTE_SCHEMA as unknown as Record<string, unknown> },
    persistSession: false,
    includePartialMessages: false,
    includeHookEvents: false,
    forwardSubagentText: false,
    perTaskStopAffordance: false,
    enableFileCheckpointing: false,
    promptSuggestions: false,
    skills: [],
    agents: {},
    plugins: [],
    settings: { autoMemoryEnabled: false, autoDreamEnabled: false },
    env: sessionEnv(envInput),
    spawnClaudeCodeProcess: claudeCodeSpawner({
      ...envInput,
      ...(i.onStderr ? { onStderr: i.onStderr } : {}),
    }),
  };
}

export interface SdkRouteModelOptions {
  /** Host-level options (`routerOptions`), read at each prewarm. */
  options: () => Options;
  /** The empty folder decisions run in (claims and plain queries need one). */
  cwd: string;
  sdk?: RouterSdk;
  /**
   * After a spare fails to start or dies young, wait this long before prewarming again (default a minute),
   * doubling with each failure in a row up to REWARM_MAX_BACKOFF_MS; a retry is scheduled, so a failed
   * prewarm (a machine asleep through its start timeout, the network down) never stays broken.
   */
  rewarmBackoffMs?: number;
  /**
   * Keep a prewarmed spare parked: on (the default) for the router, whose decisions a person waits for;
   * `false` runs every call on a plain query (the summary refresh, which nobody waits for, so it never
   * parks a second ~250 MB process).
   */
  spare?: boolean;
  /**
   * A parked spare older than this is closed and a fresh one parked (default 20 minutes): host-level
   * options are fixed at `prewarm()`, so a long-parked process would keep a stale login or CLI.
   */
  maxParkedMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string) => void;
}

/** The longest wait between prewarm retries. */
export const REWARM_MAX_BACKOFF_MS = 10 * 60_000;

/** Spares are recycled after this long parked. */
export const SPARE_MAX_PARKED_MS = 20 * 60_000;

/**
 * What a spare was prewarmed with, comparable: the options' data (functions left out). A spare whose
 * options changed since (`CLAUDE_CONFIG_DIR`, the environment, the instructions) is never claimed.
 */
export function optionsFingerprint(o: Options): string {
  return JSON.stringify(o, (_k, v: unknown) => (typeof v === "function" ? undefined : v));
}

/**
 * Decisions on a prewarmed spare: one parked Claude Code process waits with everything host-level loaded;
 * a decision claims it (cwd and model only) and a new spare is started at once. Without a spare (still
 * starting, refused, or dead) the decision runs on a plain `query()` with the same options.
 */
export class SdkRouteModel implements RouteModel {
  readonly #o: SdkRouteModelOptions;
  readonly #sdk: RouterSdk;
  #spare: SpareProcess | undefined;
  /** The parked spare's options fingerprint and its recycle timer. */
  #spareFp: string | undefined;
  #recycle: unknown;
  #warming = false;
  #closed = false;
  /** No prewarm before this (a failure's backoff); its retry timer. */
  #retryAt = 0;
  #retryTimer: unknown;
  /** Prewarm failures in a row. */
  #failures = 0;

  constructor(o: SdkRouteModelOptions) {
    this.#o = o;
    this.#sdk = o.sdk ?? {
      prewarm: (p) => sdkPrewarm(p),
      query: (p) => sdkQuery(p),
    };
    mkdirSync(o.cwd, { recursive: true, mode: 0o700 });
  }

  /** Whether a spare is parked now (the console and tests). */
  parked(): boolean {
    return this.#spare !== undefined;
  }

  /** Starts a spare unless one is parked or starting (or one failed within the backoff). */
  warm(): void {
    if (this.#o.spare === false || this.#closed || this.#spare || this.#warming) return;
    if (Date.now() < this.#retryAt) return;
    this.#cancelRetry();
    this.#warming = true;
    const options = this.#o.options();
    const fp = optionsFingerprint(options);
    this.#sdk
      .prewarm({ options })
      .then((spare) => {
        this.#warming = false;
        if (this.#closed) return spare.close();
        this.#park(spare, fp);
        const youngFor = Date.now() + 10_000;
        void spare.exited.then(() => {
          if (this.#spare !== spare) return;
          this.#unpark();
          if (Date.now() < youngFor) this.#failed();
          else this.#failures = 0;
          this.warm();
        });
      })
      .catch((err: unknown) => {
        this.#warming = false;
        this.#o.log?.(`router: prewarm failed: ${(err as Error).message}`);
        this.#failed();
      });
  }

  /**
   * The connection came back (after a drop, or a wake from sleep): a spare that failed meanwhile is
   * prewarmed again now, whatever its backoff said; a parked or starting one is left alone.
   */
  rewarm(): void {
    if (this.#o.spare === false || this.#closed || this.#spare || this.#warming) return;
    this.#retryAt = 0;
    this.warm();
  }

  /** A prewarm failed or its spare died young: back off (doubling) and schedule the retry. */
  #failed(): void {
    const base = this.#o.rewarmBackoffMs ?? 60_000;
    const delay = Math.min(REWARM_MAX_BACKOFF_MS, base * 2 ** this.#failures);
    this.#failures++;
    this.#retryAt = Date.now() + delay;
    if (this.#closed) return;
    this.#cancelRetry();
    const set =
      this.#o.setTimer ??
      ((fn: () => void, ms: number) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.#retryTimer = set(() => {
      this.#retryTimer = undefined;
      this.#retryAt = 0;
      this.warm();
    }, delay);
  }

  #cancelRetry(): void {
    if (this.#retryTimer === undefined) return;
    (this.#o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.#retryTimer);
    this.#retryTimer = undefined;
  }

  #park(spare: SpareProcess, fp: string): void {
    this.#failures = 0;
    this.#spare = spare;
    this.#spareFp = fp;
    const set =
      this.#o.setTimer ??
      ((fn: () => void, ms: number) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.#recycle = set(() => {
      if (this.#spare !== spare) return;
      this.#unpark();
      spare.close();
      this.warm();
    }, this.#o.maxParkedMs ?? SPARE_MAX_PARKED_MS);
  }

  /** Takes the parked spare out (claimed, exited, recycled or stale). */
  #unpark(): SpareProcess | undefined {
    const spare = this.#spare;
    this.#spare = undefined;
    this.#spareFp = undefined;
    if (this.#recycle !== undefined)
      (this.#o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.#recycle);
    this.#recycle = undefined;
    return spare;
  }

  async decide(input: { prompt: string; timeoutMs: number }): Promise<ModelReply> {
    const started = Date.now();
    const deadline = started + input.timeoutMs;
    const fp = this.#spareFp;
    let spare = this.#unpark();
    // Prewarmed with options that have changed since: never claimed, replaced.
    if (spare && fp !== optionsFingerprint(this.#o.options())) {
      this.#o.log?.("router: the parked spare's options changed; replacing it");
      spare.close();
      spare = undefined;
    }
    if (spare) {
      let refused = false;
      let q: Query | undefined;
      try {
        q = spare.claim({ prompt: input.prompt, options: { cwd: this.#o.cwd, model: ROUTER_MODEL } });
        spare.claimed.catch((err: unknown) => {
          if (!String((err as Error).message).startsWith("option_not_applied")) refused = true;
        });
      } catch (err) {
        // The spare exited or was closed before the claim: start the decision on a plain query.
        this.#o.log?.(`router: spare not claimable (${(err as Error).message}); plain query`);
      }
      this.warm();
      if (q) {
        const r = await this.#read(q, deadline, started, "spare");
        if (r.ok || r.reason === "timeout" || !(refused || r.detail?.includes("not_claimed"))) return r;
        this.#o.log?.(`router: spare refused the claim (${r.detail ?? "?"}); plain query`);
      }
    } else this.warm();
    const ac = new AbortController();
    const q = this.#sdk.query({
      prompt: input.prompt,
      options: { ...this.#o.options(), cwd: this.#o.cwd, abortController: ac },
    });
    const r = await this.#read(q, deadline, started, "query");
    if (!r.ok) ac.abort();
    return r;
  }

  async #read(q: Query, deadline: number, started: number, via: "spare" | "query"): Promise<ModelReply> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ModelReply>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, reason: "timeout", ms: Date.now() - started }),
        Math.max(0, deadline - Date.now()),
      );
      timer.unref?.();
    });
    const read = (async (): Promise<ModelReply> => {
      try {
        for await (const m of q as AsyncIterable<SDKMessage>) {
          if (m.type !== "result") continue;
          if (m.subtype === "success") {
            const output = m.structured_output ?? parseJson(m.result);
            return { ok: true, output, ms: Date.now() - started, via };
          }
          return {
            ok: false,
            reason: "error",
            detail: (m.errors ?? []).join("; ") || m.subtype,
            ms: Date.now() - started,
          };
        }
        return { ok: false, reason: "error", detail: "no result", ms: Date.now() - started };
      } catch (err) {
        return { ok: false, reason: "error", detail: (err as Error).message, ms: Date.now() - started };
      }
    })();
    const r = await Promise.race([read, timeout]);
    clearTimeout(timer);
    try {
      q.close();
    } catch {}
    return r;
  }

  close(): void {
    this.#closed = true;
    this.#cancelRetry();
    this.#unpark()?.close();
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The summary model's host options: the router's, with its own instructions and output schema. */
export function summaryModelOptions(i: RouterOptionsInput): Options {
  return {
    ...routerOptions(i),
    systemPrompt: { type: "custom", prompt: SUMMARY_INSTRUCTIONS },
    outputFormat: { type: "json_schema", schema: SUMMARY_SCHEMA as unknown as Record<string, unknown> },
  };
}
