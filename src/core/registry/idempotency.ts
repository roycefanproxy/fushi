// Console idempotency records (T2): one row per key with the keyed hash of method and params (never the
// params) and the final outcome, kept IDEMPOTENCY_RETENTION_MS. Retryable failures are never stored.
import type { Db } from "./db.ts";

export interface StoredIdempotency {
  fingerprint: string;
  method: string;
  outcome: unknown;
  createdAt: string;
}

/** The record for `key`, if it was stored at or after `notBefore`. */
export function getIdempotency(db: Db, key: string, notBefore: Date): StoredIdempotency | undefined {
  const row = db
    .prepare(
      "SELECT fingerprint, method, outcome, created_at FROM idempotency_keys WHERE idempotency_key = ? AND created_at >= ?",
    )
    .get(key, notBefore.toISOString()) as
    | { fingerprint: string; method: string; outcome: string; created_at: string }
    | undefined;
  if (!row) return undefined;
  return {
    fingerprint: row.fingerprint,
    method: row.method,
    outcome: JSON.parse(row.outcome) as unknown,
    createdAt: row.created_at,
  };
}

/** Stores a key's outcome; the first one stored wins (prune expired records first). */
export function putIdempotency(
  db: Db,
  key: string,
  fingerprint: string,
  method: string,
  outcome: unknown,
  at: Date,
): void {
  db.prepare(
    `INSERT INTO idempotency_keys (idempotency_key, fingerprint, method, outcome, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (idempotency_key) DO NOTHING`,
  ).run(key, fingerprint, method, JSON.stringify(outcome), at.toISOString());
}

/** Deletes records stored before `before`; returns how many. */
export function pruneIdempotency(db: Db, before: Date): number {
  return Number(
    db.prepare("DELETE FROM idempotency_keys WHERE created_at < ?").run(before.toISOString()).changes,
  );
}
