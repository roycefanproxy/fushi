// The session manager's free functions (manager.ts): pure helpers over turns, messages and registry rows.
// manager.ts re-exports the ones it exported before (`summaryOf`, `otherWorktreeAdmins`).
import { error, type SessionSummary, type TranscriptEntry } from "../../../protocol/v1.ts";
import { canonicalJson } from "../canonical.ts";
import { HandlerError } from "../protocol/server.ts";
import type { QueuedInbound, SessionRow } from "../registry/index.ts";
import type { Live, Turn } from "./manager-types.ts";
import { isProfile, profileDef } from "./profile-registry.ts";
import type { ComposedTurn } from "./prompt.ts";

/**
 * A `post_to_group` call's identity: the canonical JSON of its target and every field it posts (`text`, or
 * the card's `title`, `summary` and each section's `title` and `body`), so an approval covers exactly one
 * post, whatever its form. Fields the tool doesn't take are left out, as the tool's schema drops them.
 */
export function postKey(input: object): string {
  const i = input as Record<string, unknown>;
  const field = (v: unknown) => (v === undefined ? null : v);
  const sections = Array.isArray(i.sections)
    ? i.sections.map((s) => {
        const o = (typeof s === "object" && s !== null ? s : {}) as Record<string, unknown>;
        return { title: field(o.title), body: field(o.body) };
      })
    : field(i.sections);
  return canonicalJson({
    group: field(i.group),
    text: field(i.text),
    title: field(i.title),
    summary: field(i.summary),
    sections,
  });
}

/** A message's time on the host's clock, `10:01`: the progress card's follow-up lines (never the text). */
export function clockTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "earlier";
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
}

/**
 * Q1: in a group, only these join a running turn: the turn's askers' own messages, an @mention of FUSHI, a
 * quote-reply of FUSHI or of a message of the turn, and an alert (an alert reaches a running episode only
 * on its anchor).
 */
export function groupEligible(t: Turn, m: ComposedTurn): boolean {
  if (m.alert === true || m.mentionsBot === true) return true;
  const askers = new Set(
    t.messages.filter((x) => !x.alert && !x.scheduled && x.sender !== "fushid").map((x) => x.sender),
  );
  if (askers.has(m.sender)) return true;
  if (m.quoted?.sender === "fushi") return true;
  const ids = new Set(t.messages.flatMap((x) => (x.messageId ? [x.messageId] : [])));
  return (m.quoteChain ?? []).some((q) => !q.root && (q.from === "fushi" || ids.has(q.messageId)));
}

/**
 * When the turn's earliest message reached fushid, in epoch milliseconds: the first segment's progress
 * clock. `undefined` (the turn's start counts) when no message carries a readable arrival time.
 */
/** The session's tasks running in the background now. */
export function backgroundCount(live: Live): number {
  let n = 0;
  for (const t of live.tasks.values()) if (t.background) n++;
  return n;
}

/** The images of a turn's messages that can be read, in order, each once. */
/** The stickers a turn shows: its messages' own and those in their text and quotes, once each. */
export function turnStickers(messages: readonly ComposedTurn[]): string[] {
  const out = new Set<string>();
  const scan = (t: string) => {
    for (const m of t.matchAll(/\[sticker ref=([^\]\s]+)\]/g)) out.add(m[1] as string);
  };
  for (const m of messages) {
    if (m.sticker !== undefined) out.add(m.sticker);
    scan(m.text);
    if (m.quoted) scan(m.quoted.text);
    for (const q of m.quoteChain ?? []) scan(q.text);
  }
  return [...out];
}

export function turnImages(messages: readonly ComposedTurn[]): Array<{ ref: string; message: ComposedTurn }> {
  const out: Array<{ ref: string; message: ComposedTurn }> = [];
  const seen = new Set<string>();
  for (const m of messages)
    for (const a of m.attachments ?? []) {
      if (a.kind !== "image" || seen.has(a.ref)) continue;
      seen.add(a.ref);
      out.push({ ref: a.ref, message: m });
    }
  return out;
}

export function arrivedAt(messages: readonly ComposedTurn[]): number | undefined {
  const times = messages.map((m) => Date.parse(m.arrivedAt ?? "")).filter((t) => Number.isFinite(t));
  return times.length > 0 ? Math.min(...times) : undefined;
}

export function turnOf(q: QueuedInbound): ComposedTurn {
  const t = (q.payload as { turn?: ComposedTurn }).turn;
  if (t) return t;
  return {
    dedupId: q.dedupId,
    chatId: q.chatId,
    chatKind: "group",
    sender: q.sender,
    senderIsOwner: false,
    text: q.text,
    receivedAt: q.receivedAt,
    ...(q.alert ? { alert: true } : {}),
  };
}

export function summaryOf(r: SessionRow): SessionSummary {
  return {
    sessionId: r.sessionId,
    chatId: r.chatId,
    episodeId: r.episodeId,
    profile: r.profile,
    status: r.status,
    turn: r.turn,
    label: r.label,
    outsideContent: r.outsideContent,
    ...(r.jobId ? { jobId: r.jobId } : {}),
    updatedAt: r.lastActivityAt,
  };
}

export function toEntry(e: {
  entryId: string;
  at: string;
  role: TranscriptEntry["role"];
  name: string | undefined;
  text: string;
  truncated: boolean;
  step?: string | undefined;
}): TranscriptEntry {
  const out: TranscriptEntry = { entryId: e.entryId, at: e.at, role: e.role, text: e.text };
  if (e.name !== undefined) out.name = e.name;
  if (e.step !== undefined) out.step = e.step;
  if (e.truncated) out.truncated = true;
  return out;
}

export function closedError(sessionId: string): HandlerError {
  return new HandlerError(error("conflict", `session ${sessionId} is closed`, { reason: "closed" }));
}

// The worktree admin folders: in the git write-deny list's module, which reads them for a setup step too.
export { otherWorktreeAdmins, ownWorktreeAdmin } from "../process/git-denies.ts";

/** How the owner reads a session in a line: `coding "split the router"`, `our DM`, `a group thread "…"`. */
export function sessionPlace(row: { profile: string; label?: string | undefined }): string {
  const label = row.label?.trim() ? `"${row.label.trim().slice(0, 60)}"` : undefined;
  // A profile the registry doesn't know reads as a group thread, as before the registry.
  return profileDef(isProfile(row.profile) ? row.profile : "group").place(label);
}
