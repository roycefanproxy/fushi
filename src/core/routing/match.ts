// Deterministic text matching for the router (T6): answers to an ask ("the second one", "checkout",
// "neither"), the owner closing an episode in text ("done with the checkout one") and a person fixing a
// wrong guess ("no, I meant the MR review"). Anything these don't settle goes to the small model with the
// same candidates, or is routed as an ordinary message.

export interface Labelled {
  label: string;
  /** Extra words that identify it exactly, e.g. the numbers in its anchors. */
  extra?: readonly string[];
}

const STOP = new Set(
  `the a an and or of to in on for with about at by from it its is are was were be this that these those one
  ones thread threads topic episode question i me my you we us our mean meant meaning talking asking
  done finished close closing wrap please thanks thank ok okay yes no nope not wrong other another some
  any what which who how why when where still again also just really there here then than`
    .split(/\s+/)
    .filter((w) => w !== ""),
);

/** Lower-cased word tokens worth matching: letters of 3+ or digits of 2+, minus filler. */
export function words(text: string): string[] {
  const out: string[] = [];
  for (const m of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const w = m[0];
    if (STOP.has(w)) continue;
    if (/^\p{N}+$/u.test(w) ? w.length < 2 : w.length < 3) continue;
    out.push(w);
  }
  return out;
}

/**
 * The one candidate the text names by a word no other candidate's label has; undefined when none or
 * several do. CJK labels match by substring (no spaces to split on).
 */
export function uniqueLabelMatch<T extends Labelled>(text: string, candidates: readonly T[]): T | undefined {
  const tokens = new Set(words(text));
  const lower = text.toLowerCase();
  const vocab = candidates.map((c) => new Set([...words(c.label), ...(c.extra ?? []).flatMap(words)]));
  const hits = new Set<number>();
  candidates.forEach((_c, i) => {
    for (const w of vocab[i] as Set<string>) {
      const unique = vocab.every((v, j) => j === i || !v.has(w));
      if (!unique) continue;
      const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(w);
      if (tokens.has(w) || (cjk && w.length >= 2 && lower.includes(w))) hits.add(i);
    }
  });
  if (hits.size !== 1) return undefined;
  return candidates[[...hits][0] as number];
}

const ORDINALS: Record<string, number> = {
  "1": 0,
  "2": 1,
  "3": 2,
  first: 0,
  "1st": 0,
  second: 1,
  "2nd": 1,
  third: 2,
  "3rd": 2,
  一: 0,
  二: 1,
  三: 2,
};

/** "2", "#1", "the second one", "first", "last", "第二个": the index into the asked list. */
export function ordinalAnswer(text: string, count: number): number | undefined {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/[.!。！]+$/u, "");
  const m =
    /^(?:the\s+)?(?:#|no\.?\s*)?(\d|first|1st|second|2nd|third|3rd|last)(?:\s+one)?$/u.exec(t) ??
    /^第?([一二三])个?$/u.exec(t);
  if (!m) return undefined;
  const key = m[1] as string;
  const i = key === "last" ? count - 1 : ORDINALS[key];
  return i !== undefined && i >= 0 && i < count ? i : undefined;
}

/** "new", "neither", "something else", "none of them": the person wants a new thread. */
export function newAnswer(text: string): boolean {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/[.!。！]+$/u, "");
  return /^(?:(?:hmm+,?\s*)?(?:it'?s\s+)?(?:something\s+(?:new|else)|neither(?: of (?:them|those))?|none(?: of (?:them|those))?|a?\s*new(?: one| thread| question)?|新的|都不是))$/u.test(
    t,
  );
}

/**
 * The owner closing an episode in text: "done with the checkout one", "close the MR review", "done with
 * this". Returns the phrase naming it ("this" for the episode the message is about).
 */
export function closeRequest(text: string): string | undefined {
  const t = text.trim();
  if (t.length > 120) return undefined;
  const m =
    /^(?:i'?m\s+|we'?re\s+)?(?:done|finished)\s+with\s+(.+?)[\s.!]*$/iu.exec(t) ??
    /^(?:please\s+)?close\s+(?:out\s+)?(.+?)[\s.!]*$/iu.exec(t);
  if (!m) return undefined;
  const phrase = (m[1] as string).trim();
  if (/^(?:this|it|that|this one|that one|this thread|the thread)$/iu.test(phrase)) return "this";
  return phrase;
}

/**
 * A person fixing a wrong guess: "no, I meant the MR review", "wrong thread, it's about checkout", "not that
 * one". Returns the phrase naming the right thread (possibly empty).
 */
export function correctionRequest(text: string): string | undefined {
  const t = text.trim();
  if (t.length > 200) return undefined;
  const meant =
    /^(?:no|nope|nah|sorry)[\s,.!;:-]+(?:i\s+)?(?:meant|mean|was asking about|was talking about|am asking about)\s+(.+?)[\s.!]*$/iu.exec(
      t,
    );
  if (meant) return (meant[1] as string).trim();
  const wrong =
    /^(?:wrong (?:one|thread|topic)|not that one|not this one)(?:[\s,.!;:-]+(.*?))?[\s.!]*$/iu.exec(t);
  if (wrong) {
    const rest = (wrong[1] ?? "").replace(/^(?:i\s+)?(?:meant|mean|it'?s about|it'?s)\s+/iu, "").trim();
    return rest;
  }
  return undefined;
}
