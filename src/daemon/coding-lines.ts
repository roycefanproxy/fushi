// The coding desk's lines in the owner's DM (T12, wired in compose.ts): fushid's own text about a coding
// session (its setup, its draft MR, its end). Given the coding episode's header, a line goes in that
// session's thread (owner decision 2026-12-13: each coding session lives in its own thread, its header the
// root) and is recorded with the episode, so the owner's reply there reaches the session. A lane whose thread
// the platform refused gets it in the chat itself, labelled (the outbox's fallback).
import type { SendOutcome } from "../core/adapter/membership.ts";
import type { OwnerDm } from "../core/adapter/owner.ts";
import { chatMessage, type Db, recordChatMessage } from "../core/registry/index.ts";
import type { Outbox } from "../core/replychecks/outbox.ts";

export function codingDmLine(o: {
  db: Db;
  ownerDm: Pick<OwnerDm, "chatId" | "send">;
  outbox: Pick<Outbox, "send">;
  now?: () => Date;
}): (text: string, replyTo?: string) => Promise<SendOutcome> {
  const now = o.now ?? (() => new Date());
  return async (text, replyTo) => {
    const chatId = o.ownerDm.chatId();
    const r =
      chatId === undefined
        ? await o.ownerDm.send({ form: "text", text })
        : await o.outbox.send(
            { kind: "chat", chatId, ...(replyTo ? { replyTo, inThread: true } : {}) },
            { form: "text", text },
            { origin: "fushid" },
          );
    if (r.ok && replyTo) {
      const episodeId = chatMessage(o.db, r.sent.chatId, replyTo)?.episodeId;
      if (episodeId)
        recordChatMessage(o.db, {
          chatId: r.sent.chatId,
          messageId: r.sent.messageId,
          episodeId,
          sender: "fushi",
          fromFushi: true,
          sentAt: now(),
          text,
        });
    }
    return r.ok ? { ok: true as const, sent: r.sent } : { ok: false as const, reason: r.reason };
  };
}
