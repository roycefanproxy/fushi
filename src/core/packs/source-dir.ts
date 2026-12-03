// Where a pack's source folder may be (config-requests walkthrough §3.1): a folder only the owner writes.
// Never the home folder itself, FUSHI's home (its worktrees, clones and scratch folders), a temp or shared
// folder, `~/Downloads` or `~/Desktop`, or a folder sessions may write (a write grant, a repo's writable
// folders or coding trees); nor a folder holding one of those. Read from the real paths.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface SourceLimits {
  /** The owner's home folder. */
  home: string;
  /** Folders a source may be neither in nor hold. */
  inside: readonly string[];
}

/** The fixed limits: FUSHI's home, the temp and shared folders, Downloads and Desktop, and `extra`. */
export function sourceLimits(home: string, fushiHome: string, extra: readonly string[] = []): SourceLimits {
  return {
    home,
    inside: [
      fushiHome,
      tmpdir(),
      "/tmp",
      "/private/tmp",
      "/var/tmp",
      "/private/var/tmp",
      "/var/folders",
      "/private/var/folders",
      "/Users/Shared",
      join(home, "Downloads"),
      join(home, "Desktop"),
      ...extra,
    ],
  };
}

/** Why `dir` (absolute) can't be a pack's source folder, or undefined. */
export function sourceDirProblem(dir: string, l: SourceLimits): string | undefined {
  const real = realOf(dir);
  if (real === "/") return "the root folder";
  if (real === realOf(l.home)) return "the home folder itself";
  for (const d of l.inside) {
    const r = realOf(d);
    if (real === r || real.startsWith(`${r}/`)) return `inside ${d}`;
    if (r.startsWith(`${real}/`)) return `holding ${d}`;
  }
  return undefined;
}

/**
 * A folder's real path (its case as stored, links resolved); for one that isn't there, its nearest existing
 * parent's real path with the rest appended (`/var/…` and `/private/var/…` compare equal on macOS).
 */
function realOf(p: string): string {
  const rest: string[] = [];
  for (let cur = resolve(p); ; ) {
    try {
      return join(realpathSync.native(cur), ...rest);
    } catch {}
    const up = dirname(cur);
    if (up === cur) return resolve(p);
    rest.unshift(basename(cur));
    cur = up;
  }
}
