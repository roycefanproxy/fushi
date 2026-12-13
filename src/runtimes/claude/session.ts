// The Claude Agent SDK behind the runtime port (T20, docs/m0/walkthroughs/runtime.md): one SDK `query()`
// per process of a session, with streaming input (one SDK user message per `TurnInput`), the profile's
// options (./options.ts: sandbox, settings, skills and plugins, env and spawn), the port's hooks as SDK
// hooks (./hooks.ts), FUSHI's tools as the in-process MCP server `fushi`, and the stream normalised
// (./events.ts). Approvals are held in the `PreToolUse` hook: `hold`.
import { join } from "node:path";
import {
  createSdkMcpServer,
  type McpServerConfig,
  type Options,
  type Query,
  type SDKUserMessage,
  query as sdkQuery,
  tool as sdkTool,
} from "@anthropic-ai/claude-agent-sdk";
import { developerToolDirs } from "../../core/process/devtools.ts";
import type {
  AgentRuntime,
  InterruptReceipt,
  LoadedSet,
  RuntimeEvent,
  RuntimeSession,
  RuntimeSessionSpec,
  ToolDef,
  TurnInput,
} from "../../core/runtime/port.ts";
import { cliTmpRootOf, codingReads, MCP_SERVER } from "../../core/sessions/profiles.ts";
import { claudeCodeSpawner, sessionEnv } from "./env.ts";
import { normalise } from "./events.ts";
import { claudeFailure } from "./failure.ts";
import { claudeToolHooks, sessionHooks } from "./hooks.ts";
import { type ClaudeProfileInput, sessionOptions } from "./options.ts";

/** The SDK calls a session uses (tests pass the fake SDK). */
export interface ClaudeSdk {
  query: (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;
  createSdkMcpServer: typeof createSdkMcpServer;
}

export interface ClaudeRuntime extends AgentRuntime {
  readonly sdk: ClaudeSdk;
}

/** The SDK user message of one turn input. */
export function sdkUserMessage(i: TurnInput): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: i.content },
    parent_tool_use_id: null,
    ...(i.clientComposed ? { client_composed: true as const } : {}),
    ...(i.uuid ? { uuid: i.uuid as `${string}-${string}-${string}-${string}-${string}` } : {}),
    ...(i.priority ? { priority: i.priority } : {}),
  };
}

async function* sdkInput(input: AsyncIterable<TurnInput>): AsyncGenerator<SDKUserMessage> {
  for await (const i of input) yield sdkUserMessage(i);
}

export function claudeRuntime(o: { sdk?: ClaudeSdk } = {}): ClaudeRuntime {
  const sdk = o.sdk ?? { query: sdkQuery as ClaudeSdk["query"], createSdkMcpServer };
  // One MCP server per tool set: a session's tools are built once and reused across its processes.
  const servers = new WeakMap<readonly ToolDef[], McpServerConfig>();
  const serverFor = (defs: readonly ToolDef[]): McpServerConfig => {
    let server = servers.get(defs);
    if (!server) {
      server = sdk.createSdkMcpServer({
        name: MCP_SERVER,
        version: "1.0.0",
        tools: defs.map((d) =>
          sdkTool(
            d.name,
            d.description,
            d.inputSchema,
            d.handler as Parameters<typeof sdkTool>[3],
            d.alwaysLoad ? { alwaysLoad: true } : {},
          ),
        ),
      });
      servers.set(defs, server);
    }
    return server;
  };
  return {
    id: "claude",
    approvalMode: "hold",
    sdk,
    failure: claudeFailure,
    start(spec: RuntimeSessionSpec): RuntimeSession {
      const env = {
        profile: spec.profile,
        outside: spec.outside,
        ...(spec.keep ? { keep: spec.keep } : {}),
        secrets: spec.env.secrets,
        claudeConfigDir: spec.paths.claudeConfigDir,
        ...(spec.env.bashTimeoutMs !== undefined ? { bashTimeoutMs: spec.env.bashTimeoutMs } : {}),
        ...(spec.env.tmpdir !== undefined ? { tmpdir: spec.env.tmpdir } : {}),
        ...(spec.env.run !== undefined ? { run: spec.env.run } : {}),
        // Safeguards §2.3 and §3 (no shared /tmp): an owner or restricted coding session's CLI keeps its
        // per-command files in the session's own short shell $TMPDIR. With a long one the CLI falls back to the
        // shared /tmp/claude-<uid>, and makes it writable to the session's commands (profiles.ts `codingCliTmp`).
        cliTmpRoot: cliTmpRootOf(spec, spec.home),
        // Safeguards §2.3: a restricted coding session's tools read no config in the owner's home.
        ...(spec.coding && codingReads(spec, spec.home)
          ? { configHome: join(spec.scratch, "config"), devToolDirs: developerToolDirs() }
          : {}),
        ...(spec.env.baseEnv ? { baseEnv: spec.env.baseEnv } : {}),
        ...(spec.env.extra ? { extra: spec.env.extra } : {}),
        ...(spec.env.pass?.length ? { pass: spec.env.pass } : {}),
        ...(spec.env.include?.length ? { include: spec.env.include } : {}),
        never: spec.env.never,
      };
      const tools = claudeToolHooks(spec.hooks);
      const base: ClaudeProfileInput = {
        profile: spec.profile,
        outside: spec.outside,
        ...(spec.keep ? { keep: spec.keep } : {}),
        paths: spec.paths,
        scratch: spec.scratch,
        emptyCwd: spec.emptyCwd,
        ...(spec.packDirs ? { packDirs: spec.packDirs } : {}),
        ...(spec.coding ? { coding: spec.coding } : {}),
        ...(spec.trusted?.length ? { trusted: spec.trusted } : {}),
        ...(spec.builtinTools ? { builtinTools: spec.builtinTools } : {}),
        fushiTools: spec.tools.names,
        codeTools: spec.tools.codeTools,
        mcpServer: serverFor(spec.tools.defs),
        hooks: sessionHooks(spec.hooks, tools),
        canUseTool: tools.canUseTool,
        systemPrompt: spec.systemPrompt,
        ...(spec.skillSet ? { skillSet: spec.skillSet } : {}),
        env: sessionEnv(env),
        spawn: claudeCodeSpawner({ ...env, onSpawn: spec.onSpawn }),
        abortController: new AbortController(),
        ...(spec.resume ? { resume: spec.resume } : {}),
        internalHosts: spec.internalHosts,
        ...(spec.deniedHosts ? { deniedHosts: spec.deniedHosts } : {}),
        ...(spec.tmpdir !== undefined ? { tmpdir: spec.tmpdir } : {}),
        ...(spec.stderr ? { stderr: spec.stderr } : {}),
      };
      const input = (grants: readonly string[] | undefined) => (grants ? { ...base, grants } : base);
      const options = sessionOptions(input(spec.grants), spec.home);
      // A job run's estimated cost cap (T13): the SDK ends the query past it.
      if (spec.maxCostUsd !== undefined) options.maxBudgetUsd = spec.maxCostUsd;
      // An owner session's write grants, live: the same builder's sandbox for the new folders, sent as flag
      // settings. The CLI applies a flag-settings `sandbox` to the next command it runs, also while a call
      // waits in the guard's hook (probe 2026-11-18, Agent SDK 0.3.318; the `[mac]` test in
      // test/write-grants.test.ts), so a granted folder is writable by the held call itself and a revoked one
      // is closed again. Only `sandbox` is sent: the file tools are held to the same lists by the guard.
      const scope = (grants: readonly string[]) => sessionOptions(input(grants), spec.home).sandbox;
      // Safeguards §4 step 4, narrowing live: at the mark, the marked variant's sandbox (the tainted owner's:
      // no network, no granted folders, credentials locked; the kept owner's: credentials locked) for the
      // commands the running process starts until it is replaced.
      // The kept owner keeps the folders its process was granted (owner decision 2026-12-13).
      const tainted = () =>
        sessionOptions({ ...input(spec.keep ? spec.grants : undefined), outside: true }, spec.home).sandbox;
      return new ClaudeSession(sdk.query({ prompt: sdkInput(spec.input), options }), scope, tainted);
    },
  };
}

type WriteScope = (grants: readonly string[]) => Options["sandbox"];

class ClaudeSession implements RuntimeSession {
  readonly #q: Query;
  readonly #scope: WriteScope;
  readonly #tainted: () => Options["sandbox"];
  /** Narrowed at the mark: a later grant change can't widen this process again. */
  #narrowed = false;
  readonly loaded?: () => Promise<LoadedSet>;

  constructor(q: Query, scope: WriteScope, tainted: () => Options["sandbox"]) {
    this.#q = q;
    this.#scope = scope;
    this.#tainted = tainted;
    // Skills and packs: what the process loaded. An SDK without these calls (a test fake) can't say.
    const port = q as Partial<Pick<Query, "getContextUsage" | "supportedCommands" | "supportedAgents">>;
    const { getContextUsage, supportedCommands, supportedAgents } = port;
    if (getContextUsage && supportedCommands && supportedAgents)
      this.loaded = async () => {
        const [usage, commands, agents] = await Promise.all([
          getContextUsage.call(q),
          supportedCommands.call(q),
          supportedAgents.call(q),
        ]);
        return {
          visible: (usage.skills?.skillFrontmatter ?? []).map((s) => s.name),
          commands: commands.filter((c) => c.builtin !== true).map((c) => c.name),
          agents: agents.map((a) => a.name),
        };
      };
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {
    for await (const m of this.#q) yield normalise(m);
  }

  async interrupt(): Promise<InterruptReceipt | undefined> {
    const r = (await this.#q.interrupt()) as { still_queued?: unknown } | undefined;
    // An older CLI answers with no receipt: what it still holds is unknown.
    if (!r || !Array.isArray(r.still_queued)) return undefined;
    return { stillQueued: r.still_queued.filter((u): u is string => typeof u === "string") };
  }

  close(): void {
    this.#q.close();
  }

  stopTask(taskId: string): Promise<void> {
    return this.#q.stopTask(taskId);
  }

  async setWriteGrants(folders: readonly string[]): Promise<void> {
    if (this.#narrowed) throw new Error("this process was narrowed at the session's mark");
    await this.#apply(this.#scope(folders));
  }

  async narrowToTainted(): Promise<void> {
    this.#narrowed = true;
    await this.#apply(this.#tainted());
  }

  async #apply(sandbox: Options["sandbox"]): Promise<void> {
    const apply = (this.#q as Partial<Pick<Query, "applyFlagSettings">>).applyFlagSettings;
    if (!apply) throw new Error("this runtime can't change a running session's sandbox");
    await apply.call(this.#q, { sandbox } as Parameters<Query["applyFlagSettings"]>[0]);
  }
}
