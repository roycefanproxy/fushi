// The push card's sensitive part (owner decision 2026-12-19, clean writers step 3; design: clean writers §2):
// the FULL diff of every sensitive file a push changes, never a summary, from objects fushid read and checked
// itself (./worktrees.ts `reviewPush`): no diff driver, textconv, filter or `.gitattributes` decides what
// the card shows, so a file marked binary or `-diff` still shows its lines. Lines compare exactly (a changed
// line ending or trailing space is a change); invisible characters and a lone CR are written out.
//
// The card's budget: the whole diff goes on the card when it fits (`SENSITIVE_CARD_CHARS`). When it doesn't,
// nothing is cut silently: fushid writes the whole diff to a file only fushid writes (`~/.fushi/reviews/`),
// and the card says so, gives its path, size and sha256, and shows the files' counts and the diff's first
// lines, marked as the first part. The owner reads the file on this Mac before tapping Push (or taps No).
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { editScript, textOf, wrap } from "../packs/card.ts";
import { visible } from "../packs/visible.ts";
import { GITLINK_MODE, type PathChange, SYMLINK_MODE } from "./scope.ts";

/** The sensitive part of a push card, at most, in characters; past it the whole diff goes to a file. */
export const SENSITIVE_CARD_CHARS = 6_000;
/** How much of a diff the card shows when the whole of it is in a file. */
export const SENSITIVE_HEAD_CHARS = 2_500;
/** The files the card lists by name when the whole diff is in a file. */
const LISTED_MAX = 15;

const ZERO = /^0+$/;

/** A path on one line, as the card shows it. */
export function shownPath(p: string): string {
  return visible(p).replace(
    /[\t\n\r]/g,
    (c) => `\\u{${(c.codePointAt(0) as number).toString(16).toUpperCase()}}`,
  );
}

/** Text lines as they compare and show: split on LF only (a CR stays, written out), the final newline noted. */
function lines(t: string): { ls: string[]; nl: boolean } {
  if (t === "") return { ls: [], nl: true };
  const nl = t.endsWith("\n");
  const ls = (nl ? t.slice(0, -1) : t).split("\n");
  return { ls, nl };
}

const show = (l: string) => wrap(visible(l).replace(/\r/g, "\\u{D}").replace(/```/g, "'''"));

/** One sensitive file's full diff: its header, then every change, whole. */
export function fileDiff(
  c: PathChange & { why: string },
  before: Buffer | undefined,
  after: Buffer | undefined,
): string[] {
  const name = `\`${shownPath(c.path)}\``;
  const what =
    c.status === "A" ? "new" : c.status === "D" ? "deleted" : c.status === "T" ? "type changed" : "changed";
  const head = [`${name}: ${what}, sensitive as ${c.why}`];
  if (c.oldMode !== c.newMode && !ZERO.test(c.oldMode) && !ZERO.test(c.newMode))
    head.push(`mode ${c.oldMode} → ${c.newMode}`);
  if (c.oldMode === GITLINK_MODE || c.newMode === GITLINK_MODE)
    return [
      ...head,
      `submodule commit ${ZERO.test(c.oldSha) ? "(none)" : c.oldSha} → ${ZERO.test(c.newSha) ? "(none)" : c.newSha}`,
    ];
  const a = ZERO.test(c.oldSha) ? Buffer.alloc(0) : before;
  const b = ZERO.test(c.newSha) ? Buffer.alloc(0) : after;
  const ta = textOf(a);
  const tb = textOf(b);
  if (a === undefined || b === undefined || ta === undefined || tb === undefined)
    return [
      ...head,
      `not text: ${a?.length ?? "?"} → ${b?.length ?? "?"} bytes, object ${c.oldSha.slice(0, 12)} → ${c.newSha.slice(0, 12)}. fushid can't show its change as lines: tap No unless you expected exactly this file.`,
    ];
  const link = c.oldMode === SYMLINK_MODE || c.newMode === SYMLINK_MODE;
  if (link) head.push("(a symlink: its text is where it points)");
  const A = lines(ta);
  const B = lines(tb);
  const out = [...head, "```"];
  let inRun = false;
  let n = 0;
  for (const op of editScript(A.ls, B.ls)) {
    if (op.op === " ") {
      inRun = false;
      continue;
    }
    if (!inRun) out.push(`@@ line ${op.at}`);
    inRun = true;
    n++;
    out.push(...show(`${op.op}${op.text}`));
  }
  if (A.nl !== B.nl && (A.ls.length > 0 || B.ls.length > 0))
    out.push(`\\ the final newline is ${B.nl ? "added" : "removed"}`);
  if (n === 0 && !(A.nl !== B.nl)) out.push("(no line changes)");
  out.push("```");
  return out;
}

/**
 * The sensitive part of the card: every file's whole diff when it fits; else the counts, the diff's first
 * part, and the file holding all of it (written here, 0600). `fileName` names it (the worktree and the tip).
 */
export function sensitivePart(
  changes: ReadonlyArray<PathChange & { why: string }>,
  blobs: ReadonlyMap<string, Buffer>,
  o: {
    reviewsDir: string | undefined;
    fileName: string;
    budget?: number;
    /** The card would mask some of its lines (they look like credentials): say so, and show none of them. */
    masked?: boolean;
  },
): { ok: true; text: string; file?: string } | { ok: false; reason: string } {
  const diffs = changes.map((c) => fileDiff(c, blobs.get(c.oldSha), blobs.get(c.newSha)));
  const intro = `**Sensitive files** (${changes.length}): the full diff of each, whatever the brief's scope says.`;
  const whole = [intro, ...diffs.flat()].join("\n");
  const budget = Math.min(SENSITIVE_CARD_CHARS, o.budget ?? SENSITIVE_CARD_CHARS);
  if (whole.length <= budget) return { ok: true, text: whole };
  if (!o.reviewsDir)
    return {
      ok: false,
      reason: `the diff of its sensitive files is ${whole.length} characters, too long for a card, and fushid has no place to write it for the owner: split the change`,
    };
  const body = `${diffs.map((d) => d.join("\n")).join("\n\n")}\n`;
  const file = join(o.reviewsDir, `${o.fileName}.diff`);
  try {
    mkdirSync(o.reviewsDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, body, { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch (err) {
    return {
      ok: false,
      reason: `fushid couldn't write the sensitive diff for the owner: ${(err as Error).message.slice(0, 200)}`,
    };
  }
  const sha = createHash("sha256").update(body).digest("hex");
  const head: string[] = [];
  let used = 0;
  const headMax = Math.max(
    0,
    Math.min(SENSITIVE_HEAD_CHARS, budget - 1_500 - Math.min(changes.length, LISTED_MAX) * 120),
  );
  for (const l of diffs.flat()) {
    if (used + l.length + 1 > headMax) break;
    head.push(l);
    used += l.length + 1;
  }
  // A cut head never leaves a code block open.
  if (head.filter((l) => l === "```").length % 2 === 1) head.push("```");
  return {
    ok: true,
    file,
    text: [
      intro,
      ...changes.slice(0, LISTED_MAX).map((c) => `- \`${shownPath(c.path)}\` (${c.why})`),
      ...(changes.length > LISTED_MAX
        ? [`- … and ${changes.length - LISTED_MAX} more, all in the file`]
        : []),
      o.masked
        ? `⚠ Some of its lines look like credentials, which a card masks, so the card shows none of it. The whole diff, unmasked, is in \`${file}\` on this Mac (sha256 ${sha.slice(0, 16)}…, ${body.split("\n").length - 1} lines): read it there before you tap Push.`
        : `⚠ The whole diff is ${body.split("\n").length - 1} lines (${body.length} characters), too long for this card. It is in \`${file}\` on this Mac (sha256 ${sha.slice(0, 16)}…): read it there before you tap Push. Only its first part is below.`,
      ...(o.masked ? [] : [...head, "(… the rest is in that file)"]),
    ].join("\n"),
  };
}
