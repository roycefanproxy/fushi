// The owner-card helper's own contract (src/core/adapter/owner-card.ts): the token bound is the last one
// built, a failed card binds and saves nothing, the tap checks run in their order, and the final edit's
// token is dead on issue; a card with no pending row of its own waits until its final edit. The features'
// flows through it are pinned in test/owner-card-flows*.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { OutboundMessage } from "../src/core/adapter/contract.ts";
import { checkOwnerTap, resolveOwnerCard, sendOwnerCard, sentCard } from "../src/core/adapter/owner-card.ts";
import type { AuditEntry } from "../src/core/audit/index.ts";
import { getCardToken, useCardToken } from "../src/core/registry/index.ts";
import { migratedRegistry } from "./support/registry.ts";

const NOW = new Date("2026-12-01T09:00:00.000Z");
const db = () =>
  migratedRegistry(join(mkdtempSync(join(tmpdir(), "fushi-owner-card-")), "r", "fushi.sqlite"));
/** An audit log that keeps its rows. */
const sink = (rows: AuditEntry[]) => ({
  write: (e: AuditEntry) => {
    rows.push(e);
    return rows.length;
  },
});
const card = (token: { nonce: string }): OutboundMessage => ({
  form: "approval",
  title: "t",
  summary: "s",
  action: "a",
  reasons: [],
  token: token as never,
  buttons: [{ label: "Yes", choice: "yes" }],
});

describe("sendOwnerCard", () => {
  it("binds the token of the last build (by ID for no chat, then for the chat it landed in)", async () => {
    const d = db();
    const built: string[] = [];
    const rows: AuditEntry[] = [];
    const placed: string[] = [];
    const r = await sendOwnerCard({
      db: d,
      owner: {
        sendCard: async (build) => {
          for (const chat of ["", "fake:dm"])
            built.push((build(chat) as { token: { nonce: string } }).token.nonce);
          return { ok: true, sent: { chatId: "fake:dm", messageId: "fake:m1" } };
        },
      },
      purpose: "host",
      refId: "r1",
      choices: ["yes"],
      now: () => NOW,
      render: card,
      onSent: (s) => placed.push(s.messageId),
      audit: {
        log: sink(rows),
        kind: "k",
        sent: { refs: (s) => ({ m: s.messageId }) },
      },
    });
    assert.deepEqual(r, { ok: true, sent: { chatId: "fake:dm", messageId: "fake:m1" } });
    assert.equal(getCardToken(d, built[0] as string)?.messageId, undefined);
    assert.equal(getCardToken(d, built[1] as string)?.messageId, "fake:m1");
    assert.equal(getCardToken(d, built[1] as string)?.chatId, "fake:dm");
    assert.deepEqual(placed, ["fake:m1"]);
    assert.deepEqual(rows, [{ actor: "fushid", kind: "k", decision: "card_sent", refs: { m: "fake:m1" } }]);
  });

  it("fails a card that went out without being built, or with no place; binds and saves nothing", async () => {
    for (const outcome of [{ ok: true, sent: { chatId: "c", messageId: "m" } }, { ok: true }]) {
      const rows: AuditEntry[] = [];
      let placed = 0;
      const r = await sendOwnerCard({
        db: db(),
        owner: {
          sendCard: async (build) => {
            if (!outcome.sent) build("c");
            return outcome;
          },
        },
        purpose: "host",
        refId: "r1",
        choices: ["yes"],
        now: () => NOW,
        render: card,
        onSent: () => placed++,
        audit: {
          log: sink(rows),
          kind: "k",
          failed: { refs: { r: 1 } },
          sent: { refs: () => ({}) },
        },
      });
      assert.deepEqual(r, { ok: false, reason: undefined });
      assert.equal(placed, 0);
      assert.deepEqual(rows, [{ actor: "fushid", kind: "k", decision: "card_failed", refs: { r: 1 } }]);
    }
  });

  it("a throw fails the card only with catchThrows; otherwise it propagates", async () => {
    const o = {
      db: db(),
      owner: {
        sendCard: async () => {
          throw new Error("boom");
        },
      },
      purpose: "host" as const,
      refId: "r1",
      choices: ["yes"],
      now: () => NOW,
      render: card,
    };
    assert.deepEqual(await sendOwnerCard({ ...o, catchThrows: true }), { ok: false, reason: "boom" });
    await assert.rejects(sendOwnerCard(o), /boom/);
  });
});

describe("checkOwnerTap", () => {
  const tap = (row: { status: string } | undefined, choice: string) => {
    const rows: AuditEntry[] = [];
    const got = checkOwnerTap({
      row,
      pending: (r) => r.status === "pending",
      choice,
      choices: ["yes"],
      audit: {
        log: sink(rows),
        kind: "k",
        by: "owner",
        refs: (r) => ({ known: !!r }),
      },
    });
    return { got, reasons: rows.map((r) => r.reason) };
  };

  it("unknown, then decided, then the choice: each ignored and audited; only a pending row with a known choice passes", () => {
    assert.deepEqual(tap(undefined, "bogus"), { got: undefined, reasons: ["unknown request"] });
    assert.deepEqual(tap({ status: "done" }, "bogus"), { got: undefined, reasons: ["decided already"] });
    assert.deepEqual(tap({ status: "pending" }, "bogus"), { got: undefined, reasons: ["unknown choice"] });
    assert.deepEqual(tap({ status: "pending" }, "yes"), { got: { status: "pending" }, reasons: [] });
  });
});

describe("sentCard", () => {
  it("waits from the card's token until a token dead on issue, bound or not; a new card waits again", async () => {
    const d = db();
    const send = (ok: boolean) =>
      sendOwnerCard({
        db: d,
        owner: {
          sendCard: async (build) => {
            build("fake:dm");
            return ok
              ? { ok, sent: { chatId: "fake:dm", messageId: "fake:m1" } }
              : { ok, reason: "timed out" };
          },
        },
        purpose: "coding",
        refId: "idle:w1",
        choices: ["close", "keep"],
        now: () => NOW,
        render: card,
      });
    const resolve = (edited: boolean) =>
      resolveOwnerCard({
        db: d,
        out: { edit: async () => (edited ? { ok: true } : { ok: false, reason: "refused" }) } as never,
        purpose: "coding",
        refId: "idle:w1",
        chatId: "fake:dm",
        messageId: "fake:m1",
        now: NOW,
        render: card,
        resolved: "Kept.",
        dmWith: "fake:owner",
        log: () => {},
      });
    const now = () => sentCard(d, "coding", "idle:w1");
    const waiting = { choices: ["close", "keep"], waiting: true };
    const ended = { choices: ["close", "keep"], waiting: false };
    assert.equal(now(), undefined, "no card yet");
    // A send that failed may still have reached the chat: its card takes a tap.
    await send(false);
    assert.deepEqual(now(), waiting);
    await send(true);
    assert.deepEqual(now(), waiting);
    // Its final edit refused: the dead token isn't bound, and the wait still ends.
    await resolve(false);
    assert.deepEqual(now(), ended);
    await send(true);
    assert.deepEqual(now(), waiting);
    await resolve(true);
    assert.deepEqual(now(), ended);
    assert.equal(sentCard(d, "repos", "idle:w1"), undefined, "another purpose's reference");
  });
});

describe("resolveOwnerCard", () => {
  it("edits with a token dead on issue and no buttons; logs a refusal unless quiet, and a throw", async () => {
    const d = db();
    const edits: OutboundMessage[] = [];
    const logs: string[] = [];
    const base = {
      db: d,
      purpose: "host" as const,
      refId: "r1",
      chatId: "fake:dm",
      messageId: "fake:m1",
      now: NOW,
      render: card,
      resolved: "Done",
      outcome: "approved" as const,
      dmWith: "fake:owner",
      log: (why: string) => logs.push(why),
    };
    await resolveOwnerCard({
      ...base,
      out: {
        edit: async (_c, _m, msg) => {
          edits.push(msg);
          return { ok: false, reason: "refused" };
        },
      },
    });
    await resolveOwnerCard({
      ...base,
      quietRefusal: true,
      out: { edit: async () => ({ ok: false, reason: "q" }) },
    });
    await resolveOwnerCard({
      ...base,
      out: {
        edit: async () => {
          throw new Error("boom");
        },
      },
    });
    const m = edits[0] as Extract<OutboundMessage, { form: "approval" }>;
    assert.deepEqual([m.buttons, m.resolved, m.outcome], [[], "Done", "approved"]);
    const t = getCardToken(d, m.token.nonce);
    assert.deepEqual([t?.choices, t?.expiresAt], [[], NOW.toISOString()]);
    assert.deepEqual(logs, ["refused", "boom"]);
  });

  it("expires existing unused tokens of the same purpose and refId, leaving used and other cards' tokens live", async () => {
    const d = db();
    const issue = async (purpose: "research" | "skills", refId: string, msgId: string) => {
      let nonce = "";
      const r = await sendOwnerCard({
        db: d,
        owner: {
          sendCard: async (build) => {
            nonce = (build("fake:dm") as { token: { nonce: string } }).token.nonce;
            return { ok: true, sent: { chatId: "fake:dm", messageId: msgId } };
          },
        },
        purpose,
        refId,
        choices: ["yes"],
        now: () => NOW,
        render: card,
      });
      assert.ok(r.ok);
      return nonce;
    };
    const unused = await issue("research", "r1", "fake:m1");
    const used = await issue("research", "r1", "fake:m1b");
    assert.equal(useCardToken(d, used, "fake:owner", "yes", NOW), true);
    const otherRef = await issue("research", "r2", "fake:m2");
    const otherPurpose = await issue("skills", "r1", "fake:m3");

    const usedExpiry = getCardToken(d, used)?.expiresAt;
    const otherRefExpiry = getCardToken(d, otherRef)?.expiresAt;
    const otherPurposeExpiry = getCardToken(d, otherPurpose)?.expiresAt;
    const at = new Date(NOW.getTime() + 60_000);

    await resolveOwnerCard({
      db: d,
      out: {
        edit: async () => {
          throw new Error("edit failed");
        },
      },
      purpose: "research",
      refId: "r1",
      chatId: "fake:dm",
      messageId: "fake:m1",
      now: at,
      render: card,
      resolved: "Superseded",
      outcome: "cancelled",
      dmWith: "fake:owner",
      log: () => {},
    });

    assert.equal(getCardToken(d, unused)?.expiresAt, at.toISOString());
    assert.equal(getCardToken(d, used)?.expiresAt, usedExpiry);
    assert.equal(getCardToken(d, otherRef)?.expiresAt, otherRefExpiry);
    assert.equal(getCardToken(d, otherPurpose)?.expiresAt, otherPurposeExpiry);
  });
});
