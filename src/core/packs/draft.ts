// A session's own draft, checked before the source is read (owner decision 2026-12-14, config-requests
// walkthrough §3.6). On 2026-12-14 a session drafted `add_tool doc_create like wiki_edit` with JSON-schema
// keys (`maxLength`, `pattern:`) it had never been told weren't the tool format; the loader refused the
// edited source, the session heard only "a tools.yaml doesn't follow the tool format", and the owner got a
// notice quoting the loader and asking them to fix a source that was fine. The errors were all in the
// session's own value.
//
// So each `add_tool`'s value, and each `set` or `add` on a tool, is checked here on its own, before the plan
// reads the source: against the manifest schema (../manifests/schema.ts, ./args.ts) and, for a new tool, the
// rules that need no `like` tool (./authored.ts `draftToolProblems`). The new tool is checked as the entry
// fushid would write, its program and copied sandbox fields left out (a placeholder program, no copies), so
// every problem found names only the session's own keys and values: it goes back to the session, precisely,
// in FUSHI's words (`args.title: unknown key "maxLength" (did you mean maxLen?)`), never to the owner. A
// `set` or `add` is checked against the part of the schema its path names when that part is known without
// the source (a whole argument, a top-level field, a list's item); a path into one argument's own keys is
// left to the plan, which knows the argument's type. A value holding `<hidden>`, the mark a tool's definition
// puts where FUSHI hid a value, or a written-out character (`\u{…}`) as it shows an invisible one
// (./definition.ts), is refused wherever it is. Pure.
import { z } from "zod";
import { ArgSpec } from "../manifests/args.ts";
import { ToolSpec } from "../manifests/schema.ts";
import { distance, draftToolProblems } from "./authored.ts";
import { ADDED_DEFAULTS, type AddToolOp, type FieldOp, isFieldOp, opWhere, type PackOp } from "./change.ts";
import { copiedPlaces, HIDDEN } from "./definition.ts";
import { visibleName } from "./visible.ts";

/** The program a draft is checked with: none of the schema's rules on a program applies to it. */
export const DRAFT_PROGRAM = "program";

/** At most this many problems are listed; the rest are counted. */
export const DRAFT_PROBLEMS_MAX = 20;

type Seg = string | number;

/** The context a draft is checked in: the loaded tools' names, and which pack another tool's name is in. */
export interface DraftContext {
  /** Every loaded tool's name a new tool's name and descriptions are held apart from. */
  others: readonly string[];
  /** The pack (not the one changed) that has a tool of this name, if any. */
  takenBy?: (name: string) => string | undefined;
  /** A tool of the pack changed as loaded now: its command (the `like` tool's, for the argv rules). */
  commandOf?: (name: string) => readonly string[] | undefined;
}

/**
 * Every problem in the operations' own values, each line naming its operation and the session's own path,
 * or none. Operations on files (pack.yaml, policy.yaml), `unset`, `drop` and `remove_tool` carry no value
 * this can check.
 */
export function draftProblems(ops: readonly PackOp[], ctx: DraftContext): string[] {
  const out: string[] = [];
  for (const [n, o] of ops.entries()) {
    const label = `operation ${n + 1} (\`${o.op === "add_tool" ? `add_tool ${o.tool}` : `${o.op} ${opWhere(o)}`}\`)`;
    // A value copied from a tool's definition with FUSHI's mark for a hidden value in it (owner decision
    // 2026-12-14, ./definition.ts): written, it would replace the owner's value with the mark.
    const copied =
      o.op === "add_tool"
        ? copiedPlaces(o.value)
        : o.op === "edit_doc"
          ? copiedPlaces(o.value, ["value"])
          : isFieldOp(o) && o.op !== "unset"
            ? copiedPlaces(o.value, o.path)
            : [];
    const lines = [
      ...copied.map((c) =>
        c.what === "hidden"
          ? `${c.at}: \`${HIDDEN}\` is where \`show\` hid a value: writing it would put that mark in place of the owner's value. Leave that place out (set a narrower key path), or ask the owner to make that edit themselves`
          : `${c.at}: a written-out character (\\u{…} or \\uXXXX) is how \`show\` writes an invisible one: writing it would put that text in place of the owner's character. Leave that place out, or ask the owner to make that edit themselves`,
      ),
      ...(o.op === "add_tool"
        ? addToolProblems(o, ctx)
        : isFieldOp(o) && o.tool !== undefined && (o.op === "set" || o.op === "add")
          ? fieldOpProblems(o)
          : []),
    ];
    for (const l of lines) out.push(`${label}: ${l}`);
  }
  return out;
}

/** Where a chat session reads the tool format and a program's options. */
export const DRAFT_FORMAT_HELP =
  "The tool format, every argument type and its keys: `pack_request` with action `schema`; a program's own options: `help`.";

/**
 * What the session hears of its draft's problems: each one, then how to read the format (`help`: the pack
 * editor's own words, where its format is in its prompt).
 */
export function draftRefusal(problems: readonly string[], help: string = DRAFT_FORMAT_HELP): string {
  const shown = problems.slice(0, DRAFT_PROBLEMS_MAX);
  const more = problems.length - shown.length;
  return [
    `your draft has ${problems.length === 1 ? "a problem" : `${problems.length} problems`} in its own values (nothing was asked, written or sent to the owner: fix ${problems.length === 1 ? "it" : "them"} and send the change again, in this turn if you like):`,
    ...shown.map((p) => `- ${p}`),
    ...(more > 0 ? [`- … and ${more} more`] : []),
    help,
  ].join("\n");
}

/** The entry fushid would write for `add_tool`, its program a placeholder and no field copied from `like`. */
export function draftEntry(o: AddToolOp): Record<string, unknown> {
  const { argv, ...rest } = o.value;
  return {
    ...ADDED_DEFAULTS,
    ...rest,
    name: o.tool,
    command: [DRAFT_PROGRAM, ...(Array.isArray(argv) ? argv : [])],
    dataClass: "user-level",
    profiles: ["owner"],
    risky: true,
    replay: "fixture",
  };
}

/** `add_tool`'s value against the tool format, then the rules for a session-written tool. */
function addToolProblems(o: AddToolOp, ctx: DraftContext): string[] {
  const entry = draftEntry(o);
  const r = ToolSpec.safeParse(entry);
  // `command[i]` is the session's `argv[i - 1]`; the program is FUSHI's placeholder.
  const toSession = (p: readonly Seg[]): Seg[] =>
    p[0] === "command" && typeof p[1] === "number" ? ["argv", p[1] - 1, ...p.slice(2)] : [...p];
  if (!r.success)
    return r.error.issues.flatMap((i) =>
      // The schema's own words say "command" for what the session writes as argv.
      issueLines(i, ToolSpec, entry, toSession).map((l) => l.replace(/\bused in command\b/g, "used in argv")),
    );
  const taken = ctx.takenBy?.(o.tool);
  const like = ctx.commandOf?.(o.like);
  return draftToolProblems(r.data, ctx.others, {
    ...(taken !== undefined ? { taken } : {}),
    ...(like !== undefined ? { like } : {}),
  });
}

/**
 * A `set` or `add` on a tool's entry: its value against the schema at its path, when the path names a part
 * known without the source. A `set` of a key the tool format doesn't have is named too.
 */
function fieldOpProblems(o: FieldOp): string[] {
  const at = walk(ToolSpec, o.path);
  if ("unknown" in at) return [at.unknown];
  if (at.schema === undefined) return [];
  let schema = at.schema;
  if (o.op === "add") {
    const list = unwrap(schema);
    if (!(list instanceof z.ZodArray)) return [];
    schema = list.element as z.ZodType;
  }
  const r = schema.safeParse(o.value);
  if (r.success) return [];
  const item = o.op === "add" ? " (the item added)" : "";
  return r.error.issues.flatMap((i) => issueLines(i, schema, o.value, (p) => [...o.path, ...p], item));
}

/** The schema at a key path of a tool's entry, a key it doesn't have, or none known without the source. */
function walk(root: z.ZodType, path: readonly string[]): { schema?: z.ZodType } | { unknown: string } {
  let s: z.ZodType | undefined = root;
  for (const [i, seg] of path.entries()) {
    const u = unwrap(s);
    if (u instanceof z.ZodObject) {
      const shape = u.shape as Record<string, z.ZodType>;
      if (!Object.hasOwn(shape, seg))
        return { unknown: `${pathText(path.slice(0, i + 1))}: ${unknownKey(seg, Object.keys(shape))}` };
      s = shape[seg];
    } else if (u instanceof z.ZodRecord) {
      const key = (u.keyType as z.ZodType).safeParse(seg);
      if (!key.success)
        return {
          unknown: `${pathText(path.slice(0, i + 1))}: "${shownKey(seg)}" isn't a name this map takes (${key.error.issues[0]?.message ?? "the wrong form"})`,
        };
      s = u.valueType as z.ZodType;
    } else return {};
  }
  return s === undefined ? {} : { schema: s };
}

/** A schema with its optional, default and transform wrappers taken off. */
function unwrap(s: z.ZodType | undefined): z.ZodType | undefined {
  let x = s;
  for (;;) {
    if (x instanceof z.ZodOptional || x instanceof z.ZodDefault || x instanceof z.ZodNullable)
      x = x.unwrap() as z.ZodType;
    else if (x instanceof z.ZodPipe) x = x.in as z.ZodType;
    else return x;
  }
}

/** A discriminated union's member for a value (by its discriminator), or the schema itself. */
function member(s: z.ZodType | undefined, v: unknown): z.ZodType | undefined {
  const u = unwrap(s);
  if (!(u instanceof z.ZodDiscriminatedUnion)) return u;
  const d = (u._zod.def as { discriminator: string }).discriminator;
  const want = typeof v === "object" && v !== null ? (v as Record<string, unknown>)[d] : undefined;
  return (u.options as z.ZodType[]).find((o) => {
    const obj = unwrap(o);
    const lit = obj instanceof z.ZodObject ? (obj.shape as Record<string, z.ZodType>)[d] : undefined;
    return lit instanceof z.ZodLiteral && lit.value === want;
  });
}

/** The schema at an issue's path, the value deciding each discriminated union on the way. */
function schemaAt(root: z.ZodType, path: readonly Seg[], value: unknown): z.ZodType | undefined {
  let s: z.ZodType | undefined = root;
  let v = value;
  for (const seg of path) {
    const u = member(s, v);
    if (u instanceof z.ZodObject && typeof seg === "string") s = (u.shape as Record<string, z.ZodType>)[seg];
    else if (u instanceof z.ZodRecord) s = u.valueType as z.ZodType;
    else if (u instanceof z.ZodArray && typeof seg === "number") s = u.element as z.ZodType;
    else return undefined;
    v = valueAt(v, [seg]);
  }
  return member(s, v);
}

function valueAt(v: unknown, path: readonly Seg[]): unknown {
  let x = v;
  for (const seg of path) {
    if (typeof x !== "object" || x === null) return undefined;
    x = (x as Record<string | number, unknown>)[seg];
  }
  return x;
}

/** A key as the session wrote it, on one line and bounded (keys are one-line already: ../config/requests.ts). */
function shownKey(k: string): string {
  return visibleName(k).replace(/"/g, "'").slice(0, 64);
}

/** A path in the session's own words: `args.title.maxLen`, `argv[2]`. */
export function pathText(path: readonly Seg[]): string {
  let s = "";
  for (const p of path) s += typeof p === "number" ? `[${p}]` : s === "" ? shownKey(p) : `.${shownKey(p)}`;
  return s === "" ? "the value" : s;
}

/**
 * JSON-schema and other common spellings of a key, by the key the tool format uses: offered as "did you
 * mean" only where the object's own keys include it (an expression argument's `maxLength` is its own key).
 */
const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  maxLen: ["maxLength", "max_length", "maxChars", "maxSize", "length", "maxlen", "max"],
  regex: ["pattern", "regexp", "re", "match", "format"],
  values: ["enum", "choices", "options", "allowed", "oneOf", "items"],
  min: ["minimum", "minValue", "gte", "from"],
  max: ["maximum", "maxValue", "lte", "to"],
  optional: ["required", "nullable", "isOptional"],
  noNewlines: ["multiline", "singleLine", "oneLine", "noNewline", "allowNewlines"],
  description: ["desc", "help", "title", "summary", "doc"],
  default: ["defaultValue", "def"],
  noFileRef: ["noFileRefs", "noFileReference", "noFile"],
};

const norm = (k: string) => k.toLowerCase().replace(/[_-]/g, "");

/** The key the tool format uses for `k`, among `known`, or undefined. */
export function didYouMean(k: string, known: readonly string[]): string | undefined {
  for (const [to, from] of Object.entries(SYNONYMS))
    if (known.includes(to) && from.some((f) => norm(f) === norm(k))) return to;
  const near = known
    .map((x) => ({ x, d: distance(norm(x), norm(k)) }))
    .filter((c) => c.d <= 2 && c.d < Math.max(3, c.x.length))
    .sort((a, b) => a.d - b.d)[0];
  return near?.x;
}

function unknownKey(k: string, known: readonly string[]): string {
  const to = didYouMean(k, known);
  const hint =
    to === "optional" && norm(k) === "required"
      ? " (did you mean optional? An argument is required unless it says optional: true)"
      : to !== undefined
        ? ` (did you mean ${to}?)`
        : known.length > 0
          ? ` (it takes ${known.join(", ")})`
          : "";
  return `unknown key "${shownKey(k)}"${hint}`;
}

/** The argument types, as the schema names them. */
const ARG_TYPES: readonly string[] = (ArgSpec.options as z.ZodType[]).map((o) => {
  const t = (unwrap(o) as z.ZodObject).shape.type;
  return String((t as z.ZodLiteral).value);
});

/** Common spellings of an argument type, by the type the tool format uses. */
const TYPE_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  int: ["integer", "number", "float", "num", "long"],
  string: ["str", "text", "freetext"],
  pattern: ["regex", "regexp", "matching"],
  enum: ["choice", "choices", "select", "enumeration", "boolean", "bool"],
  duration: ["time", "period", "interval"],
  commit: ["sha", "hash", "revision"],
};

/** An argument whose `type` is missing or isn't one: what the tool format wants instead. */
function argTypeLines(at: readonly Seg[], arg: unknown, show: (p: readonly Seg[]) => string): string[] {
  const a = typeof arg === "object" && arg !== null ? (arg as Record<string, unknown>) : {};
  const types = ARG_TYPES.join(", ");
  if (a.type === undefined) {
    if ("pattern" in a || "regex" in a)
      return [
        `${show(at)}: a pattern argument needs type: pattern and regex (the regular expression the whole value matches), with maxLen${"pattern" in a ? "; there is no pattern: key" : ""}`,
      ];
    if ("enum" in a || "values" in a)
      return [
        `${show(at)}: an enum argument needs type: enum and values (the list of words it takes)${"enum" in a ? "; there is no enum: key" : ""}`,
      ];
    if ("maxLength" in a || "maxLen" in a)
      return [
        `${show(at)}: needs type: string (free text, with maxLen) or pattern (with regex and maxLen); the types are ${types}`,
      ];
    return [`${show(at)}: needs type, one of ${types}`];
  }
  const t = typeof a.type === "string" ? a.type : JSON.stringify(a.type);
  const to = Object.entries(TYPE_SYNONYMS).find(([, f]) => f.includes(norm(t)))?.[0];
  const bool = norm(t) === "boolean" || norm(t) === "bool";
  return [
    `${show([...at, "type"])}: "${shownKey(t)}" isn't an argument type${bool ? ": a yes/no argument is type: enum with values [true, false]" : to !== undefined ? ` (did you mean ${to}?)` : ""}; the types are ${types}`,
  ];
}

/** A schema's kind in words: "a whole number from 1 to 65536", "true or false", "text". */
export function kindText(s: z.ZodType | undefined): string | undefined {
  if (s === undefined) return undefined;
  let j: Record<string, unknown>;
  try {
    j = z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  return jsonKind(j);
}

function jsonKind(j: Record<string, unknown>): string | undefined {
  if (j.const !== undefined) return JSON.stringify(j.const);
  if (Array.isArray(j.enum)) return `one of ${j.enum.map(String).join(", ")}`;
  // A bound at the edge of a safe integer is the format's "any whole number": not worth saying.
  const bound = (x: unknown) =>
    typeof x === "number" && Math.abs(x) < Number.MAX_SAFE_INTEGER ? x : undefined;
  const range = (lo0: unknown, hi0: unknown, unit = "") => {
    const lo = bound(lo0);
    const hi = bound(hi0);
    return typeof lo === "number" && typeof hi === "number"
      ? ` from ${lo} to ${hi}${unit}`
      : typeof lo === "number"
        ? ` of at least ${lo}${unit}`
        : typeof hi === "number"
          ? ` of at most ${hi}${unit}`
          : "";
  };
  switch (j.type) {
    case "integer":
      return `a whole number${range(j.minimum, j.maximum)}`;
    case "number":
      return `a number${range(j.minimum, j.maximum)}`;
    case "boolean":
      return "true or false";
    case "string": {
      const max = typeof j.maxLength === "number" ? `, at most ${j.maxLength} characters` : "";
      return `text${max}`;
    }
    case "array": {
      const item =
        typeof j.items === "object" && j.items !== null
          ? jsonKind(j.items as Record<string, unknown>)
          : undefined;
      const n = range(j.minItems, j.maxItems, " items")
        .replace(/^ of /, ", ")
        .replace(/^ from /, ", ");
      return `a list${item ? ` of ${item.replace(/^an? /, "")}s` : ""}${n}`;
    }
    case "object": {
      const keys = typeof j.properties === "object" && j.properties !== null ? Object.keys(j.properties) : [];
      return keys.length > 0 ? `an object (${keys.join(", ")})` : "an object";
    }
  }
  if (Array.isArray(j.anyOf) || Array.isArray(j.oneOf)) return "one of the forms the format takes";
  return undefined;
}

/** A JSON value's kind, in words. */
function valueKind(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  if (typeof v === "object") return "an object";
  if (typeof v === "string") return "text";
  if (typeof v === "number") return Number.isInteger(v) ? "a whole number" : "a number";
  return String(typeof v === "boolean" ? v : typeof v);
}

/**
 * One schema issue as lines in FUSHI's words, naming the session's own path (`toSession` maps the schema's
 * path to the session's: a new tool's `command[i]` is its `argv[i - 1]`).
 */
function issueLines(
  issue: z.core.$ZodIssue,
  root: z.ZodType,
  value: unknown,
  toSession: (p: readonly Seg[]) => Seg[],
  item = "",
): string[] {
  const path = issue.path as Seg[];
  const show = (p: readonly Seg[]) => `${pathText(toSession(p))}${item}`;
  switch (issue.code) {
    case "unrecognized_keys": {
      const obj = schemaAt(root, path, value);
      const known = obj instanceof z.ZodObject ? Object.keys(obj.shape) : [];
      return issue.keys.map((k) => `${show(path)}: ${unknownKey(k, known)}`);
    }
    case "invalid_union": {
      const d = (issue as { discriminator?: string }).discriminator;
      const note = (issue as { note?: string }).note;
      if (note === "No matching discriminator" && d === "type" && path.at(-1) === "type") {
        const at = path.slice(0, -1);
        return argTypeLines(at, valueAt(value, at), show);
      }
      return [`${show(path)}: doesn't match any form this field takes`];
    }
    case "invalid_type": {
      const v = valueAt(value, path);
      const kind = kindText(schemaAt(root, path, value)) ?? issue.expected;
      if (v === undefined) {
        const parent = valueAt(value, path.slice(0, -1));
        const type =
          typeof parent === "object" && parent !== null
            ? (parent as Record<string, unknown>).type
            : undefined;
        const key = path.at(-1);
        const sp = toSession(path);
        const who =
          typeof type === "string" && ARG_TYPES.includes(type) && sp.at(-3) === "args"
            ? `a ${type} argument needs ${String(key)}`
            : "required";
        return [`${show(path)}: missing: ${who}, ${kind}`];
      }
      return [`${show(path)}: ${kind} expected, not ${valueKind(v)}`];
    }
    case "too_big": {
      const unit = issue.origin === "string" ? " characters" : issue.origin === "array" ? " items" : "";
      return [`${show(path)}: at most ${String(issue.maximum)}${unit}`];
    }
    case "too_small": {
      if (issue.origin === "string" && Number(issue.minimum) === 1) return [`${show(path)}: can't be empty`];
      const unit = issue.origin === "string" ? " characters" : issue.origin === "array" ? " items" : "";
      return [`${show(path)}: at least ${String(issue.minimum)}${unit}`];
    }
    case "invalid_value":
      return [`${show(path)}: one of ${issue.values.map((x) => JSON.stringify(x)).join(", ")}`];
    case "invalid_format":
      return [
        `${show(path)}: ${/^Invalid/.test(issue.message) ? "doesn't have the form this field takes" : issue.message}`,
      ];
    case "invalid_key":
      return [`${show(path)}: a key this map doesn't take (${issue.issues[0]?.message ?? "the wrong form"})`];
    default:
      return [path.length > 0 ? `${show(path)}: ${issue.message}` : issue.message];
  }
}
