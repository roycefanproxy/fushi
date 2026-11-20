// The Replay chat (T17, docs/m0/walkthroughs/evals.md §2.4): the chat platform of an eval replay. It is the
// fake platform (../fake), with the same contract and refusals as a real adapter, and nothing behind it:
// every send, edit, reaction, sticker and card is captured with the virtual clock's time and posted
// nowhere; membership comes from the case's chats; history and quoted messages from the case's messages.
import type {
  MessageEvent,
  OutboundMessage,
  SendOptions,
  SendTarget,
  Sent,
} from "../../core/adapter/contract.ts";
import type { ReplayChat, ReplayChatFactory, ReplayPost, ReplaySend } from "../../core/evals/replay.ts";
import { FAKE_PREFIX, FakeAdapter, fakeId } from "../fake/index.ts";

type Captured = Omit<ReplaySend, "chat"> & { chatId: string };

class ReplayAdapter extends FakeAdapter {
  readonly captured: Captured[] = [];
  readonly #now: () => Date;

  constructor(o: ConstructorParameters<typeof FakeAdapter>[0] & { now: () => Date }) {
    super(o);
    this.#now = o.now;
  }

  override async send(target: SendTarget, message: OutboundMessage, options?: SendOptions): Promise<Sent> {
    const before = this.sent.length;
    const sent = await super.send(target, message, options);
    for (const s of this.sent.slice(before)) this.captured.push(capture(s, this.#now()));
    return sent;
  }

  override async edit(chatId: string, messageId: string, message: OutboundMessage): Promise<void> {
    const before = this.sent.length;
    await super.edit(chatId, messageId, message);
    for (const s of this.sent.slice(before)) this.captured.push(capture(s, this.#now()));
  }
}

function capture(s: FakeAdapter["sent"][number], at: Date): Captured {
  const m = s.message;
  return {
    at: at.toISOString(),
    chatId: fakeId(s.chat),
    op: s.op,
    messageId: fakeId(s.messageId),
    ...(s.replyTo ? { replyTo: fakeId(s.replyTo) } : {}),
    form: m.form,
    ...("text" in m && typeof m.text === "string" ? { text: m.text } : {}),
    ...(m.form === "details"
      ? { text: [m.title, m.summary, ...m.sections.map((x) => `${x.title}: ${x.body}`)].join("\n") }
      : {}),
    ...(m.form === "react" ? { emoji: m.emoji } : {}),
    ...(m.form === "ack" ? { emoji: "ack" } : {}),
    ...(m.form === "sticker" ? { sticker: m.sticker } : {}),
  };
}

/** The Replay chat for one variant. */
export const replayChat: ReplayChatFactory = (o): ReplayChat => {
  const adapter = new ReplayAdapter({ store: o.store, sink: o.sink, now: o.now });
  void adapter.start();
  return {
    adapter,
    prefix: FAKE_PREFIX,
    id: fakeId,
    addGroup: (id, g) => {
      adapter.addGroup(id, { name: g.name, members: g.members });
      for (const person of Object.keys(g.members)) adapter.memberNames.set(person, person);
    },
    addDm: (id, peer, tenant) => {
      adapter.addDm(id, peer, tenant);
    },
    post: (m: ReplayPost): MessageEvent =>
      adapter.postWhileDown({
        id: m.id,
        chat: m.chat,
        sender: m.sender,
        tenant: m.tenant,
        text: m.text,
        senderKind: m.senderKind,
        mentionsBot: m.mentionsBot,
        mentions: m.mentions,
        ...(m.parent ? { parent: m.parent } : {}),
        ...(m.root ? { root: m.root } : {}),
        sentAt: m.sentAt,
      }),
    sent: () => adapter.captured.map((s) => ({ ...s })),
  };
};
