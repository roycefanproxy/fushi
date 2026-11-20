// The kill switch (T3 storage, T2 protocol): a stopped flag persisted in the registry. While it is on,
// nothing runs: T7 interrupts sessions, T9 drops unsent sends, T13 starts no job run.
import { randomBytes } from "node:crypto";
import type { Db } from "./db.ts";

export interface KillSwitchState {
  stopped: boolean;
  changedAt: string | undefined;
  changedBy: string | undefined;
}

export function killSwitchState(db: Db): KillSwitchState {
  const row = db.prepare("SELECT stopped, changed_at, changed_by FROM daemon_state WHERE id = 1").get() as
    | { stopped: number; changed_at: string | null; changed_by: string | null }
    | undefined;
  // A missing row fails closed: treat it as stopped.
  if (!row) return { stopped: true, changedAt: undefined, changedBy: undefined };
  return {
    stopped: row.stopped === 1,
    changedAt: row.changed_at ?? undefined,
    changedBy: row.changed_by ?? undefined,
  };
}

export function isStopped(db: Db): boolean {
  return killSwitchState(db).stopped;
}

/** Sets the kill switch; `by` is the internal ID of whoever changed it (or `console`). */
export function setStopped(db: Db, stopped: boolean, by: string, at: Date = new Date()): void {
  db.prepare("UPDATE daemon_state SET stopped = ?, changed_at = ?, changed_by = ? WHERE id = 1").run(
    stopped ? 1 : 0,
    at.toISOString(),
    by,
  );
}

/** The key of the keyed hash over idempotent requests: generated on first use, then kept across restarts. */
export function fingerprintKey(db: Db): Buffer {
  db.prepare("UPDATE daemon_state SET fingerprint_key = ? WHERE id = 1 AND fingerprint_key IS NULL").run(
    randomBytes(32),
  );
  const row = db.prepare("SELECT fingerprint_key FROM daemon_state WHERE id = 1").get() as
    | { fingerprint_key: Uint8Array | null }
    | undefined;
  if (!row?.fingerprint_key) throw new Error("registry has no daemon_state row");
  return Buffer.from(row.fingerprint_key);
}

export type AdapterRecord = { ok: true; first: boolean } | { ok: false; recorded: string };

/**
 * The chat adapter this registry belongs to (genericity §4.0): recorded at the first start (an install from
 * before migration 26 records its adapter at its first start after the upgrade), then fixed. A start with
 * another one gets `ok: false`: the registry's, the ACL's and the topics' internal IDs name the recorded one.
 */
export function recordAdapter(db: Db, name: string): AdapterRecord {
  const set = db.prepare("UPDATE daemon_state SET adapter = ? WHERE id = 1 AND adapter IS NULL").run(name);
  const row = db.prepare("SELECT adapter FROM daemon_state WHERE id = 1").get() as
    | { adapter: string | null }
    | undefined;
  if (!row?.adapter) throw new Error("registry has no daemon_state row");
  if (row.adapter !== name) return { ok: false, recorded: row.adapter };
  return { ok: true, first: Number(set.changes) === 1 };
}

/** The adapter the registry records, if any. */
export function recordedAdapter(db: Db): string | undefined {
  const row = db.prepare("SELECT adapter FROM daemon_state WHERE id = 1").get() as
    | { adapter: string | null }
    | undefined;
  return row?.adapter ?? undefined;
}
