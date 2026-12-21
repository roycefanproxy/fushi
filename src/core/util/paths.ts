// Path checks and forms used in more than one place (no file system access).
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** `path` with the home folder shown as `~`. */
export function tilde(path: string, home: string = homedir()): string {
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Whether deny/refusal path checks fold case: macOS's default filesystem and Seatbelt match case-insensitively. */
export const CASE_INSENSITIVE_FS = process.platform === "darwin";

/**
 * Default-ignorable Unicode format characters ignored by APFS case-insensitive name matching (soft hyphen,
 * zero-width spaces/joiners, bidi controls, BOM).
 */
const APFS_IGNORABLE = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

/**
 * Case- and Unicode-compatibility-fold a path (`NFKC` + lowercase, plus stripping APFS-ignorable format chars)
 * for DENY / REFUSAL checks on macOS (fail-closed, V2, V6, W1). Covers `ſ`→`s`, `K`→`k`, ligatures like
 * `ﬁ`→`fi` (`.conﬁg`→`.config`, `Makeﬁle`→`makefile`), and full-width letters.
 * NEVER use for allow-lists: folding an allow-list over-allows on case-sensitive volumes; use exact `inside`
 * paired with `realpathSync.native` instead.
 */
export function foldPath(path: string, caseInsensitive = CASE_INSENSITIVE_FS): string {
  if (!caseInsensitive) return path;
  return path.replace(APFS_IGNORABLE, "").normalize("NFKC").toLowerCase();
}

/** `path` is `dir` or inside it (both as given: nothing is resolved). */
export function inside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

/** `path` is `dir` or inside it, folding both sides for DENY / REFUSAL checks when `caseInsensitive` is true. */
export function insideFs(path: string, dir: string, caseInsensitive = CASE_INSENSITIVE_FS): boolean {
  return inside(foldPath(path, caseInsensitive), foldPath(dir, caseInsensitive));
}

/** `a` and `b` name the same path, folding both sides for DENY / REFUSAL checks when `caseInsensitive` is true. */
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
