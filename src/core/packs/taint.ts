// The owner's taint per pack tool (safeguards §4, owner decision 2026-11-21): `sessions.taint.tools` in the
// persona config, read at start, keyed `<pack>/<tool>`, for pack manifest tools only.
//   - `toolTaint` resolves one tool's override for one session: `mark` in every profile, whatever the
//     manifest's hash; `clean` only in an owner session, never on a passthrough tool, and only while the
//     tool's taint hash as loaded (its manifest hash after `{source:<id>}` resolved to its pinned snapshot,
//     with its pack's files hash: ../manifests/hash.ts `taintHash`) is the pinned one, so any change to the
//     pack lapses it. Anything else is no override: the tool marks by its data class (fail closed).
//   - `taintReport` checks every override against a pack load, for `daemon.status`, `fushi doctor` and the
//     owner's DM (`taintNotice`): what is active, and what isn't and why.
// An override never changes the tool's data class: group gating, the coding ban, eval redaction and
// shaped-only output read the spec as before. Pure.
import { taintHash } from "../manifests/hash.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import type { ManifestToolRule, RanTool, TaintOverride } from "../risk/outside.ts";
import type { SessionProfile } from "../sessions/profile-registry.ts";

/** One `sessions.taint.tools` entry, as the config schema reads it. */
export type TaintEntry = "mark" | { mode: "clean"; hash: string };
export type TaintTools = Readonly<Record<string, TaintEntry>>;

/** A tool's override in a session of `profile`, or undefined: the tool marks by its data class. */
export function toolTaint(
  tools: TaintTools | undefined,
  pack: string | undefined,
  spec: ToolSpec,
  profile: SessionProfile,
): TaintOverride | undefined {
  if (tools === undefined || pack === undefined || tools[`${pack}/${spec.name}`] === undefined)
    return undefined;
  return taintAt(
    tools,
    pack,
    { name: spec.name, passthrough: spec.passthrough !== undefined, hash: taintHash(spec) },
    profile,
  );
}

/** `toolTaint` for a tool known by its name, passthrough flag and manifest hash (a spec that already ran). */
export function taintAt(
  tools: TaintTools | undefined,
  pack: string | undefined,
  tool: { name: string; passthrough: boolean; hash: string },
  profile: SessionProfile,
): TaintOverride | undefined {
  if (tools === undefined || pack === undefined) return undefined;
  const entry = tools[`${pack}/${tool.name}`];
  if (entry === undefined) return undefined;
  if (entry === "mark") return { mode: "mark", pack, hash: tool.hash };
  if (profile !== "owner" || tool.passthrough || entry.hash !== tool.hash) return undefined;
  return { mode: "clean", pack, hash: tool.hash };
}

/** What a tool ran as (`RanTool`), from its spec and pack, taken from one pack load. */
export function ranTool(spec: ToolSpec, pack: string | undefined): RanTool {
  return {
    tool: spec.name,
    dataClass: spec.dataClass,
    ...(spec.passthrough ? { passthrough: true as const } : {}),
    ...(pack !== undefined ? { pack } : {}),
    hash: taintHash(spec),
  };
}

/**
 * The mark's rule for a tool's output that arrives later (`follow_up`'s check, a condition's turn): by the
 * spec that ran and the owner's override for this profile, never the session's older entry.
 */
export function ranRule(
  ran: RanTool,
  tools: TaintTools | undefined,
  profile: SessionProfile,
): ManifestToolRule {
  const taint = taintAt(
    tools,
    ran.pack,
    { name: ran.tool, passthrough: ran.passthrough === true, hash: ran.hash },
    profile,
  );
  return {
    dataClass: ran.dataClass,
    ...(ran.passthrough ? { passthrough: true } : {}),
    ...(ran.pack !== undefined ? { pack: ran.pack } : {}),
    ...(taint ? { taint } : {}),
  };
}

export interface TaintActive {
  /** `<pack>/<tool>`. */
  key: string;
  mode: "mark" | "clean";
  dataClass: ToolSpec["dataClass"];
  /** The tool's manifest hash as loaded. */
  hash: string;
}

export type TaintProblemKind = "pack_not_loaded" | "tool_missing" | "hash_mismatch" | "clean_passthrough";

export interface TaintProblem {
  key: string;
  kind: TaintProblemKind;
  /** What is wrong and what the override does now, in a line. */
  detail: string;
  /** The tool's manifest hash as loaded, when the tool is: what a `clean` pin should say once reviewed. */
  hash?: string;
}

export interface TaintReport {
  active: TaintActive[];
  problems: TaintProblem[];
}

/** What a pack load gives the check. */
export interface TaintLoad {
  packs: ReadonlyArray<{ name: string; tools: readonly ToolSpec[] }>;
  refused: ReadonlyArray<{ name: string; reason: string }>;
}

/** Each override against the packs as loaded: active, or a problem (and then fail closed). Sorted by key. */
export function taintReport(tools: TaintTools | undefined, load: TaintLoad): TaintReport {
  const active: TaintActive[] = [];
  const problems: TaintProblem[] = [];
  for (const key of Object.keys(tools ?? {}).sort()) {
    const entry = (tools as TaintTools)[key] as TaintEntry;
    const slash = key.indexOf("/");
    const packName = key.slice(0, slash);
    const toolName = key.slice(slash + 1);
    const mode = entry === "mark" ? "mark" : "clean";
    const pack = load.packs.find((p) => p.name === packName);
    if (!pack) {
      const refused = load.refused.find((r) => r.name === packName);
      problems.push({
        key,
        kind: "pack_not_loaded",
        detail: refused
          ? `pack ${packName} was refused (${refused.reason.slice(0, 200)}), so this ${mode} override applies to nothing`
          : `pack ${packName} isn't loaded (not in config.yaml's \`packs\`?), so this ${mode} override applies to nothing`,
      });
      continue;
    }
    const spec = pack.tools.find((t) => t.name === toolName);
    if (!spec) {
      const elsewhere = load.packs.find((p) => p.tools.some((t) => t.name === toolName))?.name;
      problems.push({
        key,
        kind: "tool_missing",
        detail: `pack ${packName} has no tool ${toolName} (renamed or removed?${elsewhere ? ` pack ${elsewhere} has one` : ""}), so this ${mode} override applies to nothing${mode === "mark" ? ": its replacement marks only by its data class" : ""}`,
      });
      continue;
    }
    const hash = taintHash(spec);
    if (entry !== "mark" && spec.passthrough !== undefined) {
      problems.push({
        key,
        kind: "clean_passthrough",
        detail: `${toolName} is a passthrough tool, which \`clean\` never applies to: it marks as before (wrap the call you trust as a typed tool instead)`,
        hash,
      });
      continue;
    }
    if (entry !== "mark" && entry.hash !== hash) {
      problems.push({
        key,
        kind: "hash_mismatch",
        detail: `${toolName}'s manifest or its pack changed (its hash is ${hash} now, the override pins ${entry.hash}), so it marks by its data class (${spec.dataClass}) again: review it, then set hash: "${hash}"`,
        hash,
      });
      continue;
    }
    active.push({ key, mode, dataClass: spec.dataClass, hash });
  }
  return { active, problems };
}

/** The owner's DM line for the report's problems, "" for none. */
export function taintNotice(r: TaintReport): string {
  if (r.problems.length === 0) return "";
  return [
    "config.yaml `sessions.taint`: some overrides don't apply (each fails closed):",
    ...r.problems.map((p) => `- ${p.key}: ${p.detail}`),
  ].join("\n");
}
