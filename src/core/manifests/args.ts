// Argument specs of tool manifests (T8): one schema per argument type. Its own module so the schema
// (./schema.ts) and the value checks (./values.ts) share it without importing each other.
import { z } from "zod";
import { FIELD_PATH } from "../config/fieldpath.ts";
import { REPO_ID, REPO_PATH } from "../config/schema.ts";

const DURATION = /^[1-9][0-9]{0,8}[smhdw]$/;

/**
 * Operators an expression may allow: binary `+ - * / %`, comparisons, `&&` and `||`; `()` for grouping;
 * `-x` and `!x` for unary minus and not.
 */
export const EXPRESSION_OPERATORS = [
  "+",
  "-",
  "*",
  "/",
  "%",
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "&&",
  "||",
  "()",
  "-x",
  "!x",
] as const;
export type ExpressionOperator = (typeof EXPRESSION_OPERATORS)[number];

/** A function or constant name: a letter or `_`, then letters, digits and `_`. */
export const EXPRESSION_NAME = /^(?!__proto__$)[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The longest string an inline-pattern string parameter takes when it names no `maxLen`. */
export const STRING_MAX_DEFAULT = 256;

/** A tool's name (./schema.ts `TOOL_NAME`): lower_snake_case, starting with a letter. */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
/** An argument's name: camelCase letters and digits. */
export const ARG_NAME_RE = /^[a-zA-Z][a-zA-Z0-9]{0,31}$/;
const bare = (re: RegExp) => re.source.slice(1, -1);
/**
 * `patternOf`: the pattern argument whose regex and `maxLen` a string parameter takes, `<arg>` of the same
 * tool or `<tool>.<arg>` of another tool in the same tools.yaml. Resolved when the file is parsed
 * (./schema.ts `ToolsFile`).
 */
export const PATTERN_REF = new RegExp(`^(?:(${bare(TOOL_NAME_RE)})\\.)?(${bare(ARG_NAME_RE)})$`);

const common = {
  description: z.string().min(1).max(500).optional(),
  /** Absent optional arguments drop their whole argv element (or use `default`). */
  optional: z.boolean().default(false),
};

const FieldPath = z.string().min(1).max(200).regex(FIELD_PATH, "a field path like zones[].aliases[]");

/**
 * Where an enum argument's aliases are (skills walkthrough §4c): a tracked YAML or JSON file of a
 * registered repo, read at the repo's read commit. `each` finds the entries; in each entry, `value` is the
 * one canonical value (one of the enum's `values`) and every `names` path holds alias names (a string or a
 * list of strings). A call that gives an alias runs with its canonical value. `skip` lists values the file
 * has that the argument deliberately doesn't take: their entries are left out without a warning (never one
 * of `values`; checked with the enum in ./schema.ts).
 */
export const EnumAliases = z
  .object({
    from: z
      .object({
        repo: z.string().regex(REPO_ID, "a registered repo id"),
        path: REPO_PATH.refine((p) => /\.(?:ya?ml|json)$/i.test(p), "a .yaml, .yml or .json file"),
      })
      .strict(),
    each: FieldPath,
    value: FieldPath,
    names: z
      .array(FieldPath)
      .min(1)
      .max(8)
      .refine((n) => new Set(n).size === n.length, "names paths must be unique"),
    skip: z
      .array(z.string().min(1).max(200))
      .max(50)
      .refine((s) => new Set(s).size === s.length, "skip entries must be unique")
      .optional(),
  })
  .strict();
export type EnumAliases = z.infer<typeof EnumAliases>;

const EnumArg = z
  .object({
    type: z.literal("enum"),
    values: z
      .array(z.string().min(1).max(200))
      .min(1)
      .refine((v) => new Set(v).size === v.length, "enum values must be unique"),
    default: z.string().optional(),
    aliases: EnumAliases.optional(),
    ...common,
  })
  .strict();

/**
 * `noFileRef: true` (owner decision 2026-12-11): the value may not start with `@`, `/`, `~`, `..` or `file:`,
 * or be `-`, which many CLIs read as "the contents of this file", a path or "standard input"
 * (`--content=@notes.md`, `--url=file:///etc/passwd`). Required on every free
 * text argument of a tool a session wrote (src/core/packs/authored.ts); any pack may declare it. Absent:
 * no such check, and the spec hashes as before.
 */
const NO_FILE_REF = z.boolean().optional();

const PatternArg = z
  .object({
    type: z.literal("pattern"),
    /** Matched against the whole value (anchored), with the `u` flag. */
    regex: z.string().min(1).max(500),
    maxLen: z.int().min(1).max(4096),
    default: z.string().optional(),
    noFileRef: NO_FILE_REF,
    /**
     * Owner decision 2026-12-14 (safeguards §2.5): a call that exits 0 with an ok outcome vouches for this
     * argument's value when it is an http(s) URL on a host the regex fixes (../manifests/links.ts), so a
     * marked conversation's replies keep that URL clickable. Only for a tool that fails when the URL names
     * no real resource. Absent: nothing is recorded, and the spec hashes as before. Never on a tool a
     * session writes (src/core/packs/authored.ts).
     */
    knownLink: z.boolean().optional(),
    ...common,
  })
  .strict();

const IntArg = z
  .object({
    type: z.literal("int"),
    min: z.int(),
    max: z.int(),
    default: z.int().optional(),
    ...common,
  })
  .strict();

const DurationArg = z
  .object({
    type: z.literal("duration"),
    max: z.string().regex(DURATION, "duration like 30m, 24h or 7d"),
    default: z.string().regex(DURATION).optional(),
    ...common,
  })
  .strict();

const StringArg = z
  .object({
    type: z.literal("string"),
    maxLen: z.int().min(1).max(65536),
    noNewlines: z.boolean().default(true),
    default: z.string().optional(),
    noFileRef: NO_FILE_REF,
    ...common,
  })
  .strict();

const RepoArg = z.object({ type: z.literal("repo"), ...common }).strict();
const CommitArg = z.object({ type: z.literal("commit"), ...common }).strict();

const unique = <T>(l: readonly T[]) => new Set(l).size === l.length;
const EXPRESSION_NAME_HINT = "a name: a letter or _, then letters, digits and _";

const compiles = (regex: string): boolean => {
  try {
    new RegExp(regex, "u");
    return true;
  } catch {
    return false;
  }
};

/**
 * An expression function's string parameter: a double-quoted string (or a `$variable` holding one) of at
 * most `maxLen` characters, matched whole against a regex. Inline (`pattern`, `maxLen` default
 * STRING_MAX_DEFAULT), or a pattern argument's own (`patternOf`), resolved to both with the file.
 */
const ExpressionStringParam = z
  .object({
    type: z.literal("string"),
    /** Matched against the whole string, without its quotes (anchored), with the `u` flag. */
    pattern: z.string().min(1).max(500).refine(compiles, "regex does not compile").optional(),
    patternOf: z
      .string()
      .regex(PATTERN_REF, "a pattern argument: <arg> of this tool, or <tool>.<arg>")
      .optional(),
    /** The longest string, checked before the regex. */
    maxLen: z.int().min(1).max(4096).optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if ((p.pattern === undefined) === (p.patternOf === undefined))
      ctx.addIssue({ code: "custom", message: "a string parameter takes pattern or patternOf, one of them" });
    if (p.patternOf !== undefined && p.maxLen !== undefined)
      ctx.addIssue({ code: "custom", message: "patternOf takes the pattern argument's maxLen: drop maxLen" });
  });

/** A function parameter: `expr` (a nested expression), `number` (a number literal) or a string. */
const ExpressionParam = z.union([z.literal("expr"), z.literal("number"), ExpressionStringParam]);
export type ExpressionParam = z.infer<typeof ExpressionParam>;

/**
 * A function's parameters, in order. A call takes `params.length` arguments, or `minArgs` to `maxArgs`:
 * arguments past the list take the last parameter's kind (`max(a, b, c)`).
 */
const ExpressionFunction = z
  .object({
    params: z.array(ExpressionParam).max(8),
    minArgs: z.int().min(0).max(16).optional(),
    maxArgs: z.int().min(0).max(16).optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    const min = f.minArgs ?? f.params.length;
    const max = f.maxArgs ?? f.params.length;
    if (min > max) ctx.addIssue({ code: "custom", message: "minArgs is greater than maxArgs" });
    if (max > f.params.length && f.params.length === 0)
      ctx.addIssue({ code: "custom", message: "maxArgs past the params repeats the last one: list one" });
  })
  // An inline pattern's maxLen default, written into the spec so the manifest hash covers it.
  .transform((f) => ({
    ...f,
    params: f.params.map((p) =>
      typeof p !== "string" && p.pattern !== undefined && p.maxLen === undefined
        ? { ...p, maxLen: STRING_MAX_DEFAULT }
        : p,
    ),
  }));
export type ExpressionFunction = z.infer<typeof ExpressionFunction>;

/**
 * A small formula language the pack allows (owner decision 2026-12-02, ./expression.ts): function calls
 * with typed parameters, numbers, the listed operators, and `$name = expr` statements when `statements` is
 * on. Parsed and allowlisted before anything runs; the argv gets the canonical text. No default.
 */
const ExpressionArg = z
  .object({
    type: z.literal("expression"),
    /** The most characters the session's text may have. */
    maxLength: z.int().min(1).max(16384),
    /** The deepest nesting of calls, parentheses and unary operators. */
    maxDepth: z.int().min(1).max(64).default(8),
    /** `$name = expr` statements, one per line or `;`-separated, before the result, an expression. */
    statements: z.boolean().default(false),
    /** With `statements`: the most statements, the result included. */
    maxStatements: z.int().min(2).max(256).optional(),
    operators: z
      .array(z.enum(EXPRESSION_OPERATORS))
      .max(EXPRESSION_OPERATORS.length)
      .refine(unique, "operators must be unique")
      .default([]),
    /** Number literals (`2`, `0.5`, `1e-9`) as values; a `number` parameter takes one either way. */
    numbers: z.boolean().default(false),
    /**
     * What a string may hold: `ascii` (the default), printable ASCII; `unicode`, any character but control,
     * format, surrogate, private-use and unassigned ones. Never `"`, `\` or `$` (the language's sigil, which an
     * evaluator may expand even inside a string).
     */
    strings: z.enum(["ascii", "unicode"]).default("ascii"),
    /** Bare names taken as values, such as `true` and `false`. */
    constants: z
      .array(z.string().regex(EXPRESSION_NAME, EXPRESSION_NAME_HINT))
      .max(16)
      .refine(unique, "constants must be unique")
      .default([]),
    functions: z
      .record(z.string().regex(EXPRESSION_NAME, EXPRESSION_NAME_HINT), ExpressionFunction)
      .refine((f) => Object.keys(f).length <= 64, "at most 64 functions")
      .default({}),
    ...common,
  })
  .strict()
  .superRefine((e, ctx) => {
    const issue = (message: string, path: string[] = []) => ctx.addIssue({ code: "custom", message, path });
    if (e.statements && e.maxStatements === undefined)
      issue("statements: true needs maxStatements (2 or more)", ["maxStatements"]);
    if (!e.statements && e.maxStatements !== undefined)
      issue("maxStatements goes with statements: true", ["maxStatements"]);
    if (Object.keys(e.functions).length === 0 && !e.numbers && e.constants.length === 0)
      issue("an expression needs something to be made of: functions, numbers or constants");
    for (const c of e.constants)
      if (Object.hasOwn(e.functions, c)) issue(`${c} is both a constant and a function`, ["constants"]);
  });

export const ArgSpec = z.discriminatedUnion("type", [
  EnumArg,
  PatternArg,
  IntArg,
  DurationArg,
  StringArg,
  RepoArg,
  CommitArg,
  ExpressionArg,
]);
export type ArgSpec = z.infer<typeof ArgSpec>;
export type EnumArgSpec = Extract<ArgSpec, { type: "enum" }>;
export type ExpressionArgSpec = Extract<ArgSpec, { type: "expression" }>;
export type ArgType = ArgSpec["type"];
