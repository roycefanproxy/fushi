// How a session's messages reach the chat (T7's port; T9 puts the outbox behind it in fushid). The reply
// path (./path.ts) is its only caller in a session; tests replace it with a fake.
import type {
  Capabilities,
  OutboundMessage,
  ProgressHandle,
  ProgressOptions,
  ProgressSummary,
  ProgressView,
} from "../adapter/contract.ts";

export interface ChatSendOptions {
  /** Quote-reply this message (groups; a thread of the owner's DM, with `inThread`). */
  replyTo?: string;
  /** Post the reply in `replyTo`'s thread (a thread conversation of the owner's DM, owner decision 2026-12-13). */
  inThread?: boolean;
  sessionId: string;
  episodeId?: string;
  /** `session` for the session's own messages, `fushid` for fushid's lines in the session's chat. */
  origin?: "session" | "fushid";
  /** A session message waits until this long after the last session message in the chat. */
  gapMs?: number;
  /**
   * The send answers the owner's explicit instruction (the turn's last message is the verified owner's
   * own): set only by the reply path, from `TurnInfo.ownerInstruction`. The only sends a `post_only` group
   * takes.
   */
  ownerInstructed?: boolean;
}

export type ChatSendResult = { ok: true; messageId: string } | { ok: false; reason: string };

export interface ChatPort {
  capabilities(): Capabilities | undefined;
  send(chatId: string, message: OutboundMessage, options: ChatSendOptions): Promise<ChatSendResult>;
  /** `fushid`: fushid's own edit, which a stop doesn't refuse. */
  edit(
    chatId: string,
    messageId: string,
    message: OutboundMessage,
    options?: { fushid?: boolean; ownerInstructed?: boolean },
  ): Promise<boolean>;
  /**
   * The progress card (capability `progressCards`): not a reply, so it skips the outbox and the reply
   * checks, and shows only an activity line in groups. Missing: no progress card, final message only.
   */
  progress?: ProgressPort | undefined;
}

/** ChatOut's progress-card calls, as the session manager uses them. */
export interface ProgressPort {
  /** `options.stop`: the Stop button's token (owner-only click), on the live card only. */
  open(chatId: string, view: ProgressView, options?: ProgressOptions): Promise<ProgressHandle | undefined>;
  update(handle: ProgressHandle, view: ProgressView): Promise<boolean>;
  /** Streaming off and the card collapsed to `summary`. */
  close(
    handle: ProgressHandle,
    summary: ProgressSummary,
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
}
