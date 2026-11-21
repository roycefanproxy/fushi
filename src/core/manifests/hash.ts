// A stable hash of a tool's manifest entry: the eval recorder's (a replay tells the tool changed since) and
// `sessions.taint`'s pin of a `clean` override (src/core/packs/taint.ts). Hashed as loaded, after
// `{source:<id>}` resolved to its pinned snapshot, so both a tools.yaml edit and a source's new commit
// change it. Pure.
import { createHash } from "node:crypto";
import { canonicalJson } from "../canonical.ts";
import type { ToolSpec } from "./schema.ts";

/** sha256 over the spec's canonical JSON, its first 16 hex digits. */
export function manifestHash(spec: ToolSpec): string {
  return createHash("sha256").update(canonicalJson(spec)).digest("hex").slice(0, 16);
}
