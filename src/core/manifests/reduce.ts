// Output shaping for manifest tools (skills and packs, owner decision 2026-11-14: no upstream changes).
// fushid parses a tool's JSON output and passes on only what the manifest's `output` says:
//
//   reduce: log_signatures   log entries become signatures: numbers, hex, UUIDs, long IDs and quoted values
//                          replaced by `<*>`, grouped with counts, first and last seen and the top locations.
//                          Only the signatures reach the session; a raw line never does.
//   reduce: timeseries_summary  a list of time series becomes one table: a row per series, a total, the
//                          series count, a flag when the backend's series limit may have cut the list.
//                          `reduceUnless` skips it for a call (raw points on request).
//   project: [paths]       keeps only these JSON paths
//   drop: [paths]          removes these JSON paths (e.g. operator names)
//   errorPath: path(s)     on a failed call, only the values at these paths, short, as the reason
//
// Paths are keys and `*` (`a.b[*].c`), and `[field=value]` picks the items of a list whose `field` is
// `value`, for logs that come as key/value pairs (`messages[key=_msg].value`). Pure: no I/O. Output that
// isn't JSON passes nothing on.
import { type OutputSpec, reduceUnlessParts } from "./schema.ts";

export type Shaped = { ok: true; text: string } | { ok: false; reason: string };

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** `a.b[*].c` → ["a", "b", "*", "c"]; `m[key=_msg].value` → ["m", "[key=_msg]", "value"]. */
export function pathSegments(path: string): string[] {
  const out: string[] = [];
  for (const m of path.replace(/^\$\./, "").matchAll(/\[\*\]|\[[^\]]*\]|[^.[]+/g)) {
    const s = m[0];
    out.push(s === "[*]" ? "*" : s);
  }
  return out;
}

/** A `[field=value]` segment's field and value. */
function selector(seg: string): { field: string; value: string } | undefined {
  const m = /^\[([^=\]]+)=([^\]]*)\]$/.exec(seg);
  return m ? { field: m[1] as string, value: m[2] as string } : undefined;
}

/** An array item a selector picks: an object whose `field` is `value` (a number or boolean as its text). */
function picks(item: Json, sel: { field: string; value: string }): boolean {
  if (item === null || typeof item !== "object" || Array.isArray(item) || !Object.hasOwn(item, sel.field))
    return false;
  const v = item[sel.field];
  return (
    (typeof v === "string" || typeof v === "number" || typeof v === "boolean") && String(v) === sel.value
  );
}

/** Every value at `segs` (an array is walked for a named key; `*` is every item or value). */
export function getAll(value: Json | undefined, segs: readonly string[]): Json[] {
  if (value === undefined) return [];
  if (segs.length === 0) return [value];
  const [seg, ...rest] = segs as [string, ...string[]];
  const sel = selector(seg);
  if (sel)
    return Array.isArray(value) ? value.filter((v) => picks(v, sel)).flatMap((v) => getAll(v, rest)) : [];
  if (seg === "*") {
    if (Array.isArray(value)) return value.flatMap((v) => getAll(v, rest));
    if (value !== null && typeof value === "object")
      return Object.values(value).flatMap((v) => getAll(v, rest));
    return [];
  }
  if (Array.isArray(value)) return value.flatMap((v) => getAll(v, segs));
  if (value !== null && typeof value === "object" && Object.hasOwn(value, seg))
    return getAll(value[seg], rest);
  return [];
}

/** `value` without what `segs` names (a copy). */
export function dropPath(value: Json, segs: readonly string[]): Json {
  if (segs.length === 0) return value;
  const [seg, ...rest] = segs as [string, ...string[]];
  const sel = selector(seg);
  if (sel) {
    if (!Array.isArray(value)) return value;
    if (rest.length === 0) return value.filter((v) => !picks(v, sel));
    return value.map((v) => (picks(v, sel) ? dropPath(v, rest) : v));
  }
  if (Array.isArray(value)) {
    if (seg === "*") return rest.length === 0 ? [] : value.map((v) => dropPath(v, rest));
    return value.map((v) => dropPath(v, segs));
  }
  if (value === null || typeof value !== "object") return value;
  const out: { [k: string]: Json } = {};
  for (const [k, v] of Object.entries(value)) {
    if (seg === "*" || k === seg) {
      if (rest.length === 0) continue;
      out[k] = dropPath(v, rest);
    } else out[k] = v;
  }
  return out;
}

/** Copies what `segs` names from `src` into `dst` (made when undefined); returns `dst`. */
function pick(src: Json | undefined, segs: readonly string[], dst: Json | undefined): Json | undefined {
  if (src === undefined) return dst;
  if (segs.length === 0) return src;
  const [seg, ...rest] = segs as [string, ...string[]];
  const sel = selector(seg);
  if (sel && !Array.isArray(src)) return dst;
  if (Array.isArray(src)) {
    const arr = Array.isArray(dst) ? dst : [];
    const sub = seg === "*" || sel ? rest : segs;
    src.forEach((v, i) => {
      if (sel && !picks(v, sel)) return;
      const got = pick(v, sub, arr[i]);
      if (got !== undefined) arr[i] = got;
    });
    for (let i = 0; i < arr.length; i++) if (arr[i] === undefined) arr[i] = null;
    return arr;
  }
  if (src === null || typeof src !== "object") return dst;
  const obj = dst !== null && typeof dst === "object" && !Array.isArray(dst) ? dst : {};
  for (const [k, v] of Object.entries(src)) {
    if (seg !== "*" && k !== seg) continue;
    const got = pick(v, rest, obj[k]);
    if (got !== undefined) obj[k] = got;
  }
  return obj;
}

/** Only the listed paths of `value`. */
export function projectPaths(value: Json, paths: readonly string[]): Json {
  let out: Json | undefined;
  for (const p of paths) out = pick(value, pathSegments(p), out);
  return out ?? null;
}

const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
/**
 * An error or status code: 1–5 digits after `code=`, `error_code=`, `status=`, `status_code=` or `http code `,
 * or inside brackets (`[1606]`), case-insensitive. Codes aren't personal data and are the most useful part
 * of a signature, so they are kept; a longer number there (an ID) is masked like any other.
 */
const CODE = /(\b(?:error_code|status_code|code|status)=|\bhttp code |\[)(\d{1,5})(?!\d)(?=(\]?))/gi;
/** Digits stand in as private-use characters while the masking passes run, so none of them touches a code. */
const HIDE = (d: string) => String.fromCharCode(0xe030 + Number(d));
const SHOWN = /[\ue030-\ue039]/g;

/** The most a signature holds; a longer one keeps its head and its `|error|` segment (`clipSignature`). */
export const SIGNATURE_MAX = 300;

/** Replaces what varies in a log message with `<*>`: what's left is its signature. */
export function maskMessage(message: string): string {
  return clipSignature(
    message
      // A bracketed number is a code only when it closes the bracket (`[1606]`, not `[2026-11-15`).
      .replace(CODE, (m, prefix: string, code: string, close: string) =>
        prefix === "[" && close !== "]" ? m : `${prefix}${code.replace(/\d/g, HIDE)}`,
      )
      .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`/g, "<*>")
      .replace(UUID, "<*>")
      .replace(/\b0[xX][0-9a-fA-F]+\b/g, "<*>")
      .replace(/\b(?=[0-9a-fA-F]*\d)[0-9a-fA-F]{8,}\b/g, "<*>")
      // Long IDs: a run of 16+ word characters holding a digit (log IDs, tokens, base64-ish keys).
      .replace(/[A-Za-z0-9_+/=-]{16,}/g, (m) => (/\d/.test(m) ? "<*>" : m))
      .replace(/\d+(?:[.,]\d+)*/g, "<*>")
      .replace(/<\*>(?:[\s.:/,_-]*<\*>)+/g, "<*>")
      .replace(SHOWN, (c) => String(c.charCodeAt(0) - 0xe030))
      .replace(/\s+/g, " ")
      .trim(),
  );
}

/**
 * A signature cut to SIGNATURE_MAX characters. A pipe-delimited line (`|basic| … |info| … |error| …`) whose
 * `|error|` segment would be cut keeps it: the head, ` … `, then the segment (up to the next `|label|`, at
 * most 200 characters).
 */
export function clipSignature(sig: string): string {
  if (sig.length <= SIGNATURE_MAX) return sig;
  const at = sig.search(/\|error\|/i);
  if (at < 0) return sig.slice(0, SIGNATURE_MAX);
  const rest = sig.slice(at);
  const next = rest.slice(7).search(/\|[A-Za-z_-]{1,20}\|/);
  const segment = (next < 0 ? rest : rest.slice(0, 7 + next)).slice(0, 200).trim();
  if (at + segment.length <= SIGNATURE_MAX) return sig.slice(0, SIGNATURE_MAX);
  return `${sig.slice(0, SIGNATURE_MAX - segment.length - 3).trimEnd()} … ${segment}`;
}

/** The last pass over everything a reducer passes on: no UUID and no run of 6 or more digits survives. */
export function sanitize(text: string): string {
  return text.replace(UUID, "<*>").replace(/\d{6,}/g, "<*>");
}

/** 1234567 → "1,234,567" (no long digit run in the text). */
const grouped = (n: number) => n.toLocaleString("en-US");

export type TimeUnit = NonNullable<OutputSpec["timeUnit"]>;
const PER_MS: Record<TimeUnit, number> = { s: 1e-3, ms: 1, us: 1e3, ns: 1e6 };

/** An epoch number's unit by its size, for times after 1973: seconds, milli-, micro- or nanoseconds. */
function unitOf(n: number): TimeUnit {
  const a = Math.abs(n);
  return a < 1e11 ? "s" : a < 1e14 ? "ms" : a < 1e17 ? "us" : "ns";
}

/** A time as epoch milliseconds: ISO text, or an epoch number (or its digits) in `unit` or the size's. */
export function toTime(v: Json | undefined, unit?: TimeUnit): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) {
    const ms = v / PER_MS[unit ?? unitOf(v)];
    return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : undefined;
  }
  if (typeof v === "string") {
    const s = v.trim();
    if (/^-?\d{1,19}(?:\.\d+)?$/.test(s)) return toTime(Number(s), unit);
    const t = Date.parse(s);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const asText = (v: Json | undefined): string | undefined =>
  v === undefined || v === null ? undefined : typeof v === "string" ? v : JSON.stringify(v);

interface Group {
  signature: string;
  count: number;
  first?: number;
  last?: number;
  locations: Map<string, number>;
}

/** Log entries as signatures with counts, first and last seen and the top locations. */
export function logSignatures(root: Json, spec: OutputSpec): Shaped {
  let entries: Json[];
  if (spec.entriesPath) {
    entries = getAll(root, pathSegments(spec.entriesPath)).flatMap((v) => (Array.isArray(v) ? v : [v]));
  } else if (Array.isArray(root)) entries = root;
  else return { ok: false, reason: "the output isn't a list of log entries (set output.entriesPath)" };
  const msgPath = pathSegments(spec.messagePath);
  const timePath = spec.timePath ? pathSegments(spec.timePath) : undefined;
  const locPath = spec.locationPath ? pathSegments(spec.locationPath) : undefined;
  const groups = new Map<string, Group>();
  let without = 0;
  for (const e of entries) {
    const msg = asText(getAll(e, msgPath)[0]);
    if (msg === undefined || msg.trim() === "") {
      without++;
      continue;
    }
    const signature = maskMessage(msg);
    let g = groups.get(signature);
    if (!g) {
      g = { signature, count: 0, locations: new Map() };
      groups.set(signature, g);
    }
    g.count++;
    const t = timePath ? toTime(getAll(e, timePath)[0], spec.timeUnit) : undefined;
    if (t !== undefined) {
      if (g.first === undefined || t < g.first) g.first = t;
      if (g.last === undefined || t > g.last) g.last = t;
    }
    const loc = locPath ? asText(getAll(e, locPath)[0]) : undefined;
    if (loc !== undefined) {
      const l = maskLocation(loc);
      g.locations.set(l, (g.locations.get(l) ?? 0) + 1);
    }
  }
  const sorted = [...groups.values()].sort(
    (a, b) => b.count - a.count || (a.signature < b.signature ? -1 : 1),
  );
  const shown = sorted.slice(0, spec.top);
  const lines = [
    `[log_signatures] ${grouped(entries.length)} entries, ${grouped(groups.size)} signatures` +
      `${shown.length < sorted.length ? ` (top ${shown.length} shown)` : ""}` +
      `${without > 0 ? `, ${grouped(without)} without a message` : ""}. Varying parts are <*>; raw lines are not shown.`,
  ];
  shown.forEach((g, i) => {
    const when =
      g.first !== undefined && g.last !== undefined ? ` · first ${iso(g.first)} · last ${iso(g.last)}` : "";
    const locs = [...g.locations]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 3)
      .map(([l, n]) => `${l} (${grouped(n)})`);
    lines.push(`${i + 1}. ×${grouped(g.count)}${when}${locs.length > 0 ? ` · at ${locs.join(", ")}` : ""}`);
    lines.push(`   ${g.signature}`);
  });
  return { ok: true, text: sanitize(`${lines.join("\n")}\n`) };
}

/** A location keeps its shape (`file.go:123`) but loses IDs in it. */
function maskLocation(loc: string): string {
  return sanitize(
    loc
      .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "<*>")
      .replace(/[A-Za-z0-9_+/=-]{24,}/g, "<*>")
      .slice(0, 120),
  );
}

/**
 * What a call's arguments decide about its shaping, resolved by the argv builder (./build.ts) from the
 * spec's `reduceUnless` and `seriesLimit`.
 */
export interface ShapeArgs {
  /** `reduceUnless` holds: the reducer is skipped, and its list comes one item per line. */
  skipReduce?: boolean;
  /** The series limit in force: the fixed one, or the value of the int argument that sets it. */
  seriesLimit?: number;
}

/** A tool's stdout as JSON (from its first `{` or `[` line with `jsonStart`); undefined when it isn't. */
function parseOutput(stdout: string, spec: OutputSpec): { root: Json } | undefined {
  // Live: a CLI's config SDK logs to stdout before its JSON; those lines are dropped, never passed on.
  const start = spec.jsonStart ? stdout.search(/^[[{]/m) : 0;
  try {
    return { root: JSON.parse(start > 0 ? stdout.slice(start) : stdout) as Json };
  } catch {
    return undefined;
  }
}

/** Applies a tool's `output` to its stdout. */
export function shapeOutput(stdout: string, spec: OutputSpec, args: ShapeArgs = {}): Shaped {
  const parsed = parseOutput(stdout, spec);
  if (!parsed) return { ok: false, reason: "the tool's output isn't JSON, so nothing from it is passed on" };
  let root = parsed.root;
  if (spec.project) root = projectPaths(root, spec.project);
  for (const d of spec.drop ?? []) root = dropPath(root, pathSegments(d));
  // The schema refuses `reduceUnless` with log_signatures: its raw lines never reach a session.
  if (spec.reduce === "timeseries_summary" && args.skipReduce) return seriesLines(root, spec);
  if (spec.reduce === "log_signatures") return logSignatures(root, spec);
  if (spec.reduce === "timeseries_summary") {
    const limit = args.seriesLimit ?? (typeof spec.seriesLimit === "number" ? spec.seriesLimit : undefined);
    return timeseriesSummary(root, spec, limit);
  }
  return { ok: true, text: `${JSON.stringify(root, null, 2)}\n` };
}

// ---- errorPath (owner decision 2026-12-01) ----
//
// A reducer passes nothing of a failed call on (log lines must never reach a session), so a metrics tool's
// bad query read only "exited with code 1". `errorPath` names the fields of the CLI's JSON that say why
// (`error.message`, `error.code`); on a failure, those values alone become the reason.

/** The most characters one `errorPath` field passes on. */
export const ERROR_FIELD_MAX = 300;
/** The most values one path passes on (a path through a list matches many). */
const ERROR_VALUES_MAX = 10;

/** A value as one short line: no control characters, spaces collapsed, at most ERROR_FIELD_MAX. */
function errorText(text: string): string {
  const flat = text
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > ERROR_FIELD_MAX ? `${flat.slice(0, ERROR_FIELD_MAX - 1)}…` : flat;
}

/**
 * A failed call's `errorPath` fields, as `path: value` joined by `; ` (a path's several values joined by
 * `, `), each value cut to ERROR_FIELD_MAX characters; undefined when the spec has none, the output isn't
 * JSON, or no path holds a value (null and empty text hold none). Nothing else of the output. Pure.
 */
export function errorFields(stdout: string, spec: OutputSpec): string | undefined {
  if (spec.errorPath === undefined) return undefined;
  const parsed = parseOutput(stdout, spec);
  if (!parsed) return undefined;
  const fields: string[] = [];
  for (const path of typeof spec.errorPath === "string" ? [spec.errorPath] : spec.errorPath) {
    const values = getAll(parsed.root, pathSegments(path))
      .slice(0, ERROR_VALUES_MAX)
      .map((v) => (v === null ? "" : typeof v === "string" ? v : JSON.stringify(v)))
      .filter((v) => v.trim() !== "");
    if (values.length === 0) continue;
    const text = errorText(values.join(", "));
    if (text !== "") fields.push(`${path}: ${text}`);
  }
  return fields.length > 0 ? fields.join("; ") : undefined;
}

/**
 * The text, number and boolean values at `paths` of a failed call's JSON output (from its first `{` or `[`
 * line with `jsonStart`), for `errorTokens` to look in; none when it isn't JSON. Never passed on. Pure.
 */
export function failureValues(stdout: string, paths: readonly string[], jsonStart: boolean): string[] {
  const start = jsonStart ? stdout.search(/^[[{]/m) : 0;
  let root: Json;
  try {
    root = JSON.parse(start > 0 ? stdout.slice(start) : stdout) as Json;
  } catch {
    return [];
  }
  return paths
    .flatMap((p) => getAll(root, pathSegments(p)).slice(0, ERROR_VALUES_MAX))
    .flatMap((v) =>
      typeof v === "string" ? [v] : typeof v === "number" || typeof v === "boolean" ? [String(v)] : [],
    );
}

// ---- timeseries_summary (owner decision 2026-12-01) ----
//
// A metric tool's raw JSON is a list of series, each with tags (or a metric name and tags) and its points
// (`dps: {timestamp: value}`, the OpenTSDB shape, or `[[timestamp, value], …]`). Summarised, it is a
// fraction of the size and fits the tool's cap however many points each series has: one row per series
// (its tags as compact `k=v`, the number of points, the first and last timestamps, mean, min, max and the
// last value), the highest mean first, then a total row (the sum across series at each timestamp), the
// series count, and a flag when the count equals the backend's series limit (the list may have been cut).

/** The default paths in a series, relative to it. */
const SERIES_DEFAULTS = { metric: "metric", tags: "tags", points: "dps" } as const;
/** The most characters a series label keeps. */
const LABEL_MAX = 120;

interface SeriesStats {
  n: number;
  first: number;
  last: number;
  mean: number;
  min: number;
  max: number;
  lastValue: number;
}

interface ParsedSeries {
  metric?: string;
  tags: Array<[string, string]>;
  /** Sorted by time; a repeated timestamp keeps its last value. */
  points: Array<[number, number]>;
  /** Points whose value is null or not a number, or whose timestamp can't be read. */
  skipped: number;
}

/** A point's value: a finite number, or a string holding one (`"12.5"`); anything else isn't a value. */
export function pointValue(v: Json | undefined): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

/** The series list at `seriesPath` (or the output itself); undefined when the output has none. */
function seriesList(root: Json, spec: OutputSpec): Json[] | undefined {
  if (spec.seriesPath)
    return getAll(root, pathSegments(spec.seriesPath)).flatMap((v) => (Array.isArray(v) ? v : [v]));
  if (root === null) return [];
  if (Array.isArray(root)) return root;
  // One series on its own: an object with points.
  const points = pathSegments(spec.pointsPath ?? SERIES_DEFAULTS.points);
  if (typeof root === "object" && getAll(root, points).length > 0) return [root];
  return undefined;
}

function parseSeries(s: Json, spec: OutputSpec): ParsedSeries {
  const metric = getAll(s, pathSegments(spec.metricPath ?? SERIES_DEFAULTS.metric))[0];
  const rawTags = getAll(s, pathSegments(spec.tagsPath ?? SERIES_DEFAULTS.tags))[0];
  const tags: Array<[string, string]> = [];
  if (rawTags !== null && typeof rawTags === "object" && !Array.isArray(rawTags))
    for (const [k, v] of Object.entries(rawTags))
      if (v !== null && typeof v !== "object") tags.push([k, String(v)]);
  tags.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const raw = getAll(s, pathSegments(spec.pointsPath ?? SERIES_DEFAULTS.points))[0];
  const pairs: Array<[Json | undefined, Json | undefined]> = [];
  if (Array.isArray(raw)) {
    for (const p of raw) pairs.push(Array.isArray(p) ? [p[0], p[1]] : [undefined, undefined]);
  } else if (raw !== null && raw !== undefined && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) pairs.push([k, v]);
  }
  const byTime = new Map<number, number>();
  let skipped = 0;
  for (const [t, v] of pairs) {
    const at = toTime(t, spec.timeUnit);
    const value = pointValue(v);
    if (at === undefined || value === undefined) {
      skipped++;
      continue;
    }
    byTime.set(at, value);
  }
  return {
    ...(typeof metric === "string" || typeof metric === "number" ? { metric: String(metric) } : {}),
    tags,
    points: [...byTime].sort((a, b) => a[0] - b[0]),
    skipped,
  };
}

function statsOf(points: ReadonlyArray<[number, number]>): SeriesStats | undefined {
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return undefined;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const [, v] of points) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return {
    n: points.length,
    first: first[0],
    last: last[0],
    mean: sum / points.length,
    min,
    max,
    lastValue: last[1],
  };
}

/** The most common gap between a series' consecutive points (its interval), in ms; none below 2 points. */
function stepOf(points: ReadonlyArray<[number, number]>): number | undefined {
  const gaps = new Map<number, number>();
  for (let i = 1; i < points.length; i++) {
    const g = (points[i] as [number, number])[0] - (points[i - 1] as [number, number])[0];
    gaps.set(g, (gaps.get(g) ?? 0) + 1);
  }
  let best: number | undefined;
  let count = 0;
  for (const [g, c] of gaps)
    if (c > count || (c === count && best !== undefined && g < best)) {
      best = g;
      count = c;
    }
  return best;
}

/** 60000 → "1m", 30000 → "30s", 5400000 → "90m". */
export function stepText(ms: number): string {
  for (const [unit, size] of [
    ["d", 86_400_000],
    ["h", 3_600_000],
    ["m", 60_000],
    ["s", 1000],
  ] as const)
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  return `${ms}ms`;
}

/** A value for the table: whole numbers as they are, others to 4 significant digits (whole from 1000). */
export function num(v: number): string {
  if (Number.isInteger(v)) return String(v);
  if (Math.abs(v) >= 1000) return String(Math.round(v));
  return String(Number(v.toPrecision(4)));
}

/** A label cell: no line breaks or control characters, `|` escaped for the table, at most LABEL_MAX. */
function cell(text: string): string {
  const flat = text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
  const clipped = flat.length > LABEL_MAX ? `${flat.slice(0, LABEL_MAX - 1)}…` : flat;
  return clipped.replace(/\|/g, "\\|");
}

/** Times as the table shows them: the date once in the heading when every time is on one UTC day. */
function timeFormat(times: readonly number[]): {
  heading: (a: number, b: number) => string;
  at: (t: number) => string;
} {
  const seconds = times.some((t) => Math.floor(t / 1000) % 60 !== 0);
  const clock = (t: number) => new Date(t).toISOString().slice(11, seconds ? 19 : 16);
  const date = (t: number) => new Date(t).toISOString().slice(0, 10);
  const day = times[0] === undefined ? undefined : date(times[0]);
  if (day !== undefined && times.every((t) => date(t) === day))
    return { heading: (a, b) => `${day} ${clock(a)} → ${clock(b)} UTC`, at: clock };
  const full = (t: number) => `${date(t)} ${clock(t)}`;
  return { heading: (a, b) => `${full(a)} → ${full(b)} UTC`, at: full };
}

/** A list of time series as one compact table (see above). Pure. */
export function timeseriesSummary(root: Json, spec: OutputSpec, seriesLimit?: number): Shaped {
  const list = seriesList(root, spec);
  if (list === undefined)
    return { ok: false, reason: "the output isn't a list of series (set output.seriesPath)" };
  const head = "[timeseries_summary]";
  if (list.length === 0)
    return {
      ok: true,
      text: `${head} No series: nothing matched. Check the metric name, the filters and the time window.\n`,
    };
  const series = list.map((s) => parseSeries(s, spec));
  const metrics = new Set(series.map((s) => s.metric ?? ""));
  const oneMetric = metrics.size === 1 ? [...metrics][0] : undefined;
  // Tags every series shares go in the heading once.
  const common =
    series.length > 1
      ? (series[0] as ParsedSeries).tags.filter(([k, v]) =>
          series.every((s) => s.tags.some(([k2, v2]) => k2 === k && v2 === v)),
        )
      : [];
  const isCommon = (k: string, v: string) => common.some(([ck, cv]) => ck === k && cv === v);
  const labelOf = (s: ParsedSeries) => {
    const parts = [
      ...(oneMetric === undefined && s.metric ? [s.metric] : []),
      ...s.tags.filter(([k, v]) => !isCommon(k, v)).map(([k, v]) => `${k}=${v}`),
    ];
    return parts.length > 0 ? cell(parts.join(" ")) : "(no other tags)";
  };
  const rows = series.map((s) => ({ label: labelOf(s), stats: statsOf(s.points), s }));
  const withPoints: Array<{ label: string; stats: SeriesStats; s: ParsedSeries }> = [];
  const empty: string[] = [];
  for (const r of rows)
    if (r.stats) withPoints.push({ label: r.label, stats: r.stats, s: r.s });
    else empty.push(r.label);
  const skipped = series.reduce((n, s) => n + s.skipped, 0);
  const unless = spec.reduceUnless ? reduceUnlessParts(spec.reduceUnless) : undefined;
  const limitArg = typeof spec.seriesLimit === "string" ? spec.seriesLimit : undefined;
  const cut =
    seriesLimit !== undefined && series.length === seriesLimit
      ? `Possibly cut: ${grouped(series.length)} series is the query's series limit, so more may exist and the total may miss them. ${
          limitArg ? `Raise \`${limitArg}\`` : "Add a top-N"
        } or narrow the filters.`
      : undefined;
  const listed = (labels: readonly string[], n: number) =>
    `${labels.slice(0, n).join("; ")}${labels.length > n ? `; +${labels.length - n} more` : ""}`;

  const heading = oneMetric ? [`metric ${cell(oneMetric)}`] : [];
  if (withPoints.length === 0) {
    const lines = [
      `${[head, ...heading].join(" ")} ${grouped(series.length)} series, none with a point (every point was null, missing or unreadable): ${listed(empty, 10)}.`,
    ];
    if (cut) lines.push(cut);
    return { ok: true, text: `${lines.join("\n")}\n` };
  }

  // The total: the sum across series at each timestamp.
  const sums = new Map<number, number>();
  for (const r of withPoints) for (const [t, v] of r.s.points) sums.set(t, (sums.get(t) ?? 0) + v);
  const total = statsOf([...sums].sort((a, b) => a[0] - b[0])) as SeriesStats;
  const fmt = timeFormat(withPoints.flatMap((r) => [r.stats.first, r.stats.last]));
  const steps = [...new Set(withPoints.flatMap((r) => stepOf(r.s.points) ?? []).filter((x) => x > 0))].sort(
    (a, b) => a - b,
  );
  heading.push(fmt.heading(total.first, total.last));
  if (steps.length === 1) heading.push(`step ${stepText(steps[0] as number)}`);
  if (common.length > 0)
    heading.push(`on every series: ${cell(common.map(([k, v]) => `${k}=${v}`).join(" "))}`);

  withPoints.sort(
    (a, b) => b.stats.mean - a.stats.mean || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0),
  );
  const shown = withPoints.slice(0, spec.top);
  const row = (label: string, st: SeriesStats) =>
    `| ${label} | ${st.n} | ${fmt.at(st.first)} | ${fmt.at(st.last)} | ${num(st.mean)} | ${num(st.min)} | ${num(st.max)} | ${num(st.lastValue)} |`;
  const lines = [
    `${head} ${heading.join(" · ")}`,
    "| series | n | first | last | mean | min | max | last value |",
    "|---|---|---|---|---|---|---|---|",
    ...shown.map((r) => row(r.label, r.stats)),
  ];
  if (series.length > 1)
    lines.push(row(`total (sum of ${grouped(withPoints.length)} series per timestamp)`, total));
  lines.push(
    `Series: ${grouped(series.length)}${shown.length < withPoints.length ? `, ${grouped(shown.length)} shown` : ""}.`,
  );
  if (cut) lines.push(cut);
  if (shown.length < withPoints.length)
    lines.push(
      `${grouped(withPoints.length - shown.length)} more series not shown (lower means; the total includes them). Narrow the filters to see them${
        unless ? `, or pass \`${unless.name}: ${unless.values[0]}\` for every series' points` : ""
      }.`,
    );
  if (empty.length > 0) lines.push(`No points in ${grouped(empty.length)} series: ${listed(empty, 5)}.`);
  if (skipped > 0) lines.push(`${grouped(skipped)} null or unreadable points left out.`);
  if (steps.length > 1)
    lines.push(
      `The series report at different intervals (${steps.map(stepText).join(", ")}): the total adds whichever series have a point at each timestamp.`,
    );
  return { ok: true, text: `${lines.join("\n")}\n` };
}

/**
 * The series list with the reducer skipped (`reduceUnless`): each series as one compact JSON line, so the
 * cap cuts whole series; the output as one line when it has no list.
 */
function seriesLines(root: Json, spec: OutputSpec): Shaped {
  const list = seriesList(root, spec);
  if (list === undefined) return { ok: true, text: `${JSON.stringify(root)}\n` };
  const head = `[timeseries_summary skipped: raw points] ${grouped(list.length)} series, one per line.`;
  return { ok: true, text: `${[head, ...list.map((s) => JSON.stringify(s))].join("\n")}\n` };
}
