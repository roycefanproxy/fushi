// FUSHI commits each pack update in the pack's git repo (owner decision 2026-12-12; config-requests walkthrough
// §3.5). An update FUSHI applies from a source folder inside a git work tree (`change`, its `add_tool` and
// `remove_tool`, `/fushi fix`, and `install`) is committed there once its trial holds: a version FUSHI rolls
// back is never committed, so it never needs a revert commit. The tap records what to commit in the change
// record (`PackCommitPlan`); the start whose trial confirms the change runs the commit (`commitHeldPack`), and
// the owner hears how it went in the same DM line that says the change is in effect.
//
// Exactly FUSHI's files: every pack file the update installed whose content differs from the repo's last commit,
// and the files it removed where git tracks them (owner decision 2026-12-12: the repo's history matches what
// FUSHI runs), a change's as an install's; never another file. The source folder must still hold exactly those
// bytes (a removed file still gone); else no commit. A file whose git attributes name a filter is refused: a
// filter is a program the repo's config names, and fushid runs none.
//
// The commit is built from FUSHI's own bytes, never from the source folder, which another update tapped after
// this one held may be writing meanwhile: the installed copy is read once and checked against the hashes the
// tap recorded; each changed file goes in as a blob (`hash-object -w`), into a temporary index read from HEAD
// (`GIT_INDEX_FILE`), then `write-tree`, `commit-tree`, and `update-ref HEAD <new> <old>`, which moves the
// branch only if it is still where FUSHI read it (else no commit). Then the owner's own index takes those
// entries, so `git status` is clean for them. No porcelain command runs: no hook, no auto gc.
//
// git runs as fushid, argv only (the shared spawn helper), in a clean environment (the allowlist: PATH, HOME,
// LANG, TMPDIR, TZ, USER, nothing of git's own), with no hooks (`core.hooksPath=/dev/null`; the plumbing
// commands it runs have none to skip), no fsmonitor, no signing, no editor, no pager, no transport, no prompt, no
// auto gc or maintenance, and a time limit per command; under the identity git reads for the repo (`user.name`,
// `user.email`; `user.useConfigOnly`, so never a guessed one). It never changes git's config and never pushes. A
// failure never undoes the update: the owner hears why, the files stay uncommitted, and the audit has a row.
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { AuditEntry } from "../audit/index.ts";
import { NO_TRANSPORT, READ_SAFE } from "../process/git-safe.ts";
import { program } from "../process/programs.ts";
import { spawnProcess } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";
import { lstatOf } from "../util/files.ts";
import { tilde as tildeOf } from "../util/paths.ts";
import { visibleName } from "./visible.ts";

/** What the tap records for the commit that follows a held trial (the change record's `commit`). */
export interface PackCommitPlan {
  /** The pack's source folder, by the real path FUSHI read and wrote: git runs here. */
  dir: string;
  /** FUSHI's installed copy of the version (`~/.fushi/packs/<name>`): the bytes the commit is built from. */
  installed: string;
  /** The git checkout it is in: the nearest folder up from it holding `.git`. */
  repo: string;
  pack: string;
  /** The version before (the source's, for a change; the installed one, for an install) and after. */
  from: string | null;
  to: string;
  /** The update in one line: key paths and tool names, never a value. */
  what: string;
  /**
   * Every file of the version, relative to `dir`, with the sha256 of the bytes FUSHI installed and its mode:
   * each one that differs from HEAD is committed.
   */
  files: Array<{ path: string; sha256: string; mode: number }>;
  /** Files the update removed, relative to `dir`: committed as removed where HEAD has them. */
  removed: string[];
}

/** One git command's result: `why`, fushid's words for a failure (its first stderr line, a time-out). */
export interface GitRun {
  ok: boolean;
  code: number | null;
  out: string;
  err: string;
  why?: string;
}

/**
 * git in a pack's source folder (`-C dir`), as fushid runs it; `ceiling`, the folder git must not look into
 * or above for a `.git` (the checkout's parent); `index`, a temporary index file (`GIT_INDEX_FILE`).
 */
export type PackGit = (
  dir: string,
  args: readonly string[],
  o?: { input?: string | Buffer; ceiling?: string; index?: string },
) => Promise<GitRun>;

/** Each git command's time limit. */
export const PACK_GIT_TIMEOUT_MS = 30_000;

/**
 * git's global options for a pack commit: READ_SAFE (no pager, no hooks, no fsmonitor, no `ext::`, no signature
 * program, no alternates command), and no signing, no editor (one that always fails: nothing waits on it), no
 * identity git guesses, no submodule recursion, and no auto gc or maintenance, which could detach and outlive
 * the command's time limit.
 */
export const PACK_GIT_OPTIONS: readonly string[] = [
  ...READ_SAFE,
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "commit.gpgSign=false",
  "-c",
  "core.editor=false",
  "-c",
  "user.useConfigOnly=true",
  "-c",
  "submodule.recurse=false",
];

/** The real git, through the shared spawn helper: the allowlisted environment, nothing of the parent's git. */
export function realPackGit(o: {
  secrets: () => Secrets;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): PackGit {
  // Resolved once, as fushid's other git (src/core/process/programs.ts), not on the PATH at each run.
  const git = program("git", (o.baseEnv ?? process.env).PATH);
  return async (dir, args, x = {}) => {
    const r = await spawnProcess([git, ...PACK_GIT_OPTIONS, "-C", dir, ...args], {
      env: { kind: "allowlist" },
      set: {
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_EDITOR: "false",
        GIT_LITERAL_PATHSPECS: "1",
        GIT_OPTIONAL_LOCKS: "0",
        ...NO_TRANSPORT,
        ...(x.ceiling ? { GIT_CEILING_DIRECTORIES: x.ceiling } : {}),
        ...(x.index ? { GIT_INDEX_FILE: x.index } : {}),
      },
      secrets: o.secrets(),
      ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
      cwd: dir,
      timeoutMs: o.timeoutMs ?? PACK_GIT_TIMEOUT_MS,
      capture: { bytes: 4 * 1024 * 1024 },
      stderrCapture: { bytes: 8192, lines: 40 },
      ...(x.input !== undefined ? { input: x.input } : {}),
    });
    const err = r.stderr.text.trim();
    const what = args[0] ?? "git";
    const why =
      r.error !== undefined
        ? `git ${what}: ${r.error}`
        : r.timedOut
          ? `git ${what} timed out`
          : r.exitCode !== 0
            ? `git ${what}: ${oneLine(err.split("\n").find((l) => l.trim() !== "") ?? "", 200) || `exit ${r.exitCode}`}`
            : r.stdout.truncated
              ? `git ${what}: too much output`
              : undefined;
    return { ok: why === undefined, code: r.exitCode, out: r.stdout.text, err, ...(why ? { why } : {}) };
  };
}

/** Text on one line, at most `max` characters: control characters become spaces. */
function oneLine(text: string, max: number): string {
  const t = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

function sha256(b: Buffer): string {
  return createHash("sha256").update(b).digest("hex");
}

function realOf(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** The repo's name, as the owner's card and DM say it: the checkout folder's own name. */
export function repoName(repo: string): string {
  return basename(repo) || repo;
}

/**
 * Where `dir` sits in its checkout, as git sees it: the folder's path from the repo's top (`--show-prefix`,
 * "" at the top, else ending in `/`), and the ceiling every command takes. Or why git can't use it.
 */
async function locate(
  git: PackGit,
  dir: string,
  repo: string,
): Promise<{ prefix: string; ceiling: string } | { why: string }> {
  const real = realOf(repo);
  if (real === undefined) return { why: "its git checkout isn't there any more" };
  const ceiling = dirname(real);
  const r = await git(dir, ["rev-parse", "--show-toplevel", "--show-prefix"], { ceiling });
  if (!r.ok) return { why: `git can't read it as a work tree (${r.why})` };
  const [top = "", prefix = ""] = r.out.split("\n");
  if (realOf(top) !== real) return { why: "git reads the folder as part of another repo" };
  return { prefix, ceiling };
}

/**
 * `status --porcelain=v1 -z` of `paths` (relative to `dir`): the ones with changes git hasn't committed. First,
 * no path may have a filter (`filtered`): a filter is a program the repo's config names, which `status` itself
 * runs when it re-reads a file, and `add` when it stores one; fushid runs none.
 */
async function changedPaths(
  git: PackGit,
  dir: string,
  at: { prefix: string; ceiling: string },
  paths: readonly string[],
): Promise<{ paths: string[] } | { why: string } | { filtered: string }> {
  if (paths.length === 0) return { paths: [] };
  const f = await filterOf(git, dir, at.ceiling, paths);
  if (f) return f;
  const r = await git(
    dir,
    [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=all",
      "--no-renames",
      "--",
      ...paths,
    ],
    { ceiling: at.ceiling },
  );
  if (!r.ok) return { why: r.why as string };
  const wanted = new Set(paths);
  const out: string[] = [];
  // Porcelain paths are from the repo's top: `XY <path>`, NUL-ended (no rename pairs: `--no-renames`).
  for (const rec of r.out.split("\0")) {
    if (rec.length < 4) continue;
    const full = rec.slice(3);
    if (!full.startsWith(at.prefix)) continue;
    const rel = full.slice(at.prefix.length);
    if (wanted.has(rel)) out.push(rel);
  }
  return { paths: [...new Set(out)].sort() };
}

/**
 * Why a file can't go in, as git's attributes say (`filtered`): a filter, a program the repo's config names. Or
 * why git couldn't say; undefined when none has one.
 */
async function filterOf(
  git: PackGit,
  dir: string,
  ceiling: string,
  paths: readonly string[],
): Promise<{ why: string } | { filtered: string } | undefined> {
  const a = await git(dir, ["check-attr", "-z", "filter", "--", ...paths], { ceiling });
  if (!a.ok) return { why: a.why as string };
  const parts = a.out.split("\0");
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const value = parts[i + 2] as string;
    if (value !== "unspecified" && value !== "unset")
      return {
        filtered: `${visibleName(parts[i] as string)} has a git filter (${oneLine(value, 60)}), which runs a program, and FUSHI runs none`,
      };
  }
  return undefined;
}

/**
 * What the card says before the tap: the files to commit that hold uncommitted changes now; or that git
 * couldn't read the checkout (`unread`); or why FUSHI won't commit there (`refused`: a file has a filter).
 */
export type CommitPreview = { dirty: string[] } | { unread: string } | { refused: string };

/** The plan's look (read only: `GIT_OPTIONAL_LOCKS=0`, so not even the index is refreshed). */
export async function commitPreview(
  git: PackGit,
  dir: string,
  repo: string,
  paths: readonly string[],
): Promise<CommitPreview> {
  try {
    const at = await locate(git, dir, repo);
    if ("why" in at) return { unread: at.why };
    const c = await changedPaths(git, dir, at, paths);
    return "why" in c ? { unread: c.why } : "filtered" in c ? { refused: c.filtered } : { dirty: c.paths };
  } catch (err) {
    return { unread: (err as Error).message };
  }
}

/** The owner's line for files that already hold their own uncommitted changes: "`a` has …; FUSHI's commit …". */
export function dirtyLine(dirty: readonly string[]): string | undefined {
  if (dirty.length === 0) return undefined;
  const code = (p: string) => `\`${visibleName(p).replace(/`/g, "'")}\``;
  const shown = dirty.slice(0, 5).map(code);
  const more = dirty.length - shown.length;
  const names =
    more > 0
      ? `${shown.join(", ")} and ${more} more file${more === 1 ? "" : "s"}`
      : shown.length === 1
        ? (shown[0] as string)
        : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
  return `${names} ${dirty.length === 1 ? "has" : "have"} uncommitted changes of yours; FUSHI's commit will include them.`;
}

/** The commit's message: `pack <name> <old> → <new>: <what>`, a blank line, then FUSHI's trailer. */
export function commitMessage(plan: PackCommitPlan, approvalId: string): string {
  const subject = oneLine(`pack ${plan.pack} ${plan.from ?? "(none)"} → ${plan.to}: ${plan.what}`, 200);
  return `${subject}\n\nCommitted-by: FUSHI on the owner's approval (card ${oneLine(approvalId, 100)})\n`;
}

export type CommitOutcome =
  /** `index`: why the owner's index couldn't take the committed entries (the commit stands). */
  | { kind: "committed"; sha: string; files: string[]; cleaned: string[]; index?: string }
  | { kind: "nothing" }
  | { kind: "failed"; reason: string };

/** FUSHI's own old backups beside a file (before 2026-12-12): `.<name>.pre-change-<time>.bak`, exactly. */
function backupPattern(name: string): RegExp {
  return new RegExp(
    `^\\.${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.pre-change-\\d{8}T\\d{6}Z(?:-\\d+)?\\.bak$`,
  );
}

/**
 * The commit (see the header), or why not. Never throws. The checks, in order: FUSHI's installed copy is still
 * the version; the checkout is still the one git reads, with an identity and no merge, rebase, cherry-pick or
 * revert in progress; the source folder holds exactly those bytes (a removed file is still gone); no file has a
 * filter; HEAD is a commit. Then the commit, from FUSHI's own bytes, and the branch moved only if it is still
 * at that HEAD.
 */
export async function commitPack(
  plan: PackCommitPlan,
  git: PackGit,
  approvalId: string,
): Promise<CommitOutcome> {
  try {
    return await commitChecked(plan, git, approvalId);
  } catch (err) {
    return { kind: "failed", reason: oneLine((err as Error).message, 300) };
  }
}

const failed = (reason: string): CommitOutcome => ({ kind: "failed", reason });

/**
 * States in which a commit on top of HEAD would cut across what the owner is doing (gitrepository-layout(5)),
 * and a locked index (another git command running), which the commit's last step needs.
 */
const IN_PROGRESS: ReadonlyArray<readonly [string, string]> = [
  ["MERGE_HEAD", "a merge is in progress in the repo"],
  ["CHERRY_PICK_HEAD", "a cherry-pick is in progress in the repo"],
  ["REVERT_HEAD", "a revert is in progress in the repo"],
  ["rebase-merge", "a rebase is in progress in the repo"],
  ["rebase-apply", "a rebase is in progress in the repo"],
  ["index.lock", "git's index is locked (another git command is running there, or one was cut off)"],
];

async function commitChecked(plan: PackCommitPlan, git: PackGit, approvalId: string): Promise<CommitOutcome> {
  const dir = plan.dir;
  // FUSHI's own bytes, read once from its installed copy and checked against the tap's record: the commit is
  // built from these buffers only.
  const bytes = new Map<string, Buffer>();
  for (const f of plan.files) {
    const file = join(plan.installed, f.path);
    const b = lstatOf(file)?.isFile() ? readFileSync(file) : undefined;
    if (b === undefined || sha256(b) !== f.sha256)
      return failed(
        "FUSHI's installed copy of the pack no longer holds this version (another update came in first)",
      );
    bytes.set(f.path, b);
  }
  const at = await locate(git, dir, plan.repo);
  if ("why" in at) return failed(at.why);
  const run = (args: readonly string[], o: { input?: string | Buffer; index?: string } = {}) =>
    git(dir, args, { ceiling: at.ceiling, ...o });
  // The repo's own identity, as git reads it for the repo: never one FUSHI sets or git guesses.
  for (const key of ["user.name", "user.email"]) {
    const r = await run(["config", "--get", key]);
    if (r.code === 1 || (r.ok && r.out.trim() === ""))
      return failed(
        `the repo has no git identity (${key} isn't set), and FUSHI never sets one: set user.name and user.email`,
      );
    if (!r.ok) return failed(r.why as string);
  }
  const states = await run(["rev-parse", ...IN_PROGRESS.flatMap(([n]) => ["--git-path", n])]);
  if (!states.ok) return failed(states.why as string);
  const busy = states.out
    .split("\n")
    .slice(0, IN_PROGRESS.length)
    .findIndex((p) => p !== "" && lstatOf(resolve(dir, p)) !== undefined);
  if (busy >= 0) return failed(IN_PROGRESS[busy]?.[1] as string);
  // The source folder as FUSHI left it: exactly the installed bytes.
  const differ: string[] = [];
  for (const f of plan.files) {
    const file = join(dir, f.path);
    const st = lstatOf(file);
    if (!st?.isFile() || sha256(readFileSync(file)) !== f.sha256) differ.push(f.path);
  }
  for (const p of plan.removed) if (lstatOf(join(dir, p)) !== undefined) differ.push(p);
  if (differ.length > 0) {
    const shown = differ.slice(0, 5).map((p) => visibleName(p));
    return failed(
      `${shown.join(", ")}${differ.length > shown.length ? ` and ${differ.length - shown.length} more` : ""} changed since FUSHI wrote or installed ${differ.length === 1 ? "it" : "them"}, so a commit would hold something else`,
    );
  }
  const filtered = await filterOf(git, dir, at.ceiling, [...plan.files.map((f) => f.path), ...plan.removed]);
  if (filtered) return failed("why" in filtered ? filtered.why : filtered.filtered);
  const head = await run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const headId = head.ok ? head.out.trim() : "";
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headId))
    return failed("the repo has no commit yet, and FUSHI commits only on top of one");
  // HEAD's entries under the pack's folder, by their path from the repo's top.
  const listed = await run([
    "ls-tree",
    "-r",
    "-z",
    "--full-tree",
    headId,
    ...(at.prefix ? ["--", at.prefix.replace(/\/$/, "")] : []),
  ]);
  if (!listed.ok) return failed(listed.why as string);
  const inHead = new Map<string, { mode: string; id: string }>();
  for (const rec of listed.out.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [mode = "", , id = ""] = rec.slice(0, tab).split(" ");
    inHead.set(rec.slice(tab + 1), { mode, id });
  }
  // Each file whose blob or mode differs from HEAD's. A blob id computed here skips the unchanged ones; a file
  // that may differ is stored as git stores it at its path (eol and encoding attributes; never a filter).
  const algo = headId.length === 64 ? "sha256" : "sha1";
  const changes: Array<{ path: string; mode: string; id: string }> = [];
  for (const f of plan.files) {
    const full = `${at.prefix}${f.path}`;
    const mode = f.mode & 0o111 ? "100755" : "100644";
    const b = bytes.get(f.path) as Buffer;
    const was = inHead.get(full);
    const raw = createHash(algo).update(`blob ${b.length}\0`).update(b).digest("hex");
    if (was?.mode === mode && was.id === raw) continue;
    const h = await run(["hash-object", "-w", "--stdin", `--path=${f.path}`], { input: b });
    const id = h.out.trim();
    if (!h.ok || id.length !== headId.length) return failed(h.why ?? "git hash-object gave no object");
    if (was?.mode === mode && was.id === id) continue;
    changes.push({ path: f.path, mode, id });
  }
  const gone = plan.removed.filter((p) => inHead.has(`${at.prefix}${p}`));
  if (changes.length === 0 && gone.length === 0) return { kind: "nothing" };
  const zero = "0".repeat(headId.length);
  const records = [
    ...changes.map((c) => `${c.mode} ${c.id}\t${at.prefix}${c.path}\0`),
    ...gone.map((p) => `0 ${zero}\t${at.prefix}${p}\0`),
  ].join("");
  // The tree: HEAD's, with those entries, in an index of FUSHI's own; then the commit object.
  const tmp = mkdtempSync(join(tmpdir(), "fushi-commit-"));
  let commitId: string;
  try {
    const index = join(tmp, "index");
    const read = await run(["read-tree", headId], { index });
    if (!read.ok) return failed(read.why as string);
    const upd = await run(["update-index", "-z", "--index-info"], { index, input: records });
    if (!upd.ok) return failed(upd.why as string);
    const tree = await run(["write-tree"], { index });
    if (!tree.ok) return failed(tree.why as string);
    const made = await run(["commit-tree", tree.out.trim(), "-p", headId, "--no-gpg-sign", "-F", "-"], {
      input: commitMessage(plan, approvalId),
    });
    commitId = made.out.trim();
    if (!made.ok || commitId.length !== headId.length)
      return failed(made.why ?? "git commit-tree gave no commit");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  // The branch moves only if it is still at the HEAD FUSHI built on.
  const moved = await run([
    "update-ref",
    "-m",
    oneLine(`commit (FUSHI): pack ${plan.pack} ${plan.to}`, 120),
    "HEAD",
    commitId,
    headId,
  ]);
  if (!moved.ok)
    return failed(
      `the repo's HEAD moved while FUSHI committed (or another git held the branch), so FUSHI made no commit (${moved.why})`,
    );
  // The owner's index takes the committed entries, so `git status` is clean for those files.
  const indexed = await run(["update-index", "-z", "--index-info"], { input: records });
  const files = [...changes.map((c) => c.path), ...gone].sort();
  const cleaned = await cleanBackups(
    run,
    dir,
    changes.map((c) => c.path),
  );
  return {
    kind: "committed",
    sha: commitId,
    files,
    cleaned,
    ...(indexed.ok ? {} : { index: indexed.why as string }),
  };
}

/**
 * FUSHI's own old backups beside the committed files, now that the commit is the record: only a regular file
 * named exactly `.<committed file>.pre-change-<time>.bak` in its folder that git doesn't track. Nothing else.
 * When git can't say what it tracks, none goes. Returns what was removed, relative to the source folder.
 */
async function cleanBackups(
  run: (args: readonly string[]) => Promise<GitRun>,
  dir: string,
  committed: readonly string[],
): Promise<string[]> {
  const candidates: string[] = [];
  for (const p of committed) {
    const sub = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    const re = backupPattern(basename(p));
    let names: string[];
    try {
      names = readdirSync(sub ? join(dir, sub) : dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!re.test(n)) continue;
      const rel = sub ? `${sub}/${n}` : n;
      try {
        if (lstatSync(join(dir, rel)).isFile()) candidates.push(rel);
      } catch {}
    }
  }
  if (candidates.length === 0) return [];
  const tracked = await run(["ls-files", "-z", "--", ...candidates]);
  if (!tracked.ok) return [];
  const known = new Set(tracked.out.split("\0").filter((x) => x !== ""));
  const removed: string[] = [];
  for (const rel of candidates) {
    if (known.has(rel)) continue;
    try {
      unlinkSync(join(dir, rel));
      removed.push(rel);
    } catch {}
  }
  return removed;
}

/** A change that held, as its record says it (../config/trial.ts `ConfigChangeRecord`, not imported: no cycle). */
export interface HeldChange {
  id: string;
  target: string;
  approvalId: string;
  commit?: PackCommitPlan;
}

/**
 * After a pack change's trial held (src/daemon/compose.ts): its commit, if the tap planned one, audited
 * (`pack.commit`: committed, nothing_to_commit or not_committed), FUSHI's removed backups logged. Returns the
 * owner's line for the "in effect" DM, or undefined when there was nothing to commit by plan. Never throws.
 */
export async function commitHeldPack(
  r: HeldChange,
  o: { git: PackGit; audit: { write: (e: AuditEntry) => unknown }; log?: (m: string) => void },
): Promise<string | undefined> {
  const plan = r.target === "pack" ? r.commit : undefined;
  if (!plan) return undefined;
  const out = await commitPack(plan, o.git, r.approvalId);
  const name = `\`${repoName(plan.repo).replace(/`/g, "'")}\``;
  const refs = { id: r.id, pack: plan.pack, approvalId: r.approvalId };
  const audit = (e: Omit<AuditEntry, "actor" | "kind">) => {
    try {
      o.audit.write({ actor: "fushid", kind: "pack.commit", ...e });
    } catch (err) {
      o.log?.(`packs: the commit's audit row couldn't be written: ${(err as Error).message}`);
    }
  };
  if (out.kind === "committed") {
    if (out.cleaned.length > 0)
      o.log?.(
        `packs: removed FUSHI's old backups in ${plan.dir} after commit ${out.sha}: ${out.cleaned.join(", ")}`,
      );
    audit({
      decision: "committed",
      refs: { ...refs, commit: out.sha, files: out.files.length, cleaned: out.cleaned.length },
    });
    const n = out.files.length;
    return `Committed in ${name} as \`${out.sha.slice(0, 12)}\` (${n} file${n === 1 ? "" : "s"}; not pushed).${out.cleaned.length > 0 ? ` FUSHI removed ${out.cleaned.length} of its own old backup file${out.cleaned.length === 1 ? "" : "s"} beside them.` : ""}${out.index ? ` Git's index there couldn't take the commit's files (${out.index.replace(/\.+$/, "")}), so \`git status\` may list them until you run \`git reset\` on them.` : ""}`;
  }
  if (out.kind === "nothing") {
    audit({ decision: "nothing_to_commit", refs });
    return `Nothing to commit in ${name}: it already holds these files.`;
  }
  audit({ decision: "not_committed", reason: out.reason, refs });
  o.log?.(`packs: pack ${plan.pack}'s update wasn't committed in ${plan.repo}: ${out.reason}`);
  return `FUSHI did NOT commit it in ${name}: ${out.reason.replace(/\.+$/, "")}. The pack's files stay uncommitted in \`${tildeOf(plan.repo)}\`, a git checkout: commit or revert them yourself.`;
}
