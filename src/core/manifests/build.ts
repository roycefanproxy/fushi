// Argument validation and argv building for manifest tools (T8). Pure: nothing here runs a process.
// The runner (run.ts) starts the argv through the shared spawn helper, never a shell.

import { type AliasLookup, aliasSource } from "./aliases.ts";
import type { EnumAliases, EnumArgSpec } from "./args.ts";
import { checkPassthrough } from "./passthrough.ts";
import type { ShapeArgs } from "./reduce.ts";
import {
  type DataClass,
  type ErrorTokensSpec,
  guardHolds,
  type OutputLinksSpec,
  type OutputSpec,
  type Part,
  parseElement,
  type RetrySpec,
  reduceUnlessParts,
  type ToolSpec,
} from "./schema.ts";
import { type Checked, checkValue } from "./values.ts";

/** The registered repos as loaded (ResolvedRepo): `{repo}` renders a repo's read path, its `gitDir`. */
export interface RepoSet {
  repos: readonly { id: string; gitDir?: string | undefined }[];
}

export interface BuildContext {
  repos: RepoSet;
  /** Clock for `{arg:ago}` placeholders. */
  now: Date;
  /**
   * The alias tables of enum arguments that declare `aliases` (skills walkthrough §4c). Without it such an
   * argument takes its values only.
   */
  aliases?: AliasLookup;
}

/** An alias a call gave, replaced by its canonical value before the tool ran. */
export interface Aliased {
  arg: string;
  from: string;
  to: string;
}

export interface BuiltCall {
  ok: true;
  tool: string;
  /** argv[0] is the program. Each element is passed to execFile as-is. */
  argv: string[];
  timeoutMs: number;
  cap: { bytes: number; lines: number };
  dataClass: DataClass;
  /** Environment variable names the tool declares, passed from `fushid`'s environment on top of the basics. */
  env: string[];
  /** Fixed values from its pack's `programs.<program>.env`, set on top of those, under the runner's own. */
  setEnv?: Record<string, string>;
  /** Exit codes that mean success. */
  okExitCodes: number[];
  /** Host patterns the runner's sandbox lets the command reach. */
  hosts: string[];
  /** The tool declares `keychain`: its sandbox reaches the Keychain (./sandbox.ts `baseProfile`). */
  keychain?: boolean;
  /** The tool's declared `credentials`: files its sandbox reads though every other tool's denies them. */
  credentials?: string[];
  /** 1-based inclusive line range to keep from the output, if the tool declares one. */
  lines?: { from: number; to?: number };
  /** Validated arguments, for the audit row. */
  args: Record<string, string | number>;
  /** The aliases the call gave, each replaced by its canonical value (in `args` and the argv). */
  aliased?: Aliased[];
  /** The tool's output shaping (a reducer, field projection), applied before the session sees it. */
  output?: OutputSpec;
  /** What this call's arguments decide about the shaping: the reducer skipped, the series limit. */
  shaping?: ShapeArgs;
  /**
   * A narrow write scope (./sandbox.ts `writeScopeRules`): the command may write only in a per-call temp
   * folder and these declared folders (`~/` not yet resolved). Passthrough tools always have one; a typed
   * tool has one when it declares `writable`.
   */
  writes?: { dirs: string[] };
  /** Retry with backoff on named errors (schema `RetrySpec`); typed read-only tools only. */
  retry?: RetrySpec;
  /** Where a failure is looked at and the tokens looked for, named in its reason (`[matched: …]`). */
  errorTokens?: ErrorTokensSpec;
  /**
   * The `pattern` arguments that declare `knownLink`, whose values went into the argv and look like URLs,
   * each with its regex: one a successful call opened is a link the session knows (./links.ts, safeguards
   * §2.5).
   */
  opened?: Array<{ value: string; regex: string }>;
  /** Where a successful call's output holds a link it made (`ToolSpec.outputLinks`, ./links.ts). */
  outputLinks?: OutputLinksSpec;
}

export interface Refusal {
  ok: false;
  tool: string;
  /** Written for the model: what was wrong and how to fix it. */
  reason: string;
}

const refuse = (tool: string, reason: string): Refusal => ({ ok: false, tool, reason });

/** Validates `rawArgs` against the tool's declared arguments and builds the argv. Never throws on bad input. */
export function buildCall(tool: ToolSpec, rawArgs: unknown, ctx: BuildContext): BuiltCall | Refusal {
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
    return refuse(tool.name, "arguments must be an object");
  }
  const input = rawArgs as Record<string, unknown>;
  if (tool.passthrough) return buildPassthrough(tool, input);
  const declared = Object.keys(tool.args);
  const unknown = Object.keys(input).filter((k) => !Object.hasOwn(tool.args, k));
  if (unknown.length > 0) {
    return refuse(
      tool.name,
      `unknown argument${unknown.length > 1 ? "s" : ""} ${unknown.map((k) => `"${k}"`).join(", ")}; ` +
        `${tool.name} takes ${declared.length > 0 ? declared.join(", ") : "no arguments"}`,
    );
  }

  const values = new Map<string, Exclude<Checked, { ok: false }>>();
  const audit: Record<string, string | number> = {};
  const aliased: Aliased[] = [];
  for (const [name, spec] of Object.entries(tool.args)) {
    let raw = input[name];
    if (raw === undefined || raw === null) {
      if (!spec.optional) return refuse(tool.name, `missing required argument "${name}"`);
      if (!("default" in spec) || spec.default === undefined) continue;
      raw = spec.default;
    }
    if (spec.type === "enum" && spec.aliases && typeof raw === "string" && !spec.values.includes(raw)) {
      const r = resolveAlias(name, { ...spec, aliases: spec.aliases }, raw, ctx.aliases);
      if ("refused" in r) return refuse(tool.name, r.refused);
      aliased.push({ arg: name, from: raw, to: r.value });
      raw = r.value;
    }
    // An alias's value is checked like any other: nothing outside `values` gets through.
    const checked = checkValue(spec, raw);
    if (!checked.ok) return refuse(tool.name, `argument "${name}" ${checked.reason}`);
    if (checked.kind === "repo") {
      const repo = ctx.repos.repos.find((r) => r.id === checked.id);
      if (repo?.gitDir === undefined) {
        const ids = ctx.repos.repos.map((r) => r.id);
        return refuse(
          tool.name,
          `argument "${name}" must be a registered repo id (${ids.length > 0 ? ids.join(", ") : "none registered"})`,
        );
      }
    }
    values.set(name, checked);
    audit[name] = auditValue(checked);
  }

  const argv: string[] = [];
  // The arguments that went into the argv: only those a call could have opened.
  const used = new Set<string>();
  for (const element of tool.command) {
    const parts = parseElement(element);
    const names = parts.filter((p) => p.kind === "arg").map((p) => p.name);
    if (names.some((n) => !values.has(n))) continue; // an absent optional argument drops its element
    if (!guardHolds(parts, (n) => textOf(values.get(n)))) continue; // so does a guard that doesn't hold
    let out = "";
    for (const part of parts) {
      if (part.kind === "lit") {
        out += part.text;
        continue;
      }
      if (part.kind === "if") continue; // a guard renders nothing
      // The pack loader resolves every `{source:<id>}` to its pinned snapshot; one left is a tool from
      // outside the loader, refused.
      if (part.kind === "source")
        return refuse(tool.name, `{source:${part.id}} isn't resolved to a pinned snapshot`);
      const rendered = render(part, values.get(part.name), ctx);
      used.add(part.name);
      // A value that opens an element (after a guard, too) must not read as an option to the program.
      if (out === "" && rendered.startsWith("-")) {
        return refuse(tool.name, `argument "${part.name}" must not start with "-"`);
      }
      out += rendered;
    }
    argv.push(out);
  }

  const built: BuiltCall = {
    ok: true,
    tool: tool.name,
    argv,
    timeoutMs: tool.timeoutMs,
    cap: tool.cap,
    dataClass: tool.dataClass,
    env: tool.env,
    ...(tool.programEnv ? { setEnv: { ...tool.programEnv } } : {}),
    okExitCodes: tool.okExitCodes,
    hosts: tool.hosts,
    ...(tool.keychain ? { keychain: true } : {}),
    ...(tool.credentials ? { credentials: [...tool.credentials] } : {}),
    args: audit,
    ...(aliased.length > 0 ? { aliased } : {}),
    ...(tool.output ? { output: tool.output } : {}),
    ...(tool.output ? shapingOf(tool.output, values) : {}),
    // Its declared folders, as a passthrough tool's (without them, the runner's default sandbox).
    ...(tool.writable ? { writes: { dirs: [...tool.writable] } } : {}),
    ...(tool.retry ? { retry: tool.retry } : {}),
    ...(tool.errorTokens ? { errorTokens: tool.errorTokens } : {}),
    ...(tool.outputLinks ? { outputLinks: tool.outputLinks } : {}),
  };
  const opened = [...used].flatMap((name) => {
    const spec = tool.args[name];
    const v = values.get(name);
    return spec?.type === "pattern" &&
      spec.knownLink === true &&
      v?.kind === "text" &&
      /^https?:\/\//i.test(v.text)
      ? [{ value: v.text, regex: spec.regex }]
      : [];
  });
  if (opened.length > 0) built.opened = opened;
  if (tool.selectLines) {
    const from = values.get(tool.selectLines.from);
    const to = tool.selectLines.to === undefined ? undefined : values.get(tool.selectLines.to);
    if (from?.kind === "int") {
      if (to?.kind === "int" && to.value < from.value) {
        return refuse(tool.name, `"${tool.selectLines.to}" must not be less than "${tool.selectLines.from}"`);
      }
      built.lines = to?.kind === "int" ? { from: from.value, to: to.value } : { from: from.value };
    }
  }
  return built;

  function render(part: Extract<Part, { kind: "arg" }>, v: Checked | undefined, c: BuildContext): string {
    if (!v?.ok) throw new Error(`unreachable: ${part.name} unchecked`);
    switch (v.kind) {
      case "text":
        return v.text;
      case "int":
        return String(v.value);
      case "duration":
        return part.format === "ago"
          ? new Date(c.now.getTime() - v.seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")
          : String(v.seconds);
      case "repo": {
        const repo = c.repos.repos.find((r) => r.id === v.id);
        if (repo?.gitDir === undefined) throw new Error(`unreachable: repo ${v.id}`);
        return repo.gitDir;
      }
    }
  }
}

/**
 * A passthrough call (./passthrough.ts): the tool's fixed command, then the session's checked argv. The audit
 * form of the arguments is `{ argv: <the argv as JSON> }`.
 */
function buildPassthrough(tool: ToolSpec, input: Record<string, unknown>): BuiltCall | Refusal {
  const spec = tool.passthrough;
  if (!spec) throw new Error("unreachable: not a passthrough tool");
  const unknown = Object.keys(input).filter((k) => k !== "argv");
  if (unknown.length > 0)
    return refuse(
      tool.name,
      `${tool.name} takes one argument, argv (an array of strings); not ${unknown.join(", ")}`,
    );
  if (input.argv === undefined) return refuse(tool.name, 'missing required argument "argv"');
  const fixed: string[] = [];
  for (const element of tool.command) {
    const parts = parseElement(element);
    const source = parts.find((p) => p.kind === "source");
    if (source) return refuse(tool.name, `{source:${source.id}} isn't resolved to a pinned snapshot`);
    if (parts.some((p) => p.kind !== "lit")) return refuse(tool.name, "a passthrough command is fixed");
    fixed.push(element);
  }
  const checked = checkPassthrough(spec, tool.command[0] ?? "", input.argv);
  if (!checked.ok) return refuse(tool.name, checked.reason);
  return {
    ok: true,
    tool: tool.name,
    argv: [...fixed, ...checked.argv],
    timeoutMs: tool.timeoutMs,
    cap: tool.cap,
    dataClass: tool.dataClass,
    env: tool.env,
    ...(tool.programEnv ? { setEnv: { ...tool.programEnv } } : {}),
    okExitCodes: tool.okExitCodes,
    hosts: tool.hosts,
    ...(tool.keychain ? { keychain: true } : {}),
    ...(tool.credentials ? { credentials: [...tool.credentials] } : {}),
    args: { argv: JSON.stringify(checked.argv) },
    ...(tool.output ? { output: tool.output } : {}),
    writes: { dirs: [...(tool.writable ?? [])] },
    ...(tool.errorTokens ? { errorTokens: tool.errorTokens } : {}),
  };
}

/**
 * An enum argument's value that isn't one of its values, looked up as an alias: its canonical value, or a
 * refusal that lists the values and says aliases are taken (and why none could be used, when so).
 */
function resolveAlias(
  name: string,
  spec: EnumArgSpec & { aliases: EnumAliases },
  raw: string,
  lookup: AliasLookup | undefined,
): { value: string } | { refused: string } {
  const state = lookup?.table(spec);
  const source = state?.source ?? aliasSource(spec.aliases);
  const expected = `must be one of: ${spec.values.join(", ")}, or a known alias of one from ${source}`;
  if (raw.length > 200 || /[\p{Cc}\p{Cf}]/u.test(raw)) return { refused: `argument "${name}" ${expected}` };
  if (state === undefined)
    return { refused: `argument "${name}" ${expected} (aliases aren't available here)` };
  if ("unavailable" in state)
    return {
      refused: `argument "${name}" ${expected} (its aliases are unavailable now: ${state.unavailable})`,
    };
  const hit = state.get(raw);
  if (hit === undefined) return { refused: `argument "${name}" ${expected}; "${raw}" is neither` };
  if ("ambiguous" in hit)
    return {
      refused: `argument "${name}": "${raw}" is an alias of more than one value (${hit.ambiguous.join(", ")}) in ${source}, so it is refused; give the value itself`,
    };
  return { value: hit.value };
}

/** Says which aliases a call gave: "region: `zone-b1` → `region-b`". */
export function aliasNote(aliased: readonly Aliased[] | undefined): string | undefined {
  if (!aliased || aliased.length === 0) return undefined;
  return aliased.map((a) => `${a.arg}: \`${a.from}\` → \`${a.to}\``).join("; ");
}

/**
 * The shaping a call's arguments decide (owner decision 2026-12-01): `reduceUnless` skips the reducer when
 * its enum argument has one of its values; `seriesLimit` naming an int argument takes that argument's value
 * (none when it is absent and has no default: the backend's own limit isn't known then).
 */
function shapingOf(
  output: OutputSpec,
  values: ReadonlyMap<string, Exclude<Checked, { ok: false }>>,
): { shaping: ShapeArgs } | Record<string, never> {
  const shaping: ShapeArgs = {};
  const unless = output.reduceUnless ? reduceUnlessParts(output.reduceUnless) : undefined;
  if (unless) {
    const v = textOf(values.get(unless.name));
    if (v !== undefined && unless.values.includes(v)) shaping.skipReduce = true;
  }
  if (typeof output.seriesLimit === "number") shaping.seriesLimit = output.seriesLimit;
  else if (output.seriesLimit !== undefined) {
    const v = values.get(output.seriesLimit);
    if (v?.kind === "int") shaping.seriesLimit = v.value;
  }
  return Object.keys(shaping).length > 0 ? { shaping } : {};
}

/** A checked enum or text value, for a guard; undefined for an absent argument or another kind. */
function textOf(v: Checked | undefined): string | undefined {
  return v?.ok && v.kind === "text" ? v.text : undefined;
}

function auditValue(v: Exclude<Checked, { ok: false }>): string | number {
  switch (v.kind) {
    case "text":
      return v.text;
    case "int":
      return v.value;
    case "duration":
      return v.seconds;
    case "repo":
      return v.id;
  }
}

export interface CappedOutput {
  text: string;
  truncated: boolean;
  /** Appended for the model when output was cut, e.g. "[output truncated: 1200 of 5000 lines]". */
  note?: string;
}

/** Keeps a 1-based inclusive line range of the output. */
export function selectLines(text: string, range: { from: number; to?: number }): string {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const picked = lines.slice(range.from - 1, range.to);
  return picked.length > 0 ? `${picked.join("\n")}\n` : "";
}

/** Truncates output to the tool's line and byte caps, on a line or character boundary, and says so. */
export function capOutput(text: string, cap: { bytes: number; lines: number }): CappedOutput {
  const lines = text.split("\n");
  const trailing = lines.at(-1) === "";
  if (trailing) lines.pop();
  const total = lines.length;
  const kept = lines.length > cap.lines ? lines.slice(0, cap.lines) : lines;
  let out = kept.join("\n") + (kept.length > 0 && (trailing || kept.length < total) ? "\n" : "");
  let truncated = kept.length < total;
  if (Buffer.byteLength(out, "utf8") > cap.bytes) {
    truncated = true;
    const buf = Buffer.from(out, "utf8").subarray(0, cap.bytes);
    // Drop a partial multi-byte character, then the partial last line if a whole line fits.
    let cut = buf.toString("utf8");
    if (cut.endsWith("\uFFFD")) cut = cut.slice(0, -1);
    const nl = cut.lastIndexOf("\n");
    out = nl >= 0 ? cut.slice(0, nl + 1) : cut;
  }
  if (!truncated) return { text: out, truncated: false };
  const shown = out === "" ? 0 : out.split("\n").length - (out.endsWith("\n") ? 1 : 0);
  return {
    text: out,
    truncated: true,
    note: `[output truncated: ${shown} of ${total} lines, at most ${cap.lines} lines and ${cap.bytes} bytes]`,
  };
}
