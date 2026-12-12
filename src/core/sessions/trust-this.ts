// Trust this (owner decision 2026-12-12; safeguards §4, "Trust this"): when the only things that marked an
// owner session are images or files the owner uploaded in the conversation, the owner may vouch for each of
// them on its own card in their DM, and once every one is trusted the conversation goes back to clean. The
// owner accepted the risk: a screenshot can carry planted text, and FUSHI can't tell.
//
//   offer   the session manager offers at the end of a turn whose session is marked only by the owner's own
//           uploads (src/core/risk/outside.ts `trustable`): an owner session in the owner's DM, never a job
//           run, a group or a coding session, and never while FUSHI is stopped. One card per upload that has
//           none yet, at most TRUST_CARDS_AT_ONCE waiting at a time (one closed line says more follow): each
//           pins its one upload (message ID and time, never content), quote-replies that upload's own message
//           (FUSHI's own reference to the item) and is a closed card (`FIXED_CARDS`): nothing on it is filled
//           in, so it reads back clean. A pending card for the same upload from an earlier session of the
//           conversation is replaced.
//   tap     the intake checked the owner and redeemed the token (single use); then the card must still be
//           pending, FUSHI not stopped, and the session still marked only by the owner's uploads, its card's
//           one among them (`SessionManager.trustUploads`). Otherwise the card says why and nothing changes.
//           On success the session records the trust; once every remaining reason is trusted it restarts in
//           its clean owner profile, resuming the same conversation, and until then the next cards follow.
//           What it wrote while marked keeps its marks.
//   stop    the kill switch cancels every pending card.
//
// Every step is a `trust.card` or `trust.decision` audit row with IDs only.
import { randomBytes } from "node:crypto";
import { CARD_TOKEN_TTL_MS } from "../adapter/cards.ts";
import type { ApprovalOutcome } from "../adapter/contract.ts";
import type { ChatOut } from "../adapter/membership.ts";
import {
  checkOwnerTap,
  type OwnerCardSender,
  resolveOwnerCard,
  sendOwnerCard,
} from "../adapter/owner-card.ts";
import type { AuditLog } from "../audit/index.ts";
import {
  type Db,
  decideTrustCard,
  getSession,
  getTrustCard,
  insertTrustCard,
  isStopped,
  ownerDmChat,
  pendingTrustCards,
  setTrustCardPlace,
  type TrustCardRow,
} from "../registry/index.ts";
import { FIXED_LINES, type FixedLineId, type FixedText, fixedCard, fixedText } from "../replychecks/fixed.ts";
import type { OwnerUpload } from "../risk/outside.ts";
import { Serial } from "../util/serial.ts";

export const TRUST_CHOICES = ["trust"] as const;
/** The most of a session's cards that wait at once; the rest follow as the owner taps. */
export const TRUST_CARDS_AT_ONCE = 5;

/**
 * What the session manager's re-check answered: trusted, and whether that left the session clean (it
 * restarts so) or which of its uploads aren't trusted yet; or why not.
 */
export type TrustApplied =
  | { ok: true; clean: boolean; remaining: readonly OwnerUpload[] }
  | { ok: false; why: "stale" | "gone" };

export interface TrustTap {
  sessionId: string;
  /** The uploads the card pinned. */
  uploads: readonly OwnerUpload[];
  by: string;
  cardId: string;
}

export interface TrustCardsOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  /** Sends the card to the owner's DM (OwnerDm). */
  owner: OwnerCardSender;
  /** Edits a card to its final line. */
  out?: Pick<ChatOut, "edit">;
  ownerId: () => string;
  /** The session manager's re-check and clean restart (`SessionManager.trustUploads`). */
  apply: (t: TrustTap) => TrustApplied;
  /** One of fushid's closed lines in the owner's DM (`trustMore`). */
  line?: (m: FixedText) => unknown;
  now?: () => Date;
  newId?: () => string;
  log?: (message: string) => void;
}

/** The card's final line and colour, by how it ended. */
const ENDS = {
  trusted: { line: "trustDone", outcome: "approved" },
  partial: { line: "trustPartial", outcome: "approved" },
  stale: { line: "trustStale", outcome: "cancelled" },
  gone: { line: "trustGone", outcome: "cancelled" },
  stopped: { line: "trustStopped", outcome: "cancelled" },
  replaced: { line: "trustReplaced", outcome: "cancelled" },
} as const satisfies Record<string, { line: FixedLineId; outcome: ApprovalOutcome }>;

export class TrustCards {
  readonly #o: TrustCardsOptions;
  readonly #serial: Serial;

  constructor(o: TrustCardsOptions) {
    this.#o = o;
    this.#serial = new Serial({ onError: (err) => this.#log(`card: ${(err as Error).message}`) });
  }

  /**
   * Offers Trust this for `uploads`, all that marked the session (the session manager judged that from its
   * marks): to an owner session in the owner's DM only, never a job run's, and not while FUSHI is stopped.
   * One card per upload with no pending card of this session that still works, oldest first, while fewer
   * than TRUST_CARDS_AT_ONCE of its cards wait (with the first cards, a closed line says more follow); a
   * pending card for the same upload from another session of the conversation, or one whose buttons
   * expired, is replaced.
   */
  offer(i: { sessionId: string; uploads: readonly OwnerUpload[] }): void {
    const db = this.#o.db;
    if (i.uploads.length === 0 || isStopped(db)) return;
    const row = getSession(db, i.sessionId);
    if (!row || row.status === "closed" || row.status === "stopped") return;
    if (row.profile !== "owner" || row.jobId !== undefined) return;
    const dm = ownerDmChat(db);
    if (dm === undefined || row.chatId !== dm) return;
    const now = this.#now();
    const pending = pendingTrustCards(db).filter((c) => c.episodeId === row.episodeId);
    const works = (c: TrustCardRow) =>
      c.sessionId === row.sessionId && Date.parse(c.createdAt) + CARD_TOKEN_TTL_MS > now.getTime();
    const pins = (c: TrustCardRow, u: OwnerUpload) => c.uploads.some((x) => x.messageId === u.messageId);
    const due = i.uploads.filter((u) => !pending.some((c) => works(c) && pins(c, u)));
    // At most TRUST_CARDS_AT_ONCE of the session's cards wait at a time; a tap frees a place.
    const waiting = pending.filter(works).length;
    const room = Math.max(0, TRUST_CARDS_AT_ONCE - waiting);
    for (const u of due.slice(0, room)) {
      for (const c of pending) if (pins(c, u)) this.#end(c, "replaced", "fushid");
      const card = insertTrustCard(db, {
        cardId: this.#o.newId?.() ?? `tc_${randomBytes(8).toString("hex")}`,
        sessionId: row.sessionId,
        episodeId: row.episodeId,
        uploads: [u],
        at: now,
      });
      this.#audit("trust.card", "offered", refsOf(card));
      void this.#serial.run(() => this.#send(card.cardId));
    }
    // Said once, with the first cards; the rest follow as places free.
    if (due.length > room && waiting === 0 && room > 0)
      void this.#serial.run(async () => {
        if (!isStopped(db)) await this.#o.line?.(fixedText("trustMore"));
      });
  }

  /** The owner's tap on a Trust this card; the intake already checked the owner and redeemed the token. */
  async click(i: { cardId: string; choice: string; by: string }): Promise<void> {
    const db = this.#o.db;
    const c = checkOwnerTap({
      row: getTrustCard(db, i.cardId),
      pending: (r) => r.status === "pending",
      choice: i.choice,
      choices: TRUST_CHOICES,
      audit: {
        log: this.#o.audit,
        kind: "trust.decision",
        by: i.by,
        refs: (r) => (r ? refsOf(r) : { cardId: i.cardId }),
      },
    });
    if (!c) return;
    // The kill switch cancels pending cards; a tap that races it changes nothing.
    if (isStopped(db)) {
      await this.#end(c, "stopped", i.by);
      return;
    }
    // Re-checked against the session now, and applied, with no wait between the two.
    const r = this.#o.apply({ sessionId: c.sessionId, uploads: c.uploads, by: i.by, cardId: c.cardId });
    if (!r.ok) {
      await this.#end(c, r.why, i.by);
      return;
    }
    decideTrustCard(db, c.cardId, "trusted", i.by, this.#now());
    this.#audit("trust.decision", "trusted", refsOf(c), undefined, i.by);
    const done = this.#resolve(c, r.clean ? "trusted" : "partial");
    // Uploads not trusted yet keep the session restricted: the next cards follow, if any are due.
    if (!r.clean) this.offer({ sessionId: c.sessionId, uploads: r.remaining });
    await done;
  }

  /** The kill switch stopped FUSHI: every pending card is cancelled. Returns how many. */
  stopped(): number {
    let n = 0;
    for (const c of pendingTrustCards(this.#o.db)) {
      if (decideTrustCard(this.#o.db, c.cardId, "cancelled", "fushid", this.#now(), "stopped")) {
        n++;
        this.#audit("trust.card", "cancelled", refsOf(c), "stopped");
        void this.#resolve(c, "stopped");
      }
    }
    return n;
  }

  /** Every send and final edit queued so far has settled (tests). */
  idle(): Promise<void> {
    return this.#serial.idle();
  }

  async #send(cardId: string): Promise<void> {
    const db = this.#o.db;
    const c = getTrustCard(db, cardId);
    if (c?.status !== "pending") return;
    if (isStopped(db)) {
      if (decideTrustCard(db, cardId, "cancelled", "fushid", this.#now(), "stopped"))
        this.#audit("trust.card", "cancelled", refsOf(c), "stopped");
      return;
    }
    const item = c.uploads[0]?.messageId;
    const r = await sendOwnerCard({
      db,
      owner: this.#o.owner,
      purpose: "trust",
      refId: cardId,
      choices: TRUST_CHOICES,
      now: () => this.#now(),
      render: (token) => fixedCard("trustOne", token),
      catchThrows: true,
      ...(item === undefined ? {} : { replyTo: item }),
      onSent: (sent) => setTrustCardPlace(db, cardId, sent.chatId, sent.messageId),
      audit: {
        log: this.#o.audit,
        kind: "trust.card",
        sent: { refs: (sent) => ({ ...refsOf(c), messageId: sent.messageId }) },
        failed: { refs: refsOf(c) },
      },
    });
    if (!r.ok) decideTrustCard(db, cardId, "cancelled", "fushid", this.#now(), "card not sent");
  }

  /** Ends a pending card other than by a trust: its row, its audit row and its final line. */
  #end(c: TrustCardRow, why: "stale" | "gone" | "stopped" | "replaced", by: string): Promise<void> {
    const status = why === "stale" || why === "gone" ? "refused" : "cancelled";
    if (!decideTrustCard(this.#o.db, c.cardId, status, by, this.#now(), why)) return Promise.resolve();
    this.#audit(status === "refused" ? "trust.decision" : "trust.card", status, refsOf(c), why, by);
    return this.#resolve(c, why);
  }

  /** Edits the card to its final line (a closed one), with no buttons and a token dead on issue. */
  #resolve(c: TrustCardRow, end: keyof typeof ENDS): Promise<void> {
    return this.#serial.run(async () => {
      const out = this.#o.out;
      const fresh = getTrustCard(this.#o.db, c.cardId) ?? c;
      if (!out || fresh.chatId === undefined || fresh.messageId === undefined) return;
      const { line, outcome } = ENDS[end];
      await resolveOwnerCard({
        db: this.#o.db,
        out,
        purpose: "trust",
        refId: fresh.cardId,
        chatId: fresh.chatId,
        messageId: fresh.messageId,
        now: this.#now(),
        render: (token) => fixedCard("trustOne", token),
        resolved: FIXED_LINES[line],
        outcome,
        dmWith: this.#o.ownerId(),
        log: (why) => this.#log(`card ${fresh.messageId} not resolved: ${why}`),
      });
    });
  }

  #audit(kind: string, decision: string, refs: Record<string, unknown>, reason?: string, actor = "fushid") {
    this.#o.audit.write({ actor, kind, decision, refs, ...(reason === undefined ? {} : { reason }) });
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  #log(message: string): void {
    this.#o.log?.(`trust this: ${message}`);
  }
}

/** A card's audit refs: IDs only, the uploads by their message IDs (never a name, caption or byte). */
function refsOf(c: TrustCardRow): Record<string, unknown> {
  return {
    cardId: c.cardId,
    sessionId: c.sessionId,
    episodeId: c.episodeId,
    messageIds: c.uploads.map((u) => u.messageId),
  };
}
