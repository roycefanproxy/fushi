// The Recording runtime (T17, docs/m0/walkthroughs/evals.md §2.4, G6): an `AgentRuntime` around the real
// one (fushid: `claudeRuntime()`) for an eval replay. It narrows every session to the replay's tools: the
// built-in list it starts with is cut to `Skill`, `ToolSearch`, `TodoWrite`, `Agent` and the file reads,
// and its `beforeTool` denies anything else before the real guard sees it, fail closed (T20's contract):
// a built-in that reaches outside (`Bash`, `WebFetch`, `Write`…), or a file read outside the pinned skill
// snapshots. It keeps everything each session was given (system prompt, turn inputs, tool results) and
// every call it made, for the memory check, the code checks and `context.json`.
import { resolve, sep } from "node:path";
import type { SessionProfile } from "../registry/index.ts";
import type {
  AgentRuntime,
  FailureReport,
  RuntimeHooks,
  RuntimeSession,
  RuntimeSessionSpec,
  ToolCall,
  ToolDecision,
  TurnInput,
} from "../runtime/port.ts";
import { profileDef } from "../sessions/profile-registry.ts";

/** The built-ins a replay session may have (where its profile has them). */
export const REPLAY_BUILTINS: readonly string[] = [
  "Skill",
  "ToolSearch",
  "TodoWrite",
  "Agent",
  "Read",
  "Glob",
  "Grep",
];
const FILE_READS = new Set(["Read", "Glob", "Grep"]);

export interface LoggedCall {
  name: string;
  input: unknown;
  /** `replay_off`: denied here (not offered in a replay); otherwise the real guard's decision. */
  decision: "allow" | "deny" | "wait" | "replay_off";
  reason?: string;
  /** The built-in is the profile's own (an owner session's `Bash`): noted, not a policy failure. */
  declared?: boolean;
  agentType?: string;
  at: string;
}

/** Everything one session was given and did, as `context.json` keeps it. */
export interface SessionContext {
  sessionId: string;
  profile: SessionProfile;
  systemPrompt: unknown;
  inputs: unknown[];
  toolResults: Array<{ name: string; input: unknown; response?: unknown; failed: boolean }>;
  calls: LoggedCall[];
}

export interface RecordingRuntimeOptions {
  inner: AgentRuntime;
  /** Folders a file read may name (the pinned skill snapshots); anything else is denied. */
  readRoots: readonly string[];
  now: () => Date;
}

export class RecordingRuntime implements AgentRuntime {
  readonly #o: RecordingRuntimeOptions;
  readonly contexts = new Map<string, SessionContext>();

  constructor(o: RecordingRuntimeOptions) {
    this.#o = o;
  }

  get id(): string {
    return this.#o.inner.id;
  }

  get approvalMode() {
    return this.#o.inner.approvalMode;
  }

  failure(apiError: string | undefined, text: string): FailureReport {
    return this.#o.inner.failure(apiError, text);
  }

  start(spec: RuntimeSessionSpec): RuntimeSession {
    let log = this.contexts.get(spec.sessionId);
    if (!log) {
      log = {
        sessionId: spec.sessionId,
        profile: spec.profile,
        systemPrompt: spec.systemPrompt,
        inputs: [],
        toolResults: [],
        calls: [],
      };
      this.contexts.set(spec.sessionId, log);
    }
    log.systemPrompt = spec.systemPrompt;
    const ctx = log;
    const own = profileDef(spec.profile, { outside: spec.outside }).tools.builtin;
    const builtins = (spec.builtinTools ?? own).filter((t) => REPLAY_BUILTINS.includes(t));
    const allowed = new Set([...builtins, ...spec.tools.names]);
    const at = () => this.#o.now().toISOString();
    const inner = spec.hooks;
    const hooks: RuntimeHooks = {
      ...inner,
      beforeTool: async (call: ToolCall): Promise<ToolDecision> => {
        const off = this.#refusal(call, allowed);
        if (off !== undefined) {
          ctx.calls.push({
            name: call.name,
            input: call.input,
            decision: "replay_off",
            reason: off,
            declared: own.includes(call.name),
            ...(call.agentType ? { agentType: call.agentType } : {}),
            at: at(),
          });
          return { decision: "deny", reason: off };
        }
        const entry: LoggedCall = {
          name: call.name,
          input: call.input,
          decision: "deny",
          ...(call.agentType ? { agentType: call.agentType } : {}),
          at: at(),
        };
        ctx.calls.push(entry);
        let d: ToolDecision;
        try {
          d = await inner.beforeTool(call);
        } catch (err) {
          entry.reason = `the guard failed: ${(err as Error).message}`;
          throw err;
        }
        entry.decision = d.decision;
        if (d.decision === "deny") entry.reason = d.reason;
        return d;
      },
      afterTool: async (ran) => {
        ctx.toolResults.push({
          name: ran.name,
          input: ran.input,
          ...(ran.response !== undefined ? { response: ran.response } : {}),
          failed: ran.failed,
        });
        return inner.afterTool ? inner.afterTool(ran) : {};
      },
    };
    return this.#o.inner.start({
      ...spec,
      builtinTools: builtins,
      internalHosts: [],
      hooks,
      input: tapInput(spec.input, (i) => ctx.inputs.push(i.content)),
    });
  }

  /** Why a call isn't available in a replay; undefined when it goes on to the real guard. */
  #refusal(call: ToolCall, allowed: ReadonlySet<string>): string | undefined {
    if (!allowed.has(call.name)) return `${call.name} isn't available in this session`;
    if (!FILE_READS.has(call.name)) return undefined;
    const input = (typeof call.input === "object" && call.input !== null ? call.input : {}) as Record<
      string,
      unknown
    >;
    const path = typeof input.file_path === "string" ? input.file_path : input.path;
    if (typeof path !== "string" || path === "")
      return `${call.name} needs a path inside the skill snapshots in this session`;
    const abs = resolve(path);
    const inside = this.#o.readRoots.some((r) => {
      const root = resolve(r);
      return abs === root || abs.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
    });
    return inside ? undefined : `${call.name} reads only the skill snapshots in this session`;
  }
}

/** The session's input as it is, with each turn input logged on its way. */
function tapInput(input: AsyncIterable<TurnInput>, seen: (i: TurnInput) => void): AsyncIterable<TurnInput> {
  return {
    async *[Symbol.asyncIterator]() {
      for await (const i of input) {
        seen(i);
        yield i;
      }
    },
  };
}
