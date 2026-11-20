// The private-vocabulary scan, shared by the local guard (test/public-vocab.test.ts, `pnpm vocab:check`) and
// CI's `vocab` job (.github/workflows/ci.yml), so the two can't drift.
//
// The list: one case-insensitive regular expression per line; blank lines and lines starting with `#` are
// ignored. A line may end with ` allow=<prefix>,<prefix>`: hits in files whose path starts with one of those
// prefixes pass. The list never leaves this process: a finding names only where it was found, never the
// matched text or the pattern.
//
// CI usage: `node tools/vocab-scan.ts <list-file> <base-sha> <head-sha>`, with the PR's title and body in
// the environment (PR_TITLE, PR_BODY). Exit 0: clean; 1: a hit, or an empty list (fails closed); 2: usage.
import { readFileSync } from "node:fs";
import { spawnProcess } from "../src/core/process/spawn.ts";

export interface Term {
  re: RegExp;
  allow: readonly string[];
}

/** Where a term matched. No text, no pattern. */
export interface Finding {
  where: string;
}

export function parseTerms(text: string): Term[] {
  const terms: Term[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const m = /^(.*?)\s+allow=(\S+)$/.exec(line);
    const pattern = m?.[1] ?? line;
    const allow = m?.[2]?.split(",").filter((p) => p !== "") ?? [];
    terms.push({ re: new RegExp(pattern, "i"), allow });
  }
  return terms;
}

/** Findings in a file's path and text (`allow=` exempts the file from that term). */
export function scanFile(path: string, text: string, terms: readonly Term[]): Finding[] {
  const out: Finding[] = [];
  const lines = text.split("\n");
  for (const t of terms) {
    if (t.allow.some((p) => path.startsWith(p))) continue;
    if (t.re.test(path)) out.push({ where: `${path}: the path matches private vocabulary` });
    lines.forEach((l, i) => {
      if (t.re.test(l)) out.push({ where: `${path}:${i + 1} matches private vocabulary` });
    });
  }
  return out;
}

/** Findings in free text that has no path (a commit message, a PR title or body); `label` names it. */
export function scanText(label: string, text: string, terms: readonly Term[]): Finding[] {
  return terms.some((t) => t.re.test(text)) ? [{ where: `${label} matches private vocabulary` }] : [];
}

/**
 * Findings in the added lines of a `git diff --unified=0` (file path and new-side line number), and in the
 * paths of the files it adds or changes. Removed lines are not scanned.
 */
export function scanDiff(diff: string, terms: readonly Term[]): Finding[] {
  const out: Finding[] = [];
  const seen = new Set<string>();
  let path: string | undefined;
  let line = 0;
  const add = (where: string): void => {
    if (!seen.has(where)) {
      seen.add(where);
      out.push({ where });
    }
  };
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) {
      path = l === "+++ /dev/null" ? undefined : l.replace(/^\+\+\+ b\//, "");
      if (path !== undefined) {
        for (const f of scanFile(path, "", terms)) add(f.where);
      }
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,\d+)? @@/.exec(l);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (path !== undefined && l.startsWith(" ")) line++;
    if (path === undefined || !l.startsWith("+")) continue;
    for (const f of scanFile(path, l.slice(1), terms)) {
      // scanFile numbers the single line 1; the line's real number replaces it. Path hits are reported once.
      if (f.where.endsWith(":1 matches private vocabulary"))
        add(`${path}:${line} matches private vocabulary`);
    }
    line++;
  }
  return out;
}

async function git(args: string[]): Promise<string> {
  const r = await spawnProcess(["git", "-c", "core.quotepath=false", ...args], {
    env: { kind: "allowlist" },
    secrets: new Map(),
    cwd: process.cwd(),
    timeoutMs: 120_000,
    capture: { bytes: 256 * 1024 * 1024 },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  return r.stdout.text;
}

/** The whole PR scan: the diff's added lines, each commit message in base..head, the PR title and body. */
export async function scanPullRequest(
  terms: readonly Term[],
  base: string,
  head: string,
  title: string,
  body: string,
): Promise<Finding[]> {
  const diff = await git(["diff", "--unified=0", "--no-color", "--no-ext-diff", `${base}...${head}`]);
  const out = scanDiff(diff, terms);
  const shas = (await git(["rev-list", `${base}..${head}`])).split("\n").filter((s) => s !== "");
  for (const sha of shas) {
    out.push(
      ...scanText(
        `commit message of ${sha.slice(0, 12)}`,
        await git(["log", "-1", "--format=%B", sha]),
        terms,
      ),
    );
  }
  out.push(...scanText("PR title", title, terms), ...scanText("PR body", body, terms));
  return out;
}

if (import.meta.main) {
  const [file, base, head] = process.argv.slice(2);
  if (!file || !base || !head) {
    console.error(
      "usage: node tools/vocab-scan.ts <list-file> <base-sha> <head-sha>  (PR_TITLE, PR_BODY in the env)",
    );
    process.exit(2);
  }
  const terms = parseTerms(readFileSync(file, "utf8"));
  if (terms.length === 0) {
    console.error("::error::PRIVATE_VOCAB is not set");
    process.exit(1);
  }
  const found = await scanPullRequest(
    terms,
    base,
    head,
    process.env.PR_TITLE ?? "",
    process.env.PR_BODY ?? "",
  );
  for (const f of found) console.error(`::error::${f.where}`);
  if (found.length > 0) process.exit(1);
  console.log(`no private vocabulary: ${terms.length} terms checked`);
}
