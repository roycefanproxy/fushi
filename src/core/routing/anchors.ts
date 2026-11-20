// Exact IDs in a message (T6, router step 5): links to merge requests, pull requests and issues in the core,
// plus ID patterns a pack or adapter declares (alert IDs, incident IDs, message links), validated when they
// are loaded. An anchor is exact: the same anchor in two messages of one chat ties them to one episode;
// similar wording never does.
import type { Anchor } from "../registry/index.ts";

/** A declared ID pattern: `kind` names it (`alert`, `incident`, `message`); the whole match is the ID. */
export interface AnchorPatternSpec {
  kind: string;
  pattern: string;
  /** Case-insensitive match; the ID is stored as matched. */
  ignoreCase?: boolean;
}

export interface AnchorPattern {
  kind: string;
  re: RegExp;
}

export class AnchorPatternError extends Error {}

const KIND = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_PATTERN = 200;
const MAX_ANCHORS = 20;
const MAX_ANCHOR = 300;

/** Validates declared patterns: a known shape of kind, a bounded pattern that compiles and never matches "". */
export function compileAnchorPatterns(specs: readonly AnchorPatternSpec[]): AnchorPattern[] {
  return specs.map((s, i) => {
    if (!KIND.test(s.kind)) throw new AnchorPatternError(`anchor pattern ${i}: bad kind "${s.kind}"`);
    if (s.pattern.length === 0 || s.pattern.length > MAX_PATTERN)
      throw new AnchorPatternError(`anchor pattern ${i}: pattern must be 1-${MAX_PATTERN} characters`);
    let re: RegExp;
    try {
      re = new RegExp(s.pattern, s.ignoreCase ? "giu" : "gu");
    } catch (err) {
      throw new AnchorPatternError(`anchor pattern ${i}: ${(err as Error).message}`);
    }
    if (new RegExp(`^(?:${s.pattern})$`, "u").test(""))
      throw new AnchorPatternError(`anchor pattern ${i}: matches the empty string`);
    return { kind: s.kind, re };
  });
}

// `https://host/group/project/-/merge_requests/1234`, `https://host/org/repo/pull/12`, `…/issues/7`.
const CODE_LINK =
  /https?:\/\/([a-z0-9.-]+(?::\d+)?)\/((?:[\w.-]+\/)+?)(?:-\/)?(merge_requests|pull|issues)\/(\d+)/giu;

/** The exact IDs in a text, in order of appearance, without repeats. */
export function extractAnchors(text: string, patterns: readonly AnchorPattern[] = []): Anchor[] {
  const out: Anchor[] = [];
  const seen = new Set<string>();
  const add = (kind: string, anchor: string) => {
    const a = `${kind}:${anchor}`.slice(0, MAX_ANCHOR);
    if (seen.has(a) || out.length >= MAX_ANCHORS) return;
    seen.add(a);
    out.push({ anchor: a, kind });
  };
  for (const m of text.matchAll(CODE_LINK)) {
    const host = (m[1] as string).toLowerCase();
    const path = (m[2] as string).replace(/\/$/, "");
    const kind = m[3] === "issues" ? "issue" : "mr";
    add(kind, `${host}/${path}/${m[4]}`);
  }
  for (const p of patterns) {
    p.re.lastIndex = 0;
    for (const m of text.matchAll(p.re)) if (m[0] !== "") add(p.kind, m[0]);
  }
  return out;
}
