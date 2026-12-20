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
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SAFE } from "../process/git-safe.ts";
import { program } from "../process/programs.ts";
import { spawnProcess } from "../process/spawn.ts";
import { inside } from "../util/paths.ts";
import { cleanBashCall, cleanCommandPaths } from "./clean-commands.ts";
import { parseShell, type SimpleCommand, type Word } from "./shell.ts";

/** Runs git in `cwd` with `args`: its exit code and stdout. */
export type GitRun = (cwd: string, args: readonly string[]) => Promise<{ code: number; stdout: string }>;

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
  /** Where `git log`, `git show`, `git diff` … count as known-local: the trees, and FUSHI's clones. */
  gitDirs: readonly string[];
  /** Files the session wrote while it was clean, by real path, with their size and mtime then. */
  wrote?: ReadonlyMap<string, FileStamp>;
  /**
   * A coding session's clean commands (owner decision 2026-12-20, repos.yaml `cleanCommands`) and its own
   * tree: a Bash call that is exactly one of them, run in the tree, keeps the session clean
   * (./clean-commands.ts). Other sessions have none.
   */
  clean?: { commands: readonly string[]; tree: string };
  git?: GitRun;
}

export interface FileStamp {
  size: number;
  mtimeMs: number;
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

/** The real git, read-only and hardened (no hooks, no fsmonitor), with no secrets in its environment. */
const defaultGit: GitRun = async (cwd, args) => {
  const r = await spawnProcess([program("git"), ...SAFE, "-C", cwd, ...args], {
    env: { kind: "allowlist" },
    set: { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", LANG: "C" },
    secrets: new Map(),
    cwd,
    timeoutMs: 5_000,
    capture: { bytes: 1_048_576 },
    stderrCapture: { bytes: 4096, lines: 10 },
  });
  return { code: r.error !== undefined || r.timedOut ? -1 : (r.exitCode ?? -1), stdout: r.stdout.text };
};

/** The registered tree a real path is in, by its real path, or undefined. */
function repoOf(real: string, places: TrustedPlaces): string | undefined {
  for (const r of places.repos) {
    const rr = realOf(r);
    if (rr && inside(real, rr)) return rr;
  }
  return undefined;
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
    const spec = rel === "" ? "." : rel;
    if (k === "file") {
      const tracked = await git(repo, ["ls-files", "--error-unmatch", "--", spec]);
      if (tracked.code !== 0) return untrusted(`an untracked file (${shown(real, places.home)})`);
      const same = await git(repo, ["diff", "--quiet", "HEAD", "--", spec]);
      if (same.code !== 0) return untrusted(`a changed file, not at a commit (${shown(real, places.home)})`);
      return TRUSTED;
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
    const files = await git(repo, ["ls-files", "--", spec]);
    if (files.code !== 0) return untrusted(`files git can't list (${shown(real, places.home)})`);
    if (files.stdout.split("\n").some((l) => l.split("/").some((s) => VENDORED.has(s))))
      return untrusted(`vendored or dependency files (${shown(real, places.home)})`);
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

/** The known-local programs' names, and git's known-local reads (a clean command is never one of them). */
export const knownLocal = (): { programs: string[]; gitReads: string[] } => ({
  programs: [...Object.keys(KNOWN), "set"],
  gitReads: [...GIT_READS],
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

/** git commands that only read a registered repo's history and tracked files (decision 1). */
const GIT_READS = new Set([
  "log",
  "show",
  "diff",
  "status",
  "branch",
  "rev-parse",
  "ls-files",
  "blame",
  "describe",
  "shortlog",
]);
/** git options that run a program or write a file: never known-local. */
const GIT_REFUSE =
  /^(-c|--config-env|--exec-path|--ext-diff|--textconv|--output|-o|--git-dir|--work-tree)(=|$)/;

/** Folders a known-local program may be named by: the system's and Homebrew's. */
const PROGRAM_DIRS = ["/bin", "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"];

/**
 * The assignment prefixes a known-local command may take: locale, time zone, terminal and colour settings,
 * which change how its output looks, never what it runs or reads. Any other name marks the call.
 */
const SAFE_ASSIGNMENTS = /^(LC_[A-Z]+|LANG|TZ|NO_COLOR|TERM|COLUMNS|LINES|FORCE_COLOR|CI)$/;

/** `set` with only shell options (`set -euo pipefail`) changes nothing a command reads. */
const SET_OPTION = /^[-+][a-zA-Z]+$|^(pipefail|errexit|nounset|xtrace)$/;

/**
 * Whether a Bash call keeps the session clean: every command in it known-local and every path it reads
 * trusted. A call with no command string, or one the parser can't resolve, is outside content.
 */
export async function bashTrust(input: unknown, places: TrustedPlaces): Promise<ReadTrust> {
  const command =
    typeof input === "object" && input !== null ? (input as { command?: unknown }).command : undefined;
  if (typeof command !== "string" || command.trim() === "") return untrusted("a Bash call with no command");
  // Owner decision 2026-12-20: a repo's own build and test commands, declared by the owner, run as declared
  // in the session's own tree. Their output is the repo's code and its dependencies at work.
  if (places.clean && places.clean.commands.length > 0) {
    const c = cleanBashCall(input, places.clean.commands);
    if (c.clean) {
      const where = cleanPlace(places.cwd, places.clean.tree) ?? cleanPaths(command, places);
      return where === undefined ? TRUSTED : untrusted(`output of \`${c.pattern}\`, run ${where}`);
    }
    if (c.why !== undefined) return untrusted(c.why);
  }
  const vars: Record<string, string> = {
    HOME: places.home,
    ...(places.tmpdir ? { TMPDIR: places.tmpdir } : {}),
  };
  const parsed = parseShell(command, vars);
  if (parsed.substitutions.length > 0) return untrusted("a command FUSHI can't resolve (a substitution)");
  let cwd = places.cwd;
  for (const cmd of parsed.commands) {
    const r = await commandTrust(cmd, { ...places, cwd });
    if (!r.ok) return r.trust;
    cwd = r.cwd;
  }
  return TRUSTED;
}

/**
 * Why a clean command's working folder isn't the session's own tree's root, or undefined, by real path: a
 * subfolder could hold its own `Makefile`, `package.json` or `./scripts/…` in place of the repo's.
 */
function cleanPlace(cwd: string, tree: string): string | undefined {
  const real = realOf(cwd);
  const root = realOf(tree);
  if (real === undefined || root === undefined) return "where FUSHI can't place it";
  if (real === root) return undefined;
  return inside(real, root)
    ? "in a subfolder of the worktree, not its root"
    : "outside the session's worktree";
}

/**
 * Why a clean command's arguments lead somewhere other than the repo's own files, or undefined: every part
 * of a word that names something on disk (./clean-commands.ts `cleanCommandPaths`), by real path, must be in
 * the tree and in no vendored or dependency folder or `.git`; a link in the tree can point anywhere.
 */
function cleanPaths(command: string, places: TrustedPlaces): string | undefined {
  const root = realOf(places.clean?.tree ?? "");
  if (root === undefined) return "where FUSHI can't place it";
  for (const p of cleanCommandPaths(command)) {
    const real = realOf(resolve(places.cwd, p));
    if (real === undefined) continue;
    if (!inside(real, root)) return "with an argument that leads outside the worktree (a link)";
    if (
      relative(root, real)
        .split(sep)
        .some((x) => VENDORED.has(x) || x === ".venv")
    )
      return "with an argument that leads into a dependency, vendored or `.git` folder";
  }
  return undefined;
}

type CommandTrust = { ok: true; cwd: string } | { ok: false; trust: ReadTrust };

const no = (why: string): CommandTrust => ({ ok: false, trust: untrusted(why) });

async function commandTrust(cmd: SimpleCommand, places: TrustedPlaces): Promise<CommandTrust> {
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
  if (prog === "git") return gitTrust(args, places);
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
    return { ok: true, cwd: places.cwd };
  }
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

async function gitTrust(args: readonly Word[], places: TrustedPlaces): Promise<CommandTrust> {
  let j = 0;
  let dir = places.cwd;
  while (j < args.length && (args[j] as Word).text.startsWith("-")) {
    const t = (args[j] as Word).text;
    if (GIT_REFUSE.test(t)) return no(`output of git ${t.slice(0, 20)}`);
    if (t === "-C") {
      const d = args[j + 1];
      if (!d) return no("a command FUSHI can't resolve (git -C)");
      dir = absolute(d.text, dir, places.home);
      j += 2;
      continue;
    }
    if (t === "--no-pager" || t === "-P" || t === "--no-optional-locks") {
      j++;
      continue;
    }
    return no(`output of git ${t.slice(0, 20)}`);
  }
  const sub = args[j]?.text;
  if (sub === undefined || !GIT_READS.has(sub)) return no(`output of git ${sub?.slice(0, 20) ?? ""}`.trim());
  for (const a of args.slice(j + 1))
    if (GIT_REFUSE.test(a.text)) return no(`output of git ${sub} ${a.text.slice(0, 20)}`);
  // `branch` with arguments may make or delete one: only a listing is a read.
  if (sub === "branch" && args.slice(j + 1).some((a) => !a.text.startsWith("-")))
    return no("output of git branch");
  const real = realOf(dir);
  const known = places.gitDirs.some((g) => {
    const rg = realOf(g);
    return rg !== undefined && real !== undefined && inside(real, rg);
  });
  if (!known) return no("output of git outside a registered repo");
  return { ok: true, cwd: places.cwd };
}
