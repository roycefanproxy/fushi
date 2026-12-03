// A stable hash of a tool's manifest entry: the eval recorder's (a replay tells the tool changed since) and
// the pack card's (which tools a version changes). Hashed as loaded, after `{source:<id>}` resolved to its
// pinned snapshot, so both a tools.yaml edit and a source's new commit change it. `sessions.taint`'s pin of
// a `clean` override (src/core/packs/taint.ts) is `taintHash`: the manifest hash and the tool's pack's
// files hash together, so any change to the pack (a file a command could read included) lapses it. Pure.
import { createHash } from "node:crypto";
import { canonicalJson } from "../canonical.ts";
import type { ToolSpec } from "./schema.ts";

/** sha256 over the spec's canonical JSON (its pack's files hash left out), its first 16 hex digits. */
export function manifestHash(spec: ToolSpec): string {
  const { packHash: _packHash, ...rest } = spec;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex").slice(0, 16);
}

/**
 * What a clean taint pin names: the manifest hash with the tool's pack's files hash, the first 16 hex
 * digits of their sha256; the manifest hash alone for a tool from no pack.
 */
export function taintHash(spec: ToolSpec): string {
  const m = manifestHash(spec);
  if (spec.packHash === undefined) return m;
  return createHash("sha256").update(`${m}\0${spec.packHash}`).digest("hex").slice(0, 16);
}
