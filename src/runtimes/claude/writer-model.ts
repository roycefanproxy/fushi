// The clean writers (owner decision 2026-12-19, clean writers §1) on the Claude Agent SDK: one plain `query()`
// per job, with the router's sealed host options (no settings files, no skills, plugins or subagents, no
// persistence, auto memory off, fushid's basic environment: no owner token or credential variable) and the
// job's own tools as the only tool server, `writer` (in-process: fushid's handlers). Every built-in tool is
// left out and denied by rule (`WRITER_DENIED_BUILTINS`: the shell, file reads and writes, the web, subagents,
// skills, tool search), and any call but the job's own tools is refused (`canUseTool`), so a writer has no
// network, no credentials and no outflows. No `sessions` row: nothing is kept.
import { mkdirSync } from "node:fs";
import {
  createSdkMcpServer,
  type Options,
  type Query,
  type SDKMessage,
  query as sdkQuery,
  tool as sdkTool,
} from "@anthropic-ai/claude-agent-sdk";
import type { ToolDef } from "../../core/runtime/port.ts";
import { MODEL_TIERS } from "../../core/sessions/profiles.ts";
import {
  WRITER_DENIED_BUILTINS,
  WRITER_SERVER,
  type WriterModel,
  type WriterReply,
  type WriterRunInput,
  writerToolName,
} from "../../core/writers/model.ts";
import { type RouterOptionsInput, routerOptions } from "./route-model.ts";

/** A writer's host options: the router's sealed ones, no tools of their own, every built-in denied. */
export function writerOptions(i: RouterOptionsInput): Options {
  // The router's output schema and instructions are its own: a writer's come with its job.
  const { outputFormat: _router, systemPrompt: _prompt, ...base } = routerOptions(i);
  return {
    ...base,
    tools: [],
    allowedTools: [],
    disallowedTools: [...WRITER_DENIED_BUILTINS],
    mcpServers: {},
    strictMcpConfig: true,
    settingSources: [],
    permissionMode: "dontAsk",
    canUseTool: async () => ({ behavior: "deny", message: "a writer has only its job's tools" }),
    thinking: { type: "adaptive" },
    persistSession: false,
    skills: [],
    agents: {},
    plugins: [],
    settings: {
      autoMemoryEnabled: false,
      autoDreamEnabled: false,
      permissions: { deny: [...WRITER_DENIED_BUILTINS] },
    },
  };
}

/** One job's options: the base, its profile's instructions, model and limits, and its tools as `writer`. */
export function writerJobOptions(
  base: Options,
  run: Pick<WriterRunInput, "profile" | "tools">,
  make: { createSdkMcpServer: typeof createSdkMcpServer } = { createSdkMcpServer },
): Options {
  const names = run.tools.map((t) => writerToolName(t.name));
  const tier = MODEL_TIERS[run.profile.tier];
  return {
    ...base,
    mcpServers: {
      [WRITER_SERVER]: make.createSdkMcpServer({
        name: WRITER_SERVER,
        version: "1.0.0",
        tools: run.tools.map(sdkToolOf),
      }),
    },
    // Pre-allowed (`dontAsk`): nothing waits for a tap, and anything else reaches `canUseTool`, which denies.
    allowedTools: names,
    systemPrompt: { type: "custom", prompt: run.profile.instructions },
    model: tier.model,
    ...(tier.fallbackModel ? { fallbackModel: tier.fallbackModel } : {}),
    effort: tier.effort,
    maxTurns: run.profile.limits.maxTurns,
    maxBudgetUsd: run.profile.limits.budgetUsd,
  };
}

function sdkToolOf(d: ToolDef) {
  return sdkTool(d.name, d.description, d.inputSchema, d.handler as Parameters<typeof sdkTool>[3]);
}

export interface SdkWriterModelOptions {
  /** Host-level options (`writerOptions`), read at each job. */
  options: () => Options;
  /** The empty folder its runs start in. */
  cwd: string;
  query?: (params: { prompt: string; options: Options }) => Query;
  createSdkMcpServer?: typeof createSdkMcpServer;
}

export class SdkWriterModel implements WriterModel {
  readonly model = MODEL_TIERS.deep.model;
  readonly #o: SdkWriterModelOptions;

  constructor(o: SdkWriterModelOptions) {
    this.#o = o;
    mkdirSync(o.cwd, { recursive: true, mode: 0o700 });
  }

  async write(input: WriterRunInput): Promise<WriterReply> {
    const started = Date.now();
    if (input.signal.aborted) return { ok: false, reason: "stopped", ms: 0 };
    const ac = new AbortController();
    const stop = () => ac.abort();
    input.signal.addEventListener("abort", stop, { once: true });
    const q = (this.#o.query ?? ((p) => sdkQuery(p)))({
      prompt: input.prompt,
      options: {
        ...writerJobOptions(this.#o.options(), input, {
          createSdkMcpServer: this.#o.createSdkMcpServer ?? createSdkMcpServer,
        }),
        cwd: this.#o.cwd,
        abortController: ac,
      },
    });
    try {
      for await (const m of q as AsyncIterable<SDKMessage>) {
        if (m.type !== "result") continue;
        const costUsd = typeof m.total_cost_usd === "number" ? { costUsd: m.total_cost_usd } : {};
        if (m.subtype === "success") return { ok: true, ms: Date.now() - started, ...costUsd };
        return {
          ok: false,
          reason: "error",
          detail: (m.errors ?? []).join("; ") || m.subtype,
          ms: Date.now() - started,
          ...costUsd,
        };
      }
      return ac.signal.aborted
        ? { ok: false, reason: "stopped", ms: Date.now() - started }
        : { ok: false, reason: "error", detail: "no result", ms: Date.now() - started };
    } catch (err) {
      return ac.signal.aborted
        ? { ok: false, reason: "stopped", ms: Date.now() - started }
        : { ok: false, reason: "error", detail: (err as Error).message, ms: Date.now() - started };
    } finally {
      input.signal.removeEventListener("abort", stop);
      try {
        q.close();
      } catch {}
    }
  }
}
