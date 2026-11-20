// The commit and release fushid's code runs from (T16, `daemon.status` `commit` and `version`; upgrade
// walkthrough §2.8): a release slot's `.fushi-release.json` first (a slot is a plain export with no `.git`),
// then the checkout's git files, no git process (`readHead`). A dev checkout's `HEAD` may name a branch.

import { readRelease } from "../core/upgrade/files.ts";
import { readHead } from "../core/workspace/head.ts";

/** The short commit (12 characters), or undefined when the folder is neither a slot nor a checkout. */
export function readCommit(root: string): string | undefined {
  return (readRelease(root)?.commit ?? readHead(root))?.slice(0, 12);
}

/** The release (`v0.3.0`, the slot's describe), or `dev <commit>` for a checkout that isn't a release slot. */
export function readVersion(root: string): string | undefined {
  const r = readRelease(root);
  if (r) return r.describe;
  const head = readHead(root);
  return head ? `dev ${head.slice(0, 12)}` : undefined;
}
