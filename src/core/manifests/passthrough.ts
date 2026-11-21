// Passthrough tools (owner decision 2026-11-20, safeguards §3): a pack lets owner sessions run a credentialed
// CLI's read subcommands through the manifest runner, so the session never needs the CLI's hosts in its own
// sandbox. The tool's one argument is the argv after the tool's fixed `command`: an array of strings, never
// a shell string. The runner checks it here before anything runs, and refuses with a reason the session
// reads:
//
//   1. global options before the subcommand: only the declared ones (`globalFlags.value` take a value,
//      `globalFlags.bare` don't), each written out in full; any other option there is refused. A value
//      option may be limited to some values (`{flag, values, default}`): it is then checked anywhere in
//      the call, may be given once, and its `default` is added when the call doesn't give it;
//   2. the subcommand path (the words after the global options) must start with an `allow` entry; a
//      trailing `*` in an entry means any subcommand below it. Words after a matched path pass on as its
//      positionals: the CLI, not the runner, decides whether such a word is a positional or a subcommand, so
//      an entry may name only a command whose every word below is a read (a leaf, or `*` over reads only);
//   3. `denyFlags` are refused anywhere: `--x`, `--x=v`, an abbreviation of `--x` (`--ou` for `--output`,
//      as getopt_long and argparse accept), `-x`, a short cluster holding it (`-vx`, `-xvalue`), and the
//      single-dash long forms Go's flag package reads (`-output`, `-output=v`). A limited option written
//      any other way than `--x` or `--x=v` is refused the same way. An `allowFlags` entry is a real option
//      of the paths it names that is a prefix of a denied one (`--filter` beside `--filter-tags-file`): on
//      those paths `--filter` and `--filter=v` are matched exactly, since a parser that expands
//      abbreviations takes an exact match first;
//   4. values: the argument after a long value option written out in full (a global one, or one in
//      `valueFlags`) is its value, not an option. One starting with a single `-` (`--start -7d`) is joined to
//      it (`--start=-7d`) in the argv that runs: every parser reads that as the value, and one that knows
//      `--start` as a bare option refuses it;
//   5. fixed rules: `--` is refused (what follows it is read differently by each CLI), and so is a lone
//      `-`; no argument names `command[0]` again; no option points the CLI at another config (`-c`,
//      `--config`, `--config-file`, `-kubeconfig`, an abbreviation of `--config`) unless it is a declared
//      global option; at most `maxArgs` arguments of at most `maxArgLen` characters each, with no control
//      characters.
//
// When the parse is unclear, the call is refused: a value starting with `--`, a value starting with `-` for
// a short global option, a global short option with its value attached, an unknown option before the
// subcommand. Pure.
import { z } from "zod";

const SHORT = /^-[A-Za-z0-9]$/;
const LONG = /^--[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const WORD = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const NUMBER = /^-\d+(?:\.\d+)?$/;

const Flag = z
  .string()
  .refine((f) => SHORT.test(f) || LONG.test(f), "an option written out, like -v or --region");
const LongFlag = z.string().refine((f) => LONG.test(f), "a long option written out, like --region");

const unique = (l: readonly string[]) => new Set(l).size === l.length;

const flagList = (max: number) => z.array(Flag).max(max).refine(unique, "options must be unique").default([]);

const Path = z.array(z.string().min(1).max(64)).min(1).max(8);

/** A global value option limited to some values, e.g. `{flag: --site, values: [a, b], default: a}`. */
const LimitedFlag = z
  .object({
    flag: LongFlag,
    values: z
      .array(z.string().regex(WORD, "a value like eu or region-a"))
      .min(1)
      .max(32)
      .refine(unique, "values must be unique"),
    /** Added before the subcommand (`--flag value`) when the call doesn't give the option. */
    default: z.string().optional(),
  })
  .strict()
  .refine((l) => l.default === undefined || l.values.includes(l.default), {
    message: "the default must be one of the values",
    path: ["default"],
  });
export type LimitedFlag = z.infer<typeof LimitedFlag>;

export const PassthroughSpec = z
  .object({
    /** Options the CLI takes before the subcommand; a `value` one may be limited to some values. */
    globalFlags: z
      .object({
        value: z
          .array(z.union([Flag, LimitedFlag]))
          .max(32)
          .default([]),
        bare: flagList(32),
      })
      .strict()
      .prefault({}),
    /** Subcommand paths, e.g. `[logs, search]`, `[tickets, "*"]`. */
    allow: z.array(Path).min(1).max(64),
    /** Options refused anywhere: ones that write a file, print credentials, or change what is called. */
    denyFlags: flagList(64),
    /**
     * Real options of the named `allow` paths (per their `--help`) that are prefixes of a denied or limited
     * option: on those paths they are matched exactly, not as its abbreviation.
     */
    allowFlags: z
      .array(z.object({ flag: LongFlag, paths: z.array(Path).min(1).max(64) }).strict())
      .max(64)
      .default([]),
    /** Long options of the subcommands that take a value: the argument after one is its value. */
    valueFlags: z.array(LongFlag).max(64).refine(unique, "options must be unique").default([]),
    maxArgs: z.int().min(1).max(64).default(32),
    maxArgLen: z.int().min(1).max(4096).default(1024),
  })
  .strict()
  .superRefine((p, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    p.allow.forEach((entry, i) => {
      entry.forEach((w, j) => {
        if (w === "*") {
          if (j !== entry.length - 1) issue("`*` may only end a path", ["allow", i, j]);
          if (j === 0) issue("a path names at least one subcommand before `*`", ["allow", i, j]);
        } else if (!WORD.test(w)) issue(`"${w}" is not a subcommand word`, ["allow", i, j]);
      });
    });
    const keys = p.allow.map((e) => e.join(" "));
    if (new Set(keys).size !== keys.length) issue("allow lists a path twice", ["allow"]);
    const g = globalsOf(p);
    if (!unique(g.value)) issue("options must be unique", ["globalFlags", "value"]);
    const value = new Set(g.value);
    const bare = new Set(p.globalFlags.bare);
    const denied = new Set(p.denyFlags);
    p.globalFlags.bare.forEach((f, i) => {
      if (value.has(f)) issue(`${f} is listed as taking a value and as bare`, ["globalFlags", "bare", i]);
    });
    p.denyFlags.forEach((f, i) => {
      if (value.has(f) || bare.has(f)) issue(`${f} is both a global option and denied`, ["denyFlags", i]);
    });
    p.valueFlags.forEach((f, i) => {
      if (denied.has(f)) issue(`${f} is both a value option and denied`, ["valueFlags", i]);
      if (value.has(f) || bare.has(f)) issue(`${f} is a global option already`, ["valueFlags", i]);
    });
    const guarded = [...p.denyFlags.filter((f) => f.startsWith("--")), ...g.limited.keys()];
    const seen = new Set<string>();
    p.allowFlags.forEach((a, i) => {
      if (seen.has(a.flag)) issue(`allowFlags lists ${a.flag} twice`, ["allowFlags", i, "flag"]);
      seen.add(a.flag);
      if (denied.has(a.flag) || g.limited.has(a.flag))
        issue(`${a.flag} is both allowed and denied or limited`, ["allowFlags", i, "flag"]);
      else if (!guarded.some((d) => d.startsWith(a.flag)))
        issue(`${a.flag} abbreviates no denied or limited option: it needs no entry`, [
          "allowFlags",
          i,
          "flag",
        ]);
      a.paths.forEach((path, j) => {
        // A `*` entry can gain a subcommand without the option, where it would read as an abbreviation.
        if (path.at(-1) === "*" || !keys.includes(path.join(" ")))
          issue(`[${path.join(", ")}] isn't an allow path (without \`*\`)`, ["allowFlags", i, "paths", j]);
      });
    });
  });
export type PassthroughSpec = z.infer<typeof PassthroughSpec>;

export type PassthroughCheck = { ok: true; argv: string[]; path: string[] } | { ok: false; reason: string };

const refuse = (reason: string): PassthroughCheck => ({ ok: false, reason });

/** Whether `text` holds a C0 control, DEL, or a Unicode line or paragraph separator. */
export function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

/** The global value options' names (limited ones included), and the limited ones by name. */
export function globalsOf(spec: Pick<PassthroughSpec, "globalFlags">): {
  value: string[];
  limited: Map<string, LimitedFlag>;
} {
  const limited = new Map<string, LimitedFlag>();
  const value = spec.globalFlags.value.map((f) => {
    if (typeof f === "string") return f;
    limited.set(f.flag, f);
    return f.flag;
  });
  return { value, limited };
}

/** An option name (no dashes) that points a CLI at another config file or folder, or abbreviates `config`. */
function configOverride(name: string): boolean {
  const n = name.toLowerCase();
  return n.includes("config") || "config".startsWith(n) || n === "rc" || n === "rcfile";
}

/** What the option check reads. Names are without their dashes. */
interface Rules {
  globals: ReadonlySet<string>;
  denyLong: readonly string[];
  denyShort: ReadonlySet<string>;
  /** Limited options: refused when written any other way than `--name` or `--name=v`. */
  limitedLong: readonly string[];
  /** The `allowFlags` options of the call's path. */
  exact: ReadonlySet<string>;
}

/** Validates a passthrough call's argv (the part after the tool's fixed command): the argv to run, or why not. */
export function checkPassthrough(spec: PassthroughSpec, program: string, raw: unknown): PassthroughCheck {
  if (!Array.isArray(raw)) return refuse("argv must be an array of strings, one argument each (no shell)");
  if (raw.length > spec.maxArgs) return refuse(`at most ${spec.maxArgs} arguments`);
  const argv: string[] = [];
  for (const [i, a] of raw.entries()) {
    if (typeof a !== "string") return refuse(`argument ${i + 1} must be a string`);
    if (a === "") return refuse(`argument ${i + 1} is empty`);
    if (a.length > spec.maxArgLen)
      return refuse(`argument ${i + 1} is longer than ${spec.maxArgLen} characters`);
    if (hasControlChar(a)) return refuse(`argument ${i + 1} holds a control character or a line break`);
    argv.push(a);
  }
  const base = program.split("/").pop() ?? program;
  const g = globalsOf(spec);
  const globals = new Set([...g.value, ...spec.globalFlags.bare]);
  const takesValue = new Set([...g.value, ...spec.valueFlags]);
  const rules: Rules = {
    globals,
    denyLong: spec.denyFlags.filter((f) => f.startsWith("--")).map((f) => f.slice(2)),
    denyShort: new Set(spec.denyFlags.filter((f) => !f.startsWith("--")).map((f) => f.slice(1))),
    limitedLong: [...g.limited.keys()].map((f) => f.slice(2)),
    exact: new Set(),
  };

  // Fixed rules first: anywhere in the call, values included.
  for (const a of argv) {
    if (a === "--") return refuse("`--` is refused: CLIs differ in how they read what follows it");
    if (a === "-") return refuse("a lone `-` (standard input) is refused");
    if (
      a === base ||
      a.endsWith(`/${base}`) ||
      a.endsWith(`=${base}`) ||
      (program.includes("/") && a.includes(program))
    )
      return refuse(`an argument names the program (${base}) again: pass only its arguments`);
  }

  const out: string[] = [];
  /** The limited options the call gives, to refuse a repeat and to add the others' defaults. */
  const given = new Set<string>();
  const limitProblem = (name: string, v: string): string | undefined => {
    const l = g.limited.get(name);
    if (!l) return undefined;
    if (given.has(name)) return `${name} is given twice: pass it once`;
    given.add(name);
    return l.values.includes(v) ? undefined : `${name} takes one of ${l.values.join(", ")}, not "${v}"`;
  };

  // 1. Global options before the subcommand.
  let i = 0;
  while (i < argv.length && (argv[i] as string).startsWith("-")) {
    const a = argv[i] as string;
    const why = optionProblem(a, rules);
    if (why) return refuse(why);
    const eq = a.indexOf("=");
    const name = eq >= 0 ? a.slice(0, eq) : a;
    if (spec.globalFlags.bare.includes(name)) {
      if (eq >= 0) return refuse(`${name} takes no value`);
      out.push(a);
      i++;
      continue;
    }
    if (g.value.includes(name)) {
      if (eq >= 0 && !name.startsWith("--")) return refuse(`write ${name} and its value as two arguments`);
      const v =
        eq >= 0
          ? { ok: true as const, value: a.slice(eq + 1), args: [a] }
          : valueAfter(name, argv[i + 1], rules);
      if (!v.ok) return refuse(v.reason);
      const bad = limitProblem(name, v.value);
      if (bad) return refuse(bad);
      out.push(...v.args);
      i += eq >= 0 ? 1 : 2;
      continue;
    }
    return refuse(
      `${name} isn't an option this tool takes before the subcommand${
        globals.size > 0 ? ` (it takes ${[...globals].join(", ")})` : ""
      }`,
    );
  }

  // 2. The subcommand path.
  const words: string[] = [];
  for (let j = i; j < argv.length && !(argv[j] as string).startsWith("-"); j++) words.push(argv[j] as string);
  const startsWith = (entry: readonly string[]) => entry.every((w, k) => words[k] === w);
  const path = spec.allow.find((entry) => {
    const star = entry.at(-1) === "*";
    const prefix = star ? entry.slice(0, -1) : entry;
    if (words.length < prefix.length + (star ? 1 : 0)) return false;
    return startsWith(prefix);
  });
  const allowed = spec.allow.map((e) => e.join(" ")).join("; ");
  if (words.length === 0) return refuse(`name a subcommand first: allowed are ${allowed}`);
  if (!path)
    return refuse(
      `\`${words.slice(0, 3).join(" ")}\` isn't an allowed subcommand (only reads are: ${allowed}); a write isn't offered`,
    );

  // 3. The rest: positionals, and options in every form; a value option's value isn't read as an option.
  rules.exact = new Set(spec.allowFlags.filter((a) => a.paths.some(startsWith)).map((a) => a.flag.slice(2)));
  for (let j = i; j < argv.length; j++) {
    const a = argv[j] as string;
    if (!a.startsWith("-") || NUMBER.test(a)) {
      out.push(a);
      continue;
    }
    const why = optionProblem(a, rules);
    if (why) return refuse(why);
    const eq = a.indexOf("=");
    const name = eq >= 0 ? a.slice(0, eq) : a;
    const next = argv[j + 1];
    // A short value option followed by something dash-led: that is checked as an option, next round.
    const shortThenOption = !name.startsWith("--") && next?.startsWith("-") === true && !NUMBER.test(next);
    if (eq >= 0 || !takesValue.has(name) || shortThenOption || (next === undefined && !g.limited.has(name))) {
      const bad = eq >= 0 ? limitProblem(name, a.slice(eq + 1)) : undefined;
      if (bad) return refuse(bad);
      out.push(a);
      continue;
    }
    const v = valueAfter(name, next, rules);
    if (!v.ok) return refuse(v.reason);
    const bad = limitProblem(name, v.value);
    if (bad) return refuse(bad);
    out.push(...v.args);
    j++;
  }

  // A limited option the call doesn't give: its default, before the subcommand.
  const defaults: string[] = [];
  for (const [flag, l] of g.limited)
    if (!given.has(flag) && l.default !== undefined) defaults.push(flag, l.default);
  return {
    ok: true,
    argv: [...defaults, ...out],
    path: path.at(-1) === "*" ? words.slice(0, path.length) : [...path],
  };
}

/**
 * The separate value after a value option written out in full, as the arguments to run: both unchanged, or
 * joined with `=` when the value of a long option starts with a single `-` (`--start -7d` runs as
 * `--start=-7d`). A short option's value may start with `-` only as a number (`-n -5`).
 */
function valueAfter(
  name: string,
  v: string | undefined,
  rules: Rules,
): { ok: true; value: string; args: string[] } | { ok: false; reason: string } {
  if (v === undefined) return { ok: false, reason: `${name} needs a value` };
  if (v.startsWith("--"))
    return { ok: false, reason: optionProblem(v, rules) ?? `${name} needs a value, not an option (${v})` };
  const long = name.startsWith("--");
  if (!v.startsWith("-") || (!long && NUMBER.test(v))) return { ok: true, value: v, args: [name, v] };
  if (!long)
    return { ok: false, reason: optionProblem(v, rules) ?? `${name}'s value must not start with "-"` };
  return { ok: true, value: v, args: [`${name}=${v}`] };
}

/** Why one argument is a refused option, or undefined (a positional, or an option the rules let pass). */
function optionProblem(a: string, r: Rules): string | undefined {
  if (!a.startsWith("-") || NUMBER.test(a)) return undefined;
  const long = a.startsWith("--");
  const body = a.slice(long ? 2 : 1);
  const name = body.split("=")[0] as string;
  if (name === "") return `\`${a}\` isn't an option`;
  // A long name, also as Go's flag package reads `-name`: the denied option or an abbreviation of one, or
  // a limited option not written `--name`; an `allowFlags` option of this path written `--name` passes.
  if ((long || name.length > 1) && !(long && r.exact.has(name))) {
    const hit = r.denyLong.find((d) => d === name || d.startsWith(name));
    if (hit) return `--${hit} is refused for this tool${hit === name ? "" : ` (\`${a}\` abbreviates it)`}`;
    const lim = r.limitedLong.find((d) => (d === name ? !long : d.startsWith(name)));
    if (lim) return `write --${lim} out in full, as --${lim} <value> or --${lim}=<value> (not \`${a}\`)`;
  }
  const flag = `${long ? "--" : "-"}${name}`;
  if (
    (long || name.length > 1) &&
    configOverride(name) &&
    !r.globals.has(flag) &&
    !r.globals.has(`--${name}`)
  )
    return `${flag} is refused: no option may point the CLI at another config (unless the tool declares it)`;
  if (!long) {
    // A short option or a cluster of them (`-vx`, `-xvalue`): every letter counts.
    for (const c of name)
      if (r.denyShort.has(c)) return `-${c} is refused for this tool${a === `-${c}` ? "" : ` (in \`${a}\`)`}`;
    if (name.includes("c") && !r.globals.has("-c"))
      return `-c is refused: no option may point the CLI at another config${a === "-c" ? "" : ` (in \`${a}\`)`}`;
  }
  return undefined;
}
