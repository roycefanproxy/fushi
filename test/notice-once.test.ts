// Owner notices told once per distinct content, across restarts (src/core/audit/once.ts): a slot's latest
// `notice.once` audit row is the record; a cleared slot is told again; only changes write a row.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import { auditNotices, memoryNotices, noticeSignature, withoutCommit } from "../src/core/audit/once.ts";
import { migratedRegistry } from "./support/registry.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "fushi-once-")), "r", "fushi.sqlite");

describe("notices told once per content (once.ts)", () => {
  it("in memory: a claim is true once per content, a cleared slot is told again", () => {
    const n = memoryNotices();
    assert.equal(n.claim("a:1", "x"), true);
    assert.equal(n.claim("a:1", "x"), false);
    assert.equal(n.claim("a:1", "y"), true, "changed content");
    assert.equal(n.claim("a:1", "x"), true, "and back");
    n.clear("a:1");
    assert.equal(n.claim("a:1", "x"), true, "resolved, then back");
    assert.equal(n.claim("b:1", "x"), true, "another slot");
    assert.deepEqual(n.told("a:"), ["a:1"]);
  });

  it("in the registry: a second start on the same file tells nothing it told; a clear survives it", () => {
    const f = file();
    const db1 = migratedRegistry(f);
    const n1 = auditNotices(db1, new AuditLog(db1));
    assert.equal(n1.claim("alias-warning:k", "w1"), true);
    assert.equal(n1.claim("taint:p/t", "tool_missing::x"), true);
    n1.clear("taint:p/t");
    n1.clear("never-told");
    db1.close();

    const db2 = migratedRegistry(f);
    const n2 = auditNotices(db2, new AuditLog(db2));
    assert.equal(n2.claim("alias-warning:k", "w1"), false, "same content: not again");
    assert.deepEqual(n2.told(""), ["alias-warning:k"]);
    assert.equal(n2.claim("taint:p/t", "tool_missing::x"), true, "cleared before the restart: told again");
    const rows = db2
      .prepare("SELECT decision, reason, refs FROM audit WHERE kind = 'notice.once' ORDER BY audit_id")
      .all() as Array<{ decision: string; reason: string; refs: string }>;
    assert.deepEqual(
      rows.map((r) => [r.decision, r.reason]),
      [
        ["told", "alias-warning:k"],
        ["told", "taint:p/t"],
        ["cleared", "taint:p/t"],
        ["told", "taint:p/t"],
      ],
      "only changes write a row; clearing an untold slot writes none",
    );
    assert.deepEqual(JSON.parse(rows[0]?.refs ?? "{}"), { sig: noticeSignature("w1") });
  });

  it("a row that can't be written still tells once in this process", () => {
    const db = migratedRegistry(file());
    const n = auditNotices(db, {
      write: () => {
        throw new Error("disk full");
      },
    });
    assert.equal(n.claim("s", "x"), true);
    assert.equal(n.claim("s", "x"), false);
  });

  it("withoutCommit leaves the commit and its short form out", () => {
    const c = "0123456789abcdef0123456789abcdef01234567";
    assert.equal(
      withoutCommit(`a.yaml isn't a file at ${c.slice(0, 12)}`, c),
      "a.yaml isn't a file at <commit>",
    );
    assert.equal(withoutCommit(`at ${c}`, c), "at <commit>");
    assert.equal(withoutCommit("no commit", undefined), "no commit");
  });
});
