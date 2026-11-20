// `fushi eval fill <case>` (T17, docs/m0/walkthroughs/evals.md §1b step 7): a case's coverage gaps, as the
// last run that replayed it recorded them, run now through the REAL manifest runner while the data still
// exists, each result written into the folder the case reads its recordings from. The owner's own act from
// the console, and the only phase B path that runs a real tool: nothing but a case's recorded gaps is ever
// run. A gap's window is asked for as the tool can take it now: absolute (`start`/`end`), or as
// `startAgo`/`endAgo` from now; a tool that takes only a relative window ending now can't reach a past one
// and is skipped, saying so. Historical (capture) cases too (owner, 2026-11-16): there a tool with no window
// declaration is skipped, since a call now would answer with today's data, not the incident's. A call that
// doesn't come back ok (data past retention, a refusal) is never saved: the replay would serve the failure.
import type { AuditLog } from "../audit/index.ts";
import type { ResolvedRepo } from "../config/schema.ts";
import type { RunOptions, RunRecord, runTool } from "../manifests/run.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import { checkValue, durationSeconds } from "../manifests/values.ts";
import { type Gap, HINDSIGHT_SLACK_MS } from "./match.ts";
import { recordingOf } from "./recorder.ts";
import type { RunReport } from "./report.ts";
import { type EvalStore, EvalStoreError } from "./store.ts";
import { isoWithOffset } from "./window.ts";

export interface FillResult {
  caseId: string;
  run: string;
  filled: Array<{ tool: string; file: string; outcome: string }>;
  skipped: Array<{ tool: string; reason: string }>;
}

export interface FillOptions {
  store: EvalStore;
  tools: () => readonly ToolSpec[];
  repos: () => readonly ResolvedRepo[];
  audit: Pick<AuditLog, "write">;
  /** The real manifest runner and its options (secrets, the sandbox): the live runner. */
  runTool: typeof runTool;
  runOptions: () => Omit<RunOptions, "record" | "actor" | "audit" | "repos">;
  now?: () => Date;
}

/** The gaps the latest run that replayed `caseId` recorded for it, merged. */
export function recordedGaps(store: EvalStore, caseId: string): { run: string; gaps: Gap[] } | undefined {
  for (const run of [...store.runs()].reverse()) {
    const r = store.readRunJson<RunReport>(run, "report.json");
    if (!r?.variants.some((v) => v.caseId === caseId)) continue;
    const seen = new Set<string>();
    const gaps: Gap[] = [];
    for (const v of r.variants)
      if (v.caseId === caseId)
        for (const g of v.coverage.gaps) {
          const k = `${g.tool} ${JSON.stringify(g.args)} ${g.window?.start ?? ""}`;
          if (seen.has(k)) continue;
          seen.add(k);
          gaps.push(g);
        }
    return { run, gaps };
  }
  return undefined;
}

const zoneMinutes = (zone: string | undefined): number => {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(zone ?? "");
  if (!m) return 0;
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -v : v;
};

/** A gap's arguments as the tool takes them now, for its recorded window; a reason when it can't. */
export function argsNow(
  spec: ToolSpec,
  gap: Gap,
  now: Date,
): { ok: true; args: Record<string, unknown> } | { ok: false; reason: string } {
  const args: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(gap.args))
    args[k] = spec.args[k]?.type === "duration" && typeof v === "number" ? `${v}s` : v;
  const w = spec.window;
  if (!w || !gap.window) return { ok: true, args };
  const start = Date.parse(gap.window.start);
  const end = Date.parse(gap.window.end);
  if (w.start !== undefined) {
    const zone = zoneMinutes(w.zone);
    // The first time form the argument accepts: ISO with the offset, then the zone's local text with a
    // space or a `T` (a pack's `YYYY-MM-DD HH:MM:SS` pattern), then epoch seconds (live: ISO alone was
    // refused by every pattern-typed window argument).
    const as = (name: string, t: number): string | number => {
      const a = spec.args[name];
      if (a?.type === "int") return Math.floor(t / 1000);
      const iso = isoWithOffset(new Date(t), zone);
      const local = iso.slice(0, 19);
      const forms = [iso, local.replace("T", " "), local, String(Math.floor(t / 1000))];
      return (a ? forms.find((f) => checkValue(a, f).ok) : undefined) ?? iso;
    };
    args[w.start] = as(w.start, start);
    if (w.end !== undefined) args[w.end] = as(w.end, end);
    if (w.last !== undefined) delete args[w.last];
    return { ok: true, args };
  }
  if (w.startAgo !== undefined && w.endAgo !== undefined) {
    const from = Math.ceil((now.getTime() - start) / 60_000);
    const to = Math.floor((now.getTime() - end) / 60_000);
    if (to < 0) return { ok: false, reason: "its window hasn't ended yet" };
    const pick = (name: string, minutes: number, up: boolean): string | undefined => {
      const a = spec.args[name];
      if (a?.type === "duration") return `${Math.max(up ? 1 : 0, minutes) || 1}m`;
      if (a?.type !== "enum") return undefined;
      const vals = a.values.map((v) => ({ v, s: durationOf(v) })).filter((x) => x.s !== undefined) as Array<{
        v: string;
        s: number;
      }>;
      const want = minutes * 60;
      const ok = up
        ? vals.filter((x) => x.s >= want).sort((x, y) => x.s - y.s)
        : vals.filter((x) => x.s <= want).sort((x, y) => y.s - x.s);
      return ok[0]?.v;
    };
    const s = pick(w.startAgo, from, true);
    const e = pick(w.endAgo, to, false);
    if (s === undefined || e === undefined)
      return {
        ok: false,
        reason: `its ${w.startAgo}/${w.endAgo} values can't reach back to ${gap.window.start}`,
      };
    // The chosen end must not run past the gap's: the replay never serves data from after its now, and a
    // coarse "ago" value would (live: a 24h gap filled as 168h–72h ran three days past the incident).
    const endAt = now.getTime() - (durationOf(e) ?? 0) * 1000;
    if (endAt > end + HINDSIGHT_SLACK_MS)
      return {
        ok: false,
        reason: `its ${w.startAgo}/${w.endAgo} values can't end by ${gap.window.end} without running past it`,
      };
    args[w.startAgo] = s;
    args[w.endAgo] = e;
    return { ok: true, args };
  }
  if (now.getTime() - end > 5 * 60_000)
    return {
      ok: false,
      reason: `${spec.name} takes only a window ending now, so it can't ask for ${gap.window.start} to ${gap.window.end}`,
    };
  return { ok: true, args };
}

function durationOf(v: string): number | undefined {
  return durationSeconds(v);
}

/** Runs a case's recorded gaps through the real runner; nothing else. */
export async function fillCase(o: FillOptions, caseId: string): Promise<FillResult> {
  const c = o.store.readCase(caseId);
  const found = recordedGaps(o.store, caseId);
  if (!found) throw new EvalStoreError(`no run has replayed ${caseId} yet, so it has no recorded gaps`);
  if (found.gaps.length === 0) throw new EvalStoreError(`${caseId} had no gaps in run ${found.run}`);
  const now = o.now?.() ?? new Date();
  const result: FillResult = { caseId, run: found.run, filled: [], skipped: [] };
  for (const gap of found.gaps) {
    const spec = o.tools().find((t) => t.name === gap.tool);
    if (!spec) {
      result.skipped.push({ tool: gap.tool, reason: "no such tool loads now" });
      continue;
    }
    if (spec.dataClass === "user-level") {
      result.skipped.push({ tool: gap.tool, reason: "user-level data is never recorded" });
      continue;
    }
    if (spec.window && !gap.window) {
      result.skipped.push({
        tool: gap.tool,
        reason: "its window couldn't be told from the call, so a fill now would answer for the wrong time",
      });
      continue;
    }
    if (c.source === "capture" && !spec.window) {
      result.skipped.push({
        tool: gap.tool,
        reason: "it declares no window: a call now would answer with today's data, not the incident's",
      });
      continue;
    }
    const a = argsNow(spec, gap, now);
    if (!a.ok) {
      result.skipped.push({ tool: gap.tool, reason: a.reason });
      continue;
    }
    let rec: RunRecord | undefined;
    const r = await o.runTool(spec, a.args, {
      ...o.runOptions(),
      repos: { repos: [...o.repos()] },
      audit: o.audit,
      actor: "console",
      record: (x) => {
        rec = x;
      },
    });
    if (!rec || r.outcome !== "ok") {
      result.skipped.push({
        tool: gap.tool,
        reason: `not saved: the call was ${r.outcome}${r.reason ? ` (${r.reason})` : ""}`,
      });
      continue;
    }
    const json = recordingOf(
      spec,
      { sessionId: "eval-fill", episodeId: caseId, profile: "owner", chatKind: "dm", turn: {} },
      rec,
    );
    const file = o.store.writeCaseRecording(c, spec.name, `${JSON.stringify(json, null, 2)}\n`);
    result.filled.push({ tool: gap.tool, file: file.split("/").pop() as string, outcome: r.outcome });
  }
  o.audit.write({
    actor: "console",
    kind: "eval.fill",
    decision: "ran",
    refs: { caseId, run: found.run, filled: result.filled.length, skipped: result.skipped.length },
  });
  return result;
}
