import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { ACL_AUDIT_KIND, decideAndAudit } from "../src/core/acl/audited.ts";
import { decide, type InboundEvent } from "../src/core/acl/decide.ts";
import { AuditLog, REDACTED } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { type Db, openRegistry } from "../src/core/registry/index.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";

const acl = aclSchema(LARK_ADAPTERS).parse({
  owner: { id: "lark:owner", tenantId: "lark:t1" },
  chats: [{ id: "lark:oncall", kind: "oncall", answer: "everyone", mode: "mention" }],
  alertSources: [{ id: "lark:alertbot", chats: ["lark:oncall"] }],
  cannedReplyForSameTenant: true,
});

interface Row {
  audit_id: number;
  at: string;
  actor: string;
  kind: string;
  decision: string;
  reason: string | null;
  refs: string;
}

const openDb = () =>
  openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-audit-")), "registry", "fushi.sqlite"));
const rows = (db: Db) => db.prepare("SELECT * FROM audit ORDER BY audit_id").all() as unknown as Row[];

describe("AuditLog", () => {
  it("writes one row with time, actor, kind, decision, reason and JSON refs", () => {
    const db = openDb();
    const audit = new AuditLog(db, { now: () => new Date("2026-11-11T10:00:00Z") });
    const id = audit.write({
      actor: "lark:owner",
      kind: "k",
      decision: "allow",
      refs: { chatId: "lark:c", n: 1 },
    });
    audit.write({ actor: "fushid", kind: "k", decision: "drop", reason: "why" });
    const [first, second] = rows(db);
    assert.equal(first?.audit_id, id);
    assert.equal(first?.at, "2026-11-11T10:00:00.000Z");
    assert.equal(first?.reason, null);
    assert.deepEqual(JSON.parse(first?.refs ?? ""), { chatId: "lark:c", n: 1 });
    assert.equal(second?.reason, "why");
    db.close();
  });

  it("never writes a secret value, in refs, reason or actor", () => {
    const db = openDb();
    const audit = new AuditLog(db, { secretValues: () => ["hunter2"] });
    audit.write({
      actor: "x-hunter2",
      kind: "k",
      decision: "d",
      reason: "token hunter2 leaked",
      refs: { a: "hunter2", nested: [{ b: "pre-hunter2-post" }], hunter2: 1, keep: "fine" },
    });
    const [row] = rows(db);
    assert.ok(!JSON.stringify(row).includes("hunter2"));
    assert.equal(row?.actor, REDACTED);
    assert.deepEqual(JSON.parse(row?.refs ?? ""), {
      a: REDACTED,
      nested: [{ b: REDACTED }],
      [REDACTED]: 1,
      keep: "fine",
    });
    db.close();
  });
});

describe("decideAndAudit", () => {
  const event = fc.oneof(
    fc.record({ channel: fc.constant("console" as const), peerIsOwner: fc.boolean() }),
    fc.record({
      channel: fc.constant("chat" as const),
      chatId: fc.constantFrom("lark:oncall", "lark:dm1", "lark:other"),
      chatKind: fc.constantFrom("dm" as const, "group" as const),
      senderId: fc.constantFrom("lark:owner", "lark:bob", "lark:alertbot"),
      senderKind: fc.constantFrom("user" as const, "bot" as const),
      tenantId: fc.constantFrom("lark:t1", "lark:t2"),
      mentionsBot: fc.boolean(),
      chatHasExternalMembers: fc.boolean(),
      text: fc.constantFrom(
        "hello",
        "/fushi stop",
        "/fushi start",
        "/fushi help mode",
        "/fushi person @Alice role QA",
        "/fushi allow @Bob",
        "/fushi people",
      ),
    }),
  );

  it("every decision writes exactly one matching audit row, and returns what decide returns", () => {
    const db = openDb();
    const audit = new AuditLog(db);
    fc.assert(
      fc.property(event, (e: InboundEvent) => {
        const before = rows(db).length;
        const d = decideAndAudit(e, acl, audit);
        const after = rows(db);
        assert.equal(after.length, before + 1);
        assert.deepEqual(d, decide(e, acl));
        const row = after.at(-1);
        assert.equal(row?.kind, ACL_AUDIT_KIND);
        assert.equal(row?.decision, d.kind);
        assert.equal(row?.actor, e.channel === "console" ? "console" : e.senderId);
        const reason =
          d.kind === "drop"
            ? d.reason
            : d.kind === "alert"
              ? "alert-source"
              : d.profile === "group" && d.canCommand
                ? (() => {
                    const t = e.channel === "chat" ? e.text.trim() : "";
                    if (/^\/fushi\s+person(\s|$)/i.test(t)) return "owner-person";
                    if (/^\/fushi\s+allow(\s|$)/i.test(t)) return "owner-allow";
                    return /^\/fushi\s+help(\s|$)/i.test(t) ? "owner-help" : "owner-stop";
                  })()
                : `profile:${d.profile}`;
        assert.equal(row?.reason, reason);
        const refs = JSON.parse(row?.refs ?? "{}");
        if (d.kind !== "drop") assert.equal(refs.groupKind, d.groupKind);
        // The text itself is never written to the audit log.
        assert.ok(!("text" in refs));
      }),
      { numRuns: 200 },
    );
    db.close();
  });

  it("throws when the row can't be written, so the caller drops the event", () => {
    const db = openDb();
    const audit = new AuditLog(db);
    db.close();
    assert.throws(() => decideAndAudit({ channel: "console", peerIsOwner: true }, acl, audit));
  });
});
