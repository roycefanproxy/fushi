// Where sessions may write (owner decision 2026-11-18, walkthrough write-scope.md): the places no session
// writes whatever the grants, the folder a write grant card offers, the grants FUSHI refuses to offer, and
// the `.git` folders inside a granted folder, which the sandbox denies.
//
// An owner DM session reads outside content (web pages, docs, alerts, forwarded messages), so its default
// write scope is its own places only (src/core/sessions/profiles.ts); a write elsewhere asks the owner for a
// folder grant (src/core/grants). The places below are where something written now runs later as the owner
// (a LaunchAgent, a shell start-up file, an SSH or git setting, a git hook, Claude Code's own settings and
// hooks, a program on the owner's PATH): never writable from a session, for any profile, and never granted.
import { type Dirent, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { CASE_INSENSITIVE_FS, foldPath, inside, insideFs, sameFsPath } from "../util/paths.ts";

/** Shell start-up and login files under the home folder: each runs when the owner opens a shell. */
export const SHELL_STARTUP = [
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".zlogout",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".profile",
] as const;

/**
 * Apps' preferences, under the home. Never writable for a session; for a manifest call only the `.plist` files
 * in it and in `ByHost/` (src/core/manifests/run.ts `homeWriteDeny`): a CLI keeps its own folder there
 * (`conf` and `env-paths` on macOS), written on every run by some, while cfprefsd's domains, which apps read
 * as they start, are those files.
 */
export const PREFERENCES = "Library/Preferences";

/**
 * The never-writable places under `home`, each with why: what is written there runs later as the owner.
 * The sandbox denies them for every session (deny wins over a grant's allow) and no grant covers them.
 */
export function neverWritable(home: string): Array<{ path: string; why: string }> {
  const h = (p: string) => join(home, p);
  return [
    { path: h("Library/LaunchAgents"), why: "a LaunchAgent (launchd starts it as you)" },
    ...SHELL_STARTUP.map((f) => ({ path: h(f), why: "a shell start-up file (it runs in every new shell)" })),
    { path: h(".config/fish"), why: "the fish shell's start-up files" },
    { path: h(".ssh"), why: "SSH keys and settings (ssh runs its `rc` and `config` commands as you)" },
    { path: h(".gitconfig"), why: "your global git settings (hooks, aliases and filters run as you)" },
    { path: h(".config/git"), why: "your global git settings (hooks, aliases and filters run as you)" },
    // Claude Code's own settings: hooks and MCP servers are commands it runs as you; skills and CLAUDE.md
    // instruct every session you start. (FUSHI's own Claude config folder is on the floor already.)
    { path: h(".claude"), why: "your Claude Code settings, hooks, skills and memory" },
    { path: h(".claude.json"), why: "your Claude Code settings (its MCP servers are commands it runs)" },
    // FUSHI installs its `fushi` command here, so this folder is on the owner's PATH: a program written
    // there runs the next time its name is typed.
    { path: h(".local/bin"), why: "a folder on your PATH (a program there runs when its name is typed)" },
    // Safeguards §3 (2026-11-19): the list grows.
    ...COMMAND_CONFIGS.map(([p, what]) => ({
      path: h(p),
      why: `${what} (it names commands that run as you)`,
    })),
    ...SHELL_EDITOR.map(([p, what]) => ({ path: h(p), why: `${what} (it runs when you use it)` })),
    ...PATH_FOLDERS.map((p) => ({
      path: h(p),
      why: "a folder on your PATH (a program there runs when its name is typed)",
    })),
  ];
}

/**
 * Files that name a command to run (safeguards §3): cloud and cluster CLI configs (`credential_process`,
 * `exec` plugins), container credential helpers, package manager rc files (scripts, hooks, registries and
 * their auth), CLI auth configs and aliases.
 */
export const COMMAND_CONFIGS: ReadonlyArray<readonly [string, string]> = [
  [".aws", "the AWS CLI's config"],
  [".kube", "kubectl's config"],
  [".config/gcloud", "the gcloud CLI's config"],
  [".azure", "the Azure CLI's config"],
  [".docker", "Docker's config and credential helpers"],
  [".config/containers", "the container tools' config and credential helpers"],
  [".npmrc", "npm's config"],
  [".yarnrc", "yarn's config"],
  [".yarnrc.yml", "yarn's config"],
  [".bunfig.toml", "bun's config"],
  [".config/pnpm", "pnpm's config"],
  // Inside PREFERENCES, where a manifest call is denied only the plists: pnpm's rc names commands too.
  ["Library/Preferences/pnpm", "pnpm's config"],
  [".pypirc", "the Python package index config"],
  [".pip", "pip's config"],
  [".config/pip", "pip's config"],
  [".condarc", "conda's config"],
  [".gemrc", "RubyGems' config"],
  [".cargo/config.toml", "cargo's config"],
  [".cargo/config", "cargo's config"],
  [".config/gh", "the GitHub CLI's config and aliases"],
  [".netrc", "credentials for every tool that reads .netrc"],
  [".git-credentials", "git's stored credentials"],
  [".terraformrc", "Terraform's config and credential helpers"],
  [".config/direnv", "direnv's config"],
  [".direnvrc", "direnv's config"],
];

/** Shell and editor configs (safeguards §3): shell frameworks, vim and neovim, tmux, the editor, macOS Services. */
export const SHELL_EDITOR: ReadonlyArray<readonly [string, string]> = [
  [".oh-my-zsh", "a shell framework folder"],
  [".zprezto", "a shell framework folder"],
  [".zim", "a shell framework folder"],
  [".zsh", "a shell framework folder"],
  [".config/zsh", "zsh's config folder"],
  [".bash_it", "a shell framework folder"],
  [".inputrc", "readline's config"],
  [".config/starship.toml", "the prompt's config"],
  [".vimrc", "vim's config"],
  [".gvimrc", "vim's config"],
  [".exrc", "vi's config"],
  [".vim", "vim's config folder"],
  [".config/nvim", "neovim's config"],
  [".tmux.conf", "tmux's config"],
  [".config/tmux", "tmux's config"],
  [".vscode", "the editor's extensions"],
  ["Library/Application Support/Code/User", "the editor's user settings and tasks"],
  ["Library/Application Support/Cursor/User", "the editor's user settings and tasks"],
  ["Library/Services", "macOS Services (they run from any app's menu)"],
  // 2026-12-05, from the review of the runner's sandbox: what an app runs or reads as it starts.
  [PREFERENCES, "apps' preferences (an app reads them as it starts: a Terminal profile's start command)"],
  [
    "Library/Application Scripts",
    "scripts apps run for you (a Unix or AppleScript task runs outside any sandbox)",
  ],
  ["Library/Application Support/iTerm2/Scripts", "iTerm2's scripts (they run when it starts)"],
];

/** Folders on the PATH (safeguards §3), besides `~/.local/bin`. */
export const PATH_FOLDERS: readonly string[] = ["bin", "go/bin", ".cargo/bin"];

/**
 * Names that count as `outside-run` in a granted folder (safeguards §3): what is written there runs later
 * outside the sandbox, when the owner opens the folder, runs a build or a test, or starts Claude Code in it.
 * A write to one is held for the owner's card with the exact command or content, even inside a grant.
 * Folders match as any path segment; `.vscode/tasks.json` and `.github/workflows/` by their path.
 */
const OUTSIDE_RUN_FOLDERS: ReadonlyArray<readonly [string, string]> = [
  [".claude", "Claude Code's project settings, hooks and skills"],
  [".husky", "git hooks (husky)"],
  [".githooks", "git hooks"],
];
const OUTSIDE_RUN_FILES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\.mcp\.json$/, "Claude Code's MCP servers (commands it runs)"],
  [/^(CLAUDE|AGENTS)\.md$/, "instructions every Claude Code session there follows"],
  [/^\.envrc$/, "direnv's file (it runs when you enter the folder)"],
  [/^\.pre-commit-config\.yaml$/, "pre-commit hooks"],
  [/^conftest\.py$/, "pytest's conftest (it runs with the tests)"],
  [/^setup\.py$/, "a Python build script"],
  [/^build\.rs$/, "a Rust build script"],
  [/^(GNUmakefile|[Mm]akefile|.+\.mk)$/, "a Makefile"],
  [/^package\.json$/, "package.json (its scripts run on install, build and test)"],
];

/**
 * Why writing `path` inside the granted folder `folder` runs something outside the sandbox later, or
 * undefined (safeguards §3, `outside-run`).
 */
export function outsideRunWhy(
  path: string,
  folder: string,
  caseInsensitive = CASE_INSENSITIVE_FS,
): string | undefined {
  const abs = resolve(path);
  const f = resolve(folder);
  const af = foldPath(abs, caseInsensitive);
  const ff = foldPath(f, caseInsensitive);
  if (!inside(af, ff) || af === ff) return undefined;
  const rel = af.slice(ff.length + (ff.endsWith(sep) ? 0 : 1)).split(sep);
  for (const [name, what] of OUTSIDE_RUN_FOLDERS) {
    const folded = foldPath(name, caseInsensitive);
    if (rel.slice(0, -1).includes(folded) || rel.at(-1) === folded) return what;
  }
  const joined = rel.join("/");
  if (/(^|\/)\.vscode\/tasks\.json$/.test(joined)) return "the editor's tasks";
  if (/(^|\/)\.github\/workflows(\/|$)/.test(joined)) return "CI workflows";
  const base = foldPath(basename(abs), caseInsensitive);
  for (const [re, what] of OUTSIDE_RUN_FILES) {
    const m = caseInsensitive && !re.flags.includes("i") ? new RegExp(re.source, `${re.flags}i`) : re;
    if (m.test(base)) return what;
  }
  return undefined;
}

/** Why `p` is never writable from a session, or undefined. `gitFolders`: any `.git` folder counts too. */
export function neverWritableWhy(
  p: string,
  home: string,
  gitFolders: boolean,
  caseInsensitive = CASE_INSENSITIVE_FS,
): string | undefined {
  const abs = resolve(p);
  for (const n of neverWritable(home)) if (insideFs(abs, n.path, caseInsensitive)) return n.why;
  if (gitFolders && abs.split(sep).some((s) => sameFsPath(s, ".git", caseInsensitive)))
    return "a git folder (its hooks and config run as you on the next git command)";
  return undefined;
}

/**
 * The folder a grant card offers for a write to `target`: the target itself when it is a folder already
 * or the call makes it one (`mkdir`), else the folder it is written in.
 */
export function grantFolderFor(target: string, verb: string, isDir = folderExists): string {
  const abs = resolve(target);
  return verb === "create folder" || isDir(abs) ? abs : dirname(abs);
}

function folderExists(p: string): boolean {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

const NON_ASCII = /[^\x20-\x7e]/;

/**
 * Whether `abs` has any non-ASCII character outside the owner's `home` prefix itself (V2: APFS Unicode case
 * folding treats names like `.ſsh` or `LaunchAgentſ` as `.ssh` / `LaunchAgents`).
 */
function hasNonAsciiRelative(abs: string, home: string): boolean {
  if (!NON_ASCII.test(abs)) return false;
  return inside(abs, home) ? NON_ASCII.test(abs.slice(home.length)) : true;
}

/**
 * Why FUSHI won't offer a grant on `folder`, or undefined: it must be inside the home folder and not the
 * home folder itself, pure ASCII below the home (V2), not FUSHI's own runtime home, and neither inside nor
 * around a never-writable place. A `.git` folder inside it is fine (the sandbox denies it); one around it is not.
 */
export function grantRefusal(
  folder: string,
  home: string,
  fushiHome: string,
  caseInsensitive = CASE_INSENSITIVE_FS,
): string | undefined {
  const f = resolve(folder);
  const h = resolve(home);
  const fh = resolve(fushiHome);
  // Allow boundary: require exact prefix match against `home` so a case-sensitive volume isn't over-allowed (V6).
  if (!inside(f, h)) return "it is outside your home folder";
  if (sameFsPath(f, h, caseInsensitive)) return "it is your whole home folder";
  if (hasNonAsciiRelative(f, h))
    return "it contains non-ASCII characters (filesystem Unicode folding could alias a protected folder; rename the folder or use an ASCII path)";
  if (insideFs(f, fh, caseInsensitive) || insideFs(fh, f, caseInsensitive))
    return "it holds FUSHI's own files";
  const why = neverWritableWhy(f, h, true, caseInsensitive);
  if (why) return `it is ${why}`;
  for (const n of neverWritable(h))
    if (insideFs(n.path, f, caseInsensitive)) return `it holds ${n.path}, ${n.why}`;
  return undefined;
}

/**
 * Why a tool's declared `writable` folder is refused (src/core/manifests/run.ts `writeScope`), or undefined:
 * as a grant (`grantRefusal`), but under apps' preferences one thing may be declared: a direct child folder
 * whose name ends in `-nodejs` (any case), a CLI's own (`conf` and `env-paths` keep one there on macOS).
 * Anything else there is refused: the folder itself, a plist (existing or not, any case: an app reads it as
 * it starts, a Terminal profile's start command among them), a file, a deeper path, any other name.
 */
export function toolFolderRefusal(
  folder: string,
  home: string,
  fushiHome: string,
  caseInsensitive = CASE_INSENSITIVE_FS,
): string | undefined {
  const f = resolve(folder);
  const h = resolve(home);
  const fh = resolve(fushiHome);
  // Allow boundary: require exact prefix match against `home` (V6).
  if (!inside(f, h)) return "it is outside your home folder";
  if (sameFsPath(f, h, caseInsensitive)) return "it is your whole home folder";
  if (hasNonAsciiRelative(f, h))
    return "it contains non-ASCII characters (filesystem Unicode folding could alias a protected folder; rename the folder or use an ASCII path)";
  if (insideFs(f, fh, caseInsensitive) || insideFs(fh, f, caseInsensitive))
    return "it holds FUSHI's own files";
  const prefs = join(h, PREFERENCES);
  const places = neverWritable(h);
  const prefsWhy = places.find((n) => n.path === prefs)?.why ?? "apps' preferences";
  const list = places.filter((n) => n.path !== prefs);
  if (insideFs(f, prefs, caseInsensitive)) {
    // Fold for the refusal check, but require exact `Library/Preferences` casing for the `-nodejs` allow exception (V6).
    const rest = inside(f, prefs) && f !== prefs ? f.slice(prefs.length + (prefs.endsWith(sep) ? 0 : 1)) : "";
    const cli = rest !== "" && !rest.includes(sep) && /-nodejs$/i.test(rest) && !isFile(f);
    if (!cli) return `it is ${prefsWhy}; only a CLI's own \`<name>-nodejs\` folder there may be declared`;
  }
  for (const n of list) if (insideFs(f, n.path, caseInsensitive)) return `it is ${n.why}`;
  if (f.split(sep).some((s) => sameFsPath(s, ".git", caseInsensitive)))
    return "it is a git folder (its hooks and config run as you on the next git command)";
  for (const n of list) if (insideFs(n.path, f, caseInsensitive)) return `it holds ${n.path}, ${n.why}`;
  if (insideFs(prefs, f, caseInsensitive)) return `it holds ${prefs}, ${prefsWhy}`;
  return undefined;
}

/** Whether `p` is there and isn't a folder (a link counts by itself: the caller refuses links). */
function isFile(p: string): boolean {
  try {
    return !lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** How deep, and how many folders, the `.git` scan of a granted folder reads. */
const GIT_SCAN = { depth: 4, folders: 2_000 } as const;
const SKIP = new Set(["node_modules", ".git"]);

/**
 * The `.git` folders and files inside `folder`, found by a bounded walk (no symlinks followed), so the
 * sandbox can deny them while the folder is granted. A repo made later in the folder is not listed until
 * the session's next process; the guard refuses a write naming a `.git` path in any case.
 */
export function gitDirsUnder(folder: string, caseInsensitive = CASE_INSENSITIVE_FS): string[] {
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > GIT_SCAN.depth || seen >= GIT_SCAN.folders) return;
    seen++;
    let names: Dirent[] = [];
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      const p = join(dir, d.name);
      const name = foldPath(d.name, caseInsensitive);
      if (name === ".git") out.push(p);
      if (d.isDirectory() && !SKIP.has(name)) walk(p, depth + 1);
    }
  };
  out.push(join(folder, ".git"));
  walk(folder, 0);
  return [...new Set(out)];
}

/** `realpathSync.native` on `p` (returns canonical on-disk spelling on APFS), walking up to the nearest existing ancestor. */
export function realishPath(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...tail);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Why `path` is a folder programs run from by name: one on the PATH the command gets or on the owner's
 * shell PATH, by name or real path, or one holding such a folder. `/`, the home and the folders above it on
 * a PATH are passed over (they'd hold every folder). Shared between the manifest runner (`writeScope`) and
 * observed-path validation (`validObservedPath`) so they never disagree (N2).
 */
export function pathFolderRefusal(
  path: string,
  home: string,
  pathDirs: readonly (string | undefined)[],
  caseInsensitive = CASE_INSENSITIVE_FS,
): string | undefined {
  const tops = [home, realishPath(home)];
  const raw = pathDirs.filter((p): p is string => p !== undefined).join(":");
  for (const entry of raw.split(":")) {
    if (!entry.startsWith("/")) continue;
    for (const f of new Set([resolve(entry), realishPath(resolve(entry))])) {
      if (f === "/" || tops.some((t) => insideFs(t, f, caseInsensitive))) continue;
      if (insideFs(path, f, caseInsensitive))
        return "it is a folder on a PATH (a program there runs when its name is typed)";
      if (insideFs(f, path, caseInsensitive)) return `it holds ${f}, a folder on a PATH`;
    }
  }
  return undefined;
}
