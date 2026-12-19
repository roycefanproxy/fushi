// The tool format in FUSHI's own words, for a session that proposes a tool (owner decision 2026-12-14):
// `pack_request schema`. A session had never been told the manifest's argument format and wrote JSON-schema
// keys (`maxLength`, `pattern:`), so this says each field `add_tool`'s value takes, each argument type and its
// keys, the argv forms and the rules for a session-written tool, with one generic worked example.
//
// Generated from the schema fushid loads tools with wherever it can, so it can't drift: the argument types
// and each one's keys come from `ArgSpec`, each key's kind, bounds, default and whether it is required from
// the schema itself (zod's JSON Schema of it), the value's fields' kinds from `ToolSpec`, the limits from
// ./authored.ts. Only the meaning of each key is written here (`ARG_KEY_WORDS`, `VALUE_KEY_WORDS`), and
// test/pack-draft.test.ts fails when a key has none or a word names a key the schema doesn't have. The worked
// example is checked by the same draft check a session's value gets (./draft.ts). No pack's content: the
// example is a made-up docs CLI.
import { z } from "zod";
import { MAX_OPS, MAX_VALUE_CHARS } from "../config/requests.ts";
import { ArgSpec } from "../manifests/args.ts";
import { ToolSpec } from "../manifests/schema.ts";
import {
  ADDED_ARGS_MAX_TOTAL,
  ADDED_CAP_BYTES_MAX,
  ADDED_DESCRIPTION_MAX,
  ADDED_DESCRIPTIONS_TOTAL,
  ADDED_TIMEOUT_MAX_MS,
  LITERAL_MAX,
} from "./authored.ts";
import { ADD_VALUE_KEYS, ADDED_DEFAULTS, COPY_FIELDS } from "./change.ts";

/** What each argument type is, in a few words. */
export const ARG_TYPE_WORDS: Readonly<Record<string, string>> = {
  string: "free text",
  pattern: "text the whole of which matches a regular expression",
  enum: "one word of a fixed list",
  int: "a whole number in a range",
  duration: "a length of time such as 30m, 24h or 7d",
  repo: "a repo registered with FUSHI",
  commit: "a git commit (its hex SHA)",
  expression: "a formula in a small language the tool allows (functions, numbers, operators)",
};

/**
 * What each argument key means: `<type>.<key>` for one type, `<key>` for every type that has it. Each key
 * of each type in `ArgSpec` has words here (a test checks).
 */
export const ARG_KEY_WORDS: Readonly<Record<string, string>> = {
  description: "what the argument is, as sessions read it",
  optional: "an absent optional argument drops its whole argv item (or takes `default`)",
  default: "the value an absent optional argument takes (optional arguments only)",
  noFileRef:
    "the value can't start with @, /, ~, .., ./ or file:, or be -, which many programs read as a file or standard input; true on every string or pattern argument of a tool a session writes",
  "string.maxLen": "the longest value, in characters",
  noNewlines: "false lets the text run over several lines",
  regex: "a regular expression the whole value matches (anchored for you, `u` flag)",
  "pattern.maxLen": "the longest value, in characters, checked before the regex",
  knownLink:
    "the pack author's only, never a tool a session writes: a successful call vouches for this argument's URL, so replies keep it clickable",
  values:
    "the words it takes, each once; for a tool a session writes, plain words (letters, digits, _ . : + -)",
  aliases: "other names for the values, read from a registered repo's file (see the pack-authoring guide)",
  min: "the smallest value",
  "int.max": "the largest value",
  "duration.max": "the longest duration it takes, such as 24h",
  maxLength: "the longest formula, in characters",
  maxDepth: "the deepest nesting of calls and parentheses",
  statements: "lets `$name = expr` statements come before the result",
  maxStatements: "with statements, the most statements, the result included",
  operators: "the operators the formula may use",
  numbers: "lets number literals be values",
  strings: "what a quoted string may hold: ascii or unicode",
  constants: "bare names taken as values, such as true and false",
  functions: "the functions it may call, each with its parameters",
};

type AddValueKey = (typeof ADD_VALUE_KEYS)[number];

/** What each field of `add_tool`'s value means; its kind and bounds come from the schema. */
export const VALUE_KEY_WORDS: Readonly<Record<AddValueKey, string>> = {
  description: `what sessions read to decide when to call the tool: one line, at most ${ADDED_DESCRIPTION_MAX} characters for a tool a session writes, and with its arguments' descriptions at most ${ADDED_DESCRIPTIONS_TOTAL}; it names no other tool`,
  args: "a map of argument name (camelCase letters and digits, up to 32) to argument (below); argv uses every one",
  argv: "the command after the program: a list of items, each in one of the forms below",
  timeoutMs: `the time limit in milliseconds: at most ${ADDED_TIMEOUT_MAX_MS} for a tool a session writes (default ${ADDED_DEFAULTS.timeoutMs})`,
  cap: `the most output the session gets: bytes at most ${ADDED_CAP_BYTES_MAX} for a tool a session writes (default ${ADDED_DEFAULTS.cap.bytes} bytes, ${ADDED_DEFAULTS.cap.lines} lines)`,
  okExitCodes: "the exit codes that mean success",
  output: "how FUSHI shapes JSON output before the session sees it (see the pack-authoring guide)",
  errorTokens: "where a failure is looked at and the tokens looked for there (see the pack-authoring guide)",
};

/** The worked example: a made-up docs CLI's note reader, `note_read`, runs `docs-cli notes +read --as=bot`. */
export const WORKED_EXAMPLE = {
  action: "change",
  pack: "acme",
  ops: [
    {
      op: "add_tool",
      tool: "note_create",
      like: "note_read",
      copy: ["hosts", "writable"],
      value: {
        description:
          "Create a note as the app, under a parent note. Each call shows the owner the exact note first.",
        args: {
          parent: {
            type: "pattern",
            regex: "[A-Za-z0-9]{20,32}",
            maxLen: 32,
            noFileRef: true,
            description: "The parent note's token.",
          },
          title: { type: "string", maxLen: 200, noFileRef: true, description: "The note's title." },
          body: {
            type: "string",
            maxLen: 2000,
            noNewlines: false,
            noFileRef: true,
            optional: true,
            description: "The note's text, markdown.",
          },
          format: {
            type: "enum",
            values: ["markdown", "plain"],
            optional: true,
            default: "markdown",
            description: "How body is written.",
          },
        },
        argv: [
          "notes",
          "+create",
          "--as=bot",
          "--parent={parent}",
          "--title={title}",
          "--body={body}",
          "--format={format}",
        ],
        timeoutMs: 60000,
        cap: { bytes: 4096, lines: 40 },
      },
    },
  ],
} as const;

type Json = Record<string, unknown>;

/** A schema as JSON Schema (its input side), or nothing when it has no such form. */
function json(s: z.ZodType): Json {
  try {
    return z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Json;
  } catch {
    return {};
  }
}

/** A JSON Schema's kind in words: "a whole number from 1 to 65536", "text, at most 500 characters". */
function kind(j: Json): string {
  if (j.const !== undefined) return JSON.stringify(j.const);
  if (Array.isArray(j.enum)) return `one of ${j.enum.map(String).join(", ")}`;
  // A bound at the edge of a safe integer is the format's "any whole number": not worth saying.
  const bound = (x: unknown) =>
    typeof x === "number" && Math.abs(x) < Number.MAX_SAFE_INTEGER ? x : undefined;
  const between = (lo0: unknown, hi0: unknown) => {
    const lo = bound(lo0);
    const hi = bound(hi0);
    return typeof lo === "number" && typeof hi === "number"
      ? ` from ${lo} to ${hi}`
      : typeof lo === "number"
        ? ` of at least ${lo}`
        : typeof hi === "number"
          ? ` of at most ${hi}`
          : "";
  };
  switch (j.type) {
    case "integer":
      return `a whole number${between(j.minimum, j.maximum)}`;
    case "number":
      return `a number${between(j.minimum, j.maximum)}`;
    case "boolean":
      return "true or false";
    case "string":
      return typeof j.maxLength === "number" ? `text, at most ${j.maxLength} characters` : "text";
    case "array": {
      const items = typeof j.items === "object" && j.items !== null ? kind(j.items as Json) : "";
      return `a list${items ? ` (each ${items})` : ""}`;
    }
    case "object":
      if (typeof j.properties === "object" && j.properties !== null)
        return `an object with ${Object.keys(j.properties).join(", ")}`;
      return "a map";
  }
  if (Array.isArray(j.anyOf)) return (j.anyOf as Json[]).map(kind).join(", or ");
  return "a value";
}

/** One key of an object schema: its kind, whether required, its default. */
function keyLine(name: string, j: Json, required: boolean, words: string | undefined): string {
  const def = j.default !== undefined ? `, default ${JSON.stringify(j.default)}` : "";
  return `${name} (${required ? "required, " : ""}${kind(j)}${def})${words ? `: ${words}` : ""}`;
}

/** The argument types, each with its keys, from `ArgSpec`. */
export function argTypes(): Array<{ type: string; keys: Array<{ name: string; line: string }> }> {
  return (ArgSpec.options as z.ZodType[]).map((o) => {
    const j = json(o);
    const props = (j.properties ?? {}) as Record<string, Json>;
    const required = new Set((j.required as string[] | undefined) ?? []);
    const type = String(props.type?.const ?? "");
    const keys = Object.keys(props)
      .filter((k) => k !== "type" && k !== "description" && k !== "optional")
      .map((k) => ({
        name: k,
        line: keyLine(
          k,
          props[k] as Json,
          required.has(k),
          ARG_KEY_WORDS[`${type}.${k}`] ?? ARG_KEY_WORDS[k],
        ),
      }));
    return { type, keys };
  });
}

/** Each (type, key) of `ArgSpec`, for the test that every one has words. */
export function argKeys(): Array<{ type: string; key: string }> {
  return (ArgSpec.options as z.ZodType[]).flatMap((o) => {
    const props = (json(o).properties ?? {}) as Record<string, Json>;
    const type = String(props.type?.const ?? "");
    return Object.keys(props)
      .filter((k) => k !== "type")
      .map((key) => ({ type, key }));
  });
}

/**
 * The tool format as `pack_request schema` answers it; `editor`: as the pack editor reads it in its prompt
 * (owner decision 2026-12-19), which names its possible `like` tools in its target and has no `help`.
 */
export function toolFormatText(o: { editor?: boolean } = {}): string {
  const shape = ToolSpec.shape as Record<string, z.ZodType>;
  const common = json(ArgSpec.options[0] as z.ZodType).properties as Record<string, Json>;
  const valueLines = ADD_VALUE_KEYS.map((k) => {
    if (k === "argv") return `- argv (required, a list of text items): ${VALUE_KEY_WORDS.argv}.`;
    const required = k === "description";
    const j = json(shape[k] as z.ZodType);
    const { default: _d, ...rest } = j;
    return `- ${keyLine(k, k === "timeoutMs" || k === "cap" ? rest : j, required, VALUE_KEY_WORDS[k])}.`;
  });
  const types = argTypes().map(
    (t) =>
      `- ${t.type}: ${ARG_TYPE_WORDS[t.type] ?? ""}.${t.keys.length > 0 ? ` Keys: ${t.keys.map((k) => k.line).join("; ")}.` : " No other keys."}`,
  );
  return [
    "FUSHI's tool format, for `add_tool` (made from the schema FUSHI loads tools with).",
    "",
    `An \`add_tool\` operation: {"op": "add_tool", "tool": "<the new name, lower_snake_case>", "like": "<a tool ${o.editor ? "the target lists" : "`show` marks"} as a possible like, in the same pack>", "copy": [<which of the like tool's ${COPY_FIELDS.join(", ")} the new tool takes, each whole>], "value": {…}}. FUSHI writes the entry: the like tool's program, then your argv; dataClass user-level, profiles [owner], risky true (each call asks the owner), replay fixture; and the fields copy names. One add_tool per request, beside remove_tool operations only; at most ${MAX_OPS} operations; the value at most ${MAX_VALUE_CHARS} characters as JSON.`,
    "",
    "`value` takes only these keys:",
    ...valueLines,
    "",
    `Argument types. An argument is an object with \`type\` and that type's keys. Every type also takes description (${kind(common.description ?? {})}): ${ARG_KEY_WORDS.description}; and optional (true or false, default false): ${ARG_KEY_WORDS.optional}.`,
    ...types,
    "",
    "argv items, each one of:",
    `- a literal: printable ASCII, at most ${LITERAL_MAX} characters, never holding /, @, ~, .. or file:, and never a lone - (\`notes\`, \`+create\`, \`--format=json\`);`,
    "- `--opt={arg}`: a literal option ending in = and one placeholder after it: the only place free text (string, pattern) goes. An option named like a path, a file, a config or a URL (`--file=`, `--out=`, `--config=`, `--url=`), or a one-letter one, takes only an enum, an int, a commit, or a pattern of letters, digits, _ and - that can't be . or ..;",
    "- `{arg}`: the whole item is the value: only for an enum, an int or a commit;",
    "- `{if:arg=a|b}` before either form: the item is kept only when enum argument arg is a or b (`{if:op=replace}--find={find}`);",
    "- `{arg:ago}` in a `--since={arg:ago}` item: a duration argument written as the time that long ago.",
    "An optional argument's item drops whole when it is absent. Placeholders are filled, never run through a shell.",
    "",
    "The rules for a tool a session writes, checked before the owner's card:",
    "- It runs only its like tool's program, and reaches only what copy takes from the like tool (no host, Keychain, credential, writable folder or environment of its own).",
    "- It acts only as its like tool does: an identity option (--as, --profile, --user, --account, --token, …) only exactly as the like tool writes it, never behind an {if:…} guard or with a placeholder; none at all when the like tool has none, and the like tool's own when it has one.",
    "- Every string and pattern argument says noFileRef: true; enum values are plain words.",
    `- All maxLen together at most ${ADDED_ARGS_MAX_TOTAL}; timeoutMs at most ${ADDED_TIMEOUT_MAX_MS}; cap.bytes at most ${ADDED_CAP_BYTES_MAX}.`,
    "- Its name isn't a loaded tool's or FUSHI's own, nor within 2 letters of one, nor holding fushi or mcp.",
    "- No description names another tool, holds mcp__, or holds a bracketed tag ([…]).",
    "",
    ...(o.editor
      ? [
          "Write argv from the like tool's own command and the owner's words (or a suggestion they point at): an option you can't see used there or named by the owner is a guess, and a guess is a reason to give up and ask.",
        ]
      : [
          'Before writing argv, read the like tool\'s program\'s own help: `pack_request` with action `help`, `tool` (the like tool) and `words` (subcommand words: [] for the program\'s own help, then e.g. ["notes"], then ["notes", "+create"]). `show` lists each tool\'s program and its fixed words. Never ask the owner for a command.',
        ]),
    "",
    "A worked example (a made-up docs CLI; tool note_read, in pack acme, runs `docs-cli notes +read --as=bot` and is a possible like):",
    JSON.stringify(WORKED_EXAMPLE),
  ].join("\n");
}
