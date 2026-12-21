// Filesystem paths as the sandbox sees them (T7). The macOS sandbox checks real paths: `/tmp` is
// `/private/tmp`, `$TMPDIR` lives under `/private/var/folders`, and any folder may be a symlink. So every
// sandbox filesystem entry and every permission-rule path is emitted twice, as configured and as its real
// path, and the guard compares a file tool's target by both forms against the same lists.
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { inside, insideFs } from "../util/paths.ts";

/** A path's real path, or `undefined` when it does not exist. */
export type RealPath = (path: string) => string | undefined;

export const fsRealPath: RealPath = (path) => {
  try {
    // Use native realpath so macOS returns the canonical on-disk spelling (catching APFS case/Unicode aliases like `.ſsh` -> `.ssh`, V2).
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};

/** macOS's top-level symlinks, applied even when the path (or the platform) has no such link. */
const ALIASES: readonly (readonly [string, string])[] = [
  ["/tmp", "/private/tmp"],
  ["/var", "/private/var"],
  ["/etc", "/private/etc"],
];

/** The real path of `path`'s nearest existing ancestor, with the rest of `path` joined on. */
export function realPathOf(path: string, real: RealPath = fsRealPath): string {
  const abs = resolve(path);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    const r = real(cur);
    if (r !== undefined) return rest.length === 0 ? r : join(r, ...rest.reverse());
    const parent = dirname(cur);
    if (parent === cur) return abs;
    rest.push(basename(cur));
    cur = parent;
  }
}

/** `path` as configured (normalised), its macOS alias, and its real path; de-duplicated, in that order. */
export function pathForms(path: string, real: RealPath = fsRealPath): string[] {
  const abs = resolve(path);
  const out = [abs];
  for (const [link, target] of ALIASES) if (inside(abs, link)) out.push(`${target}${abs.slice(link.length)}`);
  out.push(realPathOf(abs, real));
  return [...new Set(out)];
}

/** Every entry in all its forms, de-duplicated, configured forms first per entry. */
export function expandPaths(paths: readonly string[], real: RealPath = fsRealPath): string[] {
  return [...new Set(paths.flatMap((p) => pathForms(p, real)))];
}

/** The sandbox's filesystem lists, already expanded; the guard checks file tools against the same. */
export interface SandboxFilesystem {
  allowWrite: string[];
  denyWrite: string[];
  denyRead: string[];
  /**
   * Folders re-opened for reading inside a wider `denyRead` (a restricted coding session's own places,
   * safeguards §2.3). The more specific entry wins: a `denyRead` entry inside one of these still denies.
   */
  allowRead?: string[];
}

/**
 * Permission rules generated from the sandbox lists, so `Edit`/`Write`/`NotebookEdit` and `Read` are denied
 * exactly where a Bash command is: each path as itself (a file) and with `/**` (a folder), absolute (`//`).
 * A `denyRead` entry that an `allowRead` entry re-opens part of is left out: a deny rule can't carry
 * exceptions, so the guard's file scope (`fileScopeViolation`) is the check for it.
 */
export function fileToolRules(
  fs: Pick<SandboxFilesystem, "denyWrite" | "denyRead" | "allowRead">,
  /**
   * Read denies the guard's file scope checks alone, because a session may read a place inside them a
   * deny rule can't carry as an exception (FUSHI's Claude config folder: the session's own tool results).
   */
  guardOnly: readonly string[] = [],
): string[] {
  const rules = (tool: string, paths: readonly string[]) =>
    paths.flatMap((p) => [`${tool}(/${p})`, `${tool}(/${p === "/" ? "" : p}/**)`]);
  const reopened = (d: string) =>
    // Allow exceptions: exact match only so case-sensitive volumes are never over-allowed (V6).
    (fs.allowRead ?? []).some((a) => inside(a, d)) || guardOnly.some((g) => inside(d, g));
  return [
    ...new Set([
      ...rules("Edit", fs.denyWrite),
      ...rules(
        "Read",
        fs.denyRead.filter((d) => !reopened(d)),
      ),
    ]),
  ];
}

/**
 * Whether reading `path` (as given and as its real path) is denied by the lists: the most specific entry
 * that holds it decides, `denyRead` or `allowRead`, as the sandbox does (a tie goes to `allowRead`).
 * `denyRead` folds case on macOS (fail-closed); `allowRead` matches exact paths (V6).
 */
export function readDenied(
  fs: Pick<SandboxFilesystem, "denyRead" | "allowRead">,
  forms: readonly string[],
): boolean {
  const longest = (list: readonly string[], fold: boolean) =>
    Math.max(
      -1,
      ...list.filter((d) => forms.some((p) => (fold ? insideFs(p, d) : inside(p, d)))).map((d) => d.length),
    );
  const deny = longest(fs.denyRead, true);
  return deny >= 0 && deny > longest(fs.allowRead ?? [], false);
}

/** Which file tools write, and the input field naming their target. */
const WRITE_TOOLS: Readonly<Record<string, string>> = {
  Write: "file_path",
  Edit: "file_path",
  NotebookEdit: "notebook_path",
};

export interface FileScope extends SandboxFilesystem {
  /** The session's working folder: a relative path resolves against it. */
  cwd: string;
  realpath?: RealPath;
}

/**
 * Why a file tool's call falls outside the sandbox lists, or `undefined` when it doesn't: a write outside
 * `allowWrite` (by its real path, as the sandbox checks) or inside `denyWrite`, a read inside `denyRead`
 * (either form).
 */
export function fileScopeViolation(
  scope: FileScope,
  tool: string,
  input: Record<string, unknown>,
): string | undefined {
  const writeKey = WRITE_TOOLS[tool];
  if (tool === "Grep" || tool === "Glob") {
    // A search inside a read-denied folder, or over a folder that holds one (T14: the packs' knowledge
    // folders, the secrets): refused, so the search can't reach what Read can't. Without `path`: the cwd.
    const p = typeof input.path === "string" && input.path !== "" ? input.path : scope.cwd;
    const abs = resolve(scope.cwd, p);
    const real = realPathOf(abs, scope.realpath);
    const blocked =
      readDenied(scope, [abs, real]) ||
      scope.denyRead.some((d) => (insideFs(d, abs) || insideFs(d, real)) && readDenied(scope, [d]));
    return blocked ? "This path can't be read in this session." : undefined;
  }
  const key = writeKey ?? (tool === "Read" ? "file_path" : undefined);
  if (key === undefined) return undefined;
  const p = input[key];
  if (typeof p !== "string" || p === "") return undefined;
  const abs = resolve(scope.cwd, p);
  const real = realPathOf(abs, scope.realpath);
  const hits = (list: readonly string[]) => list.some((d) => insideFs(abs, d) || insideFs(real, d));
  if (writeKey === undefined)
    return readDenied(scope, [abs, real]) ? "This path can't be read in this session." : undefined;
  if (hits(scope.denyWrite)) return "This path is read-only in this session.";
  // Allow-list: exact match only (native realpath already canonicalizes existing paths on APFS, V6).
  if (!scope.allowWrite.some((d) => inside(real, d)))
    return "This path is outside the folders this session may write (the same ones its Bash commands may).";
  return undefined;
}
