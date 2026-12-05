// The programs fushid runs itself, outside any sandbox, by name (git, tar, the owner's shell, npm and pnpm
// for an approved install): each resolved to an absolute path once, on the PATH it runs with, and that path
// spawned every time after, rather than the name looked up on the PATH at each run. A program written later
// into a folder earlier on the PATH (`/opt/homebrew/bin/git` before `/usr/bin/git`) is then not the one that
// runs. The runner's sandbox denies tools writes to those folders as well (src/core/manifests/run.ts
// `programFolders`); this holds should one get through.
import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/**
 * The first executable file named `name` in an absolute folder of `path`, as named there (not its real path:
 * a Homebrew link outlives an upgrade, the Cellar folder it leads to doesn't), or undefined.
 */
export function onPath(name: string, path: string | undefined): string | undefined {
  for (const dir of (path ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const p = join(dir, name);
    try {
      const st = statSync(p);
      if (st.isFile() && (st.mode & 0o111) !== 0) return p;
    } catch {}
  }
  return undefined;
}

const resolved = new Map<string, string>();

/**
 * `name` resolved on `path` (fushid's own PATH by default) the first time it is found, then that same path
 * every time after, for that `path`. A program not found is looked for again next time (one installed later
 * is found then). A name with a `/` is itself.
 */
export function resolvedProgram(
  name: string,
  path: string | undefined = process.env.PATH,
): string | undefined {
  if (name.includes("/")) return name;
  const key = `${name}\0${path ?? ""}`;
  const known = resolved.get(key);
  if (known !== undefined) return known;
  const found = onPath(name, path);
  if (found !== undefined) resolved.set(key, found);
  return found;
}

/** What fushid spawns for `name`: `resolvedProgram`, or the name itself when none is found (the spawn fails). */
export const program = (name: string, path: string | undefined = process.env.PATH): string =>
  resolvedProgram(name, path) ?? name;
