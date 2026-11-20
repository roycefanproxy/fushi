// The [mac] split (docs/runbook.md, "Release"): CI's three test shards run the suite on Linux, its mac job
// runs the tests named [mac] on macOS (`pnpm test:mac`), so each test runs once. A test whose skip depends on
// macOS must be named [mac] (or sit inside a suite that is), or it would run nowhere: this scans every test
// file for one that isn't, naming file and line (test/support/mac-tags.ts).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { calls, untagged } from "./support/mac-tags.ts";

const TEST_DIR = resolve(import.meta.dirname);

const testFiles = () =>
  (readdirSync(TEST_DIR, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => join("test", f))
    .sort();

describe("the mac tag guard", () => {
  it("every test whose skip depends on macOS carries the mac tag, itself or from a suite around it", () => {
    const files = testFiles();
    assert.ok(files.length > 10, "found the test files");
    const missing = files.flatMap((f) => untagged(f, readFileSync(resolve(TEST_DIR, "..", f), "utf8")));
    assert.deepEqual(
      missing.map((u) => `${u.file}:${u.line}: "${u.name}" skips off macOS; name it "[mac] …"`),
      [],
    );
    // And the scan sees tagged ones (it would pass trivially on a parse that found nothing).
    const tagged = files.flatMap((f) =>
      calls(readFileSync(resolve(TEST_DIR, "..", f), "utf8")).filter((c) => c.name.includes("[mac]")),
    );
    assert.ok(tagged.length > 0, "some tests are tagged");
  });

  it("names file and line of an untagged one: a sandbox, a sips check, a darwin check", () => {
    const src = [
      'import { NO_REAL_SANDBOX } from "./support/sandbox.ts";',
      'it("needs the sandbox", { skip: NO_REAL_SANDBOX }, () => {});',
      'describe("sips frames", {',
      '  skip: !existsSync("/usr/bin/sips") && "sips is macOS\'s",',
      "}, () => {",
      '  it("inside an untagged suite", () => {});',
      "});",
      'test("only on darwin", { skip: process.platform !== "darwin" }, () => {});',
      'it.skip("skipped anyway, still darwin", { skip: process.platform === "darwin" && "x" }, () => {});',
    ].join("\n");
    assert.deepEqual(untagged("test/fixture.test.ts", src), [
      { file: "test/fixture.test.ts", line: 2, name: "needs the sandbox" },
      { file: "test/fixture.test.ts", line: 3, name: "sips frames" },
      { file: "test/fixture.test.ts", line: 8, name: "only on darwin" },
      { file: "test/fixture.test.ts", line: 9, name: "skipped anyway, still darwin" },
    ]);
  });

  it("passes a tagged test, one inside a tagged suite, and skips that don't depend on macOS", () => {
    const src = [
      'it("[mac] needs the sandbox", { skip: NO_REAL_SANDBOX }, () => {});',
      'describe("[mac] real sandbox", () => {',
      '  const re = /\\)\\}"/; // a regular expression and a comment with ) and } in them',
      // A template literal with ) and } in it, and in a placeholder ("$" + "{": not a placeholder here).
      "  const s = `)} $" + "{`)`} }`;",
      '  it("needs darwin", { skip: process.platform !== "darwin" }, () => {});',
      '  describe("nested", () => {',
      '    it("sips here", { skip: !existsSync("/usr/bin/sips") }, () => {});',
      "  });",
      "});",
      'it("loopback only", { skip: NO_LOOPBACK }, () => {});',
      'it("no options", () => {});',
      '// it("in a comment", { skip: NO_REAL_SANDBOX }, () => {});',
      "const s = 'it(\"in a string\", { skip: NO_REAL_SANDBOX }, () => {})';",
      'const t = `describe("in a template", { skip: NO_REAL_SANDBOX }, () => {})`;',
    ].join("\n");
    assert.deepEqual(untagged("test/fixture.test.ts", src), []);
    // The tagged suite ends where it closes: the same check after it is caught.
    const after = `${src}\nit("after the suite", { skip: process.platform !== "darwin" }, () => {});`;
    assert.deepEqual(untagged("test/fixture.test.ts", after), [
      { file: "test/fixture.test.ts", line: 15, name: "after the suite" },
    ]);
  });
});
