// The agent-runtime port (T20, docs/m0/walkthroughs/runtime.md): what the session manager, the router and
// the sticker library need of an agent runtime, with no agent SDK in sight. Its contract: every tool call
// passes through FUSHI (`beforeTool`) before it runs, and fails closed (a throw, a rejection or a missing
// answer blocks the call). A runtime declares how it waits for an approval: `hold` keeps the call pending
// for as long as the owner takes; `deny_and_resend` can only deny and run the approved call later, so it is
// refused for owner and group sessions (./gate.ts). Only the Claude Agent SDK is implemented
// (src/runtimes/claude/). Tool names are canonical: built-ins by their Claude Code names (`Bash`, `Read`,
// …), FUSHI's own as `mcp__fushi__<name>`; another runtime maps its names onto these.
import type { z } from "zod";
import type { Paths } from "../config/load.ts";
import type { StreamingChild } from "../process/spawn.ts";
import type { SessionProfile } from "../registry/index.ts";
import type { Secrets } from "../secrets/file.ts";
import type { KeepSpec } from "../sessions/profile-registry.ts";
import type { CodingPlace } from "../sessions/profiles.ts";
import type { systemPrompt, turnContent } from "../sessions/prompt.ts";

/** How a runtime holds a tool call that needs the owner's approval. */
export type ApprovalMode = "hold" | "deny_and_resend";

/** One tool call, before it runs. */
export interface ToolCall {
  /** The runtime's ID for the call (the tool-use ID). */
  id: string;
  /** The canonical tool name. */
  name: string;
  /** The input the model sent. */
  input: unknown;
  /** A subagent's call: its agent type and ID as the runtime reports them (absent on the main thread). */
  agentType?: string;
  agentId?: string;
  /** The session's working folder as the call runs (its shell's `cd` included), when the runtime says. */
  cwd?: string;
  /** Aborted when the runtime gives up on the call (a stop, an interrupt). */
  signal: AbortSignal;
}

/** The call may run with exactly `input`; `replace` when that differs from what the model sent. */
export type ToolAllow = {
  decision: "allow";
  input: Record<string, unknown>;
  replace: boolean;
  reason: string;
};
export type ToolDeny = { decision: "deny"; reason: string };
/** The call waits on an approval; `outcome` settles it (a rejection is a deny). */
export type ToolWait = { decision: "wait"; approvalId: string; outcome: Promise<ToolAllow | ToolDeny> };
export type ToolDecision = ToolAllow | ToolDeny | ToolWait;

/** A call that ran (or failed): what the runtime reports after it. */
export interface ToolRan {
  id: string;
  name: string;
  input: unknown;
  failed: boolean;
  /** The runtime's error for a failed call, as it gave it. */
  error?: unknown;
  /** The tool's response, as the runtime gave it. */
  response?: unknown;
  agentType?: string;
  /** The session's working folder as the call ran, when the runtime says. */
  cwd?: string;
}

export interface ToolHooks {
  /** Required: decides every tool call before it runs. */
  beforeTool(call: ToolCall): Promise<ToolDecision>;
  /** After a call ran; `context` goes back to the model with its result. */
  afterTool?(ran: ToolRan): Promise<{ context?: string }>;
  /** The permission backstop: allows only a call `beforeTool` passed, with the input it passed. */
  backstop?(call: { id: string; name: string; input: Record<string, unknown> }): ToolAllow | ToolDeny;
}

export interface SessionHooks {
  /** The process started, resumed or came back from a compaction: extra context for the model. */
  sessionStarted(source: string): string;
  compacting(trigger: string): void;
  compacted(summary: string): void;
  subagentStarted(): void;
  subagentStopped(): void;
}

export type RuntimeHooks = ToolHooks & SessionHooks;

/** What a tool returns to the model. */
export interface ToolOutput {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
}

/** One of FUSHI's tools, served to the session (Claude: the in-process MCP server `fushi`). */
export interface ToolDef {
  /** The short name (`reply`); the session sees `mcp__fushi__reply`. */
  name: string;
  description: string;
  /** The arguments as a zod object shape. */
  inputSchema: z.ZodRawShape;
  // biome-ignore lint/suspicious/noExplicitAny: each tool's arguments follow its own schema.
  handler(args: any, extra: unknown): Promise<ToolOutput>;
  /** Always in the model's tool list, never deferred behind a tool search. */
  alwaysLoad?: boolean;
}

export type TurnContent = ReturnType<typeof turnContent>;
export type SystemPrompt = ReturnType<typeof systemPrompt>;

/** One user message into a session's streaming input. */
export interface TurnInput {
  content: TurnContent;
  /** The turn's content came from people other than the owner (or an alert): not the owner's own words. */
  clientComposed?: true;
  /**
   * A follow-up's ID (its inbound row's uuid): the runtime names it in a turn's consumed messages and in an
   * interrupt's receipt.
   */
  uuid?: string;
  /** A follow-up joins the running turn at its next pause (`next`), never cutting into it. */
  priority?: "next";
}

/**
 * What an interrupt left: the IDs (`TurnInput.uuid`) of messages the runtime had taken from the input but
 * not yet handed to the model, which would still run unless the process is closed.
 */
export interface InterruptReceipt {
  stillQueued: string[];
}

/** What the runtime's stream says, normalised. Subagents' messages arrive as `other`. */
export type RuntimeEvent =
  /** The process started; `ref` resumes it later. */
  | { kind: "started"; ref: string }
  | { kind: "compaction"; tokensBefore: number }
  /** Streaming: a new model message, text as it forms, a tool call starting and its input as it forms. */
  | { kind: "message_start" }
  | { kind: "text_delta"; text: string }
  | { kind: "tool_call_start"; index: number; id: string; name: string }
  | { kind: "tool_input_delta"; index: number; partial: string }
  /** A complete model message: its text and tool calls in order, and the API error it carried. */
  | {
      kind: "assistant";
      apiError?: string;
      parts: Array<
        { kind: "text"; text: string } | { kind: "tool_call"; id: string; name: string; input: unknown }
      >;
    }
  | { kind: "tool_results"; results: Array<{ toolCallId: string; content: unknown }> }
  /**
   * The turn's end. `ok`: `text` is the session's private final text ("" when none). `api_error`: the turn
   * ended on an API error, `text` its message when the runtime gave one. `error`: `text` says what failed.
   */
  | {
      kind: "turn_end";
      outcome: "ok" | "api_error" | "error";
      text?: string;
      costUsd?: number;
      usage?: unknown;
      /** The IDs (`TurnInput.uuid`) of every message this result's turn consumed, where the runtime says. */
      consumed?: string[];
    }
  /** Background work (subagents, commands) the runtime runs for the session; `ambient` tasks aren't shown. */
  | {
      kind: "task_started";
      taskId: string;
      description: string;
      background: boolean;
      ambient: boolean;
      toolUseId?: string;
      taskType?: string;
    }
  | { kind: "task_updated"; taskId: string; ended: boolean; background?: true; description?: string }
  | {
      kind: "task_ended";
      taskId: string;
      status: string;
      ambient: boolean;
      toolUseId?: string;
      outputFile?: string;
    }
  /** The level signal: the background tasks now. */
  | { kind: "background_tasks"; tasks: Array<{ taskId: string; description: string }> }
  | { kind: "state"; state: "idle" | "running" | "requires_action" }
  | { kind: "other" };

/** What a started process loaded (skills and packs: the post-start check). */
export interface LoadedSet {
  /** The skills the model is offered. */
  visible: string[];
  /** Commands that aren't built in. */
  commands: string[];
  agents: string[];
}

export interface RuntimeSessionSpec {
  sessionId: string;
  profile: SessionProfile;
  /**
   * The session's outside-content mark as this process opens (safeguards §4): it picks the profile's
   * variant (the tainted owner), whose built-ins, sandbox network, grants and environment are narrower.
   */
  outside: boolean;
  /**
   * The owner's `sessions.ownerDm.whenMarked: keep` for this session (owner decision 2026-12-13): a marked
   * process opens in the kept owner (its built-ins, network, grants and environment kept, credentials as it
   * says), not the tainted one. Absent: the tainted owner.
   */
  keep?: KeepSpec;
  paths: Paths;
  home: string;
  /** The session's scratch folder, `sessions/<id>/tmp`. */
  scratch: string;
  /** Group sessions: the empty per-session folder, `sessions/<id>/cwd`. */
  emptyCwd: string;
  coding?: CodingPlace;
  /** Owner sessions: the folders the owner granted it write access to (src/core/grants). */
  grants?: readonly string[];
  packDirs?: { bundled?: string; knowledge: readonly string[] };
  /** The owner's trusted folders (safeguards §4, expanded): no session writes in one. */
  trusted?: readonly string[];
  /**
   * T17 G6: the built-in tools the session is offered (the guard's `allowed` holds the same list); the
   * definition's own for the session's mark (`tools.builtin`) when absent. Never wider.
   */
  builtinTools?: readonly string[];
  /** FUSHI's tools: their definitions, every `mcp__fushi__*` name, and the typed code tools among them. */
  tools: { defs: readonly ToolDef[]; names: readonly string[]; codeTools: readonly string[] };
  systemPrompt: SystemPrompt;
  skillSet?: { skills: readonly string[]; plugins: readonly string[] };
  /** The process environment's inputs: the profile's policy applies to them. */
  env: {
    secrets: Secrets;
    /** Variables never passed, listed or not: FUSHI's own and every adapter module's (envshape.ts). */
    never: readonly RegExp[];
    baseEnv?: NodeJS.ProcessEnv;
    extra?: readonly string[];
    /** `sessions.env.pass`: exact names passed though their name looks like a credential. */
    pass?: readonly string[];
    /** `process.env.include`: names or globs whose value is kept though it looks secret. */
    include?: readonly string[];
    bashTimeoutMs?: number;
    tmpdir?: string;
    /**
     * The run's tag (src/core/process/tree.ts `RUN_VAR`): set in the process's environment, so everything it
     * starts carries it, and fushid's sweep finds what outlived the process by it.
     */
    run?: string;
  };
  /** The hosts the session's sandbox may reach: the network floor's private ones (safeguards §3). */
  internalHosts: readonly string[];
  /** The multi-tenant hosts its sandbox denies outright. */
  deniedHosts?: readonly string[];
  /** The session's `$TMPDIR` for its sandbox lists. */
  tmpdir?: string;
  /** Resume this earlier process (`started.ref`). */
  resume?: string;
  /** A job run's (or an eval replay's) estimated cost cap: the runtime ends the session past it. */
  maxCostUsd?: number;
  input: AsyncIterable<TurnInput>;
  hooks: RuntimeHooks;
  /** Told the new process group, so a stop can SIGKILL it and a restart can clean it up. */
  onSpawn(child: StreamingChild): void;
  stderr?(text: string): void;
}

export interface RuntimeSession extends AsyncIterable<RuntimeEvent> {
  /** The receipt, where the runtime gives one (Claude: `interrupt_receipt_v1`). */
  interrupt(): Promise<InterruptReceipt | undefined>;
  close(): void;
  stopTask(taskId: string): Promise<void>;
  /** What the started process loaded; absent when the runtime can't say (the check then passes). */
  loaded?(): Promise<LoadedSet>;
  /**
   * The running process's write scope takes these granted folders (an owner session's write grants), from
   * its next tool call on. Absent, or rejected: the process keeps the list it started with.
   */
  setWriteGrants?(folders: readonly string[]): Promise<void>;
  /**
   * The session was marked (safeguards §4 step 4): the running process's sandbox narrows to the profile's
   * tainted variant (no network, no granted folders, credentials locked) from its next command on, until the
   * process is replaced. Absent, or rejected: only the guard's per-call refusals hold until then.
   */
  narrowToTainted?(): Promise<void>;
}

/** What a failed turn tells the chat and the owner. */
export interface FailureReport {
  kind: string;
  ownerLine: string;
  groupLine: string;
  ownerNotice?: string;
  /** The account hit a usage limit. */
  usageLimit: boolean;
}

export interface AgentRuntime {
  readonly id: string;
  readonly approvalMode: ApprovalMode;
  start(spec: RuntimeSessionSpec): RuntimeSession;
  /** A failed turn's words, from the API error kind the runtime reported and the error text. */
  failure(apiError: string | undefined, text: string): FailureReport;
}
