// T9: the reply checks, what sessions read, the reply path (composition limits, edits, forms by dial,
// approvals refused, rewrites and the fallback note, DM→group posts), the outbox (idempotency keys,
// at-most-once, the membership check, the stop flag, drops, the restart resend window) and the episode
// label and summary refresh. Everything external is a fake: the chat platform, the model.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import type { Capabilities, OutboundMessage } from "../src/core/adapter/contract.ts";
import { ChatOut, chatSendAudit } from "../src/core/adapter/membership.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { describe as describeAction } from "../src/core/approvals/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema, PersonaConfig } from "../src/core/config/schema.ts";
import {
  claimOutbox,
  createEpisode,
  type Db,
  getEpisode,
  insertEpisode,
  insertOutbox,
  insertSession,
  markOutboxSent,
  outboxByKey,
  outboxRow,
  recordChatMessage,
  sessionReadHashes,
  setStopped,
  updateSession,
} from "../src/core/registry/index.ts";
import {
  APPROVAL_REFUSAL,
  builtinIdentifiers,
  type ChatPort,
  type ChatSendOptions,
  checkGroupText,
  compileIdentifiers,
  FALLBACK_NOTE,
  fencedCodeLine,
  lineHash,
  mapText,
  normaliseLine,
  Outbox,
  outboxChatPort,
  outboxOut,
  overlapRun,
  POST_CARD_MAX_CHARS,
  postMessage,
  type RepliesConfig,
  ReplyPath,
  SessionReads,
  type TurnInfo,
  textFields,
} from "../src/core/replychecks/index.ts";
import { defang, heldLinks, linkKey, stripLinkQueries } from "../src/core/replychecks/links.ts";
import { EpisodeRefresher, type ModelReply, validateSummary } from "../src/core/routing/index.ts";
import { postKey } from "../src/core/sessions/manager-helpers.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { migratedRegistry } from "./support/registry.ts";

const NOW = new Date("2026-11-12T10:00:00.000Z");
const SECRET = "s3cr3t-value-123";
const DM = "lark:oc_dm";
const GROUP = "lark:oc_group";
const OTHER_GROUP = "lark:oc_oncall";
const ALICE = "lark:alice";
/** The owner approved the post's card (the session manager passes it after the guard released the call). */

const CAPS: Capabilities = {
  threads: true,
  quoteReply: true,
  mentions: true,
  cards: true,
  cardButtons: true,
  editInPlace: { minIntervalMs: 0, maxEdits: 3 },
  reactions: true,
  stickers: true,
  askerOnly: false,
  membershipLookup: true,
  botMenu: false,
  topNotice: false,
  pins: true,
  historyRead: true,
  dmByPersonId: true,
  progressCards: false,
  attachmentRead: false,
};

function tempDb(): Db {
  const db = migratedRegistry(
    join(mkdtempSync(join(tmpdir(), "fushi-replies-")), "registry", "fushi.sqlite"),
  );
  setStopped(db, false, "console", NOW);
  return db;
}

function seed(
  db: Db,
  sessionId: string,
  chatId: string,
  profile: "owner" | "group",
  episodeId = `e-${sessionId}`,
) {
  insertEpisode(db, { episodeId, chatId, at: NOW });
  insertSession(db, {
    sessionId,
    chatId,
    episodeId,
    profile,
    model: "m",
    cwd: "/",
    dial: "relaxed",
    at: NOW,
  });
}

const ids = builtinIdentifiers(["lark", "fake"]);
const groupCtx = (read: Set<string> = new Set()) => ({
  read: (h: string) => read.has(h),
  overlapLines: 3,
  overlapMinChars: 8,
  identifiers: ids,
  secrets: [SECRET],
});

// ---------------------------------------------------------------------------------------------------------

describe("reply checks", () => {
  it("a fenced code block blocks, with its line and what to do instead", () => {
    assert.equal(fencedCodeLine("a\n```go\nx\n```"), 2);
    assert.equal(fencedCodeLine("a\n  ~~~\nx"), 2);
    assert.equal(fencedCodeLine("inline `code` is fine"), undefined);
    const r = checkGroupText("It retries:\n```\nfor i := 0\n```", groupCtx());
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.check === "code_block" && r.line === 2);
    assert.ok(!r.ok && /file:line links/.test(r.reason));
  });

  it("code Lark shows: a fence after a quote or list marker, and a line indented four spaces or a tab", () => {
    assert.equal(fencedCodeLine("a\n> ```js\nx"), 2);
    assert.equal(fencedCodeLine("a\n- ```\nx"), 2);
    assert.equal(fencedCodeLine("a\n> - ~~~\nx"), 2);
    assert.equal(fencedCodeLine("a\n1. ```sh\nx"), 2);
    assert.equal(fencedCodeLine("It retries:\n    for i := 0 {"), 2);
    assert.equal(fencedCodeLine("It retries:\n\tfor i := 0 {"), 2);
    // Nested list items (four spaces a level), short indents and blank indented lines aren't code.
    assert.equal(fencedCodeLine("- a\n    - b\n        1. c\n  d\n    \n> quoted"), undefined);
    const r = checkGroupText("It retries:\n    for i := 0 {", groupCtx());
    assert.ok(!r.ok && r.check === "code_block" && r.line === 2 && /four spaces/.test(r.reason));
  });

  it("N consecutive lines matching what the session read block; short and blank lines neither count nor break", () => {
    const code = [
      "for i := 0; i < maxRetry; i++ {",
      "    if err := pay(ctx, req); err == nil {",
      "        return nil",
      "    }",
      "    time.Sleep(backoff(i))",
    ];
    const read = new Set(
      code.map((l) => lineHash(normaliseLine(l))).filter((_, i) => code[i]?.trim() !== "}"),
    );
    const has = (h: string) => read.has(h);
    // Two matching lines are fine.
    assert.equal(overlapRun(`${code[0]}\n${code[1]}`, has, 3, 8), undefined);
    // Three, with a brace and a blank line between, and list/quote markers and backticks stripped.
    const quoted = [`- \`${code[0]}\``, "", "}", `> ${code[1]}`, `   ${code[2]}   `].join("\n");
    assert.deepEqual(overlapRun(quoted, has, 3, 8), { from: 1, to: 5 });
    // A long line of prose breaks the run.
    const broken = [code[0], "and then it checks the result here", code[1], code[2]].join("\n");
    assert.equal(overlapRun(broken, has, 3, 8), undefined);
    const r = checkGroupText(`${code[0]}\n${code[1]?.trim()}\n${code[4]?.trim()}`, groupCtx(read));
    assert.ok(!r.ok && r.check === "overlap" && /lines 1–3/.test(r.reason));
    // As read, indented by four spaces, Lark shows the lines as code: that check comes first.
    const indented = checkGroupText(`${code[0]}\n${code[1]}\n${code[4]}`, groupCtx(read));
    assert.ok(!indented.ok && indented.check === "code_block" && indented.line === 2);
  });

  it("any three consecutive lines the session read are blocked, wherever they sit (property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z]{8,20}\(\)$/), { minLength: 3, maxLength: 10 }),
        fc.array(fc.stringMatching(/^[A-Z][a-z ]{0,30}\.$/), { maxLength: 4 }),
        fc.nat(),
        (code, prose, at) => {
          const read = new Set(code.map((l) => lineHash(normaliseLine(l))));
          const i = at % (code.length - 2);
          const text = [...prose, ...code.slice(i, i + 3), ...prose].join("\n");
          const r = checkGroupText(text, { ...groupCtx(read), identifiers: [] });
          return !r.ok && r.check === "overlap";
        },
      ),
    );
  });

  it("person-identifying patterns block; dates, times, durations and commit hashes don't", () => {
    for (const [text, value, what] of [
      ["mail bob@corp.example about it", "bob@corp.example", "an email address"],
      ["call +65 9123 4567 now", "+65 9123 4567", "a phone number"],
      ["user 7301234567890123 failed.", "7301234567890123", "a long numeric ID"],
      ["ask lark:ou_abc123", "lark:ou_abc123", "an internal person or chat ID"],
    ] as const) {
      const r = checkGroupText(`Findings:\n${text}`, groupCtx());
      assert.ok(!r.ok && r.check === "identifier" && r.line === 2, text);
      assert.ok(!r.ok && r.reason.includes(what), text);
      assert.ok(!r.ok && !r.reason.includes(value), "the value is never echoed");
    }
    for (const fine of [
      "Back to normal since 2026-11-12 10:42 (+08:00).",
      "p99 412 ms, error rate 2.31%, 1,204,331 requests.",
      "Deployed at a1b2c3d4e5f60718293a4b5c6d7e8f9012345678.",
      "See pay/retry.go:41 at 3f2a91c.",
    ]) {
      assert.deepEqual(checkGroupText(fine, groupCtx()), { ok: true }, fine);
    }
    const extra = compileIdentifiers([{ name: "a conversation ID", regex: "\\bconv-[0-9a-f]{6,}\\b" }]);
    const r = checkGroupText("in conv-a1b2c3d4", { ...groupCtx(), identifiers: [...ids, ...extra] });
    assert.ok(!r.ok && r.reason.includes("a conversation ID"));
  });

  it("a known secret value blocks without being named; short values don't count", () => {
    const r = checkGroupText(`token is ${SECRET} ok`, groupCtx());
    assert.ok(!r.ok && r.check === "secret" && !r.reason.includes(SECRET));
    assert.deepEqual(checkGroupText("the word abc", { ...groupCtx(), secrets: ["abc"] }), { ok: true });
  });
});

describe("session reads", () => {
  it("keeps line hashes of what a session read, persisted and capped, never the text", () => {
    const db = tempDb();
    seed(db, "s1", GROUP, "group");
    const reads = new SessionReads({ db, minChars: () => 8, max: 3 });
    assert.equal(reads.add("s1", "short\nfunc doPay(ctx) error {\n  return retry(ctx)\n"), 2);
    assert.equal(reads.add("s1", "func doPay(ctx) error {\nline three is long\nline four is long"), 1);
    assert.equal(reads.size("s1"), 3);
    const stored = sessionReadHashes(db, "s1");
    assert.equal(stored.length, 3);
    assert.ok(stored.every((h) => /^[0-9a-f]{32}$/.test(h)));
    // A restart (a new instance) reads them back.
    const again = new SessionReads({ db, minChars: () => 8 });
    assert.equal(again.has("s1")(lineHash("return retry(ctx)")), true);
  });
});

// ---------------------------------------------------------------------------------------------------------

class Port implements ChatPort {
  readonly sent: Array<{ chatId: string; message: OutboundMessage; o: ChatSendOptions }> = [];
  readonly edits: Array<{ chatId: string; messageId: string; message: OutboundMessage }> = [];
  caps: Capabilities = CAPS;
  refuse: string | undefined;
  capabilities(): Capabilities {
    return this.caps;
  }
  async send(chatId: string, message: OutboundMessage, o: ChatSendOptions) {
    if (this.refuse) return { ok: false as const, reason: this.refuse };
    this.sent.push({ chatId, message, o });
    const id = message.form === "react" ? message.on : `lark:om_s${this.sent.length}`;
    return { ok: true as const, messageId: id };
  }
  async edit(chatId: string, messageId: string, message: OutboundMessage) {
    this.edits.push({ chatId, messageId, message });
    return true;
  }
  texts(): string[] {
    return this.sent.map((s) => (s.message.form === "text" ? s.message.text : s.message.form));
  }
}

function pathSetup(
  o: Partial<TurnInfo> & {
    config?: Partial<RepliesConfig>;
    read?: string;
    stickerRefusal?: (ref: string, chatId: string) => Promise<string | undefined>;
    now?: () => Date;
    alertPersons?: string[];
  } = {},
) {
  const db = tempDb();
  const profile = o.profile ?? "owner";
  const chatId = o.chatId ?? (profile === "group" ? GROUP : DM);
  seed(db, "s1", chatId, profile === "group" ? "group" : "owner", "e1");
  const port = new Port();
  const reads = new SessionReads({ db, minChars: () => 8 });
  if (o.read) reads.add("s1", o.read);
  const audit = new AuditLog(db, { now: () => NOW });
  const config = { ...PersonaConfig.parse({}).replies, ...o.config };
  const path = new ReplyPath({
    db,
    chat: () => port,
    reads,
    config: () => config,
    secrets: () => [SECRET],
    identifiers: () => ids,
    audit,
    groups: () => [
      { chatId: GROUP, name: "Team", kind: "team" },
      { chatId: OTHER_GROUP, name: "Payments oncall", kind: "oncall" },
    ],
    stickerKnown: (ref) => ref === "lark:st_ok",
    ...(o.stickerRefusal ? { stickerRefusal: o.stickerRefusal } : {}),
    ...(o.now ? { now: o.now } : {}),
    ...(o.alertPersons ? { alertPersons: () => o.alertPersons ?? [] } : {}),
  });
  const turn = () =>
    path.turn({
      sessionId: "s1",
      episodeId: "e1",
      chatId,
      profile,
      dial: o.dial ?? (profile === "group" ? "light" : "relaxed"),
      voiceOff: o.voiceOff ?? false,
      replyTo: "lark:om_q",
      ...(profile === "group" ? { asker: ALICE } : {}),
      ownerInstruction: o.ownerInstruction ?? profile !== "group",
      question: o.question ?? false,
      ...(o.scheduled ? { scheduled: o.scheduled } : {}),
      ...(o.outside ? { outside: o.outside } : {}),
      ...(o.outsideSource ? { outsideSource: o.outsideSource } : {}),
      ...(o.readUrls ? { readUrls: o.readUrls } : {}),
    });
  return { db, port, reads, path, turn, audit };
}

describe("reply path: composition", () => {
  it("the owner's DM takes 3 messages a turn, a group 2; past the limit a DM message is held, a group's refused", async () => {
    const dm = pathSetup();
    const t = dm.turn();
    for (const n of [1, 2, 3]) assert.equal((await t.reply({ text: `beat ${n}` })).ok, true);
    const fourth = await t.reply({ text: "beat 4" });
    assert.deepEqual(fourth, {
      ok: true,
      held: true,
      note: "held: you've used this turn's 3 messages; your latest message goes out when the turn ends",
    });
    assert.equal(dm.port.sent.length, 3);
    // Every session message asks the outbox for the gap; DM messages aren't quote-replies.
    assert.ok(
      dm.port.sent.every((s) => s.o.gapMs === 1500 && s.o.replyTo === undefined && s.o.origin === "session"),
    );

    const g = pathSetup({ profile: "group" });
    const gt = g.turn();
    assert.equal((await gt.reply({ text: "Checkout p99 today: 412 ms." })).ok, true);
    assert.equal((await gt.reply({ text: "Dashboard: see the link." })).ok, true);
    // Groups keep refusing past their limit (owner decision 2026-11-17): nothing is held there.
    const third = await gt.reply({ text: "one more" });
    assert.ok(!third.ok && /^at most 2 messages a turn here/.test(third.reason));
    await gt.end("ok");
    assert.equal(g.port.sent.length, 2, "nothing goes out at the turn's end");
    // Groups quote-reply the asker's message and mention them.
    assert.deepEqual(g.port.sent[0], {
      chatId: GROUP,
      message: { form: "text", text: "Checkout p99 today: 412 ms.", mention: [ALICE] },
      o: { sessionId: "s1", episodeId: "e1", origin: "session", gapMs: 1500, replyTo: "lark:om_q" },
    });
  });

  it("corrections are edits: they don't count, only this thread's messages, the platform's edit cap", async () => {
    const s = pathSetup();
    const t = s.turn();
    const a = await t.reply({ text: "Region A errors: 2.1%" });
    for (const n of [2, 3]) await t.reply({ text: `beat ${n}` });
    // Over the limit, but an edit still works and doesn't count.
    const e = await t.reply({ edit: a.ok ? a.messageId : "", text: "Region A errors: 2.3%" });
    assert.ok(e.ok && /^edited/.test(e.note));
    assert.equal((await t.reply({ edit: "last", text: "beat 3, corrected" })).ok, true);
    assert.deepEqual(
      s.port.edits.map((x) => [x.messageId, x.message]),
      [
        ["lark:om_s1", { form: "text", text: "Region A errors: 2.3%" }],
        ["lark:om_s3", { form: "text", text: "beat 3, corrected" }],
      ],
    );
    // Someone else's message, or one from another thread, can't be edited.
    const other = await t.reply({ edit: "lark:om_someone", text: "x" });
    assert.ok(!other.ok && /edit only a message this thread sent/.test(other.reason));
    // The platform's cap (3 here): two more edits, then refused.
    await t.reply({ edit: "last", text: "v2" });
    await t.reply({ edit: "last", text: "v3" });
    const capped = await t.reply({ edit: "last", text: "v4" });
    assert.ok(!capped.ok && /edited 3 times/.test(capped.reason));
    // A form change through an edit is refused.
    const form = await t.reply({
      edit: "last",
      form: "details",
      title: "T",
      text: "S",
      sections: [{ title: "a", body: "b" }],
    });
    assert.ok(!form.ok && /that message is text/.test(form.reason));
  });

  it("an edit nobody would see goes out as a new message (live: a coding plan rewritten 20 minutes up the chat)", async () => {
    let now = NOW;
    const s = pathSetup({ now: () => now });
    const t = s.turn();
    const plan = await t.reply({ text: "Plan: types, helpers, the event loop." });
    assert.ok(plan.ok);
    // Someone writes below it.
    const below = (at: Date) =>
      recordChatMessage(s.db, {
        chatId: DM,
        messageId: `lark:om_owner_${at.getTime()}`,
        sender: "lark:owner",
        fromFushi: false,
        sentAt: at,
        text: "ok",
      });
    below(new Date(NOW.getTime() + 60_000));
    // Two minutes on, a correction under a newer message is still an edit: it's still being read.
    now = new Date(NOW.getTime() + 2 * 60_000);
    const quick = await t.reply({ edit: "last", text: "Plan: types, helpers, the event loop, follow-ups." });
    assert.ok(quick.ok && /^edited/.test(quick.note));
    assert.equal(s.port.edits.length, 1);
    // Ten minutes on, it goes out as a new message, and the session is told why.
    now = new Date(NOW.getTime() + 10 * 60_000);
    const late = await t.reply({ edit: "last", text: "Step 2 of 6 done: helpers moved." });
    assert.ok(
      late.ok && /sent as a new message: the one you meant to edit is no longer the newest/.test(late.note),
    );
    assert.equal(s.port.edits.length, 1);
    assert.equal(s.port.sent.length, 2);
    // The chat's newest message (the live adapter records FUSHI's own) stays editable however old it is.
    assert.ok(late.ok && late.messageId);
    recordChatMessage(s.db, {
      chatId: DM,
      messageId: late.messageId as string,
      sender: "fushi",
      fromFushi: true,
      sentAt: now,
      text: "Step 2 of 6 done: helpers moved.",
    });
    now = new Date(NOW.getTime() + 30 * 60_000);
    const fix = await t.reply({ edit: "last", text: "Step 2 of 6 done: helpers and types moved." });
    assert.ok(fix.ok && /^edited/.test(fix.note));
    assert.equal(s.port.sent.length, 2);
  });

  it("past the limit only the newest message is held; it goes out once when the turn ends, checked first", async () => {
    const s = pathSetup({ profile: "coding", alertPersons: ["Bob Lee"] });
    const t = s.turn();
    for (let n = 1; n <= 8; n++) await t.reply({ text: `milestone ${n}` });
    const a = await t.reply({ text: "Step 9 is mostly moved" });
    assert.ok(a.ok && a.held && a.messageId === undefined);
    assert.equal(
      a.ok && a.note,
      "held: you've used this turn's 8 messages; your latest message goes out when the turn ends",
    );
    // A held message is checked like any other: a blocked one doesn't replace what is held.
    const blocked = await t.reply({ text: "Asked Bob Lee" });
    assert.ok(!blocked.ok && /^blocked \(alert_person\)/.test(blocked.reason));
    // An edit of "last" is the held message now: it replaces it.
    const b = await t.reply({ edit: "last", text: "Done: pushed, MR opened" });
    assert.ok(b.ok && b.held);
    assert.equal(s.port.edits.length, 0);
    assert.equal(s.port.sent.length, 8, "nothing more goes out during the turn");
    await t.end("ok");
    await t.end("ok");
    assert.deepEqual(s.port.texts().slice(8), ["Done: pushed, MR opened"], "the newest, exactly once");
    assert.equal(t.lastText, "Done: pushed, MR opened");
    const audit = s.db.prepare("SELECT decision FROM audit WHERE kind = 'reply.held'").all() as Array<{
      decision: string;
    }>;
    assert.deepEqual(
      audit.map((r) => r.decision),
      ["sent"],
    );
  });

  it("a held message goes out after an error or the time limit, never after a stop or a kill", async () => {
    for (const [end, out] of [
      ["error", 1],
      ["time limit", 1],
      ["interrupted", 0],
      ["interrupt-then-ok", 0],
    ] as const) {
      const s = pathSetup();
      const t = s.turn();
      for (let n = 1; n <= 4; n++) await t.reply({ text: `beat ${n}` });
      if (end === "interrupt-then-ok") {
        t.interrupt();
        await t.end("ok");
      } else if (end === "time limit") {
        t.interrupt({ keepHeld: true });
        assert.ok(!(await t.reply({ text: "too late" })).ok, "nothing new after the interrupt");
        await t.end("interrupted");
        await t.end("interrupted");
      } else await t.end(end);
      assert.equal(s.port.sent.length, 3 + out, end);
      const audit = s.db.prepare("SELECT decision, reason FROM audit WHERE kind = 'reply.held'").get() as {
        decision: string;
        reason: string | null;
      };
      assert.deepEqual(
        [audit.decision, audit.reason],
        out ? ["sent", null] : ["dropped", "interrupted"],
        end,
      );
    }
  });

  it("an edit nobody would see, past the limit, is held like a new message", async () => {
    let now = NOW;
    const s = pathSetup({ now: () => now });
    const t = s.turn();
    for (let n = 1; n <= 3; n++) await t.reply({ text: `beat ${n}` });
    recordChatMessage(s.db, {
      chatId: DM,
      messageId: "lark:om_owner_late",
      sender: "lark:owner",
      fromFushi: false,
      sentAt: new Date(NOW.getTime() + 60_000),
      text: "ok",
    });
    now = new Date(NOW.getTime() + 10 * 60_000);
    const r = await t.reply({ edit: "last", text: "The result: all tests pass." });
    assert.ok(r.ok && r.held && /^held: you've used this turn's 3 messages/.test(r.note));
    assert.equal(s.port.edits.length, 0);
    assert.equal(s.port.sent.length, 3);
    await t.end("ok");
    assert.equal(s.port.texts().at(-1), "The result: all tests pass.");
  });

  it("a job run past its limit is still refused (its replies are held for the scheduler anyway)", async () => {
    const s = pathSetup();
    const t = s.path.turn({
      sessionId: "s1",
      episodeId: "e1",
      chatId: DM,
      profile: "owner",
      dial: "relaxed",
      voiceOff: false,
      ownerInstruction: false,
      question: false,
      scheduled: { kind: "job", ownerSetUp: true, hold: true },
    });
    for (let n = 1; n <= 3; n++) assert.equal((await t.reply({ text: `r${n}` })).ok, true);
    const fourth = await t.reply({ text: "r4" });
    assert.ok(!fourth.ok && /at most 3 messages a turn here/.test(fourth.reason));
    assert.equal(t.held.length, 3);
    await t.end("ok");
    assert.equal(s.port.sent.length, 0, "the scheduler posts a run's replies, not the turn's end");
  });

  it("a coding session's turn (its whole task) may post 8 messages; others keep 3", async () => {
    const s = pathSetup({ profile: "coding" });
    const t = s.turn();
    assert.equal(t.limit, 8);
    for (let n = 1; n <= 8; n++)
      assert.equal((await t.reply({ text: `milestone ${n}` })).ok, true, `milestone ${n}`);
    assert.equal(s.port.sent.length, 8);
    assert.equal(pathSetup().turn().limit, 3);
  });

  it("an edit that adds a code block to a group message is blocked; the old text stays", async () => {
    const g = pathSetup({ profile: "group" });
    const t = g.turn();
    await t.reply({ text: "It retries twice on a 503 (pay/retry.go:41)." });
    const r = await t.reply({ edit: "last", text: "It retries:\n```go\nfor i := 0; i < 2; i++ {}\n```" });
    assert.ok(!r.ok && /^blocked \(code_block\)/.test(r.reason) && /rewrite 1 of 2/.test(r.reason));
    assert.equal(g.port.edits.length, 0);
  });

  it("`now` (the progress card's status line) gets the DM checks and known secrets; a block is audited without the text", () => {
    const s = pathSetup({ profile: "coding", alertPersons: ["Bob Lee"] });
    const t = s.turn();
    assert.deepEqual(t.checkNow("Moving the tool handlers into manager-tools.ts"), { ok: true });
    const person = t.checkNow("Waiting on bob lee's answer");
    assert.ok(!person.ok && person.check === "alert_person" && /the oncall/.test(person.reason));
    const secret = t.checkNow(`Testing with ${SECRET}`);
    assert.ok(!secret.ok && secret.check === "secret" && !secret.reason.includes(SECRET));
    const rows = s.db
      .prepare("SELECT reason, refs FROM audit WHERE kind = 'note.blocked' ORDER BY audit_id")
      .all() as Array<{ reason: string; refs: string }>;
    assert.deepEqual(
      rows.map((r) => r.reason),
      ["alert_person", "secret"],
    );
    assert.ok(rows.every((r) => !r.refs.includes("bob") && !r.refs.includes(SECRET)));
  });

  it("no content checks in the owner's DM: the owner may see code and IDs", async () => {
    const s = pathSetup({ read: "func doPay(ctx) error {\n  return retry(ctx, req)\n  log.Info(done)" });
    const r = await s.turn().reply({
      text: "```go\nfunc doPay(ctx) error {\n  return retry(ctx, req)\n```\nuser 7301234567890123",
    });
    assert.equal(r.ok, true);
  });
});

describe("reply path: forms", () => {
  it("approvals are cards only fushid makes; acks and the status card are fushid's", async () => {
    const t = pathSetup().turn();
    const a = await t.reply({ form: "approval", text: "approve rm -rf?" });
    assert.ok(!a.ok && a.reason === APPROVAL_REFUSAL);
    for (const form of ["status", "ack", "controls", "setup", "check"]) {
      const r = await t.reply({ form, text: "x" });
      assert.ok(!r.ok && /fushid's own/.test(r.reason), form);
    }
  });

  it("stickers: never in groups (team or oncall), held until the turn ends well, dropped after an error", async () => {
    for (const dial of ["light", "serious"] as const) {
      const g = pathSetup({ profile: "group", dial });
      const r = await g.turn().reply({ form: "sticker", sticker: "lark:st_ok" });
      assert.ok(!r.ok && /stickers aren't sent in groups/.test(r.reason));
    }
    const s = pathSetup();
    const t = s.turn();
    assert.equal((await t.reply({ text: "Recovered at 11:40." })).ok, true);
    const held = await t.reply({ form: "sticker", sticker: "lark:st_ok" });
    assert.ok(held.ok && /held/.test(held.note));
    assert.equal(s.port.sent.length, 1, "the sticker waits for the turn's end");
    assert.ok(!(await t.reply({ form: "sticker", sticker: "lark:st_ok" })).ok, "one a turn");
    await t.end("ok");
    assert.deepEqual(s.port.sent[1]?.message, { form: "sticker", sticker: "lark:st_ok" });

    const e = pathSetup();
    const te = e.turn();
    await te.reply({ text: "Looking." });
    await te.reply({ form: "sticker", sticker: "lark:st_ok" });
    await te.end("error");
    assert.deepEqual(e.port.texts(), ["Looking."], "no sticker after an error");

    const unknown = await pathSetup().turn().reply({ form: "sticker", sticker: "lark:st_nope" });
    assert.ok(!unknown.ok && /sticker library/.test(unknown.reason));
    const serious = await pathSetup({ dial: "serious" })
      .turn()
      .reply({ form: "sticker", sticker: "lark:st_ok" });
    assert.ok(!serious.ok && /serious/.test(serious.reason));
    const off = await pathSetup({ voiceOff: true }).turn().reply({ form: "sticker", sticker: "lark:st_ok" });
    assert.ok(!off.ok && /voice off/.test(off.reason));
    // Never the only answer to a question.
    const q = pathSetup({ question: true });
    const tq = q.turn();
    await tq.reply({ form: "sticker", sticker: "lark:st_ok" });
    await tq.end("ok");
    assert.equal(q.port.sent.length, 0);
  });

  it("stickers: the sticker send rule refuses when asked, and is checked again before the sticker goes out", async () => {
    let rule: string | undefined = "it shows a real person the owner hasn't labelled: it is never sent";
    const asked: Array<[string, string]> = [];
    const s = pathSetup({
      stickerRefusal: async (ref, chatId) => {
        asked.push([ref, chatId]);
        return rule;
      },
    });
    const t = s.turn();
    await t.reply({ text: "Shipped." });
    const r = await t.reply({ form: "sticker", sticker: "lark:st_ok" });
    assert.ok(!r.ok && /never sent/.test(r.reason));
    assert.deepEqual(asked, [["lark:st_ok", DM]]);
    // Allowed when asked, refused by the time the turn ends (the label changed): it stays unsent.
    rule = undefined;
    assert.equal((await t.reply({ form: "sticker", sticker: "lark:st_ok" })).ok, true);
    rule = "it shows a real person who isn't in this group";
    await t.end("ok");
    assert.deepEqual(s.port.texts(), ["Shipped."]);
    // A rule that throws refuses.
    const x = pathSetup({ stickerRefusal: async () => Promise.reject(new Error("db gone")) });
    const r2 = await x.turn().reply({ form: "sticker", sticker: "lark:st_ok" });
    assert.ok(!r2.ok && /couldn't be checked/.test(r2.reason));
  });

  it("reactions: limited by the dial and the style; none with the voice off", async () => {
    const s = pathSetup();
    const t = s.turn();
    assert.equal((await t.reply({ form: "react", emoji: "laugh" })).ok, true);
    assert.deepEqual(s.port.sent[0]?.message, { form: "react", on: "lark:om_q", emoji: "laugh" });
    assert.equal((await t.reply({ form: "react", emoji: "thanks", on: "lark:om_other" })).ok, true);
    assert.ok(!(await t.reply({ form: "react", emoji: "agree" })).ok, "2 a turn in the DM");
    assert.equal(t.messages, 0, "reactions don't count as messages");

    const serious = pathSetup({ profile: "group", dial: "serious" }).turn();
    const laugh = await serious.reply({ form: "react", emoji: "laugh" });
    assert.ok(!laugh.ok && /only agree/.test(laugh.reason));
    assert.equal((await serious.reply({ form: "react", emoji: "agree" })).ok, true);
    assert.ok(!(await serious.reply({ form: "react", emoji: "thanks" })).ok, "1 a turn in a group");

    const off = await pathSetup({ voiceOff: true }).turn().reply({ form: "react", emoji: "agree" });
    assert.ok(!off.ok && /voice off/.test(off.reason));
  });
});

describe("reply path: reply checks and rewrites", () => {
  it("a group reply with user-level data or a known secret is sent back with a reason", async () => {
    const g = pathSetup({ profile: "group" });
    const t = g.turn();
    const id = await t.reply({ text: "The failures are for user 7301234567890123." });
    assert.ok(!id.ok && /^blocked \(identifier\): line 1 holds a long numeric ID/.test(id.reason));
    const sec = await t.reply({ text: `use ${SECRET}` });
    assert.ok(!sec.ok && /^blocked \(secret\)/.test(sec.reason) && !sec.reason.includes(SECRET));
    assert.equal(g.port.sent.length, 0);
    // Audited without the text.
    const audit = JSON.stringify(g.db.prepare("SELECT * FROM audit WHERE kind = 'reply.blocked'").all());
    assert.ok(audit.includes("identifier") && audit.includes("secret"));
    assert.ok(!audit.includes("7301234567890123") && !audit.includes(SECRET));
  });

  it("a group details card is checked in every field: an indented section body, a secret in a section title", async () => {
    const g = pathSetup({ profile: "group" });
    const t = g.turn();
    const base = { form: "details", title: "Retry", text: "It retries on a 503." };
    const code = await t.reply({
      ...base,
      sections: [{ title: "How", body: "It loops:\n    for i := 0 {" }],
    });
    assert.ok(
      !code.ok && /^blocked \(code_block\): code block at line 5/.test(code.reason),
      JSON.stringify(code),
    );
    const secret = await t.reply({ ...base, sections: [{ title: `key ${SECRET}`, body: "fine" }] });
    assert.ok(!secret.ok && /^blocked \(secret\)/.test(secret.reason));
    assert.equal(g.port.sent.length, 0);
  });

  it("textFields lists every string a session's message holds, so no check can miss one", () => {
    const m = {
      form: "details" as const,
      title: "t0",
      summary: "s0",
      sections: [
        { title: "a1", body: "b1" },
        { title: "a2", body: "b2" },
      ],
    };
    const strings: string[] = [];
    const walk = (v: unknown, key?: string) => {
      if (typeof v === "string") {
        if (key !== "form") strings.push(v);
      } else if (Array.isArray(v)) for (const x of v) walk(x);
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
    };
    walk(m);
    assert.deepEqual(textFields(m), strings);
    assert.deepEqual(textFields({ form: "text", text: "x" }), ["x"]);
    assert.deepEqual(
      mapText(m, (x) => x.toUpperCase()),
      {
        form: "details",
        title: "T0",
        summary: "S0",
        sections: [
          { title: "A1", body: "B1" },
          { title: "A2", body: "B2" },
        ],
      },
    );
    // Only the form and its text: a `mention` (fushid's own field) never passes through.
    assert.deepEqual(
      mapText({ form: "text", text: "x", mention: ["all"] } as never, (x) => x),
      {
        form: "text",
        text: "x",
      },
    );
  });

  it("two rewrites, then a fallback note to the asker, and no more replies this turn", async () => {
    const g = pathSetup({
      profile: "group",
      read: "for i := 0; i < maxRetry; i++ {\nif err := pay(ctx, req); err == nil {\nreturn nil // paid",
    });
    const t = g.turn();
    const one = await t.reply({ text: "```\ncode\n```" });
    assert.ok(!one.ok && /rewrite 1 of 2/.test(one.reason));
    const two = await t.reply({
      text: "for i := 0; i < maxRetry; i++ {\nif err := pay(ctx, req); err == nil {\nreturn nil // paid",
    });
    assert.ok(!two.ok && /^blocked \(overlap\)/.test(two.reason) && /rewrite 2 of 2/.test(two.reason));
    const three = await t.reply({ text: "mail bob@corp.example" });
    assert.ok(!three.ok && /blocked 3 times: fushid sent a fallback note/.test(three.reason));
    assert.deepEqual(g.port.sent, [
      {
        chatId: GROUP,
        message: { form: "text", text: FALLBACK_NOTE, mention: [ALICE] },
        o: { sessionId: "s1", episodeId: "e1", origin: "fushid", replyTo: "lark:om_q" },
      },
    ]);
    const after = await t.reply({ text: "It retries twice." });
    assert.ok(!after.ok && /fallback note/.test(after.reason));
  });

  it("a turn that sent nothing, or only edited, posts nothing when it ends (live bug: its end-of-turn note went out)", async () => {
    for (const profile of ["owner", "group"] as const) {
      const quiet = pathSetup({ profile });
      const t = quiet.turn();
      await t.end("ok");
      assert.deepEqual(quiet.port.sent, [], profile);
      assert.equal(t.lastText, "");
    }
    const s = pathSetup();
    const first = s.turn();
    const sent = await first.reply({ text: "mostly, yes." });
    assert.ok(sent.ok && sent.messageId);
    await first.end("ok");
    // The outbox's row for it, as fushid keeps one: the next turn's `edit: "last"` finds it there.
    const row = insertOutbox(s.db, {
      key: "k-first",
      origin: "session",
      chatId: DM,
      target: { kind: "chat", chatId: DM },
      sessionId: "s1",
      episodeId: "e1",
      kind: "text",
      payload: { form: "text", text: "mostly, yes." },
      at: NOW,
    });
    markOutboxSent(s.db, row.outboxId, { chatId: DM, messageId: sent.messageId }, NOW);
    const editOnly = s.turn();
    const edited = await editOnly.reply({ edit: "last", text: "yes, this thread I can." });
    assert.ok(edited.ok && /^edited/.test(edited.note), JSON.stringify(edited));
    assert.equal(editOnly.messages, 0, "an edit is no new message");
    await editOnly.end("ok");
    assert.deepEqual(s.port.texts(), ["mostly, yes."], "nothing new after the edit-only turn");
  });

  it("nothing goes out after the turn, an interrupt, a stop, or the session's stop", async () => {
    const s = pathSetup();
    const t = s.turn();
    t.interrupt();
    assert.ok(!(await t.reply({ text: "x" })).ok);
    const t2 = s.turn();
    setStopped(s.db, true, "console", NOW);
    const r = await t2.reply({ text: "x" });
    assert.ok(!r.ok && r.reason === "FUSHI is stopped");
    setStopped(s.db, false, "console", NOW);
    updateSession(s.db, "s1", { status: "stopped" });
    assert.ok(!(await t2.reply({ text: "x" })).ok);
    assert.equal(s.port.sent.length, 0);
    assert.equal(t2.canSend(), false);
    assert.equal(s.turn().canSend(), false, "the session's stop holds the progress card too");
  });
});

describe("reply path: DM→group posts", () => {
  const read = "func doPay(ctx) error {\n  return retry(ctx, req)\n  log.Info(paid)";

  it("posts on the owner's instruction after the checks, and shows the owner what was posted", async () => {
    const s = pathSetup({ read });
    const t = s.turn();
    const r = await t.post({
      group: "payments oncall",
      text: "Checkout 5xx came from the 10:02 deploy; rolled back at 10:40.",
    });
    // Owner decision 2026-12-15: the session's answer names the group by its ID (its name is its members' words).
    assert.ok(
      r.ok && /posted to the group \S+; the owner was shown/.test(r.note) && !r.note.includes("Payments"),
    );
    assert.equal(s.port.sent[0]?.chatId, OTHER_GROUP);
    assert.deepEqual(s.port.sent[0]?.message, {
      form: "text",
      text: "Checkout 5xx came from the 10:02 deploy; rolled back at 10:40.",
    });
    assert.equal(s.port.sent[1]?.chatId, DM);
    assert.match(s.port.texts()[1] ?? "", /^Posted to "Payments oncall": "Checkout 5xx/);
    assert.equal(s.port.sent[1]?.o.origin, "fushid");
    assert.equal(t.messages, 0, "a post isn't one of the DM's messages");
  });

  it("a post with a secret, a user ID or quoted code is blocked with the reason; after 2 rewrites the owner is told", async () => {
    const s = pathSetup({ read });
    const t = s.turn();
    const a = await t.post({ group: OTHER_GROUP, text: `the key is ${SECRET}` });
    assert.ok(!a.ok && /^blocked \(secret\)/.test(a.reason) && /rewrite 1 of 2/.test(a.reason));
    const b = await t.post({ group: OTHER_GROUP, text: "user 7301234567890123 hit it" });
    assert.ok(!b.ok && /^blocked \(identifier\)/.test(b.reason));
    const c = await t.post({ group: OTHER_GROUP, text: read });
    assert.ok(!c.ok && /blocked 3 times; the owner was told/.test(c.reason));
    assert.deepEqual(s.port.texts(), [
      'Not posted to "Payments oncall": it kept quoting code the session read.',
    ]);
    assert.equal(s.port.sent[0]?.chatId, DM);
  });

  it("only owner sessions, only on the owner's own instruction, only to allowlisted groups", async () => {
    const alert = await pathSetup({ ownerInstruction: false }).turn().post({ group: OTHER_GROUP, text: "x" });
    assert.ok(!alert.ok && /owner's own instruction/.test(alert.reason));
    const group = await pathSetup({ profile: "group" }).turn().post({ group: OTHER_GROUP, text: "x" });
    assert.ok(!group.ok && /only the owner's sessions/.test(group.reason));
    const unknown = await pathSetup().turn().post({ group: "lark:oc_nope", text: "x" });
    // Owner decision 2026-12-15: allowed groups by ID, never their names (their members' words).
    assert.ok(
      !unknown.ok && /allowlisted: lark:/.test(unknown.reason) && !/Team|Payments/.test(unknown.reason),
    );
  });

  it("the Rule of Two (safeguards §2.5): a marked owner session posts to no group, and the turn owes fushid's line", async () => {
    let marked = false;
    const s = pathSetup({ outside: () => marked, outsideSource: () => "web page (WebFetch)" });
    const t = s.turn();
    assert.equal(t.outflowLine, undefined);
    const clean = await t.post({ group: OTHER_GROUP, text: "Deploy is done." });
    assert.ok(clean.ok, clean.ok ? "" : clean.reason);
    marked = true;
    const r = await t.post({ group: OTHER_GROUP, text: "Deploy is done, again." });
    assert.ok(!r.ok);
    assert.match(r.reason, /read outside content \(web page \(WebFetch\)\), so it can't send anything out/);
    assert.match(r.reason, /Write the text as your reply/);
    assert.equal(s.port.sent.filter((x) => x.chatId === OTHER_GROUP).length, 1);
    assert.match(t.outflowLine ?? "", /reply to it with `\/fushi send <group>`/);
  });

  it("a card post: every field checked (code in a section, an ID in the title, a secret in the summary)", async () => {
    const s = pathSetup({ read });
    const t = s.turn();
    const card = {
      group: OTHER_GROUP,
      title: "Deploy status",
      summary: "Done in region A.",
      sections: [{ title: "Rollout", body: "All hosts on v2." }],
    };
    const code = await t.post({
      ...card,
      sections: [{ title: "Rollout", body: "It ran:\n```sh\ndeploy --all\n```" }],
    });
    assert.ok(
      !code.ok && /^blocked \(code_block\): code block at line 5/.test(code.reason),
      JSON.stringify(code),
    );
    const id = await t.post({ ...card, title: "Deploy for user 7301234567890123" });
    assert.ok(!id.ok && /^blocked \(identifier\): line 1 holds a long numeric ID/.test(id.reason));
    const secret = await pathSetup({ read })
      .turn()
      .post({ ...card, summary: `key ${SECRET}` });
    assert.ok(
      !secret.ok && /^blocked \(secret\): line 2/.test(secret.reason) && !secret.reason.includes(SECRET),
    );
    assert.equal(s.port.sent.length, 0, "nothing posted");
  });

  it("a card post goes to the group as a details card; the DM gets fushid's line and the same card", async () => {
    const s = pathSetup({ read });
    const t = s.turn();
    const r = await t.post({
      group: "payments oncall",
      title: " Deploy status ",
      summary: "Done. Dashboard: https://dash.example.test/d/x?var=secret",
      sections: [{ title: "Rollout", body: "All hosts on v2, see https://ci.example.test/run/7#log" }],
    });
    assert.ok(r.ok, JSON.stringify(r));
    const card = {
      form: "details",
      title: "Deploy status",
      summary: "Done. Dashboard: https://dash.example.test/d/x",
      sections: [{ title: "Rollout", body: "All hosts on v2, see https://ci.example.test/run/7" }],
    };
    assert.deepEqual(
      s.port.sent.map((x) => [x.chatId, x.message, x.o.origin]),
      [
        [OTHER_GROUP, card, "session"],
        [DM, { form: "text", text: 'Posted to "Payments oncall":' }, "fushid"],
        [DM, card, "fushid"],
      ],
    );
    assert.equal(t.messages, 0, "neither is one of the DM's messages");
  });

  it("a card post over the size cap, with too many sections, or with text too, is refused, never cut", async () => {
    const s = pathSetup();
    const t = s.turn();
    const long = await t.post({
      group: OTHER_GROUP,
      title: "Status",
      summary: "x".repeat(POST_CARD_MAX_CHARS - "Status".length + 1),
    });
    assert.ok(
      !long.ok && /has 3001 characters; a card post holds at most 3000/.test(long.reason),
      JSON.stringify(long),
    );
    const fits = postMessage({ title: "Status", summary: "x".repeat(POST_CARD_MAX_CHARS - "Status".length) });
    assert.ok(fits.ok);
    const many = await t.post({
      group: OTHER_GROUP,
      title: "Status",
      summary: "s",
      sections: Array.from({ length: 11 }, (_, i) => ({ title: `t${i}`, body: "b" })),
    });
    assert.ok(!many.ok && /at most 10 sections/.test(many.reason));
    const both = await t.post({ group: OTHER_GROUP, text: "x", title: "Status", summary: "s" });
    assert.ok(!both.ok && /either `text` or a card/.test(both.reason));
    const half = await t.post({ group: OTHER_GROUP, title: "Status" });
    assert.ok(!half.ok && /needs `title` and `summary`/.test(half.reason));
    assert.equal(s.port.sent.length, 0);
  });

  it("the Rule of Two: a marked owner session's card post is refused like its text post", async () => {
    const s = pathSetup({ outside: () => true, outsideSource: () => "web page (WebFetch)" });
    const t = s.turn();
    const r = await t.post({ group: OTHER_GROUP, title: "Status", summary: "Done." });
    assert.ok(!r.ok && /so it can't send anything out/.test(r.reason));
    assert.equal(s.port.sent.length, 0);
    assert.match(t.outflowLine ?? "", /\/fushi send <group>/);
  });

  it("the knowledge hold's card shows the whole post; postKey covers every field", () => {
    const input = {
      group: "Team",
      title: "Status",
      summary: "Done.",
      sections: [
        { title: "A", body: "one" },
        { title: "B", body: "two" },
      ],
    };
    const shown = describeAction({ kind: "tool_call", tool: "mcp__fushi__post_to_group", input });
    assert.equal(shown.summary, "Post a card to Team");
    assert.equal(
      shown.detail,
      "To: Team\n\nTitle: Status\n\nSummary: Done.\n\nSection 1: A\none\n\nSection 2: B\ntwo",
    );
    const text = describeAction({
      kind: "tool_call",
      tool: "mcp__fushi__post_to_group",
      input: { group: "Team", text: "Hi" },
    });
    assert.equal(text.detail, "To: Team\n\nHi");
    const key = postKey(input);
    for (const changed of [
      { ...input, group: "Other" },
      { ...input, title: "Status!" },
      { ...input, summary: "Done!" },
      { ...input, sections: [{ title: "A", body: "one" }] },
      {
        ...input,
        sections: [
          { title: "A", body: "one!" },
          { title: "B", body: "two" },
        ],
      },
      {
        ...input,
        sections: [
          { title: "A!", body: "one" },
          { title: "B", body: "two" },
        ],
      },
      { group: "Team", text: "Status" },
    ])
      assert.notEqual(postKey(changed), key, JSON.stringify(changed));
    // Key order and fields the tool doesn't take don't change it.
    assert.equal(
      postKey({
        sections: input.sections.map((x) => ({ body: x.body, title: x.title, x: 1 })),
        summary: "Done.",
        title: "Status",
        group: "Team",
        extra: 1,
      }),
      key,
    );
  });

  it("safeguards §3: link previews: a group reply's and a marked session's DM reply's links lose their queries", async () => {
    const url = "https://dash.example.test/d/x?var=secret#panel";
    const g = pathSetup({ profile: "group" });
    const gr = await g.turn().reply({ text: `Dashboard: ${url}` });
    assert.ok(gr.ok && /query strings and fragments were removed/.test(gr.note), JSON.stringify(gr));
    assert.deepEqual(g.port.texts(), ["Dashboard: https://dash.example.test/d/x"]);
    // The owner's DM from a clean session keeps them; from a marked one (read at the send) it doesn't, and
    // a link it read (here the dashboard) stays a link (safeguards §2.5).
    let marked = false;
    const d = pathSetup({
      outside: () => marked,
      readUrls: () => new Set(["https://dash.example.test/d/x"]),
    });
    const t = d.turn();
    await t.reply({ text: `Dashboard: ${url}` });
    marked = true;
    await t.reply({
      form: "details",
      title: "Links",
      text: `see ${url}`,
      sections: [{ title: "a", body: url }],
    });
    assert.equal(d.port.texts()[0], `Dashboard: ${url}`);
    const details = d.port.sent[1]?.message;
    assert.ok(details?.form === "details");
    assert.equal(details.summary, "see https://dash.example.test/d/x");
    assert.equal(details.sections[0]?.body, "https://dash.example.test/d/x");
  });

  it("stripLinkQueries: schemes, www hosts and bare host paths; never a question's `config.yaml?`", () => {
    const cases: Array<[string, string]> = [
      ["https://a.example.test/p?x=1", "https://a.example.test/p"],
      ["http://a.example.test/#frag", "http://a.example.test/"],
      ["www.example.test/a?b=c done", "www.example.test/a done"],
      ["go to a.example.test/p?leak=1 now", "go to a.example.test/p now"],
      ["did you edit config.yaml?", "did you edit config.yaml?"],
      ["version 1.2.3?x stays", "version 1.2.3?x stays"],
      ["no links here", "no links here"],
    ];
    for (const [input, want] of cases) assert.equal(stripLinkQueries(input).text, want, input);
  });

  it("safeguards §2.5 heldLinks: only links the session read stay; markdown shows its targets", () => {
    const read = new Set(["https://blog.example.org/post", "https://docs.example.org"]);
    const cases: Array<[string, string]> = [
      ["see https://blog.example.org/post", "see https://blog.example.org/post"],
      ["see https://docs.example.org/", "see https://docs.example.org/"],
      ["see https://attacker.example/c2VjcmV0", "see hxxps://attacker[.]example/c2VjcmV0"],
      ["see http://x.example.test/a", "see hxxp://x[.]example[.]test/a"],
      ["see www.attacker.example/x", "see www[.]attacker[.]example/x"],
      ["see attacker.example/c2VjcmV0 now", "see attacker[.]example/c2VjcmV0 now"],
      ["[the post](https://blog.example.org/post)", "the post (https://blog.example.org/post)"],
      ["[here](https://attacker.example/x)", "here (hxxps://attacker[.]example/x)"],
      ["[https://blog.example.org/post](https://blog.example.org/post)", "https://blog.example.org/post"],
      ["did you edit config.yaml? and README.md", "did you edit config.yaml? and README.md"],
      ["version 1.2.3 and Node.js", "version 1.2.3 and Node.js"],
      // The review's bypasses (#32): whatever precedes a host, a port, `_`, a trailing dot, IP literals,
      // other scripts' names, other schemes, and a bare host with no path.
      ["x:evil.com/S", "x:evil[.]com/S"],
      ["@evil.com/S", "@evil[.]com/S"],
      ["..evil.com/S", "..evil[.]com/S"],
      ["evil.com:8443/S", "evil[.]com:8443/S"],
      ["a_b.evil.com/S", "a_b[.]evil[.]com/S"],
      ["evil.com./S", "evil[.]com[.]/S"],
      ["203.0.113.5/S", "203[.]0[.]113[.]5/S"],
      ["[2001:db8::1]:80/S", "[2001[:]db8[:][:]1]:80/S"],
      ["evil.рф/S", "evil[.]рф/S"],
      ["ftp://evil.com/S", "ftp[:]//evil[.]com/S"],
      ["lark://chat/abc", "lark[:]//chat/abc"],
      ["s3cr3t.attacker.example", "s3cr3t[.]attacker[.]example"],
    ];
    for (const [input, want] of cases) assert.equal(heldLinks(input, read).text, want, input);
    assert.equal(heldLinks("no links", read).changed, 0);
    assert.equal(linkKey("https://blog.example.org/post?x=1#f"), "https://blog.example.org/post");
    assert.equal(defang("https://a.b.example/p"), "hxxps://a[.]b[.]example/p");
  });

  it("safeguards §2.5: a marked session's DM reply keeps the links it read, defangs the rest, and says so", async () => {
    const marked = pathSetup({
      outside: () => true,
      outsideSource: () => "web page (WebFetch)",
      readUrls: () => new Set(["https://blog.example.org/post"]),
    });
    const r = await marked
      .turn()
      .reply({ text: "Read https://blog.example.org/post?ref=1 and [this](https://attacker.example/x)." });
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.match(r.ok ? r.note : "", /defanged/);
    const sent = marked.port.sent.at(-1)?.message;
    assert.ok(sent?.form === "text");
    assert.equal(sent.text, "Read https://blog.example.org/post and this (hxxps://attacker[.]example/x).");
    // A clean session's DM reply keeps its links as written.
    const clean = pathSetup();
    const c = await clean.turn().reply({ text: "See [this](https://attacker.example/x?y=1)." });
    assert.ok(c.ok);
    const kept = clean.port.sent.at(-1)?.message;
    assert.ok(kept?.form === "text");
    assert.equal(kept.text, "See [this](https://attacker.example/x?y=1).");
  });

  it("safeguards §2.5: links inside code stay as written only where the adapter says its client doesn't link code", async () => {
    const text =
      "Run `fushi config set packSources.acme ./acme` (see attacker.example/x).\n```\ncurl https://attacker.example/y\n```";
    const marked = (caps: Partial<Capabilities>) => {
      const s = pathSetup({ outside: () => true, readUrls: () => new Set<string>() });
      s.port.caps = { ...CAPS, ...caps };
      return s;
    };
    const sent = async (s: ReturnType<typeof marked>) => {
      const r = await s.turn().reply({ text });
      assert.ok(r.ok, r.ok ? "" : r.reason);
      const m = s.port.sent.at(-1)?.message;
      assert.ok(m?.form === "text");
      return { text: m.text, note: r.note };
    };
    // An adapter that doesn't say, or says its client may link code: code is held like the rest.
    for (const caps of [{}, { linksInCode: true }]) {
      const out = await sent(marked(caps));
      assert.equal(
        out.text,
        "Run `fushi config set packSources[.]acme ./acme` (see attacker[.]example/x).\n```\ncurl hxxps://attacker[.]example/y\n```",
      );
    }
    // One whose client neither links nor previews code: only the link outside code is defanged.
    const out = await sent(marked({ linksInCode: false }));
    assert.equal(
      out.text,
      "Run `fushi config set packSources.acme ./acme` (see attacker[.]example/x).\n```\ncurl https://attacker.example/y\n```",
    );
    assert.match(out.note, /defanged/);
    // A details card's fields go through the same rule.
    const d = marked({ linksInCode: false });
    const r = await d.turn().reply({
      form: "details",
      title: "Setup",
      text: "Run `coding.mrCheckMinutes`",
      sections: [{ title: "Why", body: "See attacker.example/z and `attacker.example/z`" }],
    });
    assert.ok(r.ok, r.ok ? "" : r.reason);
    const card = d.port.sent.at(-1)?.message;
    assert.ok(card?.form === "details");
    assert.equal(card.summary, "Run `coding.mrCheckMinutes`");
    assert.equal(card.sections[0]?.body, "See attacker[.]example/z and `attacker.example/z`");
    // With `strict`: every field held with code treated as prose, for where the adapter shows code as text.
    assert.deepEqual(card.strict, {
      title: "Setup",
      summary: "Run `coding[.]mrCheckMinutes`",
      sections: [{ title: "Why", body: "See attacker[.]example/z and `attacker[.]example/z`" }],
    });
    // Query strings still go inside code: §3's stripping runs first, whatever the code.
    const s3 = marked({ linksInCode: false });
    const r3 = await s3.turn().reply({ text: "Run `curl attacker.example/x?token=abc`" });
    assert.ok(r3.ok, r3.ok ? "" : r3.reason);
    // Where its code links were left as written, the message carries `strict`, the same reply held with
    // code treated as prose: an adapter shows it wherever code doesn't render.
    assert.deepEqual(s3.port.sent.at(-1)?.message, {
      form: "text",
      text: "Run `curl attacker.example/x`",
      strict: "Run `curl attacker[.]example/x`",
    });
    // Not where code was held, nor for a clean session, nor where there was nothing to hold in code.
    const held = marked({});
    await held.turn().reply({ text: "Run `curl attacker.example/x`" });
    assert.equal((held.port.sent.at(-1)?.message as { strict?: string } | undefined)?.strict, undefined);
    const clean = pathSetup();
    clean.port.caps = { ...CAPS, linksInCode: false };
    await clean.turn().reply({ text: "Run `curl attacker.example/x`" });
    assert.equal((clean.port.sent.at(-1)?.message as { strict?: string } | undefined)?.strict, undefined);
    const none = marked({ linksInCode: false });
    await none.turn().reply({ text: "Run `make test`, see attacker.example/x" });
    assert.deepEqual(none.port.sent.at(-1)?.message, {
      form: "text",
      text: "Run `make test`, see attacker[.]example/x",
    });
  });

  it("safeguards §2.5: the strict copy goes with the message: an edit, a job run's held reply, a reply past the limit", async () => {
    const text = "Run `curl attacker.example/x`";
    const want = { form: "text", text, strict: "Run `curl attacker[.]example/x`" };
    const marked = (o: Parameters<typeof pathSetup>[0] = {}) => {
      const s = pathSetup({ outside: () => true, readUrls: () => new Set<string>(), ...o });
      s.port.caps = { ...CAPS, linksInCode: false };
      return s;
    };
    // An edit.
    const e = marked();
    const t = e.turn();
    assert.ok((await t.reply({ text: "first" })).ok);
    const edited = await t.reply({ edit: "last", text });
    assert.ok(edited.ok, edited.ok ? "" : edited.reason);
    assert.deepEqual(e.port.edits.at(-1)?.message, want);
    // A reply past the turn's limit, held to the turn's end.
    for (let n = 2; n <= 3; n++) assert.ok((await t.reply({ text: `beat ${n}` })).ok);
    const over = await t.reply({ text });
    assert.ok(over.ok && over.held);
    await t.end("ok");
    assert.deepEqual(e.port.sent.at(-1)?.message, want);
    // A job run's held reply, posted when the run ends.
    const job = marked({ scheduled: { kind: "job", ownerSetUp: true, hold: true } });
    const jt = job.turn();
    assert.ok((await jt.reply({ text })).ok);
    assert.deepEqual(jt.held, [want]);
    const released = await jt.release(jt.held[0] as (typeof jt.held)[number]);
    assert.ok(released.ok);
    assert.deepEqual(job.port.sent.at(-1)?.message, want);
  });

  it("safeguards §2.5, review B8: without cards a details reply's code is held, its fields being joined into one text", async () => {
    // Each field alone: "```" is an unclosed fence (no code), the summary a closed one. Joined without
    // cards (`planForm`), the title's fence closes on the summary's first line and the URL is prose.
    const req = {
      form: "details",
      title: "```",
      text: "```\nhttps://attacker.example/secret\n```",
      sections: [{ title: "More", body: "`attacker.example/z`" }],
    };
    const send = async (caps: Partial<Capabilities>) => {
      const s = pathSetup({ outside: () => true, readUrls: () => new Set<string>() });
      s.port.caps = { ...CAPS, ...caps };
      const r = await s.turn().reply(req);
      assert.ok(r.ok, r.ok ? "" : r.reason);
      const m = s.port.sent.at(-1)?.message;
      assert.ok(m?.form === "details");
      return m;
    };
    const plain = await send({ linksInCode: false, cards: false });
    assert.equal(plain.summary, "```\nhxxps://attacker[.]example/secret\n```");
    assert.equal(plain.sections[0]?.body, "`attacker[.]example/z`");
    const card = await send({ linksInCode: false, cards: true });
    assert.equal(card.summary, "```\nhttps://attacker.example/secret\n```");
    assert.equal(card.sections[0]?.body, "`attacker.example/z`");
  });

  it("safeguards §3: a group post's links lose their query strings and fragments", async () => {
    const s = pathSetup();
    const r = await s.turn().post({
      group: OTHER_GROUP,
      text: "See https://wiki.example.test/runbook?token=abc#step2 and [this](https://x.example.test/p?d=1).",
    });
    assert.ok(r.ok, r.ok ? "" : r.reason);
    const sent = s.port.sent.find((x) => x.chatId === OTHER_GROUP)?.message;
    assert.ok(sent?.form === "text");
    assert.equal(sent.text, "See https://wiki.example.test/runbook and [this](https://x.example.test/p).");
  });

  it("a membership refusal says why and tells the owner", async () => {
    const s = pathSetup();
    s.port.refuse = "outside-members";
    const r = await s.turn().post({ group: OTHER_GROUP, text: "Rolled back at 10:40." });
    assert.ok(!r.ok && /outside-members/.test(r.reason));
  });
});

// ---------------------------------------------------------------------------------------------------------

const HOME = "home";
const OWNER = f("owner");
const TEAM = f("team");

function outboxSetup(o: { resendMs?: number } = {}) {
  const db = tempDb();
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {}, now: () => NOW });
  adapter.addDm("dm", "owner", HOME);
  adapter.addGroup("team", { members: { owner: HOME, bob: HOME } });
  adapter.addGroup("stranger", { members: { owner: HOME } });
  const acl = aclSchema(["fake"]).parse({
    owner: { id: OWNER, tenantId: f(HOME) },
    chats: [{ id: TEAM, answer: "everyone", mode: "mention" }],
  });
  const refused: string[] = [];
  const out = new ChatOut({
    adapter: () => adapter,
    acl: () => acl,
    onRefused: (_t, _f, r) => refused.push(r),
  });
  const clock = new ManualClock();
  const notes: string[] = [];
  const audit = new AuditLog(db, { now: () => NOW });
  let n = 0;
  const make = () =>
    new Outbox({
      db,
      out,
      audit,
      resendWithinMs: () => o.resendMs ?? 60 * 60_000,
      notifyOwner: (t) => notes.push(t),
      now: () => new Date(NOW.getTime() + clock.now),
      setTimer: clock.setTimer,
      newKey: () => `k${++n}`,
    });
  const posts = () => adapter.sent.filter((s) => s.op === "create" || s.op === "reply");
  return { db, adapter, acl, out, clock, notes, refused, make, outbox: make(), posts };
}

const text = (t: string): OutboundMessage => ({ form: "text", text: t });
const toTeam = { kind: "chat" as const, chatId: TEAM };

describe("outbox", () => {
  it("every send is a row with an idempotency key the platform dedupes on: at most once", async () => {
    const s = outboxSetup();
    const r = await s.outbox.send(toTeam, text("hello"), { origin: "fushid", key: "fixed-key" });
    assert.ok(r.ok);
    const row = outboxByKey(s.db, "fixed-key");
    assert.equal(row?.status, "sent");
    assert.equal(row?.sentRef, r.ok ? r.sent.messageId : "");
    assert.equal(row?.attempts, 1);
    // The same key again: the row is already sent, nothing new goes out.
    const again = await s.outbox.send(toTeam, text("hello"), { origin: "fushid", key: "fixed-key" });
    assert.ok(again.ok && r.ok && again.sent.messageId === r.sent.messageId);
    assert.equal(s.posts().length, 1);
    // A row is claimed once: a second claim of the same row fails.
    const fresh = insertOutbox(s.db, {
      key: "k-x",
      origin: "fushid",
      chatId: TEAM,
      target: toTeam,
      kind: "text",
      payload: text("x"),
      at: NOW,
    });
    assert.equal(claimOutbox(s.db, fresh.outboxId, NOW).ok, true);
    assert.equal(claimOutbox(s.db, fresh.outboxId, NOW).ok, false);
  });

  it("the membership check runs before every send: a failure or an error means nothing is sent", async () => {
    const s = outboxSetup();
    const notListed = await s.outbox.send({ kind: "chat", chatId: f("stranger") }, text("x"), {
      origin: "session",
    });
    assert.ok(!notListed.ok && notListed.reason === "chat-not-allowlisted");
    assert.equal(outboxRow(s.db, notListed.outboxId ?? 0)?.status, "blocked");
    const left = outboxSetup();
    const team = left.adapter.addGroup("team", { members: { owner: HOME } });
    team.botIsMember = false;
    const gone = await left.outbox.send(toTeam, text("x"), { origin: "session" });
    assert.ok(!gone.ok && gone.reason === "bot-not-member");
    s.adapter.addGroup("team", { members: { owner: HOME, eve: "other-co" } });
    const outside = await s.outbox.send(toTeam, text("x"), { origin: "session" });
    assert.ok(!outside.ok && outside.reason === "outside-members");
    const e = outboxSetup();
    e.adapter.failLookups.add("team");
    const err = await e.outbox.send(toTeam, text("x"), { origin: "session" });
    assert.ok(!err.ok && /^membership-check-failed/.test(err.reason));
    assert.equal(outboxRow(e.db, err.outboxId ?? 0)?.status, "blocked");
    assert.equal(s.posts().length + e.posts().length, 0);
  });

  it("keeps a minimum gap between a session's messages in one chat, in order", async () => {
    const s = outboxSetup();
    const a = s.outbox.send(toTeam, text("one"), { origin: "session", gapMs: 1500 });
    const b = s.outbox.send(toTeam, text("two"), { origin: "session", gapMs: 1500 });
    await settle();
    assert.equal(s.posts().length, 1);
    assert.equal(outboxByKey(s.db, "k2")?.status, "pending", "waiting is a pending row");
    await s.clock.advance(1000);
    assert.equal(s.posts().length, 1);
    await s.clock.advance(600);
    await Promise.all([a, b]);
    assert.deepEqual(
      s.posts().map((p) => (p.message.form === "text" ? p.message.text : "")),
      ["one", "two"],
    );
  });

  it("a stop drops waiting sends but not fushid's owner notices; nothing else goes out while stopped", async () => {
    const s = outboxSetup();
    await s.outbox.send(toTeam, text("first"), { origin: "session", gapMs: 1500 });
    const waiting = s.outbox.send(toTeam, text("second"), { origin: "session", gapMs: 1500 });
    await settle();
    // The kill switch's transaction: the flag and the drop together.
    setStopped(s.db, true, "console", NOW);
    assert.equal(s.outbox.dropWaiting("stopped"), 1);
    await s.clock.advance(2000);
    const r = await waiting;
    assert.ok(!r.ok);
    assert.equal(outboxByKey(s.db, "k2")?.status, "dropped");
    assert.equal(outboxByKey(s.db, "k2")?.reason, "stopped");
    // A new session send while stopped is dropped at its claim; an owner notice still goes.
    const later = await s.outbox.send(toTeam, text("late"), { origin: "session" });
    assert.ok(!later.ok && later.reason === "FUSHI is stopped");
    const notice = await s.outbox.send({ kind: "dm", personId: OWNER }, text("Stopped: all of FUSHI."), {
      origin: "owner_notice",
    });
    assert.ok(notice.ok);
    // Edits too: a session's edit is refused, fushid's own "Stopped." and owner notices go through.
    const first = outboxByKey(s.db, "k1");
    const edit = await s.outbox.edit(TEAM, first?.sentRef ?? "", text("first, edited"), {
      origin: "session",
    });
    assert.ok(!edit.ok && edit.reason === "FUSHI is stopped");
    assert.ok(
      (await s.outbox.edit(TEAM, first?.sentRef ?? "", text("Stopped."), { origin: "session", fushid: true }))
        .ok,
    );
    assert.equal(outboxByKey(s.db, "k1")?.edits, 1);
    assert.deepEqual(
      s.posts().map((p) => (p.message.form === "text" ? p.message.text : "")),
      ["first", "Stopped: all of FUSHI."],
    );
  });

  it("a stopped or killed session's waiting sends are dropped and never sent", async () => {
    const s = outboxSetup();
    seed(s.db, "s1", TEAM, "group");
    await s.outbox.send(toTeam, text("a"), { origin: "session", sessionId: "s1", gapMs: 1500 });
    const waiting = s.outbox.send(toTeam, text("b"), { origin: "session", sessionId: "s1", gapMs: 1500 });
    await settle();
    // The session's stop, in its transaction: status and the drop together.
    updateSession(s.db, "s1", { status: "stopped" });
    assert.equal(s.outbox.dropWaiting("session stopped", { sessionId: "s1" }), 1);
    await s.clock.advance(2000);
    assert.ok(!(await waiting).ok);
    assert.equal(outboxByKey(s.db, "k2")?.status, "dropped");
    // A row that reaches its claim after the stop is dropped there too.
    const late = await s.outbox.send(toTeam, text("c"), { origin: "session", sessionId: "s1" });
    assert.ok(!late.ok && late.reason === "the session was stopped");
    assert.equal(s.posts().length, 1);
  });

  it("after a restart: waiting rows under an hour old go out once with their key, older ones are dropped and noted", async () => {
    const s = outboxSetup();
    const at = (minAgo: number) => new Date(NOW.getTime() - minAgo * 60_000);
    insertOutbox(s.db, {
      key: "fresh",
      origin: "session",
      chatId: TEAM,
      target: toTeam,
      kind: "text",
      payload: text("fresh"),
      at: at(20),
    });
    const mid = insertOutbox(s.db, {
      key: "mid-send",
      origin: "session",
      chatId: TEAM,
      target: toTeam,
      kind: "text",
      payload: text("mid"),
      at: at(10),
    });
    insertOutbox(s.db, {
      key: "old",
      origin: "session",
      chatId: TEAM,
      target: toTeam,
      kind: "text",
      payload: text("old"),
      at: at(61),
    });
    // The last fushid died while sending `mid-send`: the platform already has it.
    await s.adapter.send(toTeam, text("mid"), { idempotencyKey: "mid-send" });
    claimOutbox(s.db, mid.outboxId, at(10));
    const before = s.posts().length;
    const r = await s.outbox.resumeAtStart();
    assert.deepEqual(r, { resent: 2, stale: 1, stopped: 0 });
    assert.equal(s.posts().length - before, 1, "the mid-send row isn't posted twice");
    assert.equal(outboxByKey(s.db, "fresh")?.status, "sent");
    assert.equal(outboxByKey(s.db, "mid-send")?.status, "sent");
    assert.equal(outboxByKey(s.db, "old")?.status, "dropped");
    assert.equal(outboxByKey(s.db, "old")?.reason, "stale");
    assert.deepEqual(s.notes, ["1 reply older than an hour wasn't sent after the restart."]);
    // Once per process.
    assert.deepEqual(await s.outbox.resumeAtStart(), { resent: 0, stale: 0, stopped: 0 });
  });

  it("a line sent at start, before the adapter's first connection, waits and goes out at the connect", async () => {
    const s = outboxSetup();
    let up = false;
    const out = new ChatOut({ adapter: () => (up ? s.adapter : undefined), acl: () => s.acl });
    const outbox = new Outbox({
      db: s.db,
      out,
      resendWithinMs: () => 60 * 60_000,
      now: () => NOW,
      setTimer: s.clock.setTimer,
      newKey: () => "early",
    });
    const r = await outbox.send(toTeam, text("v0.3.0 didn't confirm"), { origin: "owner_notice" });
    assert.equal(r.ok, false);
    assert.equal(outboxByKey(s.db, "early")?.status, "pending", "kept, not failed");
    up = true;
    const before = s.posts().length;
    assert.deepEqual(await outbox.resumeAtStart(), { resent: 1, stale: 0, stopped: 0 });
    assert.equal(s.posts().length - before, 1);
    assert.equal(outboxByKey(s.db, "early")?.status, "sent");
  });

  it("a send held for the chat connection is audited held, not refused; once connected, one the adapter can't take is refused", async () => {
    const s = outboxSetup();
    let up = false;
    const audit = new AuditLog(s.db, { now: () => NOW });
    const out = new ChatOut({
      adapter: () => (up ? s.adapter : undefined),
      acl: () => s.acl,
      ...chatSendAudit(audit),
    });
    let n = 0;
    const outbox = new Outbox({
      db: s.db,
      out,
      resendWithinMs: () => 60 * 60_000,
      now: () => NOW,
      setTimer: s.clock.setTimer,
      newKey: () => `line${++n}`,
    });
    const rows = () =>
      (
        s.db
          .prepare("SELECT decision, reason, refs FROM audit WHERE kind = 'chat.send' ORDER BY audit_id")
          .all() as Array<{ decision: string; reason: string; refs: string }>
      ).map((r) => [r.decision, r.reason, JSON.parse(r.refs).form]);
    await outbox.send(toTeam, text("v0.3.0 didn't confirm"), { origin: "owner_notice" });
    assert.equal(outboxByKey(s.db, "line1")?.status, "pending");
    assert.deepEqual(rows(), [["held", "adapter-not-running: waits for the chat connection", "text"]]);
    up = true;
    await outbox.resumeAtStart();
    assert.equal(outboxByKey(s.db, "line1")?.status, "sent", "the held line went out at the connect");
    // After the first connection the outbox doesn't hold: an adapter gone is a real refusal.
    up = false;
    assert.equal((await outbox.send(toTeam, text("late"), { origin: "fushid" })).ok, false);
    assert.equal(outboxByKey(s.db, "line2")?.status, "failed");
    assert.deepEqual(rows().at(-1), ["refused", "adapter-not-running", "text"]);
    // A send past the outbox (no hold asked) is refused as before.
    await out.send(toTeam, text("direct"));
    assert.deepEqual(rows().at(-1), ["refused", "adapter-not-running", "text"]);
    assert.equal(rows().length, 3);
  });

  it("a restart while stopped drops every waiting reply; fresh owner notices still go", async () => {
    const s = outboxSetup();
    setStopped(s.db, true, "console", NOW);
    insertOutbox(s.db, {
      key: "reply",
      origin: "session",
      chatId: TEAM,
      target: toTeam,
      kind: "text",
      payload: text("r"),
      at: NOW,
    });
    insertOutbox(s.db, {
      key: "notice",
      origin: "owner_notice",
      chatId: OWNER,
      target: { kind: "dm", personId: OWNER },
      kind: "text",
      payload: text("FUSHI is stopped."),
      at: NOW,
    });
    assert.deepEqual(await s.outbox.resumeAtStart(), { resent: 1, stale: 0, stopped: 1 });
    assert.equal(outboxByKey(s.db, "reply")?.status, "dropped");
    assert.equal(outboxByKey(s.db, "notice")?.status, "sent");
  });

  it("at start, finished rows past the retention and closed sessions' reads are pruned", async () => {
    const s = outboxSetup();
    seed(s.db, "s1", TEAM, "group");
    new SessionReads({ db: s.db, minChars: () => 8 }).add("s1", "a line that is long enough");
    const old = insertOutbox(s.db, {
      key: "old-sent",
      origin: "fushid",
      chatId: TEAM,
      target: toTeam,
      kind: "text",
      payload: text("x"),
      at: new Date(NOW.getTime() - 40 * 86_400_000),
    });
    s.db
      .prepare("UPDATE outbox SET status = 'sent', updated_at = created_at WHERE outbox_id = ?")
      .run(old.outboxId);
    updateSession(s.db, "s1", { status: "closed" });
    await s.outbox.resumeAtStart();
    assert.equal(outboxByKey(s.db, "old-sent"), undefined);
    assert.deepEqual(sessionReadHashes(s.db, "s1"), []);
  });

  it("a clean shutdown leaves waiting rows pending for the next start", async () => {
    const s = outboxSetup();
    await s.outbox.send(toTeam, text("one"), { origin: "session", gapMs: 1500 });
    const waiting = s.outbox.send(toTeam, text("two"), { origin: "session", gapMs: 1500 });
    await settle();
    s.outbox.close();
    await s.clock.advance(2000);
    assert.ok(!(await waiting).ok);
    assert.equal(outboxByKey(s.db, "k2")?.status, "pending");
    const next = s.make();
    await next.resumeAtStart();
    assert.equal(outboxByKey(s.db, "k2")?.status, "sent");
    assert.equal(s.posts().length, 2);
  });

  it("ports: the session port carries origin, session and gap; the owner-notice port is exempt from a stop", async () => {
    const s = outboxSetup();
    seed(s.db, "s1", TEAM, "group");
    const port = outboxChatPort(s.outbox, () => s.adapter.capabilities);
    const r = await port.send(TEAM, text("hi"), {
      sessionId: "s1",
      episodeId: "e-s1",
      replyTo: undefined as never,
    });
    assert.ok(r.ok);
    const row = outboxByKey(s.db, "k1");
    assert.equal(row?.origin, "session");
    assert.equal(row?.sessionId, "s1");
    assert.equal(row?.episodeId, "e-s1");
    setStopped(s.db, true, "console", NOW);
    assert.equal(await port.edit(TEAM, r.ok ? r.messageId : "", text("hi!")), false);
    const owner = outboxOut(s.outbox, "owner_notice");
    assert.equal((await owner.send({ kind: "dm", personId: OWNER }, text("Stopped."))).ok, true);
  });
});

// ---------------------------------------------------------------------------------------------------------

class FakeModel {
  calls: string[] = [];
  replies: ModelReply[] = [];
  #wait: Promise<void> | undefined;
  #release: (() => void) | undefined;
  hold(): void {
    this.#wait = new Promise((r) => {
      this.#release = r;
    });
  }
  release(): void {
    this.#release?.();
    this.#wait = undefined;
  }
  async decide(input: { prompt: string; timeoutMs: number }): Promise<ModelReply> {
    this.calls.push(input.prompt);
    if (this.#wait) await this.#wait;
    return (
      this.replies.shift() ?? {
        ok: true,
        output: { label: "checkout errors in region A", summary: "5xx since 10:02; rolled back" },
        ms: 5,
        via: "query",
      }
    );
  }
}

describe("episode label and summary refresh", () => {
  function setup() {
    const db = tempDb();
    createEpisode(db, {
      episodeId: "e1",
      chatId: DM,
      label: "why are checkout errors up",
      origin: "message",
      at: NOW,
    });
    recordChatMessage(db, {
      chatId: DM,
      messageId: "m1",
      episodeId: "e1",
      sender: "lark:owner",
      fromFushi: false,
      sentAt: NOW,
      text: "why are checkout errors up in region A?",
    });
    const model = new FakeModel();
    const clock = new ManualClock();
    const refresher = new EpisodeRefresher({
      db,
      model,
      delayMs: 20_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    return { db, model, clock, refresher };
  }

  it("after a turn, the small model refreshes the label and summary; turns in the window are coalesced", async () => {
    const s = setup();
    s.refresher.turnDone({ episodeId: "e1", lastReply: "Looking at region A." });
    s.refresher.turnDone({ episodeId: "e1", lastReply: "It came from the 10:02 deploy." });
    s.refresher.turnDone({ episodeId: "e1", lastReply: "Rolled back." });
    await s.clock.advance(19_000);
    assert.equal(s.model.calls.length, 0, "never before the window ends");
    await s.clock.advance(2_000);
    assert.equal(s.model.calls.length, 1);
    assert.match(s.model.calls[0] ?? "", /Rolled back\./);
    assert.match(s.model.calls[0] ?? "", /why are checkout errors up in region A\?/);
    const ep = getEpisode(s.db, "e1");
    assert.equal(ep?.label, "checkout errors in region A");
    assert.equal(ep?.summary, "5xx since 10:02; rolled back");
  });

  it("a turn that ends while a refresh runs gets exactly one more after it", async () => {
    const s = setup();
    s.model.hold();
    s.refresher.turnDone({ episodeId: "e1", lastReply: "one" });
    await s.clock.advance(20_000);
    assert.equal(s.model.calls.length, 1);
    s.refresher.turnDone({ episodeId: "e1", lastReply: "two" });
    s.refresher.turnDone({ episodeId: "e1", lastReply: "three" });
    s.model.release();
    await s.clock.advance(20_000);
    assert.equal(s.model.calls.length, 2);
    assert.match(s.model.calls[1] ?? "", /three/);
    await s.clock.advance(60_000);
    assert.equal(s.model.calls.length, 2);
  });

  it("on a timeout or bad output the summary is the turn's own last reply and the label stays", async () => {
    const s = setup();
    s.model.replies.push({ ok: false, reason: "timeout", ms: 10_000 });
    s.refresher.turnDone({ episodeId: "e1", lastReply: "Region A recovered at 11:40 after the rollback." });
    await s.clock.advance(20_000);
    const ep = getEpisode(s.db, "e1");
    assert.equal(ep?.label, "why are checkout errors up");
    assert.equal(ep?.summary, "Region A recovered at 11:40 after the rollback.");
    assert.equal(validateSummary({ label: "x", summary: "y", extra: 1 }), undefined);
    assert.equal(validateSummary({ label: "", summary: "y" }), undefined);
    assert.deepEqual(validateSummary({ label: " a ", summary: "b\nc" }), { label: "a", summary: "b c" });
  });

  it("returns at once and stops cleanly", async () => {
    const s = setup();
    const t0 = Date.now();
    s.refresher.turnDone({ episodeId: "e1", lastReply: "x" });
    assert.ok(Date.now() - t0 < 50);
    s.refresher.stop();
    await s.clock.advance(60_000);
    assert.equal(s.model.calls.length, 0);
  });
});
