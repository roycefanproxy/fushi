// The real Claude Code CLI (the Agent SDK's pinned binary) running Bash commands in its own sandbox, driven
// by a scripted stand-in for the Messages API on a localhost port: each reply asks for the next command, and
// the command's output comes back in the next request. No model and no network beyond localhost, so a
// `[mac]` test can check what the sandbox FUSHI configures really allows. Also a real owner session (the
// session manager running the real CLI against the scripted API) and the process helpers such tests use.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
// biome-ignore lint/style/noRestrictedImports: the point is the real CLI, not fushid's runtime port
import { type Options, type Query, query } from "@anthropic-ai/claude-agent-sdk";
import { getSession } from "../../src/core/registry/index.ts";
import type { SessionManagerOptions } from "../../src/core/sessions/manager.ts";
import { bashTmpdir } from "../../src/core/sessions/profiles.ts";
import { claudeRuntime } from "../../src/runtimes/claude/index.ts";
import { dm, type Harness, harness } from "./sessions-world.ts";

interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content?: string | Array<{ type: string; text?: string }>;
}

const textOf = (c: ToolResultBlock["content"]): string =>
  typeof c === "string" ? c : (c ?? []).map((b) => b.text ?? "").join("");

/** A tool call the scripted model makes: a Bash command, or any tool with its input. */
export type ScriptedCall = string | { tool: string; input: Record<string, unknown> };

/** One SSE reply: a text block or a tool call. */
function reply(
  res: ServerResponse,
  model: string,
  block: { text: string } | { id: string; call: ScriptedCall },
) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (type: string, data: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const tool = "call" in block;
  ev("message_start", {
    message: {
      id: `msg_${tool ? block.id : "end"}`,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  if (tool) {
    const c =
      typeof block.call === "string"
        ? { tool: "Bash", input: { command: block.call, description: "probe" } }
        : block.call;
    ev("content_block_start", {
      index: 0,
      content_block: { type: "tool_use", id: block.id, name: c.tool, input: {} },
    });
    ev("content_block_delta", {
      index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(c.input) },
    });
  } else {
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } });
  }
  ev("content_block_stop", { index: 0 });
  ev("message_delta", {
    delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  ev("message_stop", {});
  res.end();
}

/**
 * Runs `commands` one Bash call each, in order, in the real CLI under `sandbox` with `cwd`, and returns each
 * call's output as the CLI reported it to the model. `env` is the CLI's whole environment (the API
 * variables are added).
 */
export function sandboxedBash(o: {
  /** The session's `sandbox` option as fushid built it. */
  sandbox: unknown;
  cwd: string;
  env: Record<string, string>;
  commands: readonly string[];
  /** Called as each command is about to run (its permission check), with the live query. */
  before?: (index: number, q: Query) => Promise<void>;
}): Promise<string[]> {
  return realCli({ ...o, calls: o.commands });
}

/**
 * The scripted stand-in for the Messages API on a localhost port: each main-loop request gets the next of
 * `calls` as a tool call (then "done"), and each call's result, as the CLI reported it, is kept by its
 * tool-use ID (`toolu_<n>`). `before(n)`: awaited before the reply that is call `n` (or "done", at
 * `calls.length`), so a test can hold the turn open there.
 */
/** The variables that point the real CLI at the scripted API on `port`, with no other traffic. */
export const apiEnv = (port: number): Record<string, string> => ({
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
  ANTHROPIC_API_KEY: "test-key",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

export async function scriptedApi(
  calls: readonly ScriptedCall[],
  o2: { before?: (next: number) => Promise<void> | undefined } = {},
): Promise<{
  outputs: Map<string, string>;
  server: ReturnType<typeof createServer>;
  port: number;
}> {
  const o = { calls };
  const outputs = new Map<string, string>();
  let next = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => {
      body += d;
    });
    req.on("end", () => {
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      const r = JSON.parse(body) as {
        model: string;
        tools?: unknown[];
        messages: Array<{ content: unknown }>;
      };
      // Every message: a settings change mid-turn adds a message after the tool result.
      for (const m of r.messages)
        for (const b of Array.isArray(m.content) ? (m.content as ToolResultBlock[]) : [])
          if (b.type === "tool_result" && !outputs.has(b.tool_use_id))
            outputs.set(b.tool_use_id, textOf(b.content));
      // Only the main loop (it offers tools) runs the script; any side request (WebFetch's summary of a
      // page) gets a plain answer.
      if (!r.tools?.length) {
        reply(res, r.model, { text: "done" });
        return;
      }
      const i = next < o.calls.length ? next++ : o.calls.length;
      void (async () => {
        await o2.before?.(i);
        // The CLI may be gone by then (a stop, a kill): nothing to answer.
        res.on("error", () => {});
        if (res.destroyed || res.writableEnded) return;
        if (i >= o.calls.length) reply(res, r.model, { text: "done" });
        else reply(res, r.model, { id: `toolu_${i}`, call: o.calls[i] as ScriptedCall });
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return { outputs, server, port };
}

/**
 * Makes `calls` in order in the real CLI, one tool call per model reply, and returns each call's result as
 * the CLI reported it to the model. `tools` are the built-in tools offered (Bash when absent); `settings`
 * are flag settings (permission rules). `hooks` and `canUseTool` are a session's own (fushid's guard);
 * without them each call is allowed at its permission check.
 */
export async function realCli(o: {
  sandbox: unknown;
  cwd: string;
  env: Record<string, string>;
  calls: readonly ScriptedCall[];
  tools?: readonly string[];
  settings?: Options["settings"];
  hooks?: Options["hooks"];
  canUseTool?: Options["canUseTool"];
  before?: (index: number, q: Query) => Promise<void>;
  /** Further SDK options (fushid's own spawner, to know the process group). */
  extra?: Partial<Options>;
  /** Fewer results than calls is fine (a test that kills the CLI mid-call). */
  partial?: boolean;
}): Promise<string[]> {
  const { outputs, server, port } = await scriptedApi(o.calls);
  const stderr: string[] = [];
  try {
    const q = query({
      prompt: "Run the commands.",
      options: {
        cwd: o.cwd,
        tools: [...(o.tools ?? ["Bash"])],
        settingSources: [],
        ...(o.settings ? { settings: o.settings } : {}),
        ...(o.hooks ? { hooks: o.hooks } : {}),
        permissionMode: "default",
        canUseTool: async (name, input, opts) => {
          const i = Number(/^toolu_(\d+)$/.exec(opts.toolUseID)?.[1] ?? -1);
          if (o.before && i >= 0) await o.before(i, q);
          return o.canUseTool ? o.canUseTool(name, input, opts) : { behavior: "allow", updatedInput: input };
        },
        persistSession: false,
        sandbox: o.sandbox as NonNullable<Options["sandbox"]>,
        env: { ...o.env, ...apiEnv(port) },
        stderr: (d) => stderr.push(d),
        ...(o.extra ?? {}),
      },
    });
    try {
      for await (const m of q) if (m.type === "result" && m.subtype !== "success") stderr.push(m.subtype);
    } catch (err) {
      if (!o.partial) throw err;
    }
  } finally {
    server.close();
  }
  if (outputs.size !== o.calls.length && !o.partial)
    throw new Error(`the CLI made ${outputs.size} of ${o.calls.length} calls: ${stderr.join("")}`);
  return o.calls.map((_, i) => outputs.get(`toolu_${i}`) ?? "");
}

/** Whether process `pid` is alive (signal 0 reaches it). */
export const alive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** SIGKILLs `pid` and, when given, its process group `pgid`; one already gone (or invalid `<= 1`) is skipped. */
export const killAll = (pid: number, pgid: number | undefined): void => {
  const targets = [
    ...(Number.isInteger(pid) && pid > 1 ? [pid] : []),
    ...(pgid !== undefined && Number.isInteger(pgid) && pgid > 1 ? [-pgid] : []),
  ];
  for (const target of targets) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // Gone.
    }
  }
};

/**
 * A real owner session: the session manager (sessions-world's `harness`, in `home`) running the real CLI
 * against the scripted API (`scriptedApi`, with `before`), the API key passed to it. `prompt` is the owner's
 * first DM; `calls(tmp)` then gives the scripted model's tool calls, `tmp` the session's own Bash temp folder,
 * before the CLI's first request. `extra`: further session-manager options (a process clock). Returns the
 * persona and options too, for a test that starts another manager on the same home.
 */
export async function realOwnerSession(o: {
  home: string;
  prompt: string;
  calls: (tmp: string) => readonly ScriptedCall[];
  before?: (next: number) => Promise<void> | undefined;
  /** Additional fields merged under `persona.sessions` (e.g. `ownerDm`). */
  sessions?: Record<string, unknown>;
  extra?: Partial<SessionManagerOptions>;
}): Promise<{
  h: Harness;
  sid: string;
  tmp: string;
  calls: ScriptedCall[];
  api: Awaited<ReturnType<typeof scriptedApi>>;
  persona: Record<string, unknown>;
  extra: Partial<SessionManagerOptions>;
}> {
  const calls: ScriptedCall[] = [];
  const api = await scriptedApi(calls, o.before ? { before: o.before } : {});
  try {
    const persona = { sessions: { ...(o.sessions ?? {}), env: { pass: ["ANTHROPIC_API_KEY"] } } };
    const extra: Partial<SessionManagerOptions> = {
      runtime: claudeRuntime(),
      ...o.extra,
      baseEnv: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: o.home, ...apiEnv(api.port) },
    };
    const h = harness({ home: o.home, persona, extra });
    h.mgr.deliver("e1", dm(o.prompt));
    const sid = h.mgr.sessionOf("e1")?.sessionId as string;
    const tmp = bashTmpdir(h.paths, join(h.paths.sessionsDir, sid, "tmp"));
    calls.push(...o.calls(tmp));
    return { h, sid, tmp, calls, api, persona, extra };
  } catch (err) {
    api.server.close();
    throw err;
  }
}

/**
 * Ends a real owner session for good: stops it (unless it ended already), SIGKILLs its CLI's process group
 * (a soft close leaves the CLI its grace, which the harness's clock never reaches) and closes the API.
 */
export function endRealSession(w: {
  h: Harness;
  sid: string;
  api: { server: ReturnType<typeof createServer> };
}): void {
  const cli = getSession(w.h.db, w.sid)?.cliPgid;
  try {
    w.h.hub.transaction((emit) => w.h.mgr.stop(w.sid, "console", emit));
  } catch {
    // Stopped already.
  }
  if (cli !== undefined) killAll(cli, cli);
  w.api.server.close();
}
