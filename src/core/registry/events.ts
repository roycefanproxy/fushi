// Console protocol event log (T3 storage; T2 fans it out and replays it): `seq` survives restarts and
// the last EVENT_RETENTION events are kept for `events.subscribe` with `sinceSeq`.
import { EVENT_RETENTION } from "../../../protocol/v1.ts";
import type { Db } from "./db.ts";

export interface StoredEvent {
  seq: number;
  at: string;
  event: string;
  data: unknown;
}

/** Appends one event and prunes beyond the retention window; returns its `seq`. */
export function appendEvent(
  db: Db,
  event: string,
  data: unknown,
  at: Date = new Date(),
  retention = EVENT_RETENTION,
): number {
  const { lastInsertRowid } = db
    .prepare("INSERT INTO protocol_events (at, event, data) VALUES (?, ?, ?)")
    .run(at.toISOString(), event, JSON.stringify(data));
  const seq = Number(lastInsertRowid);
  db.prepare("DELETE FROM protocol_events WHERE seq <= ?").run(seq - retention);
  return seq;
}

/** The highest `seq` ever handed out (0 before the first event), even if it was pruned. */
export function headSeq(db: Db): number {
  const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'protocol_events'").get() as
    | { seq: number }
    | undefined;
  return row?.seq ?? 0;
}

export type Replay = { ok: true; events: StoredEvent[] } | { ok: false; oldestSeq: number; headSeq: number };

/** The oldest `seq` still kept; `headSeq + 1` while none is. */
export function oldestSeq(db: Db): number {
  const oldest = (db.prepare("SELECT min(seq) AS seq FROM protocol_events").get() as { seq: number | null })
    .seq;
  return oldest ?? headSeq(db) + 1;
}

/**
 * Checks a replay point: `sinceSeq` is exclusive (replay starts after it). It is out of range when events
 * after it were pruned, or when it is ahead of the head (a restored or reset registry); both give the
 * oldest kept and the head `seq`, and the client starts over.
 */
export function checkSince(
  db: Db,
  sinceSeq: number,
): { ok: true } | { ok: false; oldestSeq: number; headSeq: number } {
  const head = headSeq(db);
  const oldest = oldestSeq(db);
  if (sinceSeq > head || sinceSeq < oldest - 1) return { ok: false, oldestSeq: oldest, headSeq: head };
  return { ok: true };
}

/** Up to `limit` events with `after < seq <= until`, in order. */
export function eventsBetween(db: Db, after: number, until: number, limit: number): StoredEvent[] {
  const rows = db
    .prepare(
      "SELECT seq, at, event, data FROM protocol_events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?",
    )
    .all(after, until, limit) as Array<{ seq: number; at: string; event: string; data: string }>;
  return rows.map((r) => ({ ...r, data: JSON.parse(r.data) as unknown }));
}

/** Every retained event after `sinceSeq`, or the range error from `checkSince`. */
export function eventsSince(db: Db, sinceSeq: number): Replay {
  const check = checkSince(db, sinceSeq);
  if (!check.ok) return check;
  return { ok: true, events: eventsBetween(db, sinceSeq, headSeq(db), Number.MAX_SAFE_INTEGER) };
}
