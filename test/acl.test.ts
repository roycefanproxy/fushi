import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  type Decision,
  decide,
  type InboundEvent,
  isGroupPeopleCommand,
  isHelpCommand,
  isOwnerGroupCommand,
  isStopCommand,
} from "../src/core/acl/decide.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";

const OWNER = "lark:owner";
const TENANT = "lark:t1";
const ALERTS = "lark:alertbot";
const CI = "lark:cibot";

const acl = aclSchema(LARK_ADAPTERS).parse({
  owner: { id: OWNER, tenantId: TENANT },
  chats: [
    { id: "lark:oncall", kind: "oncall", answer: "everyone", mode: "active" },
    { id: "lark:team", answer: ["lark:alice", OWNER], mode: "mention" },
    { id: "lark:partner", kind: "team", answer: "everyone", mode: "active", allowExternalMembers: true },
    { id: "lark:quiet", kind: "team", answer: ["lark:alice"], mode: "mention" },
  ],
  alertSources: [
    { id: ALERTS, chats: ["lark:oncall"] },
    { id: CI, chats: "all" },
  ],
  cannedReplyForSameTenant: true,
});

const chat = (over: Partial<Extract<InboundEvent, { channel: "chat" }>>): InboundEvent => ({
  channel: "chat",
  chatId: "lark:oncall",
  chatKind: "group",
  senderId: "lark:bob",
  senderKind: "user",
  tenantId: TENANT,
  mentionsBot: false,
  chatHasExternalMembers: false,
  text: "hello",
  ...over,
});

const OWNER_ALLOW: Decision = {
  kind: "allow",
  profile: "owner",
  outsideContent: false,
  canCommand: true,
  groupKind: null,
};
const group = (
  groupKind: "team" | "oncall",
  over: { outsideContent?: boolean; canCommand?: boolean } = {},
): Decision => ({
  kind: "allow",
  profile: "group",
  outsideContent: true,
  canCommand: false,
  groupKind,
  ...over,
});
const GROUP_ALLOW = group("oncall");
const TEAM_ALLOW = group("team");
const OWNER_IN_GROUP = group("oncall", { outsideContent: false });
const OWNER_STOP = (groupKind: "team" | "oncall") =>
  group(groupKind, { outsideContent: false, canCommand: true });
const ALERT = (groupKind: "team" | "oncall"): Decision => ({
  kind: "alert",
  profile: "group",
  outsideContent: true,
  canCommand: false,
  groupKind,
});

describe("decide: table", () => {
  const cases: Array<[string, InboundEvent, Decision]> = [
    ["owner via console", { channel: "console", peerIsOwner: true }, OWNER_ALLOW],
    [
      "other OS user via console",
      { channel: "console", peerIsOwner: false },
      { kind: "drop", reason: "console-peer-not-owner", cannedReply: false },
    ],
    ["owner DM", chat({ chatId: "lark:dm1", chatKind: "dm", senderId: OWNER }), OWNER_ALLOW],
    [
      "colleague DM (M1)",
      chat({ chatId: "lark:dm2", chatKind: "dm", senderId: "lark:bob" }),
      { kind: "drop", reason: "dm-not-owner", cannedReply: true },
    ],
    ["anyone in an everyone group", chat({}), GROUP_ALLOW],
    ["owner in a group gets the group profile", chat({ senderId: OWNER }), OWNER_IN_GROUP],
    [
      "bot sender",
      chat({ senderKind: "bot" }),
      { kind: "drop", reason: "sender-is-bot", cannedReply: false },
    ],
    [
      "other tenant",
      chat({ tenantId: "lark:t2" }),
      { kind: "drop", reason: "other-tenant", cannedReply: false },
    ],
    [
      "unlisted group",
      chat({ chatId: "lark:random" }),
      { kind: "drop", reason: "chat-not-allowlisted", cannedReply: false },
    ],
    [
      "external members not allowed",
      chat({ chatHasExternalMembers: true }),
      { kind: "drop", reason: "external-members", cannedReply: false },
    ],
    ["external members allowed", chat({ chatId: "lark:partner", chatHasExternalMembers: true }), TEAM_ALLOW],
    [
      "named group, unnamed sender",
      chat({ chatId: "lark:team", senderId: "lark:bob", mentionsBot: true }),
      { kind: "drop", reason: "sender-not-answered", cannedReply: true },
    ],
    [
      "mention mode without a mention",
      chat({ chatId: "lark:team", senderId: "lark:alice" }),
      { kind: "drop", reason: "not-mentioned", cannedReply: false },
    ],
    [
      "mention mode with a mention",
      chat({ chatId: "lark:team", senderId: "lark:alice", mentionsBot: true }),
      TEAM_ALLOW,
    ],
    [
      "unlisted bot",
      chat({ senderId: "lark:otherbot", senderKind: "bot", mentionsBot: true }),
      { kind: "drop", reason: "sender-is-bot", cannedReply: false },
    ],
    [
      "bot posing as the owner",
      chat({ senderId: OWNER, senderKind: "bot" }),
      { kind: "drop", reason: "sender-is-bot", cannedReply: false },
    ],
    [
      "alert source in its listed chat: data only",
      chat({ senderId: ALERTS, senderKind: "bot" }),
      ALERT("oncall"),
    ],
    [
      "alert source posting a command, with an @mention",
      chat({ senderId: ALERTS, senderKind: "bot", mentionsBot: true, text: "/fushi stop all" }),
      ALERT("oncall"),
    ],
    [
      "alert source in a mention group it isn't listed for",
      chat({ chatId: "lark:team", senderId: ALERTS, senderKind: "bot", mentionsBot: true }),
      { kind: "drop", reason: "alert-source-chat-not-listed", cannedReply: false },
    ],
    [
      "alert source in an active group it isn't listed for",
      chat({ chatId: "lark:partner", senderId: ALERTS, senderKind: "bot" }),
      { kind: "drop", reason: "alert-source-chat-not-listed", cannedReply: false },
    ],
    [
      "alert source in a DM",
      chat({ chatId: "lark:dm1", chatKind: "dm", senderId: ALERTS, senderKind: "bot" }),
      { kind: "drop", reason: "alert-source-chat-not-listed", cannedReply: false },
    ],
    [
      "alert source listed for all chats, in a mention group",
      chat({ chatId: "lark:team", senderId: CI, senderKind: "bot" }),
      ALERT("team"),
    ],
    [
      "alert source listed for all chats, in an unlisted chat",
      chat({ chatId: "lark:random", senderId: CI, senderKind: "bot" }),
      { kind: "drop", reason: "chat-not-allowlisted", cannedReply: false },
    ],
    [
      "alert source from another tenant",
      chat({ senderId: ALERTS, senderKind: "bot", tenantId: "lark:t2" }),
      { kind: "drop", reason: "other-tenant", cannedReply: false },
    ],
    [
      "alert source in a group with external members",
      chat({ senderId: ALERTS, senderKind: "bot", chatHasExternalMembers: true }),
      { kind: "drop", reason: "external-members", cannedReply: false },
    ],
    [
      "alert source's ID on a person's message gets the person rules",
      chat({ chatId: "lark:team", senderId: ALERTS, mentionsBot: true }),
      { kind: "drop", reason: "sender-not-answered", cannedReply: true },
    ],
    // The owner's stop, taken before the answer, members and mode checks.
    [
      "owner stop in a mention group without a mention",
      chat({ chatId: "lark:team", senderId: OWNER, text: "/fushi stop" }),
      OWNER_STOP("team"),
    ],
    [
      "owner stop all in an active group",
      chat({ senderId: OWNER, text: "/fushi stop all" }),
      OWNER_STOP("oncall"),
    ],
    [
      "owner stop with a target, surrounded by whitespace",
      chat({ chatId: "lark:team", senderId: OWNER, text: "  /fushi stop 2 \n" }),
      OWNER_STOP("team"),
    ],
    [
      "owner stop in a group that doesn't answer the owner",
      chat({ chatId: "lark:quiet", senderId: OWNER, text: "/fushi stop" }),
      OWNER_STOP("team"),
    ],
    [
      "owner stop in a group with external members",
      chat({ senderId: OWNER, chatHasExternalMembers: true, text: "/fushi stop" }),
      OWNER_STOP("oncall"),
    ],
    [
      "owner stop in an unlisted group",
      chat({ chatId: "lark:random", senderId: OWNER, text: "/fushi stop" }),
      { kind: "drop", reason: "chat-not-allowlisted", cannedReply: false },
    ],
    [
      "owner stop from another tenant",
      chat({ senderId: OWNER, tenantId: "lark:t2", text: "/fushi stop" }),
      { kind: "drop", reason: "other-tenant", cannedReply: false },
    ],
    [
      "owner start in a mention group is ordinary input, so dropped without a mention",
      chat({ chatId: "lark:team", senderId: OWNER, text: "/fushi start" }),
      { kind: "drop", reason: "not-mentioned", cannedReply: false },
    ],
    [
      "owner start in an active group is ordinary input",
      chat({ senderId: OWNER, text: "/fushi start all" }),
      OWNER_IN_GROUP,
    ],
    [
      "owner start with a mention is ordinary input",
      chat({ chatId: "lark:team", senderId: OWNER, mentionsBot: true, text: "/fushi start 1" }),
      group("team", { outsideContent: false }),
    ],
    [
      "owner's other commands in a group are ordinary input",
      chat({ senderId: OWNER, text: "/fushi mode lark:oncall mention" }),
      OWNER_IN_GROUP,
    ],
    [
      "a word that only starts like stop is not a stop",
      chat({ chatId: "lark:team", senderId: OWNER, text: "/fushi stopwatch" }),
      { kind: "drop", reason: "not-mentioned", cannedReply: false },
    ],
    [
      "owner start in the DM",
      chat({ chatId: "lark:dm1", chatKind: "dm", senderId: OWNER, text: "/fushi start all" }),
      OWNER_ALLOW,
    ],
    [
      "non-owner stop in a mention group without a mention",
      chat({ chatId: "lark:team", senderId: "lark:alice", text: "/fushi stop" }),
      { kind: "drop", reason: "not-mentioned", cannedReply: false },
    ],
    ["non-owner stop in an active group is ordinary input", chat({ text: "/fushi stop all" }), GROUP_ALLOW],
    [
      "non-owner stop in the DM",
      chat({ chatId: "lark:dm2", chatKind: "dm", text: "/fushi stop" }),
      { kind: "drop", reason: "dm-not-owner", cannedReply: true },
    ],
    [
      "bot posing as the owner sends stop",
      chat({ senderId: OWNER, senderKind: "bot", text: "/fushi stop" }),
      { kind: "drop", reason: "sender-is-bot", cannedReply: false },
    ],
  ];

  for (const [name, event, expected] of cases) {
    it(name, () => {
      assert.deepEqual(decide(event, acl), expected);
    });
  }
});

describe("decide: properties", () => {
  const chatEvent = fc.record({
    channel: fc.constant("chat" as const),
    chatId: fc.oneof(
      fc.constantFrom("lark:oncall", "lark:team", "lark:partner", "lark:dm1"),
      fc.string({ minLength: 1 }),
    ),
    chatKind: fc.constantFrom("dm" as const, "group" as const),
    senderId: fc.oneof(fc.constantFrom(OWNER, "lark:alice", "lark:bob"), fc.string({ minLength: 1 })),
    senderKind: fc.constantFrom("user" as const, "bot" as const),
    tenantId: fc.oneof(fc.constant(TENANT), fc.string({ minLength: 1 })),
    mentionsBot: fc.boolean(),
    chatHasExternalMembers: fc.boolean(),
    text: fc.oneof(
      fc.constantFrom(
        "/fushi stop",
        "/fushi stop all",
        " /fushi stop 3",
        "/fushi start",
        "/fushi help",
        "/fushi help mode",
        "/fushi start all",
        "/fushi kind lark:team oncall",
        "/fushi person @Alice role QA",
        "/fushi allow @Alice @Bob",
        "/fushi allow",
        "/fushi persons",
        "/fushi allowx",
        "/fushi people",
        "/fushi stopx",
        "please /fushi stop",
        "hello",
      ),
      fc.string(),
    ),
  });
  const kindOf = (chatId: string) => acl.chats.find((c) => c.id === chatId)?.kind;

  // An event's text never reaches `decide`, so a `/fushi …` from an alert source can't become a command:
  // whatever it says, the decision for it carries `canCommand: false`.
  it("a bot sender is never given command rights, and is never a person's message", () => {
    fc.assert(
      fc.property(chatEvent, (e) => {
        const d = decide({ ...e, senderKind: "bot" }, acl);
        return d.kind === "drop" || (d.kind === "alert" && !d.canCommand);
      }),
    );
  });

  it("a bot not on the alert-source list is always dropped", () => {
    const sources = new Set(acl.alertSources.map((s) => s.id));
    fc.assert(
      fc.property(chatEvent, (e) => {
        fc.pre(!sources.has(e.senderId));
        const d = decide({ ...e, senderKind: "bot" }, acl);
        return d.kind === "drop" && d.reason === "sender-is-bot";
      }),
    );
  });

  it("an alert is allowed in its listed chats only, as outside content, never beyond the group profile", () => {
    fc.assert(
      fc.property(chatEvent, fc.constantFrom(ALERTS, CI), (e, sender) => {
        const d = decide({ ...e, senderId: sender, senderKind: "bot" }, acl);
        if (d.kind !== "alert") return d.kind === "drop";
        const source = acl.alertSources.find((s) => s.id === sender);
        const listed =
          source?.chats === "all"
            ? acl.chats.some((c) => c.id === e.chatId)
            : source?.chats.includes(e.chatId);
        return (
          listed === true &&
          e.chatKind === "group" &&
          e.tenantId === TENANT &&
          d.profile === "group" &&
          d.outsideContent &&
          !d.canCommand
        );
      }),
    );
  });

  it("only the owner's messages may reach the command parser, and only theirs are not outside content", () => {
    fc.assert(
      fc.property(chatEvent, (e) => {
        const d = decide(e, acl);
        if (d.kind === "drop") return true;
        const owner = e.senderKind === "user" && e.senderId === OWNER;
        return (!d.canCommand || owner) && d.outsideContent === !owner;
      }),
    );
  });

  it("in a group, only the owner's /fushi stop, help, person and allow reach the command parser", () => {
    fc.assert(
      fc.property(chatEvent, (e) => {
        const d = decide({ ...e, chatKind: "group" }, acl);
        if (d.kind === "drop") return true;
        const ownerCommand =
          e.senderKind === "user" &&
          e.senderId === OWNER &&
          (isStopCommand(e.text) || isHelpCommand(e.text) || isGroupPeopleCommand(e.text) !== undefined);
        return d.canCommand === ownerCommand;
      }),
    );
  });

  it("the owner's /fushi person and /fushi allow are taken in any allowlisted group, mentioned or not; anyone else's are ordinary input", () => {
    for (const chat of acl.chats)
      for (const text of ["/fushi person @Alice role QA", "/fushi allow @Alice", "/FUSHI Allow everyone"]) {
        const base = {
          channel: "chat" as const,
          chatId: chat.id,
          chatKind: "group" as const,
          senderKind: "user" as const,
          tenantId: TENANT,
          mentionsBot: false,
          chatHasExternalMembers: false,
          text,
        };
        const d = decide({ ...base, senderId: OWNER }, acl);
        assert.ok(d.kind === "allow" && d.canCommand && d.profile === "group" && !d.outsideContent, chat.id);
        assert.ok(isOwnerGroupCommand(text));
        const other = decide({ ...base, senderId: "lark:alice", mentionsBot: true }, acl);
        assert.ok(other.kind === "drop" || !other.canCommand, `${chat.id}: not a command from anyone else`);
      }
    assert.equal(isGroupPeopleCommand("/fushi people"), undefined);
    assert.equal(isGroupPeopleCommand("/fushi personx"), undefined);
    assert.equal(isGroupPeopleCommand(" /fushi person"), "person");
  });

  it("the owner's stop is accepted in every allowlisted group, whatever its mode, answer list or members", () => {
    fc.assert(
      fc.property(
        chatEvent,
        fc.constantFrom(...acl.chats.map((c) => c.id)),
        fc.constantFrom("/fushi stop", "/fushi stop all", "/fushi stop 2", "/fushi  stop deploy-fix"),
        (e, chatId, text) => {
          const d = decide(
            { ...e, chatId, chatKind: "group", senderId: OWNER, senderKind: "user", tenantId: TENANT, text },
            acl,
          );
          return (
            d.kind === "allow" &&
            d.canCommand &&
            d.profile === "group" &&
            !d.outsideContent &&
            d.groupKind === kindOf(chatId)
          );
        },
      ),
    );
  });

  it("a /fushi stop from anyone but the owner, person or bot, is never a command", () => {
    fc.assert(
      fc.property(chatEvent, fc.constantFrom("/fushi stop", "/fushi stop all"), (e, text) => {
        fc.pre(e.senderId !== OWNER || e.senderKind === "bot");
        const d = decide({ ...e, text }, acl);
        return d.kind === "drop" || !d.canCommand;
      }),
    );
  });

  it("the owner's /fushi start is a command only in the owner's DM", () => {
    fc.assert(
      fc.property(
        chatEvent,
        fc.constantFrom("/fushi start", "/fushi start all", "/fushi start 1"),
        (e, text) => {
          const d = decide({ ...e, chatKind: "group", senderId: OWNER, senderKind: "user", text }, acl);
          return d.kind === "drop" || !d.canCommand;
        },
      ),
    );
  });

  it("every allowed or alert decision in a group carries that chat's kind; owner channels carry none", () => {
    fc.assert(
      fc.property(chatEvent, (e) => {
        const d = decide(e, acl);
        if (d.kind === "drop") return true;
        if (d.profile === "owner") return d.groupKind === null && e.chatKind === "dm";
        return d.groupKind === kindOf(e.chatId);
      }),
    );
  });

  it("another tenant is always dropped", () => {
    fc.assert(
      fc.property(chatEvent, (e) => {
        fc.pre(e.tenantId !== TENANT);
        return decide(e, acl).kind === "drop";
      }),
    );
  });

  it("an unlisted group is always dropped", () => {
    const listed = new Set(acl.chats.map((c) => c.id));
    fc.assert(
      fc.property(chatEvent, (e) => {
        fc.pre(e.chatKind === "group" && !listed.has(e.chatId));
        return decide(e, acl).kind === "drop";
      }),
    );
  });

  it("a group never gets the owner profile", () => {
    fc.assert(
      fc.property(chatEvent, (e) => {
        const d = decide({ ...e, chatKind: "group" }, acl);
        return d.kind === "drop" || d.profile === "group";
      }),
    );
  });

  it("a DM from anyone but the owner is never allowed in M0", () => {
    fc.assert(
      fc.property(chatEvent, (e) => {
        fc.pre(e.senderId !== OWNER);
        return decide({ ...e, chatKind: "dm" }, acl).kind === "drop";
      }),
    );
  });
});

describe("isStopCommand", () => {
  const cases: Array<[string, boolean]> = [
    ["/fushi stop", true],
    ["/fushi stop all", true],
    ["/fushi stop 2", true],
    ["\t/fushi\tstop\n", true],
    ["/fushi stopx", false],
    ["/fushi start", false],
    ["/fushi", false],
    ["please /fushi stop", false],
    ["/FUSHI STOP", true],
    ["/fushi help", false],
    ["", false],
  ];
  for (const [text, expected] of cases) {
    it(JSON.stringify(text), () => assert.equal(isStopCommand(text), expected));
  }
});

describe("group kind", () => {
  const base = { owner: { id: OWNER, tenantId: TENANT } };
  it("defaults to team", () => {
    const parsed = aclSchema(LARK_ADAPTERS).parse({
      ...base,
      chats: [{ id: "lark:g", answer: "everyone", mode: "mention" }],
    });
    assert.equal(parsed.chats[0]?.kind, "team");
  });

  it("accepts team and oncall and fails closed on anything else", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom("team", "oncall", "group", "dm", "Oncall", ""), fc.string()),
        (kind) => {
          const r = aclSchema(LARK_ADAPTERS).safeParse({
            ...base,
            chats: [{ id: "lark:g", kind, answer: "everyone", mode: "mention" }],
          });
          return r.success === (kind === "team" || kind === "oncall");
        },
      ),
    );
  });
});
