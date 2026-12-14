// `post_only` groups (T4, T9): only the verified owner is heard there (`/fushi stop`, and an @mention that
// summons FUSHI, handled with the group profile); every other message is dropped as `post-only`. FUSHI
// sends there only on the owner's explicit instruction: the owner session's `post_to_group`, or replies in
// a turn the owner's own message started. Those still pass the group reply checks, the membership check
// and the outbox; every automatic origin (the router's lines, owner notices, a turn not started by the
// owner, progress cards) is refused by the pre-send check. Everything external is a fake.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import { decideAndAudit } from "../src/core/acl/audited.ts";
import { decide, type InboundEvent } from "../src/core/acl/decide.ts";
import { backfill } from "../src/core/adapter/backfill.ts";
import type { AdapterEvent } from "../src/core/adapter/contract.ts";
import { Intake, type OwnerCommands, type RoutedMessage } from "../src/core/adapter/intake.ts";
import { ChatOut, checkBeforeSend } from "../src/core/adapter/membership.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema, PersonaConfig } from "../src/core/config/schema.ts";
import {
  chatCursor,
  type Db,
  insertEpisode,
  insertOutbox,
  insertSession,
  listInbound,
  outboxByKey,
  outboxRow,
  setStopped,
} from "../src/core/registry/index.ts";
import {
  builtinIdentifiers,
  Outbox,
  outboxChatPort,
  ReplyPath,
  SessionReads,
} from "../src/core/replychecks/index.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";
import { migratedRegistry } from "./support/registry.ts";

const NOW = new Date("2026-11-12T10:00:00.000Z");
const HOME = "home";
const OWNER = f("owner");
const ANNOUNCE = f("announce");
const TEAM = f("team");
const ALERTS = f("alertbot");

const acl = aclSchema(["fake"]).parse({
  owner: { id: OWNER, tenantId: f(HOME) },
  chats: [
    { id: TEAM, answer: "everyone", mode: "active" },
    { id: ANNOUNCE, kind: "team", mode: "post_only" },
  ],
  alertSources: [{ id: ALERTS, chats: "all" }],
  cannedReplyForSameTenant: true,
});

function tempDb(): Db {
  const db = migratedRegistry(
    join(mkdtempSync(join(tmpdir(), "fushi-postonly-")), "registry", "fushi.sqlite"),
  );
  setStopped(db, false, "console", NOW);
  return db;
}

const event = (over: Partial<Extract<InboundEvent, { channel: "chat" }>> = {}): InboundEvent => ({
  channel: "chat",
  chatId: ANNOUNCE,
  chatKind: "group",
  senderId: f("bob"),
  senderKind: "user",
  tenantId: f(HOME),
  mentionsBot: false,
  chatHasExternalMembers: false,
  text: "hello",
  ...over,
});

// ---------------------------------------------------------------------------------------------------------

describe("post_only: config", () => {
  const base = { owner: { id: OWNER, tenantId: f(HOME) } };
  const parse = (chat: Record<string, unknown>) => aclSchema(["fake"]).safeParse({ ...base, chats: [chat] });
  const issues = (r: ReturnType<typeof parse>) =>
    r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);

  it("accepts mode post_only without `answer`, with the usual kind and external-members defaults", () => {
    const r = parse({ id: ANNOUNCE, mode: "post_only" });
    assert.ok(r.success);
    assert.deepEqual(r.data.chats[0], {
      id: ANNOUNCE,
      kind: "team",
      allowExternalMembers: false,
      mode: "post_only",
    });
  });

  it("refuses `answer` on a post_only chat, saying why", () => {
    for (const answer of ["everyone", [f("alice")]])
      assert.deepEqual(issues(parse({ id: ANNOUNCE, mode: "post_only", answer })), [
        "chats.0.answer: a post_only chat answers no one: remove `answer`",
      ]);
  });

  it("still requires `answer` for mention and active, and names the modes on a bad one", () => {
    assert.deepEqual(issues(parse({ id: TEAM, mode: "mention" })), [
      "chats.0.answer: who FUSHI answers here: `everyone` or a list of people",
    ]);
    assert.deepEqual(issues(parse({ id: TEAM, mode: "postonly", answer: "everyone" })), [
      "chats.0.mode: mode: mention, active or post_only",
    ]);
    assert.deepEqual(issues(parse({ id: TEAM, answer: "everyone" })), [
      "chats.0.mode: mode: mention, active or post_only",
    ]);
  });

  it("a post_only chat may still be named by an alert source (its alerts are dropped all the same)", () => {
    const r = aclSchema(LARK_ADAPTERS).safeParse({
      owner: { id: "lark:owner", tenantId: "lark:t1" },
      chats: [{ id: "lark:announce", mode: "post_only" }],
      alertSources: [{ id: "lark:alerts", chats: ["lark:announce"] }],
    });
    assert.ok(r.success);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("post_only: inbound", () => {
  it("drops everything else as post-only: others and their @mentions, the owner unmentioned, alerts, bots", () => {
    const cases: InboundEvent[] = [
      event(),
      event({ mentionsBot: true }),
      event({ senderId: OWNER, text: "please post the release note" }),
      event({ senderId: OWNER, text: "/fushi start" }),
      event({ senderId: OWNER, senderKind: "bot", mentionsBot: true }),
      event({ senderId: OWNER, tenantId: f("other-co"), mentionsBot: true }),
      event({ senderId: ALERTS, senderKind: "bot", text: "ALERT checkout 5xx" }),
      event({ senderId: f("cibot"), senderKind: "bot" }),
      event({ tenantId: f("other-co"), mentionsBot: true }),
      event({ chatHasExternalMembers: true, mentionsBot: true }),
    ];
    for (const e of cases)
      assert.deepEqual(decide(e, acl), { kind: "drop", reason: "post-only", cannedReply: false });
  });

  it("the owner's @mention is handled like any group message: the group profile, no command rights", () => {
    assert.deepEqual(decide(event({ senderId: OWNER, mentionsBot: true, text: "summarise MR 12" }), acl), {
      kind: "allow",
      profile: "group",
      outsideContent: false,
      canCommand: false,
      groupKind: "team",
    });
    // The external-members rule holds as in every group.
    assert.deepEqual(
      decide(event({ senderId: OWNER, mentionsBot: true, chatHasExternalMembers: true }), acl),
      {
        kind: "drop",
        reason: "external-members",
        cannedReply: false,
      },
    );
  });

  it("the owner's /fushi stop still reaches the command parser there, as in every allowlisted group", () => {
    for (const text of ["/fushi stop", "/fushi stop all", "/fushi stop 2"])
      assert.deepEqual(decide(event({ senderId: OWNER, text }), acl), {
        kind: "allow",
        profile: "group",
        outsideContent: false,
        canCommand: true,
        groupKind: "team",
      });
    // Not from someone else, a bot or another tenant posing with the owner's ID.
    for (const e of [
      event({ text: "/fushi stop" }),
      event({ senderId: OWNER, senderKind: "bot", text: "/fushi stop" }),
      event({ senderId: OWNER, tenantId: f("other-co"), text: "/fushi stop" }),
    ])
      assert.equal(decide(e, acl).kind, "drop");
  });

  it("property: in a post_only chat, anything but the verified owner's stop or @mention is dropped", () => {
    fc.assert(
      fc.property(
        fc.record({
          senderId: fc.oneof(fc.constantFrom(OWNER, ALERTS, f("bob")), fc.string({ minLength: 1 })),
          senderKind: fc.constantFrom("user" as const, "bot" as const),
          tenantId: fc.oneof(fc.constant(f(HOME)), fc.string({ minLength: 1 })),
          mentionsBot: fc.boolean(),
          chatHasExternalMembers: fc.boolean(),
          text: fc.oneof(fc.constantFrom("/fushi stop", "/fushi start", "hello", "@FUSHI help"), fc.string()),
        }),
        (o) => {
          const d = decide(event(o), acl);
          const owner = o.senderId === OWNER && o.senderKind === "user" && o.tenantId === f(HOME);
          const stop = owner && /^\/fushi\s+stop(?:\s|$)/.test(o.text.trim());
          if (stop) return d.kind === "allow" && d.canCommand;
          if (owner && o.mentionsBot)
            return o.chatHasExternalMembers
              ? d.kind === "drop" && d.reason === "external-members"
              : d.kind === "allow" && d.profile === "group" && !d.canCommand && !d.outsideContent;
          return d.kind === "drop" && d.reason === "post-only" && !d.cannedReply;
        },
      ),
    );
  });

  it("every drop is audited with reason post-only", () => {
    const db = tempDb();
    const audit = new AuditLog(db, { now: () => NOW });
    decideAndAudit(event({ mentionsBot: true }), acl, audit);
    decideAndAudit(event({ senderId: ALERTS, senderKind: "bot" }), acl, audit);
    decideAndAudit(event({ senderId: OWNER, text: "unmentioned" }), acl, audit);
    decideAndAudit(event({ senderId: OWNER, text: "/fushi stop" }), acl, audit);
    const rows = db
      .prepare("SELECT decision, reason FROM audit WHERE kind = 'acl.decision' ORDER BY audit_id")
      .all() as Array<{ decision: string; reason: string }>;
    assert.deepEqual(
      rows.map((r) => [r.decision, r.reason]),
      [
        ["drop", "post-only"],
        ["drop", "post-only"],
        ["drop", "post-only"],
        ["allow", "owner-stop"],
      ],
    );
  });

  function intakeSetup() {
    const db = tempDb();
    const events: AdapterEvent[] = [];
    const adapter = new FakeAdapter({
      store: new RegistryAdapterStore(db),
      sink: (e) => events.push(e),
      now: () => NOW,
    });
    adapter.addGroup("announce", { members: { owner: HOME, bob: HOME } });
    adapter.addGroup("team", { members: { owner: HOME, bob: HOME } });
    adapter.addDm("dm", "owner", HOME);
    const routed: RoutedMessage[] = [];
    const commands: string[] = [];
    const noop = () => {};
    const handlers: OwnerCommands = {
      command: (i) => commands.push(i.text),
      stopAll: noop,
      startAll: noop,
      cardClick: noop,
      groupAdded: noop,
      outsideMemberJoined: noop,
      arrivedWhileAway: noop,
      nonOwnerClicks: noop,
    };
    const audit = new AuditLog(db, { now: () => NOW });
    const intake = new Intake({
      db,
      audit,
      acl: () => acl,
      adapter: () => adapter,
      router: { route: (m) => routed.push(m) },
      commands: handlers,
      approvals: { decide: noop },
      now: () => NOW,
    });
    const run = async () => {
      const out = [];
      for (const e of events.splice(0)) out.push(await intake.handle(e));
      return out;
    };
    return { db, adapter, intake, audit, routed, commands, run };
  }

  it("intake: only the owner's @mention is routed (group profile) and the stop is a command; nothing else is kept", async () => {
    const s = intakeSetup();
    const base = { chat: "announce", tenant: HOME };
    s.adapter.deliverMessage({ ...base, id: "a1", sender: "bob", text: "hello" });
    s.adapter.deliverMessage({ ...base, id: "a2", sender: "bob", text: "@FUSHI help", mentionsBot: true });
    s.adapter.deliverMessage({ ...base, id: "a3", sender: "alertbot", senderKind: "bot", text: "ALERT" });
    s.adapter.deliverMessage({ ...base, id: "a4", sender: "owner", text: "no mention" });
    s.adapter.deliverMessage({
      ...base,
      id: "a5",
      sender: "owner",
      text: "summarise MR 12",
      mentionsBot: true,
    });
    s.adapter.deliverMessage({ ...base, id: "a6", sender: "owner", text: "/fushi stop" });
    assert.deepEqual(await s.run(), ["dropped", "dropped", "dropped", "dropped", "routed", "command"]);
    assert.deepEqual(s.commands, ["/fushi stop"]);
    assert.equal(s.routed.length, 1);
    assert.equal(s.routed[0]?.event.text, "summarise MR 12");
    assert.deepEqual(s.routed[0]?.decision, {
      kind: "allow",
      profile: "group",
      outsideContent: false,
      canCommand: false,
      groupKind: "team",
    });
    assert.equal(listInbound(s.db, {}, 0, 50).length, 0);
    assert.equal(chatCursor(s.db, ANNOUNCE), undefined, "no cursor: the chat is never read back");
  });

  it("the history read at start skips it", async () => {
    const s = intakeSetup();
    s.adapter.postWhileDown({
      chat: "announce",
      id: "d1",
      sender: "bob",
      tenant: HOME,
      text: "@FUSHI while down",
      mentionsBot: true,
      sentAt: new Date(NOW.getTime() - 60_000),
    });
    const summary = await backfill({
      db: s.db,
      acl: () => acl,
      adapter: s.adapter,
      intake: s.intake,
      config: { lookBackMs: 24 * 3_600_000, maxPerChat: 200 },
      until: NOW,
      audit: s.audit,
      now: () => NOW,
    });
    assert.ok(summary);
    assert.equal(
      summary.chats.some((c) => c.chatId === ANNOUNCE),
      false,
    );
    assert.equal(summary.queued, 0);
    assert.equal(
      s.adapter.historyReads.some((r) => r.chat === "announce"),
      false,
    );
    assert.ok(s.adapter.historyReads.some((r) => r.chat === "team"));
  });
});

// ---------------------------------------------------------------------------------------------------------

const ids = builtinIdentifiers(["lark", "fake"]);

/** The real chain: ReplyPath → the outbox chat port → Outbox → ChatOut (membership check) → fake adapter. */
function outSetup(names: Record<string, string> = {}, handles: Record<string, string> = {}) {
  const db = tempDb();
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {}, now: () => NOW });
  adapter.addDm("dm", "owner", HOME);
  adapter.addGroup("announce", { members: { owner: HOME, bob: HOME } });
  adapter.addGroup("team", { members: { owner: HOME, bob: HOME } });
  const refused: string[] = [];
  const chatOut = new ChatOut({
    adapter: () => adapter,
    acl: () => acl,
    onRefused: (_t, _f, r) => refused.push(r),
  });
  let n = 0;
  const audit = new AuditLog(db, { now: () => NOW });
  const make = () =>
    new Outbox({
      db,
      out: chatOut,
      audit,
      resendWithinMs: () => 60 * 60_000,
      now: () => NOW,
      newKey: () => `k${++n}`,
    });
  const outbox = make();
  const port = outboxChatPort(outbox, () => adapter.capabilities, chatOut);
  const reads = new SessionReads({ db, minChars: () => 8 });
  const config = PersonaConfig.parse({}).replies;
  const path = new ReplyPath({
    db,
    chat: () => port,
    reads,
    config: () => config,
    secrets: () => ["s3cr3t-value-123"],
    identifiers: () => ids,
    audit,
    groups: () =>
      acl.chats.map((c) => ({
        chatId: c.id,
        kind: c.kind,
        ...(names[c.id] ? { name: names[c.id] } : {}),
        ...(handles[c.id] ? { handle: handles[c.id] } : {}),
      })),
  });
  const seed = (sessionId: string, chatId: string, profile: "owner" | "group") => {
    insertEpisode(db, { episodeId: `e-${sessionId}`, chatId, at: NOW });
    insertSession(db, {
      sessionId,
      chatId,
      episodeId: `e-${sessionId}`,
      profile,
      model: "m",
      cwd: "/",
      dial: "relaxed",
      at: NOW,
    });
  };
  seed("own", f("dm"), "owner");
  seed("grp", ANNOUNCE, "group");
  const ownerTurn = (ownerInstruction = true) =>
    path.turn({
      sessionId: "own",
      episodeId: "e-own",
      chatId: f("dm"),
      profile: "owner",
      dial: "relaxed",
      voiceOff: false,
      replyTo: f("om_q"),
      ownerInstruction,
      question: false,
    });
  const groupTurn = (ownerInstruction = false) =>
    path.turn({
      sessionId: "grp",
      episodeId: "e-grp",
      chatId: ANNOUNCE,
      profile: "group",
      dial: "light",
      voiceOff: false,
      replyTo: f("om_q"),
      asker: ownerInstruction ? OWNER : f("bob"),
      ownerInstruction,
      question: false,
    });
  const postsTo = (chat: string) =>
    adapter.sent.filter((s) => (s.op === "create" || s.op === "reply") && s.chat === chat);
  return { db, adapter, chatOut, outbox, make, port, path, refused, ownerTurn, groupTurn, postsTo };
}

describe("post_only: outbound", () => {
  it("post_to_group from an owner session on the owner's instruction posts there and shows the owner", async () => {
    const s = outSetup();
    const r = await s.ownerTurn().post({ group: ANNOUNCE, text: "MR 1234 is up for review: retry budget." });
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.equal(s.postsTo("announce").length, 1);
    const dm = s.postsTo("dm");
    assert.equal(dm.length, 1);
    assert.match(JSON.stringify(dm[0]), /Posted to fake:announce: \\"MR 1234 is up for review/);
    // Through the outbox: a row with its idempotency key, marked as the owner's post.
    const row = outboxByKey(s.db, "k1");
    assert.equal(row?.status, "sent");
    assert.equal(row?.ownerInstructed, true);
    assert.equal(row?.chatId, ANNOUNCE);
  });

  it('finds the group by name, a unique part of it or its handle (live bug: "test group" was refused)', async () => {
    const s = outSetup({ [ANNOUNCE]: "test group" }, { [ANNOUNCE]: "test-group" });
    for (const group of ["test group", "Test Group", "'test group'", "test-group", "test"]) {
      const r = await s.ownerTurn().post({ group, text: `hello ${group}` });
      assert.ok(r.ok, `${group}: ${r.ok ? "" : r.reason}`);
    }
    const none = await s.ownerTurn().post({ group: "payments", text: "hi" });
    // Owner decision 2026-12-15: a session's refusal lists allowed groups by ID, never by their names.
    assert.ok(
      !none.ok && none.reason.includes(`not an allowlisted group; allowlisted: `),
      none.ok ? "" : none.reason,
    );
    assert.ok(!none.ok && none.reason.includes(ANNOUNCE) && !/test group|test-group/.test(none.reason));
  });

  it("the post still passes the group reply checks", async () => {
    const s = outSetup();
    const t = s.ownerTurn();
    const code = await t.post({ group: ANNOUNCE, text: "Fix:\n```\nretry()\n```" });
    assert.ok(!code.ok && /^blocked \(code_block\)/.test(code.reason));
    const user = await t.post({ group: ANNOUNCE, text: "user 7301234567890123 hit it" });
    assert.ok(!user.ok && /^blocked \(identifier\)/.test(user.reason));
    assert.equal(s.postsTo("announce").length, 0);
  });

  it("the post still passes the membership check", async () => {
    const s = outSetup();
    const chat = s.adapter.addGroup("announce", { members: { owner: HOME, eve: "other-co" } });
    const outside = await s.ownerTurn().post({ group: ANNOUNCE, text: "MR 1 is up." });
    assert.ok(!outside.ok && /outside-members/.test(outside.reason));
    chat.botIsMember = false;
    s.adapter.addGroup("announce", { members: { owner: HOME } }).botIsMember = false;
    const gone = await s.ownerTurn().post({ group: ANNOUNCE, text: "MR 2 is up." });
    assert.ok(!gone.ok && /bot-not-member/.test(gone.reason));
    assert.equal(s.postsTo("announce").length, 0);
  });

  it("not from an owner session without the owner's own instruction (an alert, someone else's text)", async () => {
    const s = outSetup();
    const r = await s.ownerTurn(false).post({ group: ANNOUNCE, text: "MR 1 is up." });
    assert.ok(!r.ok && /owner's own instruction/.test(r.reason));
    assert.equal(s.postsTo("announce").length, 0);
  });

  it("a turn the owner's @mention started replies there: group profile, reply checks, edits, membership", async () => {
    const s = outSetup();
    // The owner's @mention that started the turn.
    s.adapter.postWhileDown({ chat: "announce", id: "om_q", sender: "owner", tenant: HOME, sentAt: NOW });
    const t = s.groupTurn(true);
    const sent = await t.reply({ text: "MR 12 retries the payment call at most 3 times." });
    assert.ok(sent.ok, sent.ok ? "" : sent.reason);
    const posts = s.postsTo("announce");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.replyTo, "om_q", "a group reply quote-replies the owner's message");
    assert.equal(outboxByKey(s.db, "k1")?.ownerInstructed, true);
    // Group-profile checks: no code snippets, no user-level data.
    const code = await t.reply({ text: "Here:\n```\nretry(3)\n```" });
    assert.ok(!code.ok && /^blocked \(code_block\)/.test(code.reason));
    const user = await t.reply({ text: "user 7301234567890123 hit it" });
    assert.ok(!user.ok && /^blocked \(identifier\)/.test(user.reason));
    // Edits of its own reply pass the pre-send check (and the reply checks again).
    const edited = await t.reply({ edit: "last", text: "MR 12 retries at most 3 times, with backoff." });
    assert.ok(edited.ok, edited.ok ? "" : edited.reason);
    // The membership check still runs before every send.
    s.adapter.addGroup("announce", { members: { owner: HOME, eve: "other-co" } });
    const outside = await s.groupTurn(true).reply({ text: "One more thing." });
    assert.ok(!outside.ok && outside.reason === "outside-members");
    assert.equal(s.postsTo("announce").length, 1);
  });

  it("every automatic origin is refused as post-only: a turn not started by the owner, the router, owner notices", async () => {
    const s = outSetup();
    const g = s.groupTurn();
    const reply = await g.reply({ text: "Here is the summary." });
    assert.ok(!reply.ok && reply.reason === "post-only");
    const react = await g.reply({ form: "react", emoji: "agree" });
    assert.ok(!react.ok && react.reason === "post-only");
    await g.line("fushid's own line");
    const post = await g.post({ group: ANNOUNCE, text: "x" });
    assert.ok(!post.ok && /only the owner's sessions/.test(post.reason));
    // The router's asks and acks, a job's or a watch's message (fushid origin), a follow-up (session
    // origin), an owner notice: none carries the owner's instruction.
    for (const origin of ["fushid", "session", "owner_notice"] as const) {
      const r = await s.outbox.send(
        { kind: "chat", chatId: ANNOUNCE },
        { form: "text", text: "auto" },
        { origin },
      );
      assert.ok(!r.ok && r.reason === "post-only");
      assert.equal(outboxRow(s.db, r.outboxId ?? 0)?.status, "blocked");
    }
    // The same sends to an ordinary allowlisted group go out.
    assert.ok(
      (
        await s.outbox.send(
          { kind: "chat", chatId: TEAM },
          { form: "text", text: "ok" },
          { origin: "fushid" },
        )
      ).ok,
    );
    assert.equal(s.postsTo("team").length, 1);
    assert.equal(s.postsTo("announce").length, 0);
    assert.ok(s.refused.every((r) => r === "post-only"));
  });

  it("progress cards and edits are refused there too", async () => {
    const s = outSetup();
    const open = await s.chatOut.openProgress(ANNOUNCE, { activity: "Reading…" });
    assert.ok(!open.ok && open.reason === "post-only");
    const edit = await s.chatOut.edit(ANNOUNCE, f("om_x"), { form: "text", text: "edited" });
    assert.ok(!edit.ok && edit.reason === "post-only");
  });

  it("the pre-send check: post_only takes only ownerInstructed; other chats ignore it", async () => {
    const s = outSetup();
    const to = (chatId: string) => ({ kind: "chat" as const, chatId });
    assert.deepEqual(await checkBeforeSend(to(ANNOUNCE), acl, s.adapter), { ok: false, reason: "post-only" });
    assert.deepEqual(await checkBeforeSend(to(ANNOUNCE), acl, s.adapter, 0, { ownerInstructed: false }), {
      ok: false,
      reason: "post-only",
    });
    assert.deepEqual(await checkBeforeSend(to(ANNOUNCE), acl, s.adapter, 0, { ownerInstructed: true }), {
      ok: true,
    });
    assert.deepEqual(await checkBeforeSend(to(TEAM), acl, s.adapter), { ok: true });
  });

  it("a resend after a restart keeps the flag: the owner's post goes out, an automatic one stays blocked", async () => {
    const s = outSetup();
    const row = (key: string, ownerInstructed: boolean) =>
      insertOutbox(s.db, {
        key,
        origin: "session",
        chatId: ANNOUNCE,
        target: { kind: "chat", chatId: ANNOUNCE },
        sessionId: "own",
        kind: "text",
        payload: { form: "text", text: key },
        ...(ownerInstructed ? { ownerInstructed } : {}),
        at: NOW,
      });
    const posted = row("owner-post", true);
    const auto = row("auto", false);
    const r = await s.make().resumeAtStart();
    assert.equal(r.resent, 1);
    assert.equal(outboxRow(s.db, posted.outboxId)?.status, "sent");
    assert.equal(outboxRow(s.db, auto.outboxId)?.status, "blocked");
    assert.equal(outboxRow(s.db, auto.outboxId)?.reason, "post-only");
  });

  it("post_to_group is an owner-session tool only", () => {
    assert.ok(FUSHI_TOOLS.owner.includes("post_to_group"));
    assert.ok(!FUSHI_TOOLS.group.includes("post_to_group"));
    assert.ok(!FUSHI_TOOLS.coding.includes("post_to_group"));
  });

  it("source: only the reply path sets ownerInstructed, from the turn's ownerInstruction, set only from the owner's own message", () => {
    const root = join(import.meta.dirname, "..", "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts")) files.push(p);
      }
    };
    walk(root);
    const values = (name: string) => {
      const out: string[] = [];
      for (const file of files) {
        readFileSync(file, "utf8")
          .split("\n")
          .forEach((line, i) => {
            if (/^\s*(?:\/\/|\*|\/\*\*)/.test(line)) return;
            for (const m of line.matchAll(new RegExp(`${name}(\\?)?\\s*:\\s*([^,}\\n]+)`, "g"))) {
              const value = (m[2] ?? "").trim();
              // Type declarations (`?: boolean`, `?: true`), not values: a literal `true` value is reported.
              if (/^boolean\b/.test(value) || (m[1] === "?" && /^true\b/.test(value))) continue;
              out.push(`${relative(root, file)}:${i + 1} ${value}`);
            }
          });
      }
      return out;
    };
    // Every value given to `ownerInstructed` is the turn's own `ownerInstruction` (in the reply path) or a
    // pass-through of the caller's flag or the stored row's: no literal `true`, nothing automatic. T13
    // (owner decision): a job or follow-up the owner set up (`scheduled.ownerSetUp`), a job's card in the
    // group the owner asked the job for (an approval of kind `job`), and that job's destination check.
    const all = values("ownerInstructed");
    // Two literals, both answering the owner's own verified command (fushid parses it, never a model): the
    // ✅ ack fushid puts on it where it was given (T18), a reaction only; and `/fushi send <group>`
    // (safeguards §2.5), which sends the exact message of FUSHI's the owner quote-replied, normalised.
    const acks = all.filter((v) => /^daemon\/compose\.ts:\d+ true$/.test(v));
    assert.equal(acks.length, 2, acks.join("\n"));
    const src = readFileSync(join(root, "daemon", "compose.ts"), "utf8").split("\n");
    const near = (v: string) => {
      const n = Number(/:(\d+) /.exec(v)?.[1]);
      return src.slice(Math.max(0, n - 12), n).join("\n");
    };
    assert.ok(
      acks.some((v) => /form: "ack"/.test(near(v))),
      "the ack",
    );
    assert.ok(
      acks.some((v) => /\/fushi send <group>/.test(near(v))),
      "the forward",
    );
    const flags = all.filter((v) => !acks.includes(v));
    assert.ok(flags.length > 0);
    for (const v of flags)
      assert.match(
        v,
        /^(?:core\/replychecks\/path\.ts:\d+ this\.info\.(?:ownerInstruction|scheduled\.ownerSetUp)|core\/approvals\/desk\.ts:\d+ a\.kind === "job"|daemon\/compose\.ts:\d+ ownerSetUp|\S+ (?:o\??\.ownerInstructed|options\.ownerInstructed|row\.ownerInstructed|r\.owner_instructed === 1))$/,
        v,
      );
    assert.ok(flags.some((v) => /path\.ts:\d+ this\.info\.ownerInstruction$/.test(v)));
    // And the turn's `ownerInstruction` is set in one place: the session manager, from the verified owner's
    // own last message, never an alert.
    const setters = values("ownerInstruction").filter((v) => !/^core\/replychecks\/path\.ts:/.test(v));
    assert.deepEqual(
      setters.map((v) => v.replace(/:\d+ /, " ")),
      [
        "core/sessions/manager.ts live.turn?.out.info.ownerInstruction === true",
        "core/sessions/manager.ts last?.senderIsOwner === true && last.alert !== true && last.scheduled === undefined",
        // A follow-up the turn took is its last message now (followups §2.5): the same rule on it.
        "core/sessions/manager.ts m.senderIsOwner === true && m.alert !== true && m.scheduled === undefined",
      ],
    );
  });
});
