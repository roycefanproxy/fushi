// T17's save cards (docs/m0/walkthroughs/evals.md §1b, migration 14): one row per episode, ever. A row is
// made when the first trigger is seen and waits until it is due; then its card goes to the owner's DM,
// and the owner's tap saves the episode as a case, declines it, or the card expires.
import type { Db } from "./db.ts";

export type EvalCardVia = "incident" | "rating";
export type EvalCardStatus = "waiting" | "offered" | "saved" | "declined" | "expired";

export interface EvalCard {
  cardId: string;
  episodeId: string;
  chatId: string;
  via: EvalCardVia;
  status: EvalCardStatus;
  dueAt: string;
  ratedMessageId: string | undefined;
  ratedAt: string | undefined;
  cardChatId: string | undefined;
  messageId: string | undefined;
  sentAt: string | undefined;
  caseId: string | undefined;
  createdAt: string;
  decidedAt: string | undefined;
  decidedBy: string | undefined;
}

interface Row {
  card_id: string;
  episode_id: string;
  chat_id: string;
  via: EvalCardVia;
  status: EvalCardStatus;
  due_at: string;
  rated_message_id: string | null;
  rated_at: string | null;
  card_chat_id: string | null;
  message_id: string | null;
  sent_at: string | null;
  case_id: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

const fromRow = (r: Row): EvalCard => ({
  cardId: r.card_id,
  episodeId: r.episode_id,
  chatId: r.chat_id,
  via: r.via,
  status: r.status,
  dueAt: r.due_at,
  ratedMessageId: r.rated_message_id ?? undefined,
  ratedAt: r.rated_at ?? undefined,
  cardChatId: r.card_chat_id ?? undefined,
  messageId: r.message_id ?? undefined,
  sentAt: r.sent_at ?? undefined,
  caseId: r.case_id ?? undefined,
  createdAt: r.created_at,
  decidedAt: r.decided_at ?? undefined,
  decidedBy: r.decided_by ?? undefined,
});

/** The episode's card, if it ever had one. */
export function evalCardOfEpisode(db: Db, episodeId: string): EvalCard | undefined {
  const r = db.prepare("SELECT * FROM eval_cards WHERE episode_id = ?").get(episodeId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

export function getEvalCard(db: Db, cardId: string): EvalCard | undefined {
  const r = db.prepare("SELECT * FROM eval_cards WHERE card_id = ?").get(cardId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/** The card sent as `messageId` in `chatId` (a quote-reply's parent). */
export function evalCardOnMessage(db: Db, chatId: string, messageId: string): EvalCard | undefined {
  const r = db
    .prepare("SELECT * FROM eval_cards WHERE card_chat_id = ? AND message_id = ?")
    .get(chatId, messageId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/** The card that saved `caseId`. */
export function evalCardOfCase(db: Db, caseId: string): EvalCard | undefined {
  const r = db.prepare("SELECT * FROM eval_cards WHERE case_id = ?").get(caseId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/** A new waiting card for the episode; false when it has one already (one per episode, ever). */
export function insertEvalCard(
  db: Db,
  c: {
    cardId: string;
    episodeId: string;
    chatId: string;
    via: EvalCardVia;
    dueAt: Date;
    rated?: { messageId: string; at: Date };
    at: Date;
  },
): boolean {
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO eval_cards (card_id, episode_id, chat_id, via, due_at, rated_message_id, rated_at,
         created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      c.cardId,
      c.episodeId,
      c.chatId,
      c.via,
      c.dueAt.toISOString(),
      c.rated?.messageId ?? null,
      c.rated?.at.toISOString() ?? null,
      c.at.toISOString(),
    );
  return Number(r.changes) === 1;
}

/** A later incident turn moves a waiting incident card's time on (it goes after the episode is quiet). */
export function postponeEvalCard(db: Db, cardId: string, dueAt: Date): void {
  db.prepare(
    "UPDATE eval_cards SET due_at = max(due_at, ?) WHERE card_id = ? AND status = 'waiting' AND via = 'incident'",
  ).run(dueAt.toISOString(), cardId);
}

/** Waiting cards due at `now`, oldest first. */
export function dueEvalCards(db: Db, now: Date): EvalCard[] {
  return (
    db
      .prepare("SELECT * FROM eval_cards WHERE status = 'waiting' AND due_at <= ? ORDER BY due_at, card_id")
      .all(now.toISOString()) as unknown as Row[]
  ).map(fromRow);
}

/** Offered cards sent before `before`: past their 7 days. */
export function staleEvalCards(db: Db, before: Date): EvalCard[] {
  return (
    db
      .prepare("SELECT * FROM eval_cards WHERE status = 'offered' AND sent_at < ? ORDER BY sent_at")
      .all(before.toISOString()) as unknown as Row[]
  ).map(fromRow);
}

/** The card went out: it is open now. */
export function markEvalCardSent(db: Db, cardId: string, chatId: string, messageId: string, at: Date): void {
  db.prepare(
    "UPDATE eval_cards SET status = 'offered', card_chat_id = ?, message_id = ?, sent_at = ? WHERE card_id = ? AND status = 'waiting'",
  ).run(chatId, messageId, at.toISOString(), cardId);
}

/** Decides an open card once; false when it was decided already. */
export function decideEvalCard(
  db: Db,
  cardId: string,
  d: { status: "saved" | "declined" | "expired"; caseId?: string; by: string; at: Date },
): boolean {
  const r = db
    .prepare(
      "UPDATE eval_cards SET status = ?, case_id = ?, decided_at = ?, decided_by = ? WHERE card_id = ? AND status = 'offered'",
    )
    .run(d.status, d.caseId ?? null, d.at.toISOString(), d.by, cardId);
  return Number(r.changes) === 1;
}
