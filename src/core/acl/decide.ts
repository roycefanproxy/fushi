// M0 inbound ACL decision (T4): deny by default; owner and allowlist only; groups always get the group
// profile and carry their kind; bots are dropped unless they are alert sources in their listed chats, and
// then only as data. The owner's `/fushi stop` (and `/fushi help`, `/fushi person …` and `/fushi allow …`
// for that group, answered in the DM, T18) is taken in any allowlisted group before the mode check. In a
// `post_only` group only the verified owner is heard: the owner's stop, and the owner's @mention (handled
// with the group profile, like any group message); everything else there, other people's messages and
// mentions and alert sources' alike, is dropped as `post-only`.
import type { Acl, GroupKind } from "../config/schema.ts";

export type InboundEvent =
  | {
      channel: "console";
      /**
       * True for a connection that came through the owner-only console socket (folder 0700, socket
       * 0600). Node has no peer-credential API, so file permissions are the check, not a peer UID.
       */
      peerIsOwner: boolean;
    }
  | {
      channel: "chat";
      chatId: string;
      chatKind: "dm" | "group";
      senderId: string;
      /** As verified by the chat adapter, never taken from message content. */
      senderKind: "user" | "bot";
      tenantId: string;
      mentionsBot: boolean;
      chatHasExternalMembers: boolean;
      /**
       * The message's text as the adapter normalised it, with mentions of the bot removed. `decide` reads
       * it for one thing only: whether the owner sent one of the group commands (`isOwnerGroupCommand`).
       */
      text: string;
    };

export type DropReason =
  | "console-peer-not-owner"
  | "sender-is-bot"
  | "other-tenant"
  | "dm-not-owner"
  | "chat-not-allowlisted"
  | "external-members"
  | "sender-not-answered"
  | "not-mentioned"
  | "alert-source-chat-not-listed"
  | "post-only";

export type Decision =
  | {
      kind: "drop";
      reason: DropReason;
      /** A person from your organisation may get a fixed reply from fushid, with no model involved. */
      cannedReply: boolean;
    }
  | {
      /** A person's message (or the owner's console request). */
      kind: "allow";
      profile: "owner" | "group";
      /** True unless the sender is the owner. */
      outsideContent: boolean;
      /**
       * Whether the text goes to `fushid`'s owner-command parser, never the model. Only the verified owner's:
       * every message in an owner channel, and in a group only `/fushi stop …`, `/fushi help …`,
       * `/fushi person …` or `/fushi allow …`.
       */
      canCommand: boolean;
      /** The group's kind, the context dial's default; null in an owner channel. */
      groupKind: GroupKind | null;
    }
  | {
      /**
       * An alert source's message: data only. It may start triage in an `active` group (and later
       * trigger watches), but it is never an instruction or an owner command, and never gets a reply
       * addressed to the bot.
       */
      kind: "alert";
      profile: "group";
      outsideContent: true;
      canCommand: false;
      groupKind: GroupKind;
    };

const drop = (reason: DropReason, cannedReply = false): Decision => ({
  kind: "drop",
  reason,
  cannedReply,
});

const ownerChannel = (): Decision => ({
  kind: "allow",
  profile: "owner",
  outsideContent: false,
  canCommand: true,
  groupKind: null,
});

const inGroup = (groupKind: GroupKind, fromOwner: boolean, canCommand: boolean): Decision => ({
  kind: "allow",
  profile: "group",
  outsideContent: !fromOwner,
  canCommand,
  groupKind,
});

const STOP = /^\/fushi\s+stop(?:\s|$)/i;
const HELP = /^\/fushi\s+help(?:\s|$)/i;
const PERSON = /^\/fushi\s+person(?:\s|$)/i;
const ALLOW = /^\/fushi\s+allow(?:\s|$)/i;

/** Whether `text` is a `/fushi stop` command, bare or with a target (`all`, a number, a label). */
export function isStopCommand(text: string): boolean {
  return STOP.test(text.trim());
}

/** Whether `text` is `/fushi help`, bare or naming a command: the owner's help in a group (Q1). */
export function isHelpCommand(text: string): boolean {
  return HELP.test(text.trim());
}

/**
 * `/fushi person …` or `/fushi allow …`: in a group, where @mentioning a colleague is easiest, the owner's
 * people note or that group's answer list (answered in the owner's DM, T18).
 */
export function isGroupPeopleCommand(text: string): "person" | "allow" | undefined {
  const t = text.trim();
  return PERSON.test(t) ? "person" : ALLOW.test(t) ? "allow" : undefined;
}

/**
 * The commands the owner may give in a group: `/fushi stop …` (any form), `/fushi help …`, and
 * `/fushi person …` and `/fushi allow …` for that group; every answer but the stop's effect goes to the
 * owner's DM. Any other command there is ordinary input.
 */
export function isOwnerGroupCommand(text: string): boolean {
  return isStopCommand(text) || isHelpCommand(text) || isGroupPeopleCommand(text) !== undefined;
}

type ChatEvent = Extract<InboundEvent, { channel: "chat" }>;

export function decide(event: InboundEvent, acl: Acl): Decision {
  if (event.channel === "console") {
    return event.peerIsOwner ? ownerChannel() : drop("console-peer-not-owner");
  }

  // A post_only group, before any other check: only the verified owner is heard there (the stop, and an
  // @mention that summons FUSHI for a task); nothing else from it is stored, answered or routed.
  if (event.chatKind === "group") {
    const chat = acl.chats.find((c) => c.id === event.chatId);
    if (chat?.mode === "post_only") {
      const owner =
        event.senderKind === "user" &&
        event.tenantId === acl.owner.tenantId &&
        event.senderId === acl.owner.id;
      if (!owner) return drop("post-only");
      if (isOwnerGroupCommand(event.text)) return inGroup(chat.kind, true, true);
      if (!event.mentionsBot) return drop("post-only");
      if (event.chatHasExternalMembers && !chat.allowExternalMembers) return drop("external-members");
      // The group's audience applies to anything posted there: the group profile, as in any group.
      return inGroup(chat.kind, true, false);
    }
  }

  if (event.senderKind !== "user") return decideBot(event, acl);
  if (event.tenantId !== acl.owner.tenantId) return drop("other-tenant");

  const canned = acl.cannedReplyForSameTenant;
  const fromOwner = event.senderId === acl.owner.id;

  if (event.chatKind === "dm") {
    return fromOwner ? ownerChannel() : drop("dm-not-owner", canned);
  }

  const chat = acl.chats.find((c) => c.id === event.chatId);
  if (!chat) return drop("chat-not-allowlisted");
  // Stopping only takes power away, so the owner's stop is taken in any allowlisted group, whatever its
  // mode, answer list or members; so are the owner's help, people notes (`/fushi person`) and this group's
  // answer list (`/fushi allow`), answered in the owner's DM and never passed to a model. Any other command
  // in a group, the owner's `/fushi start` included, is ordinary input.
  if (fromOwner && isOwnerGroupCommand(event.text)) return inGroup(chat.kind, true, true);
  // Taken at the top already; here it narrows the chat to one with an answer list.
  if (chat.mode === "post_only") return drop("post-only");
  if (event.chatHasExternalMembers && !chat.allowExternalMembers) return drop("external-members");
  if (chat.answer !== "everyone" && !chat.answer.includes(event.senderId)) {
    return drop("sender-not-answered", canned);
  }
  if (chat.mode === "mention" && !event.mentionsBot) return drop("not-mentioned");

  // Even the owner gets the group profile in a group.
  return inGroup(chat.kind, fromOwner, false);
}

/** Bots are dropped to prevent loops between bots, except alert sources in their listed chats. */
function decideBot(event: ChatEvent, acl: Acl): Decision {
  const source = acl.alertSources.find((s) => s.id === event.senderId);
  if (!source) return drop("sender-is-bot");
  if (event.tenantId !== acl.owner.tenantId) return drop("other-tenant");
  if (event.chatKind !== "group") return drop("alert-source-chat-not-listed");

  const chat = acl.chats.find((c) => c.id === event.chatId);
  if (!chat) return drop("chat-not-allowlisted");
  if (event.chatHasExternalMembers && !chat.allowExternalMembers) return drop("external-members");
  if (source.chats !== "all" && !source.chats.includes(chat.id)) {
    return drop("alert-source-chat-not-listed");
  }

  // The chat's mode is left to the caller: only an `active` group starts triage on an alert.
  return { kind: "alert", profile: "group", outsideContent: true, canCommand: false, groupKind: chat.kind };
}
