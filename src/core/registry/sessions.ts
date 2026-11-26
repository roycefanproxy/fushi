// Session rows and their transcript (T7 storage, registry migrations 1, 2 and 7). The session manager
// (src/core/sessions) is the only writer; the console reads them through it.
import type { SessionSummary } from "../../../protocol/v1.ts";

type SessionStatus = SessionSummary["status"];
type SessionTurn = SessionSummary["turn"];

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
  outsideContent: r.outside_content === 1,
  outsideSources: JSON.parse(r.outside_sources) as string[],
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
 * A session's outside-content mark as it stands now (safeguards §4): its first source when it is marked,
 * undefined when it is clean. A session the registry doesn't know counts as marked (fail closed). The mark
 * only goes up, so a reader that goes by it for what the session wrote earlier errs only towards marking.
 */
export function sessionMarkNow(db: Db, sessionId: string): string | undefined {
  const r = db
    .prepare("SELECT outside_content, outside_sources FROM sessions WHERE session_id = ?")
    .get(sessionId) as { outside_content: number; outside_sources: string } | undefined;
  if (!r) return "text by a session FUSHI no longer knows";
  if (r.outside_content !== 1) return undefined;
  return (JSON.parse(r.outside_sources) as string[])[0] ?? "outside content";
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

export interface SessionPatch {
  sdkSessionId?: string;
  status?: SessionStatus;
  turn?: SessionTurn;
  label?: string;
  rollingSummary?: string;
  outsideContent?: boolean;
  outsideSources?: readonly string[];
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
    sets.push(`${COLUMNS[key]} = ?`);
    if (typeof value === "boolean") values.push(value ? 1 : 0);
    else if (Array.isArray(value)) values.push(JSON.stringify(value));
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
