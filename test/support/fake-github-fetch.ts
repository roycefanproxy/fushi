// In-memory GitHub REST + codeload fake served through the `fetch` option that `GitHub` accepts:
// commits, branches, annotated and lightweight tags, ancestry comparisons, Releases and ustar tarballs
// without spawning git or opening TCP sockets. Mirrors test/support/fake-github.ts's behaviour.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { compareSemver, parseSemver } from "../../src/core/upgrade/releases.ts";
import { type FakeRelease, makeTar, type TarEntry } from "./fake-github.ts";
import type { RepoFile } from "./gitrepo.ts";

interface CommitRecord {
  sha: string;
  parent?: string;
  subject: string;
  files: Map<string, Exclude<RepoFile, null>>;
}

interface TagRecord {
  name: string;
  commit: string;
  annotated: boolean;
  /** Annotated tag object sha (equal to `commit` when lightweight). */
  sha: string;
  message: string;
  date: string;
}

/** Sorts `v*` tag names descending like `git tag -l --sort=-version:refname v*`. */
function compareTagNamesDesc(a: string, b: string): number {
  const sa = parseSemver(a);
  const sb = parseSemver(b);
  if (sa && sb) return compareSemver(sb, sa);
  if (sa) return -1;
  if (sb) return 1;
  return b.localeCompare(a, undefined, { numeric: true });
}

let nextPort = 20_000;

export class MemoryGitHub {
  readonly repo: string;
  readonly api: string;
  readonly codeload: string;
  readonly requests: string[] = [];
  authorized = 0;
  readonly downloads: string[] = [];
  /** A plain tar served (gzipped) in place of the commit's archive. */
  archive: Buffer | undefined;
  /** The tarball's redirect goes here instead of codeload. */
  redirectTo: string | undefined;
  /** A tarball of this many bytes instead of the real one; `noLength` omits Content-Length. */
  huge: { bytes: number; noLength?: boolean } | undefined;
  /** Every request fails as unreachable (connection refused). */
  down = false;
  /** The tarball endpoint answers with this status instead of its redirect. */
  tarballStatus: number | undefined;
  /** Each tag's Release where it differs from `releaseOf`'s. */
  readonly releases = new Map<string, FakeRelease | null>();
  /** A tag's Release when `releases` doesn't name it: by default, a published one. */
  releaseOf: (tag: string) => FakeRelease | null = () => ({});

  readonly #commits = new Map<string, CommitRecord>();
  readonly #branches = new Map<string, string>();
  readonly #tags = new Map<string, TagRecord>();
  readonly #tagObjects = new Map<string, TagRecord>();
  #currentBranch = "main";
  #seq = 0;

  constructor(repo = "owner/fushi", origins?: { api?: string; codeload?: string }) {
    this.repo = repo;
    const p1 = ++nextPort;
    const p2 = ++nextPort;
    this.api = origins?.api ?? `http://127.0.0.1:${p1}`;
    this.codeload = origins?.codeload ?? `http://127.0.0.1:${p2}`;
  }

  /** Commits `files` onto the current branch; returns the 40-char commit sha. */
  commit(files: Record<string, RepoFile>, subject = "change"): string {
    const parent = this.#branches.get(this.#currentBranch);
    const prev = parent ? this.#commits.get(parent)?.files : undefined;
    const next = new Map<string, Exclude<RepoFile, null>>(prev ?? []);
    for (const [p, f] of Object.entries(files)) {
      if (f === null) next.delete(p);
      else next.set(p, f);
    }
    const seq = ++this.#seq;
    const sha = createHash("sha1")
      .update(`commit:${this.repo}:${this.#currentBranch}:${parent ?? ""}:${seq}:${subject}`)
      .digest("hex");
    this.#commits.set(sha, { ...(parent ? { parent } : {}), sha, subject, files: next });
    this.#branches.set(this.#currentBranch, sha);
    return sha;
  }

  /** Switches branches (creating `name` at current HEAD if it doesn't exist yet). */
  checkout(branch: string): void {
    if (!this.#branches.has(branch)) {
      const tip = this.#branches.get(this.#currentBranch);
      if (tip) this.#branches.set(branch, tip);
    }
    this.#currentBranch = branch;
  }

  /**
   * Creates (or with `force`, replaces) a tag. Passing `message` creates an annotated tag whose message is
   * `${name}\n\n${message}\n` (matching `git tag -a -m <name> -m <message>`); omitting it creates a
   * lightweight tag.
   */
  tag(name: string, message?: string, commit = "HEAD", o: { force?: boolean; date?: string } = {}): string {
    const target = this.#resolve(commit);
    if (!target) throw new Error(`MemoryGitHub.tag: unknown commit ${commit}`);
    if (this.#tags.has(name) && !o.force) throw new Error(`MemoryGitHub.tag: tag ${name} already exists`);
    const annotated = message !== undefined;
    const body = annotated ? `${name}\n\n${message}\n` : "";
    const date = o.date ?? new Date().toISOString();
    const sha = annotated
      ? createHash("sha1")
          .update(`tag:${name}:${target}:${body}:${++this.#seq}`)
          .digest("hex")
      : target;
    const rec: TagRecord = { name, commit: target, annotated, sha, message: body, date };
    this.#tags.set(name, rec);
    if (annotated) this.#tagObjects.set(sha, rec);
    return sha;
  }

  /** Deletes a tag (as `git tag -d`). */
  deleteTag(name: string): void {
    this.#tags.delete(name);
  }

  /** The API requests whose path starts with `/repos/<repo>/<prefix>`. */
  count(prefix: string): number {
    return this.requests.filter((r) => r.startsWith(`GET /repos/${this.repo}/${prefix}`)).length;
  }

  #resolve(rev: string): string | undefined {
    if (rev === "HEAD") return this.#branches.get(this.#currentBranch);
    const b = this.#branches.get(rev);
    if (b) return b;
    const t = this.#tags.get(rev);
    if (t) return t.commit;
    if (this.#commits.has(rev)) return rev;
    return undefined;
  }

  #isAncestor(older: string, newer: string): boolean {
    let cur: string | undefined = newer;
    while (cur) {
      if (cur === older) return true;
      cur = this.#commits.get(cur)?.parent;
    }
    return false;
  }

  #tarOf(sha: string): Buffer {
    if (this.archive) return this.archive;
    const c = this.#commits.get(sha);
    const [owner, name] = this.repo.split("/");
    const prefix = `${owner}-${name}-${sha.slice(0, 7)}/`;
    const entries: TarEntry[] = [{ name: prefix, type: "dir" }];
    const dirs = new Set<string>();
    if (c) {
      for (const path of [...c.files.keys()].sort()) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) {
          const dir = `${prefix}${parts.slice(0, i).join("/")}/`;
          if (!dirs.has(dir)) {
            dirs.add(dir);
            entries.push({ name: dir, type: "dir" });
          }
        }
        const f = c.files.get(path) as Exclude<RepoFile, null>;
        if (typeof f === "string") entries.push({ name: `${prefix}${path}`, type: "file", content: f });
        else if ("link" in f) entries.push({ name: `${prefix}${path}`, type: "symlink", link: f.link });
        else entries.push({ name: `${prefix}${path}`, type: "file", content: f.exec, mode: 0o755 });
      }
    }
    return makeTar(entries);
  }

  #json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  }

  /** Drop-in `fetch` for `new GitHub({ repo, api, codeload, fetch: gh.fetch })`. */
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    if (this.down) {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }
    if (url.origin === this.api) return this.#handleApi(method, url, headers);
    if (url.origin === this.codeload) return this.#handleCodeload(url, headers);
    throw Object.assign(new TypeError(`unexpected origin ${url.origin}`), {
      cause: { code: "ECONNREFUSED" },
    });
  };

  #handleApi(method: string, url: URL, headers: Headers): Response {
    this.requests.push(`${method} ${url.pathname}`);
    if (headers.has("authorization")) this.authorized++;
    const base = `/repos/${this.repo}/`;
    if (!url.pathname.startsWith(base)) return this.#json(404, { message: "Not Found" });
    const rest = url.pathname.slice(base.length);

    const refm = rest.match(/^git\/matching-refs\/tags\/(.*)$/);
    if (refm) {
      const prefix = refm[1] as string;
      const refs = [...this.#tags.values()]
        .filter((t) => t.name.startsWith(prefix))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((t) => ({
          ref: `refs/tags/${t.name}`,
          object: { sha: t.sha, type: t.annotated ? "tag" : "commit" },
        }));
      return this.#json(200, refs);
    }

    const tagm = rest.match(/^git\/tags\/([0-9a-f]{40})$/);
    if (tagm) {
      const rec = this.#tagObjects.get(tagm[1] as string);
      if (!rec) return this.#json(404, { message: "Not Found" });
      return this.#json(200, {
        sha: rec.sha,
        tag: rec.name,
        message: rec.message,
        tagger: { date: rec.date },
        object: { sha: rec.commit, type: "commit" },
      });
    }

    const comparem = rest.match(/^compare\/([^.]+)\.\.\.(.+)$/);
    if (comparem) {
      const b = this.#resolve(comparem[1] as string);
      const h = this.#resolve(comparem[2] as string);
      if (!b || !h) return this.#json(404, { message: "Not Found" });
      const status =
        b === h
          ? "identical"
          : this.#isAncestor(b, h)
            ? "ahead"
            : this.#isAncestor(h, b)
              ? "behind"
              : "diverged";
      const baseAnc = new Set<string>();
      for (let cur: string | undefined = b; cur; cur = this.#commits.get(cur)?.parent) baseAnc.add(cur);
      const chain: CommitRecord[] = [];
      for (let cur: string | undefined = h; cur && !baseAnc.has(cur); cur = this.#commits.get(cur)?.parent) {
        const rec = this.#commits.get(cur);
        if (rec) chain.push(rec);
      }
      chain.reverse();
      const commits = chain.map((c) => ({
        sha: c.sha,
        parents: c.parent ? [{ sha: c.parent }] : [],
        commit: { message: `${c.subject}\n\nbody` },
      }));
      const per = Number(url.searchParams.get("per_page") ?? "250");
      return this.#json(200, { status, total_commits: commits.length, commits: commits.slice(0, per) });
    }

    if (rest === "releases" || rest === "releases/latest") {
      const authed = headers.has("authorization");
      const names = [...this.#tags.keys()].filter((t) => t.startsWith("v")).sort(compareTagNamesDesc);
      const list = names
        .map((tag) => ({ tag, rel: this.releases.has(tag) ? this.releases.get(tag) : this.releaseOf(tag) }))
        .filter((x): x is { tag: string; rel: FakeRelease } => !!x.rel && (authed || !x.rel.draft))
        .map((x, i) => ({
          id: 1000 + i,
          tag_name: x.tag,
          name: x.tag,
          draft: x.rel.draft === true,
          prerelease: x.rel.prerelease === true,
        }));
      if (rest === "releases/latest") {
        const latest = list.find((x) => !x.draft && !x.prerelease);
        return latest ? this.#json(200, latest) : this.#json(404, { message: "Not Found" });
      }
      const per = Number(url.searchParams.get("per_page") ?? "30");
      return this.#json(200, list.slice(0, per));
    }

    const tarm = rest.match(/^tarball\/([0-9a-f]{40})$/);
    if (tarm) {
      if (this.tarballStatus !== undefined)
        return this.#json(this.tarballStatus, { message: `answered ${this.tarballStatus}` });
      const accept = headers.get("accept") ?? "*/*";
      if (!/(^|,)\s*(\*\/\*|application\/(\*|json|vnd\.github[^,]*))\s*(;|,|$)/.test(accept))
        return this.#json(415, { message: `Unsupported 'Accept' header: '${accept}'` });
      return new Response(null, {
        status: 302,
        headers: {
          location: this.redirectTo ?? `${this.codeload}/${this.repo}/legacy.tar.gz/${tarm[1]}`,
        },
      });
    }

    return this.#json(404, { message: "Not Found" });
  }

  #handleCodeload(url: URL, headers: Headers): Response {
    this.downloads.push(url.pathname);
    if (headers.has("authorization")) return new Response("a token sent to codeload", { status: 400 });
    const m = url.pathname.match(/^\/([^/]+)\/([^/]+)\/legacy\.tar\.gz\/([0-9a-f]{40})$/);
    if (!m || `${m[1]}/${m[2]}` !== this.repo) return new Response(null, { status: 404 });
    if (this.huge) {
      let left = this.huge.bytes;
      const chunk = new Uint8Array(256 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (left <= 0) {
            controller.close();
            return;
          }
          const n = Math.min(left, chunk.length);
          left -= n;
          controller.enqueue(chunk.subarray(0, n));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "application/x-gzip",
          ...(this.huge.noLength ? {} : { "content-length": String(this.huge.bytes) }),
        },
      });
    }
    const sha = m[3] as string;
    return new Response(gzipSync(this.#tarOf(sha)), {
      status: 200,
      headers: { "content-type": "application/x-gzip" },
    });
  }
}
