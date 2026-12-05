// Writing text out so it shows as it is: invisible characters (and, for a name, line breaks and tabs) as
// `\u{…}`, and a cut that never splits a surrogate pair. A leaf module (no imports): the pack card
// (./card.ts), the owner's notices (./refusal-notice.ts, ./load.ts) and the `fushi` command's lines that
// print a pack's own text (src/cli) all use it.

/**
 * Characters a card can't show as they are: format characters (zero-width ones, bidi controls, tag
 * characters), controls other than tab, LF and CR, private-use characters, line and paragraph separators,
 * and the supplementary variation selectors. A model reads them; an owner doesn't see them.
 */
const INVISIBLE = /[\p{Cf}\p{Co}\p{Zl}\p{Zp}]|[\u{E0100}-\u{E01EF}]|(?![\t\n\r])\p{Cc}/u;
const INVISIBLE_ALL = new RegExp(INVISIBLE.source, "gu");

/** The first invisible character in `text`: its line (1-based) and code point; undefined when none. */
export function invisibleIn(text: string): { line: number; code: string } | undefined {
  const m = INVISIBLE.exec(text);
  if (!m) return undefined;
  return {
    line: text.slice(0, m.index).split("\n").length,
    code: `U+${(m[0].codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}`,
  };
}

/** Text with every invisible character written out as `\u{…}`. */
export function visible(text: string): string {
  return text.replace(
    INVISIBLE_ALL,
    (c) => `\\u{${(c.codePointAt(0) as number).toString(16).toUpperCase()}}`,
  );
}

/** A name (a file's path) on one line: `visible`, and its tabs and line breaks written out as `\u{…}` too. */
export function visibleName(name: string): string {
  return visible(name).replace(
    /[\t\n\r]/g,
    (c) => `\\u{${(c.codePointAt(0) as number).toString(16).toUpperCase()}}`,
  );
}

/** `text` cut to at most `max` UTF-16 units, never between the halves of a surrogate pair. */
export function cutAt(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  const c = text.charCodeAt(max - 1);
  return text.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}
