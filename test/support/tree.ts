// The repo's own files, as git lists them, for the guards that scan the public tree (public-vocab,
// public-hosts).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnProcess } from "../../src/core/process/spawn.ts";

/**
 * Every tracked or untracked-but-not-ignored file under `root` (git's own list), each once, with its text, or
 * `undefined` for a binary file (a NUL in its first 8 KiB). A file listed but gone or unreadable is left out.
 */
export async function treeFiles(root: string): Promise<Array<{ path: string; text: string | undefined }>> {
  const r = await spawnProcess(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    env: { kind: "allowlist" },
    secrets: new Map(),
    cwd: root,
    timeoutMs: 30_000,
    capture: { bytes: 64 * 1024 * 1024 },
  });
  if (r.exitCode !== 0) throw new Error(`git ls-files failed: ${r.stderr.text}`);
  const out: Array<{ path: string; text: string | undefined }> = [];
  for (const path of new Set(r.stdout.text.split("\0").filter((p) => p !== ""))) {
    const full = join(root, path);
    if (!existsSync(full)) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(full);
    } catch {
      continue;
    }
    out.push({ path, text: buf.subarray(0, 8192).includes(0) ? undefined : buf.toString("utf8") });
  }
  return out;
}
