// Locked git tools for coding sessions (`commit` and `repo_status`, owner decision 2026-12-20):
// fushid inspects the coding tree first (`checkWorktreeGit`: plain `.git` dir, no redirect files,
// real objects/refs dirs, no http-alternates, alternates pointing strictly to FUSHI's clone, allowlisted
// `.git/config` with hooks and fsmonitor off, no nested `.git` anywhere in the tree, no populated submodule
// gitlinks), then runs git itself with a locked environment (`GIT_CONFIG_NOSYSTEM=1`,
// `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_EDITOR=true`, `GIT_PAGER=cat`, `GIT_ALLOW_PROTOCOL=none`, pinned
// `GIT_DIR`/`GIT_COMMON_DIR`/`GIT_WORK_TREE`) and fixed safe flags (`core.hooksPath=/dev/null`,
// `core.fsmonitor=false`, `submodule.recurse=false`, `--no-ext-diff`, `--no-textconv`, never `--no-index`).
import {
  chmodSync,
  type Dirent,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { GIT_REDIRECTS, NO_TRANSPORT, READ_SAFE } from "../process/git-safe.ts";
import { program } from "../process/programs.ts";
import { spawnProcess } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";
import { isDotGit, validateWorktreePath } from "./checks.ts";
import { pinTree } from "./worktrees.ts";

/** Environment variables pinned for every local `commit` and `repo_status` git invocation. */
export const LOCKED_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
  GIT_PAGER: "cat",
  LANG: "C",
  LC_ALL: "C",
  ...NO_TRANSPORT,
};

/** Global git options prepended to every local `commit` and `repo_status` git invocation. */
export const LOCKED_GIT_FLAGS: readonly string[] = [
  ...READ_SAFE,
  "-c",
  "safe.bareRepository=explicit",
  "-c",
  "submodule.recurse=false",
  "-c",
  "diff.ignoreSubmodules=all",
  "-c",
  "status.submoduleSummary=false",
  "-c",
  "commit.gpgSign=false",
  "-c",
  "tag.gpgSign=false",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "core.excludesFile=/dev/null",
  "-c",
  "core.editor=true",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
];

/**
 * Keys a clone-layout coding tree's `.git/config` may hold: only what `git clone` and fushid write
 * (`src/core/workspace/worktrees.ts`). Section and key names are lower-case as `git config --list` reports.
 */
const TREE_CONFIG: ReadonlyArray<readonly [RegExp, (v: string | undefined) => boolean]> = [
  [/^core\.repositoryformatversion$/, (v) => v === "0" || v === "1"],
  [
    /^core\.(filemode|logallrefupdates|ignorecase|precomposeunicode|symlinks)$/,
    (v) => v === "true" || v === "false",
  ],
  [/^core\.bare$/, (v) => v === "false"],
  [/^core\.hookspath$/, (v) => v === "/dev/null"],
  [/^core\.fsmonitor$/, (v) => v === "false"],
  [/^protocol\.ext\.allow$/, (v) => v === "never"],
  [/^push\.default$/, (v) => v === "nothing"],
  [/^remote\.origin\.(url|fetch|tagopt)$/, () => true],
  [/^branch\..+\.(remote|merge)$/, () => true],
  [/^user\.(name|email)$/, () => true],
  [/^extensions\.(objectformat|refstorage)$/, () => true],
];

const INDEX_MAX_BYTES = 64 * 1_048_576;
const WALK_MAX_ENTRIES = 250_000;
const GIT_OUTPUT_BYTES = 64 * 1024;
const GIT_OUTPUT_LINES = 400;
const GIT_TIMEOUT_MS = 30_000;
const SAFE_BASE_REF = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|(?![-.])[A-Za-z0-9._/-]{1,200})$/;

function isWithin(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && r !== ".." && !isAbsolute(r));
}

function realOf(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

function entryExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Walks `root` (skipping the top-level `.git` dir, never following symlinks) to reject any nested `.git`. */
function findNestedDotGit(root: string): { found?: string; tooLarge?: boolean } {
  const stack: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: "", depth: 0 }];
  let seen = 0;
  while (stack.length > 0) {
    const cur = stack.pop() as { dir: string; rel: string; depth: number };
    let entries: Dirent[];
    try {
      entries = readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      return { found: cur.rel || "." };
    }
    for (const ent of entries) {
      seen++;
      if (seen > WALK_MAX_ENTRIES) return { tooLarge: true };
      const name = String(ent.name);
      if (cur.depth === 0 && name === ".git") continue;
      const rel = cur.rel === "" ? name : `${cur.rel}/${name}`;
      if (isDotGit(name)) return { found: rel };
      if (ent.isDirectory()) stack.push({ dir: join(cur.dir, name), rel, depth: cur.depth + 1 });
    }
  }
  return {};
}

/** Reads `.git/objects/info/alternates` (if present, must be a plain file) and resolves each entry. */
function readAlternates(
  gitDir: string,
): { ok: true; paths: Array<string | undefined> } | { ok: false; reason: string } {
  const file = join(gitDir, "objects", "info", "alternates");
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(file);
  } catch {
    return { ok: true, paths: [] };
  }
  if (!st.isFile()) return { ok: false, reason: "`.git/objects/info/alternates` is not a plain file" };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { ok: false, reason: "`.git/objects/info/alternates` is unreadable" };
  }
  const paths = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => realOf(resolve(join(gitDir, "objects"), l)));
  return { ok: true, paths };
}

interface RawGitOpts {
  cwd: string;
  env?: Readonly<Record<string, string>>;
  secrets: Secrets;
  baseEnv?: NodeJS.ProcessEnv | undefined;
  timeoutMs?: number;
  maxBytes?: number;
  maxLines?: number;
  signal?: AbortSignal | undefined;
}

async function runLockedGit(args: readonly string[], o: RawGitOpts) {
  const gitBin = program("git", (o.baseEnv ?? process.env).PATH);
  return spawnProcess([gitBin, ...LOCKED_GIT_FLAGS, ...args], {
    env: { kind: "allowlist" },
    set: { ...LOCKED_GIT_ENV, ...o.env },
    secrets: o.secrets,
    ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
    cwd: o.cwd,
    timeoutMs: o.timeoutMs ?? GIT_TIMEOUT_MS,
    capture: {
      bytes: o.maxBytes ?? GIT_OUTPUT_BYTES,
      ...(o.maxLines !== undefined ? { lines: o.maxLines } : {}),
    },
    stderrCapture: { bytes: 8192, lines: 40 },
    ...(o.signal ? { signal: o.signal } : {}),
  });
}

export interface TreeCheckOptions {
  readonly tree: string;
  /** FUSHI's clone git dir(s) whose `objects` folder this worktree may borrow via alternates. */
  readonly cloneGitDirs: readonly string[];
  readonly secrets: Secrets;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type TreeCheckResult =
  | {
      readonly ok: true;
      readonly realRoot: string;
      readonly pinEnv: Readonly<Record<string, string>>;
      readonly config: ReadonlyMap<string, string | undefined>;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Verifies a coding worktree's git integrity before `commit` or `repo_status` runs:
 *   - `.git` is a plain folder with none of `GIT_REDIRECTS` (`commondir`, `gitdir`, `config.worktree`);
 *   - `.git/objects` and `.git/refs` are plain folders (and `objects/info`, `objects/pack` if present);
 *   - no `http-alternates`, and every line in `alternates` resolves strictly inside FUSHI's clone;
 *   - no nested `.git` (file, dir or symlink, including case/HFS+/NTFS variants) anywhere in the worktree;
 *   - `.git/config` is a plain file whose keys all match `TREE_CONFIG` with hooks and fsmonitor turned off;
 *   - git itself resolves `--absolute-git-dir` to `<root>/.git`;
 *   - no `160000` gitlink entry in the index has a `.git` folder on disk.
 */
export async function checkWorktreeGit(o: TreeCheckOptions): Promise<TreeCheckResult> {
  const realRoot = realOf(o.tree);
  if (realRoot === undefined) return { ok: false, reason: "worktree root is unreadable" };

  const pin = pinTree(realRoot);
  if (!pin.ok) return { ok: false, reason: pin.reason };

  const gitDir = join(realRoot, ".git");
  for (const f of GIT_REDIRECTS) {
    if (entryExists(join(gitDir, f)))
      return { ok: false, reason: `worktree \`.git\` contains redirect file \`${f}\`` };
  }

  for (const requiredDir of ["objects", "refs"]) {
    try {
      if (!lstatSync(join(gitDir, requiredDir)).isDirectory())
        return { ok: false, reason: `worktree \`.git/${requiredDir}\` is not a plain folder` };
    } catch {
      return { ok: false, reason: `worktree \`.git/${requiredDir}\` is missing` };
    }
  }
  for (const optDir of ["objects/info", "objects/pack"]) {
    try {
      if (!lstatSync(join(gitDir, optDir)).isDirectory())
        return { ok: false, reason: `worktree \`.git/${optDir}\` is not a plain folder` };
    } catch {}
  }

  try {
    if (!lstatSync(join(gitDir, "config")).isFile())
      return { ok: false, reason: "worktree `.git/config` is not a plain file" };
  } catch {
    return { ok: false, reason: "worktree `.git/config` is missing" };
  }

  if (entryExists(join(gitDir, "objects", "info", "http-alternates")))
    return { ok: false, reason: "worktree `.git` borrows objects via `http-alternates`" };

  const alts = readAlternates(gitDir);
  if (!alts.ok) return alts;
  if (alts.paths.length > 0) {
    const allowedClones = o.cloneGitDirs
      .map((g) => realOf(g))
      .filter((g): g is string => g !== undefined && g !== realRoot);
    if (alts.paths.some((a) => a === undefined || !allowedClones.some((c) => isWithin(a, c)))) {
      return {
        ok: false,
        reason: "worktree `.git` borrows objects from somewhere other than FUSHI's clone",
      };
    }
  }

  const nested = findNestedDotGit(realRoot);
  if (nested.tooLarge) return { ok: false, reason: "worktree has too many entries to verify safely" };
  if (nested.found !== undefined)
    return { ok: false, reason: `worktree contains a nested \`.git\` entry (${nested.found})` };

  // Confirm git itself discovers `<realRoot>/.git` without GIT_DIR override (catches bare repo tricks).
  const found = await runLockedGit(["rev-parse", "--absolute-git-dir"], {
    cwd: realRoot,
    env: { GIT_OPTIONAL_LOCKS: "0" },
    secrets: o.secrets,
    baseEnv: o.baseEnv,
    signal: o.signal,
  });
  const foundReal = found.exitCode === 0 ? realOf(found.stdout.text.trim()) : undefined;
  const expectedGitDir = realOf(gitDir);
  if (foundReal === undefined || foundReal !== expectedGitDir)
    return { ok: false, reason: "git resolved a different git directory than the worktree's own `.git`" };

  const cfg = await runLockedGit(["config", "--file", join(gitDir, "config"), "--list", "-z"], {
    cwd: realRoot,
    env: { ...pin.env, GIT_OPTIONAL_LOCKS: "0" },
    secrets: o.secrets,
    baseEnv: o.baseEnv,
    signal: o.signal,
  });
  if (cfg.exitCode !== 0 || cfg.stdout.truncated)
    return { ok: false, reason: "worktree `.git/config` could not be read cleanly" };

  const seen = new Map<string, string | undefined>();
  for (const entry of cfg.stdout.text.split("\0")) {
    if (entry === "") continue;
    const nl = entry.indexOf("\n");
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const value = nl < 0 ? undefined : entry.slice(nl + 1);
    const rule = TREE_CONFIG.find(([re]) => re.test(key));
    if (rule === undefined || !rule[1](value)) {
      return {
        ok: false,
        reason: `worktree \`.git/config\` contains a key FUSHI did not write (\`${key.slice(0, 60)}\`)`,
      };
    }
    seen.set(key, value);
  }
  if (seen.get("core.hookspath") !== "/dev/null" || seen.get("core.fsmonitor") !== "false") {
    return {
      ok: false,
      reason: "worktree `.git/config` does not disable hooks and fsmonitor",
    };
  }

  const index = await runLockedGit(["ls-files", "--stage", "-z"], {
    cwd: realRoot,
    env: { ...pin.env, GIT_OPTIONAL_LOCKS: "0" },
    secrets: o.secrets,
    baseEnv: o.baseEnv,
    maxBytes: INDEX_MAX_BYTES,
    signal: o.signal,
  });
  if (index.exitCode !== 0) return { ok: false, reason: "worktree index could not be inspected" };
  if (index.stdout.truncated)
    return { ok: false, reason: "worktree index is too large to check for submodules" };
  for (const entry of index.stdout.text.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const subPath = entry.slice(entry.indexOf("\t") + 1);
    if (entryExists(join(realRoot, subPath, ".git"))) {
      return {
        ok: false,
        reason: `worktree has a populated submodule git folder (${subPath.slice(0, 80)})`,
      };
    }
  }

  return { ok: true, realRoot, pinEnv: pin.env, config: seen };
}

interface ChangedFile {
  status: string;
  path: string;
}

function parseNameStatusZ(raw: string): ChangedFile[] {
  const parts = raw.split("\0");
  const out: ChangedFile[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i];
    if (!status) {
      i++;
      continue;
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = parts[i + 1] ?? "";
      const to = parts[i + 2] ?? "";
      if (from || to) out.push({ status, path: `${from} -> ${to}` });
      i += 3;
    } else {
      const p = parts[i + 1] ?? "";
      if (p) out.push({ status, path: p });
      i += 2;
    }
  }
  return out;
}

export interface CommitWorktreeOptions extends TreeCheckOptions {
  readonly message: string;
  readonly paths?: readonly string[] | undefined;
  readonly commitAs?: { readonly name?: string | undefined; readonly email: string } | undefined;
}

export interface CommitWorktreeResult {
  readonly ok: boolean;
  readonly text: string;
  readonly sha?: string | undefined;
  readonly files?: readonly ChangedFile[] | undefined;
}

/**
 * Stages changes (all changes or the validated `paths`) and creates a commit in the coding worktree using
 * locked git env/flags and a private temp message file (`-F`), returning fushid's own summary.
 */
export async function commitWorktree(o: CommitWorktreeOptions): Promise<CommitWorktreeResult> {
  if (typeof o.message !== "string" || o.message.trim() === "")
    return { ok: false, text: "Commit message must not be empty." };
  if (o.message.length > 16_000)
    return { ok: false, text: "Commit message is too long (max 16,000 characters)." };
  if (o.message.includes("\0")) return { ok: false, text: "Commit message cannot contain NUL bytes." };

  const validatedPaths: Array<{ relative: string; missing: boolean }> = [];
  if (o.paths !== undefined) {
    if (!Array.isArray(o.paths) || o.paths.length === 0)
      return { ok: false, text: "`paths`, when given, must list at least one file or folder." };
    if (o.paths.length > 200) return { ok: false, text: "`paths` may list at most 200 entries." };
    for (const p of o.paths) {
      const v = validateWorktreePath(o.tree, p, { allowMissing: true, allowDot: false });
      if (!v.ok) return { ok: false, text: `Refused commit path: ${v.reason}.` };
      validatedPaths.push({ relative: v.relative, missing: v.missing });
    }
  }

  const check = await checkWorktreeGit(o);
  if (!check.ok) return { ok: false, text: `Commit refused: ${check.reason}.` };

  for (const vp of validatedPaths) {
    if (!vp.missing) continue;
    const tracked = await runLockedGit(["ls-files", "--error-unmatch", "--", vp.relative], {
      cwd: check.realRoot,
      env: { ...check.pinEnv, GIT_OPTIONAL_LOCKS: "0" },
      secrets: o.secrets,
      baseEnv: o.baseEnv,
      signal: o.signal,
    });
    if (tracked.exitCode !== 0) {
      return {
        ok: false,
        text: `Refused commit path '${vp.relative}': path does not exist in the worktree and is not tracked by git.`,
      };
    }
  }

  const pathArgs = validatedPaths.length > 0 ? ["--", ...validatedPaths.map((p) => p.relative)] : [];
  const addArgs = validatedPaths.length > 0 ? ["add", "-A", ...pathArgs] : ["add", "-A", "--", "."];
  const added = await runLockedGit(addArgs, {
    cwd: check.realRoot,
    env: check.pinEnv,
    secrets: o.secrets,
    baseEnv: o.baseEnv,
    signal: o.signal,
  });
  if (added.exitCode !== 0) {
    const why = added.error ?? added.stderr.text.trim().split("\n")[0] ?? "git add failed";
    return { ok: false, text: `Commit failed while staging changes: ${why}` };
  }

  const staged = await runLockedGit(
    ["diff", "--cached", "--name-status", "-z", "--ignore-submodules=all", ...pathArgs],
    {
      cwd: check.realRoot,
      env: { ...check.pinEnv, GIT_OPTIONAL_LOCKS: "0" },
      secrets: o.secrets,
      baseEnv: o.baseEnv,
      signal: o.signal,
    },
  );
  if (staged.exitCode !== 0) return { ok: false, text: "Commit failed: could not inspect staged changes." };
  const files = parseNameStatusZ(staged.stdout.text);
  if (files.length === 0) return { ok: false, text: "Nothing to commit: no staged changes in the worktree." };

  const identityArgs: string[] = [];
  if (!check.config.has("user.name")) identityArgs.push("-c", `user.name=${o.commitAs?.name ?? "FUSHI"}`);
  if (!check.config.has("user.email"))
    identityArgs.push("-c", `user.email=${o.commitAs?.email ?? "fushi@localhost"}`);

  const msgDir = mkdtempSync(join(tmpdir(), "fushi-commit-msg-"));
  chmodSync(msgDir, 0o700);
  const msgFile = join(msgDir, "message.txt");
  try {
    writeFileSync(msgFile, o.message, { encoding: "utf8", mode: 0o600 });
    const committed = await runLockedGit(
      [...identityArgs, "commit", "--no-verify", "--no-gpg-sign", "--quiet", "-F", msgFile, ...pathArgs],
      {
        cwd: check.realRoot,
        env: check.pinEnv,
        secrets: o.secrets,
        baseEnv: o.baseEnv,
        signal: o.signal,
      },
    );
    if (committed.exitCode !== 0) {
      const why = committed.error ?? committed.stderr.text.trim().split("\n")[0] ?? "git commit failed";
      return { ok: false, text: `Commit failed: ${why}` };
    }
  } finally {
    rmSync(msgDir, { recursive: true, force: true });
  }

  const head = await runLockedGit(["rev-parse", "HEAD"], {
    cwd: check.realRoot,
    env: { ...check.pinEnv, GIT_OPTIONAL_LOCKS: "0" },
    secrets: o.secrets,
    baseEnv: o.baseEnv,
    signal: o.signal,
  });
  const sha = head.exitCode === 0 ? head.stdout.text.trim() : "";
  const short = sha.slice(0, 12) || "unknown";
  const shown = files.slice(0, 50).map((f) => `  ${f.status} ${f.path}`);
  const more = files.length > 50 ? [`  … and ${files.length - 50} more file(s)`] : [];
  const summary = [
    `Committed ${short}${sha ? ` (${sha})` : ""} — ${files.length} file${files.length === 1 ? "" : "s"} changed:`,
    ...shown,
    ...more,
  ].join("\n");
  return { ok: true, text: summary, ...(sha ? { sha } : {}), files };
}

export interface RepoStatusOptions extends TreeCheckOptions {
  readonly mode: "status" | "diff" | "log";
  readonly against?: "head" | "staged" | "base" | undefined;
  readonly stat?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly path?: string | undefined;
  /** The worktree's base commit or branch (from the registry row, never session-supplied). */
  readonly baseRef?: string | undefined;
}

/**
 * Read-only git inspection (`status`, `diff`, `log`) executed by fushid in the coding worktree with the
 * locked git environment and fixed safe flags (`--no-ext-diff`, `--no-textconv`, never `--no-index`).
 */
export async function repoStatusWorktree(o: RepoStatusOptions): Promise<{ ok: boolean; text: string }> {
  const check = await checkWorktreeGit(o);
  if (!check.ok) return { ok: false, text: `repo_status refused: ${check.reason}.` };

  let scopedPath: string | undefined;
  if (o.path !== undefined) {
    const v = validateWorktreePath(o.tree, o.path, { allowMissing: true, allowDot: true });
    if (!v.ok) return { ok: false, text: `Refused path for repo_status: ${v.reason}.` };
    if (v.missing) {
      const tracked = await runLockedGit(["ls-files", "--error-unmatch", "--", v.relative], {
        cwd: check.realRoot,
        env: { ...check.pinEnv, GIT_OPTIONAL_LOCKS: "0" },
        secrets: o.secrets,
        baseEnv: o.baseEnv,
        signal: o.signal,
      });
      const inHead =
        tracked.exitCode === 0
          ? true
          : (
              await runLockedGit(["cat-file", "-e", `HEAD:${v.relative}`], {
                cwd: check.realRoot,
                env: { ...check.pinEnv, GIT_OPTIONAL_LOCKS: "0" },
                secrets: o.secrets,
                baseEnv: o.baseEnv,
                signal: o.signal,
              })
            ).exitCode === 0;
      if (!inHead) {
        return {
          ok: false,
          text: `Refused path '${o.path}': path does not exist in the worktree and is not tracked.`,
        };
      }
    }
    if (v.relative !== "") scopedPath = v.relative;
  }

  let args: string[];
  if (o.mode === "status") {
    args = ["status", "--short", "--branch", "--untracked-files=normal", "--ignore-submodules=all"];
    if (scopedPath !== undefined) args.push("--", scopedPath);
  } else if (o.mode === "diff") {
    args = ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"];
    if (o.stat === true) args.push("--stat");
    const against = o.against ?? "head";
    if (against === "staged") {
      args.push("--cached");
    } else if (against === "base") {
      const base = o.baseRef;
      if (!base || !SAFE_BASE_REF.test(base) || base.includes(".."))
        return { ok: false, text: "No valid base commit is recorded for this worktree." };
      args.push(`${base}...HEAD`);
    } else {
      const hasHead = await runLockedGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
        cwd: check.realRoot,
        env: { ...check.pinEnv, GIT_OPTIONAL_LOCKS: "0" },
        secrets: o.secrets,
        baseEnv: o.baseEnv,
        signal: o.signal,
      });
      if (hasHead.exitCode === 0) args.push("HEAD");
    }
    if (scopedPath !== undefined) args.push("--", scopedPath);
  } else {
    const limit = Math.max(1, Math.min(50, Math.floor(o.limit ?? 10)));
    args = [
      "log",
      "--no-show-signature",
      "--no-ext-diff",
      "--no-textconv",
      "--oneline",
      "-n",
      String(limit),
      "HEAD",
    ];
    if (scopedPath !== undefined) args.push("--", scopedPath);
  }

  const res = await runLockedGit(args, {
    cwd: check.realRoot,
    env: { ...check.pinEnv, GIT_OPTIONAL_LOCKS: "0" },
    secrets: o.secrets,
    baseEnv: o.baseEnv,
    maxBytes: GIT_OUTPUT_BYTES,
    maxLines: GIT_OUTPUT_LINES,
    signal: o.signal,
  });
  if (res.exitCode !== 0) {
    const why = res.error ?? res.stderr.text.trim().split("\n")[0] ?? `git ${o.mode} failed`;
    return { ok: false, text: `repo_status (${o.mode}) failed: ${why}` };
  }
  const body = res.stdout.text.trimEnd();
  if (body === "") {
    if (o.mode === "diff") return { ok: true, text: "(no differences)" };
    if (o.mode === "log") return { ok: true, text: "(no commits)" };
    return { ok: true, text: "Working tree clean." };
  }
  return { ok: true, text: res.stdout.note ? `${body}\n${res.stdout.note}` : body };
}
