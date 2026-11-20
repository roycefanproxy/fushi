// The guide's rule for test files that run their tests concurrently (a `concurrency` option on a describe or
// test): their tests share no mutable state. This catches the common way to break it, a `let` declared at
// the module or a top-level describe and assigned in `beforeEach`, which a concurrent sibling then sees
// reassigned under it. A heuristic over the source, not a parser: it can't see every kind of sharing.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const TEST = fileURLToPath(new URL(".", import.meta.url));

/** The text from `start` (an open paren) to its matching close paren. */
function parenBlock(src: string, start: number): string {
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return src.slice(start, i + 1);
  }
  return src.slice(start);
}

/** The `let`s declared at the module or a top-level describe that a `beforeEach` assigns, in a file that
 * runs its tests concurrently; [] for a file without `concurrency`. */
export function sharedLetsInBeforeEach(src: string): string[] {
  if (!/\bconcurrency:\s*(true|[1-9])/.test(src)) return [];
  const lets = [...src.matchAll(/^ {0,2}let\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1] as string);
  const found = new Set<string>();
  for (const m of src.matchAll(/\bbeforeEach\s*\(/g)) {
    const body = parenBlock(src, (m.index ?? 0) + m[0].length - 1);
    for (const name of lets)
      if (new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}\\s*(=(?![=>])|\\+\\+|--|[-+*/]=)`).test(body))
        found.add(name);
  }
  return [...found];
}

describe("concurrent test files share no mutable state", () => {
  it("no file with `concurrency` assigns a module- or describe-level let in beforeEach", () => {
    const files = readdirSync(TEST, { recursive: true, encoding: "utf8" }).filter((f) =>
      f.endsWith(".test.ts"),
    );
    const concurrent = files.filter(
      (f) =>
        f !== "test-concurrency.test.ts" &&
        /\bconcurrency:\s*(true|[1-9])/.test(readFileSync(join(TEST, f), "utf8")),
    );
    // The scan sees the files that opted in.
    assert.ok(concurrent.length > 0, "no concurrent test file found");
    const bad = concurrent.flatMap((f) =>
      sharedLetsInBeforeEach(readFileSync(join(TEST, f), "utf8")).map((n) => `${f}: ${n}`),
    );
    assert.deepEqual(bad, [], "give each test its own state instead (CLAUDE.md, Rules)");
  });

  it("the check flags a shared let reassigned in beforeEach, and not a test's own state", () => {
    const bad = [
      'describe("x", { concurrency: 4 }, () => {',
      "  let world: World;",
      "  let n = 0;",
      "  beforeEach(async () => {",
      "    world = await makeWorld();",
      "    n++;",
      "  });",
      "});",
    ].join("\n");
    assert.deepEqual(sharedLetsInBeforeEach(bad), ["world", "n"]);
    const fine = [
      'describe("x", { concurrency: true }, () => {',
      '  it("a", async () => {',
      "    let world = await makeWorld();",
      "    world = await again(world);",
      "  });",
      "});",
    ].join("\n");
    assert.deepEqual(sharedLetsInBeforeEach(fine), []);
    // A file without concurrency may share: its tests run one at a time.
    assert.deepEqual(sharedLetsInBeforeEach(bad.replace("{ concurrency: 4 }, ", "")), []);
  });
});
