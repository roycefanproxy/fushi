// What FUSHI can vouch for in a session's file and shell reads (safeguards §4, taint completeness). Untrusted
// is the default: a read keeps a session clean only when every path it touches is a trusted place and, for
// Bash, every command in the call is on the known-local list. Trusted places:
//   - folders whose every file is trusted: the owner's `sessions.trustedFolders`, the packs bundled with
//     FUSHI and installed ones, the pinned skill sources, the persona's skills, the session's own tool
//     results (output it already read, which marked it then);
//   - single trusted files (FUSHI's own CLAUDE.md);
//   - registered repos' tracked files at a commit (owner decision 1): tracked by git and unchanged from HEAD,
//     never under `node_modules`, a vendored folder or `.git`; a folder (a `Glob`, a `Grep`, an `ls`) only
//     when git reports nothing untracked, ignored or changed in it and it holds no vendored folder;
//   - a file the session wrote itself while it was clean (Write, Edit), unchanged since.
// A path is judged by its real path, so a link can't lead out of a trusted place. A path that doesn't exist
// reads nothing and counts as trusted (the after-tool check sees it again once the call ran).
// Known-local commands print only their arguments, the system's own facts, or the trusted files they name:
// a command line FUSHI's shell parser can't resolve (a variable, a substitution, a loop) is untrusted.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SAFE } from "../process/git-safe.ts";
import { program } from "../process/programs.ts";
import { spawnProcess } from "../process/spawn.ts";
import { inside } from "../util/paths.ts";
import { parseShell, type SimpleCommand, type Word } from "./shell.ts";

/** Runs git in `cwd` with `args`: its exit code, stdout, and whether stdout hit the capture cap. */
export type GitRun = (
  cwd: string,
  args: readonly string[],
) => Promise<{ code: number; stdout: string; truncated?: boolean }>;

export interface TrustedPlaces {
  /** The owner's home: `~` and `$HOME` in a command. */
  home: string;
  /** The session's working folder now: relative paths resolve against it. */
  cwd: string;
  /** The session's shell `$TMPDIR`. */
  tmpdir?: string;
  /** Folders whose every file is trusted. */
  folders: readonly string[];
  /** Single files that are trusted. */
  files?: readonly string[];
  /** Registered repos' working trees: their tracked files at a commit are trusted. */
  repos: readonly string[];
  /** Files the session wrote while it was clean, by real path, with their size and mtime then. */
  wrote?: ReadonlyMap<string, FileStamp>;
  git?: GitRun;
}

export interface FileStamp {
  size: number;
  mtimeMs: number;
  /** Normalized git blob OID recorded at write time (W2), judged directly against staged index OIDs in `commit`. */
  oid?: string | undefined;
}

/** A trusted read, or why it is outside content (a source for the mark). */
export type ReadTrust = { trusted: true } | { trusted: false; why: string };

const TRUSTED: ReadTrust = { trusted: true };
const untrusted = (why: string): ReadTrust => ({ trusted: false, why });

/** Path segments that hold someone else's code: a repo's dependencies, vendored copies, git's own folder. */
const VENDORED = new Set(["node_modules", "vendor", "third_party", "bower_components", ".yarn", ".git"]);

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

/** `p` resolved against `dir`, with `~` as the home. */
function absolute(p: string, dir: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return isAbsolute(p) ? resolve(p) : resolve(dir, p);
}

/** How a path reads short in a source line: `~/…`, cut. */
function shown(p: string, home: string): string {
  const h = [home, realOf(home)].find((x): x is string => x !== undefined && inside(p, x));
  const s = h !== undefined ? `~${p.slice(h.length)}` : p;
  return s.length > 80 ? `…${s.slice(-79)}` : s;
}

const GIT_CAPTURE_BYTES = 1_048_576;

/** The real git, read-only and hardened (no hooks, no fsmonitor), with no secrets in its environment. */
const defaultGit: GitRun = async (cwd, args) => {
  const r = await spawnProcess([program("git"), ...SAFE, "-C", cwd, ...args], {
    env: { kind: "allowlist" },
    set: {
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      LANG: "C",
    },
    secrets: new Map(),
    cwd,
    timeoutMs: 5_000,
    capture: { bytes: GIT_CAPTURE_BYTES },
    stderrCapture: { bytes: 4096, lines: 10 },
  });
  return {
    code: r.error !== undefined || r.timedOut ? -1 : (r.exitCode ?? -1),
    stdout: r.stdout.text,
    truncated: r.stdout.truncated,
  };
};

/**
 * Hashes `spec` with git's built-in normalization (`eol`, `autocrlf`, `working-tree-encoding`, W3) while
 * refusing to invoke any repo-configured external `filter.<driver>.clean`/`.process` program: if local
 * config defines any `filter.*` key, falls back to `--no-filters` (fail closed for filtered files), and if
 * the config listing fails or is truncated (>= 1 MiB, Y2), fails closed without invoking `hash-object`.
 */
async function safeHashObject(
  git: GitRun,
  repo: string,
  spec: string,
): Promise<{ code: number; stdout: string }> {
  const cfg = await git(repo, ["config", "--list", "--name-only"]);
  if (cfg.code !== 0 || cfg.truncated === true || Buffer.byteLength(cfg.stdout, "utf8") >= GIT_CAPTURE_BYTES)
    return { code: -1, stdout: "" };
  const hasExternalFilter = cfg.stdout.split("\n").some((k) => k.trim().toLowerCase().startsWith("filter."));
  return git(
    repo,
    hasExternalFilter ? ["hash-object", "--no-filters", "--", spec] : ["hash-object", "--", spec],
  );
}

/** The registered tree a real path is in, by its real path, or undefined. */
function repoOf(real: string, places: TrustedPlaces): string | undefined {
  for (const r of places.repos) {
    const rr = realOf(r);
    if (rr && inside(real, rr)) return rr;
  }
  return undefined;
}

/**
 * Computes the git blob OID for plain file `real` (W2): uses `git hash-object -- <rel>` inside a registered
 * repo so line-ending (`eol`) and `working-tree-encoding` normalization matches what `git add` stages,
 * falling back to raw SHA-1 git blob hashing when outside a repo or when git is unavailable.
 */
export async function gitBlobOid(real: string, places: TrustedPlaces): Promise<string | undefined> {
  const repo = repoOf(real, places);
  if (repo !== undefined) {
    const rel = relative(repo, real).split(sep).join("/");
    if (rel !== "" && !rel.startsWith("..")) {
      const git = places.git ?? defaultGit;
      const res = await safeHashObject(git, repo, rel);
      if (res.code === 0) {
        const oid = res.stdout.trim();
        if (/^[0-9a-f]{40,64}$/.test(oid)) return oid;
      }
    }
  }
  try {
    const data = readFileSync(real);
    return createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
  } catch {
    return undefined;
  }
}

/** A file the session wrote itself while clean, unchanged since. */
function ownCleanWrite(real: string, places: TrustedPlaces): boolean {
  const s = places.wrote?.get(real);
  if (!s) return false;
  try {
    const st = statSync(real);
    return st.size === s.size && st.mtimeMs === s.mtimeMs;
  } catch {
    return false;
  }
}

/**
 * Whether reading `path` keeps the session clean: `kind` "file" reads one file, "tree" lists or searches
 * everything under a folder (a file given as a tree is read as a file).
 */
export async function pathTrust(
  path: string,
  kind: "file" | "tree",
  places: TrustedPlaces,
): Promise<ReadTrust> {
  const abs = absolute(path, places.cwd, places.home);
  const real = realOf(abs);
  if (real === undefined) {
    // Nothing there: nothing is read. A dangling link reads nothing either. But a path that climbs (`..`)
    // FUSHI can't place without resolving it, and it doesn't resolve: it marks.
    if (/(^|\/)\.\.(\/|$)/.test(path))
      return untrusted(`a path FUSHI can't resolve (${shown(abs, places.home)})`);
    try {
      lstatSync(abs);
    } catch {
      return TRUSTED;
    }
    return untrusted(`a link FUSHI can't follow (${shown(abs, places.home)})`);
  }
  let isDir = false;
  try {
    isDir = statSync(real).isDirectory();
  } catch {
    return TRUSTED;
  }
  const k = kind === "tree" && isDir ? "tree" : "file";
  if (k === "file" && (places.files ?? []).some((f) => realOf(f) === real)) return TRUSTED;
  for (const f of places.folders) {
    const rf = realOf(f);
    if (rf && inside(real, rf)) return TRUSTED;
  }
  if (k === "file" && ownCleanWrite(real, places)) return TRUSTED;
  if (k === "tree" && ownCleanTree(real, places)) return TRUSTED;
  const repo = repoOf(real, places);
  if (repo !== undefined) {
    const rel = relative(repo, real);
    if (rel.split(sep).some((s) => VENDORED.has(s)))
      return untrusted(`vendored or dependency files (${shown(real, places.home)})`);
    const git = places.git ?? defaultGit;
    const spec = rel === "" ? "." : rel.split(sep).join("/");
    if (k === "file" && !isDir) {
      // V3a: compare actual bytes on disk directly against HEAD's blob (`ls-tree` + `hash-object`),
      // never trusting `.git/index` (`assume-unchanged`, `skip-worktree`, or a forged stat cache).
      const headEntry = await git(repo, ["ls-tree", "-z", "HEAD", "--", spec]);
      const rec = headEntry.code === 0 ? (headEntry.stdout.split("\0")[0] ?? "") : "";
      const tab = rec.indexOf("\t");
      const meta = tab >= 0 ? rec.slice(0, tab).split(" ") : [];
      const mode = meta[0];
      const type = meta[1];
      const headOid = meta[2];
      const headPath = tab >= 0 ? rec.slice(tab + 1) : "";
      if (
        headEntry.code !== 0 ||
        type !== "blob" ||
        (mode !== "100644" && mode !== "100755") ||
        !headOid ||
        headPath !== spec
      ) {
        return untrusted(`an untracked file (${shown(real, places.home)})`);
      }
      // Apply git's built-in normalization (`text`/`eol`/`working-tree-encoding`, W3) without executing any
      // external clean filter, comparing directly against HEAD's blob OID (V3a).
      const diskObj = await safeHashObject(git, repo, spec);
      if (diskObj.code !== 0 || diskObj.stdout.trim() !== headOid)
        return untrusted(`a changed file, not at a commit (${shown(real, places.home)})`);
      return TRUSTED;
    }
    const flags = await git(repo, ["ls-files", "-v", "--sparse", "-z", "--", spec]);
    if (flags.code !== 0)
      return untrusted(`untracked, ignored or changed files (${shown(real, places.home)})`);
    const sparseEntries: string[] = [];
    let hasVendored = false;
    for (const entry of flags.stdout.split("\0")) {
      if (entry === "") continue;
      const relEntry = entry.slice(2);
      if (entry.startsWith("H ")) {
        if (relEntry.split("/").some((s) => VENDORED.has(s))) hasVendored = true;
        continue;
      }
      if (entry.startsWith("S ")) {
        // W3: genuine sparse-checkout omissions (`S <path>` or collapsed `S <dir>/`) do not exist on disk
        // and match HEAD in `.git/index`. Forged `--skip-worktree` on an existing file (V3a) stays untrusted.
        const diskPath = relEntry.endsWith("/") ? relEntry.slice(0, -1) : relEntry;
        if (diskPath === "" || entryExists(join(repo, diskPath))) {
          return untrusted(`untracked, ignored or changed files (${shown(real, places.home)})`);
        }
        sparseEntries.push(relEntry);
        continue;
      }
      return untrusted(`untracked, ignored or changed files (${shown(real, places.home)})`);
    }
    if (sparseEntries.length > 0) {
      const cachedDiff = await git(repo, ["diff-index", "--cached", "--name-only", "-z", "HEAD", "--", spec]);
      if (cachedDiff.code !== 0)
        return untrusted(`untracked, ignored or changed files (${shown(real, places.home)})`);
      const stagedChanged = cachedDiff.stdout.split("\0").filter((p) => p !== "");
      if (
        stagedChanged.some((p) => sparseEntries.some((s) => (s.endsWith("/") ? p.startsWith(s) : p === s)))
      ) {
        return untrusted(`untracked, ignored or changed files (${shown(real, places.home)})`);
      }
    }
    const status = await git(repo, [
      "status",
      "--porcelain",
      "--ignored=matching",
      "--untracked-files=all",
      "--",
      spec,
    ]);
    if (status.code !== 0 || status.stdout.trim() !== "")
      return untrusted(`untracked, ignored or changed files (${shown(real, places.home)})`);
    if (hasVendored) return untrusted(`vendored or dependency files (${shown(real, places.home)})`);
    return TRUSTED;
  }
  return untrusted(`a file outside the trusted places (${shown(real, places.home)})`);
}

/** A folder whose every file the session wrote itself while clean (a small folder of its scratch). */
function ownCleanTree(real: string, places: TrustedPlaces): boolean {
  if (!places.wrote || places.wrote.size === 0) return false;
  let seen = 0;
  const walk = (dir: string): boolean => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return false;
    }
    for (const n of names) {
      if (++seen > 200) return false;
      const p = join(dir, n);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(p);
      } catch {
        return false;
      }
      if (st.isSymbolicLink()) return false;
      if (st.isDirectory()) {
        if (!walk(p)) return false;
      } else if (!ownCleanWrite(p, places)) return false;
    }
    return true;
  };
  return walk(real);
}

// ---- Bash ----

/** How a known-local command reads: what its arguments are, and which options take a value. */
interface Known {
  /**
   * `none`: prints only its arguments or the system's facts, or writes and prints nothing (owner decision
   * 2026-11-20: a write doesn't mark); `names`: prints names and metadata only (sizes, times, counts, types
   * of entry), never a file's contents, so where it looks doesn't matter; `files`: every operand is a path
   * whose contents it reads; `pattern`: the first operand is a pattern, the rest such paths; `copy`: every
   * operand but the last is a path whose contents it copies (and may print, `-v` aside, only names), so the
   * sources are judged like a read.
   */
  reads: "none" | "names" | "files" | "pattern" | "copy";
  /** Operands are folders it lists or searches (a tree), not only files. */
  tree?: boolean;
  /** Options whose value is the next word. */
  values?: readonly string[];
  /** Options whose value is a path the command reads. */
  pathValues?: readonly string[];
  /** Options that run another program or read what FUSHI can't see: the call isn't known-local. */
  refuse?: RegExp;
}

/** The known-local programs' names. */
export const knownLocal = (): { programs: string[] } => ({
  programs: [...Object.keys(KNOWN), "set"],
});

const KNOWN: Readonly<Record<string, Known>> = {
  echo: { reads: "none" },
  printf: { reads: "none" },
  pwd: { reads: "none" },
  true: { reads: "none" },
  false: { reads: "none" },
  date: { reads: "none", values: ["-r", "-f", "-v"] },
  whoami: { reads: "none" },
  uname: { reads: "none" },
  basename: { reads: "none" },
  dirname: { reads: "none" },
  sleep: { reads: "none" },
  cd: { reads: "none" },
  // Writes (owner decision 2026-11-20): they print nothing of a file's contents. The risk check and the
  // sandbox judge where they write.
  touch: { reads: "none" },
  mkdir: { reads: "none" },
  rmdir: { reads: "none" },
  rm: { reads: "none" },
  chmod: { reads: "none" },
  tee: { reads: "none" },
  cp: { reads: "copy", tree: true, values: ["-t", "--target-directory", "-S", "--suffix"] },
  mv: { reads: "copy", values: ["-t", "--target-directory", "-S", "--suffix"] },
  ln: { reads: "copy", values: ["-t", "--target-directory", "-S", "--suffix"] },
  // Names and metadata (owner decision 2026-11-20): listing doesn't mark. A name is someone's text too,
  // but it carries no file's contents. `find` and `fd` run nothing (`-exec`, `-ok`, `-x` refused); `file`
  // isn't here: it prints strings it finds in a file (a document's title).
  ls: { reads: "names" },
  tree: { reads: "names", refuse: /^--(fromfile|fromtabfile|info|infofile)(=|$)/ },
  stat: { reads: "names" },
  du: { reads: "names", refuse: /^--files0-from/ },
  wc: { reads: "names", refuse: /^--files0-from/ },
  realpath: { reads: "names" },
  readlink: { reads: "names" },
  find: { reads: "names", refuse: /^-(exec|execdir|ok|okdir|fprint0?|fprintf|fls|files0-from)$/ },
  fd: { reads: "names", refuse: /^-[a-zA-Z]*[xX]|^--exec(-batch)?(=|$)/ },
  cat: { reads: "files" },
  head: { reads: "files", values: ["-n", "-c"] },
  tail: { reads: "files", values: ["-n", "-c", "-b"], refuse: /^-[a-zA-Z]*f|^-F$|^--follow/ },
  nl: { reads: "files", values: ["-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"] },
  sort: { reads: "files", values: ["-k", "-t", "-o", "-S", "-T", "--parallel"] },
  uniq: { reads: "files", values: ["-f", "-s"] },
  cut: { reads: "files", values: ["-b", "-c", "-d", "-f"] },
  tr: { reads: "none" },
  diff: { reads: "files", tree: true, values: ["-U", "-C", "-x", "-X", "-I", "-L"] },
  cmp: { reads: "files" },
  grep: {
    reads: "pattern",
    tree: true,
    values: ["-e", "-m", "-A", "-B", "-C", "-d", "-D", "--include", "--exclude", "--exclude-dir", "--label"],
    pathValues: ["-f", "--file"],
  },
  egrep: { reads: "pattern", tree: true, values: ["-e", "-m", "-A", "-B", "-C"], pathValues: ["-f"] },
  fgrep: { reads: "pattern", tree: true, values: ["-e", "-m", "-A", "-B", "-C"], pathValues: ["-f"] },
  rg: {
    reads: "pattern",
    tree: true,
    values: [
      "-e",
      "-g",
      "--glob",
      "-t",
      "--type",
      "-T",
      "--type-not",
      "-m",
      "-A",
      "-B",
      "-C",
      "-M",
      "-j",
      "--max-depth",
      "-d",
    ],
    pathValues: ["-f", "--file", "--ignore-file"],
    refuse: /^--pre|^-z$|^--search-zip|^--no-config$/,
  },
};

/** Folders a known-local program may be named by: the system's and Homebrew's. */
const PROGRAM_DIRS = ["/bin", "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"];

/**
 * The only Bash tool input fields a known-local call may carry (owner chose B, 2026-12-21 + X1: background
 * calls stay clean only if every command in them is known-local and reads no file contents);
 * `dangerouslyDisableSandbox` and any other field always mark.
 */
const BASH_LOCAL_KEYS = new Set(["command", "description", "timeout", "run_in_background"]);

/**
 * The assignment prefixes a known-local command may take: locale, time zone, terminal and colour settings,
 * which change how its output looks, never what it runs or reads. Any other name marks the call.
 */
const SAFE_ASSIGNMENTS = /^(LC_[A-Z]+|LANG|TZ|NO_COLOR|TERM|COLUMNS|LINES|FORCE_COLOR|CI)$/;

/** `set` with only shell options (`set -euo pipefail`) changes nothing a command reads. */
const SET_OPTION = /^[-+][a-zA-Z]+$|^(pipefail|errexit|nounset|xtrace)$/;

/**
 * Whether a Bash call keeps the session clean: every command in it known-local, every path it reads trusted,
 * and no input field other than `command`, `description`, `timeout` and `run_in_background` (owner chose B,
 * 2026-12-21: background calls are judged like foreground, except that a background call reads after launch
 * and stays clean only when every command in it reads no file contents — X1; `dangerouslyDisableSandbox`
 * and any unknown field always mark). A call with no command string, or one the parser can't resolve, is
 * outside content.
 */
export async function bashTrust(input: unknown, places: TrustedPlaces): Promise<ReadTrust> {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return untrusted("a Bash call with no command");
  const rec = input as Record<string, unknown>;
  const command = rec.command;
  if (typeof command !== "string" || command.trim() === "") return untrusted("a Bash call with no command");
  for (const [k, v] of Object.entries(rec)) {
    if (v === undefined) continue;
    if (!BASH_LOCAL_KEYS.has(k)) {
      if (k === "dangerouslyDisableSandbox" && v === true)
        return untrusted("a Bash call outside the sandbox");
      return untrusted(`a Bash call with extra field '${k}'`);
    }
    if (k === "description" && typeof v !== "string")
      return untrusted("a Bash call with invalid field 'description'");
    if (k === "timeout" && (typeof v !== "number" || !Number.isFinite(v)))
      return untrusted("a Bash call with invalid field 'timeout'");
    if (k === "run_in_background" && typeof v !== "boolean")
      return untrusted("a Bash call with invalid field 'run_in_background'");
  }
  const background = rec.run_in_background === true;
  const vars: Record<string, string> = {
    HOME: places.home,
    ...(places.tmpdir ? { TMPDIR: places.tmpdir } : {}),
  };
  const parsed = parseShell(command, vars);
  if (parsed.substitutions.length > 0) return untrusted("a command FUSHI can't resolve (a substitution)");
  let cwd = places.cwd;
  for (const cmd of parsed.commands) {
    const r = await commandTrust(cmd, { ...places, cwd }, background);
    if (!r.ok) return r.trust;
    cwd = r.cwd;
  }
  return TRUSTED;
}

type CommandTrust = { ok: true; cwd: string } | { ok: false; trust: ReadTrust };

const no = (why: string): CommandTrust => ({ ok: false, trust: untrusted(why) });

async function commandTrust(
  cmd: SimpleCommand,
  places: TrustedPlaces,
  background = false,
): Promise<CommandTrust> {
  const words = cmd.words;
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]?.text ?? "")) {
    if (words[i]?.unresolved) return no("a command FUSHI can't resolve (a variable)");
    // An assignment can change which program runs, what it reads or where (`PATH=…`, `GIT_DIR=…`,
    // `HOME=…`): only those that change how output looks are allowed; any other marks.
    const name = (words[i]?.text ?? "").split("=", 1)[0] as string;
    if (!SAFE_ASSIGNMENTS.test(name)) return no(`a command FUSHI can't resolve (it sets ${name})`);
    i++;
  }
  for (const r of cmd.redirects) {
    if (r.target.unresolved) return no("a command FUSHI can't resolve (a variable)");
    if (r.op === "<" || r.op === "<>") {
      // X1: background calls read files after fushid's launch judgement, so any file-reading redirect marks.
      if (background) return no("a background Bash call reading a file");
      const t = await pathTrust(r.target.text, "file", places);
      if (!t.trusted) return { ok: false, trust: t };
    }
  }
  const head = words[i];
  if (head === undefined) return { ok: true, cwd: places.cwd };
  if (words.some((w) => w.unresolved)) return no("a command FUSHI can't resolve (a variable)");
  const progPath = head.text;
  const prog = basename(progPath);
  if (progPath.includes("/") && !PROGRAM_DIRS.includes(dirname(progPath)))
    return no(`output of ${prog.slice(0, 40)}`);
  const args = words.slice(i + 1);
  if (prog === "set" && args.every((a) => SET_OPTION.test(a.text))) return { ok: true, cwd: places.cwd };
  const k = Object.hasOwn(KNOWN, prog) ? KNOWN[prog] : undefined;
  if (k === undefined) return no(`output of ${prog.slice(0, 40) || "a command"}`);
  if (prog === "cd") {
    const to = args.find((a) => !a.text.startsWith("-"));
    if (to?.text === "-" || args.length > 2) return no("a command FUSHI can't resolve (cd)");
    return { ok: true, cwd: to === undefined ? places.home : absolute(to.text, places.cwd, places.home) };
  }
  if (k.reads === "none") return { ok: true, cwd: places.cwd };
  if (k.reads === "names") {
    // Nothing of a file's contents: only the options that run something or read a list from a file count.
    for (const a of args) if (k.refuse?.test(a.text)) return no(`output of ${prog} ${a.text.slice(0, 20)}`);
    // X1: `wc` opens and reads file bytes (unlike pure metadata/name commands such as `ls` or `stat`), so
    // running it in the background marks.
    if (background && prog === "wc") return no("a background Bash call reading file contents (wc)");
    return { ok: true, cwd: places.cwd };
  }
  // X1: any content-reading command (`cat`, `head`, `tail`, `grep`, `rg`, `diff`, `cp`, …) run in the
  // background reads after fushid's judgement and always marks; foreground judgement is unchanged.
  if (background) return no(`a background Bash call reading file contents (${prog})`);
  const operands: Array<{ word: Word; path: true }> = [];
  let patternTaken = false;
  let ends = false;
  for (let j = 0; j < args.length; j++) {
    const a = args[j] as Word;
    const t = a.text;
    if (!ends && t === "--") {
      ends = true;
      continue;
    }
    if (!ends && t.startsWith("-") && t !== "-") {
      if (k.refuse?.test(t)) return no(`output of ${prog} ${t.slice(0, 20)}`);
      const [name] = t.split("=", 1) as [string];
      const attached = t.includes("=");
      if (k.pathValues?.includes(name)) {
        if (attached) operands.push({ word: { ...a, text: t.slice(name.length + 1) }, path: true });
        else if (args[j + 1]) operands.push({ word: args[++j] as Word, path: true });
        if (k.reads === "pattern") patternTaken = true;
        continue;
      }
      if (k.values?.includes(name)) {
        if (!attached) j++;
        if (k.reads === "pattern" && (name === "-e" || name === "--regexp")) patternTaken = true;
        continue;
      }
      continue;
    }
    if (k.reads === "pattern" && !patternTaken) {
      patternTaken = true;
      continue;
    }
    if (/^\d+$/.test(t) && (prog === "head" || prog === "tail")) continue;
    if (t === "-") continue;
    operands.push({ word: a, path: true });
  }
  // A copy judges every operand it names, where it writes included: a target folder given in any form
  // (`-t DIR`, `-vtDIR`, `--target-directory=DIR`) can't hide a source among the operands.
  // A search with no path reads its standard input, or (rg, grep -r) the working folder.
  const recursive = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a.text) || a.text === "--recursive");
  if (operands.length === 0 && (prog === "rg" || (k.reads === "pattern" && recursive))) {
    const t = await pathTrust(".", "tree", places);
    if (!t.trusted) return { ok: false, trust: t };
  }
  for (const o of operands) {
    const t = o.word.glob
      ? await globTrust(o.word.text, places)
      : await pathTrust(o.word.text, k.tree ? "tree" : "file", places);
    if (!t.trusted) return { ok: false, trust: t };
  }
  return { ok: true, cwd: places.cwd };
}

/** A glob reads what it matches: trusted when the folder it lists from is a trusted tree. */
async function globTrust(pattern: string, places: TrustedPlaces): Promise<ReadTrust> {
  const at = pattern.search(/[*?[]/);
  const fixed = at === -1 ? pattern : pattern.slice(0, at);
  const dir = fixed.endsWith("/") ? fixed : dirname(fixed) || ".";
  return pathTrust(dir === "" ? "." : dir, "tree", places);
}
