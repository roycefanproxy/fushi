// Path checks and forms used in more than one place (no file system access).
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** `path` with the home folder shown as `~`. */
export function tilde(path: string, home: string = homedir()): string {
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** `path` is `dir` or inside it (both as given: nothing is resolved). */
export function inside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

/** `path` is one of `roots` (resolved) or inside one. */
export function insideAny(path: string, roots: readonly string[]): boolean {
  return roots.some((r) => {
    const rel = relative(resolve(r), path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}
