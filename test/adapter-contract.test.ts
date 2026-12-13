// The same contract tests against the fake adapter and the Lark adapter (with a mocked Lark SDK), and the
// genericity §4.1.1 ones (`fits`, an exact `readHistory`, detectors that only add, the mention stand-ins)
// against a minimal fake too: every optional capability off, no extra detectors.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { FAKE_CAPABILITIES, FakeAdapter } from "../src/adapters/fake/index.ts";
import { LarkAdapter } from "../src/adapters/lark/adapter.ts";
import {
  AdapterError,
  type AdapterEvent,
  type Capabilities,
  type ChatAdapter,
  type MessageEvent,
  type OutboundMessage,
  SendRefused,
} from "../src/core/adapter/contract.ts";
import { Intake, type RoutedMessage } from "../src/core/adapter/intake.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { hasMention } from "../src/core/commands/parse.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { type Db, openRegistry, stickerKnown, stickerSightings } from "../src/core/registry/index.ts";
import { codeLine, fencedCodeLine } from "../src/core/replychecks/checks.ts";
import { heldLinks, stripLinkQueries } from "../src/core/replychecks/links.ts";
import { FakeLarkPlatform } from "./support/lark-platform.ts";

const HOME = "tenant_home";

interface Harness {
  prefix: string;
  adapter: ChatAdapter;
  db: Db;
  events: AdapterEvent[];
  addGroup(chat: string, members: Record<string, string>): void;
  /** The bot is removed (the platform tells the adapter). */
  removeBot(chat: string): Promise<void>;
  /** Someone from `tenant` joins (the platform tells the adapter). */
  join(chat: string, person: string, tenant: string): Promise<void>;
  failLookups(chat: string): void;
  /** The platform refuses the next reply in a thread (owner decision 2026-12-13: the core falls back). */
  refuseThreads(): void;
  message(m: {
    id: string;
    chat: string;
    sender: string;
    tenant?: string;
    text?: string;
    sticker?: string;
    dm?: boolean;
    eventId?: string;
  }): Promise<void>;
  thumbsUp(messageId: string, by: string): Promise<void>;
  /** Messages posted (created or replied), as seen by the platform. */
  posts(): number;
  /** Someone posted `text` at `at` (ms) while nobody listened: in the chat's history only. */
  history(m: { id: string; chat: string; sender: string; at: number; text: string }): void;
}

function tempDb(): Db {
  return openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-contract-")), "registry", "fushi.sqlite"));
}

/**
 * Every capability a platform may lack, off: no threads, quotes, cards, buttons, edits, reactions,
 * stickers, notices, pins, history, DMs by person, progress cards or attachment reads, and none of the
 * optional ones (sticker reads, the directory, member names, image sends; other bots' messages as the
 * default, pushed). A membership lookup stays: without it no group is served at all.
 */
const MINIMAL: Capabilities = {
  threads: false,
  quoteReply: false,
  mentions: false,
  cards: false,
  cardButtons: false,
  editInPlace: false,
  reactions: false,
  stickers: false,
  askerOnly: false,
  membershipLookup: true,
  botMenu: false,
  topNotice: false,
  pins: false,
  historyRead: false,
  dmByPersonId: false,
  progressCards: false,
  attachmentRead: false,
  stickerRead: false,
  contactLookup: false,
  memberNames: false,
  botMessagesPushed: true,
  imageSend: false,
};

async function fakeHarness(capabilities?: Capabilities): Promise<Harness> {
  const db = tempDb();
  const events: AdapterEvent[] = [];
  const adapter = new FakeAdapter({
    store: new RegistryAdapterStore(db),
    sink: (e) => events.push(e),
    ...(capabilities ? { capabilities } : {}),
  });
  await adapter.start();
  const id = (p: string) => `fake:${p}`;
  return {
    prefix: "fake",
    adapter,
    db,
    events,
    addGroup: (chat, members) => void adapter.addGroup(chat, { members }),
    removeBot: async (chat) => {
      const c = adapter.chats.get(chat);
      if (c) c.botIsMember = false;
      adapter.deliver({
        type: "bot_removed",
        dedupId: id(`rm-${chat}`),
        receivedAt: new Date().toISOString(),
        chatId: id(chat),
      });
    },
    join: async (chat, person, tenant) => {
      adapter.chats.get(chat)?.members.set(person, tenant);
      adapter.deliver({
        type: "members_added",
        dedupId: id(`join-${chat}-${person}`),
        receivedAt: new Date().toISOString(),
        chatId: id(chat),
        members: [{ id: id(person), tenantId: id(tenant) }],
      });
    },
    failLookups: (chat) => adapter.failLookups.add(chat),
    refuseThreads: () => {
      adapter.refuseThreads = true;
    },
    message: async (m) => {
      if (m.dm && !adapter.chats.has(m.chat)) adapter.addDm(m.chat, m.sender, m.tenant ?? HOME);
      adapter.deliverMessage({
        id: m.id,
        chat: m.chat,
        sender: m.sender,
        tenant: m.tenant ?? HOME,
        text: m.text ?? "",
        ...(m.sticker ? { sticker: m.sticker } : {}),
        ...(m.eventId ? { eventId: m.eventId } : {}),
      });
    },
    thumbsUp: async (messageId, by) => adapter.deliverReaction({ messageId, by, emoji: "thumbsup" }),
    posts: () => adapter.sent.filter((s) => s.op === "create" || s.op === "reply").length,
    history: (m) =>
      void adapter.postWhileDown({
        id: m.id,
        chat: m.chat,
        sender: m.sender,
        tenant: HOME,
        text: m.text,
        sentAt: new Date(m.at),
      }),
  };
}

/** The fake with every optional capability off (`MINIMAL`) and no extra detectors. */
async function minimalHarness(): Promise<Harness> {
  const h = await fakeHarness(MINIMAL);
  // Nothing of the full fake's capabilities is left on.
  for (const k of Object.keys(FAKE_CAPABILITIES) as Array<keyof Capabilities>)
    assert.ok(k in MINIMAL, `MINIMAL sets ${k}`);
  assert.equal(h.adapter.images, undefined);
  assert.equal(h.adapter.extraCodeLines, undefined);
  assert.equal(h.adapter.extraLinks, undefined);
  return h;
}

async function larkHarness(): Promise<Harness> {
  const db = tempDb();
  const events: AdapterEvent[] = [];
  const platform = new FakeLarkPlatform();
  const adapter = new LarkAdapter({
    appId: "cli_0123456789abcdef",
    sdk: platform.sdk(),
    store: new RegistryAdapterStore(db),
    sink: (e) => events.push(e),
  });
  await adapter.start();
  let n = 0;
  return {
    prefix: "lark",
    adapter,
    db,
    events,
    addGroup: (chat, members) =>
      void platform.addGroup(chat, {
        users: Object.entries(members).map(([union, tenant]) => ({ union, name: union, tenant })),
      }),
    removeBot: async (chat) => {
      const c = platform.chats.get(chat);
      if (c) c.botIn = false;
      await platform.deliver("im.chat.member.bot.deleted_v1", { chat_id: chat });
    },
    join: async (chat, person, tenant) => {
      platform.chats.get(chat)?.users.push({ union: person, name: person, tenant });
      await platform.deliver("im.chat.member.user.added_v1", {
        chat_id: chat,
        users: [{ name: person, tenant_key: tenant, user_id: { union_id: person } }],
      });
    },
    failLookups: () => void platform.failing.add("members.isInChat"),
    refuseThreads: () =>
      void platform.failNext.set("message.reply", [{ code: 230071, msg: "no reply in thread" }]),
    message: async (m) =>
      platform.message({
        id: m.id,
        chat: m.chat,
        chatType: m.dm ? "p2p" : "group",
        sender: { union: m.sender, tenant: m.tenant ?? HOME },
        ...(m.sticker
          ? { type: "sticker", content: { file_key: m.sticker } }
          : { content: { text: m.text ?? "" } }),
        ...(m.eventId ? { eventId: m.eventId } : {}),
      }),
    thumbsUp: async (messageId, by) => {
      await platform.deliver("im.message.reaction.created_v1", {
        message_id: messageId,
        reaction_type: { emoji_type: "THUMBSUP" },
        operator_type: "user",
        user_id: { union_id: by },
        action_time: String(++n),
      });
    },
    posts: () => platform.calls.filter((c) => c.api === "message.create" || c.api === "message.reply").length,
    history: (m) =>
      platform.postWhileDown({ id: m.id, chat: m.chat, at: m.at, sender: { union: m.sender }, text: m.text }),
  };
}

function aclFor(prefix: string) {
  const id = (p: string) => `${prefix}:${p}`;
  return aclSchema([prefix]).parse({
    owner: { id: id("on_owner"), tenantId: id(HOME) },
    chats: [
      { id: id("oc_team"), answer: "everyone", mode: "active" },
      { id: id("oc_b"), answer: "everyone", mode: "active" },
      { id: id("oc_fail"), answer: "everyone", mode: "active" },
    ],
  });
}

function wire(h: Harness) {
  const acl = aclFor(h.prefix);
  const audit = new AuditLog(h.db);
  const routed: RoutedMessage[] = [];
  const intake = new Intake({
    db: h.db,
    audit,
    acl: () => acl,
    adapter: () => h.adapter,
    router: { route: (m) => routed.push(m) },
    commands: {
      command: () => {},
      stopAll: () => {},
      startAll: () => {},
      cardClick: () => {},
      groupAdded: () => {},
      outsideMemberJoined: () => {},
      arrivedWhileAway: () => {},
      nonOwnerClicks: () => {},
    },
    approvals: { decide: () => {} },
  });
  const out = new ChatOut({ adapter: () => h.adapter, acl: () => acl });
  const last = () => h.events.at(-1) as AdapterEvent;
  return { acl, intake, out, routed, last, id: (p: string) => `${h.prefix}:${p}` };
}

for (const [name, make] of [
  ["fake", fakeHarness],
  ["lark", larkHarness],
] as const) {
  describe(`adapter contract: ${name}`, () => {
    it("declares a membership lookup and an edit rate", async () => {
      const h = await make();
      assert.equal(h.adapter.capabilities.membershipLookup, true);
      const edit = h.adapter.capabilities.editInPlace;
      assert.ok(edit !== false && edit.minIntervalMs >= 1_000);
      assert.equal(h.adapter.connection().connected, true);
    });

    it("hands the core internal IDs only", async () => {
      const h = await make();
      h.addGroup("oc_team", { on_bob: HOME });
      await h.message({ id: "om_1", chat: "oc_team", sender: "on_bob", text: "hi" });
      const e = h.events.at(-1) as MessageEvent;
      for (const v of [e.dedupId, e.chatId, e.senderId, e.tenantId, e.messageId]) {
        assert.ok(v.startsWith(`${h.prefix}:`), v);
      }
    });

    it("posts a reply only into the chat it came from", async () => {
      const h = await make();
      const { out, id } = wire(h);
      h.addGroup("oc_team", { on_bob: HOME });
      h.addGroup("oc_b", { on_bob: HOME });
      await h.message({ id: "om_q", chat: "oc_team", sender: "on_bob", text: "q" });
      const wrong = await out.send(
        { kind: "chat", chatId: id("oc_b"), replyTo: id("om_q") },
        { form: "text", text: "a" },
      );
      assert.equal(wrong.ok, false);
      assert.equal(h.posts(), 0);
      const right = await out.send(
        { kind: "chat", chatId: id("oc_team"), replyTo: id("om_q") },
        { form: "text", text: "a" },
      );
      assert.ok(right.ok);
      assert.equal(right.sent.chatId, id("oc_team"));
      assert.equal(h.posts(), 1);
    });

    it("a thread the platform refuses comes back as `thread-refused`, for the core to fall back on", async () => {
      const h = await make();
      const { out, id } = wire(h);
      h.addGroup("oc_team", { on_bob: HOME });
      await h.message({ id: "om_q", chat: "oc_team", sender: "on_bob", text: "q" });
      h.refuseThreads();
      const r = await out.send(
        { kind: "chat", chatId: id("oc_team"), replyTo: id("om_q"), inThread: true },
        { form: "text", text: "a" },
      );
      assert.equal(r.ok, false);
      assert.match(r.ok ? "" : r.reason, /^thread-refused: /);
    });

    it("checks membership before every send and doesn't send when it fails or errors", async () => {
      const h = await make();
      const { out, id } = wire(h);
      h.addGroup("oc_team", { on_bob: HOME });
      const send = (chat: string) =>
        out.send({ kind: "chat", chatId: id(chat) }, { form: "text", text: "x" });
      assert.ok((await send("oc_team")).ok);
      await h.join("oc_team", "on_eve", "tenant_other");
      assert.deepEqual(await send("oc_team"), { ok: false, reason: "outside-members" });
      h.addGroup("oc_b", { on_bob: HOME });
      await h.removeBot("oc_b");
      assert.deepEqual(await send("oc_b"), { ok: false, reason: "bot-not-member" });
      h.addGroup("oc_other", { on_bob: HOME });
      assert.deepEqual(await send("oc_other"), { ok: false, reason: "chat-not-allowlisted" });
      h.addGroup("oc_fail", { on_bob: HOME });
      h.failLookups("oc_fail");
      const failed = await send("oc_fail");
      assert.equal(failed.ok, false);
      assert.match(failed.ok ? "" : failed.reason, /^membership-check-failed/);
      assert.deepEqual(await out.send({ kind: "dm", personId: id("on_bob") }, { form: "text", text: "x" }), {
        ok: false,
        reason: "dm-not-owner",
      });
      assert.equal(h.posts(), 1);
    });

    it("dedupes a redelivered event in the registry", async () => {
      const h = await make();
      const { intake } = wire(h);
      h.addGroup("oc_team", { on_bob: HOME });
      await h.message({ id: "om_1", chat: "oc_team", sender: "on_bob", text: "hi", eventId: "ev_same" });
      await h.message({ id: "om_1", chat: "oc_team", sender: "on_bob", text: "hi", eventId: "ev_same" });
      const outcomes = [];
      for (const e of h.events) outcomes.push(await intake.handle(e));
      assert.deepEqual(outcomes, ["routed", "duplicate"]);
    });

    it("records stickers seen in served chats and sends only known ones", async () => {
      const h = await make();
      const { intake, out, id, last } = wire(h);
      h.addGroup("oc_team", { on_bob: HOME });
      await h.message({ id: "om_s", chat: "oc_team", sender: "on_bob", sticker: "stk_1" });
      await intake.handle(last());
      assert.deepEqual(
        stickerSightings(h.db, id("stk_1")).map((s) => [s.chatId, s.messageId, s.sender]),
        [[id("oc_team"), id("om_s"), id("on_bob")]],
      );
      h.addGroup("oc_unlisted", { on_bob: HOME });
      await h.message({ id: "om_t", chat: "oc_unlisted", sender: "on_bob", sticker: "stk_2" });
      assert.equal(await intake.handle(last()), "dropped");
      assert.equal(stickerKnown(h.db, id("stk_2")), false);
      assert.ok(
        (await out.send({ kind: "chat", chatId: id("oc_team") }, { form: "sticker", sticker: id("stk_1") }))
          .ok,
      );
      const unknown = await out.send(
        { kind: "chat", chatId: id("oc_team") },
        { form: "sticker", sticker: id("stk_2") },
      );
      assert.equal(unknown.ok, false);
    });

    it("turns 👍 on a FUSHI reply into a rating", async () => {
      const h = await make();
      const { intake, out, id, last } = wire(h);
      h.addGroup("oc_team", { on_bob: HOME });
      const r = await out.send({ kind: "chat", chatId: id("oc_team") }, { form: "text", text: "answer" });
      assert.ok(r.ok);
      await h.thumbsUp(r.sent.messageId.slice(h.prefix.length + 1), "on_owner");
      const e = last();
      assert.equal(e.type, "rating");
      assert.equal(await intake.handle(e), "rated");
      const row = h.db.prepare("SELECT actor, refs FROM audit WHERE kind = 'chat.rating'").get() as {
        actor: string;
        refs: string;
      };
      assert.equal(row.actor, id("on_owner"));
      assert.deepEqual(JSON.parse(row.refs), {
        chatId: id("oc_team"),
        messageId: r.sent.messageId,
        action: "added",
        byOwner: true,
        rating: "up",
      });
    });

    it("opens, streams into, and collapses a progress card only in a chat it may post to", async () => {
      const h = await make();
      const { out, id } = wire(h);
      h.addGroup("oc_team", { on_bob: HOME });
      assert.ok(h.adapter.capabilities.progressCards !== false);
      const opened = await out.openProgress(id("oc_team"), { activity: "reading a file…" });
      assert.ok(opened.ok);
      const handle = opened.handle;
      assert.equal(handle.chatId, id("oc_team"));
      assert.ok(handle.messageId.startsWith(`${h.prefix}:`));
      assert.deepEqual(await out.updateProgress(handle, { activity: "searching the code…" }), { ok: true });
      const summary = {
        outcome: "done" as const,
        line: "✓ Done · read 1 file · 4 s",
        steps: [{ label: "Read file" }],
        more: 0,
      };
      assert.deepEqual(await out.closeProgress(handle, summary), { ok: true });
      assert.equal((await out.closeProgress(handle, summary)).ok, false, "only an open card can be closed");
      await h.join("oc_team", "on_eve", "tenant_other");
      assert.deepEqual(await out.openProgress(id("oc_team"), { activity: "x" }), {
        ok: false,
        reason: "outside-members",
      });
      h.addGroup("oc_other", { on_bob: HOME });
      assert.deepEqual(await out.openProgress(id("oc_other"), { activity: "x" }), {
        ok: false,
        reason: "chat-not-allowlisted",
      });
    });
  });
}

/** A card none of these platforms takes as one send: ten sections of 11,000 characters each. */
const HUGE: OutboundMessage = {
  form: "details",
  title: "T",
  summary: "S",
  sections: Array.from({ length: 10 }, (_, i) => ({ title: `s${i}`, body: "x".repeat(11_000) })),
};

/** Reply texts the detectors run over: fences, indented code, nested lists, links with queries, prose. */
const PIECES = [
  "plain prose",
  "```",
  "~~~js",
  "    indented code",
  "\tx = 1",
  "- a list item",
  "    - a nested one",
  "> ```",
  "https://a.example/p?q=1#f",
  "see www.b.example/x?y=2 there",
  "c.example?z=3",
  "[t](https://d.example/a?b=1)",
  "inline `code` is fine",
  "",
];
const replyText = fc.array(fc.constantFrom(...PIECES), { maxLength: 8 }).map((ls) => ls.join("\n"));

for (const [name, make] of [
  ["fake", () => fakeHarness()],
  ["lark", larkHarness],
  ["minimal fake", minimalHarness],
] as const) {
  describe(`adapter contract (genericity §4.1.1): ${name}`, () => {
    it("strips the core's mention stand-ins (private-use U+E000 and U+E001) from text", async () => {
      const h = await make();
      h.addGroup("oc_team", { on_bob: HOME });
      await h.message({
        id: "om_pu",
        chat: "oc_team",
        sender: "on_bob",
        text: "a\uE000b\uE0013c \uE0000\uE001 d",
      });
      const e = h.events.at(-1) as MessageEvent;
      assert.equal(e.type, "message");
      assert.doesNotMatch(e.text, /[\uE000\uE001]/u);
      assert.match(e.text, /^ab3c\s+0\s+d$/);
      // So no typed text passes for a mention while a command is parsed.
      assert.equal(hasMention(e.text), false);
    });

    it("`fits` refuses what the platform would, the send refuses it too, and asking sends nothing", async () => {
      const h = await make();
      const { out, id } = wire(h);
      h.addGroup("oc_team", { on_bob: HOME });
      const small: OutboundMessage[] = [
        { form: "text", text: "a short answer" },
        { form: "details", title: "T", summary: "S", sections: [{ title: "a", body: "b" }] },
        { form: "react", on: id("om_x"), emoji: "thanks" },
      ];
      for (const m of small) assert.deepEqual(h.adapter.fits(m), { ok: true }, m.form);
      const no = h.adapter.fits(HUGE);
      assert.equal(no.ok, false);
      assert.ok(!no.ok && no.reason.length > 0);
      // Pure: nothing went out, and the same question gets the same answer.
      assert.deepEqual(h.adapter.fits(HUGE), no);
      assert.equal(h.posts(), 0);
      await assert.rejects(h.adapter.send({ kind: "chat", chatId: id("oc_team") }, HUGE), SendRefused);
      assert.equal(h.posts(), 0);
      const sent = await out.send({ kind: "chat", chatId: id("oc_team") }, { form: "text", text: "fits" });
      assert.ok(sent.ok);
      assert.equal(h.posts(), 1);
    });

    it("`readHistory` is exact to the millisecond; `limit` counts only what was sent in the window", async () => {
      const h = await make();
      h.addGroup("oc_team", { on_bob: HOME });
      const T = Date.parse("2026-11-12T08:00:00.000Z");
      for (const [n, dt] of [
        ["a", 0],
        ["b", 400],
        ["c", 999],
        ["d", 1000],
        ["e", 1500],
      ] as const)
        h.history({ id: `om_${n}`, chat: "oc_team", sender: "on_bob", at: T + dt, text: n });
      const read = (since: number, until: number, o: { limit?: number; order?: "oldest" } = {}) =>
        h.adapter.readHistory(`${h.prefix}:oc_team`, {
          chatKind: "group",
          since: new Date(T + since),
          until: new Date(T + until),
          limit: o.limit ?? 10,
          ...(o.order ? { order: o.order } : {}),
        });
      if (!h.adapter.capabilities.historyRead) {
        await assert.rejects(read(0, 2000), AdapterError);
        return;
      }
      const texts = async (since: number, until: number) =>
        (await read(since, until)).messages.map((m) => m.text);
      assert.deepEqual(await texts(400, 999), ["b", "c"]);
      assert.deepEqual(await texts(1, 1000), ["b", "c", "d"]);
      assert.deepEqual(await texts(999, 999), ["c"]);
      assert.deepEqual(await texts(1001, 1499), []);
      const newest = await read(0, 999, { limit: 1 });
      assert.deepEqual(
        newest.messages.map((m) => m.text),
        ["c"],
      );
      assert.equal(newest.more, true);
      const oldest = await read(401, 1500, { limit: 2, order: "oldest" });
      assert.deepEqual(
        oldest.messages.map((m) => m.text),
        ["c", "d"],
      );
      assert.equal(oldest.more, true);
      for (const m of [...newest.messages, ...oldest.messages]) assert.ok(m.sentAt);
    });

    it("an adapter's detectors only add to the core's: a code line or a link the core finds stays found", async () => {
      const h = await make();
      const a = h.adapter;
      const lines = a.extraCodeLines ? (t: string) => a.extraCodeLines?.(t) ?? [] : undefined;
      const links = a.extraLinks ? (t: string) => a.extraLinks?.(t) ?? [] : undefined;
      fc.assert(
        fc.property(replyText, (t) => {
          const core = fencedCodeLine(t);
          const both = codeLine(t, lines);
          if (core !== undefined) assert.ok(both !== undefined && both.line <= core, t);
          const stripped = stripLinkQueries(t, links);
          assert.ok(stripped.stripped >= stripLinkQueries(t).stripped, t);
          assert.equal(stripLinkQueries(stripped.text).stripped, 0, t);
          assert.ok(heldLinks(t, new Set(), links).changed >= heldLinks(t, new Set()).changed, t);
        }),
      );
    });
  });
}

describe("fake adapter progress card", () => {
  const summary = {
    outcome: "done" as const,
    line: "✓ Done · ran 1 command · 5 s",
    steps: [{ label: "ls" }],
    more: 0,
  };

  it("collapses a closed card to its summary and keeps the message", async () => {
    const h = await fakeHarness();
    const adapter = h.adapter as FakeAdapter;
    h.addGroup("oc_team", { on_bob: HOME });
    const handle = await adapter.openProgress("fake:oc_team", { activity: "running a command…" });
    await adapter.closeProgress(handle, summary);
    const id = handle.messageId.slice("fake:".length);
    assert.deepEqual(adapter.collapsedCards.get(id), summary);
    assert.ok(adapter.messages.has(id), "never removed");
    assert.deepEqual(adapter.progress.at(-1)?.summary, summary);
  });

  it("where the platform can't replace a card, a closed card stays as last shown", async () => {
    const h = await fakeHarness();
    const adapter = h.adapter as FakeAdapter;
    adapter.progressCardUpdate = false;
    h.addGroup("oc_team", { on_bob: HOME });
    const handle = await adapter.openProgress("fake:oc_team", { activity: "running a command…" });
    await adapter.closeProgress(handle, summary);
    const id = handle.messageId.slice("fake:".length);
    assert.equal(adapter.collapsedCards.size, 0);
    assert.ok(adapter.messages.has(id));
    assert.deepEqual(adapter.progress.at(-1), { op: "close", chat: "oc_team", messageId: id });
    await assert.rejects(adapter.closeProgress(handle, summary), /not an open progress card/);
  });
});
