// Locked, sandboxed git tools for coding sessions (`commit` and `repo_status`, owner decision 2026-12-20):
// fushid inspects the coding tree first (`checkWorktreeGit`: plain `.git` dir with an async lstat walk
// refusing any symlink, FIFO, socket or device anywhere inside `.git`, no redirect files, real
// objects/refs dirs, no http-alternates, alternates pointing strictly to FUSHI's clone's `objects/`,
// `.git/HEAD` on the recorded `refs/heads/<branch>`, `HEAD` descending from the recorded base commit,
// allowlisted `.git/config` with hooks and fsmonitor off, async nested-`.git` walk skipping gitignored
// folders git won't descend into, and no populated submodule gitlinks), then runs git inside a Seatbelt
// sandbox (`gitToolProfile`: no network, read-only for inspection, `.git` + fushid-private temp-index
// writes with `gitWriteDenies` for commits, read scope locked to the worktree and FUSHI's clone `objects/`).
// `commit` builds from a fresh fushid-private temporary index (`read-tree`, `add -A`, `write-tree`,
// `commit-tree` with the message on stdin — zero files written by fushid — then `update-ref`) so git never
// writes `COMMIT_EDITMSG`, forged index bits cannot bypass trust checks, and neither tool ever returns git's
// stderr to the session.
import {
  type Dirent,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { baseProfile, SANDBOX_EXEC, wayIn } from "../manifests/sandbox.ts";
import { gitWriteDenies, treeGitPlace, waysDown } from "../process/git-denies.ts";
import { GIT_REDIRECTS, NO_TRANSPORT, READ_SAFE } from "../process/git-safe.ts";
import { program } from "../process/programs.ts";
import { spawnProcess } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";
import { pathForms } from "../sessions/fspaths.ts";
import { isDotGit, isForbiddenWorktreeSegment, validateWorktreePath } from "./checks.ts";

/** Environment variables pinned for every local `commit` and `repo_status` git invocation. */
export const LOCKED_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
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
  "core.commitGraph=false",
  "-c",
  "core.multiPackIndex=false",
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
    /^core\.(filemode|logallrefupdates|ignorecase|precomposeunicode|symlinks|sparsecheckout|sparsecheckoutcone)$/,
    (v) => v === "true" || v === "false",
  ],
  [/^core\.autocrlf$/, (v) => v === "true" || v === "false" || v === "input"],
  [/^core\.eol$/, (v) => v === "lf" || v === "crlf" || v === "native"],
  [/^core\.safecrlf$/, (v) => v === "true" || v === "false" || v === "warn"],
  [/^core\.bare$/, (v) => v === "false"],
  [/^core\.hookspath$/, (v) => v === "/dev/null"],
  [/^core\.fsmonitor$/, (v) => v === "false"],
  [/^index\.sparse$/, (v) => v === "true" || v === "false"],
  [/^protocol\.ext\.allow$/, (v) => v === "never"],
  [/^push\.default$/, (v) => v === "nothing"],
  [/^remote\.origin\.(url|fetch|tagopt)$/, () => true],
  [/^branch\..+\.(remote|merge)$/, () => true],
  [/^user\.(name|email)$/, () => true],
  [/^extensions\.(objectformat|refstorage)$/, () => true],
  [/^extensions\.worktreeconfig$/, (v) => v === "true" || v === "false"],
];

/**
 * Keys `.git/config.worktree` may hold when sparse-checkout is enabled (`extensions.worktreeconfig=true`, W3).
 * Strict subset of `TREE_CONFIG`: only the sparse-checkout and sparse-index toggles git itself writes.
 */
const SPARSE_WORKTREE_CONFIG: ReadonlyArray<readonly [RegExp, (v: string | undefined) => boolean]> = [
  [/^core\.(sparsecheckout|sparsecheckoutcone)$/, (v) => v === "true" || v === "false"],
  [/^index\.sparse$/, (v) => v === "true" || v === "false"],
];

/**
 * Pins git environment variables for a clone-layout worktree whose `.git` is a plain folder with no
 * `commondir`/`gitdir` redirect files. Unlike `pinTree` (which forbids `config.worktree` unconditionally),
 * `checkWorktreeGit` validates `.git/config.worktree` strictly against `SPARSE_WORKTREE_CONFIG` so
 * sparse-checkout worktrees work while every non-sparse key in `config.worktree` remains refused (W3).
 */
function pinWorktreeForTools(
  realRoot: string,
): { ok: true; env: Record<string, string> } | { ok: false; reason: string } {
  const gitDir = join(realRoot, ".git");
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(gitDir);
  } catch {
    return { ok: false, reason: "its .git is missing" };
  }
  if (!st.isDirectory()) return { ok: false, reason: "its .git is not a plain folder" };
  for (const f of GIT_REDIRECTS) {
    if (f === "config.worktree") continue;
    if (entryExists(join(gitDir, f))) {
      return {
        ok: false,
        reason: `its .git/${f} exists, which could point git at another repository's config`,
      };
    }
  }
  return { ok: true, env: { GIT_DIR: gitDir, GIT_COMMON_DIR: gitDir, GIT_WORK_TREE: realRoot } };
}

const INDEX_MAX_BYTES = 64 * 1_048_576;
export const WALK_MAX_ENTRIES = 250_000;
const GIT_DIR_MAX_ENTRIES = 250_000;
const GIT_OUTPUT_BYTES = 64 * 1024;
const GIT_OUTPUT_LINES = 400;
const GIT_TIMEOUT_MS = 30_000;
const SAFE_BASE_REF = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|(?![-.])[A-Za-z0-9._/-]{1,200})$/;
const HEX_OID = /^[0-9a-f]{40,64}$/;

/** The sandbox inputs for `commit` and `repo_status` git subprocesses (B1/B2). */
export interface GitToolSandbox {
  readonly tree: string;
  readonly home: string;
  readonly fushiHome: string;
  /** FUSHI's clone git dir(s) whose `objects/` folder this worktree may borrow via alternates. */
  readonly cloneGitDirs: readonly string[];
  /** Broad read denies (always combined with `home` and `fushiHome`). */
  readonly broadReadDenies: readonly string[];
  /** Extra read paths re-opened inside `broadReadDenies` (minimal; tree and clone `objects/` are added automatically). */
  readonly readAllows: readonly string[];
  /** Hard read denies that always win (secrets, knowledge, registry, logs, checkout, clone refs/logs). */
  readonly hardReadDenies: readonly string[];
  /** Hard write denies that always win (FUSHI floor, neverWritable, checkout, shared memory). */
  readonly hardWriteDenies: readonly string[];
}

export interface GitToolRunRequest {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly mode: "read" | "write";
  readonly sandbox: GitToolSandbox;
  /** Fushid-private temp dir holding an ephemeral `GIT_INDEX_FILE` for `commit` (never session-writable, V1). */
  readonly tmpIndexDir?: string | undefined;
  /** Optional stdin piped directly to git (e.g. `commit-tree` message without writing a file, V1). */
  readonly input?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly secrets: Secrets;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly maxLines?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface GitToolRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly stdout: string;
  readonly stdoutTruncated: boolean;
  readonly stdoutNote?: string | undefined;
  /** Set only when the sandbox/runner itself refused to start (fixed fushid text, never git stderr). */
  readonly refused?: string | undefined;
  readonly error?: boolean | undefined;
}

export interface GitToolRunner {
  run(req: GitToolRunRequest): Promise<GitToolRunResult>;
}

function sbpl(p: string): string {
  if (/["\\\n\r\0]/.test(p)) throw new Error(`a git tool path FUSHI can't put in a sandbox profile: ${p}`);
  return `"${p}"`;
}

const subpaths = (paths: readonly string[]) =>
  [...new Set(paths.flatMap((p) => pathForms(p)))].map((p) => `(subpath ${sbpl(p)})`).join(" ");
const literals = (paths: readonly string[]) =>
  [...new Set(paths.flatMap((p) => pathForms(p)))].map((p) => `(literal ${sbpl(p)})`).join(" ");

/** Clone `objects/` folders allowed for git alternates (never clone `refs/`, `packed-refs`, `logs/` or `config`). */
function cloneObjectDirs(cloneGitDirs: readonly string[]): string[] {
  const out: string[] = [];
  for (const g of cloneGitDirs) {
    if (basename(g) === "objects") {
      out.push(g);
    } else {
      out.push(join(g, "objects"), join(g, ".git", "objects"));
    }
  }
  return out;
}

/**
 * Builds the macOS Seatbelt SBPL profile for one `commit` / `repo_status` git invocation (B1/B2/V1):
 *   - zero network (`baseProfile({ tls: false })`);
 *   - `mode === "read"`: zero disk writes (only `/dev/null`, `/dev/zero`, `/dev/tty`, `/dev/dtracehelper`, `/dev/fd/`);
 *   - `mode === "write"`: writes only inside `<tree>/.git` and the fushid-private temp-index folder (if any),
 *     with `hardWriteDenies` and `gitWriteDenies` + `waysDown` denied last;
 *   - reads: denies `$HOME`, `fushiHome` and `broadReadDenies`, re-allows only `tree`, FUSHI's clone `objects/`,
 *     the fushid-private temp-index folder (if any), and `readAllows` (+ metadata `wayIn`), then denies
 *     `hardReadDenies` last.
 */
export function gitToolProfile(
  s: GitToolSandbox,
  mode: "read" | "write",
  extra: { tmpIndexDir?: string | undefined; extraReads?: readonly string[] | undefined } = {},
): string {
  const lines = baseProfile({ tls: false });
  const devWrites = `${literals(["/dev/null", "/dev/zero", "/dev/tty", "/dev/dtracehelper"])} (regex #"^/dev/fd/")`;
  lines.push("(deny file-write*)");
  if (mode === "read") {
    lines.push(`(allow file-write* ${devWrites})`);
  } else {
    const git = gitWriteDenies(treeGitPlace(s.tree));
    const gitFiles = git.filter((d) => !d.folder).map((d) => d.path);
    const gitFolders = git.filter((d) => d.folder).map((d) => d.path);
    const gitWays = waysDown(
      git.map((d) => d.path),
      s.tree,
    );
    const writeTargets = [join(s.tree, ".git"), ...(extra.tmpIndexDir ? [extra.tmpIndexDir] : [])];
    lines.push(`(allow file-write* ${subpaths(writeTargets)} ${devWrites})`);
    if (s.hardWriteDenies.length > 0) lines.push(`(deny file-write* ${subpaths(s.hardWriteDenies)})`);
    const gitDenyParts = [
      ...(gitFiles.length + gitWays.length > 0 ? [literals([...gitFiles, ...gitWays])] : []),
      ...(gitFolders.length > 0 ? [subpaths(gitFolders)] : []),
    ];
    if (gitDenyParts.length > 0) lines.push(`(deny file-write* ${gitDenyParts.join(" ")})`);
  }

  const broadDenies = [...new Set([s.home, s.fushiHome, ...s.broadReadDenies])].filter((p) => p !== "");
  const allows = [
    s.tree,
    ...cloneObjectDirs(s.cloneGitDirs),
    ...(extra.tmpIndexDir ? [extra.tmpIndexDir] : []),
    ...s.readAllows,
    ...(extra.extraReads ?? []),
  ];
  if (broadDenies.length > 0) {
    lines.push(`(deny file-read* ${subpaths(broadDenies)})`);
    lines.push(`(allow file-read* ${subpaths(allows)})`);
    const expandedAllows = [...new Set(allows.flatMap((p) => pathForms(p)))];
    const expandedRoots = [...new Set(broadDenies.flatMap((p) => pathForms(p)))];
    const ways = new Set<string>();
    for (const root of expandedRoots) for (const w of wayIn(expandedAllows, root)) ways.add(w);
    if (ways.size > 0) lines.push(`(allow file-read-metadata ${literals([...ways].sort())})`);
  }
  if (s.hardReadDenies.length > 0) lines.push(`(deny file-read* ${subpaths(s.hardReadDenies)})`);
  return lines.join("\n");
}

let cachedRealMacGit: Promise<string> | undefined;

/**
 * Resolves `git` for Seatbelt invocations: on macOS `/usr/bin/git` is Apple's `xcrun` stub, which tries to
 * read/write `/var/folders/.../T/xcrun_db-*` and falls back to spawning `xcodebuild` (~2s per call!) inside
 * a sandbox that denies `/var/folders`. Resolve the underlying git binary once via `xcrun --find git`.
 */
async function resolveSandboxedGit(pathEnv: string | undefined): Promise<string> {
  const bin = program("git", pathEnv);
  if (process.platform === "darwin" && bin === "/usr/bin/git") {
    cachedRealMacGit ??= spawnProcess(["/usr/bin/xcrun", "--find", "git"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      cwd: "/",
      timeoutMs: 5_000,
      capture: { bytes: 1024, lines: 5 },
      stderrCapture: { bytes: 1024, lines: 5 },
    }).then((r) => {
      const found = r.exitCode === 0 ? r.stdout.text.trim() : "";
      return found.startsWith("/") && found !== "/usr/bin/git" ? found : bin;
    });
    return cachedRealMacGit;
  }
  return bin;
}

/** Runs `commit` / `repo_status` git calls on macOS inside Seatbelt (`gitToolProfile`). */
export function macGitToolRunner(o: { sandboxExec?: string } = {}): GitToolRunner {
  const exe = o.sandboxExec ?? SANDBOX_EXEC;
  return {
    async run(req) {
      const gitBin = await resolveSandboxedGit((req.baseEnv ?? process.env).PATH);
      const binDir = dirname(gitBin);
      const extraReads = isWithin(binDir, req.sandbox.home) ? [binDir] : undefined;
      let profile: string;
      try {
        profile = gitToolProfile(req.sandbox, req.mode, { tmpIndexDir: req.tmpIndexDir, extraReads });
      } catch {
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          aborted: false,
          stdout: "",
          stdoutTruncated: false,
          refused: "the git sandbox could not start",
        };
      }
      const res = await spawnProcess([exe, "-p", profile, gitBin, ...LOCKED_GIT_FLAGS, ...req.args], {
        env: { kind: "allowlist" },
        set: { ...LOCKED_GIT_ENV, ...req.env },
        secrets: req.secrets,
        ...(req.baseEnv ? { baseEnv: req.baseEnv } : {}),
        cwd: req.cwd,
        timeoutMs: req.timeoutMs ?? GIT_TIMEOUT_MS,
        killGroupOnExit: true,
        ...(req.input !== undefined ? { input: req.input } : {}),
        capture: {
          bytes: req.maxBytes ?? GIT_OUTPUT_BYTES,
          ...(req.maxLines !== undefined ? { lines: req.maxLines } : {}),
        },
        stderrCapture: { bytes: 4096, lines: 20 },
        ...(req.signal ? { signal: req.signal } : {}),
      });
      return {
        exitCode: res.exitCode,
        signal: res.signal,
        timedOut: res.timedOut,
        aborted: res.aborted,
        stdout: res.stdout.text,
        stdoutTruncated: res.stdout.truncated,
        ...(res.stdout.note ? { stdoutNote: res.stdout.note } : {}),
        ...(res.error !== undefined ? { error: true } : {}),
      };
    },
  };
}

/** Fail-closed git tool runner on platforms without Seatbelt (Linux and others in M0). */
export function refusingGitToolRunner(platform: string): GitToolRunner {
  return {
    run: async () => ({
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: false,
      stdout: "",
      stdoutTruncated: false,
      refused: `locked git tools run only on macOS in M0: on ${platform} fushid has no Seatbelt sandbox for git`,
    }),
  };
}

export function platformGitToolRunner(platform: NodeJS.Platform = process.platform): GitToolRunner {
  return platform === "darwin" ? macGitToolRunner() : refusingGitToolRunner(platform);
}

function formatGitFailure(prefix: string, res: GitToolRunResult): string {
  if (res.refused !== undefined) return `${prefix}: ${res.refused}`;
  if (res.timedOut) return `${prefix} (timed out).`;
  if (res.aborted) return `${prefix} (aborted).`;
  if (res.exitCode !== null) return `${prefix} (exit ${res.exitCode}).`;
  if (res.signal !== null) return `${prefix} (${res.signal}).`;
  return `${prefix} (could not run git).`;
}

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

/**
 * Asynchronously `lstat`-walks every entry inside `.git` and refuses any symlink, FIFO, socket or device
 * anywhere under `.git` (B1/B2). Only plain regular files and plain directories are allowed.
 */
async function checkGitDirEntries(
  gitDir: string,
  maxEntries = GIT_DIR_MAX_ENTRIES,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const stack: Array<{ dir: string; rel: string }> = [{ dir: gitDir, rel: "" }];
  let seen = 0;
  while (stack.length > 0) {
    const cur = stack.pop() as { dir: string; rel: string };
    let entries: Dirent[];
    try {
      entries = await readdir(cur.dir, { withFileTypes: true });
    } catch {
      return { ok: false, reason: `worktree \`.git${cur.rel ? `/${cur.rel}` : ""}\` is unreadable` };
    }
    for (const ent of entries) {
      seen++;
      if (seen > maxEntries) {
        return {
          ok: false,
          reason: `worktree \`.git\` has more than ${maxEntries.toLocaleString("en-US")} entries and cannot be verified safely`,
        };
      }
      const name = String(ent.name);
      const rel = cur.rel === "" ? name : `${cur.rel}/${name}`;
      const full = join(cur.dir, name);
      if (ent.isSymbolicLink()) {
        return {
          ok: false,
          reason: `worktree \`.git/${rel}\` is a symlink (symlinks inside \`.git\` are refused)`,
        };
      }
      if (ent.isDirectory()) {
        stack.push({ dir: full, rel });
        continue;
      }
      if (ent.isFile()) continue;
      // Fall back to lstat when d_type is DT_UNKNOWN or a special file (FIFO, socket, device).
      let st: Awaited<ReturnType<typeof lstat>>;
      try {
        st = await lstat(full);
      } catch {
        return { ok: false, reason: `worktree \`.git/${rel}\` could not be inspected` };
      }
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          reason: `worktree \`.git/${rel}\` is a symlink (symlinks inside \`.git\` are refused)`,
        };
      }
      if (st.isDirectory()) {
        stack.push({ dir: full, rel });
      } else if (!st.isFile()) {
        return { ok: false, reason: `worktree \`.git/${rel}\` is not a plain file or folder` };
      }
    }
  }
  return { ok: true };
}

/**
 * Asynchronously walks `root` (skipping the top-level `.git` dir and gitignored folders git won't descend
 * into, never following symlinks) to reject any nested `.git` entry (S4).
 */
async function findNestedDotGit(
  root: string,
  ignoredDirs: ReadonlySet<string>,
  maxEntries: number,
): Promise<{ found?: string; tooLarge?: boolean }> {
  const stack: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: "", depth: 0 }];
  let seen = 0;
  while (stack.length > 0) {
    const cur = stack.pop() as { dir: string; rel: string; depth: number };
    let entries: Dirent[];
    try {
      entries = await readdir(cur.dir, { withFileTypes: true });
    } catch {
      return { found: cur.rel || "." };
    }
    for (const ent of entries) {
      seen++;
      if (seen > maxEntries) return { tooLarge: true };
      const name = String(ent.name);
      if (cur.depth === 0 && name === ".git") continue;
      const rel = cur.rel === "" ? name : `${cur.rel}/${name}`;
      if (isDotGit(name)) return { found: rel };
      if (ent.isSymbolicLink()) continue;
      let isDir = ent.isDirectory();
      if (!isDir && !ent.isFile()) {
        try {
          const st = await lstat(join(cur.dir, name));
          if (st.isSymbolicLink()) continue;
          isDir = st.isDirectory();
        } catch {
          continue;
        }
      }
      if (isDir) {
        if (ignoredDirs.has(rel)) continue;
        stack.push({ dir: join(cur.dir, name), rel, depth: cur.depth + 1 });
      }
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

/** Reads and validates `.git/HEAD` (plain file, `ref: refs/heads/<branch>`, matching `expectedBranch` if given). */
function readHeadBranch(
  gitDir: string,
  expectedBranch?: string,
): { ok: true; branch: string; headRef: string } | { ok: false; reason: string } {
  const headPath = join(gitDir, "HEAD");
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(headPath);
  } catch {
    return { ok: false, reason: "worktree `.git/HEAD` is missing" };
  }
  if (!st.isFile() || st.size > 4096)
    return { ok: false, reason: "worktree `.git/HEAD` is not a plain file" };
  let raw: string;
  try {
    raw = readFileSync(headPath, "utf8").trim();
  } catch {
    return { ok: false, reason: "worktree `.git/HEAD` is unreadable" };
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in ref names.
  const m = /^ref:\s*refs\/heads\/([^\x00-\x1f\x7f]+)$/.exec(raw);
  const branch = m?.[1];
  if (
    !branch ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.includes("..") ||
    branch.endsWith(".lock")
  ) {
    return { ok: false, reason: "worktree `.git/HEAD` must point to a local branch under `refs/heads/`" };
  }
  if (expectedBranch !== undefined && branch !== expectedBranch) {
    return {
      ok: false,
      reason: `worktree \`.git/HEAD\` points to \`${branch}\` instead of the recorded branch \`${expectedBranch}\``,
    };
  }
  return { ok: true, branch, headRef: `refs/heads/${branch}` };
}

export interface TreeCheckOptions {
  readonly tree: string;
  /** FUSHI's clone git dir(s) whose `objects/` folder this worktree may borrow via alternates. */
  readonly cloneGitDirs: readonly string[];
  /** Sandbox configuration enforced for every git subprocess (B1/B2). */
  readonly sandbox: GitToolSandbox;
  /** Optional runner override (defaults to `platformGitToolRunner()`: Seatbelt on macOS, fail-closed elsewhere). */
  readonly runner?: GitToolRunner | undefined;
  /** Recorded branch name (from the registry row); if given, `.git/HEAD` must match `refs/heads/<expectedBranch>`. */
  readonly expectedBranch?: string | undefined;
  /** Recorded base commit or ref (from the registry row); if given and `HEAD` exists, `HEAD` must descend from it. */
  readonly baseRef?: string | undefined;
  /** Non-ignored tree entry limit for the nested-`.git` walk (defaults to `WALK_MAX_ENTRIES = 250_000`). */
  readonly walkMaxEntries?: number | undefined;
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
      readonly branch: string;
      readonly headRef: string;
      readonly headSha?: string | undefined;
      readonly baseSha?: string | undefined;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Verifies a coding worktree's git integrity before `commit` or `repo_status` runs:
 *   - `.git` is a plain folder with no redirect files and NO symlink, FIFO, socket or device anywhere inside `.git`;
 *   - `.git/objects` and `.git/refs` are plain folders (and `objects/info`, `objects/pack` if present);
 *   - no `http-alternates`, and every line in `alternates` resolves strictly inside FUSHI's clone's `objects/`;
 *   - `.git/HEAD` is a plain file pointing to `refs/heads/<branch>` (matching `expectedBranch` when supplied);
 *   - git (inside the read-only Seatbelt sandbox) resolves `--absolute-git-dir` to `<root>/.git`;
 *   - `.git/config` is a plain file whose keys all match `TREE_CONFIG` with hooks and fsmonitor turned off;
 *   - when `baseRef` is supplied and `HEAD` exists, `HEAD` descends from `baseRef`;
 *   - async nested-`.git` walk skips gitignored folders git won't descend into and refuses any nested `.git`;
 *   - no `160000` gitlink entry in the index has a populated `.git` folder on disk.
 */
export async function checkWorktreeGit(o: TreeCheckOptions): Promise<TreeCheckResult> {
  const realRoot = realOf(o.tree);
  if (realRoot === undefined) return { ok: false, reason: "worktree root is unreadable" };

  const pin = pinWorktreeForTools(realRoot);
  if (!pin.ok) return { ok: false, reason: pin.reason };

  const gitDir = join(realRoot, ".git");
  for (const f of GIT_REDIRECTS) {
    if (f === "config.worktree") continue;
    if (entryExists(join(gitDir, f)))
      return { ok: false, reason: `worktree \`.git\` contains redirect file \`${f}\`` };
  }

  const gitDirClean = await checkGitDirEntries(gitDir);
  if (!gitDirClean.ok) return gitDirClean;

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

  const head = readHeadBranch(gitDir, o.expectedBranch);
  if (!head.ok) return head;

  if (entryExists(join(gitDir, "objects", "info", "http-alternates")))
    return { ok: false, reason: "worktree `.git` borrows objects via `http-alternates`" };

  const alts = readAlternates(gitDir);
  if (!alts.ok) return alts;
  if (alts.paths.length > 0) {
    const allowedObjects = o.cloneGitDirs
      .flatMap((g) => (basename(g) === "objects" ? [g] : [join(g, "objects"), join(g, ".git", "objects")]))
      .map((g) => realOf(g))
      .filter((g): g is string => g !== undefined && !isWithin(g, realRoot));
    if (alts.paths.some((a) => a === undefined || !allowedObjects.some((c) => isWithin(a, c)))) {
      return {
        ok: false,
        reason: "worktree `.git` borrows objects from somewhere other than FUSHI's clone",
      };
    }
  }

  const runner = o.runner ?? platformGitToolRunner();
  const sandbox: GitToolSandbox = { ...o.sandbox, tree: realRoot };
  const readGit = (args: readonly string[], env?: Readonly<Record<string, string>>, maxBytes?: number) =>
    runner.run({
      args,
      cwd: realRoot,
      mode: "read",
      sandbox,
      env: { GIT_OPTIONAL_LOCKS: "0", ...env },
      secrets: o.secrets,
      baseEnv: o.baseEnv,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      signal: o.signal,
    });

  // Confirm git itself discovers `<realRoot>/.git` without GIT_DIR override (catches bare repo tricks).
  const found = await readGit(["rev-parse", "--absolute-git-dir"]);
  if (found.refused !== undefined) return { ok: false, reason: found.refused };
  const foundReal = found.exitCode === 0 ? realOf(found.stdout.trim()) : undefined;
  const expectedGitDir = realOf(gitDir);
  if (foundReal === undefined || foundReal !== expectedGitDir)
    return { ok: false, reason: "git resolved a different git directory than the worktree's own `.git`" };

  const cfg = await readGit(["config", "--file", join(gitDir, "config"), "--list", "-z"], pin.env);
  if (cfg.refused !== undefined) return { ok: false, reason: cfg.refused };
  if (cfg.exitCode !== 0 || cfg.stdoutTruncated)
    return { ok: false, reason: "worktree `.git/config` could not be read cleanly" };

  const seen = new Map<string, string | undefined>();
  const validateConfigList = (
    stdout: string,
    label: string,
    rules: ReadonlyArray<readonly [RegExp, (v: string | undefined) => boolean]>,
  ): { ok: true } | { ok: false; reason: string } => {
    for (const entry of stdout.split("\0")) {
      if (entry === "") continue;
      const nl = entry.indexOf("\n");
      const key = nl < 0 ? entry : entry.slice(0, nl);
      const value = nl < 0 ? undefined : entry.slice(nl + 1);
      const rule = rules.find(([re]) => re.test(key));
      if (rule === undefined || !rule[1](value)) {
        return {
          ok: false,
          reason: `worktree \`${label}\` contains a key FUSHI did not write (\`${key.slice(0, 60)}\`)`,
        };
      }
      seen.set(key, value);
    }
    return { ok: true };
  };
  const cfgOk = validateConfigList(cfg.stdout, ".git/config", TREE_CONFIG);
  if (!cfgOk.ok) return cfgOk;

  // When sparse-checkout is active (`extensions.worktreeconfig=true`), git also reads `.git/config.worktree`;
  // validate every key strictly against `SPARSE_WORKTREE_CONFIG` (plain file only, sparse toggles only, W3).
  const wtConfigPath = join(gitDir, "config.worktree");
  if (entryExists(wtConfigPath)) {
    try {
      if (!lstatSync(wtConfigPath).isFile())
        return { ok: false, reason: "worktree `.git/config.worktree` is not a plain file" };
    } catch {
      return { ok: false, reason: "worktree `.git/config.worktree` could not be inspected" };
    }
    const wtCfg = await readGit(["config", "--file", wtConfigPath, "--list", "-z"], pin.env);
    if (wtCfg.refused !== undefined) return { ok: false, reason: wtCfg.refused };
    if (wtCfg.exitCode !== 0 || wtCfg.stdoutTruncated)
      return { ok: false, reason: "worktree `.git/config.worktree` could not be read cleanly" };
    const wtCfgOk = validateConfigList(wtCfg.stdout, ".git/config.worktree", SPARSE_WORKTREE_CONFIG);
    if (!wtCfgOk.ok) return wtCfgOk;
  }

  if (seen.get("core.hookspath") !== "/dev/null" || seen.get("core.fsmonitor") !== "false") {
    return {
      ok: false,
      reason: "worktree `.git/config` does not disable hooks and fsmonitor",
    };
  }

  // Resolve HEAD commit and (when recorded) check ancestry from `baseRef` (N3).
  const headRes = await readGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], pin.env);
  const headCandidate = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
  const headSha = HEX_OID.test(headCandidate) ? headCandidate : undefined;

  let baseSha: string | undefined;
  if (o.baseRef !== undefined) {
    if (!SAFE_BASE_REF.test(o.baseRef) || o.baseRef.includes(".."))
      return { ok: false, reason: "recorded base ref is not valid" };
    const baseRes = await readGit(["rev-parse", "--verify", "--quiet", `${o.baseRef}^{commit}`], pin.env);
    const baseCandidate = baseRes.exitCode === 0 ? baseRes.stdout.trim() : "";
    if (HEX_OID.test(baseCandidate)) baseSha = baseCandidate;
    if (headSha !== undefined) {
      if (baseSha === undefined)
        return { ok: false, reason: "recorded base commit is missing from the worktree" };
      const anc = await readGit(["merge-base", "--is-ancestor", baseSha, headSha], pin.env);
      if (anc.exitCode !== 0)
        return { ok: false, reason: "worktree `HEAD` does not descend from the recorded base commit" };
    }
  }

  // Check for populated submodules before the generic nested-`.git` walk so submodules get a clear policy message (S4).
  // `--sparse` keeps collapsed sparse-index directories compact without expanding excluded folders (W3).
  const index = await readGit(["ls-files", "--stage", "--sparse", "-z"], pin.env, INDEX_MAX_BYTES);
  if (index.refused !== undefined) return { ok: false, reason: index.refused };
  if (index.exitCode !== 0) return { ok: false, reason: "worktree index could not be inspected" };
  if (index.stdoutTruncated)
    return { ok: false, reason: "worktree index is too large to check for submodules" };
  for (const entry of index.stdout.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const subPath = entry.slice(entry.indexOf("\t") + 1);
    if (entryExists(join(realRoot, subPath, ".git"))) {
      return {
        ok: false,
        reason: `worktree has a populated submodule (${subPath.slice(0, 80)}); repos with initialized submodules are out of scope for commit and repo_status (use Bash git, which marks the session)`,
      };
    }
  }

  // Collect gitignored folders git won't descend into, then run the async nested-`.git` walk (S4).
  const ignoredRes = await readGit(
    ["ls-files", "-o", "--directory", "-i", "--exclude-standard", "-z"],
    pin.env,
    INDEX_MAX_BYTES,
  );
  if (ignoredRes.refused !== undefined) return { ok: false, reason: ignoredRes.refused };
  if (ignoredRes.exitCode !== 0)
    return { ok: false, reason: "worktree ignored folders could not be inspected" };
  if (ignoredRes.stdoutTruncated)
    return { ok: false, reason: "worktree has too many ignored top-level entries to inspect safely" };
  const ignoredDirs = new Set<string>();
  for (const item of ignoredRes.stdout.split("\0")) {
    if (item.endsWith("/")) ignoredDirs.add(item.slice(0, -1));
  }

  const maxEntries = o.walkMaxEntries ?? WALK_MAX_ENTRIES;
  const nested = await findNestedDotGit(realRoot, ignoredDirs, maxEntries);
  if (nested.tooLarge) {
    return {
      ok: false,
      reason: `worktree has more than ${maxEntries.toLocaleString("en-US")} non-ignored entries; commit and repo_status refuse trees above that limit (fall back to Bash git, which marks the session)`,
    };
  }
  if (nested.found !== undefined)
    return { ok: false, reason: `worktree contains a nested \`.git\` entry (${nested.found})` };

  return {
    ok: true,
    realRoot,
    pinEnv: pin.env,
    config: seen,
    branch: head.branch,
    headRef: head.headRef,
    ...(headSha !== undefined ? { headSha } : {}),
    ...(baseSha !== undefined ? { baseSha } : {}),
  };
}

export interface ChangedFile {
  readonly status: string;
  /** Display path (`from -> to` for renames/copies, otherwise the relative path). */
  readonly path: string;
  /** Destination path in the worktree (for `R`/`C`, the new path; otherwise the same as `path`). */
  readonly targetPath: string;
  /** Source path for renames/copies (`R`/`C`). */
  readonly fromPath?: string | undefined;
  /** Pre-image and post-image modes and full blob OIDs when read via `diff --raw -z --no-abbrev` (W2). */
  readonly oldMode?: string | undefined;
  readonly newMode?: string | undefined;
  readonly oldOid?: string | undefined;
  readonly newOid?: string | undefined;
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
      if (from || to) out.push({ status, path: `${from} -> ${to}`, targetPath: to, fromPath: from });
      i += 3;
    } else {
      const p = parts[i + 1] ?? "";
      if (p) out.push({ status, path: p, targetPath: p });
      i += 2;
    }
  }
  return out;
}

/** Parses `git diff --raw -z --no-abbrev` records (`:<oldMode> <newMode> <oldOid> <newOid> <status>\0<path>[\0<path2>]\0`, W2). */
function parseDiffRawZ(raw: string): ChangedFile[] {
  const parts = raw.split("\0");
  const out: ChangedFile[] = [];
  for (let i = 0; i < parts.length; ) {
    const header = parts[i];
    if (!header?.startsWith(":")) {
      i++;
      continue;
    }
    const cols = header.slice(1).split(" ");
    const oldMode = cols[0] ?? "";
    const newMode = cols[1] ?? "";
    const oldOid = cols[2] ?? "";
    const newOid = cols[3] ?? "";
    const status = cols[4] ?? "";
    if (!status) {
      i++;
      continue;
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = parts[i + 1] ?? "";
      const to = parts[i + 2] ?? "";
      if (from || to) {
        out.push({
          status,
          path: `${from} -> ${to}`,
          targetPath: to,
          fromPath: from,
          oldMode,
          newMode,
          oldOid,
          newOid,
        });
      }
      i += 3;
    } else {
      const p = parts[i + 1] ?? "";
      if (p) out.push({ status, path: p, targetPath: p, oldMode, newMode, oldOid, newOid });
      i += 2;
    }
  }
  return out;
}

const REV_LIST_LIMIT = 1000;

/**
 * Refuses `.git/index` entries carrying `assume-unchanged` (lowercase tag in `ls-files -v`), unmerged stages
 * (`M`), forged `skip-worktree` (present on disk or differing from `HEAD`), or `intent-to-add` (`git add -N`,
 * detected via `diff-files --diff-filter=A` without scanning untracked files). Genuine sparse-checkout
 * omissions (`S <path>` / collapsed `S <dir>/` absent on disk and matching `HEAD`) are allowed (V3a/W3).
 */
async function checkIndexFlags(
  readGit: (args: readonly string[], opts?: { maxBytes?: number }) => Promise<GitToolRunResult>,
  realRoot: string,
  headSha?: string,
): Promise<string | undefined> {
  const ls = await readGit(["ls-files", "-v", "--sparse", "-z"], { maxBytes: INDEX_MAX_BYTES });
  if (ls.refused !== undefined) return ls.refused;
  if (ls.exitCode !== 0 || ls.stdoutTruncated) return "worktree index flags could not be inspected";
  const sparsePaths: string[] = [];
  for (const entry of ls.stdout.split("\0")) {
    if (entry === "") continue;
    if (entry.startsWith("H ")) continue;
    if (entry.startsWith("S ")) {
      const rel = entry.slice(2);
      const diskPath = rel.endsWith("/") ? rel.slice(0, -1) : rel;
      if (diskPath === "" || entryExists(join(realRoot, diskPath))) {
        return "worktree `.git/index` carries skip-worktree flag on an existing path; reset the index or use Bash git";
      }
      sparsePaths.push(rel);
      continue;
    }
    return "worktree `.git/index` carries assume-unchanged, skip-worktree, or unmerged flags; reset the index or use Bash git";
  }
  if (sparsePaths.length > 0 && headSha !== undefined) {
    const cachedDiff = await readGit(["diff-index", "--cached", "--name-only", "-z", headSha], {
      maxBytes: INDEX_MAX_BYTES,
    });
    if (cachedDiff.refused !== undefined) return cachedDiff.refused;
    if (cachedDiff.exitCode !== 0 || cachedDiff.stdoutTruncated)
      return "worktree index flags could not be inspected";
    const stagedChanged = cachedDiff.stdout.split("\0").filter((p) => p !== "");
    if (stagedChanged.some((p) => sparsePaths.some((s) => (s.endsWith("/") ? p.startsWith(s) : p === s)))) {
      return "worktree `.git/index` carries skip-worktree entries differing from HEAD; reset the index or use Bash git";
    }
  }
  const ita = await readGit(
    ["diff-files", "--diff-filter=A", "--name-only", "-z", "--ignore-submodules=all"],
    { maxBytes: INDEX_MAX_BYTES },
  );
  if (ita.refused !== undefined) return ita.refused;
  if (ita.exitCode !== 0 || ita.stdoutTruncated) return "worktree index status could not be inspected";
  if (ita.stdout !== "") {
    return "worktree `.git/index` carries intent-to-add entries (`git add -N`); reset the index or use Bash git";
  }
  return undefined;
}

/**
 * Compares the blob OID recorded in `.git/index` (`ls-files --stage -z`) against the actual bytes on disk
 * (`git hash-object -- <paths>` applying git's built-in normalization for regular files; `cat-file blob` vs
 * `readlinkSync` for symlinks), catching forged index blobs and forged stat-cache entries without trusting
 * `.git/index` (V3a/W3).
 */
async function verifyStagedBlobsMatchDisk(
  readGit: (args: readonly string[], opts?: { maxBytes?: number }) => Promise<GitToolRunResult>,
  realRoot: string,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const stageRes = await readGit(["ls-files", "--stage", "-z", "--", ...paths], {
    maxBytes: INDEX_MAX_BYTES,
  });
  if (stageRes.exitCode !== 0 || stageRes.stdoutTruncated) return [...paths];

  const staged = new Map<string, { mode: string; oid: string }>();
  for (const rec of stageRes.stdout.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(" ");
    const mode = meta[0] ?? "";
    const oid = meta[1] ?? "";
    const stage = meta[2] ?? "";
    const rel = rec.slice(tab + 1);
    if (stage !== "0") return [...paths];
    staged.set(rel, { mode, oid });
  }

  const mismatches = new Set<string>();
  const toHash: string[] = [];
  for (const rel of paths) {
    const entry = staged.get(rel);
    if (!entry) continue;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(join(realRoot, rel));
    } catch {
      mismatches.add(rel);
      continue;
    }
    if (st.isSymbolicLink()) {
      if (entry.mode !== "120000") {
        mismatches.add(rel);
        continue;
      }
      const blob = await readGit(["cat-file", "blob", entry.oid], { maxBytes: 4096 });
      let target = "";
      try {
        target = readlinkSync(join(realRoot, rel));
      } catch {
        mismatches.add(rel);
        continue;
      }
      if (blob.exitCode !== 0 || blob.stdoutTruncated || blob.stdout !== target) mismatches.add(rel);
      continue;
    }
    if (!st.isFile()) {
      mismatches.add(rel);
      continue;
    }
    toHash.push(rel);
  }

  const CHUNK = 100;
  for (let i = 0; i < toHash.length; i += CHUNK) {
    const chunk = toHash.slice(i, i + CHUNK);
    // Apply git's built-in normalization (`text`/`eol`/`working-tree-encoding`, W3) so normalized files match
    // staged index blobs identically to `git add`.
    const hashed = await readGit(["hash-object", "--", ...chunk], {
      maxBytes: INDEX_MAX_BYTES,
    });
    if (hashed.exitCode !== 0 || hashed.stdoutTruncated) {
      for (const rel of chunk) mismatches.add(rel);
      continue;
    }
    const oids = hashed.stdout.trimEnd().split("\n");
    if (oids.length !== chunk.length) {
      for (const rel of chunk) mismatches.add(rel);
      continue;
    }
    for (let j = 0; j < chunk.length; j++) {
      const rel = chunk[j];
      if (rel === undefined) continue;
      const entry = staged.get(rel);
      if (!entry || oids[j]?.trim() !== entry.oid) mismatches.add(rel);
    }
  }

  return [...mismatches];
}

/**
 * Computes normalized git blob OIDs for a small set of relative worktree paths inside the read-only git
 * sandbox (W2: used after clean `run_checks` runs to record exact blob OIDs on newly vouched `cleanWrites`).
 */
export async function hashWorktreeFiles(o: {
  tree: string;
  paths: readonly string[];
  sandbox: GitToolSandbox;
  runner?: GitToolRunner | undefined;
  secrets: Secrets;
  baseEnv?: NodeJS.ProcessEnv | undefined;
  signal?: AbortSignal | undefined;
}): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (o.paths.length === 0) return out;
  const realRoot = realOf(o.tree);
  if (realRoot === undefined) return out;
  const pin = pinWorktreeForTools(realRoot);
  if (!pin.ok) return out;
  const runner = o.runner ?? platformGitToolRunner();
  const sandbox: GitToolSandbox = { ...o.sandbox, tree: realRoot };
  const CHUNK = 200;
  for (let i = 0; i < o.paths.length; i += CHUNK) {
    const chunk = o.paths.slice(i, i + CHUNK);
    const res = await runner.run({
      args: ["hash-object", "--", ...chunk],
      cwd: realRoot,
      mode: "read",
      sandbox,
      env: { ...pin.env, GIT_OPTIONAL_LOCKS: "0" },
      secrets: o.secrets,
      baseEnv: o.baseEnv,
      maxBytes: INDEX_MAX_BYTES,
      signal: o.signal,
    });
    if (res.exitCode !== 0 || res.stdoutTruncated) continue;
    const oids = res.stdout.trimEnd().split("\n");
    if (oids.length !== chunk.length) continue;
    for (let j = 0; j < chunk.length; j++) {
      const rel = chunk[j];
      const oid = oids[j]?.trim() ?? "";
      if (rel !== undefined && HEX_OID.test(oid)) out.set(rel, oid);
    }
  }
  return out;
}

export interface WorktreeDirtySnapshot {
  /** Plain regular non-vendored worktree files (real path -> { size, mtimeMs }) that are modified or untracked. */
  readonly files: ReadonlyMap<string, { readonly size: number; readonly mtimeMs: number }>;
}

/**
 * Takes a read-only sandboxed snapshot of dirty and untracked plain files in `tree` (used around clean
 * `run_checks` runs so newly created or modified files are explicitly recorded as clean writes, S1).
 * Returns `undefined` if `.git/index` carries forged flags (`assume-unchanged`, disk-present or differing
 * `skip-worktree`, or `intent-to-add`, V3a/W3) so forged index entries can never vouch for clean writes.
 */
export async function snapshotWorktreeDirty(o: {
  tree: string;
  sandbox: GitToolSandbox;
  runner?: GitToolRunner | undefined;
  secrets: Secrets;
  baseEnv?: NodeJS.ProcessEnv | undefined;
  signal?: AbortSignal | undefined;
}): Promise<WorktreeDirtySnapshot | undefined> {
  const realRoot = realOf(o.tree);
  if (realRoot === undefined) return undefined;
  const pin = pinWorktreeForTools(realRoot);
  if (!pin.ok) return undefined;
  const runner = o.runner ?? platformGitToolRunner();
  const sandbox: GitToolSandbox = { ...o.sandbox, tree: realRoot };
  const readGit = (args: readonly string[], opts?: { maxBytes?: number }) =>
    runner.run({
      args,
      cwd: realRoot,
      mode: "read",
      sandbox,
      env: { ...pin.env, GIT_OPTIONAL_LOCKS: "0" },
      secrets: o.secrets,
      baseEnv: o.baseEnv,
      ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
      signal: o.signal,
    });

  const headRes = await readGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const headCandidate = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
  const headSha = HEX_OID.test(headCandidate) ? headCandidate : undefined;
  if ((await checkIndexFlags(readGit, realRoot, headSha)) !== undefined) return undefined;

  const res = await readGit(
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all"],
    { maxBytes: INDEX_MAX_BYTES },
  );
  if (res.exitCode !== 0 || res.stdoutTruncated) return undefined;

  const files = new Map<string, { readonly size: number; readonly mtimeMs: number }>();
  const parts = res.stdout.split("\0");
  for (let i = 0; i < parts.length; ) {
    const rec = parts[i];
    if (!rec || rec.length < 4) {
      i++;
      continue;
    }
    const xy = rec.slice(0, 2);
    const rel = rec.slice(3);
    i += xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C" ? 2 : 1;
    if (xy === "!!" || rel === "") continue;
    if (rel.split("/").some(isForbiddenWorktreeSegment)) continue;
    const abs = join(realRoot, rel);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const real = realOf(abs);
    if (real === undefined || !isWithin(real, realRoot)) continue;
    const realRel = relative(realRoot, real);
    if (realRel.split(sep).some(isForbiddenWorktreeSegment)) continue;
    files.set(real, { size: st.size, mtimeMs: st.mtimeMs });
  }
  return { files };
}

export interface CommitWorktreeOptions extends TreeCheckOptions {
  readonly message: string;
  readonly paths?: readonly string[] | undefined;
  /**
   * Additional worktree-relative POSIX paths (the session's own writes and check outputs) to always include
   * as staging candidates when inside the commit's path scope, so a forged `.git/index` stat cache can never
   * make `commit` silently drop one of the session's changes (Y3).
   */
  readonly extraCandidates?: readonly string[] | undefined;
  readonly commitAs?: { readonly name?: string | undefined; readonly email: string } | undefined;
  /**
   * Parent folder for the fushid-private ephemeral index dir (must NEVER be session-writable; defaults to
   * OS `tmpdir()`, V1). Overridden only in tests.
   */
  readonly privateTmpParent?: string | undefined;
  /**
   * Optional hook invoked AFTER staging into the fresh temporary index & inspecting changed files and BEFORE
   * `write-tree` / `commit-tree` / `update-ref`, so callers can run `pathTrust` against the pre-commit `HEAD`
   * and apply any untrusted-file mark before `HEAD` moves (S1/V3b).
   */
  readonly beforeCommit?: (files: readonly ChangedFile[], realRoot: string) => Promise<void> | void;
}

export interface CommitWorktreeResult {
  readonly ok: boolean;
  readonly text: string;
  readonly sha?: string | undefined;
  readonly files?: readonly ChangedFile[] | undefined;
  readonly realRoot?: string | undefined;
}

/**
 * Stages changes (all changes or the validated `paths`) into a fresh fushid-private temporary index and
 * creates a commit using sandboxed plumbing (`read-tree`, `add -A`, `write-tree`, `commit-tree` with the
 * message piped on stdin, then `update-ref`) so:
 *   - fushid writes ZERO files unsandboxed inside any session-writable directory (V1);
 *   - forged `.git/index` entries (`assume-unchanged`, `skip-worktree`, forged stat cache) are ignored (V3a);
 *   - git never writes `COMMIT_EDITMSG`, never runs hooks, and never echoes git stderr (B1/B2).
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

  const runner = o.runner ?? platformGitToolRunner();
  const sandbox: GitToolSandbox = { ...o.sandbox, tree: check.realRoot };
  const runGit = (
    mode: "read" | "write",
    args: readonly string[],
    env?: Readonly<Record<string, string>>,
    extra?: { tmpIndexDir?: string | undefined; input?: string | undefined; maxBytes?: number | undefined },
  ) =>
    runner.run({
      args,
      cwd: check.realRoot,
      mode,
      sandbox,
      ...(extra?.tmpIndexDir ? { tmpIndexDir: extra.tmpIndexDir } : {}),
      ...(extra?.input !== undefined ? { input: extra.input } : {}),
      env: { ...check.pinEnv, ...(mode === "read" ? { GIT_OPTIONAL_LOCKS: "0" } : {}), ...env },
      secrets: o.secrets,
      baseEnv: o.baseEnv,
      ...(extra?.maxBytes !== undefined ? { maxBytes: extra.maxBytes } : {}),
      signal: o.signal,
    });

  // If HEAD has no commit yet, make sure the branch ref itself isn't pointing to a broken non-commit object.
  const parentSha = check.headSha;
  if (parentSha === undefined) {
    const rawRef = await runGit("read", ["rev-parse", "--verify", "--quiet", check.headRef]);
    if (rawRef.exitCode === 0) {
      return { ok: false, text: "Commit refused: branch ref does not point to a commit." };
    }
  }

  // Validate missing explicit paths against `HEAD`'s tree directly (never trusting `.git/index`, V3a).
  for (const vp of validatedPaths) {
    if (!vp.missing) continue;
    const tracked =
      parentSha !== undefined
        ? await runGit("read", ["cat-file", "-e", `${parentSha}:${vp.relative}`])
        : { exitCode: 1 };
    if (tracked.exitCode !== 0) {
      return {
        ok: false,
        text: `Refused commit path '${vp.relative}': path does not exist in the worktree and is not tracked by git.`,
      };
    }
  }

  const authorName = check.config.get("user.name") || o.commitAs?.name || "FUSHI";
  const authorEmail = check.config.get("user.email") || o.commitAs?.email || "fushi@localhost";
  const identEnv: Record<string, string> = {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
  };

  // W3: detect changed paths via `.git/index`'s warm stat cache before staging into `tmpIndex`, so staging
  // hashes ONLY the files that changed (O(changed), never rehashing hundreds of thousands of clean files)
  // while still catching any forged index flags (`assume-unchanged`, unmerged, disk-present `skip-worktree`).
  const pathArgs = validatedPaths.length > 0 ? ["--", ...validatedPaths.map((p) => p.relative)] : [];
  const assumeUnchangedPaths = new Set<string>();
  const skipWorktreePaths = new Set<string>();
  let candidatePaths: string[] | undefined;

  if (parentSha !== undefined && entryExists(join(check.realRoot, ".git", "index"))) {
    const [flagRes, cachedRes, wtRes, untrackedRes] = await Promise.all([
      runGit("read", ["ls-files", "-v", "--sparse", "-z", ...pathArgs], undefined, {
        maxBytes: INDEX_MAX_BYTES,
      }),
      runGit("read", ["diff-index", "--cached", "--name-status", "-z", parentSha, ...pathArgs], undefined, {
        maxBytes: INDEX_MAX_BYTES,
      }),
      runGit("read", ["diff-files", "--name-only", "-z", "--ignore-submodules=all", ...pathArgs], undefined, {
        maxBytes: INDEX_MAX_BYTES,
      }),
      runGit("read", ["ls-files", "--others", "--exclude-standard", "-z", ...pathArgs], undefined, {
        maxBytes: INDEX_MAX_BYTES,
      }),
    ]);

    const ok =
      flagRes.exitCode === 0 &&
      !flagRes.stdoutTruncated &&
      cachedRes.exitCode === 0 &&
      !cachedRes.stdoutTruncated &&
      wtRes.exitCode === 0 &&
      !wtRes.stdoutTruncated &&
      untrackedRes.exitCode === 0 &&
      !untrackedRes.stdoutTruncated;

    if (ok) {
      const candidates = new Set<string>();
      const stagedAdded = new Set<string>();
      const stagedAddedPresent: string[] = [];

      for (const f of parseNameStatusZ(cachedRes.stdout)) {
        if (f.status === "A") {
          stagedAdded.add(f.targetPath);
          if (entryExists(join(check.realRoot, f.targetPath))) stagedAddedPresent.push(f.targetPath);
        } else {
          candidates.add(f.targetPath);
          if (f.fromPath !== undefined) candidates.add(f.fromPath);
        }
      }

      // Exclude gitignored files that were force-staged in `.git/index` unless explicitly named in `paths`.
      if (stagedAddedPresent.length > 0) {
        const explicitPaths = new Set(validatedPaths.map((p) => p.relative));
        const toCheckIgnore = stagedAddedPresent.filter((p) => !explicitPaths.has(p));
        const ignoredSet = new Set<string>();
        for (let i = 0; i < toCheckIgnore.length; i += 500) {
          const chunk = toCheckIgnore.slice(i, i + 500);
          const ign = await runGit("read", ["check-ignore", "-z", "--", ...chunk], undefined, {
            maxBytes: INDEX_MAX_BYTES,
          });
          if (ign.exitCode === 0) {
            for (const p of ign.stdout.split("\0")) if (p !== "") ignoredSet.add(p);
          }
        }
        for (const p of stagedAddedPresent) {
          if (!ignoredSet.has(p)) candidates.add(p);
        }
      }

      for (const p of wtRes.stdout.split("\0")) {
        if (p === "") continue;
        if (stagedAdded.has(p) && !entryExists(join(check.realRoot, p))) continue;
        candidates.add(p);
      }

      for (const p of untrackedRes.stdout.split("\0")) {
        if (p !== "") candidates.add(p);
      }

      let sparseInspectFailed = false;
      for (const entry of flagRes.stdout.split("\0")) {
        if (entry === "" || entry.startsWith("H ")) continue;
        const rel = entry.slice(2);
        if (entry.startsWith("S ")) {
          const diskPath = rel.endsWith("/") ? rel.slice(0, -1) : rel;
          if (diskPath === "" || !entryExists(join(check.realRoot, diskPath))) continue;
          if (rel.endsWith("/")) {
            // Collapsed sparse dir recreated on disk: only stage tracked paths that actually exist on disk
            // so sparse-omitted siblings are never treated as deleted.
            const under = await runGit(
              "read",
              ["ls-tree", "-r", "--name-only", "-z", parentSha, "--", diskPath],
              undefined,
              { maxBytes: INDEX_MAX_BYTES },
            );
            if (under.exitCode !== 0 || under.stdoutTruncated) {
              sparseInspectFailed = true;
              break;
            }
            for (const tp of under.stdout.split("\0")) {
              if (tp !== "" && entryExists(join(check.realRoot, tp))) candidates.add(tp);
            }
          } else {
            skipWorktreePaths.add(rel);
            candidates.add(rel);
          }
          continue;
        }
        assumeUnchangedPaths.add(rel);
        if (stagedAdded.has(rel) && !entryExists(join(check.realRoot, rel))) continue;
        candidates.add(rel);
      }

      // Y3: always restage files written by the session itself (or modified by `run_checks`) inside the
      // commit's path scope, so a forged `.git/index` stat cache can never make `commit` silently drop
      // one of the session's own changes.
      if (!sparseInspectFailed && o.extraCandidates !== undefined && o.extraCandidates.length > 0) {
        const scopedExtra: string[] = [];
        const seenExtra = new Set<string>();
        for (const raw of o.extraCandidates) {
          if (
            raw === "" ||
            raw.startsWith("/") ||
            raw === "." ||
            raw.includes("\0") ||
            raw.split("/").some((s) => s === "" || s === "." || s === ".." || s === ".git")
          ) {
            continue;
          }
          if (candidates.has(raw) || seenExtra.has(raw)) continue;
          if (
            validatedPaths.length > 0 &&
            !validatedPaths.some(
              (vp) => vp.relative === "." || raw === vp.relative || raw.startsWith(`${vp.relative}/`),
            )
          ) {
            continue;
          }
          seenExtra.add(raw);
          scopedExtra.push(raw);
        }
        if (scopedExtra.length > 0) {
          const trackedInParent = new Set<string>();
          for (let i = 0; i < scopedExtra.length; i += 500) {
            const chunk = scopedExtra.slice(i, i + 500);
            const lt = await runGit(
              "read",
              ["ls-tree", "-r", "--name-only", "-z", parentSha, "--", ...chunk],
              undefined,
              { maxBytes: INDEX_MAX_BYTES },
            );
            if (lt.exitCode !== 0 || lt.stdoutTruncated) {
              sparseInspectFailed = true;
              break;
            }
            for (const p of lt.stdout.split("\0")) if (p !== "") trackedInParent.add(p);
          }
          if (!sparseInspectFailed) {
            const untrackedPresent: string[] = [];
            for (const rel of scopedExtra) {
              if (trackedInParent.has(rel)) candidates.add(rel);
              else if (entryExists(join(check.realRoot, rel))) untrackedPresent.push(rel);
            }
            if (untrackedPresent.length > 0) {
              const ignoredExtra = new Set<string>();
              for (let i = 0; i < untrackedPresent.length; i += 500) {
                const chunk = untrackedPresent.slice(i, i + 500);
                const ign = await runGit("read", ["check-ignore", "-z", "--", ...chunk], undefined, {
                  maxBytes: INDEX_MAX_BYTES,
                });
                if ((ign.exitCode !== 0 && ign.exitCode !== 1) || ign.stdoutTruncated) {
                  sparseInspectFailed = true;
                  break;
                }
                if (ign.exitCode === 0) {
                  for (const p of ign.stdout.split("\0")) if (p !== "") ignoredExtra.add(p);
                }
              }
              if (!sparseInspectFailed) {
                for (const rel of untrackedPresent) {
                  if (!ignoredExtra.has(rel)) candidates.add(rel);
                }
              }
            }
          }
        }
      }

      if (!sparseInspectFailed) {
        if (candidates.size === 0) {
          return { ok: false, text: "Nothing to commit: no staged changes in the worktree." };
        }
        candidatePaths = [...candidates];
      }
    }
  }

  // V1 & V3a: always build the commit in a fresh fushid-private temp index (`mkdtempSync` in `tmpdir()`,
  // `0o700`, never inside session-writable `.git` or `sessions/<id>/tmp`). Only sandboxed git writes the
  // index file inside `tmpIndexDir`; fushid writes no files at all and pipes the commit message on stdin.
  const tmpIndexDir = realpathSync(mkdtempSync(join(o.privateTmpParent ?? tmpdir(), "fushi-git-idx-")));
  const tmpIndex = join(tmpIndexDir, "index");
  const indexEnv: Record<string, string> = { GIT_INDEX_FILE: tmpIndex };

  try {
    if (parentSha !== undefined) {
      const rt = await runGit("write", ["read-tree", parentSha], indexEnv, { tmpIndexDir });
      if (rt.exitCode !== 0)
        return { ok: false, text: formatGitFailure("Commit failed while preparing index", rt) };
    }

    if (candidatePaths !== undefined) {
      const CHUNK = 500;
      for (let i = 0; i < candidatePaths.length; i += CHUNK) {
        const chunk = candidatePaths.slice(i, i + CHUNK);
        const added = await runGit("write", ["add", "-A", "--", ...chunk], indexEnv, { tmpIndexDir });
        if (added.exitCode !== 0)
          return { ok: false, text: formatGitFailure("Commit failed while staging changes", added) };
      }
    } else {
      const addArgs =
        validatedPaths.length > 0
          ? ["add", "-A", "--", ...validatedPaths.map((p) => p.relative)]
          : ["add", "-A", "--", "."];
      const added = await runGit("write", addArgs, indexEnv, { tmpIndexDir });
      if (added.exitCode !== 0)
        return { ok: false, text: formatGitFailure("Commit failed while staging changes", added) };
    }

    // W2: read full pre/post modes and blob OIDs from the staged temp index (`--raw --no-abbrev`) so
    // `beforeCommit` judges the exact blobs about to be committed without ever re-reading disk.
    const staged = await runGit(
      "read",
      ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--ignore-submodules=all"],
      indexEnv,
      { tmpIndexDir, maxBytes: INDEX_MAX_BYTES },
    );
    if (staged.exitCode !== 0 || staged.stdoutTruncated)
      return { ok: false, text: "Commit failed: could not inspect staged changes." };
    const files = parseDiffRawZ(staged.stdout);
    if (files.length === 0)
      return { ok: false, text: "Nothing to commit: no staged changes in the worktree." };

    // Notify caller BEFORE `write-tree`/`commit-tree`/`update-ref` so staged OIDs are judged and any
    // untrusted-file mark is applied before `HEAD` moves (S1/V3b/W2).
    if (o.beforeCommit) await o.beforeCommit(files, check.realRoot);

    const treeRes = await runGit("write", ["write-tree"], indexEnv, { tmpIndexDir });
    const treeSha = treeRes.exitCode === 0 ? treeRes.stdout.trim() : "";
    if (treeRes.exitCode !== 0 || !HEX_OID.test(treeSha))
      return { ok: false, text: formatGitFailure("Commit failed while writing tree", treeRes) };

    // V1: pipe commit message to `commit-tree` over stdin — zero unsandboxed file writes.
    const commitTreeArgs = ["commit-tree", treeSha, ...(parentSha !== undefined ? ["-p", parentSha] : [])];
    const ct = await runGit("write", commitTreeArgs, identEnv, { input: o.message });
    const newSha = ct.exitCode === 0 ? ct.stdout.trim() : "";
    if (ct.exitCode !== 0 || !HEX_OID.test(newSha))
      return { ok: false, text: formatGitFailure("Commit failed while creating commit object", ct) };

    const expectedOld = parentSha ?? "0".repeat(newSha.length);
    const upd = await runGit("write", [
      "-c",
      "core.logAllRefUpdates=false",
      "update-ref",
      check.headRef,
      newSha,
      expectedOld,
    ]);
    if (upd.exitCode !== 0)
      return { ok: false, text: formatGitFailure("Commit failed while updating branch ref", upd) };

    // W3: sync `.git/index` preserving warm stat-cache entries and genuine sparse-checkout flags (never
    // wiping the whole index with `read-tree`, which forced subsequent `repo_status` calls to rehash every
    // tracked file, and never appending to reflogs via `-c core.logAllRefUpdates=false`). Clear forged
    // `--assume-unchanged` and `--skip-worktree` bits in separate `update-index` calls (git only applies
    // one flag clear when both are passed together).
    const auToClear = [...assumeUnchangedPaths];
    for (let i = 0; i < auToClear.length; i += 500) {
      await runGit("write", ["update-index", "--no-assume-unchanged", "--", ...auToClear.slice(i, i + 500)]);
    }
    const swToClear = [...skipWorktreePaths];
    for (let i = 0; i < swToClear.length; i += 500) {
      await runGit("write", ["update-index", "--no-skip-worktree", "--", ...swToClear.slice(i, i + 500)]);
    }
    if (parentSha === undefined) {
      await runGit("write", ["read-tree", newSha]);
    } else if (validatedPaths.length === 0) {
      await runGit("write", ["-c", "core.logAllRefUpdates=false", "reset", "-q", newSha]);
    } else {
      await runGit("write", [
        "-c",
        "core.logAllRefUpdates=false",
        "reset",
        "-q",
        newSha,
        "--",
        ...validatedPaths.map((p) => p.relative),
      ]);
    }
    await runGit("write", ["update-index", "-q", "--refresh"]);

    const short = newSha.slice(0, 12);
    const shown = files.slice(0, 50).map((f) => `  ${f.status} ${f.path}`);
    const more = files.length > 50 ? [`  … and ${files.length - 50} more file(s)`] : [];
    const summary = [
      `Committed ${short} (${newSha}) — ${files.length} file${files.length === 1 ? "" : "s"} changed:`,
      ...shown,
      ...more,
    ].join("\n");
    return { ok: true, text: summary, sha: newSha, files, realRoot: check.realRoot };
  } finally {
    try {
      rmSync(tmpIndexDir, { recursive: true, force: true });
    } catch {}
  }
}

export interface RepoStatusOptions extends TreeCheckOptions {
  readonly mode: "status" | "diff" | "log";
  readonly against?: "head" | "staged" | "base" | undefined;
  readonly stat?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly path?: string | undefined;
}

export interface RepoStatusResult {
  readonly ok: boolean;
  readonly text: string;
  readonly realRoot?: string | undefined;
  readonly headSha?: string | undefined;
  readonly baseSha?: string | undefined;
  /** Changed files surfaced when `mode === "diff"`. */
  readonly diffFiles?: readonly ChangedFile[] | undefined;
  /**
   * Paths whose `.git/index` blob differs from the actual working-tree file on disk (for `diff` against
   * `staged` or `head`, catching both staged-only blobs and forged index stat caches, S1/V3a).
   */
  readonly stagedMismatches?: readonly string[] | undefined;
  /**
   * Every commit SHA in `<base>..HEAD` (or `HEAD` when no base is recorded) for `diff`/`log`, up to
   * `REV_LIST_LIMIT` entries, so callers verify the full ancestor chain rather than only tip `HEAD` (V4).
   */
  readonly commitsSinceBase?: readonly string[] | undefined;
  /** True when `<base>..HEAD` has more than `REV_LIST_LIMIT` commits (callers must treat as unvouched). */
  readonly commitsTruncated?: boolean | undefined;
}

/**
 * Read-only git inspection (`status`, `diff`, `log`) executed by fushid inside the read-only Seatbelt
 * sandbox with locked git env/flags (`--no-ext-diff`, `--no-textconv`, never `--no-index`), refusing
 * forged index flags (`assume-unchanged`, `skip-worktree`, `intent-to-add`) and fixed error wording
 * (never returning git stderr, B1/B2/V3a).
 */
export async function repoStatusWorktree(o: RepoStatusOptions): Promise<RepoStatusResult> {
  const check = await checkWorktreeGit(o);
  if (!check.ok) return { ok: false, text: `repo_status refused: ${check.reason}.` };

  const runner = o.runner ?? platformGitToolRunner();
  const sandbox: GitToolSandbox = { ...o.sandbox, tree: check.realRoot };
  const readGit = (args: readonly string[], opts?: { maxBytes?: number; maxLines?: number }) =>
    runner.run({
      args,
      cwd: check.realRoot,
      mode: "read",
      sandbox,
      env: { ...check.pinEnv, GIT_OPTIONAL_LOCKS: "0" },
      secrets: o.secrets,
      baseEnv: o.baseEnv,
      ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
      ...(opts?.maxLines !== undefined ? { maxLines: opts.maxLines } : {}),
      signal: o.signal,
    });

  // V3a/W3: refuse `.git/index` carrying forged `assume-unchanged`, `skip-worktree`, unmerged, or `intent-to-add` flags.
  const indexErr = await checkIndexFlags(readGit, check.realRoot, check.headSha);
  if (indexErr !== undefined) return { ok: false, text: `repo_status refused: ${indexErr}.` };

  let scopedPath: string | undefined;
  if (o.path !== undefined) {
    const v = validateWorktreePath(o.tree, o.path, { allowMissing: true, allowDot: true });
    if (!v.ok) return { ok: false, text: `Refused path for repo_status: ${v.reason}.` };
    if (v.missing) {
      const tracked = await readGit(["ls-files", "--error-unmatch", "--", v.relative]);
      const inHead =
        tracked.exitCode === 0
          ? true
          : (await readGit(["cat-file", "-e", `HEAD:${v.relative}`])).exitCode === 0;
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
  let diffFiles: ChangedFile[] | undefined;
  let stagedMismatches: string[] | undefined;
  let commitsSinceBase: string[] | undefined;
  let commitsTruncated = false;

  // V4: enumerate every commit in `<base>..HEAD` whenever `diff` or `log` may inspect commits beyond base.
  if (o.mode === "diff" || o.mode === "log") {
    if (check.headSha === undefined || check.headSha === check.baseSha) {
      commitsSinceBase = [];
    } else {
      const revRange = check.baseSha !== undefined ? `${check.baseSha}..${check.headSha}` : check.headSha;
      const revRes = await readGit(["rev-list", "--max-count", String(REV_LIST_LIMIT + 1), revRange], {
        maxBytes: INDEX_MAX_BYTES,
      });
      if (revRes.exitCode !== 0 || revRes.stdoutTruncated) {
        commitsTruncated = true;
      } else {
        const shas = revRes.stdout
          .split("\n")
          .map((s) => s.trim())
          .filter((s) => HEX_OID.test(s));
        if (shas.length > REV_LIST_LIMIT) {
          commitsTruncated = true;
          commitsSinceBase = shas.slice(0, REV_LIST_LIMIT);
        } else {
          commitsSinceBase = shas;
        }
      }
    }
  }

  if (o.mode === "status") {
    args = ["status", "--short", "--branch", "--untracked-files=normal", "--ignore-submodules=all"];
    if (scopedPath !== undefined) args.push("--", scopedPath);
  } else if (o.mode === "diff") {
    const diffRange: string[] = [];
    const against = o.against ?? "head";
    if (against === "staged") {
      diffRange.push("--cached");
    } else if (against === "base") {
      const base = check.baseSha ?? o.baseRef;
      if (!base || !SAFE_BASE_REF.test(base) || base.includes(".."))
        return { ok: false, text: "No valid base commit is recorded for this worktree." };
      diffRange.push(`${base}...HEAD`);
    } else if (check.headSha !== undefined) {
      diffRange.push("HEAD");
    }

    // Enumerate every file whose diff will be printed so the caller can enforce `pathTrust` (S1).
    const listArgs = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=all",
      "--name-status",
      "-z",
      ...diffRange,
      ...(scopedPath !== undefined ? ["--", scopedPath] : []),
    ];
    const listed = await readGit(listArgs, { maxBytes: INDEX_MAX_BYTES });
    if (listed.exitCode !== 0 || listed.stdoutTruncated) {
      return { ok: false, text: formatGitFailure("repo_status (diff) failed", listed) };
    }
    diffFiles = parseNameStatusZ(listed.stdout);

    // S1, V3a & W3: verify index blobs against actual bytes on disk (`hash-object` with built-in git
    // normalization) so neither staged-only blobs (`against: "staged"`) nor forged index stat caches
    // (`against: "head"`) can smuggle content past working-tree `pathTrust` checks.
    if ((against === "staged" || against === "head") && diffFiles.length > 0) {
      const nonDeleted = diffFiles.filter((f) => f.status !== "D").map((f) => f.targetPath);
      if (nonDeleted.length > 0) {
        const wtDiff = await readGit(
          [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=all",
            "--name-only",
            "-z",
            "--",
            ...nonDeleted,
          ],
          { maxBytes: INDEX_MAX_BYTES },
        );
        if (wtDiff.exitCode !== 0 || wtDiff.stdoutTruncated) {
          stagedMismatches = nonDeleted;
        } else {
          const wtChanged = new Set(wtDiff.stdout.split("\0").filter((p) => p !== ""));
          if (against === "staged") {
            const blobMm = await verifyStagedBlobsMatchDisk(readGit, check.realRoot, nonDeleted);
            const all = new Set([...wtChanged, ...blobMm]);
            if (all.size > 0) stagedMismatches = [...all];
          } else {
            // For `against: "head"`, git reads the index blob instead of disk for any path that `wtDiff`
            // reported clean vs the index — verify those index blobs match the real files on disk.
            const indexTrusted = nonDeleted.filter((p) => !wtChanged.has(p));
            if (indexTrusted.length > 0) {
              const blobMm = await verifyStagedBlobsMatchDisk(readGit, check.realRoot, indexTrusted);
              if (blobMm.length > 0) stagedMismatches = blobMm;
            }
          }
        }
      }
    }

    args = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=all",
      ...(o.stat === true ? ["--stat"] : []),
      ...diffRange,
      ...(scopedPath !== undefined ? ["--", scopedPath] : []),
    ];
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

  const res = await readGit(args, { maxBytes: GIT_OUTPUT_BYTES, maxLines: GIT_OUTPUT_LINES });
  if (res.exitCode !== 0) {
    return { ok: false, text: formatGitFailure(`repo_status (${o.mode}) failed`, res) };
  }
  const body = res.stdout.trimEnd();
  const text =
    body === ""
      ? o.mode === "diff"
        ? "(no differences)"
        : o.mode === "log"
          ? "(no commits)"
          : "Working tree clean."
      : res.stdoutNote
        ? `${body}\n${res.stdoutNote}`
        : body;
  return {
    ok: true,
    text,
    realRoot: check.realRoot,
    ...(check.headSha !== undefined ? { headSha: check.headSha } : {}),
    ...(check.baseSha !== undefined ? { baseSha: check.baseSha } : {}),
    ...(diffFiles !== undefined ? { diffFiles } : {}),
    ...(stagedMismatches !== undefined ? { stagedMismatches } : {}),
    ...(commitsSinceBase !== undefined ? { commitsSinceBase } : {}),
    ...(commitsTruncated ? { commitsTruncated: true } : {}),
  };
}
