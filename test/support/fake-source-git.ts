// In-memory SourceGit for tests: commits, branches, refs, mirrors, trees, blobs, diffs and dates without
// spawning git. Matches src/core/packs/git.ts's contract so callers (SkillSources, SkillManager, KnowledgeRefs,
// ServiceIndex, AliasIndex) exercise their real parsing, snapshot, diff and update logic.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitError, type SourceGit, type TreeEntry } from "../../src/core/packs/git.ts";
import type { RepoFile } from "./gitrepo.ts";

const FULL = /^[0-9a-f]{40}$/;

interface BlobEntry {
  mode: "100644" | "100755" | "120000";
  sha: string;
  bytes: Buffer;
}

interface Commit {
  sha: string;
  parent?: string;
  tree: Map<string, BlobEntry>;
  message: string;
  date: string;
}

interface GitStore {
  commits: Map<string, Commit>;
  blobs: Map<string, Buffer>;
  refs: Map<string, string>;
  headBranch: string;
}

function blobSha(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function normPrefix(p: string): string {
  const s = p.replace(/^\/+|\/+$/g, "");
  return s === "." ? "" : s;
}

function matchesPrefix(filePath: string, prefix: string): boolean {
  return prefix === "" || filePath === prefix || filePath.startsWith(`${prefix}/`);
}

function matchesAny(filePath: string, paths?: readonly string[]): boolean {
  if (!paths || paths.length === 0) return true;
  return paths.some((p) => matchesPrefix(filePath, normPrefix(p)));
}

/** Splits a UTF-8 file into lines the way git diff counts insertions and deletions. */
function diffLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Counts line insertions and deletions between two files via LCS (matches git diff --shortstat). */
function lineDelta(fromBytes: Buffer | undefined, toBytes: Buffer | undefined): { ins: number; del: number } {
  const a = fromBytes ? diffLines(fromBytes.toString("utf8")) : [];
  const b = toBytes ? diffLines(toBytes.toString("utf8")) : [];
  if (a.length === 0) return { ins: b.length, del: 0 };
  if (b.length === 0) return { ins: 0, del: a.length };
  // Trim common prefix and suffix to keep DP tiny even on large files.
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let aHi = a.length - 1;
  let bHi = b.length - 1;
  while (aHi >= lo && bHi >= lo && a[aHi] === b[bHi]) {
    aHi--;
    bHi--;
  }
  const m = aHi - lo + 1;
  const n = bHi - lo + 1;
  if (m === 0) return { ins: n, del: 0 };
  if (n === 0) return { ins: 0, del: m };
  // Guard against huge generated files in tests: fall back to net difference.
  if (m * n > 250_000) return { ins: n, del: m };
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let i = 1; i <= m; i++) {
    const ai = a[lo + i - 1];
    for (let j = 1; j <= n; j++) {
      curr[j] =
        ai === b[lo + j - 1]
          ? (prev[j - 1] as number) + 1
          : Math.max(prev[j] as number, curr[j - 1] as number);
    }
    [prev, curr] = [curr, prev];
    curr.fill(0);
  }
  const lcs = prev[n] as number;
  return { ins: n - lcs, del: m - lcs };
}

export interface CommitOptions {
  /** Branch to advance; defaults to the repo's current branch (`main`). */
  branch?: string;
  /** Committer date `YYYY-MM-DD`; defaults to today (UTC). */
  date?: string;
  /** When true, also update `refs/remotes/origin/<branch>` to the new commit. */
  origin?: boolean;
}

export class FakeRepo {
  readonly dir: string;
  readonly gitDir: string;
  readonly #store: GitStore;
  readonly #worktree = new Map<string, RepoFile>();
  #seq = 0;
  #fetchFailure: string | undefined;

  constructor(dir: string, defaultBranch = "main") {
    this.dir = dir;
    this.gitDir = join(dir, ".git");
    this.#store = {
      commits: new Map(),
      blobs: new Map(),
      refs: new Map(),
      headBranch: defaultBranch,
    };
  }

  /** @internal */
  get _store(): GitStore {
    return this.#store;
  }

  /** @internal */
  get _fetchFailure(): string | undefined {
    return this.#fetchFailure;
  }

  /**
   * Records uncommitted working-tree edits (never served by `SourceGit`, mirroring real git whose reads only
   * look at commit objects).
   */
  write(files: Record<string, RepoFile>): void {
    for (const [path, f] of Object.entries(files)) {
      if (f === null) this.#worktree.delete(path);
      else this.#worktree.set(path, f);
    }
  }

  /**
   * Commits `files` on `options.branch` (default the repo's current branch, `main`). Does not advance
   * `refs/remotes/origin/<branch>` unless `options.origin` is true or `updateRef` is called.
   */
  commit(files: Record<string, RepoFile>, message = "change", options: CommitOptions = {}): string {
    const branch = options.branch ?? this.#store.headBranch;
    const ref = `refs/heads/${branch}`;
    const parent = this.#store.refs.get(ref);
    const parentTree = parent ? this.#store.commits.get(parent)?.tree : undefined;
    const tree = new Map<string, BlobEntry>(parentTree ?? []);
    for (const [rawPath, f] of Object.entries(files)) {
      const path = rawPath.replace(/^\/+/, "");
      if (f === null) {
        tree.delete(path);
        continue;
      }
      let mode: BlobEntry["mode"];
      let bytes: Buffer;
      if (typeof f === "string") {
        mode = "100644";
        bytes = Buffer.from(f, "utf8");
      } else if ("link" in f) {
        mode = "120000";
        bytes = Buffer.from(f.link, "utf8");
      } else {
        mode = "100755";
        bytes = Buffer.from(f.exec, "utf8");
      }
      const sha = blobSha(bytes);
      this.#store.blobs.set(sha, bytes);
      tree.set(path, { mode, sha, bytes });
    }
    const date = options.date ?? new Date().toISOString().slice(0, 10);
    const seq = ++this.#seq;
    const h = createHash("sha1");
    h.update(`commit:${this.dir}:${branch}:${parent ?? ""}:${seq}:${message}:${date}\0`);
    for (const path of [...tree.keys()].sort()) {
      const e = tree.get(path) as BlobEntry;
      h.update(`${e.mode} ${e.sha} ${path}\0`);
    }
    const sha = h.digest("hex");
    this.#store.commits.set(sha, { ...(parent ? { parent } : {}), sha, tree, message, date });
    this.#store.refs.set(ref, sha);
    this.#store.refs.set("HEAD", sha);
    if (options.origin) this.#store.refs.set(`refs/remotes/origin/${branch}`, sha);
    return sha;
  }

  /** Sets any ref (e.g. `refs/remotes/origin/main` or `refs/heads/release`) to a commit sha. */
  updateRef(ref: string, sha: string): void {
    this.#store.refs.set(ref, sha);
  }

  /** Removes a ref. */
  deleteRef(ref: string): void {
    this.#store.refs.delete(ref);
  }

  /** Switches the repo's current branch, creating it at `fromCommit` (or current HEAD) if absent. */
  checkout(branch: string, fromCommit?: string): void {
    const ref = `refs/heads/${branch}`;
    if (!this.#store.refs.has(ref)) {
      const base = fromCommit ?? this.#store.refs.get(`refs/heads/${this.#store.headBranch}`);
      if (base) this.#store.refs.set(ref, base);
    }
    this.#store.headBranch = branch;
    const tip = this.#store.refs.get(ref);
    if (tip) this.#store.refs.set("HEAD", tip);
  }

  /** Marks this repo unreachable so subsequent `fetch` calls fail with `GitError`. */
  failFetch(reason = "repository not found"): void {
    this.#fetchFailure = reason;
  }

  /** Restores reachability after `failFetch`. */
  restoreFetch(): void {
    this.#fetchFailure = undefined;
  }

  /**
   * Writes the minimal on-disk gitDir stub (`HEAD`, `objects/`, and the default branch ref) so
   * `repos.yaml` validation (`isGitDir`, `branchResolves`) accepts `this.gitDir` without spawning git.
   */
  materializeStub(branch = this.#store.headBranch): void {
    mkdirSync(join(this.gitDir, "objects"), { recursive: true });
    mkdirSync(join(this.gitDir, "refs", "remotes", "origin"), { recursive: true });
    writeFileSync(join(this.gitDir, "HEAD"), `ref: refs/heads/${branch}\n`);
    const sha =
      this.#store.refs.get(`refs/remotes/origin/${branch}`) ??
      this.#store.refs.get(`refs/heads/${branch}`) ??
      "0".repeat(40);
    writeFileSync(join(this.gitDir, "refs", "remotes", "origin", branch), `${sha}\n`);
  }
}

export class FakeSourceGit implements SourceGit {
  readonly #repos = new Map<string, FakeRepo>();
  readonly #mirrors = new Map<string, GitStore>();
  #nextId = 0;

  /** Creates and registers a new in-memory repo (no disk I/O unless `materializeStub` is called). */
  createRepo(name?: string, dir?: string): FakeRepo {
    const id = ++this.#nextId;
    const repoDir = dir ?? `/fake-git/${name ?? "repo"}-${id}`;
    const repo = new FakeRepo(repoDir);
    this.#repos.set(repo.dir, repo);
    this.#repos.set(repo.gitDir, repo);
    return repo;
  }

  /** Removes a repo from the registry so fetching from it fails with `GitError`. */
  removeRepo(repo: FakeRepo): void {
    repo.failFetch(`repository '${repo.dir}' does not exist`);
  }

  #storeOf(gitDir: string): GitStore | undefined {
    const mirror = this.#mirrors.get(gitDir);
    if (mirror) return mirror;
    return this.#repos.get(gitDir)?._store;
  }

  #requireStore(gitDir: string, op: string): GitStore {
    const s = this.#storeOf(gitDir);
    if (!s) throw new GitError(`git ${op}: not a git repository: ${gitDir}`);
    return s;
  }

  #requireCommit(store: GitStore, sha: string, op: string): Commit {
    const c = store.commits.get(sha);
    if (!c) throw new GitError(`git ${op}: bad object ${sha}`);
    return c;
  }

  readonly fetch = async (mirror: string, url: string, ref: string): Promise<string> => {
    const key = url.startsWith("file://") ? url.slice("file://".length) : url;
    const repo = this.#repos.get(key);
    if (!repo) throw new GitError(`git fetch: repository '${url}' not found`);
    if (repo._fetchFailure !== undefined) throw new GitError(`git fetch: ${repo._fetchFailure}`);
    const tip = repo._store.refs.get(`refs/heads/${ref}`);
    if (!tip) throw new GitError(`git fetch: couldn't find remote ref refs/heads/${ref}`);
    let dest = this.#mirrors.get(mirror);
    if (!dest) {
      dest = { commits: new Map(), blobs: new Map(), refs: new Map(), headBranch: ref };
      this.#mirrors.set(mirror, dest);
    }
    // Copy reachable commits and their blobs into the mirror (just like fetching that one branch).
    let cur: string | undefined = tip;
    while (cur && !dest.commits.has(cur)) {
      const c = repo._store.commits.get(cur);
      if (!c) break;
      dest.commits.set(cur, c);
      for (const e of c.tree.values()) dest.blobs.set(e.sha, e.bytes);
      cur = c.parent;
    }
    dest.refs.set(`refs/heads/${ref}`, tip);
    return tip;
  };

  readonly resolve = async (gitDir: string, rev: string): Promise<string | undefined> => {
    const store = this.#storeOf(gitDir);
    if (!store) return undefined;
    if (rev === "HEAD") {
      return store.refs.get(`refs/heads/${store.headBranch}`) ?? store.refs.get("HEAD");
    }
    const direct =
      store.refs.get(rev) ?? store.refs.get(`refs/heads/${rev}`) ?? store.refs.get(`refs/tags/${rev}`);
    if (direct && store.commits.has(direct)) return direct;
    if (/^[0-9a-f]{4,40}$/.test(rev)) {
      if (store.commits.has(rev)) return rev;
      const hits = [...store.commits.keys()].filter((sha) => sha.startsWith(rev));
      if (hits.length === 1) return hits[0];
    }
    return undefined;
  };

  readonly lsTree = async (
    gitDir: string,
    commit: string,
    paths?: readonly string[],
  ): Promise<TreeEntry[]> => {
    const store = this.#requireStore(gitDir, "ls-tree");
    const c = this.#requireCommit(store, commit, "ls-tree");
    const out: TreeEntry[] = [];
    for (const path of [...c.tree.keys()].sort()) {
      if (!matchesAny(path, paths)) continue;
      const e = c.tree.get(path) as BlobEntry;
      out.push({ mode: e.mode, type: "blob", sha: e.sha, path });
    }
    return out;
  };

  readonly blobs = async (gitDir: string, shas: readonly string[]): Promise<Map<string, Buffer>> => {
    if (shas.length === 0) return new Map();
    const store = this.#requireStore(gitDir, "cat-file");
    const out = new Map<string, Buffer>();
    for (const sha of shas) {
      const b = store.blobs.get(sha);
      if (!b) throw new GitError(`git cat-file: missing blob ${sha}`);
      out.set(sha, b);
    }
    return out;
  };

  readonly changed = async (
    gitDir: string,
    from: string,
    to: string,
    path?: string,
  ): Promise<Array<{ status: string; path: string }>> => {
    const store = this.#requireStore(gitDir, "diff");
    const a = this.#requireCommit(store, from, "diff").tree;
    const b = this.#requireCommit(store, to, "diff").tree;
    const prefix = path ? normPrefix(path) : "";
    const all = new Set<string>([...a.keys(), ...b.keys()]);
    const rows: Array<{ status: string; path: string }> = [];
    for (const p of [...all].sort()) {
      if (!matchesPrefix(p, prefix)) continue;
      const ea = a.get(p);
      const eb = b.get(p);
      if (!ea && eb) rows.push({ status: "A", path: p });
      else if (ea && !eb) rows.push({ status: "D", path: p });
      else if (ea && eb && (ea.sha !== eb.sha || ea.mode !== eb.mode)) rows.push({ status: "M", path: p });
    }
    return rows;
  };

  readonly shortstat = async (gitDir: string, from: string, to: string, path?: string): Promise<string> => {
    const store = this.#requireStore(gitDir, "diff");
    const a = this.#requireCommit(store, from, "diff").tree;
    const b = this.#requireCommit(store, to, "diff").tree;
    const rows = await this.changed(gitDir, from, to, path);
    if (rows.length === 0) return "";
    let ins = 0;
    let del = 0;
    for (const r of rows) {
      const d = lineDelta(a.get(r.path)?.bytes, b.get(r.path)?.bytes);
      ins += d.ins;
      del += d.del;
    }
    const parts = [`${rows.length} ${rows.length === 1 ? "file" : "files"} changed`];
    if (ins > 0) parts.push(`${ins} ${ins === 1 ? "insertion(+)" : "insertions(+)"}`);
    if (del > 0) parts.push(`${del} ${del === 1 ? "deletion(-)" : "deletions(-)"}`);
    return parts.join(", ");
  };

  readonly count = async (gitDir: string, from: string, to: string): Promise<number> => {
    if (!FULL.test(from) || !FULL.test(to)) throw new GitError("count: not full commit hashes");
    const store = this.#requireStore(gitDir, "rev-list");
    this.#requireCommit(store, from, "rev-list");
    this.#requireCommit(store, to, "rev-list");
    const seenFrom = new Set<string>();
    let cur: string | undefined = from;
    while (cur && !seenFrom.has(cur)) {
      seenFrom.add(cur);
      cur = store.commits.get(cur)?.parent;
    }
    let n = 0;
    cur = to;
    while (cur && !seenFrom.has(cur)) {
      n++;
      cur = store.commits.get(cur)?.parent;
    }
    return n;
  };

  readonly lastChange = async (
    gitDir: string,
    commit: string,
    paths: readonly string[],
  ): Promise<string | undefined> => {
    if (!FULL.test(commit)) return undefined;
    const store = this.#storeOf(gitDir);
    if (!store) return undefined;
    let cur: string | undefined = commit;
    while (cur) {
      const c = store.commits.get(cur);
      if (!c) break;
      const parentTree = c.parent ? store.commits.get(c.parent)?.tree : undefined;
      const keys = new Set<string>([...c.tree.keys(), ...(parentTree ? parentTree.keys() : [])]);
      for (const p of keys) {
        if (!matchesAny(p, paths)) continue;
        const a = parentTree?.get(p);
        const b = c.tree.get(p);
        if (!a || !b || a.sha !== b.sha || a.mode !== b.mode) return c.date;
      }
      cur = c.parent;
    }
    return undefined;
  };
}
