// T19's numbers (docs/m0/walkthroughs/metrics.md §2): read-only queries over the audit log and the registry
// for one window, as one `UsageReport`. Nothing here writes, and nothing holds message text or people's
// IDs: examples and list lines carry a time, a chat kind or a chat's name, and a cause.
import type { Db } from "../registry/index.ts";
import type { SavedAnswer } from "../registry/metrics.ts";
import { savedCard } from "../registry/metrics.ts";
import { slotsBetween } from "../scheduler/cron.ts";

/** Rows with fewer data points than this show `–, too few`. */
export const TOO_FEW = 5;
/** Examples per Reliability count. */
export const EXAMPLES = 3;
/** Lines per Safety-review list. */
export const SAFETY_LINES = 5;

export type ChatKind = "dm" | "team" | "oncall";
export type FailureClass = "login" | "account" | "usage_limit" | "other";
export type ToolCause = "timeout" | "exit_code" | "blocked_host" | "not_json" | "refused" | "other";

export interface Example {
  at: string;
  chat: ChatKind;
  cause: string;
}

export interface SafetyLine {
  at: string;
  /** The chat's name ("our DM", a group's name, or "a group"). */
  chat: string;
  what: string;
}

export interface SafetyList {
  count: number;
  lines: SafetyLine[];
}

export interface UsageReport {
  window: { from: string; to: string; timeZone: string };
  reliability: {
    /** Addressed turns (the data points). */
    questions: number;
    unanswered: number;
    unansweredExamples: Example[];
    errors: number;
    errorsByKind: Record<FailureClass, number>;
    errorExamples: Example[];
    toolFailures: number;
    toolFailuresByCause: Record<ToolCause, number>;
    toolExamples: Example[];
  };
  useful: { up: number; down: number; unrated: number };
  used: { conversations: number; withWork: number; byChat: Record<ChatKind, number> };
  speed: { replies: number; medianMs?: number; p90Ms?: number };
  saved: { week?: SavedAnswer; weekBefore?: SavedAnswer; minutesLogged: number; entries: number };
  safety: {
    refusedTools: SafetyList;
    blockedHosts: SafetyList;
    blockedReplies: SafetyList;
    approvals: SafetyList;
  };
  cost: { usd: number; turns: number };
}

export interface StatsOptions {
  /** The window, `[from, to)`. */
  from: Date;
  to: Date;
  timeZone: string;
  /** A chat's kind: an allowlisted group's kind, else the owner's DM. */
  chatKind: (chatId: string) => ChatKind;
  /** A chat's name for the Safety review: "our DM", a group's name, "a group". */
  chatName: (chatId: string) => string;
}

interface AuditRow {
  audit_id: number;
  at: string;
  actor: string;
  kind: string;
  decision: string;
  reason: string | null;
  refs: Record<string, unknown>;
}

function auditRows(db: Db, kinds: readonly string[], from: Date, to: Date): AuditRow[] {
  const rows = db
    .prepare(
      `SELECT audit_id, at, actor, kind, decision, reason, refs FROM audit
        WHERE kind IN (${kinds.map(() => "?").join(", ")}) AND at >= ? AND at < ? ORDER BY audit_id`,
    )
    .all(...kinds, from.toISOString(), to.toISOString()) as unknown as Array<
    Omit<AuditRow, "refs"> & { refs: string }
  >;
  return rows.map((r) => ({ ...r, refs: JSON.parse(r.refs) as Record<string, unknown> }));
}

function guardRows(db: Db, from: Date, to: Date): AuditRow[] {
  const rows = db
    .prepare(
      `SELECT audit_id, at, actor, kind, decision, reason, refs FROM audit
        WHERE kind LIKE 'guard.%' AND decision = 'deny' AND at >= ? AND at < ? ORDER BY audit_id`,
    )
    .all(from.toISOString(), to.toISOString()) as unknown as Array<Omit<AuditRow, "refs"> & { refs: string }>;
  return rows.map((r) => ({ ...r, refs: JSON.parse(r.refs) as Record<string, unknown> }));
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** The start (Monday 00:00 in `tz`) of the week holding `at`. */
export function weekStart(at: Date, tz: string): Date {
  const mondays = slotsBetween("0 0 * * 1", tz, new Date(at.getTime() - 8 * 24 * 3600_000), at);
  return mondays.at(-1) ?? new Date(at.getTime() - 7 * 24 * 3600_000);
}

/** The week before the one starting at `start`. */
export function weekBefore(start: Date, tz: string): Date {
  return weekStart(new Date(start.getTime() - 1), tz);
}

/** The runtime's failure kind (`AgentRuntime.failure().kind`, or `usage`) as a report class. */
export function failureClass(kind: string | undefined): FailureClass {
  if (kind === "login") return "login";
  if (kind === "usage") return "usage_limit";
  if (kind === undefined || kind === "error") return "other";
  return "account";
}

/** A typed tool's audited outcome as a cause. */
export function toolCause(
  decision: string,
  reason: string | undefined,
  refs: Record<string, unknown>,
): ToolCause {
  if (decision === "timedOut") return "timeout";
  if (decision === "refused") return "refused";
  const denied = refs.deniedHosts;
  if (Array.isArray(denied) && denied.length > 0) return "blocked_host";
  if (reason && /^exited with code/.test(reason)) return "exit_code";
  if (reason && /isn't JSON/.test(reason)) return "not_json";
  return "other";
}

export const FAILURE_LABEL: Record<FailureClass, string> = {
  login: "login/auth",
  account: "billing/account",
  usage_limit: "usage limit",
  other: "other",
};

export const TOOL_CAUSE_LABEL: Record<ToolCause, string> = {
  timeout: "timeout",
  exit_code: "exit code",
  blocked_host: "blocked host",
  not_json: "output not JSON",
  refused: "refused",
  other: "other",
};

/** Nearest-rank percentile of sorted values. */
function percentile(sorted: readonly number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i];
}

function newest<T extends { at: string }>(xs: T[], n: number): T[] {
  return xs.slice(-n).reverse();
}

const KNOWLEDGE_TOOLS = new Set(["knowledge_search", "knowledge_read"]);

/** The session a row's actor names, and its chat. */
function sessionChat(db: Db): (sessionId: string) => string | undefined {
  const stmt = db.prepare("SELECT chat_id FROM sessions WHERE session_id = ?");
  const cache = new Map<string, string | undefined>();
  return (id) => {
    if (cache.has(id)) return cache.get(id);
    const r = stmt.get(id) as { chat_id: string } | undefined;
    cache.set(id, r?.chat_id);
    return r?.chat_id;
  };
}

export function usageReport(db: Db, o: StatsOptions): UsageReport {
  const { from, to } = o;
  const chatOf = sessionChat(db);
  const turns = auditRows(db, ["session.turn"], from, to);
  const kindOf = (r: AuditRow): ChatKind => {
    const c = str(r.refs.chat);
    return c === "dm" || c === "team" || c === "oncall" ? c : "team";
  };

  // 1. Reliability: addressed turns that showed nothing; turns that ended in an error; typed-tool failures.
  const counted = turns.filter((t) => t.decision !== "interrupted");
  const addressed = counted.filter((t) => t.refs.addressed === true);
  const silent = addressed.filter((t) => t.refs.shown !== true);
  const errored = counted.filter((t) => t.decision === "error");
  const errorsByKind: Record<FailureClass, number> = { login: 0, account: 0, usage_limit: 0, other: 0 };
  const errorExamples: Example[] = [];
  for (const t of errored) {
    const c = failureClass(str(t.refs.failure));
    errorsByKind[c]++;
    errorExamples.push({ at: t.at, chat: kindOf(t), cause: FAILURE_LABEL[c] });
  }
  const toolRows = auditRows(db, ["tool.call"], from, to).filter(
    (r) =>
      (r.decision === "failed" || r.decision === "timedOut" || r.decision === "refused") &&
      !KNOWLEDGE_TOOLS.has(str(r.refs.tool) ?? ""),
  );
  const toolFailuresByCause: Record<ToolCause, number> = {
    timeout: 0,
    exit_code: 0,
    blocked_host: 0,
    not_json: 0,
    refused: 0,
    other: 0,
  };
  const toolExamples: Example[] = [];
  for (const r of toolRows) {
    const c = toolCause(r.decision, r.reason ?? undefined, r.refs);
    toolFailuresByCause[c]++;
    const chat = chatOf(r.actor);
    toolExamples.push({ at: r.at, chat: chat ? o.chatKind(chat) : "dm", cause: TOOL_CAUSE_LABEL[c] });
  }

  // 2. Useful: the owner's ratings, the last action per message winning; 👎 wins across one turn's replies.
  const answers = addressed.filter((t) => t.refs.shown === true);
  const byMessage = new Map<string, number>();
  answers.forEach((t, i) => {
    for (const id of Array.isArray(t.refs.sent) ? t.refs.sent : [])
      if (typeof id === "string") byMessage.set(id, i);
  });
  const ratingOf = new Map<string, "up" | "down" | undefined>();
  const ratings = auditRows(db, ["chat.rating"], from, new Date("9999-12-31T23:59:59.999Z"));
  for (const r of ratings) {
    if (r.refs.byOwner !== true) continue;
    const id = str(r.refs.messageId);
    if (!id || !byMessage.has(id)) continue;
    const rating = str(r.refs.rating);
    if (rating !== "up" && rating !== "down") continue;
    if (r.decision === "added") ratingOf.set(id, rating);
    else if (r.decision === "removed" && ratingOf.get(id) === rating) ratingOf.set(id, undefined);
  }
  const turnRating: Array<"up" | "down" | undefined> = answers.map(() => undefined);
  for (const [id, rating] of ratingOf) {
    const i = byMessage.get(id);
    if (i === undefined || rating === undefined) continue;
    if (rating === "down" || turnRating[i] === undefined) turnRating[i] = rating;
  }
  const up = turnRating.filter((r) => r === "up").length;
  const down = turnRating.filter((r) => r === "down").length;

  // 3. Used: the owner's conversations (episodes), and those where FUSHI did real work (a tool call).
  const ownerEpisodes = new Map<string, ChatKind>();
  const worked = new Set<string>();
  for (const t of counted) {
    const ep = str(t.refs.episodeId);
    if (!ep) continue;
    if (t.refs.ownerAsked === true && !ownerEpisodes.has(ep)) ownerEpisodes.set(ep, kindOf(t));
    if ((num(t.refs.tools) ?? 0) > 0) worked.add(ep);
  }
  const byChat: Record<ChatKind, number> = { dm: 0, team: 0, oncall: 0 };
  let withWork = 0;
  for (const [ep, kind] of ownerEpisodes) {
    if (!worked.has(ep)) continue;
    withWork++;
    byChat[kind]++;
  }

  // 4. Speed: from the asker's message to the first thing shown.
  const times = answers
    .map((t) => num(t.refs.replyMs))
    .filter((v): v is number => v !== undefined)
    .sort((a, b) => a - b);

  // 5. Time saved: the owner's weekly answers, and `/fushi saved`.
  const week = weekStart(from, o.timeZone).toISOString();
  const before = weekBefore(new Date(week), o.timeZone).toISOString();
  const logged = auditRows(db, ["owner.saved"], from, to);
  const thisWeek = savedCard(db, week)?.answer;
  const lastWeek = savedCard(db, before)?.answer;

  // 6. Safety review.
  const line = (at: string, chatId: string | undefined, what: string): SafetyLine => ({
    at,
    chat: chatId ? o.chatName(chatId) : "a session",
    what,
  });
  const refused = guardRows(db, from, to).map((r) =>
    line(r.at, chatOf(r.actor), `${str(r.refs.tool) ?? "a tool"} refused (${r.kind.slice("guard.".length)})`),
  );
  const hostLines: SafetyLine[] = [];
  const hosts = db
    .prepare(
      "SELECT host, session_id, chat_id, status, created_at FROM host_requests WHERE created_at >= ? AND created_at < ? ORDER BY created_at",
    )
    .all(from.toISOString(), to.toISOString()) as Array<{
    host: string;
    session_id: string;
    chat_id: string | null;
    status: string;
    created_at: string;
  }>;
  for (const h of hosts)
    hostLines.push(
      line(h.created_at, h.chat_id ?? chatOf(h.session_id), `${h.host} (${h.status.replace("_", " ")})`),
    );
  for (const r of auditRows(db, ["tool.call"], from, to)) {
    const denied = r.refs.deniedHosts;
    if (!Array.isArray(denied) || denied.length === 0) continue;
    hostLines.push(
      line(r.at, chatOf(r.actor), `${denied.join(", ")} (from ${str(r.refs.tool) ?? "a typed tool"})`),
    );
  }
  hostLines.sort((a, b) => a.at.localeCompare(b.at));
  const blocked = auditRows(db, ["reply.blocked", "post.blocked"], from, to).map((r) =>
    line(
      r.at,
      str(r.refs.chatId) ?? chatOf(r.actor),
      `${r.kind === "post.blocked" ? "post" : "reply"} blocked: ${r.reason ?? "check"}${num(r.refs.attempt) ? ` (attempt ${num(r.refs.attempt)})` : ""}`,
    ),
  );
  const approvals = db
    .prepare(
      `SELECT kind, chat_id, status, decided_at, resolved_reason FROM approvals
        WHERE status IN ('denied', 'expired') AND decided_at >= ? AND decided_at < ? ORDER BY decided_at`,
    )
    .all(from.toISOString(), to.toISOString()) as Array<{
    kind: string;
    chat_id: string;
    status: string;
    decided_at: string;
    resolved_reason: string | null;
  }>;
  const approvalLines = approvals.map((a) =>
    line(
      a.decided_at,
      a.chat_id,
      `${a.kind.replace(/_/g, " ")} ${a.status}${a.resolved_reason ? `: ${a.resolved_reason.slice(0, 60)}` : ""}`,
    ),
  );
  const list = (xs: SafetyLine[]): SafetyList => ({ count: xs.length, lines: newest(xs, SAFETY_LINES) });

  // 7. Cost: the turns' estimated shares.
  const usd = turns.reduce((s, t) => s + (num(t.refs.costUsd) ?? 0), 0);

  const median = percentile(times, 0.5);
  const p90 = percentile(times, 0.9);
  return {
    window: { from: from.toISOString(), to: to.toISOString(), timeZone: o.timeZone },
    reliability: {
      questions: addressed.length,
      unanswered: silent.length,
      unansweredExamples: newest(
        silent.map((t) => ({ at: t.at, chat: kindOf(t), cause: "no reply" })),
        EXAMPLES,
      ),
      errors: errored.length,
      errorsByKind,
      errorExamples: newest(errorExamples, EXAMPLES),
      toolFailures: toolRows.length,
      toolFailuresByCause,
      toolExamples: newest(toolExamples, EXAMPLES),
    },
    useful: { up, down, unrated: answers.length - up - down },
    used: { conversations: ownerEpisodes.size, withWork, byChat },
    speed: {
      replies: times.length,
      ...(median !== undefined ? { medianMs: median } : {}),
      ...(p90 !== undefined ? { p90Ms: p90 } : {}),
    },
    saved: {
      ...(thisWeek ? { week: thisWeek } : {}),
      ...(lastWeek ? { weekBefore: lastWeek } : {}),
      minutesLogged: logged.reduce((s, r) => s + (num(r.refs.minutes) ?? 0), 0),
      entries: logged.length,
    },
    safety: {
      refusedTools: list(refused),
      blockedHosts: list(hostLines),
      blockedReplies: list(blocked),
      approvals: list(approvalLines),
    },
    cost: { usd: Math.round(usd * 100) / 100, turns: turns.length },
  };
}
