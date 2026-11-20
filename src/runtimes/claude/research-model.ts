// The quarantined researcher (safeguards §5) on the Claude Agent SDK: one plain `query()` per question, with
// the router's sealed host options (no MCP servers, no settings files, no skills, plugins or subagents, no
// persistence, auto memory off, fushid's basic environment: no owner token) and only `WebSearch` and
// `WebFetch`, both pre-allowed (`dontAsk`: nothing waits for a tap) and every other tool denied by rule. Each
// call goes through fushid's gate (src/core/research/model.ts `ResearchGate`) in a `PreToolUse` hook first,
// and each result to the gate in `PostToolUse`; both hooks fail closed (`onFailure: "block"`). The answer is
// the final text, which core checks (src/core/research/result.ts). No `sessions` row: nothing is kept.
import { mkdirSync } from "node:fs";
import type {
  HookCallback,
  HookCallbackMatcher,
  HookJSONOutput,
  Options,
  Query,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import {
  RESEARCH_INSTRUCTIONS,
  RESEARCH_LIMITS,
  RESEARCH_TOOLS,
  type ResearchGate,
  type ResearchModel,
  type ResearchReply,
} from "../../core/research/model.ts";
import { MODEL_TIERS } from "../../core/sessions/profiles.ts";
import { HOOK_TIMEOUT_S } from "./hooks.ts";
import { type RouterOptionsInput, routerOptions } from "./route-model.ts";

/** The researcher's model: the standard tier's (a group session's). */
export const RESEARCH_MODEL = MODEL_TIERS.standard.model;

/** Built-ins denied by rule as well as left out of `tools`: everything that reads or writes this machine. */
export const RESEARCH_DENIED = [
  "Bash",
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "LSP",
  "Agent",
  "Task",
  "Skill",
  "ToolSearch",
] as const;

/** The researcher's host options: the router's sealed ones, with its two web tools, rules and instructions. */
export function researchOptions(i: RouterOptionsInput): Options {
  // The router's output schema is its own: the researcher answers in text, which core checks.
  const { outputFormat: _router, ...base } = routerOptions(i);
  return {
    ...base,
    tools: [...RESEARCH_TOOLS],
    allowedTools: [...RESEARCH_TOOLS],
    disallowedTools: [...RESEARCH_DENIED],
    systemPrompt: { type: "custom", prompt: RESEARCH_INSTRUCTIONS },
    model: RESEARCH_MODEL,
    effort: "medium",
    thinking: { type: "adaptive" },
    maxTurns: RESEARCH_LIMITS.maxTurns,
    maxBudgetUsd: RESEARCH_LIMITS.budgetUsd,
    settings: {
      autoMemoryEnabled: false,
      autoDreamEnabled: false,
      permissions: { deny: [...RESEARCH_DENIED] },
    },
  };
}

/** The gate as the SDK's hooks: `PreToolUse` decides, `PostToolUse(Failure)` reports; both fail closed. */
export function researchHooks(gate: ResearchGate): NonNullable<Options["hooks"]> {
  const pre: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const tool = input.tool_name;
    const args = (
      typeof input.tool_input === "object" && input.tool_input !== null ? input.tool_input : {}
    ) as Record<string, unknown>;
    let why: string | undefined;
    try {
      why = gate.before(tool, args);
    } catch {
      why = "FUSHI's check failed: not run";
    }
    if (why === undefined) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: why,
      },
    } as HookJSONOutput;
  };
  const post: HookCallback = async (input) => {
    if (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") return {};
    const loose = input as { tool_response?: unknown };
    const args = (
      typeof input.tool_input === "object" && input.tool_input !== null ? input.tool_input : {}
    ) as Record<string, unknown>;
    gate.after(input.tool_name, args, loose.tool_response, input.hook_event_name === "PostToolUseFailure");
    return {};
  };
  const m = (fn: HookCallback): HookCallbackMatcher[] => [
    { hooks: [fn], timeout: HOOK_TIMEOUT_S, onFailure: "block" },
  ];
  return { PreToolUse: m(pre), PostToolUse: m(post), PostToolUseFailure: m(post) };
}

export interface SdkResearchModelOptions {
  /** Host-level options (`researchOptions`), read at each question. */
  options: () => Options;
  /** The empty folder its runs start in. */
  cwd: string;
  query?: (params: { prompt: string; options: Options }) => Query;
}

export class SdkResearchModel implements ResearchModel {
  readonly model = RESEARCH_MODEL;
  readonly #o: SdkResearchModelOptions;

  constructor(o: SdkResearchModelOptions) {
    this.#o = o;
    mkdirSync(o.cwd, { recursive: true, mode: 0o700 });
  }

  async research(input: { prompt: string; timeoutMs: number; gate: ResearchGate }): Promise<ResearchReply> {
    const started = Date.now();
    const ac = new AbortController();
    const q = (this.#o.query ?? ((p) => sdkQuery(p)))({
      prompt: input.prompt,
      options: {
        ...this.#o.options(),
        cwd: this.#o.cwd,
        abortController: ac,
        hooks: researchHooks(input.gate),
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ResearchReply>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, reason: "timeout", ms: Date.now() - started }),
        input.timeoutMs,
      );
      timer.unref?.();
    });
    const read = (async (): Promise<ResearchReply> => {
      try {
        for await (const m of q as AsyncIterable<SDKMessage>) {
          if (m.type !== "result") continue;
          const costUsd = typeof m.total_cost_usd === "number" ? m.total_cost_usd : undefined;
          const cost = costUsd !== undefined ? { costUsd } : {};
          if (m.subtype === "success") return { ok: true, text: m.result, ms: Date.now() - started, ...cost };
          return {
            ok: false,
            reason: "error",
            detail: (m.errors ?? []).join("; ") || m.subtype,
            ms: Date.now() - started,
            ...cost,
          };
        }
        return { ok: false, reason: "error", detail: "no result", ms: Date.now() - started };
      } catch (err) {
        return { ok: false, reason: "error", detail: (err as Error).message, ms: Date.now() - started };
      }
    })();
    const r = await Promise.race([read, timeout]);
    clearTimeout(timer);
    if (!r.ok) ac.abort();
    try {
      q.close();
    } catch {}
    return r;
  }
}
