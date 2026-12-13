// fushid's own messages to the owner (T5; design §14 Stopping, §16 Owner app): the controls card, the
// stopped and started confirmations, the arrived-while-away summary, approval cards and alerts all go out
// here. Where the adapter sends to a person by ID (capability `dmByPersonId`) they go to the owner's ID from
// the ACL, so they reach the owner on the first start, before the owner ever wrote to FUSHI; the first one
// sent while the owner's DM is unknown records the chat it landed in as the owner's DM (its `chat_cursors`
// row, `ownerDmChat`), which the next start's history read covers. Without the capability they wait for the
// owner's first DM and go into that chat. Every send still passes ChatOut's checks (a DM only to the owner).
// A card with buttons (the controls card, an approval card) carries a token issued for the chat it goes to;
// sent by ID before that chat is known, it goes out with a token for no chat (no click counts), then is
// edited in place at once with a token for the chat it landed in (`sendCard`).
import type { AuditLog } from "../audit/index.ts";
import type { Acl } from "../config/schema.ts";
import { type Db, ownerDmChat, recordOwnerDmChat } from "../registry/index.ts";
import type { ChatAdapter, OutboundMessage, SendOptions, SendTarget } from "./contract.ts";
import type { ChatOut, SendOutcome } from "./membership.ts";

/** The chat a card token names while its card goes to the owner by ID: no click comes from it. */
export const CHAT_PENDING = "";

export interface OwnerDmOptions {
  db: Db;
  adapter: () => ChatAdapter | undefined;
  /** Sends and edits with the pre-send checks. */
  out: Pick<ChatOut, "send" | "edit">;
  acl: () => Acl;
  audit?: AuditLog;
  now?: () => Date;
  log?: (message: string) => void;
}

export class OwnerDm {
  readonly #o: OwnerDmOptions;

  constructor(options: OwnerDmOptions) {
    this.#o = options;
  }

  /** The owner's DM chat, once recorded. */
  chatId(): string | undefined {
    return ownerDmChat(this.#o.db);
  }

  /** Whether a message can reach the owner now: the DM is known, or the adapter sends to a person by ID. */
  reachable(adapter: ChatAdapter): boolean {
    return adapter.capabilities.dmByPersonId || this.chatId() !== undefined;
  }

  /**
   * Sends to the owner by ID (or into the known DM without `dmByPersonId`); records the DM if unknown.
   * `replyTo`: quote-reply one of the DM's messages, once the DM is known (by ID it goes as a plain send).
   */
  async send(
    message: OutboundMessage,
    options?: SendOptions,
    replyTo?: string,
    inThread?: boolean,
  ): Promise<SendOutcome> {
    const known = this.chatId();
    const adapter = this.#o.adapter();
    let target: SendTarget = { kind: "dm", personId: this.#o.acl().owner.id };
    if (adapter && !adapter.capabilities.dmByPersonId) {
      if (known === undefined) return { ok: false, reason: "owner-dm-unknown" };
      target = { kind: "chat", chatId: known };
    }
    if (replyTo !== undefined && known !== undefined)
      target = { kind: "chat", chatId: known, replyTo, ...(inThread === true ? { inThread: true } : {}) };
    const r = await this.#o.out.send(target, message, options);
    if (r.ok && known === undefined) {
      const at = (this.#o.now ?? (() => new Date()))();
      if (recordOwnerDmChat(this.#o.db, { chatId: r.sent.chatId, messageId: r.sent.messageId, at })) {
        this.#o.log?.(`owner DM: recorded ${r.sent.chatId} from a ${message.form} sent by the owner's ID`);
        this.#o.audit?.write({
          actor: "fushid",
          kind: "chat.owner_dm",
          decision: "recorded",
          refs: { chatId: r.sent.chatId, messageId: r.sent.messageId, form: message.form },
          at,
        });
      }
    }
    return r;
  }

  /**
   * Sends a card whose buttons carry a token for its chat: `build(chatId)` makes it for that chat. While
   * the owner's DM is unknown it goes by ID built for CHAT_PENDING, then is edited in place with
   * `build(<the chat it landed in>)`; the last `build` is the card the owner sees.
   */
  async sendCard(
    build: (chatId: string) => OutboundMessage,
    options?: SendOptions,
    replyTo?: string,
    inThread?: boolean,
  ): Promise<SendOutcome> {
    const known = this.chatId();
    if (known !== undefined) return this.send(build(known), options, replyTo, inThread);
    const r = await this.send(build(CHAT_PENDING), options);
    if (!r.ok) return r;
    const e = await this.#o.out.edit(r.sent.chatId, r.sent.messageId, build(r.sent.chatId), {
      dmWith: this.#o.acl().owner.id,
    });
    // The card is out; its buttons work from its next edit (a state change or the renewal).
    if (!e.ok) this.#o.log?.(`owner DM: card ${r.sent.messageId} not re-issued for its chat: ${e.reason}`);
    return r;
  }
}
