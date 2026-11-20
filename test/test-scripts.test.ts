// `pnpm test:files` (CLAUDE.md, before pushing): the given test files under the same temp-folder wrapper as
// `pnpm test`. The tests make temp folders under `os.tmpdir()` and leave them; the wrapper points `$TMPDIR` at
// a fresh folder and removes it afterwards, so nothing is left in the user's temp folder. Here the script
// from package.json runs a fixture that leaves a folder behind, and one that fails.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { spawnProcess } from "../src/core/process/spawn.ts";

const script = (
  JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  }
).scripts["test:files"] as string;

const root = mkdtempSync(join(tmpdir(), "fushi-scripts-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** Runs the script as pnpm does (its arguments appended), with `$TMPDIR` at `root`. */
const run = (...files: string[]) =>
  spawnProcess(["/bin/sh", "-c", `${script} ${files.map((f) => `'${f}'`).join(" ")}`], {
    env: { kind: "allowlist" },
    secrets: new Map(),
    set: { TMPDIR: root },
    timeoutMs: 60_000,
  });

describe("pnpm test:files", () => {
  it("runs the named files under a fresh $TMPDIR and removes it, whatever the tests leave there", async () => {
    const leaks = join(root, "leaks.test.mjs");
    writeFileSync(
      leaks,
      [
        'import { mkdtempSync, writeFileSync } from "node:fs";',
        'import { tmpdir } from "node:os";',
        'import { join } from "node:path";',
        'import { it } from "node:test";',
        'it("leaves a folder", () => {',
        '  const d = mkdtempSync(join(tmpdir(), "fushi-leak-"));',
        '  writeFileSync(join(d, "x"), "x");',
        '  console.log("LEFT " + d);',
        "});",
      ].join("\n"),
    );
    const r = await run(leaks);
    assert.equal(r.exitCode, 0, r.stdout.text + r.stderr.text);
    const left = /LEFT (\S+)/.exec(r.stdout.text)?.[1];
    assert.ok(left, r.stdout.text);
    assert.ok(left.startsWith(join(root, "fushi-test.")), `under a fresh folder in $TMPDIR: ${left}`);
    assert.equal(existsSync(left), false, "removed with the wrapper's folder");
  });

  it("a failing file fails the run; no file named is refused (never the whole suite)", async () => {
    const fails = join(root, "fails.test.mjs");
    writeFileSync(fails, 'import { it } from "node:test";\nit("fails", () => { throw new Error("no"); });\n');
    assert.notEqual((await run(fails)).exitCode, 0);
    const none = await run();
    assert.equal(none.exitCode, 2);
    assert.match(none.stderr.text, /name the test files/);
  });
});
