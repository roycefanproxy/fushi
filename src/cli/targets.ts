// Naming a session, a chat or an approval on the command line (T15, walkthrough §2.2, Q2 and Q3): a
// session by its full ID, an ID prefix of 4 or more characters (with or without `s-`) or words from its
// label; a chat by its ACL handle or a unique part of its name; an approval by its ID or a prefix. More
// than one match: numbered, and asked on a terminal (Enter or anything else cancels), or listed with
// exit 2 without one. The numbers live only in that prompt.
import type { Approval, Chat, SessionSummary } from "../../protocol/v1.ts";
import type { Ctx } from "./context.ts";
import { type ChatIndex, chatLabel, Exit, shortIds } from "./format.ts";

/** Picks one of several matches; throws Exit when there are none or the owner doesn't pick. */
export async function pickOne<T>(
  ctx: Ctx,
  matches: readonly T[],
  o: { noun: string; arg: string; none: string; line: (t: T) => string; hint: string },
): Promise<T> {
  if (matches.length === 1) return matches[0] as T;
  if (matches.length === 0) throw new Exit(1, o.none);
  const lines = [
    `${matches.length} ${o.noun}s match "${o.arg}":`,
    ...matches.map((m, i) => `  ${i + 1}. ${o.line(m)}`),
  ];
  if (!ctx.io.interactive) throw new Exit(2, ...lines, o.hint);
  for (const l of lines) ctx.io.out(l);
  const answer = (await ctx.io.ask(`Which one? [1-${matches.length}] `))?.trim();
  const n = answer && /^\d+$/.test(answer) ? Number(answer) : 0;
  const picked = n >= 1 && n <= matches.length ? matches[n - 1] : undefined;
  if (picked === undefined) throw new Exit(1, "Nothing done.");
  return picked;
}

const idBody = (id: string) => id.replace(/^s-/, "").toLowerCase();

/** The sessions `words` name: an exact ID, then an ID prefix, then label words (every one, any order). */
export function matchSessions(
  sessions: readonly SessionSummary[],
  words: readonly string[],
): SessionSummary[] {
  const arg = words.join(" ").trim();
  const exact = sessions.filter((s) => s.sessionId === arg);
  if (exact.length > 0) return exact;
  if (words.length === 1) {
    const prefix = idBody(arg);
    if (prefix.length >= 4) {
      const byId = sessions.filter((s) => idBody(s.sessionId).startsWith(prefix));
      if (byId.length > 0) return byId;
    }
  }
  const want = words.flatMap((w) => w.toLowerCase().split(/\s+/)).filter((w) => w !== "");
  if (want.length === 0) return [];
  return sessions.filter((s) => {
    const label = s.label.toLowerCase();
    return want.every((w) => label.includes(w));
  });
}

export interface ResolvedSession {
  session: SessionSummary;
  /** The short form of its ID among the sessions looked at. */
  short: string;
  chats: ChatIndex;
}

/** Resolves a session target with `sessions.list`: every status but closed, closed too when `closed`. */
export async function resolveSession(
  ctx: Ctx,
  words: readonly string[],
  o: { closed: boolean },
): Promise<ResolvedSession> {
  const arg = words.join(" ");
  const sessions = await ctx.sessions({}, o.closed);
  const chats = await ctx.chats();
  const short = shortIds(sessions.map((s) => s.sessionId));
  const matches = matchSessions(sessions, words);
  const session = await pickOne(ctx, matches, {
    noun: "session",
    arg,
    none: `No session ${arg}.`,
    line: (s) =>
      `${short.get(s.sessionId)} ${s.label || "(no label)"} (${chatLabel(s.chatId, s.chatName, chats)})`,
    hint: "Name one by its ID.",
  });
  return { session, short: short.get(session.sessionId) ?? session.sessionId, chats };
}

/** The chats `arg` names: its ID, its handle, else every chat whose name contains it (case-insensitive). */
export function matchChats(chats: readonly Chat[], arg: string): Chat[] {
  const a = arg.trim().toLowerCase();
  if (a === "") return [];
  const exact = chats.filter((c) => c.chatId === arg || c.handle?.toLowerCase() === a);
  if (exact.length > 0) return exact;
  return chats.filter((c) => c.name?.toLowerCase().includes(a));
}

export async function resolveChat(ctx: Ctx, arg: string, command: string): Promise<Chat> {
  const index = await ctx.chats();
  return pickOne(ctx, matchChats([...index.values()], arg), {
    noun: "chat",
    arg,
    none: `No chat "${arg}".`,
    line: (c) => `${chatLabel(c.chatId, c.name, index)}${c.handle ? ` (${c.handle})` : ""}`,
    hint: `Name one: ${command} --chat <handle>.`,
  });
}

/** An approval by its ID or an ID prefix (4 or more characters, with or without `a-`) among `approvals`. */
export function matchApprovals(approvals: readonly Approval[], arg: string): Approval[] {
  const exact = approvals.filter((a) => a.approvalId === arg);
  if (exact.length > 0) return exact;
  const body = arg.replace(/^a-/, "").toLowerCase();
  if (body.length < 4) return [];
  return approvals.filter((a) => a.approvalId.replace(/^a-/, "").toLowerCase().startsWith(body));
}
