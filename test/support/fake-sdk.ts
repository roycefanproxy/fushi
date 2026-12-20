// A fake Agent SDK for session tests, behind the Claude runtime (src/runtimes/claude): `query()` returns a
// FakeQuery the test drives (it emits SDK messages, reads the prompts fushid pushed, calls the hooks and
// canUseTool the session registered, and calls the in-process tools). Nothing here starts a process or
// opens a connection.
import { UNSENT_NUDGE } from "../../src/core/sessions/manager.ts";
import type {
  HookInput,
  HookJSONOutput,
  Options,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "../../src/runtimes/claude/sdk.ts";
import { settle } from "./clock.ts";

const UNSENT_NUDGE_PREFIX = UNSENT_NUDGE.slice(0, 40);

type ToolDef = {
  name: string;
  handler: (
    args: unknown,
    extra: unknown,
  ) => Promise<{
    content: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
    isError?: boolean;
  }>;
};

export class FakeQuery {
  readonly options: Options;
  readonly prompts: SDKUserMessage[] = [];
  interrupts = 0;
  closed = false;
  /** Task IDs `stopTask` was called with. */
  readonly stoppedTasks: string[] = [];
  readonly #queue: SDKMessage[] = [];
  #wake: (() => void) | undefined;
  #ended = false;
  #error: Error | undefined;

  /** fushid's "nobody saw that" notes this query got (each answered with an empty success). */
  unsentNudges = 0;

  constructor(params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) {
    this.options = params.options;
    void (async () => {
      for await (const m of params.prompt) {
        this.prompts.push(m);
        // Like a model that meant its text as a private note: it does nothing and the turn ends.
        if (typeof m.message.content === "string" && m.message.content.startsWith(UNSENT_NUDGE_PREFIX)) {
          this.unsentNudges++;
          this.emit(success());
        }
      }
    })();
  }

  emit(...messages: SDKMessage[]): void {
    this.#queue.push(...messages);
    this.#wake?.();
  }

  end(): void {
    this.#ended = true;
    this.#wake?.();
  }

  fail(err: Error): void {
    this.#error = err;
    this.#wake?.();
  }

  async next(): Promise<IteratorResult<SDKMessage, void>> {
    for (;;) {
      const m = this.#queue.shift();
      if (m) return { value: m, done: false };
      if (this.#error) throw this.#error;
      if (this.#ended) return { value: undefined, done: true };
      await new Promise<void>((r) => {
        this.#wake = r;
      });
      this.#wake = undefined;
    }
  }

  async return(): Promise<IteratorResult<SDKMessage, void>> {
    this.end();
    return { value: undefined, done: true };
  }

  async throw(e: unknown): Promise<IteratorResult<SDKMessage, void>> {
    throw e;
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  /** The interrupt receipt this query answers with (`interrupt_receipt_v1`); undefined: an older CLI. */
  receipt: { still_queued: string[] } | undefined;

  async interrupt(): Promise<{ still_queued: string[] } | undefined> {
    this.interrupts++;
    return this.receipt;
  }

  close(): void {
    this.closed = true;
    this.end();
  }

  async stopTask(taskId: string): Promise<void> {
    this.stoppedTasks.push(taskId);
  }

  /** Flag settings fushid sent the running process (an owner session's write grants), in order. */
  readonly flagSettings: Array<Record<string, unknown>> = [];
  /** `applyFlagSettings` fails (an older CLI): fushid falls back to a new process. */
  refuseFlagSettings = false;

  async applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    if (this.refuseFlagSettings) throw new Error("apply_flag_settings is not supported");
    this.flagSettings.push(settings);
  }

  /** Calls the first matcher's first hook of `event`, as the CLI would. */
  async hook(
    event: string,
    input: Record<string, unknown>,
    toolUseId?: string,
    signal = new AbortController().signal,
  ): Promise<HookJSONOutput> {
    const matchers = this.options.hooks?.[event as keyof NonNullable<Options["hooks"]>];
    const fn = matchers?.[0]?.hooks[0];
    if (!fn) throw new Error(`no ${event} hook`);
    const base = { session_id: "sdk-1", transcript_path: "/tmp/t.jsonl", cwd: this.options.cwd ?? "/" };
    return fn({ ...base, hook_event_name: event, ...input } as unknown as HookInput, toolUseId, { signal });
  }

  /** A PreToolUse call: the hook's decision and reason. */
  async pre(
    tool: string,
    toolInput: unknown,
    toolUseId: string,
    extra: Record<string, unknown> = {},
    signal?: AbortSignal,
  ) {
    const out = (await this.hook(
      "PreToolUse",
      { tool_name: tool, tool_input: toolInput, tool_use_id: toolUseId, ...extra },
      toolUseId,
      signal,
    )) as {
      hookSpecificOutput?: {
        permissionDecision?: string;
        permissionDecisionReason?: string;
        updatedInput?: unknown;
      };
    };
    return out.hookSpecificOutput ?? {};
  }

  async canUse(tool: string, input: Record<string, unknown>, toolUseID: string): Promise<PermissionResult> {
    const fn = this.options.canUseTool;
    if (!fn) throw new Error("no canUseTool");
    return (await fn(tool, input, {
      signal: new AbortController().signal,
      toolUseID,
      requestId: "r1",
    })) as PermissionResult;
  }

  /** Calls one of the session's `fushi` tools by its short name. */
  async tool(
    name: string,
    args: unknown,
  ): Promise<{
    text: string;
    isError: boolean;
    content: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
  }> {
    const server = this.options.mcpServers?.fushi as unknown as { instance: { tools: ToolDef[] } };
    const t = server.instance.tools.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    const r = await t.handler(args, {});
    const text = r.content.flatMap((c) => (typeof c.text === "string" ? [c.text] : [])).join("\n");
    return { text, isError: r.isError === true, content: r.content };
  }

  toolNames(): string[] {
    const server = this.options.mcpServers?.fushi as unknown as { instance: { tools: ToolDef[] } };
    return server.instance.tools.map((t) => t.name);
  }
}

/** What a started session reports about its skills (skills and packs: the post-start check). */
export interface LoadedReport {
  visible: readonly string[];
  commands?: ReadonlyArray<{ name: string; builtin?: boolean }>;
  agents?: readonly string[];
}

export class FakeSdk {
  readonly queries: FakeQuery[] = [];
  /** When set, every query answers `getContextUsage`, `supportedCommands` and `supportedAgents` from it. */
  report: LoadedReport | undefined;

  readonly query = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): Query => {
    const q = new FakeQuery(params);
    this.queries.push(q);
    const r = this.report;
    if (r)
      Object.assign(q, {
        getContextUsage: async () => ({
          skills: {
            totalSkills: r.visible.length,
            includedSkills: r.visible.length,
            tokens: 0,
            skillFrontmatter: r.visible.map((name) => ({ name, source: "plugin", tokens: 1 })),
          },
        }),
        supportedCommands: async () =>
          (r.commands ?? r.visible.map((name) => ({ name }))).map((c) => ({
            description: "",
            argumentHint: "",
            ...c,
          })),
        supportedAgents: async () =>
          (r.agents ?? ["claude", "general-purpose", "Explore", "Plan", "statusline-setup"]).map((name) => ({
            name,
            description: "",
          })),
      });
    return q as unknown as Query;
  };

  readonly createSdkMcpServer = (o: { name: string; tools?: unknown[] }) =>
    ({ type: "sdk", name: o.name, instance: { tools: o.tools ?? [] } }) as never;

  get last(): FakeQuery {
    const q = this.queries.at(-1);
    if (!q) throw new Error("no query yet");
    return q;
  }
}

// ---- SDK messages ----

const uuid = () => crypto.randomUUID() as `${string}-${string}-${string}-${string}-${string}`;

export const init = (sessionId = "sdk-1"): SDKMessage =>
  ({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    uuid: uuid(),
    tools: [],
    mcp_servers: [],
    model: "opus",
    permissionMode: "default",
    cwd: "/",
    apiKeySource: "none",
    slash_commands: [],
    claude_code_version: "x",
  }) as unknown as SDKMessage;

export const success = (text = ""): SDKMessage =>
  ({
    type: "result",
    subtype: "success",
    result: text,
    is_error: false,
    session_id: "sdk-1",
    uuid: uuid(),
  }) as unknown as SDKMessage;

export const failure = (errors: string[] = ["boom"]): SDKMessage =>
  ({
    type: "result",
    subtype: "error_during_execution",
    errors,
    is_error: true,
    session_id: "sdk-1",
    uuid: uuid(),
  }) as unknown as SDKMessage;

export const assistant = (blocks: unknown[], parent: string | null = null): SDKMessage =>
  ({
    type: "assistant",
    message: { role: "assistant", content: blocks },
    parent_tool_use_id: parent,
    session_id: "sdk-1",
    uuid: uuid(),
  }) as unknown as SDKMessage;

export const toolResult = (toolUseId: string, text: string): SDKMessage =>
  ({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content: [{ type: "text", text }] }],
    },
    parent_tool_use_id: null,
    session_id: "sdk-1",
    uuid: uuid(),
  }) as unknown as SDKMessage;

export const streamEvent = (event: unknown, parent: string | null = null): SDKMessage =>
  ({
    type: "stream_event",
    event,
    parent_tool_use_id: parent,
    session_id: "sdk-1",
    uuid: uuid(),
  }) as unknown as SDKMessage;

export const compactBoundary = (): SDKMessage =>
  ({
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: { trigger: "manual", pre_tokens: 120000 },
    session_id: "sdk-1",
    uuid: uuid(),
  }) as unknown as SDKMessage;

/** Waits until `fn` holds, letting promises and immediates run. */
export async function until(fn: () => boolean, rounds = 200): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (fn()) return;
    await settle(2);
  }
  throw new Error("condition never held");
}

// ---- Background tasks (the CLI's task bookkeeping) ----

/** A task the CLI started: a subagent (`local_agent`) or a Bash command (`local_bash`). */
export const taskStarted = (
  taskId: string,
  o: {
    background?: boolean;
    type?: string;
    description?: string;
    toolUseId?: string;
    ambient?: boolean;
  } = {},
): SDKMessage =>
  ({
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    tool_use_id: o.toolUseId ?? `tu-${taskId}`,
    description: o.description ?? `task ${taskId}`,
    task_type: o.type ?? "local_agent",
    is_backgrounded: o.background ?? true,
    ...(o.ambient ? { ambient: true } : {}),
    session_id: "sdk-1",
    uuid: uuid(),
  }) as unknown as SDKMessage;

/** A task settled: the CLI's `<task-notification>` bookend. */
export const taskNotification = (
  taskId: string,
  status: "completed" | "failed" | "stopped" = "completed",
  o: { toolUseId?: string; outputFile?: string } = {},
): SDKMessage =>
  ({
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    tool_use_id: o.toolUseId ?? `tu-${taskId}`,
    status,
    output_file: o.outputFile ?? `/tmp/${taskId}.out`,
    summary: `${taskId} ${status}`,
    session_id: "sdk-1",
    uuid: uuid(),
  }) as unknown as SDKMessage;

/** The level signal: every live background task after a change. */
export const backgroundTasks = (taskIds: string[]): SDKMessage =>
  ({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: taskIds.map((id) => ({ task_id: id, task_type: "local_agent", description: `task ${id}` })),
    session_id: "sdk-1",
    uuid: uuid(),
  }) as unknown as SDKMessage;

export const sessionState = (state: "idle" | "running" | "requires_action"): SDKMessage =>
  ({
    type: "system",
    subtype: "session_state_changed",
    state,
    session_id: "sdk-1",
    uuid: uuid(),
  }) as unknown as SDKMessage;
