// The outbox's rows (T9, walkthrough replies.md §3): one row per send, keyed by its idempotency key. The
// claim (`pending` → `sending`) is the at-most-once step: it runs once per row and checks the persisted
// stop flag (owner notices excepted) and the sending session's status in the same statement. Stops and
// kills drop waiting rows; a restart resends fresh ones with the same key. And the session reads: hashes
// of the lines a session read, for the overlap check.
import type { Db } from "./db.ts";

export type OutboxOrigin = "session" | "fushid" | "owner_notice";
export type OutboxStatus = "pending" | "sending" | "sent" | "blocked" | "failed" | "dropped";
/** Taking an `ack` reaction off again (null: not asked yet). */
export type UnreactState = "wanted" | "removing" | "done" | "failed" | "none";

export interface OutboxRow {
  outboxId: number;
  key: string;
  origin: OutboxOrigin;
  chatId: string;
  target: unknown;
  sessionId: string | undefined;
  episodeId: string | undefined;
  kind: string;
  payload: unknown;
  status: OutboxStatus;
  reason: string | undefined;
  attempts: number;
  sentRef: string | undefined;
  sentChat: string | undefined;
  edits: number;
  /** The platform's ID of the reaction this row added (`ack`, `react`). */
  reactionId: string | undefined;
  unreact: UnreactState | undefined;
  /** Answers the owner's explicit instruction (see `SendOrigin`): the only sends a `post_only` group takes. */
  ownerInstructed: boolean;
  /**
   * The closed template this row sent (src/core/replychecks/fixed.ts), recorded from the template when the
   * row was written or last edited; undefined for any other message and for rows from before it.
   */
  fixedLine: string | undefined;
  createdAt: string;
  updatedAt: string;
}

interface DbRow {
  outbox_id: number;
  idempotency_key: string;
  origin: OutboxOrigin;
  chat_id: string;
  target: string;
  session_id: string | null;
  episode_id: string | null;
  kind: string;
  payload: string;
  status: OutboxStatus;
  reason: string | null;
  attempts: number;
  sent_ref: string | null;
  sent_chat: string | null;
  edits: number;
  reaction_id: string | null;
  unreact: UnreactState | null;
  owner_instructed: number;
  fixed_line: string | null;
  created_at: string;
  updated_at: string;
}

function rowOf(r: DbRow): OutboxRow {
  return {
    outboxId: r.outbox_id,
    key: r.idempotency_key,
    origin: r.origin,
    chatId: r.chat_id,
    target: JSON.parse(r.target),
    sessionId: r.session_id ?? undefined,
    episodeId: r.episode_id ?? undefined,
    kind: r.kind,
    payload: JSON.parse(r.payload),
    status: r.status,
    reason: r.reason ?? undefined,
    attempts: r.attempts,
    sentRef: r.sent_ref ?? undefined,
    sentChat: r.sent_chat ?? undefined,
    edits: r.edits,
    reactionId: r.reaction_id ?? undefined,
    unreact: r.unreact ?? undefined,
    ownerInstructed: r.owner_instructed === 1,
    fixedLine: r.fixed_line ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export interface NewOutboxRow {
  key: string;
  origin: OutboxOrigin;
  chatId: string;
  target: unknown;
  sessionId?: string;
  episodeId?: string;
  kind: string;
  payload: unknown;
  /** Only the reply path sets it, for a turn the owner's own message started. */
  ownerInstructed?: boolean;
  /** The closed template the message is (the outbox's `fixedLineOf`), never set from the text. */
  fixedLine?: string;
  at: Date;
}

/** Inserts a `pending` row; an existing key returns the row already there (nothing new is sent). */
export function insertOutbox(db: Db, r: NewOutboxRow): OutboxRow {
  const at = r.at.toISOString();
  db.prepare(
    `INSERT INTO outbox (idempotency_key, origin, chat_id, target, session_id, episode_id, kind, payload, owner_instructed, fixed_line, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING`,
  ).run(
    r.key,
    r.origin,
    r.chatId,
    JSON.stringify(r.target),
    r.sessionId ?? null,
    r.episodeId ?? null,
    r.kind,
    JSON.stringify(r.payload),
    r.ownerInstructed === true ? 1 : 0,
    r.fixedLine ?? null,
    at,
    at,
  );
  const row = outboxByKey(db, r.key);
  if (!row) throw new Error("outbox row not stored");
  return row;
}

export function outboxByKey(db: Db, key: string): OutboxRow | undefined {
  const r = db.prepare("SELECT * FROM outbox WHERE idempotency_key = ?").get(key) as DbRow | undefined;
  return r ? rowOf(r) : undefined;
}

export function outboxRow(db: Db, outboxId: number): OutboxRow | undefined {
  const r = db.prepare("SELECT * FROM outbox WHERE outbox_id = ?").get(outboxId) as DbRow | undefined;
  return r ? rowOf(r) : undefined;
}

export type ClaimResult = { ok: true; row: OutboxRow } | { ok: false; reason: string };

/**
 * The at-most-once step: a `pending` row (or, after a restart, a `sending` one: `from`) becomes `sending`,
 * unless FUSHI is stopped (owner notices excepted) or the row's session is stopped or closed, which drop
 * it. A row in any other state is left alone and not sent.
 */
export function claimOutbox(
  db: Db,
  outboxId: number,
  at: Date,
  from: readonly OutboxStatus[] = ["pending"],
): ClaimResult {
  const row = outboxRow(db, outboxId);
  if (!row) return { ok: false, reason: "no such outbox row" };
  if (!from.includes(row.status)) return { ok: false, reason: row.reason ?? row.status };
  const stopped =
    (db.prepare("SELECT stopped FROM daemon_state WHERE id = 1").get() as { stopped: number } | undefined)
      ?.stopped !== 0;
  if (stopped && row.origin !== "owner_notice") {
    setOutboxStatus(db, outboxId, "dropped", "stopped", at);
    return { ok: false, reason: "FUSHI is stopped" };
  }
  if (row.sessionId !== undefined) {
    const s = db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(row.sessionId) as
      | { status: string }
      | undefined;
    if (s && (s.status === "stopped" || s.status === "closed")) {
      setOutboxStatus(db, outboxId, "dropped", "session stopped", at);
      return { ok: false, reason: "the session was stopped" };
    }
  }
  const placeholders = from.map(() => "?").join(", ");
  const changed = db
    .prepare(
      `UPDATE outbox SET status = 'sending', attempts = attempts + 1, updated_at = ? WHERE outbox_id = ? AND status IN (${placeholders})`,
    )
    .run(at.toISOString(), outboxId, ...from).changes;
  if (Number(changed) !== 1) return { ok: false, reason: "already claimed" };
  return { ok: true, row: { ...row, status: "sending", attempts: row.attempts + 1 } };
}

/**
 * A row's target and payload replaced before it is sent again (a thread the platform refused: the message
 * goes into the chat itself, labelled), its status back to `pending`.
 */
export function retargetOutbox(db: Db, outboxId: number, target: unknown, payload: unknown, at: Date): void {
  db.prepare(
    "UPDATE outbox SET target = ?, payload = ?, status = 'pending', reason = NULL, updated_at = ? WHERE outbox_id = ?",
  ).run(JSON.stringify(target), JSON.stringify(payload), at.toISOString(), outboxId);
}

export function setOutboxStatus(
  db: Db,
  outboxId: number,
  status: OutboxStatus,
  reason: string | undefined,
  at: Date,
): void {
  db.prepare("UPDATE outbox SET status = ?, reason = ?, updated_at = ? WHERE outbox_id = ?").run(
    status,
    reason ?? null,
    at.toISOString(),
    outboxId,
  );
}

export function markOutboxSent(
  db: Db,
  outboxId: number,
  sent: { chatId: string; messageId: string; reaction?: { reactionId: string } },
  at: Date,
) {
  db.prepare(
    "UPDATE outbox SET status = 'sent', reason = NULL, sent_ref = ?, sent_chat = ?, reaction_id = ?, updated_at = ? WHERE outbox_id = ?",
  ).run(sent.messageId, sent.chatId, sent.reaction?.reactionId ?? null, at.toISOString(), outboxId);
}

/**
 * Which `ack` reactions to take off: a turn's (its own messages, and its episode's messages no longer
 * waiting in the inbound queue), an episode's (a session stop or kill), some messages of a chat (routed
 * with no turn), or every one (the kill switch).
 */
export type AckScope =
  | { kind: "turn"; chatId: string; episodeId: string; messageIds: readonly string[] }
  | { kind: "episode"; episodeId: string }
  | { kind: "messages"; chatId: string; messageIds: readonly string[] }
  | { kind: "all" };

const ACK_ON = "json_extract(o.payload, '$.on')";
const IN_EPISODE = `EXISTS (SELECT 1 FROM chat_messages m WHERE m.chat_id = o.chat_id AND m.message_id = ${ACK_ON} AND m.episode_id = ?)`;
const NOT_QUEUED = `NOT EXISTS (SELECT 1 FROM inbound_queue q WHERE q.status = 'queued' AND q.chat_id = o.chat_id AND json_extract(q.payload, '$.turn.messageId') = ${ACK_ON})`;

/** `ack` rows in `scope` not yet asked to come off, sent or still on their way. */
export function acksInScope(db: Db, scope: AckScope): OutboxRow[] {
  const base =
    "SELECT o.* FROM outbox o WHERE o.kind = 'ack' AND o.unreact IS NULL AND o.status IN ('pending', 'sending', 'sent')";
  const ids = (n: number) => Array.from({ length: n }, () => "?").join(", ");
  let sql: string;
  let args: string[];
  switch (scope.kind) {
    case "all":
      sql = base;
      args = [];
      break;
    case "episode":
      sql = `${base} AND ${IN_EPISODE}`;
      args = [scope.episodeId];
      break;
    case "messages":
      if (scope.messageIds.length === 0) return [];
      sql = `${base} AND o.chat_id = ? AND ${ACK_ON} IN (${ids(scope.messageIds.length)})`;
      args = [scope.chatId, ...scope.messageIds];
      break;
    case "turn": {
      const own =
        scope.messageIds.length === 0
          ? "0"
          : `(o.chat_id = ? AND ${ACK_ON} IN (${ids(scope.messageIds.length)}))`;
      sql = `${base} AND (${own} OR (${IN_EPISODE} AND ${NOT_QUEUED}))`;
      args = [...(scope.messageIds.length === 0 ? [] : [scope.chatId, ...scope.messageIds]), scope.episodeId];
      break;
    }
  }
  return (db.prepare(`${sql} ORDER BY o.outbox_id`).all(...args) as unknown as DbRow[]).map(rowOf);
}

/** Moves a row's unreact state from `from` (null: not asked) to `to`; false if it wasn't in `from`. */
export function setUnreact(
  db: Db,
  outboxId: number,
  from: UnreactState | null,
  to: UnreactState,
  at: Date,
): boolean {
  const where = from === null ? "unreact IS NULL" : "unreact = ?";
  return (
    Number(
      db
        .prepare(`UPDATE outbox SET unreact = ?, updated_at = ? WHERE outbox_id = ? AND ${where}`)
        .run(to, at.toISOString(), outboxId, ...(from === null ? [] : [from])).changes,
    ) === 1
  );
}

/** Sent `ack` rows asked to come off that never were (fushid stopped first): handled at the next start. */
export function acksWanted(db: Db): OutboxRow[] {
  return (
    db
      .prepare(
        "SELECT * FROM outbox WHERE kind = 'ack' AND unreact = 'wanted' AND status = 'sent' ORDER BY outbox_id",
      )
      .all() as unknown as DbRow[]
  ).map(rowOf);
}

/** Waiting rows → `dropped`: every origin but `owner_notice` (a stop), or one session's (a session stop or kill). */
export function dropWaitingOutbox(
  db: Db,
  reason: string,
  at: Date,
  filter: { sessionId?: string } = {},
): number {
  const where =
    filter.sessionId === undefined
      ? "origin <> 'owner_notice'"
      : "session_id = :session AND origin <> 'owner_notice'";
  return Number(
    db
      .prepare(
        `UPDATE outbox SET status = 'dropped', reason = :reason, updated_at = :at WHERE status = 'pending' AND ${where}`,
      )
      .run({
        reason,
        at: at.toISOString(),
        ...(filter.sessionId === undefined ? {} : { session: filter.sessionId }),
      }).changes,
  );
}

/** Rows a restart finds waiting (`pending`, or `sending` when fushid died mid-send), oldest first. */
export function waitingOutbox(db: Db): OutboxRow[] {
  return (
    db
      .prepare("SELECT * FROM outbox WHERE status IN ('pending', 'sending') ORDER BY outbox_id")
      .all() as unknown as DbRow[]
  ).map(rowOf);
}

/**
 * The messages a session queued since `since` (its own sends, not acks or reactions), oldest first: the
 * restart note says what a dead turn already sent (follow-ups Q2).
 */
export function sessionSendsSince(db: Db, sessionId: string, since: string): OutboxRow[] {
  return (
    db
      .prepare(
        "SELECT * FROM outbox WHERE session_id = ? AND origin = 'session' AND kind NOT IN ('ack', 'react') AND created_at >= ? ORDER BY created_at, outbox_id",
      )
      .all(sessionId, since) as unknown as DbRow[]
  ).map(rowOf);
}

/**
 * The sent row that posted `messageId` in `chatId`. An ack or a reaction isn't one: its `sent_ref` is the
 * message it is on (the adapters answer with that message's ID), so a session's reaction to fushid's own
 * line would otherwise read as that session's message (`fushiLineMark`, an edit's row, `/fushi send`).
 */
export function outboxSentMessage(db: Db, chatId: string, messageId: string): OutboxRow | undefined {
  const r = db
    .prepare(
      "SELECT * FROM outbox WHERE sent_chat = ? AND sent_ref = ? AND status = 'sent' AND kind NOT IN ('ack', 'react') ORDER BY outbox_id DESC LIMIT 1",
    )
    .get(chatId, messageId) as DbRow | undefined;
  return r ? rowOf(r) : undefined;
}

/** The last message an episode's sessions sent into `chatId` (an edit's "last"); reactions and stickers left out. */
export function lastSentOfEpisode(db: Db, episodeId: string, chatId: string): OutboxRow | undefined {
  const r = db
    .prepare(
      "SELECT * FROM outbox WHERE episode_id = ? AND sent_chat = ? AND origin = 'session' AND status = 'sent' AND kind IN ('text', 'details') ORDER BY outbox_id DESC LIMIT 1",
    )
    .get(episodeId, chatId) as DbRow | undefined;
  return r ? rowOf(r) : undefined;
}

/**
 * An edit of the row's message: its new payload, and the closed template it now is (undefined: none, so a
 * fixed line edited into anything else reads back as any other line).
 */
export function countOutboxEdit(
  db: Db,
  outboxId: number,
  payload: unknown,
  at: Date,
  fixedLine?: string,
): void {
  db.prepare(
    "UPDATE outbox SET edits = edits + 1, payload = ?, fixed_line = ?, updated_at = ? WHERE outbox_id = ?",
  ).run(JSON.stringify(payload), fixedLine ?? null, at.toISOString(), outboxId);
}

/** Outbox rows kept this long after their last change (edits reach back to a week-old episode's messages). */
export const OUTBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Finished rows older than the retention, and closed sessions' reads and links: run at each start. */
export function pruneOutbox(db: Db, now: Date): { rows: number; reads: number; links: number } {
  const before = new Date(now.getTime() - OUTBOX_RETENTION_MS).toISOString();
  const rows = Number(
    db.prepare("DELETE FROM outbox WHERE status NOT IN ('pending', 'sending') AND updated_at < ?").run(before)
      .changes,
  );
  const reads = Number(
    db
      .prepare(
        "DELETE FROM session_reads WHERE session_id IN (SELECT session_id FROM sessions WHERE status = 'closed')",
      )
      .run().changes,
  );
  const links = Number(
    db
      .prepare(
        "DELETE FROM session_links WHERE session_id IN (SELECT session_id FROM sessions WHERE status = 'closed')",
      )
      .run().changes,
  );
  return { rows, reads, links };
}

// ---- Session reads ----

/** Hashes per session at most; past it the oldest reads stay and new ones are not added. */
export const SESSION_READS_MAX = 50_000;

export function sessionReadHashes(db: Db, sessionId: string): string[] {
  return (
    db.prepare("SELECT line_hash FROM session_reads WHERE session_id = ?").all(sessionId) as Array<{
      line_hash: string;
    }>
  ).map((r) => r.line_hash);
}

/** Adds hashes up to the cap; returns how many were new. */
export function addSessionReads(db: Db, sessionId: string, hashes: readonly string[], room: number): number {
  const insert = db.prepare("INSERT OR IGNORE INTO session_reads (session_id, line_hash) VALUES (?, ?)");
  let added = 0;
  for (const h of hashes) {
    if (added >= room) break;
    added += Number(insert.run(sessionId, h).changes);
  }
  return added;
}

// ---- Session links (safeguards §2.5, owner decision 2026-12-14) ----

/** Where a link a session knows came from (migration 37). */
export type SessionLinkSource = "owner" | "fetched" | "fushid" | "opened" | "created";

/** Links per session at most; past it the first ones stay and new ones are not added (they stay defanged). */
export const SESSION_LINKS_MAX = 5000;

/** The links a session knows, as `linkKey` gives them. */
export function sessionLinks(db: Db, sessionId: string): string[] {
  return (
    db.prepare("SELECT link FROM session_links WHERE session_id = ?").all(sessionId) as Array<{
      link: string;
    }>
  ).map((r) => r.link);
}

/** Whether the session knows any link from `source`. */
export function sessionHasLinks(db: Db, sessionId: string, source: SessionLinkSource): boolean {
  return (
    db
      .prepare("SELECT 1 AS x FROM session_links WHERE session_id = ? AND source = ? LIMIT 1")
      .get(sessionId, source) !== undefined
  );
}

/** Adds links up to `room`, each once (the first source stays); returns how many were new. */
export function addSessionLinks(
  db: Db,
  sessionId: string,
  links: readonly string[],
  source: SessionLinkSource,
  room: number,
  at: Date,
): number {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO session_links (session_id, link, source, added_at) VALUES (?, ?, ?, ?)",
  );
  let added = 0;
  for (const l of links) {
    if (added >= room) break;
    added += Number(insert.run(sessionId, l, source, at.toISOString()).changes);
  }
  return added;
}
