// Pack and tool manifest schemas (T8): `pack.yaml` at a pack's root, `tools.yaml` next to a skill's
// `SKILL.md` (or at the root of a manifest-only pack such as `packs/git`). Manifests are data, reviewed
// like code: anything the schema can't prove safe is rejected at load time, before a session sees it.
import { parse } from "yaml";
import { z } from "zod";
import { PACK_FILE, readVersion, SchemaVersionError } from "../config/version.ts";
import { hostPatternList } from "../network/hosts.ts";
import { CREDENTIAL_NAMES } from "../process/envshape.ts";
import { ARG_NAME_RE, ArgSpec, type ArgType, PATTERN_REF, TOOL_NAME_RE } from "./args.ts";
import { gitCommandProblems, isGitAlias, isGitProgram } from "./git.ts";
import { checkPassthrough, hasControlChar, PassthroughSpec } from "./passthrough.ts";
import { checkValue, durationSeconds } from "./values.ts";
import { parseRange, versionPatternProblem } from "./versions.ts";

export const PROFILES = ["owner", "group", "coding"] as const;
export type ProfileName = (typeof PROFILES)[number];

export const DATA_CLASSES = ["aggregate", "user-level", "code", "docs"] as const;
export type DataClass = (typeof DATA_CLASSES)[number];

/**
 * Code-host roles (T12, walkthrough coding.md §2.4): a pack's tool that opens a change (an MR or a pull
 * request), draft or ready, reads a change's state, or updates an open change's title, description or draft
 * state. Core knows only these shapes; the pack supplies the command. fushid runs a role tool itself (no
 * session is offered one) and reads one JSON object from its output.
 */
export const TOOL_ROLES = ["change_open_draft", "change_status", "change_update"] as const;
export type ToolRole = (typeof TOOL_ROLES)[number];

/**
 * The roles' old names, still accepted in a manifest and read as the new ones when it is parsed, before
 * any check: the role's arguments, one tool per role across the packs and fushid's own lookups see only the
 * new names. The pack loader logs each use.
 */
export const OLD_TOOL_ROLES = {
  mr_open_draft: "change_open_draft",
  mr_status: "change_status",
} as const satisfies Record<string, ToolRole>;
type OldToolRole = keyof typeof OLD_TOOL_ROLES;
const isOldToolRole = (r: unknown): r is OldToolRole =>
  typeof r === "string" && Object.hasOwn(OLD_TOOL_ROLES, r);

/**
 * One argument of a role: its types, the most a string may hold, and an enum's exact `values`.
 * - `may`: the tool may leave it out, and fushid then doesn't pass it (a code host's command that needs no
 *   local repo, or no host path; a `change_open_draft` tool without `draft` opens drafts only). Declared, it
 *   is required, like every role argument.
 * - `perCall`: declared `optional` with no default, and passed only when the session gave it (the fields
 *   `change_update` changes: one left out stays as it is on the code host).
 */
export interface RoleArg {
  types: readonly string[];
  maxLen?: number;
  values?: readonly string[];
  may?: true;
  perCall?: true;
}

/** The draft flag a role takes: `true` (a draft) or `false` (ready for review). */
const DRAFT_ARG: RoleArg = { types: ["enum"], values: ["true", "false"] };
/** Where the change is: the repo's read path (`{repo}`), or its path on the code host (`remotePath`). */
const WHERE = {
  repo: { types: ["repo"], may: true },
  remotePath: { types: ["pattern"], maxLen: 300, may: true },
} as const satisfies Record<string, RoleArg>;

/** Each role's arguments (`remotePath`: the repo's path on its code host, from its `remote`). */
export const ROLE_ARGS: Record<ToolRole, Record<string, RoleArg>> = {
  change_open_draft: {
    ...WHERE,
    branch: { types: ["pattern"], maxLen: 200 },
    target: { types: ["pattern", "string"], maxLen: 200 },
    title: { types: ["string"], maxLen: 120 },
    description: { types: ["string"], maxLen: 8000 },
    draft: { ...DRAFT_ARG, may: true },
  },
  change_status: {
    ...WHERE,
    url: { types: ["pattern"], maxLen: 500 },
  },
  change_update: {
    ...WHERE,
    url: { types: ["pattern"], maxLen: 500, may: true },
    id: { types: ["pattern"], maxLen: 100, may: true },
    title: { types: ["string"], maxLen: 120, perCall: true },
    description: { types: ["string"], maxLen: 8000, perCall: true },
    draft: { ...DRAFT_ARG, perCall: true },
  },
};

/** Arguments a role's tool must declare at least one of: what names the repo, and what names the change. */
export const ROLE_NEEDS_ONE: Record<ToolRole, ReadonlyArray<readonly string[]>> = {
  change_open_draft: [["repo", "remotePath"]],
  change_status: [],
  change_update: [["url", "id"]],
};

/** Programs a manifest may never run: shells, and wrappers that would run a shell or another program. */
export const FORBIDDEN_PROGRAMS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "env",
  "eval",
  "exec",
  "xargs",
  "sudo",
  "doas",
  "nohup",
  "osascript",
]);

const NAME = TOOL_NAME_RE;
/** A tool's name: lower_snake_case, starting with a letter. */
export const TOOL_NAME = NAME;
/** A pack's name: lowercase letters, digits and dashes, starting with a letter. */
export const PACK_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const ARG_NAME = ARG_NAME_RE;
const ENV_VAR = /^[A-Z_][A-Z0-9_]{0,127}$/;
/** A `writable` folder: absolute or `~/`, without quotes or backslashes (a Seatbelt string would need them escaped). */
const WRITABLE_DIR = /^(?:~\/|\/)[^"\\]*$/;
/** The data classes a passthrough tool may have: its output always marks the session (safeguards §4). */
export const PASSTHROUGH_DATA_CLASSES: ReadonlySet<DataClass> = new Set(["user-level", "aggregate"]);
/** Variables that make the dynamic loader or a runtime load other code; never passed to a manifest tool. */
const FORBIDDEN_ENV =
  /^(?:LD_|DYLD_)|^(?:NODE_OPTIONS|PYTHONSTARTUP|PYTHONPATH|PERL5OPT|RUBYOPT|BASH_ENV|ENV)$/;

export { ArgSpec, type ArgType, EnumAliases, type EnumArgSpec, type ExpressionArgSpec } from "./args.ts";

/**
 * A short literal a failed call's raw output may contain (`retry.on`, `errorTokens`): ASCII letters, digits,
 * `_`, `-` and `.` only, so a token names an error type and can never carry text into a session or audit row.
 */
export const ERROR_TOKEN = /^[A-Za-z0-9_.-]{2,64}$/;
const errorTokenList = (max: number) =>
  z
    .array(z.string().regex(ERROR_TOKEN, "2 to 64 ASCII letters, digits, _, - or ."))
    .min(1)
    .max(max)
    .refine((l) => new Set(l).size === l.length, "tokens must be unique");

/**
 * `retry` (pack-authoring guide, "Retry and error tokens"): a failed call (an exit code outside `okExitCodes`)
 * whose `errorTokens` scope names one of `on` (whole words) runs again, up to `attempts` more times. Each wait
 * is random in `firstWaitSeconds` ([min, max]) times `factor` for each try before it. The whole call, tries
 * and waits included, stays within the tool's `timeoutMs`: a try starts only with a second or more left,
 * and runs only for the time left. Never on a timeout, a start failure, a signal or a stop.
 */
export const RetrySpec = z
  .object({
    on: errorTokenList(8),
    attempts: z.int().min(1).max(4).default(2),
    firstWaitSeconds: z
      .tuple([z.int().min(1).max(120), z.int().min(1).max(120)])
      .default([5, 30])
      .refine(([min, max]) => min <= max, "firstWaitSeconds is [min, max], min first"),
    factor: z.number().min(1).max(4).default(2),
  })
  .strict();
export type RetrySpec = z.infer<typeof RetrySpec>;

/**
 * Types whose values have a fixed shape with no separators; only these, and a separator-free pattern
 * (`separatorFree`), may come before another placeholder in one element.
 */
export const FIXED_FORMAT_TYPES: ReadonlySet<ArgType> = new Set(["commit", "int", "enum"]);

const SAFE_CHAR = /^[A-Za-z0-9_-]$/;
const SAFE_ESCAPES = new Set([".", "-", "d"]);
const SAFE_RANGES = [/^[a-z]$/, /^[A-Z]$/, /^[0-9]$/];

/**
 * Whether every value a pattern's regex can match is made of letters, digits, `_`, `.` and `-` only, so it
 * holds no separator that could run into the rest of its element (`a.b_c`, never `x)|true,y`). Conservative:
 * a regex it can't read token by token (`.`, `\s`, `[^…]`, lookarounds, a range beyond a-z, A-Z or 0-9) is
 * not separator-free.
 */
export function separatorFree(regex: string): boolean {
  let i = 0;
  while (i < regex.length) {
    const c = regex[i] as string;
    if (SAFE_CHAR.test(c) || c === "^" || c === "$" || c === ")" || c === "|" || "?*+".includes(c)) {
      i++;
    } else if (c === "\\") {
      if (!SAFE_ESCAPES.has(regex[i + 1] ?? "")) return false;
      i += 2;
    } else if (c === "(") {
      if (regex[i + 1] !== "?") i++;
      else if (regex[i + 2] === ":") i += 3;
      else return false;
    } else if (c === "{") {
      const q = /^\{\d+(?:,\d*)?\}/.exec(regex.slice(i));
      if (!q) return false;
      i += q[0].length;
    } else if (c === "[") {
      const end = classEnd(regex, i + 1);
      if (end < 0) return false;
      i = end + 1;
    } else return false;
  }
  return true;
}

/** The index of the `]` closing a class whose members start at `from`, or -1 when one isn't safe. */
function classEnd(regex: string, from: number): number {
  if (regex[from] === "^" || regex[from] === "]") return -1;
  const atoms: Array<{ ch: string; escaped: boolean }> = [];
  let i = from;
  for (; i < regex.length && regex[i] !== "]"; i++) {
    const c = regex[i] as string;
    if (c === "\\") {
      const n = regex[i + 1] ?? "";
      if (!SAFE_ESCAPES.has(n)) return -1;
      atoms.push({ ch: n === "d" ? "\\d" : n, escaped: true });
      i++;
    } else if (SAFE_CHAR.test(c) || c === ".") atoms.push({ ch: c, escaped: false });
    else return -1;
  }
  if (i >= regex.length) return -1;
  for (let k = 1; k < atoms.length - 1; k++) {
    const dash = atoms[k] as { ch: string; escaped: boolean };
    if (dash.ch !== "-" || dash.escaped) continue;
    const a = (atoms[k - 1] as { ch: string }).ch;
    const b = (atoms[k + 1] as { ch: string }).ch;
    if (!SAFE_RANGES.some((r) => r.test(a) && r.test(b))) return -1;
    k++;
  }
  return i;
}

/**
 * One piece of a command element: literal text, a placeholder with an optional format, a `{source:<id>}`
 * prefix, or an `{if:<arg>=<value>|<value>…}` guard. A source prefix is the pinned snapshot of a skills
 * source (skills and packs), resolved by the pack loader to the snapshot's `tree/` folder: it opens an
 * element after `command[0]` and the rest of the element is a fixed path to a file in the snapshot, run by
 * the interpreter in `command[0]` (`python3 -I …`). A guard opens an element and renders nothing: the
 * element is kept only when that enum argument has one of the listed values, so one tool can pass a fixed
 * flag (`{if:metric=a.mt|b.mt}--raw`) or a different filter shape for some of its values.
 */
export type Part =
  | { kind: "lit"; text: string }
  | { kind: "arg"; name: string; format?: "ago" }
  | { kind: "source"; id: string }
  | { kind: "if"; name: string; values: string[] };

const PLACEHOLDER = /\{([^{}]*)\}/g;
const PLACEHOLDER_BODY = /^([a-zA-Z][a-zA-Z0-9]{0,31})(?::(ago))?$/;
const SOURCE_BODY = /^source:([a-z][a-z0-9_-]{0,47})$/;
const GUARD_BODY = /^if:([a-zA-Z][a-zA-Z0-9]{0,31})=([^{}|]+(?:\|[^{}|]+)*)$/;

/** Whether an element's guard, if it has one, lets it through for these argument values. */
export function guardHolds(parts: readonly Part[], value: (name: string) => string | undefined): boolean {
  const guard = parts[0];
  if (guard?.kind !== "if") return true;
  const v = value(guard.name);
  return v !== undefined && guard.values.includes(v);
}

/**
 * A JSON path into a tool's output: `a.b`, `items[*].msg`, `$.data.*.name` (keys, `*` for every item), and
 * `messages[key=_msg].value` (the items of a list whose `key` is `_msg`).
 */
const JSON_PATH =
  /^(?:\$\.)?(?:[A-Za-z0-9_-]+|\*)(?:\.(?:[A-Za-z0-9_-]+|\*)|\[\*\]|\[[A-Za-z0-9_-]+=[A-Za-z0-9_.:@/-]{1,100}\])*$/;
export const JsonPath = z
  .string()
  .max(200)
  .regex(JSON_PATH, "a JSON path like a.b, items[*].msg, messages[key=_msg].value or $.data.*");

/** A JSON path's first field (`error` of `$.error.code`, `rows` of `rows[*].flag`), or `*`. */
export function pathRoot(path: string): string {
  return /^(?:\$\.)?([A-Za-z0-9_-]+|\*)/.exec(path)?.[1] ?? path;
}

/**
 * `errorTokens` (pack-authoring guide, "Retry and error tokens"): where a failed call is looked at, and the
 * tokens looked for there, each matched as a whole word. `from`: JSON paths in the failure's output (their
 * text and number values only; the values aren't passed on unless `errorPath` names them too), or `stderr`
 * for a tool that shapes nothing (its stderr already reaches the session). `jsonStart`: the JSON starts at
 * its first `{` or `[` line, as `output.jsonStart` (which also applies).
 */
export const ErrorTokensSpec = z
  .object({
    from: z.union([z.literal("stderr"), z.array(JsonPath).min(1).max(8)]),
    tokens: errorTokenList(16),
    jsonStart: z.boolean().optional(),
  })
  .strict();
export type ErrorTokensSpec = z.infer<typeof ErrorTokensSpec>;

/** `<arg>=<value>|<value>…`: an enum argument and the values that skip a tool's reducer (`reduceUnless`). */
const REDUCE_UNLESS = /^([a-zA-Z][a-zA-Z0-9]{0,31})=([^{}|=\s]+(?:\|[^{}|=\s]+)*)$/;

/** A `reduceUnless`'s argument and values; undefined when the text isn't one. */
export function reduceUnlessParts(text: string): { name: string; values: string[] } | undefined {
  const m = REDUCE_UNLESS.exec(text);
  return m?.[1] && m[2] ? { name: m[1], values: m[2].split("|") } : undefined;
}

/** Fields that belong to one reducer, refused with another (or none). */
const LOG_FIELDS = ["entriesPath", "timePath", "locationPath"] as const;
const SERIES_FIELDS = ["seriesPath", "metricPath", "tagsPath", "pointsPath", "seriesLimit"] as const;

/**
 * How fushid shapes a tool's JSON output before the session sees it (skills and packs, owner decision
 * 2026-11-14). `reduce: log_signatures` turns log entries into `<*>` signatures with counts, first and last
 * seen and top locations: only that reaches the session, never a raw line. `reduce: timeseries_summary`
 * (owner decision 2026-12-01) turns a list of time series into one table: a row per series, a total, the
 * series count and a flag when the list may have been cut at the backend's limit. `project` keeps only the
 * listed paths; `drop` removes them (e.g. operator names). Output that isn't JSON passes nothing on.
 * `errorPath` names the fields a failed call's reason may carry. New fields stay optional without a
 * default: a tool's manifest hash covers its parsed spec.
 */
export const OutputSpec = z
  .object({
    reduce: z.enum(["log_signatures", "timeseries_summary"]).optional(),
    /** Where the entries are; the output itself when omitted (an array of entries). */
    entriesPath: JsonPath.optional(),
    /** Each entry's message, relative to the entry. */
    messagePath: JsonPath.default("message"),
    /** Each entry's time (ISO text, or an epoch number or its digits), relative to the entry. */
    timePath: JsonPath.optional(),
    /** The epoch time's unit; by default read from its size (seconds, milli-, micro- or nanoseconds). */
    timeUnit: z.enum(["s", "ms", "us", "ns"]).optional(),
    /** Each entry's location (file:line, a function, a host), relative to the entry. */
    locationPath: JsonPath.optional(),
    /** At most this many signatures (the most frequent first), or series rows (the highest mean first). */
    top: z.int().min(1).max(500).default(50),
    /** `timeseries_summary`: where the series list is; the output itself when omitted. */
    seriesPath: JsonPath.optional(),
    /** `timeseries_summary`: each series' metric name, relative to the series (default `metric`). */
    metricPath: JsonPath.optional(),
    /** `timeseries_summary`: each series' tags, an object, relative to the series (default `tags`). */
    tagsPath: JsonPath.optional(),
    /**
     * `timeseries_summary`: each series' points, relative to the series (default `dps`): an object of
     * timestamp to value, or a list of `[timestamp, value]` pairs.
     */
    pointsPath: JsonPath.optional(),
    /**
     * `timeseries_summary`: the backend's series limit (its top-N), or the name of the int argument that
     * sets it. A result with exactly that many series is flagged as possibly cut.
     */
    seriesLimit: z
      .union([
        z.int().min(1).max(100_000),
        z.string().regex(ARG_NAME, "a number, or the name of an int argument"),
      ])
      .optional(),
    /**
     * `<arg>=<value>|<value>…`: an enum argument and the values that skip the reducer for a call (raw
     * output on request). `project`, `drop` and `jsonStart` still apply; the reducer's list comes one item
     * per line. Never with `log_signatures`, which is what keeps raw lines out of every session.
     */
    reduceUnless: z
      .string()
      .max(300)
      .regex(REDUCE_UNLESS, "an enum argument and its values, like raw=yes")
      .optional(),
    project: z.array(JsonPath).min(1).max(64).optional(),
    drop: z.array(JsonPath).min(1).max(64).optional(),
    /**
     * The JSON starts at the first line beginning with `{` or `[`; lines before it (a CLI's SDK logging to
     * stdout) are dropped and never reach the session.
     */
    jsonStart: z.boolean().optional(),
    /**
     * A failed call's error (owner decision 2026-12-01): one JSON path, or up to 8, into the whole output
     * (after `jsonStart`; `project` and `drop` don't apply). When the call fails and its output is JSON, only
     * the values at these paths reach the session, as the failure's reason: each flattened to one line,
     * without control characters, at most ERROR_FIELD_MAX characters (./reduce.ts). Nothing else of the
     * output or of stderr does. When the output isn't JSON or no path holds a value, the reason is the
     * summary alone (`exited with code 1`), with or without a reducer: declaring it says only these fields
     * may describe a failure. Like `project`, the pack author names fields that hold no user data.
     */
    errorPath: z.union([JsonPath, z.array(JsonPath).min(1).max(8)]).optional(),
  })
  .strict()
  .refine(
    (o) => o.reduce !== undefined || o.project !== undefined || o.drop !== undefined || o.jsonStart === true,
    { message: "output needs reduce, project, drop or jsonStart" },
  )
  .superRefine((o, ctx) => {
    const issue = (message: string, path: string) => ctx.addIssue({ code: "custom", message, path: [path] });
    if (o.reduce !== "log_signatures")
      for (const f of LOG_FIELDS) if (o[f] !== undefined) issue(`${f} goes with reduce: log_signatures`, f);
    if (o.reduce !== "timeseries_summary")
      for (const f of SERIES_FIELDS)
        if (o[f] !== undefined) issue(`${f} goes with reduce: timeseries_summary`, f);
    if (o.reduceUnless !== undefined) {
      if (o.reduce === undefined) issue("reduceUnless skips a reducer: name one in reduce", "reduceUnless");
      if (o.reduce === "log_signatures")
        issue(
          "log_signatures can't be skipped: it is what keeps raw lines out of every session (a tool for raw lines is a separate, user-level one)",
          "reduceUnless",
        );
    }
  });
export type OutputSpec = z.infer<typeof OutputSpec>;

/**
 * Where a successful call's JSON output holds a link the call made (owner decision 2026-12-14, safeguards
 * §2.5): a created doc's URL. `path` (the whole output, after `output.jsonStart`; `project` and `drop` don't
 * apply) names a text field; `host` is a regex the link's host must match whole (`u` flag). Such a link stays
 * clickable in the replies of a conversation that read outside content, unless it appears in the call's
 * arguments (src/core/manifests/links.ts). Declare it only where the service makes the link itself.
 */
export const OutputLinksSpec = z
  .object({
    path: JsonPath,
    host: z
      .string()
      .min(1)
      .max(500)
      .refine((r) => {
        try {
          new RegExp(r, "u");
          return true;
        } catch {
          return false;
        }
      }, "regex does not compile"),
  })
  .strict();
export type OutputLinksSpec = z.infer<typeof OutputLinksSpec>;

/** Splits a command element into literal and placeholder parts; throws on malformed braces. */
export function parseElement(element: string): Part[] {
  const parts: Part[] = [];
  let last = 0;
  for (const m of element.matchAll(PLACEHOLDER)) {
    const lit = element.slice(last, m.index);
    if (lit.includes("{") || lit.includes("}")) throw new Error(`unbalanced brace in "${element}"`);
    if (lit !== "") parts.push({ kind: "lit", text: lit });
    const source = SOURCE_BODY.exec(m[1] ?? "");
    if (source?.[1]) {
      parts.push({ kind: "source", id: source[1] });
      last = m.index + m[0].length;
      continue;
    }
    const guard = GUARD_BODY.exec(m[1] ?? "");
    if (guard?.[1] && guard[2]) {
      parts.push({ kind: "if", name: guard[1], values: guard[2].split("|") });
      last = m.index + m[0].length;
      continue;
    }
    const body = PLACEHOLDER_BODY.exec(m[1] ?? "");
    if (!body?.[1]) throw new Error(`bad placeholder "{${m[1]}}" in "${element}"`);
    parts.push(body[2] ? { kind: "arg", name: body[1], format: "ago" } : { kind: "arg", name: body[1] });
    last = m.index + m[0].length;
  }
  const tail = element.slice(last);
  if (tail.includes("{") || tail.includes("}")) throw new Error(`unbalanced brace in "${element}"`);
  if (tail !== "") parts.push({ kind: "lit", text: tail });
  return parts;
}

export const ToolSpec = z
  .object({
    name: z.string().regex(NAME, "lower_snake_case, starting with a letter"),
    description: z.string().min(1).max(2000),
    args: z.record(z.string().regex(ARG_NAME, "camelCase letters and digits"), ArgSpec).default({}),
    /** argv array; `{arg}` placeholders fill parts of single elements. Never run through a shell. */
    command: z.array(z.string().min(1).max(4096)).min(1).max(64),
    timeoutMs: z.int().min(100).max(600_000),
    cap: z.object({ bytes: z.int().min(1).max(1_048_576), lines: z.int().min(1).max(100_000) }).strict(),
    dataClass: z.enum(DATA_CLASSES),
    profiles: z
      .array(z.enum(PROFILES))
      .min(1)
      .refine((p) => new Set(p).size === p.length, "profiles must be unique"),
    risky: z.boolean().default(false),
    /**
     * Hosts the command may reach (src/core/network/hosts.ts patterns); default none. The runner runs every
     * command in an OS sandbox that lets it reach only these, through fushid's proxy (./sandbox.ts).
     */
    hosts: hostPatternList(32),
    /**
     * How the eval suite treats the tool (T17, docs/m0/walkthroughs/evals.md Defaults 7). `live` (the
     * default): its session calls are recorded live and answered from recordings in a replay. `fixture`:
     * never recorded live (too big, or no stable answer), answered only from a case's hand-made recording.
     * No typed tool runs in a replay either way.
     */
    replay: z.enum(["live", "fixture"]).default("live"),
    /**
     * A tool that reads a moving ref of its `repo` (repo-clones.md §2.3, `code_head`): how old the repo
     * clone's last good fetch may be (a duration such as `10m`). The Gate fetches first when it is older; a
     * replay serves such a tool's recording only when captured no later than its now (the no-hindsight rule).
     */
    fresh: z
      .string()
      .refine((d) => durationSeconds(d) !== undefined, "a duration such as 10m")
      .optional(),
    /**
     * Which arguments form the call's time window (T17 §2.5, G4), so a recording knows the window it
     * covers: `last` a relative one (a duration, an int of seconds, or an enum whose every value is a
     * duration such as `1h`, ending at the call); `startAgo` and `endAgo` a past one, as a pair (each a
     * duration or such an enum: the window starts and ends that long before the call); `start` and `end`
     * an absolute one (text or epoch seconds; `end` defaults to the call's time), read in `zone` (an
     * offset such as `-05:00`; UTC when absent) when they carry none.
     */
    window: z
      .object({
        last: z.string().optional(),
        /** The unit of an int `last` (the default s): `d` for a tool that takes "the last N days". */
        lastUnit: z.enum(["s", "m", "h", "d"]).optional(),
        startAgo: z.string().optional(),
        endAgo: z.string().optional(),
        start: z.string().optional(),
        end: z.string().optional(),
        zone: z
          .string()
          .regex(/^(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/, "an offset such as -05:00, or Z")
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * Variables the command needs beyond the basics (PATH, HOME, LANG, LC_*, TMPDIR, TZ, USER), passed from
     * `fushid`'s environment by name. Secrets are still stripped; loader-injection variables are refused.
     */
    env: z
      .array(z.string().regex(ENV_VAR, "environment variable name, upper case"))
      .max(32)
      .refine((e) => new Set(e).size === e.length, "env names must be unique")
      .default([]),
    /** Exit codes that mean success, e.g. [0, 1] for grep, where 1 means no match. */
    okExitCodes: z
      .array(z.int().min(0).max(255))
      .min(1)
      .max(16)
      .refine((c) => new Set(c).size === c.length, "exit codes must be unique")
      .default([0]),
    /** Return only these lines of output (1-based, inclusive), named by int arguments. Applied before the cap. */
    selectLines: z.object({ from: z.string(), to: z.string().optional() }).strict().optional(),
    /**
     * A code-host role (T12): fushid runs this tool itself, never a session; fixed args, a JSON answer. An
     * old name (OLD_TOOL_ROLES) is read as its new one here.
     */
    role: z
      .enum([...TOOL_ROLES, ...(Object.keys(OLD_TOOL_ROLES) as OldToolRole[])])
      .transform((r): ToolRole => (isOldToolRole(r) ? OLD_TOOL_ROLES[r] : r))
      .optional(),
    /** Output shaping: a reducer and field projection, applied by fushid before the session sees it. */
    output: OutputSpec.optional(),
    /**
     * A passthrough tool (./passthrough.ts): the session passes the argv after `command` as its one
     * argument, `argv`, checked against these global options, subcommand paths and denied options. Owner
     * sessions only; `user-level` or `aggregate` data, so its output always marks the session.
     */
    passthrough: PassthroughSpec.optional(),
    /**
     * The tool's own data and cache folders (absolute or `~/`), the only places besides a per-call temp
     * folder (also its cwd and TMPDIR) its command may write (./sandbox.ts `writeScopeRules`). Refused at run
     * time when one is the home, FUSHI's home, or holds or sits in a never-writable place (`~/.ssh`, all of
     * `~/Library`, …). A passthrough tool always runs write-scoped (none declared: the temp folder only); a
     * typed tool only when it declares this (recommended), else with the runner's default sandbox.
     */
    /**
     * Retry with backoff on named errors (`RetrySpec`), for a backend that rate-limits and documents backoff
     * as the answer. Needs `idempotent: true` and `errorTokens`; never with `risky`, `role` or `passthrough`.
     */
    retry: RetrySpec.optional(),
    /**
     * The pack author's promise that running the command twice is harmless: it reads, or what it writes (a
     * CLI's own token cache in its `writable` folder) is the same however often it runs. `retry` needs it.
     */
    idempotent: z.boolean().optional(),
    /**
     * A fixed command FUSHI runs to see whether the tool works in its sandbox (owner decision 2026-12-10): the
     * tool's own program (`command[0]`) with these arguments, no placeholders and no session input, in the
     * tool's real sandbox (its hosts, `keychain`, `credentials`, `writable`, env). Run at load (so after an
     * install or an upgrade), after its program changes, to diagnose a failure, and when the owner asks; never
     * on a timer. The pack author's promise: it only reads (`auth status`, `--version`, a dry query). Its
     * output is never shown to a session. The card shows it.
     */
    check: z
      .object({
        args: z
          .array(
            z
              .string()
              .min(1)
              .max(200)
              .refine((a) => !a.includes("{"), "a check's arguments are fixed: no {placeholders}")
              .refine((a) => !hasControlChar(a), "no control characters"),
          )
          .min(1)
          .max(16),
        timeoutMs: z.int().min(1000).max(30_000).default(10_000),
        okExitCodes: z
          .array(z.int().min(0).max(255))
          .min(1)
          .max(16)
          .refine((c) => new Set(c).size === c.length, "exit codes must be unique")
          .default([0]),
      })
      .strict()
      .optional(),
    /**
     * The command reads the login Keychain (a CLI that keeps its token there, as `gh` does): its sandbox lets
     * it reach the Keychain's services and run `/usr/bin/security`, which every other tool's denies. Whatever
     * the command runs can then read any item `security` made, FUSHI's own Claude login among them, so the
     * pack's card shows it and each call's audit row says so. Default off.
     */
    keychain: z.boolean().optional(),
    /**
     * Credential files or folders (absolute or `~/`) the command reads, which every tool's sandbox otherwise
     * denies (the owner's SSH keys, token files and Keychains: src/core/sessions/profiles.ts
     * `secretReadDenies`), for a CLI that keeps its login in one: `gh` reads `~/.config/gh/hosts.yml` as it
     * starts, and fails on any error but a missing file. Read only, each with everything under it; never one
     * in or holding FUSHI's runtime home (refused at run time). The pack's card and install plan show them, an
     * update that adds one is a widening line, and each call's audit row lists them. Default none.
     */
    credentials: z
      .array(
        z
          .string()
          .min(2)
          .max(500)
          .regex(WRITABLE_DIR, "an absolute or ~/ path, without quotes or backslashes")
          .refine((d) => !hasControlChar(d), "no control characters")
          .refine(
            (d) => /^[\x20-\x7e]*$/.test(d),
            "printable ASCII only (no non-ASCII characters; rename the path or use an ASCII path)",
          )
          .refine((d) => !d.split("/").some((x) => x === "." || x === ".."), "no . or .. segments")
          .refine((d) => !d.endsWith("/"), "no trailing /")
          .refine((d) => d !== "~/" && d !== "/", "not the home or the root"),
      )
      .min(1)
      .max(8)
      .refine((l) => new Set(l).size === l.length, "credentials must be unique")
      .optional(),
    /**
     * On a failure, which of these tokens its scope holds, named in the reason (`[matched: …]`), so the
     * session can tell a rate limit from another failure without the output (`ErrorTokensSpec`).
     */
    errorTokens: ErrorTokensSpec.optional(),
    /** Where a successful call's output holds a link it made (`OutputLinksSpec`, owner decision 2026-12-14). */
    outputLinks: OutputLinksSpec.optional(),
    writable: z
      .array(
        z
          .string()
          .min(2)
          .max(500)
          .regex(WRITABLE_DIR, "an absolute or ~/ folder, without quotes or backslashes")
          .refine((d) => !hasControlChar(d), "no control characters")
          .refine(
            (d) => /^[\x20-\x7e]*$/.test(d),
            "printable ASCII only (no non-ASCII characters; rename the folder or use an ASCII path)",
          )
          .refine((d) => !d.split("/").some((x) => x === "." || x === ".."), "no . or .. segments")
          .refine((d) => d !== "~/" && d !== "/", "not the home or the root"),
      )
      .min(1)
      .max(8)
      .refine((l) => new Set(l).size === l.length, "writable folders must be unique")
      .optional(),
  })
  .strict()
  .superRefine((tool, ctx) => {
    const issue = (message: string, path: (string | number)[] = []) =>
      ctx.addIssue({ code: "custom", message, path });

    const program = tool.command[0] ?? "";
    if (program.includes("{")) issue("the program (command[0]) must be literal", ["command", 0]);
    // Folded: macOS finds `BASH` or `GIT` on its case-insensitive disk.
    const base = (program.split("/").pop() ?? program).toLowerCase();
    if (FORBIDDEN_PROGRAMS.has(base)) issue(`program "${base}" is not allowed (no shells)`, ["command", 0]);
    if (isGitAlias(program))
      issue(`program "${base}" is git under another name: run \`git <command>\``, ["command", 0]);
    if (isGitProgram(program)) {
      const parsed: Part[][] = [];
      for (const element of tool.command) {
        try {
          parsed.push(parseElement(element));
        } catch {
          break; // reported with the element below
        }
      }
      if (parsed.length === tool.command.length) {
        const repos = new Set(
          Object.entries(tool.args)
            .filter(([, a]) => a.type === "repo")
            .map(([n]) => n),
        );
        for (const p of gitCommandProblems(tool.command, parsed, repos)) issue(p.message, ["command", p.at]);
      }
    }

    // A check is a command FUSHI runs on its own: held to a command's rules (git's, a passthrough tool's
    // argv), never for a tool whose every call asks the owner or that only fushid runs.
    if (tool.check) {
      const argv = [program, ...tool.check.args];
      if (tool.risky)
        issue("a risky tool asks the owner each call, so FUSHI doesn't run its check on its own", ["check"]);
      if (tool.role)
        issue("a role tool is fushid's to run for a coding session's change: no check", ["check"]);
      if (isGitProgram(program)) {
        const parsed: Part[][] = [];
        for (const element of argv) {
          try {
            parsed.push(parseElement(element));
          } catch {
            break;
          }
        }
        if (parsed.length === argv.length)
          for (const p of gitCommandProblems(argv, parsed, new Set()))
            issue(`check: ${p.message}`, p.at > 0 ? ["check", "args", p.at - 1] : ["check"]);
      }
      if (tool.passthrough) {
        const r = checkPassthrough(tool.passthrough, program, tool.check.args);
        if (!r.ok) issue(`check: ${r.reason}`, ["check", "args"]);
      }
    }

    if (tool.fresh !== undefined && !Object.values(tool.args).some((a) => a.type === "repo"))
      issue("`fresh` is for a tool that reads a repo: it needs a repo argument", ["fresh"]);

    tool.env.forEach((name, i) => {
      if (FORBIDDEN_ENV.test(name)) issue(`environment variable ${name} is not allowed`, ["env", i]);
    });

    // Skills and packs (owner decision 2026-11-14): a user-level tool that lists `group` is offered only to
    // group sessions of chats where user-level data is allowed (`userLevel: allowed`, never with outsiders).
    // T12 Q4: coding sessions get the packs' read-only typed tools, never user-level data.
    if (tool.dataClass === "user-level" && tool.profiles.includes("coding")) {
      issue("user-level tools are never given to coding sessions", ["profiles"]);
    }
    if (tool.role) {
      const want = ROLE_ARGS[tool.role];
      const names = Object.keys(tool.args);
      const missing = Object.keys(want).filter((n) => !want[n]?.may && !names.includes(n));
      const extra = names.filter((n) => !Object.hasOwn(want, n));
      if (missing.length > 0 || extra.length > 0) {
        const may = Object.keys(want).filter((n) => want[n]?.may);
        issue(
          `role ${tool.role} takes the arguments ${Object.keys(want)
            .filter((n) => !want[n]?.may)
            .join(", ")}${may.length > 0 ? `, and may take ${may.join(", ")}` : ""}`,
          ["args"],
        );
      }
      for (const one of ROLE_NEEDS_ONE[tool.role])
        if (!one.some((n) => names.includes(n)))
          issue(`role ${tool.role} needs one of the arguments ${one.join(", ")}`, ["args"]);
      for (const [name, w] of Object.entries(want)) {
        const spec = tool.args[name];
        if (!spec) continue;
        if (!w.types.includes(spec.type)) issue(`${name}: type ${w.types.join(" or ")}`, ["args", name]);
        if (w.perCall) {
          // A default would change a field the session didn't ask to change (a ready PR back to draft).
          if (!spec.optional)
            issue(`${name}: optional, passed only when the session changes it`, ["args", name]);
          if ("default" in spec && spec.default !== undefined)
            issue(`${name}: no default: a field the session leaves out stays as it is`, ["args", name]);
        } else if (spec.optional) issue(`${name}: a role's arguments are required`, ["args", name]);
        if (w.maxLen !== undefined && "maxLen" in spec && spec.maxLen > w.maxLen)
          issue(`${name}: maxLen at most ${w.maxLen}`, ["args", name]);
        if (
          w.values !== undefined &&
          spec.type === "enum" &&
          (spec.aliases !== undefined || [...spec.values].sort().join(",") !== [...w.values].sort().join(","))
        )
          issue(`${name}: exactly the values ${w.values.join(", ")}, no aliases`, ["args", name]);
      }
      if (tool.selectLines)
        issue("a role tool returns its whole JSON answer (no selectLines)", ["selectLines"]);
      if (tool.output) issue("a role tool returns its whole JSON answer (no output shaping)", ["output"]);
    }
    if (tool.output && tool.selectLines)
      issue("output shaping reads the whole JSON output: drop selectLines", ["selectLines"]);
    // A link a call made comes from a typed tool's own JSON: a passthrough tool runs the session's argv, and a
    // role tool is fushid's alone.
    if (tool.outputLinks && tool.passthrough)
      issue("a passthrough tool runs the session's argv: no outputLinks", ["outputLinks"]);
    if (tool.outputLinks && tool.role)
      issue("a role tool is fushid's to run: no outputLinks", ["outputLinks"]);

    // A retry runs the command again with no one asked: only for a read-only tool. A risky tool waits for the
    // owner's tap per call, a role tool writes for fushid, a passthrough tool runs whatever argv it is given.
    if (tool.retry) {
      if (tool.risky) issue("a risky tool asks the owner each call, so it can't retry on its own", ["retry"]);
      if (tool.role) issue("a role tool can't retry: fushid runs it once and reads its answer", ["retry"]);
      if (tool.passthrough) issue("a passthrough tool can't retry: its argv is the session's", ["retry"]);
      if (tool.idempotent !== true)
        issue("retry needs idempotent: true, your promise that running the command twice is harmless", [
          "idempotent",
        ]);
      if (!tool.errorTokens)
        issue("retry.on are tokens of errorTokens, which says where a failure is looked at: declare it", [
          "retry",
          "on",
        ]);
      else
        for (const t of tool.retry.on.filter((x) => !tool.errorTokens?.tokens.includes(x)))
          issue(`retry.on: ${t} isn't one of errorTokens.tokens`, ["retry", "on"]);
    }
    // A tool that shapes its output keeps it from the session, so its tokens are looked for only in named
    // fields of a failure, never in stderr, which may echo the lines the shaping holds back, and only under a
    // root its `errorPath` names: the error, never its data (`rows[*].flag` would say whose record is VIP).
    if (tool.errorTokens && (tool.output || tool.selectLines)) {
      const from = tool.errorTokens.from;
      if (from === "stderr")
        issue(
          "a tool that shapes its output looks for errorTokens in named JSON fields (from: [paths]), not stderr",
          ["errorTokens", "from"],
        );
      else {
        const errorPath = tool.output?.errorPath;
        const roots = new Set(
          (errorPath === undefined ? [] : typeof errorPath === "string" ? [errorPath] : errorPath).map(
            pathRoot,
          ),
        );
        if (roots.size === 0)
          issue(
            "a tool that shapes its output looks for errorTokens under its errorPath: declare output.errorPath",
            ["errorTokens", "from"],
          );
        else
          from.forEach((path, i) => {
            if (!roots.has("*") && !roots.has(pathRoot(path)))
              issue(
                `errorTokens.from: ${path} isn't under a root output.errorPath names (${[...roots].join(", ")}): look in the error, not the data`,
                ["errorTokens", "from", i],
              );
          });
      }
    }

    if (tool.passthrough) {
      const why = "a passthrough tool";
      if (Object.keys(tool.args).length > 0)
        issue(`${why} takes the CLI's argv as its one argument: declare no args`, ["args"]);
      if (!PASSTHROUGH_DATA_CLASSES.has(tool.dataClass))
        issue(`${why} is user-level or aggregate, so its output marks the session`, ["dataClass"]);
      if (tool.profiles.length !== 1 || tool.profiles[0] !== "owner")
        issue(`${why} is for owner sessions only: profiles [owner]`, ["profiles"]);
      if (isGitProgram(program)) issue(`${why} can't run git (git has its own rules)`, ["command", 0]);
      if (tool.role) issue(`${why} has no role`, ["role"]);
      if (tool.selectLines) issue(`${why} has no selectLines`, ["selectLines"]);
      if (tool.window) issue(`${why} has no window (it has no named arguments)`, ["window"]);
      tool.command.forEach((element, i) => {
        if (/\{(?!source:)/.test(element))
          issue(`${why}'s command is fixed: no placeholders or guards (the argv follows it)`, ["command", i]);
      });
    }

    const used = new Set<string>(
      [tool.selectLines?.from, tool.selectLines?.to].filter((n) => n !== undefined),
    );
    // `reduceUnless` is an argument's use of its own: it decides the output, not the argv.
    const unless = tool.output?.reduceUnless ? reduceUnlessParts(tool.output.reduceUnless) : undefined;
    if (unless) {
      const spec = tool.args[unless.name];
      if (spec?.type !== "enum")
        issue(`output.reduceUnless: ${unless.name} needs a declared enum argument`, [
          "output",
          "reduceUnless",
        ]);
      else {
        used.add(unless.name);
        const stray = unless.values.filter((v) => !spec.values.includes(v));
        if (stray.length > 0)
          issue(`output.reduceUnless: not one of ${unless.name}'s values: ${stray.join(", ")}`, [
            "output",
            "reduceUnless",
          ]);
      }
    }
    const limitArg = tool.output?.seriesLimit;
    if (typeof limitArg === "string" && tool.args[limitArg]?.type !== "int")
      issue(`output.seriesLimit: ${limitArg} needs a declared int argument`, ["output", "seriesLimit"]);
    tool.command.forEach((element, i) => {
      let parts: Part[];
      try {
        parts = parseElement(element);
      } catch (err) {
        issue((err as Error).message, ["command", i]);
        return;
      }
      const sources = parts.filter((p) => p.kind === "source");
      if (sources.length > 0) {
        if (i === 0) issue("command[0] may not be a source path: run it with an interpreter", ["command", 0]);
        if (parts[0]?.kind !== "source" || sources.length > 1)
          issue("{source:<id>} must open its element, once", ["command", i]);
        if (parts.some((p) => p.kind === "arg"))
          issue("a {source:<id>} element is a fixed file path: no placeholders in it", ["command", i]);
        const rest = parts[1];
        if (rest?.kind !== "lit" || !rest.text.startsWith("/") || rest.text.split("/").includes(".."))
          issue("{source:<id>} is followed by /<path to a file in the source>", ["command", i]);
      }
      const guards = parts.filter((p) => p.kind === "if");
      if (guards.length > 0) {
        if (parts[0]?.kind !== "if" || guards.length > 1)
          issue("{if:<arg>=<values>} must open its element, once", ["command", i]);
        if (parts.length === 1) issue("{if:…} guards nothing: an element follows it", ["command", i]);
      }
      for (const g of guards) {
        const spec = tool.args[g.name];
        if (spec?.type !== "enum") {
          issue(`{if:${g.name}=…} needs a declared enum argument`, ["command", i]);
          continue;
        }
        used.add(g.name);
        const stray = g.values.filter((v) => !spec.values.includes(v));
        if (stray.length > 0)
          issue(`{if:${g.name}=…}: not one of its values: ${stray.join(", ")}`, ["command", i]);
        if (new Set(g.values).size !== g.values.length)
          issue(`{if:${g.name}=…} lists a value twice`, ["command", i]);
      }
      const args = parts.filter((p) => p.kind === "arg");
      args.forEach((p, j) => {
        const spec = tool.args[p.name];
        if (!spec) {
          issue(`placeholder {${p.name}} names no declared argument`, ["command", i]);
          return;
        }
        used.add(p.name);
        if (p.format === "ago" && spec.type !== "duration") {
          issue(`{${p.name}:ago} needs a duration argument`, ["command", i]);
        }
        const isLast = j === args.length - 1;
        const fixed =
          FIXED_FORMAT_TYPES.has(spec.type) || (spec.type === "pattern" && separatorFree(spec.regex));
        if (!isLast && !fixed) {
          issue(
            `{${p.name}} (${spec.type}) must be the last placeholder in its element; only commit, int, enum and a pattern of letters, digits and _.- may come earlier`,
            ["command", i],
          );
        }
      });
      // Two placeholders must be separated by literal text, so one value can't run into the next.
      for (let k = 1; k < parts.length; k++) {
        if (parts[k]?.kind === "arg" && parts[k - 1]?.kind === "arg") {
          issue("adjacent placeholders need literal text between them", ["command", i]);
        }
      }
      // Literal text after the last placeholder would let a value pick up an unchecked suffix.
      if (args.length > 0 && parts[parts.length - 1]?.kind === "lit") {
        issue("an element must end with its last placeholder (a declared prefix comes first)", [
          "command",
          i,
        ]);
      }
    });

    for (const [name, spec] of Object.entries(tool.args)) {
      if (!used.has(name)) issue(`argument "${name}" is declared but not used in command`, ["args", name]);
      if (spec.type === "int" && spec.min > spec.max) issue("min is greater than max", ["args", name]);
      if (spec.type === "pattern") {
        try {
          new RegExp(spec.regex, "u");
        } catch {
          issue("regex does not compile", ["args", name, "regex"]);
        }
      }
      if (spec.type === "enum" && spec.aliases?.skip) {
        const taken = spec.aliases.skip.filter((v) => spec.values.includes(v));
        if (taken.length > 0)
          issue(
            `aliases.skip: ${taken.join(", ")} ${taken.length > 1 ? "are values" : "is a value"} of the argument`,
            ["args", name, "aliases", "skip"],
          );
      }
      if ("default" in spec && spec.default !== undefined) {
        if (!spec.optional) issue("only optional arguments take a default", ["args", name, "default"]);
        const checked = checkValue(spec, spec.default);
        if (!checked.ok) issue(`default: ${checked.reason}`, ["args", name, "default"]);
      }
    }

    if (tool.window) {
      const w = tool.window;
      const ago = w.startAgo !== undefined || w.endAgo !== undefined;
      if (w.last === undefined && w.start === undefined && !ago)
        issue("window names a `last`, a `start` or a `startAgo` argument", ["window"]);
      if (w.end !== undefined && w.start === undefined) issue("window.end needs window.start", ["window"]);
      if (w.lastUnit !== undefined && (w.last === undefined || tool.args[w.last]?.type !== "int"))
        issue("window.lastUnit goes with a `last` that names an int argument", ["window", "lastUnit"]);
      if (ago && (w.startAgo === undefined || w.endAgo === undefined))
        issue("window.startAgo and window.endAgo go together", ["window"]);
      if (ago && (w.last !== undefined || w.start !== undefined || w.end !== undefined))
        issue("window.startAgo and window.endAgo don't go with last, start or end", ["window"]);
      // An enum counts as a duration when every one of its values is one (`5m`, `1h`, `24h`…).
      const durationEnum = (spec: ArgSpec) =>
        spec.type === "enum" && spec.values.every((v) => durationSeconds(v) !== undefined);
      const types: Record<"last" | "startAgo" | "endAgo" | "start" | "end", readonly string[]> = {
        last: ["duration", "int", "duration enum"],
        startAgo: ["duration", "duration enum"],
        endAgo: ["duration", "duration enum"],
        start: ["string", "pattern", "int"],
        end: ["string", "pattern", "int"],
      };
      for (const key of ["last", "startAgo", "endAgo", "start", "end"] as const) {
        const name = w[key];
        if (name === undefined) continue;
        const spec = tool.args[name];
        if (!spec) {
          issue(`window.${key} names no declared argument "${name}"`, ["window", key]);
          continue;
        }
        const kind = durationEnum(spec) ? "duration enum" : spec.type;
        if (!types[key].includes(kind))
          issue(`window.${key} must name a ${types[key].join(", ")} argument`, ["window", key]);
      }
    }

    if (tool.selectLines) {
      for (const key of ["from", "to"] as const) {
        const name = tool.selectLines[key];
        if (name === undefined) continue;
        if (tool.args[name]?.type !== "int")
          issue(`selectLines.${key} must name an int argument`, ["selectLines"]);
      }
    }
  });
/**
 * A tool as loaded. `programEnv`: its pack's `programs.<command[0]>.env`, resolved onto it by the pack loader
 * (src/core/packs/load.ts), never written in tools.yaml; part of the spec, so the manifest hash covers it.
 * `packHash`: its pack's files hash (`LoadedPack.hash`), set by the loader; never part of the manifest hash,
 * but a clean taint pin covers it (../manifests/hash.ts `taintHash`).
 */
export type ToolSpec = z.infer<typeof ToolSpec> & {
  programEnv?: Readonly<Record<string, string>>;
  packHash?: string;
};

/** Each `patternOf` of an expression argument's string parameters, where it is (for issues) and its text. */
function* patternRefs(tool: ToolSpec): Generator<{ path: (string | number)[]; ref: string }> {
  for (const [name, spec] of Object.entries(tool.args)) {
    if (spec.type !== "expression") continue;
    for (const [fn, f] of Object.entries(spec.functions))
      for (const [j, p] of f.params.entries())
        if (typeof p !== "string" && p.patternOf !== undefined)
          yield { path: ["args", name, "functions", fn, "params", j, "patternOf"], ref: p.patternOf };
  }
}

/**
 * The pattern argument a `patternOf` names: `<arg>` of `tool`, or `<tool>.<arg>` of another tool of the
 * file. Its regex and its `maxLen` both bound the string.
 */
function patternTarget(
  tools: readonly ToolSpec[],
  tool: ToolSpec,
  ref: string,
): { regex: string; maxLen: number } | string {
  const m = PATTERN_REF.exec(ref);
  if (!m?.[2]) return `${ref} isn't <arg> or <tool>.<arg>`;
  const owner = m[1] === undefined ? tool : tools.find((t) => t.name === m[1]);
  if (!owner) return `patternOf ${ref}: no tool ${m[1]} in this file`;
  const target = Object.hasOwn(owner.args, m[2]) ? owner.args[m[2]] : undefined;
  if (target?.type !== "pattern") return `patternOf ${ref}: ${owner.name} has no pattern argument ${m[2]}`;
  return { regex: target.regex, maxLen: target.maxLen };
}

/**
 * The tools with every `patternOf` replaced by the regex and `maxLen` it names, as if written inline: the
 * manifest hash then covers both, and a change to the named argument changes this tool's hash too.
 */
function resolvePatternRefs(tools: ToolSpec[]): ToolSpec[] {
  return tools.map((tool) => {
    if (patternRefs(tool).next().done) return tool;
    const args = Object.fromEntries(
      Object.entries(tool.args).map(([name, spec]) => {
        if (spec.type !== "expression") return [name, spec];
        const functions = Object.fromEntries(
          Object.entries(spec.functions).map(([fn, f]) => [
            fn,
            {
              ...f,
              params: f.params.map((p) => {
                if (typeof p === "string" || p.patternOf === undefined) return p;
                const target = patternTarget(tools, tool, p.patternOf);
                return typeof target === "string"
                  ? p
                  : { type: "string" as const, pattern: target.regex, maxLen: target.maxLen };
              }),
            },
          ]),
        );
        return [name, { ...spec, functions }];
      }),
    );
    return { ...tool, args };
  });
}

export const ToolsFile = z
  .object({
    tools: z
      .array(ToolSpec)
      .min(1)
      .refine((t) => new Set(t.map((x) => x.name)).size === t.length, "tool names must be unique"),
  })
  .strict()
  .superRefine((file, ctx) => {
    for (const [i, tool] of file.tools.entries())
      for (const { path, ref } of patternRefs(tool)) {
        const target = patternTarget(file.tools, tool, ref);
        if (typeof target === "string")
          ctx.addIssue({ code: "custom", message: target, path: ["tools", i, ...path] });
      }
  })
  .transform((file) => ({ tools: resolvePatternRefs(file.tools) }));
export type ToolsFile = z.infer<typeof ToolsFile>;

/** A program as a tool's `command[0]` names it: a bare name, or an absolute path. */
const PROGRAM_KEY = /^(?:[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}|\/[^{}\s"\\]{1,499})$/;

/** `programs.<program>.env`: at most this many variables, each value this long, all of them this long. */
export const PROGRAM_ENV_MAX = 16;
export const PROGRAM_ENV_VALUE_MAX = 8192;
export const PROGRAM_ENV_TOTAL_MAX = 16_384;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/**
 * How fushid reads the version of a program the pack's tools run (owner decision 2026-12-01, CLI version
 * drift): the arguments of its version probe (default `--version`), how its output is read, and the
 * versions the pack's tools were written for. Reporting only: a program outside its range is a `fushi
 * doctor` warning, never blocked.
 */
export const ProgramSpec = z
  .object({
    /** The probe's arguments after the program: `[--version]` when absent; `[version, --short]`. */
    versionArgs: z
      .array(
        z
          .string()
          .min(1)
          .max(100)
          .refine((a) => !hasControlChar(a) && !/[{}]/.test(a), "no control characters or braces"),
      )
      .min(1)
      .max(8)
      .optional(),
    /**
     * Pins how the probe's output is read: a regex (the `m` and `u` flags) with exactly one capture group,
     * the version (`^acme-cli (\S+)$`). Without it, a number named by the word `version` or a `v` is
     * preferred, then the first one that isn't an IPv4 address or a clock time. Output it doesn't match
     * reads no version, and the last one recorded stays.
     */
    versionPattern: z
      .string()
      .min(1)
      .max(200)
      .superRefine((p, ctx) => {
        const problem = versionPatternProblem(p);
        if (problem) ctx.addIssue({ code: "custom", message: problem });
      })
      .optional(),
    /** The versions the pack's tools expect: `>=2.3 <3`, `^1.4.0`, `~2.3`, `2.3`, alternatives with `||`. */
    expect: z
      .string()
      .min(1)
      .max(100)
      .superRefine((r, ctx) => {
        const parsed = parseRange(r);
        if ("problem" in parsed) ctx.addIssue({ code: "custom", message: parsed.problem });
      })
      .optional(),
    /**
     * Fixed environment values for every tool of this pack that runs the program: non-secret settings the
     * program reads from its own variables (a local command policy, a config profile's name). Each name
     * starts with the program's prefix (`programEnvPrefix`); the pack format checks the names
     * (`programEnvNameProblem`), the pack loader the values against secrets. Set on top of the allowlisted
     * environment, under the runner's own variables; folded into each such tool's manifest hash by the pack
     * loader, so a change re-pins its `clean` override. The version probe runs without them.
     */
    env: z
      .record(
        z.string().regex(ENV_VAR, "environment variable name, upper case"),
        z.string({ error: 'a string: quote numbers and booleans ("true", "30")' }),
      )
      .superRefine((env, ctx) => {
        const names = Object.keys(env);
        if (names.length > PROGRAM_ENV_MAX)
          ctx.addIssue({ code: "custom", message: `at most ${PROGRAM_ENV_MAX} variables` });
        let total = 0;
        for (const [name, value] of Object.entries(env)) {
          if (!PRINTABLE_ASCII.test(value))
            ctx.addIssue({
              code: "custom",
              message: `${name}: printable ASCII only (U+0020 to U+007E)`,
              path: [name],
            });
          if (value.length > PROGRAM_ENV_VALUE_MAX)
            ctx.addIssue({
              code: "custom",
              message: `${name}: at most ${PROGRAM_ENV_VALUE_MAX} characters`,
              path: [name],
            });
          total += name.length + value.length;
        }
        if (total > PROGRAM_ENV_TOTAL_MAX)
          ctx.addIssue({
            code: "custom",
            message: `names and values add up to at most ${PROGRAM_ENV_TOTAL_MAX} characters`,
          });
      })
      .optional(),
    /**
     * The owner's classification of `env`'s names (owner decision 2026-12-19, clean writers step 1): `editable`
     * values are shown to an owner session reading a tool's definition, and a session's pack change may set
     * one, whole, as a string; `visible` values are shown, never changed from a chat; `secret` values are
     * hidden. A name no list names is read as `secret`. Each name goes in one list at most, and only a name
     * `env` sets.
     */
    editable: envNameList("editable").optional(),
    visible: envNameList("visible").optional(),
    secret: envNameList("secret").optional(),
  })
  .strict()
  .refine(
    (p) =>
      p.versionArgs !== undefined ||
      p.versionPattern !== undefined ||
      p.expect !== undefined ||
      (p.env !== undefined && Object.keys(p.env).length > 0),
    "set at least one of versionArgs, versionPattern, expect, env",
  )
  .superRefine((p, ctx) => {
    const env = p.env ?? {};
    const seen = new Map<string, EnvClass>();
    for (const c of ENV_CLASSES)
      for (const [i, name] of (p[c] ?? []).entries()) {
        const had = seen.get(name);
        if (had !== undefined)
          ctx.addIssue({
            code: "custom",
            message:
              had === c
                ? `${name}: listed twice in ${c}`
                : `${name}: classified twice (in ${had} and ${c}): each name goes in one list`,
            path: [c, i],
          });
        else if (!Object.hasOwn(env, name))
          ctx.addIssue({
            code: "custom",
            message: `${name}: in ${c}, but env sets no ${name}: a list names env's own names only`,
            path: [c, i],
          });
        seen.set(name, c);
      }
  });
export type ProgramSpec = z.infer<typeof ProgramSpec>;

/**
 * How the owner classifies a program's fixed environment value (`ProgramSpec`'s `editable`, `visible`,
 * `secret`): what an owner session sees of it, and whether a session's pack change may set it.
 */
export const ENV_CLASSES = ["editable", "visible", "secret"] as const;
export type EnvClass = (typeof ENV_CLASSES)[number];

/** One of `ProgramSpec`'s classification lists: env names, upper case. */
function envNameList(which: EnvClass) {
  return z
    .array(z.string().regex(ENV_VAR, "environment variable name, upper case"))
    .max(PROGRAM_ENV_MAX, `at most ${PROGRAM_ENV_MAX} names in ${which}`);
}

/** `env` name `name`'s class in `spec`: the list naming it, `secret` when none does. */
export function envClassOf(spec: Pick<ProgramSpec, EnvClass> | undefined, name: string): EnvClass {
  for (const c of ENV_CLASSES) if (spec?.[c]?.includes(name)) return c;
  return "secret";
}

/** Each of `spec`'s `env` names with its class (`envClassOf`). */
export function envClasses(spec: ProgramSpec | undefined): Record<string, EnvClass> {
  return Object.fromEntries(Object.keys(spec?.env ?? {}).map((n) => [n, envClassOf(spec, n)]));
}

/**
 * Programs whose own variables are a runtime's, a package manager's, a shell's or a tool's that change how
 * it loads and runs code (a module path, startup options, a config home, a trust store, a dynamic loader): a
 * pack fixes none for them. Matched as the start of a prefix (`programEnvPrefix`), with any version digits
 * (`python3.12`, `ruby3.2`, `node22`), so `git-config` (`GIT_CONFIG_PARAMETERS`) or `node-extra`
 * (`NODE_EXTRA_CA_CERTS`) gets none either.
 */
const RUNTIME_PREFIXES = new RegExp(
  `^(?:PYTHON[A-Z0-9_]*|(?:${[
    // Runtimes and interpreters.
    "NODE",
    "DENO",
    "BUN",
    "BUNX",
    "TS_NODE",
    "TSX",
    "PYTHON",
    "RUBY",
    "PERL",
    "PHP",
    "LUA",
    "LUAJIT",
    "JAVA",
    "KOTLIN",
    "SCALA",
    "GROOVY",
    "CLOJURE",
    "CLJ",
    "ERL",
    "ERLC",
    "ESCRIPT",
    "ELIXIR",
    "IEX",
    "MIX",
    "DOTNET",
    "R",
    "RSCRIPT",
    "JULIA",
    "GO",
    "SWIFT",
    "DART",
    "GHC",
    "GHCI",
    "RUNGHC",
    "OCAML",
    "RAKU",
    "TCLSH",
    "WISH",
    "OSASCRIPT",
    "PWSH",
    "POWERSHELL",
    // Package managers and build tools.
    "NPM",
    "NPX",
    "YARN",
    "PNPM",
    "COREPACK",
    "GEM",
    "BUNDLE",
    "PIP",
    "PIPX",
    "UV",
    "UVX",
    "POETRY",
    "CONDA",
    "MAMBA",
    "CARGO",
    "RUSTUP",
    "RUSTC",
    "MVN",
    "MAVEN",
    "GRADLE",
    "SBT",
    "ANT",
    "LEIN",
    "CABAL",
    "STACK",
    "OPAM",
    // Shells.
    "SH",
    "BASH",
    "ZSH",
    "FISH",
    "DASH",
    "KSH",
    "CSH",
    "TCSH",
    // Libraries, the platform, the loader, FUSHI.
    "OPENSSL",
    "SSL",
    "CURL",
    "GIT",
    "XDG",
    "LC",
    "DYLD",
    "LD",
    "FUSHI",
  ].join("|")})[0-9]*)_`,
);

/**
 * Whether `program` is a runtime, a package manager, a shell or a tool whose own namespace changes how it
 * loads and runs code (`RUNTIME_PREFIXES`, with any version digits: `python3.12`, `node22`, `git`): a tool a
 * session wrote never runs one (src/core/packs/authored.ts).
 */
export function isRuntimeProgram(program: string): boolean {
  return RUNTIME_PREFIXES.test(programEnvPrefix(program));
}

/** A program as the loader compares it: its file name, lower case (`/usr/local/bin/Acme` → `acme`). */
export function programBase(program: string): string {
  return (program.split("/").at(-1) ?? "").toLowerCase();
}

/**
 * The prefix every name a pack fixes for a program starts with: its file name, upper case, each character
 * but a letter or digit as `_`, then `_` (`metrics-cli` → `METRICS_CLI_`). A program reads its own variables;
 * any other name (a runtime's, a library's, the shell's, the platform's) could change what it loads or trusts.
 */
export function programEnvPrefix(program: string): string {
  return `${programBase(program)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "_")}_`;
}

/**
 * Why a pack may not fix `name` for `program`, or undefined: the program's file name is empty; the program
 * is a runtime or a tool whose own variables change how it loads code; the name isn't the program's own
 * (`programEnvPrefix`: so no basic, loader or runtime variable, none of which starts with another program's
 * prefix); it is the proxy's, which the runner sets; or it is named like a credential
 * (src/core/process/envshape.ts): a pack's files are read by whoever reads the pack, so what it fixes is no
 * secret.
 */
export function programEnvNameProblem(program: string, name: string): string | undefined {
  if (!/[a-z0-9]/.test(programBase(program))) return "the program's file name has no letter or digit";
  const prefix = programEnvPrefix(program);
  if (RUNTIME_PREFIXES.test(prefix))
    return `${prefix}* are a runtime's or a tool's own variables, which change how it loads and runs code: a pack fixes none for it`;
  if (!name.startsWith(prefix) || name.length === prefix.length)
    return `not the program's own variable: a name starts with ${prefix}`;
  if (/^(?:HTTPS?|ALL|NO)_PROXY$/.test(name)) return "the runner's sandbox sets it";
  if (CREDENTIAL_NAMES.some((re) => re.test(name)))
    return "named like a credential: a pack's files hold no secret (pass one from fushid's environment with a tool's `env`)";
  return undefined;
}

/**
 * A pack's version (pack.yaml `version`): a semantic version of at most 64 characters. Bounded because it is
 * one of the few values from a pack that FUSHI repeats to sessions and on cards.
 */
export const PACK_VERSION_MAX = 64;
export const PACK_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Whether `v` is a pack version the loader takes. */
export function isPackVersion(v: unknown): v is string {
  return typeof v === "string" && v.length <= PACK_VERSION_MAX && PACK_VERSION.test(v);
}

/** A pack's self-check's time limit, by default and at most (`SelfCheckSpec`). */
export const SELF_CHECK_TIMEOUT_MS = 30_000;
export const SELF_CHECK_TIMEOUT_MAX_MS = 120_000;

/**
 * A pack's self-check (pack.yaml `selfCheck`, owner decision 2026-12-18): a command fushid runs on every
 * candidate version of the pack before its install or change card, for a pack whose files must agree with
 * each other in a way the pack format can't see (a tool's allowed commands and the CLI's own command policy).
 * It runs in the candidate's folder, read-only, in the runner's sandbox with no network, no credentials, no
 * Keychain, and writes only in a temp folder of its own (src/core/packs/install.ts `SelfCheckRunner`). A
 * failure (an exit but 0, its time limit, not starting) refuses the version: no card. `command[0]` is a
 * program on PATH or an absolute path, never a shell, a wrapper or git; a script in the pack runs with an
 * interpreter, its path relative to the pack's folder (`[python3, -I, checks/lists.py]`). No placeholders,
 * and no argument names a place outside the pack's folder (an absolute or `~/` path, a `..` segment).
 */
export const SelfCheckSpec = z
  .object({
    command: z
      .array(
        z
          .string()
          .min(1)
          .max(500)
          .refine((a) => !hasControlChar(a), "no control characters")
          .refine(
            (a) => !/[{}]/.test(a),
            "no placeholders: the check runs in the pack's folder, so a file in the pack is named relative to it (checks/lists.py)",
          ),
      )
      .min(1)
      .max(32),
    timeoutMs: z.int().min(1000).max(SELF_CHECK_TIMEOUT_MAX_MS).default(SELF_CHECK_TIMEOUT_MS),
  })
  .strict()
  .superRefine((s, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    const program = s.command[0] ?? "";
    const base = programBase(program);
    if (!PROGRAM_KEY.test(program))
      issue(
        "command[0] is a program on PATH or an absolute path: run a script in the pack with an interpreter ([python3, -I, checks/lists.py])",
        ["command", 0],
      );
    else if (FORBIDDEN_PROGRAMS.has(base))
      issue(`program "${base}" is not allowed (no shells)`, ["command", 0]);
    else if (isGitProgram(program) || isGitAlias(program))
      issue("a self-check doesn't run git", ["command", 0]);
    s.command.forEach((a, i) => {
      if (i === 0) return;
      if (/^\s*[~/]/.test(a) || /(?:^|[=,:])[~/]/.test(a))
        issue("a path is relative to the pack's folder: no absolute or ~/ path", ["command", i]);
      else if (/(?:^|[/=,:])\.\.(?:\/|$)/.test(a))
        issue("a path stays inside the pack's folder: no .. segment", ["command", i]);
    });
  });
export type SelfCheckSpec = z.infer<typeof SelfCheckSpec>;

export const PackFile = z
  .object({
    /**
     * The pack format's version (genericity plan §4.4; src/core/config/version.ts `PACK_FILE`): 1. Absent reads
     * as 1, with a one-time owner notice; a newer one is refused, naming the version it needs. Required once
     * v2 exists.
     */
    schemaVersion: z.literal(1).optional(),
    name: z.string().regex(PACK_NAME, "lowercase letters, digits and dashes"),
    version: z
      .string()
      .max(PACK_VERSION_MAX, `semantic version, at most ${PACK_VERSION_MAX} characters`)
      .regex(PACK_VERSION, "semantic version"),
    description: z.string().min(1).max(500),
    /**
     * Optional, by program as the pack's tools name it in `command[0]`: how to read its version and the
     * versions the tools expect (CLI version drift, owner decision 2026-12-01). Additive within format 1.
     */
    programs: z
      .record(z.string().regex(PROGRAM_KEY, "a program as command[0] names it"), ProgramSpec)
      .refine((p) => Object.keys(p).length <= 32, "at most 32 programs")
      .superRefine((programs, ctx) => {
        for (const [program, spec] of Object.entries(programs))
          for (const name of Object.keys(spec.env ?? {})) {
            const problem = programEnvNameProblem(program, name);
            if (problem)
              ctx.addIssue({ code: "custom", message: `${name}: ${problem}`, path: [program, "env", name] });
          }
      })
      .optional(),
    /**
     * Optional (owner decision 2026-12-18): a command fushid runs on each candidate version before its card;
     * a failure refuses the version (`SelfCheckSpec`). Additive within format 1.
     */
    selfCheck: SelfCheckSpec.optional(),
  })
  .strict();
export type PackFile = z.infer<typeof PackFile>;

export class ManifestError extends Error {
  override name = "ManifestError";
  /** `yaml`: the text doesn't parse; `format`: it parses, and the schema refuses it. */
  readonly kind: "yaml" | "format";
  constructor(message: string, kind: "yaml" | "format") {
    super(message);
    this.kind = kind;
  }
}

function readYaml(text: string, what: string): unknown {
  try {
    return parse(text);
  } catch (err) {
    throw new ManifestError(`cannot parse ${what}: ${(err as Error).message}`, "yaml");
  }
}

function checked<T>(raw: unknown, schema: z.ZodType<T>, what: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new ManifestError(`invalid ${what}: ${z.prettifyError(result.error)}`, "format");
  return result.data;
}

/** A tool that names its role by an old name (OLD_TOOL_ROLES), read as the new one. */
export interface OldRoleUse {
  tool: string;
  old: string;
  now: ToolRole;
}

/** tools.yaml, checked; `oldRoles` (when given) gets each tool that names its role by an old name. */
export function parseToolsYaml(text: string, oldRoles?: OldRoleUse[]): ToolsFile {
  const raw = readYaml(text, "tools.yaml");
  const file = checked(raw, ToolsFile, "tools.yaml");
  if (oldRoles) {
    const rawTools = (raw as { tools: Array<{ name: string; role?: unknown }> }).tools;
    for (const t of rawTools)
      if (isOldToolRole(t.role)) oldRoles.push({ tool: t.name, old: t.role, now: OLD_TOOL_ROLES[t.role] });
  }
  return file;
}
/**
 * pack.yaml, checked: its `schemaVersion` first (a newer one is refused as a SchemaVersionError naming the
 * version it needs, before any field of that version could fail the schema), then the schema. `declared`
 * says whether the file states its version (absent reads as 1).
 */
export function parsePackFile(text: string): { pack: PackFile; declared: boolean } {
  const raw = readYaml(text, "pack.yaml");
  const v = readVersion(raw, PACK_FILE);
  if (!v.ok) throw new SchemaVersionError(v.problem);
  return { pack: checked(raw, PackFile, "pack.yaml"), declared: v.declared };
}

export const parsePackYaml = (text: string): PackFile => parsePackFile(text).pack;
