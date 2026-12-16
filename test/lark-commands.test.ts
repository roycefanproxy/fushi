// T18 on Lark: `/fushi allow`'s people picker (a `multi_select_person` whose options are the group's
// members; a submit's picks arrive as `form_value.people_answer`, an array even for one), the kill switch's
// confirmation card, the setup card's suggestion, and `listGroups` (`im.v1.chat.list`, paged).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LARK_CAPABILITIES } from "../src/adapters/lark/adapter.ts";
import {
  answerCard,
  CARD_MAX_BYTES,
  renderCard,
  renderMessage,
  setupListCard,
} from "../src/adapters/lark/cards.ts";
import { ANSWER_FIELD, type OutboundMessage } from "../src/core/adapter/contract.ts";
import { planForm } from "../src/core/adapter/forms.ts";
import { settle } from "./support/clock.ts";
import { larkWorld } from "./support/lark-platform.ts";

const HASH = "a".repeat(64);
const NONCE = "b".repeat(32);
const token = { purpose: "setup" as const, refId: "answer:lark:oc_team", hash: HASH, nonce: NONCE };
const group = {
  chatId: "lark:oc_team",
  name: "Checkout team",
  memberCount: 3,
  outsideMembers: 0,
  otherBotCount: 0,
  botMembers: [],
};

async function started() {
  const { platform, events, adapter } = larkWorld({ now: () => new Date("2026-11-13T10:00:00.000Z") });
  await adapter.start();
  return { platform, events, adapter };
}

describe("Lark: /fushi allow's people picker (Q2)", () => {
  const message: Extract<OutboundMessage, { form: "setup" }> = {
    form: "setup",
    group,
    suggestedKind: "team",
    answer: { candidates: ["lark:on_alice", "lark:on_bob", "lark:on_unmapped"], selected: ["lark:on_bob"] },
    token,
    buttons: [
      { label: "Save", choice: "save", style: "primary" },
      { label: "Everyone in the group", choice: "everyone" },
      { label: "Cancel", choice: "cancel" },
    ],
  };
  const open = (p: string) => ({ "lark:on_alice": "ou_alice", "lark:on_bob": "ou_bob" })[p];

  it("offers the group's members (open_ids) in a form submitted by Save; Everyone and Cancel outside it", () => {
    const c = answerCard(message, open) as { body: { elements: Array<Record<string, unknown>> } };
    const form = c.body.elements.find((e) => e.tag === "form") as {
      elements: Array<Record<string, unknown>>;
    };
    const picker = form.elements.find((e) => e.name === ANSWER_FIELD);
    assert.equal(picker?.tag, "multi_select_person");
    assert.deepEqual(picker?.options, [{ value: "ou_alice" }, { value: "ou_bob" }]);
    assert.deepEqual(picker?.selected_values, ["ou_bob"]);
    const save = form.elements.find((e) => e.tag === "button");
    assert.equal(save?.form_action_type, "submit");
    const outside = c.body.elements
      .filter((e) => e.tag === "button")
      .map((e) => (e.text as { content: string }).content);
    assert.deepEqual(outside, ["Everyone in the group", "Cancel"]);
    const done = JSON.stringify(answerCard({ ...message, resolved: "✓ Answers Bob Li only." }, open));
    assert.ok(!done.includes("multi_select_person") && done.includes("Answers Bob Li only"));
  });

  it("a submit's picks reach the core as internal IDs in `input.lists`, an array even for one", async () => {
    const { platform, events } = await started();
    await platform.message({
      id: "om_seen",
      chat: "oc_dm",
      chatType: "p2p",
      sender: { union: "on_owner", open: "ou_owner" },
      content: { text: "@_user_1 @_user_2" },
      mentions: [
        { key: "@_user_1", union: "on_alice", open: "ou_alice", name: "Alice Wong" },
        { key: "@_user_2", union: "on_bob", open: "ou_bob", name: "Bob Li" },
      ],
    });
    const value = { fushi: "1", p: "setup", r: token.refId, h: HASH, n: NONCE, c: "save" };
    for (const picks of [["ou_alice", "ou_bob", "ou_nobody"], ["ou_bob"]]) {
      await platform.deliver("card.action.trigger", {
        operator: { union_id: "on_owner", open_id: "ou_owner", tenant_key: platform.tenant },
        action: { tag: "button", value, form_value: { [ANSWER_FIELD]: picks } },
        context: { open_message_id: "om_card", open_chat_id: "oc_dm" },
      });
      await settle();
    }
    const clicks = events.filter((e) => e.type === "card_action");
    assert.deepEqual(
      clicks.map((e) => (e.type === "card_action" ? e.input?.lists?.[ANSWER_FIELD] : undefined)),
      [["lark:on_alice", "lark:on_bob"], ["lark:on_bob"]],
    );
  });
});

describe("Lark: the kill switch's confirmation and the setup card", () => {
  it("renders the stop card's title and lines with its Start button; after the start, grey and no button", () => {
    const stop = renderCard({
      form: "controls",
      state: "stopped",
      title: "FUSHI stopped",
      status: "14:05 · by you (`/fushi stop all` in our DM)",
      lines: ["Interrupted 2 turns", "New messages wait for you; no jobs run."],
      token: { purpose: "controls", refId: "stopped:2026-11-13T06:05:00.000Z", hash: HASH, nonce: NONCE },
      buttons: [{ label: "Start FUSHI", choice: "start", style: "primary" }],
    }) as {
      header: { title: { content: string }; template: string };
      body: { elements: Array<Record<string, unknown>> };
    };
    assert.equal(stop.header.title.content, "FUSHI stopped");
    assert.match(JSON.stringify(stop.body), /Interrupted 2 turns\\nNew messages wait for you/);
    assert.equal(stop.body.elements.filter((e) => e.tag === "button").length, 1);
    const started = renderCard({
      form: "controls",
      state: "stopped",
      title: "FUSHI stopped",
      status: "Stopped 14:05 · ✓ Started at 14:20",
      token: { purpose: "controls", refId: "stopped:x", hash: HASH, nonce: NONCE },
      buttons: [],
    }) as { header: { template: string }; body: { elements: Array<Record<string, unknown>> } };
    assert.equal(started.header.template, "grey");
    assert.equal(started.body.elements.filter((e) => e.tag === "button").length, 0);
  });

  it("the setup card says why a kind is suggested, and that nothing was posted or read", () => {
    const c = JSON.stringify(
      renderCard({
        form: "setup",
        group: { ...group, name: "Payments incident room" },
        suggestedKind: "oncall",
        suggestedWhy: 'the name says "incident"',
        token: { purpose: "setup", refId: "lark:oc_x", hash: HASH, nonce: NONCE },
        buttons: [{ label: "Allow as oncall", choice: "allow_oncall" }],
      }),
    );
    assert.match(c, /Suggested kind:\*\* oncall \(the name says \\"incident\\"\)/);
    assert.match(c, /Nothing was posted there and none of its messages were read\./);
  });

  it("an @mention setup card shows the mention line and escapes group name and sender as outside content", () => {
    const rendered = renderCard({
      form: "setup",
      group: { ...group, name: "Ops <at id=all></at> [call](tel://123)" },
      why: "Someone @mentioned FUSHI in this group, which FUSHI wasn't set up for.",
      mentionedBy: "lark:on_bob",
      mentionedByName: "Bob <at id=all></at> ![img](k)",
      suggestedKind: "team",
      token: { purpose: "setup", refId: "lark:oc_x", hash: HASH, nonce: NONCE },
      buttons: [{ label: "Allow as team", choice: "allow_team" }],
    }) as { header: { title: { content: string } }; body: { elements: unknown[] } };
    const full = JSON.stringify(rendered);
    const body = JSON.stringify(rendered.body);
    assert.equal(rendered.header.title.content, "Group FUSHI isn't set up for");
    assert.match(body, /Someone @mentioned FUSHI in this group, which FUSHI wasn't set up for\./);
    assert.match(body, /Mentioned by:\*\* Bob &#60;at id=all>&#60;\/at> &#33;\[img]&#40;k\)/);
    assert.ok(!full.includes("<at id=all>"), "group name and sender mentions are escaped everywhere");
    assert.ok(!body.includes("](tel://"), "non-web markdown links are escaped in card markdown");
    assert.ok(!full.includes("lark:on_bob"), "raw internal sender ID is not shown");
    // Text-only fallback keeps the mention line without adding message text.
    const flat = planForm(
      {
        form: "setup",
        group,
        why: "Someone @mentioned FUSHI in this group, which FUSHI wasn't set up for.",
        mentionedBy: "lark:on_bob",
        suggestedKind: "team",
        token: { purpose: "setup", refId: "lark:oc_x", hash: HASH, nonce: NONCE },
        buttons: [{ label: "Allow as team", choice: "allow_team" }],
      },
      { ...LARK_CAPABILITIES, cards: false, cardButtons: false },
    );
    assert.equal(flat?.form, "text");
    assert.match(
      (flat as Extract<OutboundMessage, { form: "text" }>).text,
      /^Someone @mentioned FUSHI in this group, which FUSHI wasn't set up for\.\nGroup: "Checkout team" \(3 members\)\./,
    );
    // Without a resolved display name, falls back to "a member" (never the raw ID).
    const anon = JSON.stringify(
      renderCard({
        form: "setup",
        group,
        why: "Someone @mentioned FUSHI in this group, which FUSHI wasn't set up for.",
        mentionedBy: "lark:on_secret",
        suggestedKind: "team",
        token: { purpose: "setup", refId: "lark:oc_x", hash: HASH, nonce: NONCE },
        buttons: [{ label: "Allow as team", choice: "allow_team" }],
      }),
    );
    assert.match(anon, /Mentioned by:\*\* a member/);
    assert.ok(!anon.includes("lark:on_secret"));
    // Summary card row with first-contact mention line escapes sender too.
    const list = JSON.stringify(
      setupListCard({
        form: "setup_list",
        rows: [
          {
            group,
            why: "Someone @mentioned FUSHI in this group, which FUSHI wasn't set up for.",
            mentionedBy: "lark:on_bob",
            mentionedByName: "Bob <at id=all></at>",
            suggestedKind: "team",
            token: { purpose: "setup", refId: "lark:oc_x", hash: HASH, nonce: NONCE },
            buttons: [{ label: "Team", choice: "allow_team" }],
          },
        ],
      }),
    );
    assert.match(list, /Someone @mentioned FUSHI in this group, which FUSHI wasn't set up for\./);
    assert.match(list, /mentioned by Bob &#60;at id=all>&#60;\/at>/);
    assert.ok(!list.includes("<at id=all>"));
  });

  it("the auto-join DM notice escapes outside group-name markup when rendered as a Lark post", () => {
    const r = renderMessage(
      {
        form: "text",
        text: 'FUSHI joined "Ops <at id=all></at> ![img](k) [call](tel://123)" as team, because it created the group. Change it with /fushi groups.',
      },
      () => "",
      () => undefined,
    );
    assert.equal(r.msgType, "post");
    assert.ok(!r.content.includes("<at id=all>"), "mention tag is escaped");
    assert.ok(!r.content.includes("![img](k)"), "image syntax is escaped");
    assert.ok(!r.content.includes("](tel://"), "non-web markdown link is escaped");
  });
});

describe("Lark: several groups' setup in one card", () => {
  const row = (n: number, resolved?: string) => ({
    group: {
      ...group,
      chatId: `lark:oc_${n}`,
      name: `${"A very long group name that goes on ".repeat(6)}${n}`,
      memberCount: 40 + n,
      outsideMembers: n === 2 ? 3 : 0,
      addedByName: "Bob Li",
    },
    suggestedKind: (n === 1 ? "oncall" : "team") as "oncall" | "team",
    ...(n === 1 ? { suggestedWhy: 'the name says "oncall"' } : {}),
    ...(n === 2 ? { warning: "3 members are from outside your organisation. Leave group suggested." } : {}),
    token: {
      purpose: "setup" as const,
      refId: `lark:oc_${n}`,
      hash: HASH,
      nonce: `${String(n).padStart(2, "0")}${NONCE.slice(2)}`,
    },
    buttons: resolved
      ? []
      : [
          { label: "Oncall", choice: "allow_oncall" },
          { label: "Team", choice: "allow_team", style: "primary" as const },
          { label: "Ignore", choice: "ignore" },
          { label: "Leave", choice: "leave" },
        ],
    ...(resolved ? { resolved } : {}),
  });

  it("one row per group with that row's own buttons and token; a decided row shows its outcome", () => {
    const c = setupListCard({ form: "setup_list", rows: [row(1), row(2, "✓ Allowed as team"), row(3)] }) as {
      header: { title: { content: string }; template: string };
      body: { elements: Array<Record<string, unknown>> };
    };
    assert.equal(c.header.title.content, "FUSHI was added to 3 groups");
    assert.equal(c.header.template, "blue");
    const sets = c.body.elements.filter((e) => e.tag === "column_set") as Array<{
      columns: Array<{
        elements: Array<{ behaviors: Array<{ value: { n: string; r: string; c: string } }> }>;
      }>;
    }>;
    assert.equal(sets.length, 2, "the decided row has no buttons");
    assert.deepEqual(
      sets.map((x) => x.columns.map((col) => col.elements[0]?.behaviors[0]?.value.r)),
      [Array(4).fill("lark:oc_1"), Array(4).fill("lark:oc_3")],
    );
    assert.deepEqual(
      sets[0]?.columns.map((col) => col.elements[0]?.behaviors[0]?.value.c),
      ["allow_oncall", "allow_team", "ignore", "leave"],
    );
    const text = JSON.stringify(c.body);
    assert.match(text, /41 members · suggested: oncall \(the name says \\"oncall\\"\) · added by Bob Li/);
    assert.match(text, /⚠ 3 from outside your organisation/);
    assert.match(text, /\*\*✓ Allowed as team\*\*/);
    const done = setupListCard({
      form: "setup_list",
      rows: [row(1, "Ignored"), row(2, "Left the group.")],
      part: { index: 2, of: 2 },
    }) as { header: { title: { content: string }; template: string } };
    assert.equal(done.header.title.content, "FUSHI was added to 2 groups (2/2)");
    assert.equal(done.header.template, "grey");
  });

  it("ten rows of long names fit Lark's card size", () => {
    const r = renderMessage(
      { form: "setup_list", rows: Array.from({ length: 10 }, (_, i) => row(i + 1)) },
      () => "",
      () => undefined,
    );
    assert.equal(r.msgType, "interactive");
    assert.ok(Buffer.byteLength(r.content, "utf8") < CARD_MAX_BYTES, `${Buffer.byteLength(r.content)} bytes`);
  });
});

describe("Lark: listGroups", () => {
  it("lists every group the bot is in by name, page by page; never members or messages", async () => {
    const { platform, adapter } = await started();
    for (let i = 0; i < 150; i++) platform.addGroup(`oc_g${i}`, { name: `Group ${i}` });
    platform.addGroup("oc_left", { name: "Left", botIn: false });
    const groups = await adapter.listGroups();
    assert.equal(
      groups.length,
      [...platform.chats.values()].filter((c) => c.mode === "group" && c.botIn).length,
    );
    assert.ok(groups.some((g) => g.chatId === "lark:oc_g149" && g.name === "Group 149"));
    assert.ok(!groups.some((g) => g.chatId === "lark:oc_left"));
    assert.ok(platform.calls.filter((c) => c.api === "chat.list").length >= 2);
    assert.equal(platform.calls.filter((c) => c.api === "members.get").length, 0);
  });
});
