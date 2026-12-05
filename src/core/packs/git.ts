// Git for skill sources (skills and packs): the only git fushid runs on a skills source, and only on its own
// mirror (a bare repo under `~/.fushi/sources/.mirrors/`) or, for a repo's own skills, the registered repo's
// `.git`. Objects only: `ls-tree` and `cat-file --batch` read a commit's tree, so no checkout, no filters, no
// `git archive` attributes and no hooks run (`core.hooksPath=/dev/null`). argv only, never a shell (the
// shared spawn helper); the allowlisted environment plus the SSH agent and the Kerberos cache.
import { tmpdir } from "node:os";
import { NO_TRANSPORT, READ_SAFE, SAFE } from "../process/git-safe.ts";
import { program } from "../process/programs.ts";
import { spawnProcess } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";

/** One `ls-tree -r` entry: a blob (`100644`, `100755`), a symlink (`120000`) or a submodule (`160000`). */
export interface TreeEntry {
  mode: string;
  type: "blob" | "commit" | "tree";
  sha: string;
  /** Repo-relative, `/`-separated. */
  path: string;
}

/** What the snapshot code needs from git. Tests use a real temp repo; other tests fake it. */
export interface SourceGit {
  /** Fetches `ref` from `url` into the bare mirror at `mirror` (made when missing); the fetched commit. */
  fetch(mirror: string, url: string, ref: string): Promise<string>;
  /** A full commit hash, or undefined when `rev` names no commit there. */
  resolve(gitDir: string, rev: string): Promise<string | undefined>;
  /** Every entry under `paths` (the whole tree when omitted or empty) at `commit`. */
  lsTree(gitDir: string, commit: string, paths?: readonly string[]): Promise<TreeEntry[]>;
  /** The blobs' contents, by sha. */
  blobs(gitDir: string, shas: readonly string[]): Promise<Map<string, Buffer>>;
  /** `git diff --name-status` between two commits, under `path`; one `{status, path}` per file. */
  changed(
    gitDir: string,
    from: string,
    to: string,
    path?: string,
  ): Promise<Array<{ status: string; path: string }>>;
  /** `git diff --shortstat` between two commits (e.g. "3 files changed, 10 insertions(+)"). */
  shortstat(gitDir: string, from: string, to: string, path?: string): Promise<string>;
  /** The commits reachable from `to` and not from `from` (`git rev-list --count from..to`). */
  count?(gitDir: string, from: string, to: string): Promise<number>;
  /**
   * The committer date (`YYYY-MM-DD`) of the last commit reachable from `commit` that touched `paths`, or
   * undefined (knowledge read from a repo: a doc's `updated`).
   */
  lastChange?(gitDir: string, commit: string, paths: readonly string[]): Promise<string | undefined>;
}

const FULL = /^[0-9a-f]{40}$/;
/** The most a snapshot's blobs may hold together. */
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;

export class GitError extends Error {
  override name = "GitError";
}

/**
 * The real git, through the shared spawn helper (binary capture: blobs may be binary). `readOnly`: the
 * knowledge reads of a registered repo (knowledge.md §2.8): the code tools' read hardening (no pager,
 * signature program or alternates command a config names) and no transport at all, so `fetch` fails.
 */
export function realSourceGit(o: {
  secrets: () => Secrets;
  baseEnv?: NodeJS.ProcessEnv;
  readOnly?: boolean;
}): SourceGit {
  // Resolved once, as the runner is made (src/core/process/programs.ts), not on the PATH at each run.
  const git = program("git", (o.baseEnv ?? process.env).PATH);
  const run = async (args: readonly string[], input?: string, timeoutMs = 120_000): Promise<Buffer> => {
    const r = await spawnProcess([git, ...(o.readOnly ? READ_SAFE : SAFE), ...args], {
      env: o.readOnly ? { kind: "allowlist" } : { kind: "allowlist", extra: ["SSH_AUTH_SOCK", "KRB5CCNAME"] },
      set: { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...(o.readOnly ? NO_TRANSPORT : {}) },
      secrets: o.secrets(),
      ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
      cwd: tmpdir(),
      timeoutMs,
      capture: { bytes: MAX_SNAPSHOT_BYTES + 16 * 1024 * 1024, binary: true },
      stderrCapture: { bytes: 8192, lines: 40 },
      ...(input === undefined ? {} : { input }),
    });
    const what = args.find((a) => !a.startsWith("-")) ?? "git";
    if (r.error !== undefined) throw new GitError(`git ${what}: ${r.error}`);
    if (r.timedOut) throw new GitError(`git ${what}: timed out`);
    if (r.exitCode !== 0)
      throw new GitError(`git ${what}: ${r.stderr.text.trim().slice(0, 400) || `exit ${r.exitCode}`}`);
    if (r.stdout.truncated) throw new GitError(`git ${what}: output over ${MAX_SNAPSHOT_BYTES} bytes`);
    return r.stdout.bytes ?? Buffer.from(r.stdout.text, "utf8");
  };
  const g = (gitDir: string) => [`--git-dir=${gitDir}`];
  return {
    async fetch(mirror, url, ref) {
      try {
        await run([...g(mirror), "rev-parse", "--git-dir"]);
      } catch {
        await run(["init", "--bare", "--quiet", mirror]);
      }
      await run(
        [
          ...g(mirror),
          "fetch",
          "--quiet",
          "--no-tags",
          "--force",
          // The URL can never read as an option (`--upload-pack=…`).
          "--",
          url,
          `+refs/heads/${ref}:refs/heads/${ref}`,
        ],
        undefined,
        10 * 60_000,
      );
      const sha = (await run([...g(mirror), "rev-parse", "--verify", `refs/heads/${ref}^{commit}`]))
        .toString("utf8")
        .trim();
      if (!FULL.test(sha)) throw new GitError(`fetch of ${ref} gave no commit`);
      return sha;
    },
    async resolve(gitDir, rev) {
      try {
        const sha = (await run([...g(gitDir), "rev-parse", "--verify", "--quiet", `${rev}^{commit}`]))
          .toString("utf8")
          .trim();
        return FULL.test(sha) ? sha : undefined;
      } catch {
        return undefined;
      }
    },
    async lsTree(gitDir, commit, paths) {
      const out = await run([
        ...g(gitDir),
        "ls-tree",
        "-r",
        "-z",
        "--full-tree",
        commit,
        ...(paths && paths.length > 0 ? ["--", ...paths] : []),
      ]);
      return parseLsTree(out.toString("utf8"));
    },
    async blobs(gitDir, shas) {
      if (shas.length === 0) return new Map();
      const out = await run([...g(gitDir), "cat-file", "--batch"], `${shas.join("\n")}\n`);
      return parseBatch(out);
    },
    async changed(gitDir, from, to, path) {
      const out = await run([
        ...g(gitDir),
        "diff",
        "--name-status",
        "-z",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        from,
        to,
        ...(path ? ["--", path] : []),
      ]);
      const parts = out.toString("utf8").split("\0");
      const rows: Array<{ status: string; path: string }> = [];
      for (let i = 0; i + 1 < parts.length; i += 2)
        rows.push({ status: (parts[i] as string).trim(), path: parts[i + 1] as string });
      return rows;
    },
    async shortstat(gitDir, from, to, path) {
      const out = await run([
        ...g(gitDir),
        "diff",
        "--shortstat",
        "--no-ext-diff",
        "--no-textconv",
        from,
        to,
        ...(path ? ["--", path] : []),
      ]);
      return out.toString("utf8").trim();
    },
    async count(gitDir, from, to) {
      if (!FULL.test(from) || !FULL.test(to)) throw new GitError("count: not full commit hashes");
      const out = await run([...g(gitDir), "rev-list", "--count", `${from}..${to}`]);
      const n = Number(out.toString("utf8").trim());
      if (!Number.isInteger(n) || n < 0) throw new GitError("rev-list gave no count");
      return n;
    },
    async lastChange(gitDir, commit, paths) {
      if (!FULL.test(commit)) return undefined;
      const out = await run([
        ...g(gitDir),
        "log",
        "-1",
        "--no-color",
        "--format=%cs",
        commit,
        "--",
        ...paths,
      ]);
      const d = out.toString("utf8").trim();
      return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined;
    },
  };
}

/** `ls-tree -r -z` output: `<mode> <type> <sha>\t<path>\0`. */
export function parseLsTree(text: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const rec of text.split("\0")) {
    if (rec === "") continue;
    const tab = rec.indexOf("\t");
    const [mode, type, sha] = rec.slice(0, tab).split(" ");
    if (!mode || !sha || (type !== "blob" && type !== "commit" && type !== "tree"))
      throw new GitError(`unexpected ls-tree line: ${rec.slice(0, 80)}`);
    out.push({ mode, type, sha, path: rec.slice(tab + 1) });
  }
  return out;
}

/** `cat-file --batch` output: `<sha> <type> <size>\n<content>\n`, repeated; a missing object is an error. */
export function parseBatch(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(0x0a, at);
    if (nl < 0) throw new GitError("cat-file output cut short");
    const header = buf.subarray(at, nl).toString("utf8");
    const [sha, type, size] = header.split(" ");
    if (type === "missing" || !sha || size === undefined) throw new GitError(`object missing: ${header}`);
    const n = Number(size);
    const start = nl + 1;
    out.set(sha, buf.subarray(start, start + n));
    at = start + n + 1;
  }
  return out;
}
