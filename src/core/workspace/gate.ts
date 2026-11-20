// The Gate (walkthrough docs/m0/walkthroughs/repo-clones.md §2.3, G5): before any typed tool with a `repo`
// argument runs, its repo's clone must hold the call's commits (fetched when missing) and, for a tool that
// declares `fresh`, have been fetched recently enough. It sits in the runner's callers (the session manager,
// the scheduler's checks, the desk's approved actions), never in the generic runner, so an eval replay, which
// swaps the runner out, never fetches. Its note goes in the result's `note`, never in the served text.
import type { ToolResult } from "../manifests/run.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import { durationSeconds } from "../manifests/values.ts";
import type { Clones, GateNeed, GateResult } from "./clones.ts";

const COMMIT = /^[0-9a-fA-F]{40}$/;

/** The repo a call reads and what it needs from its clone; undefined for a tool without a repo argument. */
export function gateNeed(spec: ToolSpec, rawArgs: unknown): { repoId: string; need: GateNeed } | undefined {
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) return undefined;
  const input = rawArgs as Record<string, unknown>;
  let repoId: string | undefined;
  const commits: string[] = [];
  for (const [name, a] of Object.entries(spec.args)) {
    const v = input[name];
    if (a.type === "repo" && typeof v === "string") repoId = v;
    // A bad hash is the runner's to refuse, with its own reason.
    if (a.type === "commit" && typeof v === "string" && COMMIT.test(v)) commits.push(v.toLowerCase());
  }
  if (repoId === undefined) return undefined;
  const fresh = spec.fresh === undefined ? undefined : durationSeconds(spec.fresh);
  return { repoId, need: { commits, ...(fresh !== undefined ? { freshMs: fresh * 1000 } : {}) } };
}

/** Runs the Gate for one call. */
export function gateCall(
  clones: Pick<Clones, "ready">,
  spec: ToolSpec,
  rawArgs: unknown,
): Promise<GateResult> {
  const g = gateNeed(spec, rawArgs);
  return g ? clones.ready(g.repoId, g.need) : Promise.resolve({ ok: true });
}

/** A Gate refusal as the runner's refused result. */
export function gateRefusal(spec: ToolSpec, reason: string): ToolResult {
  return {
    tool: spec.name,
    dataClass: spec.dataClass,
    outcome: "refused",
    text: "",
    truncated: false,
    exitCode: null,
    timedOut: false,
    reason,
  };
}

/** The Gate's note ahead of the runner's own. */
export function withGateNote(r: ToolResult, note: string | undefined): ToolResult {
  if (!note) return r;
  return { ...r, note: r.note ? `${note} ${r.note}` : note };
}
