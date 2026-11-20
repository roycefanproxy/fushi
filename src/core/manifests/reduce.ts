// Output shaping for manifest tools (skills and packs, owner decision 2026-11-14: no upstream changes).
// fushid parses a tool's JSON output and passes on only what the manifest's `output` says:
//
//   reduce: log_signatures   log entries become signatures: numbers, hex, UUIDs, long IDs and quoted values
//                          replaced by `<*>`, grouped with counts, first and last seen and the top locations.
//                          Only the signatures reach the session; a raw line never does.
//   project: [paths]       keeps only these JSON paths
//   drop: [paths]          removes these JSON paths (e.g. operator names)
//
// Paths are keys and `*` (`a.b[*].c`), and `[field=value]` picks the items of a list whose `field` is
// `value`, for logs that come as key/value pairs (`messages[key=_msg].value`). Pure: no I/O. Output that
// isn't JSON passes nothing on.
import type { OutputSpec } from "./schema.ts";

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

/** Applies a tool's `output` to its stdout. */
export function shapeOutput(stdout: string, spec: OutputSpec): Shaped {
  let root: Json;
  // Live: a CLI's config SDK logs to stdout before its JSON; those lines are dropped, never passed on.
  const start = spec.jsonStart ? stdout.search(/^[[{]/m) : 0;
  try {
    root = JSON.parse(start > 0 ? stdout.slice(start) : stdout) as Json;
  } catch {
    return { ok: false, reason: "the tool's output isn't JSON, so nothing from it is passed on" };
  }
  if (spec.project) root = projectPaths(root, spec.project);
  for (const d of spec.drop ?? []) root = dropPath(root, pathSegments(d));
  if (spec.reduce === "log_signatures") return logSignatures(root, spec);
  return { ok: true, text: `${JSON.stringify(root, null, 2)}\n` };
}
