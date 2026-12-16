// T5: fake chat adapter for tests. It keeps a small in-memory "platform" (chats, members, messages, sent
// messages) and implements the same contract and refusals as a real adapter: replies only into the chat the
// target names, edits only of FUSHI's own messages, stickers only by a known reference, internal IDs
// (`fake:<id>`, or `<prefix>:<id>` with another prefix) only. Capabilities are configurable, to test the
// core's fallbacks.
import {
  AdapterError,
  type AdapterEvent,
  type AdapterStore,
  type Attachment,
  type AttachmentRead,
  type AttachmentReadOptions,
  AttachmentTooLarge,
  type Capabilities,
  type CardToken,
  type ChatAdapter,
  type ConnectionLink,
  type ConnectionState,
  type ContactAccess,
  type EventSink,
  type Fit,
  type GroupListing,
  type GroupMetadata,
  type HistoryOptions,
  type HistoryRead,
  type ImagesFacet,
  type LookupOptions,
  type Membership,
  type MentionSpan,
  type MessageEvent,
  type OutboundMessage,
  type OwnMessage,
  type PersonInfo,
  type PersonMatch,
  type ProgressHandle,
  type ProgressOptions,
  type ProgressSummary,
  type ProgressView,
  type ReactionHandle,
  type ReadBack,
  type SendOptions,
  SendRefused,
  type SendTarget,
  type Sent,
  ThreadRefused,
  type UploadImageType,
  withoutStandIns,
} from "../../core/adapter/contract.ts";
import {
  FORWARD_UNREADABLE,
  type ForwardedItem,
  forwardImages,
  forwardTranscript,
} from "../../core/adapter/forward.ts";

export const FAKE_PREFIX = "fake";

export const FAKE_CAPABILITIES: Capabilities = {
  threads: true,
  quoteReply: true,
  mentions: true,
  cards: true,
  cardButtons: true,
  editInPlace: { minIntervalMs: 1_000, maxEdits: null },
  reactions: true,
  stickers: true,
  askerOnly: false,
  membershipLookup: true,
  botMenu: true,
  topNotice: false,
  pins: true,
  historyRead: true,
  dmByPersonId: true,
  progressCards: { minIntervalMs: 0 },
  attachmentRead: true,
  stickerRead: true,
  contactLookup: true,
  memberNames: true,
  // As on a platform that doesn't push them: other bots' messages are polled from the history
  // (`deliverMessage` still delivers one).
  botMessagesPushed: false,
  // The `images` facet: uploads kept in memory (`uploads`).
  imageSend: true,
};

/**
 * The fake platform's limits (`fits`): simple ones, none of them a real platform's. `send` and `edit` refuse
 * what doesn't fit, as a real platform would.
 */
export interface FakeLimits {
  /** A text message's characters at most. */
  textChars: number;
  /** A card's characters at most, counted as its JSON (every field, tokens included). */
  cardChars: number;
  /** A card's buttons at most (a setup list's every row's together). */
  buttons: number;
}

export const FAKE_LIMITS: FakeLimits = { textChars: 100_000, cardChars: 100_000, buttons: 100 };

/** Buttons on a message: its own, or every row's of a setup list. */
function buttonCount(m: OutboundMessage): number {
  if (m.form === "setup_list") return m.rows.reduce((n, r) => n + (r.resolved ? 0 : r.buttons.length), 0);
  return "buttons" in m && Array.isArray(m.buttons) ? m.buttons.length : 0;
}

/** `FakeAdapter.fits` under `limits`: pure. */
export function fakeFits(m: OutboundMessage, limits: FakeLimits): Fit {
  switch (m.form) {
    case "ack":
    case "react":
    case "sticker":
    case "image":
      return { ok: true };
    case "text":
      return m.text.length <= limits.textChars
        ? { ok: true }
        : {
            ok: false,
            reason: `the text has ${m.text.length} characters, over the fake's ${limits.textChars}`,
          };
  }
  const chars = JSON.stringify(m).length;
  if (chars > limits.cardChars)
    return { ok: false, reason: `the card has ${chars} characters, over the fake's ${limits.cardChars}` };
  const buttons = buttonCount(m);
  if (buttons > limits.buttons)
    return { ok: false, reason: `the card has ${buttons} buttons, over the fake's ${limits.buttons}` };
  return { ok: true };
}

export const fakeId = (platformId: string) => `${FAKE_PREFIX}:${platformId}`;

export function fakePlatformId(internalId: string): string {
  if (!internalId.startsWith(`${FAKE_PREFIX}:`)) throw new SendRefused("not a fake internal ID");
  return internalId.slice(FAKE_PREFIX.length + 1);
}

export interface FakeChat {
  kind: "dm" | "group";
  name: string;
  /** Platform person ID → platform tenant ID. */
  members: Map<string, string>;
  botIsMember: boolean;
  external: boolean;
  otherBots: number;
  /** The group's owner (platform ID), when set. */
  owner?: string;
  /** The group's own tenant (platform ID), when set. */
  tenant?: string;
  /** The person, for a DM. */
  peer?: string;
}

/** What went out, in platform IDs (what the platform saw). */
export interface FakeSent {
  op: "create" | "reply" | "edit" | "reaction" | "unreact";
  chat: string;
  messageId: string;
  replyTo?: string;
  inThread?: boolean;
  /** Sent to this person by ID (a `dm` target), not into a chat. */
  to?: string;
  message: OutboundMessage;
}

/** One progress-card call as the platform saw it, in platform IDs. */
export interface FakeProgressOp {
  op: "open" | "update" | "close";
  chat: string;
  messageId: string;
  view?: ProgressView;
  /** An `open`'s Stop button token. */
  stop?: CardToken;
  /** What a `close` collapsed the card to (absent where the platform can't replace a card). */
  summary?: ProgressSummary;
  /** An `open` in a thread: the message it replies to, and that it went in the thread. */
  replyTo?: string;
  inThread?: true;
}

export interface FakeAdapterOptions {
  store: AdapterStore;
  sink: EventSink;
  link?: ConnectionLink;
  capabilities?: Partial<Capabilities>;
  now?: () => Date;
  /** The internal-ID prefix (default `fake`): a second fake adapter under another name (`fake2`). */
  prefix?: string;
  /** FUSHI's own platform ID on the fake platform (default `fushi`). */
  botId?: string;
  /** The platform's limits (`fits`); FAKE_LIMITS where not given. */
  limits?: Partial<FakeLimits>;
  /**
   * Detectors a renderer of this platform adds (`extraCodeLines`, `extraLinks`): absent by default, as on
   * a platform whose markup the core's own detectors cover. Tests set them, a hostile one too: the core
   * takes their union with its own.
   */
  detectors?: {
    codeLines?: (text: string) => readonly number[];
    links?: (text: string) => readonly string[];
  };
}

/** A message someone posts on the fake platform, in platform IDs. */
export interface FakeMessage {
  id: string;
  chat: string;
  sender: string;
  tenant: string;
  /**
   * `<@id>` is a mention of that person (platform ID), shown as `@<their member name>` as a real
   * adapter shows one, with its span and ID (`<@?Name>`: a mention the platform gave no ID for). Each
   * is added to `mentions` too.
   */
  text?: string;
  senderKind?: "user" | "bot";
  /** The display name the platform gives with the message (`MessageEvent.senderName`). */
  senderName?: string;
  mentionsBot?: boolean;
  mentions?: string[];
  thread?: string;
  parent?: string;
  root?: string;
  sticker?: string;
  /**
   * Forwarded chat history: the bundle's messages as the platform let the adapter read them (rendered into
   * the text as a real adapter does), or `unreadable` (the read failed). The images the transcript
   * shows are the message's attachments; their bytes come from `images`, referenced through the bundle
   * (`fake:<id>/<key>`) as a real adapter does.
   */
  forwarded?: ForwardedItem[] | "unreadable";
  /**
   * Images the message carries (attachments `fake:<id>/<key>`), with the bytes `readAttachment` hands
   * out: an image message without text, a rich-text one with it.
   */
  images?: Array<{ key: string; bytes: Uint8Array; mediaType?: string }>;
  /** A platform event ID to dedupe on instead of the message's own (to model a redelivered event). */
  eventId?: string;
  /** When it was sent; defaults to now. */
  sentAt?: Date;
  /** The content type, where the text stands for something else (a card's text: `card`). */
  contentType?: MessageEvent["contentType"];
}

export class FakeAdapter implements ChatAdapter {
  readonly name: string;
  readonly capabilities: Capabilities;
  readonly limits: FakeLimits;
  readonly extraCodeLines?: (text: string) => readonly number[];
  readonly extraLinks?: (text: string) => readonly string[];
  readonly chats = new Map<string, FakeChat>();
  /** Platform message ID → platform chat ID. */
  readonly messages = new Map<string, string>();
  readonly sent: FakeSent[] = [];
  /** Chats whose member lookup fails. */
  readonly failLookups = new Set<string>();
  memberLookups = 0;
  /** Every message posted, delivered or not, by platform chat ID: what `readHistory` reads. */
  readonly history = new Map<string, MessageEvent[]>();
  /** FUSHI's own messages as the platform keeps them, by platform chat ID (read back with `includeOwn`). */
  readonly ownHistory = new Map<string, OwnMessage[]>();
  /** Chats whose history read fails. */
  readonly failHistory = new Set<string>();
  readonly historyReads: Array<{ chat: string } & HistoryOptions> = [];
  /** What `reachable` answers. */
  reachableAnswer = true;
  /** `reachable` calls. */
  reachableChecks = 0;
  /** `readMessage` calls, in platform IDs. */
  readonly messageReads: Array<{ chat: string; messageId: string }> = [];
  /** `readMessage` fails. */
  failMessageRead = false;
  /** Sticker bytes by platform sticker key (what a message's `sticker` names). */
  readonly stickerBytes = new Map<string, Uint8Array>();
  /** `readSticker` calls, as `<message>/<sticker>` in platform IDs. */
  readonly stickerReads: string[] = [];
  failStickerReads = false;
  /** The directory: platform person ID → name. */
  readonly directory = new Map<string, { name?: string }>();
  /** Display names as groups' member lists give them: platform person ID → name (members only). */
  readonly memberNames = new Map<string, string>();
  /** `personName` calls, as `<person>@<chat>` in platform IDs (`-` without a chat). */
  readonly nameLookups: string[] = [];
  /** What `contactAccess` reports; a lookup with `denied` answers nothing. */
  contactState: ContactAccess = { state: "ok", missingScopes: [] };
  readonly personLookups: string[] = [];
  /** Image bytes by attachment reference (`fake:<id>/<key>`), set by a message's `images`. */
  readonly attachmentBytes = new Map<
    string,
    { bytes: Uint8Array; mediaType?: string; chat: string; messageId: string }
  >();
  /** `readAttachment` calls, by reference. */
  readonly attachmentReads: string[] = [];
  /** `readAttachment` fails, or never answers. */
  failAttachments = false;
  hangAttachments = false;
  /** Pinned messages by platform chat ID, newest first. */
  readonly pins = new Map<string, string[]>();
  /** Chats whose pin calls fail. */
  readonly failPins = new Set<string>();
  /** Every `unpin` fails. */
  failUnpin = false;
  /** Platform message IDs whose edits fail. */
  readonly failEdits = new Set<string>();
  /** Forms whose sends fail (the platform times out): a send of one of them throws. */
  readonly failSends = new Set<OutboundMessage["form"]>();
  /** The platform takes no thread replies here (a reply or card with `inThread` is a ThreadRefused). */
  refuseThreads = false;
  /** The top notice by platform chat ID (capability `topNotice`). */
  readonly topNotices = new Map<string, string>();
  /** Chats that refuse a top notice. */
  readonly refuseTopNotice = new Set<string>();
  /** FUSHI's reactions still on the platform: reaction ID → the platform message it is on. */
  readonly reactions = new Map<string, string>();
  /** Every `unreact` fails (the platform refuses or times out). */
  failUnreact = false;
  unreactCalls = 0;
  /** Progress-card calls, in order. */
  readonly progress: FakeProgressOp[] = [];
  /** Progress cards still streaming: platform message IDs. */
  readonly progressCards = new Set<string>();
  /** Closed progress cards as the chat shows them: platform message ID → the summary they collapsed to. */
  readonly collapsedCards = new Map<string, ProgressSummary>();
  /** The platform can replace a sent card; `false`: a closed card stays as last shown. */
  progressCardUpdate = true;
  /** `closeProgress` can't replace the card (the platform refuses the update). */
  failProgressCollapse = false;
  /**
   * The `images` facet (capability `imageSend`): each upload is kept here by its handle (`<prefix>:img-<n>`),
   * with its bytes, as the platform would hold it. An `image` send must name one of them.
   */
  readonly uploads = new Map<string, { bytes: Uint8Array; mediaType: UploadImageType }>();
  /** `uploadImage` fails (the platform refuses or times out). */
  failUploads = false;
  readonly images?: ImagesFacet;
  readonly #o: FakeAdapterOptions;
  readonly #botPlatformId: string;
  #state: ConnectionState = { connected: false, error: "not started" };
  #next = 0;
  readonly #byKey = new Map<string, Sent>();
  readonly #cache = new Map<string, { at: number; value: Membership }>();

  constructor(options: FakeAdapterOptions) {
    this.#o = options;
    this.name = options.prefix ?? FAKE_PREFIX;
    this.#botPlatformId = options.botId ?? "fushi";
    this.capabilities = { ...FAKE_CAPABILITIES, ...options.capabilities };
    this.limits = { ...FAKE_LIMITS, ...options.limits };
    const d = options.detectors;
    if (d?.codeLines) this.extraCodeLines = d.codeLines;
    if (d?.links) this.extraLinks = d.links;
    // A facet is present exactly when its capability is set (genericity §4.1.4).
    if (this.capabilities.imageSend === true)
      this.images = {
        uploadImage: async (bytes, mediaType) => {
          if (this.failUploads) throw new AdapterError("image upload timed out");
          if (bytes.length === 0) throw new SendRefused("an empty image");
          const handle = `img-${++this.#next}`;
          this.uploads.set(handle, { bytes: new Uint8Array(bytes), mediaType });
          return this.toInternal(handle);
        },
      };
  }

  /** `<prefix>:<platform ID>`. */
  toInternal(platformId: string): string {
    return `${this.name}:${platformId}`;
  }

  /** The platform ID of one of this fake's internal IDs; refuses any other prefix. */
  toPlatform(internalId: string): string {
    if (!internalId.startsWith(`${this.name}:`)) throw new SendRefused(`not a ${this.name} internal ID`);
    return internalId.slice(this.name.length + 1);
  }

  async start(): Promise<void> {
    this.#state = { connected: true };
  }

  async stop(): Promise<void> {
    this.#state = { connected: false, error: "stopped" };
  }

  connection(): ConnectionState {
    return { ...this.#state };
  }

  /** The platform connection drops (or comes back): reported through the lifecycle link. */
  drop(error = "connection lost"): void {
    this.#state = { connected: false, error };
    this.#o.link?.disconnected(error);
  }

  restore(): void {
    this.#state = { connected: true };
    this.#o.link?.connected();
  }

  // ─── the fake platform ─────────────────────────────────────────────────────

  addGroup(
    id: string,
    o: {
      name?: string;
      members?: Record<string, string>;
      external?: boolean;
      otherBots?: number;
      owner?: string;
      tenant?: string;
    } = {},
  ): FakeChat {
    const chat: FakeChat = {
      kind: "group",
      name: o.name ?? id,
      members: new Map(Object.entries(o.members ?? {})),
      botIsMember: true,
      external: o.external ?? false,
      otherBots: o.otherBots ?? 0,
      ...(o.owner !== undefined ? { owner: o.owner } : {}),
      ...(o.tenant !== undefined ? { tenant: o.tenant } : {}),
    };
    this.chats.set(id, chat);
    this.#cache.delete(id);
    return chat;
  }

  addDm(id: string, peer: string, tenant: string): FakeChat {
    const chat: FakeChat = {
      kind: "dm",
      name: "",
      members: new Map([[peer, tenant]]),
      botIsMember: true,
      external: false,
      otherBots: 0,
      peer,
    };
    this.chats.set(id, chat);
    return chat;
  }

  /** Someone posts on the platform: delivered as a normalised event. */
  deliverMessage(m: FakeMessage): void {
    this.#o.sink(this.#post(m));
  }

  /** Someone posts while nobody is connected: kept in the chat's history only, never delivered. */
  postWhileDown(m: FakeMessage): MessageEvent {
    return this.#post(m);
  }

  /** `<@id>` and `<@?Name>` in a message's text: `@name`, with their spans (see `FakeMessage.text`). */
  #mentionsIn(raw: string): { text: string; spans: MentionSpan[]; ids: string[] } {
    let text = "";
    let last = 0;
    const spans: MentionSpan[] = [];
    const ids: string[] = [];
    for (const x of raw.matchAll(/<@(\?)?([^>]+)>/g)) {
      text += raw.slice(last, x.index);
      const start = text.length;
      const known = x[1] === undefined;
      text += `@${known ? (this.memberNames.get(x[2] as string) ?? x[2]) : x[2]}`;
      spans.push({ start, end: text.length, ...(known ? { id: this.toInternal(x[2] as string) } : {}) });
      if (known) ids.push(this.toInternal(x[2] as string));
      last = x.index + x[0].length;
    }
    return { text: text + raw.slice(last), spans, ids };
  }

  #post(m: FakeMessage): MessageEvent {
    const chat = this.chats.get(m.chat);
    if (!chat) throw new Error(`fake: no chat ${m.chat}`);
    this.messages.set(m.id, m.chat);
    // The core's mention stand-ins are dropped before mentions are marked (M7), as a real adapter does.
    const marked =
      m.forwarded === undefined ? this.#mentionsIn(withoutStandIns(m.text ?? "").trim()) : undefined;
    const text =
      m.forwarded === undefined
        ? (marked?.text ?? "")
        : m.forwarded === "unreadable" || m.forwarded.length === 0
          ? FORWARD_UNREADABLE
          : forwardTranscript(m.forwarded);
    const images = (m.images ?? []).map((im): Attachment => {
      const ref = this.toInternal(`${m.id}/${im.key}`);
      this.attachmentBytes.set(ref, {
        bytes: im.bytes,
        ...(im.mediaType ? { mediaType: im.mediaType } : {}),
        chat: m.chat,
        messageId: m.id,
      });
      return { kind: "image", ref };
    });
    const event: MessageEvent = {
      type: "message",
      dedupId: this.toInternal(m.eventId ?? `message-${m.id}`),
      receivedAt: this.#now().toISOString(),
      sentAt: (m.sentAt ?? this.#now()).toISOString(),
      chatId: this.toInternal(m.chat),
      chatKind: chat.kind,
      senderId: this.toInternal(m.sender),
      senderKind: m.senderKind ?? "user",
      ...(m.senderName === undefined ? {} : { senderName: m.senderName }),
      tenantId: this.toInternal(m.tenant),
      messageId: this.toInternal(m.id),
      mentions: [...(m.mentions ?? []).map((x) => this.toInternal(x)), ...(marked?.ids ?? [])],
      ...(marked && marked.spans.length > 0 ? { mentionSpans: marked.spans } : {}),
      mentionsBot: m.mentionsBot ?? false,
      text,
      contentType:
        m.contentType ??
        (m.forwarded !== undefined
          ? "forward"
          : m.sticker
            ? "sticker"
            : m.images?.length
              ? m.text
                ? "post"
                : "image"
              : "text"),
      attachments: Array.isArray(m.forwarded) ? forwardImages(m.forwarded, text) : images,
    };
    if (m.thread) event.threadId = this.toInternal(m.thread);
    if (m.parent) event.parentId = this.toInternal(m.parent);
    if (m.root) event.rootId = this.toInternal(m.root);
    if (m.sticker) event.sticker = { ref: this.toInternal(m.sticker) };
    const list = this.history.get(m.chat) ?? [];
    list.push(event);
    this.history.set(m.chat, list);
    return event;
  }

  /** Any other verified platform event, already normalised (bot added, card click, bot menu, …). */
  deliver(event: AdapterEvent): void {
    if (event.type === "members_added" || event.type === "bot_added" || event.type === "bot_removed") {
      this.#cache.delete(this.toPlatform(event.chatId));
    }
    this.#o.sink(event);
  }

  /** A person reacts on the platform; only reactions on FUSHI's own messages reach the core. */
  deliverReaction(r: {
    messageId: string;
    by: string;
    emoji: string;
    action?: "added" | "removed";
    eventId?: string;
  }) {
    const own = this.#o.store.ownMessage(this.toInternal(r.messageId));
    if (!own) return;
    const base = {
      dedupId: this.toInternal(
        r.eventId ?? `reaction-${r.messageId}-${r.by}-${r.emoji}-${r.action ?? "added"}`,
      ),
      receivedAt: this.#now().toISOString(),
      chatId: own.chatId,
      messageId: this.toInternal(r.messageId),
      action: r.action ?? ("added" as const),
    };
    const rating = r.emoji === "thumbsup" ? "up" : r.emoji === "thumbsdown" ? "down" : undefined;
    if (rating) this.#o.sink({ type: "rating", ...base, raterId: this.toInternal(r.by), rating });
    else this.#o.sink({ type: "reaction", ...base, actorId: this.toInternal(r.by), emoji: r.emoji });
  }

  // ─── the contract ──────────────────────────────────────────────────────────

  async send(target: SendTarget, message: OutboundMessage, options?: SendOptions): Promise<Sent> {
    // A platform's own dedup key: a send with a key seen before returns the first send's message, nothing new.
    const key = options?.idempotencyKey;
    const seen = key === undefined ? undefined : this.#byKey.get(key);
    if (seen) return seen;
    const sent = await this.#send(target, message);
    if (key !== undefined) this.#byKey.set(key, sent);
    return sent;
  }

  async #send(target: SendTarget, message: OutboundMessage): Promise<Sent> {
    if (this.failSends.has(message.form)) throw new AdapterError("send timed out");
    if (this.refuseThreads && target.kind === "chat" && target.inThread)
      throw new ThreadRefused("this chat takes no thread replies");
    if (message.form === "ack" || message.form === "react") {
      if (target.kind !== "chat") throw new SendRefused("a reaction needs the chat of the message it is on");
      this.#ensureInChat(message.on, target.chatId);
      this.sent.push({
        op: "reaction",
        chat: this.toPlatform(target.chatId),
        messageId: this.toPlatform(message.on),
        message,
      });
      const reactionId = `reaction-${++this.#next}`;
      this.reactions.set(reactionId, this.toPlatform(message.on));
      return {
        messageId: message.on,
        chatId: target.chatId,
        reaction: { chatId: target.chatId, messageId: message.on, reactionId },
      };
    }
    if (message.form === "sticker" && !this.#o.store.stickerKnown(message.sticker)) {
      throw new SendRefused("sticker not in the sticker library");
    }
    const fit = this.fits(message);
    if (!fit.ok) throw new SendRefused(fit.reason);
    if (message.form === "image") {
      if (!this.capabilities.imageSend) throw new SendRefused("images not supported");
      if (!this.uploads.has(this.toPlatform(message.image)))
        throw new SendRefused("not an image FUSHI uploaded");
    }
    let chat: string;
    const record: Partial<FakeSent> = {};
    if (target.kind === "dm") {
      if (!this.capabilities.dmByPersonId) throw new SendRefused("can't send to a person by ID");
      const person = this.toPlatform(target.personId);
      record.to = person;
      chat =
        [...this.chats.entries()].find(([, c]) => c.kind === "dm" && c.peer === person)?.[0] ??
        `dm-${person}`;
      if (!this.chats.has(chat)) this.addDm(chat, person, "unknown");
    } else {
      chat = this.toPlatform(target.chatId);
      if (!this.chats.has(chat)) throw new AdapterError("no such chat");
      if (target.replyTo !== undefined) {
        this.#ensureInChat(target.replyTo, target.chatId);
        record.replyTo = this.toPlatform(target.replyTo);
        record.inThread = target.inThread === true;
      }
    }
    const c = this.chats.get(chat);
    if (c && !c.botIsMember) throw new AdapterError("bot is not in the chat");
    const id = `sent-${++this.#next}`;
    this.messages.set(id, chat);
    this.sent.push({ op: record.replyTo ? "reply" : "create", chat, messageId: id, message, ...record });
    const sent = { messageId: this.toInternal(id), chatId: this.toInternal(chat) };
    const own = this.ownHistory.get(chat) ?? [];
    own.push({
      ...sent,
      sentAt: this.#now().toISOString(),
      text: message.form === "text" ? message.text : "",
      // FUSHI's own image reads back with no reference (a session never sees the upload's handle).
      contentType: message.form === "text" ? "text" : message.form === "image" ? "image" : "other",
      attachments: [],
      ...(target.kind === "chat" && target.replyTo ? { parentId: target.replyTo } : {}),
    });
    this.ownHistory.set(chat, own);
    this.#o.store.recordOwnMessage({ ...sent, form: message.form, at: this.#now() });
    return sent;
  }

  async unreact(handle: ReactionHandle): Promise<void> {
    this.unreactCalls++;
    if (this.failUnreact) throw new AdapterError("reaction delete timed out");
    const on = this.reactions.get(handle.reactionId);
    if (on === undefined || on !== this.toPlatform(handle.messageId))
      throw new SendRefused("not FUSHI's reaction on that message");
    this.reactions.delete(handle.reactionId);
    this.sent.push({
      op: "unreact",
      chat: this.toPlatform(handle.chatId),
      messageId: on,
      message: { form: "ack", on: handle.messageId, signal: "seen" },
    });
  }

  /** Under the fake platform's limits (`limits`). Pure. */
  fits(message: OutboundMessage): Fit {
    return fakeFits(message, this.limits);
  }

  async edit(chatId: string, messageId: string, message: OutboundMessage): Promise<void> {
    if (!this.capabilities.editInPlace) throw new SendRefused("edits not supported");
    const fit = this.fits(message);
    if (!fit.ok) throw new SendRefused(fit.reason);
    const own = this.#o.store.ownMessage(messageId);
    if (!own || own.chatId !== chatId) throw new SendRefused("not FUSHI's message in this chat");
    if (
      (own.form === "text") !== (message.form === "text") ||
      own.form === "sticker" ||
      own.form === "image" ||
      message.form === "image"
    ) {
      throw new SendRefused(`can't edit a ${own.form} into a ${message.form}`);
    }
    if (this.failEdits.has(this.toPlatform(messageId))) throw new AdapterError("edit timed out");
    this.sent.push({
      op: "edit",
      chat: this.toPlatform(chatId),
      messageId: this.toPlatform(messageId),
      message,
    });
  }

  async membership(chatId: string, options: LookupOptions = {}): Promise<Membership> {
    const id = this.toPlatform(chatId);
    const chat = this.chats.get(id);
    if (chat?.kind === "dm" && chat.peer) return { kind: "dm", peerId: this.toInternal(chat.peer) };
    const cached = this.#cache.get(id);
    const maxAge = options.maxAgeMs ?? 0;
    if (cached && maxAge > 0 && this.#now().getTime() - cached.at <= maxAge) return cached.value;
    this.memberLookups++;
    if (this.failLookups.has(id)) throw new AdapterError("member lookup timed out");
    if (!chat) throw new AdapterError("no such chat");
    const memberTenants: Record<string, number> = {};
    for (const t of chat.members.values())
      memberTenants[this.toInternal(t)] = (memberTenants[this.toInternal(t)] ?? 0) + 1;
    const value: Membership = {
      kind: "group",
      botIsMember: chat.botIsMember,
      memberCount: chat.botIsMember ? chat.members.size : 0,
      ...(chat.botIsMember ? { memberIds: [...chat.members.keys()].map((x) => this.toInternal(x)) } : {}),
      memberTenants: chat.botIsMember ? memberTenants : {},
      external: chat.external,
    };
    this.#cache.set(id, { at: this.#now().getTime(), value });
    return value;
  }

  botId(): string {
    return this.toInternal(this.#botPlatformId);
  }

  async groupMetadata(chatId: string, homeTenant: string, addedBy?: string): Promise<GroupMetadata> {
    const id = this.toPlatform(chatId);
    if (this.failLookups.has(id)) throw new AdapterError("chat lookup timed out");
    const chat = this.chats.get(id);
    if (!chat) throw new AdapterError("no such chat");
    let outside = [...chat.members.values()].filter((t) => this.toInternal(t) !== homeTenant).length;
    const external =
      chat.external || (chat.tenant !== undefined && this.toInternal(chat.tenant) !== homeTenant);
    if (external && outside === 0) outside = 1;
    const meta: GroupMetadata = {
      chatId,
      name: chat.name,
      memberCount: chat.members.size,
      outsideMembers: outside,
      otherBotCount: chat.otherBots,
      botMembers: [],
      ...(chat.owner !== undefined ? { ownerId: this.toInternal(chat.owner) } : {}),
      ...(external ? { external: true } : {}),
    };
    if (addedBy && chat.members.has(this.toPlatform(addedBy))) meta.addedByName = this.toPlatform(addedBy);
    return meta;
  }

  async leaveGroup(chatId: string): Promise<void> {
    const chat = this.chats.get(this.toPlatform(chatId));
    if (chat) chat.botIsMember = false;
    this.#cache.delete(this.toPlatform(chatId));
  }

  /** Groups whose listing fails (`listGroups` throws). */
  failGroupList = false;

  async listGroups(): Promise<GroupListing[]> {
    if (this.failGroupList) throw new AdapterError("group list timed out");
    return [...this.chats.entries()]
      .filter(([, c]) => c.kind === "group" && c.botIsMember)
      .map(([id, c]) => ({ chatId: this.toInternal(id), name: c.name }));
  }

  async reachable(): Promise<boolean> {
    this.reachableChecks++;
    return this.reachableAnswer;
  }

  async readHistory(chatId: string, options: HistoryOptions): Promise<HistoryRead> {
    const id = this.toPlatform(chatId);
    this.historyReads.push({ chat: id, ...options });
    if (!this.capabilities.historyRead) throw new AdapterError("history read not supported");
    if (this.failHistory.has(id)) throw new AdapterError("history read timed out");
    const since = options.since.getTime();
    const until = options.until.getTime();
    const inRange = (at: string | undefined) => {
      const t = new Date(at ?? 0).getTime();
      return t >= since && t <= until;
    };
    const all: Array<{ at: string; e?: MessageEvent; own?: OwnMessage }> = [
      ...(this.history.get(id) ?? [])
        .filter((e) => inRange(e.sentAt ?? e.receivedAt))
        .map((e) => ({ at: e.sentAt ?? e.receivedAt, e })),
      ...(options.includeOwn ? (this.ownHistory.get(id) ?? []) : [])
        .filter((m) => inRange(m.sentAt))
        .map((own) => ({ at: own.sentAt ?? "", own })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    const kept =
      options.order === "oldest"
        ? all.slice(0, options.limit)
        : all.slice(Math.max(0, all.length - options.limit));
    return {
      messages: kept.flatMap((x) => (x.e ? [{ ...x.e, receivedAt: this.#now().toISOString() }] : [])),
      ...(options.includeOwn ? { own: kept.flatMap((x) => (x.own ? [x.own] : [])) } : {}),
      more: all.length > options.limit,
      skipped: 0,
    };
  }

  async readMessage(chatId: string, messageId: string): Promise<ReadBack | undefined> {
    const chat = this.toPlatform(chatId);
    this.messageReads.push({ chat, messageId: this.toPlatform(messageId) });
    if (!this.capabilities.historyRead) throw new AdapterError("history read not supported");
    if (this.failMessageRead) throw new AdapterError("message read timed out");
    // Only a message the platform says is in this chat.
    if (this.messages.get(this.toPlatform(messageId)) !== chat) return undefined;
    const e = (this.history.get(chat) ?? []).find((x) => x.messageId === messageId);
    if (e) return { kind: "other", message: { ...e, receivedAt: this.#now().toISOString() } };
    const own = (this.ownHistory.get(chat) ?? []).find((x) => x.messageId === messageId);
    return own ? { kind: "own", message: own } : undefined;
  }

  async readAttachment(
    chatId: string,
    ref: string,
    options: AttachmentReadOptions,
  ): Promise<AttachmentRead | undefined> {
    this.attachmentReads.push(ref);
    if (!this.capabilities.attachmentRead) throw new AdapterError("attachment read not supported");
    if (this.hangAttachments) await new Promise(() => {});
    if (this.failAttachments) throw new AdapterError("download image: HTTP 500");
    const im = this.attachmentBytes.get(ref);
    // Only an image of a message the platform says is in this chat.
    if (!im || this.messages.get(im.messageId) !== this.toPlatform(chatId)) return undefined;
    if (im.bytes.length > options.maxBytes) throw new AttachmentTooLarge("download image: over the cap");
    const e = (this.history.get(im.chat) ?? []).find((x) => x.messageId === this.toInternal(im.messageId));
    return {
      messageId: this.toInternal(im.messageId),
      from: e ? { kind: "other", senderId: e.senderId, tenantId: e.tenantId } : { kind: "own" },
      bytes: im.bytes,
      ...(im.mediaType ? { mediaType: im.mediaType } : {}),
    };
  }

  async readSticker(
    chatId: string,
    messageId: string,
    stickerRef: string,
    options: AttachmentReadOptions,
  ): Promise<AttachmentRead | undefined> {
    const id = this.toPlatform(messageId);
    const key = this.toPlatform(stickerRef);
    this.stickerReads.push(`${id}/${key}`);
    if (this.failStickerReads) throw new AdapterError("download sticker: HTTP 500");
    if (this.messages.get(id) !== this.toPlatform(chatId)) return undefined;
    const e = (this.history.get(this.toPlatform(chatId)) ?? []).find((x) => x.messageId === messageId);
    if (!e || e.sticker?.ref !== stickerRef) return undefined;
    const bytes = this.stickerBytes.get(key);
    if (!bytes) return undefined;
    if (bytes.length > options.maxBytes) throw new AttachmentTooLarge("download sticker: over the cap");
    return {
      messageId,
      from: { kind: "other", senderId: e.senderId, tenantId: e.tenantId },
      bytes,
    };
  }

  async lookupPerson(personId: string): Promise<PersonInfo | undefined> {
    const id = this.toPlatform(personId);
    this.personLookups.push(id);
    if (this.contactState.state === "denied") return undefined;
    const p = this.directory.get(id);
    if (!p) return undefined;
    return { id: personId, ...(p.name ? { name: p.name } : {}) };
  }

  /** The member list of `chatId` first, then of any other group FUSHI is in, then the directory. */
  async personName(personId: string, options: { chatId?: string } = {}): Promise<string | undefined> {
    const id = this.toPlatform(personId);
    const chat = options.chatId === undefined ? undefined : this.toPlatform(options.chatId);
    this.nameLookups.push(`${id}@${chat ?? "-"}`);
    const groups = [...this.chats.entries()].filter(([, c]) => c.kind === "group" && c.botIsMember);
    groups.sort(([a], [b]) => (a === chat ? -1 : b === chat ? 1 : 0));
    for (const [, c] of groups)
      if (c.members.has(id) && this.memberNames.has(id)) return this.memberNames.get(id);
    return (await this.lookupPerson(personId))?.name;
  }

  async findPeople(name: string, chatIds: readonly string[]): Promise<PersonMatch[]> {
    const key = name.replace(/\s+/g, " ").trim().toLowerCase();
    const found = new Map<string, PersonMatch>();
    for (const chatId of chatIds) {
      const c = this.chats.get(this.toPlatform(chatId));
      if (c?.kind !== "group" || !c.botIsMember) continue;
      for (const id of c.members.keys()) {
        const n = this.memberNames.get(id);
        if (!n || n.replace(/\s+/g, " ").trim().toLowerCase() !== key) continue;
        const m = found.get(id) ?? { id: this.toInternal(id), name: n, chatIds: [] };
        m.chatIds.push(chatId);
        found.set(id, m);
      }
    }
    return [...found.values()];
  }

  async warmMemberNames(_chatIds: readonly string[]): Promise<void> {}

  contactAccess(): ContactAccess {
    return { state: this.contactState.state, missingScopes: [...this.contactState.missingScopes] };
  }

  async setTopNotice(chatId: string, messageId: string): Promise<void> {
    if (!this.capabilities.topNotice) throw new AdapterError("top notice not supported");
    const own = this.#o.store.ownMessage(messageId);
    if (!own || own.chatId !== chatId) throw new SendRefused("not FUSHI's message in this chat");
    const id = this.toPlatform(chatId);
    if (this.refuseTopNotice.has(id)) throw new AdapterError("top notice refused in this chat");
    this.topNotices.set(id, this.toPlatform(messageId));
  }

  async pin(chatId: string, messageId: string): Promise<void> {
    if (!this.capabilities.pins) throw new AdapterError("pins not supported");
    const own = this.#o.store.ownMessage(messageId);
    if (!own || own.chatId !== chatId) throw new SendRefused("not FUSHI's message in this chat");
    const id = this.toPlatform(chatId);
    if (this.failPins.has(id)) throw new AdapterError("pin timed out");
    const list = (this.pins.get(id) ?? []).filter((m) => m !== this.toPlatform(messageId));
    this.pins.set(id, [this.toPlatform(messageId), ...list]);
  }

  async unpin(chatId: string, messageId: string): Promise<void> {
    if (!this.capabilities.pins) throw new AdapterError("pins not supported");
    const own = this.#o.store.ownMessage(messageId);
    if (!own || own.chatId !== chatId) throw new SendRefused("not FUSHI's message in this chat");
    const id = this.toPlatform(chatId);
    if (this.failPins.has(id) || this.failUnpin) throw new AdapterError("unpin timed out");
    this.platformUnpin(id, this.toPlatform(messageId));
  }

  async pinnedMessages(chatId: string): Promise<string[]> {
    if (!this.capabilities.pins) throw new AdapterError("pins not supported");
    const id = this.toPlatform(chatId);
    if (this.failPins.has(id)) throw new AdapterError("pin list timed out");
    return (this.pins.get(id) ?? []).map((x) => this.toInternal(x));
  }

  async openProgress(
    chatId: string,
    view: ProgressView,
    options: ProgressOptions = {},
  ): Promise<ProgressHandle> {
    if (!this.capabilities.progressCards) throw new SendRefused("progress cards not supported");
    if (this.refuseThreads && options.inThread) throw new ThreadRefused("this chat takes no thread replies");
    const chat = this.toPlatform(chatId);
    const c = this.chats.get(chat);
    if (!c) throw new AdapterError("no such chat");
    if (!c.botIsMember) throw new AdapterError("bot is not in the chat");
    const id = `progress-${++this.#next}`;
    this.messages.set(id, chat);
    this.progressCards.add(id);
    this.progress.push({
      op: "open",
      chat,
      messageId: id,
      view,
      ...(options.stop ? { stop: options.stop } : {}),
      ...(options.replyTo ? { replyTo: options.replyTo } : {}),
      ...(options.inThread ? { inThread: true } : {}),
    });
    return { chatId, messageId: this.toInternal(id), ref: `card-${id}` };
  }

  async updateProgress(handle: ProgressHandle, view: ProgressView): Promise<void> {
    const id = this.toPlatform(handle.messageId);
    if (!this.progressCards.has(id)) throw new SendRefused("not an open progress card");
    this.progress.push({ op: "update", chat: this.toPlatform(handle.chatId), messageId: id, view });
  }

  async closeProgress(handle: ProgressHandle, summary: ProgressSummary): Promise<void> {
    const id = this.toPlatform(handle.messageId);
    if (!this.progressCards.has(id)) throw new SendRefused("not an open progress card");
    this.progressCards.delete(id);
    const chat = this.toPlatform(handle.chatId);
    if (!this.progressCardUpdate) {
      this.progress.push({ op: "close", chat, messageId: id });
      return;
    }
    this.progress.push({ op: "close", chat, messageId: id, summary });
    if (this.failProgressCollapse) throw new AdapterError("card update refused");
    this.collapsedCards.set(id, summary);
  }

  /** Someone unpins a message on the platform (platform IDs). */
  platformUnpin(chat: string, messageId: string): void {
    this.pins.set(
      chat,
      (this.pins.get(chat) ?? []).filter((m) => m !== messageId),
    );
  }

  #ensureInChat(messageId: string, chatId: string): void {
    if (this.messages.get(this.toPlatform(messageId)) !== this.toPlatform(chatId)) {
      throw new SendRefused("the quoted message is not in the target chat");
    }
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }
}
