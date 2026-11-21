// Recordings as the replay reads them (T17, docs/m0/walkthroughs/evals.md §2.3, §2.5): a case's folder of
// `NN-*.json` files, historical captures (`{tool, argv, window{start,end}, region, exitCode, stdout, stderr,
// capturedAt}`) and live recordings (the Recorder's shape, ./recorder.ts) alike, each read under the current
// tool manifests. A capture's `args` are derived by parsing its `argv` against the tool's command: its
// pinned script path written `{source:<id>}/…`, and its time flags holding absolute times (epoch seconds or
// RFC 3339) where the manifest now takes a relative window. A recording whose argv (or args) no longer
// parses is `stale`. `tool: null`, `serve: false`, `artifact` and `stale` recordings are never served.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ResolvedRepo } from "../config/schema.ts";
import { buildCall } from "../manifests/build.ts";
import { guardHolds, type Part, parseElement, type ToolSpec } from "../manifests/schema.ts";
import { checkValue } from "../manifests/values.ts";
import { instant, isoWithOffset, type ResolvedWindow, resolveWindow, windowArgNames } from "./window.ts";

/**
 * A recording captured more than this long after its window ended may hold coarse data (Defaults 6): many
 * metrics backends keep full resolution only for a while, then downsample. Which backend and when isn't known
 * here, so the note names no resolution; a pack's tool can't change the threshold.
 */
export const COARSE_AFTER_MS = 60 * 24 * 3600_000;
/** What a coarse recording's served result and the judge are told. */
export const COARSE_NOTE =
  "coarse data: recorded long after the window, so the metrics backend may have downsampled it; gaps or zeros between its points are not evidence of an outage";

const FILE = /^\d{2,}-[^/]{1,200}\.json$/;

/** Why a recording is never served. */
export type Unserved = "no_tool" | "serve_false" | "artifact" | "stale" | "user_level" | "unreadable";

export interface Recording {
  /** The file's name in the case's recordings folder. */
  file: string;
  tool: string | null;
  source: "capture" | "live";
  /** The validated arguments (the `tool.call` audit form); a capture's parsed from its argv. */
  args: Record<string, string | number>;
  /** The window it holds, in ms since the epoch, and as ISO text. */
  window?: { start: number; end: number };
  windowText?: ResolvedWindow;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** stdout is the text a session was served (a `code` tool, or raw output dropped), not raw output. */
  served: boolean;
  capturedAt?: string;
  coarse: boolean;
  unserved?: Unserved;
  /** For `stale` and `unreadable`: what didn't parse. */
  why?: string;
}

export interface ReadOptions {
  repos: readonly ResolvedRepo[];
}

/** Every recording in `dir`, by file name. */
export function loadRecordings(dir: string, tools: readonly ToolSpec[], o: ReadOptions): Recording[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => FILE.test(n));
  } catch {
    return [];
  }
  return names
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((name) => {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(join(dir, name), "utf8"));
      } catch (err) {
        return unreadable(name, `not JSON: ${(err as Error).message.slice(0, 120)}`);
      }
      return readRecording(name, raw, tools, o);
    });
}

function unreadable(file: string, why: string): Recording {
  return {
    file,
    tool: null,
    source: "capture",
    args: {},
    exitCode: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    served: false,
    coarse: false,
    unserved: "unreadable",
    why,
  };
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** One recording file's content, read under the current manifests. */
export function readRecording(
  file: string,
  raw: unknown,
  tools: readonly ToolSpec[],
  o: ReadOptions,
): Recording {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return unreadable(basename(file), "not a JSON object");
  const r = raw as Record<string, unknown>;
  const live = typeof r.manifestHash === "string" || typeof r.sessionId === "string";
  const capturedAt = str(r.capturedAt);
  const rec: Recording = {
    file: basename(file),
    tool: typeof r.tool === "string" ? r.tool : null,
    source: live ? "live" : "capture",
    args: {},
    exitCode: typeof r.exitCode === "number" ? r.exitCode : null,
    timedOut: r.timedOut === true,
    stdout: str(r.stdout) ?? "",
    stderr: str(r.stderr) ?? "",
    served: r.stdoutIs === "served",
    ...(capturedAt ? { capturedAt } : {}),
    coarse: r.coarse === true,
  };
  if (rec.tool === null) return { ...rec, unserved: "no_tool" };
  const spec = tools.find((t) => t.name === rec.tool);
  if (r.serve === false) rec.unserved = "serve_false";
  else if (r.artifact !== undefined && r.artifact !== null && r.artifact !== false) rec.unserved = "artifact";
  if (!spec) return { ...rec, unserved: rec.unserved ?? "stale", why: `no tool ${rec.tool} loads now` };
  if (spec.dataClass === "user-level" || (live && r.args === undefined && Array.isArray(r.argNames)))
    return { ...rec, unserved: rec.unserved ?? "user_level", why: "user-level data is never recorded" };

  let abs: number[] = [];
  if (live && typeof r.args === "object" && r.args !== null) {
    const checked = revalidate(spec, r.args as Record<string, unknown>, o);
    if (!checked.ok) return { ...rec, unserved: rec.unserved ?? "stale", why: checked.why };
    rec.args = checked.args;
  } else {
    const argv = Array.isArray(r.argv) && r.argv.every((a) => typeof a === "string") ? r.argv : undefined;
    if (!argv) return { ...rec, unserved: rec.unserved ?? "stale", why: "no argv" };
    const parsed = parseArgv(spec, argv as string[], o);
    if (!parsed.ok) return { ...rec, unserved: rec.unserved ?? "stale", why: parsed.why };
    rec.args = parsed.args;
    abs = parsed.absolute;
  }

  const w = readWindow(r.window, zoneOf(spec)) ?? derivedWindow(spec, rec.args, abs, capturedAt);
  if (w) {
    rec.window = w;
    const offset = offsetOf(spec, r.window);
    rec.windowText = {
      start: isoWithOffset(new Date(w.start), offset),
      end: isoWithOffset(new Date(w.end), offset),
    };
    const at = capturedAt === undefined ? Number.NaN : Date.parse(capturedAt);
    if (!live && Number.isFinite(at) && at - w.end > COARSE_AFTER_MS) rec.coarse = true;
  }
  if (live) rec.coarse = false;
  return rec;
}

/** The offset a window is shown in: the tool's declared zone, else the recording's own text, else UTC. */
function offsetOf(spec: ToolSpec, raw: unknown): number {
  const zone = spec.window?.zone;
  const m = /([+-])(\d{2}):(\d{2})$/.exec(
    zone ?? (typeof raw === "object" && raw ? String((raw as { start?: unknown }).start ?? "") : ""),
  );
  if (!m) return 0;
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -v : v;
}

/** The tool's declared zone in minutes east of UTC: times written without an offset are read in it. */
function zoneOf(spec: ToolSpec): number {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(spec.window?.zone ?? "");
  if (!m) return 0;
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -v : v;
}

function readWindow(raw: unknown, zone: number): { start: number; end: number } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const w = raw as { start?: unknown; end?: unknown };
  const s = typeof w.start === "string" || typeof w.start === "number" ? instant(w.start, zone) : undefined;
  const e = typeof w.end === "string" || typeof w.end === "number" ? instant(w.end, zone) : undefined;
  if (!s || !e || e.getTime() < s.getTime()) return undefined;
  return { start: s.getTime(), end: e.getTime() };
}

/** No `window` field: from the absolute times in the argv, else the arguments at the capture's time. */
function derivedWindow(
  spec: ToolSpec,
  args: Record<string, string | number>,
  abs: readonly number[],
  capturedAt: string | undefined,
): { start: number; end: number } | undefined {
  if (abs.length >= 2) return { start: Math.min(...abs), end: Math.max(...abs) };
  const at = capturedAt === undefined ? undefined : new Date(capturedAt);
  if (!at || Number.isNaN(at.getTime())) return undefined;
  if (abs.length === 1) {
    const s = abs[0] as number;
    return s <= at.getTime() ? { start: s, end: at.getTime() } : undefined;
  }
  const w = resolveWindow(spec, args, at);
  return w ? { start: Date.parse(w.start), end: Date.parse(w.end) } : undefined;
}

/** A live recording's audit-form arguments, checked again under the current manifest. */
function revalidate(
  spec: ToolSpec,
  args: Record<string, unknown>,
  o: ReadOptions,
): { ok: true; args: Record<string, string | number> } | { ok: false; why: string } {
  const raw: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    const a = spec.args[k];
    // The audit form holds a duration as seconds; the tool takes it as text again.
    raw[k] = a?.type === "duration" && typeof v === "number" ? `${v}s` : v;
  }
  const built = buildCall(spec, raw, { repos: { repos: [...o.repos] }, now: new Date() });
  if (!built.ok) return { ok: false, why: `its args don't validate now: ${built.reason}` };
  return { ok: true, args: built.args };
}

// ---- Parsing a capture's argv against the tool's command ----

const ABS_TIME =
  /^(?:\d{9,13}|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)$/;
const SOURCE_REF = /^\{source:([a-z][a-z0-9_-]{0,47})\}(\/.+)$/;
/** A literal flag whose value is a time word: `--end=now`, `--start=-1h`. Group 1 is the flag and its `=`. */
const LITERAL_TIME_FLAG = /^(--?[A-Za-z][\w-]*=)(?:now|-?\d+[smhdw])$/;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type Captured = Map<string, string>;

/**
 * A capture's argv read back into the tool's arguments (the audit form, defaults applied). Window
 * arguments that the capture filled with an absolute time are left out and their times returned in
 * `absolute` (the capture's `window` field says the rest).
 */
export function parseArgv(
  spec: ToolSpec,
  argv: readonly string[],
  o: ReadOptions,
): { ok: true; args: Record<string, string | number>; absolute: number[] } | { ok: false; why: string } {
  const windowArgs = windowArgNames(spec);
  // `{x:ago}` placeholders render a time: a capture holds one there.
  for (const element of spec.command)
    for (const p of safeParts(element)) if (p.kind === "arg" && p.format === "ago") windowArgs.add(p.name);
  // A guard renders nothing: the element matches as the text after it, and is kept only when it holds.
  const elements = spec.command.map((e) => {
    const all = safeParts(e);
    const guarded = all[0]?.kind === "if";
    return {
      text: guarded ? e.replace(/^\{[^{}]*\}/, "") : e,
      parts: guarded ? all.slice(1) : all,
      guard: guarded ? all.slice(0, 1) : [],
    };
  });
  const zone = zoneOf(spec);
  let why = "its argv doesn't match the tool's command";
  const argText = (acc: Captured, name: string): string | undefined => {
    const a = spec.args[name];
    return acc.get(name) ?? (a && "default" in a && typeof a.default === "string" ? a.default : undefined);
  };

  const walk = (ci: number, ai: number, acc: Captured): Captured | undefined => {
    if (ci === elements.length) {
      if (ai !== argv.length) return undefined;
      // Every guarded element the argv holds must have its guard hold for the arguments read.
      const held = elements.every(
        (e, i) => !acc.has(`\u0000if:${i}`) || guardHolds(e.guard, (n) => argText(acc, n)),
      );
      return held ? acc : undefined;
    }
    const el = elements[ci] as { text: string; parts: Part[]; guard: Part[] };
    const names = el.parts.flatMap((p) => (p.kind === "arg" ? [p.name] : []));
    const value = argv[ai];
    if (value !== undefined) {
      const m = matchElement(el, ci, value, windowArgs, zone);
      if (m) {
        let clash = false;
        const next = new Map(acc);
        for (const [k, v] of m) {
          if (next.has(k) && next.get(k) !== v) clash = true;
          next.set(k, v);
        }
        if (el.guard.length > 0) next.set(`\u0000if:${ci}`, "");
        if (!clash) {
          const r = walk(ci + 1, ai + 1, next);
          if (r) return r;
        }
      }
    }
    // An element whose optional arguments are all absent is dropped from the argv; so is a guarded one.
    if (el.guard.length > 0 || (names.length > 0 && names.every((n) => spec.args[n]?.optional === true)))
      return walk(ci + 1, ai, acc);
    return undefined;
  };
  const captured = walk(0, 0, new Map());
  if (!captured) return { ok: false, why };

  const args: Record<string, string | number> = {};
  const absolute: number[] = [];
  // Literal time flags the capture filled (matchElement): their times bound the window too.
  for (const [k, v] of captured) if (k.startsWith("\u0000lit:")) absolute.push(Number(v.slice(5)));
  for (const [name, a] of Object.entries(spec.args)) {
    const text = captured.get(name);
    if (text === undefined) {
      if (a.optional && "default" in a && a.default !== undefined) {
        const d = checkValue(a, a.default);
        if (d.ok) args[name] = auditOf(d);
      } else if (!a.optional && !windowArgs.has(name)) return { ok: false, why: `no value for "${name}"` };
      continue;
    }
    if (text.startsWith("\u0000abs:")) {
      absolute.push(Number(text.slice(5)));
      continue;
    }
    const v = argValue(a, text, o);
    if (v === undefined) {
      if (windowArgs.has(name)) {
        const t = instant(text, zone);
        if (t) {
          absolute.push(t.getTime());
          continue;
        }
      }
      why = `"${name}" = ${JSON.stringify(text.slice(0, 80))} doesn't validate as ${a.type}`;
      return { ok: false, why };
    }
    args[name] = v;
  }
  return { ok: true, args, absolute };
}

function safeParts(element: string): Part[] {
  try {
    return parseElement(element);
  } catch {
    return [{ kind: "lit", text: element }];
  }
}

/** One argv element against one command element: the placeholders' texts, or undefined. */
function matchElement(
  el: { text: string; parts: Part[] },
  index: number,
  value: string,
  windowArgs: ReadonlySet<string>,
  zone: number,
): Captured | undefined {
  const hasArg = el.parts.some((p) => p.kind === "arg");
  // The pinned script: the capture names it `{source:<id>}/path`, the loaded tool by its snapshot path.
  const ref = SOURCE_REF.exec(value);
  if (ref) {
    if (el.text === value) return new Map();
    const tail = ref[2] as string;
    return !hasArg && (el.text.endsWith(tail) || el.text === `{source:${ref[1]}}${tail}`)
      ? new Map()
      : undefined;
  }
  if (!hasArg) {
    if (index === 0) return basename(el.text) === basename(value) ? new Map() : undefined;
    if (el.text === value) return new Map();
    // A literal time flag (`--end=now`, `--end=-1h`) the capture filled with an absolute time: part of the
    // window, as a placeholder's would be. Only time words, so no other literal matches loosely.
    const flag = LITERAL_TIME_FLAG.exec(el.text);
    if (flag && value.startsWith(flag[1] as string)) {
      const rest = value.slice((flag[1] as string).length);
      const t = ABS_TIME.test(rest) ? instant(rest, zone) : undefined;
      if (t) return new Map([[`\u0000lit:${index}`, `\u0000abs:${t.getTime()}`]]);
    }
    return undefined;
  }
  const names: string[] = [];
  let re = "^";
  el.parts.forEach((p, i) => {
    if (p.kind === "lit") re += escapeRe(p.text);
    else if (p.kind === "arg") {
      names.push(p.name);
      re += i === el.parts.length - 1 ? "([\\s\\S]+)" : "([\\s\\S]+?)";
    }
  });
  const m = new RegExp(`${re}$`).exec(value);
  if (m) return new Map(names.map((n, i) => [n, m[i + 1] as string]));
  // A time flag: the manifest's prefix may carry a sign (`--start=-{window}`) where the capture wrote an
  // absolute time (`--start=1759400000`, `--from=2026-10-02T17:00:00Z`).
  const last = el.parts.at(-1);
  if (last?.kind !== "arg" || !windowArgs.has(last.name) || names.length !== 1) return undefined;
  const prefix = el.parts
    .slice(0, -1)
    .map((p) => (p.kind === "lit" ? p.text : ""))
    .join("")
    .replace(/[-+]$/, "");
  if (!value.startsWith(prefix)) return undefined;
  const rest = value.slice(prefix.length);
  if (!ABS_TIME.test(rest)) return undefined;
  const t = instant(rest, zone);
  return t ? new Map([[last.name, `\u0000abs:${t.getTime()}`]]) : undefined;
}

/** A placeholder's text as the argument's audit-form value; undefined when it doesn't validate. */
function argValue(a: ToolSpec["args"][string], text: string, o: ReadOptions): string | number | undefined {
  switch (a.type) {
    case "int": {
      if (!/^-?\d+$/.test(text)) return undefined;
      const c = checkValue(a, Number(text));
      return c.ok ? auditOf(c) : undefined;
    }
    case "duration": {
      // Rendered as seconds (`{x}`); `{x:ago}` renders a time, which the caller reads as one.
      if (!/^\d+$/.test(text)) {
        const c = checkValue(a, text);
        return c.ok ? auditOf(c) : undefined;
      }
      const c = checkValue(a, `${Number(text)}s`);
      return c.ok ? auditOf(c) : undefined;
    }
    case "repo": {
      // A capture names the repo by the path its `{repo}` rendered then: the owner's `.git` before the move,
      // FUSHI's clone after it (repo-clones.md §2.6, G8); both read as the id.
      const repo = o.repos.find(
        (r) =>
          r.id === text ||
          r.gitDir === text ||
          r.clone?.path === text ||
          r.legacyGitDir === text ||
          r.formerGitDir === text,
      );
      return repo ? repo.id : undefined;
    }
    default: {
      const c = checkValue(a, text);
      return c.ok ? auditOf(c) : undefined;
    }
  }
}

function auditOf(c: Exclude<ReturnType<typeof checkValue>, { ok: false }>): string | number {
  switch (c.kind) {
    case "text":
      return c.text;
    case "int":
      return c.value;
    case "duration":
      return c.seconds;
    case "repo":
      return c.id;
  }
}
