// A typed-tool call's time window (T17, docs/m0/walkthroughs/evals.md §2.5, G4): the manifest's `window`
// names the arguments; the Recorder stores the resolved `{start, end}` so the replay's Matcher can tell
// whether a recording covers a later request. Pure.
import type { ToolSpec } from "../manifests/schema.ts";
import { durationSeconds } from "../manifests/values.ts";

export interface ResolvedWindow {
  /** ISO 8601 with an offset: the tool's declared zone, else this machine's. */
  start: string;
  end: string;
}

const OFFSET = /^([+-])(\d{2}):(\d{2})$/;
/** Text that names its own zone: a `Z` or an offset at the end. */
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const LOCAL = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const EPOCH = /^\d{9,16}$/;

/** Minutes east of UTC for an offset text; undefined for none. */
function offsetMinutes(zone: string | undefined): number | undefined {
  if (zone === undefined) return undefined;
  if (zone === "Z") return 0;
  const m = OFFSET.exec(zone);
  if (!m) return undefined;
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -v : v;
}

/** `d` as ISO 8601 at `offset` minutes east of UTC, with that offset: `2026-11-18T14:02:00-05:00`. */
export function isoWithOffset(d: Date, offset: number): string {
  const shifted = new Date(d.getTime() + offset * 60_000).toISOString().replace(/\.\d{3}Z$/, "");
  if (offset === 0) return `${shifted}Z`;
  const a = Math.abs(offset);
  const sign = offset < 0 ? "-" : "+";
  return `${shifted}${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

/** An absolute window bound: ISO text (its own zone, or `zone`), a date, or epoch seconds or ms. */
export function instant(v: string | number, zone: number): Date | undefined {
  if (typeof v === "number") return epoch(v);
  const t = v.trim();
  if (EPOCH.test(t)) return epoch(Number(t));
  if (HAS_ZONE.test(t)) {
    const ms = Date.parse(t);
    return Number.isNaN(ms) ? undefined : new Date(ms);
  }
  const local = LOCAL.exec(t) ?? (DATE_ONLY.test(t) ? [t, t, "00:00"] : null);
  if (!local) return undefined;
  const ms = Date.parse(`${local[1]}T${local[2]}Z`);
  return Number.isNaN(ms) ? undefined : new Date(ms - zone * 60_000);
}

function epoch(n: number): Date | undefined {
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Date(n < 1e11 ? n * 1000 : n);
}

/**
 * Seconds in a window argument's validated value: an int or a duration (seconds, the audit form), or an
 * enum value that reads as a duration (`1h`). Undefined for anything else.
 */
export function windowSeconds(v: string | number | undefined): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : undefined;
  if (typeof v !== "string") return undefined;
  return durationSeconds(v.trim());
}

const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86_400 } as const;

/** The arguments a tool's `window` names: left out when the Matcher compares the rest. */
export function windowArgNames(tool: Pick<ToolSpec, "window">): Set<string> {
  const w = tool.window;
  if (!w) return new Set();
  return new Set([w.last, w.startAgo, w.endAgo, w.start, w.end].filter((n) => n !== undefined));
}

/**
 * The call's window from its validated arguments (durations in seconds): absolute when its `start`
 * argument is there; a past one, `[at − startAgo, at − endAgo]`, when the tool declares that pair; else
 * relative, `[at − last, at]`. Undefined when the tool declares none, or the call carries neither, or a
 * bound doesn't read as a time.
 */
export function resolveWindow(
  tool: Pick<ToolSpec, "window">,
  args: Readonly<Record<string, string | number>>,
  at: Date,
): ResolvedWindow | undefined {
  const w = tool.window;
  if (!w) return undefined;
  const declared = offsetMinutes(w.zone);
  const shown = declared ?? -at.getTimezoneOffset();
  const show = (d: Date) => isoWithOffset(d, shown);
  const start = w.start === undefined ? undefined : args[w.start];
  if (start !== undefined) {
    const s = instant(start, declared ?? 0);
    const endArg = w.end === undefined ? undefined : args[w.end];
    const e = endArg === undefined ? at : instant(endArg, declared ?? 0);
    if (!s || !e || e.getTime() < s.getTime()) return undefined;
    return { start: show(s), end: show(e) };
  }
  if (w.startAgo !== undefined && w.endAgo !== undefined) {
    const from = windowSeconds(args[w.startAgo]);
    const to = windowSeconds(args[w.endAgo]);
    if (from === undefined || to === undefined || from <= to) return undefined;
    return {
      start: show(new Date(at.getTime() - from * 1000)),
      end: show(new Date(at.getTime() - to * 1000)),
    };
  }
  const raw = w.last === undefined ? undefined : args[w.last];
  const unit = typeof raw === "number" && w.lastUnit ? UNIT_SECONDS[w.lastUnit] : 1;
  const base = windowSeconds(raw);
  const last = base === undefined ? undefined : base * unit;
  if (last === undefined || last <= 0) return undefined;
  return { start: show(new Date(at.getTime() - last * 1000)), end: show(at) };
}
