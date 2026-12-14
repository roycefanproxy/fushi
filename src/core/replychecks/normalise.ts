// A text the owner sends on as written, normalised (safeguards §2.5): `/fushi send`'s forward, `/fushi
// research`'s question, and a post to a group from a conversation that read outside content, which the owner
// approves on its card (owner decision 2026-12-14). Characters the owner can't see are removed, so nothing
// hidden rides along with what they read. Pure.
import { stripLinkQueries } from "./links.ts";

/** Unicode format characters (zero-width spaces and joiners, bidi controls, tag characters) and variation selectors. */
const INVISIBLE = /\p{Cf}|\p{Variation_Selector}/gu;
/** Unicode spaces other than the plain one, and the line and paragraph separators. */
const SPACES = /[\p{Zs}]/gu;
const LINE_BREAKS = /\u2028|\u2029/g;
/** A markdown link: its text and its http(s) target. */
const MD_LINK = /\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/g;

/**
 * A forwarded text as it goes out: invisible characters removed, every Unicode space a plain space, a
 * markdown link whose text isn't its URL shown as `text (URL)`, then link query strings and fragments
 * stripped. Nothing else changes. Pure.
 */
export function normaliseForward(text: string, extraLinks?: (text: string) => readonly string[]): string {
  const plain = text.replace(INVISIBLE, "").replace(SPACES, " ").replace(LINE_BREAKS, "\n");
  const shown = plain.replace(MD_LINK, (_whole, label: string, url: string) =>
    label.trim() === "" || label.trim() === url ? url : `${label} (${url})`,
  );
  return stripLinkQueries(shown, extraLinks).text;
}
