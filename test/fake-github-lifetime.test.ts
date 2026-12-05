// FakeGitHub's servers live no longer than the test that started them. A test past its timeout goes on
// running (node:test only marks it failed), and an `after` it adds then never runs: the release and deploy
// tests make a world per case, so a body that went on after its timeout started a server nothing closed, and
// that server kept the whole file's process alive until something killed it (a file reported only "Promise
// resolution is still pending but the event loop has already resolved", after the outer timeout).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { spawnProcess } from "../src/core/process/spawn.ts";

const FAKE = pathToFileURL(join(import.meta.dirname, "support", "fake-github.ts")).href;

/** A test file whose one test times out, then (still running) starts a FakeGitHub for itself. */
const LATE = `import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FakeGitHub } from ${JSON.stringify(FAKE)};
it("times out, then starts a FakeGitHub", { timeout: 200 }, async (t) => {
  await delay(600);
  try {
    await FakeGitHub.start(process.cwd(), "owner/fushi", t);
    console.log("late start: listening");
  } catch (e) {
    console.log("late start: refused " + e.name);
  }
});
`;

describe("FakeGitHub: its servers end with their test", () => {
  it("a test past its timeout starts none, so its file's process still ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fgh-life-"));
    writeFileSync(join(dir, "late.test.mjs"), LATE);
    const r = await spawnProcess([process.execPath, "--test", "--test-reporter=tap", "late.test.mjs"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      cwd: dir,
      timeoutMs: 30_000,
    });
    const out = r.stdout.text;
    assert.equal(r.timedOut, false, `the file's process never ended:\n${out}`);
    assert.match(out, /late start: refused /);
    assert.match(out, /test timed out after 200ms/);
    assert.doesNotMatch(out, /event loop has already resolved/);
  });
});
