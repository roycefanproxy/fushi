// The reply checks (T9, design §8 "Code access & disclosure", §4 "Talking privately"; walkthrough
// replies.md §4 defaults 1–5): run in code on every group reply and every edit of one, and on every owner
// post from the DM to a group. A blocked reply goes back to its session with a reason it can act on; the
// reason names the check and the line, never the offending value.
import { createHash } from "node:crypto";

export type CheckName = "code_block" | "overlap" | "identifier" | "secret" | "alert_person";

export type CheckResult = { ok: true } | { ok: false; check: CheckName; line?: number; reason: string };

export interface IdentifierPattern {
  /** What it finds, for the reason: "an email address". */
  name: string;
  regex: RegExp;
  /**
   * Contact details (an email address, a phone number): still blocked in a chat that allows user-level
   * data (skills and packs), where the other identifiers may pass.
   */
  contact?: boolean;
}

/** A line normalised for the overlap check: trimmed, whitespace collapsed. */
export function normaliseLine(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

/** A reply line as it would quote code: list and quote markers and wrapping backticks taken off first. */
export function normaliseReplyLine(line: string): string {
  let t = line.trim();
  t = t.replace(/^(?:>\s*)+/, "");
  t = t.replace(/^(?:[-*+]|\d{1,3}[.)])\s+/, "");
  if (t.length >= 2 && t.startsWith("`") && t.endsWith("`")) t = t.slice(1, -1);
  return normaliseLine(t);
}

/** The stored hash of one normalised line (16 bytes of SHA-256, hex): no code is stored. */
export function lineHash(normalised: string): string {
  return createHash("sha256").update(normalised).digest("hex").slice(0, 32);
}

/** The hashes of every line of `text` at least `minChars` long once normalised. */
export function readLineHashes(text: string, minChars: number): string[] {
  const out = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const n = normaliseLine(raw);
    if (n.length >= minChars) out.add(lineHash(n));
  }
  return [...out];
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
/** A block quote's or a list item's marker, which a fence may follow: `> `, `- `, `* `, `+ `, `1. `, `1) `. */
const CONTAINER = /^\s{0,3}(?:>\s?|(?:[-*+]|\d{1,9}[.)])(?:\s+|$))/;
/** Four leading spaces or a tab before text: markdown renderers show the line as code. */
const INDENTED = /^(?: {4,}|\t)\s*\S/;
/** A list item's marker after the indent: a nested list item (four spaces a level), not code. */
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s/;

/** A line's text after its block-quote and list markers (`> - ```` is a fence). */
function afterContainers(line: string): string {
  let t = line;
  for (let i = 0; i < 16; i++) {
    const m = CONTAINER.exec(t);
    if (!m || m[0] === "") return t;
    t = t.slice(m[0].length);
  }
  return t;
}

/**
 * The core's own code detector, conservative on purpose: the first line (1-based) that markdown shows as
 * code, if any: a fence (``` or ~~~), at the line's start or after block-quote and list markers (`> ```,
 * `- ````), or a line indented by four spaces or a tab that isn't a nested list item. An adapter may add
 * lines its renderer shows as code (`codeLine`), never remove one.
 */
export function fencedCodeLine(text: string): number | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (FENCE.test(line) || FENCE.test(afterContainers(line))) return i + 1;
    if (INDENTED.test(line) && !LIST_ITEM.test(line)) return i + 1;
  }
  return undefined;
}

/** An adapter's extra detector (`ChatAdapter.extraCodeLines`, `extraLinks`): what it adds to the core's. */
export type ExtraDetector<T> = (text: string) => readonly T[];

/**
 * The first line of `text` shown as code: the union of the core's detector (`fencedCodeLine`) and the
 * adapter's `extra` (genericity §4.1.1). The core's runs first and on its own, so whatever `extra` returns
 * can only add a line, never take the core's away; a number that isn't one of the text's lines is ignored.
 * `by` says whose line it is (the core's wins a tie).
 */
export function codeLine(
  text: string,
  extra?: ExtraDetector<number>,
): { line: number; by: "core" | "adapter" } | undefined {
  const core = fencedCodeLine(text);
  const count = text.split(/\r?\n/).length;
  let added: number | undefined;
  for (const n of extra?.(text) ?? []) {
    if (!Number.isInteger(n) || n < 1 || n > count) continue;
    if (added === undefined || n < added) added = n;
  }
  if (core !== undefined && (added === undefined || core <= added)) return { line: core, by: "core" };
  return added === undefined ? undefined : { line: added, by: "adapter" };
}

/**
 * The first run of `n` consecutive reply lines whose hashes are among `read`: lines shorter than
 * `minChars` (and blank ones) neither count nor break the run, any other line breaks it.
 */
export function overlapRun(
  text: string,
  read: (hash: string) => boolean,
  n: number,
  minChars: number,
): { from: number; to: number } | undefined {
  const lines = text.split(/\r?\n/);
  let start = -1;
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const norm = normaliseReplyLine(lines[i] ?? "");
    if (norm.length < minChars) continue;
    if (read(lineHash(norm))) {
      if (count === 0) start = i;
      count++;
      if (count >= n) return { from: start + 1, to: i + 1 };
    } else count = 0;
  }
  return undefined;
}

/** The built-in person-identifying patterns (design §8: user, account, conversation IDs, phones, emails). */
export function builtinIdentifiers(adapters: readonly string[]): IdentifierPattern[] {
  const prefixes = adapters.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return [
    { name: "an email address", regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u, contact: true },
    {
      name: "a phone number",
      regex: /(?<![\w+])\+\d{1,3}(?:[ -]?\d){7,14}(?![\w])/u,
      contact: true,
    },
    {
      name: "a long numeric ID (a user, account or conversation ID, or a phone number)",
      regex: /(?<!\w)(?<!\d\.)\d{11,}(?!\w)(?!\.\d)/u,
    },
    {
      name: "an internal person or chat ID",
      regex: new RegExp(`(?<![\\w])(?:${prefixes}):[A-Za-z0-9_-]{2,}`, "u"),
    },
  ];
}

/** Configured patterns (persona config `replies.identifierPatterns`), compiled. */
export function compileIdentifiers(list: readonly { name: string; regex: string }[]): IdentifierPattern[] {
  return list.map((p) => ({ name: p.name, regex: new RegExp(p.regex, "u") }));
}

/** The minimum length of a secret value matched in a reply (shorter ones would match ordinary words). */
export const SECRET_MIN_CHARS = 6;

export interface GroupCheckContext {
  /** Hashes the session read (the overlap check). */
  read: (hash: string) => boolean;
  overlapLines: number;
  overlapMinChars: number;
  identifiers: readonly IdentifierPattern[];
  secrets: Iterable<string>;
  /**
   * The chat allows user-level data (skills and packs): identifiers and lines quoted from tool output
   * (raw log lines) pass; code blocks, contact details (emails, phone numbers) and secrets are still blocked.
   */
  userLevel?: boolean;
  /** The adapter's extra code lines (`ChatAdapter.extraCodeLines`): added to the core's, never instead. */
  extraCodeLines?: ExtraDetector<number> | undefined;
}

/**
 * Every check a text going to a group passes: a fenced code block; N consecutive lines matching what the
 * session read; a person-identifying pattern; a known secret value. The first failing check wins.
 */
export function checkGroupText(text: string, c: GroupCheckContext): CheckResult {
  const code = codeLine(text, c.extraCodeLines);
  if (code !== undefined) {
    const fence = code.line;
    const shows =
      code.by === "core"
        ? "a fence, or a line indented by four spaces, shows as code"
        : "this chat platform shows that line as code";
    return {
      ok: false,
      check: "code_block",
      line: fence,
      reason: `code block at line ${fence}: group replies carry no code (${shows}). Rewrite it as prose with file:line links or generalized pseudo-code, without indenting lines`,
    };
  }
  const run = c.userLevel ? undefined : overlapRun(text, c.read, c.overlapLines, c.overlapMinChars);
  if (run)
    return {
      ok: false,
      check: "overlap",
      line: run.from,
      reason: `lines ${run.from}–${run.to} repeat code or output this session read: group replies carry no quoted code. Rewrite them as prose with file:line links`,
    };
  const lines = text.split(/\r?\n/);
  for (const p of c.identifiers) {
    if (c.userLevel && !p.contact) continue;
    const i = lines.findIndex((l) => p.regex.test(l));
    if (i >= 0)
      return {
        ok: false,
        check: "identifier",
        line: i + 1,
        reason: `line ${i + 1} holds ${p.name}: group replies carry no user-level data. Remove it, or describe it in aggregate`,
      };
  }
  return secretCheck(text, c.secrets);
}

/** A known secret value (at least SECRET_MIN_CHARS long) anywhere in `text`. */
export function secretCheck(text: string, secrets: Iterable<string>): CheckResult {
  const lines = text.split(/\r?\n/);
  for (const v of secrets) {
    if (v.length < SECRET_MIN_CHARS) continue;
    const i = lines.findIndex((l) => l.includes(v));
    if (i >= 0 || text.includes(v))
      return {
        ok: false,
        check: "secret",
        ...(i >= 0 ? { line: i + 1 } : {}),
        reason: `${i >= 0 ? `line ${i + 1} holds` : "it holds"} a known secret value: remove it`,
      };
  }
  return { ok: true };
}

/** People shorter than this aren't matched (they would match ordinary words). */
export const ALERT_PERSON_MIN_CHARS = 2;

/**
 * T14 Q8: a person named in an alert card's person field (oncall, assignee) is never repeated in any reply,
 * anywhere. Case-insensitive; a Latin name matches as a whole word, other scripts as a substring.
 */
export function alertPersonCheck(text: string, persons: Iterable<string>): CheckResult {
  const lines = text.split(/\r?\n/);
  for (const raw of persons) {
    const p = raw.trim();
    if (p.length < ALERT_PERSON_MIN_CHARS) continue;
    const esc = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = /^[\p{Script=Latin}\d\s.'-]+$/u.test(p)
      ? new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, "iu")
      : new RegExp(esc, "iu");
    const i = lines.findIndex((l) => re.test(l));
    if (i >= 0)
      return {
        ok: false,
        check: "alert_person",
        line: i + 1,
        reason: `line ${i + 1} names a person from an alert card's person field: FUSHI never repeats them. Say "the oncall" or "the assignee" instead`,
      };
  }
  return { ok: true };
}
