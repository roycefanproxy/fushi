// Trust this (owner decision 2026-12-12, registry migration 35): the cards that let the owner vouch for the
// images and files they uploaded in a conversation, when those are all that marked it. A card pins, when it
// is sent, the exact uploads it covers (message IDs and times, never content); its row keeps where it landed
// and how it ended. What the owner trusted is kept on the session's row (`outside_trusted`), so a later
// session of the same conversation doesn't inherit a mark only those uploads set (`trustedInEpisode`).
import type { OwnerUpload } from "../risk/outside.ts";
import type { Db } from "./db.ts";
import { uploadsOf } from "./sessions.ts";

export type TrustCardStatus = "pending" | "trusted" | "refused" | "cancelled";

export interface TrustCardRow {
  cardId: string;
  sessionId: string;
  episodeId: string;
  /** The uploads the card covers, pinned when it was sent. */
  uploads: OwnerUpload[];
  status: TrustCardStatus;
  chatId: string | undefined;
  messageId: string | undefined;
  createdAt: string;
  decidedAt: string | undefined;
  decidedBy: string | undefined;
  reason: string | undefined;
}

interface Row {
  card_id: string;
  session_id: string;
  episode_id: string;
  uploads: string;
  status: TrustCardStatus;
  chat_id: string | null;
  message_id: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
  reason: string | null;
}

const fromRow = (r: Row): TrustCardRow => ({
  cardId: r.card_id,
  sessionId: r.session_id,
  episodeId: r.episode_id,
  // Read as the session's kinds are: anything but what fushid writes is no upload at all (fail closed).
  uploads: uploadsOf(JSON.parse(r.uploads)) ?? [],
  status: r.status,
  chatId: r.chat_id ?? undefined,
  messageId: r.message_id ?? undefined,
  createdAt: r.created_at,
  decidedAt: r.decided_at ?? undefined,
  decidedBy: r.decided_by ?? undefined,
  reason: r.reason ?? undefined,
});

export function insertTrustCard(
  db: Db,
  c: { cardId: string; sessionId: string; episodeId: string; uploads: readonly OwnerUpload[]; at: Date },
): TrustCardRow {
  db.prepare(
    `INSERT INTO trust_cards (card_id, session_id, episode_id, uploads, status, created_at)
     VALUES (?, ?, ?, ?, 'pending', ?)`,
  ).run(
    c.cardId,
    c.sessionId,
    c.episodeId,
    JSON.stringify(c.uploads.map((u) => ({ messageId: u.messageId, at: u.at, what: u.what }))),
    c.at.toISOString(),
  );
  return getTrustCard(db, c.cardId) as TrustCardRow;
}

export function getTrustCard(db: Db, cardId: string): TrustCardRow | undefined {
  const r = db.prepare("SELECT * FROM trust_cards WHERE card_id = ?").get(cardId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/** Where the card landed. */
export function setTrustCardPlace(db: Db, cardId: string, chatId: string, messageId: string): void {
  db.prepare("UPDATE trust_cards SET chat_id = ?, message_id = ? WHERE card_id = ?").run(
    chatId,
    messageId,
    cardId,
  );
}

/** The session's cards still waiting for the owner, oldest first. */
export function pendingTrustCards(db: Db, sessionId?: string): TrustCardRow[] {
  const rows = (sessionId === undefined
    ? db.prepare("SELECT * FROM trust_cards WHERE status = 'pending' ORDER BY created_at, card_id").all()
    : db
        .prepare(
          "SELECT * FROM trust_cards WHERE session_id = ? AND status = 'pending' ORDER BY created_at, card_id",
        )
        .all(sessionId)) as unknown as Row[];
  return rows.map(fromRow);
}

/** Ends a pending card; false when it was no longer pending (decided once). */
export function decideTrustCard(
  db: Db,
  cardId: string,
  status: Exclude<TrustCardStatus, "pending">,
  by: string,
  at: Date,
  reason?: string,
): boolean {
  const r = db
    .prepare(
      "UPDATE trust_cards SET status = ?, decided_by = ?, decided_at = ?, reason = ? WHERE card_id = ? AND status = 'pending'",
    )
    .run(status, by, at.toISOString(), reason ?? null, cardId);
  return Number(r.changes) === 1;
}
