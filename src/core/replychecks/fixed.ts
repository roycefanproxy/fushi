// fushid's closed templates (safeguards §4, owner decision 2026-12-11): its own lines with nothing filled
// in, no path, program name, post text, command, pack source, count or session text. A FUSHI message read
// back (`chat_history`, a quote) is clean only when the outbox row that sent it names one of these
// (`fushiLineMark`), so a fresh conversation that reads FUSHI's notices isn't marked by them. The row is
// marked at write time, from `fixedText` alone (the message's `fixed`, checked against the template),
// never by reading text back. Every other line marks as before, and so does a row from before this, or
// one naming a template this release doesn't know (fail closed). A card can be one too (`FIXED_CARDS`, the
// Trust this card, owner decision 2026-12-12): every word on it, its title, text, buttons and final line, is
// one of these lines.
import type { CardButton, OutboundMessage } from "../adapter/contract.ts";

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
    "This conversation read outside content. What still works here: your pack tools for metrics, alerts, company tools, code and docs, and reading your team's doc pages. What changed: no web, no shell network, no folder grants, no config or skill changes or pack installs, and nothing it writes goes to a group on its own; a pack change you ask for is written by FUSHI's pack editor, from your own words. For a clean chat, send `/fushi new`; for a broken tool FUSHI diagnosed, `/fushi fix <tool>`.",
  /**
   * The same line when the conversation keeps its capabilities once marked (owner decision 2026-12-13, the
   * owner's `sessions.ownerDm.whenMarked: keep`): what it keeps, then what still needs the owner (a post to a
   * group on a card, owner decision 2026-12-14). No restart message, and nothing filled in.
   */
  markNoticeKept:
    "This conversation read outside content. It keeps the web, the shell network and your folder grants. Outgoing actions still need you: a post to a group, research questions it writes, memory writes, risky tools and config, pack or skill changes ask you on a card first. For a clean chat, send `/fushi new`.",
  /** A quote-reply to a message from before the last `/fushi new`: routed without it (the router). */
  quoteBeforeNew:
    "You replied to a message from before /fushi new; I started fresh without it. Say what you need from it.",
  /**
   * A card needing the owner's tap that went into a side lane's thread (owner decision 2026-12-13): one line
   * in the chat itself, so it isn't missed. One per kind of lane: nothing is filled in.
   */
  cardInThreadCoding: "A coding session needs your approval: see its thread.",
  cardInThreadJob: "A job run needs your approval: see its thread.",
  cardInThread: "A conversation in a thread needs your approval: see its thread.",
  /**
   * The owner wrote while a call waits on their card (owner decision 2026-12-13): the message waits for the
   * tap; said once per held burst.
   */
  heldForCard: "Waiting on the card above. I'll get to this after you tap it.",
  /** A message arrived in a group thread whose session the owner stopped (never silently restarted or sent to DM). */
  stoppedGroupThread: "This thread's session is stopped. Ask the owner to resume it, or start a new thread.",
  /** Pointer line in a stopped owner DM thread whose message was handed over to the main DM. */
  handedStoppedToMainDm: "This session is stopped. Handed your message to the main DM.",
  /** Pointer line in an ended owner DM coding thread whose message was handed over to the main DM. */
  handedEndedToMainDm: "This session has ended. Handed your message to the main DM.",
  /** Notice in a stopped owner DM thread when the main DM session is also stopped (neither is restarted). */
  bothThreadsStopped:
    "Both this thread's session and the main DM are stopped. Run /fushi start to resume one.",
  /** A turn stopped at its time limit. */
  timeLimit: "Stopped: time limit.",
  /** What the asker reads once when background work outlives `sessions.backgroundLimitMinutes`. */
  background: "Still working on it in the background…",
  /** The reply path's last word after a reply was blocked too often (`TurnOut`). */
  replyFallback:
    "I can't post my answer here as written: it kept including code or user-level data. Ask the owner if you need the details.",
  // The Trust this card (owner decision 2026-12-12, `FIXED_CARDS`): one per upload, each naming its item by
  // replying to the owner's message, never by its name, caption or time, so nothing is filled in.
  trustTitle: "Trust what you sent?",
  trustOne:
    "This conversation is restricted only because of what you sent in it: images or files, each with its own card. This card is for the one it replies to. Once you trust every one, the conversation goes back to clean, with the web, folder grants and posting back.",
  trustActionOne: "Trust the image or file this card replies to",
  trustRisk:
    "FUSHI can't tell whether an image or file carries hidden instructions, such as text in a screenshot. Trust it only if you know what it shows.",
  trustScope:
    "This trusts only what this card covers. Anything this conversation reads later marks it as usual, and notes it saved while restricted stay marked.",
  trustButton: "Trust this",
  trustDone: "Trusted. Notes this chat saved while restricted stay marked.",
  trustPartial:
    "Trusted. This conversation stays restricted until you trust the other images and files you sent.",
  /** Past the cards that wait at once (`TrustCards.offer`): the rest follow as the owner taps. */
  trustMore:
    "More images and files you sent need Trust this than FUSHI shows at once; the next cards come as you answer these.",
  trustStale: "Not trusted: this conversation read something else since this card, so nothing changed.",
  trustStopped: "Not trusted: FUSHI was stopped.",
  trustReplaced: "Replaced by a newer card for this conversation.",
  trustGone: "Not trusted: this conversation has ended or was stopped, so nothing changed.",
} as const;

export type FixedLineId = keyof typeof FIXED_LINES;

/** True when `T` is exactly one string: `string` and a pattern such as `a${string}` are not. */
type OneString<T> = Record<never, never> extends Record<T & string, 1> ? false : true;
/** The templates whose value isn't one string: none may be. */
type Open = { [K in FixedLineId]: OneString<(typeof FIXED_LINES)[K]> extends true ? never : K }[FixedLineId];
/** Fails to compile when a template could be filled in at run time. */
export const FIXED_LINES_CLOSED: [Open] extends [never] ? true : never = true;

/**
 * fushid's closed cards (owner decision 2026-12-12): an approval card whose title, text, action, reasons,
 * buttons and final line are each one of the lines above, by ID. The outbox records the card's ID on its row
 * as it does a line's, so the card reads back clean, before and after the tap.
 */
interface FixedCard {
  title: FixedLineId;
  summary: FixedLineId;
  action: FixedLineId;
  reasons: readonly FixedLineId[];
  buttons: readonly { label: FixedLineId; choice: string; style?: CardButton["style"] }[];
  /** The final lines the card may be edited to (with no buttons). */
  resolved: readonly FixedLineId[];
}

const TRUST_BUTTONS = [{ label: "trustButton", choice: "trust", style: "primary" }] as const;
const TRUST_RESOLVED = [
  "trustDone",
  "trustPartial",
  "trustStale",
  "trustStopped",
  "trustReplaced",
  "trustGone",
] as const;

export const FIXED_CARDS = {
  /** Trust this, for one upload (each upload has its own card). */
  trustOne: {
    title: "trustTitle",
    summary: "trustOne",
    action: "trustActionOne",
    reasons: ["trustRisk", "trustScope"],
    buttons: TRUST_BUTTONS,
    resolved: TRUST_RESOLVED,
  },
} as const satisfies Record<string, FixedCard>;

export type FixedCardId = keyof typeof FIXED_CARDS;

/** Whether `id` names one of fushid's closed cards. */
export function isFixedCard(id: string): id is FixedCardId {
  return Object.hasOwn(FIXED_CARDS, id);
}

/** Whether `id` names a closed template, a line or a card, this release knows (`fushiLineMark`). */
export function isClosedTemplate(id: string): boolean {
  return isFixedLine(id) || isFixedCard(id);
}

/** A closed card as an approval card with its token (unresolved: its buttons, which carry the token). */
export function fixedCard(
  id: FixedCardId,
  token: Extract<OutboundMessage, { form: "approval" }>["token"],
): Extract<OutboundMessage, { form: "approval" }> {
  const c: FixedCard = FIXED_CARDS[id];
  return {
    form: "approval",
    title: FIXED_LINES[c.title],
    summary: FIXED_LINES[c.summary],
    action: FIXED_LINES[c.action],
    reasons: c.reasons.map((r) => FIXED_LINES[r]),
    token,
    buttons: c.buttons.map((b) => ({
      label: FIXED_LINES[b.label],
      choice: b.choice,
      ...(b.style ? { style: b.style } : {}),
    })),
    fixed: id,
  };
}

/** The card a closed card's message is, by its words, buttons and final line exactly; undefined otherwise. */
function fixedCardOf(m: Extract<OutboundMessage, { form: "approval" }>): FixedCardId | undefined {
  if (m.fixed === undefined || !isFixedCard(m.fixed)) return undefined;
  const c: FixedCard = FIXED_CARDS[m.fixed];
  if (m.title !== FIXED_LINES[c.title] || m.summary !== FIXED_LINES[c.summary]) return undefined;
  if (m.action !== FIXED_LINES[c.action]) return undefined;
  if (
    m.reasons.length !== c.reasons.length ||
    m.reasons.some((r, i) => r !== FIXED_LINES[c.reasons[i] as FixedLineId])
  )
    return undefined;
  if (m.resolved === undefined) {
    if (m.buttons.length !== c.buttons.length) return undefined;
    const same = m.buttons.every((b, i) => {
      const t = c.buttons[i];
      return (
        t !== undefined && b.label === FIXED_LINES[t.label] && b.choice === t.choice && b.style === t.style
      );
    });
    return same ? m.fixed : undefined;
  }
  if (m.buttons.length > 0 || !c.resolved.some((r) => FIXED_LINES[r] === m.resolved)) return undefined;
  return m.fixed;
}

/** A closed template as a text message: the outbox records its ID on the row it sends it from. */
export type FixedText = { form: "text"; text: string; fixed: FixedLineId };

/** The "see its thread" line for a card in a lane's thread, by its kind. */
export function cardInThreadLine(kind: "coding" | "job" | "thread"): FixedText {
  return fixedText(
    kind === "coding" ? "cardInThreadCoding" : kind === "job" ? "cardInThreadJob" : "cardInThread",
  );
}

export function fixedText(id: FixedLineId): FixedText {
  return { form: "text", text: FIXED_LINES[id], fixed: id };
}

/** Whether `id` names a template this release knows (an old row's, or a newer release's, may not). */
export function isFixedLine(id: string): id is FixedLineId {
  return Object.hasOwn(FIXED_LINES, id);
}

/**
 * The template a message goes out as, or undefined: a text message carrying `fixed`, whose text is that
 * template exactly, with nothing added that shows someone's words (a mention shows a person's name); or an
 * approval card carrying `fixed`, every word of it the closed card's (`FIXED_CARDS`).
 */
export function fixedLineOf(m: OutboundMessage): FixedLineId | FixedCardId | undefined {
  if (m.form === "approval") return fixedCardOf(m);
  if (m.form !== "text" || m.fixed === undefined || !isFixedLine(m.fixed)) return undefined;
  if (m.text !== FIXED_LINES[m.fixed]) return undefined;
  if (m.mention !== undefined && m.mention.length > 0) return undefined;
  if (m.strict !== undefined && m.strict !== m.text) return undefined;
  return m.fixed;
}

/** The message as it is stored and sent: without `fixed`, which only the outbox row keeps. */
export function withoutFixed(m: OutboundMessage): OutboundMessage {
  if ((m.form !== "text" && m.form !== "approval") || m.fixed === undefined) return m;
  const { fixed: _, ...rest } = m;
  return rest;
}
