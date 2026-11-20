// Durable inbound queue (T2 storage): messages for a busy or stopped session, every message that arrived
// while FUSHI was stopped, and those the history read at start found from while fushid was down (T5), kept
// in arrival order and across restarts. T6/T7 deliver the busy and session-stopped ones (and drop them when
// their session is killed). The arrived-while-away ones (stopped or down) are numbered into one open list,
// alerts first, at a start or once the history read finishes while FUSHI runs; the owner picks which to
// handle (T18, `/fushi handle 1 3|all|none`) and the rest are skipped, as is a list left unanswered for 24
// hours or open at the next stop. Every message a session's turn takes keeps its row until that turn ends
// (follow-ups §2.7, Q2): `taken_by` names the turn, a message delivered at once gets a row with the reason
// `taken`, and the turn's end resolves them; rows a turn took are never "queued" for the session, a stop or
// the kill switch. At a start, a dead turn's rows come back `busy` and `restarted` for the session's next
// turn.
import type { Db } from "./db.ts";

export type InboundReason =
  | "busy"
  | "session_stopped"
  | "arrived_while_stopped"
  | "arrived_while_down"
  | "taken";

/** The reasons that make up the arrived-while-away list: nothing in it is answered until the owner picks. */
export const AWAY_REASONS: readonly InboundReason[] = ["arrived_while_stopped", "arrived_while_down"];
// A job run's own turn (T13: fushid's, `job:<jobId>:<slot>`) that waited `busy` is never the owner's to pick:
// the stop that would list it fails the run (G13), so the away list leaves such entries out.
const JOB_RUN_SQL = "(sender = 'fushid' AND dedup_id LIKE 'job:%')";
// A scheduled turn (a job run's, or a follow-up the scheduler fired): never redone after a restart (§2.9).
// A follow-up's turn carries the asker as its sender, so only its dedup ID marks it.
const SCHEDULED_SQL = "((sender = 'fushid' AND dedup_id LIKE 'job:%') OR dedup_id LIKE 'followup:%')";
const AWAY_SQL = `reason IN ('arrived_while_stopped', 'arrived_while_down') AND NOT ${JOB_RUN_SQL}`;
export type InboundStatus = "queued" | "handled" | "skipped" | "dropped";

/** An open arrived-while-away list unanswered this long is skipped. */
export const ARRIVED_LIST_TTL_MS = 24 * 60 * 60 * 1000;

export interface InboundMessage {
  /** The adapter's dedup ID: one row per inbound event. */
  dedupId: string;
  chatId: string;
  episodeId?: string;
  sessionId?: string;
  /** Internal ID of the sender. */
  sender: string;
  text: string;
  /** Adapter details needed to handle it later (thread, quoted message); internal IDs only. */
  payload?: Record<string, unknown>;
  reason: InboundReason;
  /** From an allowlisted alert source: listed first. */
  alert?: boolean;
  receivedAt: Date;
}

export interface QueuedInbound {
  queueId: number;
  dedupId: string;
  chatId: string;
  episodeId: string | undefined;
  sessionId: string | undefined;
  sender: string;
  text: string;
  payload: Record<string, unknown>;
  reason: InboundReason;
  alert: boolean;
  status: InboundStatus;
  receivedAt: string;
  /** Its number in the open arrived-while-away list. */
  listNumber: number | undefined;
  /** When it was numbered into the open list (its 24-hour expiry runs from here). */
  listedAt: string | undefined;
  resolvedAt: string | undefined;
  /** The turn that took it (`<session>:<n>`), and when (kept once a restart gave it back). */
  takenBy: string | undefined;
  takenAt: string | undefined;
  /** A dead turn took it before a restart: it comes back once, with the note of what was sent after. */
  restarted: boolean;
  /** A follow-up's ID in the session's input, and when the session read it. */
  uuid: string | undefined;
  seenAt: string | undefined;
  /** A clean shutdown kept it taken (upgrade walkthrough §2.9): it comes back uncounted. */
  heldAtShutdown: string | undefined;
  /** Why it came back last: a clean shutdown, or a crash. */
  restartedBy: "shutdown" | "crash" | undefined;
}

interface Row {
  queue_id: number;
  dedup_id: string;
  chat_id: string;
  episode_id: string | null;
  session_id: string | null;
  sender: string;
  text: string;
  payload: string;
  reason: InboundReason;
  alert: number;
  status: InboundStatus;
  received_at: string;
  list_number: number | null;
  listed_at: string | null;
  resolved_at: string | null;
  taken_by: string | null;
  taken_at: string | null;
  restarted: number;
  uuid: string | null;
  seen_at: string | null;
  held_at_shutdown?: string | null;
  restarted_by?: "shutdown" | "crash" | null;
}

const fromRow = (r: Row): QueuedInbound => ({
  queueId: r.queue_id,
  dedupId: r.dedup_id,
  chatId: r.chat_id,
  episodeId: r.episode_id ?? undefined,
  sessionId: r.session_id ?? undefined,
  sender: r.sender,
  text: r.text,
  payload: JSON.parse(r.payload) as Record<string, unknown>,
  reason: r.reason,
  alert: r.alert === 1,
  status: r.status,
  receivedAt: r.received_at,
  listNumber: r.list_number ?? undefined,
  listedAt: r.listed_at ?? undefined,
  resolvedAt: r.resolved_at ?? undefined,
  takenBy: r.taken_by ?? undefined,
  takenAt: r.taken_at ?? undefined,
  restarted: r.restarted === 1,
  uuid: r.uuid ?? undefined,
  seenAt: r.seen_at ?? undefined,
  heldAtShutdown: r.held_at_shutdown ?? undefined,
  restartedBy: r.restarted_by ?? undefined,
});

/** Queues one message; a repeat of the same dedup ID keeps the first row and returns its ID. */
export function enqueueInbound(db: Db, m: InboundMessage): number {
  db.prepare(
    `INSERT INTO inbound_queue (dedup_id, chat_id, episode_id, session_id, sender, text, payload, reason, alert,
       received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (dedup_id) DO NOTHING`,
  ).run(
    m.dedupId,
    m.chatId,
    m.episodeId ?? null,
    m.sessionId ?? null,
    m.sender,
    m.text,
    JSON.stringify(m.payload ?? {}),
    m.reason,
    m.alert === true ? 1 : 0,
    m.receivedAt.toISOString(),
  );
  const row = db.prepare("SELECT queue_id FROM inbound_queue WHERE dedup_id = ?").get(m.dedupId) as {
    queue_id: number;
  };
  return row.queue_id;
}

export interface InboundFilter {
  reason?: InboundReason;
  /** Defaults to `queued`. */
  status?: InboundStatus;
}

/** Up to `limit` rows after `afterId`, oldest first. */
export function listInbound(db: Db, filter: InboundFilter, afterId: number, limit: number): QueuedInbound[] {
  const rows = db
    .prepare(
      `SELECT * FROM inbound_queue WHERE status = ? AND (? IS NULL OR reason = ?) AND queue_id > ?
       ORDER BY queue_id LIMIT ?`,
    )
    .all(
      filter.status ?? "queued",
      filter.reason ?? null,
      filter.reason ?? null,
      afterId,
      limit,
    ) as unknown as Row[];
  return rows.map(fromRow);
}

/** How many messages are still queued, optionally for one reason. */
export function countInbound(db: Db, reason?: InboundReason): number {
  const row = db
    .prepare("SELECT count(*) AS n FROM inbound_queue WHERE status = 'queued' AND (? IS NULL OR reason = ?)")
    .get(reason ?? null, reason ?? null) as { n: number };
  return row.n;
}

/** How many arrived-while-away messages (stopped or down) wait for the owner. */
export function countAway(db: Db): number {
  const row = db
    .prepare(`SELECT count(*) AS n FROM inbound_queue WHERE status = 'queued' AND ${AWAY_SQL}`)
    .get() as { n: number };
  return row.n;
}

/** Queued arrived-while-away messages, a count per chat in order of each chat's first message. */
export function arrivedCounts(db: Db): Array<{ chatId: string; count: number }> {
  return awayCounts(db).map(({ chatId, count }) => ({ chatId, count }));
}

/**
 * Queued arrived-while-away messages per chat with their alerts and how many were found while down:
 * chats with alerts first (most alerts first), then in order of each chat's first message.
 */
export function awayCounts(
  db: Db,
): Array<{ chatId: string; count: number; alerts: number; whileDown: number }> {
  return (
    db
      .prepare(
        `SELECT chat_id, count(*) AS n, sum(alert) AS alerts,
           sum(reason = 'arrived_while_down') AS down, min(queue_id) AS first
         FROM inbound_queue WHERE status = 'queued' AND ${AWAY_SQL}
         GROUP BY chat_id ORDER BY alerts > 0 DESC, alerts DESC, first`,
      )
      .all() as Array<{ chat_id: string; n: number; alerts: number; down: number }>
  ).map((r) => ({ chatId: r.chat_id, count: r.n, alerts: r.alerts, whileDown: r.down }));
}

/**
 * Opens the arrived-while-away list: numbers every queued, unnumbered arrived-while-stopped or
 * arrived-while-down message after the open list's last number, alerts first, each group in arrival
 * order (when each was sent). Returns the open list.
 */
export function openArrivedList(db: Db, at: Date = new Date()): QueuedInbound[] {
  const max = (
    db
      .prepare(
        "SELECT max(list_number) AS n FROM inbound_queue WHERE status = 'queued' AND list_number IS NOT NULL",
      )
      .get() as { n: number | null }
  ).n;
  const unnumbered = db
    .prepare(
      `SELECT queue_id FROM inbound_queue WHERE status = 'queued' AND ${AWAY_SQL}
       AND list_number IS NULL ORDER BY alert DESC, received_at, queue_id`,
    )
    .all() as Array<{ queue_id: number }>;
  const set = db.prepare("UPDATE inbound_queue SET list_number = ?, listed_at = ? WHERE queue_id = ?");
  unnumbered.forEach((r, i) => {
    set.run((max ?? 0) + i + 1, at.toISOString(), r.queue_id);
  });
  return openArrivedListItems(db);
}

/** The open arrived-while-away list, by number. */
export function openArrivedListItems(db: Db): QueuedInbound[] {
  const rows = db
    .prepare(
      "SELECT * FROM inbound_queue WHERE status = 'queued' AND list_number IS NOT NULL ORDER BY list_number",
    )
    .all() as unknown as Row[];
  return rows.map(fromRow);
}

/**
 * The owner's pick from the open list: the picked numbers (or `all`) become `handled` and are returned in
 * arrival order for routing; every other message of the list becomes `skipped`, and the list closes.
 */
export function pickArrived(
  db: Db,
  pick: readonly number[] | "all" | "none",
  at: Date = new Date(),
): { handled: QueuedInbound[]; skipped: number } {
  const list = openArrivedListItems(db);
  const chosen = new Set(pick === "all" ? list.map((m) => m.listNumber) : pick === "none" ? [] : pick);
  const mark = db.prepare("UPDATE inbound_queue SET status = ?, resolved_at = ? WHERE queue_id = ?");
  const handled: QueuedInbound[] = [];
  let skipped = 0;
  for (const m of list) {
    const status = chosen.has(m.listNumber) ? "handled" : "skipped";
    mark.run(status, at.toISOString(), m.queueId);
    if (status === "handled") handled.push({ ...m, status, resolvedAt: at.toISOString() });
    else skipped++;
  }
  // Arrival order: when each was sent, so messages the history read found sort among the rest.
  return {
    handled: handled.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.queueId - b.queueId),
    skipped,
  };
}

/** Skips the open list: at a new stop, or (`olderThan`) when it was opened before that time. */
export function skipArrivedList(db: Db, at: Date = new Date(), olderThan?: Date): number {
  const r = db
    .prepare(
      `UPDATE inbound_queue SET status = 'skipped', resolved_at = ?
       WHERE status = 'queued' AND list_number IS NOT NULL AND (? IS NULL OR listed_at < ?)`,
    )
    .run(at.toISOString(), olderThan?.toISOString() ?? null, olderThan?.toISOString() ?? null);
  return Number(r.changes);
}

/** Skips an open list left unanswered for ARRIVED_LIST_TTL_MS. */
export function expireArrivedList(db: Db, now: Date = new Date()): number {
  return skipArrivedList(db, now, new Date(now.getTime() - ARRIVED_LIST_TTL_MS));
}

/** Resolves one queued message (delivered to its session, or dropped at a kill); false when not queued. */
export function resolveInbound(
  db: Db,
  queueId: number,
  status: Exclude<InboundStatus, "queued">,
  at: Date = new Date(),
): boolean {
  const r = db
    .prepare("UPDATE inbound_queue SET status = ?, resolved_at = ? WHERE queue_id = ? AND status = 'queued'")
    .run(status, at.toISOString(), queueId);
  return Number(r.changes) === 1;
}

/**
 * A session's queued messages for the given reasons that no turn has taken, in arrival order (T7 delivers
 * them as one turn).
 */
export function queuedForSession(
  db: Db,
  sessionId: string,
  reasons: readonly InboundReason[] = ["busy", "session_stopped"],
): QueuedInbound[] {
  const marks = reasons.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT * FROM inbound_queue WHERE status = 'queued' AND session_id = ? AND reason IN (${marks})
       AND taken_by IS NULL ORDER BY queue_id`,
    )
    .all(sessionId, ...reasons) as unknown as Row[];
  return rows.map(fromRow);
}

/** Sessions with queued messages of `reason`, the one waiting longest first. */
export function sessionsWithQueued(db: Db, reason: InboundReason): string[] {
  return (
    db
      .prepare(
        `SELECT session_id, min(queue_id) AS first FROM inbound_queue
         WHERE status = 'queued' AND reason = ? AND session_id IS NOT NULL AND taken_by IS NULL
         GROUP BY session_id ORDER BY first`,
      )
      .all(reason) as Array<{ session_id: string }>
  ).map((r) => r.session_id);
}

/**
 * Moves a session's queued messages from one reason to another (a stop: `busy` → `session_stopped`); rows a
 * turn took stay as they are (the turn's end resolves them, G6).
 */
export function requeueForSession(db: Db, sessionId: string, from: InboundReason, to: InboundReason): number {
  const r = db
    .prepare(
      "UPDATE inbound_queue SET reason = ? WHERE status = 'queued' AND session_id = ? AND reason = ? AND list_number IS NULL AND taken_by IS NULL",
    )
    .run(to, sessionId, from);
  return Number(r.changes);
}

/**
 * At a kill switch stop: every `busy` message becomes arrived-while-stopped, for the owner to pick; a job
 * run's own waiting turn is dropped instead (the stop fails that run, G13). Rows a turn took stay (G6).
 */
export function requeueBusyAsStopped(db: Db, at: Date = new Date()): number {
  db.prepare(
    `UPDATE inbound_queue SET status = 'dropped', resolved_at = ?
     WHERE status = 'queued' AND reason = 'busy' AND taken_by IS NULL AND ${JOB_RUN_SQL}`,
  ).run(at.toISOString());
  const r = db
    .prepare(
      "UPDATE inbound_queue SET reason = 'arrived_while_stopped' WHERE status = 'queued' AND reason = 'busy' AND taken_by IS NULL",
    )
    .run();
  return Number(r.changes);
}

/**
 * A killed session's queued messages are dropped, and those its turn took; the count is of the ones that
 * waited (a turn's own messages were already being answered).
 */
export function dropForSession(db: Db, sessionId: string, at: Date = new Date()): number {
  const drop = (taken: boolean) =>
    db
      .prepare(
        `UPDATE inbound_queue SET status = 'dropped', resolved_at = ?
         WHERE status = 'queued' AND session_id = ? AND reason IN ('busy', 'session_stopped', 'taken')
         AND (taken_by IS NOT NULL) = ?`,
      )
      .run(at.toISOString(), sessionId, taken ? 1 : 0);
  drop(true);
  return Number(drop(false).changes);
}

/**
 * A turn takes a queued row (follow-ups §2.7): it stays `queued` until the turn ends. False when the row
 * isn't queued or another turn has it.
 */
export function takeInbound(db: Db, queueId: number, turnId: string, at: Date = new Date()): boolean {
  const r = db
    .prepare(
      // The first take's time is kept across restarts (§2.9): the resume note lists every tool since then.
      `UPDATE inbound_queue SET taken_by = ?, taken_at = coalesce(taken_at, ?), list_number = NULL, listed_at = NULL,
         restarted_by = NULL
       WHERE queue_id = ? AND status = 'queued' AND taken_by IS NULL`,
    )
    .run(turnId, at.toISOString(), queueId);
  return Number(r.changes) === 1;
}

/**
 * A message a turn takes at once (no row yet): a row with the reason `taken`, held by the turn. A row of the
 * same dedup ID that no turn holds (one the owner picked from the away list, say) is opened again for it.
 * Returns the row's ID, or undefined when another turn holds it.
 */
export function enqueueTaken(
  db: Db,
  m: Omit<InboundMessage, "reason"> & { sessionId: string },
  turnId: string,
  at: Date = new Date(),
): number | undefined {
  enqueueInbound(db, { ...m, reason: "taken" });
  const r = db
    .prepare(
      `UPDATE inbound_queue SET status = 'queued', resolved_at = NULL, reason = 'taken', session_id = ?,
         episode_id = coalesce(?, episode_id), payload = ?, list_number = NULL, listed_at = NULL, taken_by = ?,
         taken_at = ?, restarted = 0, restarted_by = NULL, held_at_shutdown = NULL
       WHERE dedup_id = ? AND (taken_by IS NULL OR status <> 'queued')
       RETURNING queue_id`,
    )
    .get(
      m.sessionId,
      m.episodeId ?? null,
      JSON.stringify(m.payload ?? {}),
      turnId,
      at.toISOString(),
      m.dedupId,
    ) as { queue_id: number } | undefined;
  return r?.queue_id;
}

/** The rows a turn took, in arrival order. */
export function takenByTurn(db: Db, turnId: string): QueuedInbound[] {
  const rows = db
    .prepare("SELECT * FROM inbound_queue WHERE status = 'queued' AND taken_by = ? ORDER BY queue_id")
    .all(turnId) as unknown as Row[];
  return rows.map(fromRow);
}

/** The turn ended (any outcome): the rows it took become `status`; how many. */
export function finishTaken(
  db: Db,
  turnId: string,
  status: Exclude<InboundStatus, "queued"> = "handled",
  at: Date = new Date(),
): number {
  const r = db
    .prepare("UPDATE inbound_queue SET status = ?, resolved_at = ? WHERE status = 'queued' AND taken_by = ?")
    .run(status, at.toISOString(), turnId);
  return Number(r.changes);
}

/**
 * A clean shutdown interrupted the turn (upgrade walkthrough §2.9, coordinator G10): its rows stay taken,
 * marked `held_at_shutdown`, and come back at the next start uncounted. A scheduled turn's rows (a job run,
 * a fired follow-up) are resolved `handled` instead: scheduled turns aren't redone.
 */
export function holdTakenAtShutdown(
  db: Db,
  turnId: string,
  at: Date = new Date(),
  scheduled = false,
): { held: number; resolved: number } {
  const iso = at.toISOString();
  const resolved = db
    .prepare(
      `UPDATE inbound_queue SET status = 'handled', resolved_at = ?
       WHERE status = 'queued' AND taken_by = ? AND (? = 1 OR ${SCHEDULED_SQL})`,
    )
    .run(iso, turnId, scheduled ? 1 : 0);
  const held = db
    .prepare(
      "UPDATE inbound_queue SET held_at_shutdown = ? WHERE status = 'queued' AND taken_by = ? AND held_at_shutdown IS NULL",
    )
    .run(iso, turnId);
  return { held: Number(held.changes), resolved: Number(resolved.changes) };
}

export interface ReleasedAtStart {
  /** Rows given back for their session's next turn (both kinds). */
  back: number;
  /** Of those, the ones a clean shutdown kept (uncounted). */
  backShutdown: number;
  dropped: number;
  /** Rows dropped because a crash cut them a second time: each audited and told to the owner. */
  crashedTwice: QueuedInbound[];
}

/**
 * At start (follow-ups Q2; upgrade walkthrough §2.9): rows a turn held when the last fushid ended come
 * back for their session's next turn, `busy`, their `taken_at` kept. A clean shutdown's rows come back
 * uncounted (`restarted_by = shutdown`); a crash's come back once (`restarted`), and a row a crash cuts a
 * second time is dropped, so a message can't keep a crash going. Scheduled turns' rows are resolved, not
 * redone; a stopped session's stay resolved (`handled`), a closed one's are dropped.
 */
export function releaseTakenAtStart(db: Db, at: Date = new Date()): ReleasedAtStart {
  const iso = at.toISOString();
  const taken = "taken_by IS NOT NULL AND status = 'queued'";
  const of = (statuses: string) =>
    `${taken} AND session_id IN (SELECT session_id FROM sessions WHERE status IN (${statuses}))`;
  const crashedTwice = (
    db
      .prepare(
        `SELECT * FROM inbound_queue WHERE ${taken} AND held_at_shutdown IS NULL AND restarted = 1 AND NOT ${SCHEDULED_SQL}
         AND NOT (${of("'closed', 'stopped'")}) ORDER BY queue_id`,
      )
      .all() as unknown as Row[]
  ).map(fromRow);
  db.prepare(
    `UPDATE inbound_queue SET status = 'handled', resolved_at = ? WHERE ${taken} AND ${SCHEDULED_SQL}`,
  ).run(iso);
  const drop = db
    .prepare(
      `UPDATE inbound_queue SET status = 'dropped', resolved_at = ?
       WHERE ${of("'closed'")} OR (${taken} AND held_at_shutdown IS NULL AND restarted = 1)`,
    )
    .run(iso);
  db.prepare(`UPDATE inbound_queue SET status = 'handled', resolved_at = ? WHERE ${of("'stopped'")}`).run(
    iso,
  );
  const shutdown = db
    .prepare(
      `UPDATE inbound_queue SET taken_by = NULL, reason = 'busy', restarted_by = 'shutdown', held_at_shutdown = NULL
       WHERE ${taken} AND held_at_shutdown IS NOT NULL`,
    )
    .run();
  const crash = db
    .prepare(
      `UPDATE inbound_queue SET taken_by = NULL, reason = 'busy', restarted = 1, restarted_by = 'crash' WHERE ${taken}`,
    )
    .run();
  return {
    back: Number(shutdown.changes) + Number(crash.changes),
    backShutdown: Number(shutdown.changes),
    dropped: Number(drop.changes),
    crashedTwice,
  };
}

/** A follow-up released into a running turn's input (§2.2): taken by the turn, with its uuid. */
export function takeFollowup(
  db: Db,
  queueId: number,
  turnId: string,
  uuid: string,
  at: Date = new Date(),
): boolean {
  if (!takeInbound(db, queueId, turnId, at)) return false;
  db.prepare("UPDATE inbound_queue SET uuid = ? WHERE queue_id = ?").run(uuid, queueId);
  return true;
}

/** The session read a follow-up. */
export function markFollowupSeen(db: Db, queueId: number, at: Date = new Date()): void {
  db.prepare("UPDATE inbound_queue SET seen_at = ? WHERE queue_id = ? AND seen_at IS NULL").run(
    at.toISOString(),
    queueId,
  );
}

/**
 * A row a turn took goes back to waiting with `reason` (§2.8: a follow-up an interrupt left unread), for the
 * session's next turn, a `/fushi start`, or the away list.
 */
export function untakeInbound(db: Db, queueId: number, reason: InboundReason): boolean {
  const r = db
    .prepare(
      `UPDATE inbound_queue SET taken_by = NULL, taken_at = NULL, reason = ?
       WHERE queue_id = ? AND status = 'queued' AND taken_by IS NOT NULL`,
    )
    .run(reason, queueId);
  return Number(r.changes) === 1;
}
