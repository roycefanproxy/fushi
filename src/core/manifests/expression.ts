// Expression arguments of tool manifests (owner decision 2026-12-02): a small formula language a pack
// allows for one argument, such as a metrics expression: function calls with typed parameters, numbers,
// operators, and `$name = expr` statements. A hand-written tokenizer and recursive-descent parser check the
// session's text against the manifest's allowlist before anything runs; what isn't in the grammar, or isn't
// allowed, is refused with its position. The argv gets a canonical re-serialisation of what was parsed (one
// statement per line, single spaces around binary operators, a compound right-hand side in parentheses),
// never the session's own text. Strings hold printable ASCII by default and never `$`: an evaluator may
// expand `$name` as text, even inside a string. Pure; linear in the text's length, besides the patterns the
// pack declares, which never run on more than a parameter's maxLen.
import {
  type ExpressionFunction,
  type ExpressionOperator,
  type ExpressionParam,
  STRING_MAX_DEFAULT,
} from "./args.ts";

/** What the checker needs of an `expression` argument (./args.ts has its schema). */
export interface ExpressionSpec {
  maxLength: number;
  maxDepth: number;
  statements: boolean;
  maxStatements?: number | undefined;
  operators: readonly ExpressionOperator[];
  numbers: boolean;
  constants: readonly string[];
  functions: Readonly<Record<string, ExpressionFunction>>;
  /** What a string may hold (./args.ts): printable ASCII, or any character but controls and the like. */
  strings: "ascii" | "unicode";
}

export type ExpressionResult = { ok: true; text: string } | { ok: false; reason: string };

/** Checks an expression against its spec; on success, the canonical text the argv gets. Never throws. */
export function checkExpression(spec: ExpressionSpec, raw: unknown): ExpressionResult {
  if (typeof raw !== "string") return { ok: false, reason: "must be a string" };
  if (raw.length > spec.maxLength) return { ok: false, reason: `longer than ${spec.maxLength} characters` };
  try {
    return { ok: true, text: new Parser(spec, raw).program() };
  } catch (err) {
    if (err instanceof Refused) return { ok: false, reason: err.message };
    throw err;
  }
}

/** One sentence for the session's schema: what the expression may contain. */
export function expressionSummary(spec: ExpressionSpec): string {
  const parts: string[] = [];
  const fns = Object.entries(spec.functions).map(([name, f]) => {
    const kinds = f.params.map((p) => (typeof p === "string" ? p : "string"));
    const min = f.minArgs ?? f.params.length;
    const max = f.maxArgs ?? f.params.length;
    const repeat = max > kinds.length ? ", …" : "";
    const arity = min !== kinds.length || max !== kinds.length ? ` (${min} to ${max} arguments)` : "";
    return `${name}(${kinds.join(", ")}${repeat})${arity}`;
  });
  if (fns.length > 0) parts.push(`functions ${fns.join(", ")}`);
  if (spec.numbers) parts.push("numbers");
  if (spec.constants.length > 0) parts.push(`the names ${spec.constants.join(", ")}`);
  const binary = spec.operators.filter((o) => o !== "()" && o !== "-x" && o !== "!x");
  if (binary.length > 0) parts.push(`operators ${binary.join(" ")}`);
  if (spec.operators.includes("()")) parts.push("parentheses");
  const unary = spec.operators.filter((o) => o === "-x" || o === "!x").map((o) => o.slice(0, 1));
  if (unary.length > 0) parts.push(`unary ${unary.join(" ")}`);
  const statements = spec.statements
    ? ` Up to ${spec.maxStatements ?? 1} statements, one per line (or separated by ;): \`$name = <expression>\` lines, then the result, an expression on its own.`
    : " One expression, no statements.";
  const strings =
    spec.strings === "ascii"
      ? "printable ASCII, without $ or escapes"
      : "without $, escapes or control characters";
  return `An expression of: ${parts.join("; ")}.${statements} Strings are double-quoted, ${strings}; no comments.`;
}

class Refused extends Error {}

type Kind = "num" | "str" | "id" | "var" | "op" | "(" | ")" | "," | "sep" | "end";
interface Tok {
  k: Kind;
  text: string;
  at: number;
}

/** A variable's current value: an expression, or a string literal not yet (or already) passed to a function. */
type Var =
  | { type: "expr" }
  | { type: "string"; value: string; at: number; used: boolean; passed: Set<string> };

const BINARY_LEVELS: readonly (readonly string[])[] = [
  ["||"],
  ["&&"],
  ["==", "!=", "<", "<=", ">", ">="],
  ["+", "-"],
  ["*", "/", "%"],
];
const TWO_CHAR = new Set(["==", "!=", "<=", ">=", "&&", "||"]);
const ONE_CHAR = new Set(["+", "-", "*", "/", "%", "<", ">", "!", "="]);
const NUMBER = /(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const IDENT_START = /[A-Za-z_]/;
const IDENT_CHAR = /[A-Za-z0-9_]/;
const MAX_NAME = 64;
const MAX_NUMBER = 32;

class Parser {
  readonly #spec: ExpressionSpec;
  readonly #src: string;
  readonly #toks: Tok[];
  #pos = 0;
  readonly #vars = new Map<string, Var>();
  readonly #regexes = new Map<string, RegExp>();
  /** Whether the assignment's right-hand side being parsed applied an operator at its top level. */
  #compound = false;

  constructor(spec: ExpressionSpec, src: string) {
    this.#spec = spec;
    this.#src = src;
    this.#toks = this.#tokenize();
  }

  program(): string {
    const out: string[] = [];
    const max = this.#spec.statements ? (this.#spec.maxStatements ?? 1) : 1;
    this.#skipSeps();
    if (this.#peek().k === "end") throw new Refused("is empty: give an expression");
    for (;;) {
      const start = this.#peek();
      const s = this.#statement();
      const after = this.#peek();
      if (after.k !== "sep" && after.k !== "end") this.#fail(after, `unexpected ${this.#describe(after)}`);
      this.#skipSeps();
      const next = this.#peek();
      out.push(s.text);
      if (next.k === "end") {
        if (s.assign)
          this.#fail(
            start,
            "the last statement must be the result, an expression on its own (such as the $variable just assigned)",
          );
        break;
      }
      if (!this.#spec.statements) this.#fail(next, "a second statement: this argument takes one expression");
      if (out.length >= max) this.#fail(next, `more than ${max} statements`);
      if (!s.assign)
        this.#fail(
          start,
          "only the last statement may be a bare expression: assign this one to a $variable, or remove it",
        );
    }
    for (const [name, v] of this.#vars)
      if (v.type === "string" && !v.used)
        this.#fail(
          { k: "var", text: name, at: v.at },
          `the string assigned to $${name} is never passed to a function: every string must be a function's argument`,
        );
    return out.join("\n");
  }

  #statement(): { assign: boolean; text: string } {
    const t = this.#peek();
    const next = this.#toks[this.#pos + 1];
    const assigns = next?.k === "op" && next.text === "=";
    if (t.k === "id" && assigns)
      this.#fail(
        t,
        `"${t.text} = …" isn't taken: only a $variable is assigned, and the result is the last statement on its own`,
      );
    if (t.k !== "var" || !assigns) return { assign: false, text: this.#binary(0, 0) };
    if (!this.#spec.statements) this.#fail(t, "assignments aren't taken: this argument takes one expression");
    this.#pos += 2;
    const prev = this.#vars.get(t.text);
    if (prev?.type === "string" && !prev.used)
      this.#fail(
        t,
        `$${t.text} is assigned again, but the string it held was never passed to a function: every string must be a function's argument`,
      );
    const rhs = this.#peek();
    const end = this.#toks[this.#pos + 1]?.k;
    if (rhs.k === "str" && (end === "sep" || end === "end")) {
      this.#pos++;
      this.#vars.set(t.text, { type: "string", value: rhs.text, at: t.at, used: false, passed: new Set() });
      return { assign: true, text: `$${t.text} = "${rhs.text}"` };
    }
    const text = this.#rhs();
    this.#vars.set(t.text, { type: "expr" });
    return { assign: true, text: `$${t.text} = ${text}` };
  }

  /**
   * An assignment's right-hand side, one level deep, as if in parentheses. An evaluator may expand `$name` as
   * text, so the canonical text wraps a compound right-hand side in them: `$a = (x + 1)` then `$a * 2` stays
   * `(x + 1) * 2`. The session may write that wrapper itself, `()` allowed or not; a written one is kept, so
   * the canonical text checks to itself.
   */
  #rhs(): string {
    const open = this.#peek();
    const wrapped = open.k === "(" && this.#closesStatement();
    if (wrapped) this.#pos++;
    this.#compound = false;
    const inner = this.#binary(0, 1);
    if (wrapped) this.#expect(")", open);
    return wrapped || this.#compound ? `(${inner})` : inner;
  }

  /** Whether the `(` at the current token closes right before the statement ends. Linear in the statement. */
  #closesStatement(): boolean {
    let open = 0;
    for (let i = this.#pos; i < this.#toks.length; i++) {
      const k = (this.#toks[i] as Tok).k;
      if (k === "(") open++;
      else if (k === ")" && --open === 0) {
        const after = this.#toks[i + 1]?.k;
        return after === "sep" || after === "end";
      } else if (k === "sep" || k === "end") return false;
    }
    return false;
  }

  #binary(level: number, depth: number): string {
    const ops = BINARY_LEVELS[level];
    if (ops === undefined) return this.#unary(depth);
    let left = this.#binary(level + 1, depth);
    for (;;) {
      const t = this.#peek();
      if (t.k !== "op" || !ops.includes(t.text)) return left;
      if (!this.#spec.operators.includes(t.text as ExpressionOperator))
        this.#fail(t, `operator ${t.text} isn't allowed${this.#allowedOperators()}`);
      this.#pos++;
      if (depth === 1) this.#compound = true;
      left = `${left} ${t.text} ${this.#binary(level + 1, depth)}`;
    }
  }

  #unary(depth: number): string {
    const t = this.#peek();
    if (t.k === "op" && (t.text === "-" || t.text === "!")) {
      if (!this.#spec.operators.includes(`${t.text}x` as ExpressionOperator))
        this.#fail(t, `unary ${t.text} isn't allowed${this.#allowedOperators()}`);
      this.#deeper(t, depth);
      this.#pos++;
      if (depth === 1) this.#compound = true;
      const inner = this.#unary(depth + 1);
      // `- -1`, never `--1`, which an evaluator may read as one operator.
      return `${t.text}${inner.startsWith("-") || inner.startsWith("!") ? " " : ""}${inner}`;
    }
    return this.#primary(depth);
  }

  #primary(depth: number): string {
    const t = this.#next();
    switch (t.k) {
      case "num":
        if (!this.#spec.numbers) this.#fail(t, `numbers aren't allowed here (${t.text})`);
        return t.text;
      case "str":
        return this.#fail(
          t,
          `a string goes only into a function's string argument${this.#spec.statements ? " or a $variable assignment" : ""}`,
        );
      case "var": {
        const v = this.#variable(t);
        if (v.type === "string")
          this.#fail(t, `$${t.text} holds a string: pass it only to a function's string argument`);
        return `$${t.text}`;
      }
      case "id":
        if (this.#peek().k === "(") return this.#call(t, depth);
        if (this.#spec.constants.includes(t.text)) return t.text;
        if (Object.hasOwn(this.#spec.functions, t.text))
          this.#fail(t, `${t.text} is a function: call it as ${t.text}(…)`);
        return this.#fail(t, `unknown name ${t.text}${this.#allowedNames()}`);
      case "(": {
        if (!this.#spec.operators.includes("()")) this.#fail(t, "parentheses for grouping aren't allowed");
        this.#deeper(t, depth);
        const inner = this.#binary(0, depth + 1);
        this.#expect(")", t);
        return `(${inner})`;
      }
      default:
        return this.#fail(t, `expected a value, found ${this.#describe(t)}`);
    }
  }

  #call(name: Tok, depth: number): string {
    if (!Object.hasOwn(this.#spec.functions, name.text))
      this.#fail(name, `unknown function ${name.text}${this.#allowedFunctions()}`);
    const fn = this.#spec.functions[name.text] as ExpressionFunction;
    this.#deeper(name, depth);
    const open = this.#next(); // "("
    const min = fn.minArgs ?? fn.params.length;
    const max = fn.maxArgs ?? fn.params.length;
    const args: string[] = [];
    if (this.#peek().k === ")") this.#pos++;
    else
      for (;;) {
        const at = this.#peek();
        if (args.length >= max)
          this.#fail(at, `${name.text} takes at most ${max} argument${max === 1 ? "" : "s"}`);
        const param = fn.params[Math.min(args.length, fn.params.length - 1)] as ExpressionParam;
        args.push(this.#argument(param, name.text, args.length + 1, depth + 1));
        const sep = this.#next();
        if (sep.k === ",") continue;
        if (sep.k === ")") break;
        if (sep.k === "sep" && sep.text === ";") this.#fail(sep, "a ; inside parentheses");
        if (sep.k === "end" || sep.k === "sep")
          this.#fail(open, `${name.text}( isn't closed: a ) is missing`);
        this.#fail(
          sep,
          `expected , or ) after argument ${args.length} of ${name.text}, found ${this.#describe(sep)}`,
        );
      }
    if (args.length < min)
      this.#fail(
        name,
        `${name.text} takes at least ${min} argument${min === 1 ? "" : "s"}, got ${args.length}`,
      );
    return `${name.text}(${args.join(", ")})`;
  }

  #argument(param: ExpressionParam, fn: string, n: number, depth: number): string {
    if (param === "expr") return this.#binary(0, depth);
    if (param === "number") {
      const t = this.#next();
      const neg = t.k === "op" && t.text === "-";
      const num = neg ? this.#next() : t;
      if (num.k !== "num")
        this.#fail(t, `argument ${n} of ${fn} must be a number, found ${this.#describe(t)}`);
      return `${neg ? "-" : ""}${num.text}`;
    }
    const t = this.#next();
    if (t.k === "str") {
      this.#matches(param, t.text, fn, n, t);
      return `"${t.text}"`;
    }
    if (t.k === "var" && this.#spec.statements) {
      const v = this.#variable(t);
      if (v.type !== "string")
        this.#fail(t, `argument ${n} of ${fn} must be a string, and $${t.text} holds an expression`);
      const key = `${param.maxLen ?? ""} ${param.pattern ?? ""}`;
      if (!v.passed.has(key)) {
        this.#matches(param, v.value, fn, n, t);
        v.passed.add(key);
      }
      v.used = true;
      return `$${t.text}`;
    }
    return this.#fail(t, `argument ${n} of ${fn} must be a double-quoted string, found ${this.#describe(t)}`);
  }

  #matches(param: Exclude<ExpressionParam, string>, value: string, fn: string, n: number, at: Tok): void {
    const pattern = param.pattern;
    if (pattern === undefined)
      this.#fail(at, `argument ${n} of ${fn}: its pattern (patternOf ${param.patternOf}) isn't resolved`);
    // The length first: a pattern's regex never runs on more than its parameter takes.
    const max = param.maxLen ?? STRING_MAX_DEFAULT;
    if (value.length > max) this.#fail(at, `argument ${n} of ${fn} is longer than ${max} characters`);
    let re = this.#regexes.get(pattern);
    if (!re) {
      re = new RegExp(`^(?:${pattern})$`, "u");
      this.#regexes.set(pattern, re);
    }
    if (!re.test(value)) {
      const shown = value.length > 80 ? `${value.slice(0, 80)}…` : value;
      this.#fail(at, `argument ${n} of ${fn} ("${shown}") does not match its pattern ${pattern}`);
    }
  }

  #variable(t: Tok): Var {
    if (!this.#spec.statements) this.#fail(t, "$variables aren't taken: this argument takes one expression");
    const v = this.#vars.get(t.text);
    if (!v) this.#fail(t, `$${t.text} is used before it is assigned`);
    return v;
  }

  #deeper(t: Tok, depth: number): void {
    if (depth + 1 > this.#spec.maxDepth)
      this.#fail(t, `nested deeper than ${this.#spec.maxDepth} (calls, parentheses and unary operators)`);
  }

  #expect(k: Kind, open: Tok): void {
    const t = this.#next();
    if (t.k === k) return;
    if (t.k === "sep" && t.text === ";") this.#fail(t, "a ; inside parentheses");
    if (t.k === "end" || t.k === "sep") this.#fail(open, "this ( isn't closed: a ) is missing");
    this.#fail(t, `expected ${k}, found ${this.#describe(t)}`);
  }

  #peek(): Tok {
    return this.#toks[this.#pos] as Tok;
  }

  #next(): Tok {
    const t = this.#toks[this.#pos] as Tok;
    if (t.k !== "end") this.#pos++;
    return t;
  }

  #skipSeps(): void {
    while (this.#peek().k === "sep") this.#pos++;
  }

  #allowedOperators(): string {
    const ops = this.#spec.operators;
    return ops.length > 0 ? ` (allowed: ${ops.join(" ")})` : " (no operators are allowed)";
  }

  #allowedFunctions(): string {
    const names = Object.keys(this.#spec.functions);
    return names.length > 0 ? ` (functions: ${names.join(", ")})` : " (no functions are allowed)";
  }

  #allowedNames(): string {
    const c = this.#spec.constants;
    return `${this.#allowedFunctions()}${c.length > 0 ? `; names: ${c.join(", ")}` : ""}`;
  }

  #describe(t: Tok): string {
    switch (t.k) {
      case "end":
        return "the end of the expression";
      case "sep":
        return t.text === ";" ? ";" : "a line break";
      case "str":
        return `a string "${t.text.length > 40 ? `${t.text.slice(0, 40)}…` : t.text}"`;
      case "var":
        return `$${t.text}`;
      default:
        return t.text;
    }
  }

  #fail(t: Tok, message: string): never {
    throw new Refused(`at ${this.#where(t.at)}: ${message}`);
  }

  #where(offset: number): string {
    let line = 1;
    let col = 1;
    for (let i = 0; i < offset && i < this.#src.length; i++) {
      const c = this.#src[i];
      if (c === "\n" || (c === "\r" && this.#src[i + 1] !== "\n")) {
        line++;
        col = 1;
      } else if (c !== "\r") col++;
    }
    return `line ${line}, column ${col}`;
  }

  #tokenize(): Tok[] {
    const src = this.#src;
    const toks: Tok[] = [];
    let parens = 0;
    let i = 0;
    const at = (offset: number): Tok => ({ k: "end", text: "", at: offset });
    while (i < src.length) {
      const c = src[i] as string;
      if (c === " " || c === "\t") {
        i++;
        continue;
      }
      if (c === "\n" || c === "\r") {
        // Inside parentheses a line break is only layout; outside, it ends a statement.
        if (parens === 0) toks.push({ k: "sep", text: "\n", at: i });
        i += c === "\r" && src[i + 1] === "\n" ? 2 : 1;
        continue;
      }
      if (c === ";") {
        toks.push({ k: "sep", text: ";", at: i++ });
        continue;
      }
      if (c === '"') {
        const start = i++;
        let value = "";
        for (;;) {
          if (i >= src.length || src[i] === "\n" || src[i] === "\r")
            this.#fail(at(start), "this string isn't closed on its line: a \" is missing");
          const d = String.fromCodePoint(src.codePointAt(i) ?? 0);
          if (d === '"') break;
          if (d === "\\") this.#fail(at(i), "escapes (\\) aren't taken in a string");
          if (d === "$")
            this.#fail(at(i), "$ isn't taken in a string: an evaluator may read $name there as a variable");
          const problem = this.#spec.strings === "unicode" ? badChar(d) : notPrintableAscii(d);
          if (problem) this.#fail(at(i), `${problem} in a string`);
          value += d;
          i += d.length;
        }
        i++;
        toks.push({ k: "str", text: value, at: start });
        continue;
      }
      if (isDigit(c) || (c === "." && isDigit(src[i + 1]))) {
        NUMBER.lastIndex = i;
        const m = NUMBER.exec(src);
        const text = m?.[0] ?? c;
        const after = src[i + text.length];
        if (text.length > MAX_NUMBER || (after !== undefined && (IDENT_CHAR.test(after) || after === ".")))
          this.#fail(at(i), `malformed number ${JSON.stringify(src.slice(i, i + text.length + 1))}`);
        if (/^0\d/.test(text))
          this.#fail(at(i), `a number can't start with 0 (${text}): an evaluator may read it as octal`);
        toks.push({ k: "num", text, at: i });
        i += text.length;
        continue;
      }
      if (c === "$" || IDENT_START.test(c)) {
        const start = i;
        const sigil = c === "$" ? 1 : 0;
        if (sigil && !IDENT_START.test(src[i + 1] ?? ""))
          this.#fail(at(i), "$ starts a variable name, such as $total: a letter or _ follows it");
        i += sigil;
        const nameStart = i;
        while (i < src.length && IDENT_CHAR.test(src[i] as string)) i++;
        const text = src.slice(nameStart, i);
        if (text.length > MAX_NAME) this.#fail(at(start), `a name longer than ${MAX_NAME} characters`);
        toks.push({ k: sigil ? "var" : "id", text, at: start });
        continue;
      }
      const two = src.slice(i, i + 2);
      if (TWO_CHAR.has(two)) {
        toks.push({ k: "op", text: two, at: i });
        i += 2;
        continue;
      }
      if (ONE_CHAR.has(c)) {
        toks.push({ k: "op", text: c, at: i++ });
        continue;
      }
      if (c === "(" || c === ")" || c === ",") {
        if (c === "(") parens++;
        else if (c === ")" && parens > 0) parens--;
        toks.push({ k: c, text: c, at: i++ });
        continue;
      }
      this.#fail(at(i), refusedChar(String.fromCodePoint(src.codePointAt(i) ?? 0)));
    }
    toks.push({ k: "end", text: "", at: src.length });
    return toks;
  }
}

function isDigit(c: string | undefined): boolean {
  return c !== undefined && c >= "0" && c <= "9";
}

/**
 * A character (one code point) no string may hold: controls, format characters (zero-width, bidi, tags),
 * surrogates, private-use and unassigned code points, line and paragraph separators.
 */
function badChar(c: string): string | undefined {
  if (/^[\p{C}\p{Zl}\p{Zp}]$/u.test(c)) return `control or format character U+${hex(c)}`;
  return undefined;
}

/** The default for strings: printable ASCII only (U+0020 to U+007E). */
function notPrintableAscii(c: string): string | undefined {
  const code = c.codePointAt(0) ?? 0;
  if (code >= 0x20 && code <= 0x7e) return undefined;
  return badChar(c) ?? `character "${c}" (U+${hex(c)}): strings take printable ASCII only`;
}

function hex(c: string): string {
  return (c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
}

/** Why a character outside a string is refused. */
function refusedChar(c: string): string {
  const control = badChar(c);
  if (control) return control;
  if (c === "`") return "backtick strings aren't taken: use double quotes";
  if (c === "'") return "single-quoted strings aren't taken: use double quotes";
  if (c === "#") return "comments (#) aren't taken: remove them";
  if (c === "&") return "& isn't an operator (&& is)";
  if (c === "|") return "| isn't an operator (|| is)";
  const code = c.codePointAt(0) ?? 0;
  if (code > 0x7e) return `character "${c}" (U+${hex(c)}) is outside the expression's grammar`;
  return `character "${c}" is outside the expression's grammar`;
}
