// Every text field of a message a session wrote (safeguards §2.4, §2.5): the one list the reply checks, the
// link stripping and `/fushi send`'s normalisation and secret check read, so a field added to a form can't
// be missed by one of them. A `text` message has its text; a `details` card its title, summary and every
// section's title and body, in that order. Also what `post_to_group` sends: a text, or a card.
import type { OutboundMessage } from "../adapter/contract.ts";

/** A message a session writes: plain text, or a `details` card. */
export type SessionText =
  | { form: "text"; text: string }
  | { form: "details"; title: string; summary: string; sections: { title: string; body: string }[] };

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** Fails to compile when the adapter contract's `details` form gains a field this list doesn't know. */
export const DETAILS_FIELDS_KNOWN: Same<
  keyof Extract<OutboundMessage, { form: "details" }>,
  keyof Extract<SessionText, { form: "details" }>
> = true;

/** Every text field of `m`, in the order the message shows them. */
export function textFields(m: SessionText): string[] {
  return m.form === "text" ? [m.text] : [m.title, m.summary, ...m.sections.flatMap((s) => [s.title, s.body])];
}

/** Every text field joined by newlines, so each field starts a line (the checks read it line by line). */
export function joinedText(m: SessionText): string {
  return textFields(m).join("\n");
}

/**
 * The message with `f` applied to every text field. Only the form and its text fields are kept: anything
 * else the value carries (a `mention` list) is dropped, since only fushid sets it.
 */
export function mapText(m: SessionText, f: (text: string) => string): SessionText {
  return m.form === "text"
    ? { form: "text", text: f(m.text) }
    : {
        form: "details",
        title: f(m.title),
        summary: f(m.summary),
        sections: m.sections.map((s) => ({ title: f(s.title), body: f(s.body) })),
      };
}

// ─── `post_to_group`: a text, or a card ───────────────────────────────────────

/**
 * The most characters a card post holds, its title, summary and every section's title and body together:
 * the core's policy, which keeps the whole card readable on the knowledge hold's approval card (whose action
 * shows at most 4,000 characters). A card over it is refused, never cut. Whether the platform takes the
 * rendered card is the adapter's to say (`ChatAdapter.fits`), asked before the post goes.
 */
export const POST_CARD_MAX_CHARS = 3_000;
/** The most sections a card post has. */
export const POST_CARD_SECTIONS_MAX = 10;

/** What `post_to_group` takes: `text`, or a card (`title`, `summary`, optional `sections`). */
export interface PostRequest {
  group: string;
  text?: string | undefined;
  title?: string | undefined;
  summary?: string | undefined;
  sections?: { title: string; body: string }[] | undefined;
}

/** A card post's characters: every text field together. */
export function cardChars(m: SessionText): number {
  return textFields(m).reduce((n, t) => n + t.length, 0);
}

/**
 * The message a post sends: `text` as a text message, or `title`, `summary` and `sections` as a `details`
 * card (the form a session's `details` reply takes). Never both; a card over POST_CARD_MAX_CHARS or with
 * more than POST_CARD_SECTIONS_MAX sections is refused, never cut. Fields are trimmed.
 */
export function postMessage(
  req: Omit<PostRequest, "group">,
): { ok: true; message: SessionText } | { ok: false; reason: string } {
  const card = req.title !== undefined || req.summary !== undefined || req.sections !== undefined;
  if (!card) {
    const text = (req.text ?? "").trim();
    return text === ""
      ? { ok: false, reason: "a post needs `text`" }
      : { ok: true, message: { form: "text", text } };
  }
  if (req.text !== undefined)
    return {
      ok: false,
      reason: "a post is either `text` or a card (`title`, `summary`, `sections`), not both",
    };
  const title = (req.title ?? "").trim();
  const summary = (req.summary ?? "").trim();
  if (title === "" || summary === "") return { ok: false, reason: "a card post needs `title` and `summary`" };
  const sections = (req.sections ?? []).map((s) => ({ title: s.title.trim(), body: s.body.trim() }));
  if (sections.length > POST_CARD_SECTIONS_MAX)
    return { ok: false, reason: `a card post has at most ${POST_CARD_SECTIONS_MAX} sections` };
  if (sections.some((s) => s.title === "" || s.body === ""))
    return { ok: false, reason: "each section needs a `title` and a `body`" };
  const message: SessionText = { form: "details", title, summary, sections };
  const chars = cardChars(message);
  if (chars > POST_CARD_MAX_CHARS)
    return {
      ok: false,
      reason: `this card has ${chars} characters; a card post holds at most ${POST_CARD_MAX_CHARS} (title, summary and sections together). Shorten it, or post it as more than one card`,
    };
  return { ok: true, message };
}

/** A post's message as plain lines, the way the knowledge hold's card shows it: every field, whole. */
export function postPreview(m: SessionText): string {
  if (m.form === "text") return m.text;
  return [
    `Title: ${m.title}`,
    `Summary: ${m.summary}`,
    ...m.sections.map((s, i) => `Section ${i + 1}: ${s.title}\n${s.body}`),
  ].join("\n\n");
}
