// Per-chat cursors (T5): the last message fushid handled in each chat it serves, by the platform's send
// time. The history read at start (src/core/adapter/backfill.ts) begins at a chat's cursor, capped by the
// look-back; live messages and backfilled ones both move it, and it never moves back. Only the owner's
// DM gets a `dm` cursor (the intake records one for no other DM). Where the platform sends to a person by
// ID, the first message fushid sends the owner that way (the controls card at the first start) records the
// DM, with that message as its cursor; elsewhere the owner's first message there does. Either way the next
// start reads it too, and the controls card and the owner's notices go there.
import type { Db } from "./db.ts";

type ChatKind = "dm" | "group";

export interface ChatCursor {
  chatId: string;
  chatKind: ChatKind;
  lastMessageId: string;
  /** ISO 8601: the platform's send time of the last handled message. */
  lastMessageAt: string;
  updatedAt: string;
}

interface Row {
  chat_id: string;
  chat_kind: ChatKind;
  last_message_id: string;
  last_message_at: string;
  updated_at: string;
}

const fromRow = (r: Row): ChatCursor => ({
  chatId: r.chat_id,
  chatKind: r.chat_kind,
  lastMessageId: r.last_message_id,
  lastMessageAt: r.last_message_at,
  updatedAt: r.updated_at,
});

/** Moves a chat's cursor to this message if it is newer than the one recorded; true when it moved. */
export function advanceChatCursor(
  db: Db,
  c: { chatId: string; chatKind: ChatKind; messageId: string; at: Date },
  now: Date = new Date(),
): boolean {
  const r = db
    .prepare(
      `INSERT INTO chat_cursors (chat_id, chat_kind, last_message_id, last_message_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (chat_id) DO UPDATE SET last_message_id = excluded.last_message_id,
         last_message_at = excluded.last_message_at, updated_at = excluded.updated_at
       WHERE excluded.last_message_at > chat_cursors.last_message_at`,
    )
    .run(c.chatId, c.chatKind, c.messageId, c.at.toISOString(), now.toISOString());
  return Number(r.changes) === 1;
}

export function chatCursor(db: Db, chatId: string): ChatCursor | undefined {
  const r = db.prepare("SELECT * FROM chat_cursors WHERE chat_id = ?").get(chatId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/**
 * Records the owner's DM chat from a message fushid sent the owner by ID (`messageId`, sent at `at`), unless
 * the chat already has a cursor; true when it was recorded. The next start's history read begins there.
 */
export function recordOwnerDmChat(db: Db, c: { chatId: string; messageId: string; at: Date }): boolean {
  const at = c.at.toISOString();
  const r = db
    .prepare(
      `INSERT INTO chat_cursors (chat_id, chat_kind, last_message_id, last_message_at, updated_at)
       VALUES (?, 'dm', ?, ?, ?) ON CONFLICT (chat_id) DO NOTHING`,
    )
    .run(c.chatId, c.messageId, at, at);
  return Number(r.changes) === 1;
}

/** The owner's DM chat, once recorded (by a send to the owner or the owner's message): the newest `dm` cursor. */
export function ownerDmChat(db: Db): string | undefined {
  const r = db
    .prepare("SELECT chat_id FROM chat_cursors WHERE chat_kind = 'dm' ORDER BY updated_at DESC LIMIT 1")
    .get() as { chat_id: string } | undefined;
  return r?.chat_id;
}

export function listChatCursors(db: Db): ChatCursor[] {
  return (db.prepare("SELECT * FROM chat_cursors ORDER BY chat_id").all() as unknown as Row[]).map(fromRow);
}

/**
 * The alert poll's cursor in one group (registry migration 11): the send time of the newest message the
 * poll read there (src/core/adapter/alertpoll.ts), or when polling it began. Apart from the chat cursor,
 * which people's live messages move past bot messages the poll hasn't read yet.
 */
export interface AlertPollCursor {
  chatId: string;
  lastMessageId: string | undefined;
  /** ISO 8601. */
  lastMessageAt: string;
}

export function alertPollCursors(db: Db): AlertPollCursor[] {
  return (
    db.prepare("SELECT * FROM alert_poll_cursors ORDER BY chat_id").all() as unknown as Array<{
      chat_id: string;
      last_message_id: string | null;
      last_message_at: string;
    }>
  ).map((r) => ({
    chatId: r.chat_id,
    lastMessageId: r.last_message_id ?? undefined,
    lastMessageAt: r.last_message_at,
  }));
}

/** Starts polling a group from `at` (its cursor), unless it has one already; true when it was made. */
export function startAlertPoll(db: Db, chatId: string, at: Date): boolean {
  const iso = at.toISOString();
  const r = db
    .prepare(
      `INSERT INTO alert_poll_cursors (chat_id, last_message_id, last_message_at, updated_at)
       VALUES (?, NULL, ?, ?) ON CONFLICT (chat_id) DO NOTHING`,
    )
    .run(chatId, iso, iso);
  return Number(r.changes) === 1;
}

/** Moves a group's poll cursor to this message if it is newer; true when it moved. Never moves back. */
export function advanceAlertPoll(
  db: Db,
  c: { chatId: string; messageId: string; at: Date },
  now: Date = new Date(),
): boolean {
  const r = db
    .prepare(
      `UPDATE alert_poll_cursors SET last_message_id = ?, last_message_at = ?, updated_at = ?
       WHERE chat_id = ? AND last_message_at < ?`,
    )
    .run(c.messageId, c.at.toISOString(), now.toISOString(), c.chatId, c.at.toISOString());
  return Number(r.changes) === 1;
}

/** The group is no longer polled: a later start begins at that time again, never replaying the gap. */
export function stopAlertPoll(db: Db, chatId: string): void {
  db.prepare("DELETE FROM alert_poll_cursors WHERE chat_id = ?").run(chatId);
}
