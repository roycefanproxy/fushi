// fushid's closed templates (safeguards §4, owner decision 2026-12-11): its own lines with nothing filled
// in, no path, program name, post text, command, pack source, count or session text. A FUSHI message read
// back (`chat_history`, a quote) is clean only when the outbox row that sent it names one of these
// (`fushiLineMark`), so a fresh conversation that reads FUSHI's notices isn't marked by them. The row is
// marked at write time, from `fixedText` alone (the message's `fixed`, checked against the template),
// never by reading text back. Every other line marks as before, and so does a row from before this, or
// one naming a template this release doesn't know (fail closed).
import type { OutboundMessage } from "../adapter/contract.ts";

/**
 * The templates, by ID. Each value must be a literal: a value TypeScript can't pin to one string (a
 * variable, a `${...}` of one) fails the check below, so nothing here can be filled in at run time.
 */
export const FIXED_LINES = {
  /**
   * fushid's line in the owner's DM when a conversation is first marked (safeguards §4 step 4): what
   * still works, then what changed, then how to get a clean chat (and `/fushi fix` for a tool FUSHI
   * diagnosed). It names no source, and `<tool>` is written as is, so it stays clean.
   */
  markNotice:
    "This conversation read outside content. What still works here: your pack tools for metrics, alerts, company tools, code and docs, and reading your team's doc pages. What changed: no web, no shell network, no folder grants, no config, pack or skill changes, and nothing it writes goes to a group on its own. For a clean chat, send `/fushi new`; for a broken tool FUSHI diagnosed, `/fushi fix <tool>`.",
  /** A quote-reply to a message from before the last `/fushi new`: routed without it (the router). */
  quoteBeforeNew:
    "You replied to a message from before /fushi new; I started fresh without it. Say what you need from it.",
  /** A turn stopped at its time limit. */
  timeLimit: "Stopped: time limit.",
  /** What the asker reads once when background work outlives `sessions.backgroundLimitMinutes`. */
  background: "Still working on it in the background…",
  /** The reply path's last word after a reply was blocked too often (`TurnOut`). */
  replyFallback:
    "I can't post my answer here as written: it kept including code or user-level data. Ask the owner if you need the details.",
} as const;

export type FixedLineId = keyof typeof FIXED_LINES;

/** True when `T` is exactly one string: `string` and a pattern such as `a${string}` are not. */
type OneString<T> = Record<never, never> extends Record<T & string, 1> ? false : true;
/** The templates whose value isn't one string: none may be. */
type Open = { [K in FixedLineId]: OneString<(typeof FIXED_LINES)[K]> extends true ? never : K }[FixedLineId];
/** Fails to compile when a template could be filled in at run time. */
export const FIXED_LINES_CLOSED: [Open] extends [never] ? true : never = true;

/** A closed template as a text message: the outbox records its ID on the row it sends it from. */
export type FixedText = { form: "text"; text: string; fixed: FixedLineId };

export function fixedText(id: FixedLineId): FixedText {
  return { form: "text", text: FIXED_LINES[id], fixed: id };
}

/** Whether `id` names a template this release knows (an old row's, or a newer release's, may not). */
export function isFixedLine(id: string): id is FixedLineId {
  return Object.hasOwn(FIXED_LINES, id);
}

/**
 * The template a message goes out as, or undefined: a text message carrying `fixed`, whose text is that
 * template exactly, with nothing added that shows someone's words (a mention shows a person's name).
 */
export function fixedLineOf(m: OutboundMessage): FixedLineId | undefined {
  if (m.form !== "text" || m.fixed === undefined || !isFixedLine(m.fixed)) return undefined;
  if (m.text !== FIXED_LINES[m.fixed]) return undefined;
  if (m.mention !== undefined && m.mention.length > 0) return undefined;
  if (m.strict !== undefined && m.strict !== m.text) return undefined;
  return m.fixed;
}

/** The message as it is stored and sent: without `fixed`, which only the outbox row keeps. */
export function withoutFixed(m: OutboundMessage): OutboundMessage {
  if (m.form !== "text" || m.fixed === undefined) return m;
  const { fixed: _, ...rest } = m;
  return rest;
}
