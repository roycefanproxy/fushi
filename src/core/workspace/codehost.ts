// The code-host port (T12, walkthrough coding.md §2.4, D6): core knows two roles and their shapes, a pack
// supplies the commands. `change_open_draft` opens a draft MR for a coding session's own branch;
// `change_status` reads an MR's state. fushid runs them itself through the manifest runner (no session is
// offered a role tool) and reads one JSON object from the output: for an MR's state only `state`, `draft`
// and `sha`, so review comments and pipeline logs never reach a session (G5). No code host is named here.
import type { ToolResult } from "../manifests/run.ts";
import type { ToolRole, ToolSpec } from "../manifests/schema.ts";

export interface DraftMr {
  url: string;
  id?: string;
  draft: boolean;
  sha: string;
}

export interface MrStatus {
  state: "opened" | "merged" | "closed";
  draft?: boolean;
  sha?: string;
}

export type HostAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; kind: "no_tool" | "failed" | "refused"; reason: string; url?: string };

export interface CodeHostOptions {
  tools: () => readonly ToolSpec[];
  run: (
    spec: ToolSpec,
    input: unknown,
    ctx: { sessionId: string; signal: AbortSignal },
  ) => Promise<ToolResult>;
}

const URL_RE = /^https?:\/\/\S{1,490}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;

export class CodeHost {
  readonly #o: CodeHostOptions;

  constructor(o: CodeHostOptions) {
    this.#o = o;
  }

  tool(role: ToolRole): ToolSpec | undefined {
    return this.#o.tools().find((t) => t.role === role);
  }

  /** Opens a draft MR; recorded by the caller only when the answer says draft, with a URL and a tip. */
  async openDraft(
    a: { repo: string; branch: string; target: string; title: string; description: string },
    ctx: { sessionId: string; signal: AbortSignal },
  ): Promise<HostAnswer<DraftMr>> {
    const spec = this.tool("change_open_draft");
    if (!spec) return { ok: false, kind: "no_tool", reason: "no PR tool is installed" };
    const out = await this.#run(spec, a, ctx);
    if (!out.ok) return out;
    const o = out.value;
    const url = typeof o.url === "string" && URL_RE.test(o.url) ? o.url : undefined;
    const sha = typeof o.sha === "string" && SHA_RE.test(o.sha) ? o.sha : undefined;
    if (o.draft !== true || !url || !sha)
      return {
        ok: false,
        kind: "refused",
        reason:
          o.draft !== true
            ? "the answer isn't a draft PR"
            : !url
              ? "the answer has no PR URL"
              : "the answer has no tip",
        ...(url ? { url } : {}),
      };
    return {
      ok: true,
      value: {
        url,
        draft: true,
        sha,
        ...(typeof o.id === "string" || typeof o.id === "number" ? { id: String(o.id).slice(0, 100) } : {}),
      },
    };
  }

  /** An MR's state: only `state`, `draft` and `sha` are read. */
  async status(
    a: { repo: string; url: string },
    ctx: { sessionId: string; signal: AbortSignal },
  ): Promise<HostAnswer<MrStatus>> {
    const spec = this.tool("change_status");
    if (!spec) return { ok: false, kind: "no_tool", reason: "no PR status tool is installed" };
    const out = await this.#run(spec, a, ctx);
    if (!out.ok) return out;
    const o = out.value;
    if (o.state !== "opened" && o.state !== "merged" && o.state !== "closed")
      return { ok: false, kind: "refused", reason: "the answer has no state (opened, merged or closed)" };
    return {
      ok: true,
      value: {
        state: o.state,
        ...(typeof o.draft === "boolean" ? { draft: o.draft } : {}),
        ...(typeof o.sha === "string" && SHA_RE.test(o.sha) ? { sha: o.sha } : {}),
      },
    };
  }

  async #run(
    spec: ToolSpec,
    input: unknown,
    ctx: { sessionId: string; signal: AbortSignal },
  ): Promise<HostAnswer<Record<string, unknown>>> {
    let r: ToolResult;
    try {
      r = await this.#o.run(spec, input, ctx);
    } catch (err) {
      return { ok: false, kind: "failed", reason: (err as Error).message.slice(0, 300) };
    }
    if (r.outcome !== "ok")
      return { ok: false, kind: "failed", reason: (r.reason ?? r.outcome).slice(0, 300) };
    const parsed = jsonObject(r.text);
    if (!parsed) return { ok: false, kind: "refused", reason: "the answer isn't one JSON object" };
    return { ok: true, value: parsed };
  }
}

/** One JSON object from a tool's output (the last non-empty line when the whole text isn't one). */
export function jsonObject(text: string): Record<string, unknown> | undefined {
  const tries = [text.trim(), text.trim().split("\n").at(-1)?.trim() ?? ""];
  for (const t of tries) {
    try {
      const v = JSON.parse(t) as unknown;
      if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {}
  }
  return undefined;
}
