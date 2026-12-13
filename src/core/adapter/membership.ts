// The membership check before every send (T5; T9 puts the outbox and reply checks in front of it): the chat
// is still allowlisted, the bot is still a member and no member from outside your organisation has joined. A DM
// goes only to the owner in M0. A `post_only` group takes a send or an edit only when it answers the
// owner's explicit instruction (`ownerInstructed`: the owner session's `post_to_group`, or a reply in a turn
// the owner's own message started); every automatic path (the router's lines, owner notices, progress
// cards, jobs, watches, follow-ups) is refused there as `post-only`. A check that fails or errors returns
// "don't send" with the reason.
import type { Acl } from "../config/schema.ts";
import {
  type ChatAdapter,
  type Membership,
  type OutboundMessage,
  type ProgressHandle,
  type ProgressOptions,
  type ProgressSummary,
  type ProgressView,
  type ReactionHandle,
  type SendOptions,
  SendRefused,
  type SendTarget,
  type Sent,
  THREAD_REFUSED,
  ThreadRefused,
} from "./contract.ts";
import { planForm } from "./forms.ts";

/** The pre-send lookup may reuse a result this old (member-join events clear the cache at once). */
export const SEND_MEMBERSHIP_MAX_AGE_MS = 5_000;

export type SendCheck = { ok: true } | { ok: false; reason: string };

/** Where a send came from, for the pre-send check. */
export interface SendOrigin {
  /**
   * The send answers the owner's explicit instruction: the owner session's `post_to_group`, or a reply in
   * a turn whose last message is the verified owner's own. The only sends a `post_only` group takes; only
   * the reply path sets it (from `TurnInfo.ownerInstruction`), nothing automatic.
   */
  ownerInstructed?: boolean;
  /**
   * The caller keeps the send and sends it again once the adapter runs: the outbox before the adapter's
   * first connection, or after a clean shutdown began. A send the adapter can't take now is then reported
   * as held (`onHeld`), not refused; the reason it returns is still `adapter-not-running`.
   */
  holdWhenDown?: boolean;
}

/** The audit reason of a send held for the chat connection (`SendOrigin.holdWhenDown`). */
export const HELD_FOR_CONNECTION = "adapter-not-running: waits for the chat connection";

/** Members from outside the owner's organisation; a group the platform marks external counts at least one. */
export function outsideMembers(m: Extract<Membership, { kind: "group" }>, homeTenant: string): number {
  let n = 0;
  for (const [tenant, count] of Object.entries(m.memberTenants)) if (tenant !== homeTenant) n += count;
  return m.external && n === 0 ? 1 : n;
}

export async function checkBeforeSend(
  chatOrPerson: SendTarget,
  acl: Acl,
  adapter: ChatAdapter,
  maxAgeMs = SEND_MEMBERSHIP_MAX_AGE_MS,
  origin: SendOrigin = {},
): Promise<SendCheck> {
  if (chatOrPerson.kind === "dm") {
    return chatOrPerson.personId === acl.owner.id ? { ok: true } : { ok: false, reason: "dm-not-owner" };
  }
  const chatId = chatOrPerson.chatId;
  const listed = acl.chats.find((c) => c.id === chatId);
  if (listed?.mode === "post_only" && origin.ownerInstructed !== true)
    return { ok: false, reason: "post-only" };
  if (listed && !adapter.capabilities.membershipLookup) return { ok: false, reason: "no-membership-lookup" };
  let m: Membership;
  try {
    m = await adapter.membership(chatId, { maxAgeMs });
  } catch (err) {
    return { ok: false, reason: `membership-check-failed: ${(err as Error).message}` };
  }
  if (m.kind === "dm") {
    return m.peerId === acl.owner.id ? { ok: true } : { ok: false, reason: "dm-not-owner" };
  }
  if (!listed) return { ok: false, reason: "chat-not-allowlisted" };
  if (!m.botIsMember) return { ok: false, reason: "bot-not-member" };
  if (outsideMembers(m, acl.owner.tenantId) > 0 && !listed.allowExternalMembers) {
    return { ok: false, reason: "outside-members" };
  }
  return { ok: true };
}

export type SendOutcome = { ok: true; sent: Sent } | { ok: false; reason: string };

export interface ChatOutOptions {
  /** The running adapter, if any. */
  adapter: () => ChatAdapter | undefined;
  /** The live ACL, read at every send so a revocation stops work in flight. */
  acl: () => Acl;
  /** Every refusal, for the audit log; never holds message text. */
  onRefused?: (target: SendTarget, form: OutboundMessage["form"] | "progress", reason: string) => void;
  /** Every send held for the chat connection (`SendOrigin.holdWhenDown`), for the audit log; no text. */
  onHeld?: (target: SendTarget, form: OutboundMessage["form"], reason: string) => void;
  /**
   * Every progress-card call the platform failed (`open`, `update`, `close`), for the audit log (`card.op`);
   * `reason` is the adapter's error (the platform's code and message), never card text.
   */
  onCardFailed?: (chatId: string, op: "open" | "update" | "close", reason: string) => void;
}

/** Every send and edit goes through here: the form fallback, then the membership check, then the adapter. */
export class ChatOut {
  readonly #o: ChatOutOptions;

  constructor(options: ChatOutOptions) {
    this.#o = options;
  }

  async send(
    target: SendTarget,
    message: OutboundMessage,
    options?: SendOptions,
    origin: SendOrigin = {},
  ): Promise<SendOutcome> {
    const adapter = this.#o.adapter();
    if (!adapter) {
      if (!origin.holdWhenDown) return this.#refuse(target, message, "adapter-not-running");
      this.#o.onHeld?.(target, message.form, HELD_FOR_CONNECTION);
      return { ok: false, reason: "adapter-not-running" };
    }
    const planned = planForm(message, adapter.capabilities);
    if (!planned) return this.#refuse(target, message, `form-unsupported: ${message.form}`);
    const check = await checkBeforeSend(target, this.#o.acl(), adapter, SEND_MEMBERSHIP_MAX_AGE_MS, origin);
    if (!check.ok) return this.#refuse(target, message, check.reason);
    try {
      return { ok: true, sent: await adapter.send(target, planned, options) };
    } catch (err) {
      const why =
        err instanceof ThreadRefused ? THREAD_REFUSED : err instanceof SendRefused ? "refused" : "failed";
      return this.#refuse(target, message, `${why}: ${(err as Error).message}`);
    }
  }

  /**
   * Edits one of FUSHI's own messages in `chatId`. `dmWith`: the chat is the DM FUSHI sent the message to
   * that person in (fushid's own owner-DM cards), checked as a DM to that person; the adapter still edits
   * only its own message in that chat.
   */
  async edit(
    chatId: string,
    messageId: string,
    message: OutboundMessage,
    options: { dmWith?: string } & SendOrigin = {},
  ): Promise<SendOutcome> {
    const target: SendTarget =
      options.dmWith === undefined ? { kind: "chat", chatId } : { kind: "dm", personId: options.dmWith };
    const adapter = this.#o.adapter();
    if (!adapter) return this.#refuse(target, message, "adapter-not-running");
    if (!adapter.capabilities.editInPlace) return this.#refuse(target, message, "edit-unsupported");
    const planned = planForm(message, adapter.capabilities);
    if (!planned) return this.#refuse(target, message, `form-unsupported: ${message.form}`);
    const check = await checkBeforeSend(target, this.#o.acl(), adapter, SEND_MEMBERSHIP_MAX_AGE_MS, {
      ...(options.ownerInstructed === true ? { ownerInstructed: options.ownerInstructed } : {}),
    });
    if (!check.ok) return this.#refuse(target, message, check.reason);
    try {
      await adapter.edit(chatId, messageId, planned);
      return { ok: true, sent: { chatId, messageId } };
    } catch (err) {
      const why = err instanceof SendRefused ? "refused" : "failed";
      return this.#refuse(target, message, `${why}: ${(err as Error).message}`);
    }
  }

  /**
   * Removes one of FUSHI's own reactions. No membership check: taking a reaction back posts nothing, and a
   * stop doesn't hold it (the kill switch removes the acks it leaves behind).
   */
  async unreact(handle: ReactionHandle): Promise<{ ok: true } | { ok: false; reason: string }> {
    const adapter = this.#o.adapter();
    if (!adapter) return { ok: false, reason: "adapter-not-running" };
    try {
      await adapter.unreact(handle);
      return { ok: true };
    } catch (err) {
      const why = err instanceof SendRefused ? "refused" : "failed";
      return { ok: false, reason: `${why}: ${(err as Error).message}` };
    }
  }

  /**
   * Opens a progress card in `chatId` (capability `progressCards`) after the same membership check as a
   * send. It is not a reply and never goes through the outbox: it collapses when its turn ends.
   */
  async openProgress(
    chatId: string,
    view: ProgressView,
    options: ProgressOptions = {},
  ): Promise<{ ok: true; handle: ProgressHandle } | { ok: false; reason: string }> {
    const target: SendTarget = { kind: "chat", chatId };
    const adapter = this.#o.adapter();
    if (!adapter) return this.#refuseProgress(target, "adapter-not-running");
    if (!adapter.capabilities.progressCards) return this.#refuseProgress(target, "progress-unsupported");
    const check = await checkBeforeSend(target, this.#o.acl(), adapter);
    if (!check.ok) return this.#refuseProgress(target, check.reason);
    try {
      return { ok: true, handle: await adapter.openProgress(chatId, view, options) };
    } catch (err) {
      const why =
        err instanceof ThreadRefused ? THREAD_REFUSED : err instanceof SendRefused ? "refused" : "failed";
      const reason = `${why}: ${(err as Error).message}`;
      if (why === "failed") {
        this.#cardFailed(chatId, "open", reason);
        return { ok: false, reason };
      }
      return this.#refuseProgress(target, reason);
    }
  }

  /** Updates an open progress card; the membership check runs again (a revocation stops it). */
  async updateProgress(
    handle: ProgressHandle,
    view: ProgressView,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const target: SendTarget = { kind: "chat", chatId: handle.chatId };
    const adapter = this.#o.adapter();
    if (!adapter) return this.#refuseProgress(target, "adapter-not-running");
    const check = await checkBeforeSend(target, this.#o.acl(), adapter);
    if (!check.ok) return this.#refuseProgress(target, check.reason);
    try {
      await adapter.updateProgress(handle, view);
      return { ok: true };
    } catch (err) {
      return this.#cardFailed(handle.chatId, "update", err);
    }
  }

  /**
   * Switches a progress card off and collapses it to `summary`. No membership check: the summary holds no
   * more than the card already showed (sanitised tool labels, never arguments).
   */
  async closeProgress(
    handle: ProgressHandle,
    summary: ProgressSummary,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const adapter = this.#o.adapter();
    if (!adapter) return { ok: false, reason: "adapter-not-running" };
    try {
      await adapter.closeProgress(handle, summary);
      return { ok: true };
    } catch (err) {
      return this.#cardFailed(handle.chatId, "close", err);
    }
  }

  #cardFailed(chatId: string, op: "open" | "update" | "close", err: unknown): { ok: false; reason: string } {
    const reason =
      typeof err === "string"
        ? err
        : `${err instanceof SendRefused ? "refused" : "failed"}: ${(err as Error).message}`;
    try {
      this.#o.onCardFailed?.(chatId, op, reason);
    } catch {}
    return { ok: false, reason };
  }

  #refuseProgress(target: SendTarget, reason: string): { ok: false; reason: string } {
    this.#o.onRefused?.(target, "progress", reason);
    return { ok: false, reason };
  }

  #refuse(target: SendTarget, message: OutboundMessage, reason: string): SendOutcome {
    this.#o.onRefused?.(target, message.form, reason);
    return { ok: false, reason };
  }
}

/**
 * ChatOut's `chat.send` audit rows: `refused` with the check's reason, or `held` for a send the outbox keeps
 * until the chat connects (it goes out then, so it isn't lost).
 */
export function chatSendAudit(audit: {
  write(e: {
    actor: string;
    kind: string;
    decision: string;
    reason?: string;
    refs?: Record<string, unknown>;
  }): unknown;
}): Pick<ChatOutOptions, "onRefused" | "onHeld"> {
  const row = (decision: "refused" | "held") => (target: SendTarget, form: string, reason: string) => {
    audit.write({ actor: "fushid", kind: "chat.send", decision, reason, refs: { target, form } });
  };
  return { onRefused: row("refused"), onHeld: row("held") };
}
