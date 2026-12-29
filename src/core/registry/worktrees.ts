// Worktree rows (T12, registry migration 10): one per approved brief fushid starts or queues. The coding
// Starter and the worktree code (src/core/workspace) are the only writers; a row is the only thing that lets
// fushid remove a worktree or a local branch. Migration 17 (repo clones): a row's `layout` picks Trees'
// commands (`checkout`: T12's worktree of the owner's `.git`; `clone`: a per-session clone of FUSHI's clone),
// and `keep_ref` names the ref in FUSHI's clone that holds its base. Migration 18 (setup, coordinator §2.9):
// `setup_status` is where the repo's setup steps stand, and `setup_note` (JSON, fushid's own) the run's
// progress and what a card waits on. A row stays `creating` until setup succeeds or the owner starts it anyway.
import { briefMark } from "./carried.ts";
import type { Db } from "./db.ts";
import { sessionMarkNow } from "./sessions.ts";

export type WorktreeState = "queued" | "creating" | "active" | "paused" | "removed" | "kept" | "failed";
export type MrState = "opened" | "merged" | "closed";
export type TreeLayout = "checkout" | "clone";
/**
 * `running` (steps running), `waiting` (a card waits for the owner: failed, or install scripts skipped), `ok`,
 * `skipped` (the owner started it anyway), `none` (the repo declares no setup).
 */
export type SetupStatus = "running" | "waiting" | "ok" | "skipped" | "none";

export interface WorktreeRow {
  worktreeId: string;
  repoId: string;
  briefId: string;
  approvalId: string;
  draftedBy: string | undefined;
  sessionId: string | undefined;
  subject: string;
  path: string;
  branch: string;
  base: string;
  baseCommit: string | undefined;
  state: WorktreeState;
  reason: string | undefined;
  mrUrl: string | undefined;
  mrId: string | undefined;
  mrState: MrState | undefined;
  mrSha: string | undefined;
  /** The MR is a draft (true) or ready for review (false); undefined when not known (migration 39). */
  mrDraft: boolean | undefined;
  mrCheckedAt: string | undefined;
  createdAt: string;
  lastActivityAt: string;
  keepUntil: string | undefined;
  idleCardAt: string | undefined;
  removedAt: string | undefined;
  layout: TreeLayout;
  keepRef: string | undefined;
  setupStatus: SetupStatus | undefined;
  setupNote: string | undefined;
}

interface Row {
  worktree_id: string;
  repo_id: string;
  brief_id: string;
  approval_id: string;
  drafted_by: string | null;
  session_id: string | null;
  subject: string;
  path: string;
  branch: string;
  base: string;
  base_commit: string | null;
  state: WorktreeState;
  reason: string | null;
  mr_url: string | null;
  mr_id: string | null;
  mr_state: MrState | null;
  mr_sha: string | null;
  mr_draft: number | null;
  mr_checked_at: string | null;
  created_at: string;
  last_activity_at: string;
  keep_until: string | null;
  idle_card_at: string | null;
  removed_at: string | null;
  layout: TreeLayout;
  keep_ref: string | null;
  setup_status: SetupStatus | null;
  setup_note: string | null;
}

const u = <T>(v: T | null): T | undefined => v ?? undefined;

const fromRow = (r: Row): WorktreeRow => ({
  worktreeId: r.worktree_id,
  repoId: r.repo_id,
  briefId: r.brief_id,
  approvalId: r.approval_id,
  draftedBy: u(r.drafted_by),
  sessionId: u(r.session_id),
  subject: r.subject,
  path: r.path,
  branch: r.branch,
  base: r.base,
  baseCommit: u(r.base_commit),
  state: r.state,
  reason: u(r.reason),
  mrUrl: u(r.mr_url),
  mrId: u(r.mr_id),
  mrState: u(r.mr_state),
  mrSha: u(r.mr_sha),
  mrDraft: r.mr_draft === null || r.mr_draft === undefined ? undefined : r.mr_draft === 1,
  mrCheckedAt: u(r.mr_checked_at),
  createdAt: r.created_at,
  lastActivityAt: r.last_activity_at,
  keepUntil: u(r.keep_until),
  idleCardAt: u(r.idle_card_at),
  removedAt: u(r.removed_at),
  layout: r.layout,
  keepRef: u(r.keep_ref),
  setupStatus: u(r.setup_status),
  setupNote: u(r.setup_note),
});

/** States in which a row holds its path and branch (git's worktree and branch exist, or may). */
export const HOLDING: readonly WorktreeState[] = ["creating", "active", "paused", "kept"];
/** States of an open coding session's row (or one that waits to start). */
export const OPEN: readonly WorktreeState[] = ["queued", "creating", "active", "paused"];

export interface NewWorktree {
  worktreeId: string;
  repoId: string;
  briefId: string;
  approvalId: string;
  draftedBy?: string;
  subject: string;
  path: string;
  branch: string;
  base: string;
  state: "queued" | "creating";
  at: Date;
  /** Default `clone`: every new row is made from FUSHI's clone (repo-clones.md Q1). */
  layout?: TreeLayout;
}

export function insertWorktree(db: Db, w: NewWorktree): WorktreeRow {
  const at = w.at.toISOString();
  db.prepare(
    `INSERT INTO worktrees (worktree_id, repo_id, brief_id, approval_id, drafted_by, subject, path, branch, base,
       state, created_at, last_activity_at, layout) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    w.worktreeId,
    w.repoId,
    w.briefId,
    w.approvalId,
    w.draftedBy ?? null,
    w.subject,
    w.path,
    w.branch,
    w.base,
    w.state,
    at,
    at,
    w.layout ?? "clone",
  );
  return getWorktree(db, w.worktreeId) as WorktreeRow;
}

export function getWorktree(db: Db, worktreeId: string): WorktreeRow | undefined {
  const r = db.prepare("SELECT * FROM worktrees WHERE worktree_id = ?").get(worktreeId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

export function worktreeOfSession(db: Db, sessionId: string): WorktreeRow | undefined {
  const r = db
    .prepare("SELECT * FROM worktrees WHERE session_id = ? ORDER BY created_at DESC LIMIT 1")
    .get(sessionId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

export function worktreesIn(db: Db, states: readonly WorktreeState[]): WorktreeRow[] {
  const marks = states.map(() => "?").join(", ");
  return (
    db
      .prepare(`SELECT * FROM worktrees WHERE state IN (${marks}) ORDER BY created_at, worktree_id`)
      .all(...states) as unknown as Row[]
  ).map(fromRow);
}

/** Whether a branch or a path of this repo is held by a row (an earlier attempt, a kept worktree). */
export function worktreeTaken(db: Db, repoId: string, branch: string, path: string): boolean {
  const marks = HOLDING.map(() => "?").join(", ");
  return (
    db
      .prepare(
        `SELECT 1 FROM worktrees WHERE state IN (${marks}) AND ((repo_id = ? AND branch = ?) OR path = ?) LIMIT 1`,
      )
      .get(...HOLDING, repoId, branch, path) !== undefined
  );
}

export interface WorktreePatch {
  sessionId?: string;
  path?: string;
  branch?: string;
  subject?: string;
  baseCommit?: string;
  state?: WorktreeState;
  reason?: string | null;
  mrUrl?: string;
  mrId?: string | null;
  mrState?: MrState;
  mrSha?: string | null;
  mrDraft?: boolean | null;
  mrCheckedAt?: string;
  lastActivityAt?: string;
  keepUntil?: string | null;
  idleCardAt?: string | null;
  removedAt?: string;
  keepRef?: string | null;
  setupStatus?: SetupStatus | null;
  setupNote?: string | null;
}

const COLUMNS: Record<keyof WorktreePatch, string> = {
  sessionId: "session_id",
  path: "path",
  branch: "branch",
  subject: "subject",
  baseCommit: "base_commit",
  state: "state",
  reason: "reason",
  mrUrl: "mr_url",
  mrId: "mr_id",
  mrState: "mr_state",
  mrSha: "mr_sha",
  mrDraft: "mr_draft",
  mrCheckedAt: "mr_checked_at",
  lastActivityAt: "last_activity_at",
  keepUntil: "keep_until",
  idleCardAt: "idle_card_at",
  removedAt: "removed_at",
  keepRef: "keep_ref",
  setupStatus: "setup_status",
  setupNote: "setup_note",
};

export function updateWorktree(db: Db, worktreeId: string, patch: WorktreePatch): WorktreeRow {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [key, value] of Object.entries(patch) as Array<[keyof WorktreePatch, string | boolean | null]>) {
    if (value === undefined) continue;
    sets.push(`${COLUMNS[key]} = ?`);
    values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
  }
  if (sets.length > 0)
    db.prepare(`UPDATE worktrees SET ${sets.join(", ")} WHERE worktree_id = ?`).run(...values, worktreeId);
  const row = getWorktree(db, worktreeId);
  if (!row) throw new Error(`no worktree ${worktreeId}`);
  return row;
}

/** The layout of the newest row holding `path` (a coding session's tree); `checkout` when none does. */
export function layoutAt(db: Db, path: string): TreeLayout {
  const r = db
    .prepare("SELECT layout FROM worktrees WHERE path = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(path) as { layout: TreeLayout } | undefined;
  return r?.layout ?? "checkout";
}

/** Why a session closed (T12): written once, with the close. */
export function setCloseReason(db: Db, sessionId: string, reason: string): void {
  db.prepare("UPDATE sessions SET close_reason = ? WHERE session_id = ? AND close_reason IS NULL").run(
    reason.slice(0, 40),
    sessionId,
  );
}

export function closeReasonOf(db: Db, sessionId: string): string | undefined {
  const r = db.prepare("SELECT close_reason FROM sessions WHERE session_id = ?").get(sessionId) as
    | { close_reason: string | null }
    | undefined;
  return r?.close_reason ?? undefined;
}

const MAX_CLEAN_COMMITS = 2000;

/**
 * Records a commit SHA created cleanly via fushid's locked `commit` tool on `worktreeId` so `repo_status`
 * remembers vouched commits across fushid restarts (migration 41, V4).
 */
export function recordCleanCommit(db: Db, worktreeId: string, sha: string): void {
  const existing = cleanCommitsOfWorktree(db, worktreeId);
  if (existing.has(sha)) return;
  const list = [...existing, sha];
  if (list.length > MAX_CLEAN_COMMITS) list.splice(0, list.length - MAX_CLEAN_COMMITS);
  db.prepare("UPDATE worktrees SET clean_commits = ? WHERE worktree_id = ?").run(
    JSON.stringify(list),
    worktreeId,
  );
}

/** Returns the set of commit SHAs recorded as clean for `worktreeId` (migration 41, V4). */
export function cleanCommitsOfWorktree(db: Db, worktreeId: string): Set<string> {
  const r = db.prepare("SELECT clean_commits FROM worktrees WHERE worktree_id = ?").get(worktreeId) as
    | { clean_commits: string | null }
    | undefined;
  if (!r?.clean_commits) return new Set();
  try {
    const parsed = JSON.parse(r.clean_commits) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === "string"));
  } catch {
    return new Set();
  }
}

/**
 * A safe, single-line title for a thread/coding session note shown in the owner's main DM. Never reads text
 * a marked session itself wrote (`session.label`, `rollingSummary`, `ep.summary`, or `ep.label` — which
 * `EpisodeRefresher` can overwrite from a session's last reply). For coding sessions, reads immutable
 * owner-approved brief/worktree fields only when the brief itself was drafted clean.
 */
export function cleanBriefTitle(
  db: Db,
  ep: { origin: string; label: string },
  session: { sessionId: string; briefId?: string | undefined } | undefined,
  marked: boolean,
): string | undefined {
  const cleanLine = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    const s = raw
      .replace(/^Coding:\s*/i, "")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/["<>]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!s) return undefined;
    return s.length > 60 ? `${s.slice(0, 59)}…` : s;
  };

  if (ep.origin === "coding" && session) {
    const wt = worktreeOfSession(db, session.sessionId);
    const briefId = session.briefId ?? wt?.briefId;
    const wtMarked = wt ? briefMark(db, wt.approvalId) !== undefined : false;
    if (briefId) {
      const brief = db
        .prepare("SELECT scope, drafted_by_session_id FROM briefs WHERE brief_id = ?")
        .get(briefId) as { scope: string; drafted_by_session_id: string | null } | undefined;
      const drafter = brief?.drafted_by_session_id ?? null;
      const drafterMarked = drafter !== null && sessionMarkNow(db, drafter) !== undefined;
      const traceable = wt !== undefined || drafter !== null;
      if (!wtMarked && !drafterMarked && (!marked || traceable)) {
        const fromWt = cleanLine(wt?.subject);
        if (fromWt) return fromWt;
        const fromBrief = cleanLine(brief?.scope);
        if (fromBrief) return fromBrief;
      }
      return undefined;
    }
    if (wt && !wtMarked) {
      const fromWt = cleanLine(wt.subject);
      if (fromWt) return fromWt;
    }
  }
  if (marked) return undefined;
  return cleanLine(ep.label);
}
