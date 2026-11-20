// A local pre-push guard: no deployment-specific vocabulary in the public tree. The terms live outside the
// repo, in the file `FUSHI_PRIVATE_VOCAB_FILE` names (default `~/.config/fushi-dev/private-vocab.txt`), and
// are never committed. Without that file the tests skip (CI has none). Run it with `pnpm vocab:check`.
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

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FILE =
  process.env.FUSHI_PRIVATE_VOCAB_FILE || join(homedir(), ".config", "fushi-dev", "private-vocab.txt");
const SKIP = existsSync(FILE)
  ? false
  : `no private vocabulary file at ${FILE} (set FUSHI_PRIVATE_VOCAB_FILE): the public-vocabulary guard is skipped`;

interface Term {
  re: RegExp;
  allow: readonly string[];
}

function loadTerms(): Term[] {
  const terms: Term[] = [];
  for (const raw of readFileSync(FILE, "utf8").split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const m = /^(.*?)\s+allow=(\S+)$/.exec(line);
    const pattern = m?.[1] ?? line;
    const allow = m?.[2]?.split(",").filter((p) => p !== "") ?? [];
    terms.push({ re: new RegExp(pattern, "i"), allow });
  }
  return terms;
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

/** `file:line: text` for each line that a term matches outside its allowed paths. */
function hits(path: string, text: string, terms: readonly Term[]): string[] {
  const out: string[] = [];
  const lines = text.split("\n");
  for (const t of terms) {
    if (t.allow.some((p) => path.startsWith(p))) continue;
    if (t.re.test(path)) out.push(`${path}: the path`);
    lines.forEach((l, i) => {
      if (t.re.test(l)) out.push(`${path}:${i + 1}: ${l.trim().slice(0, 160)}`);
    });
  }
  return out;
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
      found.push(...hits(path, binary ? "" : buf.toString("utf8"), terms));
    }
    assert.deepEqual(found, [], `private vocabulary in the tree:\n${found.join("\n")}`);
  });

  it("no commit message on this branch names a private term", async (t) => {
    const terms = loadTerms();
    const log = await git(["log", "--format=%H%n%B", "origin/main..HEAD"]);
    if (!log.ok) return t.skip("no origin/main to compare with");
    const found = hits("commit messages", log.text, terms);
    assert.deepEqual(found, [], `private vocabulary in commit messages:\n${found.join("\n")}`);
  });
});
