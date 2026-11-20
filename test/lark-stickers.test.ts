// The Lark adapter's side of sticker understanding and names (mocked SDK): a sticker read with
// `messageResource.get` type `file`, same chat and same sticker only; names from groups' member lists
// (paged, cached six hours, refreshed on membership events, ahead of the directory) and from the directory
// (cached), its silent fallback when the app lacks a permission (recorded by scope, logged once);
// forwarded transcripts named from both; the owner's sticker card form, rendered and submitted (person
// picks mapped to internal IDs, group picks to chat IDs).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  CONTACT_TTL_MS,
  LarkAdapter,
  MEMBER_NAMES_MISS_TTL_MS,
  MEMBER_NAMES_TTL_MS,
} from "../src/adapters/lark/adapter.ts";
import { STICKER_FIELDS, stickerCard } from "../src/adapters/lark/cards.ts";
import { cardFormInput, type HistoryItem } from "../src/adapters/lark/normalise.ts";
import type { AdapterEvent, OutboundMessage } from "../src/core/adapter/contract.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import {
  MIGRATIONS,
  openRegistry,
  saveStickerNote,
  setStickerPersonState,
  stickerNote,
} from "../src/core/registry/index.ts";
import { AUDIENCE_FIELDS } from "../src/core/stickers/library.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { png } from "./support/images.ts";
import { FakeLarkPlatform } from "./support/lark-platform.ts";

const HASH = "a".repeat(64);
const NONCE = "b".repeat(32);

async function started() {
  const platform = new FakeLarkPlatform();
  const events: AdapterEvent[] = [];
  const logs: string[] = [];
  const clock = new ManualClock();
  let now = Date.parse("2026-11-13T10:00:00.000Z");
  const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-lark-stk-")), "registry", "fushi.sqlite"));
  const adapter = new LarkAdapter({
    appId: "cli_0123456789abcdef",
    sdk: platform.sdk(),
    store: new RegistryAdapterStore(db),
    sink: (e) => events.push(e),
    now: () => new Date(now),
    watch: false,
    log: (m) => logs.push(m),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    firstConnectTimeoutMs: 5_000,
  });
  await adapter.start();
  return { platform, events, logs, adapter, advance: (ms: number) => (now += ms) };
}

const stickerItem = (id: string, chat: string, key: string): HistoryItem => ({
  message_id: id,
  chat_id: chat,
  msg_type: "sticker",
  create_time: "1763028000000",
  sender: { id: "on_bob", id_type: "union_id", sender_type: "user", tenant_key: "tenant_home" },
  body: { content: JSON.stringify({ file_key: key }) },
});

describe("Lark sticker read", () => {
  it("downloads a sticker with type file (type image answers 40009), same chat and same sticker only", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_team");
    platform.addGroup("oc_other");
    platform.history.set("oc_team", [stickerItem("om_s", "oc_team", "file_v3_cat")]);
    platform.messages.set("om_s", "oc_team");
    const bytes = png(300, 300, 500);
    platform.stickerResources.set("om_s/file_v3_cat", bytes);
    const got = await adapter.readSticker("lark:oc_team", "lark:om_s", "lark:file_v3_cat", {
      maxBytes: 1_000_000,
    });
    assert.ok(got);
    assert.deepEqual(Buffer.from(got.bytes), bytes);
    assert.equal(got.messageId, "lark:om_s");
    assert.deepEqual(got.from, { kind: "other", senderId: "lark:on_bob", tenantId: "lark:tenant_home" });
    const download = platform.calls.find((c) => c.api === "messageResource.get");
    assert.deepEqual(download?.payload, {
      path: { message_id: "om_s", file_key: "file_v3_cat" },
      params: { type: "file" },
    });
    assert.equal(LarkAdapter.prototype.readSticker.length, 4);
    // Another chat, another sticker, a malformed ref: nothing downloaded.
    const n = platform.calls.filter((c) => c.api === "messageResource.get").length;
    assert.equal(
      await adapter.readSticker("lark:oc_other", "lark:om_s", "lark:file_v3_cat", { maxBytes: 1e6 }),
      undefined,
    );
    assert.equal(
      await adapter.readSticker("lark:oc_team", "lark:om_s", "lark:file_v3_dog", { maxBytes: 1e6 }),
      undefined,
    );
    assert.equal(
      await adapter.readSticker("lark:oc_team", "lark:om_s", "fake:file_v3_cat", { maxBytes: 1e6 }),
      undefined,
    );
    assert.equal(platform.calls.filter((c) => c.api === "messageResource.get").length, n);
    assert.equal(adapter.capabilities.stickerRead, true);
  });
});

describe("Lark directory lookup", () => {
  it("names a person, cached for an hour; never asks for departments", async () => {
    const { platform, adapter, advance } = await started();
    platform.directory.set("on_bob", { openId: "ou_bob", name: "Bob Li" });
    const p = await adapter.lookupPerson("lark:on_bob");
    assert.deepEqual(p, { id: "lark:on_bob", name: "Bob Li" });
    const user = platform.calls.find((c) => c.api === "contact.user.get");
    assert.deepEqual(user?.payload, {
      path: { user_id: "on_bob" },
      params: { user_id_type: "union_id" },
    });
    assert.equal(
      platform.calls.some((c) => c.api.startsWith("contact.department")),
      false,
    );
    await adapter.lookupPerson("lark:on_bob");
    assert.equal(platform.calls.filter((c) => c.api === "contact.user.get").length, 1);
    advance(CONTACT_TTL_MS + 1);
    await adapter.lookupPerson("lark:on_bob");
    assert.equal(platform.calls.filter((c) => c.api === "contact.user.get").length, 2);
    assert.deepEqual(adapter.contactAccess(), { state: "ok", missingScopes: [] });
    // Outside the contact range: a miss, no permission recorded.
    assert.equal(await adapter.lookupPerson("lark:on_nobody"), undefined);
    assert.deepEqual(adapter.contactAccess(), { state: "ok", missingScopes: [] });
  });

  it("without the permission: undefined, the scopes Lark names recorded, logged once", async () => {
    const { platform, adapter, logs } = await started();
    platform.contactMode = "denied";
    platform.directory.set("on_bob", { name: "Bob Li" });
    assert.equal(await adapter.lookupPerson("lark:on_bob"), undefined);
    assert.equal(await adapter.lookupPerson("lark:on_carol"), undefined);
    assert.deepEqual(adapter.contactAccess(), {
      state: "denied",
      missingScopes: ["contact:user.base:readonly", "contact:contact.base:readonly"],
    });
    assert.equal(logs.filter((l) => l.includes("lack permissions")).length, 1);
  });

  it("fields the app may not read are left out: recorded as their scopes missing", async () => {
    const { platform, adapter } = await started();
    platform.contactMode = "withheld";
    platform.directory.set("on_bob", { name: "Bob Li" });
    assert.deepEqual(await adapter.lookupPerson("lark:on_bob"), { id: "lark:on_bob" });
    assert.deepEqual(adapter.contactAccess(), {
      state: "partial",
      missingScopes: ["contact:user.base:readonly"],
    });
  });

  it("names forwarded senders from the directory; without the permission they stay participants", async () => {
    for (const mode of ["ok", "denied"] as const) {
      const { platform, adapter, events } = await started();
      platform.contactMode = mode;
      platform.directory.set("on_zed", { name: "Zed Wu" });
      platform.forwards.set("om_fw", {
        items: [
          {
            message_id: "om_c1",
            msg_type: "text",
            create_time: String(Date.parse("2026-11-13T06:20:00.000Z")),
            sender: { id: "on_zed", id_type: "union_id", sender_type: "user" },
            body: { content: JSON.stringify({ text: "deploy stuck" }) },
          },
        ],
      });
      await platform.message({
        id: "om_fw",
        chat: "oc_dm",
        chatType: "p2p",
        sender: { union: "on_owner", open: "ou_owner" },
        type: "merge_forward",
        content: "Merged and Forwarded Message",
      });
      await settle();
      const fw = events.find((e) => e.type === "message");
      assert.ok(fw && fw.type === "message");
      assert.match(fw.text, mode === "ok" ? /\[Zed Wu · / : /\[participant 1 · /);
      assert.equal(adapter.contactAccess().state, mode === "ok" ? "ok" : "denied");
    }
  });
});

describe("Lark member names", () => {
  const users = (n: number, prefix = "u") =>
    Array.from({ length: n }, (_, i) => ({
      union: `on_${prefix}${i}`,
      name: `${prefix}${i}`,
      tenant: "tenant_home",
    }));
  const memberReads = (p: FakeLarkPlatform) => p.calls.filter((c) => c.api === "members.get");

  it("names people from a group's member list, every page of it, cached six hours", async () => {
    const { platform, adapter, advance } = await started();
    platform.addGroup("oc_big", { users: users(150) });
    assert.equal(await adapter.personName("lark:on_u149", { chatId: "lark:oc_big" }), "u149");
    const reads = memberReads(platform);
    assert.equal(reads.length, 2);
    assert.deepEqual(reads[0]?.payload, {
      path: { chat_id: "oc_big" },
      params: { member_id_type: "union_id", page_size: 100 },
    });
    assert.deepEqual(reads[1]?.payload, {
      path: { chat_id: "oc_big" },
      params: { member_id_type: "union_id", page_size: 100, page_token: "100" },
    });
    // Cached: the next names need no read, within six hours.
    assert.equal(await adapter.personName("lark:on_u3", { chatId: "lark:oc_big" }), "u3");
    advance(MEMBER_NAMES_TTL_MS - 1);
    assert.equal(await adapter.personName("lark:on_u7", { chatId: "lark:oc_big" }), "u7");
    assert.equal(memberReads(platform).length, 2);
    // Past six hours the list is read again (both pages); the directory is never asked.
    advance(2);
    platform.chats
      .get("oc_big")
      ?.users.splice(0, 1, { union: "on_u0", name: "Renamed", tenant: "tenant_home" });
    assert.equal(await adapter.personName("lark:on_u0", { chatId: "lark:oc_big" }), "Renamed");
    assert.equal(memberReads(platform).length, 4);
    assert.equal(platform.calls.filter((c) => c.api === "contact.user.get").length, 0);
  });

  it("asks in order: the chat's own list, other groups' cached lists, names from messages, then the directory", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_a", { users: [{ union: "on_x", name: "X in A", tenant: "tenant_home" }] });
    platform.addGroup("oc_b", {
      users: [
        { union: "on_x", name: "X in B", tenant: "tenant_home" },
        { union: "on_y", name: "Y", tenant: "tenant_home" },
      ],
    });
    for (const id of ["on_x", "on_y", "on_m", "on_z"])
      platform.directory.set(id, { name: `${id} directory` });
    const contact = () => platform.calls.filter((c) => c.api === "contact.user.get").length;
    // The chat's own list first.
    assert.equal(await adapter.personName("lark:on_x", { chatId: "lark:oc_b" }), "X in B");
    assert.equal(await adapter.personName("lark:on_x", { chatId: "lark:oc_a" }), "X in A");
    // Not in this chat's list: another group's cached list.
    assert.equal(await adapter.personName("lark:on_y", { chatId: "lark:oc_a" }), "Y");
    assert.equal(await adapter.personName("lark:on_y"), "Y");
    assert.equal(contact(), 0);
    // In no list: a name learnt from a message's mention, still no directory.
    await platform.message({
      id: "om_1",
      chat: "oc_a",
      sender: { union: "on_x", open: "ou_x" },
      content: { text: "@_user_1 hi" },
      mentions: [{ key: "@_user_1", union: "on_m", open: "ou_m", name: "M from a mention" }],
    });
    assert.equal(await adapter.personName("lark:on_m", { chatId: "lark:oc_a" }), "M from a mention");
    assert.equal(contact(), 0);
    // Nowhere else: the directory; nobody at all: undefined.
    assert.equal(await adapter.personName("lark:on_z", { chatId: "lark:oc_a" }), "on_z directory");
    assert.equal(contact(), 1);
    assert.equal(await adapter.personName("lark:on_nobody", { chatId: "lark:oc_a" }), undefined);
    // Without the directory permission member lists still name people; the rest stay unnamed.
    const d = await started();
    d.platform.contactMode = "denied";
    d.platform.addGroup("oc_a", { users: [{ union: "on_x", name: "X", tenant: "tenant_home" }] });
    assert.equal(await d.adapter.personName("lark:on_x", { chatId: "lark:oc_a" }), "X");
    assert.equal(await d.adapter.personName("lark:on_q", { chatId: "lark:oc_a" }), undefined);
    assert.equal(await d.adapter.personName("lark:on_r", { chatId: "lark:oc_a" }), undefined);
    assert.equal(d.platform.calls.filter((c) => c.api === "contact.user.get").length, 1);
    // A malformed or foreign ID: undefined, nothing asked.
    assert.equal(await adapter.personName("fake:x"), undefined);
  });

  it("a list that can't be read names nobody and is tried again after ten minutes", async () => {
    const { platform, adapter, advance, logs } = await started();
    assert.equal(await adapter.personName("lark:on_a", { chatId: "lark:oc_gone" }), undefined);
    assert.equal(await adapter.personName("lark:on_b", { chatId: "lark:oc_gone" }), undefined);
    assert.equal(memberReads(platform).length, 1);
    assert.equal(logs.filter((l) => l.includes("member names")).length, 1);
    advance(MEMBER_NAMES_MISS_TTL_MS + 1);
    platform.addGroup("oc_gone", { users: [{ union: "on_a", name: "A", tenant: "tenant_home" }] });
    assert.equal(await adapter.personName("lark:on_a", { chatId: "lark:oc_gone" }), "A");
    assert.equal(memberReads(platform).length, 2);
  });

  it("a join or a leave reads the list again; FUSHI's removal forgets the group's names", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_g", { users: [{ union: "on_a", name: "A", tenant: "tenant_home" }] });
    await adapter.warmMemberNames(["lark:oc_g"]);
    assert.equal(memberReads(platform).length, 1);
    platform.chats.get("oc_g")?.users.push({ union: "on_b", name: "B", tenant: "tenant_home" });
    await platform.deliver("im.chat.member.user.added_v1", { chat_id: "oc_g", users: [] });
    await settle();
    assert.equal(memberReads(platform).length, 2);
    assert.equal(await adapter.personName("lark:on_b"), "B");
    await platform.deliver("im.chat.member.user.deleted_v1", { chat_id: "oc_g" });
    await settle();
    assert.equal(memberReads(platform).length, 3);
    // A group whose names aren't cached isn't read on someone else's join.
    await platform.deliver("im.chat.member.user.added_v1", { chat_id: "oc_other", users: [] });
    await settle();
    assert.equal(memberReads(platform).length, 3);
    await platform.deliver("im.chat.member.bot.deleted_v1", { chat_id: "oc_g" });
    await settle();
    assert.equal(await adapter.personName("lark:on_b"), undefined);
    assert.equal(memberReads(platform).length, 3);
  });

  it("finds people by name across the groups asked (case and spacing aside); warming reads each group once", async () => {
    const { platform, adapter } = await started();
    platform.addGroup("oc_a", {
      users: [
        { union: "on_1", name: "Alex Wu", tenant: "tenant_home" },
        { union: "on_2", name: "Sam", tenant: "tenant_home" },
      ],
    });
    platform.addGroup("oc_b", {
      users: [
        { union: "on_1", name: "Alex Wu", tenant: "tenant_home" },
        { union: "on_3", name: "alex  wu", tenant: "tenant_home" },
      ],
    });
    await adapter.warmMemberNames(["lark:oc_a", "lark:oc_b", "lark:oc_none", "fake:x"]);
    const warmed = memberReads(platform).length;
    assert.equal(warmed, 3);
    await adapter.warmMemberNames(["lark:oc_a", "lark:oc_b"]);
    assert.equal(memberReads(platform).length, warmed);
    assert.deepEqual(await adapter.findPeople(" ALEX   wu ", ["lark:oc_a", "lark:oc_b"]), [
      { id: "lark:on_1", name: "Alex Wu", chatIds: ["lark:oc_a", "lark:oc_b"] },
      { id: "lark:on_3", name: "alex  wu", chatIds: ["lark:oc_b"] },
    ]);
    // Only the groups asked.
    assert.deepEqual(await adapter.findPeople("Alex Wu", ["lark:oc_a"]), [
      { id: "lark:on_1", name: "Alex Wu", chatIds: ["lark:oc_a"] },
    ]);
    assert.deepEqual(await adapter.findPeople("", ["lark:oc_a"]), []);
    assert.equal(memberReads(platform).length, warmed);
  });

  it("names forwarded senders from the member lists, with no directory permission", async () => {
    const { platform, adapter, events } = await started();
    platform.contactMode = "denied";
    platform.addGroup("oc_team", { users: [{ union: "on_zed", name: "Zed Wu", tenant: "tenant_home" }] });
    platform.forwards.set("om_fw", {
      items: ["on_zed", "on_out"].map((id, i) => ({
        message_id: `om_c${i}`,
        msg_type: "text",
        create_time: String(Date.parse("2026-11-13T06:20:00.000Z") + i),
        sender: { id, id_type: "union_id", sender_type: "user" },
        body: { content: JSON.stringify({ text: "deploy stuck" }) },
      })),
    });
    await platform.message({
      id: "om_fw",
      chat: "oc_team",
      sender: { union: "on_owner", open: "ou_owner" },
      type: "merge_forward",
      content: "Merged and Forwarded Message",
    });
    await settle();
    const fw = events.find((e) => e.type === "message");
    assert.ok(fw && fw.type === "message");
    assert.match(fw.text, /\[Zed Wu · /);
    assert.match(fw.text, /\[participant 1 · /);
    assert.equal(adapter.contactAccess().state, "denied");
  });
});

describe("Lark sticker card", () => {
  const token = { purpose: "sticker" as const, refId: "stk_card_1", hash: HASH, nonce: NONCE };
  const message: Extract<OutboundMessage, { form: "sticker_card" }> = {
    form: "sticker_card",
    title: "A sticker shows a real person",
    description: "a man gives a thumbs up",
    caption: "Bob says LGTM",
    suggestions: ["First sent by Bob Li in IM team"],
    askPerson: true,
    prefill: { name: "Bob Li", person: "lark:on_bob", explanation: "our LGTM" },
    candidates: ["lark:on_bob", "lark:on_owner", "lark:on_unknown"],
    token,
    buttons: [
      { label: "Save", choice: "save", style: "primary" },
      { label: "Not a real person", choice: "not_person" },
      { label: "Skip", choice: "skip" },
    ],
  };
  const open = (p: string) => ({ "lark:on_bob": "ou_bob", "lark:on_owner": "ou_owner" })[p];

  it("renders a prefilled form submitted by Save, the other choices as plain buttons", () => {
    const c = stickerCard(message, open) as { body: { elements: Array<Record<string, unknown>> } };
    const form = c.body.elements.find((e) => e.tag === "form") as {
      elements: Array<Record<string, unknown>>;
    };
    assert.ok(form);
    const [picker, name, explanation, save] = form.elements;
    assert.equal(picker?.tag, "select_person");
    assert.equal(picker?.name, STICKER_FIELDS.person);
    // Only people whose open_id is known can be offered.
    assert.deepEqual(picker?.options, [{ value: "ou_bob" }, { value: "ou_owner" }]);
    assert.equal(picker?.initial_option, "ou_bob");
    assert.equal(name?.name, "name");
    assert.equal(name?.default_value, "Bob Li");
    assert.equal(explanation?.name, "explanation");
    assert.equal(explanation?.default_value, "our LGTM");
    assert.equal(save?.form_action_type, "submit");
    assert.ok(save);
    assert.deepEqual((save.behaviors as Array<{ value: Record<string, string> }>)[0]?.value, {
      fushi: "1",
      p: "sticker",
      r: "stk_card_1",
      h: HASH,
      n: NONCE,
      c: "save",
    });
    const outside = c.body.elements.filter((e) => e.tag === "button");
    assert.deepEqual(
      outside.map((b) => (b.text as { content: string }).content),
      ["Not a real person", "Skip"],
    );
    const text = JSON.stringify(c);
    assert.match(text, /nothing is saved until you press Save/);
    const resolved = stickerCard({ ...message, buttons: [], resolved: "Skipped: nothing saved" }, open);
    assert.equal(JSON.stringify(resolved).includes('"form"'), false);
    assert.match(JSON.stringify(resolved), /Skipped: nothing saved/);
  });

  it("a submitted form reaches the core with its text and the person picked as an internal ID", async () => {
    const { platform, events } = await started();
    platform.directory.set("on_bob", { openId: "ou_bob", name: "Bob Li" });
    const value = { fushi: "1", p: "sticker", r: "stk_card_1", h: HASH, n: NONCE, c: "save" };
    await platform.deliver("card.action.trigger", {
      operator: { union_id: "on_owner", open_id: "ou_owner", tenant_key: platform.tenant },
      action: {
        tag: "button",
        value,
        form_value: { person: "ou_bob", name: "Bob Li", explanation: "x".repeat(2_000), "bad key": "y" },
      },
      context: { open_message_id: "om_card", open_chat_id: "oc_dm" },
    });
    await settle();
    const e = events.at(-1);
    assert.equal(e?.type, "card_action");
    assert.ok(e?.type === "card_action");
    assert.deepEqual(e.value, {
      purpose: "sticker",
      refId: "stk_card_1",
      hash: HASH,
      nonce: NONCE,
      choice: "save",
    });
    assert.deepEqual(e.input?.people, { person: "lark:on_bob" });
    assert.equal(e.input?.text.name, "Bob Li");
    assert.equal(e.input?.text.explanation?.length, 1_000);
    assert.equal(Object.keys(e.input?.text ?? {}).includes("bad key"), false);
    // A pick the adapter can't map is left out; no form, no input.
    assert.deepEqual(cardFormInput({ action: { value, form_value: { person: "ou_nobody", name: "Z" } } }), {
      text: { name: "Z" },
      picks: { person: "ou_nobody" },
      multiPicks: {},
      chats: {},
    });
    assert.equal(cardFormInput({ action: { value } }), undefined);
  });
});

describe("Lark sticker card: also OK to send in / to", () => {
  const token = { purpose: "sticker" as const, refId: "stk_card_2", hash: HASH, nonce: NONCE };
  const message: Extract<OutboundMessage, { form: "sticker_card" }> = {
    form: "sticker_card",
    title: "A note on this sticker",
    description: "a man gives a thumbs up",
    suggestions: [],
    askPerson: true,
    prefill: { name: "Bob Li", person: "lark:on_bob" },
    candidates: ["lark:on_bob", "lark:on_owner"],
    audience: {
      groups: [
        { chatId: "lark:oc_team", name: "IM team" },
        { chatId: "lark:oc_ads", name: "Ads" },
      ],
      people: ["lark:on_bob", "lark:on_owner", "lark:on_dave", "lark:on_sam"],
      allowed: {
        groups: ["lark:oc_ads", "lark:oc_gone"],
        people: [
          { id: "lark:on_dave", name: "Dave" },
          { id: "lark:on_sam", name: "Sam, Wu" },
        ],
      },
    },
    token,
    buttons: [{ label: "Save", choice: "save", style: "primary" }],
  };
  const open = (p: string) =>
    ({ "lark:on_bob": "ou_bob", "lark:on_owner": "ou_owner", "lark:on_dave": "ou_dave" })[p];

  it("renders groups by name, a people picker of known people and a names field, prefilled with what is allowed", () => {
    const c = stickerCard(message, open) as { body: { elements: Array<Record<string, unknown>> } };
    const form = c.body.elements.find((e) => e.tag === "form") as {
      elements: Array<Record<string, unknown>>;
    };
    const groups = form.elements.find((e) => e.name === STICKER_FIELDS.groups);
    assert.equal(groups?.tag, "multi_select_static");
    assert.deepEqual(groups?.options, [
      { text: { tag: "plain_text", content: "IM team" }, value: "oc_team" },
      { text: { tag: "plain_text", content: "Ads" }, value: "oc_ads" },
    ]);
    // A group no longer offered isn't preselected.
    assert.deepEqual(groups?.selected_values, ["oc_ads"]);
    const people = form.elements.find((e) => e.name === STICKER_FIELDS.people);
    assert.equal(people?.tag, "multi_select_person");
    assert.deepEqual(people?.options, [{ value: "ou_bob" }, { value: "ou_owner" }, { value: "ou_dave" }]);
    assert.deepEqual(people?.selected_values, ["ou_dave"]);
    // Someone the picker can't offer is kept as a typed name.
    const names = form.elements.find((e) => e.name === STICKER_FIELDS.names);
    assert.equal(names?.tag, "input");
    assert.equal(names?.default_value, "Sam  Wu");
    assert.equal(STICKER_FIELDS.groups, AUDIENCE_FIELDS.groups);
    assert.equal(STICKER_FIELDS.people, AUDIENCE_FIELDS.people);
    assert.equal(STICKER_FIELDS.names, AUDIENCE_FIELDS.names);
    // No audience, no fields.
    const { audience: _, ...without } = message;
    const plain = JSON.stringify(stickerCard(without, open));
    assert.equal(plain.includes("multi_select"), false);
  });

  it("a submitted form's group picks reach the core as chat IDs, people picks as internal IDs", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_seen",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner", open: "ou_owner" },
      content: { text: "@_user_1" },
      mentions: [{ key: "@_user_1", union: "on_dave", open: "ou_dave", name: "Dave" }],
    });
    platform.directory.set("on_sam", { openId: "ou_sam", name: "Sam" });
    const value = { fushi: "1", p: "sticker", r: "stk_card_2", h: HASH, n: NONCE, c: "save" };
    await platform.deliver("card.action.trigger", {
      operator: { union_id: "on_owner", open_id: "ou_owner", tenant_key: platform.tenant },
      action: {
        tag: "button",
        value,
        form_value: {
          groups_also: ["oc_ads", "oc_ads", "not a chat", 7],
          people_also: ["ou_dave", "ou_sam", "ou_nobody", "bad"],
          names_also: "Alex (Ads)",
        },
      },
      context: { open_message_id: "om_card", open_chat_id: "oc_dm" },
    });
    await settle();
    const e = events.at(-1);
    assert.ok(e?.type === "card_action");
    assert.deepEqual(e.input?.lists, {
      groups_also: ["lark:oc_ads"],
      people_also: ["lark:on_dave", "lark:on_sam"],
    });
    assert.equal(e.input?.text.names_also, "Alex (Ads)");
  });
});

describe("registry migration 3", () => {
  it("keeps card tokens and FUSHI's own messages, their triggers too, and widens their checks", () => {
    const file = join(mkdtempSync(join(tmpdir(), "fushi-m3-")), "registry", "fushi.sqlite");
    const v2 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 2) });
    v2.prepare(
      "INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at) VALUES (?, 'host', 'h1', ?, '[]', 'lark:oc_dm', 'a', 'b')",
    ).run(NONCE, HASH);
    v2.prepare(
      "INSERT INTO own_messages (message_id, chat_id, form, sent_at) VALUES ('lark:om_1', 'lark:oc_dm', 'sticker', 'a')",
    ).run();
    v2.close();
    const db = openRegistry(file);
    assert.equal((db.prepare("SELECT ref_id FROM card_tokens").get() as { ref_id: string }).ref_id, "h1");
    assert.equal((db.prepare("SELECT form FROM own_messages").get() as { form: string }).form, "sticker");
    assert.throws(() => db.exec("UPDATE card_tokens SET hash = 'x'"), /fixed/);
    db.prepare(
      "INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at) VALUES (?, 'sticker', 's1', ?, '[]', 'lark:oc_dm', 'a', 'b')",
    ).run("c".repeat(32), HASH);
    db.prepare(
      "INSERT INTO own_messages (message_id, chat_id, form, sent_at) VALUES ('lark:om_2', 'lark:oc_dm', 'sticker_card', 'a')",
    ).run();
    assert.throws(() =>
      db
        .prepare(
          "INSERT INTO own_messages (message_id, chat_id, form, sent_at) VALUES ('lark:om_3', 'x', 'nope', 'a')",
        )
        .run(),
    );
    db.close();
  });
});

describe("registry migration 4", () => {
  it("drops the department columns and adds a JSON audience, keeping each sticker's label", () => {
    const file = join(mkdtempSync(join(tmpdir(), "fushi-m4-")), "registry", "fushi.sqlite");
    const v3 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 3) });
    v3.prepare(
      `INSERT INTO stickers (sticker_id, label, source, first_seen_at, last_seen_at, description, shows_person,
         person_state, person_id, person_name, department_id, department_name)
       VALUES ('lark:stk', '', 'seen', 'a', 'a', 'x', 1, 'labelled', 'lark:on_bob', 'Bob Li', 'lark:dept/od', 'IM')`,
    ).run();
    v3.close();
    const db = openRegistry(file);
    const cols = (db.prepare("PRAGMA table_info(stickers)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    assert.equal(cols.includes("department_id"), false);
    assert.equal(cols.includes("department_name"), false);
    assert.ok(cols.includes("audience"));
    const note = stickerNote(db, "lark:stk");
    assert.equal(note?.personState, "labelled");
    assert.equal(note?.personName, "Bob Li");
    assert.equal(note?.audience, undefined);
    assert.throws(() => db.exec("UPDATE stickers SET audience = 'not json'"));
    assert.throws(() => db.exec("UPDATE stickers SET audience = '[1]'"));
    saveStickerNote(db, "lark:stk", {
      audience: { groups: ["lark:oc_ads"], people: [{ id: "lark:on_dave", name: "Dave" }] },
      by: "lark:on_owner",
      at: new Date(),
    });
    assert.deepEqual(stickerNote(db, "lark:stk")?.audience, {
      groups: ["lark:oc_ads"],
      people: [{ id: "lark:on_dave", name: "Dave" }],
    });
    // A Save without an audience keeps it; "Not a real person" clears it.
    saveStickerNote(db, "lark:stk", { explanation: "x", by: "lark:on_owner", at: new Date() });
    assert.equal(stickerNote(db, "lark:stk")?.audience?.groups.length, 1);
    setStickerPersonState(db, "lark:stk", "not_person", "lark:on_owner", new Date());
    assert.equal(stickerNote(db, "lark:stk")?.audience, undefined);
    db.close();
  });
});
