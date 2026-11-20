// macOS's developer tools without the `/usr/bin` shims (safeguards §2.3). `/usr/bin/git`, `make`, `clang`
// and `python3` are xcrun shims: each run reads xcrun's cache in the user temp folder (`<T>/xcrun_db`). A
// restricted coding session can't read that folder (it holds other apps' temp files), so a shim prints
// "couldn't create cache file" and takes about two seconds a call (the `[mac]` probe of 2026-11-19). The
// session's PATH gets the real tool folders just before `/usr/bin` instead, so a shim never runs and a tool
// earlier on the PATH (Homebrew's git) still wins. The developer folder is found the way xcode-select finds
// it: `DEVELOPER_DIR`, the selection links, then the default Xcode and the Command Line Tools. No child
// process: it reads the file system only.
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";

/** The file system reads, for tests. */
export interface DevToolsFs {
  exists(path: string): boolean;
  /** A link's target (or a folder's real path), or undefined. */
  realpath(path: string): string | undefined;
}

const realFs: DevToolsFs = {
  exists: existsSync,
  realpath: (p) => {
    try {
      return realpathSync(p);
    } catch {
      return undefined;
    }
  },
};

/** Where xcode-select keeps its selection, newest first. */
const SELECTION_LINKS = ["/var/select/developer_dir", "/var/db/xcode_select_link"];
const DEFAULT_DIRS = ["/Applications/Xcode.app/Contents/Developer", "/Library/Developer/CommandLineTools"];

/**
 * The folders holding the real developer tools, in PATH order: the developer folder's `usr/bin`, then (for
 * Xcode) its default toolchain's `usr/bin`. Only folders that hold `git` or `clang`; none off macOS or
 * without the tools.
 */
export function developerToolDirs(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fs: DevToolsFs = realFs,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== "darwin") return [];
  const chosen = env.DEVELOPER_DIR
    ? fs.realpath(env.DEVELOPER_DIR)
    : (SELECTION_LINKS.map((l) => fs.realpath(l)).find((d) => d !== undefined) ??
      DEFAULT_DIRS.find((d) => fs.exists(join(d, "usr", "bin"))));
  if (chosen === undefined) return [];
  const dirs = [
    join(chosen, "usr", "bin"),
    join(chosen, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin"),
  ];
  return dirs.filter((d) => fs.exists(join(d, "git")) || fs.exists(join(d, "clang")));
}

/** `path` with `dirs` just before its `/usr/bin` entry (none added when it has none, or has them already). */
export function withDeveloperTools(path: string, dirs: readonly string[]): string {
  const parts = path.split(":");
  const at = parts.indexOf("/usr/bin");
  const add = dirs.filter((d) => !parts.includes(d));
  if (at < 0 || add.length === 0) return path;
  return [...parts.slice(0, at), ...add, ...parts.slice(at)].join(":");
}
