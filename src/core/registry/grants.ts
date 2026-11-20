// Write grants (walkthrough write-scope.md): one request row per grant card sent to the owner, and one
// grant row per tap that granted. Only fushid writes them (the registry folder is on every session's floor),
// and a grant row is made only from a decided request.
import type { Db } from "./db.ts";

export type GrantRequestStatus = "pending" | "session" | "always" | "denied" | "cancelled";
export type GrantScope = "session" | "always";

export interface GrantRequest {
  requestId: string;
  sessionId: string;
  /** The folder the card offers. */
  folder: string;
  /** The path the session wanted to write. */
  target: string;
  /** The sanitised tool, e.g. `Write` or `Bash: tee`. */
  source: string;
  outsideContent: boolean;
  status: GrantRequestStatus;
  reason?: string;
  chatId?: string;
  messageId?: string;
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
}

export interface WriteGrant {
  grantId: string;
  folder: string;
  scope: GrantScope;
  /** The session that asked: a session grant's only session. */
  sessionId: string;
  requestId: string;
  grantedAt: string;
  grantedBy: string;
  revokedAt?: string;
  revokedBy?: string;
  /**
   * The owner trusts the folder's contents (safeguards §4): reading it keeps a session clean, as a
   * `sessions.trustedFolders` entry does. Revoked with the grant.
   */
  trusted?: true;
}

interface RequestRow {
  request_id: string;
  session_id: string;
  folder: string;
  target: string;
  source: string;
  outside_content: number;
  status: GrantRequestStatus;
  reason: string | null;
  chat_id: string | null;
  message_id: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

interface GrantRow {
  grant_id: string;
  folder: string;
  scope: GrantScope;
  session_id: string;
  request_id: string;
  granted_at: string;
  granted_by: string;
  revoked_at: string | null;
  revoked_by: string | null;
  trusted: number;
}

const requestOf = (r: RequestRow): GrantRequest => ({
  requestId: r.request_id,
  sessionId: r.session_id,
  folder: r.folder,
  target: r.target,
  source: r.source,
  outsideContent: r.outside_content === 1,
  status: r.status,
  ...(r.reason === null ? {} : { reason: r.reason }),
  ...(r.chat_id === null ? {} : { chatId: r.chat_id }),
  ...(r.message_id === null ? {} : { messageId: r.message_id }),
  createdAt: r.created_at,
  ...(r.decided_at === null ? {} : { decidedAt: r.decided_at }),
  ...(r.decided_by === null ? {} : { decidedBy: r.decided_by }),
});

const grantOf = (r: GrantRow): WriteGrant => ({
  grantId: r.grant_id,
  folder: r.folder,
  scope: r.scope,
  sessionId: r.session_id,
  requestId: r.request_id,
  grantedAt: r.granted_at,
  grantedBy: r.granted_by,
  ...(r.revoked_at === null ? {} : { revokedAt: r.revoked_at }),
  ...(r.revoked_by === null ? {} : { revokedBy: r.revoked_by }),
  ...(r.trusted === 1 ? { trusted: true as const } : {}),
});

export function insertGrantRequest(
  db: Db,
  r: Pick<
    GrantRequest,
    "requestId" | "sessionId" | "folder" | "target" | "source" | "outsideContent" | "createdAt"
  >,
): void {
  db.prepare(
    `INSERT INTO write_grant_requests (request_id, session_id, folder, target, source, outside_content, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.requestId, r.sessionId, r.folder, r.target, r.source, r.outsideContent ? 1 : 0, r.createdAt);
}

export function setGrantRequestCard(db: Db, requestId: string, chatId: string, messageId: string): void {
  db.prepare("UPDATE write_grant_requests SET chat_id = ?, message_id = ? WHERE request_id = ?").run(
    chatId,
    messageId,
    requestId,
  );
}

export function getGrantRequest(db: Db, requestId: string): GrantRequest | undefined {
  const r = db.prepare("SELECT * FROM write_grant_requests WHERE request_id = ?").get(requestId) as
    | RequestRow
    | undefined;
  return r ? requestOf(r) : undefined;
}

/** The requests still waiting for the owner (all of them, or one session's). */
export function pendingGrantRequests(db: Db, sessionId?: string): GrantRequest[] {
  const rows = (sessionId === undefined
    ? db.prepare("SELECT * FROM write_grant_requests WHERE status = 'pending' ORDER BY created_at").all()
    : db
        .prepare(
          "SELECT * FROM write_grant_requests WHERE status = 'pending' AND session_id = ? ORDER BY created_at",
        )
        .all(sessionId)) as unknown as RequestRow[];
  return rows.map(requestOf);
}

/** Whether the owner said No to `folder` for this session already. */
export function grantDenied(db: Db, sessionId: string, folder: string): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM write_grant_requests WHERE session_id = ? AND folder = ? AND status = 'denied' LIMIT 1",
      )
      .get(sessionId, folder) !== undefined
  );
}

/** Records a request's outcome; false when it was decided already. */
export function decideGrantRequest(
  db: Db,
  requestId: string,
  status: Exclude<GrantRequestStatus, "pending">,
  by: string,
  at: Date,
  reason?: string,
): boolean {
  const r = db
    .prepare(
      `UPDATE write_grant_requests SET status = ?, decided_at = ?, decided_by = ?, reason = ?
       WHERE request_id = ? AND status = 'pending'`,
    )
    .run(status, at.toISOString(), by, reason ?? null, requestId);
  return Number(r.changes) === 1;
}

export function insertWriteGrant(db: Db, g: Omit<WriteGrant, "revokedAt" | "revokedBy">): void {
  db.prepare(
    `INSERT INTO write_grants (grant_id, folder, scope, session_id, request_id, granted_at, granted_by, trusted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(g.grantId, g.folder, g.scope, g.sessionId, g.requestId, g.grantedAt, g.grantedBy, g.trusted ? 1 : 0);
}

/** The grants in force for a session: every always grant, and its own session grants; none revoked. */
export function grantsFor(db: Db, sessionId: string): WriteGrant[] {
  const rows = db
    .prepare(
      `SELECT * FROM write_grants WHERE revoked_at IS NULL AND (scope = 'always' OR session_id = ?)
       ORDER BY granted_at, grant_id`,
    )
    .all(sessionId) as unknown as GrantRow[];
  return rows.map(grantOf);
}

/** Every grant not revoked, oldest first. */
export function liveGrants(db: Db): WriteGrant[] {
  const rows = db
    .prepare("SELECT * FROM write_grants WHERE revoked_at IS NULL ORDER BY granted_at, grant_id")
    .all() as unknown as GrantRow[];
  return rows.map(grantOf);
}

/** Revokes a grant; false when it was revoked already or doesn't exist. */
export function revokeWriteGrant(db: Db, grantId: string, by: string, at: Date): boolean {
  const r = db
    .prepare(
      "UPDATE write_grants SET revoked_at = ?, revoked_by = ? WHERE grant_id = ? AND revoked_at IS NULL",
    )
    .run(at.toISOString(), by, grantId);
  return Number(r.changes) === 1;
}
