// The controls card (T5; design §14 Stopping, §16 Owner commands): one card at the top of the owner's DM
// with FUSHI's state (running · 1 working · 2 warm, stopped since HH:MM, limited, adapter disconnected,
// down) and a Stop or Start button. It replaces the bot menu, whose items everyone in your organisation sees;
// nobody but the owner sees this card. Each fushid start posts a new card (owner feedback 2026-11-12): sent
// to the owner by the ID in the ACL (./owner.ts: the chat it lands in becomes the owner's DM; an adapter
// that can't send by ID waits for the owner's first DM) and placed as the chat's top notice where the
// platform allows that (replacing the one before), pinned where it refuses (the record says which). The
// card before it is retired: its tokens are revoked (a click on it is rejected and audited), it is unpinned
// if it was pinned, and edited once to a muted `Replaced by a newer card · HH:MM`; each step is best effort
// and logged once, never holding the start. Within one run, each reconnection re-applies the top notice
// (there is no read-back) or checks the pin, replacing the card when the pinned one is gone or unpinned.
//
// The card is a view of the daemon's status: every change (state, kill switch, session count) calls
// `changed()`, which edits the same card at most once per CONTROLS_MIN_INTERVAL_MS (or the adapter's own
// edit interval, if longer), coalescing a burst into one edit that shows the state at the time; an
// unchanged view is never edited. A clean shutdown edits it to `Down (shutdown at HH:MM)` within a deadline
// (`Down (upgrade to v0.3.0, HH:MM)` for an upgrade's switch).
// Each version of the card carries a fresh card token offering only the button shown (single use, checked
// against the registry, owner's click only); the token is renewed before it expires. A click goes to
// `OwnerCommands.stopAll`/`startAll` (./intake.ts).
import type { AuditLog } from "../audit/index.ts";
import type { Acl } from "../config/schema.ts";
import {
  type ControlsPlacement,
  controlsCard,
  type Db,
  recordControlsCard,
  revokeCardTokens,
  setControlsCardPlacement,
  setControlsCardShown,
} from "../registry/index.ts";
import { bindCardToken, issueCardToken } from "./cards.ts";
import type { CardToken, ChatAdapter, ControlsState, OutboundMessage } from "./contract.ts";
import type { ChatOut } from "./membership.ts";
import type { OwnerDm } from "./owner.ts";

/** The card token's reference: there is one controls card. */
export const CONTROLS_REF = "fushi";
/** A controls token lasts this long; the card is re-issued well before (CONTROLS_RENEW_MS). */
export const CONTROLS_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CONTROLS_RENEW_MS = 24 * 60 * 60 * 1000;
/** `changed()` edits the card at most this often (the adapter's edit interval, if longer, wins). */
export const CONTROLS_MIN_INTERVAL_MS = 5_000;
/** How long a clean shutdown waits for the card's `down` edit. */
export const CONTROLS_SHUTDOWN_DEADLINE_MS = 3_000;

/** What the sessions are doing now; a session with no turn and no process isn't counted. */
export interface SessionCounts {
  /** A turn in progress (thinking, running tools, streaming), not waiting on the owner. */
  working: number;
  /** A turn waiting on an approval. */
  waiting: number;
  /** No turn, but its Claude process is still alive. */
  warm: number;
}

export interface ControlsView {
  state: ControlsState;
  /** The sessions line while running; a count left out is zero. */
  sessions?: Partial<SessionCounts>;
  /** ISO 8601: when the kill switch went on (state `stopped`). */
  stoppedAt?: string;
  /** ISO 8601: when fushid shut down (state `down`). */
  downAt?: string;
  /** Why it went down, when it says more than a shutdown: "upgrade to v0.3.0" (upgrade walkthrough a 7). */
  downFor?: string;
  /** ISO 8601: when a newer card replaced this one (state `replaced`). */
  replacedAt?: string;
}

const hhmm = (d: Date) =>
  `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** `1 working · 1 waiting for you · 2 warm` (zero parts left out), or `nothing in progress`. */
export function sessionsLine(c: Partial<SessionCounts> = {}): string {
  const parts: string[] = [];
  if (c.working) parts.push(`${c.working} working`);
  if (c.waiting) parts.push(`${c.waiting} waiting for you`);
  if (c.warm) parts.push(`${c.warm} warm`);
  return parts.length === 0 ? "nothing in progress" : parts.join(" · ");
}

/** The card's status line. `time` formats the stop time (local HH:MM by default). */
export function controlsStatus(v: ControlsView, time: (d: Date) => string = hhmm): string {
  switch (v.state) {
    case "running":
      return `Running · ${sessionsLine(v.sessions)}`;
    case "stopped":
      return v.stoppedAt === undefined ? "Stopped" : `Stopped since ${time(new Date(v.stoppedAt))}`;
    case "limited":
      return "Limited start: console only";
    case "adapter_disconnected":
      return "Chat adapter disconnected";
    case "down":
      if (v.downAt === undefined) return v.downFor === undefined ? "Down" : `Down (${v.downFor})`;
      return v.downFor === undefined
        ? `Down (shutdown at ${time(new Date(v.downAt))})`
        : `Down (${v.downFor}, ${time(new Date(v.downAt))})`;
    case "replaced":
      return v.replacedAt === undefined
        ? "Replaced by a newer card"
        : `Replaced by a newer card · ${time(new Date(v.replacedAt))}`;
  }
}

export interface ControlsCardOptions {
  db: Db;
  adapter: () => ChatAdapter | undefined;
  /** Sends the card to the owner (by ID while the owner's DM is unknown). */
  owner: Pick<OwnerDm, "chatId" | "reachable" | "sendCard">;
  /** Edits with the pre-send checks (a DM only to the owner). */
  out: Pick<ChatOut, "edit">;
  acl: () => Acl;
  view: () => ControlsView;
  audit?: AuditLog;
  now?: () => Date;
  time?: (d: Date) => string;
  log?: (message: string) => void;
  /** `changed()`'s minimum interval between edits; defaults to CONTROLS_MIN_INTERVAL_MS. */
  minIntervalMs?: number;
  /** For tests: a monotonic clock in ms and timers (setTimeout's by default). */
  clock?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** One version of the card: the message, the token its button carries and what it shows. */
interface Built {
  message: OutboundMessage;
  token: CardToken;
  shown: string;
}

export class ControlsCard {
  readonly #o: ControlsCardOptions;
  readonly #now: () => Date;
  readonly #clock: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  #chain: Promise<void> = Promise.resolve();
  /** The pending coalesced refresh. */
  #timer: unknown;
  /** When the card was last sent or edited (`clock`). */
  #lastWrite = Number.NEGATIVE_INFINITY;
  /** After `shutdown()`: no more edits from `changed()`. */
  #closed = false;
  /** The card this process posted (one fushid start posts one); until then the recorded card is retired. */
  #current: string | undefined;

  constructor(options: ControlsCardOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    this.#clock = options.clock ?? (() => performance.now());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
      });
    this.#clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  }

  /**
   * At each connection (and when the owner's first DM records the DM, for an adapter that can't send by
   * ID): posts and places a new card, retiring the one before, when this process hasn't posted one yet,
   * the card went to another owner, or it is no longer pinned; otherwise re-places it and renews it in
   * place. A post while the owner's DM is unknown goes to the owner's ID and records the DM.
   */
  ensure(): Promise<void> {
    return this.#serial(() => this.#ensure());
  }

  /** Now: edits the card in place when what it shows changed (posts this process's card if there is none). */
  refresh(): Promise<void> {
    return this.#serial(() => this.#refresh(false));
  }

  /**
   * After a change of what the card shows (daemon state, kill switch, session count): a refresh, at most
   * once per interval since the card's last write; changes until then share it.
   */
  changed(): void {
    if (this.#closed || this.#timer !== undefined) return;
    const wait = Math.max(0, this.#lastWrite + this.#interval() - this.#clock());
    this.#timer = this.#setTimer(() => {
      this.#timer = undefined;
      if (!this.#closed) void this.refresh();
    }, wait);
  }

  /**
   * At a clean shutdown: edits the card to `down` (no button) if that fits within `deadlineMs`, waiting out
   * the adapter's edit interval when the last edit was just now. Nothing edits it after this. `downFor`
   * says why, when an upgrade's switch restarts fushid ("upgrade to v0.3.0").
   */
  async shutdown(deadlineMs: number = CONTROLS_SHUTDOWN_DEADLINE_MS, downFor?: string): Promise<void> {
    this.#closed = true;
    if (this.#timer !== undefined) this.#clearTimer(this.#timer);
    this.#timer = undefined;
    const end = this.#clock() + deadlineMs;
    const downAt = this.#now().toISOString();
    let expire: unknown;
    const deadline = new Promise<"late">((resolve) => {
      expire = this.#setTimer(() => resolve("late"), deadlineMs);
    });
    const work = this.#serial(async () => {
      const adapter = this.#usable();
      const rec = controlsCard(this.#o.db);
      if (!adapter || !rec || rec.personId !== this.#o.acl().owner.id) return;
      const gap = this.#lastWrite + this.#platformInterval(adapter) - this.#clock();
      if (gap > 0) {
        if (this.#clock() + gap >= end) return this.#log("not marked down: no time left before the deadline");
        await new Promise<void>((resolve) => this.#setTimer(resolve, gap));
      }
      if (this.#clock() >= end) return;
      const view: ControlsView = { state: "down", downAt, ...(downFor ? { downFor } : {}) };
      await this.#edit(rec, view, false);
    });
    const r = await Promise.race([work.then(() => "done" as const), deadline]);
    this.#clearTimer(expire);
    if (r === "late") this.#log("not marked down within the shutdown deadline");
  }

  /** Re-issues the card's button before its token expires; returns the stop function. */
  renewEvery(ms: number = CONTROLS_RENEW_MS): () => void {
    const timer = setInterval(() => void this.#serial(() => this.#refresh(true)), ms);
    timer.unref();
    return () => clearInterval(timer);
  }

  #serial(fn: () => Promise<void>): Promise<void> {
    const next = this.#chain.then(fn).catch((err: unknown) => this.#log(`failed: ${(err as Error).message}`));
    this.#chain = next;
    return next;
  }

  #platformInterval(adapter: ChatAdapter | undefined): number {
    const e = adapter?.capabilities.editInPlace;
    return e ? e.minIntervalMs : 0;
  }

  #interval(): number {
    return Math.max(
      this.#o.minIntervalMs ?? CONTROLS_MIN_INTERVAL_MS,
      this.#platformInterval(this.#o.adapter()),
    );
  }

  #usable(): ChatAdapter | undefined {
    const adapter = this.#o.adapter();
    return adapter?.capabilities.cards && adapter.capabilities.cardButtons ? adapter : undefined;
  }

  async #ensure(): Promise<void> {
    const adapter = this.#usable();
    if (!adapter) return;
    const rec = this.#currentRecord();
    if (!rec) return this.#replace(adapter);
    if (rec.placement === "pin" && adapter.capabilities.pins) {
      let pinned: string[];
      try {
        pinned = await adapter.pinnedMessages(rec.chatId);
      } catch (err) {
        // Unknown: keep the card rather than post a second one.
        this.#log(`pin list failed: ${(err as Error).message}`);
        return this.#refresh(true);
      }
      if (!pinned.includes(rec.messageId)) return this.#replace(adapter);
    } else if (rec.placement !== "pin") {
      // A top notice can't be read back: put it again (and fall back to a pin where it is refused now). A
      // card never placed (or recorded before top notices) is placed the same way.
      await this.#place(adapter, rec.chatId, rec.messageId, rec.pinned);
    }
    return this.#refresh(true);
  }

  /**
   * Puts the card at the top of the DM: the chat's top notice first, a pin where that is refused. Records
   * what holds it. `maybePinned`: check the pin list before pinning again.
   */
  async #place(
    adapter: ChatAdapter,
    chatId: string,
    messageId: string,
    maybePinned: boolean,
  ): Promise<ControlsPlacement> {
    let placement: ControlsPlacement = "none";
    if (adapter.capabilities.topNotice) {
      try {
        await adapter.setTopNotice(chatId, messageId);
        placement = "top_notice";
      } catch (err) {
        this.#log(`top notice refused, pinning instead: ${(err as Error).message}`);
      }
    }
    if (placement === "none" && adapter.capabilities.pins) {
      try {
        if (!(maybePinned && (await adapter.pinnedMessages(chatId)).includes(messageId)))
          await adapter.pin(chatId, messageId);
        placement = "pin";
      } catch (err) {
        this.#log(`pin failed: ${(err as Error).message}`);
      }
    }
    if (placement !== "none") setControlsCardPlacement(this.#o.db, messageId, placement, this.#now());
    return placement;
  }

  /** `ttlMs`: how long the card's token lasts (0 for a card nothing may click). */
  #message(view: ControlsView, chatId: string, ttlMs: number = CONTROLS_TOKEN_TTL_MS): Built {
    // Down or replaced, nothing would hear a click: no button (the next start posts a card with one).
    const choice =
      view.state === "down" || view.state === "replaced"
        ? undefined
        : view.state === "stopped"
          ? "start"
          : "stop";
    const token = issueCardToken(this.#o.db, {
      purpose: "controls",
      refId: CONTROLS_REF,
      chatId,
      choices: choice === undefined ? [] : [choice],
      ttlMs,
      now: this.#now(),
    });
    const status = controlsStatus(view, this.#o.time);
    return {
      message: {
        form: "controls",
        state: view.state,
        status,
        token,
        buttons:
          choice === undefined
            ? []
            : [
                choice === "stop"
                  ? { label: "Stop FUSHI", choice, style: "danger" }
                  : { label: "Start FUSHI", choice, style: "primary" },
              ],
      },
      token,
      shown: JSON.stringify([view.state, status]),
    };
  }

  /** The recorded card, if this process posted it for the owner in the ACL now. */
  #currentRecord() {
    const rec = controlsCard(this.#o.db);
    if (!rec || rec.messageId !== this.#current || rec.personId !== this.#o.acl().owner.id) return undefined;
    return rec;
  }

  /** Posts and places a new card, then retires the one recorded before it (best effort, never blocking). */
  async #replace(adapter: ChatAdapter): Promise<void> {
    const prev = controlsCard(this.#o.db);
    const posted = await this.#post(adapter);
    if (!posted || !prev || prev.messageId === posted.messageId) return;
    await this.#retire(adapter, prev, posted.messageId, posted.at);
  }

  /**
   * The card before this one: its tokens are already revoked (#post); unpinned if it was pinned, and edited
   * once to a muted line naming when it was replaced. Failures are logged in one line.
   */
  async #retire(
    adapter: ChatAdapter,
    prev: { personId: string; chatId: string; messageId: string; pinned: boolean },
    by: string,
    at: Date,
  ): Promise<void> {
    const failed: string[] = [];
    let unpinned = false;
    if (prev.pinned && adapter.capabilities.pins) {
      try {
        await adapter.unpin(prev.chatId, prev.messageId);
        unpinned = true;
      } catch (err) {
        failed.push(`not unpinned: ${(err as Error).message}`);
      }
    }
    let edited = false;
    try {
      // No button, and a token that is dead on issue: only the current card's tokens are live.
      const m = this.#message({ state: "replaced", replacedAt: at.toISOString() }, prev.chatId, 0);
      const r = await this.#o.out.edit(prev.chatId, prev.messageId, m.message, { dmWith: prev.personId });
      if (r.ok) edited = true;
      else failed.push(`not marked replaced: ${r.reason}`);
    } catch (err) {
      failed.push(`not marked replaced: ${(err as Error).message}`);
    }
    if (failed.length > 0) this.#log(`previous card ${prev.messageId}: ${failed.join("; ")}`);
    this.#o.audit?.write({
      actor: "fushid",
      kind: "chat.controls_card",
      decision: "replaced",
      refs: { chatId: prev.chatId, messageId: prev.messageId, by, unpinned, edited },
      at,
    });
  }

  async #post(adapter: ChatAdapter): Promise<{ messageId: string; at: Date } | undefined> {
    // Without sending by ID, not before the owner's first DM.
    if (!this.#o.owner.reachable(adapter)) return undefined;
    const dm = this.#o.owner.chatId();
    const owner = this.#o.acl().owner.id;
    const view = this.#o.view();
    // Sent by ID while the DM is unknown, then re-issued for the chat it landed in: the last one counts.
    const last: { built?: Built } = {};
    const r = await this.#o.owner.sendCard((chatId) => {
      last.built = this.#message(view, chatId);
      return last.built.message;
    });
    const m = last.built;
    if (!r.ok || !m) {
      if (!r.ok) this.#log(`not posted: ${r.reason}`);
      return undefined;
    }
    const at = this.#now();
    this.#lastWrite = this.#clock();
    if (dm !== undefined && r.sent.chatId !== dm)
      this.#log("posted in another DM than the recorded one; its button won't count");
    bindCardToken(this.#o.db, m.token, r.sent.messageId);
    recordControlsCard(this.#o.db, {
      personId: owner,
      chatId: r.sent.chatId,
      messageId: r.sent.messageId,
      shown: m.shown,
      at,
    });
    this.#current = r.sent.messageId;
    // One current card: every other controls token stops working (the card before, a version for no chat).
    revokeCardTokens(this.#o.db, {
      purpose: "controls",
      refId: CONTROLS_REF,
      keepMessageId: r.sent.messageId,
      at,
    });
    const placement = await this.#place(adapter, r.sent.chatId, r.sent.messageId, false);
    this.#o.audit?.write({
      actor: "fushid",
      kind: "chat.controls_card",
      decision: "posted",
      refs: { chatId: r.sent.chatId, messageId: r.sent.messageId, placement },
      at,
    });
    return { messageId: r.sent.messageId, at };
  }

  async #refresh(force: boolean): Promise<void> {
    const adapter = this.#usable();
    if (!adapter) return;
    const rec = this.#currentRecord();
    if (!rec) return this.#replace(adapter);
    return this.#edit(rec, this.#o.view(), force);
  }

  async #edit(
    rec: { chatId: string; messageId: string; shown: string },
    view: ControlsView,
    force: boolean,
  ): Promise<void> {
    const owner = this.#o.acl().owner.id;
    const status = controlsStatus(view, this.#o.time);
    if (!force && JSON.stringify([view.state, status]) === rec.shown) return;
    const m = this.#message(view, rec.chatId);
    const r = await this.#o.out.edit(rec.chatId, rec.messageId, m.message, { dmWith: owner });
    if (!r.ok) {
      // A card deleted on the platform is replaced at the next connection, once the pin check misses it.
      this.#log(`not edited: ${r.reason}`);
      return;
    }
    this.#lastWrite = this.#clock();
    bindCardToken(this.#o.db, m.token, rec.messageId);
    setControlsCardShown(this.#o.db, rec.messageId, m.shown, this.#now());
  }

  #log(message: string): void {
    this.#o.log?.(`controls card: ${message}`);
  }
}
