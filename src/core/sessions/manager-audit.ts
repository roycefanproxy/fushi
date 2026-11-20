// The session manager's audit and cost records (manager.ts): a follow-up's outcome (`session.followup`),
// each turn's record (`session.turn`, T19) and its share of the process's cost. IDs, kinds and numbers only,
// never text. Each takes the manager's options as the narrow slice below.
import type { SessionRow } from "../registry/index.ts";
import type { FollowUp, Live, SessionManagerOptions, Turn } from "./manager-types.ts";
import { inGroup, profileDef } from "./profile-registry.ts";

/** What the audit functions read of the manager's options. */
export type AuditOptions = Pick<SessionManagerOptions, "audit" | "log">;

/** One `session.followup` row (§2.9) at a follow-up's outcome: IDs and numbers only, never text. */
export function auditFollowup(
  o: AuditOptions,
  live: Live,
  t: Turn,
  f: Pick<FollowUp, "queueId" | "message" | "arrived">,
  decision: "seen" | "next" | "survived" | "unseen" | "adopted",
  reason?: string,
): void {
  try {
    o.audit.write({
      actor: live.sessionId,
      kind: "session.followup",
      decision,
      ...(reason ? { reason } : {}),
      refs: {
        turn: t.id,
        queueId: f.queueId,
        ...(f.message.messageId ? { messageId: f.message.messageId } : {}),
        waitedMs: Math.max(0, Date.now() - f.arrived),
      },
    });
  } catch {}
}

/** This turn's share of the runtime's running cost for the process (a new process starts again). */
export function turnCost(live: Live, total: number | undefined): number | undefined {
  if (total === undefined) return undefined;
  const before = live.costSeen ?? 0;
  live.costSeen = total;
  return total >= before ? total - before : total;
}

/**
 * T19's record of one turn (`session.turn`, docs/m0/walkthroughs/metrics.md): what it was for, whether
 * anything showed in its chat and how soon, how it ended, its work tool calls and its cost. IDs and
 * kinds only, never text. Written after the turn's last beat, so a failure line or a sticker counts.
 */
export function auditTurn(
  o: AuditOptions,
  row: SessionRow,
  t: Turn,
  e: {
    outcome: "ok" | "error" | "interrupted";
    failureKind: string | undefined;
    ms: number;
    cost: number | undefined;
  },
): void {
  const people = t.messages.filter((m) => !m.scheduled && !m.alert && m.sender !== "fushid");
  const first = t.messages[0];
  const scheduled = t.messages.find((m) => m.scheduled)?.scheduled?.kind;
  const addressed = people.some(
    (m) => m.chatKind === "dm" || m.mentionsBot === true || m.quoted?.sender === "fushi",
  );
  const asked = people.reduce<number | undefined>((min, m) => {
    const at = Date.parse(m.receivedAt);
    return Number.isNaN(at) ? min : min === undefined ? at : Math.min(min, at);
  }, undefined);
  // For each follow-up read: its send time to the first thing shown after it was read.
  const followupMs = t.followups.flatMap((f) => {
    const sent = Date.parse(f.message.receivedAt);
    const seen = f.seenAt;
    if (f.state !== "seen" || seen === undefined || Number.isNaN(sent)) return [];
    const after = t.out.shows.find((d) => d.getTime() >= seen);
    return after ? [Math.max(0, after.getTime() - sent)] : [];
  });
  const shown = t.out.shownAt;
  const replyMs =
    shown && asked !== undefined && people.length > 0 ? Math.max(0, shown.getTime() - asked) : undefined;
  try {
    o.audit.write({
      actor: row.sessionId,
      kind: "session.turn",
      decision: e.outcome,
      refs: {
        sessionId: row.sessionId,
        episodeId: row.episodeId,
        chatId: row.chatId,
        profile: row.profile,
        chat:
          first?.chatKind === "dm" || (!first && !inGroup(profileDef(row.profile)))
            ? "dm"
            : (first?.groupKind ?? "team"),
        via: scheduled ?? (people.length > 0 ? "chat" : t.messages.some((m) => m.alert) ? "alert" : "other"),
        messages: people.length,
        addressed,
        ownerAsked: people.some((m) => m.senderIsOwner),
        shown: shown !== undefined,
        ...(replyMs !== undefined ? { replyMs } : {}),
        ...(e.failureKind ? { failure: e.failureKind } : {}),
        tools: t.workTools,
        sent: [...t.out.sentIds],
        turn: t.id,
        followups: t.followups.filter((f) => f.state !== "waiting").length,
        followupsSeen: t.followups.filter((f) => f.state === "seen").length,
        followupsNext: t.next,
        ...(followupMs.length > 0 ? { followupMs } : {}),
        ...(e.cost !== undefined ? { costUsd: Math.round(e.cost * 1e6) / 1e6 } : {}),
        ms: e.ms,
      },
    });
  } catch (err) {
    o.log?.(`session ${row.sessionId}: turn record not written: ${(err as Error).message}`);
  }
}
