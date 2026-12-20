// Trees (T12, walkthrough coding.md §2.2; repo-clones.md §2.4): the only code that creates or removes a
// coding tree or a local branch. Two layouts, picked by the row (`worktrees.layout`):
//   - `clone` (every new tree, Q1): a per-session clone borrowing objects from FUSHI's clone
//     (`git clone --shared` into `~/.fushi/worktrees/<id>/<name>`), with its own `.git` whose config fushid
//     writes (origin the real remote, `push.default=nothing`, hooks and fsmonitor off); the session commits
//     there and never writes FUSHI's clone; removal deletes the folder;
//   - `checkout` (rows from before the move, Q5): T12's `git worktree` of the owner's `.git`.
// Every git command goes through the shared spawn helper: argv only, never a shell, hooks, fsmonitor and
// `ext::` off, `GIT_TERMINAL_PROMPT=0`, the allowlisted environment plus the SSH agent and the Kerberos
// ticket cache (G15). The owner's checkout is never `-C`, `--work-tree` or the working folder of any command
// fushid runs (a property test holds it), and only trees and branches a registry row recorded are removed.
// A command in a coding tree goes through `treeGit`: the tree's `.git` checked (no `commondir`, `gitdir` or
// `config.worktree` a session could plant) and pinned (GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE), so git reads
// only the config, refs and objects fushid set up, never another repo's a session points it at.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { AuditLog } from "../audit/index.ts";
import { isLocalRemote, type ResolvedRepo } from "../config/schema.ts";
import { GIT_REDIRECTS, NO_TRANSPORT, READ_SAFE, SAFE } from "../process/git-safe.ts";
import { program } from "../process/programs.ts";
import { spawnProcess } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";
import type { PathChange } from "./scope.ts";

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The command ran past its bound and was killed. */
  timedOut?: boolean;
  /** `signal` was aborted and the command killed. */
  aborted?: boolean;
  /** fushid refused to run it: the tree's `.git` could point git elsewhere (`pinTree`). */
  refused?: string;
  /** stdout went past its cap (`GitRun.maxBytes`): `stdout` is cut. */
  truncated?: boolean;
  /** stdout's bytes as written, when the run asked for them (`GitRun.binary`). */
  bytes?: Buffer;
}

export interface GitRun {
  /** A worktree, a coding tree or the temp folder; never a checkout. */
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Each stderr chunk as it comes (a first clone's progress). */
  onStderr?: (text: string) => void;
  /** Variables set for this command: a tree's pinned GIT_DIR, GIT_COMMON_DIR and GIT_WORK_TREE. */
  env?: Readonly<Record<string, string>>;
  /** stdout kept, at most (default 256 KiB); past it the result says `truncated`. */
  maxBytes?: number;
  /** Keep stdout's raw bytes too (`GitResult.bytes`): output that may be binary, such as objects. */
  binary?: boolean;
  /** Written to the command's stdin (`cat-file --batch`'s object IDs). */
  input?: string;
}

/** Runs one git command (argv without `git`); `cwd` is a worktree or the temp folder, never a checkout. */
export type GitExec = (args: readonly string[], o: GitRun) => Promise<GitResult>;

/**
 * The spawn helper as git's runner for Trees and Clones: argv only, the allowlisted environment plus the SSH
 * agent and the Kerberos cache, no terminal prompt, no system config, the temp folder by default.
 */
export function spawnGit(o: { secrets: () => Secrets; baseEnv?: NodeJS.ProcessEnv }): GitExec {
  // Resolved once, as the runner is made (src/core/process/programs.ts), not on the PATH at each run.
  const git = program("git", (o.baseEnv ?? process.env).PATH);
  return async (args, r) => {
    const out = await spawnProcess([git, ...args], {
      env: { kind: "allowlist", extra: ["SSH_AUTH_SOCK", "KRB5CCNAME"] },
      set: { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...r.env },
      secrets: o.secrets(),
      ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
      cwd: r.cwd ?? tmpdir(),
      timeoutMs: r.timeoutMs,
      capture: { bytes: r.maxBytes ?? 262_144, ...(r.binary ? { binary: true } : {}) },
      stderrCapture: { bytes: 8192, lines: 40 },
      ...(r.signal ? { signal: r.signal } : {}),
      ...(r.onStderr ? { onStderr: r.onStderr } : {}),
      ...(r.input !== undefined ? { input: r.input } : {}),
    });
    return {
      code: out.error ? null : out.exitCode,
      stdout: out.stdout.text,
      stderr: (out.error ?? out.stderr.text).slice(0, 2000),
      timedOut: out.timedOut,
      aborted: out.aborted,
      ...(out.stdout.truncated ? { truncated: true } : {}),
      ...(out.stdout.bytes ? { bytes: out.stdout.bytes } : {}),
    };
  };
}

const FULL = /^[0-9a-f]{40}$/;
/** A full object ID: SHA-1, or SHA-256 in a repo that uses it. */
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A push's review, at most (`reviewPush`): commits since the base, objects, and their bytes. */
export const REVIEW_LIMITS = { commits: 1000, objects: 50_000, bytes: 128 * 1024 * 1024 } as const;
/** `pushTree`'s refusal of a remote that is a folder on this machine. */
export const LOCAL_PUSH_REFUSED =
  "the repo's remote is a folder on this machine, and fushid pushes only to a code host";
/** A branch fushid pushes: letters, digits, `.`, `_`, `-`, `/`; never `..`, `@{` or a `.lock` end. */
const BRANCH = /^(?!.*\.\.)(?!.*\.lock$)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const LOCKED = /unable to lock ref|index\.lock|cannot lock ref|\.lock': File exists/i;

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
}

export type Done = { ok: true } | { ok: false; reason: string };

/** Told when fushid refuses to run git in a tree: the tree and why (written for the owner). */
export type TreeRefused = (tree: string, reason: string) => void;

export type TreePin = { ok: true; env: Record<string, string> } | { ok: false; reason: string };

/**
 * Where fushid's git reads a coding tree, checked, as the variables that pin it: GIT_DIR (over a `.git` file)
 * and GIT_COMMON_DIR (git takes config and objects from it, over a `commondir` file; its ref store still reads
 * a `commondir` file, so the check refuses one). A clone-layout tree: its `.git` is a plain folder (not a link
 * or a `gitdir:` file) with none of GIT_REDIRECTS. A checkout-layout tree (`ownerGitDir`, the owner's `.git`):
 * its `.git` is a plain file naming a folder right inside `<ownerGitDir>/worktrees`, whose `commondir` names
 * `ownerGitDir` and which has no `config.worktree`.
 */
export function pinTree(tree: string, ownerGitDir?: string): TreePin {
  const dir = join(tree, ".git");
  const kind = entryKind(dir);
  if (ownerGitDir === undefined) {
    if (kind !== "dir")
      return { ok: false, reason: `its .git is ${kind === "none" ? "missing" : "not a plain folder"}` };
    for (const f of GIT_REDIRECTS)
      if (entryKind(join(dir, f)) !== "none")
        return {
          ok: false,
          reason: `its .git/${f} exists, which could point git at another repository's config`,
        };
    return { ok: true, env: { GIT_DIR: dir, GIT_COMMON_DIR: dir, GIT_WORK_TREE: tree } };
  }
  if (kind !== "file") return { ok: false, reason: "its .git isn't the plain file of a git worktree" };
  let admin: string | undefined;
  try {
    const m = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(readFileSync(dir, "utf8"));
    if (m?.[1]) admin = resolve(tree, m[1]);
  } catch {}
  if (
    admin === undefined ||
    basename(admin) === ".." ||
    !samePath(dirname(admin), join(ownerGitDir, "worktrees")) ||
    entryKind(admin) !== "dir"
  )
    return { ok: false, reason: "its .git doesn't name a worktree folder of the repo's .git" };
  if (entryKind(join(admin, "config.worktree")) !== "none")
    return { ok: false, reason: "its worktree folder has a config.worktree fushid didn't write" };
  // git's ref store reads `commondir` itself, whatever GIT_COMMON_DIR says: it must name the owner's .git.
  let common: string | undefined;
  try {
    common = resolve(admin, readFileSync(join(admin, "commondir"), "utf8").trim());
  } catch {}
  if (common === undefined || !samePath(common, ownerGitDir))
    return { ok: false, reason: "its worktree folder's commondir doesn't name the repo's .git" };
  return { ok: true, env: { GIT_DIR: admin, GIT_COMMON_DIR: ownerGitDir, GIT_WORK_TREE: tree } };
}

/**
 * The one way fushid runs git in a coding tree: `pinTree` first (a refusal runs nothing, is told to
 * `refused` and comes back as `refused`), then READ_SAFE and the pinned variables, in the tree.
 */
export async function treeGit(
  git: GitExec,
  tree: string,
  args: readonly string[],
  run: Omit<GitRun, "cwd" | "env">,
  o: { ownerGitDir?: string | undefined; refused?: TreeRefused | undefined } = {},
): Promise<GitResult> {
  const pin = pinTree(tree, o.ownerGitDir);
  if (!pin.ok) {
    o.refused?.(tree, pin.reason);
    return {
      code: null,
      stdout: "",
      stderr: `fushid didn't run git in ${tree}: ${pin.reason}`,
      refused: pin.reason,
    };
  }
  return git([...READ_SAFE, ...args], { ...run, cwd: tree, env: pin.env });
}

/**
 * A refusal as the owner hears it: an audit row each time (`worktree.git_refused`), a DM line once per tree
 * and reason.
 */
export function reportTreeRefusals(o: {
  audit: Pick<AuditLog, "write">;
  tell: (line: string) => unknown;
}): TreeRefused {
  const told = new Set<string>();
  return (tree, reason) => {
    o.audit.write({
      actor: "fushid",
      kind: "worktree.git_refused",
      decision: "refused",
      reason,
      refs: { tree },
    });
    const key = `${tree}\0${reason}`;
    if (told.has(key)) return;
    told.add(key);
    const line =
      `I didn't run git in the coding tree ${tree}: ${reason}. A session may have planted it to run commands ` +
      "as you; nothing was pushed, and the tree is kept until you look at it.";
    void Promise.resolve()
      .then(() => o.tell(line))
      .catch(() => {});
  };
}

function entryKind(p: string): "dir" | "file" | "other" | "none" {
  try {
    const st = lstatSync(p);
    return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
  } catch {
    return "none";
  }
}

export interface TreesOptions {
  git: GitExec;
  /** Told each time a command in a tree is refused (`pinTree`). */
  refused?: TreeRefused;
  /** Waits between lock retries (tests). */
  sleep?: (ms: number) => Promise<void>;
}

export class Trees {
  readonly #o: TreesOptions;

  constructor(o: TreesOptions) {
    this.#o = o;
  }

  /** Who is told of a refused tree command (the setup's dependency check reports there too). */
  get refused(): TreeRefused | undefined {
    return this.#o.refused;
  }

  /** git in a coding tree, checked and pinned (`treeGit`); `ownerGitDir` for a checkout-layout tree. */
  #tree(tree: string, args: readonly string[], run: Omit<GitRun, "cwd" | "env">, ownerGitDir?: string) {
    return treeGit(this.#o.git, tree, args, run, { ownerGitDir, refused: this.#o.refused });
  }

  #git(repo: Pick<ResolvedRepo, "gitDir">, args: readonly string[], timeoutMs = 60_000, cwd?: string) {
    return this.#o.git([...SAFE, `--git-dir=${repo.gitDir}`, ...args], {
      timeoutMs,
      ...(cwd ? { cwd } : {}),
    });
  }

  /** Retries git's "unable to lock ref" or `index.lock`: up to 3 tries, 2 s apart (design §10). */
  async #retrying(run: () => Promise<GitResult>): Promise<GitResult> {
    let r = await run();
    for (let i = 1; i < 3 && r.code !== 0 && LOCKED.test(r.stderr); i++) {
      await (this.#o.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms))))(2000);
      r = await run();
    }
    return r;
  }

  /** `git worktree add -b <branch> <path> <commit>` with hooks off. */
  async create(repo: ResolvedRepo, path: string, branch: string, commit: string): Promise<Done> {
    if (!FULL.test(commit)) return { ok: false, reason: "the base must be a full commit hash" };
    const r = await this.#retrying(() =>
      this.#git(repo, ["worktree", "add", "--no-track", "-b", branch, path, commit], 10 * 60_000),
    );
    return r.code === 0 ? { ok: true } : { ok: false, reason: firstLine(r.stderr) };
  }

  /** `git worktree list --porcelain`, parsed. */
  async list(repo: ResolvedRepo): Promise<WorktreeEntry[]> {
    const r = await this.#git(repo, ["worktree", "list", "--porcelain"]);
    if (r.code !== 0) return [];
    const out: WorktreeEntry[] = [];
    let cur: WorktreeEntry | undefined;
    for (const line of r.stdout.split("\n")) {
      if (line.startsWith("worktree ")) {
        cur = { path: line.slice("worktree ".length) };
        out.push(cur);
      } else if (cur && line.startsWith("HEAD ")) cur.head = line.slice(5);
      else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    }
    return out;
  }

  /** The local branch's tip, a full hash. */
  async tip(repo: ResolvedRepo, branch: string): Promise<string | undefined> {
    const r = await this.#git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
    const h = r.stdout.trim();
    return r.code === 0 && FULL.test(h) ? h : undefined;
  }

  /** Whether `tip` is `sha` or an ancestor of it (the MR has everything the branch has). */
  async contained(repo: ResolvedRepo, tip: string, sha: string): Promise<boolean> {
    if (tip === sha) return true;
    const r = await this.#git(repo, ["merge-base", "--is-ancestor", tip, sha]);
    return r.code === 0;
  }

  /**
   * Changes in the tree not committed (`status --porcelain`, pinned to the tree's own `.git`, or for a
   * checkout-layout tree its folder in `ownerGitDir`). Submodules are not looked into: their `.git` is the
   * session's.
   */
  async changes(path: string, ownerGitDir?: string): Promise<number | undefined> {
    const r = await this.#tree(
      path,
      ["status", "--porcelain", "--ignore-submodules=all"],
      { timeoutMs: 120_000 },
      ownerGitDir,
    );
    if (r.code !== 0) return undefined;
    return r.stdout.split("\n").filter((l) => l.trim() !== "").length;
  }

  /**
   * Removes a recorded worktree and its local branch: both must appear, together, in `git worktree list`.
   * `--force` only on the owner's tap. Never a remote branch.
   */
  async remove(repo: ResolvedRepo, path: string, branch: string, force: boolean): Promise<Done> {
    const listed = (await this.list(repo)).find((e) => samePath(e.path, path));
    if (!listed) return { ok: false, reason: "not in git worktree list" };
    if (listed.branch !== branch)
      return { ok: false, reason: `the worktree is on ${listed.branch ?? "no branch"}` };
    const r = await this.#retrying(() =>
      this.#git(repo, ["worktree", "remove", ...(force ? ["--force"] : []), path], 5 * 60_000),
    );
    if (r.code !== 0) return { ok: false, reason: firstLine(r.stderr) };
    const b = await this.#retrying(() => this.#git(repo, ["branch", "-D", branch]));
    return b.code === 0 ? { ok: true } : { ok: false, reason: `branch: ${firstLine(b.stderr)}` };
  }

  // ---- The clone layout (repo-clones.md §2.4) ----

  /**
   * `git clone --shared --no-checkout --no-tags <clone> <tree>`, the tree's own config (origin the real
   * remote, `push.default=nothing`, hooks and fsmonitor off), then `switch --no-track -c <branch> <commit>`.
   * A tree half made is deleted.
   */
  async createTree(o: {
    clone: string;
    tree: string;
    /** `~/.fushi/worktrees/<id>`: the tree must sit inside it. */
    root: string;
    remote: string;
    branch: string;
    commit: string;
    /** Who its commits are by: written into the tree's own config (`user.name`, `user.email`). */
    identity?: { name?: string; email?: string };
  }): Promise<Done> {
    if (!FULL.test(o.commit)) return { ok: false, reason: "the base must be a full commit hash" };
    if (!insideDir(o.tree, o.root)) return { ok: false, reason: `the tree must sit inside ${o.root}` };
    const fail = (r: GitResult | string): Done => {
      rmSync(o.tree, { recursive: true, force: true });
      return { ok: false, reason: typeof r === "string" ? r : firstLine(r.stderr) };
    };
    const c = await this.#o.git(
      [...SAFE, "clone", "--shared", "--no-checkout", "--no-tags", "--quiet", "--", o.clone, o.tree],
      { timeoutMs: 10 * 60_000 },
    );
    if (c.code !== 0) return fail(c);
    for (const [k, v] of [
      ["remote.origin.url", o.remote],
      ["push.default", "nothing"],
      ["core.hooksPath", "/dev/null"],
      ["core.fsmonitor", "false"],
      ["protocol.ext.allow", "never"],
      ...(o.identity?.name ? [["user.name", o.identity.name] as const] : []),
      ...(o.identity?.email ? [["user.email", o.identity.email] as const] : []),
    ] as const) {
      const r = await this.#tree(o.tree, ["config", k, v], { timeoutMs: 60_000 });
      if (r.code !== 0) return fail(r);
    }
    const s = await this.#tree(o.tree, ["switch", "--quiet", "--no-track", "-c", o.branch, o.commit], {
      timeoutMs: 10 * 60_000,
    });
    return s.code === 0 ? { ok: true } : fail(s);
  }

  /** The tree's local branch tip, from its own `.git`. */
  async treeTip(tree: string, branch: string): Promise<string | undefined> {
    const r = await this.#tree(tree, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], {
      timeoutMs: 60_000,
    });
    const h = r.stdout.trim();
    return r.code === 0 && FULL.test(h) ? h : undefined;
  }

  /**
   * How many commits the tree's HEAD has that `from` hasn't (a coding turn's commits), or undefined;
   * `ownerGitDir` for a checkout-layout tree.
   */
  async treeCommitsSince(tree: string, from: string, ownerGitDir?: string): Promise<number | undefined> {
    if (!FULL.test(from)) return undefined;
    const r = await this.#tree(
      tree,
      ["rev-list", "--count", `${from}..HEAD`],
      { timeoutMs: 60_000 },
      ownerGitDir,
    );
    const n = Number(r.stdout.trim());
    return r.code === 0 && Number.isInteger(n) && n >= 0 ? n : undefined;
  }

  /** Whether `tip` is `sha` or its ancestor, in the tree (the clone's fetched objects through the alternates). */
  async treeContained(tree: string, tip: string, sha: string): Promise<boolean> {
    if (tip === sha) return true;
    const r = await this.#tree(tree, ["merge-base", "--is-ancestor", tip, sha], { timeoutMs: 60_000 });
    return r.code === 0;
  }

  /**
   * What a push of `branch` carries since `base` (safeguards §2.3, `push_branch`'s card for a repo marked `readsHome`): its tip, and a text
   * with the commits, the diffstat, new files, binary files and large literal additions (a long line or a
   * long unbroken token, where data could hide). Read from the tree's own `.git`, pinned like the push.
   */
  async pushPreview(o: {
    tree: string;
    branch: string;
    base: string;
  }): Promise<{ ok: true; tip: string; detail: string } | { ok: false; reason: string }> {
    const pin = pinTree(o.tree);
    if (!pin.ok) {
      this.#o.refused?.(o.tree, pin.reason);
      return { ok: false, reason: `fushid didn't run git in the tree: ${pin.reason}` };
    }
    const tip = await this.treeTip(o.tree, o.branch);
    if (tip === undefined) return { ok: false, reason: `the tree has no branch ${o.branch}` };
    if (o.base.startsWith("-")) return { ok: false, reason: "the tree's base isn't a commit" };
    const git = async (args: string[]) => {
      const r = await this.#tree(o.tree, ["-c", "core.quotePath=false", ...args], { timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(firstLine(r.stderr) || `git ${args[0]} failed`);
      return r.stdout;
    };
    try {
      const range = `${o.base}..${tip}`;
      const log = (await git(["log", "--no-decorate", "--format=%h %s", "--max-count=21", range]))
        .split("\n")
        .filter((l) => l !== "");
      const count = Number((await git(["rev-list", "--count", range])).trim());
      const stat = (await git(["diff", "--no-ext-diff", "--no-renames", "--stat=100", o.base, tip]))
        .split("\n")
        .filter((l) => l !== "");
      const numstat = (await git(["diff", "--no-ext-diff", "--no-renames", "--numstat", o.base, tip]))
        .split("\n")
        .filter((l) => l !== "");
      const added = (
        await git(["diff", "--no-ext-diff", "--no-renames", "--name-only", "--diff-filter=A", o.base, tip])
      )
        .split("\n")
        .filter((l) => l !== "");
      const patch = await git(["diff", "--no-ext-diff", "--no-renames", "-U0", "--no-color", o.base, tip]);
      const binary = numstat.filter((l) => l.startsWith("-\t-\t")).map((l) => l.slice(4));
      const literals = largeLiterals(patch);
      const cap = <T>(xs: T[], n: number) => (xs.length > n ? xs.slice(0, n) : xs);
      const lines = [
        `\`${o.branch}\` at ${tip.slice(0, 7)}: ${count} commit${count === 1 ? "" : "s"} on top of ${o.base.slice(0, 7)}`,
        "",
        "Commits:",
        ...cap(log, 20).map((l) => `  ${l}`),
        ...(log.length > 20 ? [`  … and ${count - 20} more`] : []),
        "",
        "Changes:",
        ...(stat.length > 41 ? [...stat.slice(0, 40), "  …", stat.at(-1) as string] : stat).map(
          (l) => `  ${l.trim()}`,
        ),
        "",
        `New files: ${added.length === 0 ? "none" : ""}`,
        ...cap(added, 30).map((f) => `  ${f}`),
        ...(added.length > 30 ? [`  … and ${added.length - 30} more`] : []),
        `Binary files: ${binary.length === 0 ? "none" : ""}`,
        ...cap(binary, 30).map((f) => `  ${f}`),
        ...(binary.length > 30 ? [`  … and ${binary.length - 30} more`] : []),
        `Large literal additions: ${literals.length === 0 ? "none" : ""}`,
        ...cap(literals, 10).map((l) => `  ${l}`),
        ...(literals.length > 10 ? [`  … and ${literals.length - 10} more`] : []),
      ];
      return { ok: true, tip, detail: lines.join("\n") };
    } catch (err) {
      return { ok: false, reason: (err as Error).message.slice(0, 200) };
    }
  }

  /**
   * What a push of `tip` carries since `base` (clean writers step 3, ./scope.ts): the tree diff (`net`) and
   * every commit's own changes in base..tip (`history`, merges against each parent), each a path record with
   * renames off (a rename is its two paths), and `blobs`, which reads file contents the same checked way.
   * Never the session's word for an object: every object comes from FUSHI's clone (`gitDir`, which only
   * fushid's fetches write) or, for an object only the tree has, from the tree's own object folder, and every
   * one is hashed against its ID before it is used. The diffs are computed here, from those checked objects,
   * never by a git process reading the tree's folder again (the session writes it, and git doesn't check an
   * object on read). A commit below the range must be in the clone and an ancestor of the base; with
   * `onDefault`, the base must be an ancestor of that commit (the default branch's tip), so the code host's
   * PR can show nothing this review didn't. No replace refs, commit-graph, multi-pack index or attributes
   * file; no transport. A tree entry git itself refuses (`..`, `.git`, a `/`) refuses the push. A range past
   * REVIEW_LIMITS is refused: never a partial review.
   */
  async reviewPush(o: {
    gitDir: string;
    /** The tree's own `.git/objects`. */
    treeObjects: string;
    base: string;
    tip: string;
    /** The default branch's tip in the clone: the base must be its ancestor. */
    onDefault?: string;
    signal?: AbortSignal;
  }): Promise<
    | {
        ok: true;
        net: PathChange[];
        history: PathChange[];
        /** Objects' contents by ID, each checked against its ID; undefined when one isn't there or doesn't match. */
        blobs: (ids: readonly string[]) => Promise<Map<string, Buffer> | undefined>;
      }
    | { ok: false; reason: string }
  > {
    if (!OID.test(o.base) || !OID.test(o.tip) || (o.onDefault !== undefined && !OID.test(o.onDefault)))
      return { ok: false, reason: "the base and the tip must be full commit IDs" };
    const idBytes = o.base.length / 2;
    const ZERO_ID = "0".repeat(o.base.length);
    /** git in the clone; `tree`: the tree's own objects too, after the clone's. */
    const run = (
      args: readonly string[],
      x: { maxBytes?: number; binary?: boolean; input?: string; tree?: boolean } = {},
    ) =>
      this.#o.git(
        [
          ...READ_SAFE,
          "-c",
          "core.commitGraph=false",
          "-c",
          "core.multiPackIndex=false",
          "-c",
          "core.attributesFile=/dev/null",
          `--git-dir=${o.gitDir}`,
          ...args,
        ],
        {
          timeoutMs: 5 * 60_000,
          env: {
            ...(x.tree ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: o.treeObjects } : {}),
            GIT_NO_REPLACE_OBJECTS: "1",
            ...NO_TRANSPORT,
          },
          ...(o.signal ? { signal: o.signal } : {}),
          ...(x.maxBytes !== undefined ? { maxBytes: x.maxBytes } : {}),
          ...(x.binary ? { binary: true } : {}),
          ...(x.input !== undefined ? { input: x.input } : {}),
        },
      );
    const text = async (args: readonly string[], tree: boolean): Promise<string> => {
      const r = await run(args, { maxBytes: 16 * 1024 * 1024, tree });
      if (r.truncated) throw new Error(`the ${args[0]} output is over 16 MiB`);
      if (r.code !== 0) throw new Error(firstLine(r.stderr) || `git ${args[0]} failed`);
      return r.stdout;
    };
    /** Checked objects by ID: the range's (clone first, then the tree's), and the clone's as they are read. */
    const store = new Map<string, { type: string; data: Buffer }>();
    let bytes = 0;
    const read = async (ids: readonly string[], tree: boolean): Promise<boolean> => {
      const want = [...new Set(ids)].filter((id) => !store.has(id));
      if (want.length === 0) return true;
      if (want.some((id) => !OID.test(id) || id.length !== o.base.length)) return false;
      const r = await run(["cat-file", "--batch"], {
        input: `${want.join("\n")}\n`,
        binary: true,
        maxBytes: REVIEW_LIMITS.bytes - bytes + want.length * 100,
        tree,
      });
      if (r.code !== 0 || r.truncated || !r.bytes) return false;
      const objs = parseObjects(r.bytes);
      if (!objs) return false;
      for (const x of objs) {
        if (objectId(x.type, x.data, x.id.length) !== x.id) return false;
        bytes += x.data.length;
        store.set(x.id, { type: x.type, data: x.data });
      }
      return want.every((id) => store.has(id)) && bytes <= REVIEW_LIMITS.bytes;
    };
    /** An object, checked: the range's, or else the clone's alone. */
    const get = async (id: string, type: string): Promise<Buffer> => {
      if (!store.has(id) && !(await read([id], false)))
        throw new ReviewRefused(`an object the push needs isn't in FUSHI's clone, or doesn't match its ID`);
      const x = store.get(id);
      if (!x || x.type !== type) throw new ReviewRefused(`an object isn't the ${type} it should be`);
      return x.data;
    };
    const isAncestor = async (a: string, b: string): Promise<boolean> =>
      (await run(["merge-base", "--is-ancestor", a, b])).code === 0;
    const commitOf = async (id: string) => parseCommit(await get(id, "commit"), o.base.length);
    const treeOf = async (id: string) => parseTree(await get(id, "tree"), idBytes);
    const diffTrees = async (
      a: string | undefined,
      b: string | undefined,
      prefix: string,
    ): Promise<PathChange[]> => {
      if (a === b) return [];
      const A = a ? await treeOf(a) : new Map<string, TreeItem>();
      const B = b ? await treeOf(b) : new Map<string, TreeItem>();
      const out: PathChange[] = [];
      for (const name of [...new Set([...A.keys(), ...B.keys()])].sort()) {
        const x = A.get(name);
        const y = B.get(name);
        if (x && y && x.mode === y.mode && x.id === y.id) continue;
        const path = `${prefix}${name}`;
        const xTree = x?.mode === TREE_MODE;
        const yTree = y?.mode === TREE_MODE;
        if (xTree || yTree)
          out.push(...(await diffTrees(xTree ? x?.id : undefined, yTree ? y?.id : undefined, `${path}/`)));
        const xf = x && !xTree ? x : undefined;
        const yf = y && !yTree ? y : undefined;
        if (!xf && !yf) continue;
        out.push({
          path,
          oldMode: xf?.mode ?? "000000",
          newMode: yf?.mode ?? "000000",
          oldSha: xf?.id ?? ZERO_ID,
          newSha: yf?.id ?? ZERO_ID,
          status: xf && yf ? (xf.mode === yf.mode ? "M" : "T") : xf ? "D" : "A",
        });
      }
      return out;
    };
    try {
      const range = `${o.base}..${o.tip}`;
      if (o.onDefault !== undefined && !(await isAncestor(o.base, o.onDefault)))
        return {
          ok: false,
          reason:
            "the session's base isn't on the repo's default branch, so its PR would show commits fushid didn't review",
        };
      const count = Number((await text(["rev-list", "--count", range], true)).trim());
      if (!Number.isInteger(count)) return { ok: false, reason: "git didn't count the branch's commits" };
      if (count > REVIEW_LIMITS.commits)
        return {
          ok: false,
          reason: `the branch has ${count} commits since its base, more than the ${REVIEW_LIMITS.commits} fushid reviews: squash them`,
        };
      const ids = (await text(["rev-list", "--objects", "--no-object-names", range], true))
        .split("\n")
        .filter((l) => l !== "");
      if (ids.length > REVIEW_LIMITS.objects)
        return {
          ok: false,
          reason: `the push carries ${ids.length} objects, more than the ${REVIEW_LIMITS.objects} fushid checks: split it`,
        };
      if (!(await read(ids, true)))
        return {
          ok: false,
          reason: `an object the push would carry is missing, over ${REVIEW_LIMITS.bytes / 1024 / 1024} MiB in all, or doesn't match its ID`,
        };
      // The branch's own commits, walked from the tip through checked objects; below them, only the clone's
      // ancestors of the base.
      const mine = new Set<string>();
      const below = new Set<string>();
      const todo = [o.tip];
      while (todo.length > 0) {
        const c = todo.pop() as string;
        if (mine.has(c) || below.has(c)) continue;
        if (store.get(c)?.type !== "commit" || c === o.base) {
          below.add(c);
          continue;
        }
        mine.add(c);
        if (mine.size > REVIEW_LIMITS.commits)
          return { ok: false, reason: "the branch has too many commits to review" };
        todo.push(...(await commitOf(c)).parents);
      }
      for (const c of below)
        if (c !== o.base && !(await isAncestor(c, o.base)))
          return {
            ok: false,
            reason:
              "the branch holds commits that are neither the session's own nor its base's, which fushid didn't review",
          };
      // A commit of the default branch newer than the base, merged in, would pass as the session's own: the
      // code host's PR then shows the branch against that newer commit, a diff this review never saw (a check
      // the merge brought in and a later commit removed shows nowhere here). So the branch keeps to its base.
      if (o.onDefault !== undefined && o.onDefault !== o.base) {
        const newer = new Set(
          (await text(["rev-list", `${o.base}..${o.onDefault}`], false)).split("\n").filter((l) => l !== ""),
        );
        if ([...mine].some((c) => newer.has(c)))
          return {
            ok: false,
            reason:
              "the branch merged commits of the default branch newer than its base, so its PR would show a diff fushid didn't review: keep the branch on its base (drop the merge, and redo what you need on top of the base)",
          };
      }
      const tipTree = (await commitOf(o.tip)).tree;
      const net = await diffTrees((await commitOf(o.base)).tree, tipTree, "");
      const history: PathChange[] = [];
      for (const c of mine) {
        const k = await commitOf(c);
        if (k.parents.length === 0) history.push(...(await diffTrees(undefined, k.tree, "")));
        for (const p of k.parents) history.push(...(await diffTrees((await commitOf(p)).tree, k.tree, "")));
      }
      const blobs = async (want: readonly string[]) => {
        for (const id of want) if (!store.has(id) && !(await read([id], false))) return undefined;
        const m = new Map<string, Buffer>();
        for (const id of want) {
          const x = store.get(id);
          if (x?.type !== "blob") return undefined;
          m.set(id, x.data);
        }
        return m;
      };
      return { ok: true, net, history, blobs };
    } catch (err) {
      return { ok: false, reason: (err as Error).message.slice(0, 300) };
    }
  }

  /**
   * `git push <remote> refs/heads/<branch>:refs/heads/<branch>` from a coding tree's own `.git`, outside the
   * session's sandbox, with the owner's SSH agent (`push_branch`). `remote` is the repo's registered remote
   * (repos.yaml), pushed to by URL: nothing in the tree names where it goes. The tree's `remote.origin.url`
   * must still be `remote` with no `pushurl` (fushid wrote that config and the session can't), and the branch
   * must exist. One branch, no force, no delete, no tags, hooks off, the stock receive-pack: nothing else can
   * be pushed this way. Every command is pinned to the tree's own `.git` (`treeGit`). Never to a folder on
   * this machine (`isLocalRemote`): git would run `git-receive-pack` in that repo, with its own hooks and
   * `receive.*` config, which fushid's flags don't reach; the registry never lets such a repo code either.
   */
  async pushTree(o: {
    tree: string;
    /** `~/.fushi/worktrees/<id>`: the tree must sit inside it. */
    root: string;
    remote: string;
    branch: string;
    /**
     * The commit fushid reviewed (clean writers step 3), and the owner's card showed when there was one:
     * pushed only while it is the branch's tip, and pushed by its ID, so a commit made after the review isn't
     * sent either.
     */
    tip: string;
    signal?: AbortSignal;
  }): Promise<{ ok: true; tip: string; upToDate: boolean } | { ok: false; reason: string; fromGit?: true }> {
    if (!insideDir(o.tree, o.root) || o.tree === o.root)
      return { ok: false, reason: `the tree must sit inside ${o.root}` };
    if (!BRANCH.test(o.branch) || o.branch.split("/").some((p) => p === "" || p.startsWith(".")))
      return { ok: false, reason: `${o.branch} isn't a branch name fushid pushes` };
    if (o.remote.startsWith("-"))
      return { ok: false, reason: "the registered remote isn't a URL fushid pushes" };
    if (isLocalRemote(o.remote)) return { ok: false, reason: LOCAL_PUSH_REFUSED };
    const pin = pinTree(o.tree);
    if (!pin.ok) {
      this.#o.refused?.(o.tree, pin.reason);
      return { ok: false, reason: `fushid didn't run git in the tree: ${pin.reason}` };
    }
    const cfg = (key: string) => this.#tree(o.tree, ["config", "--get-all", key], { timeoutMs: 60_000 });
    const urls = (await cfg("remote.origin.url")).stdout.split("\n").filter((l) => l !== "");
    if (urls.length !== 1 || urls[0] !== o.remote)
      return { ok: false, reason: "the tree's origin isn't the repo's registered remote" };
    if ((await cfg("remote.origin.pushurl")).stdout.trim() !== "")
      return { ok: false, reason: "the tree's origin has a push URL fushid didn't write" };
    const tip = await this.treeTip(o.tree, o.branch);
    if (tip === undefined) return { ok: false, reason: `the tree has no branch ${o.branch}` };
    if (!OID.test(o.tip) || o.tip !== tip)
      return {
        ok: false,
        reason: `${o.branch} moved since fushid checked it (${o.tip.slice(0, 7)} → ${tip.slice(0, 7)}): call push_branch again`,
      };
    const ref = `refs/heads/${o.branch}`;
    const src = o.tip;
    const r = await this.#tree(
      o.tree,
      [
        // What fushid reviewed is what goes: no replace refs or commit-graph a session planted (`reviewPush`).
        "--no-replace-objects",
        "-c",
        "core.commitGraph=false",
        "-c",
        "core.multiPackIndex=false",
        "-c",
        "pack.useBitmaps=false",
        "-c",
        "push.followTags=false",
        "-c",
        "push.recurseSubmodules=no",
        "push",
        "--porcelain",
        "--no-verify",
        "--receive-pack=git-receive-pack",
        o.remote,
        `${src}:${ref}`,
      ],
      { timeoutMs: 5 * 60_000, ...(o.signal ? { signal: o.signal } : {}) },
    );
    if (r.code !== 0) {
      const rejected = /\[rejected\]|non-fast-forward|fetch first/i.test(`${r.stdout}\n${r.stderr}`);
      return rejected
        ? {
            ok: false,
            reason: `the code host has commits on ${o.branch} that your branch doesn't (rejected, non-fast-forward)`,
          }
        : r.timedOut
          ? { ok: false, reason: "the push timed out after 5 minutes" }
          : // git's own line, which may quote the code host's (`remote:`): it marks a session that reads it.
            { ok: false, reason: firstLine(r.stderr), fromGit: true };
    }
    return { ok: true, tip, upToDate: /\[up to date\]/.test(r.stdout) };
  }

  /** Whether a tree is whole: its own `.git` folder, on `branch` (reconcile at start). */
  treeOn(tree: string, branch: string): boolean {
    try {
      if (!lstatSync(join(tree, ".git")).isDirectory()) return false;
      return readFileSync(join(tree, ".git", "HEAD"), "utf8").trim() === `ref: refs/heads/${branch}`;
    } catch {
      return false;
    }
  }

  /**
   * Deletes a recorded tree: its path inside `root` (`~/.fushi/worktrees/<id>`), a clone of `clone` (its own
   * `.git`, borrowing from it). Never a remote branch; FUSHI's clone is untouched.
   */
  removeTree(o: { tree: string; root: string; clone?: string }): Done {
    if (!insideDir(o.tree, o.root) || o.tree === o.root)
      return { ok: false, reason: `${o.tree} isn't inside ${o.root}` };
    try {
      if (!lstatSync(join(o.tree, ".git")).isDirectory())
        return { ok: false, reason: "it has no .git of its own" };
      if (o.clone) {
        const alt = readFileSync(join(o.tree, ".git", "objects", "info", "alternates"), "utf8").trim();
        if (!samePath(alt, join(o.clone, "objects")))
          return { ok: false, reason: "it doesn't borrow from FUSHI's clone" };
      }
    } catch (err) {
      return { ok: false, reason: (err as Error).message.slice(0, 200) };
    }
    rmSync(o.tree, { recursive: true, force: true });
    return { ok: true };
  }

  /** Deletes a tree a failed start half made (inside `root` only). */
  dropTree(tree: string, root: string): void {
    if (insideDir(tree, root) && tree !== root) rmSync(tree, { recursive: true, force: true });
  }

  /** `git worktree prune`: git forgets worktrees whose folder is gone. */
  async prune(repo: ResolvedRepo): Promise<void> {
    await this.#git(repo, ["worktree", "prune"]);
  }

  /** Deletes a local branch fushid made for a worktree that never got created. */
  async dropBranch(repo: ResolvedRepo, branch: string): Promise<void> {
    await this.#git(repo, ["branch", "-D", branch]);
  }
}

/** The same folder, symlinks resolved where the folder exists (git prints real paths). */
export function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(a) === real(b);
}

function insideDir(p: string, dir: string): boolean {
  return p.startsWith(dir.endsWith("/") ? dir : `${dir}/`) && !p.split("/").includes("..");
}

function firstLine(text: string): string {
  return (text.trim().split("\n").at(-1) ?? "git failed").slice(0, 300) || "git failed";
}

/** The subject of a brief's worktree (default 3): the scope's first words, then 4 hex of the brief's hash. */
export function subjectOf(scope: string, hash: string): string {
  const words = scope
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w !== "");
  let slug = "";
  for (const w of words) {
    const next = slug === "" ? w.slice(0, 32) : `${slug}-${w}`;
    if (next.length > 32) break;
    slug = next;
  }
  return `${slug || "change"}-${hash.slice(0, 4)}`;
}

/** The worktree folder's name from the repo's template: `{prefix}` (the branch prefix, no slash) and `{subject}`. */
export function worktreeFolder(
  repo: Pick<ResolvedRepo, "worktreeName" | "branchPrefix">,
  subject: string,
): string {
  return repo.worktreeName
    .replaceAll("{prefix}", repo.branchPrefix.replace(/\/$/, ""))
    .replaceAll("{subject}", subject);
}

/** An added line this long, or holding an unbroken token this long, is a large literal (`pushPreview`). */
export const LITERAL_LINE = 300;
export const LITERAL_TOKEN = 80;

/**
 * Large literal additions in a `git diff -U0` patch: `file: +<start>… (N characters)` for each added line of
 * at least LITERAL_LINE characters or with an unbroken run of LITERAL_TOKEN letters, digits or `+/=_-`.
 */
export function largeLiterals(patch: string): string[] {
  const out: string[] = [];
  let file = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.slice(4).replace(/^b\//, "");
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const text = line.slice(1);
    const token = new RegExp(`[A-Za-z0-9+/=_-]{${LITERAL_TOKEN},}`).exec(text)?.[0];
    if (text.length < LITERAL_LINE && token === undefined) continue;
    const shown = (token ?? text).slice(0, 40);
    out.push(`${file}: +${shown}… (${(token ?? text).length} characters${token ? " unbroken" : ""})`);
  }
  return out;
}

/** `cat-file --batch` output: each object's ID, type and content; undefined when it doesn't parse or one is missing. */
function parseObjects(buf: Buffer): Array<{ id: string; type: string; data: Buffer }> | undefined {
  const out: Array<{ id: string; type: string; data: Buffer }> = [];
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(0x0a, at);
    if (nl < 0) return undefined;
    const [id, type, size] = buf.subarray(at, nl).toString("utf8").split(" ");
    const n = Number(size);
    if (!id || !type || type === "missing" || !Number.isInteger(n) || n < 0) return undefined;
    const start = nl + 1;
    if (start + n > buf.length) return undefined;
    out.push({ id, type, data: buf.subarray(start, start + n) });
    at = start + n + 1;
  }
  return out;
}

/** An object's ID as git computes it: the hash of `<type> <size>\0` and its content (SHA-1, or SHA-256). */
export function objectId(type: string, data: Buffer, idLength: number): string {
  return createHash(idLength === 64 ? "sha256" : "sha1")
    .update(`${type} ${data.length}\0`)
    .update(data)
    .digest("hex");
}

/** A tree's mode, as `parseTree` writes it (git writes `40000`). */
const TREE_MODE = "040000";

/** One tree entry: its mode (six digits) and its object's ID. */
interface TreeItem {
  mode: string;
  id: string;
}

/** Why a push's review refuses, in words for the session (`reviewPush`). */
class ReviewRefused extends Error {
  override name = "ReviewRefused";
}

/** A commit object's tree and parents (its header, up to the blank line). */
function parseCommit(data: Buffer, idLength: number): { tree: string; parents: string[] } {
  const end = data.indexOf("\n\n");
  const head = data
    .subarray(0, end < 0 ? data.length : end)
    .toString("utf8")
    .split("\n");
  const id = new RegExp(`^[0-9a-f]{${idLength}}$`);
  const tree = head[0]?.startsWith("tree ") ? head[0].slice(5) : "";
  if (!id.test(tree)) throw new ReviewRefused("a commit on the branch doesn't parse");
  const parents: string[] = [];
  for (const l of head.slice(1)) {
    if (!l.startsWith("parent ")) break;
    const p = l.slice(7);
    if (!id.test(p)) throw new ReviewRefused("a commit on the branch doesn't parse");
    parents.push(p);
  }
  return { tree, parents };
}

/**
 * A tree object's entries by name: `<mode> <name>\0<id>` each. A name git itself refuses (empty, `.`, `..`,
 * `.git` in any case, or holding a `/` or NUL) refuses the review: such a tree could say one path and mean
 * another.
 */
function parseTree(data: Buffer, idBytes: number): Map<string, TreeItem> {
  const out = new Map<string, TreeItem>();
  let at = 0;
  while (at < data.length) {
    const sp = data.indexOf(0x20, at);
    const nul = data.indexOf(0, sp + 1);
    if (sp < 0 || nul < 0 || nul + 1 + idBytes > data.length)
      throw new ReviewRefused("a tree on the branch doesn't parse");
    const mode = data.subarray(at, sp).toString("utf8").padStart(6, "0");
    const name = data.subarray(sp + 1, nul).toString("utf8");
    if (!/^[0-7]{6}$/.test(mode)) throw new ReviewRefused("a tree on the branch doesn't parse");
    if (name === "" || name === "." || name === ".." || name.includes("/") || isDotGit(name))
      throw new ReviewRefused(
        `a tree on the branch names an entry git refuses (${JSON.stringify(name.slice(0, 40))})`,
      );
    if (out.has(name)) throw new ReviewRefused("a tree on the branch names an entry twice");
    out.set(name, { mode, id: data.subarray(nul + 1, nul + 1 + idBytes).toString("hex") });
    at = nul + 1 + idBytes;
  }
  return out;
}

/**
 * A name a checkout would take as `.git`: in any case, with characters macOS ignores in a name, trailing dots
 * or spaces (Windows), or the short name `git~1` (as git's own checks: fsck's `.git` rules).
 */
function isDotGit(name: string): boolean {
  const n = name
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2063\u206a-\u206f\ufeff]/g, "")
    .replace(/[. ]+$/, "")
    .toLowerCase();
  return n === ".git" || n === "git~1";
}
