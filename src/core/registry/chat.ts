// The chat adapter's registry rows (T5): inbound event dedup, FUSHI's own sent messages, the sticker library
// and the one-time tokens behind card buttons. Internal IDs only.
import type { Db } from "./db.ts";

/** Dedup IDs are kept this long; a platform redelivers within minutes, not days. */
export const EVENT_DEDUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Records an inbound event's dedup ID; false when it was seen before (a redelivery). */
export function markEventSeen(db: Db, dedupId: string, at: Date = new Date()): boolean {
  const r = db
    .prepare("INSERT OR IGNORE INTO event_dedup (dedup_id, received_at) VALUES (?, ?)")
    .run(dedupId, at.toISOString());
  return Number(r.changes) === 1;
}

export function pruneEventDedup(db: Db, now: Date = new Date()): number {
  const before = new Date(now.getTime() - EVENT_DEDUP_RETENTION_MS).toISOString();
  return Number(db.prepare("DELETE FROM event_dedup WHERE received_at < ?").run(before).changes);
}

export type OwnMessageForm =
  | "text"
  | "status"
  | "details"
  | "approval"
  | "setup"
  | "check"
  | "controls"
  | "sticker"
  | "sticker_card";

export function recordOwnMessage(
  db: Db,
  m: { messageId: string; chatId: string; form: OwnMessageForm; at: Date },
): void {
  db.prepare(
    "INSERT OR IGNORE INTO own_messages (message_id, chat_id, form, sent_at) VALUES (?, ?, ?, ?)",
  ).run(m.messageId, m.chatId, m.form, m.at.toISOString());
}

export function ownMessage(db: Db, messageId: string): { chatId: string; form: OwnMessageForm } | undefined {
  const row = db.prepare("SELECT chat_id, form FROM own_messages WHERE message_id = ?").get(messageId) as
    | { chat_id: string; form: OwnMessageForm }
    | undefined;
  return row ? { chatId: row.chat_id, form: row.form } : undefined;
}

export interface Sticker {
  stickerId: string;
  label: string;
  source: "seen" | "owner";
  firstSeenAt: string;
  lastSeenAt: string;
  timesSeen: number;
}

/**
 * Records a sticker someone sent in a chat FUSHI serves, with where and when; a repeat of the same message
 * is ignored. Returns whether this was a new sighting.
 */
export function recordStickerSighting(
  db: Db,
  s: { stickerId: string; label?: string; chatId: string; messageId: string; sender: string; at: Date },
): boolean {
  const at = s.at.toISOString();
  db.exec("SAVEPOINT sticker_sighting");
  try {
    db.prepare(
      `INSERT INTO stickers (sticker_id, label, source, first_seen_at, last_seen_at, times_seen)
       VALUES (?, ?, 'seen', ?, ?, 0) ON CONFLICT (sticker_id) DO NOTHING`,
    ).run(s.stickerId, s.label ?? "", at, at);
    const r = db
      .prepare(
        `INSERT OR IGNORE INTO sticker_sightings (sticker_id, chat_id, message_id, sender, seen_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(s.stickerId, s.chatId, s.messageId, s.sender, at);
    const fresh = Number(r.changes) === 1;
    if (fresh) {
      db.prepare(
        `UPDATE stickers SET times_seen = times_seen + 1, last_seen_at = max(last_seen_at, ?) WHERE sticker_id = ?`,
      ).run(at, s.stickerId);
    }
    db.exec("RELEASE sticker_sighting");
    return fresh;
  } catch (err) {
    db.exec("ROLLBACK TO sticker_sighting");
    db.exec("RELEASE sticker_sighting");
    throw err;
  }
}

/** A sticker the owner adds by reference (T18 command), or relabels. */
export function addOwnerSticker(db: Db, stickerId: string, label: string, at: Date = new Date()): void {
  db.prepare(
    `INSERT INTO stickers (sticker_id, label, source, first_seen_at, last_seen_at, times_seen)
     VALUES (?, ?, 'owner', ?, ?, 0) ON CONFLICT (sticker_id) DO UPDATE SET label = excluded.label`,
  ).run(stickerId, label, at.toISOString(), at.toISOString());
}

export function stickerKnown(db: Db, stickerId: string): boolean {
  return db.prepare("SELECT 1 FROM stickers WHERE sticker_id = ?").get(stickerId) !== undefined;
}

export function listStickers(db: Db): Sticker[] {
  const rows = db
    .prepare(
      "SELECT sticker_id, label, source, first_seen_at, last_seen_at, times_seen FROM stickers ORDER BY last_seen_at DESC",
    )
    .all() as Array<{
    sticker_id: string;
    label: string;
    source: "seen" | "owner";
    first_seen_at: string;
    last_seen_at: string;
    times_seen: number;
  }>;
  return rows.map((r) => ({
    stickerId: r.sticker_id,
    label: r.label,
    source: r.source,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    timesSeen: r.times_seen,
  }));
}

export function stickerSightings(
  db: Db,
  stickerId: string,
): Array<{ chatId: string; messageId: string; sender: string; seenAt: string }> {
  const rows = db
    .prepare(
      "SELECT chat_id, message_id, sender, seen_at FROM sticker_sightings WHERE sticker_id = ? ORDER BY sighting_id",
    )
    .all(stickerId) as Array<{ chat_id: string; message_id: string; sender: string; seen_at: string }>;
  return rows.map((r) => ({
    chatId: r.chat_id,
    messageId: r.message_id,
    sender: r.sender,
    seenAt: r.seen_at,
  }));
}

export interface StoredCardToken {
  nonce: string;
  purpose:
    | "approval"
    | "stop"
    | "setup"
    | "check"
    | "controls"
    | "host"
    | "sticker"
    | "topic"
    | "coding"
    | "skills"
    | "metrics"
    | "evals"
    | "repos"
    | "upgrade"
    | "grant"
    | "knowledge"
    | "research"
    | "leftovers"
    | "trust";
  refId: string;
  hash: string;
  choices: string[];
  chatId: string;
  messageId: string | undefined;
  createdAt: string;
  expiresAt: string;
  usedAt: string | undefined;
  usedBy: string | undefined;
  usedChoice: string | undefined;
}

export function insertCardToken(
  db: Db,
  t: Pick<
    StoredCardToken,
    "nonce" | "purpose" | "refId" | "hash" | "choices" | "chatId" | "createdAt" | "expiresAt"
  >,
): void {
  db.prepare(
    `INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(t.nonce, t.purpose, t.refId, t.hash, JSON.stringify(t.choices), t.chatId, t.createdAt, t.expiresAt);
}

/** Ties a token to the card message it went out on, once that message exists. */
export function setCardTokenMessage(db: Db, nonce: string, messageId: string): void {
  db.prepare("UPDATE card_tokens SET message_id = ? WHERE nonce = ? AND message_id IS NULL").run(
    messageId,
    nonce,
  );
}

export function getCardToken(db: Db, nonce: string): StoredCardToken | undefined {
  const r = db.prepare("SELECT * FROM card_tokens WHERE nonce = ?").get(nonce) as
    | {
        nonce: string;
        purpose: StoredCardToken["purpose"];
        ref_id: string;
        hash: string;
        choices: string;
        chat_id: string;
        message_id: string | null;
        created_at: string;
        expires_at: string;
        used_at: string | null;
        used_by: string | null;
        used_choice: string | null;
      }
    | undefined;
  if (!r) return undefined;
  return {
    nonce: r.nonce,
    purpose: r.purpose,
    refId: r.ref_id,
    hash: r.hash,
    choices: JSON.parse(r.choices) as string[],
    chatId: r.chat_id,
    messageId: r.message_id ?? undefined,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    usedAt: r.used_at ?? undefined,
    usedBy: r.used_by ?? undefined,
    usedChoice: r.used_choice ?? undefined,
  };
}

/** Marks a token used; false when it already was (a second click, or a race). */
export function useCardToken(db: Db, nonce: string, by: string, choice: string, at: Date): boolean {
  const r = db
    .prepare(
      "UPDATE card_tokens SET used_at = ?, used_by = ?, used_choice = ? WHERE nonce = ? AND used_at IS NULL",
    )
    .run(at.toISOString(), by, choice, nonce);
  return Number(r.changes) === 1;
}
