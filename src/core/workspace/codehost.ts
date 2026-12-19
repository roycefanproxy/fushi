// The code-host port (T12, walkthrough coding.md §2.4, D6): core knows three roles and their shapes, a pack
// supplies the commands. `change_open_draft` opens an MR for a coding session's own branch, a draft or ready
// for review (owner decision 2026-12-19: the session chooses); `change_status` reads an MR's state;
// `change_update` changes an open MR's title, description or draft state. fushid runs them itself through
// the manifest runner (no session is offered a role tool), fills in where the change is (the repo, its path
// on the code host, the recorded MR), passes only the arguments the tool declares, and reads one JSON object
// from the output: for an MR's state only `state`, `draft` and `sha`, so review comments and pipeline logs
// never reach a session (G5). No code host is named here.
import type { ToolResult } from "../manifests/run.ts";
import { ROLE_ARGS, type ToolRole, type ToolSpec } from "../manifests/schema.ts";

export interface OpenedMr {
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

/** What an update's answer (or the state read back after it) says. */
export interface UpdatedMr {
  draft?: boolean;
  sha?: string;
}

export type HostAnswer<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      /** `unsupported`: refused before anything ran (the tool can't do what was asked). */
      kind: "no_tool" | "failed" | "refused" | "unsupported";
      reason: string;
      url?: string;
    };

/** Where a change is: the repo's ID (its read path for `{repo}`) and its path on the code host. */
export interface Where {
  repo: string;
  /** From the repo's `remote` (`remotePathOf`); undefined for a repo without one. */
  remotePath?: string | undefined;
}

export interface CodeHostOptions {
  tools: () => readonly ToolSpec[];
  run: (
    spec: ToolSpec,
    input: unknown,
    ctx: { sessionId: string; signal: AbortSignal },
  ) => Promise<ToolResult>;
}

type Ctx = { sessionId: string; signal: AbortSignal };

const URL_RE = /^https?:\/\/\S{1,490}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;
const word = (draft: boolean) => (draft ? "draft" : "ready");

/** What fushid can't fill in for an argument the tool declares, as the reason. */
const MISSING: Record<string, string> = {
  remotePath: "the repo's remote names no path on the code host",
  id: "the PR's ID isn't recorded",
  url: "the PR's URL isn't recorded",
};

export class CodeHost {
  readonly #o: CodeHostOptions;

  constructor(o: CodeHostOptions) {
    this.#o = o;
  }

  tool(role: ToolRole): ToolSpec | undefined {
    return this.#o.tools().find((t) => t.role === role);
  }

  /**
   * Opens an MR, a draft or ready for review as asked; recorded by the caller only when the answer has a URL
   * and a tip and says the draft state asked for. An answer without the tip or the draft flag is completed by
   * the status tool, when one is installed. A tool without a `draft` argument opens drafts only.
   */
  async open(
    a: Where & { branch: string; target: string; title: string; description: string; draft: boolean },
    ctx: Ctx,
  ): Promise<HostAnswer<OpenedMr>> {
    const spec = this.tool("change_open_draft");
    if (!spec) return { ok: false, kind: "no_tool", reason: "no PR tool is installed" };
    if (!a.draft && !Object.hasOwn(spec.args, "draft"))
      return { ok: false, kind: "unsupported", reason: "the installed PR tool opens drafts only" };
    const out = await this.#call(spec, "change_open_draft", { ...a, draft: String(a.draft) }, ctx);
    if (!out.ok) return out;
    const o = out.value;
    const url = typeof o.url === "string" && URL_RE.test(o.url) ? o.url : undefined;
    if (!url) return { ok: false, kind: "refused", reason: "the answer has no PR URL" };
    let sha = shaOf(o.sha);
    let draft = typeof o.draft === "boolean" ? o.draft : undefined;
    if ((sha === undefined || draft === undefined) && this.tool("change_status")) {
      const s = await this.status({ repo: a.repo, remotePath: a.remotePath, url }, ctx);
      if (s.ok) {
        sha ??= s.value.sha;
        draft ??= s.value.draft;
      }
    }
    if (draft !== a.draft)
      return {
        ok: false,
        kind: "refused",
        reason:
          draft === undefined
            ? "the answer doesn't say whether the PR is a draft"
            : `the tool opened a ${word(draft)} PR, not the ${word(a.draft)} one asked for`,
        url,
      };
    if (!sha) return { ok: false, kind: "refused", reason: "the answer has no tip", url };
    return {
      ok: true,
      value: {
        url,
        draft,
        sha,
        ...(typeof o.id === "string" || typeof o.id === "number" ? { id: String(o.id).slice(0, 100) } : {}),
      },
    };
  }

  /** An MR's state: only `state`, `draft` and `sha` are read. */
  async status(a: Where & { url: string }, ctx: Ctx): Promise<HostAnswer<MrStatus>> {
    const spec = this.tool("change_status");
    if (!spec) return { ok: false, kind: "no_tool", reason: "no PR status tool is installed" };
    const out = await this.#call(spec, "change_status", { ...a }, ctx);
    if (!out.ok) return out;
    const o = out.value;
    if (o.state !== "opened" && o.state !== "merged" && o.state !== "closed")
      return { ok: false, kind: "refused", reason: "the answer has no state (opened, merged or closed)" };
    return {
      ok: true,
      value: {
        state: o.state,
        ...(typeof o.draft === "boolean" ? { draft: o.draft } : {}),
        ...(shaOf(o.sha) ? { sha: o.sha as string } : {}),
      },
    };
  }

  /**
   * Changes the recorded MR's title, description or draft state (only those given). The MR is the one fushid
   * recorded (`url`, `id`), never one a session names. An answer whose draft flag differs from the one asked
   * for is refused; without the flag (or the tip) it is read back with the status tool, when installed.
   */
  async update(
    a: Where & { url: string; id?: string; title?: string; description?: string; draft?: boolean },
    ctx: Ctx,
  ): Promise<HostAnswer<UpdatedMr>> {
    const spec = this.tool("change_update");
    if (!spec) return { ok: false, kind: "no_tool", reason: "no PR update tool is installed" };
    const { draft: asked, ...rest } = a;
    const out = await this.#call(
      spec,
      "change_update",
      { ...rest, ...(asked !== undefined ? { draft: String(asked) } : {}) },
      ctx,
    );
    if (!out.ok) return out;
    const o = out.value;
    let sha = shaOf(o.sha);
    let draft = typeof o.draft === "boolean" ? o.draft : undefined;
    if ((sha === undefined || draft === undefined) && this.tool("change_status")) {
      const s = await this.status({ repo: a.repo, remotePath: a.remotePath, url: a.url }, ctx);
      if (s.ok) {
        sha ??= s.value.sha;
        draft ??= s.value.draft;
      }
    }
    if (asked !== undefined && draft !== asked)
      return {
        ok: false,
        kind: "refused",
        reason:
          draft === undefined
            ? "the answer doesn't say whether the PR is a draft"
            : `the PR is still ${draft ? "a draft" : "ready"}, not ${asked ? "a draft" : "ready"} as asked`,
        url: a.url,
      };
    return {
      ok: true,
      value: { ...(draft !== undefined ? { draft } : {}), ...(sha !== undefined ? { sha } : {}) },
    };
  }

  /** Runs a role tool with the arguments it declares, from `values`; a `perCall` one only when given. */
  async #call(
    spec: ToolSpec,
    role: ToolRole,
    values: Record<string, string | undefined>,
    ctx: Ctx,
  ): Promise<HostAnswer<Record<string, unknown>>> {
    const input: Record<string, string> = {};
    for (const name of Object.keys(spec.args)) {
      const v = values[name];
      if (v !== undefined) input[name] = v;
      else if (!ROLE_ARGS[role][name]?.perCall)
        return { ok: false, kind: "unsupported", reason: MISSING[name] ?? `fushid has no ${name} to pass` };
    }
    return this.#run(spec, input, ctx);
  }

  async #run(spec: ToolSpec, input: unknown, ctx: Ctx): Promise<HostAnswer<Record<string, unknown>>> {
    let r: ToolResult;
    try {
      r = await this.#o.run(spec, input, ctx);
    } catch (err) {
      return { ok: false, kind: "failed", reason: (err as Error).message.slice(0, 300) };
    }
    if (r.outcome !== "ok") {
      // A failed call's answer may still be the pack's JSON with an `error` text: the reason names it.
      const said = jsonObject(r.text)?.error;
      const why = r.reason ?? r.outcome;
      return {
        ok: false,
        kind: "failed",
        reason: (typeof said === "string" && said.trim() !== "" && !why.includes(said)
          ? `${why}: ${said.trim()}`
          : why
        ).slice(0, 300),
      };
    }
    const parsed = jsonObject(r.text);
    if (!parsed) return { ok: false, kind: "refused", reason: "the answer isn't one JSON object" };
    return { ok: true, value: parsed };
  }
}

const shaOf = (v: unknown): string | undefined => (typeof v === "string" && SHA_RE.test(v) ? v : undefined);

/**
 * A remote's path on its code host: `acme/app` of `git@host:acme/app.git`, `ssh://git@host:22/acme/app.git`
 * or `https://host/acme/app`. Undefined for a local remote, or a path with other characters than letters,
 * digits, `.`, `_`, `-` and `~` between its slashes.
 */
export function remotePathOf(remote: string | undefined): string | undefined {
  if (remote === undefined || remote.startsWith("/") || remote.startsWith("~/")) return undefined;
  let path: string | undefined;
  if (remote.includes("://")) {
    try {
      const u = new URL(remote);
      if (u.protocol === "file:") return undefined;
      path = u.pathname;
    } catch {
      return undefined;
    }
  } else path = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*:(.*)$/.exec(remote)?.[1];
  const p = path
    ?.replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  if (!p || !/^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(p)) return undefined;
  return p.split("/").some((x) => x === "." || x === "..") ? undefined : p;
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
