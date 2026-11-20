// A small, conservative shell lexer for the risk classifier (T10). It splits a command line into simple
// commands with words and redirections, expands only what it can know ($HOME, ~, the variables it is
// given), and marks everything else (other variables, command substitution) as unresolved. It is not a
// shell: see the known limits in classify.ts. Pure.
//
// Variables the command line assigns itself are followed in a line of plain commands (`;`, `&&`, `||`,
// pipes): an assignment that surely runs gives its value (at the start of a list, or after `&&` for the
// rest of that chain), and `d=$(mktemp …)` a path in the template's folder. Any other binding (after
// `||`, in a pipe or the background, `read`, `export`, …), and every binding in a line with `if`, loops,
// subshells, `eval` or `source`, makes the variable a guess: its old value, marked `unresolved` and
// `guess`, so a write through it still asks and a read through it is still checked.

export interface Word {
  /** The word after quote removal and the expansions the lexer knows. */
  text: string;
  /** Part of the word came from a variable or substitution the lexer can't know. */
  unresolved: boolean;
  /** Contains an unquoted glob character (* ? [). */
  glob: boolean;
  /** Contains a quoted part (affects here-document bodies only). */
  quoted: boolean;
  /** Unresolved only because a variable's value is a guess (its old value, which the line may change). */
  guess?: true;
  /** The whole word is a value that may be empty (a `mktemp` that may have failed). */
  maybeEmpty?: true;
}

export interface Redirect {
  op: ">" | ">>" | ">|" | ">&" | "&>" | "&>>" | "<" | "<>" | "<&" | "<<<";
  target: Word;
}

export interface SimpleCommand {
  words: Word[];
  redirects: Redirect[];
}

export interface ShellParse {
  commands: SimpleCommand[];
  /** Bodies of $(…) and `…`, which run too; the classifier checks them separately. */
  substitutions: string[];
  /** Variables the line binds: a guess inside its $(…) bodies and the scripts it starts. */
  bound: Set<string>;
}

export interface ShellOptions {
  /** Variables whose values are a guess from the start (bound by an enclosing line). */
  uncertain?: ReadonlySet<string>;
}

type Op = "&&" | "||" | "|" | ";" | "&" | "(" | ")" | "\n" | "end";

/** First words that make a line more than plain commands: order of running isn't the order of text. */
const COMPOUND = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "case",
  "esac",
  "for",
  "select",
  "while",
  "until",
  "do",
  "done",
  "function",
  "{",
  "}",
  "!",
  "eval",
  "source",
  ".",
  "coproc",
]);
/** Builtins that bind the variables they name. */
const BINDERS = new Set([
  "export",
  "readonly",
  "declare",
  "typeset",
  "local",
  "read",
  "unset",
  "getopts",
  "mapfile",
  "readarray",
]);
const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/;
/** A value safe to substitute: no splitting, no globbing, not empty. */
const PLAIN_VALUE = /^[^\s*?[\]]+$/;

interface Lookup {
  value: string | undefined;
  guess?: boolean;
  /** The value, or empty (a `mktemp` that may have failed): trusted only as a whole quoted word. */
  maybeEmpty?: boolean;
}

interface Plan {
  /** Every binding is a guess (a compound line). */
  compound: boolean;
  uncertain: ReadonlySet<string>;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

/** Index of the `)` closing the `(` just before `start`, or the end of input. */
function matchParen(src: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") i += 2;
    else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      i = end === -1 ? src.length : end + 1;
    } else if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') i += src[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "(") {
      depth++;
      i++;
    } else if (c === ")") {
      depth--;
      if (depth === 0) return i;
      i++;
    } else i++;
  }
  return src.length;
}

/** Finds $(…) and `…` in text where the shell would expand them (here-document bodies). */
function scanSubstitutions(text: string, out: string[]): void {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "$" && text[i + 1] === "(") {
      const end = matchParen(text, i + 2);
      out.push(text.slice(i + 2, end));
      i = end;
    } else if (text[i] === "`") {
      const end = text.indexOf("`", i + 1);
      out.push(text.slice(i + 1, end === -1 ? text.length : end));
      i = end === -1 ? text.length : end;
    }
  }
}

export function parseShell(
  src: string,
  vars: Readonly<Record<string, string>>,
  options: ShellOptions = {},
): ShellParse {
  const uncertain = options.uncertain ?? new Set<string>();
  const first = lex(src, vars, { compound: false, uncertain }, false);
  if (first.bound.size === 0 && uncertain.size === 0) return first.parse;
  const plan: Plan = first.compound
    ? { compound: true, uncertain: new Set([...uncertain, ...first.bound]) }
    : { compound: false, uncertain };
  return lex(src, vars, plan, true).parse;
}

type LexWord = Word & { fresh: boolean; hard?: boolean; maybe?: string; sub?: string };

function lex(
  src: string,
  vars: Readonly<Record<string, string>>,
  plan: Plan,
  track: boolean,
): { parse: ShellParse; bound: Set<string>; compound: boolean } {
  const commands: SimpleCommand[] = [];
  const substitutions: string[] = [];
  const bound = new Set<string>();
  let compound = false;
  // Tracking (the second pass of a plain line): values the line set, names it made a guess.
  const set = new Map<string, { value: string; maybeEmpty?: boolean }>();
  const dead = new Set<string>(plan.uncertain);
  let scoped: Array<{
    name: string;
    prev: { value: string; maybeEmpty?: boolean } | undefined;
    listStart: boolean;
    mktemp: boolean;
  }> = [];
  let prevOp: Op = ";";
  /** Word objects as they leave the lexer, mapped to their internal state. */
  const internal = new WeakMap<Word, LexWord>();

  const lookup = (name: string): Lookup => {
    if (plan.compound ? plan.uncertain.has(name) : dead.has(name)) return { value: vars[name], guess: true };
    const v = set.get(name);
    if (v) return { value: v.value, ...(v.maybeEmpty ? { maybeEmpty: true } : {}) };
    return { value: vars[name] };
  };
  let cur: SimpleCommand = { words: [], redirects: [] };
  let word: LexWord | null = null;
  let pendingRedirect: Redirect["op"] | "<<" | "<<-" | null = null;
  const heredocs: Array<{ delim: string; strip: boolean; expand: boolean }> = [];
  const n = src.length;
  let i = 0;

  const start = (): LexWord => {
    word ??= { text: "", unresolved: false, glob: false, quoted: false, fresh: true };
    return word;
  };
  const endWord = () => {
    if (!word) return;
    const lw = word;
    // A maybe-empty value counts only as the whole word; anything around it and it is unknown.
    if (lw.maybe !== undefined && lw.text !== lw.maybe) lw.hard = true;
    const { fresh: _fresh, hard, maybe, sub: _sub, guess: _guess, maybeEmpty: _me, ...rest } = lw;
    const w: Word = rest;
    if (lw.unresolved && !hard) w.guess = true;
    if (maybe !== undefined && !hard) w.maybeEmpty = true;
    if (hard) w.unresolved = true;
    internal.set(w, lw);
    word = null;
    if (pendingRedirect === "<<" || pendingRedirect === "<<-") {
      heredocs.push({ delim: w.text, strip: pendingRedirect === "<<-", expand: !w.quoted });
    } else if (pendingRedirect) {
      cur.redirects.push({ op: pendingRedirect, target: w });
    } else {
      cur.words.push(w);
    }
    pendingRedirect = null;
  };
  /** The names a command binds, and whether it is a plain assignment (only `NAME=value` words). */
  const bindings = (c: SimpleCommand): { names: string[]; plain: boolean } => {
    const names: string[] = [];
    let i = 0;
    while (i < c.words.length && COMPOUND.has(c.words[i]?.text ?? "")) i++;
    const lead = i;
    const assigned: string[] = [];
    for (; i < c.words.length; i++) {
      const m = ASSIGN.exec(c.words[i]?.text ?? "");
      if (!m?.[1]) break;
      assigned.push(m[1]);
    }
    // Assignments before a command word only set that command's environment, not the shell's.
    if (i === c.words.length) names.push(...assigned);
    const plain = lead === 0 && i === c.words.length && names.length > 0;
    const head = c.words[i]?.text ?? "";
    const after = c.words.slice(i + 1).map((w) => w.text);
    if (BINDERS.has(head)) {
      for (const a of after) {
        const name = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=|$)/.exec(a)?.[1];
        if (name) names.push(name);
      }
    } else if (head === "printf") {
      const v = after.indexOf("-v");
      const name = v === -1 ? undefined : after[v + 1];
      if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) names.push(name);
    } else if ((c.words[0]?.text === "for" || c.words[0]?.text === "select") && c.words[1]) {
      names.push(c.words[1].text);
    }
    return { names, plain };
  };

  /** The path `mktemp …` would print, when it is plain enough to know; undefined otherwise. */
  const mktempPath = (body: string): string | undefined => {
    const inner = lex(
      body,
      Object.fromEntries(
        [...Object.keys(vars), ...set.keys()].flatMap((k) => {
          const l = lookup(k);
          return l.value !== undefined && !l.guess && !l.maybeEmpty ? [[k, l.value]] : [];
        }),
      ),
      { compound: false, uncertain: new Set() },
      false,
    ).parse;
    const words = inner.commands.length === 1 ? (inner.commands[0]?.words ?? []) : [];
    if (inner.substitutions.length > 0 || words[0]?.text !== "mktemp" || words.some((w) => w.unresolved))
      return undefined;
    let prefix: string | undefined;
    let dir: string | undefined;
    let template: string | undefined;
    const args = words.slice(1).map((w) => w.text);
    for (let k = 0; k < args.length; k++) {
      const a = args[k] as string;
      if (/^-[dqu]+$/.test(a)) continue;
      if (a === "-t") prefix = args[++k];
      else if (a === "-p") dir = args[++k];
      else if (a.startsWith("-")) return undefined;
      else if (template === undefined) template = a;
      else return undefined;
    }
    const tmp = lookup("TMPDIR");
    const tmpdir = tmp.value !== undefined && !tmp.guess && !tmp.maybeEmpty ? tmp.value : undefined;
    let path: string | undefined;
    if (template !== undefined && prefix === undefined) {
      if (template.includes("/")) path = template.startsWith("/") && dir === undefined ? template : undefined;
      else path = dir?.startsWith("/") ? `${dir}/${template}` : undefined;
    } else if (template === undefined && dir === undefined) {
      path = tmpdir === undefined ? undefined : `${tmpdir}/${prefix ?? "tmp"}.XXXXXXXXXX`;
    }
    return path !== undefined && PLAIN_VALUE.test(path) ? path : undefined;
  };

  const kill = (name: string) => {
    dead.add(name);
    set.delete(name);
  };
  /** Ends a list (or its part before `||`): what was set only inside it is a guess from here on. */
  const settle = (background: boolean) => {
    for (const s of [...scoped].reverse()) {
      if (background) {
        if (dead.has(s.name)) continue;
        if (s.prev) set.set(s.name, s.prev);
        else set.delete(s.name);
      } else if (!s.listStart) kill(s.name);
      else if (s.mktemp && !dead.has(s.name)) {
        const v = set.get(s.name);
        if (v) set.set(s.name, { value: v.value, maybeEmpty: true });
      }
    }
    scoped = [];
  };

  const endCommand = (op: Op) => {
    endWord();
    const c = cur;
    cur = { words: [], redirects: [] };
    if (c.words.length > 0 || c.redirects.length > 0) {
      commands.push(c);
      const head = c.words[0]?.text ?? "";
      if (COMPOUND.has(head)) compound = true;
      const { names, plain } = bindings(c);
      for (const name of names) bound.add(name);
      if (track && !plan.compound && names.length > 0) {
        const sure =
          plain && (prevOp === ";" || prevOp === "\n" || prevOp === "&&") && op !== "|" && op !== "&";
        for (const w of sure ? c.words : []) {
          const m = ASSIGN.exec(w.text);
          const name = m?.[1];
          if (!name) continue;
          const lw = internal.get(w);
          const value = m?.[2]
            ? undefined
            : lw?.sub !== undefined && w.text === `${name}=$(…)`
              ? mktempPath(lw.sub)
              : w.unresolved
                ? undefined
                : w.text.slice(m[0].length);
          if (value === undefined || !PLAIN_VALUE.test(value)) {
            kill(name);
            continue;
          }
          scoped.push({
            name,
            prev: set.get(name),
            listStart: prevOp === ";" || prevOp === "\n",
            mktemp: lw?.sub !== undefined,
          });
          dead.delete(name);
          set.set(name, { value });
        }
        if (!sure) for (const name of names) kill(name);
      }
    }
    if (op === "(" || op === ")") compound = true;
    if (track && !plan.compound) {
      if (op === "||") settle(false);
      else if (op === ";" || op === "\n" || op === "end") settle(false);
      else if (op === "&") settle(true);
    }
    prevOp = op === "(" || op === ")" || op === "end" ? ";" : op;
  };
  const unresolved = (w: LexWord, text: string) => {
    w.unresolved = true;
    w.hard = true;
    w.text += text;
  };
  /** Appends variable `name`'s value to the word, as far as it is known. */
  const expand = (w: LexWord, name: string, raw: string, quoted: boolean) => {
    const l = lookup(name);
    if (l.value === undefined) return unresolved(w, raw);
    if (l.maybeEmpty) {
      if (w.text !== "" || !quoted || w.maybe !== undefined) return unresolved(w, raw);
      w.maybe = l.value;
    } else if (l.guess) w.unresolved = true;
    w.text += l.value;
  };

  const readDollar = (j: number, quoted = false): number => {
    const w = start();
    w.fresh = false;
    const next = src[j + 1];
    if (next === "(") {
      if (src[j + 2] === "(") {
        const end = matchParen(src, j + 2);
        unresolved(w, "$((…))");
        return Math.min(n, end + 2);
      }
      const end = matchParen(src, j + 2);
      const body = src.slice(j + 2, end);
      substitutions.push(body);
      // `NAME=$(…)`: kept, in case it is a `mktemp` whose path is known.
      if (!w.unresolved && /^[A-Za-z_][A-Za-z0-9_]*=$/.test(w.text)) w.sub = body;
      unresolved(w, "$(…)");
      return end + 1;
    }
    if (next === "{") {
      const end = src.indexOf("}", j + 2);
      const body = src.slice(j + 2, end === -1 ? n : end);
      if (NAME.test(body) && body.match(NAME)?.[0] === body) expand(w, body, `\${${body}}`, quoted);
      else unresolved(w, `\${${body}}`);
      return end === -1 ? n : end + 1;
    }
    if (next === "'") {
      let k = j + 2;
      while (k < n && src[k] !== "'") {
        if (src[k] === "\\" && k + 1 < n) {
          const e = src[k + 1];
          w.text += e === "n" ? "\n" : e === "t" ? "\t" : (e ?? "");
          k += 2;
        } else {
          w.text += src[k];
          k++;
        }
      }
      w.quoted = true;
      return k + 1;
    }
    const name = src.slice(j + 1).match(NAME)?.[0];
    if (name) {
      expand(w, name, `$${name}`, quoted);
      return j + 1 + name.length;
    }
    if (next !== undefined && "?$!#@*-0123456789".includes(next)) {
      unresolved(w, `$${next}`);
      return j + 2;
    }
    w.text += "$";
    return j + 1;
  };

  const readBacktick = (j: number): number => {
    const w = start();
    w.fresh = false;
    let k = j + 1;
    while (k < n && src[k] !== "`") k += src[k] === "\\" ? 2 : 1;
    substitutions.push(src.slice(j + 1, k));
    unresolved(w, "`…`");
    return k + 1;
  };

  const readDouble = (j: number): number => {
    const w = start();
    w.fresh = false;
    w.quoted = true;
    let k = j;
    while (k < n && src[k] !== '"') {
      const c = src[k];
      if (c === "\\" && k + 1 < n && '$`"\\\n'.includes(src[k + 1] ?? "")) {
        if (src[k + 1] !== "\n") w.text += src[k + 1];
        k += 2;
      } else if (c === "$") k = readDollar(k, true);
      else if (c === "`") k = readBacktick(k);
      else {
        w.text += c;
        k++;
      }
    }
    return k + 1;
  };

  const skipHeredocs = (j: number): number => {
    let k = j;
    while (heredocs.length > 0) {
      const doc = heredocs.shift();
      if (!doc) break;
      const body: string[] = [];
      while (k < n) {
        const nl = src.indexOf("\n", k);
        const line = src.slice(k, nl === -1 ? n : nl);
        k = nl === -1 ? n : nl + 1;
        if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.delim) break;
        body.push(line);
      }
      if (doc.expand) scanSubstitutions(body.join("\n"), substitutions);
    }
    return k;
  };

  while (i < n) {
    const c = src[i] as string;
    if (c === "\\") {
      if (src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      const w = start();
      w.fresh = false;
      w.quoted = true;
      w.text += src[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (c === "'") {
      const w = start();
      w.fresh = false;
      w.quoted = true;
      const end = src.indexOf("'", i + 1);
      w.text += src.slice(i + 1, end === -1 ? n : end);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (c === '"') {
      i = readDouble(i + 1);
      continue;
    }
    if (c === "$") {
      i = readDollar(i);
      continue;
    }
    if (c === "`") {
      i = readBacktick(i);
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
      continue;
    }
    if (c === "\n") {
      endCommand("\n");
      i = skipHeredocs(i + 1);
      continue;
    }
    if (c === "#" && !word) {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? n : nl;
      continue;
    }
    if (c === "&" && src[i + 1] === ">") {
      endWord();
      pendingRedirect = src[i + 2] === ">" ? "&>>" : "&>";
      i += pendingRedirect.length;
      continue;
    }
    if (c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
      let op = c as Op;
      i++;
      if ((c === "&" || c === "|") && src[i] === c) {
        op = c === "&" ? "&&" : "||";
        i++;
      } else if (c === ";" && src[i] === ";") i++;
      else if (c === "|" && src[i] === "&") i++;
      endCommand(op);
      continue;
    }
    if (c === ">" || c === "<") {
      // Closures assign `word`, which TypeScript's narrowing can't see.
      const w0 = word as (Word & { fresh: boolean }) | null;
      const fdOnly = w0 !== null && !w0.unresolved && !w0.quoted && /^\d+$/.test(w0.text);
      if (fdOnly) word = null;
      else endWord();
      let op: Redirect["op"] | "<<" | "<<-";
      let j = i + 1;
      if (c === ">") {
        if (src[j] === ">") op = ">>";
        else if (src[j] === "|") op = ">|";
        else if (src[j] === "&") op = ">&";
        else op = ">";
      } else if (src[j] === "<") {
        if (src[j + 1] === "<") op = "<<<";
        else if (src[j + 1] === "-") op = "<<-";
        else op = "<<";
      } else if (src[j] === "&") op = "<&";
      else if (src[j] === ">") op = "<>";
      else op = "<";
      j = i + op.length;
      pendingRedirect = op;
      i = j;
      continue;
    }
    const w = start();
    if (c === "~" && (w.fresh || (!w.unresolved && !w.quoted && /^[A-Za-z_][A-Za-z0-9_]*=$/.test(w.text)))) {
      const after = src[i + 1];
      if (after === undefined || after === "/" || " \t\n;|&<>()".includes(after)) {
        expand(w, "HOME", "~", false);
      } else unresolved(w, "~");
      w.fresh = false;
      i++;
      continue;
    }
    if (c === "*" || c === "?" || c === "[") w.glob = true;
    // Brace expansion (`{a,b}`, `{1..3}`) makes one word several paths FUSHI doesn't list: an unquoted `{`
    // leaves the word unresolved (fail closed).
    if (c === "{") w.unresolved = true;
    w.fresh = false;
    w.text += c;
    i++;
  }
  endCommand("end");
  return { parse: { commands, substitutions, bound }, bound, compound };
}
