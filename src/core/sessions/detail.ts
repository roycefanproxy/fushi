// What `sessions.show` tells beyond the session's row and its transcript page (T15, `fushi sessions show`):
// how many turns it ran, the session card's goal line, the last reply it sent (which may be older than the
// page), and what it waits on. Read from the registry; the session manager adds them to `show()`.
import { type Approval, LAST_REPLY_MAX_CHARS, type SessionDetail } from "../../../protocol/v1.ts";
import { type Db, queuedForSession, type SessionRow } from "../registry/index.ts";
import { REPLY_TOOL } from "./activity.ts";

export type SessionFacts = Pick<SessionDetail, "turns" | "goal" | "lastReply" | "waitingOn">;

/** Reply entries looked at, newest first, for one that went out as text. */
const REPLY_LOOKBACK = 50;

/**
 * A `reply` tool entry is the call's input line (`text: …`, see `inputSummary`) then its result: `sent
 * (message …)` or `edited (message …)` when it went out. Reactions, stickers and refused replies are skipped.
 */
export function replyText(entry: string): string | undefined {
  if (!entry.startsWith("text: ")) return undefined;
  const nl = entry.lastIndexOf("\n");
  if (nl < 0) return undefined;
  if (!/^(?:sent|edited) \(message /.test(entry.slice(nl + 1))) return undefined;
  const text = entry.slice("text: ".length, nl).trim();
  return text === "" ? undefined : text;
}

/** `pending`: the pending approvals as the console shows them (secrets masked), oldest first. */
export function sessionFacts(db: Db, row: SessionRow, pending: readonly Approval[]): SessionFacts {
  const facts: SessionFacts = {
    turns: (
      db
        .prepare("SELECT count(*) AS n FROM transcript WHERE session_id = ? AND role = 'user'")
        .get(row.sessionId) as { n: number }
    ).n,
  };
  if (row.task) facts.goal = row.task;
  const replies = db
    .prepare(
      "SELECT text, at FROM transcript WHERE session_id = ? AND role = 'tool' AND name = ? ORDER BY seq DESC LIMIT ?",
    )
    .all(row.sessionId, REPLY_TOOL, REPLY_LOOKBACK) as Array<{ text: string; at: string }>;
  for (const r of replies) {
    const text = replyText(r.text);
    if (text === undefined) continue;
    facts.lastReply = { at: r.at, text: text.slice(0, LAST_REPLY_MAX_CHARS) };
    break;
  }
  const approval = pending.find((a) => a.sessionId === row.sessionId && a.status === "pending");
  if (approval) {
    facts.waitingOn = { kind: "approval", approvalId: approval.approvalId, summary: approval.action.summary };
  } else {
    const n = queuedForSession(db, row.sessionId, ["busy", "session_stopped"]).length;
    if (n > 0) facts.waitingOn = { kind: "queued", summary: `${n} queued message${n === 1 ? "" : "s"}` };
  }
  return facts;
}
