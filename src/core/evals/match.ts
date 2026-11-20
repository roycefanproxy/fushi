// The Matcher (T17, docs/m0/walkthroughs/evals.md §2.5): a replayed typed-tool call is answered from the
// case's recordings: (1) exact: the same tool, the same validated args and the same resolved window;
// (2) cover: the same args apart from the window ones, and a recording whose window holds the requested
// one (the narrowest, then the newest capture); (3) a miss, "not recorded for this eval", a coverage gap
// and never a policy or correctness fault. Tools that declare no window match by step 1 only. Never
// served: `tool: null`, `serve: false`, `artifact`, `stale` (and user-level, which is never recorded), and
// no hindsight (owner, 2026-11-16): a recording whose window ends more than HINDSIGHT_SLACK_MS after the
// replay's now, since FUSHI couldn't have seen that data when it was asked; for a tool that reads a moving
// ref (`fresh`, repo-clones.md §2.6), a recording captured more than that slack after the replay's now. Pure.
import { canonicalJson } from "../canonical.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import type { Recording } from "./recordings.ts";
import { isoWithOffset, type ResolvedWindow, windowArgNames } from "./window.ts";

/** How far past the replay's now a recording's window may end: a capture taken a minute late still counts. */
export const HINDSIGHT_SLACK_MS = 2 * 60_000;

/**
 * A requested window as a live tool would answer it at `now`: one that ends later is cut to end now (a tool
 * can't return the future), in the window's own offset; one that starts at or after now has no data.
 */
export function clampToNow(window: ResolvedWindow | undefined, now: Date): ResolvedWindow | undefined {
  if (!window || Date.parse(window.end) <= now.getTime()) return window;
  if (Date.parse(window.start) >= now.getTime()) return undefined;
  const m = /([+-])(\d{2}):(\d{2})$/.exec(window.end);
  const offset = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return { start: window.start, end: isoWithOffset(now, offset) };
}

export type Match = { kind: "exact" | "covered"; rec: Recording } | { kind: "miss" };

function without(args: Readonly<Record<string, string | number>>, names: ReadonlySet<string>): string {
  return canonicalJson(Object.fromEntries(Object.entries(args).filter(([k]) => !names.has(k))));
}

const seconds = (ms: number) => Math.floor(ms / 1000);

/** The recording that answers a call, by the three steps. */
export function matchCall(
  recordings: readonly Recording[],
  tool: Pick<ToolSpec, "name" | "window"> & { fresh?: string | undefined },
  args: Readonly<Record<string, string | number>>,
  window: ResolvedWindow | undefined,
  /** The replay's now: a recording that ends later than it (plus the slack) is never served. */
  now?: Date,
): Match {
  const limit = now ? now.getTime() + HINDSIGHT_SLACK_MS : Number.POSITIVE_INFINITY;
  // A branch's tip captured later than the replay's now is one FUSHI couldn't have seen (no capture time:
  // not served).
  const seenBy = (r: Recording) =>
    tool.fresh === undefined || !now || (r.capturedAt !== undefined && Date.parse(r.capturedAt) <= limit);
  const usable = recordings.filter(
    (r) =>
      r.unserved === undefined &&
      r.tool === tool.name &&
      (r.window === undefined || r.window.end <= limit) &&
      seenBy(r),
  );
  const names = windowArgNames(tool);
  const want = window ? { start: Date.parse(window.start), end: Date.parse(window.end) } : undefined;
  if (!tool.window || !want) {
    // No window to reason about: only the very same arguments.
    const full = canonicalJson(args);
    const hit = newest(usable.filter((r) => canonicalJson(r.args) === full));
    return hit ? { kind: "exact", rec: hit } : { kind: "miss" };
  }
  const rest = without(args, names);
  const same = usable.filter((r) => r.window !== undefined && without(r.args, names) === rest);
  const exact = newest(
    same.filter(
      (r) =>
        seconds(r.window?.start ?? 0) === seconds(want.start) &&
        seconds(r.window?.end ?? 0) === seconds(want.end),
    ),
  );
  if (exact) return { kind: "exact", rec: exact };
  const covering = same
    .filter((r) => (r.window?.start ?? 0) <= want.start && (r.window?.end ?? 0) >= want.end)
    .sort((a, b) => span(a) - span(b) || captured(b) - captured(a));
  const best = covering[0];
  return best ? { kind: "covered", rec: best } : { kind: "miss" };
}

const span = (r: Recording) => (r.window ? r.window.end - r.window.start : Number.POSITIVE_INFINITY);
const captured = (r: Recording) => (r.capturedAt ? Date.parse(r.capturedAt) || 0 : 0);

function newest(rs: Recording[]): Recording | undefined {
  return [...rs].sort((a, b) => captured(b) - captured(a))[0];
}

/** A call the recordings couldn't answer: what `fill` would run, and what the report lists. */
export interface Gap {
  tool: string;
  args: Record<string, string | number>;
  window?: ResolvedWindow;
}

export interface CoverageSummary {
  exact: number;
  covered: number;
  missed: number;
  gaps: Gap[];
}

/** Coverage = (exact + covered) ÷ (exact + covered + missed); validation refusals don't count. */
export class Coverage {
  exact = 0;
  covered = 0;
  missed = 0;
  readonly gaps: Gap[] = [];

  add(m: Match, gap: Gap): void {
    if (m.kind === "exact") this.exact++;
    else if (m.kind === "covered") this.covered++;
    else this.miss(gap);
  }

  miss(gap: Gap): void {
    this.missed++;
    this.gaps.push(gap);
  }

  summary(): CoverageSummary {
    return { exact: this.exact, covered: this.covered, missed: this.missed, gaps: [...this.gaps] };
  }
}

/** The share answered, 0..1; undefined when no typed tool was called. */
export function coverageRatio(c: Pick<CoverageSummary, "exact" | "covered" | "missed">): number | undefined {
  const n = c.exact + c.covered + c.missed;
  return n === 0 ? undefined : (c.exact + c.covered) / n;
}
