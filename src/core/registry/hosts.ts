// Host requests (T7 host access): one row per blocked-host card sent to the owner, and the owner's decision.
// The newest row for a host rate-limits its cards; a session's `allowed_session` rows are its extra hosts.
import type { Db } from "./db.ts";

export type HostRequestStatus = "pending" | "allowed_all" | "allowed_session" | "denied";

export interface HostRequest {
  requestId: string;
  host: string;
  sessionId: string;
  /** The sanitised tool the session used, e.g. `Bash: curl`. */
  source: string;
  createdAt: string;
  chatId?: string;
  messageId?: string;
  status: HostRequestStatus;
  decidedAt?: string;
  decidedBy?: string;
}

interface Row {
  request_id: string;
  host: string;
  session_id: string;
  source: string;
  created_at: string;
  chat_id: string | null;
  message_id: string | null;
  status: HostRequestStatus;
  decided_at: string | null;
  decided_by: string | null;
}

const fromRow = (r: Row): HostRequest => ({
  requestId: r.request_id,
  host: r.host,
  sessionId: r.session_id,
  source: r.source,
  createdAt: r.created_at,
  ...(r.chat_id === null ? {} : { chatId: r.chat_id }),
  ...(r.message_id === null ? {} : { messageId: r.message_id }),
  status: r.status,
  ...(r.decided_at === null ? {} : { decidedAt: r.decided_at }),
  ...(r.decided_by === null ? {} : { decidedBy: r.decided_by }),
});

export function insertHostRequest(
  db: Db,
  r: Pick<HostRequest, "requestId" | "host" | "sessionId" | "source" | "createdAt">,
): void {
  db.prepare(
    "INSERT INTO host_requests (request_id, host, session_id, source, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(r.requestId, r.host, r.sessionId, r.source, r.createdAt);
}

export function setHostRequestCard(db: Db, requestId: string, chatId: string, messageId: string): void {
  db.prepare("UPDATE host_requests SET chat_id = ?, message_id = ? WHERE request_id = ?").run(
    chatId,
    messageId,
    requestId,
  );
}

export function getHostRequest(db: Db, requestId: string): HostRequest | undefined {
  const r = db.prepare("SELECT * FROM host_requests WHERE request_id = ?").get(requestId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/** When the newest card for `host` that reached the owner was made, if any. */
export function lastHostRequestAt(db: Db, host: string): string | undefined {
  const r = db
    .prepare("SELECT max(created_at) AS at FROM host_requests WHERE host = ? AND message_id IS NOT NULL")
    .get(host) as { at: string | null } | undefined;
  return r?.at ?? undefined;
}

/** Records the owner's decision on a pending request; false when it was decided already. */
export function decideHostRequest(
  db: Db,
  requestId: string,
  status: Exclude<HostRequestStatus, "pending">,
  by: string,
  at: Date,
): boolean {
  const r = db
    .prepare(
      "UPDATE host_requests SET status = ?, decided_at = ?, decided_by = ? WHERE request_id = ? AND status = 'pending'",
    )
    .run(status, at.toISOString(), by, requestId);
  return Number(r.changes) === 1;
}

/** Hosts the owner allowed for this session only. */
export function sessionAllowedHosts(db: Db, sessionId: string): string[] {
  return (
    db
      .prepare(
        "SELECT DISTINCT host FROM host_requests WHERE session_id = ? AND status = 'allowed_session' ORDER BY host",
      )
      .all(sessionId) as Array<{ host: string }>
  ).map((r) => r.host);
}
