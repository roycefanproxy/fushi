// Inbound intake (T5): every adapter event passes here. Dedup in the registry first, then the audited ACL
// decision for messages (with the group's outside-member status from the adapter's member lookup), then one
// narrow hand-off: the router (T6, src/core/routing) for allowed messages, the owner-command handler (T18,
// src/core/commands) for the owner's commands (`/fushi …`, and "what's running?" in the owner's DM), the
// controls card's Stop and Start and setup/Stop card clicks, and the approvals port (T10) for approval
// clicks. Card clicks count only from the verified owner, and card values only after the registry check
// (./cards.ts); someone else clicking again and again is told to the owner once. Bot-menu clicks are
// audited and ignored: FUSHI uses no bot menu. Being added to a group reads only the group's metadata,
// never its messages. A message the owner picked from the away list comes back through `picked`: decided
// again by the ACL, then routed as if it had just arrived.
// Every message in a chat FUSHI serves moves that chat's cursor (the owner's DM too: unless fushid's first
// send to the owner by ID already recorded the DM, its first message does, so the next start's history read
// covers it). Messages the history read (./backfill.ts, at start and after each reconnect) finds are judged
// by their own age: one younger than the live window goes to `caughtUp`, the live path, while live messages
// wait (`hold` … `release`), so each chat's messages reach the router in the order they were sent; an older
// one takes the same dedup and ACL decision, then waits in the inbound queue as `arrived_while_down`: never
// routed, never a command, nothing answered until the owner picks. A live message sent before fushid
// started or during a connection drop (`awayWindow`), a redelivery, is judged the same way, whichever of
// the two brings it first; the dedup by message ID keeps it to one row.
// Where the platform doesn't push other bots' messages, the alert poll (./alertpoll.ts) reads them from
// the history and hands each to `polled`: the same dedup and ACL decision (audited `via: "poll"`), then
// the live path when young, the away list when older.
import { decideAndAudit } from "../acl/audited.ts";
import type { Decision } from "../acl/decide.ts";
import type { AuditLog } from "../audit/index.ts";
import type { Acl } from "../config/schema.ts";
import {
  advanceChatCursor,
  chatCursor,
  type Db,
  enqueueInbound,
  getGroup,
  isStopped,
  markEventSeen,
  openArrivedList,
  pruneEventDedup,
  recordStickerSighting,
  type StoredCardToken,
} from "../registry/index.ts";
import type { BackfillOutcome, LateArrival } from "./arrivals.ts";
import { type AwayChatSummary, type AwaySummary, awayLine, DEFAULT_LIVE_WINDOW_MS } from "./backfill.ts";
import { redeemCardAction } from "./cards.ts";
import type {
  AdapterEvent,
  BotAddedEvent,
  BotMenuEvent,
  CardActionEvent,
  ChatAdapter,
  GroupMetadata,
  MembersAddedEvent,
  MessageEvent,
} from "./contract.ts";
import { outsideMembers } from "./membership.ts";

/**
 * How far a message's platform send time may sit before fushid's start and still count as sent after it:
 * the allowance for the platform's clock and ours disagreeing.
 */
export const START_CLOCK_SKEW_MS = 2_000;

/** Inbound decisions may reuse a member lookup this old; member-join events clear it at once. */
export const INBOUND_MEMBERSHIP_MAX_AGE_MS = 60_000;

/** After this many ignored clicks from one person who isn't the owner, the owner is told (once). */
export const NON_OWNER_CLICK_NOTICE_AT = 3;

export type AllowedDecision = Exclude<Decision, { kind: "drop" }>;

export interface RoutedMessage {
  event: MessageEvent;
  decision: AllowedDecision;
}

/** T6 routes an allowed message to its episode's session (or the inbound queue). */
export interface Router {
  route(message: RoutedMessage): void;
}

/**
 * An owner command: `/fushi` followed by a space or the end, any case. In the owner's DM "what's running?"
 * counts too (`isRunningQuestion`).
 */
export const OWNER_COMMAND = /^\/fushi(?:\s|$)/i;
const RUNNING = /^(?:what['’]?s|what\s+is)\s+running\s*\??$/i;

/** "what's running?" (optional `?`, curly or straight apostrophe, "whats"): the owner's DM only. */
export function isRunningQuestion(text: string): boolean {
  return RUNNING.test(text.trim());
}

const SEND_WORDS = /^send\s+(?:it|this)\s+to\s+(.+?)[\s.!]*$/i;

/**
 * "send it to <group>" or "send this to <group>", and nothing else (safeguards §2.5): as a quote-reply in the
 * owner's DM, the same as `/fushi send <group>`. The group as written, or undefined.
 */
export function sendWords(text: string): string | undefined {
  const g = SEND_WORDS.exec(text.trim())?.[1]?.trim();
  return g === undefined || g === "" ? undefined : g;
}

/** The owner's DM message is a command: `/fushi …`, "what's running?", or a quote-reply "send it to …". */
function ownerDmCommand(event: Pick<MessageEvent, "text" | "parentId">): boolean {
  return (
    isRunningQuestion(event.text) || (event.parentId !== undefined && sendWords(event.text) !== undefined)
  );
}

/**
 * Context when a group is registered on first contact rather than through a `bot_added` event (for example a
 * group the bot created itself, where the chat platform never sends `bot_added`). Never carries message text.
 */
export interface GroupFirstContact {
  eventType: "message" | "members_added";
  mentionsBot: boolean;
  /** Internal ID of the user who @mentioned FUSHI, when `mentionsBot` is true and the sender is a user. */
  senderId?: string;
}

/** T18 handles the owner's commands and clicks; `fushid` parses them itself, never the model. */
export interface OwnerCommands {
  /** A `/fushi …` command from the verified owner (in a group: only `/fushi stop …` and `/fushi help …`). */
  command(input: { event: MessageEvent; text: string; inGroup: boolean }): void;
  /** The controls card's (or a stop confirmation's) Stop: the kill switch. */
  stopAll(input: { by: string; via: "controls_card" }): void;
  /** The controls card's (or a stop confirmation's) Start: the same as `/fushi start all`. */
  startAll(input: { by: string; via: "controls_card" }): void;
  /** Someone other than the owner kept clicking FUSHI's buttons; told once per person. */
  nonOwnerClicks(input: { actorId: string; count: number; via: "card" }): void;
  /** A Stop, setup or check card click that passed the registry check, with the card form's fields. */
  cardClick(input: {
    purpose: "stop" | "setup" | "check";
    refId: string;
    choice: string;
    by: string;
    chatId: string;
    messageId: string;
    input?: NonNullable<CardActionEvent["input"]>;
  }): void;
  /**
   * FUSHI was added to a group (or first heard from an unknown group): the setup card for the owner's DM,
   * from metadata only.
   */
  groupAdded(input: {
    event: BotAddedEvent;
    metadata?: GroupMetadata;
    error?: string;
    firstContact?: GroupFirstContact;
  }): void;
  /** Someone from outside your organisation joined an allowlisted group. */
  outsideMemberJoined(input: { chatId: string; count: number }): void;
  /** Messages landed on the away list (a history read, or redeliveries after it): the owner's DM notice, alerts first. */
  arrivedWhileAway(summary: AwaySummary): void;
}

/** T10 decides approvals; the click already passed the registry check (approval pending, same hash). */
export interface ApprovalClicks {
  decide(input: {
    approvalId: string;
    actionHash: string;
    choice: string;
    by: string;
    token: StoredCardToken;
  }): void;
}

/**
 * T10's approval desk: the owner's reply to a brief's card carries changes (and to a research card, edited
 * questions). The reply's content type and attachments come along, so a reply that isn't typed text can be
 * told apart.
 */
export interface OwnerReplies {
  take(input: {
    chatId: string;
    parentId?: string;
    text: string;
    by: string;
    contentType?: string;
    attachments?: readonly unknown[];
  }): boolean;
}

/** T7 host access decides a blocked-host card; the click already passed the registry check. */
export interface HostClicks {
  decide(input: { requestId: string; choice: string; by: string }): void;
}

/**
 * The sticker library (src/core/stickers): each sighting (its first starts the description), and the
 * owner's sticker-card clicks, which already passed the registry check.
 */
export interface StickerHooks {
  sighted(s: { ref: string; chatId: string; messageId: string }): void;
  click(input: {
    cardId: string;
    choice: string;
    by: string;
    input?: { text: Record<string, string>; people: Record<string, string> };
  }): void;
}

export type IntakeOutcome =
  | "duplicate"
  | "dropped"
  | "routed"
  | "queued"
  | "command"
  | "setup"
  | "audited"
  | "rated"
  | "accepted"
  | "rejected"
  | "ignored";

export type { BackfillOutcome, LateArrival } from "./arrivals.ts";

export interface IntakeOptions {
  db: Db;
  audit: AuditLog;
  acl: () => Acl;
  adapter: () => ChatAdapter | undefined;
  router: Router;
  commands: OwnerCommands;
  approvals: ApprovalClicks;
  /** Blocked-host cards (src/core/network/access.ts); without it a host click is logged and dropped. */
  hosts?: HostClicks;
  /** Write grant cards (owner sessions' folders, src/core/grants): this session, always, or No. */
  grants?: { decide(i: { requestId: string; choice: string; by: string }): void };
  /** Topic cards (T11, src/core/topics): suggestions, Merge or Relate, nudges, deletes. */
  topics?: { click(i: { cardId: string; choice: string; by: string }): void };
  /** Skills and packs: a skills update card's Pin or Not now. */
  skills?: { click(i: { offerId: string; choice: string; by: string }): void };
  /** A repo-read knowledge doc's change notice (knowledge.md §2.8): Keep or Make owner-only. */
  knowledge?: { click(i: { noticeId: string; choice: string; by: string }): void };
  /** A tainted owner session's research card (safeguards §5): Run all or No. */
  research?: { click(i: { cardId: string; choice: string; by: string }): void };
  /**
   * The card listing process groups the last fushid's sessions may have left (safeguards §7 step 4): End
   * one, or Leave them. The clicked message too: a card from before a restart is edited as out of date.
   */
  leftovers?: {
    click(i: { cardId: string; choice: string; by: string; chatId: string; messageId: string }): void;
  };
  /**
   * The owner's Trust this card (owner decision 2026-12-12): vouch for the images and files they sent, when
   * those are all that marked the conversation.
   */
  trust?: { click(i: { cardId: string; choice: string; by: string }): void };
  /** T12: the coding cards (cleanup of a dirty worktree, an idle session, a failed start). */
  coding?: { click(i: { cardId: string; choice: string; by: string }): void };
  /** T19: the weekly usage report's offer card and its time-saved question. */
  metrics?: { click(i: { cardId: string; choice: string; by: string }): void };
  /** Repo clones (repo-clones.md journey g): the card asking to delete a removed repo's clone. */
  repos?: { click(i: { cardId: string; choice: string; by: string }): void };
  /** Upgrades: the confirm card and the deadline question. */
  upgrade?: { click(i: { cardId: string; choice: string; by: string }): void };
  /**
   * T17: the eval suite's save card (Save, Not this one), and every rating of FUSHI's replies (the
   * owner's 👎 offers the reply's episode as a case).
   */
  evals?: {
    click(i: { cardId: string; choice: string; by: string }): void;
    rated?(r: {
      chatId: string;
      messageId: string;
      rating: "up" | "down";
      action: string;
      byOwner: boolean;
    }): void;
  };
  /** The sticker library; without it stickers are only recorded and a sticker-card click is dropped. */
  stickers?: StickerHooks;
  /**
   * T10: the owner's message in the owner's DM quote-replying one of FUSHI's cards (a brief's changes).
   * Returns true when it took the message, which then isn't routed.
   */
  ownerReplies?: OwnerReplies;
  /**
   * When fushid started. A live message sent before this (less `clockSkewMs`) arrived while fushid was
   * down and was redelivered: it is queued as `arrived_while_down`, never routed. Unset: no such check.
   */
  startedAt?: Date;
  /** Defaults to START_CLOCK_SKEW_MS. */
  clockSkewMs?: number;
  /**
   * The live window (persona `routing.chatWindowMinutes`; DEFAULT_LIVE_WINDOW_MS): a redelivered message
   * younger than this is handled like a live one; only an older one is queued as arrived while down.
   */
  liveWindowMs?: () => number;
  /**
   * The owner's DM was just recorded by its first handled message (an adapter that can't send by ID never
   * recorded it before): the controls card can go there.
   */
  ownerDmKnown?: (chatId: string) => void;
  now?: () => Date;
  log?: (message: string) => void;
}

const PRUNE_EVERY = 1000;
/**
 * Live messages wait for a catch-up at most this long, whatever happens to it. One gate holds every chat,
 * so it stays short (live: one group's failing history read held the owner's DM a full minute).
 */
export const MAX_HOLD_MS = 10_000;
/** Long drops remembered for redeliveries (the oldest goes first). */
const AWAY_WINDOWS_MAX = 8;

export class Intake {
  readonly #o: IntakeOptions;
  readonly #now: () => Date;
  #sincePrune = 0;
  /** Redelivered messages queued while the history read runs; it takes them into its summary. */
  readonly #late = new Map<string, LateArrival>();
  #historyDone = false;
  /** Ignored clicks per person who isn't the owner, in this process. */
  readonly #nonOwnerClicks = new Map<string, number>();
  /** Unknown groups already handed to `groupAdded` in this process (guards bursts before the DB row lands). */
  readonly #firstContact = new Set<string>();
  /** Long connection drops: a live message sent in one arrived while away. */
  readonly #away: Array<{ from: number; to: number }> = [];
  /** While a catch-up runs: live messages wait on this, in arrival order. */
  #gate: { promise: Promise<void>; open: () => void; timer: ReturnType<typeof setTimeout> } | undefined;

  constructor(options: IntakeOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
  }

  /** The adapter's sink: never throws; failures are logged and the event is dropped. */
  readonly sink = (event: AdapterEvent): void => {
    this.handle(event).catch((err: unknown) =>
      this.#log(`intake: ${event.type} dropped: ${(err as Error).message}`),
    );
  };

  async handle(event: AdapterEvent): Promise<IntakeOutcome> {
    // A catch-up after a short drop is handing older messages to the router: newer ones wait for it.
    if (event.type === "message" && this.#gate) await this.#gate.promise;
    return this.#handle(event);
  }

  /**
   * A missed message younger than the live window, read back at start or after a reconnect: handled
   * exactly like one that just arrived (dedup, the ACL decision, commands, the router), never waiting for
   * the hold it runs under and never queued for its age.
   */
  caughtUp(event: MessageEvent): Promise<IntakeOutcome> {
    return this.#handle(event, true);
  }

  /** Live messages wait (in arrival order) until `release`, or `MAX_HOLD_MS` at most. */
  hold(): void {
    if (this.#gate) return;
    let open: () => void = () => {};
    const promise = new Promise<void>((r) => {
      open = r;
    });
    const timer = setTimeout(() => {
      this.#log("intake: catch-up hold timed out; live messages go on");
      this.release();
    }, MAX_HOLD_MS);
    timer.unref?.();
    this.#gate = { promise, open, timer };
  }

  release(): void {
    const gate = this.#gate;
    if (!gate) return;
    this.#gate = undefined;
    clearTimeout(gate.timer);
    gate.open();
  }

  /**
   * A drop, `from` to `to`: a live message sent in it (less the clock-skew allowance) arrived while away,
   * like one sent before the start: queued, never routed, when older than the live window.
   */
  awayWindow(from: Date, to: Date): void {
    const skew = this.#o.clockSkewMs ?? START_CLOCK_SKEW_MS;
    this.#away.push({ from: from.getTime() - skew, to: to.getTime() - skew });
    if (this.#away.length > AWAY_WINDOWS_MAX) this.#away.shift();
  }

  /** A read after a drop starts: old redeliveries wait for its summary (`takeLate`) until `historyReadDone`. */
  historyReadStarted(): void {
    this.#historyDone = false;
  }

  /**
   * A bot's message the alert poll read from a group's history (./alertpoll.ts; the platform doesn't push
   * bots' messages): the same dedup and audited ACL decision as a live one, its audit row marked
   * `via: "poll"`. `live` (sent within the live window): handled like one that just arrived (an alert
   * source's goes to the router; any other bot's is dropped). Older (the poll caught up after a stop, an
   * outage or a read that kept failing): the away list, as an alert, and the owner's summary at the next
   * `flushAway`. Never waits for the catch-up's hold: the poll doesn't run while a history read does.
   */
  async polled(event: MessageEvent, live: boolean): Promise<IntakeOutcome> {
    if (live) return this.#handle(event, true, "poll");
    if (!markEventSeen(this.#o.db, event.dedupId, this.#now())) return "duplicate";
    const decision = await this.#decide(event, "poll");
    if (decision.kind === "drop") return "dropped";
    this.#stickerSighting(event);
    this.#queueDown(event, decision, "poll");
    this.#late.set(event.dedupId, {
      dedupId: event.dedupId,
      chatId: event.chatId,
      alert: decision.kind === "alert",
    });
    return "queued";
  }

  /**
   * After a poll: what it put on the away list opens the list (unless the kill switch is on) and goes to
   * the owner's summary, once. While a history read runs its summary takes them instead.
   */
  flushAway(): void {
    if (this.#historyDone) this.#flushLate();
  }

  async #handle(event: AdapterEvent, caughtUp = false, via?: "poll"): Promise<IntakeOutcome> {
    if (!markEventSeen(this.#o.db, event.dedupId, this.#now())) return "duplicate";
    if (++this.#sincePrune >= PRUNE_EVERY) {
      this.#sincePrune = 0;
      pruneEventDedup(this.#o.db, this.#now());
    }
    switch (event.type) {
      case "message":
        return this.#message(event, caughtUp, via);
      case "bot_added":
        return this.#botAdded(event);
      case "bot_removed":
        this.#write(event.removedBy ?? "unknown", "chat.bot_removed", "audited", undefined, {
          chatId: event.chatId,
        });
        return "audited";
      case "members_added":
        return this.#membersAdded(event);
      case "rating":
      case "reaction":
        return this.#reaction(event);
      case "card_action":
        return this.#cardAction(event);
      case "bot_menu":
        return this.#botMenu(event);
    }
  }

  /**
   * A message the owner picked from the arrived-while-away list: decided again by the ACL (it may have
   * changed meanwhile), then routed as if it had just arrived. Never run as a command (the caller skips
   * those, Q3), never deduped again (its row is the one dedup kept).
   */
  async picked(event: MessageEvent): Promise<"routed" | "dropped" | "command"> {
    const decision = await this.#decide(event);
    if (decision.kind === "drop") return "dropped";
    if (
      decision.kind === "allow" &&
      decision.canCommand &&
      (OWNER_COMMAND.test(event.text.trim()) ||
        (decision.profile === "owner" && event.chatKind === "dm" && ownerDmCommand(event)))
    )
      return "command";
    this.#o.router.route({ event, decision });
    return "routed";
  }

  /**
   * A message the history read at start found: dedup, the same audited ACL decision, the chat's cursor,
   * then the inbound queue as `arrived_while_down` (alerts flagged). Never routed, never run as a command.
   */
  async backfilled(event: MessageEvent): Promise<BackfillOutcome> {
    if (!markEventSeen(this.#o.db, event.dedupId, this.#now())) return "duplicate";
    const decision = await this.#decide(event);
    if (decision.kind === "drop") return "dropped";
    this.#stickerSighting(event);
    this.#queueDown(event, decision, "history");
    return decision.kind === "alert" ? "alert" : "queued";
  }

  /**
   * The redelivered messages queued since the last call, for the history read's summary (counted there
   * once even when the read found them too, as duplicates).
   */
  takeLate(): LateArrival[] {
    const late = [...this.#late.values()];
    this.#late.clear();
    return late;
  }

  /**
   * The history read finished, failed or can't run. Redelivered messages it didn't take, and every one
   * after, open the arrived-while-away list themselves (unless the kill switch is on: the owner's start
   * opens it) and go to the owner's summary.
   */
  historyReadDone(): void {
    this.#historyDone = true;
    this.#flushLate();
  }

  /**
   * Sent before fushid started, or during a drop (less the clock-skew allowance), and older than the live
   * window by now: it arrived while fushid was away and waits for the owner. A younger one is answered.
   */
  #sentWhileAway(event: MessageEvent): boolean {
    if (event.sentAt === undefined) return false;
    const sent = new Date(event.sentAt).getTime();
    if (!Number.isFinite(sent)) return false;
    if (this.#now().getTime() - sent < (this.#o.liveWindowMs?.() ?? DEFAULT_LIVE_WINDOW_MS)) return false;
    if (
      this.#o.startedAt &&
      sent < this.#o.startedAt.getTime() - (this.#o.clockSkewMs ?? START_CLOCK_SKEW_MS)
    )
      return true;
    return this.#away.some((w) => sent >= w.from && sent < w.to);
  }

  #flushLate(): void {
    if (this.#late.size === 0) return;
    const late = this.takeLate();
    const stopped = isStopped(this.#o.db);
    const at = this.#now();
    if (!stopped) openArrivedList(this.#o.db, at);
    const chats = new Map<string, AwayChatSummary>();
    for (const m of late) {
      const c = chats.get(m.chatId) ?? {
        chatId: m.chatId,
        read: 0,
        live: 0,
        queued: 0,
        alerts: 0,
        more: false,
      };
      c.queued++;
      if (m.alert) c.alerts++;
      chats.set(m.chatId, c);
    }
    const list = [...chats.values()].sort((a, b) => b.alerts - a.alerts);
    this.#o.commands.arrivedWhileAway({
      until: (this.#o.startedAt ?? at).toISOString(),
      queued: late.length,
      alerts: late.filter((m) => m.alert).length,
      live: 0,
      chats: list,
      stopped,
      listOpened: !stopped,
    });
  }

  /** Waits in the inbound queue as arrived while down: never routed, never a command. */
  #queueDown(event: MessageEvent, decision: AllowedDecision, via: "history" | "redelivered" | "poll"): void {
    const payload: Record<string, unknown> = {
      via,
      messageId: event.messageId,
      chatKind: event.chatKind,
      senderKind: event.senderKind,
      tenantId: event.tenantId,
      mentions: event.mentions,
      mentionsBot: event.mentionsBot,
      contentType: event.contentType,
      attachments: event.attachments,
    };
    for (const k of ["threadId", "parentId", "rootId", "sentAt", "sticker"] as const) {
      if (event[k] !== undefined) payload[k] = event[k];
    }
    enqueueInbound(this.#o.db, {
      dedupId: event.dedupId,
      chatId: event.chatId,
      sender: event.senderId,
      text: event.text,
      payload,
      reason: "arrived_while_down",
      alert: decision.kind === "alert",
      receivedAt: new Date(event.sentAt ?? event.receivedAt),
    });
  }

  async #message(event: MessageEvent, caughtUp: boolean, via?: "poll"): Promise<IntakeOutcome> {
    const decision = await this.#decide(event, via);
    if (decision.kind === "drop") {
      if (event.chatKind === "group" && via !== "poll") {
        await this.#unknownGroup(event.chatId, event.dedupId, event.receivedAt, event.tenantId, {
          eventType: "message",
          mentionsBot: event.mentionsBot,
          ...(event.mentionsBot && event.senderKind === "user" ? { senderId: event.senderId } : {}),
        });
      }
      return "dropped";
    }
    this.#stickerSighting(event);
    if (!caughtUp && this.#sentWhileAway(event)) {
      this.#queueDown(event, decision, "redelivered");
      this.#late.set(event.dedupId, {
        dedupId: event.dedupId,
        chatId: event.chatId,
        alert: decision.kind === "alert",
      });
      if (this.#historyDone) this.#flushLate();
      return "queued";
    }
    if (
      decision.kind === "allow" &&
      decision.canCommand &&
      (OWNER_COMMAND.test(event.text.trim()) ||
        (decision.profile === "owner" && event.chatKind === "dm" && ownerDmCommand(event)))
    ) {
      this.#o.commands.command({ event, text: event.text, inGroup: event.chatKind === "group" });
      return "command";
    }
    const acl = this.#o.acl();
    if (
      decision.kind === "allow" &&
      event.chatKind === "dm" &&
      event.parentId !== undefined &&
      event.senderId === acl.owner.id &&
      event.tenantId === acl.owner.tenantId &&
      this.#o.ownerReplies?.take({
        chatId: event.chatId,
        parentId: event.parentId,
        text: event.text,
        by: event.senderId,
        contentType: event.contentType,
        attachments: event.attachments,
      })
    )
      return "command";
    this.#o.router.route({ event, decision });
    return "routed";
  }

  /** The audited ACL decision; a message in a chat FUSHI serves also moves that chat's cursor. */
  async #decide(event: MessageEvent, via?: "poll"): Promise<Decision> {
    const acl = this.#o.acl();
    // A post_only group keeps no cursor (the history read skips it); only the owner is heard there.
    const listed = acl.chats.some((c) => c.id === event.chatId && c.mode !== "post_only");
    const ownerDm =
      event.chatKind === "dm" && event.senderId === acl.owner.id && event.tenantId === acl.owner.tenantId;
    if (listed || ownerDm) {
      const firstOwnerDm = ownerDm && !listed && chatCursor(this.#o.db, event.chatId) === undefined;
      advanceChatCursor(
        this.#o.db,
        {
          chatId: event.chatId,
          chatKind: event.chatKind,
          messageId: event.messageId,
          at: new Date(event.sentAt ?? event.receivedAt),
        },
        this.#now(),
      );
      if (firstOwnerDm) this.#o.ownerDmKnown?.(event.chatId);
    }
    let external = false;
    if (event.chatKind === "group" && acl.chats.some((c) => c.id === event.chatId)) {
      // Fails closed: if the members can't be looked up, the group counts as having outside members.
      external = true;
      const adapter = this.#o.adapter();
      if (adapter) {
        try {
          const m = await adapter.membership(event.chatId, { maxAgeMs: INBOUND_MEMBERSHIP_MAX_AGE_MS });
          external = m.kind !== "group" || outsideMembers(m, acl.owner.tenantId) > 0;
        } catch (err) {
          this.#log(`intake: member lookup for ${event.chatId} failed: ${(err as Error).message}`);
        }
      }
    }
    return decideAndAudit(
      {
        channel: "chat",
        chatId: event.chatId,
        chatKind: event.chatKind,
        senderId: event.senderId,
        senderKind: event.senderKind,
        tenantId: event.tenantId,
        mentionsBot: event.mentionsBot,
        chatHasExternalMembers: external,
        text: event.text,
      },
      acl,
      this.#o.audit,
      via === undefined ? undefined : { via },
    );
  }

  #stickerSighting(event: MessageEvent): void {
    if (!event.sticker) return;
    recordStickerSighting(this.#o.db, {
      stickerId: event.sticker.ref,
      ...(event.sticker.label === undefined ? {} : { label: event.sticker.label }),
      chatId: event.chatId,
      messageId: event.messageId,
      sender: event.senderId,
      at: new Date(event.sentAt ?? event.receivedAt),
    });
    this.#o.stickers?.sighted({ ref: event.sticker.ref, chatId: event.chatId, messageId: event.messageId });
  }

  async #botAdded(event: BotAddedEvent): Promise<IntakeOutcome> {
    const acl = this.#o.acl();
    this.#rememberFirstContact(event.chatId);
    this.#write(event.addedBy ?? "unknown", "chat.bot_added", "setup-card", undefined, {
      chatId: event.chatId,
      addedBy: event.addedBy ?? null,
      tenantId: event.tenantId,
      chatIsExternal: event.chatIsExternal,
    });
    const { metadata, error } = await this.#fetchGroupMetadata(
      event.chatId,
      acl.owner.tenantId,
      event.addedBy,
    );
    this.#o.commands.groupAdded({
      event,
      ...(metadata ? { metadata } : {}),
      ...(error === undefined ? {} : { error }),
    });
    return "setup";
  }

  async #membersAdded(event: MembersAddedEvent): Promise<IntakeOutcome> {
    const acl = this.#o.acl();
    const outside = event.members.filter((m) => m.tenantId !== acl.owner.tenantId).length;
    this.#write("fushid", "chat.members_added", outside > 0 ? "outside-members" : "audited", undefined, {
      chatId: event.chatId,
      count: event.members.length,
      outside,
    });
    if (outside > 0 && acl.chats.some((c) => c.id === event.chatId)) {
      this.#o.commands.outsideMemberJoined({ chatId: event.chatId, count: outside });
    } else if (!acl.chats.some((c) => c.id === event.chatId)) {
      await this.#unknownGroup(
        event.chatId,
        event.dedupId,
        event.receivedAt,
        event.members[0]?.tenantId ?? acl.owner.tenantId,
        { eventType: "members_added", mentionsBot: false },
      );
    }
    return "audited";
  }

  /**
   * First contact from a group chat with no row in `groups` (for instance a group the bot created itself, so
   * the platform never sent `bot_added`): reuse the `groupAdded` setup-card path once. The inbound event
   * keeps its own drop/audit semantics; message text never crosses into the card.
   */
  async #unknownGroup(
    chatId: string,
    dedupId: string,
    receivedAt: string,
    tenantId: string,
    firstContact: GroupFirstContact,
  ): Promise<void> {
    const acl = this.#o.acl();
    if (acl.chats.some((c) => c.id === chatId)) return;
    if (this.#firstContact.has(chatId)) return;
    if (getGroup(this.#o.db, chatId) !== undefined) return;
    this.#rememberFirstContact(chatId);
    this.#write(
      firstContact.senderId ?? "fushid",
      "chat.unknown_group",
      "setup-card",
      firstContact.mentionsBot ? "mention" : firstContact.eventType,
      {
        chatId,
        eventType: firstContact.eventType,
        mentionsBot: firstContact.mentionsBot,
      },
    );
    const { metadata, error } = await this.#fetchGroupMetadata(chatId, acl.owner.tenantId);
    const event: BotAddedEvent = {
      type: "bot_added",
      dedupId: `first-contact:${dedupId}`,
      receivedAt,
      chatId,
      tenantId,
      chatIsExternal: metadata?.external === true || (metadata?.outsideMembers ?? 0) > 0,
    };
    this.#o.commands.groupAdded({
      event,
      ...(metadata ? { metadata } : {}),
      ...(error === undefined ? {} : { error }),
      firstContact,
    });
  }

  #rememberFirstContact(chatId: string): void {
    if (this.#firstContact.size >= 1000) {
      const oldest = this.#firstContact.values().next().value;
      if (oldest !== undefined) this.#firstContact.delete(oldest);
    }
    this.#firstContact.add(chatId);
  }

  async #fetchGroupMetadata(
    chatId: string,
    homeTenantId: string,
    addedBy?: string,
  ): Promise<{ metadata?: GroupMetadata; error?: string }> {
    const adapter = this.#o.adapter();
    if (!adapter) return { error: "adapter not running" };
    try {
      return { metadata: await adapter.groupMetadata(chatId, homeTenantId, addedBy) };
    } catch (err) {
      return { error: (err as Error).message };
    }
  }

  #reaction(event: Extract<AdapterEvent, { type: "rating" | "reaction" }>): IntakeOutcome {
    const acl = this.#o.acl();
    const actor = event.type === "rating" ? event.raterId : event.actorId;
    const refs: Record<string, unknown> = {
      chatId: event.chatId,
      messageId: event.messageId,
      action: event.action,
      byOwner: actor === acl.owner.id,
    };
    if (event.type === "rating") refs.rating = event.rating;
    else refs.emoji = event.emoji;
    this.#write(
      actor,
      event.type === "rating" ? "chat.rating" : "chat.reaction",
      event.action,
      undefined,
      refs,
    );
    if (event.type === "rating")
      try {
        this.#o.evals?.rated?.({
          chatId: event.chatId,
          messageId: event.messageId,
          rating: event.rating,
          action: event.action,
          byOwner: refs.byOwner === true,
        });
      } catch (err) {
        this.#log(`evals: rating not noted: ${(err as Error).message}`);
      }
    return event.type === "rating" ? "rated" : "audited";
  }

  #cardAction(event: CardActionEvent): IntakeOutcome {
    const acl = this.#o.acl();
    const refs = {
      chatId: event.chatId,
      messageId: event.messageId,
      purpose: event.value.purpose,
      refId: event.value.refId,
      choice: event.value.choice,
    };
    if (event.actorId !== acl.owner.id || event.tenantId !== acl.owner.tenantId) {
      this.#write(event.actorId, "chat.card_click", "ignored", "not-owner", refs);
      this.#nonOwnerClick(event.actorId, "card");
      return "ignored";
    }
    const result = redeemCardAction(this.#o.db, event, this.#now());
    if (!result.ok) {
      this.#write(event.actorId, "chat.card_click", "rejected", result.reason, refs);
      return "rejected";
    }
    this.#write(event.actorId, "chat.card_click", "accepted", undefined, refs);
    const t = result.token;
    if (t.purpose === "controls") {
      const input = { by: event.actorId, via: "controls_card" as const };
      if (event.value.choice === "stop") this.#o.commands.stopAll(input);
      else this.#o.commands.startAll(input);
    } else if (t.purpose === "approval") {
      this.#o.approvals.decide({
        approvalId: t.refId,
        actionHash: t.hash,
        choice: event.value.choice,
        by: event.actorId,
        token: t,
      });
    } else if (t.purpose === "sticker") {
      if (this.#o.stickers)
        this.#o.stickers.click({
          cardId: t.refId,
          choice: event.value.choice,
          by: event.actorId,
          ...(event.input ? { input: event.input } : {}),
        });
      else this.#log("sticker library not wired: sticker card click ignored");
    } else if (t.purpose === "host") {
      if (this.#o.hosts)
        this.#o.hosts.decide({ requestId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("host access not wired: host card click ignored");
    } else if (t.purpose === "grant") {
      if (this.#o.grants)
        this.#o.grants.decide({ requestId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("write grants not wired: grant card click ignored");
    } else if (t.purpose === "topic") {
      if (this.#o.topics)
        this.#o.topics.click({ cardId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("topics not wired: topic card click ignored");
    } else if (t.purpose === "skills") {
      if (this.#o.skills)
        this.#o.skills.click({ offerId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("skills not wired: skills card click ignored");
    } else if (t.purpose === "knowledge") {
      if (this.#o.knowledge)
        this.#o.knowledge.click({ noticeId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("knowledge notices not wired: knowledge card click ignored");
    } else if (t.purpose === "research") {
      if (this.#o.research)
        this.#o.research.click({ cardId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("research cards not wired: research card click ignored");
    } else if (t.purpose === "trust") {
      if (this.#o.trust)
        this.#o.trust.click({ cardId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("Trust this not wired: trust card click ignored");
    } else if (t.purpose === "leftovers") {
      if (this.#o.leftovers)
        this.#o.leftovers.click({
          cardId: t.refId,
          choice: event.value.choice,
          by: event.actorId,
          chatId: event.chatId,
          messageId: event.messageId,
        });
      else this.#log("leftover cards not wired: leftover card click ignored");
    } else if (t.purpose === "coding") {
      if (this.#o.coding)
        this.#o.coding.click({ cardId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("coding not wired: coding card click ignored");
    } else if (t.purpose === "metrics") {
      if (this.#o.metrics)
        this.#o.metrics.click({ cardId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("metrics not wired: metrics card click ignored");
    } else if (t.purpose === "repos") {
      if (this.#o.repos)
        this.#o.repos.click({ cardId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("repo clones not wired: repos card click ignored");
    } else if (t.purpose === "upgrade") {
      if (this.#o.upgrade)
        this.#o.upgrade.click({ cardId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("upgrades not wired: upgrade card click ignored");
    } else if (t.purpose === "evals") {
      if (this.#o.evals)
        this.#o.evals.click({ cardId: t.refId, choice: event.value.choice, by: event.actorId });
      else this.#log("evals not wired: eval card click ignored");
    } else {
      this.#o.commands.cardClick({
        purpose: t.purpose,
        refId: t.refId,
        choice: event.value.choice,
        by: event.actorId,
        chatId: event.chatId,
        messageId: event.messageId,
        ...(event.input ? { input: event.input } : {}),
      });
    }
    return "accepted";
  }

  /** FUSHI uses no bot menu (the controls card replaces it): every click is audited and ignored. */
  #botMenu(event: BotMenuEvent): IntakeOutcome {
    this.#write(event.actorId, "chat.bot_menu", "ignored", "no-menu", { key: event.key });
    return "ignored";
  }

  #nonOwnerClick(actorId: string, via: "card"): void {
    const count = (this.#nonOwnerClicks.get(actorId) ?? 0) + 1;
    this.#nonOwnerClicks.set(actorId, count);
    if (this.#nonOwnerClicks.size > 1_000)
      this.#nonOwnerClicks.delete(this.#nonOwnerClicks.keys().next().value as string);
    if (count === NON_OWNER_CLICK_NOTICE_AT) this.#o.commands.nonOwnerClicks({ actorId, count, via });
  }

  #write(
    actor: string,
    kind: string,
    decision: string,
    reason: string | undefined,
    refs: Record<string, unknown>,
  ) {
    this.#o.audit.write({ actor, kind, decision, refs, ...(reason === undefined ? {} : { reason }) });
  }

  #log(message: string): void {
    this.#o.log?.(message);
  }
}

/**
 * Handlers that only log (as counts, never text): for tests and tools that run the intake without the
 * router, the owner commands or the approval desk. fushid replaces every one.
 */
export function unwiredHandlers(
  log: (message: string) => void,
): Pick<IntakeOptions, "router" | "commands" | "approvals"> {
  return {
    // fushid replaces this with the router (src/core/routing).
    router: {
      route: (m) => log(`no router: ${m.decision.kind} message in ${m.event.chatKind} not routed`),
    },
    // fushid replaces this with the owner commands (src/core/commands).
    commands: {
      command: (i) => log(`no owner commands: command ignored (${i.inGroup ? "group" : "dm"})`),
      stopAll: () => log("no owner commands: stop ignored; use `fushi stop`"),
      startAll: () => log("no owner commands: start ignored; use `fushi start`"),
      nonOwnerClicks: (i) =>
        log(`no owner commands: no DM for ${i.count} ignored ${i.via} clicks by ${i.actorId}`),
      cardClick: (i) => log(`no owner commands: ${i.purpose} click ignored`),
      groupAdded: (i) =>
        log(`no owner commands: no setup card for ${i.event.chatId}${i.error ? ` (${i.error})` : ""}`),
      outsideMemberJoined: (i) => log(`no owner commands: ${i.count} outside members joined ${i.chatId}`),
      arrivedWhileAway: (s) => log(`no owner commands: no DM for ${awayLine(s)}`),
    },
    // fushid replaces this with T10's approval desk (src/core/approvals/desk.ts).
    approvals: { decide: (i) => log(`no approval desk: decision on ${i.approvalId} ignored`) },
  };
}
