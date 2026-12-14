// The rules for a tool a session wrote (owner decision 2026-12-11, config-requests walkthrough §3.6): what
// `pack_request change`'s `add_tool` may become, checked by the planner (./install.ts) on the tool as the
// loader loaded it, against its `like` tool, before any card. A session-written tool is a command that runs
// as the owner, and the model that wrote it may be confused or steered, and the owner may tap without reading
// every field, so each rule stands on its own:
//   - its program is its `like` tool's, never a shell, an interpreter, git or a program that runs others, one
//     fushid fingerprinted, outside every folder a session or tool may write (`likeProblem`);
//   - its argv lets free text in only after a literal option ending in `=` (`--doc={doc}`), never in an
//     option named like a path or a config, or a one-letter one; a bare value only as an enum, an int or a
//     commit; no literal holds a path, a file reference or a script; no option abbreviates an identity one
//     (`itemProblem`);
//   - its free text declares `noFileRef` and fits one card;
//   - its reach is only what `copy` took from `like`, and it acts only as `like` acts: its identity flags are
//     unguarded literals the `like` tool uses (`identityProblem`);
//   - owner sessions only, risky, user-level, replay fixture, bounded time and output;
//   - its name can't be taken for another tool's, and neither its description nor any argument's names
//     another tool or holds a tag, within one length budget.
// A session's `change` of an existing tool is held to the same rules for what it introduces or alters
// (`changedToolProblem`): it keeps the tool's program and identity, and each new or changed command item,
// new argument, or argument whose type, pattern or values changed, passes them; a changed description is
// checked as a new one. A harmless edit (a lower `maxLen`, an argument's description) stays allowed; a raised
// `maxLen` is the card's warning line. Every reason is fushid's own words; it names the session's own values
// for a new tool, tool and argument names (identifiers), and never an existing tool's command text. The
// rules that need no `like` tool also run on a session's draft before the source is read, all at once
// (`draftToolProblems`, owner decision 2026-12-14). Pure.
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isGitProgram } from "../manifests/git.ts";
import {
  FORBIDDEN_PROGRAMS,
  isRuntimeProgram,
  type Part,
  parseElement,
  programBase,
  separatorFree,
  type ToolSpec,
} from "../manifests/schema.ts";
import { FUSHI_RESULTS } from "../risk/outside.ts";
import { editScript, IDENTITY_FLAG, IDENTITY_NAMES } from "./card.ts";
import { COPY_FIELDS } from "./change.ts";
import type { ScriptRef } from "./load.ts";
import { type SourceLimits, sourceDirProblem } from "./source-dir.ts";

export const ADDED_DESCRIPTION_MAX = 600;
/** A session-written tool's description and its arguments' descriptions together, at most. */
export const ADDED_DESCRIPTIONS_TOTAL = 1_200;
/**
 * All of a session-written tool's arguments' `maxLen` (an expression's `maxLength`), at most: so a call's
 * card (7,500 characters, multi-line text indented) can hold them; a call whose card can't is refused.
 */
export const ADDED_ARGS_MAX_TOTAL = 3_500;
export const ADDED_TIMEOUT_MAX_MS = 120_000;
export const ADDED_CAP_BYTES_MAX = 65_536;
/** A literal item of a session-written command, at most. */
export const LITERAL_MAX = 200;

/**
 * Programs that run other programs or code, beyond the schema's shells and wrappers (`FORBIDDEN_PROGRAMS`)
 * and the runtimes, package managers and tools of `isRuntimeProgram`: a session-written tool runs none.
 */
const RUNS_OTHERS: ReadonlySet<string> = new Set([
  "find",
  "awk",
  "gawk",
  "mawk",
  "nawk",
  "sed",
  "gsed",
  "make",
  "gmake",
  "timeout",
  "gtimeout",
  "nice",
  "renice",
  "time",
  "watch",
  "script",
  "expect",
  "ssh",
  "scp",
  "sftp",
  "tar",
  "gtar",
  "rsync",
  "sqlite3",
  "vi",
  "vim",
  "nvim",
  "view",
  "emacs",
  "nano",
  "ed",
  "ex",
  "less",
  "more",
  "most",
  "man",
  "open",
  "launchctl",
  "security",
  "caffeinate",
  "screen",
  "tmux",
  "parallel",
  "flock",
  "chroot",
  "dtrace",
  "lldb",
  "gdb",
  "docker",
  "podman",
  "busybox",
  "toybox",
  "crontab",
  "at",
  "batch",
]);

/** An enum value a bare placeholder or an option may take: a plain word, never `-x` or `@x`. */
const PLAIN_WORD = /^[A-Za-z0-9][A-Za-z0-9_.:+-]*$/;
/** The literal before a placeholder: an option ending in `=` (`--doc=`, `-q=`). */
const OPTION_PREFIX = /^-{1,2}[A-Za-z0-9][A-Za-z0-9_.-]*=$/;
/** An option as a literal or a placeholder's prefix spells it: its dashes and its name. */
const OPTION = /^(-{1,2})([A-Za-z0-9][A-Za-z0-9_.-]*)(?:=|$)/;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
/**
 * What a literal never holds, anywhere in it: `/` (a path), `@` (a file reference: `-d@x`, `file=@x`), `~`
 * (the home), `..` (the folder above) and `file:` (a file URL). A path a CLI reads would be read in the
 * tool's sandbox and could go to its hosts. No exception is allowed (`LITERAL_ALLOW` is empty): the worked
 * example's literals (`docs`, `+update`, `--as=bot`, `--doc-format=markdown`, `--jq=[.data.result, …]`) hold
 * none of them, and every exception would be a hole to argue for, one at a time.
 */
const PATH_IN_LITERAL = /[/@~]|\.\.|file:/i;
const LITERAL_ALLOW: readonly RegExp[] = [];
/**
 * What says an option takes a path, a config or something to load, in its name (lower case): a word inside
 * it (`--outfile`, `--kubeconfig`, `--workdir`, `--url`), or, for a word too short or too common to read
 * inside others, a whole part between `-`, `_` and `.` (`--in`, `--out` but not `--timeout`, `--uri` but not
 * `--security`, `--script` but not `--description`). Free text there is refused, as it is in a one-letter
 * option (`-f={x}`, `--o={x}`), whose meaning can't be read from its name.
 */
const PATH_IN_NAME = [
  "config",
  "cfg",
  "file",
  "path",
  "dir",
  "folder",
  "input",
  "output",
  "src",
  "source",
  "dest",
  "target",
  "cert",
  "cookie",
  "netrc",
  "socket",
  "home",
  "root",
  "include",
  "import",
  "plugin",
  "exec",
  "template",
  "upload",
  "attach",
  "cache",
  "database",
  "cwd",
  "chdir",
  "url",
] as const;
const PATH_PARTS: ReadonlySet<string> = new Set([
  "in",
  "out",
  "rc",
  "db",
  "log",
  "key",
  "jar",
  "sock",
  "load",
  "conf",
  "uri",
  "script",
]);

/**
 * What says an option may pick an identity, in its name (lower case): a word inside it (`--run-as-user`,
 * `--impersonate`, `--api-token`, `--auth-header`), a whole part for the short ones (`--as`, `--app`,
 * `--api-key`, not `--append` or `--keyword`), or the start of any of them (`--a`, `--prof`, `--log`: a CLI
 * may expand an abbreviation). A one-dash option is read by its first letter (`-uadmin`, `-pwork`, `-a`),
 * since the letter's meaning and an attached value can't be told apart.
 */
const IDENTITY_IN_NAME = [
  ...IDENTITY_NAMES.filter((n) => n.length > 3),
  "as-user",
  "impersonate",
  "token",
  "credential",
  "auth",
  "secret",
] as const;
const IDENTITY_PARTS: ReadonlySet<string> = new Set(["as", "app", "key"]);
const IDENTITY_ALL: readonly string[] = [...IDENTITY_IN_NAME, ...IDENTITY_PARTS, ...IDENTITY_NAMES];
const IDENTITY_LETTERS: ReadonlySet<string> = new Set(IDENTITY_ALL.map((n) => n[0] as string));

/** FUSHI's own tools' short names (`reply`, `post_to_group`, …). */
const FUSHI_NAMES: readonly string[] = Object.keys(FUSHI_RESULTS);

/** Why `program` can't be a session-written tool's, or undefined. */
function programRefused(program: string): boolean {
  const base = programBase(program);
  return (
    FORBIDDEN_PROGRAMS.has(base) ||
    isRuntimeProgram(program) ||
    RUNS_OTHERS.has(base) ||
    isGitProgram(program)
  );
}

/**
 * Why `like` can't be a session-written tool's model, or undefined: a role tool, a tool that runs a script
 * from a skills source, a program no session-written tool runs, one fushid holds no fingerprint for
 * (`programPath`: its resolved path, as the fingerprint records it), or one in a folder a session or tool may
 * write, a temp folder or FUSHI's home (`limits`, the pack sources' own).
 */
export function likeProblem(
  like: ToolSpec,
  o: { scripts: readonly ScriptRef[]; programPath: string | undefined; limits: SourceLimits },
): string | undefined {
  const program = like.command[0] ?? "";
  const cant = (why: string) =>
    `\`like\` tool \`${like.name}\` ${why}: a session-written tool can't be like it`;
  if (like.role) return cant("serves a role");
  if (o.scripts.some((s) => s.tool === like.name) || like.command.some((c) => c.includes("{source:")))
    return cant("runs a script from a skills source");
  if (programRefused(program))
    return `\`like\` tool \`${like.name}\` runs \`${programBase(program)}\`: a shell, an interpreter, git or a program that runs others, which a session-written tool never runs`;
  if (o.programPath === undefined)
    return `FUSHI has no fingerprint of \`${programBase(program)}\`, the program of \`like\` tool \`${like.name}\` (it isn't on FUSHI's PATH, or isn't checked yet): a session-written tool runs only a program FUSHI tracks`;
  if (sourceDirProblem(dirname(o.programPath), o.limits) !== undefined)
    return `a session-written tool runs only a program that isn't in a folder FUSHI's sessions or tools may write, a temp folder or FUSHI's home, and the program of \`like\` tool \`${like.name}\` is`;
  return undefined;
}

/** The argument specs a check reads: a loaded tool's, or a tools.yaml entry's as the source says them. */
type ArgSpecs = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/** Whether an option (its dashes and name) may pick an identity; `extra`: its model's identity option names. */
function identityOption(dashes: string, name: string, extra: readonly string[]): boolean {
  const n = name.toLowerCase();
  if (dashes === "-") return IDENTITY_LETTERS.has(n[0] as string);
  const parts = n.split(/[-_.]/);
  return (
    IDENTITY_IN_NAME.some((w) => n.includes(w)) ||
    parts.some((x) => IDENTITY_PARTS.has(x)) ||
    [...IDENTITY_ALL, ...extra.map((x) => x.toLowerCase())].some((x) => x.startsWith(n))
  );
}

/** Whether a free-text argument may fill option `name`: never one named like a path, or a one-letter one. */
function pathyOption(name: string): boolean {
  const n = name.toLowerCase();
  if (n.length === 1) return true;
  return PATH_IN_NAME.some((w) => n.includes(w)) || n.split(/[-_.]/).some((x) => PATH_PARTS.has(x));
}

/** What a command item is held to: the items, and identity option names, of the tool it is modelled on. */
interface Model {
  /** Its command items (after the program), exactly as written: an identity item may only be one of these. */
  items: ReadonlySet<string>;
  /** Its identity flags' option names (`as` for `--as=bot`). */
  identity: readonly string[];
  /** It, in a reason: "its `like` tool has", "the tool already had". */
  has: string;
}

/** Whether `spec` can hold only letters, digits, `_` and `-`, never a slash, `.` or `..` (an enum, int, …). */
function pathFree(spec: Readonly<Record<string, unknown>> | undefined): boolean {
  const type = spec?.type;
  if (type === "enum" || type === "int" || type === "commit") return true;
  if (type !== "pattern" || typeof spec?.regex !== "string" || !separatorFree(spec.regex)) return false;
  try {
    const re = new RegExp(`^(?:${spec.regex})$`, "u");
    return !re.test(".") && !re.test("..");
  } catch {
    return false;
  }
}

/**
 * Why one command item (after the program) isn't one a session may write, or undefined: `at` names it in
 * the reason; `identity` holds option names the tool's model uses for identity (beyond `IDENTITY_NAMES`).
 */
function itemProblem(element: string, args: ArgSpecs, at: string, model: Model): string | undefined {
  let parts: Part[];
  try {
    parts = parseElement(element);
  } catch {
    return `${at}: it doesn't parse`;
  }
  if (parts.some((p) => p.kind === "source"))
    return `${at}: runs a script from a skills source, which a session-written tool never does`;
  let rest = parts;
  while (rest[0]?.kind === "if") rest = rest.slice(1);
  const placeholders = rest.filter((p) => p.kind === "arg");
  const free = `${at}: a placeholder goes alone only for an enum, an int or a commit; free text goes after a literal option ending in =, such as --doc={doc}`;
  // An option that may pick an identity: only an item its model has, exactly as written (`--as=bot`).
  const option = (text: string) => {
    const m = OPTION.exec(text);
    if (m && identityOption(m[1] as string, m[2] as string, model.identity) && !model.items.has(element))
      return `${at}: \`${(m[1] as string) + (m[2] as string)}\` could be an abbreviated identity option or pick an identity (as, user, account, token, auth, …): only an identity item ${model.has}, exactly as written, is allowed`;
    return undefined;
  };
  if (placeholders.length === 0) {
    const text = rest.map((p) => (p.kind === "lit" ? p.text : "")).join("");
    if (!PRINTABLE_ASCII.test(text) || text.length > LITERAL_MAX)
      return `${at}: a literal is printable ASCII, at most ${LITERAL_MAX} characters`;
    const value = text.startsWith("-") && text.includes("=") ? text.slice(text.indexOf("=") + 1) : undefined;
    if (
      !LITERAL_ALLOW.some((re) => re.test(text)) &&
      (PATH_IN_LITERAL.test(text) || text === "-" || value === "-")
    )
      return `${at}: a literal holds a path or a file reference (/, @, ~, .., file:, or a lone -), which a session-written command never does`;
    return option(text);
  }
  const [first, second] = rest;
  if (rest.length === 1 && first?.kind === "arg") {
    const type = args[first.name]?.type;
    return type === "enum" || type === "int" || type === "commit" ? undefined : free;
  }
  if (
    !(rest.length === 2 && first?.kind === "lit" && OPTION_PREFIX.test(first.text) && second?.kind === "arg")
  )
    return free;
  if (PATH_IN_LITERAL.test(first.text))
    return `${at}: a literal holds a path or a file reference (/, @, ~, .., file:, or a lone -), which a session-written command never does`;
  const picks = option(first.text);
  if (picks) return picks;
  const m = OPTION.exec(first.text) as RegExpExecArray;
  if (pathyOption(m[2] as string) && !pathFree(args[second.name]))
    return `${at}: an option named like a path or a config, or a one-letter option, takes only an enum, an int, a commit or a pattern of letters, digits, _ and - (never a / or ..)`;
  return undefined;
}

/** One argument's own rules: enum values plain words; free text declares `noFileRef`. */
function argProblem(name: string, spec: Readonly<Record<string, unknown>>, who: string): string | undefined {
  if (
    spec.type === "enum" &&
    !(spec.values as unknown[]).every((v) => typeof v === "string" && PLAIN_WORD.test(v))
  )
    return `${who}'s argument \`${name}\`: enum values are plain words (letters, digits, _ . : + -, not starting with - or @)`;
  if ((spec.type === "string" || spec.type === "pattern") && spec.noFileRef !== true)
    return `${who}'s argument \`${name}\` takes free text: declare noFileRef: true (its value then can't start with @ or be -, which many CLIs read as a file or standard input)`;
  if (spec.knownLink === true)
    return `${who}'s argument \`${name}\`: knownLink is the pack author's, never a session's (a link it vouches for stays clickable in replies)`;
  return undefined;
}

/** An identity flag as a command holds it, guards looked through: `--as=bot`, or `--as bot` over two items. */
interface IdentityItem {
  index: number;
  text: string;
  guarded: boolean;
  placeholder: boolean;
}

function identityItems(command: readonly string[]): IdentityItem[] {
  const out: IdentityItem[] = [];
  const guard = /^(?:\{if:[^}]*\})+/;
  for (let i = 1; i < command.length; i++) {
    const raw = command[i] as string;
    const bare = raw.replace(guard, "");
    if (!IDENTITY_FLAG.test(bare)) continue;
    const pair = !bare.includes("=");
    const next = pair ? (command[i + 1] ?? "") : "";
    const text = pair ? `${bare} ${next.replace(guard, "")}`.trim() : bare;
    out.push({ index: i, text, guarded: bare !== raw || guard.test(next), placeholder: text.includes("{") });
  }
  return out;
}

/** The identity flags a command acts as (identity flags looked through guards): the model a new one is held to. */
export function identitiesOf(command: readonly string[]): string[] {
  return identityItems(command).map((x) => x.text);
}

/**
 * Why a command's identity isn't its model's (`base`, the `like` tool's or the tool's own before a change),
 * or undefined: an identity flag behind a guard drops for some calls and the tool then runs as its program's
 * default; a placeholder lets the session pick it; one its model doesn't use, or none where it has one.
 * `only`: the items the guard and placeholder rules read (a change's new ones); all when undefined.
 */
function identityProblem(
  command: readonly string[],
  base: readonly string[],
  who: string,
  words: { was: string; not: string; rule: string },
  only?: ReadonlySet<number>,
): string | undefined {
  const items = identityItems(command);
  for (const x of items) {
    if (only && !only.has(x.index) && !only.has(x.index + 1)) continue;
    if (x.guarded)
      return `${who} picks its identity (${x.text}) behind an {if:…} guard: where the guard doesn't hold, the item drops and the tool runs as its program's default identity; an identity flag is an unguarded literal`;
    if (x.placeholder)
      return `${who}'s identity flag holds a placeholder: a session-written identity is literal`;
  }
  const mine = items.map((x) => x.text);
  if (base.length > 0 && mine.length === 0)
    return `${who} has no identity flag, while ${words.was} ${base.join(" ")}: ${words.rule}`;
  if (mine.some((x) => !base.includes(x)))
    return `${who} acts as ${mine.join(" ")}, which ${words.not}: ${words.rule}`;
  return undefined;
}

/**
 * Why a session-written command and its arguments aren't allowed, or undefined (rules 2 and 3): each item
 * (`itemProblem`), each argument (`argProblem`), all `maxLen` within one card. `who` names the tool in the
 * reason; `echo` shows an item's text (the session's own, for a new tool only).
 */
export function commandProblem(t: ToolSpec, who: string, echo: boolean, model: Model): string | undefined {
  const args = t.args as unknown as ArgSpecs;
  for (const [i, element] of t.command.entries()) {
    if (i === 0) continue;
    const at = `${who}'s command item ${i + 1}${echo ? ` (\`${element.replace(/`/g, "'")}\`)` : ""}`;
    const why = itemProblem(element, args, at, model);
    if (why) return why;
  }
  let total = 0;
  for (const [name, spec] of Object.entries(t.args)) {
    const why = argProblem(name, spec as unknown as Readonly<Record<string, unknown>>, who);
    if (why) return why;
    if (spec.type === "string" || spec.type === "pattern") total += spec.maxLen;
    if (spec.type === "expression") total += spec.maxLength;
  }
  if (total > ADDED_ARGS_MAX_TOTAL)
    return `${who}'s arguments' maxLen add up to ${total}: at most ${ADDED_ARGS_MAX_TOTAL}, so each call's card can show them whole`;
  return undefined;
}

/**
 * Every rule a session's own draft of a new tool breaks that its `like` tool as the source says it doesn't
 * decide (owner decision 2026-12-14), as a list: each argv item (`itemProblem`, named `argv[i]` with its
 * text, the session's own), each argument (`argProblem`), all `maxLen`, the time limit and cap, the name
 * (`taken`: the pack another tool of that name is in; `others`, the tools it is held apart from) and the
 * descriptions. Checked on the draft before the source is read (./draft.ts), so the session hears every one
 * at once. The `like` tool is known here only as loaded now (`like`, its command, when it is loaded): an item
 * with a placeholder is held to its items, and a literal one waits for the plan, which holds every item to
 * the `like` tool as the source says it (`addedToolProblem`), as it does the program and the identity.
 */
export function draftToolProblems(
  t: ToolSpec,
  others: readonly string[],
  o: { taken?: string; like?: readonly string[] } = {},
): string[] {
  const out: string[] = [];
  const args = t.args as unknown as ArgSpecs;
  const like = o.like ?? [];
  const model: Model = {
    // A literal, guarded or not, waits for the plan (an identity flag behind a guard gets its own reason there).
    items: new Set([
      ...like.slice(1),
      ...t.command.slice(1).filter((x) => !x.replace(/^(?:\{if:[^}]*\})+/, "").includes("{")),
    ]),
    identity: identityNames(like),
    has: "its `like` tool has",
  };
  for (const [i, element] of t.command.entries()) {
    if (i === 0) continue;
    const why = itemProblem(element, args, `argv[${i - 1}] (\`${element.replace(/`/g, "'")}\`)`, model);
    if (why) out.push(why);
  }
  let total = 0;
  for (const [name, spec] of Object.entries(t.args)) {
    const why = argProblem(name, spec as unknown as Readonly<Record<string, unknown>>, "the new tool");
    if (why) out.push(why);
    if (spec.type === "string" || spec.type === "pattern") total += spec.maxLen;
    if (spec.type === "expression") total += spec.maxLength;
  }
  if (total > ADDED_ARGS_MAX_TOTAL)
    out.push(
      `the new tool's arguments' maxLen add up to ${total}: at most ${ADDED_ARGS_MAX_TOTAL}, so each call's card can show them whole`,
    );
  if (t.timeoutMs > ADDED_TIMEOUT_MAX_MS)
    out.push(`timeoutMs: at most ${ADDED_TIMEOUT_MAX_MS} for a session-written tool`);
  if (t.cap.bytes > ADDED_CAP_BYTES_MAX)
    out.push(`cap.bytes: at most ${ADDED_CAP_BYTES_MAX} for a session-written tool`);
  const rest = others.filter((n) => n !== t.name);
  if (o.taken !== undefined) out.push(`the name ${t.name} is taken: pack ${o.taken} has a tool of that name`);
  else {
    const name = nameProblem(t.name, rest);
    if (name) out.push(name);
  }
  const d = descriptionsProblem(t.description, args, "the new tool", rest);
  if (d) out.push(d);
  return out;
}

/** The edit distance between two names (Levenshtein). */
export function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(
        (prev[j] as number) + 1,
        (cur[j - 1] as number) + 1,
        (prev[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    prev = cur;
  }
  return prev[b.length] as number;
}

/** Why a session-written tool's name could be taken for another tool's, or undefined. */
function nameProblem(name: string, others: readonly string[]): string | undefined {
  if (/fushi|mcp/.test(name)) return `the name ${name} holds fushi or mcp, which name FUSHI's own tools`;
  const own = FUSHI_NAMES.find((f) => name.includes(f));
  if (own !== undefined) return `the name ${name} holds FUSHI's own tool name ${own}`;
  const bare = (n: string) => n.replace(/_/g, "");
  const near = [...others, ...FUSHI_NAMES].find((n) => n !== name && distance(bare(name), bare(n)) <= 2);
  if (near !== undefined)
    return `the name ${name} is too close to tool ${near}: pick a name that can't be taken for another tool`;
  return undefined;
}

/**
 * Whether `text` names tool `n`: as a word for a name with `_` (`doc_read`); a one-word name (`reply`, also
 * an everyday word) only as code or as what to call, use, run or try.
 */
function names(text: string, n: string): boolean {
  const e = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return n.includes("_")
    ? new RegExp(`(?:^|[^A-Za-z0-9_])${e}(?:$|[^A-Za-z0-9_])`).test(text)
    : new RegExp(
        `\`${e}\`|\\b${e}\\(|\\b(?:call|use|run|invoke|try|then|before|after|instead of)\\s+${e}\\b`,
        "i",
      ).test(text);
}

/**
 * Why one description (`what`, e.g. "the new tool's description") could steer sessions toward or away from
 * other tools, or pass for FUSHI's own lines: it names one, holds `mcp__`, or a bracketed tag.
 */
function textProblem(d: string, what: string, others: readonly string[]): string | undefined {
  if (d.length > ADDED_DESCRIPTION_MAX) return `${what} is at most ${ADDED_DESCRIPTION_MAX} characters`;
  const named = [...others, ...FUSHI_NAMES].find((n) => names(d, n));
  if (named !== undefined)
    return `${what} names another tool (${named}): a session-written description says only what it does`;
  if (d.includes("mcp__")) return `${what} holds mcp__: it names no other tool`;
  if (/\[[A-Za-z][A-Za-z0-9 ._-]{0,30}\]/.test(d))
    return `${what} holds a bracketed tag ([…]), which could pass for FUSHI's own lines`;
  return undefined;
}

/** The descriptions of a tool and its arguments: each checked (`textProblem`), all within one budget. */
function descriptionsProblem(
  description: string,
  args: ArgSpecs,
  who: string,
  others: readonly string[],
): string | undefined {
  const argDescriptions = Object.entries(args).flatMap(([k, a]) =>
    typeof a.description === "string" ? [[k, a.description] as const] : [],
  );
  const total = description.length + argDescriptions.reduce((n, [, d]) => n + d.length, 0);
  if (total > ADDED_DESCRIPTIONS_TOTAL)
    return `${who}'s descriptions add up to ${total} characters: at most ${ADDED_DESCRIPTIONS_TOTAL}, the tool's and its arguments' together`;
  const own = textProblem(description, `${who}'s description`, others);
  if (own) return own;
  for (const [k, d] of argDescriptions) {
    const why = textProblem(d, `${who}'s argument \`${k}\`'s description`, others);
    if (why) return why;
  }
  return undefined;
}

const empty = (v: unknown) => v === undefined || v === false || (Array.isArray(v) && v.length === 0);

/** The option names (no dashes) a command's identity flags use: `--as=bot` → `as`. */
function identityNames(command: readonly string[]): string[] {
  return identityItems(command).flatMap((x) => {
    const m = OPTION.exec(x.text);
    return m ? [m[2] as string] : [];
  });
}

/**
 * Why a session-written tool, as loaded, isn't allowed, or undefined: its `like` tool first, then fushid's
 * own fields, its program and reach against `like`'s, its identity, its command and arguments, its name
 * (against `others`, every other loaded tool's) and its descriptions.
 */
export function addedToolProblem(o: {
  tool: ToolSpec;
  like: ToolSpec;
  scripts: readonly ScriptRef[];
  others: readonly string[];
  programPath: string | undefined;
  limits: SourceLimits;
}): string | undefined {
  const { tool: t, like } = o;
  const l = likeProblem(like, o);
  if (l) return l;
  if (t.profiles.length !== 1 || t.profiles[0] !== "owner")
    return "a session-written tool is for owner sessions only";
  if (!t.risky) return "a session-written tool asks the owner before each call (risky)";
  if (t.dataClass !== "user-level")
    return "a session-written tool's results are user-level data, which mark the conversation: only the owner's own edit makes it clean";
  if (t.replay !== "fixture")
    return "a session-written tool has replay: fixture (evals record none of its calls)";
  if (t.passthrough || t.role || t.retry || t.idempotent !== undefined || t.check || t.window || t.fresh)
    return "a session-written tool is never passthrough, role, retry, idempotent, check, window or fresh";
  if (t.command[0] !== like.command[0])
    return `a session-written tool runs \`like\` tool \`${like.name}\`'s program`;
  for (const f of COPY_FIELDS) {
    const mine = (t as Record<string, unknown>)[f];
    if (!empty(mine) && !isDeepStrictEqual(mine, (like as Record<string, unknown>)[f]))
      return `a session-written tool reaches only what \`copy\` takes from \`like\` tool \`${like.name}\` (${f})`;
  }
  if (t.timeoutMs > ADDED_TIMEOUT_MAX_MS)
    return `a session-written tool's timeoutMs at most ${ADDED_TIMEOUT_MAX_MS}`;
  if (t.cap.bytes > ADDED_CAP_BYTES_MAX)
    return `a session-written tool's cap.bytes at most ${ADDED_CAP_BYTES_MAX}`;
  const id = identityProblem(t.command, identitiesOf(like.command), "the new tool", {
    was: `\`like\` tool \`${like.name}\` acts as`,
    not: `\`like\` tool \`${like.name}\` doesn't`,
    rule: "a session-written tool acts only as its like tool does",
  });
  if (id) return id;
  const c = commandProblem(t, "the new tool", true, {
    items: new Set(like.command.slice(1)),
    identity: identityNames(like.command),
    has: "its `like` tool has",
  });
  if (c) return c;
  const others = o.others.filter((n) => n !== t.name);
  return (
    nameProblem(t.name, others) ??
    descriptionsProblem(t.description, t.args as unknown as ArgSpecs, "the new tool", others)
  );
}

/** A tool's entry as a tools.yaml says it (aliases resolved), before and after a change. */
export interface ToolEntries {
  name: string;
  before: Readonly<Record<string, unknown>> | undefined;
  after: Readonly<Record<string, unknown>> | undefined;
  /**
   * A tool a session wrote (fushid's comment above its entry, ./change.ts `SESSION_WRITTEN_NOTE`): its
   * changed literals are held to the whole literal rule, never only their changed words.
   */
  bySession?: boolean;
}

/** An item's leading guards (`{if:…}`), as written. */
const LEAD_GUARDS = /^(?:\{if:[^{}]*\})*/;

/**
 * Each new command item that rewrites an old one, by its index: in each stretch the edit script from `was`
 * to `now` changes, an added item takes the first removed item with the same leading guards and the same
 * option before its `=` (or, positional, none), in order. An added item with none is a new item.
 */
function rewrites(was: readonly string[], now: readonly string[]): Map<number, string> {
  const key = (x: string) => {
    const lead = LEAD_GUARDS.exec(x)?.[0] ?? "";
    const rest = x.slice(lead.length);
    const eq = rest.indexOf("=");
    return `${lead}\0${rest.startsWith("-") ? (eq < 0 ? rest : rest.slice(0, eq + 1)) : ""}`;
  };
  const out = new Map<number, string>();
  let removed: string[] = [];
  let ni = 0;
  for (const o of editScript(was, now)) {
    if (o.op === " ") {
      removed = [];
      ni++;
    } else if (o.op === "-") removed.push(o.text);
    else {
      const j = removed.findIndex((r) => key(r) === key(o.text));
      if (j >= 0) {
        out.set(ni, removed[j] as string);
        removed.splice(j, 1);
      }
      ni++;
    }
  }
  return out;
}

/** An item's placeholders, guards and source paths, as a sorted list: the same when one only moved. */
function marks(parts: readonly Part[]): string[] {
  return parts
    .filter((p) => p.kind !== "lit")
    .map((p) => JSON.stringify(p))
    .sort();
}

/**
 * Why a session's rewrite of an owner's command item isn't allowed, or undefined; `null` when the item isn't
 * a literal rewrite (an option with no `=`), so the whole literal rule applies (owner decision 2026-12-14).
 * `rewrites` pairs it with an old item of the same leading guards and option, so neither changes here. The
 * owner approved the item's text, so only the words the change removes or inserts (whole words, by
 * whitespace: a change inside a link is a change of the link) are held to the literal rules: printable
 * ASCII, no `/`, `@`, `~`, `..` or `file:`, at most `LITERAL_MAX` characters inserted. Its placeholders and
 * guards stay as they were (one may only move within the item), an option's value isn't a lone `-`, and a
 * positional item doesn't come to start with a placeholder where it started with text.
 */
function rewriteProblem(was: string, now: string, at: string): string | undefined | null {
  let pw: Part[];
  let pn: Part[];
  try {
    pw = parseElement(was);
    pn = parseElement(now);
  } catch {
    return `${at}: it doesn't parse`;
  }
  const kept = `${at}: its placeholders and guards stay as they were (one may only move within the item)`;
  if (!isDeepStrictEqual(marks(pw), marks(pn))) return kept;
  const lead = (LEAD_GUARDS.exec(was)?.[0] ?? "").length;
  const rest = was.slice(lead);
  if (rest.startsWith("-")) {
    const eq = rest.indexOf("=");
    // A flag, or a value that is a lone `-` (standard input): the whole rule.
    if (eq < 0 || now.slice(lead + eq + 1) === "-") return null;
  } else {
    const first = (ps: Part[]) => ps.find((p) => p.kind !== "if");
    const a = first(pw);
    const b = first(pn);
    if (a?.kind !== b?.kind || (a?.kind !== "lit" && !isDeepStrictEqual(a, b))) return kept;
  }
  // The words changed: whole words, so a change inside one (a link's host) answers for the whole word.
  const tw = was.match(/\s+|\S+/g) ?? [];
  const tn = now.match(/\s+|\S+/g) ?? [];
  let pre = 0;
  while (pre < tw.length && pre < tn.length && tw[pre] === tn[pre]) pre++;
  let suf = 0;
  while (
    suf < tw.length - pre &&
    suf < tn.length - pre &&
    tw[tw.length - 1 - suf] === tn[tn.length - 1 - suf]
  )
    suf++;
  const removed = tw.slice(pre, tw.length - suf);
  const inserted = tn.slice(pre, tn.length - suf);
  const words = [...removed, ...inserted];
  if (words.some((w) => !PRINTABLE_ASCII.test(w)))
    return `${at}: the words it changes are printable ASCII only`;
  if (words.some((w) => PATH_IN_LITERAL.test(w)))
    return `${at}: the words it changes hold a path or a file reference (/, @, ~, .. or file:), or are part of a word that does (a link): that edit is the owner's own`;
  if (inserted.join("").length > LITERAL_MAX) return `${at}: it inserts more than ${LITERAL_MAX} characters`;
  return undefined;
}

/** Whether command item `element` names argument `name` (a placeholder or a guard). */
function usesArg(element: string, name: string): boolean {
  return element.includes(`{${name}}`) || element.includes(`{${name}:`) || element.includes(`{if:${name}=`);
}

/**
 * Why a session's `change` of an existing tool isn't allowed, or undefined: by what it introduces or alters
 * only, so the owner's own items stand as they are. It keeps the program (`command[0]`) and the identity
 * (no identity flag the tool didn't use, none dropped, none new behind a guard or a placeholder). Each new
 * or changed command item, and each item naming a new argument or one whose type, pattern or values changed,
 * passes `itemProblem`; such an argument passes `argProblem`, and one that had `noFileRef` keeps it. A
 * changed description, the tool's or an argument's, is checked as a new one.
 */
export function changedToolProblem(e: ToolEntries, others: readonly string[]): string | undefined {
  const { before, after } = e;
  if (!before || !after) return undefined;
  const who = `tool \`${e.name}\``;
  const bc = Array.isArray(before.command) ? (before.command as string[]) : [];
  const ac = Array.isArray(after.command) ? (after.command as string[]) : [];
  if (bc[0] !== ac[0])
    return `a session's change keeps ${who}'s program (command[0]): a new program is the owner's own edit`;
  const had = new Set(bc.slice(1));
  const fresh = new Set(ac.flatMap((x, i) => (i > 0 && !had.has(x) ? [i] : [])));
  const bargs = (before.args ?? {}) as ArgSpecs;
  const aargs = (after.args ?? {}) as ArgSpecs;
  const changed = Object.keys(aargs).filter((n) => {
    const a = aargs[n] as Readonly<Record<string, unknown>>;
    const b = bargs[n];
    if (!b || a.type !== b.type || a.regex !== b.regex) return true;
    const more = Array.isArray(a.values)
      ? a.values.filter((v) => !(Array.isArray(b.values) && b.values.includes(v)))
      : [];
    return more.length > 0;
  });
  for (const n of Object.keys(aargs))
    if (bargs[n]?.noFileRef === true && aargs[n]?.noFileRef !== true)
      return `${who}'s argument \`${n}\` takes free text: declare noFileRef: true (a session's change never drops it)`;
  // Safeguards §2.5 (owner decision 2026-12-14): what a tool vouches for as a link is the pack author's.
  for (const n of Object.keys(aargs))
    if (aargs[n]?.knownLink === true && bargs[n]?.knownLink !== true)
      return `${who}'s argument \`${n}\`: knownLink is the pack author's, never a session's change (a link it vouches for stays clickable in replies)`;
  if (after.outputLinks !== undefined && !isDeepStrictEqual(after.outputLinks, before.outputLinks))
    return `${who}'s outputLinks is the pack author's, never a session's change (a link it names stays clickable in replies)`;
  const id = identityProblem(
    ac,
    identitiesOf(bc),
    who,
    { was: "it acted as", not: "it didn't", rule: "a session's change keeps a tool's identity" },
    fresh,
  );
  if (id) return id;
  // A rewrite of an owner's item is held to the literal rules for the words it changes only (owner decision
  // 2026-12-14); a new item, an item naming a changed argument and a session-written tool's, whole.
  const rewritten = e.bySession === true ? new Map<number, string>() : rewrites(bc, ac);
  for (const [i, element] of ac.entries()) {
    if (i === 0 || !(fresh.has(i) || changed.some((n) => usesArg(element, n)))) continue;
    const at = `${who}'s command item ${i + 1}`;
    const was = changed.some((n) => usesArg(element, n)) ? undefined : rewritten.get(i);
    const loose = was === undefined ? null : rewriteProblem(was, element, at);
    const why =
      loose !== null
        ? loose
        : itemProblem(element, aargs, at, {
            items: had,
            identity: identityNames(bc),
            has: "the tool already had",
          });
    if (why) return why;
  }
  for (const n of changed) {
    const why = argProblem(n, aargs[n] as Readonly<Record<string, unknown>>, who);
    if (why) return why;
  }
  const rest = others.filter((n) => n !== e.name);
  if (typeof after.description === "string" && after.description !== before.description) {
    const why = textProblem(after.description, `${who}'s description`, rest);
    if (why) return why;
  }
  for (const [n, a] of Object.entries(aargs)) {
    const d = a.description;
    if (typeof d !== "string" || d === bargs[n]?.description) continue;
    const why = textProblem(d, `${who}'s argument \`${n}\`'s description`, rest);
    if (why) return why;
  }
  return undefined;
}
