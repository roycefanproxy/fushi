// A local pre-push guard: no deployment-specific vocabulary in the public tree. The terms live outside the
// repo, in the file `FUSHI_PRIVATE_VOCAB_FILE` names (default `~/.config/fushi/private-vocab.txt`), and
// are never committed. Without that file the tests skip (CI's `vocab` job scans the PR with the secret
// instead; both use tools/vocab-scan.ts). Run it with `pnpm vocab:check`.
//
// The file: one case-insensitive regular expression per line; blank lines and lines starting with `#` are
// ignored. A line may end with ` allow=<prefix>,<prefix>`: hits in files whose path starts with one of those
// prefixes pass (a public platform name inside its own adapter, say).
//
// Scanned: every tracked or untracked-but-not-ignored file's path and text (binary files by path only), and
// the messages of this branch's commits that `origin/main` doesn't have.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { parseTerms, scanFile, scanText, type Term } from "../tools/vocab-scan.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FILE = process.env.FUSHI_PRIVATE_VOCAB_FILE || join(homedir(), ".config", "fushi", "private-vocab.txt");
const SKIP = existsSync(FILE)
  ? false
  : `no private vocabulary file at ${FILE} (set FUSHI_PRIVATE_VOCAB_FILE): the public-vocabulary guard is skipped`;

function loadTerms(): Term[] {
  return parseTerms(readFileSync(FILE, "utf8"));
}

async function git(args: string[]): Promise<{ ok: boolean; text: string }> {
  const r = await spawnProcess(["git", ...args], {
    env: { kind: "allowlist" },
    secrets: new Map(),
    cwd: ROOT,
    timeoutMs: 30_000,
    capture: { bytes: 64 * 1024 * 1024 },
  });
  return { ok: r.exitCode === 0, text: r.stdout.text };
}

describe("public vocabulary (local guard)", { skip: SKIP }, () => {
  it("no file in the tree names a private term", async () => {
    const terms = loadTerms();
    assert.ok(terms.length > 0, `${FILE} lists no terms`);
    const ls = await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    assert.ok(ls.ok, "git ls-files failed");
    const found: string[] = [];
    for (const path of new Set(ls.text.split("\0").filter((p) => p !== ""))) {
      const full = join(ROOT, path);
      if (!existsSync(full)) continue;
      let buf: Buffer;
      try {
        buf = readFileSync(full);
      } catch {
        continue;
      }
      const binary = buf.subarray(0, 8192).includes(0);
      found.push(...scanFile(path, binary ? "" : buf.toString("utf8"), terms).map((f) => f.where));
    }
    assert.deepEqual(found, [], `private vocabulary in the tree:\n${found.join("\n")}`);
  });

  it("no commit message on this branch names a private term", async (t) => {
    const terms = loadTerms();
    const log = await git(["log", "--format=%H%n%B", "origin/main..HEAD"]);
    if (!log.ok) return t.skip("no origin/main to compare with");
    const found = scanText("a commit message", log.text, terms).map((f) => f.where);
    assert.deepEqual(found, [], `private vocabulary in commit messages:\n${found.join("\n")}`);
  });
});
