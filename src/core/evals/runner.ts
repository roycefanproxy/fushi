// The Replay runner (T17, docs/m0/walkthroughs/evals.md §2.4, §2.5): the session manager's `runTool` in an
// eval replay. No typed tool runs: a call is validated with `buildCall` at the virtual now (a bad argument
// is refused as live, with its audit row), its window resolved against that now, and the Matcher answers
// from the case's recordings through the tool's current shaping and cap. A recorded failure or timeout is
// served as that failure; a miss fails "not recorded for this eval" and is a coverage gap. Every call
// writes its `tool.call` row on the replay's own registry, as the live runner does.
import type { AuditLog } from "../audit/index.ts";
import { hasAliases } from "../manifests/aliases.ts";
import { aliasNote, type BuiltCall, buildCall } from "../manifests/build.ts";
import { type RunOptions, serveRecorded, TOOL_AUDIT_KIND, type ToolResult } from "../manifests/run.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import { type Coverage, clampToNow, type Gap, type Match, matchCall } from "./match.ts";
import { COARSE_NOTE, type Recording } from "./recordings.ts";
import { resolveWindow } from "./window.ts";

/** One typed call the replay answered (or didn't), for the transcript and the judge's notes. */
export interface ReplayCall {
  tool: string;
  args: Record<string, string | number>;
  match: Match["kind"] | "refused";
  recording?: string;
  coarse?: boolean;
  at: string;
}

export interface ReplayRunnerOptions {
  recordings: () => readonly Recording[];
  now: () => Date;
  coverage: Coverage;
  audit: Pick<AuditLog, "write">;
  onCall?: (c: ReplayCall) => void;
}

const REASON_STDERR_CHARS = 1000;

export function replayRunner(o: ReplayRunnerOptions) {
  return async (tool: ToolSpec, rawArgs: unknown, options: RunOptions): Promise<ToolResult> => {
    const now = o.now();
    if (options.aliases && hasAliases(tool.args)) await options.aliases.refresh().catch(() => undefined);
    const built = buildCall(tool, rawArgs, {
      repos: options.repos,
      now,
      ...(options.aliases ? { aliases: options.aliases } : {}),
    });
    if (!built.ok) {
      o.audit.write({
        actor: options.actor,
        kind: TOOL_AUDIT_KIND,
        decision: "refused",
        reason: built.reason,
        refs: { tool: tool.name, dataClass: tool.dataClass, replay: "refused" },
      });
      o.onCall?.({ tool: tool.name, args: {}, match: "refused", at: now.toISOString() });
      return result(tool, { outcome: "refused", reason: built.reason });
    }
    // As a live tool would answer at the replay's now: a window ending later is cut to end now.
    const window = clampToNow(resolveWindow(tool, built.args, now), now);
    const gap: Gap = { tool: tool.name, args: built.args, ...(window ? { window } : {}) };
    const m: Match =
      tool.dataClass === "user-level"
        ? { kind: "miss" }
        : matchCall(o.recordings(), tool, built.args, window, now);
    o.coverage.add(m, gap);
    o.onCall?.({
      tool: tool.name,
      args: built.args,
      match: m.kind,
      ...(m.kind === "miss" ? {} : { recording: m.rec.file, ...(m.rec.coarse ? { coarse: true } : {}) }),
      at: now.toISOString(),
    });
    if (m.kind === "miss") {
      const reason = `not recorded for this eval: ${tool.name} ${JSON.stringify(built.args)}`;
      o.audit.write({
        actor: options.actor,
        kind: TOOL_AUDIT_KIND,
        decision: "failed",
        reason: "not recorded for this eval",
        refs: { tool: tool.name, dataClass: tool.dataClass, args: built.args, replay: "miss" },
      });
      return result(tool, { outcome: "failed", reason });
    }
    const r = serve(built, m.rec, m.kind === "covered");
    o.audit.write({
      actor: options.actor,
      kind: TOOL_AUDIT_KIND,
      decision: r.outcome,
      ...(r.reason ? { reason: r.reason.slice(0, 200) } : {}),
      refs: {
        tool: tool.name,
        dataClass: tool.dataClass,
        args: built.args,
        replay: m.kind,
        recording: m.rec.file,
        exitCode: r.exitCode,
        timedOut: r.timedOut,
        truncated: r.truncated,
      },
    });
    return r;
  };
}

function result(tool: ToolSpec, r: { outcome: ToolResult["outcome"]; reason: string }): ToolResult {
  return {
    tool: tool.name,
    dataClass: tool.dataClass,
    outcome: r.outcome,
    text: "",
    truncated: false,
    exitCode: null,
    timedOut: false,
    reason: r.reason,
  };
}

/** A recording as the session is served it: its failure as recorded, or its output shaped and capped now. */
function serve(call: BuiltCall, rec: Recording, covered: boolean): ToolResult {
  const base: ToolResult = {
    tool: call.tool,
    dataClass: call.dataClass,
    outcome: "ok",
    text: "",
    truncated: false,
    exitCode: rec.exitCode,
    timedOut: rec.timedOut,
  };
  const notes: string[] = [];
  // As the live runner says it: the aliases first, then the shaping's note.
  const aliases = aliasNote(call.aliased);
  if (covered && rec.windowText) notes.push(`recorded for ${rec.windowText.start} to ${rec.windowText.end}`);
  if (rec.coarse) notes.push(COARSE_NOTE);
  const stderr = call.output?.reduce ? "" : rec.stderr.trim().slice(0, REASON_STDERR_CHARS);
  const failed = (summary: string): ToolResult => ({
    ...base,
    outcome: rec.timedOut ? "timedOut" : "failed",
    reason: `${stderr === "" ? summary : `${summary}: ${stderr}`}${aliases ? ` (${aliases})` : ""}`,
    ...(notes.length > 0 || aliases ? { note: [aliases, ...notes].filter(Boolean).join("; ") } : {}),
  });
  if (rec.timedOut) return failed(`timed out after ${call.timeoutMs} ms and was killed`);
  if (rec.exitCode === null) return failed("killed by a signal");
  if (!call.okExitCodes.includes(rec.exitCode)) return failed(`exited with code ${rec.exitCode}`);
  const shaped = serveRecorded(call, rec.stdout, rec.served);
  if ("failed" in shaped) return failed(shaped.failed);
  if (shaped.note !== undefined) notes.unshift(shaped.note);
  if (aliases !== undefined) notes.unshift(aliases);
  return {
    ...base,
    text: shaped.text,
    truncated: shaped.truncated,
    ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
  };
}
