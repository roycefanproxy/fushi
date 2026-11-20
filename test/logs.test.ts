// T16 Q4: fushid rotates the files launchd writes its output to (copy to `.1`, empty in place, keep N),
// with the sizes read live from the persona config at each check.
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LogRotator, rotateLog } from "../src/daemon/logs.ts";

describe("log rotation", () => {
  it("copies a full file to .1, shifts older copies, keeps `keep`, and empties the file in place", () => {
    const dir = mkdtempSync(join(tmpdir(), "flog-"));
    const f = join(dir, "fushid.err.log");
    // Opened like launchd does (O_APPEND): writes after the rotation land at the start of the file.
    const fd = openSync(f, "a");
    for (let gen = 1; gen <= 4; gen++) {
      writeSync(fd, `gen ${gen} ${"x".repeat(100)}\n`);
      assert.equal(rotateLog(f, { maxBytes: 100, keep: 2 }), true);
      assert.equal(statSync(f).size, 0);
    }
    assert.match(readFileSync(`${f}.1`, "utf8"), /^gen 4 /);
    assert.match(readFileSync(`${f}.2`, "utf8"), /^gen 3 /);
    assert.equal(existsSync(`${f}.3`), false);
    writeSync(fd, "after\n");
    assert.equal(readFileSync(f, "utf8"), "after\n");
    assert.equal(rotateLog(f, { maxBytes: 100, keep: 2 }), false, "under the cap: left alone");
    assert.equal(rotateLog(join(dir, "missing.log"), { maxBytes: 1, keep: 1 }), false);
  });

  it("reads its limits at each check (config changes are live)", () => {
    const dir = mkdtempSync(join(tmpdir(), "flog-"));
    appendFileSync(join(dir, "fushid.out.log"), "y".repeat(2048));
    const limits = { maxMiB: 1, keep: 5 };
    const r = new LogRotator({ dir, limits: () => limits });
    assert.deepEqual(r.check(), []);
    limits.maxMiB = 1 / 1024; // 1 KiB
    assert.deepEqual(r.check(), ["fushid.out.log"]);
    assert.equal(statSync(join(dir, "fushid.out.log.1")).size, 2048);
  });
});
