// The [mac] split (docs/runbook.md, "Release"): CI's check job runs the suite on Linux, where the tests that
// need macOS skip themselves; its mac job runs only the tests named `[mac]` (`pnpm test:mac`). A test whose
// skip depends on macOS but isn't named `[mac]` would run nowhere, so this scan finds every `it(`, `test(`,
// `describe(` or `suite(` whose options mention one (NO_REAL_SANDBOX, sips, darwin, the platform and
// similar) and isn't named `[mac]` or inside a call that is. It reads the source only: options are matched
// in their own text (an options object passed as a variable isn't followed), and strings, comments and
// regular expressions are blanked first, so a call inside a string is never one.

/** What, in a test's options, makes its skip depend on macOS. */
export const MAC_ONLY =
  /\bNO_REAL_SANDBOX\b|\bsips\b|darwin|process\.platform|sandbox-exec|\bplutil\b|launchctl/;

export const MAC_TAG = "[mac]";

export interface Untagged {
  file: string;
  line: number;
  name: string;
}

interface Call {
  /** Index of the call's name. */
  at: number;
  /** Index of its closing parenthesis (the source length when unclosed). */
  end: number;
  name: string;
  options: string;
}

/**
 * The source with every string, template literal, comment and regular expression literal replaced by
 * spaces (newlines kept), and the spans of the string literals, so an index means the same in both.
 */
export function blank(src: string): { code: string; strings: Map<number, number> } {
  const out = src.split("");
  const strings = new Map<number, number>();
  const wipe = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  // Template literals resume after `}` closes a `${`: the brace depth each one was opened at.
  const resume: number[] = [];
  let depth = 0;
  let i = 0;
  /** Whether a slash at `from` starts a value (a regular expression), not a division. */
  const valueStarts = (from: number) => {
    let k = from - 1;
    while (k >= 0 && /\s/.test(out[k] as string)) k--;
    if (k < 0 || /[(,=:[!&|?{};+\-*%<>~^]/.test(out[k] as string)) return true;
    let w = k;
    while (w >= 0 && /[\w$]/.test(out[w] as string)) w--;
    return /^(return|typeof|case|in|of|await|yield|void|delete)$/.test(out.slice(w + 1, k + 1).join(""));
  };
  const template = (from: number) => {
    // `from` is just past a backtick or a closing `}`; returns the index past the literal's end, or at `${`.
    let k = from;
    while (k < src.length) {
      const c = src[k];
      if (c === "\\") k += 2;
      else if (c === "`") return { end: k + 1, open: false };
      else if (c === "$" && src[k + 1] === "{") return { end: k + 2, open: true };
      else k++;
    }
    return { end: src.length, open: false };
  };
  while (i < src.length) {
    const c = src[i] as string;
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      const e = src.indexOf("\n", i);
      const end = e < 0 ? src.length : e;
      wipe(i, end);
      i = end;
    } else if (c === "/" && n === "*") {
      const e = src.indexOf("*/", i + 2);
      const end = e < 0 ? src.length : e + 2;
      wipe(i, end);
      i = end;
    } else if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < src.length && src[k] !== c && src[k] !== "\n") k += src[k] === "\\" ? 2 : 1;
      const end = Math.min(k + 1, src.length);
      strings.set(i, end);
      wipe(i + 1, end - 1);
      i = end;
    } else if (c === "`") {
      const t = template(i + 1);
      strings.set(i, t.end);
      wipe(i + 1, t.open ? t.end - 2 : t.end - 1);
      if (t.open) resume.push(depth);
      i = t.end;
    } else if (c === "}" && resume.length > 0 && resume.at(-1) === depth) {
      resume.pop();
      const t = template(i + 1);
      wipe(i + 1, t.open ? t.end - 2 : t.end - 1);
      if (t.open) resume.push(depth);
      i = t.end;
    } else if (c === "/" && valueStarts(i)) {
      // A regular expression literal (a slash where a value starts, not a division).
      let k = i + 1;
      let cls = false;
      while (k < src.length && src[k] !== "\n") {
        const r = src[k];
        if (r === "\\") k++;
        else if (r === "[") cls = true;
        else if (r === "]") cls = false;
        else if (r === "/" && !cls) break;
        k++;
      }
      k++;
      while (k < src.length && /[a-z]/.test(src[k] as string)) k++;
      wipe(i, k);
      i = k;
    } else {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      i++;
    }
  }
  return { code: out.join(""), strings };
}

/** The index of the bracket closing the one at `open` in blanked code, or the code's length. */
function closing(code: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let k = open; k < code.length; k++) {
    const c = code[k] as string;
    if (pairs[c]) stack.push(pairs[c] as string);
    else if (c === ")" || c === "}" || c === "]") {
      stack.pop();
      if (stack.length === 0) return k;
    }
  }
  return code.length;
}

/** Every test or suite call with a string name: its name and its options object's text ("" without one). */
export function calls(src: string): Call[] {
  const { code, strings } = blank(src);
  const found: Call[] = [];
  for (const m of code.matchAll(/(?<![\w$])(?:it|test|describe|suite)(?:\.(?:only|skip|todo))?\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    let k = open + 1;
    while (/\s/.test(code[k] ?? "")) k++;
    const nameEnd = strings.get(k);
    if (nameEnd === undefined) continue;
    const name = src.slice(k + 1, nameEnd - 1);
    k = nameEnd;
    while (/\s/.test(code[k] ?? "")) k++;
    let options = "";
    if (code[k] === ",") {
      k++;
      while (/\s/.test(code[k] ?? "")) k++;
      if (code[k] === "{") options = src.slice(k, closing(code, k) + 1);
    }
    found.push({ at: m.index, end: closing(code, open), name, options });
  }
  return found;
}

/** The calls in `src` whose options depend on macOS but that carry no [mac] tag, themselves or around them. */
export function untagged(file: string, src: string): Untagged[] {
  const all = calls(src);
  const tagged = all.filter((c) => c.name.includes(MAC_TAG));
  const lineOf = (at: number) => src.slice(0, at).split("\n").length;
  return all
    .filter((c) => MAC_ONLY.test(c.options))
    .filter((c) => !tagged.some((t) => t.at <= c.at && c.at <= t.end))
    .map((c) => ({ file, line: lineOf(c.at), name: c.name }));
}
