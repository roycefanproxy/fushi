// A checkout's or tree's HEAD commit, read from its git files with no git process: a worktree's `.git` is a
// file naming its git dir; `HEAD` is a commit or names a branch, read from its ref file (the git dir's or,
// for a worktree, the common dir's) or `packed-refs`. fushid's own commit (T16) and a coding turn's start.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const SHA = /^[0-9a-f]{40}$/;

/** The full HEAD commit of the checkout at `root`, or undefined when it isn't a git checkout. */
export function readHead(root: string): string | undefined {
  try {
    let gitDir = join(root, ".git");
    if (statSync(gitDir).isFile()) {
      const m = readFileSync(gitDir, "utf8").match(/^gitdir:\s*(.+)$/m);
      if (!m?.[1]) return undefined;
      gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(root, m[1].trim());
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (SHA.test(head)) return head;
    const ref = head.match(/^ref:\s*(.+)$/)?.[1];
    if (!ref) return undefined;
    // A worktree's branches live in the common git dir.
    let common = gitDir;
    try {
      common = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
    } catch {}
    for (const dir of [gitDir, common]) {
      try {
        const sha = readFileSync(join(dir, ref), "utf8").trim();
        if (SHA.test(sha)) return sha;
      } catch {}
    }
    const packed = readFileSync(join(common, "packed-refs"), "utf8");
    const line = packed.split("\n").find((l) => l.endsWith(` ${ref}`));
    const sha = line?.split(" ")[0];
    return sha && SHA.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}
