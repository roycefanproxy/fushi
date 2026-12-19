// The recorded action of an approval and its hash (T2 shapes; T10 creates and runs approvals). The hash is
// sha256 over the canonical JSON of the whole recorded action, so a decision names exactly one action.
import { createHash } from "node:crypto";
import { canonicalJson } from "../canonical.ts";

export type ApprovalKind = "risky_action" | "beyond_group_profile" | "brief" | "memory_write";

/** `persona`, or `repo:<repo-id>` for FUSHI's memory of one repo. */
export type MemoryScope = "persona" | `repo:${string}`;

/** A `remember` that needs the owner's confirmation (§13): the target memory, the fact and its exact text. */
export interface MemoryWriteAction {
  kind: "memory_write";
  scope: MemoryScope;
  factId: string;
  op: "create" | "update";
  text: string;
  /** The entry's type and its line in the index (T7's `remember`); covered by the hash like the rest. */
  type?: "style" | "other";
  title?: string;
  /** A repo-memory file's change as the card shows it (T12 Q7): the exact diff against the file now. */
  diff?: string;
  /**
   * A marked coding session's held repo-memory changes (clean writers step 4): each file's full new text (or
   * its removal) and the sha256 of the shared folder's version the card was made against (`""`: none). The
   * card shows `diff` (their text, whole); approved, fushid writes exactly these, as normal memory.
   */
  held?: Array<{
    file: string;
    op: "create" | "update" | "forget";
    text: string;
    base: string;
    stale?: boolean;
  }>;
}

export const memoryWriteAction = (a: Omit<MemoryWriteAction, "kind">): MemoryWriteAction => ({
  kind: "memory_write",
  ...a,
});

export function actionHash(action: unknown): string {
  return createHash("sha256").update(canonicalJson(action)).digest("hex");
}
