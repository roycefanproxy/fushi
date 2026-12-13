// Owner notices told once per distinct content, across fushid starts (a standing problem, such as a mapping
// file's warnings, is not told again at every start). Each notice has a slot, what it is about
// (`alias-warning:<arg>`), and a signature, the sha256 of its content without what moves on its own (a repo's
// read commit). The slot's latest `notice.once` audit row is the record: `told` with the signature, or
// `cleared` once the problem went away, so a later return is told again. Only changes write a row.
import { createHash } from "node:crypto";
import type { Db } from "../registry/db.ts";
import type { AuditLog } from "./index.ts";

export interface OnceNotices {
  /** Records `content` as the slot's; true when it differs from what the slot told last (tell it now). */
  claim(slot: string, content: string): boolean;
  /** The problem went away: the slot's next claim is told. */
  clear(slot: string): void;
  /** The slots told now, among those whose name starts with `prefix`. */
  told(prefix: string): string[];
}

export const NOTICE_ONCE_KIND = "notice.once";

/** The signature of a notice's content: its sha256, hex. */
export const noticeSignature = (content: string): string =>
  createHash("sha256").update(content).digest("hex");

/** `text` with a commit (and its 12-character short form) left out, for a signature that survives a move. */
export function withoutCommit(text: string, commit: string | undefined): string {
  if (!commit) return text;
  return text.split(commit).join("<commit>").split(commit.slice(0, 12)).join("<commit>");
}

/** Kept for this process only (tests, eval replays, a component built without the registry). */
export function memoryNotices(): OnceNotices {
  return new SlotNotices(new Map(), () => {});
}

/** Kept in the registry's audit log, so a restart tells nothing it told before. */
export function auditNotices(db: Db, audit: Pick<AuditLog, "write">): OnceNotices {
  const slots = new Map<string, string>();
  const rows = db
    .prepare(`SELECT reason, decision, refs FROM audit WHERE kind = ? ORDER BY audit_id`)
    .all(NOTICE_ONCE_KIND) as Array<{ reason: string | null; decision: string; refs: string }>;
  for (const r of rows) {
    if (r.reason === null) continue;
    const sig = r.decision === "told" ? (JSON.parse(r.refs) as { sig?: unknown }).sig : undefined;
    if (typeof sig === "string") slots.set(r.reason, sig);
    else slots.delete(r.reason);
  }
  return new SlotNotices(slots, (slot, sig) =>
    audit.write({
      actor: "fushid",
      kind: NOTICE_ONCE_KIND,
      decision: sig === undefined ? "cleared" : "told",
      reason: slot,
      ...(sig === undefined ? {} : { refs: { sig } }),
    }),
  );
}

class SlotNotices implements OnceNotices {
  readonly #slots: Map<string, string>;
  readonly #record: (slot: string, sig: string | undefined) => void;

  constructor(slots: Map<string, string>, record: (slot: string, sig: string | undefined) => void) {
    this.#slots = slots;
    this.#record = record;
  }

  claim(slot: string, content: string): boolean {
    const sig = noticeSignature(content);
    if (this.#slots.get(slot) === sig) return false;
    this.#slots.set(slot, sig);
    this.#write(slot, sig);
    return true;
  }

  clear(slot: string): void {
    if (!this.#slots.delete(slot)) return;
    this.#write(slot, undefined);
  }

  told(prefix: string): string[] {
    return [...this.#slots.keys()].filter((s) => s.startsWith(prefix));
  }

  // A row that can't be written leaves the record in memory: this process still tells once, and the next
  // start may tell it again (better than a notice lost).
  #write(slot: string, sig: string | undefined): void {
    try {
      this.#record(slot, sig);
    } catch {}
  }
}

/**
 * The outside-content notice once per conversation (owner decision 2026-12-13): an episode's latest
 * `session.mark_notice` row says whether its notice went out (`told`), whichever of its sessions, processes or
 * restarts sent it, or the conversation was made clean again since (`cleared`, the owner's Trust this). A new
 * conversation (after `/fushi new`) is another episode, so it hears it again.
 */
export const MARK_NOTICE_KIND = "session.mark_notice";

/** Whether the episode's outside-content notice went out since it was last clean (its latest row says `told`). */
export function markNoticeTold(db: Db, episodeId: string): boolean {
  const r = db
    .prepare(
      `SELECT decision FROM audit WHERE kind = ? AND json_extract(refs, '$.episodeId') = ? ORDER BY audit_id DESC LIMIT 1`,
    )
    .get(MARK_NOTICE_KIND, episodeId) as { decision: string } | undefined;
  return r?.decision === "told";
}

/** The conversation is clean again (the owner's Trust this): its next mark is told again. */
export function clearMarkNotice(audit: Pick<AuditLog, "write">, episodeId: string, sessionId: string): void {
  audit.write({
    actor: sessionId,
    kind: MARK_NOTICE_KIND,
    decision: "cleared",
    refs: { sessionId, episodeId },
  });
}
