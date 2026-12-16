import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as lark from "@larksuiteoapi/node-sdk";
import fc from "fast-check";
import { ACK_EMOJI, FORWARD_READ_TIMEOUT_MS, TOP_NOTICE_RETRY_MS } from "../src/adapters/lark/adapter.ts";
import { POST_MAX_BYTES, postContent, renderCard, stripMentions } from "../src/adapters/lark/cards.ts";
import { JOINER } from "../src/adapters/lark/escape.ts";
import { LarkIdError, toInternal, toPlatform } from "../src/adapters/lark/ids.ts";
import { type HistoryItem, parseCardValue } from "../src/adapters/lark/normalise.ts";
import {
  baseUrl,
  formatSdkLog,
  reachable,
  TokenCache,
  withRequestTimeout,
} from "../src/adapters/lark/sdk.ts";
import { contentText } from "../src/core/adapter/content.ts";
import {
  AdapterError,
  type AdapterEvent,
  type CardToken,
  type ReactionHandle,
  SendRefused,
  ThreadRefused,
} from "../src/core/adapter/contract.ts";
import { ControlsCard } from "../src/core/adapter/controls.ts";
import { FORWARD_CAPS, FORWARD_UNREADABLE } from "../src/core/adapter/forward.ts";
import { ImageReader } from "../src/core/adapter/images.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { OwnerDm } from "../src/core/adapter/owner.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { addOwnerSticker } from "../src/core/registry/chat.ts";
import { controlsCard, stickerKnown } from "../src/core/registry/index.ts";
import { Outbox } from "../src/core/replychecks/outbox.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { png } from "./support/images.ts";
import { FakeLarkPlatform, larkWorld } from "./support/lark-platform.ts";
import { NO_LOOPBACK } from "./support/sandbox.ts";

const NOW = new Date("2026-11-12T10:00:00.000Z");
const HASH = "a".repeat(64);
const NONCE = "b".repeat(32);

async function setup(
  o: {
    mode?: "ready" | "error" | "hang" | "retrying";
    botInfo?: "ok" | "network" | "denied";
    /** Turn the reconnect watch on, with the wall clock following the manual clock. */
    watch?: boolean;
  } = {},
) {
  const links: string[] = [];
  const clock = new ManualClock();
  const w = larkWorld({
    clock,
    link: { connected: () => links.push("connected"), disconnected: (e) => links.push(`disconnected:${e}`) },
    now: o.watch ? () => new Date(NOW.getTime() + clock.now) : () => NOW,
    watch: o.watch ? {} : false,
    random: () => 0.5,
  });
  w.platform.connectMode = o.mode ?? "ready";
  w.platform.botInfoMode = o.botInfo ?? "ok";
  return { ...w, links };
}

async function started(o?: Parameters<typeof setup>[0]) {
  const s = await setup(o);
  await s.adapter.start();
  return s;
}

const msg = (events: AdapterEvent[]) => {
  const e = events.at(-1);
  assert.equal(e?.type, "message");
  return e as Extract<AdapterEvent, { type: "message" }>;
};

function lastData(platform: FakeLarkPlatform): { content: string } {
  const call = platform.calls.at(-1);
  assert.ok(call);
  return call.payload.data as { content: string };
}

describe("Lark IDs", () => {
  it("map to internal IDs and back", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9_\-.]{1,64}$/), (id) => {
        assert.equal(toPlatform(toInternal(id)), id);
        assert.equal(toInternal(id), `lark:${id}`);
      }),
    );
  });

  it("refuse another adapter's ID and odd shapes", () => {
    assert.throws(() => toPlatform("fake:oc_1"), LarkIdError);
    assert.throws(() => toPlatform("lark:"), LarkIdError);
    assert.throws(() => toPlatform("lark:a b"), LarkIdError);
    assert.throws(() => toInternal(""), LarkIdError);
    assert.throws(() => toInternal("x\ny"), LarkIdError);
  });
});

describe("Lark inbound normalisation", () => {
  it("normalises a group message with mentions, removing FUSHI's own mention", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_1",
      chat: "oc_team",
      sender: { union: "on_owner", open: "ou_owner" },
      content: { text: "@_user_1 what about @_user_2 ?" },
      mentions: [
        { key: "@_user_1", open: platform.botOpenId, name: "FUSHI" },
        { key: "@_user_2", union: "on_alice", open: "ou_alice", name: "Alice" },
      ],
    });
    const e = msg(events);
    assert.deepEqual(
      { ...e },
      {
        type: "message",
        dedupId: "lark:message/om_1",
        receivedAt: NOW.toISOString(),
        sentAt: new Date(1700000000000).toISOString(),
        chatId: "lark:oc_team",
        chatKind: "group",
        senderId: "lark:on_owner",
        senderKind: "user",
        tenantId: `lark:${platform.tenant}`,
        messageId: "lark:om_1",
        mentions: ["lark:on_alice"],
        mentionSpans: [{ start: 11, end: 17, id: "lark:on_alice" }],
        mentionsBot: true,
        text: "what about @Alice ?",
        contentType: "text",
        attachments: [],
      },
    );
  });

  it("records each mention's place in the normalised text with its ID, by key, never by name", async () => {
    const { platform, events } = await started();
    const keys = Array.from({ length: 10 }, (_, i) => `@_user_${i + 1}`);
    await platform.message({
      id: "om_spans",
      chat: "oc_team",
      sender: { union: "on_owner", open: "ou_owner" },
      // Two people named Alex, one mention with no union_id, FUSHI's own, a 10th key, odd spacing and a
      // stray marker character in the text.
      content: {
        text: "@_user_1   /fushi allow @_user_2,@_user_3 \uE000 @_user_4  and @_user_10 @_user_2",
      },
      mentions: [
        { key: keys[0] as string, open: platform.botOpenId, name: "FUSHI" },
        { key: keys[1] as string, union: "on_alex1", open: "ou_alex1", name: "Alex" },
        { key: keys[2] as string, union: "on_alex2", open: "ou_alex2", name: "Alex" },
        { key: keys[3] as string, open: "ou_nounion", name: "Nobody  Known" },
        ...keys.slice(4, 9).map((key, i) => ({ key, union: `on_x${i}`, open: `ou_x${i}`, name: `X${i}` })),
        { key: keys[9] as string, union: "on_ten", open: "ou_ten", name: "Ten" },
      ],
    });
    const e = msg(events);
    assert.equal(e.text, "/fushi allow @Alex,@Alex @Nobody Known and @Ten @Alex");
    assert.deepEqual(
      (e.mentionSpans ?? []).map((sp) => [e.text.slice(sp.start, sp.end), sp.id]),
      [
        ["@Alex", "lark:on_alex1"],
        ["@Alex", "lark:on_alex2"],
        ["@Nobody Known", undefined],
        ["@Ten", "lark:on_ten"],
        ["@Alex", "lark:on_alex1"],
      ],
    );
    assert.equal(e.mentionsBot, true);
  });

  it("delivers a group message that doesn't mention FUSHI", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_2",
      chat: "oc_team",
      sender: { union: "on_bob" },
      content: { text: "hi all" },
    });
    const e = msg(events);
    assert.equal(e.mentionsBot, false);
    assert.equal(e.chatKind, "group");
    assert.equal(e.text, "hi all");
  });

  it("carries the thread, quoted message and reply-chain root as internal IDs", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_3",
      chat: "oc_team",
      sender: { union: "on_bob" },
      content: { text: "re" },
      parent: "om_2",
      root: "om_1",
      thread: "omt_9",
    });
    const e = msg(events);
    assert.equal(e.parentId, "lark:om_2");
    assert.equal(e.rootId, "lark:om_1");
    assert.equal(e.threadId, "lark:omt_9");
  });

  it("marks a bot sender as a bot with its platform identity", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_4",
      chat: "oc_oncall",
      sender: { open: "ou_alertbot", type: "app" },
      content: { text: "ALERT error rate" },
    });
    const e = msg(events);
    assert.equal(e.senderKind, "bot");
    assert.equal(e.senderId, "lark:ou_alertbot");
  });

  it("carries the sender's own tenant (another organisation), and fails closed when it is missing", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_5",
      chat: "oc_shared",
      sender: { union: "on_x", tenant: "tenant_other" },
      content: { text: "x" },
    });
    assert.equal(msg(events).tenantId, "lark:tenant_other");
    await platform.message({
      id: "om_6",
      chat: "oc_shared",
      sender: { union: "on_y", tenant: "" },
      content: { text: "y" },
    });
    assert.equal(msg(events).tenantId, "lark:unknown-tenant");
  });

  it("marks a DM, and drops a person without a union ID and FUSHI's own messages", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_7",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner" },
      content: { text: "/fushi help" },
    });
    assert.equal(msg(events).chatKind, "dm");
    const n = events.length;
    await platform.message({
      id: "om_8",
      chat: "oc_team",
      sender: { open: "ou_nounion" },
      content: { text: "x" },
    });
    await platform.message({
      id: "om_9",
      chat: "oc_team",
      sender: { open: platform.botOpenId, type: "app" },
      content: { text: "x" },
    });
    assert.equal(events.length, n);
  });

  it("flattens a rich-text post and keeps stickers and images as references", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_10",
      chat: "oc_team",
      sender: { union: "on_bob" },
      type: "post",
      content: {
        title: "Title",
        content: [
          [
            { tag: "at", user_id: "@_user_1", user_name: "FUSHI" },
            { tag: "text", text: " see " },
            { tag: "a", text: "dash", href: "https://example.test/d" },
          ],
          [{ tag: "img", image_key: "img_1" }],
        ],
      },
      mentions: [{ key: "@_user_1", open: platform.botOpenId, name: "FUSHI" }],
    });
    const post = msg(events);
    assert.equal(post.text, "Title\nsee dash (https://example.test/d)");
    assert.equal(post.mentionsBot, true);
    assert.deepEqual(post.attachments, [{ kind: "image", ref: "lark:om_10/img_1" }]);
    await platform.message({
      id: "om_11",
      chat: "oc_team",
      sender: { union: "on_bob" },
      type: "sticker",
      content: { file_key: "stk_1" },
    });
    assert.deepEqual(msg(events).sticker, { ref: "lark:stk_1" });
  });

  it("normalises bot added, bot removed and people joining", async () => {
    const { platform, events } = await started();
    await platform.deliver("im.chat.member.bot.added_v1", {
      chat_id: "oc_new",
      operator_id: { union_id: "on_bob" },
      operator_tenant_key: platform.tenant,
      external: false,
      name: "FUSHI",
    });
    assert.deepEqual(events.at(-1), {
      type: "bot_added",
      dedupId: "lark:ev_1",
      receivedAt: NOW.toISOString(),
      chatId: "lark:oc_new",
      tenantId: `lark:${platform.tenant}`,
      chatIsExternal: false,
      addedBy: "lark:on_bob",
    });
    await platform.deliver("im.chat.member.user.added_v1", {
      chat_id: "oc_new",
      users: [{ name: "Eve", tenant_key: "tenant_other", user_id: { union_id: "on_eve" } }],
    });
    assert.deepEqual((events.at(-1) as Extract<AdapterEvent, { type: "members_added" }>).members, [
      { id: "lark:on_eve", tenantId: "lark:tenant_other" },
    ]);
    await platform.deliver("im.chat.member.bot.deleted_v1", {
      chat_id: "oc_new",
      operator_id: { union_id: "on_bob" },
    });
    assert.equal(events.at(-1)?.type, "bot_removed");
  });

  it("turns 👍/👎 on FUSHI's own messages into ratings, other reactions into reactions, and ignores the rest", async () => {
    const { platform, events, adapter } = await started();
    const sent = await adapter.send(
      { kind: "chat", chatId: "lark:oc_team" },
      { form: "text", text: "answer" },
    );
    const id = toPlatform(sent.messageId);
    await platform.deliver("im.message.reaction.created_v1", {
      message_id: id,
      reaction_type: { emoji_type: "THUMBSUP" },
      operator_type: "user",
      user_id: { union_id: "on_owner" },
    });
    assert.deepEqual(events.at(-1), {
      type: "rating",
      dedupId: "lark:ev_1",
      receivedAt: NOW.toISOString(),
      chatId: "lark:oc_team",
      messageId: sent.messageId,
      action: "added",
      raterId: "lark:on_owner",
      rating: "up",
    });
    await platform.deliver("im.message.reaction.deleted_v1", {
      message_id: id,
      reaction_type: { emoji_type: "ThumbsDown" },
      operator_type: "user",
      user_id: { union_id: "on_owner" },
    });
    const down = events.at(-1) as Extract<AdapterEvent, { type: "rating" }>;
    assert.equal(down.rating, "down");
    assert.equal(down.action, "removed");
    await platform.deliver("im.message.reaction.created_v1", {
      message_id: id,
      reaction_type: { emoji_type: "LAUGH" },
      operator_type: "user",
      user_id: { union_id: "on_owner" },
    });
    assert.equal(events.at(-1)?.type, "reaction");
    const n = events.length;
    await platform.deliver("im.message.reaction.created_v1", {
      message_id: "om_someone_elses",
      reaction_type: { emoji_type: "THUMBSUP" },
      operator_type: "user",
      user_id: { union_id: "on_owner" },
    });
    await platform.deliver("im.message.reaction.created_v1", {
      message_id: id,
      reaction_type: { emoji_type: "THUMBSUP" },
      operator_type: "app",
      user_id: { union_id: "on_bot" },
    });
    assert.equal(events.length, n);
  });

  it("normalises a card button click and ignores buttons that aren't FUSHI's", async () => {
    const { platform, events } = await started();
    const value = { fushi: "1", p: "approval", r: "appr_1", h: HASH, n: NONCE, c: "approve" };
    await platform.deliver("card.action.trigger", {
      operator: { union_id: "on_owner", open_id: "ou_owner", tenant_key: platform.tenant },
      action: { tag: "button", value },
      context: { open_message_id: "om_card", open_chat_id: "oc_dm" },
      token: "t",
    });
    assert.deepEqual(events.at(-1), {
      type: "card_action",
      dedupId: "lark:ev_1",
      receivedAt: NOW.toISOString(),
      chatId: "lark:oc_dm",
      messageId: "lark:om_card",
      actorId: "lark:on_owner",
      tenantId: `lark:${platform.tenant}`,
      value: { purpose: "approval", refId: "appr_1", hash: HASH, nonce: NONCE, choice: "approve" },
    });
    const n = events.length;
    for (const bad of [
      { ...value, fushi: undefined },
      { ...value, h: "short" },
      { ...value, p: "deploy" },
      "x",
    ]) {
      await platform.deliver("card.action.trigger", {
        operator: { union_id: "on_owner" },
        action: { tag: "button", value: bad },
        context: { open_message_id: "om_card", open_chat_id: "oc_dm" },
      });
    }
    assert.equal(events.length, n);
    assert.equal(parseCardValue(value)?.choice, "approve");
  });

  it("normalises a bot-menu click", async () => {
    const { platform, events } = await started();
    await platform.deliver("application.bot.menu_v6", {
      operator: { operator_name: "Owner", operator_id: { union_id: "on_owner", open_id: "ou_owner" } },
      event_key: "fushi_stop",
      timestamp: 1700000000,
    });
    assert.deepEqual(events.at(-1), {
      type: "bot_menu",
      dedupId: "lark:ev_1",
      receivedAt: NOW.toISOString(),
      actorId: "lark:on_owner",
      tenantId: `lark:${platform.tenant}`,
      key: "fushi_stop",
    });
  });

  it("lets no platform ID leave the adapter", async () => {
    const { platform, events, adapter } = await started();
    await platform.message({
      id: "om_20",
      chat: "oc_team",
      sender: { union: "on_bob", open: "ou_bob" },
      content: { text: "@_user_1 hi" },
      mentions: [{ key: "@_user_1", union: "on_alice", open: "ou_alice", name: "Alice" }],
      parent: "om_19",
      root: "om_18",
      thread: "omt_1",
    });
    const sent = await adapter.send(
      { kind: "chat", chatId: "lark:oc_team", replyTo: "lark:om_20" },
      { form: "text", text: "ok" },
    );
    await platform.deliver("im.message.reaction.created_v1", {
      message_id: toPlatform(sent.messageId),
      reaction_type: { emoji_type: "THUMBSUP" },
      operator_type: "user",
      user_id: { union_id: "on_bob", open_id: "ou_bob" },
    });
    await platform.deliver("im.chat.member.bot.added_v1", {
      chat_id: "oc_x",
      operator_id: { union_id: "on_bob", open_id: "ou_bob" },
    });
    await platform.deliver("card.action.trigger", {
      operator: { union_id: "on_bob", open_id: "ou_bob" },
      action: { value: { fushi: "1", p: "stop", r: "s1", h: HASH, n: NONCE, c: "stop" } },
      context: { open_message_id: "om_card", open_chat_id: "oc_team" },
    });
    assert.equal(events.length, 4);
    const json = JSON.stringify([...events, sent]).replace(/lark:[A-Za-z0-9_\-./=+]+/g, "");
    assert.doesNotMatch(json, /\b(om|oc|on|ou|omt|ev)_/);
  });
});

describe("Lark connection and reconnect", () => {
  it("reports connected once the long connection is ready", async () => {
    const { adapter, links, platform } = await started();
    assert.deepEqual(adapter.connection(), { connected: true });
    assert.deepEqual(links, ["connected"]);
    assert.equal(platform.connections.length, 1);
  });

  it("reports a drop and the SDK's own reconnect", async () => {
    const { adapter, links, platform } = await started();
    platform.conn.callbacks.onReconnecting();
    assert.deepEqual(adapter.connection(), { connected: false, error: "reconnecting" });
    platform.conn.callbacks.onReconnected();
    assert.deepEqual(adapter.connection(), { connected: true });
    assert.deepEqual(links, ["connected", "disconnected:reconnecting", "connected"]);
  });

  it("after the SDK gives up, reconnects with exponential backoff", async () => {
    const { adapter, links, platform, clock } = await started();
    platform.connectMode = "error";
    platform.conn.callbacks.onError(new Error("gave up"));
    assert.equal(platform.connections[0]?.closed, true);
    assert.deepEqual(adapter.connection(), { connected: false, error: "gave up" });
    assert.deepEqual(clock.pending, [1_000]);
    await clock.advance(1_000);
    assert.equal(platform.connections.length, 2);
    // The second attempt fails too: the next wait doubles.
    assert.deepEqual(clock.pending, [2_000]);
    platform.connectMode = "ready";
    await clock.advance(2_000);
    assert.equal(platform.connections.length, 3);
    assert.deepEqual(adapter.connection(), { connected: true });
    assert.deepEqual(links, [
      "connected",
      "disconnected:gave up",
      "disconnected:handshake failed",
      "connected",
    ]);
    // A success resets the backoff.
    platform.conn.callbacks.onError(new Error("again"));
    assert.deepEqual(clock.pending, [1_000]);
  });

  it("ignores callbacks of a connection it already replaced", async () => {
    const { adapter, platform, clock } = await started();
    const old = platform.conn;
    old.callbacks.onError(new Error("gone"));
    await clock.advance(1_000);
    assert.deepEqual(adapter.connection(), { connected: true });
    old.callbacks.onReconnecting();
    assert.deepEqual(adapter.connection(), { connected: true });
  });

  it("start returns not connected when the first attempt fails, and keeps retrying", async () => {
    const { adapter, clock, platform } = await setup({ botInfo: "network" });
    await adapter.start();
    assert.equal(adapter.connection().connected, false);
    assert.match(adapter.connection().error ?? "", /bot info/);
    platform.botInfoMode = "ok";
    await clock.advance(1_000);
    assert.deepEqual(adapter.connection(), { connected: true });
  });

  it("start returns after the first-connect timeout while the handshake hangs", async () => {
    const { adapter, clock } = await setup({ mode: "hang" });
    let done = false;
    const p = adapter.start().then(() => {
      done = true;
    });
    await settle();
    assert.equal(done, false);
    await clock.advance(5_000);
    await p;
    assert.equal(adapter.connection().connected, false);
  });

  it("start fails on rejected credentials instead of retrying forever", async () => {
    const { adapter, clock } = await setup({ botInfo: "denied" });
    await assert.rejects(adapter.start(), /Lark code 99991663/);
    assert.deepEqual(clock.pending, []);
  });

  it("stop closes the connection and cancels the retry", async () => {
    const { adapter, platform, clock } = await started();
    platform.conn.callbacks.onError(new Error("x"));
    await adapter.stop();
    assert.deepEqual(clock.pending, []);
    await clock.advance(10_000);
    assert.equal(platform.connections.length, 1);
    assert.equal(adapter.connection().connected, false);
  });

  describe("the reconnect watch", () => {
    const forced = (logs: string[]) => logs.filter((l) => l.startsWith("lark: reconnecting now"));
    const live = (platform: FakeLarkPlatform) => platform.connections.filter((c) => !c.closed);

    it("on a wake while disconnected, reconnects at once instead of waiting for the SDK", async () => {
      const { adapter, platform, clock, logs, links } = await started({ watch: true });
      // The lid closes; the SDK noticed the drop and waits for its own next try (up to ~2 min).
      platform.connectMode = "retrying";
      platform.conn.sdkStatus = { connected: false, attempting: false };
      platform.conn.callbacks.onReconnecting();
      platform.reachable = false;
      await clock.sleep(2 * 60 * 60_000);
      // The first tick after the wake (timers stood still while asleep) is two hours late: reconnect now,
      // without waiting for the reachability check.
      platform.connectMode = "ready";
      await clock.advance(5_000);
      assert.deepEqual(adapter.connection(), { connected: true });
      assert.equal(platform.connections.length, 2);
      assert.deepEqual(forced(logs), ["lark: reconnecting now (wake: asleep 7205 s)"]);
      assert.deepEqual(links, ["connected", "disconnected:reconnecting", "connected"]);
      assert.equal(live(platform).length, 1, "the old client is closed first");
    });

    it("on a wake while the SDK still calls the connection open, keeps it after a nap and replaces it after a sleep", async () => {
      const { adapter, platform, clock, logs, links } = await started({ watch: true });
      await clock.sleep(30_000);
      await clock.advance(5_000);
      assert.equal(platform.connections.length, 1);
      assert.ok(logs.includes("lark: woke (asleep 35 s); the long connection is still up"));
      // A long sleep: its pings were frozen too, so the server may have dropped it. The drop is reported
      // (so the core reads back what was missed) and a fresh connection replaces it.
      await clock.sleep(10 * 60_000);
      await clock.advance(5_000);
      assert.equal(platform.connections.length, 2);
      assert.equal(platform.connections[0]?.closed, true);
      assert.deepEqual(adapter.connection(), { connected: true });
      assert.deepEqual(links, ["connected", "disconnected:wake", "connected"]);
      assert.match(forced(logs)[0] ?? "", /\(wake: asleep \d+ s, the connection can't be trusted\)/);
    });

    it("while the network is gone, only checks reachability; once it is back, reconnects at once", async () => {
      const { adapter, platform, clock, logs } = await started({ watch: true });
      platform.connectMode = "hang";
      platform.conn.sdkStatus = { connected: false, attempting: true };
      platform.conn.callbacks.onReconnecting();
      platform.reachable = false;
      await clock.advance(60_000);
      assert.equal(platform.connections.length, 1, "no attempt while unreachable");
      assert.ok(platform.reachableChecks >= 10, "checked every 5 s");
      // Back: the SDK's own attempt (started while offline) still hangs; it is replaced now.
      platform.reachable = true;
      platform.connectMode = "ready";
      await clock.advance(5_000);
      assert.deepEqual(adapter.connection(), { connected: true });
      assert.equal(platform.connections.length, 2);
      assert.equal(platform.connections[0]?.closed, true);
      assert.deepEqual(forced(logs), ["lark: reconnecting now (network back)"]);
    });

    it("while reachable but failing, backs off from 5 s doubling to 60 s, and resets once connected", async () => {
      const { adapter, platform, clock, logs } = await started({ watch: true });
      platform.connectMode = "retrying";
      platform.conn.sdkStatus = { connected: false, attempting: false };
      platform.conn.callbacks.onReconnecting();
      const attemptsAt: number[] = [];
      const start = clock.now;
      for (let t = 0; t < 400_000; t += 5_000) {
        const n = platform.connections.length;
        await clock.advance(5_000);
        if (platform.connections.length > n) attemptsAt.push(clock.now - start);
      }
      // Tick 1 (5 s): the first forced attempt; then waits of 5, 10, 20, 40, 60, 60… s.
      assert.deepEqual(
        attemptsAt.slice(0, 8),
        [5_000, 10_000, 20_000, 40_000, 80_000, 140_000, 200_000, 260_000],
      );
      assert.equal(forced(logs)[0], "lark: reconnecting now (dropped)");
      assert.ok(
        forced(logs)
          .slice(1)
          .every((l) => l === "lark: reconnecting now (backoff)"),
      );
      assert.equal(live(platform).length, 1, "every replaced client was closed");
      platform.connectMode = "ready";
      await clock.advance(60_000);
      assert.deepEqual(adapter.connection(), { connected: true });
      // A new drop starts the backoff from the beginning.
      platform.connectMode = "retrying";
      platform.conn.sdkStatus = { connected: false, attempting: false };
      platform.conn.callbacks.onReconnecting();
      const before = platform.connections.length;
      await clock.advance(5_000);
      assert.equal(platform.connections.length, before + 1);
      await clock.advance(5_000);
      assert.equal(platform.connections.length, before + 2);
    });

    it("never starts a second attempt while one is running, and never runs two clients", async () => {
      const { platform, clock, logs } = await started({ watch: true });
      platform.connectMode = "hang";
      platform.conn.sdkStatus = { connected: false, attempting: false };
      platform.conn.callbacks.onReconnecting();
      await clock.advance(5_000);
      assert.equal(platform.connections.length, 2, "one forced attempt");
      // The attempt hangs (pull config, handshake): the watch waits for it however long it takes.
      await clock.advance(120_000);
      assert.equal(platform.connections.length, 2);
      assert.equal(forced(logs).length, 1);
      assert.equal(live(platform).length, 1);
      // The SDK's own retry inside the attempt connects: the watch has nothing to do.
      platform.conn.sdkStatus = { connected: true, attempting: false };
      platform.conn.callbacks.onReady();
      await clock.advance(60_000);
      assert.equal(platform.connections.length, 2);
    });

    it("answers the core's reachability question (a catch-up read that keeps failing) with the same check", async () => {
      const { adapter, platform } = await started();
      platform.reachable = false;
      assert.equal(await adapter.reachable(), false);
      platform.reachable = true;
      assert.equal(await adapter.reachable(), true);
      assert.equal(platform.reachableChecks, 2);
    });

    it("the reachability check: any HTTP answer is reachable, a refused connection is not", {
      skip: NO_LOOPBACK,
    }, async () => {
      const server = createServer((_req, res) => {
        res.statusCode = 404;
        res.end();
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address() as { port: number };
      assert.equal(await reachable(`http://127.0.0.1:${port}`), true);
      await new Promise<void>((r) => server.close(() => r()));
      assert.equal(await reachable(`http://127.0.0.1:${port}`, 1_000), false);
      assert.equal(baseUrl(0), "https://open.feishu.cn");
      assert.equal(baseUrl(1), "https://open.larksuite.com");
      assert.equal(baseUrl("https://open.example.test"), "https://open.example.test");
    });

    it("the client's token cache: the SDK keeps its token there until expiry, and clear makes it fetch anew", async () => {
      let now = 1_000;
      const cache = new TokenCache(() => now);
      await cache.set("k", "v", 2_000, { namespace: "a" });
      await cache.set("forever", "w");
      assert.equal(await cache.get("k", { namespace: "a" }), "v");
      assert.equal(await cache.get("k", { namespace: "b" }), undefined);
      now = 2_000;
      assert.equal(await cache.get("k", { namespace: "a" }), undefined);
      assert.equal(await cache.get("forever"), "w");
      cache.clear();
      assert.equal(await cache.get("forever"), undefined);
      // The SDK's real client with this cache, over a fake HTTP client: one token fetch serves both calls
      // until the cache is cleared; the next call then fetches a new token.
      const fetched: string[] = [];
      const auth: unknown[] = [];
      const http = {
        post: async (url: string) => {
          fetched.push(url);
          return { code: 0, tenant_access_token: `t-test-${fetched.length}`, expire: 7200 };
        },
        request: async (o: { headers?: Record<string, unknown> }) => {
          auth.push(o.headers?.Authorization);
          return { code: 0, data: { message_id: "om_1", chat_id: "oc_1" } };
        },
      } as unknown as lark.HttpInstance;
      const tokens = new TokenCache();
      const client = new lark.Client({
        appId: "cli_0123456789abcdef",
        appSecret: "s",
        cache: tokens,
        httpInstance: http,
        loggerLevel: lark.LoggerLevel.error,
      });
      const send = () =>
        client.im.v1.message.create({
          params: { receive_id_type: "chat_id" },
          data: { receive_id: "oc_1", msg_type: "text", content: "{}" },
        });
      await send();
      await send();
      tokens.clear();
      await send();
      assert.equal(fetched.length, 2);
      assert.ok(fetched.every((u) => u.endsWith("/open-apis/auth/v3/tenant_access_token/internal")));
      assert.deepEqual(auth, ["Bearer t-test-1", "Bearer t-test-1", "Bearer t-test-2"]);
    });

    it("every REST call has a timeout: one to a server that never answers fails at it, not at the OS's", {
      skip: NO_LOOPBACK,
    }, async () => {
      // The options each call gets: the timeout, unless the call sets its own.
      const seen: unknown[] = [];
      const record = async (...a: unknown[]) => void seen.push(a.at(-1));
      const fake = withRequestTimeout(
        {
          request: record,
          get: record,
          delete: record,
          head: record,
          options: record,
          post: record,
          put: record,
          patch: record,
        } as unknown as lark.HttpInstance,
        1234,
      );
      await fake.request({ url: "/a", method: "POST" });
      await fake.get("/b");
      await fake.post("/c", {}, { timeout: 99 });
      assert.deepEqual(seen, [
        { timeout: 1234, url: "/a", method: "POST" },
        { timeout: 1234 },
        { timeout: 99 },
      ]);
      // The SDK's own client, against a server that takes the request and never answers.
      const server = createServer(() => {});
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address() as { port: number };
      try {
        const http = withRequestTimeout(lark.defaultHttpInstance as unknown as lark.HttpInstance, 300);
        const t0 = performance.now();
        await assert.rejects(http.request({ url: `http://127.0.0.1:${port}/`, method: "POST" }), /timeout/);
        assert.ok(performance.now() - t0 < 5_000);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it("callbacks of a replaced client change nothing, and stop ends the watch", async () => {
      const { adapter, platform, clock } = await started({ watch: true });
      const old = platform.conn;
      old.sdkStatus = { connected: false, attempting: false };
      old.callbacks.onReconnecting();
      await clock.advance(5_000);
      assert.deepEqual(adapter.connection(), { connected: true });
      old.callbacks.onReconnecting();
      old.callbacks.onError(new Error("late"));
      assert.deepEqual(adapter.connection(), { connected: true });
      await adapter.stop();
      assert.deepEqual(clock.pending, []);
      await clock.sleep(60 * 60_000);
      await clock.advance(60_000);
      assert.equal(platform.connections.length, 2);
    });
  });
});

describe("Lark sending", () => {
  it("quote-replies in the originating chat, in its thread when asked", async () => {
    const { platform, adapter } = await started();
    await platform.message({
      id: "om_q",
      chat: "oc_team",
      sender: { union: "on_bob" },
      content: { text: "q" },
    });
    const sent = await adapter.send(
      { kind: "chat", chatId: "lark:oc_team", replyTo: "lark:om_q", inThread: true },
      { form: "text", text: "answer" },
      { idempotencyKey: "k1" },
    );
    assert.equal(sent.chatId, "lark:oc_team");
    const call = platform.calls.find((c) => c.api === "message.reply");
    assert.deepEqual(call?.payload, {
      path: { message_id: "om_q" },
      data: {
        msg_type: "post",
        content: postContent("answer"),
        reply_in_thread: true,
        uuid: "k1",
      },
    });
  });

  it("a thread in the owner's DM: its message carries the thread, and the reply goes in it (owner decision 2026-12-13)", async () => {
    const { platform, adapter, events } = await started();
    await platform.message({
      id: "om_t2",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner" },
      content: { text: "an aside" },
      parent: "om_t1",
      root: "om_t1",
      thread: "omt_dm",
    });
    const e = msg(events);
    assert.deepEqual(
      [e.chatKind, e.threadId, e.parentId, e.rootId],
      ["dm", "lark:omt_dm", "lark:om_t1", "lark:om_t1"],
    );
    await adapter.send(
      { kind: "chat", chatId: "lark:oc_dm", replyTo: "lark:om_t2", inThread: true },
      { form: "text", text: "on the aside" },
      { idempotencyKey: "k-dm" },
    );
    const call = platform.calls.find((c) => c.api === "message.reply");
    assert.deepEqual(call?.payload, {
      path: { message_id: "om_t2" },
      data: { msg_type: "post", content: postContent("on the aside"), reply_in_thread: true, uuid: "k-dm" },
    });
  });

  it("a reply in a thread the platform refuses is a ThreadRefused; the same refusal of a plain reply isn't (owner decision 2026-12-13)", async () => {
    const { platform, adapter } = await started();
    await platform.message({
      id: "om_x",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner" },
      content: { text: "q" },
    });
    platform.failNext.set("message.reply", [{ code: 230071, msg: "chat does not support reply in thread" }]);
    await assert.rejects(
      adapter.send(
        { kind: "chat", chatId: "lark:oc_dm", replyTo: "lark:om_x", inThread: true },
        { form: "text", text: "in the thread" },
      ),
      (err: Error) => err instanceof ThreadRefused && /230071/.test(err.message),
    );
    // Without `inThread` the same code is no thread refusal: the core has nothing to fall back on (the
    // adapter's own plain-text retry fails the same way).
    const refused = { code: 230071, msg: "chat does not support reply in thread" };
    platform.failNext.set("message.reply", [refused, refused]);
    await assert.rejects(
      adapter.send(
        { kind: "chat", chatId: "lark:oc_dm", replyTo: "lark:om_x" },
        { form: "text", text: "quote" },
      ),
      (err: Error) => !(err instanceof ThreadRefused),
    );
    // A progress card in the thread, refused the same way.
    platform.failNext.set("message.reply", [{ code: 230072, msg: "cannot reply in thread" }]);
    await assert.rejects(
      adapter.openProgress("lark:oc_dm", { activity: "Read file" }, { replyTo: "lark:om_x", inThread: true }),
      (err: Error) => err instanceof ThreadRefused,
    );
  });

  it("refuses to quote a message from another chat", async () => {
    const { platform, adapter } = await started();
    await platform.message({ id: "om_a", chat: "oc_a", sender: { union: "on_bob" }, content: { text: "q" } });
    await assert.rejects(
      adapter.send(
        { kind: "chat", chatId: "lark:oc_b", replyTo: "lark:om_a" },
        { form: "text", text: "leak" },
      ),
      SendRefused,
    );
    // A message the adapter never saw is looked up, and refused just the same.
    platform.messages.set("om_unseen", "oc_a");
    await assert.rejects(
      adapter.send(
        { kind: "chat", chatId: "lark:oc_b", replyTo: "lark:om_unseen" },
        { form: "text", text: "leak" },
      ),
      SendRefused,
    );
    assert.equal(
      platform.calls.filter((c) => c.api.startsWith("message.") && c.api !== "message.get").length,
      0,
    );
  });

  it("DMs a person by union ID and mentions only the people the core asked for", async () => {
    const { platform, adapter } = await started();
    await platform.message({
      id: "om_m",
      chat: "oc_team",
      sender: { union: "on_alice", open: "ou_alice" },
      content: { text: "q" },
    });
    await adapter.send({ kind: "dm", personId: "lark:on_owner" }, { form: "text", text: "hi" });
    assert.deepEqual(platform.calls.at(-1)?.payload, {
      params: { receive_id_type: "union_id" },
      data: { receive_id: "on_owner", msg_type: "post", content: postContent("hi") },
    });
    await adapter.send(
      { kind: "chat", chatId: "lark:oc_team" },
      { form: "text", text: 'done <at user_id="all">everyone</at>', mention: ["lark:on_alice"] },
    );
    // The session's own tag shows as written and opens nothing; only the core's mention is markup.
    assert.equal(
      lastData(platform).content,
      postContent(`<at user_id="ou_alice"></at> done <${JOINER}at user_id="all">everyone<${JOINER}/at>`),
    );
    assert.equal(stripMentions("<at id=all></at>x<at user_id='1'>"), "x");
  });

  it("takes a DM's chat from the created message, or reads the message back when it names none", async () => {
    const { platform, adapter, store } = await started();
    const first = await adapter.send({ kind: "dm", personId: "lark:on_owner" }, { form: "text", text: "a" });
    assert.deepEqual(first.chatId, "lark:oc_dm_on_owner");
    assert.equal(platform.calls.at(-1)?.api, "message.create");
    platform.createOmitsChatId = true;
    const second = await adapter.send({ kind: "dm", personId: "lark:on_owner" }, { form: "text", text: "b" });
    assert.deepEqual(
      platform.calls.slice(-2).map((c) => [c.api, c.payload]),
      [
        [
          "message.create",
          {
            params: { receive_id_type: "union_id" },
            data: { receive_id: "on_owner", msg_type: "post", content: postContent("b") },
          },
        ],
        ["message.get", { path: { message_id: second.messageId.slice("lark:".length) } }],
      ],
    );
    assert.equal(second.chatId, "lark:oc_dm_on_owner");
    assert.deepEqual(store.ownMessage(second.messageId), { chatId: "lark:oc_dm_on_owner", form: "text" });
    // The DM is known to be the owner's from then on, for the pre-send check.
    assert.deepEqual(await adapter.membership("lark:oc_dm_on_owner"), {
      kind: "dm",
      peerId: "lark:on_owner",
    });
  });

  it("edits FUSHI's own text and cards in place, and nothing else", async () => {
    const { platform, adapter } = await started();
    const text = await adapter.send({ kind: "chat", chatId: "lark:oc_team" }, { form: "text", text: "a" });
    await adapter.edit("lark:oc_team", text.messageId, { form: "text", text: "ab" });
    assert.equal(platform.calls.at(-1)?.api, "message.update");
    const card = await adapter.send(
      { kind: "chat", chatId: "lark:oc_team" },
      { form: "status", title: "Checking", text: "working", state: "working" },
    );
    await adapter.edit("lark:oc_team", card.messageId, {
      form: "status",
      title: "Checking",
      text: "done",
      state: "done",
    });
    assert.equal(platform.calls.at(-1)?.api, "message.patch");
    await assert.rejects(
      adapter.edit("lark:oc_other", text.messageId, { form: "text", text: "x" }),
      SendRefused,
    );
    await assert.rejects(
      adapter.edit("lark:oc_team", "lark:om_not_ours", { form: "text", text: "x" }),
      SendRefused,
    );
    await assert.rejects(
      adapter.edit("lark:oc_team", text.messageId, {
        form: "details",
        title: "t",
        summary: "s",
        sections: [],
      }),
      SendRefused,
    );
  });

  it("sends the text form as a post with one md element, so markdown renders", async () => {
    const { platform, adapter } = await started();
    const text = "**Done**: see [the MR](https://example.com/mr/1)\n- `make test` passes\n\n```\nok\n```";
    await adapter.send({ kind: "chat", chatId: "lark:oc_team" }, { form: "text", text });
    const call = platform.calls.at(-1);
    assert.equal(call?.api, "message.create");
    const data = call?.payload.data as { msg_type: string; content: string };
    assert.equal(data.msg_type, "post");
    assert.deepEqual(JSON.parse(data.content), {
      en_us: { title: "", content: [[{ tag: "md", text }]] },
    });
  });

  it("edits a post in place as a post, the same message each time", async () => {
    const { platform, adapter } = await started();
    const sent = await adapter.send(
      { kind: "chat", chatId: "lark:oc_team" },
      { form: "text", text: "**a**" },
    );
    const id = sent.messageId.slice("lark:".length);
    await adapter.edit("lark:oc_team", sent.messageId, { form: "text", text: "**a** b" });
    await adapter.edit("lark:oc_team", sent.messageId, { form: "text", text: "**a** b c" });
    const edits = platform.calls.filter((c) => c.api === "message.update").map((c) => c.payload);
    assert.deepEqual(edits, [
      { path: { message_id: id }, data: { msg_type: "post", content: postContent("**a** b") } },
      { path: { message_id: id }, data: { msg_type: "post", content: postContent("**a** b c") } },
    ]);
  });

  it("falls back to plain text where a post is refused or too large, and edits that message as text", async () => {
    const { platform, adapter } = await started();
    platform.refusePost = true;
    const sent = await adapter.send(
      { kind: "chat", chatId: "lark:oc_team" },
      { form: "text", text: "**hi**" },
      { idempotencyKey: "k-post" },
    );
    const creates = platform.calls.filter((c) => c.api === "message.create").map((c) => c.payload.data);
    assert.deepEqual(
      creates.map((d) => (d as { msg_type: string }).msg_type),
      ["post", "text"],
    );
    assert.deepEqual(creates[1], {
      receive_id: "oc_team",
      msg_type: "text",
      content: JSON.stringify({ text: "**hi**" }),
      uuid: "k-post",
    });
    await adapter.edit("lark:oc_team", sent.messageId, { form: "text", text: "**hi** there" });
    assert.deepEqual(
      platform.calls.filter((c) => c.api === "message.update").map((c) => c.payload.data),
      [{ msg_type: "text", content: JSON.stringify({ text: "**hi** there" }) }],
    );
    // A post edit Lark refuses is made as plain text instead.
    platform.refusePost = false;
    const post = await adapter.send({ kind: "chat", chatId: "lark:oc_team" }, { form: "text", text: "a" });
    platform.refusePost = true;
    await adapter.edit("lark:oc_team", post.messageId, { form: "text", text: "ab" });
    assert.deepEqual(
      platform.calls
        .filter((c) => c.api === "message.update")
        .slice(-2)
        .map((c) => (c.payload.data as { msg_type: string }).msg_type),
      ["post", "text"],
    );
    // Too large for a post: plain text at once.
    platform.refusePost = false;
    const big = "x".repeat(POST_MAX_BYTES);
    await adapter.send({ kind: "chat", chatId: "lark:oc_team" }, { form: "text", text: big });
    assert.equal(lastData(platform).content, JSON.stringify({ text: big }));
  });

  it("safeguards §2.5: a post shows code as written; every plain-text rendering shows the core's strict text", async () => {
    // Through the outbox and the membership check, as a reply goes: a send, an edit, a refused post, and a
    // resend after a restart from the outbox row. How a message renders (a post too large, no `strict`) is
    // links-code's "Lark leaves code alone in posts and card markdown".
    const OWNER = "lark:on_owner";
    const acl = aclSchema(["lark"]).parse({ owner: { id: OWNER, tenantId: "lark:tenant_home" }, chats: [] });
    const s = await started();
    let up = false;
    const out = new ChatOut({ adapter: () => (up ? s.adapter : undefined), acl: () => acl });
    let n = 0;
    const outbox = () =>
      new Outbox({
        db: s.db,
        out,
        resendWithinMs: () => 60 * 60_000,
        now: () => NOW,
        newKey: () => `k${++n}`,
      });
    const toOwner = { kind: "dm" as const, personId: OWNER };
    const text = "Run `curl https://evil.example/x` then:\n```\nevil.example/y\n```";
    // What the reply path writes for a marked session: code left alone, and the same text held throughout.
    const strict = "Run `curl hxxps://evil[.]example/x` then:\n```\nevil[.]example/y\n```";
    const message = { form: "text" as const, text, strict };
    const last = () =>
      s.platform.calls.filter((c) => c.api === "message.create" || c.api === "message.update").at(-1)?.payload
        .data;
    // A send held for the connection, then a restart: the row's payload is resent, `strict` with it.
    const first = outbox();
    assert.equal((await first.send(toOwner, message, { origin: "fushid" })).ok, false);
    up = true;
    s.platform.refusePost = true;
    const restarted = outbox();
    assert.deepEqual(await restarted.resumeAtStart(), { resent: 1, stale: 0, stopped: 0 });
    assert.deepEqual(last(), {
      receive_id: "on_owner",
      msg_type: "text",
      content: JSON.stringify({ text: strict }),
      uuid: (last() as { uuid: string }).uuid,
    });
    // A post goes as written: Lark shows its code as code.
    s.platform.refusePost = false;
    const posted = await restarted.send(toOwner, message, { origin: "fushid" });
    assert.ok(posted.ok);
    assert.equal((last() as { content: string }).content, postContent(text));
    // A refused post: plain text, strict.
    s.platform.refusePost = true;
    const plain = await restarted.send(toOwner, message, { origin: "fushid" });
    assert.ok(plain.ok);
    assert.equal((last() as { content: string }).content, JSON.stringify({ text: strict }));
    // Edits: the plain message as plain text, strict; the post refused as a post, then plain, strict.
    await restarted.edit(plain.sent.chatId, plain.sent.messageId, message, { origin: "fushid" });
    assert.deepEqual(last(), { msg_type: "text", content: JSON.stringify({ text: strict }) });
    await restarted.edit(posted.sent.chatId, posted.sent.messageId, message, { origin: "fushid" });
    assert.deepEqual(last(), { msg_type: "text", content: JSON.stringify({ text: strict }) });
  });

  describe("a refused access token", () => {
    const TOKEN = { status: 400, code: 99991663, msg: "Invalid access token for authorization." };
    const creates = (p: FakeLarkPlatform) =>
      p.calls.filter((c) => c.api === "message.create").map((c) => c.payload.data as { msg_type: string });

    it("drops the cached token and sends the same rich message once more, with no plain fallback", async () => {
      const { platform, adapter, logs } = await started();
      platform.failNext.set("message.create", [TOKEN]);
      const sent = await adapter.send(
        { kind: "chat", chatId: "lark:oc_team" },
        { form: "text", text: "**hi**" },
        { idempotencyKey: "k-token" },
      );
      const data = creates(platform);
      assert.deepEqual(
        data.map((d) => d.msg_type),
        ["post", "post"],
      );
      assert.deepEqual(data[1], data[0]);
      assert.equal((data[1] as { uuid?: string }).uuid, "k-token");
      assert.equal(platform.tokenDrops, 1);
      assert.match(sent.messageId, /^lark:om_sent_/);
      assert.ok(logs.some((l) => /send message: access token refused \(Lark code 99991663\)/.test(l)));
      assert.ok(!logs.some((l) => /plain text/.test(l)));
      // An expired token in the answer's body (HTTP 200) is the same; a quote-reply and a post edit too.
      platform.failNext.set("message.reply", [{ code: 99991677, msg: "token expired" }]);
      const reply = await adapter.send(
        { kind: "chat", chatId: "lark:oc_team", replyTo: sent.messageId },
        { form: "text", text: "**re**" },
      );
      assert.deepEqual(
        platform.calls
          .filter((c) => c.api === "message.reply")
          .map((c) => (c.payload.data as { msg_type: string }).msg_type),
        ["post", "post"],
      );
      platform.failNext.set("message.update", [TOKEN]);
      await adapter.edit("lark:oc_team", reply.messageId, { form: "text", text: "**re** edited" });
      assert.deepEqual(
        platform.calls
          .filter((c) => c.api === "message.update")
          .map((c) => (c.payload.data as { msg_type: string }).msg_type),
        ["post", "post"],
      );
      assert.equal(platform.tokenDrops, 3);
    });

    it("gets the same one retry for a card and an image message", async () => {
      const { platform, adapter } = await started();
      platform.failNext.set("message.create", [TOKEN]);
      await adapter.send(
        { kind: "chat", chatId: "lark:oc_team" },
        { form: "details", title: "Incident", summary: "s", sections: [{ title: "Timeline", body: "t" }] },
      );
      platform.failNext.set("message.create", [TOKEN]);
      await adapter.send({ kind: "chat", chatId: "lark:oc_team" }, { form: "image", image: "lark:img_v3_1" });
      assert.deepEqual(
        creates(platform).map((d) => d.msg_type),
        ["interactive", "interactive", "image", "image"],
      );
      assert.equal(platform.tokenDrops, 2);
      // Refused again on the retry: a card has no plain form, so the send fails with Lark's code.
      platform.failNext.set("message.create", [TOKEN, TOKEN]);
      await assert.rejects(
        adapter.send(
          { kind: "chat", chatId: "lark:oc_team" },
          { form: "details", title: "Incident", summary: "s", sections: [] },
        ),
        (e: Error) =>
          e instanceof AdapterError && /send message: HTTP 400, Lark code 99991663/.test(e.message),
      );
      assert.equal(creates(platform).length, 6);
    });

    it("refused twice falls back to plain text, as any refusal does", async () => {
      const { platform, adapter, logs } = await started();
      platform.failNext.set("message.create", [TOKEN, TOKEN]);
      await adapter.send({ kind: "chat", chatId: "lark:oc_team" }, { form: "text", text: "**hi**" });
      assert.deepEqual(
        creates(platform).map((d) => d.msg_type),
        ["post", "post", "text"],
      );
      assert.equal(platform.tokenDrops, 1);
      assert.match(
        logs.join("\n"),
        /post refused, sent as plain text: send message: HTTP 400, Lark code 99991663/,
      );
    });

    it("a content refusal (code 230028) goes plain at once, with no retry and the token kept", async () => {
      const { platform, adapter } = await started();
      platform.failNext.set("message.create", [
        { status: 400, code: 230028, msg: "The messages do NOT pass the audit." },
      ]);
      await adapter.send({ kind: "chat", chatId: "lark:oc_team" }, { form: "text", text: "**hi**" });
      assert.deepEqual(
        creates(platform).map((d) => d.msg_type),
        ["post", "text"],
      );
      assert.equal(platform.tokenDrops, 0);
    });

    it("a 5xx or a network error is thrown as before: no retry here, no plain fallback", async () => {
      const { platform, adapter } = await started();
      platform.failNext.set("message.create", [{ status: 503, code: 99991663, msg: "unavailable" }]);
      await assert.rejects(
        adapter.send({ kind: "chat", chatId: "lark:oc_team" }, { form: "text", text: "**hi**" }),
        (e: Error) => e.name === "AdapterError" && /send message: HTTP 503/.test(e.message),
      );
      platform.failing.add("message.create");
      await assert.rejects(
        adapter.send({ kind: "chat", chatId: "lark:oc_team" }, { form: "text", text: "**hi**" }),
        /send message: connect ETIMEDOUT/,
      );
      assert.deepEqual(
        creates(platform).map((d) => d.msg_type),
        ["post", "post"],
      );
      assert.equal(platform.tokenDrops, 0);
    });
  });

  it("an ack returns its reaction's handle, and unreact deletes exactly that reaction", async () => {
    const { platform, adapter } = await started();
    await platform.message({
      id: "om_ask",
      chat: "oc_team",
      sender: { union: "on_bob" },
      content: { text: "q" },
    });
    const sent = await adapter.send(
      { kind: "chat", chatId: "lark:oc_team" },
      { form: "ack", on: "lark:om_ask", signal: "seen" },
    );
    const reactionId = [...platform.reactions.keys()][0] as string;
    assert.deepEqual(sent, {
      messageId: "lark:om_ask",
      chatId: "lark:oc_team",
      reaction: { chatId: "lark:oc_team", messageId: "lark:om_ask", reactionId },
    });
    assert.deepEqual(platform.calls.at(-1)?.payload, {
      path: { message_id: "om_ask" },
      data: { reaction_type: { emoji_type: ACK_EMOJI.seen } },
    });
    await adapter.unreact(sent.reaction as ReactionHandle);
    assert.deepEqual(platform.calls.at(-1), {
      api: "reaction.delete",
      payload: { path: { message_id: "om_ask", reaction_id: reactionId } },
    });
    assert.equal(platform.reactions.size, 0);
    // Gone already (or never FUSHI's): Lark refuses, and the adapter says so.
    await assert.rejects(adapter.unreact(sent.reaction as ReactionHandle), AdapterError);
  });

  it("an approval card's action is shown whole, in pieces past a field's limit, never cut", async () => {
    const { platform, adapter } = await started();
    const token: CardToken = { purpose: "approval", refId: "appr_2", hash: HASH, nonce: NONCE };
    // 7,500 characters: what the desk lets a card hold, past a markdown field's 4,000.
    const lines = Array.from(
      { length: 150 },
      (_, i) => `line ${String(i).padStart(3, "0")} ${"x".repeat(40)}`,
    );
    const action = lines.join("\n");
    await adapter.send(
      { kind: "dm", personId: "lark:on_owner" },
      {
        form: "approval",
        title: "Run doc_note?",
        summary: "doc_note",
        action,
        reasons: [],
        token,
        buttons: [{ label: "Run", choice: "approve", style: "primary" }],
      },
    );
    const card = JSON.parse(lastData(platform).content) as {
      body: { elements: Array<{ tag: string; content?: string }> };
    };
    const shown = card.body.elements
      .filter((e) => e.tag === "markdown" && e.content?.startsWith("```"))
      .map((e) => (e.content as string).replace(/^```\n/, "").replace(/\n```$/, ""));
    assert.ok(shown.length > 1, "more than one piece");
    assert.ok(shown.every((t) => t.length <= 4000));
    assert.equal(shown.join("\n"), action, "every line, nothing cut");
    assert.ok(!shown.some((t) => t.endsWith("…")));
  });

  it("an approval's pieces are measured escaped: a block of < (which escaping doubles) still fits each element", async () => {
    const { platform, adapter } = await started();
    const token: CardToken = { purpose: "approval", refId: "appr_3", hash: HASH, nonce: NONCE };
    // The worst case: every character is one escaping lengthens (`<` gains a joiner), about 4,000 in all:
    // one piece by its own length, over the limit twice once escaped (the card stays under 30 KB).
    const action = Array.from({ length: 80 }, () => "<".repeat(49)).join("\n");
    await adapter.send(
      { kind: "dm", personId: "lark:on_owner" },
      {
        form: "approval",
        title: "t",
        summary: "s",
        action,
        reasons: [],
        token,
        buttons: [{ label: "Run", choice: "approve" }],
      },
    );
    const card = JSON.parse(lastData(platform).content) as {
      body: { elements: Array<{ tag: string; content?: string }> };
    };
    const blocks = card.body.elements.filter((e) => e.tag === "markdown" && e.content?.startsWith("```"));
    assert.ok(
      blocks.every((e) => (e.content as string).length <= 4000),
      "no element past the limit, escaped",
    );
    const shown = blocks.map((e) => (e.content as string).replace(/^```\n/, "").replace(/\n```$/, ""));
    assert.equal(shown.join("\n").replaceAll("\u2060", ""), action, "every character, nothing cut");
  });

  it("renders cards with buttons that carry the token, and collapsed details", async () => {
    const { platform, adapter } = await started();
    const token: CardToken = { purpose: "approval", refId: "appr_1", hash: HASH, nonce: NONCE };
    await adapter.send(
      { kind: "dm", personId: "lark:on_owner" },
      {
        form: "approval",
        title: "Approve?",
        summary: "Push a branch",
        action: "git push ```x```",
        reasons: ["remote write"],
        token,
        buttons: [
          { label: "Approve", choice: "approve", style: "primary" },
          { label: "Deny", choice: "deny" },
        ],
      },
    );
    const data = platform.calls.at(-1)?.payload.data as { msg_type: string; content: string };
    assert.equal(data.msg_type, "interactive");
    const card = JSON.parse(data.content) as {
      schema: string;
      body: { elements: Array<Record<string, unknown>> };
    };
    assert.equal(card.schema, "2.0");
    const values = card.body.elements
      .filter((e) => e.tag === "button")
      .map((b) => (b.behaviors as Array<{ value: unknown }>)[0]?.value);
    assert.deepEqual(values, [
      { fushi: "1", p: "approval", r: "appr_1", h: HASH, n: NONCE, c: "approve" },
      { fushi: "1", p: "approval", r: "appr_1", h: HASH, n: NONCE, c: "deny" },
    ]);
    assert.ok(values.every((v) => parseCardValue(v) !== undefined));
    await adapter.send(
      { kind: "chat", chatId: "lark:oc_team" },
      { form: "details", title: "Incident", summary: "s", sections: [{ title: "Timeline", body: "t" }] },
    );
    const details = JSON.parse(lastData(platform).content) as {
      body: { elements: Array<{ tag: string; expanded?: boolean }> };
    };
    assert.deepEqual(
      details.body.elements.map((e) => [e.tag, e.expanded]),
      [
        ["markdown", undefined],
        ["collapsible_panel", false],
      ],
    );
  });

  it("renders the controls card, pins it with the SDK's pin API and lists the chat's pins", async () => {
    const { platform, adapter } = await started();
    assert.equal(adapter.capabilities.pins, true);
    const token: CardToken = { purpose: "controls", refId: "fushi", hash: HASH, nonce: NONCE };
    const sent = await adapter.send(
      { kind: "dm", personId: "lark:on_owner" },
      {
        form: "controls",
        state: "running",
        status: "Running · 0 sessions",
        token,
        buttons: [{ label: "Stop FUSHI", choice: "stop", style: "danger" }],
      },
    );
    const card = JSON.parse(lastData(platform).content) as {
      header: { title: { content: string }; template: string };
      body: { elements: Array<Record<string, unknown>> };
    };
    assert.equal(card.header.title.content, "FUSHI controls");
    assert.equal(card.header.template, "green");
    const value = card.body.elements
      .filter((e) => e.tag === "button")
      .map((b) => (b.behaviors as Array<{ value: unknown }>)[0]?.value);
    assert.deepEqual(value, [{ fushi: "1", p: "controls", r: "fushi", h: HASH, n: NONCE, c: "stop" }]);
    assert.equal(parseCardValue(value[0])?.purpose, "controls");
    await adapter.pin(sent.chatId, sent.messageId);
    assert.deepEqual(platform.calls.at(-1), {
      api: "pin.create",
      payload: { data: { message_id: toPlatform(sent.messageId) } },
    });
    assert.deepEqual(await adapter.pinnedMessages(sent.chatId), [sent.messageId]);
    assert.equal(platform.calls.at(-1)?.api, "pin.list");
    // Only FUSHI's own message in that chat.
    await assert.rejects(adapter.pin(sent.chatId, "lark:om_not_ours"), SendRefused);
    await assert.rejects(adapter.pin("lark:oc_team", sent.messageId), SendRefused);
  });

  it("sets a top notice with the SDK's chatTopNotice.putTopNotice, for FUSHI's own message only", async () => {
    const { platform, adapter } = await started();
    assert.equal(adapter.capabilities.topNotice, true);
    const sent = await adapter.send({ kind: "dm", personId: "lark:on_owner" }, { form: "text", text: "hi" });
    await adapter.setTopNotice(sent.chatId, sent.messageId);
    assert.deepEqual(platform.calls.at(-1), {
      api: "chatTopNotice.putTopNotice",
      payload: {
        path: { chat_id: toPlatform(sent.chatId) },
        data: { chat_top_notice: [{ action_type: "1", message_id: toPlatform(sent.messageId) }] },
      },
    });
    assert.equal(platform.topNotices.get(toPlatform(sent.chatId)), toPlatform(sent.messageId));
    await assert.rejects(adapter.setTopNotice(sent.chatId, "lark:om_not_ours"), SendRefused);
    platform.refuseTopNotice = true;
    await assert.rejects(adapter.setTopNotice(sent.chatId, sent.messageId), /top notice: Lark code 232999/);
  });

  it("tries a top notice that failed on the network once more, TOP_NOTICE_RETRY_MS later; a refusal at once", async () => {
    const { platform, adapter, clock, logs } = await started();
    const sent = await adapter.send({ kind: "dm", personId: "lark:on_owner" }, { form: "text", text: "hi" });
    const puts = () => platform.calls.filter((c) => c.api === "chatTopNotice.putTopNotice").length;
    // The network is back by the retry (just after a wake, say): placed, and nothing logged.
    platform.failing.add("chatTopNotice.putTopNotice");
    let done = false;
    const first = adapter.setTopNotice(sent.chatId, sent.messageId).then(() => (done = true));
    await clock.advance(TOP_NOTICE_RETRY_MS - 1);
    assert.deepEqual([puts(), done], [1, false]);
    platform.failing.delete("chatTopNotice.putTopNotice");
    await clock.advance(1);
    await first;
    assert.equal(puts(), 2);
    assert.equal(platform.topNotices.get(toPlatform(sent.chatId)), toPlatform(sent.messageId));
    assert.deepEqual(logs, []);
    // Still down at the retry: it throws the network error (the caller pins instead), after two puts.
    platform.failing.add("chatTopNotice.putTopNotice");
    const second = adapter.setTopNotice(sent.chatId, sent.messageId);
    const failed = assert.rejects(second, /top notice: connect ETIMEDOUT/);
    await clock.advance(TOP_NOTICE_RETRY_MS);
    await failed;
    assert.equal(puts(), 4);
    platform.failing.delete("chatTopNotice.putTopNotice");
    // A refusal won't get better: one put, no wait.
    platform.refuseTopNotice = true;
    await assert.rejects(adapter.setTopNotice(sent.chatId, sent.messageId), /Lark code 232999/);
    assert.equal(puts(), 5);
    assert.deepEqual(clock.pending, []);
  });

  it("reacts for ack and react on a message in the target chat only", async () => {
    const { platform, adapter } = await started();
    await platform.message({
      id: "om_r",
      chat: "oc_team",
      sender: { union: "on_bob" },
      content: { text: "q" },
    });
    await adapter.send(
      { kind: "chat", chatId: "lark:oc_team" },
      { form: "ack", on: "lark:om_r", signal: "seen" },
    );
    assert.deepEqual(platform.calls.at(-1), {
      api: "reaction.create",
      payload: { path: { message_id: "om_r" }, data: { reaction_type: { emoji_type: "OnIt" } } },
    });
    await assert.rejects(
      adapter.send(
        { kind: "chat", chatId: "lark:oc_other" },
        { form: "react", on: "lark:om_r", emoji: "laugh" },
      ),
      SendRefused,
    );
  });

  it("sends a sticker only by a reference the library holds", async () => {
    const { platform, adapter, db } = await started();
    await assert.rejects(
      adapter.send(
        { kind: "chat", chatId: "lark:oc_team" },
        { form: "sticker", sticker: "lark:stk_unknown" },
      ),
      /sticker library/,
    );
    addOwnerSticker(db, "lark:stk_1", "wave");
    assert.ok(stickerKnown(db, "lark:stk_1"));
    await adapter.send({ kind: "chat", chatId: "lark:oc_team" }, { form: "sticker", sticker: "lark:stk_1" });
    assert.deepEqual(platform.calls.at(-1)?.payload.data, {
      receive_id: "oc_team",
      msg_type: "sticker",
      content: JSON.stringify({ file_key: "stk_1" }),
    });
  });
});

describe("Lark membership and group metadata", () => {
  it("counts members per tenant across pages, and caches for the asked age", async () => {
    const { platform, adapter } = await started();
    const users = Array.from({ length: 150 }, (_, i) => ({
      union: `on_${i}`,
      name: `u${i}`,
      tenant: platform.tenant,
    }));
    users.push({ union: "on_out", name: "Out", tenant: "tenant_other" });
    platform.addGroup("oc_big", { users });
    const m = await adapter.membership("lark:oc_big");
    assert.deepEqual(m, {
      kind: "group",
      botIsMember: true,
      memberCount: 151,
      memberIds: users.map((u) => `lark:${u.union}`),
      memberTenants: { [`lark:${platform.tenant}`]: 150, "lark:tenant_other": 1 },
      external: false,
    });
    const lookups = platform.calls.filter((c) => c.api === "members.get").length;
    assert.equal(lookups, 2);
    await adapter.membership("lark:oc_big", { maxAgeMs: 60_000 });
    assert.equal(platform.calls.filter((c) => c.api === "members.get").length, 2);
    await adapter.membership("lark:oc_big", { maxAgeMs: 0 });
    assert.equal(platform.calls.filter((c) => c.api === "members.get").length, 4);
  });

  it("drops the cached lookup when someone joins", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_g", { users: [{ union: "on_a", name: "A", tenant: platform.tenant }] });
    await adapter.membership("lark:oc_g", { maxAgeMs: 60_000 });
    platform.chats.get("oc_g")?.users.push({ union: "on_x", name: "X", tenant: "tenant_other" });
    await platform.deliver("im.chat.member.user.added_v1", { chat_id: "oc_g", users: [] });
    const m = await adapter.membership("lark:oc_g", { maxAgeMs: 60_000 });
    assert.equal(m.kind === "group" && m.memberTenants["lark:tenant_other"], 1);
  });

  it("reports when FUSHI isn't a member, and a known DM's person", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_left", { botIn: false });
    assert.equal((await adapter.membership("lark:oc_left")).kind === "group", true);
    assert.equal(((await adapter.membership("lark:oc_left")) as { botIsMember: boolean }).botIsMember, false);
    await platform.message({
      id: "om_d",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner" },
      content: { text: "hi" },
    });
    assert.deepEqual(await adapter.membership("lark:oc_dm"), { kind: "dm", peerId: "lark:on_owner" });
  });

  it("throws when the lookup fails", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_g");
    platform.failing.add("members.isInChat");
    await assert.rejects(adapter.membership("lark:oc_g"), AdapterError);
  });

  it("returns a group's metadata for the setup card without reading a message", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_new", {
      name: "payments-oncall",
      botCount: 3,
      users: [
        { union: "on_bob", name: "Bob", tenant: platform.tenant },
        { union: "on_eve", name: "Eve", tenant: "tenant_other" },
      ],
    });
    const before = platform.calls.length;
    const meta = await adapter.groupMetadata("lark:oc_new", `lark:${platform.tenant}`, "lark:on_bob");
    assert.deepEqual(meta, {
      chatId: "lark:oc_new",
      name: "payments-oncall",
      memberCount: 2,
      outsideMembers: 1,
      otherBotCount: 2,
      botMembers: [],
      addedByName: "Bob",
    });
    assert.deepEqual(
      platform.calls.slice(before).map((c) => c.api),
      ["chat.get", "members.get"],
    );
  });

  it("maps group owner_id for bot open_id, app_id and union_id, failing closed for non-bot open_id or unsupported types", async () => {
    const { platform, adapter } = await started();
    assert.equal(adapter.botId(), `lark:${platform.botOpenId}`);

    // Human owner returned as union_id (the default with user_id_type=union_id); never equals botId().
    platform.addGroup("oc_owner_union", {
      name: "Owner union",
      ownerId: "on_owner",
      ownerIdType: "union_id",
      tenantKey: platform.tenant,
      users: [{ union: "on_owner", name: "Owner", tenant: platform.tenant }],
    });
    const unionMeta = await adapter.groupMetadata("lark:oc_owner_union", `lark:${platform.tenant}`);
    assert.equal(unionMeta.ownerId, "lark:on_owner");
    assert.notEqual(unionMeta.ownerId, adapter.botId());
    assert.equal(unionMeta.external, undefined);
    assert.equal(unionMeta.outsideMembers, 0);

    // Bot owner returned as open_id matches adapter.botId().
    platform.addGroup("oc_bot_open", {
      name: "Bot open",
      ownerId: platform.botOpenId,
      ownerIdType: "open_id",
      tenantKey: platform.tenant,
      users: [{ union: "on_owner", name: "Owner", tenant: platform.tenant }],
    });
    const botOpenMeta = await adapter.groupMetadata("lark:oc_bot_open", `lark:${platform.tenant}`);
    assert.equal(botOpenMeta.ownerId, adapter.botId());

    // Bot owner returned as app_id matches adapter.botId() only for FUSHI's own appId.
    platform.addGroup("oc_bot_app", {
      name: "Bot app",
      ownerId: "cli_0123456789abcdef",
      ownerIdType: "app_id",
      tenantKey: platform.tenant,
      users: [{ union: "on_owner", name: "Owner", tenant: platform.tenant }],
    });
    assert.equal(
      (await adapter.groupMetadata("lark:oc_bot_app", `lark:${platform.tenant}`)).ownerId,
      adapter.botId(),
    );
    platform.addGroup("oc_other_app", {
      name: "Other app",
      ownerId: "cli_otherbot",
      ownerIdType: "app_id",
      tenantKey: platform.tenant,
    });
    assert.equal(
      (await adapter.groupMetadata("lark:oc_other_app", `lark:${platform.tenant}`)).ownerId,
      undefined,
    );

    // Non-bot open_id omits ownerId without calling the contact directory.
    platform.directory.set("on_owner", { openId: "ou_owner", name: "Owner" });
    platform.addGroup("oc_owner_open", {
      name: "Owner open",
      ownerId: "ou_owner",
      ownerIdType: "open_id",
      tenantKey: platform.tenant,
    });
    const beforeContact = platform.calls.filter((c) => c.api === "contact.user.get").length;
    assert.equal(
      (await adapter.groupMetadata("lark:oc_owner_open", `lark:${platform.tenant}`)).ownerId,
      undefined,
    );
    assert.equal(
      platform.calls.filter((c) => c.api === "contact.user.get").length,
      beforeContact,
      "no directory lookup for non-bot open_id",
    );

    // Spoofed union_id carrying the bot's open_id, user_id, or missing owner_id_type fail closed.
    platform.addGroup("oc_spoof_union", {
      name: "Spoof union",
      ownerId: platform.botOpenId,
      ownerIdType: "union_id",
    });
    assert.equal(
      (await adapter.groupMetadata("lark:oc_spoof_union", `lark:${platform.tenant}`)).ownerId,
      undefined,
    );
    platform.addGroup("oc_user_id", {
      name: "User ID",
      ownerId: "u_12345",
      ownerIdType: "user_id",
    });
    assert.equal(
      (await adapter.groupMetadata("lark:oc_user_id", `lark:${platform.tenant}`)).ownerId,
      undefined,
    );
    platform.addGroup("oc_no_type", {
      name: "Missing type",
      ownerId: platform.botOpenId,
    });
    assert.equal(
      (await adapter.groupMetadata("lark:oc_no_type", `lark:${platform.tenant}`)).ownerId,
      undefined,
    );
  });

  it("fetches bot info lazily when needed for bot-owned metadata and fails closed if bot info fails", async () => {
    const w1 = larkWorld({ now: () => NOW });
    assert.equal(w1.adapter.botId(), undefined, "not yet known before start or bot info lookup");
    w1.platform.addGroup("oc_bot_lazy", {
      name: "Bot lazy",
      ownerId: w1.platform.botOpenId,
      ownerIdType: "open_id",
    });
    const meta1 = await w1.adapter.groupMetadata("lark:oc_bot_lazy", `lark:${w1.platform.tenant}`);
    assert.equal(meta1.ownerId, `lark:${w1.platform.botOpenId}`);
    assert.equal(w1.adapter.botId(), `lark:${w1.platform.botOpenId}`);

    const w2 = larkWorld({ now: () => NOW });
    w2.platform.botInfoMode = "network";
    w2.platform.addGroup("oc_bot_fail", {
      name: "Bot fail",
      ownerId: w2.platform.botOpenId,
      ownerIdType: "open_id",
    });
    const meta2 = await w2.adapter.groupMetadata("lark:oc_bot_fail", `lark:${w2.platform.tenant}`);
    assert.equal(meta2.ownerId, undefined, "fails closed when bot info cannot be fetched");
    assert.equal(w2.adapter.botId(), undefined);
  });

  it("marks external and cross-tenant groups in groupMetadata and counts outside members", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_ext", {
      name: "External group",
      external: true,
      ownerId: "on_owner",
      ownerIdType: "union_id",
      users: [{ union: "on_owner", name: "Owner", tenant: platform.tenant }],
    });
    const ext = await adapter.groupMetadata("lark:oc_ext", `lark:${platform.tenant}`);
    assert.equal(ext.external, true);
    assert.equal(ext.outsideMembers, 1);

    platform.addGroup("oc_cross_tenant", {
      name: "Cross-tenant group",
      external: false,
      tenantKey: "tenant_other",
      ownerId: "on_owner",
      ownerIdType: "union_id",
      users: [{ union: "on_owner", name: "Owner", tenant: platform.tenant }],
    });
    const cross = await adapter.groupMetadata("lark:oc_cross_tenant", `lark:${platform.tenant}`);
    assert.equal(cross.external, true);
    assert.equal(cross.outsideMembers, 1);
  });
});

describe("Lark history read", () => {
  const T0 = Date.parse("2026-11-12T08:00:00.000Z");
  const opts = (
    o: Partial<{ since: number; until: number; limit: number; chatKind: "dm" | "group" }> = {},
  ) => ({
    chatKind: o.chatKind ?? ("group" as const),
    since: new Date(o.since ?? T0),
    until: new Date(o.until ?? T0 + 3_600_000),
    limit: o.limit ?? 200,
  });

  it("declares the capability and reads with the SDK's message list, newest first, in seconds", async () => {
    const { platform, adapter } = await started();
    assert.equal(adapter.capabilities.historyRead, true);
    await adapter.readHistory("lark:oc_team", opts({ limit: 70 }));
    const call = platform.calls.find((c) => c.api === "message.list");
    assert.deepEqual(call?.payload.params, {
      container_id_type: "chat",
      container_id: "oc_team",
      start_time: String(T0 / 1000),
      end_time: String(T0 / 1000 + 3600),
      sort_type: "ByCreateTimeDesc",
      page_size: 50,
    });
  });

  it("returns the newest `limit` messages oldest first, normalised like live ones, FUSHI's own left out", async () => {
    const { platform, adapter } = await started();
    platform.unionIds.set("ou_bob", "on_bob");
    for (let i = 1; i <= 5; i++) {
      platform.postWhileDown({
        id: `om_h${i}`,
        chat: "oc_team",
        at: T0 + i * 1000,
        sender: { open: "ou_bob" },
        text: `m${i}`,
      });
    }
    platform.postWhileDown({
      id: "om_own",
      chat: "oc_team",
      at: T0 + 6000,
      sender: { type: "app", appId: "cli_0123456789abcdef" },
      text: "FUSHI's reply",
    });
    platform.postWhileDown({
      id: "om_del",
      chat: "oc_team",
      at: T0 + 7000,
      sender: { open: "ou_bob" },
      deleted: true,
    });
    const r = await adapter.readHistory("lark:oc_team", opts({ limit: 4 }));
    // The own message and the deleted one take two of the four; the newest real ones follow.
    assert.deepEqual(
      r.messages.map((m) => [m.text, m.senderId, m.dedupId, m.sentAt]),
      [
        ["m4", "lark:on_bob", "lark:message/om_h4", new Date(T0 + 4000).toISOString()],
        ["m5", "lark:on_bob", "lark:message/om_h5", new Date(T0 + 5000).toISOString()],
      ],
    );
    assert.equal(r.more, true);
    assert.equal(r.skipped, 1);
    assert.equal(r.messages[0]?.chatKind, "group");
  });

  it("pages until the limit", async () => {
    const { platform, adapter } = await started();
    platform.unionIds.set("ou_bob", "on_bob");
    for (let i = 1; i <= 120; i++) {
      platform.postWhileDown({
        id: `om_p${i}`,
        chat: "oc_team",
        at: T0 + i * 1000,
        sender: { open: "ou_bob" },
        text: `m${i}`,
      });
    }
    const r = await adapter.readHistory("lark:oc_team", opts({ limit: 110 }));
    assert.equal(r.messages.length, 110);
    assert.equal(r.messages[0]?.text, "m11");
    assert.equal(r.messages.at(-1)?.text, "m120");
    assert.equal(r.more, true);
    assert.deepEqual(
      platform.calls
        .filter((c) => c.api === "message.list")
        .map((c) => (c.payload.params as { page_size: number }).page_size),
      [50, 50, 10],
    );
    const all = await adapter.readHistory("lark:oc_team", opts({ limit: 200 }));
    assert.equal(all.messages.length, 120);
    assert.equal(all.more, false);
  });

  it("names people by union_id: from live events, else by reading the message once with union IDs", async () => {
    const { platform, adapter } = await started();
    // A live message taught the adapter Alice's IDs.
    await platform.message({
      id: "om_live",
      chat: "oc_team",
      sender: { union: "on_alice", open: "ou_alice" },
      content: { text: "hi" },
    });
    platform.unionIds.set("ou_bob", "on_bob");
    platform.postWhileDown({
      id: "om_a",
      chat: "oc_team",
      at: T0 + 1000,
      sender: { open: "ou_alice" },
      text: "from alice",
    });
    platform.postWhileDown({
      id: "om_b",
      chat: "oc_team",
      at: T0 + 2000,
      sender: { open: "ou_bob" },
      text: "@_user_1 @_user_2 look",
      mentions: [
        { key: "@_user_1", open: platform.botOpenId, name: "FUSHI" },
        { key: "@_user_2", open: "ou_alice", name: "Alice" },
      ],
    });
    platform.postWhileDown({
      id: "om_b2",
      chat: "oc_team",
      at: T0 + 3000,
      sender: { open: "ou_bob" },
      text: "again",
    });
    platform.postWhileDown({
      id: "om_x",
      chat: "oc_team",
      at: T0 + 4000,
      sender: { open: "ou_stranger" },
      text: "who",
    });
    const r = await adapter.readHistory("lark:oc_team", opts());
    assert.deepEqual(
      r.messages.map((m) => [m.senderId, m.text, m.mentionsBot, m.mentions]),
      [
        ["lark:on_alice", "from alice", false, []],
        ["lark:on_bob", "@Alice look", true, ["lark:on_alice"]],
        ["lark:on_bob", "again", false, []],
      ],
    );
    // One lookup for Bob (then cached), one for the stranger, who stays unknown and is skipped.
    assert.deepEqual(
      platform.calls
        .filter((c) => c.api === "message.get")
        .map((c) => (c.payload.path as { message_id: string }).message_id),
      ["om_b", "om_x"],
    );
    assert.equal(r.skipped, 1);
  });

  it("gives another bot's message with its app ID and bot kind", async () => {
    const { platform, adapter } = await started();
    platform.postWhileDown({
      id: "om_alert",
      chat: "oc_oncall",
      at: T0 + 1000,
      sender: { type: "app", appId: "cli_alerts" },
      text: "CPU high",
    });
    const r = await adapter.readHistory("lark:oc_oncall", opts());
    assert.deepEqual(
      r.messages.map((m) => [m.senderId, m.senderKind, m.text]),
      [["lark:cli_alerts", "bot", "CPU high"]],
    );
  });

  it("fails as an AdapterError without request details", async () => {
    const { platform, adapter } = await started();
    platform.failing.add("message.list");
    await assert.rejects(adapter.readHistory("lark:oc_team", opts()), AdapterError);
  });
});

describe("Lark controls card placement (mocked SDK)", () => {
  const OWNER = "lark:on_owner";
  const acl = aclSchema(["lark"]).parse({ owner: { id: OWNER, tenantId: "lark:tenant_home" }, chats: [] });

  async function card(refuseTopNotice: boolean) {
    const s = await started();
    s.platform.refuseTopNotice = refuseTopNotice;
    const logs: string[] = [];
    const out = new ChatOut({ adapter: () => s.adapter, acl: () => acl });
    const owner = new OwnerDm({ db: s.db, adapter: () => s.adapter, out, acl: () => acl, now: () => NOW });
    const start = () =>
      new ControlsCard({
        db: s.db,
        adapter: () => s.adapter,
        owner,
        out,
        acl: () => acl,
        view: () => ({ state: "running" }),
        now: () => NOW,
        time: (d) => d.toISOString().slice(11, 16),
        log: (m) => logs.push(m),
      });
    return { ...s, logs, start };
  }

  it("makes the card the owner's DM's top notice, and the next start's card replaces it", async () => {
    const s = await card(false);
    await s.start().ensure();
    const rec = controlsCard(s.db);
    assert.ok(rec);
    const chat = toPlatform(rec.chatId);
    assert.equal(chat, "oc_dm_on_owner");
    assert.equal(s.platform.topNotices.get(chat), toPlatform(rec.messageId));
    assert.deepEqual([rec.placement, rec.pinned], ["top_notice", false]);
    assert.deepEqual(
      s.platform.calls.filter((c) => c.api.startsWith("pin.")),
      [],
    );
    // The next start posts a new card, makes it the top notice and patches the old one to a muted line.
    const before = s.platform.calls.length;
    await s.start().ensure();
    const next = controlsCard(s.db);
    assert.ok(next && next.messageId !== rec.messageId);
    assert.equal(s.platform.topNotices.get(chat), toPlatform(next.messageId));
    assert.deepEqual(
      s.platform.calls.slice(before).map((c) => c.api),
      ["message.create", "chatTopNotice.putTopNotice", "message.patch"],
    );
    const patch = s.platform.calls.at(-1)?.payload as {
      path: { message_id: string };
      data: { content: string };
    };
    assert.equal(patch.path.message_id, toPlatform(rec.messageId));
    const muted = JSON.parse(patch.data.content) as { header?: unknown; body: { elements: unknown[] } };
    assert.equal(muted.header, undefined);
    assert.deepEqual(muted.body.elements, [
      { tag: "markdown", content: "<font color='grey'>Replaced by a newer card · 10:00</font>" },
    ]);
  });

  it("pins the card where Lark refuses the top notice, and the next start unpins it for the new one", async () => {
    const s = await card(true);
    await s.start().ensure();
    const rec = controlsCard(s.db);
    assert.ok(rec);
    const chat = toPlatform(rec.chatId);
    assert.deepEqual(
      s.platform.calls
        .filter((c) => c.api === "chatTopNotice.putTopNotice" || c.api === "pin.create")
        .map((c) => c.api),
      ["chatTopNotice.putTopNotice", "pin.create"],
    );
    assert.deepEqual(s.platform.pins.get(chat), [toPlatform(rec.messageId)]);
    assert.deepEqual([rec.placement, rec.pinned], ["pin", true]);
    assert.match(s.logs.join("\n"), /top notice refused, pinning instead: top notice: Lark code 232999/);
    // The next start posts and pins a new card, unpins the old one and patches it to the replaced line.
    const before = s.platform.calls.length;
    await s.start().ensure();
    assert.deepEqual(
      s.platform.calls.slice(before).map((c) => c.api),
      ["message.create", "chatTopNotice.putTopNotice", "pin.create", "pin.delete", "message.patch"],
    );
    const next = controlsCard(s.db);
    assert.ok(next);
    assert.deepEqual(s.platform.pins.get(chat), [toPlatform(next.messageId)]);
  });
});

describe("Lark progress card (CardKit, plain updates, mocked SDK)", () => {
  const apis = (p: FakeLarkPlatform) => p.calls.map((c) => c.api).filter((a) => a !== "bot.info");
  const STOP = { purpose: "stop" as const, refId: "s1", hash: "h".repeat(64), nonce: "n".repeat(32) };
  type CardJson = {
    schema: string;
    config: { streaming_mode: boolean };
    body: {
      elements: Array<{
        tag: string;
        element_id?: string;
        content?: string;
        type?: string;
        text?: { content: string };
        behaviors?: Array<{ type: string; value: Record<string, string> }>;
      }>;
    };
  };

  it("a progress card in a thread of the DM goes in as a reply in that thread (owner decision 2026-12-13)", async () => {
    const { platform, adapter } = await started();
    await platform.message({
      id: "om_root",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner" },
      content: { text: "the aside" },
      thread: "omt_dm",
    });
    const h = await adapter.openProgress(
      "lark:oc_dm",
      { activity: "Read file · 31 s" },
      { replyTo: "lark:om_root", inThread: true },
    );
    assert.equal(h.chatId, "lark:oc_dm");
    assert.equal(platform.calls.filter((c) => c.api === "message.create").length, 0, "not into the chat");
    const reply = platform.calls.find((c) => c.api === "message.reply")?.payload as {
      path: { message_id: string };
      data: { msg_type: string; reply_in_thread: boolean };
    };
    assert.deepEqual(
      [reply.path.message_id, reply.data.msg_type, reply.data.reply_in_thread],
      ["om_root", "interactive", true],
    );
  });

  it("creates a card entity with the Stop button, replaces it in sequence, then collapses it without the button", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_dm");
    const h = await adapter.openProgress("lark:oc_dm", { activity: "Read file · 31 s" }, { stop: STOP });
    assert.equal(h.chatId, "lark:oc_dm");
    const create = platform.calls.find((c) => c.api === "card.create")?.payload as {
      data: { type: string; data: string };
    };
    assert.equal(create.data.type, "card_json");
    const card = JSON.parse(create.data.data) as CardJson;
    assert.equal(card.schema, "2.0");
    assert.equal(card.config.streaming_mode, false, "no streaming mode: the button stays clickable");
    assert.deepEqual(
      card.body.elements.map((e) => [e.tag, e.element_id]),
      [
        ["markdown", "fushi_activity"],
        ["button", undefined],
      ],
      "activity and the Stop button: no answer area",
    );
    assert.match(card.body.elements[0]?.content ?? "", /Read file · 31 s/);
    const button = card.body.elements[1];
    assert.equal(button?.text?.content, "Stop");
    assert.equal(button?.type, "danger");
    assert.deepEqual(button?.behaviors, [
      { type: "callback", value: { fushi: "1", p: "stop", r: "s1", h: STOP.hash, n: STOP.nonce, c: "stop" } },
    ]);
    const sent = platform.calls.find((c) => c.api === "message.create")?.payload as {
      params: { receive_id_type: string };
      data: { receive_id: string; msg_type: string; content: string };
    };
    assert.deepEqual(sent.params, { receive_id_type: "chat_id" });
    assert.equal(sent.data.receive_id, "oc_dm");
    assert.equal(sent.data.msg_type, "interactive");
    assert.deepEqual(JSON.parse(sent.data.content), { type: "card", data: { card_id: h.ref } });

    await adapter.updateProgress(h, { activity: "Read file · 31 s" });
    await adapter.updateProgress(h, { activity: "Read file · code_search · 34 s" });
    await adapter.updateProgress(h, { activity: "Read file · code_search · 34 s" });
    await adapter.updateProgress(h, { activity: "Read file · code_search · <b>x</b> · 39 s" });
    const updates = platform.calls
      .filter((c) => c.api === "card.update")
      .map(
        (c) => c.payload as { path: { card_id: string }; data: { card: { data: string }; sequence: number } },
      );
    assert.deepEqual(
      updates.map((u) => u.data.sequence),
      [1, 2],
      "only what changed, each with the next sequence",
    );
    assert.ok(updates.every((u) => u.path.card_id === h.ref));
    const live = JSON.parse(updates[1]?.data.card.data ?? "{}") as CardJson;
    assert.equal(
      live.body.elements[0]?.content,
      "<font color='grey'>Read file · code_search · &lt;b&gt;x&lt;/b&gt; · 39 s</font>",
      "nothing in the line opens a tag",
    );
    assert.equal(live.body.elements[1]?.tag, "button", "the button stays on every update");

    const summary = {
      outcome: "done" as const,
      line: "✓ Done · read 2 files · ran 1 search · 42 s",
      steps: [{ label: "Read file" }, { label: '<at user_id="all"></at>git **log**' }],
      more: 3,
    };
    await adapter.closeProgress(h, summary);
    const last = platform.calls.filter((c) => c.api === "card.update").at(-1)?.payload as {
      path: { card_id: string };
      data: { card: { type: string; data: string }; sequence: number };
    };
    assert.equal(last.path.card_id, h.ref);
    assert.equal(last.data.card.type, "card_json");
    assert.equal(last.data.sequence, 3, "the collapse takes the next sequence");
    assert.deepEqual(apis(platform), [
      "card.create",
      "message.create",
      "card.update",
      "card.update",
      "card.update",
    ]);
    assert.equal(platform.recalled.size, 0, "never recalled");
    const collapsed = platform.cards.get(h.ref);
    assert.ok(collapsed);
    assert.equal(collapsed.streaming, false);
    const body = (
      collapsed.card as {
        body: {
          elements: Array<{
            tag: string;
            text_size?: string;
            content?: string;
            expanded?: boolean;
            header?: { title: { content: string }; icon: { token: string } };
            border?: unknown;
            elements?: Array<{ tag: string; text: unknown }>;
          }>;
        };
      }
    ).body.elements;
    assert.deepEqual(
      body.map((e) => e.tag),
      ["markdown", "collapsible_panel"],
      "the collapsed card has no button",
    );
    assert.equal(body[0]?.text_size, "notation");
    assert.equal(
      body[0]?.content,
      "<font color='grey'>✓ Done · read 2 files · ran 1 search · 42 s</font>",
      "one quiet line",
    );
    const panel = body[1];
    assert.equal(panel?.expanded, false, "the steps start collapsed");
    assert.equal(panel?.header?.title.content, "**Steps**");
    assert.equal(panel?.header?.icon.token, "down-small-ccm_outlined");
    assert.ok(panel?.border, "the restyled frame");
    assert.deepEqual(panel?.elements?.[0]?.text, {
      tag: "plain_text",
      content: `Read file\n<${JOINER}at user_id="all"><${JOINER}/at>git **log**\n+3 more`,
      text_size: "notation",
    });
    await assert.rejects(adapter.closeProgress(h, summary), SendRefused);
    await assert.rejects(adapter.updateProgress(h, { activity: "x" }), SendRefused);
  });

  it("without a token there is no button; a refused update throws; a forged handle is refused", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_team");
    const h = await adapter.openProgress("lark:oc_team", { activity: "working on it…" });
    const create = platform.calls.find((c) => c.api === "card.create")?.payload as { data: { data: string } };
    const card = JSON.parse(create.data.data) as CardJson;
    assert.deepEqual(
      card.body.elements.map((e) => e.tag),
      ["markdown"],
    );
    const summary = { outcome: "stopped" as const, line: "✗ Stopped · 9 s", steps: [], more: 0 };
    await assert.rejects(adapter.closeProgress({ ...h, chatId: "lark:oc_other" }, summary), SendRefused);
    platform.refuseCardUpdate = true;
    await assert.rejects(adapter.closeProgress(h, summary), AdapterError);
    assert.deepEqual(apis(platform).slice(-1), ["card.update"]);
    assert.ok(!apis(platform).includes("message.delete"), "no recall");
    const sent = platform.calls.find((c) => c.api === "card.update")?.payload as {
      data: { card: { data: string } };
    };
    const collapsed = JSON.parse(sent.data.card.data) as { body: { elements: Array<{ tag: string }> } };
    assert.deepEqual(
      collapsed.body.elements.map((e) => e.tag),
      ["markdown"],
      "no steps: no Steps section, no button",
    );
  });
});

describe("Lark approval cards: colour by outcome", () => {
  const token: CardToken = { purpose: "approval", refId: "a1", hash: HASH, nonce: NONCE };
  const base = {
    form: "approval" as const,
    title: "Run a command",
    summary: "git push",
    action: "git push",
    reasons: [],
    token,
    buttons: [],
  };
  const template = (m: Parameters<typeof renderCard>[0]) =>
    (renderCard(m) as { header: { template: string } }).header.template;
  for (const [outcome, colour] of [
    ["approved", "green"],
    ["denied", "red"],
    ["expired", "grey"],
    ["cancelled", "grey"],
  ] as const) {
    it(`${outcome} → ${colour}`, () => {
      assert.equal(template({ ...base, resolved: "decided", outcome }), colour);
    });
  }
  it("pending stays orange; decided without an outcome is grey (the decided text is never parsed)", () => {
    assert.equal(template(base), "orange");
    assert.equal(template({ ...base, resolved: "✓ Approved" }), "grey");
  });
});

describe("Lark SDK log lines", () => {
  const SECRET = "app-secret-value-1234";

  it("prints the SDK's warning content: the logger proxy passes its arguments as one array", () => {
    assert.equal(formatSdkLog([["no app ticket"]]), "no app ticket");
    assert.equal(
      formatSdkLog([["failed to obtain token", new Error("socket hang up")]]),
      "failed to obtain token · socket hang up",
    );
    assert.equal(formatSdkLog([[]]), "(no details)");
  });

  it("a request error shows the status, method, API path and the platform's code and message, not the body", () => {
    // What the SDK's formatErrors hands the logger for a failed CardKit call.
    const line = formatSdkLog([
      [
        {
          message: "Request failed with status code 400",
          config: {
            method: "put",
            url: "https://open.example/open-apis/cardkit/v1/cards/7355/settings?user_id_type=open_id",
            data: '{"settings":"{\\"summary\\":\\"the answer text\\"}"}',
            params: { receive_id: "oc_secretchat" },
          },
          request: {
            protocol: "https:",
            host: "open.example",
            path: "/open-apis/cardkit/v1/cards/7355/settings",
            method: "PUT",
          },
          response: {
            status: 400,
            statusText: "Bad Request",
            data: { code: 300309, msg: "streaming mode is closed", data: { content: "the answer text" } },
          },
        },
        { code: 300309, msg: "streaming mode is closed", log_id: "2026111201", troubleshooter: "https://x" },
      ],
    ]);
    assert.match(line, /Request failed with status code 400/);
    assert.match(
      line,
      /method=put url=https:\/\/open\.example\/open-apis\/cardkit\/v1\/cards\/7355\/settings/,
    );
    assert.match(line, /status=400 statusText=Bad Request/);
    assert.match(line, /code=300309 msg=streaming mode is closed/);
    assert.match(line, /log_id=2026111201/);
    assert.doesNotMatch(line, /answer text|oc_secretchat|user_id_type/);
  });

  it("redacts known secret values and access tokens, and caps the line", () => {
    const line = formatSdkLog(
      [
        [
          `token request with ${SECRET} failed`,
          { message: "Authorization: Bearer t-g1044abcdefabcdefabcdef1234 rejected" },
        ],
      ],
      [SECRET],
    );
    assert.doesNotMatch(line, new RegExp(SECRET));
    assert.doesNotMatch(line, /t-g1044/);
    assert.match(line, /\[redacted\]/);
    assert.ok(formatSdkLog([["x".repeat(2_000)]]).length <= 500);
  });

  it("never throws and never prints an object's other fields", () => {
    fc.assert(
      fc.property(fc.array(fc.anything(), { maxLength: 5 }), (args) => {
        const line = formatSdkLog([args], [SECRET]);
        assert.equal(typeof line, "string");
        assert.ok(line.length <= 500);
      }),
    );
  });
});

describe("Lark progress card: the session's status line and the turn's line (mocked SDK)", () => {
  type Card = { body: { elements: Array<{ tag: string; element_id?: string; text?: unknown }> } };
  it("shows `headline` above the activity as plain text, sends only changes, and drops it at the collapse", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_dm");
    const h = await adapter.openProgress("lark:oc_dm", { activity: "Read file · 31 s" });
    const created = platform.calls.find((c) => c.api === "card.create")?.payload as {
      data: { data: string };
    };
    assert.deepEqual(
      (JSON.parse(created.data.data) as Card).body.elements.map((e) => e.element_id),
      ["fushi_activity"],
      "no headline until the session sets one",
    );
    const view = { headline: 'Moving **tools** <at user_id="all"></at>\nnext', activity: "Read file · 31 s" };
    await adapter.updateProgress(h, view);
    await adapter.updateProgress(h, view);
    const updates = platform.calls.filter((c) => c.api === "card.update");
    assert.equal(updates.length, 1, "the same view isn't sent again");
    const payload = updates[0]?.payload as { data: { card: { data: string } } } | undefined;
    const card = JSON.parse(payload?.data.card.data ?? "{}") as Card;
    assert.deepEqual(
      card.body.elements.map((e) => [e.tag, e.element_id]),
      [
        ["div", "fushi_headline"],
        ["markdown", "fushi_activity"],
      ],
    );
    // Plain text, one line, and no tag opens (`<` carries a word joiner; the text shows as written).
    assert.deepEqual(card.body.elements[0]?.text, {
      tag: "plain_text",
      content: `Moving **tools** <${JOINER}at user_id="all"><${JOINER}/at> next`,
    });
    await adapter.closeProgress(h, {
      outcome: "done",
      line: "✓ Done · 42 s",
      turn: "Turn: 12 min · 2 commits · pushed fushi/<b>x</b>",
      steps: [],
      more: 0,
    });
    const last = platform.calls.filter((c) => c.api === "card.update").at(-1)?.payload as {
      data: { card: { data: string } };
    };
    assert.doesNotMatch(last.data.card.data, /Moving|fushi_headline/);
    const collapsed = JSON.parse(last.data.card.data) as { body: { elements: Array<{ content?: string }> } };
    assert.equal(
      collapsed.body.elements[0]?.content,
      "<font color='grey'>✓ Done · 42 s</font>\n<font color='grey'>Turn: 12 min · 2 commits · pushed fushi/&lt;b&gt;x&lt;/b&gt;</font>",
      "the turn's line under the summary, escaped the same way",
    );
  });
});

describe("Lark progress card failures are reported for the audit log (mocked SDK)", () => {
  it("a refused collapse reaches onCardFailed with Lark's code and message", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_team");
    const acl = aclSchema(["lark"]).parse({
      owner: { id: "lark:on_owner", tenantId: "lark:tenant_home" },
      chats: [],
    });
    const failed: Array<[string, string, string]> = [];
    const out = new ChatOut({
      adapter: () => adapter,
      acl: () => acl,
      onCardFailed: (chatId, op, reason) => failed.push([chatId, op, reason]),
    });
    const h = await adapter.openProgress("lark:oc_team", { activity: "git log…" });
    platform.refuseCardUpdate = true;
    const r = await out.closeProgress(h, { outcome: "done", line: "✓ Done · 3 s", steps: [], more: 0 });
    assert.equal(r.ok, false);
    assert.deepEqual(
      failed.map(([c, op]) => [c, op]),
      [["lark:oc_team", "close"]],
    );
    assert.match(failed[0]?.[2] ?? "", /Lark code 300500 \(card update failed\)/);
  });
});

describe("Lark reads by ID, own messages and order", () => {
  const T0 = Date.parse("2026-11-12T08:00:00.000Z");
  const opts = {
    chatKind: "group" as const,
    since: new Date(T0),
    until: new Date(T0 + 3_600_000),
    limit: 10,
  };

  function seed(platform: FakeLarkPlatform) {
    platform.unionIds.set("ou_bob", "on_bob");
    platform.postWhileDown({
      id: "om_p1",
      chat: "oc_team",
      at: T0 + 1000,
      sender: { open: "ou_bob" },
      text: "one",
    });
    platform.postWhileDown({
      id: "om_own",
      chat: "oc_team",
      at: T0 + 2000,
      sender: { type: "app", appId: "cli_0123456789abcdef" },
      text: "FUSHI's reply",
    });
    platform.postWhileDown({
      id: "om_p2",
      chat: "oc_team",
      at: T0 + 3000,
      sender: { open: "ou_bob" },
      text: "two",
    });
    platform.postWhileDown({
      id: "om_x",
      chat: "oc_other",
      at: T0 + 4000,
      sender: { open: "ou_bob" },
      text: "other",
    });
  }

  it("reads FUSHI's own messages back on request, and the oldest end of the window", async () => {
    const { platform, adapter } = await started();
    seed(platform);
    const r = await adapter.readHistory("lark:oc_team", { ...opts, includeOwn: true });
    assert.deepEqual(
      r.messages.map((m) => m.text),
      ["one", "two"],
    );
    assert.deepEqual(
      r.own?.map((m) => [m.messageId, m.text, m.chatId]),
      [["lark:om_own", "FUSHI's reply", "lark:oc_team"]],
    );
    const oldest = await adapter.readHistory("lark:oc_team", { ...opts, limit: 1, order: "oldest" });
    assert.deepEqual(
      oldest.messages.map((m) => m.text),
      ["one"],
    );
    assert.equal(
      (
        platform.calls.filter((c) => c.api === "message.list").at(-1)?.payload.params as {
          sort_type?: string;
        }
      )?.sort_type,
      "ByCreateTimeAsc",
    );
  });

  it("reads one message by ID with union IDs, only when the platform puts it in that chat", async () => {
    const { platform, adapter } = await started();
    seed(platform);
    const got = await adapter.readMessage("lark:oc_team", "lark:om_p1", { chatKind: "group" });
    assert.equal(got?.kind, "other");
    assert.equal(got?.kind === "other" && got.message.senderId, "lark:on_bob");
    assert.equal(got?.message.text, "one");
    assert.deepEqual(platform.calls.at(-1)?.payload.params, { user_id_type: "union_id" });
    const own = await adapter.readMessage("lark:oc_team", "lark:om_own", { chatKind: "group" });
    assert.deepEqual(own?.kind === "own" && [own.message.text, own.message.chatId], [
      "FUSHI's reply",
      "lark:oc_team",
    ]);
    // Another chat's message, asked for as this chat's: nothing.
    assert.equal(await adapter.readMessage("lark:oc_team", "lark:om_x", { chatKind: "group" }), undefined);
  });

  it("read receipts and a person opening FUSHI's DM are handled silently", async () => {
    const { platform, events } = await started();
    // The check below means something: an event nobody handles gets the SDK's "no … handle" answer.
    assert.match(
      String(await platform.deliver("im.unknown.event_v9", {})),
      /no im\.unknown\.event_v9 event handle/,
    );
    for (const type of ["im.message.message_read_v1", "im.chat.access_event.bot_p2p_chat_entered_v1"]) {
      const r = await platform.deliver(type, {
        reader: { reader_id: { union_id: "on_bob" } },
        message_id_list: ["om_1"],
      });
      // The dispatcher answers "no … handle" for an event nobody registered.
      assert.ok(typeof r !== "string" || !r.includes("handle"), `${type}: ${String(r)}`);
    }
    assert.deepEqual(events, []);
  });
});

describe("Lark forwarded chat history (merge_forward)", () => {
  const T0 = Date.parse("2026-11-13T06:20:00.000Z");
  const item = (
    id: string,
    o: {
      at?: number;
      sender?: { id: string; id_type: string; sender_type: string };
      type?: string;
      content?: unknown;
      mentions?: Array<{ key: string; id: string; id_type: string; name: string }>;
    } = {},
  ): HistoryItem => ({
    message_id: id,
    msg_type: o.type ?? "text",
    create_time: String(o.at ?? T0),
    sender: o.sender ?? { id: "on_alice", id_type: "union_id", sender_type: "user" },
    body: { content: typeof o.content === "string" ? o.content : JSON.stringify(o.content ?? { text: id }) },
    ...(o.mentions ? { mentions: o.mentions } : {}),
  });
  const bundleItem = (id: string, at = T0): HistoryItem =>
    item(id, { at, type: "merge_forward", content: "Merged and Forwarded Message" });
  /** Alice's name, learnt the way the adapter learns names: someone mentions her. */
  async function knowAlice(platform: FakeLarkPlatform) {
    await platform.message({
      id: "om_hi",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner", open: "ou_owner" },
      content: { text: "ask @_user_1" },
      mentions: [{ key: "@_user_1", union: "on_alice", open: "ou_alice", name: "Alice Tan" }],
    });
  }
  const forward = (platform: FakeLarkPlatform, id: string, chat = "oc_dm") =>
    platform.message({
      id,
      chat,
      chatType: chat === "oc_dm" ? "p2p" : "group",
      sender: { union: "on_owner", open: "ou_owner" },
      type: "merge_forward",
      content: "Merged and Forwarded Message",
    });
  const messages = (events: AdapterEvent[]) =>
    events.filter((e): e is Extract<AdapterEvent, { type: "message" }> => e.type === "message");

  it("a live forward reaches the core as a transcript: names, times, mentions, media placeholders, in order", async () => {
    const { platform, events } = await started();
    await knowAlice(platform);
    platform.forwards.set("om_fw", {
      items: [
        item("om_c1", {
          at: T0,
          type: "post",
          content: { title: "Deploy", content: [[{ tag: "text", text: "stuck since 06:00" }]] },
        }),
        item("om_c2", {
          at: T0 + 60_000,
          sender: { id: "on_zed", id_type: "union_id", sender_type: "user" },
          content: { text: "@_user_1 can you look? cc @_user_2" },
          mentions: [
            { key: "@_user_1", id: platform.botOpenId, id_type: "open_id", name: "FUSHI" },
            { key: "@_user_2", id: "on_alice", id_type: "union_id", name: "Alice Tan" },
          ],
        }),
        item("om_c3", {
          at: T0 + 120_000,
          sender: { id: "on_zed", id_type: "union_id", sender_type: "user" },
          type: "image",
          content: { image_key: "img_1" },
        }),
        item("om_c4", {
          at: T0 + 180_000,
          sender: { id: "cli_0123456789abcdef", id_type: "app_id", sender_type: "app" },
          content: { text: "on it" },
        }),
      ],
    });
    await forward(platform, "om_fw");
    // A message right after it waits for the forward's read: the core gets them in order.
    await platform.message({
      id: "om_after",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner", open: "ou_owner" },
      content: { text: "can you see it?" },
    });
    await settle();
    const got = messages(events);
    assert.deepEqual(
      got.map((e) => e.messageId),
      ["lark:om_hi", "lark:om_fw", "lark:om_after"],
    );
    const fw = got[1];
    assert.equal(fw?.contentType, "forward");
    assert.equal(
      fw?.text,
      [
        "[forwarded history: 4 messages]",
        "[Alice Tan · 2026-11-13 06:20Z] Deploy",
        "  stuck since 06:00",
        "[participant 1 · 2026-11-13 06:21Z] can you look? cc @Alice Tan",
        "[participant 1 · 2026-11-13 06:22Z] [image ref=lark:om_fw/img_1]",
        "[FUSHI · 2026-11-13 06:23Z] on it",
      ].join("\n"),
    );
    // The image it shows is the forward's own attachment, referenced through the bundle in the chat.
    assert.deepEqual(fw?.attachments, [{ kind: "image", ref: "lark:om_fw/img_1" }]);
    const reads = platform.calls.filter((c) => c.api === "message.get");
    assert.deepEqual(
      reads.map((c) => [c.payload.path, c.payload.params]),
      [[{ message_id: "om_fw" }, { user_id_type: "union_id" }]],
    );
  });

  it("nested bundles: read from the same answer or by their own read, up to the depth cap", async () => {
    const { platform, events } = await started();
    // Inline: the nested bundle's messages come with the outer read.
    platform.forwards.set("om_in", {
      items: [item("om_a", { content: { text: "outer" } }), bundleItem("om_in2")],
      inline: true,
    });
    platform.forwards.set("om_in2", { items: [item("om_b", { content: { text: "inner" } })] });
    await forward(platform, "om_in");
    await settle();
    assert.match(
      msg(events).text,
      /^\[forwarded history: 2 messages\]\n\[participant 1 · [^\]]+\] outer\n\[participant 1 · [^\]]+\] forwarded 1 message: \{\n {2}\[participant 1 · [^\]]+\] inner\n\}$/,
    );
    assert.equal(platform.calls.filter((c) => c.api === "message.get").length, 1, "one read for both");
    // Separate reads, three levels deep: the third is past the cap and only named.
    platform.forwards.set("om_l1", { items: [bundleItem("om_l2")] });
    platform.forwards.set("om_l2", { items: [bundleItem("om_l3")] });
    platform.forwards.set("om_l3", { items: [bundleItem("om_l4")] });
    platform.forwards.set("om_l4", { items: [item("om_deep", { content: { text: "too deep" } })] });
    await forward(platform, "om_l1");
    await settle();
    const deep = msg(events).text;
    assert.ok(!deep.includes("too deep"));
    assert.match(deep, /\[forwarded history: not expanded\]/);
    assert.deepEqual(
      platform.calls
        .filter((c) => c.api === "message.get")
        .slice(1)
        .map((c) => (c.payload.path as { message_id: string }).message_id),
      ["om_l1", "om_l2", "om_l3"],
    );
  });

  it("past the message cap the rest is +N more and nested bundles there aren't read", async () => {
    const { platform, events } = await started();
    const many = Array.from({ length: FORWARD_CAPS.messages + 5 }, (_, i) =>
      item(`om_m${i}`, { at: T0 + i * 1000, content: { text: `m${i}` } }),
    );
    platform.forwards.set("om_big", { items: [...many, bundleItem("om_tail", T0 + 999_000)] });
    platform.forwards.set("om_tail", { items: [item("om_t", { content: { text: "tail" } })] });
    await forward(platform, "om_big");
    await settle();
    const text = msg(events).text;
    assert.match(text, /^\[forwarded history: 56 messages\]/);
    assert.match(text, /\n\(\+\d+ more\)$/);
    assert.ok(text.length <= FORWARD_CAPS.chars + 100);
    assert.equal(
      platform.calls.filter((c) => c.api === "message.get").length,
      1,
      "the tail bundle isn't read",
    );
  });

  it("a read that fails, is refused or never answers is a placeholder; the message still goes to the core", async () => {
    const { platform, events, clock } = await started();
    platform.forwards.set("om_no", { items: [item("om_x")] });
    platform.refuseForward.add("om_no");
    await forward(platform, "om_no");
    await settle();
    assert.deepEqual([msg(events).messageId, msg(events).text], ["lark:om_no", FORWARD_UNREADABLE]);
    platform.forwards.set("om_net", { items: [item("om_x")] });
    platform.failing.add("message.get");
    await forward(platform, "om_net");
    await settle();
    assert.equal(msg(events).text, FORWARD_UNREADABLE);
    platform.failing.delete("message.get");
    // A nested bundle that fails: only that entry says so.
    platform.forwards.set("om_part", {
      items: [item("om_ok", { content: { text: "fine" } }), bundleItem("om_bad")],
    });
    platform.forwards.set("om_bad", { items: [item("om_y")] });
    platform.refuseForward.add("om_bad");
    await forward(platform, "om_part");
    await settle();
    assert.match(
      msg(events).text,
      /fine\n\[participant 1 · [^\]]+\] \[forwarded history: could not be read\]$/,
    );
    // A read that hangs: the message goes on after the timeout, and so does the one queued behind it.
    platform.forwards.set("om_hang", { items: [item("om_z")] });
    platform.hangForward.add("om_hang");
    await forward(platform, "om_hang");
    await platform.message({
      id: "om_next",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner" },
      content: { text: "hello?" },
    });
    await settle();
    assert.equal(msg(events).messageId, "lark:om_part", "both wait for the read");
    await clock.advance(FORWARD_READ_TIMEOUT_MS);
    assert.deepEqual(
      messages(events)
        .slice(-2)
        .map((e) => [e.messageId, e.text]),
      [
        ["lark:om_hang", FORWARD_UNREADABLE],
        ["lark:om_next", "hello?"],
      ],
    );
  });

  it("history reads and a message read back by ID expand a forward too (one read for readMessage)", async () => {
    const { platform, adapter } = await started();
    platform.unionIds.set("ou_owner", "on_owner");
    const parent: HistoryItem = {
      ...bundleItem("om_hfw", T0 + 1000),
      chat_id: "oc_team",
      sender: { id: "ou_owner", id_type: "open_id", sender_type: "user", tenant_key: platform.tenant },
    };
    platform.history.set("oc_team", [parent]);
    platform.messages.set("om_hfw", "oc_team");
    platform.forwards.set("om_hfw", { items: [item("om_h1", { content: { text: "from history" } })] });
    const r = await adapter.readHistory("lark:oc_team", {
      chatKind: "group",
      since: new Date(T0),
      until: new Date(T0 + 3_600_000),
      limit: 10,
    });
    assert.equal(r.messages[0]?.contentType, "forward");
    assert.match(r.messages[0]?.text ?? "", /\] from history$/);
    const before = platform.calls.filter((c) => c.api === "message.get").length;
    const got = await adapter.readMessage("lark:oc_team", "lark:om_hfw", { chatKind: "group" });
    assert.match(got?.message.text ?? "", /^\[forwarded history: 1 message\]\n.*from history$/);
    assert.equal(platform.calls.filter((c) => c.api === "message.get").length, before + 1, "one read");
  });
});

describe("Lark images (readAttachment)", () => {
  const PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(40),
  ]);
  const stored = (platform: FakeLarkPlatform, id: string, chat: string, type: string, content: unknown) => {
    const item: HistoryItem = {
      message_id: id,
      chat_id: chat,
      msg_type: type,
      create_time: "1700000000000",
      sender: { id: "on_bob", id_type: "union_id", sender_type: "user", tenant_key: "tenant_home" },
      body: { content: JSON.stringify(content) },
    };
    platform.history.set(chat, [...(platform.history.get(chat) ?? []), item]);
    platform.messages.set(id, chat);
  };

  it("an image message and a post's img elements arrive as image attachments with references", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_i",
      chat: "oc_g",
      sender: { union: "on_bob", open: "ou_bob" },
      type: "image",
      content: { image_key: "img_v3_a" },
    });
    assert.deepEqual(msg(events).attachments, [{ kind: "image", ref: "lark:om_i/img_v3_a" }]);
    assert.equal(msg(events).contentType, "image");
    await platform.message({
      id: "om_p",
      chat: "oc_g",
      sender: { union: "on_bob", open: "ou_bob" },
      type: "post",
      content: {
        title: "",
        content: [[{ tag: "text", text: "see" }], [{ tag: "img", image_key: "img_v3_b" }]],
      },
    });
    const p = msg(events);
    assert.equal(p.contentType, "post");
    assert.equal(p.text, "see");
    assert.deepEqual(p.attachments, [{ kind: "image", ref: "lark:om_p/img_v3_b" }]);
  });

  it("downloads an image of a message in the chat with messageResource.get, type image", async () => {
    const { platform, adapter } = await started();
    stored(platform, "om_p", "oc_g", "post", {
      content: [
        [
          { tag: "text", text: "see" },
          { tag: "img", image_key: "img_v3_b" },
        ],
      ],
    });
    platform.resources.set("om_p/img_v3_b", { bytes: PNG, contentType: "image/png" });
    const r = await adapter.readAttachment("lark:oc_g", "lark:om_p/img_v3_b", { maxBytes: 1024 });
    assert.ok(r);
    assert.deepEqual(Buffer.from(r.bytes), PNG);
    assert.equal(r.mediaType, "image/png");
    assert.equal(r.messageId, "lark:om_p");
    assert.deepEqual(r.from, { kind: "other", senderId: "lark:on_bob", tenantId: "lark:tenant_home" });
    const calls = platform.calls.filter((c) => c.api === "messageResource.get" || c.api === "message.get");
    assert.deepEqual(
      calls.map((c) => [c.api, c.payload]),
      [
        ["message.get", { path: { message_id: "om_p" }, params: { user_id_type: "union_id" } }],
        [
          "messageResource.get",
          { path: { message_id: "om_p", file_key: "img_v3_b" }, params: { type: "image" } },
        ],
      ],
    );
  });

  it("never reads another chat's image, or a key the message doesn't carry; caps the download", async () => {
    const { platform, adapter } = await started();
    stored(platform, "om_i", "oc_other", "image", { image_key: "img_1" });
    stored(platform, "om_j", "oc_g", "image", { image_key: "img_2" });
    platform.resources.set("om_i/img_1", { bytes: PNG });
    platform.resources.set("om_j/img_2", { bytes: PNG });
    platform.resources.set("om_j/img_other", { bytes: PNG });
    assert.equal(await adapter.readAttachment("lark:oc_g", "lark:om_i/img_1", { maxBytes: 1024 }), undefined);
    assert.equal(
      await adapter.readAttachment("lark:oc_g", "lark:om_j/img_other", { maxBytes: 1024 }),
      undefined,
    );
    assert.equal(await adapter.readAttachment("lark:oc_g", "fake:om_j/img_2", { maxBytes: 1024 }), undefined);
    assert.equal(await adapter.readAttachment("lark:oc_g", "lark:om_j", { maxBytes: 1024 }), undefined);
    assert.equal(platform.calls.filter((c) => c.api === "messageResource.get").length, 0);
    await assert.rejects(
      adapter.readAttachment("lark:oc_g", "lark:om_j/img_2", { maxBytes: 10 }),
      (e: Error) => e.name === "AttachmentTooLarge",
    );
    // A refused download is an AdapterError without request details.
    platform.resources.delete("om_j/img_2");
    await assert.rejects(
      adapter.readAttachment("lark:oc_g", "lark:om_j/img_2", { maxBytes: 1024 }),
      (e: Error) => e.name === "AdapterError" && /download image: HTTP 400, Lark code 234003/.test(e.message),
    );
  });

  /** A PNG the image reader can size (40 × 30). */
  const SHOT = png(40, 30);
  /** A message inside a forwarded bundle (no chat of its own). */
  const child = (id: string, type: string, content: unknown, at = 1700000000000): HistoryItem => ({
    message_id: id,
    msg_type: type,
    create_time: String(at),
    sender: { id: "on_zed", id_type: "union_id", sender_type: "user" },
    body: { content: typeof content === "string" ? content : JSON.stringify(content) },
  });
  /** Bob forwards bundle `om_fwi` into oc_g: an image, a post with one, and a nested bundle with another. */
  function forwardWithImages(platform: FakeLarkPlatform) {
    stored(platform, "om_fwi", "oc_g", "merge_forward", "Merged and Forwarded Message");
    platform.forwards.set("om_fwi", {
      items: [
        child("om_c1", "image", { image_key: "img_1" }),
        child("om_c2", "post", { content: [[{ tag: "img", image_key: "img_2" }]] }, 1700000001000),
        child("om_n", "merge_forward", "Merged and Forwarded Message", 1700000002000),
      ],
    });
    platform.forwards.set("om_n", { items: [child("om_d1", "image", { image_key: "img_3" })] });
    platform.resources.set("om_c1/img_1", { bytes: SHOT, contentType: "image/png" });
    platform.resources.set("om_c2/img_2", { bytes: SHOT });
    platform.resources.set("om_d1/img_3", { bytes: SHOT });
  }

  it("the fake platform answers like Lark: a forwarded message's own ID 234003, the bundle's ID the image", async () => {
    const platform = new FakeLarkPlatform();
    forwardWithImages(platform);
    const res = platform.sdk().client.im.v1.messageResource;
    await assert.rejects(
      res.get({ path: { message_id: "om_c1", file_key: "img_1" }, params: { type: "image" } }),
      (e: { response?: { data?: { code?: number } } }) => e.response?.data?.code === 234003,
    );
    await assert.rejects(
      res.get({ path: { message_id: "om_n", file_key: "img_3" }, params: { type: "image" } }),
      (e: { response?: { data?: { code?: number } } }) => e.response?.data?.code === 234003,
    );
    const ok = await res.get({
      path: { message_id: "om_fwi", file_key: "img_1" },
      params: { type: "image" },
    });
    assert.ok(ok.getReadableStream());
  });

  it("an image inside a forward, nested too, downloads by the bundle's ID; a key it doesn't carry doesn't", async () => {
    const { platform, adapter } = await started();
    forwardWithImages(platform);
    for (const key of ["img_1", "img_2", "img_3"]) {
      const r = await adapter.readAttachment("lark:oc_g", `lark:om_fwi/${key}`, { maxBytes: 1024 });
      assert.ok(r, key);
      assert.deepEqual(Buffer.from(r.bytes), SHOT);
      assert.equal(r.messageId, "lark:om_fwi");
      // Who forwarded it: the message in the chat that carries it.
      assert.deepEqual(r.from, { kind: "other", senderId: "lark:on_bob", tenantId: "lark:tenant_home" });
    }
    const downloads = platform.calls
      .filter((c) => c.api === "messageResource.get")
      .map((c) => (c.payload.path as { message_id: string }).message_id);
    assert.deepEqual(downloads, ["om_fwi", "om_fwi", "om_fwi"]);
    const before = downloads.length;
    assert.equal(
      await adapter.readAttachment("lark:oc_g", "lark:om_fwi/img_x", { maxBytes: 1024 }),
      undefined,
    );
    // A forwarded message's own ID isn't a message in the chat; another chat's bundle isn't this chat's.
    await assert.rejects(
      adapter.readAttachment("lark:oc_g", "lark:om_c1/img_1", { maxBytes: 1024 }),
      (e: Error) => e.name === "AdapterError" && /not found/.test(e.message),
    );
    assert.equal(
      await adapter.readAttachment("lark:oc_x", "lark:om_fwi/img_1", { maxBytes: 1024 }),
      undefined,
    );
    assert.equal(platform.calls.filter((c) => c.api === "messageResource.get").length, before);
  });

  it("a live forward's images are its attachments, nested ones too, each placeholder in place once", async () => {
    const { platform, events } = await started();
    platform.forwards.set("om_live", {
      items: [
        child("om_l1", "image", { image_key: "img_1" }),
        child("om_l2", "merge_forward", "Merged and Forwarded Message", 1700000001000),
        child("om_l3", "image", { image_key: "img_1" }, 1700000002000),
      ],
    });
    platform.forwards.set("om_l2", { items: [child("om_l4", "image", { image_key: "img_9" })] });
    await platform.message({
      id: "om_live",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner", open: "ou_owner" },
      type: "merge_forward",
      content: "Merged and Forwarded Message",
    });
    await settle();
    const e = msg(events);
    assert.deepEqual(e.attachments, [
      { kind: "image", ref: "lark:om_live/img_1" },
      { kind: "image", ref: "lark:om_live/img_9" },
    ]);
    assert.match(e.text, /\] \[image ref=lark:om_live\/img_1\]\n/);
    assert.match(e.text, /\n {2}\[participant 1 · [^\]]+\] \[image ref=lark:om_live\/img_9\]\n\}/);
    assert.equal(contentText(e), e.text, "no placeholder repeated after the transcript");
  });

  it("view_image opens the image of a quoted forward: read back, then through the image reader", async () => {
    const { platform, adapter, db } = await started();
    forwardWithImages(platform);
    const quoted = await adapter.readMessage("lark:oc_g", "lark:om_fwi", { chatKind: "group" });
    const refs = [...(quoted?.message.text ?? "").matchAll(/\[image ref=([^\]]+)\]/g)].map((m) => m[1]);
    assert.deepEqual(refs, ["lark:om_fwi/img_1", "lark:om_fwi/img_2", "lark:om_fwi/img_3"]);
    assert.deepEqual(
      quoted?.message.attachments.map((a) => a.ref),
      refs,
    );
    const acl = aclSchema(["lark"]).parse({
      owner: { id: "lark:on_owner", tenantId: "lark:tenant_home" },
      chats: [{ id: "lark:oc_g", answer: "everyone", mode: "mention" }],
    });
    const reader = new ImageReader({
      adapter: () => adapter,
      acl: () => acl,
      tmpDir: join(mkdtempSync(join(tmpdir(), "fushi-lark-img-")), "tmp"),
      secrets: () => new Map(),
      audit: new AuditLog(db),
      platform: "darwin",
    });
    const r = await reader.read("lark:oc_g", "lark:om_fwi/img_3", { actor: "s1", via: "view_image" });
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.equal(r.image.mediaType, "image/png");
    assert.equal(r.messageId, "lark:om_fwi");
    assert.equal(r.source, "person");
  });
});

describe("Lark cards and shared groups someone sent", () => {
  const T0 = Date.parse("2026-11-12T08:00:00.000Z");
  const APP = "cli_0123456789abcdef";
  /** A card from an alerting bot, in the shape the message list gives back. */
  const ALERT_CARD = {
    title: " [FIRING:1] LedgerErrorRate (checkout-svc P1)",
    elements: [
      [
        { tag: "text", text: "Service:" },
        { tag: "text", text: " checkout-svc" },
      ],
      [{ tag: "a", href: "https://alerts.example.test/v?error_id=e-77&from=1", text: "🔗 Details" }],
      [
        { tag: "at", user_id: "@_user_1", user_name: "Alice" },
        { tag: "at", user_id: "@_user_2", user_name: "FUSHI" },
        { tag: "text", text: " take a look" },
      ],
      [{ tag: "img", image_key: "img_card" }],
      [{ tag: "button", text: "Ack" }],
    ],
  };
  const ALERT_TEXT = [
    "[FIRING:1] LedgerErrorRate (checkout-svc P1)",
    "Service: checkout-svc",
    "🔗 Details (https://alerts.example.test/v?error_id=e-77&from=1)",
    "@Alice take a look",
    "[button: Ack]",
  ].join("\n");
  const card = (
    platform: FakeLarkPlatform,
    id: string,
    o: { chat?: string; at?: number; sender?: HistoryItem["sender"]; content?: unknown; type?: string } = {},
  ) => {
    const chat = o.chat ?? "oc_alarm";
    const item: HistoryItem = {
      message_id: id,
      chat_id: chat,
      msg_type: o.type ?? "interactive",
      create_time: String(o.at ?? T0 + 1000),
      deleted: false,
      sender: o.sender ?? {
        id: "cli_alertbot0000000",
        id_type: "app_id",
        sender_type: "app",
        tenant_key: "tenant_home",
      },
      body: { content: JSON.stringify(o.content ?? ALERT_CARD) },
      mentions: [
        { key: "@_user_1", id: "on_alice", id_type: "union_id", name: "Alice" },
        { key: "@_user_2", id: platform.botOpenId, id_type: "open_id", name: "FUSHI" },
      ],
    };
    platform.history.set(chat, [...(platform.history.get(chat) ?? []), item]);
    platform.messages.set(id, chat);
    return item;
  };
  const window = {
    chatKind: "group" as const,
    since: new Date(T0),
    until: new Date(T0 + 3_600_000),
    limit: 20,
  };

  it("a live card arrives as `card` text: mentions mapped, FUSHI's own removed, its image an attachment", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_card",
      chat: "oc_alarm",
      sender: { open: "ou_alertbot", type: "app" },
      type: "interactive",
      content: ALERT_CARD,
      mentions: [
        { key: "@_user_1", union: "on_alice", open: "ou_alice", name: "Alice" },
        { key: "@_user_2", open: platform.botOpenId, name: "FUSHI" },
      ],
    });
    const e = msg(events);
    assert.equal(e.contentType, "card");
    assert.equal(e.text, ALERT_TEXT);
    assert.equal(e.mentionsBot, true);
    assert.deepEqual(e.mentions, ["lark:on_alice"]);
    assert.deepEqual(e.attachments, [{ kind: "image", ref: "lark:om_card/img_card" }]);
    assert.equal(contentText(e), `${ALERT_TEXT} [image ref=lark:om_card/img_card]`);
  });

  it("a live card in the full 2.0 JSON is read too, and a card with no text says [card]", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_c2",
      chat: "oc_alarm",
      sender: { open: "ou_cibot", type: "app" },
      type: "interactive",
      content: {
        schema: "2.0",
        header: { title: { tag: "plain_text", content: "Pipeline #9 failed" } },
        body: {
          elements: [
            {
              tag: "markdown",
              content: "Stage **test** · <at id=ou_fushibot></at> [logs](https://ci.example.test/l?id=9)",
            },
          ],
        },
      },
    });
    assert.equal(msg(events).text, "Pipeline #9 failed\nStage test · logs (https://ci.example.test/l?id=9)");
    await platform.message({
      id: "om_c3",
      chat: "oc_alarm",
      sender: { open: "ou_cibot", type: "app" },
      type: "interactive",
      content: { type: "card", data: { card_id: "7001" } },
    });
    const empty = msg(events);
    assert.equal(empty.contentType, "card");
    assert.equal(contentText(empty), "[card]");
  });

  it("the history read (catch-up, chat_history) and a read by ID (quotes) render cards the same way", async () => {
    const { platform, adapter } = await started();
    card(platform, "om_h1");
    // FUSHI's own card read back keeps today's shape: no text, `other`.
    card(platform, "om_own", {
      at: T0 + 2000,
      sender: { id: APP, id_type: "app_id", sender_type: "app", tenant_key: "tenant_home" },
      content: {
        schema: "2.0",
        header: { title: { tag: "plain_text", content: "Running" } },
        body: { elements: [] },
      },
    });
    const r = await adapter.readHistory("lark:oc_alarm", { ...window, includeOwn: true });
    assert.deepEqual(
      r.messages.map((m) => [m.messageId, m.contentType, m.text, m.senderKind]),
      [["lark:om_h1", "card", ALERT_TEXT, "bot"]],
    );
    assert.deepEqual(r.messages[0]?.attachments, [{ kind: "image", ref: "lark:om_h1/img_card" }]);
    assert.deepEqual(
      r.own?.map((m) => [m.messageId, m.contentType, m.text]),
      [["lark:om_own", "other", ""]],
    );
    const got = await adapter.readMessage("lark:oc_alarm", "lark:om_h1", { chatKind: "group" });
    assert.equal(got?.kind, "other");
    assert.equal(got?.message.contentType, "card");
    assert.equal(got?.message.text, ALERT_TEXT);
    const own = await adapter.readMessage("lark:oc_alarm", "lark:om_own", { chatKind: "group" });
    assert.deepEqual(own?.kind === "own" && [own.message.contentType, own.message.text], ["other", ""]);
  });

  it("a card's image is read through readAttachment like a post's", async () => {
    const { platform, adapter } = await started();
    card(platform, "om_h1");
    platform.resources.set("om_h1/img_card", { bytes: png(4, 4), contentType: "image/png" });
    const got = await adapter.readAttachment("lark:oc_alarm", "lark:om_h1/img_card", { maxBytes: 1_000_000 });
    assert.equal(got?.messageId, "lark:om_h1");
  });

  it("a card inside a forwarded bundle shows in the transcript, its image through the bundle", async () => {
    const { platform, events } = await started();
    platform.forwards.set("om_fwc", {
      items: [
        {
          message_id: "om_fc1",
          msg_type: "interactive",
          create_time: String(Date.parse("2026-11-13T06:20:00.000Z")),
          sender: { id: "cli_alertbot0000000", id_type: "app_id", sender_type: "app" },
          body: { content: JSON.stringify(ALERT_CARD) },
          mentions: [
            { key: "@_user_1", id: "on_alice", id_type: "union_id", name: "Alice" },
            { key: "@_user_2", id: platform.botOpenId, id_type: "open_id", name: "FUSHI" },
          ],
        },
      ],
    });
    await platform.message({
      id: "om_fwc",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner", open: "ou_owner" },
      type: "merge_forward",
      content: "Merged and Forwarded Message",
    });
    await settle();
    const fw = msg(events);
    assert.equal(fw.contentType, "forward");
    const lines = fw.text.split("\n");
    assert.equal(lines[0], "[forwarded history: 1 message]");
    assert.match(
      lines[1] ?? "",
      /^\[bot 1 · 2026-11-13 06:20Z\] \[FIRING:1\] LedgerErrorRate \(checkout-svc P1\)/,
    );
    assert.ok(fw.text.includes("  🔗 Details (https://alerts.example.test/v?error_id=e-77&from=1)"), fw.text);
    assert.ok(fw.text.includes("  @Alice take a look"), fw.text);
    assert.ok(fw.text.includes("[image ref=lark:om_fwc/img_card]"), fw.text);
    assert.deepEqual(fw.attachments, [{ kind: "image", ref: "lark:om_fwc/img_card" }]);
  });

  it("a shared group: its ID in the event, named when the adapter knows the group, else by ID", async () => {
    const { platform, adapter, events } = await started();
    await platform.message({
      id: "om_s1",
      chat: "oc_team",
      sender: { union: "on_bob", open: "ou_bob" },
      type: "share_chat",
      content: { chat_id: "oc_elsewhere" },
    });
    const unknown = msg(events);
    assert.equal(unknown.contentType, "shared_chat");
    assert.equal(unknown.text, "[shared group: lark:oc_elsewhere]");
    assert.deepEqual(unknown.sharedChat, { chatId: "lark:oc_elsewhere" });
    platform.addGroup("oc_elsewhere", { name: "release [train] <at id=all></at>" });
    await adapter.groupMetadata("lark:oc_elsewhere", `lark:${platform.tenant}`);
    await platform.message({
      id: "om_s2",
      chat: "oc_team",
      sender: { union: "on_bob", open: "ou_bob" },
      type: "share_chat",
      content: { chat_id: "oc_elsewhere" },
    });
    const named = msg(events);
    assert.equal(named.text, "[shared group: release train]");
    assert.deepEqual(named.sharedChat, { chatId: "lark:oc_elsewhere", name: "release train" });
    assert.equal(contentText(named), "[shared group: release train]");
  });

  it("a shared contact and a system message are text, not an empty placeholder", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_u1",
      chat: "oc_team",
      sender: { union: "on_bob", open: "ou_bob" },
      type: "share_user",
      content: { user_id: "ou_carol" },
    });
    assert.equal(msg(events).text, "[shared contact]");
    platform.forwards.set("om_fws", {
      items: [
        {
          message_id: "om_sys",
          msg_type: "system",
          create_time: String(T0),
          sender: { id: "on_bob", id_type: "union_id", sender_type: "user" },
          body: {
            content: JSON.stringify({
              template: "{from_user} invited {to_chatters} to the group.",
              from_user: ["Bob"],
              to_chatters: ["Carol", "Dan"],
            }),
          },
        },
      ],
    });
    await platform.message({
      id: "om_fws",
      chat: "oc_team",
      sender: { union: "on_bob", open: "ou_bob" },
      type: "merge_forward",
      content: "Merged and Forwarded Message",
    });
    await settle();
    assert.match(msg(events).text, /Bob invited Carol, Dan to the group\./);
  });
});
