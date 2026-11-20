// Timed jobs, follow-ups, their runs and the owner's tool logins (T13, registry migrations 1 and 5). The
// scheduler (src/core/scheduler) is the only writer. A job runs at most once per slot: `(job_id, slot)` is
// the primary key of `job_runs`, inserted in the same transaction that moves the job's `next_run_at` on.
import type { Db } from "./db.ts";

export type JobKind = "timed" | "followup";
export type JobStatus = "active" | "paused" | "deleted" | "done";
/** How a job ended (`status: done`): a follow-up fired, timed out, failed, was cancelled or came due while stopped; a timed job passed its end. */
export type JobEnded = "fired" | "timed_out" | "failed" | "cancelled" | "stopped" | "ended";
export type JobPosts = "changed" | "always";
export type RunOutcome = "posted" | "silent" | "skipped" | "failed";
export type SkipReason = "stopped" | "overlap" | "destination" | "missed";

/** A condition follow-up's check: compared in code against the tool's output, never by the model. */
export interface ConditionCheck {
  /** A dot path into the JSON output (`status`, `pipeline.state`, `items.0.state`); absent: the whole output. */
  path?: string;
  op: "equals" | "notEquals" | "in" | "contains" | "exists" | "gte" | "lte" | "textContains";
  value?: unknown;
}

export interface JobCondition {
  /** A manifest tool of the session's profile, by name. */
  tool: string;
  input: Record<string, unknown>;
  check: ConditionCheck;
  everyMinutes: number;
}

export interface JobBudget {
  minutes: number;
  usd: number;
}

export interface JobRow {
  jobId: string;
  kind: JobKind;
  label: string;
  schedule: string;
  timezone: string;
  endsAt: string | undefined;
  task: string;
  destinationChatId: string;
  sessionId: string | undefined;
  budget: Partial<JobBudget>;
  state: unknown;
  status: JobStatus;
  nextRunAt: string | undefined;
  createdAt: string;
  updatedAt: string;
  posts: JobPosts;
  condition: JobCondition | undefined;
  ownerSetUp: boolean;
  originMessageId: string | undefined;
  ended: JobEnded | undefined;
  approvalId: string | undefined;
  createdBy: string;
  lastPostedHash: string | undefined;
  failures: number;
  /** A built-in job (T19): fushid runs this action in code; no session, no model. */
  action: BuiltinAction | undefined;
  /**
   * Safeguards §2.6: the job was seeded by text a session that read outside content wrote (its draft, or a
   * run's state record), and why; its runs start marked. Undefined: clean. Never cleared.
   */
  outsideSource: string | undefined;
}

/** The built-in actions a timed job may run instead of a session (T19: the weekly usage report). */
export type BuiltinAction = "usage_report";

interface Row {
  job_id: string;
  kind: JobKind;
  label: string;
  schedule: string;
  timezone: string;
  ends_at: string | null;
  task: string;
  destination_chat_id: string;
  session_id: string | null;
  budget: string;
  state: string;
  status: JobStatus;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
  posts: JobPosts;
  condition: string | null;
  owner_set_up: number;
  origin_message_id: string | null;
  ended: JobEnded | null;
  approval_id: string | null;
  created_by: string;
  last_posted_hash: string | null;
  failures: number;
  action: BuiltinAction | null;
  outside_source: string | null;
}

const u = <T>(v: T | null): T | undefined => v ?? undefined;

const fromRow = (r: Row): JobRow => ({
  jobId: r.job_id,
  kind: r.kind,
  label: r.label,
  schedule: r.schedule,
  timezone: r.timezone,
  endsAt: u(r.ends_at),
  task: r.task,
  destinationChatId: r.destination_chat_id,
  sessionId: u(r.session_id),
  budget: JSON.parse(r.budget) as Partial<JobBudget>,
  state: JSON.parse(r.state) as unknown,
  status: r.status,
  nextRunAt: u(r.next_run_at),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  posts: r.posts,
  condition: r.condition === null ? undefined : (JSON.parse(r.condition) as JobCondition),
  ownerSetUp: r.owner_set_up === 1,
  originMessageId: u(r.origin_message_id),
  ended: u(r.ended),
  approvalId: u(r.approval_id),
  createdBy: r.created_by,
  lastPostedHash: u(r.last_posted_hash),
  failures: r.failures,
  action: u(r.action),
  outsideSource: u(r.outside_source),
});

export interface NewJob {
  jobId: string;
  kind: JobKind;
  label: string;
  schedule: string;
  timezone: string;
  endsAt?: string;
  task: string;
  destinationChatId: string;
  sessionId?: string;
  budget?: Partial<JobBudget>;
  posts?: JobPosts;
  condition?: JobCondition;
  ownerSetUp: boolean;
  originMessageId?: string;
  approvalId?: string;
  createdBy: string;
  nextRunAt: string | undefined;
  action?: BuiltinAction;
  outsideSource?: string;
  at: Date;
}

export function insertJob(db: Db, j: NewJob): JobRow {
  const at = j.at.toISOString();
  db.prepare(
    `INSERT INTO jobs (job_id, kind, label, schedule, timezone, ends_at, task, destination_chat_id, session_id,
       budget, status, next_run_at, created_at, updated_at, posts, condition, owner_set_up, origin_message_id,
       approval_id, created_by, action, outside_source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    j.jobId,
    j.kind,
    j.label.slice(0, 60),
    j.schedule,
    j.timezone,
    j.endsAt ?? null,
    j.task,
    j.destinationChatId,
    j.sessionId ?? null,
    JSON.stringify(j.budget ?? {}),
    j.nextRunAt ?? null,
    at,
    at,
    j.posts ?? "changed",
    j.condition ? JSON.stringify(j.condition) : null,
    j.ownerSetUp ? 1 : 0,
    j.originMessageId ?? null,
    j.approvalId ?? null,
    j.createdBy,
    j.action ?? null,
    j.outsideSource ?? null,
  );
  return getJob(db, j.jobId) as JobRow;
}

export function getJob(db: Db, jobId: string): JobRow | undefined {
  const r = db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

export interface JobPatch {
  label?: string;
  schedule?: string;
  timezone?: string;
  endsAt?: string | null;
  task?: string;
  destinationChatId?: string;
  budget?: Partial<JobBudget>;
  state?: unknown;
  status?: JobStatus;
  nextRunAt?: string | null;
  posts?: JobPosts;
  ended?: JobEnded | null;
  approvalId?: string;
  lastPostedHash?: string | null;
  failures?: number;
  ownerSetUp?: boolean;
  outsideSource?: string;
}

const COLUMNS: Record<keyof JobPatch, string> = {
  label: "label",
  schedule: "schedule",
  timezone: "timezone",
  endsAt: "ends_at",
  task: "task",
  destinationChatId: "destination_chat_id",
  budget: "budget",
  state: "state",
  status: "status",
  nextRunAt: "next_run_at",
  posts: "posts",
  ended: "ended",
  approvalId: "approval_id",
  lastPostedHash: "last_posted_hash",
  failures: "failures",
  ownerSetUp: "owner_set_up",
  outsideSource: "outside_source",
};

const JSON_COLUMNS = new Set<keyof JobPatch>(["budget", "state"]);

export function updateJob(db: Db, jobId: string, patch: JobPatch, at: Date): JobRow {
  const sets: string[] = ["updated_at = ?"];
  const values: Array<string | number | null> = [at.toISOString()];
  for (const [key, value] of Object.entries(patch) as Array<[keyof JobPatch, unknown]>) {
    if (value === undefined) continue;
    sets.push(`${COLUMNS[key]} = ?`);
    if (JSON_COLUMNS.has(key)) values.push(JSON.stringify(value ?? {}));
    else if (typeof value === "boolean") values.push(value ? 1 : 0);
    else values.push(value as string | number | null);
  }
  db.prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE job_id = ?`).run(...values, jobId);
  const row = getJob(db, jobId);
  if (!row) throw new Error(`no job ${jobId}`);
  return row;
}

/** Active jobs and follow-ups due at `now`, the earliest first. */
export function dueJobs(db: Db, now: Date): JobRow[] {
  return (
    db
      .prepare(
        "SELECT * FROM jobs WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at, job_id",
      )
      .all(now.toISOString()) as unknown as Row[]
  ).map(fromRow);
}

export interface JobListFilter {
  kind?: JobKind | undefined;
  sessionId?: string | undefined;
  /** Deleted and done ones too. */
  all?: boolean;
}

/**
 * Jobs by `next_run_at` (none last), then ID; `after` is the key of the last row of the previous page
 * (`<next_run_at or ~>|<job_id>`).
 */
export function listJobs(db: Db, filter: JobListFilter, after: string | undefined, limit: number): JobRow[] {
  const where: string[] = [];
  const values: Array<string | number> = [];
  if (!filter.all) where.push("status IN ('active', 'paused')");
  if (filter.kind !== undefined) {
    where.push("kind = ?");
    values.push(filter.kind);
  }
  if (filter.sessionId !== undefined) {
    where.push("session_id = ?");
    values.push(filter.sessionId);
  }
  const key = "coalesce(next_run_at, '~')";
  if (after !== undefined) {
    const i = after.indexOf("|");
    const at = after.slice(0, i);
    const id = after.slice(i + 1);
    where.push(`(${key} > ? OR (${key} = ? AND job_id > ?))`);
    values.push(at, at, id);
  }
  const sql = `SELECT * FROM jobs ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY ${key}, job_id LIMIT ?`;
  return (db.prepare(sql).all(...values, limit) as unknown as Row[]).map(fromRow);
}

export function jobListKey(j: JobRow): string {
  return `${j.nextRunAt ?? "~"}|${j.jobId}`;
}

/** A session's follow-ups still waiting to fire. */
export function pendingFollowUps(db: Db, sessionId: string): JobRow[] {
  return (
    db
      .prepare(
        "SELECT * FROM jobs WHERE kind = 'followup' AND session_id = ? AND status = 'active' ORDER BY next_run_at",
      )
      .all(sessionId) as unknown as Row[]
  ).map(fromRow);
}

export function countActiveTimed(db: Db): number {
  return (
    db
      .prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'timed' AND status IN ('active', 'paused')")
      .get() as { n: number }
  ).n;
}

// ---- Runs ----

export interface RunRow {
  jobId: string;
  slot: string;
  startedAt: string;
  finishedAt: string | undefined;
  outcome: RunOutcome | undefined;
  error: string | undefined;
  cost: { usd?: number; ms?: number } | undefined;
  sessionId: string | undefined;
  reason: SkipReason | undefined;
  lateMs: number | undefined;
  manual: boolean;
}

interface RunDbRow {
  job_id: string;
  slot: string;
  started_at: string;
  finished_at: string | null;
  outcome: RunOutcome | null;
  error: string | null;
  cost: string | null;
  session_id: string | null;
  reason: SkipReason | null;
  late_ms: number | null;
  manual: number;
}

const runOf = (r: RunDbRow): RunRow => ({
  jobId: r.job_id,
  slot: r.slot,
  startedAt: r.started_at,
  finishedAt: u(r.finished_at),
  outcome: u(r.outcome),
  error: u(r.error),
  cost: r.cost === null ? undefined : (JSON.parse(r.cost) as RunRow["cost"]),
  sessionId: u(r.session_id),
  reason: u(r.reason),
  lateMs: u(r.late_ms),
  manual: r.manual === 1,
});

/** Starts a run of one slot; false when the slot already has a run (at most once per slot). */
export function insertRun(
  db: Db,
  r: { jobId: string; slot: string; at: Date; lateMs?: number; manual?: boolean },
): boolean {
  const res = db
    .prepare(
      "INSERT OR IGNORE INTO job_runs (job_id, slot, started_at, late_ms, manual) VALUES (?, ?, ?, ?, ?)",
    )
    .run(r.jobId, r.slot, r.at.toISOString(), r.lateMs ?? null, r.manual ? 1 : 0);
  return Number(res.changes) === 1;
}

/** A slot that didn't run (stopped, overlap, destination, missed): a finished `skipped` row; false if it had one. */
export function insertSkippedRun(
  db: Db,
  r: { jobId: string; slot: string; at: Date; reason: SkipReason; error?: string; manual?: boolean },
): boolean {
  const at = r.at.toISOString();
  const res = db
    .prepare(
      `INSERT OR IGNORE INTO job_runs (job_id, slot, started_at, finished_at, outcome, reason, error, manual)
       VALUES (?, ?, ?, ?, 'skipped', ?, ?, ?)`,
    )
    .run(r.jobId, r.slot, at, at, r.reason, r.error ?? null, r.manual ? 1 : 0);
  return Number(res.changes) === 1;
}

export function setRunSession(db: Db, jobId: string, slot: string, sessionId: string): void {
  db.prepare("UPDATE job_runs SET session_id = ? WHERE job_id = ? AND slot = ?").run(sessionId, jobId, slot);
}

/** Ends a run that is still going; false when it had ended already. */
export function finishRun(
  db: Db,
  r: {
    jobId: string;
    slot: string;
    at: Date;
    outcome: RunOutcome;
    error?: string;
    cost?: RunRow["cost"];
  },
): boolean {
  const res = db
    .prepare(
      `UPDATE job_runs SET finished_at = ?, outcome = ?, error = ?, cost = ?
       WHERE job_id = ? AND slot = ? AND finished_at IS NULL`,
    )
    .run(
      r.at.toISOString(),
      r.outcome,
      r.error?.slice(0, 1000) ?? null,
      r.cost ? JSON.stringify(r.cost) : null,
      r.jobId,
      r.slot,
    );
  return Number(res.changes) === 1;
}

export function getRun(db: Db, jobId: string, slot: string): RunRow | undefined {
  const r = db.prepare("SELECT * FROM job_runs WHERE job_id = ? AND slot = ?").get(jobId, slot) as
    | RunDbRow
    | undefined;
  return r ? runOf(r) : undefined;
}

/** Runs still going (no `finished_at`), oldest first. */
export function unfinishedRuns(db: Db, jobId?: string): RunRow[] {
  const rows =
    jobId === undefined
      ? db.prepare("SELECT * FROM job_runs WHERE finished_at IS NULL ORDER BY started_at").all()
      : db.prepare("SELECT * FROM job_runs WHERE finished_at IS NULL AND job_id = ?").all(jobId);
  return (rows as unknown as RunDbRow[]).map(runOf);
}

/**
 * The job's newest finished run (`ran`: only one that ran to the end, posted or silent: the run whose
 * state record a new run starts from).
 */
export function lastRun(db: Db, jobId: string, o: { ran?: boolean } = {}): RunRow | undefined {
  const r = db
    .prepare(
      `SELECT * FROM job_runs WHERE job_id = ? AND finished_at IS NOT NULL${o.ran ? " AND outcome IN ('posted', 'silent')" : ""}
       ORDER BY finished_at DESC, slot DESC LIMIT 1`,
    )
    .get(jobId) as RunDbRow | undefined;
  return r ? runOf(r) : undefined;
}

export function runsOf(db: Db, jobId: string, limit = 50): RunRow[] {
  return (
    db
      .prepare("SELECT * FROM job_runs WHERE job_id = ? ORDER BY slot DESC LIMIT ?")
      .all(jobId, limit) as unknown as RunDbRow[]
  ).map(runOf);
}

export function countRuns(db: Db, jobId: string): number {
  return (db.prepare("SELECT count(*) AS n FROM job_runs WHERE job_id = ?").get(jobId) as { n: number }).n;
}

/** The job a run's session belongs to. */
export function runOfSession(db: Db, sessionId: string): RunRow | undefined {
  const r = db.prepare("SELECT * FROM job_runs WHERE session_id = ? LIMIT 1").get(sessionId) as
    | RunDbRow
    | undefined;
  return r ? runOf(r) : undefined;
}

// ---- Tool logins ----

export interface LoginRow {
  loginId: string;
  loggedInAt: string;
  expiresAt: string;
  recordedBy: string;
  reminded3dAt: string | undefined;
  reminded1dAt: string | undefined;
  expiredAt: string | undefined;
}

export function getLogin(db: Db, loginId: string): LoginRow | undefined {
  const r = db.prepare("SELECT * FROM tool_logins WHERE login_id = ?").get(loginId) as
    | {
        login_id: string;
        logged_in_at: string;
        expires_at: string;
        recorded_by: string;
        reminded_3d_at: string | null;
        reminded_1d_at: string | null;
        expired_at: string | null;
      }
    | undefined;
  return r
    ? {
        loginId: r.login_id,
        loggedInAt: r.logged_in_at,
        expiresAt: r.expires_at,
        recordedBy: r.recorded_by,
        reminded3dAt: u(r.reminded_3d_at),
        reminded1dAt: u(r.reminded_1d_at),
        expiredAt: u(r.expired_at),
      }
    : undefined;
}

/** A fresh login: the reminders start over. */
export function recordLogin(db: Db, l: { loginId: string; at: Date; expiresAt: Date; by: string }): LoginRow {
  db.prepare(
    `INSERT INTO tool_logins (login_id, logged_in_at, expires_at, recorded_by) VALUES (?, ?, ?, ?)
     ON CONFLICT (login_id) DO UPDATE SET logged_in_at = excluded.logged_in_at, expires_at = excluded.expires_at,
       recorded_by = excluded.recorded_by, reminded_3d_at = NULL, reminded_1d_at = NULL, expired_at = NULL`,
  ).run(l.loginId, l.at.toISOString(), l.expiresAt.toISOString(), l.by);
  return getLogin(db, l.loginId) as LoginRow;
}

/** Marks one reminder sent; false when it had been (so it goes once). */
export function markLoginReminded(
  db: Db,
  loginId: string,
  stage: "3d" | "1d" | "expired",
  at: Date,
): boolean {
  const col = stage === "3d" ? "reminded_3d_at" : stage === "1d" ? "reminded_1d_at" : "expired_at";
  const r = db
    .prepare(`UPDATE tool_logins SET ${col} = ? WHERE login_id = ? AND ${col} IS NULL`)
    .run(at.toISOString(), loginId);
  return Number(r.changes) === 1;
}

/** The "no login recorded" notice for one login, once; false when it went already. */
export function markLoginUnrecordedNoticed(db: Db, loginId: string, at: Date): boolean {
  const r = db
    .prepare("INSERT OR IGNORE INTO tool_logins_unrecorded_notice (login_id, noticed_at) VALUES (?, ?)")
    .run(loginId, at.toISOString());
  return Number(r.changes) === 1;
}
