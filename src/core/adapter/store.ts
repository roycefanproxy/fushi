// The adapter's view of the registry (T5): FUSHI's own messages and the sticker library. `MemoryAdapterStore`
// serves the live check, which must not touch a running fushid's registry.
import { type Db, ownMessage, recordOwnMessage, stickerKnown } from "../registry/index.ts";
import type { AdapterStore, OutboundForm } from "./contract.ts";

type StoredForm = Exclude<OutboundForm, "ack" | "react" | "setup_list" | "image">;

/**
 * Reactions aren't messages. An image isn't kept either (its own-message table predates the form): it can't
 * be edited, pinned or rated, and `/fushi send` finds it by its outbox row.
 */
const isStored = (form: OutboundForm): boolean => form !== "ack" && form !== "react" && form !== "image";

/** The registry's name for a form: a `setup_list` card is one of FUSHI's setup cards. */
const stored = (form: OutboundForm): StoredForm => (form === "setup_list" ? "setup" : (form as StoredForm));

export class RegistryAdapterStore implements AdapterStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  recordOwnMessage(m: { messageId: string; chatId: string; form: OutboundForm; at: Date }): void {
    if (isStored(m.form)) recordOwnMessage(this.#db, { ...m, form: stored(m.form) });
  }

  ownMessage(messageId: string): { chatId: string; form: OutboundForm } | undefined {
    return ownMessage(this.#db, messageId);
  }

  stickerKnown(ref: string): boolean {
    return stickerKnown(this.#db, ref);
  }
}

export class MemoryAdapterStore implements AdapterStore {
  readonly own = new Map<string, { chatId: string; form: OutboundForm }>();
  readonly stickers = new Set<string>();

  recordOwnMessage(m: { messageId: string; chatId: string; form: OutboundForm; at: Date }): void {
    if (isStored(m.form) && !this.own.has(m.messageId))
      this.own.set(m.messageId, { chatId: m.chatId, form: stored(m.form) });
  }

  ownMessage(messageId: string): { chatId: string; form: OutboundForm } | undefined {
    return this.own.get(messageId);
  }

  stickerKnown(ref: string): boolean {
    return this.stickers.has(ref);
  }
}
