// The reply path in a test: a session to reply for, a chat port that records what it is handed, and a
// ReplyPath with the persona's default reply settings.
import type { Capabilities, OutboundMessage } from "../../src/core/adapter/contract.ts";
import { AuditLog } from "../../src/core/audit/index.ts";
import { PersonaConfig } from "../../src/core/config/schema.ts";
import { type Db, insertEpisode, insertSession, type SessionProfile } from "../../src/core/registry/index.ts";
import {
  builtinIdentifiers,
  type ChatPort,
  type ChatSendOptions,
  ReplyPath,
  type ReplyPathOptions,
  SessionReads,
} from "../../src/core/replychecks/index.ts";

/** An episode (`e-<sessionId>` unless named) and a session in it: model `m`, cwd `/`, dial relaxed. */
export function seedSession(
  db: Db,
  sessionId: string,
  chatId: string,
  profile: SessionProfile,
  at: Date,
  episodeId = `e-${sessionId}`,
): void {
  insertEpisode(db, { episodeId, chatId, at });
  insertSession(db, { sessionId, chatId, episodeId, profile, model: "m", cwd: "/", dial: "relaxed", at });
}

/**
 * A chat port that records every send and edit and takes them all, unless `refuse` names a reason to refuse
 * sends. A send's message ID is `<idPrefix>:om_s<n>` (n counts the sends), a reaction's the message it is on.
 */
export class FakePort implements ChatPort {
  readonly sent: Array<{ chatId: string; message: OutboundMessage; o: ChatSendOptions }> = [];
  readonly edits: Array<{ chatId: string; messageId: string; message: OutboundMessage }> = [];
  caps: Capabilities;
  refuse: string | undefined;
  readonly #idPrefix: string;
  constructor(caps: Capabilities, idPrefix = "lark") {
    this.caps = caps;
    this.#idPrefix = idPrefix;
  }
  capabilities(): Capabilities {
    return this.caps;
  }
  async send(chatId: string, message: OutboundMessage, o: ChatSendOptions) {
    if (this.refuse) return { ok: false as const, reason: this.refuse };
    this.sent.push({ chatId, message, o });
    const id = message.form === "react" ? message.on : `${this.#idPrefix}:om_s${this.sent.length}`;
    return { ok: true as const, messageId: id };
  }
  async edit(chatId: string, messageId: string, message: OutboundMessage) {
    this.edits.push({ chatId, messageId, message });
    return true;
  }
  /** Each send's text, or its form where it has none. */
  texts(): string[] {
    return this.sent.map((s) => (s.message.form === "text" ? s.message.text : s.message.form));
  }
}

const IDENTIFIERS = builtinIdentifiers(["lark", "fake"]);

/**
 * A ReplyPath over `chat` on `db`: what sessions read kept from lines of 8 characters, the persona's default
 * reply settings, no secrets, the built-in identifiers of `lark` and `fake`, and an audit log of its own on
 * `db`, at `now` when given. Any option replaced.
 */
export function testReplyPath(
  o: Pick<ReplyPathOptions, "db" | "chat"> & Partial<ReplyPathOptions>,
): ReplyPath {
  const config = PersonaConfig.parse({}).replies;
  return new ReplyPath({
    config: () => config,
    secrets: () => [],
    identifiers: () => IDENTIFIERS,
    ...o,
    reads: o.reads ?? new SessionReads({ db: o.db, minChars: () => 8 }),
    audit: o.audit ?? new AuditLog(o.db, o.now ? { now: o.now } : {}),
  });
}
