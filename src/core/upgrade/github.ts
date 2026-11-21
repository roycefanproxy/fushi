// FUSHI's releases on GitHub (upgrade walkthrough §2.1–§2.3, §2.7): the REST API of the repo named by
// `upgrade.github` (default: the upstream, ./upstream.ts). A public repo reads without a token (60 requests
// an hour; a token raises that); a private one, such as the upstream, needs a read-only token. Only
// https://api.github.com and https://codeload.github.com are ever contacted: a redirect anywhere else is
// refused, and the token goes to the API only. Every request has a
// timeout and every body a size cap. Shared by fushid (the scan) and tools/github-release.ts (the download).
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";

export const GITHUB_API = "https://api.github.com";
export const GITHUB_CODELOAD = "https://codeload.github.com";
/** A release tarball is about 2 MB; anything past this is refused while it downloads. */
export const TARBALL_MAX_BYTES = 50 * 1024 * 1024;
const JSON_MAX_BYTES = 8 * 1024 * 1024;
const API_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const MAX_REDIRECTS = 3;
const MAX_TAG_PAGES = 5;
const MAX_RELEASE_PAGES = 5;

/** `owner/name`, as GitHub allows them. */
export const GITHUB_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;

export type GitHubFailure = "unreachable" | "refused" | "not_found" | "rate_limited" | "http" | "too_big";

export class GitHubError extends Error {
  readonly kind: GitHubFailure;
  constructor(kind: GitHubFailure, message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface GitHubOptions {
  /** `owner/name`. */
  repo: string;
  /** Optional: raises the rate limit; sent to the API only, never to codeload. */
  token?: string;
  /** Tests only: the fake GitHub's origins in place of api.github.com and codeload.github.com. */
  api?: string;
  codeload?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  downloadTimeoutMs?: number;
  /** The tarball's size cap (default 50 MB). */
  maxBytes?: number;
}

export interface TagRef {
  /** `v0.3.0`. */
  name: string;
  /** The object the ref points at: an annotated tag object, or a commit (a lightweight tag). */
  sha: string;
  type: string;
}

export interface TagObject {
  tag: string;
  /** The commit it points at. */
  commit: string;
  message: string;
  /** The tagger date. */
  date: string;
}

/** A GitHub Release, as the release list shows it. */
export interface ReleaseRef {
  /** The tag it is the Release of: `v0.3.0`. */
  tag: string;
  /** Not published yet: only a token with push access sees one. */
  draft: boolean;
  /** Marked pre-release (on FUSHI's repo: withdrawn, or not yet past tools/release.sh's install check). */
  prerelease: boolean;
}

/**
 * The REST calls an upgrade makes, each one request (the tag and release lists follow their pages, at most
 * 5 each).
 */
export class GitHub {
  readonly repo: string;
  readonly #o: GitHubOptions;
  readonly #api: string;
  readonly #codeload: string;

  constructor(o: GitHubOptions) {
    if (!GITHUB_REPO.test(o.repo))
      throw new GitHubError("refused", `${o.repo} isn't a GitHub repo (owner/name)`);
    this.repo = o.repo;
    this.#o = o;
    this.#api = new URL(o.api ?? GITHUB_API).origin;
    this.#codeload = new URL(o.codeload ?? GITHUB_CODELOAD).origin;
  }

  /**
   * Every `v*` tag: `GET /repos/R/git/matching-refs/tags/v`; with `prefix` (a tag name), only the tags whose
   * name starts with it, one request whatever the number of tags.
   */
  async tags(prefix = "v"): Promise<TagRef[]> {
    if (!/^v[0-9A-Za-z.+-]{0,100}$/.test(prefix))
      throw new GitHubError("refused", `${prefix} isn't a release tag name`);
    const out: TagRef[] = [];
    let path: string | undefined = `/repos/${this.repo}/git/matching-refs/tags/${prefix}?per_page=100`;
    for (let page = 0; path && page < MAX_TAG_PAGES; page++) {
      const r = await this.#json(path);
      if (!Array.isArray(r.body)) throw new GitHubError("http", "GitHub's tag list isn't a list");
      for (const ref of r.body as Array<{ ref?: unknown; object?: { sha?: unknown; type?: unknown } }>) {
        const name = typeof ref.ref === "string" ? ref.ref.replace(/^refs\/tags\//, "") : "";
        const sha = ref.object?.sha;
        const type = ref.object?.type;
        if (name && typeof sha === "string" && SHA.test(sha) && typeof type === "string")
          out.push({ name, sha, type });
      }
      path = nextPage(r.link, this.#api);
    }
    return out;
  }

  /**
   * Every Release: `GET /repos/R/releases?per_page=100`, newest first (one request until the repo has more
   * than 100). Without a token GitHub leaves drafts out; with one that can push, it lists them too.
   */
  async releases(): Promise<ReleaseRef[]> {
    const out: ReleaseRef[] = [];
    let path: string | undefined = `/repos/${this.repo}/releases?per_page=100`;
    for (let page = 0; path && page < MAX_RELEASE_PAGES; page++) {
      const r = await this.#json(path);
      if (!Array.isArray(r.body)) throw new GitHubError("http", "GitHub's release list isn't a list");
      for (const rel of r.body as Array<{ tag_name?: unknown; draft?: unknown; prerelease?: unknown }>)
        if (typeof rel.tag_name === "string" && rel.tag_name)
          out.push({ tag: rel.tag_name, draft: rel.draft === true, prerelease: rel.prerelease === true });
      path = nextPage(r.link, this.#api);
    }
    return out;
  }

  /**
   * The Release GitHub marks latest: `GET /repos/R/releases/latest`, the newest published Release that isn't
   * a pre-release (drafts and pre-releases never are). Undefined when the repo has none (404).
   */
  async latestRelease(): Promise<ReleaseRef | undefined> {
    let b: { tag_name?: unknown; draft?: unknown; prerelease?: unknown };
    try {
      b = (await this.#json(`/repos/${this.repo}/releases/latest`)).body as typeof b;
    } catch (err) {
      if (err instanceof GitHubError && err.kind === "not_found") return undefined;
      throw err;
    }
    if (typeof b.tag_name !== "string" || !b.tag_name)
      throw new GitHubError("http", "GitHub's latest Release names no tag");
    return { tag: b.tag_name, draft: b.draft === true, prerelease: b.prerelease === true };
  }

  /** An annotated tag object: `GET /repos/R/git/tags/<sha>`; refused unless it points at a commit. */
  async tag(sha: string): Promise<TagObject> {
    const b = (await this.#json(`/repos/${this.repo}/git/tags/${hex(sha)}`)).body as {
      tag?: unknown;
      message?: unknown;
      tagger?: { date?: unknown };
      object?: { sha?: unknown; type?: unknown };
    };
    const commit = b.object?.sha;
    if (b.object?.type !== "commit" || typeof commit !== "string" || !SHA.test(commit))
      throw new GitHubError("refused", `the tag object ${sha.slice(0, 7)} doesn't point at a commit`);
    return {
      tag: typeof b.tag === "string" ? b.tag : "",
      commit,
      message: typeof b.message === "string" ? b.message : "",
      date: typeof b.tagger?.date === "string" ? b.tagger.date : "",
    };
  }

  /** `GET /repos/R/compare/<commit>...<branch>`: on the branch when its status is `ahead` or `identical`. */
  async onBranch(commit: string, branch: string): Promise<boolean> {
    if (!BRANCH.test(branch)) throw new GitHubError("refused", `${branch} isn't a branch name`);
    try {
      const b = (await this.#json(`/repos/${this.repo}/compare/${hex(commit)}...${branch}?per_page=1`))
        .body as { status?: unknown };
      return b.status === "ahead" || b.status === "identical";
    } catch (err) {
      if (err instanceof GitHubError && err.kind === "not_found") return false;
      throw err;
    }
  }

  /**
   * The card's changes, `GET /repos/R/compare/<from>...<to>`: commit subjects, merges left out, newest first
   * (as `git log` prints them); at most `max`, then how many more.
   */
  async subjects(from: string, to: string, max = 15): Promise<{ lines: string[]; more: number }> {
    const b = (await this.#json(`/repos/${this.repo}/compare/${hex(from)}...${hex(to)}?per_page=100`))
      .body as {
      total_commits?: unknown;
      commits?: Array<{ parents?: unknown[]; commit?: { message?: unknown } }>;
    };
    const listed = Array.isArray(b.commits) ? b.commits : [];
    const plain = listed
      .filter((c) => !Array.isArray(c.parents) || c.parents.length < 2)
      .map((c) => (typeof c.commit?.message === "string" ? (c.commit.message.split("\n")[0] ?? "") : ""))
      .reverse();
    const total = typeof b.total_commits === "number" ? b.total_commits : listed.length;
    const unlisted = Math.max(0, total - listed.length);
    return { lines: plain.slice(0, max), more: Math.max(0, plain.length - max) + unlisted };
  }

  /**
   * `GET /repos/R/tarball/<commit>` (a redirect to codeload) into `file`, at most `maxBytes`: the bytes
   * written. A partial file is removed on any failure.
   */
  async tarball(commit: string, file: string): Promise<number> {
    const max = this.#o.maxBytes ?? TARBALL_MAX_BYTES;
    // The API's own media type: it answers 415 to `application/octet-stream` and redirects to codeload for
    // this one; codeload serves the gzip whatever the Accept.
    const res = await this.#request(`/repos/${this.repo}/tarball/${hex(commit)}`, {
      accept: "application/vnd.github+json",
      timeoutMs: this.#o.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS,
    });
    const length = Number(res.response.headers.get("content-length") ?? "");
    if (Number.isFinite(length) && length > max) {
      await res.response.body?.cancel().catch(() => undefined);
      throw new GitHubError("too_big", `the release download is ${mib(length)}, over the ${mib(max)} cap`);
    }
    let bytes = 0;
    const out = createWriteStream(file, { mode: 0o600 });
    let failed: Error | undefined;
    out.on("error", (err) => {
      failed ??= err;
    });
    try {
      const reader = res.response.body?.getReader();
      if (!reader) throw new GitHubError("http", "GitHub sent no tarball");
      for (;;) {
        const { done, value } = await res.read(reader);
        if (done) break;
        bytes += value.byteLength;
        if (bytes > max) {
          await reader.cancel().catch(() => undefined);
          throw new GitHubError("too_big", `the release download passed the ${mib(max)} cap`);
        }
        if (failed) throw failed;
        if (!out.write(value)) await new Promise((r) => out.once("drain", r));
      }
      await new Promise<void>((resolve, reject) =>
        out.end((err?: Error | null) => (err ? reject(err) : resolve())),
      );
      return bytes;
    } catch (err) {
      await new Promise<void>((r) => {
        if (out.closed) return r();
        out.once("close", () => r());
        out.destroy();
      });
      await rm(file, { force: true });
      throw err;
    }
  }

  // ---- HTTP ----

  async #json(path: string): Promise<{ body: unknown; link: string | null }> {
    const res = await this.#request(path, {
      accept: "application/vnd.github+json",
      timeoutMs: this.#o.timeoutMs ?? API_TIMEOUT_MS,
    });
    const reader = res.response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (reader)
      for (;;) {
        const { done, value } = await res.read(reader);
        if (done) break;
        bytes += value.byteLength;
        if (bytes > JSON_MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new GitHubError(
            "too_big",
            `GitHub's answer to ${path.split("?")[0]} passed ${mib(JSON_MAX_BYTES)}`,
          );
        }
        chunks.push(value);
      }
    try {
      return {
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        link: res.response.headers.get("link"),
      };
    } catch {
      throw new GitHubError("http", `GitHub's answer to ${path.split("?")[0]} isn't JSON`);
    }
  }

  /**
   * One request, its redirects followed by hand: each hop must stay on api.github.com or codeload.github.com.
   * The timeout covers the whole exchange, body included (`read` honours it).
   */
  async #request(
    path: string,
    o: { accept: string; timeoutMs: number },
  ): Promise<{
    response: Response;
    read: (
      r: ReadableStreamDefaultReader<Uint8Array>,
    ) => ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>;
  }> {
    const signal = AbortSignal.timeout(o.timeoutMs);
    const f = this.#o.fetch ?? fetch;
    let url = new URL(path, this.#api);
    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = {
        accept: o.accept,
        "user-agent": "fushi-upgrade",
        "x-github-api-version": "2022-11-28",
      };
      if (this.#o.token && url.origin === this.#api) headers.authorization = `Bearer ${this.#o.token}`;
      let res: Response;
      try {
        res = await f(url, { headers, redirect: "manual", signal });
      } catch (err) {
        throw unreachable(err, o.timeoutMs);
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        await res.body?.cancel().catch(() => undefined);
        const loc = res.headers.get("location");
        if (!loc || hop >= MAX_REDIRECTS) throw new GitHubError("http", "GitHub redirected too many times");
        const next = new URL(loc, url);
        if (next.origin !== this.#api && next.origin !== this.#codeload)
          throw new GitHubError(
            "refused",
            `GitHub redirected to ${next.host}, which isn't ${new URL(this.#api).host} or ${new URL(this.#codeload).host}: refused`,
          );
        url = next;
        continue;
      }
      if (res.status === 404) {
        await res.body?.cancel().catch(() => undefined);
        throw new GitHubError("not_found", `GitHub has no ${url.pathname} (404)`);
      }
      if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
        await res.body?.cancel().catch(() => undefined);
        const reset = Number(res.headers.get("x-ratelimit-reset") ?? "");
        const at = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : undefined;
        throw new GitHubError(
          "rate_limited",
          `GitHub's rate limit is used up${this.#o.token ? "" : " (60 requests an hour without a token)"}${at ? ` until ${at.toISOString().slice(11, 16)} UTC` : ""}`,
        );
      }
      if (res.status < 200 || res.status >= 300) {
        await res.body?.cancel().catch(() => undefined);
        throw new GitHubError("http", `GitHub answered ${res.status} for ${url.pathname}`);
      }
      return {
        response: res,
        read: async (r) => {
          try {
            return await r.read();
          } catch (err) {
            throw unreachable(err, o.timeoutMs);
          }
        },
      };
    }
  }
}

function hex(sha: string): string {
  if (!SHA.test(sha)) throw new GitHubError("refused", `${sha} isn't a full commit hash`);
  return sha;
}

function mib(n: number): string {
  return `${Math.round((n / 1048576) * 10) / 10} MB`;
}

/** The `rel="next"` page of a `Link` header, when it stays on the API. */
function nextPage(link: string | null, api: string): string | undefined {
  const m = link
    ?.split(",")
    .find((p) => /rel="next"/.test(p))
    ?.match(/<([^>]+)>/);
  if (!m?.[1]) return undefined;
  const u = new URL(m[1]);
  return u.origin === api ? `${u.pathname}${u.search}` : undefined;
}

function unreachable(err: unknown, timeoutMs: number): GitHubError {
  if (err instanceof GitHubError) return err;
  const e = err as Error & { cause?: { code?: string; message?: string } };
  if (e?.name === "TimeoutError" || e?.name === "AbortError")
    return new GitHubError("unreachable", `GitHub didn't answer within ${Math.round(timeoutMs / 1000)} s`);
  const why = e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(err);
  return new GitHubError("unreachable", `couldn't reach GitHub (${why})`);
}
