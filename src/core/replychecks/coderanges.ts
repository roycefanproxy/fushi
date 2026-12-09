// Where markdown surely shows text as code (safeguards §2.5). Where the chat client neither links nor previews
// text inside code (`Capabilities.linksInCode: false`), a marked session's DM reply leaves the links inside
// code as written, so this detector is small and conservative on purpose: it recognises only code no
// CommonMark or GFM renderer could read otherwise, and anything that could make one renderer pair backticks
// or parse blocks differently leaves the paragraph, or the rest of the text, with no code at all. Its links are
// then held as before. The group code check's detector (`fencedCodeLine`, ./checks.ts) leans the other way:
// it over-detects, because there holding more is the safe side.
//
// Code here is only:
// - a fenced block: a line of exactly ``` at column 0 (an info string after it may not hold a backtick),
//   closed by the next line that could be a fence, which must be exactly ``` at column 0. No line between
//   holds three backticks in a row.
// - an inline span: a single backtick and the next one on the same line, the opening one starting a word
//   (after a space or a tab, or after opening brackets and emphasis marks alone: a URL running into a
//   backtick may swallow it).
//
// No code in the rest of the text after any other line that could open or close a fence (``` indented or
// after a list or quote marker, ~~~, a longer run, an unclosed fence, a closing line with text after it), or
// that could open an HTML block. None anywhere in a text with a lone carriage return (a line ending to some
// readers only). A `]:` anywhere may end a link definition's label, so no span anywhere: a definition can
// turn brackets in any paragraph into a link. Its label or title can run over lines, through a fence (marked
// reads `[a]: /u "` and a fence after it so), so no fence either if any line outside the fences found starts
// with `[` once its quote and list markers and indentation are off: a definition can start nowhere else.
// Without such a line the fences stay, whatever `]:` they hold (an index signature, a slice).
//
// No code in a paragraph (lines between blank lines: nothing but spaces and tabs on them) with any of: a
// backtick without its partner on its line, a run of two or more backticks, a span that doesn't start a word,
// a backtick on a line with a `|` (a table), a backslash before a backtick, a `<` before anything but a space
// or a tab (an autolink or an HTML tag outranks a span), a `]` before `(`, `[` or `:` (a link or an image
// around the code, or a link definition), a span holding `[` or `]` (a reference link around it), or a `~`
// outside its spans on any of its lines (a strikethrough opened before a span, even a line above, can close
// inside it).

/** A part of a text, `[start, end)` in UTF-16 code units. */
export interface Range {
  start: number;
  end: number;
}

/** The one fence opening this detector takes: ``` at column 0, an info string without a backtick. */
const OPEN = /^```(?!`)[^`]*$/;
/** The one fence closing it takes: ``` at column 0, nothing after but spaces or tabs. */
const CLOSE = /^```[ \t]*$/;
/** A block-quote or list-item marker at a line's start, with the indentation before it. */
const CONTAINER = /^[ \t]*(?:>|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$))/;
/** A line that may open an HTML block, once its container markers are off. */
const HTML_START = /^<[A-Za-z/!?]/;
/** What may stand between whitespace and a span's opening backtick: opening brackets and emphasis marks. */
const SPAN_LEAD = /^[([*_]*$/;
/** A blank line as CommonMark has it: nothing but spaces and tabs (no other Unicode space). */
const BLANK = /^[ \t]*$/;
/** In a paragraph, anything that makes its spans uncertain (see the header). */
const UNSURE = /``|\\`|<(?![ \t]|$)|\][([:]/m;

interface Line {
  start: number;
  /** Past the line's last character, before its `\r\n` or `\n`. */
  end: number;
  /** The line without a trailing `\r`. */
  text: string;
}

/** The parts of `text` every CommonMark or GFM reading shows as code, in order, none overlapping. */
export function codeRanges(text: string): Range[] {
  if (/\r(?!\n)/.test(text)) return [];
  const lines = splitLines(text);
  // A `]:` may end a link definition's label: no spans, and no fences if a definition can start outside them.
  const defs = text.includes("]:");
  const { ranges, fenced } = blocks(lines, !defs);
  if (defs && lines.some((l, i) => !fenced.has(i) && afterContainers(l.text).startsWith("["))) return [];
  return ranges;
}

/**
 * The fenced blocks in `lines` and, with `withSpans`, each paragraph's spans, in order; and the lines the
 * fences take, from opening to closing. Nothing after a line that could be a fence the detector doesn't take,
 * or an HTML block's first line.
 */
function blocks(lines: readonly Line[], withSpans: boolean): { ranges: Range[]; fenced: Set<number> } {
  const ranges: Range[] = [];
  const fenced = new Set<number>();
  let para: Line[] = [];
  const flush = () => {
    if (withSpans) ranges.push(...spans(para));
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as Line;
    const bare = afterContainers(line.text);
    if (/^(?:`{3,}|~{3,})/.test(bare)) {
      const close = OPEN.test(line.text) ? closingFence(lines, i) : undefined;
      if (close === undefined) return { ranges, fenced };
      flush();
      ranges.push({ start: line.start, end: (lines[close] as Line).end });
      for (let j = i; j <= close; j++) fenced.add(j);
      i = close;
      continue;
    }
    if (HTML_START.test(bare)) return { ranges, fenced };
    if (BLANK.test(line.text)) flush();
    else para.push(line);
  }
  flush();
  return { ranges, fenced };
}

/** Whether `[start, end)` lies inside one of `ranges` (from `codeRanges`). */
export function insideCode(ranges: readonly Range[], start: number, end: number): boolean {
  return ranges.some((r) => r.start <= start && end <= r.end);
}

/** Whether `[start, end)` shares a character with one of `ranges`. */
export function touchesCode(ranges: readonly Range[], start: number, end: number): boolean {
  return ranges.some((r) => r.start < end && start < r.end);
}

function splitLines(text: string): Line[] {
  const out: Line[] = [];
  let start = 0;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    out.push({ start, end: start + line.length, text: line });
    start += raw.length + 1;
  }
  return out;
}

/** A line's text after its block-quote and list markers and the indentation around them. */
function afterContainers(line: string): string {
  let t = line;
  for (let m = CONTAINER.exec(t); m && m[0] !== ""; m = CONTAINER.exec(t)) t = t.slice(m[0].length);
  return t.replace(/^[ \t]+/, "");
}

/**
 * The line closing the fenced block opened at line `i`: the next line that could be a fence in any reading
 * must be exactly ``` at column 0, and no line between holds three backticks. Undefined otherwise.
 */
function closingFence(lines: readonly Line[], i: number): number | undefined {
  for (let j = i + 1; j < lines.length; j++) {
    const t = (lines[j] as Line).text;
    if (/^(?:`{3,}|~{3,})/.test(afterContainers(t))) return CLOSE.test(t) ? j : undefined;
    if (t.includes("```")) return undefined;
  }
  return undefined;
}

/** The inline spans of a paragraph: none at all if anything in it is unsure (see the header). */
function spans(para: readonly Line[]): Range[] {
  const out: Range[] = [];
  for (const line of para) if (UNSURE.test(line.text)) return [];
  // A `~` outside the spans, on any line: a strikethrough can run across lines and close inside a span.
  let tilde = false;
  for (const line of para) {
    const ticks: number[] = [];
    for (let i = line.text.indexOf("`"); i >= 0; i = line.text.indexOf("`", i + 1)) ticks.push(i);
    if (ticks.length === 0) {
      tilde ||= line.text.includes("~");
      continue;
    }
    if (ticks.length % 2 === 1 || line.text.includes("|")) return [];
    let outside = line.text.slice(0, ticks[0]);
    for (let k = 0; k < ticks.length; k += 2) {
      const open = ticks[k] as number;
      const close = ticks[k + 1] as number;
      if (!startsWord(line.text, open) || /[[\]]/.test(line.text.slice(open, close))) return [];
      outside += line.text.slice(close + 1, ticks[k + 2] ?? line.text.length);
      out.push({ start: line.start + open, end: line.start + close + 1 });
    }
    tilde ||= outside.includes("~");
  }
  return tilde ? [] : out;
}

/** Whether the backtick at `i` starts a word: only opening brackets and emphasis marks after a space or tab. */
function startsWord(line: string, i: number): boolean {
  let s = i;
  while (s > 0 && line[s - 1] !== " " && line[s - 1] !== "\t") s--;
  return SPAN_LEAD.test(line.slice(s, i));
}
