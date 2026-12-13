// The `chat_history` tool's reads (T7): earlier messages of one chat, the session's own, through the
// adapter's history read (the capability the start read uses). Only that chat: an anchor message must be
// in it, and the read never names another. Each entry is labelled (the owner, FUSHI, an alert source, a
// person; never a raw person ID), its text cut, media as placeholders. A `post_only` chat is never read.
// The owner's `/fushi` commands and fushid's answers to them are left out (T18), and so is everything from
// before the chat's last `/fushi new` (its floor, owner decision 2026-12-11): a read never reaches past it,
// but for a session under the owner's `sessions.ownerDm.whenMarked: keep` (owner decision 2026-12-13).
// The session manager adds the per-turn cap, the outside-content mark and the audit record.
import type { Acl } from "../config/schema.ts";
import { beforeFloor, chatFloor, chatMessage, type Db, isCommandMessage } from "../registry/index.ts";
import { cut, framedLines, PersonLabels, shortTime } from "../sessions/prompt.ts";
import { contentText } from "./content.ts";
import type { ChatAdapter, ChatKind, MessageEvent, OwnMessage, ReadBack } from "./contract.ts";
import { FORWARD_CAPS, FORWARD_SLACK_CHARS } from "./forward.ts";
import { isRunningQuestion, OWNER_COMMAND } from "./intake.ts";

/** At most this many messages per call. */
export const CHAT_LOG_LIMIT = 50;
/** Each message's text is cut to this; forwarded history (a transcript of many messages) to the second. */
export const CHAT_LOG_TEXT_CHARS = 500;
export const CHAT_LOG_FORWARD_CHARS = FORWARD_CAPS.chars + FORWARD_SLACK_CHARS * FORWARD_CAPS.depth;
/** How far back a read goes from its anchor (or now). */
export const CHAT_LOG_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * A read around an anchor asks for this many more messages than it keeps: the owner's commands and
 * fushid's answers to them are left out after the read (`#entries`), and the rest still fill the page.
 */
const CHAT_LOG_SLACK = 5;

export interface ChatLogQuery {
  /** Messages sent before this one (its message ID, as a turn or an earlier read shows it). */
  before?: string;
  /** Messages around this one: about half before it, the message itself, the rest after it. */
  around?: string;
  /** How many: 1 to 50 (20 by default); without `before` or `around`, the chat's last ones. */
  limit?: number;
}

export interface ChatLogEntry {
  messageId: string;
  from: "owner" | "fushi" | "person" | "alert";
  /** The sender's internal ID: labels and the outside mark only, never shown. */
  sender?: string;
  /** ISO 8601. */
  sentAt?: string;
  text: string;
  /** Its content type when it isn't plain text or a post (with an attachment: `media`); marks only. */
  contentType?: string;
}

export type ChatLogResult =
  | {
      ok: true;
      /** Oldest first. */
      entries: ChatLogEntry[];
      /** More messages were sent before the first one returned (within the look-back). */
      more: boolean;
    }
  | { ok: false; reason: string };

export interface ChatLogOptions {
  db: Db;
  acl: () => Acl;
  adapter: () => ChatAdapter | undefined;
  now?: () => Date;
  lookBackMs?: number;
}

export class ChatLog {
  readonly #o: ChatLogOptions;
  constructor(o: ChatLogOptions) {
    this.#o = o;
  }

  /** The chat's ACL mode, if it is an allowlisted group. */
  mode(chatId: string): "active" | "mention" | "post_only" | undefined {
    return this.#o.acl().chats.find((c) => c.id === chatId)?.mode;
  }

  /**
   * `o.pastFloor` is fushid's, never the model's: the reading session is under the owner's
   * `sessions.ownerDm.whenMarked: keep` (owner decision 2026-12-13), where a mark only records, so the chat's
   * last `/fushi new` doesn't limit the read. What it reads still marks as anywhere else.
   */
  async read(
    chatId: string,
    chatKind: ChatKind,
    q: ChatLogQuery,
    o: { pastFloor?: boolean } = {},
  ): Promise<ChatLogResult> {
    if (this.mode(chatId) === "post_only")
      return { ok: false, reason: "this chat is post_only: its history is never read" };
    const adapter = this.#o.adapter();
    if (!adapter) return { ok: false, reason: "the chat platform is not connected" };
    if (!adapter.capabilities.historyRead)
      return { ok: false, reason: "the chat platform can't read history" };
    if (q.before !== undefined && q.around !== undefined)
      return { ok: false, reason: "give `before` or `around`, not both" };
    const limit = Math.max(1, Math.min(CHAT_LOG_LIMIT, Math.floor(q.limit ?? 20)));
    const now = (this.#o.now ?? (() => new Date()))();
    const back = this.#o.lookBackMs ?? CHAT_LOG_LOOKBACK_MS;
    const anchorId = q.before ?? q.around;
    // The chat's last `/fushi new`: no read reaches back past it, unless the session keeps its history.
    const floor = o.pastFloor === true ? undefined : chatFloor(this.#o.db, chatId)?.at;
    const from = (t: number) => new Date(floor === undefined ? t : Math.max(t, floor.getTime()));
    try {
      if (anchorId === undefined) {
        const r = await adapter.readHistory(chatId, {
          chatKind,
          since: from(now.getTime() - back),
          until: now,
          limit,
          includeOwn: true,
        });
        return { ok: true, entries: this.#entries(chatId, r.messages, r.own ?? [], floor), more: r.more };
      }
      const anchor = await this.#anchor(adapter, chatId, chatKind, anchorId);
      if (anchor === undefined) return { ok: false, reason: `no message ${anchorId} in this chat` };
      if (beforeFloor(floor, anchor.at))
        return {
          ok: false,
          reason: `${anchorId} is from before the owner's last /fushi new here: nothing from before it is read back`,
        };
      const at = anchor.at;
      const t = at.getTime();
      const beforeN = q.around === undefined ? limit : Math.floor((limit - 1) / 2);
      // The adapter's read is exact to the millisecond (the contract): what was sent before the anchor's
      // millisecond, then what was sent from it on.
      const prior =
        beforeN === 0
          ? { messages: [], own: [], more: false }
          : await adapter.readHistory(chatId, {
              chatKind,
              since: from(t - back),
              until: new Date(t - 1),
              limit: beforeN + CHAT_LOG_SLACK,
              includeOwn: true,
            });
      const earlier = this.#entries(chatId, prior.messages, prior.own ?? [], floor).filter(
        (e) => e.messageId !== anchorId,
      );
      const before = beforeN === 0 ? [] : earlier.slice(-beforeN);
      const more = prior.more || earlier.length > before.length;
      if (q.around === undefined) return { ok: true, entries: before, more };
      const afterN = limit - before.length;
      const next = await adapter.readHistory(chatId, {
        chatKind,
        since: at,
        until: now,
        limit: afterN + CHAT_LOG_SLACK,
        order: "oldest",
        includeOwn: true,
      });
      const read = this.#entries(chatId, next.messages, next.own ?? [], floor);
      // The anchor itself always leads the rest, read by ID when the window missed it (a time the registry
      // took after the send returned can be later than the platform's).
      let self = read.find((e) => e.messageId === anchorId);
      if (self === undefined) {
        const got = anchor.read ?? (await adapter.readMessage(chatId, anchorId, { chatKind }));
        if (got && got.message.chatId === chatId)
          self =
            got.kind === "other"
              ? this.#entries(chatId, [got.message], [], floor)[0]
              : this.#entries(chatId, [], [got.message], floor)[0];
      }
      const rest = read.filter(
        (e) => e.messageId !== anchorId && !before.some((b) => b.messageId === e.messageId),
      );
      const after = [...(self ? [self] : []), ...rest].slice(0, afterN);
      return { ok: true, entries: [...before, ...after], more };
    } catch (err) {
      return { ok: false, reason: `the history read failed: ${(err as Error).message.slice(0, 200)}` };
    }
  }

  /**
   * When the anchor was sent (same chat only): the platform's time for one of FUSHI's own (the registry
   * took its time after the send returned, later than the platform's), else the registry's record, else
   * the platform's. `read`: the anchor as the platform gave it back, where it was read.
   */
  async #anchor(
    adapter: ChatAdapter,
    chatId: string,
    chatKind: ChatKind,
    messageId: string,
  ): Promise<{ at: Date; read?: ReadBack } | undefined> {
    const row = chatMessage(this.#o.db, chatId, messageId);
    if (row && !row.fromFushi) return { at: new Date(row.sentAt) };
    // FUSHI's own: a failed read back falls back to the registry's time (a read for any other anchor throws).
    const got = row
      ? await adapter.readMessage(chatId, messageId, { chatKind }).catch(() => undefined)
      : await adapter.readMessage(chatId, messageId, { chatKind });
    if (got && got.message.chatId === chatId && got.message.sentAt)
      return { at: new Date(got.message.sentAt), read: got };
    return row ? { at: new Date(row.sentAt) } : undefined;
  }

  /**
   * People's and FUSHI's messages as entries, oldest first, this chat's only, each once, none from before
   * the chat's floor (one with no time counts as from before it).
   */
  #entries(
    chatId: string,
    people: readonly MessageEvent[],
    own: readonly OwnMessage[],
    floor: Date | undefined,
  ): ChatLogEntry[] {
    const acl = this.#o.acl();
    const alert = (sender: string) =>
      acl.alertSources.some((a) => a.id === sender && (a.chats === "all" || a.chats.includes(chatId)));
    const out: ChatLogEntry[] = [];
    const seen = new Set<string>();
    // The owner's commands and fushid's answers to them never reach a session (T18).
    const command = (id: string) => isCommandMessage(this.#o.db, chatId, id);
    for (const m of people) {
      if (m.chatId !== chatId || seen.has(m.messageId) || beforeFloor(floor, m.sentAt)) continue;
      seen.add(m.messageId);
      const owner = m.senderId === acl.owner.id && m.tenantId === acl.owner.tenantId;
      if (
        command(m.messageId) ||
        (owner && (OWNER_COMMAND.test(m.text.trim()) || (m.chatKind === "dm" && isRunningQuestion(m.text))))
      )
        continue;
      const kind =
        m.attachments.length > 0 && (m.contentType === "text" || m.contentType === "post")
          ? "media"
          : m.contentType;
      out.push({
        messageId: m.messageId,
        from: owner ? "owner" : alert(m.senderId) ? "alert" : "person",
        sender: m.senderId,
        ...(kind !== "text" && kind !== "post" ? { contentType: kind } : {}),
        ...(m.sentAt ? { sentAt: m.sentAt } : {}),
        text: cut(contentText(m), m.contentType === "forward" ? CHAT_LOG_FORWARD_CHARS : CHAT_LOG_TEXT_CHARS),
      });
    }
    for (const m of own) {
      if (m.chatId !== chatId || seen.has(m.messageId) || beforeFloor(floor, m.sentAt)) continue;
      seen.add(m.messageId);
      if (command(m.messageId)) continue;
      out.push({
        messageId: m.messageId,
        from: "fushi",
        ...(m.sentAt ? { sentAt: m.sentAt } : {}),
        text: cut(contentText(m), m.contentType === "forward" ? CHAT_LOG_FORWARD_CHARS : CHAT_LOG_TEXT_CHARS),
      });
    }
    return out.sort((a, b) => time(a) - time(b));
  }
}

function time(e: ChatLogEntry): number {
  const t = e.sentAt ? Date.parse(e.sentAt) : Number.NaN;
  return Number.isFinite(t) ? t : 0;
}

/**
 * What `chat_history` returns to the session: one line per message, oldest first, with its ID (for the
 * next read), its time and who sent it (their name where the directory gives it, else `person A`), never a
 * raw person ID. Anyone's but the owner's and FUSHI's text is inside a block marked as data.
 */
export function historyText(
  entries: readonly ChatLogEntry[],
  more: boolean,
  names?: ReadonlyMap<string, string>,
  /** Which entries marked the session (a FUSHI line no clean session wrote, the owner's untyped content). */
  marked: readonly boolean[] = [],
): string {
  if (entries.length === 0) return "no messages in that part of this chat";
  const labels = new PersonLabels(undefined, names);
  const lines = entries.map(
    (e) =>
      `[${e.messageId} · ${shortTime(e.sentAt)} · ${labels.of(e.from, e.sender)}] ${e.text.replace(/\n+/g, " ")}`,
  );
  const first = entries[0] as ChatLogEntry;
  const head = `${entries.length} message${entries.length === 1 ? "" : "s"} of this chat, oldest first${more ? ` (earlier ones exist: before=${first.messageId})` : ""}:`;
  // Others' and alerts' lines, and any that marked the session (FUSHI's own included), as data; the
  // owner's own typed lines as they are.
  const outside = entries.map((e, i) => e.from === "person" || e.from === "alert" || marked[i] === true);
  return `${head}\n${framedLines(lines, outside, "chat history", (l) => l).join("\n")}`;
}
