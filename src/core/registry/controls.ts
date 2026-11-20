// The controls card's record (T5): the one current card at the top of the owner's DM (its top notice, or
// pinned), with FUSHI's state and a Stop or Start button (src/core/adapter/controls.ts posts a new one at
// each fushid start, places and edits it). A new card's record replaces the one before.
import type { Db } from "./db.ts";

/** What holds the card at the top of the DM: the chat's top notice, a pin, or nothing yet. */
export type ControlsPlacement = "none" | "top_notice" | "pin";

export interface ControlsCardRecord {
  personId: string;
  chatId: string;
  messageId: string;
  postedAt: string;
  /** Pinned on the platform (the placement `pin`, or a card pinned before top notices were used). */
  pinned: boolean;
  placement: ControlsPlacement;
  /** What the card shows now (state and status line), so an unchanged state isn't edited again. */
  shown: string;
  updatedAt: string;
}

interface Row {
  person_id: string;
  chat_id: string;
  message_id: string;
  posted_at: string;
  pinned: number;
  placement: ControlsPlacement;
  shown: string;
  updated_at: string;
}

export function controlsCard(db: Db): ControlsCardRecord | undefined {
  const r = db.prepare("SELECT * FROM controls_card WHERE id = 1").get() as Row | undefined;
  if (!r) return undefined;
  return {
    personId: r.person_id,
    chatId: r.chat_id,
    messageId: r.message_id,
    postedAt: r.posted_at,
    pinned: r.pinned === 1,
    placement: r.placement,
    shown: r.shown,
    updatedAt: r.updated_at,
  };
}

/** Records a newly posted card, replacing the one before. */
export function recordControlsCard(
  db: Db,
  c: { personId: string; chatId: string; messageId: string; shown: string; at: Date },
): void {
  db.prepare(
    `INSERT INTO controls_card (id, person_id, chat_id, message_id, posted_at, pinned, placement, shown,
       updated_at)
     VALUES (1, ?, ?, ?, ?, 0, 'none', ?, ?)
     ON CONFLICT (id) DO UPDATE SET person_id = excluded.person_id, chat_id = excluded.chat_id,
       message_id = excluded.message_id, posted_at = excluded.posted_at, pinned = 0, placement = 'none',
       shown = excluded.shown, updated_at = excluded.updated_at`,
  ).run(c.personId, c.chatId, c.messageId, c.at.toISOString(), c.shown, c.at.toISOString());
}

/** Records what holds the card now; a pin stays recorded once made (a top notice doesn't undo it). */
export function setControlsCardPlacement(
  db: Db,
  messageId: string,
  placement: Exclude<ControlsPlacement, "none">,
  at: Date,
): void {
  db.prepare(
    `UPDATE controls_card SET placement = ?, pinned = max(pinned, ?), updated_at = ?
     WHERE id = 1 AND message_id = ?`,
  ).run(placement, placement === "pin" ? 1 : 0, at.toISOString(), messageId);
}

export function setControlsCardShown(db: Db, messageId: string, shown: string, at: Date): void {
  db.prepare("UPDATE controls_card SET shown = ?, updated_at = ? WHERE id = 1 AND message_id = ?").run(
    shown,
    at.toISOString(),
    messageId,
  );
}

/**
 * Revokes the unused tokens of `purpose`/`refId` that aren't on `keepMessageId` (expired at `at`): a new
 * controls card makes the one before it, and any version that went out for no chat, dead.
 */
export function revokeCardTokens(
  db: Db,
  t: { purpose: "controls"; refId: string; keepMessageId: string; at: Date },
): number {
  const at = t.at.toISOString();
  const r = db
    .prepare(
      `UPDATE card_tokens SET expires_at = ?
       WHERE purpose = ? AND ref_id = ? AND used_at IS NULL AND expires_at > ?
         AND (message_id IS NULL OR message_id <> ?)`,
    )
    .run(at, t.purpose, t.refId, at, t.keepMessageId);
  return Number(r.changes);
}
