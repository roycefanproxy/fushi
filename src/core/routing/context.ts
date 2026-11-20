// Does a message depend on earlier context? (T6, owner's live finding 2026-11-12: "how do u handle random
// chats", a self-contained new question, made FUSHI ask between two stale labelled episodes.) A cheap
// deterministic check before the model step: a self-contained message is chat (no candidates, no model
// call, no question); one that leans on earlier context (anaphora, ellipsis, continuation, a very short
// follow-up) or names a candidate's label or IDs goes to the model over the candidates; anything this
// can't tell (a definite "the …", a script without word spaces) goes to the model too, told that a
// self-contained message is new and that asking is only for a context-dependent one that fits several.
import { type Labelled, words } from "./match.ts";

export type Dependence =
  | { kind: "depends"; why: "id" | "label" | "marker" | "short" }
  | { kind: "uncertain"; why: "definite" | "script" | "empty" }
  | { kind: "self_contained" };

/** Words that only mean something with earlier context: pronouns, "again", "still", "the other", … */
// Plain entries are matched against the message with its whitespace collapsed to single spaces.
const MARKER_RE = new RegExp(
  String.raw`\b(?:${[
    "it",
    "its",
    "it'?s",
    "they",
    "them",
    "their",
    "theirs",
    "those",
    "these",
    "(?:that|this) one",
    "the (?:other|others|rest|same|last|previous|first|second|latter|former)",
    "other one",
    "same",
    "again",
    "still",
    "anymore",
    "any more",
    "as well",
    "too",
    "either",
    "instead",
    "earlier",
    "previous(?:ly)?",
    "above",
    "last time",
    "(?:you|u) (?:said|mentioned|found|did|wrote|suggested|sent|just|meant|showed|ran|made|listed)",
    "we (?:discussed|talked|said|did|decided)",
    "(?:did|have|had) (?:you|u) (?:find|try|check|see|fix|run|get|hear|finish|manage)",
    // "that MR", "this error": a demonstrative before a thing-word (not "that" as a conjunction).
    String.raw`(?:that|this)\s+(?:mr|pr|merge\s+request|pull\s+request|issue|bug|error|errors|thing|ticket|alert|branch|build|job|test|tests|change|fix|doc|file|thread|topic|question|pipeline|deploy|deployment|query|link|commit|review|region|service|incident|failure|message|plan|task|step|idea|case|problem|one)`,
    // "fix that", "what is this?": a demonstrative as the object, at the end of a clause.
    String.raw`(?:that|this)(?=\s*(?:[?.!,;:]|$))`,
  ].join("|")})\b`,
  "iu",
);

/** Openers that carry an earlier message on: "and in region B?", "what about …", "any update?". */
const OPENER_RE =
  /^(?:and|but|also|plus|or|so|then|still|anyway|same|what\s+about|how\s+about|what\s+else|any\s+(?:update|news|luck|progress|change)s?|ok(?:ay)?\s+(?:so|and|now|then)|now)\b/iu;

/** Chinese words that point back: it, this/that one, just now, above, again, still, the other. */
const CJK_MARKER_RE =
  /它|它们|这个|那个|这些|那些|这件|那件|刚才|刚刚|上面|之前|前面|还在|还是|又|再|另一个|另外那个|那边/u;

/** Weaker hints that may point back ("the MR", "she"), or may not: the model decides. */
const WEAK_RE = /\b(?:the|that|this|he|she|him|her|his|here)\b/iu;

/** Scripts written without spaces between words, where word counts and English markers mean nothing. */
const NO_SPACES_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

/**
 * Whether `text` depends on earlier context, given the chat's candidates (their labels and the words of
 * their IDs count as a reference). `self_contained` means it makes sense on its own: route it as chat.
 */
export function contextDependence(text: string, candidates: readonly Labelled[] = []): Dependence {
  const t = text.replace(/\s+/g, " ").trim();
  if (t === "") return { kind: "uncertain", why: "empty" };
  if (namesCandidate(t, candidates)) return { kind: "depends", why: "label" };
  if (OPENER_RE.test(t) || MARKER_RE.test(t) || CJK_MARKER_RE.test(t))
    return { kind: "depends", why: "marker" };
  if (NO_SPACES_RE.test(t)) {
    const chars = [...t.replace(/[\p{P}\p{S}\s]/gu, "")].length;
    return chars <= 4 ? { kind: "depends", why: "short" } : { kind: "uncertain", why: "script" };
  }
  const tokens = t.split(" ").filter((w) => /[\p{L}\p{N}]/u.test(w));
  if (tokens.length <= 3) return { kind: "depends", why: "short" };
  if (WEAK_RE.test(t)) return { kind: "uncertain", why: "definite" };
  return { kind: "self_contained" };
}

/** A word of the message that is a word of some candidate's label or IDs (CJK words by substring). */
function namesCandidate(text: string, candidates: readonly Labelled[]): boolean {
  if (candidates.length === 0) return false;
  const tokens = new Set(words(text));
  const lower = text.toLowerCase();
  for (const c of candidates)
    for (const w of [...words(c.label), ...(c.extra ?? []).flatMap(words)]) {
      if (tokens.has(w)) return true;
      if (NO_SPACES_RE.test(w) && [...w].length >= 2 && lower.includes(w)) return true;
    }
  return false;
}
