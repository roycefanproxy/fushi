// The same contract tests against the fake adapter and the Lark adapter (with a mocked Lark SDK).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter } from "../src/adapters/fake/index.ts";
import { LarkAdapter } from "../src/adapters/lark/adapter.ts";
import type { AdapterEvent, ChatAdapter, MessageEvent } from "../src/core/adapter/contract.ts";
import { Intake, type RoutedMessage } from "../src/core/adapter/intake.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { type Db, openRegistry, stickerKnown, stickerSightings } from "../src/core/registry/index.ts";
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
}

function tempDb(): Db {
  return openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-contract-")), "registry", "fushi.sqlite"));
}

async function fakeHarness(): Promise<Harness> {
  const db = tempDb();
  const events: AdapterEvent[] = [];
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: (e) => events.push(e) });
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
  };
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
