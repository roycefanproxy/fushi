// The outbox (T9, walkthrough replies.md §3): every send is a registry row with an idempotency key, passed
// to the platform as its own dedup key (where the platform has one). A row is claimed once (`pending` → `sending`), and
// the claim checks the persisted stop flag (fushid's own owner-DM notices excepted) and the session's
// status, so nothing a session wrote goes out while FUSHI or that session is stopped. A stop drops waiting
// rows in its own transaction; a restart resends rows under an hour old with the same key and drops older
// ones; a clean shutdown leaves waiting rows `pending` for that resend. Sends then pass ChatOut: the form
// fallback and the membership check before every send and edit. The `ack` reaction ("seen, working on it")
// comes off again when its turn ends (`clearAcks`): best effort, a failed removal is logged and audited once
// and never retried; an ack still on its way when its turn ended comes off as soon as it is sent.
import { type OutboundMessage, type SendTarget, type Sent, THREAD_REFUSED } from "../adapter/contract.ts";
import type { ChatOut } from "../adapter/membership.ts";
import type { AuditLog } from "../audit/index.ts";
import {
  type AckScope,
  acksInScope,
  acksWanted,
  chatMessage,
  claimOutbox,
  countOutboxEdit,
  type Db,
  dropWaitingOutbox,
  getEpisode,
  getSession,
  insertOutbox,
  isStopped,
  laneLabel,
  markOutboxSent,
  markThreadless,
  type OutboxOrigin,
  type OutboxRow,
  outboxRow,
  outboxSentMessage,
  pruneOutbox,
  retargetOutbox,
  setOutboxStatus,
  setUnreact,
  waitingOutbox,
} from "../registry/index.ts";
import { offers } from "../sessions/profile-registry.ts";
import { KeyedSerial } from "../util/serial.ts";
import { fixedLineOf, withoutFixed } from "./fixed.ts";
import type { ChatPort } from "./port.ts";

/** Reasons ChatOut gives when the pre-send checks refuse: the row is `blocked`, not `failed`. */
const CHECK_REFUSALS = [
  "dm-not-owner",
  "no-membership-lookup",
  "membership-check-failed",
  "chat-not-allowlisted",
  "bot-not-member",
  "outside-members",
  "form-unsupported",
  "post-only",
];

export type OutboxOutcome =
  | { ok: true; sent: Sent; outboxId: number }
  | { ok: false; reason: string; outboxId?: number };

export interface OutboxSendOptions {
  origin: OutboxOrigin;
  sessionId?: string;
  episodeId?: string;
  /** A session message: sent no sooner than this long after the last session message in the chat. */
  gapMs?: number;
  /** A fixed key (tests, retries by the caller); a fresh UUID otherwise. */
  key?: string;
  /**
   * The send answers the owner's explicit instruction (see `SendOrigin`): kept on the row, so a resend
   * after a restart passes the same check. The only sends a `post_only` group takes.
   */
  ownerInstructed?: boolean;
}

export interface OutboxOptions {
  db: Db;
  out: Pick<ChatOut, "send" | "edit"> & Partial<Pick<ChatOut, "unreact">>;
  audit?: Pick<AuditLog, "write">;
  /** Waiting rows younger than this are resent after a restart. */
  resendWithinMs: () => number;
  /** One owner-DM line after the restart dropped stale rows. */
  notifyOwner?: (text: string) => void;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  newKey?: () => string;
  log?: (message: string) => void;
}

/**
 * Safeguards §2.8, the outbox's own backstop: a session's image goes only into that session's own chat, a
 * session whose profile offers `send_image` (the owner's DM). An image reaches a group only as fushid's
 * `/fushi send` forward (origin `fushid`, on the owner's instruction), never as a session's message.
 */
function imageRefusal(
  db: Db,
  target: SendTarget,
  message: OutboundMessage,
  o: OutboxSendOptions,
): string | undefined {
  if (message.form !== "image") return undefined;
  if (o.origin === "fushid")
    return o.ownerInstructed === true ? undefined : "an image goes out only on the owner's instruction";
  if (o.origin !== "session" || o.sessionId === undefined)
    return "an image is only a session's or the owner's forward";
  const s = getSession(db, o.sessionId);
  if (!s || target.kind !== "chat" || target.chatId !== s.chatId || !offers(s.profile, "send_image"))
    return "a session's image goes only into its own DM";
  return undefined;
}

export class Outbox {
  readonly #o: OutboxOptions;
  readonly #now: () => Date;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  /** Per chat: when the last session message was claimed, and the chain that keeps them in order. */
  readonly #lastSession = new Map<string, number>();
  readonly #chains = new KeyedSerial();
  #closed = false;
  #resumed = false;

  constructor(options: OutboxOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
  }

  /** Records the row, waits out the gap, claims it, sends it. Never sends one row twice. */
  async send(target: SendTarget, message: OutboundMessage, o: OutboxSendOptions): Promise<OutboxOutcome> {
    const db = this.#o.db;
    const chatId = target.kind === "chat" ? target.chatId : target.personId;
    const image = imageRefusal(db, target, message, o);
    if (image) {
      this.#o.audit?.write({
        actor: o.sessionId ?? "fushid",
        kind: "outbox.refused",
        decision: "refused",
        reason: image,
        refs: { chatId, form: message.form },
      });
      return { ok: false, reason: image };
    }
    // A lane whose thread the platform refused (owner decision 2026-12-13): into the chat itself, labelled,
    // with no new try at the thread.
    const lane = this.#threadLane(target, o.episodeId);
    if (lane?.ep.threadlessAt !== undefined)
      ({ target, message } = this.#unthreaded(target, message, lane.ep.episodeId));
    // Safeguards §4: a closed template is recorded on its row from the template itself (`fixedLineOf`),
    // never from the text later, and the message is stored and sent without the mark.
    const fixedLine = fixedLineOf(message);
    const row = insertOutbox(db, {
      key: o.key ?? this.#o.newKey?.() ?? `o:${crypto.randomUUID()}`,
      origin: o.origin,
      chatId,
      target,
      ...(o.sessionId ? { sessionId: o.sessionId } : {}),
      ...(o.episodeId ? { episodeId: o.episodeId } : {}),
      kind: message.form,
      payload: withoutFixed(message),
      ...(o.ownerInstructed === true ? { ownerInstructed: o.ownerInstructed } : {}),
      ...(fixedLine ? { fixedLine } : {}),
      at: this.#now(),
    });
    if (row.status === "sent" && row.sentRef && row.sentChat)
      return { ok: true, sent: { messageId: row.sentRef, chatId: row.sentChat }, outboxId: row.outboxId };
    if (row.status !== "pending")
      return { ok: false, reason: row.reason ?? row.status, outboxId: row.outboxId };
    if (o.gapMs === undefined || o.gapMs <= 0) return this.#deliver(row, ["pending"]);
    // Session messages in one chat go in order, each at least the gap after the one before.
    const gap = o.gapMs;
    return this.#chains.run(chatId, async () => {
      const last = this.#lastSession.get(chatId);
      const wait = last === undefined ? 0 : last + gap - this.#now().getTime();
      if (wait > 0) await new Promise<void>((r) => this.#setTimer(r, wait));
      const r = await this.#deliver(row, ["pending"]);
      this.#lastSession.set(chatId, this.#now().getTime());
      return r;
    });
  }

  /**
   * Edits one of FUSHI's messages. Refused while FUSHI is stopped unless it is fushid's own (an owner
   * notice, or `fushid`); counted on the row that sent the message.
   */
  async edit(
    chatId: string,
    messageId: string,
    message: OutboundMessage,
    o: { origin: OutboxOrigin; dmWith?: string; fushid?: boolean; ownerInstructed?: boolean },
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const db = this.#o.db;
    if (o.origin !== "owner_notice" && !o.fushid && isStopped(db))
      return { ok: false, reason: "FUSHI is stopped" };
    if (this.#closed) return { ok: false, reason: "fushid is shutting down" };
    const row = outboxSentMessage(db, chatId, messageId);
    if (row?.sessionId && o.origin === "session" && !o.fushid) {
      const s = db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(row.sessionId) as
        | { status: string }
        | undefined;
      if (s && (s.status === "stopped" || s.status === "closed"))
        return { ok: false, reason: "the session was stopped" };
    }
    const sent = withoutFixed(message);
    const r = await this.#o.out.edit(chatId, messageId, sent, {
      ...(o.dmWith ? { dmWith: o.dmWith } : {}),
      ...(o.ownerInstructed === true ? { ownerInstructed: o.ownerInstructed } : {}),
    });
    if (!r.ok) return { ok: false, reason: r.reason };
    // The row's template is what the edit made it: an edit into anything but a closed template drops it.
    if (row) countOutboxEdit(db, row.outboxId, sent, this.#now(), fixedLineOf(message));
    return { ok: true };
  }

  /**
   * Takes the `ack` reactions in `scope` off (after `after` settles, e.g. the turn's last beat): each row is
   * marked at once, so a later scope never picks it again and an ack still being sent comes off once it is.
   * Returns how many acks were asked to come off.
   */
  clearAcks(scope: AckScope, reason: string, after?: Promise<unknown>): number {
    const db = this.#o.db;
    const at = this.#now();
    const rows = acksInScope(db, scope).filter((r) => setUnreact(db, r.outboxId, null, "wanted", at));
    if (rows.length === 0) return 0;
    const run = () => {
      for (const r of rows) void this.#unreact(r.outboxId, reason);
    };
    if (after) void after.then(run, run);
    else run();
    return rows.length;
  }

  /** One ack asked to come off: removed once it is sent; a failure is logged and audited, never retried. */
  async #unreact(outboxId: number, why: string): Promise<void> {
    const db = this.#o.db;
    const row = outboxRow(db, outboxId);
    // Not sent yet: #deliver comes back here once it is. Dropped or failed: there is nothing to take off.
    if (row?.unreact !== "wanted" || row.status !== "sent") return;
    const unreact = this.#o.out.unreact;
    if (!row.reactionId || !row.sentChat || !row.sentRef || !unreact) {
      // A plain-text ack (no reactions here), or a platform that named no reaction: nothing to remove.
      setUnreact(db, outboxId, "wanted", "none", this.#now());
      return;
    }
    if (!setUnreact(db, outboxId, "wanted", "removing", this.#now())) return;
    let r: { ok: true } | { ok: false; reason: string };
    try {
      r = await unreact.call(this.#o.out, {
        chatId: row.sentChat,
        messageId: row.sentRef,
        reactionId: row.reactionId,
      });
    } catch (err) {
      r = { ok: false, reason: (err as Error).message };
    }
    setUnreact(db, outboxId, "removing", r.ok ? "done" : "failed", this.#now());
    if (r.ok) return;
    this.#o.log?.(`outbox: the ack on ${row.sentRef} was not removed (${why}): ${r.reason.slice(0, 200)}`);
    this.#o.audit?.write({
      actor: "fushid",
      kind: "chat.unreact",
      decision: "failed",
      reason: r.reason.slice(0, 300),
      refs: { chatId: row.sentChat, messageId: row.sentRef, why },
      at: this.#now(),
    });
  }

  /** The kill switch's `dropSends` and a session's stop or kill: waiting rows → `dropped`. */
  dropWaiting(reason: string, filter: { sessionId?: string } = {}): number {
    return dropWaitingOutbox(this.#o.db, reason, this.#now(), filter);
  }

  /**
   * Once per process, when the adapter first connects: rows left waiting by the last fushid (a clean
   * shutdown's `pending`, a crash's `sending`). While stopped every row but an owner notice is dropped; a
   * row an hour old or older is dropped as stale; the rest go out again with their own key, so a row the
   * platform already took isn't posted twice.
   */
  async resumeAtStart(): Promise<{ resent: number; stale: number; stopped: number }> {
    if (this.#resumed) return { resent: 0, stale: 0, stopped: 0 };
    this.#resumed = true;
    const db = this.#o.db;
    const now = this.#now();
    pruneOutbox(db, now);
    const within = this.#o.resendWithinMs();
    let stale = 0;
    let stopped = 0;
    const fresh: OutboxRow[] = [];
    const flag = isStopped(db);
    for (const row of waitingOutbox(db)) {
      if (flag && row.origin !== "owner_notice") {
        setOutboxStatus(db, row.outboxId, "dropped", "stopped", now);
        stopped++;
      } else if (now.getTime() - new Date(row.createdAt).getTime() >= within) {
        setOutboxStatus(db, row.outboxId, "dropped", "stale", now);
        stale++;
      } else fresh.push(row);
    }
    if (stale + stopped > 0)
      this.#o.audit?.write({
        actor: "fushid",
        kind: "outbox.dropped",
        decision: "dropped",
        refs: { stale, stopped },
        at: now,
      });
    if (stale > 0)
      this.#o.notifyOwner?.(
        `${stale} ${stale === 1 ? "reply" : "replies"} older than an hour ${stale === 1 ? "wasn't" : "weren't"} sent after the restart.`,
      );
    let resent = 0;
    for (const row of fresh) {
      const r = await this.#deliver(row, ["pending", "sending"]);
      if (r.ok) resent++;
    }
    // Acks whose turn ended while the last fushid was going down: taken off now.
    for (const row of acksWanted(db)) await this.#unreact(row.outboxId, "turn ended before the restart");
    return { resent, stale, stopped };
  }

  /**
   * The platform refused a thread for something that isn't a row (a progress card): its lane is marked
   * threadless and audited, as a refused send's is.
   */
  threadRefused(chatId: string, replyTo: string, reason: string): void {
    const lane = this.#threadLane({ kind: "chat", chatId, replyTo, inThread: true }, undefined);
    if (!lane || !markThreadless(this.#o.db, lane.ep.episodeId, this.#now())) return;
    this.#o.audit?.write({
      actor: "fushid",
      kind: "outbox.thread_refused",
      decision: "unthreaded",
      refs: { chatId, episodeId: lane.ep.episodeId, form: "progress" },
      reason: reason.slice(0, 300),
    });
  }

  /**
   * The lane a send in a thread belongs to: the episode it was sent for, else the one of the message it
   * replies to (a coding session's header, a thread's message).
   */
  #threadLane(
    target: SendTarget,
    episodeId: string | undefined,
  ): { ep: NonNullable<ReturnType<typeof getEpisode>> } | undefined {
    if (target.kind !== "chat" || !target.inThread || target.replyTo === undefined) return undefined;
    const db = this.#o.db;
    const id = episodeId ?? chatMessage(db, target.chatId, target.replyTo)?.episodeId;
    const ep = id ? getEpisode(db, id) : undefined;
    return ep ? { ep } : undefined;
  }

  /**
   * A send meant for a thread, into the chat itself: no reply, no thread; a text that isn't one of fushid's
   * closed templates opens with its lane's label (`[coding B12]`), FUSHI's own words, never a session's.
   */
  #unthreaded(
    target: SendTarget,
    message: OutboundMessage,
    episodeId: string | undefined,
  ): { target: SendTarget; message: OutboundMessage } {
    const plain: SendTarget = target.kind === "chat" ? { kind: "chat", chatId: target.chatId } : target;
    const label = episodeId ? laneLabel(this.#o.db, episodeId) : undefined;
    if (!label || message.form !== "text" || fixedLineOf(message) !== undefined)
      return { target: plain, message };
    return { target: plain, message: { ...message, text: `[${label}] ${message.text}` } };
  }

  /** Clean shutdown: deliveries from now on leave their rows `pending` for the next start. */
  close(): void {
    this.#closed = true;
  }

  async #deliver(row: OutboxRow, from: Array<"pending" | "sending">): Promise<OutboxOutcome> {
    const db = this.#o.db;
    if (this.#closed) return { ok: false, reason: "fushid is shutting down", outboxId: row.outboxId };
    const claim = claimOutbox(db, row.outboxId, this.#now(), from);
    if (!claim.ok) return { ok: false, reason: claim.reason, outboxId: row.outboxId };
    // Before the adapter's first connection (a start's own lines: an upgrade's report, a drop, a job cut
    // off) or after a clean shutdown began, a send the adapter can't take waits for resumeAtStart: ChatOut
    // audits it as held, not refused.
    const holds = this.#closed || !this.#resumed;
    const r = await this.#o.out.send(
      row.target as SendTarget,
      row.payload as OutboundMessage,
      { idempotencyKey: row.key },
      { ownerInstructed: row.ownerInstructed, ...(holds ? { holdWhenDown: true } : {}) },
    );
    const at = this.#now();
    if (r.ok) {
      markOutboxSent(db, row.outboxId, r.sent, at);
      // Its turn ended while the ack was on its way: it comes off at once.
      if (row.kind === "ack") void this.#unreact(row.outboxId, "turn ended before the ack was sent");
      return { ok: true, sent: r.sent, outboxId: row.outboxId };
    }
    // The platform refused the thread (owner decision 2026-12-13): the lane is marked threadless, and the
    // message goes into the chat itself, labelled with its lane, once.
    const target = row.target as SendTarget;
    if (r.reason.startsWith(THREAD_REFUSED) && target.kind === "chat" && target.inThread) {
      const lane = this.#threadLane(target, row.episodeId);
      const episodeId = lane?.ep.episodeId;
      if (episodeId !== undefined && markThreadless(db, episodeId, at)) {
        this.#o.audit?.write({
          actor: row.sessionId ?? "fushid",
          kind: "outbox.thread_refused",
          decision: "unthreaded",
          refs: { chatId: target.chatId, episodeId, outboxId: row.outboxId },
          reason: r.reason.slice(0, 300),
        });
        this.#o.log?.(
          `outbox: the platform refused the thread of ${episodeId} (${r.reason.slice(0, 200)}): its messages go into the chat itself from now on`,
        );
      }
      const un = this.#unthreaded(target, row.payload as OutboundMessage, episodeId);
      retargetOutbox(db, row.outboxId, un.target, withoutFixed(un.message), at);
      const again = outboxRow(db, row.outboxId);
      if (again) return this.#deliver(again, ["pending"]);
    }
    if (r.reason === "adapter-not-running" && holds) {
      setOutboxStatus(db, row.outboxId, "pending", undefined, at);
    } else {
      const blocked = CHECK_REFUSALS.some((c) => r.reason.startsWith(c));
      setOutboxStatus(db, row.outboxId, blocked ? "blocked" : "failed", r.reason.slice(0, 500), at);
    }
    return { ok: false, reason: r.reason, outboxId: row.outboxId };
  }
}

/**
 * The session manager's chat port over the outbox: session messages and fushid's lines in their chat. The
 * progress card goes straight to ChatOut (`progress`), past the outbox: it is not a reply.
 */
export function outboxChatPort(
  outbox: Outbox,
  capabilities: () => ReturnType<ChatPort["capabilities"]>,
  progress?: Pick<ChatOut, "openProgress" | "updateProgress" | "closeProgress">,
): ChatPort {
  return {
    capabilities,
    ...(progress
      ? {
          progress: {
            open: async (chatId, view, options) => {
              const r = await progress.openProgress(chatId, view, options);
              if (r.ok) return r.handle;
              // The platform refused the thread (owner decision 2026-12-13): the lane is marked threadless
              // and the card opens in the chat itself.
              if (!r.reason.startsWith(THREAD_REFUSED) || !options?.replyTo) return undefined;
              outbox.threadRefused(chatId, options.replyTo, r.reason);
              const { replyTo: _, inThread: __, ...plain } = options;
              const again = await progress.openProgress(chatId, view, plain);
              return again.ok ? again.handle : undefined;
            },
            update: async (handle, view) => (await progress.updateProgress(handle, view)).ok,
            close: (handle, summary) => progress.closeProgress(handle, summary),
          },
        }
      : {}),
    send: async (chatId, message, o) => {
      const r = await outbox.send(
        {
          kind: "chat",
          chatId,
          ...(o.replyTo ? { replyTo: o.replyTo, ...(o.inThread ? { inThread: true } : {}) } : {}),
        },
        message,
        {
          origin: o.origin ?? "session",
          sessionId: o.sessionId,
          ...(o.episodeId ? { episodeId: o.episodeId } : {}),
          ...(o.gapMs ? { gapMs: o.gapMs } : {}),
          ...(o.ownerInstructed === true ? { ownerInstructed: o.ownerInstructed } : {}),
        },
      );
      return r.ok ? { ok: true, messageId: r.sent.messageId } : { ok: false, reason: r.reason };
    },
    edit: async (chatId, messageId, message, o) =>
      (
        await outbox.edit(chatId, messageId, message, {
          origin: o?.fushid ? "fushid" : "session",
          ...(o?.fushid ? { fushid: true } : {}),
          ...(o?.ownerInstructed === true ? { ownerInstructed: o.ownerInstructed } : {}),
        })
      ).ok,
  };
}

/** ChatOut's shape over the outbox for one origin: OwnerDm and the controls card (`owner_notice`), the router (`fushid`). */
export function outboxOut(outbox: Outbox, origin: OutboxOrigin): Pick<ChatOut, "send" | "edit"> {
  return {
    send: async (target, message) => {
      const r = await outbox.send(target, message, { origin });
      return r.ok ? { ok: true, sent: r.sent } : { ok: false, reason: r.reason };
    },
    edit: async (chatId, messageId, message, options = {}) => {
      const r = await outbox.edit(chatId, messageId, message, {
        origin,
        ...(options.dmWith ? { dmWith: options.dmWith } : {}),
        ...(options.ownerInstructed === true ? { ownerInstructed: options.ownerInstructed } : {}),
      });
      return r.ok ? { ok: true, sent: { chatId, messageId } } : { ok: false, reason: r.reason };
    },
  };
}
