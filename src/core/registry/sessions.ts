// Session rows and their transcript (T7 storage, registry migrations 1, 2 and 7). The session manager
// (src/core/sessions) is the only writer; the console reads them through it.
import type { SessionSummary } from "../../../protocol/v1.ts";

type SessionStatus = SessionSummary["status"];
type SessionTurn = SessionSummary["turn"];

import { type MarkKinds, type OwnerUpload, trustable } from "../risk/outside.ts";
import type { SessionProfile } from "../sessions/profile-registry.ts";
import type { Db } from "./db.ts";

// The profile set is the registry's (src/core/sessions/profile-registry.ts); the column's CHECK pins it.
export type { SessionProfile };
export type Dial = "relaxed" | "light" | "serious";

export interface SessionRow {
  sessionId: string;
  chatId: string;
  episodeId: string;
  sdkSessionId: string | undefined;
  profile: SessionProfile;
  status: SessionStatus;
  turn: SessionTurn;
  label: string;
  topicId: string | undefined;
  rollingSummary: string;
  outsideContent: boolean;
  outsideSources: string[];
  /**
   * What marked it, by kind (owner decision 2026-12-12, migration 35): the owner's uploads and whether
   * anything else did. Undefined for a row from before the column, which counts as something else.
   */
  outsideKinds: MarkKinds | undefined;
  /** The owner's uploads the owner trusted in this session (Trust this): message IDs, who, when; never content. */
  outsideTrusted: TrustedUpload[];
  /**
   * Safeguards §5: the first internal docs the session read through a pack's manifest tool
   * (`privateSource`), or undefined. Clean or not, its own web questions then go on the
   * research card.
   */
  privateRead: string | undefined;
  task: string | undefined;
  deployedCommit: string | undefined;
  briefId: string | undefined;
  repoId: string | undefined;
  worktreePath: string | undefined;
  branch: string | undefined;
  createdAt: string;
  lastActivityAt: string;
  stoppedAt: string | undefined;
  stoppedBy: string | undefined;
  cliPgid: number | undefined;
  /** When its CLI's process started (the orphan check at start compares it to the process now there). */
  cliStartedAt: string | undefined;
  /**
   * The process groups its commands made, with when each was seen (ms), until its process's sweep ended
   * them: a start after a crash ends what is left in them (src/core/process/tree.ts `RunProcesses`), or
   * asks the owner about them (`asked`, the leftover card).
   */
  cliGroups: Array<{ pgid: number; at: number; seen?: number; asked?: number }>;
  model: string | undefined;
  cwd: string | undefined;
  dial: Dial | undefined;
  closedAt: string | undefined;
  /** A job run's session (T13): the job it runs. */
  jobId: string | undefined;
}

interface Row {
  session_id: string;
  chat_id: string;
  episode_id: string;
  sdk_session_id: string | null;
  profile: SessionProfile;
  status: SessionStatus;
  turn: SessionTurn;
  label: string;
  topic_id: string | null;
  rolling_summary: string;
  outside_content: number;
  outside_sources: string;
  outside_kinds: string | null;
  outside_trusted: string | null;
  private_read: string | null;
  task: string | null;
  deployed_commit: string | null;
  brief_id: string | null;
  repo_id: string | null;
  worktree_path: string | null;
  branch: string | null;
  created_at: string;
  last_activity_at: string;
  stopped_at: string | null;
  stopped_by: string | null;
  cli_pgid: number | null;
  cli_started_at: string | null;
  cli_groups: string | null;
  model: string | null;
  cwd: string | null;
  dial: Dial | null;
  closed_at: string | null;
  job_id: string | null;
}

const u = <T>(v: T | null): T | undefined => v ?? undefined;

/**
 * Whether a session row is marked now (safeguards §4): its `outside_content` (which only rises) is set and it
 * holds a source. The owner's Trust this (owner decision 2026-12-12, migration 35) empties the sources, never
 * the column; every other mark writes its source with it.
 */
function markedNow(outsideContent: number, outsideSources: string): boolean {
  if (outsideContent !== 1) return false;
  try {
    const v = JSON.parse(outsideSources) as unknown;
    return !Array.isArray(v) || v.length > 0;
  } catch {
    return true;
  }
}

/** The same, in SQL, for a query over `sessions` (a row with no readable sources counts as marked). */
export const MARKED_NOW_SQL =
  "(outside_content = 1 AND (NOT json_valid(outside_sources) OR json_type(outside_sources) <> 'array' OR json_array_length(outside_sources) > 0))";

/** The messages whose uploads the owner trusted in the conversation, in any of its sessions (Trust this). */
export function trustedInEpisode(db: Db, episodeId: string): Set<string> {
  const rows = db
    .prepare("SELECT outside_trusted FROM sessions WHERE episode_id = ? AND outside_trusted IS NOT NULL")
    .all(episodeId) as Array<{ outside_trusted: string }>;
  const out = new Set<string>();
  for (const r of rows) for (const t of trustedOf(r.outside_trusted)) out.add(t.messageId);
  return out;
}

/**
 * Whether a marked session's every reason is an upload the owner has trusted somewhere in its conversation
 * (Trust this, owner decision 2026-12-12): then it counts as clean for what reads it back or starts from it,
 * though its own row was never changed (an earlier session of the conversation, trusted in a later one).
 * What isn't known by kind never is.
 */
export function trustedAway(
  db: Db,
  episodeId: string,
  sources: readonly string[],
  kindsText: string | null,
): boolean {
  const kinds = kindsOf(kindsText);
  const own = kinds ? trustable({ outside: true, sources, kinds }) : undefined;
  if (!own) return false;
  const trusted = trustedInEpisode(db, episodeId);
  return own.every((u) => trusted.has(u.messageId));
}

/**
 * The profiles of the episode's sessions marked now, its job runs' left out (`/fushi new`'s `closeMarked`):
 * a session whose every reason the owner has trusted in the conversation isn't (`trustedAway`).
 */
export function markedProfilesOfEpisode(db: Db, episodeId: string): SessionProfile[] {
  const rows = db
    .prepare(
      `SELECT profile, outside_sources, outside_kinds FROM sessions WHERE episode_id = ? AND ${MARKED_NOW_SQL} AND job_id IS NULL`,
    )
    .all(episodeId) as Array<{
    profile: SessionProfile;
    outside_sources: string;
    outside_kinds: string | null;
  }>;
  return rows
    .filter((r) => !trustedAway(db, episodeId, JSON.parse(r.outside_sources) as string[], r.outside_kinds))
    .map((r) => r.profile);
}

/** An upload the owner trusted (Trust this, owner decision 2026-12-12): the item, who and when, the card. */
export interface TrustedUpload extends OwnerUpload {
  by: string;
  trustedAt: string;
  cardId: string;
}

const isUpload = (x: unknown): x is OwnerUpload =>
  typeof x === "object" &&
  x !== null &&
  typeof (x as OwnerUpload).messageId === "string" &&
  typeof (x as OwnerUpload).at === "string" &&
  ((x as OwnerUpload).what === "image" || (x as OwnerUpload).what === "file");

/** A JSON list of uploads as fushid writes it, or undefined for anything else (fail closed). */
export function uploadsOf(v: unknown): OwnerUpload[] | undefined {
  if (!Array.isArray(v) || !v.every(isUpload)) return undefined;
  return v.map((x: OwnerUpload) => ({ messageId: x.messageId, at: x.at, what: x.what }));
}

/** The column's kinds, or undefined when it holds none, or anything but what fushid writes (fail closed). */
export function kindsOf(text: string | null): MarkKinds | undefined {
  if (text === null) return undefined;
  try {
    const v = JSON.parse(text) as { uploads?: unknown; other?: unknown };
    const uploads = uploadsOf(v.uploads);
    if (!uploads || typeof v.other !== "boolean") return undefined;
    return { uploads, other: v.other };
  } catch {
    return undefined;
  }
}

function trustedOf(text: string | null): TrustedUpload[] {
  if (text === null) return [];
  try {
    const v = JSON.parse(text) as unknown;
    return Array.isArray(v)
      ? v.filter(
          (x): x is TrustedUpload =>
            isUpload(x) &&
            typeof (x as TrustedUpload).by === "string" &&
            typeof (x as TrustedUpload).trustedAt === "string" &&
            typeof (x as TrustedUpload).cardId === "string",
        )
      : [];
  } catch {
    return [];
  }
}

/** The recorded process groups from their column: whatever isn't a positive pgid with a time is left out. */
function groupsOf(text: string | null): Array<{ pgid: number; at: number; seen?: number; asked?: number }> {
  if (!text) return [];
  try {
    const v = JSON.parse(text) as unknown;
    if (!Array.isArray(v)) return [];
    return v.flatMap((g) =>
      g && Number.isInteger(g.pgid) && g.pgid > 1 && Number.isFinite(g.at)
        ? [
            {
              pgid: g.pgid,
              at: g.at,
              ...(Number.isFinite(g.seen) ? { seen: g.seen } : {}),
              ...(Number.isFinite(g.asked) ? { asked: g.asked } : {}),
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
}

/** Sessions whose commands' process groups are still recorded (a sweep never finished: a crash). */
export function sessionsWithGroups(db: Db): SessionRow[] {
  return (db.prepare("SELECT * FROM sessions WHERE cli_groups IS NOT NULL").all() as unknown as Row[]).map(
    fromRow,
  );
}

const fromRow = (r: Row): SessionRow => ({
  sessionId: r.session_id,
  chatId: r.chat_id,
  episodeId: r.episode_id,
  sdkSessionId: u(r.sdk_session_id),
  profile: r.profile,
  status: r.status,
  turn: r.turn,
  label: r.label,
  topicId: u(r.topic_id),
  rollingSummary: r.rolling_summary,
  outsideContent: markedNow(r.outside_content, r.outside_sources),
  outsideSources: markedNow(r.outside_content, r.outside_sources)
    ? (JSON.parse(r.outside_sources) as string[])
    : [],
  outsideKinds: kindsOf(r.outside_kinds),
  outsideTrusted: trustedOf(r.outside_trusted),
  privateRead: u(r.private_read),
  task: u(r.task),
  deployedCommit: u(r.deployed_commit),
  briefId: u(r.brief_id),
  repoId: u(r.repo_id),
  worktreePath: u(r.worktree_path),
  branch: u(r.branch),
  createdAt: r.created_at,
  lastActivityAt: r.last_activity_at,
  stoppedAt: u(r.stopped_at),
  stoppedBy: u(r.stopped_by),
  cliPgid: u(r.cli_pgid),
  cliStartedAt: u(r.cli_started_at),
  cliGroups: groupsOf(r.cli_groups),
  model: u(r.model),
  cwd: u(r.cwd),
  dial: u(r.dial),
  closedAt: u(r.closed_at),
  jobId: u(r.job_id),
});

export interface NewSession {
  sessionId: string;
  chatId: string;
  episodeId: string;
  profile: SessionProfile;
  label?: string;
  model: string;
  cwd: string;
  dial: Dial;
  rollingSummary?: string;
  topicId?: string;
  briefId?: string;
  repoId?: string;
  worktreePath?: string;
  branch?: string;
  jobId?: string;
  at: Date;
}

export function insertSession(db: Db, s: NewSession): SessionRow {
  const at = s.at.toISOString();
  db.prepare(
    `INSERT INTO sessions (session_id, chat_id, episode_id, profile, status, turn, label, model, cwd, dial,
       rolling_summary, topic_id, brief_id, repo_id, worktree_path, branch, created_at, last_activity_at, job_id)
     VALUES (?, ?, ?, ?, 'active', 'idle', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    s.sessionId,
    s.chatId,
    s.episodeId,
    s.profile,
    s.label ?? "",
    s.model,
    s.cwd,
    s.dial,
    s.rollingSummary ?? "",
    s.topicId ?? null,
    s.briefId ?? null,
    s.repoId ?? null,
    s.worktreePath ?? null,
    s.branch ?? null,
    at,
    at,
    s.jobId ?? null,
  );
  return getSession(db, s.sessionId) as SessionRow;
}

export function getSession(db: Db, sessionId: string): SessionRow | undefined {
  const r = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/**
 * The release a session last ran a turn on (migration 38, owner decision 2026-12-15): undefined for one that
 * never ran a turn since the column came, or that the registry doesn't know.
 */
export function sessionVersion(db: Db, sessionId: string): string | undefined {
  const r = db.prepare("SELECT fushi_version FROM sessions WHERE session_id = ?").get(sessionId) as
    | { fushi_version: string | null }
    | undefined;
  return r?.fushi_version ?? undefined;
}

/** Records the release a session runs a turn on now. */
export function setSessionVersion(db: Db, sessionId: string, version: string): void {
  db.prepare("UPDATE sessions SET fushi_version = ? WHERE session_id = ?").run(version, sessionId);
}

/**
 * A session's outside-content mark as it stands now (safeguards §4): its first source when it is marked,
 * undefined when it is clean. A session the registry doesn't know counts as marked (fail closed). The mark
 * only goes up, so a reader that goes by it for what the session wrote earlier errs only towards marking;
 * the one way down is the owner's Trust this (owner decision 2026-12-12): a session whose every reason is an
 * upload the owner trusted in its conversation, there or in a later session of it, is clean here, so FUSHI's
 * own lines of it, which go by this, read back clean like the conversation that holds them. What else it
 * wrote keeps the mark recorded when it was written.
 */
export function sessionMarkNow(db: Db, sessionId: string): string | undefined {
  const r = db
    .prepare(
      "SELECT episode_id, outside_content, outside_sources, outside_kinds FROM sessions WHERE session_id = ?",
    )
    .get(sessionId) as
    | { episode_id: string; outside_content: number; outside_sources: string; outside_kinds: string | null }
    | undefined;
  if (!r) return "text by a session FUSHI no longer knows";
  if (!markedNow(r.outside_content, r.outside_sources)) return undefined;
  const sources = JSON.parse(r.outside_sources) as string[];
  // Marked only by uploads the owner has since trusted in the conversation, in this session or a later one.
  if (trustedAway(db, r.episode_id, sources, r.outside_kinds)) return undefined;
  return sources[0] ?? "outside content";
}

/** The episode's session that isn't closed, newest first (an episode has at most one open session). */
export function openSessionOfEpisode(db: Db, episodeId: string): SessionRow | undefined {
  const r = db
    .prepare(
      "SELECT * FROM sessions WHERE episode_id = ? AND status <> 'closed' ORDER BY created_at DESC LIMIT 1",
    )
    .get(episodeId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/** The episode's latest session of any status (closed included), newest first. */
export function latestSessionOfEpisode(db: Db, episodeId: string): SessionRow | undefined {
  const r = db
    .prepare("SELECT * FROM sessions WHERE episode_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(episodeId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

export interface SessionPatch {
  sdkSessionId?: string;
  status?: SessionStatus;
  turn?: SessionTurn;
  label?: string;
  rollingSummary?: string;
  outsideContent?: boolean;
  outsideSources?: readonly string[];
  outsideKinds?: MarkKinds;
  outsideTrusted?: readonly TrustedUpload[];
  privateRead?: string;
  task?: string;
  deployedCommit?: string;
  stoppedAt?: string | null;
  stoppedBy?: string | null;
  cliPgid?: number | null;
  cliStartedAt?: string | null;
  cliGroups?: ReadonlyArray<{ pgid: number; at: number; seen?: number; asked?: number }> | null;
  closedAt?: string;
  lastActivityAt?: string;
}

const COLUMNS: Record<keyof SessionPatch, string> = {
  sdkSessionId: "sdk_session_id",
  status: "status",
  turn: "turn",
  label: "label",
  rollingSummary: "rolling_summary",
  outsideContent: "outside_content",
  outsideSources: "outside_sources",
  outsideKinds: "outside_kinds",
  outsideTrusted: "outside_trusted",
  privateRead: "private_read",
  task: "task",
  deployedCommit: "deployed_commit",
  stoppedAt: "stopped_at",
  stoppedBy: "stopped_by",
  cliPgid: "cli_pgid",
  cliStartedAt: "cli_started_at",
  cliGroups: "cli_groups",
  closedAt: "closed_at",
  lastActivityAt: "last_activity_at",
};

/**
 * The session's next turn ID, `<session>:<n>` (follow-ups G13): its `turns` counter, kept in the registry
 * so an ID is never reused across restarts.
 */
export function nextTurnId(db: Db, sessionId: string): string {
  const r = db
    .prepare("UPDATE sessions SET turns = turns + 1 WHERE session_id = ? RETURNING turns")
    .get(sessionId) as { turns: number } | undefined;
  return `${sessionId}:${r?.turns ?? 1}`;
}

export function updateSession(db: Db, sessionId: string, patch: SessionPatch): SessionRow {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [key, value] of Object.entries(patch) as Array<[keyof SessionPatch, unknown]>) {
    if (value === undefined) continue;
    // The column only rises (its trigger): a clean session's write leaves it as it is, 0, or set by a mark
    // the owner's Trust this has since emptied of its sources (migration 35).
    if (key === "outsideContent" && value === false) continue;
    sets.push(`${COLUMNS[key]} = ?`);
    if (typeof value === "boolean") values.push(value ? 1 : 0);
    else if (Array.isArray(value) || (typeof value === "object" && value !== null))
      values.push(JSON.stringify(value));
    else values.push(value as string | number | null);
  }
  if (sets.length > 0) {
    db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE session_id = ?`).run(...values, sessionId);
  }
  const row = getSession(db, sessionId);
  if (!row) throw new Error(`no session ${sessionId}`);
  return row;
}

export interface SessionListFilter {
  chatId?: string | undefined;
  profile?: SessionProfile | undefined;
  status?: SessionStatus | undefined;
}

/** Newest activity first; `after` is the key of the last row of the previous page (`at|id`). */
export function listSessions(
  db: Db,
  filter: SessionListFilter,
  after: { at: string; id: string } | undefined,
  limit: number,
): SessionRow[] {
  const where: string[] = [];
  const values: Array<string | number> = [];
  if (filter.chatId !== undefined) {
    where.push("chat_id = ?");
    values.push(filter.chatId);
  }
  if (filter.profile !== undefined) {
    where.push("profile = ?");
    values.push(filter.profile);
  }
  if (filter.status !== undefined) {
    where.push("status = ?");
    values.push(filter.status);
  }
  if (after) {
    where.push("(last_activity_at < ? OR (last_activity_at = ? AND session_id < ?))");
    values.push(after.at, after.at, after.id);
  }
  const sql = `SELECT * FROM sessions ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY last_activity_at DESC, session_id DESC LIMIT ?`;
  return (db.prepare(sql).all(...values, limit) as unknown as Row[]).map(fromRow);
}

/** Sessions whose row says a turn or a process may be running: what a restart has to tidy up. */
export function liveSessionRows(db: Db): SessionRow[] {
  return (
    db
      .prepare(
        "SELECT * FROM sessions WHERE status = 'active' OR turn IN ('thinking', 'waiting_approval') OR cli_pgid IS NOT NULL",
      )
      .all() as unknown as Row[]
  ).map(fromRow);
}

export interface TranscriptRow {
  entryId: string;
  sessionId: string;
  seq: number;
  role: "user" | "assistant" | "tool";
  name: string | undefined;
  text: string;
  truncated: boolean;
  at: string;
  /** A tool entry's sanitised step label (`describeToolCall`), for the console's step log. */
  step?: string | undefined;
}

/** The next free transcript position of a session. */
export function nextTranscriptSeq(db: Db, sessionId: string): number {
  const r = db.prepare("SELECT max(seq) AS seq FROM transcript WHERE session_id = ?").get(sessionId) as {
    seq: number | null;
  };
  return (r.seq ?? 0) + 1;
}

export function appendTranscript(db: Db, e: TranscriptRow): void {
  db.prepare(
    `INSERT INTO transcript (entry_id, session_id, seq, role, name, text, truncated, at, step)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    e.entryId,
    e.sessionId,
    e.seq,
    e.role,
    e.name ?? null,
    e.text,
    e.truncated ? 1 : 0,
    e.at,
    e.step ?? null,
  );
}

/** The `limit` most recent entries, oldest first, and how many older ones exist. */
export function recentTranscript(
  db: Db,
  sessionId: string,
  limit: number,
): { entries: TranscriptRow[]; omitted: number } {
  const total = (
    db.prepare("SELECT count(*) AS n FROM transcript WHERE session_id = ?").get(sessionId) as { n: number }
  ).n;
  const rows = db
    .prepare(
      "SELECT entry_id, session_id, seq, role, name, text, truncated, at, step FROM transcript WHERE session_id = ? ORDER BY seq DESC LIMIT ?",
    )
    .all(sessionId, limit) as Array<{
    entry_id: string;
    session_id: string;
    seq: number;
    role: TranscriptRow["role"];
    name: string | null;
    text: string;
    truncated: number;
    at: string;
    step: string | null;
  }>;
  const entries = rows.reverse().map((r) => ({
    entryId: r.entry_id,
    sessionId: r.session_id,
    seq: r.seq,
    role: r.role,
    name: r.name ?? undefined,
    text: r.text,
    truncated: r.truncated === 1,
    at: r.at,
    ...(r.step !== null ? { step: r.step } : {}),
  }));
  return { entries, omitted: total - entries.length };
}

/** An episode row for a session to belong to. T6's router creates episodes; fushid-started work uses this. */
export function insertEpisode(
  db: Db,
  e: { episodeId: string; chatId: string; threadId?: string; at: Date },
): void {
  const at = e.at.toISOString();
  db.prepare(
    "INSERT INTO episodes (episode_id, chat_id, thread_id, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?)",
  ).run(e.episodeId, e.chatId, e.threadId ?? null, at, at);
}

export function episodeSummary(db: Db, episodeId: string): string | undefined {
  const r = db.prepare("SELECT summary FROM episodes WHERE episode_id = ?").get(episodeId) as
    | { summary: string }
    | undefined;
  return r?.summary;
}
