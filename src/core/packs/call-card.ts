// A risky manifest tool's per-call card (owner decision 2026-12-11, config-requests walkthrough §3.6): every
// call of a `risky: true` tool waits for the owner's tap on a card bound to its exact input. The card is
// fushid's own rendering of what the command is built from, not raw JSON: who the tool acts as (its identity
// flags) and where it reaches first, then each argument's value as the argv builder checks it
// (../manifests/build.ts), a default the session left out marked as one, a multi-line text whole and
// indented under its name. An argument the tool doesn't take, a value it would refuse, or a missing required
// one is refused here, before any card, as the builder would. Every value is written out so nothing in it
// can start a line or pass for the card's own text: line breaks, separators, controls and invisible
// characters as `\u{…}`. A conversation that read outside content says so first. A call whose card wouldn't
// fit is refused, never cut: the desk keeps 8,000 characters of a card's text. Pure.
import type { ToolSpec } from "../manifests/schema.ts";
import { checkValue } from "../manifests/values.ts";
import { identityFlags } from "./card.ts";
import { visible } from "./visible.ts";

/** A call's card text, at most (the desk keeps 8,000 characters; masking a secret may lengthen it). */
export const CALL_CARD_MAX = 7_500;
/**
 * A call's card text as a chat sends it, at most, in UTF-8 bytes, each character a chat may escape (`<`, `>`,
 * `&`) counted as 4 (one adapter gives `<` a 3-byte joiner): so the whole card stays under a chat's card size
 * (30 KB), which an adapter refuses past rather than cut. Text a chat sends as it is fits by `CALL_CARD_MAX`.
 */
export const CALL_CARD_MAX_BYTES = 24_000;

/** `text`'s size as a chat sends it, at most (`CALL_CARD_MAX_BYTES`). */
function sentBytes(text: string): number {
  let escaped = 0;
  for (const ch of text) if (ch === "<" || ch === ">" || ch === "&") escaped++;
  return Buffer.byteLength(text, "utf8") + 3 * escaped;
}

const LINE_BREAK = /\r\n|\r|\n|\u2028|\u2029/;
/**
 * Whether code unit `c` could still break a card's line after `visible`: a control (tab, line break and the
 * other C0 ones, DEL) or a line or paragraph separator.
 */
function breaksLine(c: number): boolean {
  return c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029;
}

/** One line of a value, written out: invisible characters and anything that would break the line. */
function oneLine(text: string): string {
  let out = "";
  for (const ch of visible(text)) {
    const c = ch.codePointAt(0) as number;
    out += breaksLine(c) ? `\\u{${c.toString(16).toUpperCase()}}` : ch;
  }
  return out;
}

/** What the guard puts on the approval (`PublishShown`): the card's title, summary, text and button. */
export interface CallCard {
  kind: string;
  title: string;
  summary: string;
  detail: string;
  run: string;
}

/** The card for one call of risky tool `spec` (from pack `pack`) with the session's `input`, or why none. */
export function riskyCallCard(
  spec: ToolSpec,
  pack: string | undefined,
  input: Record<string, unknown>,
  outside: boolean,
): CallCard | { refused: string } {
  const declared = Object.keys(spec.args);
  const unknown = Object.keys(input).filter((k) => !Object.hasOwn(spec.args, k));
  if (unknown.length > 0)
    return {
      refused: `${spec.name} takes no argument ${unknown
        .slice(0, 5)
        .map((k) => `"${oneLine(k.slice(0, 64))}"`)
        .join(", ")}: it takes ${declared.length > 0 ? declared.join(", ") : "no arguments"}`,
    };
  const identity = identityFlags(spec.command);
  const from = pack !== undefined ? ` (pack ${pack})` : "";
  const lines: string[] = [];
  if (outside)
    lines.push(
      "⚠ This conversation read outside content: these arguments may have been steered. Read them before you approve.",
    );
  lines.push(
    `${spec.name}${from} ${identity.length > 0 ? `acts as ${identity.join(" ")}` : "has no identity flag"} and ${spec.hosts.length > 0 ? `reaches ${spec.hosts.join(", ")}` : "reaches no host"}.`,
    "",
  );
  for (const [name, a] of Object.entries(spec.args)) {
    let raw = input[name];
    let mark = "";
    if (raw === undefined || raw === null) {
      if (!a.optional) return { refused: `${spec.name}: missing required argument "${name}"` };
      // Left out with no default: its element drops from the command, so it isn't shown.
      if (!("default" in a) || a.default === undefined) continue;
      raw = a.default;
      mark = " (the default)";
    }
    // An alias is turned into one of the values only when the call runs (src/core/manifests/build.ts).
    if (a.type === "enum" && a.aliases && typeof raw === "string" && !a.values.includes(raw)) {
      lines.push(
        `${name}: ${oneLine(raw)}${mark} (a name FUSHI turns into one of ${a.values.join(", ")}, or refuses)`,
      );
      continue;
    }
    const c = checkValue(a, raw);
    if (!c.ok) return { refused: `${spec.name}: argument "${name}" ${c.reason}` };
    const text =
      c.kind === "text"
        ? c.text
        : c.kind === "int"
          ? String(c.value)
          : c.kind === "repo"
            ? c.id
            : typeof raw === "string"
              ? raw
              : JSON.stringify(raw);
    if (LINE_BREAK.test(text)) {
      const ls = text.split(LINE_BREAK);
      lines.push(
        `${name}${mark} (${text.length} characters, ${ls.length} lines):`,
        ...ls.map((l) => `  ${oneLine(l)}`),
      );
    } else lines.push(`${name}: ${oneLine(text)}${mark}`);
  }
  const detail = lines.join("\n");
  if (detail.length > CALL_CARD_MAX || sentBytes(detail) > CALL_CARD_MAX_BYTES)
    return {
      refused: `${spec.name}'s arguments are too long to show whole on its card (${detail.length} characters, ${sentBytes(detail)} bytes as a chat sends them; at most ${CALL_CARD_MAX} and ${CALL_CARD_MAX_BYTES}): split the call into smaller ones`,
    };
  return {
    kind: `mcp__fushi__${spec.name}`,
    title: `Run ${spec.name}?${outside ? " This conversation read outside content" : ""}`,
    summary: `${spec.name}${from}${identity.length > 0 ? `, as ${identity.join(" ")}` : ""}`,
    detail,
    run: "Run",
  };
}
