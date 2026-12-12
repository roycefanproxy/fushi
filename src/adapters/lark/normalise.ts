// Lark events → normalised adapter events with internal IDs (T5). The input is what the SDK's
// EventDispatcher hands a handler: the v2 envelope's header fields merged with the event body. Anything
// that lacks the IDs the core needs is dropped here (returns `undefined`), never passed on half-filled.
import type * as lark from "@larksuiteoapi/node-sdk";
import {
  type Attachment,
  type BotAddedEvent,
  type BotMenuEvent,
  type BotRemovedEvent,
  type CardActionEvent,
  type CardActionValue,
  type CardPurpose,
  type MembersAddedEvent,
  type MentionSpan,
  type MessageEvent,
  type OwnMessage,
  withoutStandIns,
} from "../../core/adapter/contract.ts";
import type { ForwardedItem } from "../../core/adapter/forward.ts";
import { stripMentions } from "./cards.ts";
import { cardText } from "./cardtext.ts";
import { toInternal, toInternalOpt } from "./ids.ts";

type Handler<K extends keyof lark.EventHandles> = NonNullable<lark.EventHandles[K]>;
type Raw<K extends keyof lark.EventHandles> = Parameters<Handler<K>>[0];

export type RawMessage = Raw<"im.message.receive_v1">;
export type RawReaction = Raw<"im.message.reaction.created_v1">;
export type RawBotAdded = Raw<"im.chat.member.bot.added_v1">;
export type RawBotRemoved = Raw<"im.chat.member.bot.deleted_v1">;
export type RawUsersAdded = Raw<"im.chat.member.user.added_v1">;
export type RawBotMenu = Raw<"application.bot.menu_v6">;
/** `card.action.trigger` as delivered over the long connection (header fields merged in). */
export type RawCardAction = lark.RawCardActionEvent & {
  event_id?: string;
  tenant_key?: string;
  operator?: lark.RawCardActionEvent["operator"] & { tenant_key?: string };
  /** A form's fields, submitted with its submit button (the SDK's type leaves it out). */
  action?: lark.RawCardActionEvent["action"] & { form_value?: Record<string, unknown> };
};

/** A tenant the event didn't name: the ACL never lists it, so such a sender is dropped. */
export const UNKNOWN_TENANT = toInternal("unknown-tenant");

export interface NormaliseContext {
  /** FUSHI's own `open_id` (from bot info), to find its mention and ignore its own messages. */
  botOpenId: string | undefined;
  /** Remembers a person's `open_id` for outgoing mentions (Lark's mention markup wants the open ID). */
  rememberPerson(unionId: string, openId: string | undefined, name: string | undefined): void;
  /** A group's name, if the adapter learnt it (chat metadata), for a shared group. */
  chatName?(chatId: string): string | undefined;
  /** A person's name by open_id, if the adapter learnt it, for a shared contact. */
  personName?(openId: string): string | undefined;
  now(): Date;
}

const dedupId = (eventId: string | undefined, fallback: string) => toInternal(eventId ?? fallback);

export function normaliseMessage(raw: RawMessage, ctx: NormaliseContext): MessageEvent | undefined {
  const m = raw.message;
  const s = raw.sender;
  if (!m?.message_id || !m.chat_id) return undefined;
  const isUser = s.sender_type === "user";
  if (ctx.botOpenId !== undefined && s.sender_id?.open_id === ctx.botOpenId) return undefined;
  // People are named by union_id only; a bot by whatever ID the platform gives it.
  const senderPlatform = isUser
    ? s.sender_id?.union_id
    : (s.sender_id?.union_id ?? s.sender_id?.open_id ?? s.sender_id?.user_id);
  if (!senderPlatform) return undefined;
  if (isUser) ctx.rememberPerson(senderPlatform, s.sender_id?.open_id, undefined);

  const body = parseContent(m.message_type, m.content, m.message_id, {
    mentionKeys: new Set((m.mentions ?? []).map((x) => x.key)),
    botOpenId: ctx.botOpenId,
    ...lookups(ctx),
  });
  // Each mention key becomes a marker first (stray marker characters in the text dropped: they are the
  // core's mention stand-ins too, M7), so its place in the normalised text is known exactly; then the marker
  // becomes `@name` and its span is recorded.
  let text = withoutStandIns(body.text);
  const mentions: string[] = [];
  const marked: Array<{ name: string; id?: string }> = [];
  let mentionsBot = false;
  // Longest keys first, so `@_user_10` isn't replaced as `@_user_1` + "0".
  for (const mention of [...(m.mentions ?? [])].sort((a, b) => b.key.length - a.key.length)) {
    const isBot = ctx.botOpenId !== undefined && mention.id.open_id === ctx.botOpenId;
    if (isBot) {
      mentionsBot = true;
      text = text.split(mention.key).join("");
      continue;
    }
    const union = mention.id.union_id;
    text = text.split(mention.key).join(`\uE000${marked.length}\uE001`);
    marked.push({
      name: mention.name.replace(/\s+/g, " ").trim(),
      ...(union ? { id: toInternal(union) } : {}),
    });
    if (union) {
      mentions.push(toInternal(union));
      ctx.rememberPerson(union, mention.id.open_id, mention.name);
    }
  }
  const spans: MentionSpan[] = [];
  let normalised = "";
  let last = 0;
  const spaced = normaliseSpace(text);
  for (const x of spaced.matchAll(/\uE000(\d+)\uE001/g)) {
    const who = marked[Number(x[1])] as { name: string; id?: string };
    normalised += spaced.slice(last, x.index);
    const start = normalised.length;
    normalised += `@${who.name}`;
    spans.push({ start, end: normalised.length, ...(who.id ? { id: who.id } : {}) });
    last = x.index + x[0].length;
  }
  normalised += spaced.slice(last);

  const event: MessageEvent = {
    type: "message",
    // The message's own ID, not the event's: the same message read back from history dedupes against it.
    dedupId: messageDedupId(m.message_id),
    receivedAt: ctx.now().toISOString(),
    chatId: toInternal(m.chat_id),
    chatKind: m.chat_type === "p2p" ? "dm" : "group",
    senderId: toInternal(senderPlatform),
    senderKind: isUser ? "user" : "bot",
    tenantId: toInternalOpt(s.tenant_key) ?? UNKNOWN_TENANT,
    messageId: toInternal(m.message_id),
    mentions: mentions.reverse(),
    ...(spans.length > 0 ? { mentionSpans: spans } : {}),
    mentionsBot,
    text: normalised,
    contentType: body.contentType,
    attachments: body.attachments,
  };
  const threadId = toInternalOpt(m.thread_id);
  const parentId = toInternalOpt(m.parent_id);
  const rootId = toInternalOpt(m.root_id);
  if (threadId) event.threadId = threadId;
  if (parentId) event.parentId = parentId;
  if (rootId) event.rootId = rootId;
  if (body.sticker) event.sticker = body.sticker;
  if (body.sharedChat) event.sharedChat = body.sharedChat;
  const sentAt = larkTime(m.create_time);
  if (sentAt) event.sentAt = sentAt;
  return event;
}

/** A message event's dedup ID, live or from history. */
export const messageDedupId = (messageId: string) => toInternal(`message/${messageId}`);

/** Lark's millisecond timestamps (strings) as ISO 8601; undefined when missing or odd. */
export function larkTime(ms: string | undefined): string | undefined {
  if (!ms || !/^\d{1,15}$/.test(ms)) return undefined;
  const d = new Date(Number(ms));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** One item of `im.v1.message.list` (or `get`): the shape the history read gets back. */
export interface HistoryItem {
  message_id?: string | undefined;
  root_id?: string | undefined;
  parent_id?: string | undefined;
  thread_id?: string | undefined;
  msg_type?: string | undefined;
  create_time?: string | undefined;
  deleted?: boolean | undefined;
  chat_id?: string | undefined;
  sender?: { id: string; id_type: string; sender_type: string; tenant_key?: string | undefined } | undefined;
  body?: { content: string } | undefined;
  /** Set on the messages inside a forwarded bundle (`merge_forward`): the bundle's message ID. */
  upper_message_id?: string | undefined;
  mentions?:
    | Array<{ key: string; id: string; id_type: string; name: string; tenant_key?: string | undefined }>
    | undefined;
}

export interface HistoryContext {
  chatKind: "dm" | "group";
  /** FUSHI's app ID: its own messages carry it as the sender. */
  appId: string;
  botOpenId: string | undefined;
  /** A person's union_id for an open_id, if known. */
  unionOf(openId: string): string | undefined;
}

/**
 * A history item as the live event's shape, so it is normalised by the same code. People are named by
 * union_id: an item whose person sender has no known union_id gives `undefined` (look it up first). A bot
 * sender is named by the ID the history API gives it (its app ID). FUSHI's own messages, deleted and
 * system messages give `undefined`.
 */
export function historyToRaw(item: HistoryItem, ctx: HistoryContext): RawMessage | undefined {
  const s = item.sender;
  if (item.deleted || !item.message_id || !item.chat_id || !s || !item.create_time) return undefined;
  if (s.sender_type !== "user" && s.sender_type !== "app") return undefined;
  if (s.sender_type === "app" && s.id === ctx.appId) return undefined;
  let senderId: { union_id?: string; open_id?: string };
  if (s.sender_type === "user") {
    const union = s.id_type === "union_id" ? s.id : s.id_type === "open_id" ? ctx.unionOf(s.id) : undefined;
    if (!union) return undefined;
    senderId = { union_id: union, ...(s.id_type === "open_id" ? { open_id: s.id } : {}) };
  } else {
    senderId = { open_id: s.id };
  }
  const mentions = (item.mentions ?? []).map((x) => {
    const isBot = x.id === ctx.appId || (ctx.botOpenId !== undefined && x.id === ctx.botOpenId);
    if (isBot) return { key: x.key, id: { open_id: ctx.botOpenId ?? x.id }, name: x.name };
    const union = x.id_type === "union_id" ? x.id : x.id_type === "open_id" ? ctx.unionOf(x.id) : undefined;
    return {
      key: x.key,
      id: { ...(union ? { union_id: union } : {}), ...(x.id_type === "open_id" ? { open_id: x.id } : {}) },
      name: x.name,
    };
  });
  return {
    sender: {
      sender_id: senderId,
      sender_type: s.sender_type,
      ...(s.tenant_key ? { tenant_key: s.tenant_key } : {}),
    },
    message: {
      message_id: item.message_id,
      chat_id: item.chat_id,
      chat_type: ctx.chatKind === "dm" ? "p2p" : "group",
      message_type: item.msg_type ?? "",
      content: item.body?.content ?? "",
      create_time: item.create_time,
      ...(item.root_id ? { root_id: item.root_id } : {}),
      ...(item.parent_id ? { parent_id: item.parent_id } : {}),
      ...(item.thread_id ? { thread_id: item.thread_id } : {}),
      mentions,
    },
  };
}

/** Whether a history item is one of FUSHI's own messages (its app is the sender). */
export function isOwnItem(item: HistoryItem, appId: string): boolean {
  return item.sender?.sender_type === "app" && item.sender.id === appId;
}

/**
 * One of FUSHI's own messages from a history item, its content parsed like a received one, but for its
 * cards (controls, approval, progress, details…): those stay `other` with empty text, as the core knows
 * what it sent and never reads its own cards back as text. Undefined when deleted or missing its IDs.
 */
export function ownMessageOf(item: HistoryItem): OwnMessage | undefined {
  if (item.deleted || !item.message_id || !item.chat_id) return undefined;
  // An image FUSHI sent (safeguards §2.8) reads back as `[image]`, with no reference: its key, the one an
  // upload returned, never reaches a session.
  const body: Body =
    item.msg_type === "interactive"
      ? { text: "", contentType: "other", attachments: [] }
      : item.msg_type === "image"
        ? { text: "", contentType: "image", attachments: [] }
        : parseContent(item.msg_type ?? "", item.body?.content ?? "", item.message_id);
  const own: OwnMessage = {
    messageId: toInternal(item.message_id),
    chatId: toInternal(item.chat_id),
    text: normaliseSpace(body.text),
    contentType: body.contentType,
    attachments: body.attachments,
  };
  const sentAt = larkTime(item.create_time);
  if (sentAt) own.sentAt = sentAt;
  if (item.parent_id) own.parentId = toInternal(item.parent_id);
  if (item.root_id) own.rootId = toInternal(item.root_id);
  return own;
}

/** The open_ids of people in a history item whose union_id isn't known yet (sender and mentions). */
export function unknownPeople(item: HistoryItem, ctx: HistoryContext): string[] {
  const out: string[] = [];
  const s = item.sender;
  if (s?.sender_type === "user" && s.id_type === "open_id" && !ctx.unionOf(s.id)) out.push(s.id);
  for (const x of item.mentions ?? []) {
    if (x.id === ctx.appId || x.id === ctx.botOpenId) continue;
    if (x.id_type === "open_id" && !ctx.unionOf(x.id)) out.push(x.id);
  }
  return out;
}

function normaliseSpace(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface Body {
  text: string;
  contentType: MessageEvent["contentType"];
  attachments: Attachment[];
  sticker?: { ref: string };
  sharedChat?: { chatId: string; name?: string };
}

/** What parsing a message's content may use besides the content itself. */
interface ParseOptions {
  /** The message's mention keys: a card's `at` naming one stays the key, mapped like a text mention. */
  mentionKeys?: ReadonlySet<string>;
  botOpenId?: string | undefined;
  chatName?: ((chatId: string) => string | undefined) | undefined;
  personName?: ((openId: string) => string | undefined) | undefined;
}

const lookups = (ctx: Pick<NormaliseContext, "chatName" | "personName">) => ({
  ...(ctx.chatName ? { chatName: ctx.chatName } : {}),
  ...(ctx.personName ? { personName: ctx.personName } : {}),
});

/** A name inside a placeholder: one line, no brackets or mention markup, at most 60 characters. */
function placeholderName(name: string): string {
  const t = stripMentions(name)
    .replace(/[\s[\]<>]+/g, " ")
    .trim();
  return t.length > 60 ? `${t.slice(0, 59)}…` : t;
}

/** A system message (`{template: "{from_user} invited {to_chatters}", from_user: [...], …}`) as text. */
function systemText(c: Record<string, unknown>): string {
  const template = str(c.template);
  if (!template) return "";
  const filled = template.replace(/\{([a-z_]{1,32})\}/g, (_m, k: string) => {
    const v = c[k];
    const list = Array.isArray(v) ? v : [v];
    return list
      .filter((x): x is string => typeof x === "string")
      .map(placeholderName)
      .join(", ");
  });
  return stripMentions(filled).slice(0, 500);
}

function parseJson(content: string): Record<string, unknown> {
  try {
    const v = JSON.parse(content) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

function parseContent(type: string, content: string, messageId: string, o: ParseOptions = {}): Body {
  const c = parseJson(content);
  const ref = (key: string | undefined) => (key ? toInternal(`${messageId}/${key}`) : undefined);
  switch (type) {
    case "text":
      return { text: str(c.text) ?? "", contentType: "text", attachments: [] };
    case "post":
      return parsePost(c, messageId);
    case "image": {
      const r = ref(str(c.image_key));
      return { text: "", contentType: "image", attachments: r ? [{ kind: "image", ref: r }] : [] };
    }
    case "file":
    case "audio":
    case "media": {
      const r = ref(str(c.file_key));
      const kind = type === "file" ? "file" : type === "audio" ? "audio" : "video";
      const name = str(c.file_name);
      const attachments: Attachment[] = r ? [{ kind, ref: r, ...(name ? { name } : {}) }] : [];
      return { text: "", contentType: kind, attachments };
    }
    case "sticker": {
      const key = str(c.file_key);
      return {
        text: "",
        contentType: "sticker",
        attachments: [],
        ...(key ? { sticker: { ref: toInternal(key) } } : {}),
      };
    }
    case "merge_forward":
      // The bundle's own body is a fixed label; the adapter reads its messages (`forwardedOf`).
      return { text: "", contentType: "forward", attachments: [] };
    case "interactive": {
      // Images by the message's key, like a post's (a forwarded card's through the bundle in the chat).
      const card = cardText(c, {
        ...(o.mentionKeys ? { mentionKeys: o.mentionKeys } : {}),
        botOpenId: o.botOpenId,
      });
      const attachments: Attachment[] = card.imageKeys.map((k) => ({
        kind: "image",
        ref: toInternal(`${messageId}/${k}`),
      }));
      return { text: card.text, contentType: "card", attachments };
    }
    case "share_chat": {
      const chat = str(c.chat_id);
      if (!chat) return { text: "[shared group]", contentType: "shared_chat", attachments: [] };
      const chatId = toInternal(chat);
      const known = o.chatName?.(chat);
      const name = known ? placeholderName(known) : "";
      return {
        text: `[shared group: ${name || chatId}]`,
        contentType: "shared_chat",
        attachments: [],
        sharedChat: { chatId, ...(name ? { name } : {}) },
      };
    }
    case "share_user": {
      const open = str(c.user_id);
      const known = open ? o.personName?.(open) : undefined;
      const name = known ? placeholderName(known) : "";
      return {
        text: name ? `[shared contact: ${name}]` : "[shared contact]",
        contentType: "other",
        attachments: [],
      };
    }
    case "system":
      return { text: systemText(c), contentType: "other", attachments: [] };
    case "location":
    case "video_chat":
    case "share_calendar_event":
    case "calendar":
    case "general_calendar":
    case "todo":
    case "vote": {
      const label = LABELS[type] as string;
      const summary = isRecord(c.summary) ? str(c.summary.title) : str(c.summary);
      const what = str(c.name) ?? str(c.topic) ?? summary;
      return {
        text: what ? `[${label}: ${placeholderName(what)}]` : `[${label}]`,
        contentType: "other",
        attachments: [],
      };
    }
    default:
      return { text: "", contentType: "other", attachments: [] };
  }
}

const LABELS: Record<string, string> = {
  location: "location",
  video_chat: "video call",
  share_calendar_event: "calendar event",
  calendar: "calendar event",
  general_calendar: "calendar event",
  todo: "task",
  vote: "vote",
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The attachments a history item (`im.v1.message.get`) carries, parsed like a received message's. */
export function itemAttachments(item: HistoryItem): Attachment[] {
  if (!item.message_id) return [];
  return parseContent(item.msg_type ?? "", item.body?.content ?? "", item.message_id).attachments;
}

/** A forwarded bundle (`merge_forward`), whose messages are read with `im.v1.message.get`. */
export const isForwardItem = (item: { msg_type?: string | undefined }) => item.msg_type === "merge_forward";

/**
 * One message inside a forwarded bundle, as the transcript shows it: its content parsed like a received
 * message's, mention keys as `@name` and FUSHI's own mention removed (like `normaliseMessage`), `from` as
 * the adapter names the sender. A nested bundle comes back with no `items`: the caller reads those.
 * Attachments are referenced through `bundleId`, the top-level bundle (the message in the chat), at any
 * nesting depth: Lark serves a forwarded image only by that message's ID (a forwarded message's own ID
 * answers code 234003 "File not in msg."). Verified live for depth 1; deeper is assumed the same, as the
 * top-level bundle is the only one of them in the chat.
 */
export function forwardedOf(
  item: HistoryItem,
  from: string,
  ctx: { appId: string; botOpenId: string | undefined } & Pick<NormaliseContext, "chatName" | "personName">,
  bundleId: string,
): ForwardedItem {
  // A card's mention of FUSHI names its open_id or, in the message list's shape, a key mapped below.
  const body = parseContent(item.msg_type ?? "", item.body?.content ?? "", bundleId, {
    mentionKeys: new Set((item.mentions ?? []).map((m) => m.key)),
    botOpenId: ctx.botOpenId,
    ...lookups(ctx),
  });
  let text = body.text;
  for (const m of [...(item.mentions ?? [])].sort((a, b) => b.key.length - a.key.length)) {
    const isBot = m.id === ctx.appId || (ctx.botOpenId !== undefined && m.id === ctx.botOpenId);
    text = text.split(m.key).join(isBot ? "" : `@${m.name}`);
  }
  const out: ForwardedItem = {
    from,
    text: normaliseSpace(text),
    contentType: body.contentType,
    attachments: body.attachments,
  };
  const sentAt = larkTime(item.create_time);
  if (sentAt) out.sentAt = sentAt;
  return out;
}

/** A rich-text post: `{title, content: [[element…]…]}`, sometimes wrapped in a locale key. */
function parsePost(c: Record<string, unknown>, messageId: string): Body {
  let post = c;
  if (!Array.isArray(post.content)) {
    const inner = Object.values(c).find(
      (v) => v && typeof v === "object" && Array.isArray((v as Record<string, unknown>).content),
    );
    if (inner) post = inner as Record<string, unknown>;
  }
  const lines: string[] = [];
  const attachments: Attachment[] = [];
  const title = str(post.title);
  if (title) lines.push(title);
  for (const paragraph of Array.isArray(post.content) ? post.content : []) {
    if (!Array.isArray(paragraph)) continue;
    let line = "";
    for (const el of paragraph as Array<Record<string, unknown>>) {
      switch (el.tag) {
        case "text":
        case "md":
          line += str(el.text) ?? "";
          break;
        case "a": {
          const t = str(el.text) ?? "";
          const href = str(el.href);
          line += href && href !== t ? `${t} (${href})` : t;
          break;
        }
        case "at": {
          // In received posts `user_id` is the mention key (`@_user_1`), replaced like a text mention.
          const key = str(el.user_id);
          line += key?.startsWith("@_") ? key : `@${str(el.user_name) ?? ""}`;
          break;
        }
        case "emotion":
          line += `:${str(el.emoji_type) ?? ""}:`;
          break;
        case "code_block":
          line += `\n\`\`\`\n${str(el.text) ?? ""}\n\`\`\`\n`;
          break;
        case "hr":
          line += "\n---\n";
          break;
        case "img":
        case "media": {
          const key = str(el.image_key) ?? str(el.file_key);
          if (key)
            attachments.push({
              kind: el.tag === "img" ? "image" : "video",
              ref: toInternal(`${messageId}/${key}`),
            });
          break;
        }
      }
    }
    lines.push(line);
  }
  return { text: lines.join("\n"), contentType: "post", attachments };
}

export function normaliseBotAdded(
  raw: RawBotAdded,
  ctx: Pick<NormaliseContext, "now">,
): BotAddedEvent | undefined {
  if (!raw.chat_id) return undefined;
  const e: BotAddedEvent = {
    type: "bot_added",
    dedupId: dedupId(raw.event_id, `bot_added/${raw.chat_id}/${raw.create_time ?? ""}`),
    receivedAt: ctx.now().toISOString(),
    chatId: toInternal(raw.chat_id),
    tenantId: toInternalOpt(raw.operator_tenant_key ?? raw.tenant_key) ?? UNKNOWN_TENANT,
    chatIsExternal: raw.external === true,
  };
  const by = toInternalOpt(raw.operator_id?.union_id);
  if (by) e.addedBy = by;
  return e;
}

export function normaliseBotRemoved(
  raw: RawBotRemoved,
  ctx: Pick<NormaliseContext, "now">,
): BotRemovedEvent | undefined {
  if (!raw.chat_id) return undefined;
  const e: BotRemovedEvent = {
    type: "bot_removed",
    dedupId: dedupId(raw.event_id, `bot_removed/${raw.chat_id}/${raw.create_time ?? ""}`),
    receivedAt: ctx.now().toISOString(),
    chatId: toInternal(raw.chat_id),
  };
  const by = toInternalOpt(raw.operator_id?.union_id);
  if (by) e.removedBy = by;
  return e;
}

export function normaliseUsersAdded(
  raw: RawUsersAdded,
  ctx: Pick<NormaliseContext, "now">,
): MembersAddedEvent | undefined {
  if (!raw.chat_id) return undefined;
  const members: MembersAddedEvent["members"] = [];
  for (const u of raw.users ?? []) {
    const id = u.user_id?.union_id;
    if (!id) continue;
    members.push({ id: toInternal(id), tenantId: toInternalOpt(u.tenant_key) ?? UNKNOWN_TENANT });
  }
  return {
    type: "members_added",
    dedupId: dedupId(raw.event_id, `users_added/${raw.chat_id}/${raw.create_time ?? ""}`),
    receivedAt: ctx.now().toISOString(),
    chatId: toInternal(raw.chat_id),
    members,
  };
}

export function normaliseBotMenu(
  raw: RawBotMenu,
  ctx: Pick<NormaliseContext, "now">,
): BotMenuEvent | undefined {
  const actor = raw.operator?.operator_id?.union_id;
  if (!actor || !raw.event_key) return undefined;
  return {
    type: "bot_menu",
    dedupId: dedupId(raw.event_id, `menu/${actor}/${raw.timestamp ?? raw.create_time ?? ""}`),
    receivedAt: ctx.now().toISOString(),
    actorId: toInternal(actor),
    tenantId: toInternalOpt(raw.tenant_key) ?? UNKNOWN_TENANT,
    key: raw.event_key,
  };
}

const PURPOSES: readonly CardPurpose[] = [
  "approval",
  "stop",
  "setup",
  "check",
  "controls",
  "host",
  "sticker",
  "topic",
  "coding",
  "skills",
  "metrics",
  "evals",
  "repos",
  "upgrade",
  "grant",
  "knowledge",
  "research",
  "leftovers",
  "trust",
];
const FIELD = /^[a-z_]{1,32}$/;
/** One form text field is cut to this. */
export const FORM_TEXT_MAX = 1_000;
/** One multi-select keeps at most this many picks. */
export const FORM_LIST_MAX = 50;
const OPEN_ID = /^ou_[A-Za-z0-9_-]{1,64}$/;
const CHAT_ID = /^oc_[A-Za-z0-9_-]{1,64}$/;

/**
 * A submitted card form's fields: text fields by name (cut), person pickers (fields named `person…`) by
 * the open_id picked, multi person pickers (`people…`) by the open_ids picked, for the adapter to map to
 * internal IDs, and multi-selects of groups (`groups…`) by the chat IDs picked. Undefined without a form.
 */
export function cardFormInput(raw: RawCardAction):
  | {
      text: Record<string, string>;
      picks: Record<string, string>;
      multiPicks: Record<string, string[]>;
      chats: Record<string, string[]>;
    }
  | undefined {
  const fv = raw.action?.form_value;
  if (!fv || typeof fv !== "object") return undefined;
  const text: Record<string, string> = {};
  const picks: Record<string, string> = {};
  const multiPicks: Record<string, string[]> = {};
  const chats: Record<string, string[]> = {};
  const list = (v: unknown, shape: RegExp) =>
    (Array.isArray(v) ? v : [v])
      .filter((x): x is string => typeof x === "string" && shape.test(x))
      .slice(0, FORM_LIST_MAX);
  for (const [k, v] of Object.entries(fv)) {
    if (!FIELD.test(k)) continue;
    if (k.startsWith("people")) {
      multiPicks[k] = list(v, OPEN_ID);
      continue;
    }
    if (k.startsWith("groups")) {
      chats[k] = list(v, CHAT_ID);
      continue;
    }
    const value = Array.isArray(v) ? v[0] : v;
    if (typeof value !== "string") continue;
    if (k.startsWith("person")) {
      if (OPEN_ID.test(value)) picks[k] = value;
    } else text[k] = value.slice(0, FORM_TEXT_MAX);
  }
  return { text, picks, multiPicks, chats };
}
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const CHOICE = /^[a-z_]{1,32}$/;

/** The value fushid put on its card buttons (./cards.ts); anything else is not a FUSHI button. */
export function parseCardValue(value: unknown): CardActionValue | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (v.fushi !== "1") return undefined;
  const { p, r, h, n, c } = v;
  if (typeof p !== "string" || !PURPOSES.includes(p as CardPurpose)) return undefined;
  if (typeof r !== "string" || r === "" || r.length > 256) return undefined;
  if (typeof h !== "string" || !HEX64.test(h)) return undefined;
  if (typeof n !== "string" || !HEX32.test(n)) return undefined;
  if (typeof c !== "string" || !CHOICE.test(c)) return undefined;
  return { purpose: p as CardPurpose, refId: r, hash: h, nonce: n, choice: c };
}

export function normaliseCardAction(
  raw: RawCardAction,
  ctx: Pick<NormaliseContext, "now">,
): CardActionEvent | undefined {
  const chat = raw.context?.open_chat_id ?? raw.open_chat_id;
  const message = raw.context?.open_message_id ?? raw.open_message_id;
  const actor = raw.operator?.union_id;
  const value = parseCardValue(raw.action?.value);
  if (!chat || !message || !actor || !value) return undefined;
  return {
    type: "card_action",
    dedupId: dedupId(raw.event_id, `card/${message}/${actor}/${value.nonce}/${value.choice}`),
    receivedAt: ctx.now().toISOString(),
    chatId: toInternal(chat),
    messageId: toInternal(message),
    actorId: toInternal(actor),
    tenantId: toInternalOpt(raw.operator?.tenant_key ?? raw.tenant_key) ?? UNKNOWN_TENANT,
    value,
  };
}
