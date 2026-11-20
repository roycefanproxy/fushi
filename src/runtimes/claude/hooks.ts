// The runtime port's hooks as the Claude Agent SDK takes them (T20): `beforeTool` as a `PreToolUse` hook on
// every tool call, subagents included, registered with `onFailure: "block"` and a timeout beyond an
// approval's 24 hours, so a failing or slow guard blocks the call (fail closed) and a held call waits in
// the hook for the owner (`hold`); `afterTool` as `PostToolUse` and `PostToolUseFailure`, also with
// `onFailure: "block"` (its first step is the outside-content mark: a failed mark blocks the result); the backstop as
// `canUseTool`; the session hooks as `SessionStart`, `PreCompact`, `PostCompact`, `SubagentStart` and
// `SubagentStop`. A `beforeTool` that throws, or a `wait` whose outcome rejects, is a deny.
import type {
  CanUseTool,
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  HookJSONOutput,
  PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import { APPROVAL_TTL_MS } from "../../core/approvals/store.ts";
import type { RuntimeHooks, ToolAllow, ToolDeny, ToolHooks } from "../../core/runtime/port.ts";
import { GUARD_FAILED } from "../../core/sessions/guard.ts";

/**
 * The guard hook's timeout, in seconds. A risky call waits in the hook for the owner's decision (Q1), so
 * the timeout covers the approval's 24 hours plus a margin; fushid's own expiry denies first.
 */
export const GUARD_TIMEOUT_S = Math.ceil(APPROVAL_TTL_MS / 1000) + 300;
/** Every other hook answers at once. */
export const HOOK_TIMEOUT_S = 30;

const pre = (d: ToolAllow | ToolDeny): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: d.decision,
    permissionDecisionReason: d.reason,
    ...(d.decision === "allow" && d.replace ? { updatedInput: d.input } : {}),
  },
});

export interface ClaudeToolHooks {
  preToolUse: HookCallback;
  postToolUse: HookCallback;
  canUseTool: CanUseTool;
  /** The `PreToolUse` matcher: every tool, fails closed, waits as long as an approval may. */
  matcher(): HookCallbackMatcher;
  /** `PostToolUse` and `PostToolUseFailure`: fail closed, like the guard. */
  postMatchers(): { PostToolUse: HookCallbackMatcher[]; PostToolUseFailure: HookCallbackMatcher[] };
}

/** The tool hooks of one session as SDK callbacks. */
export function claudeToolHooks(hooks: ToolHooks): ClaudeToolHooks {
  const preToolUse: HookCallback = async (input, toolUseId, { signal }) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const id = toolUseId ?? input.tool_use_id;
    try {
      const d = await hooks.beforeTool({
        id,
        name: input.tool_name,
        input: input.tool_input,
        ...(input.agent_type !== undefined ? { agentType: input.agent_type } : {}),
        ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
        ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
        signal,
      });
      return pre(d.decision === "wait" ? await d.outcome : d);
    } catch {
      return pre({ decision: "deny", reason: GUARD_FAILED });
    }
  };
  const postToolUse: HookCallback = async (input) => {
    if (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") return {};
    const loose = input as { error?: unknown; tool_response?: unknown; agent_type?: unknown };
    const r = await hooks.afterTool?.({
      id: input.tool_use_id,
      name: input.tool_name,
      input: input.tool_input,
      failed: input.hook_event_name === "PostToolUseFailure",
      error: loose.error,
      response: loose.tool_response,
      ...(typeof loose.agent_type === "string" ? { agentType: loose.agent_type } : {}),
      ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
    });
    if (r?.context === undefined) return {};
    return {
      hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: r.context },
    } as HookJSONOutput;
  };
  const canUseTool: CanUseTool = async (tool, input, { toolUseID }): Promise<PermissionResult> => {
    const d = hooks.backstop?.({ id: toolUseID, name: tool, input }) ?? {
      decision: "deny" as const,
      reason: "This call was not checked by the guard.",
    };
    return d.decision === "allow"
      ? { behavior: "allow", updatedInput: d.input }
      : { behavior: "deny", message: d.reason };
  };
  return {
    preToolUse,
    postToolUse,
    canUseTool,
    matcher: () => ({ hooks: [preToolUse], timeout: GUARD_TIMEOUT_S, onFailure: "block" }),
    // Fail closed (safeguards §4): `afterTool` sets the outside-content mark first; if it fails or times
    // out, the CLI blocks the result instead of handing the model content no mark covers.
    postMatchers: () => ({
      PostToolUse: [{ hooks: [postToolUse], timeout: HOOK_TIMEOUT_S, onFailure: "block" }],
      PostToolUseFailure: [{ hooks: [postToolUse], timeout: HOOK_TIMEOUT_S, onFailure: "block" }],
    }),
  };
}

/** Every hook a session registers: the tool hooks, then the session hooks. */
export function sessionHooks(
  hooks: RuntimeHooks,
  tools: ClaudeToolHooks = claudeToolHooks(hooks),
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const one = (fn: HookCallback): HookCallbackMatcher[] => [{ hooks: [fn], timeout: HOOK_TIMEOUT_S }];
  return {
    PreToolUse: [tools.matcher()],
    ...tools.postMatchers(),
    SessionStart: one(async (input) => {
      if (input.hook_event_name !== "SessionStart") return {};
      return {
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: hooks.sessionStarted(input.source),
        },
      };
    }),
    PreCompact: one(async (input) => {
      if (input.hook_event_name === "PreCompact") hooks.compacting(input.trigger);
      return {};
    }),
    PostCompact: one(async (input) => {
      if (input.hook_event_name === "PostCompact") hooks.compacted(input.compact_summary);
      return {};
    }),
    SubagentStart: one(async () => {
      hooks.subagentStarted();
      return {};
    }),
    SubagentStop: one(async () => {
      hooks.subagentStopped();
      return {};
    }),
  };
}
