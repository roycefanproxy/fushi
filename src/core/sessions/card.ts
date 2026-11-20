// The session card (§13 Surviving compaction): the session's facts, generated from the registry, at most
// 2 KiB. The SessionStart hook injects it at startup, on resume and after every compaction, so it is exact,
// never a summary of a summary. It is not memory: it belongs to one session.
import type { Db, SessionRow } from "../registry/index.ts";
import { profileDef } from "./profile-registry.ts";

export const CARD_MAX_BYTES = 2048;

export interface CardFacts {
  session: SessionRow;
  chatName?: string;
  /** "the owner only", or "everyone in <chat>, N members". */
  audience: string;
  /** Open approvals of this session, by ID and summary. */
  openApprovals?: ReadonlyArray<{ approvalId: string; summary: string }>;
  /** Coding sessions: the brief's hash. */
  briefHash?: string;
  /** More facts (T14: the privileged-read marks). */
  extraLines?: readonly string[];
  /** The topic the session's conversation is part of (T11): `T3 ALR-88123 (incident, open)`. */
  topic?: string;
}

export function buildCard(f: CardFacts): string {
  const s = f.session;
  const lines = [
    `Session ${s.sessionId} · episode ${s.episodeId}`,
    `Chat: ${f.chatName ? `"${f.chatName}" ` : ""}${s.chatId} · profile ${s.profile}`,
    `Audience: ${f.audience}`,
    `Dial: ${s.dial ?? "relaxed"}`,
    `Outside content: ${s.outsideContent ? `yes (${s.outsideSources.slice(0, 3).join("; ")})` : "no"}`,
  ];
  // The episode's label is the thread's; a topic is a real, shared one (T11).
  if (s.label) lines.push(`Thread: ${s.label}`);
  if (f.topic) lines.push(`Topic: ${f.topic}`);
  if (s.task) lines.push(`Task (this session only): ${s.task}`);
  if (s.deployedCommit) lines.push(`Deployed commit: ${s.deployedCommit}`);
  if (profileDef(s.profile).kind === "coding") {
    lines.push(`Repo: ${s.repoId ?? "?"} · worktree ${s.worktreePath ?? "?"} · branch ${s.branch ?? "?"}`);
    lines.push(`Brief: ${s.briefId ?? "?"}${f.briefHash ? ` (hash ${f.briefHash.slice(0, 12)})` : ""}`);
  }
  for (const a of f.openApprovals ?? []) lines.push(`Waiting for the owner: ${a.approvalId} ${a.summary}`);
  lines.push(...(f.extraLines ?? []));
  return fit(lines.join("\n"));
}

function fit(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= CARD_MAX_BYTES) return text;
  let cut = text;
  while (Buffer.byteLength(`${cut}…`, "utf8") > CARD_MAX_BYTES) cut = cut.slice(0, -16);
  return `${cut}…`;
}

/** The card's facts as the registry has them now. */
export function cardFromRegistry(
  db: Db,
  session: SessionRow,
  extra: { chatName?: string; audience: string; extraLines?: readonly string[] },
): string {
  const approvals = db
    .prepare(
      "SELECT approval_id, reason FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY requested_at",
    )
    .all(session.sessionId) as Array<{ approval_id: string; reason: string }>;
  const brief =
    session.briefId === undefined
      ? undefined
      : (db.prepare("SELECT hash FROM briefs WHERE brief_id = ?").get(session.briefId) as
          | { hash: string }
          | undefined);
  const topic = topicLine(db, session.topicId);
  return buildCard({
    session,
    ...(extra.chatName === undefined ? {} : { chatName: extra.chatName }),
    audience: extra.audience,
    openApprovals: approvals.map((a) => ({ approvalId: a.approval_id, summary: a.reason })),
    ...(brief ? { briefHash: brief.hash } : {}),
    ...(extra.extraLines ? { extraLines: extra.extraLines } : {}),
    ...(topic ? { topic } : {}),
  });
}

/** The live topic a session's topic ID redirects to, as the card names it. */
function topicLine(db: Db, topicId: string | undefined): string | undefined {
  let id = topicId;
  for (let i = 0; id && i < 20; i++) {
    const r = db
      .prepare(
        "SELECT topic_id, title, kind, status, merged_into, archived_at FROM topics WHERE topic_id = ?",
      )
      .get(id) as
      | {
          topic_id: string;
          title: string;
          kind: string;
          status: string;
          merged_into: string | null;
          archived_at: string | null;
        }
      | undefined;
    if (!r) return undefined;
    if (r.merged_into) {
      id = r.merged_into;
      continue;
    }
    if (r.archived_at) return undefined;
    const status = r.kind === "project" && r.status === "resolved" ? "done" : r.status;
    return `${r.topic_id} ${r.title} (${r.kind}, ${status})`;
  }
  return undefined;
}
