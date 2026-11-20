// Card button tokens (T5): only `fushid` makes cards with buttons, and a click counts only when its value
// matches a token recorded in the registry when the card was made. The card's own values are never trusted:
// nonce, purpose, reference, hash and choice must all match, the token must be unused and unexpired, and the
// click must come from the chat (and card message) the token went to. For an approval the approval must
// still be pending with the same action hash; for the controls card, the card must be the current one.
import { createHash, randomBytes } from "node:crypto";
import { canonicalJson } from "../canonical.ts";
import {
  controlsCard,
  type Db,
  getCardToken,
  insertCardToken,
  type StoredCardToken,
  setCardTokenMessage,
  useCardToken,
} from "../registry/index.ts";
import type { CardActionEvent, CardPurpose, CardToken } from "./contract.ts";

/**
 * The kill switch's confirmation card (T18) carries a `controls` token whose reference is this prefix and
 * the stop's time: its Start does `start all`. Unlike the controls card, it needn't be the current card.
 */
export const STOP_CARD_REF_PREFIX = "stopped:";

/** Approvals expire after 24 h (§7); the other cards' buttons stop working after the same time. */
export const CARD_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export interface IssueCardToken {
  purpose: CardPurpose;
  refId: string;
  /** The chat the card goes to. */
  chatId: string;
  choices: readonly string[];
  /** For an approval: its recorded action hash. Otherwise the token's own fields are hashed. */
  hash?: string;
  ttlMs?: number;
  now?: Date;
}

/** Records a fresh token for one card and returns the fields its buttons carry. */
export function issueCardToken(db: Db, t: IssueCardToken): CardToken {
  const now = t.now ?? new Date();
  const nonce = randomBytes(16).toString("hex");
  const hash = t.hash ?? tokenHash(t.purpose, t.refId, t.choices);
  insertCardToken(db, {
    nonce,
    purpose: t.purpose,
    refId: t.refId,
    hash,
    choices: [...t.choices],
    chatId: t.chatId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + (t.ttlMs ?? CARD_TOKEN_TTL_MS)).toISOString(),
  });
  return { purpose: t.purpose, refId: t.refId, hash, nonce };
}

/** After the card is sent: clicks then count only from that message. */
export function bindCardToken(db: Db, token: CardToken, messageId: string): void {
  setCardTokenMessage(db, token.nonce, messageId);
}

export function tokenHash(purpose: CardPurpose, refId: string, choices: readonly string[]): string {
  return createHash("sha256")
    .update(canonicalJson({ purpose, refId, choices: [...choices] }))
    .digest("hex");
}

export type CardRejection =
  | "unknown-nonce"
  | "purpose-mismatch"
  | "ref-mismatch"
  | "hash-mismatch"
  | "choice-not-offered"
  | "wrong-chat"
  | "wrong-message"
  | "expired"
  | "already-used"
  | "replaced"
  | "approval-not-pending";

export type CardCheck = { ok: true; token: StoredCardToken } | { ok: false; reason: CardRejection };

/**
 * Checks a click against the registry and, if it passes, marks the token used, in one transaction. The
 * caller has already checked that the clicker is the owner.
 */
export function redeemCardAction(db: Db, event: CardActionEvent, now: Date = new Date()): CardCheck {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = check(db, event, now);
    if (result.ok && !useCardToken(db, event.value.nonce, event.actorId, event.value.choice, now)) {
      db.exec("ROLLBACK");
      return { ok: false, reason: "already-used" };
    }
    db.exec(result.ok ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function check(db: Db, event: CardActionEvent, now: Date): CardCheck {
  const v = event.value;
  const t = getCardToken(db, v.nonce);
  if (!t) return { ok: false, reason: "unknown-nonce" };
  if (t.purpose !== v.purpose) return { ok: false, reason: "purpose-mismatch" };
  if (t.refId !== v.refId) return { ok: false, reason: "ref-mismatch" };
  if (t.hash !== v.hash) return { ok: false, reason: "hash-mismatch" };
  if (!t.choices.includes(v.choice)) return { ok: false, reason: "choice-not-offered" };
  if (t.chatId !== event.chatId) return { ok: false, reason: "wrong-chat" };
  if (t.messageId !== undefined && t.messageId !== event.messageId)
    return { ok: false, reason: "wrong-message" };
  if (t.usedAt !== undefined) return { ok: false, reason: "already-used" };
  // A controls card counts only while it is the current one: each fushid start posts a new card. A stop's
  // confirmation card isn't the controls card: its Start counts until it is used or a start revokes it.
  if (
    t.purpose === "controls" &&
    !t.refId.startsWith(STOP_CARD_REF_PREFIX) &&
    controlsCard(db)?.messageId !== t.messageId
  )
    return { ok: false, reason: "replaced" };
  if (Date.parse(t.expiresAt) <= now.getTime()) return { ok: false, reason: "expired" };
  if (t.purpose === "approval") {
    const a = db.prepare("SELECT status, action_hash FROM approvals WHERE approval_id = ?").get(t.refId) as
      | { status: string; action_hash: string }
      | undefined;
    if (a?.status !== "pending") return { ok: false, reason: "approval-not-pending" };
    if (a.action_hash !== v.hash) return { ok: false, reason: "hash-mismatch" };
  }
  return { ok: true, token: t };
}
