// The git paths that no sandbox FUSHI starts may let a process write, in one place so the sandboxes can't
// drift apart: a tree's list (`gitWriteDenies`) for a coding session's sandbox (src/core/sessions/profiles.ts
// `gitDenies`) and a setup step's Seatbelt profile (src/core/workspace/setup.ts `setupProfile`), and every
// `.git` under a manifest tool's write scope (`gitFoldersUnder`, src/core/manifests/sandbox.ts). What is
// written there runs later outside any sandbox: git reads the config (`core.fsmonitor`, filters, aliases),
// runs the hooks, and follows the files that point it at another repository or add config to it
// (gitrepository-layout(5)). Each path is denied whether it exists or not. Seatbelt denies a missing path;
// the runtime's Linux sandbox (bubblewrap) can only cover a path that exists, and there fushid's own git
// still refuses a tree with a redirect file (src/core/workspace/worktrees.ts `pinTree`).
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { GIT_REDIRECTS } from "./git-safe.ts";

/** Where a tree's git lives, as a coding session's place names it. */
export interface TreeGitPlace {
  /** Where the tree's config, hooks and objects live: `<tree>/.git`, or a worktree's common `.git`. */
  gitDir: string;
  /**
   * `clone`: the tree has its own `.git` folder. `checkout`: its `.git` is a file naming
   * `<gitDir>/worktrees/<name>` (a git worktree).
   */
  layout?: "clone" | "checkout";
  /** The tree itself. */
  worktree?: string;
  /** A worktree's own admin folder (`<gitDir>/worktrees/<name>`, from its `.git` file). */
  ownAdmin?: string | undefined;
  /** The other worktrees' admin folders (`<gitDir>/worktrees/<other>`): denied whole. */
  otherAdmins?: readonly string[];
}

/** One denied path: a file (or a path that must stay missing), or a folder with everything in it. */
export interface GitWriteDeny {
  path: string;
  folder: boolean;
}

/**
 * The git paths of a tree no sandbox may write: the config (filters, hooks, the remote), `hooks/`, `info/`,
 * `modules/` (each submodule's git folder with its own config, hooks, info and redirect files, and nested
 * submodules' in its own `modules/`; denied whole, since FUSHI runs no submodule command, in fushid or a
 * session), the files that point git at another repository or add config to it (GIT_REDIRECTS: `commondir`,
 * `gitdir`, `config.worktree`), in the git folder and, for a worktree, in its own admin folder; a worktree's
 * `.git` file and the other worktrees' admin folders; and for a tree with its own `.git` the alternates (they
 * name FUSHI's clone), so the git that runs in the tree later runs nothing a sandboxed process wrote.
 */
export function gitWriteDenies(g: TreeGitPlace): GitWriteDeny[] {
  const file = (path: string): GitWriteDeny => ({ path, folder: false });
  const folder = (path: string): GitWriteDeny => ({ path, folder: true });
  const redirects = (dir: string) => GIT_REDIRECTS.map((f) => file(`${dir}/${f}`));
  return [
    file(`${g.gitDir}/config`),
    folder(`${g.gitDir}/hooks`),
    folder(`${g.gitDir}/info`),
    folder(`${g.gitDir}/modules`),
    ...redirects(g.gitDir),
    ...(g.layout === "clone" ? [file(`${g.gitDir}/objects/info/alternates`)] : []),
    ...(g.layout === "checkout" && g.ownAdmin ? redirects(g.ownAdmin) : []),
    ...(g.layout === "checkout" && g.worktree ? [file(`${g.worktree}/.git`)] : []),
    ...(g.otherAdmins ?? []).map(folder),
  ];
}

/** A worktree's own admin folder, from the `gitdir:` line of its `.git` file. */
export function ownWorktreeAdmin(worktree: string): string | undefined {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(worktree, ".git"), "utf8"));
    if (m?.[1]) return resolve(worktree, m[1].trim());
  } catch {}
  return undefined;
}

/**
 * The repo's other worktrees' admin folders (`<.git>/worktrees/<name>`), write-denied to a coding session
 * (T12 G4); its own (the one its worktree's `.git` file points to) stays writable.
 */
export function otherWorktreeAdmins(gitDir: string, worktree: string): string[] {
  const root = join(gitDir, "worktrees");
  const own = ownWorktreeAdmin(worktree);
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root)
      .map((n) => join(root, n))
      .filter((p) => own === undefined || p !== own);
  } catch {
    return [];
  }
}

/**
 * A tree's git place as its `.git` shows it on disk: a `.git` file names a worktree's admin folder, whose
 * `commondir` names the git folder (a `.git` file with no `commondir` names the git folder itself); a `.git`
 * folder, or none yet, is the tree's own.
 */
export function treeGitPlace(tree: string): TreeGitPlace {
  const dotGit = join(tree, ".git");
  let isFile = false;
  try {
    isFile = lstatSync(dotGit).isFile();
  } catch {}
  const admin = isFile ? ownWorktreeAdmin(tree) : undefined;
  if (admin === undefined) return { gitDir: dotGit, layout: "clone", worktree: tree };
  let common: string | undefined;
  try {
    common = resolve(admin, readFileSync(join(admin, "commondir"), "utf8").trim());
  } catch {}
  const gitDir = common ?? admin;
  return {
    gitDir,
    layout: "checkout",
    worktree: tree,
    ...(common !== undefined ? { ownAdmin: admin, otherAdmins: otherWorktreeAdmins(gitDir, tree) } : {}),
  };
}

/**
 * The folders inside `top` on the way to each path, below `top` itself: a Seatbelt profile denies writing
 * them as well (`literal`, so what is in them stays writable), because Seatbelt checks the path a write
 * names and a rename of a folder on the way would carry a denied path out from under its rule.
 */
export function waysDown(paths: readonly string[], top: string): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    if (!p.startsWith(`${top}/`)) continue;
    for (let d = dirname(p); d !== top && d.startsWith(`${top}/`); d = dirname(d)) out.add(d);
  }
  return [...out].sort();
}

/** Escapes a path for a regular expression in a profile. */
export const reEscape = (p: string): string => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A Seatbelt regex for every `.git` and every `<name>.git` (a bare repository), folder or file, at any depth
 * under `dir`, and everything in it, whether it exists yet or not: a write scope that holds a repository
 * writes none of its git setup (a bare one's `config`, `hooks/`, `info/`, alternates, `HEAD`, `packed-refs`
 * and `refs/` sit right inside it). A plain file named `<name>.git` is refused too.
 */
export const gitFoldersUnder = (dir: string): string => `^${reEscape(dir)}/(.*/)?[^/]*\\.git(/|$)`;
