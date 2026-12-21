// Path checks and forms used in more than one place (no file system access).
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** `path` with the home folder shown as `~`. */
export function tilde(path: string, home: string = homedir()): string {
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Whether folder-name comparisons fold case: macOS's default filesystem and Seatbelt match case-insensitively. */
export const CASE_INSENSITIVE_FS = process.platform === "darwin";

/** Case-fold a path when the filesystem matches names case-insensitively (macOS). */
export function foldPath(path: string, caseInsensitive = CASE_INSENSITIVE_FS): string {
  return caseInsensitive ? path.toLowerCase() : path;
}

/** `path` is `dir` or inside it (both as given: nothing is resolved). */
export function inside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

/** `path` is `dir` or inside it, case-folding both sides when `caseInsensitive` is true (macOS by default). */
export function insideFs(path: string, dir: string, caseInsensitive = CASE_INSENSITIVE_FS): boolean {
  return inside(foldPath(path, caseInsensitive), foldPath(dir, caseInsensitive));
}

/** `a` and `b` name the same path, case-folding both sides when `caseInsensitive` is true (macOS by default). */
export function sameFsPath(a: string, b: string, caseInsensitive = CASE_INSENSITIVE_FS): boolean {
  return foldPath(a, caseInsensitive) === foldPath(b, caseInsensitive);
}

/** `path` is one of `roots` (resolved) or inside one. */
export function insideAny(path: string, roots: readonly string[]): boolean {
  return roots.some((r) => {
    const rel = relative(resolve(r), path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}
