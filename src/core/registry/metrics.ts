// T19's cards (docs/m0/walkthroughs/metrics.md): the weekly usage report's one-time offer and each week's
// time-saved question, with the owner's answer.
import type { Db } from "./db.ts";

export type MetricsCardKind = "offer" | "saved";
export type MetricsCardStatus = "pending" | "answered" | "declined";
/** The owner's answer to "Roughly how much time did FUSHI save you this week?". */
export type SavedAnswer = "none" | "under_half_hour" | "one_to_two_hours" | "over_two_hours";

export interface MetricsCard {
  cardId: string;
  kind: MetricsCardKind;
  /** A time-saved card: the start of the week it asks about. */
  week: string | undefined;
  chatId: string | undefined;
  messageId: string | undefined;
  status: MetricsCardStatus;
  answer: SavedAnswer | undefined;
  createdAt: string;
  answeredAt: string | undefined;
  answeredBy: string | undefined;
}

interface Row {
  card_id: string;
  kind: MetricsCardKind;
  week: string | null;
  chat_id: string | null;
  message_id: string | null;
  status: MetricsCardStatus;
  answer: SavedAnswer | null;
  created_at: string;
  answered_at: string | null;
  answered_by: string | null;
}

const fromRow = (r: Row): MetricsCard => ({
  cardId: r.card_id,
  kind: r.kind,
  week: r.week ?? undefined,
  chatId: r.chat_id ?? undefined,
  messageId: r.message_id ?? undefined,
  status: r.status,
  answer: r.answer ?? undefined,
  createdAt: r.created_at,
  answeredAt: r.answered_at ?? undefined,
  answeredBy: r.answered_by ?? undefined,
});

/** A new card; false when one of its kind (the offer) or for its week is there already. */
export function insertMetricsCard(
  db: Db,
  c: { cardId: string; kind: MetricsCardKind; week?: string; at: Date },
): boolean {
  const r = db
    .prepare("INSERT OR IGNORE INTO metrics_cards (card_id, kind, week, created_at) VALUES (?, ?, ?, ?)")
    .run(c.cardId, c.kind, c.week ?? null, c.at.toISOString());
  return Number(r.changes) === 1;
}

export function getMetricsCard(db: Db, cardId: string): MetricsCard | undefined {
  const r = db.prepare("SELECT * FROM metrics_cards WHERE card_id = ?").get(cardId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/** The report job's offer, if it was ever made. */
export function offerCard(db: Db): MetricsCard | undefined {
  const r = db.prepare("SELECT * FROM metrics_cards WHERE kind = 'offer'").get() as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/** The time-saved card for the week starting at `week`. */
export function savedCard(db: Db, week: string): MetricsCard | undefined {
  const r = db.prepare("SELECT * FROM metrics_cards WHERE kind = 'saved' AND week = ?").get(week) as
    | Row
    | undefined;
  return r ? fromRow(r) : undefined;
}

export function setMetricsCardMessage(db: Db, cardId: string, chatId: string, messageId: string): void {
  db.prepare("UPDATE metrics_cards SET chat_id = ?, message_id = ? WHERE card_id = ?").run(
    chatId,
    messageId,
    cardId,
  );
}

/** Decides a pending card once; false when it was decided already. */
export function decideMetricsCard(
  db: Db,
  cardId: string,
  d: { status: "answered" | "declined"; answer?: SavedAnswer; by: string; at: Date },
): boolean {
  const r = db
    .prepare(
      "UPDATE metrics_cards SET status = ?, answer = ?, answered_at = ?, answered_by = ? WHERE card_id = ? AND status = 'pending'",
    )
    .run(d.status, d.answer ?? null, d.at.toISOString(), d.by, cardId);
  return Number(r.changes) === 1;
}
