// The owner's cards with buttons (T5), sent, checked and resolved one way for every feature that asks the
// owner on a card: a blocked host, a write grant, a research card, a sticker, an eval case, a skills update,
// an upgrade, a stop's Start and the rest. Each feature keeps its own card, choices, re-checks and effects;
// what they all did by hand lives here.
//
//   send     sendOwnerCard: a token issued for the chat the card goes to (OwnerDm.sendCard may build the
//            card twice: by the owner's ID for no chat, then for the chat it landed in; the last token
//            counts), bound to the message once sent, the card's place saved on the feature's row, and the
//            feature's `card_sent` / `card_failed` audit rows.
//   tap      the intake checked the owner and redeemed the token (single use, unexpired, this chat and
//            message); checkOwnerTap then ignores, audited, a tap on an unknown card, on one no longer
//            pending (a feature with no pending row of its own reads it from the card's tokens: sentCard),
//            or with a choice the feature doesn't act on. Only then does the feature run its own
//            re-checks against the state now (a mark since the card was sent, a folder that became a link),
//            and only after those its effects.
//   resolve  resolveOwnerCard: the card's unused tokens expired first, so the intake refuses a late tap on
//            its old buttons as stale before any feature sees it (a client still showing them, a newer card
//            that superseded it, an edit that failed); then the card edited to its final line, with no
//            buttons and a token dead on issue. The features' own pending checks stay, as a second line.
import type { AuditLog } from "../audit/index.ts";
import { type Db, revokeTokensOf } from "../registry/index.ts";
import { bindCardToken, issueCardToken } from "./cards.ts";
import type { ApprovalOutcome, CardPurpose, CardToken, OutboundMessage } from "./contract.ts";
import type { ChatOut } from "./membership.ts";

/** Where a card landed. */
export interface CardPlace {
  chatId: string;
  messageId: string;
}

/**
 * What sends the card: OwnerDm (`sendCard` builds it for the chat it goes to), or a feature's narrower
 * stand-in for it. A card counts as sent only with `ok` and where it landed.
 */
export interface OwnerCardSender {
  sendCard(
    build: (chatId: string) => OutboundMessage,
    options?: undefined,
    replyTo?: string,
    inThread?: boolean,
  ): Promise<{ ok: boolean; sent?: CardPlace; reason?: string }>;
}

export interface OwnerCardAudit {
  log: Pick<AuditLog, "write">;
  kind: string;
  /**
   * The row once the card is out: decision `card_sent` unless named; its refs from where it landed. Without
   * it, only a failed card is audited.
   */
  sent?: { decision?: string; refs: (sent: CardPlace) => Record<string, unknown> };
  /**
   * The row when the card didn't go out: decision `card_failed` unless named, the send's reason (none when
   * the send went out but built no card). Without it, the feature writes its own (after its own steps).
   */
  failed?: { decision?: string; refs: Record<string, unknown> };
}

export interface SendOwnerCard {
  db: Db;
  owner: OwnerCardSender;
  purpose: CardPurpose;
  refId: string;
  /** The choices the buttons carry. */
  choices: readonly string[];
  /** An approval's recorded action hash; otherwise the token's own fields are hashed. */
  hash?: string;
  /** How long the buttons work (CARD_TOKEN_TTL_MS without it); a function is read at each build. */
  ttlMs?: number | (() => number);
  /** The token's issue time, read at each build. */
  now: () => Date;
  /** The card, carrying the token. */
  render: (token: CardToken) => OutboundMessage;
  /** A throw while building or sending fails the card (its message the reason) instead of propagating. */
  catchThrows?: boolean;
  /** The DM message the card quote-replies (what it is about), once the owner's DM is known. */
  replyTo?: string;
  /**
   * Post it in `replyTo`'s thread (a coding session's or a thread conversation's card, owner decision
   * 2026-12-13).
   */
  inThread?: boolean;
  /** Where the card landed, once its token is bound to it: saved on the feature's row. */
  onSent?: (sent: CardPlace) => void;
  audit?: OwnerCardAudit;
}

export type OwnerCardSent = { ok: true; sent: CardPlace } | { ok: false; reason: string | undefined };

/**
 * Sends a card with buttons to the owner's DM: issues its token for the chat it goes to, binds the token to
 * the message sent (clicks count only from it), saves where it landed (`onSent`) and writes the audit rows.
 * A failed card (refused, thrown with `catchThrows`, or no card built) writes the failure row only.
 */
export async function sendOwnerCard(o: SendOwnerCard): Promise<OwnerCardSent> {
  const last: { token?: CardToken } = {};
  const build = (chatId: string) => {
    last.token = issueCardToken(o.db, {
      purpose: o.purpose,
      refId: o.refId,
      chatId,
      choices: o.choices,
      ...(o.hash === undefined ? {} : { hash: o.hash }),
      ...(o.ttlMs === undefined ? {} : { ttlMs: typeof o.ttlMs === "function" ? o.ttlMs() : o.ttlMs }),
      now: o.now(),
    });
    return o.render(last.token);
  };
  const send = () =>
    o.replyTo === undefined
      ? o.owner.sendCard(build)
      : o.inThread === true
        ? o.owner.sendCard(build, undefined, o.replyTo, true)
        : o.owner.sendCard(build, undefined, o.replyTo);
  let r: Awaited<ReturnType<OwnerCardSender["sendCard"]>>;
  if (o.catchThrows)
    try {
      r = await send();
    } catch (err) {
      r = { ok: false, reason: (err as Error).message };
    }
  else r = await send();
  const a = o.audit;
  if (!r.ok || !r.sent || !last.token) {
    const why = r.ok ? undefined : r.reason;
    if (a?.failed)
      a.log.write({
        actor: "fushid",
        kind: a.kind,
        decision: a.failed.decision ?? "card_failed",
        refs: a.failed.refs,
        ...(why === undefined ? {} : { reason: why }),
      });
    return { ok: false, reason: why };
  }
  bindCardToken(o.db, last.token, r.sent.messageId);
  o.onSent?.(r.sent);
  if (a?.sent)
    a.log.write({
      actor: "fushid",
      kind: a.kind,
      decision: a.sent.decision ?? "card_sent",
      refs: a.sent.refs(r.sent),
    });
  return { ok: true, sent: r.sent };
}

export interface OwnerCardTap<R extends object> {
  /** The feature's row for the tapped card; undefined (or null): an unknown card. */
  row: R | undefined | null;
  /** Whether the row still waits for the owner's answer. */
  pending: (row: R) => boolean;
  choice: string;
  /** The choices the feature acts on; without it, the feature checks the choice itself, after its own checks. */
  choices?: readonly string[];
  /** The `ignored` row: its kind, who tapped, and its refs (given the row once it is known). */
  audit: {
    log: Pick<AuditLog, "write">;
    kind: string;
    by: string;
    refs: (row: R | undefined) => Record<string, unknown>;
  };
  /** The reason for an unknown card (`unknown request` without it). */
  unknown?: string;
}

/**
 * The checks every owner-card tap gets after the intake's: the card is known, still pending, and its choice
 * is one the feature acts on. Returns the row when the tap may go on to the feature's own re-checks and
 * effects; otherwise audits it `ignored` (`unknown request`, `decided already`, `unknown choice`) and
 * returns undefined.
 */
export function checkOwnerTap<R extends object>(t: OwnerCardTap<R>): R | undefined {
  const ignored = (reason: string, row?: R): undefined => {
    t.audit.log.write({
      actor: t.audit.by,
      kind: t.audit.kind,
      decision: "ignored",
      refs: t.audit.refs(row),
      reason,
    });
    return undefined;
  };
  if (!t.row) return ignored(t.unknown ?? "unknown request");
  if (!t.pending(t.row)) return ignored("decided already", t.row);
  if (t.choices && !t.choices.includes(t.choice)) return ignored("unknown choice", t.row);
  return t.row;
}

/**
 * The newest card for `purpose`/`refId`, read from its tokens, for the features with no pending row of
 * their own: the choices its buttons carry, and whether it still waits for the owner's answer. It waits
 * from its token's issue (bound to its message or not: a send that failed may still have reached the
 * chat) until its final edit issues a token with no choices (dead on issue, bound or not, as the edit
 * went). A new card for the same reference waits again. Undefined when no card was made for it.
 */
export function sentCard(
  db: Db,
  purpose: CardPurpose,
  refId: string,
): { choices: string[]; waiting: boolean } | undefined {
  const rows = db
    .prepare("SELECT choices FROM card_tokens WHERE purpose = ? AND ref_id = ? ORDER BY rowid DESC")
    .all(purpose, refId) as Array<{ choices: string }>;
  let resolved = false;
  for (const r of rows) {
    const choices = JSON.parse(r.choices) as string[];
    if (choices.length > 0) return { choices, waiting: !resolved };
    resolved = true;
  }
  return undefined;
}

export interface ResolveOwnerCard {
  db: Db;
  out: Pick<ChatOut, "edit">;
  purpose: CardPurpose;
  refId: string;
  /** Where the card is. */
  chatId: string;
  messageId: string;
  /** The dead token's issue time. */
  now: Date;
  /** The card, carrying the dead token. */
  render: (token: CardToken) => OutboundMessage;
  /**
   * The final line: the card (a card with buttons) loses them and shows it, with its outcome. Without it,
   * `render` is the final card.
   */
  resolved?: string;
  outcome?: ApprovalOutcome;
  /** The owner: the edit is checked as a DM with them. */
  dmWith: string;
  /** Why the edit failed: it threw, or the send checks refused it (unless `quietRefusal`). */
  log: (why: string) => void;
  /** A refused edit isn't logged (only a throw is). */
  quietRefusal?: boolean;
}

/**
 * Ends a card: expires its unused tokens (a tap on its old buttons is stale at the intake from here on,
 * whether or not the edit goes through), then edits it to its outcome, with no buttons and a token dead on
 * issue (no tap on it counts).
 */
export async function resolveOwnerCard(o: ResolveOwnerCard): Promise<void> {
  revokeTokensOf(o.db, o.purpose, o.refId, o.now);
  const token = issueCardToken(o.db, {
    purpose: o.purpose,
    refId: o.refId,
    chatId: o.chatId,
    choices: [],
    ttlMs: 0,
    now: o.now,
  });
  try {
    const card = o.render(token);
    const r = await o.out.edit(
      o.chatId,
      o.messageId,
      o.resolved === undefined
        ? card
        : ({
            ...card,
            buttons: [],
            resolved: o.resolved,
            ...(o.outcome === undefined ? {} : { outcome: o.outcome }),
          } as OutboundMessage),
      { dmWith: o.dmWith },
    );
    if (!r.ok && !o.quietRefusal) o.log(r.reason);
  } catch (err) {
    o.log((err as Error).message);
  }
}
