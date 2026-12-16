// The Lark adapter (T5): Lark's long connection in, the REST API out. Platform IDs stay in here: events
// leave with internal IDs only, and every outgoing ID is mapped back here. A reply goes only to the chat the
// target names (the quoted message must belong to it), edits only touch FUSHI's own messages in the same
// chat, and stickers go out only by a reference the sticker library holds. The connection reconnects by
// itself, each change reported to the lifecycle. The SDK's own loop is slow (its first retry after a random
// 0–30 s, then every interval the server sets, about 2 min, and the server's pong overwrites any value
// set here), so the adapter drives reconnection: a watch ticks every 5 s; a tick much later than due means
// the machine slept, and the adapter reconnects at once (or keeps a connection the SDK still has open after a
// short nap); while disconnected each tick checks the platform's endpoint is reachable and, once it is,
// replaces the long connection with a fresh one, backing off (5 s doubling to 60 s) while reachable
// attempts keep failing. A replaced connection is closed first, so there is never a second live client
// (the long connection hands each event to one client only). At start the core reads each served chat's recent history (`readHistory`,
// `im.v1.message.list`), because Lark doesn't redeliver what was sent while nobody was connected; those
// messages are normalised by the same code as live ones. A message to a person by ID goes out with
// `im.v1.message.create` and `receive_id_type: "union_id"` (Lark opens the DM if there is none); the created
// message names the DM's chat, read back with `im.v1.message.get` if it doesn't. The controls card in the
// owner's DM is made the chat's top notice with `im.v1.chatTopNotice.putTopNotice` (a message top notice,
// `action_type: "1"`); where Lark refuses that the core pins it with `im.v1.pin.create`, and `im.v1.pin.list`
// tells the core whether it still is (`im.v1.pin.delete` unpins the card a newer one replaced). The `text` form goes out as a rich-text post (one `md` element), plain
// text where Lark refuses the post; an `ack` or `react` returns the reaction's ID, which
// `im.v1.messageReaction.delete` takes to remove it again (the `ack` comes off when its turn ends). A long
// turn's progress card is a CardKit card entity (`cardkit.v1.card.create`, streaming mode off so its Stop
// button stays clickable), sent as an interactive message that references it; its activity line (steps
// and elapsed time, never answer text) is refreshed by replacing the whole entity (`cardkit.v1.card.update`,
// each call with the card's next `sequence`, at most every 2 s), and when its segment ends (before a
// reply, or at the turn's end) the entity is replaced by the collapsed summary, without the button. It is
// never recalled: `im.v1.message.delete` leaves a notice in the chat.
import { createHash } from "node:crypto";
import {
  type AckSignal,
  AdapterError,
  type AdapterStore,
  type Attachment,
  type AttachmentRead,
  type AttachmentReadOptions,
  AttachmentTooLarge,
  type Capabilities,
  type CardActionEvent,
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
  type MessageEvent,
  type OutboundMessage,
  type OwnMessage,
  type PersonInfo,
  type PersonMatch,
  type ProgressHandle,
  type ProgressOptions,
  type ProgressSummary,
  type ProgressView,
  type ReactEmoji,
  type ReactionHandle,
  type ReadBack,
  type SendOptions,
  SendRefused,
  type SendTarget,
  type Sent,
  ThreadRefused,
} from "../../core/adapter/contract.ts";
import {
  FORWARD_CAPS,
  FORWARD_UNREADABLE,
  type ForwardedItem,
  forwardImages,
  forwardTranscript,
} from "../../core/adapter/forward.ts";
import {
  fitsLark,
  IMAGE_KEY,
  progressCard,
  progressSummaryCard,
  type RenderedMessage,
  renderMessage,
} from "./cards.ts";
import { LARK_PREFIX, toInternal, toPlatform } from "./ids.ts";
import {
  cardFormInput,
  forwardedOf,
  type HistoryContext,
  type HistoryItem,
  historyToRaw,
  isForwardItem,
  isOwnItem,
  itemAttachments,
  larkTime,
  type NormaliseContext,
  normaliseBotAdded,
  normaliseBotMenu,
  normaliseBotRemoved,
  normaliseCardAction,
  normaliseMessage,
  normaliseUsersAdded,
  ownMessageOf,
  type RawBotAdded,
  type RawBotMenu,
  type RawBotRemoved,
  type RawCardAction,
  type RawMessage,
  type RawReaction,
  type RawUsersAdded,
  UNKNOWN_TENANT,
  unknownPeople,
} from "./normalise.ts";
import type { LarkConnection, LarkHandlers, LarkSdk } from "./sdk.ts";

export const LARK_CAPABILITIES: Capabilities = {
  threads: true,
  quoteReply: true,
  mentions: true,
  cards: true,
  cardButtons: true,
  // Lark lets a text or post message be edited a limited number of times; cards are patched in place.
  editInPlace: { minIntervalMs: 1_500, maxEdits: 20 },
  reactions: true,
  stickers: true,
  askerOnly: false,
  membershipLookup: true,
  botMenu: true,
  topNotice: true,
  pins: true,
  historyRead: true,
  dmByPersonId: true,
  // CardKit streaming: one element update at most every 500 ms per card, well inside its per-card rate.
  progressCards: { minIntervalMs: 2_000 },
  // `im.v1.messageResource.get` (type `image`); an image inside a forwarded bundle by the bundle's ID.
  attachmentRead: true,
  // `im.v1.messageResource.get` with type `file` (type `image` answers code 40009 for a sticker).
  stickerRead: true,
  // `contact.v3.user.get`, for the people inside the app's contact range (which may be the owner alone).
  contactLookup: true,
  // `im.v1.chatMembers.get` (names come with the list, no contact range needed), cached per group.
  memberNames: true,
  // The long connection never carries messages other bots and apps post: alert sources are polled.
  botMessagesPushed: false,
  // `im.v1.image.create` (type `message`), then an `image` message naming the key (safeguards §2.8).
  imageSend: true,
  // Safeguards §2.5: Lark neither links nor previews text inside code in the two markdown renderings FUSHI
  // uses. Lark's docs don't say (the send-message content page documents the post `md` element's code blocks
  // and links, https://open.larksuite.com/document/server-docs/im-v1/message-content-description/create_json;
  // the card markdown page is silent too,
  // https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/rich-text), so
  // the evidence is the owner's live check on the Lark desktop and mobile apps, 2026-12-04: a post with one
  // `md` element and a JSON 2.0 card with `markdown` elements in the owner's DM, each with `example.com`,
  // `https://example.com/x` and a dotted config key outside code, in inline code and in a fenced code block.
  // On both, only the text outside code was clickable; nothing inside inline code or the code block was
  // clickable or previewed, and no message showed a link preview. In a plain text message the backticks show
  // as written, so nothing there is code. Where a field isn't shown as markdown (a plain text fallback, a
  // card's plain-text title and summary) or is reshaped (cut, wrapped in bold, put after mentions), a
  // message whose code links were left as written shows its `strict` text, which the core held with code
  // treated as prose (./cards.ts).
  linksInCode: false,
};

/** Lark takes an upload of at most 10 MB, at most 12000 px a side (its upload docs). */
export const LARK_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** Directory lookups are kept this long (a miss: `CONTACT_MISS_TTL_MS`). */
export const CONTACT_TTL_MS = 60 * 60 * 1000;
export const CONTACT_MISS_TTL_MS = 10 * 60 * 1000;
/** One directory lookup waits at most this long. */
export const CONTACT_TIMEOUT_MS = 3_000;
/**
 * The app permission a directory lookup needs for the user's name. Lark names the scope it lacks in a
 * refusal (code 99991672); a name the app may not read is left out of an answer, which is recorded as the
 * scope missing.
 */
export const CONTACT_SCOPES = { name: "contact:user.base:readonly" } as const;
/** Lark's code for a call refused for want of a permission (its message lists the scopes that would do). */
const NO_SCOPE = 99991672;
/** Lark's codes for a person outside the app's contact range (its directory visibility). */
const OUT_OF_RANGE = new Set([40004, 41050, 40014]);
/**
 * A group's member names (`im.v1.chatMembers.get`) are kept this long; a membership event refreshes them
 * at once. A list that couldn't be read is tried again after `MEMBER_NAMES_MISS_TTL_MS`.
 */
export const MEMBER_NAMES_TTL_MS = 6 * 60 * 60 * 1000;
export const MEMBER_NAMES_MISS_TTL_MS = 10 * 60 * 1000;

/**
 * Events the app may be subscribed to that the core has no use for: read receipts and a person opening
 * FUSHI's DM. Acknowledged with no work and no log line.
 */
export const IGNORED_EVENTS: readonly string[] = [
  "im.message.message_read_v1",
  "im.chat.access_event.bot_p2p_chat_entered_v1",
];

/** `im.v1.pin.list` pages; the controls card is looked for among this many pins at most. */
const PIN_PAGE_MAX = 50;
const PIN_PAGES_MAX = 4;
/** `listGroups`: groups per page, and pages at most. */
const GROUP_PAGE_MAX = 100;
const GROUP_PAGES_MAX = 20;

/** `im.v1.message.list` returns at most 50 items a page. */
const HISTORY_PAGE_MAX = 50;

/** One forwarded bundle's read: at most this many `im.v1.message.get` calls (nested bundles), this long. */
export const FORWARD_READS_MAX = 6;
export const FORWARD_READ_TIMEOUT_MS = 5_000;
/** Of that, directory lookups naming a transcript's senders may take this long; the rest stay participants. */
export const FORWARD_NAMING_MS = 2_000;

/** Lark's reaction names for the `ack` and `react` forms. */
export const ACK_EMOJI: Record<AckSignal, string> = { seen: "OnIt", done: "DONE", picked_up: "OnIt" };
export const REACT_EMOJI: Record<ReactEmoji, string> = {
  laugh: "LAUGH",
  thanks: "THANKS",
  agree: "THUMBSUP",
  love: "HEART",
  clap: "APPLAUSE",
  party: "PARTY",
  fire: "Fire",
  thinking: "THINKING",
};
const RATING_EMOJI: Record<string, "up" | "down"> = { thumbsup: "up", thumbsdown: "down" };

export interface LarkAdapterOptions {
  appId: string;
  sdk: LarkSdk;
  store: AdapterStore;
  sink: EventSink;
  link?: ConnectionLink;
  now?: () => Date;
  log?: (message: string) => void;
  /** How long `start` waits for the first connection before returning (still connecting). */
  firstConnectTimeoutMs?: number;
  backoff?: { initialMs: number; maxMs: number };
  /** The reconnect watch (wake from sleep, network back, backoff); `false` turns it off (tests). */
  watch?: LarkWatchOptions | false;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface LarkWatchOptions {
  /** How often the watch ticks (default 5 s). */
  tickMs?: number;
  /** A tick at least this much later than due means the process was asleep (default 20 s). */
  wakeGapMs?: number;
  /**
   * After a sleep at least this long, a connection the SDK still calls open isn't trusted (its pings were
   * frozen too) and is replaced (default 60 s); after a shorter one it is kept when the SDK says it is up.
   */
  staleAfterMs?: number;
  /** While reachable, forced attempts wait this long after the first, doubling (default 5 s)… */
  retryMs?: number;
  /** …up to this (default 60 s). */
  maxRetryMs?: number;
}

export const LARK_WATCH_DEFAULTS: Required<LarkWatchOptions> = {
  tickMs: 5_000,
  wakeGapMs: 20_000,
  staleAfterMs: 60_000,
  retryMs: 5_000,
  maxRetryMs: 60_000,
};

/** Why the watch replaced the long connection, as logged. */
export type ForcedReconnect = "wake" | "network back" | "dropped" | "backoff";

/** A failure that a retry won't fix (bad credentials, missing permission), with Lark's code when it gave one. */
class PermanentError extends AdapterError {
  readonly code: number | undefined;

  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

/**
 * Lark's codes for an access token it won't take: missing (99991661), invalid (99991663, 99991665), not a
 * token at all (99991671) or expired (99991677). A new token fixes them, unlike other refusals.
 */
const TOKEN_REFUSED = new Set([99991661, 99991663, 99991665, 99991671, 99991677]);

/** How long a top notice that failed for a reason a retry may fix waits before its one retry. */
export const TOP_NOTICE_RETRY_MS = 5_000;

const CACHE_MAX = 5_000;

function remember<K, V>(map: Map<K, V>, key: K, value: V, max = CACHE_MAX): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value as K);
}

type CardFormInput = NonNullable<CardActionEvent["input"]>;

/** A display name as `findPeople` compares it: case and spacing aside. */
function nameKey(name: string): string {
  return name.replace(/\s+/g, " ").trim().toLowerCase();
}

export class LarkAdapter implements ChatAdapter {
  readonly name = LARK_PREFIX;
  readonly capabilities = LARK_CAPABILITIES;
  /**
   * The `images` facet: the bytes (fushid's re-encoded PNG or JPEG) go to `POST /open-apis/im/v1/images`
   * with type `message`, through the client's raw request so Lark's own code comes back (the SDK's
   * `im.v1.image.create` returns only the body's `data`, null on a refusal) and the call takes the
   * caller's abort signal. The key it returns is the handle (`lark:img_…`). The key goes only into the
   * `image` form's content; FUSHI's own image messages read back without it (`ownMessageOf`). Needs the
   * app permission `im:resource`; its refusal says so.
   */
  readonly images: ImagesFacet = {
    uploadImage: async (bytes, _mediaType, o = {}) => {
      if (bytes.length === 0) throw new SendRefused("an empty image");
      if (bytes.length > LARK_IMAGE_MAX_BYTES) throw new SendRefused("an image over Lark's 10 MB limit");
      o.signal?.throwIfAborted();
      let res: { code?: number; msg?: string; data?: { image_key?: string } };
      try {
        res = await this.#call("upload image", async () => {
          const r = (await this.#o.sdk.client.request({
            method: "POST",
            url: "/open-apis/im/v1/images",
            data: { image_type: "message", image: Buffer.from(bytes) },
            headers: { "Content-Type": "multipart/form-data" },
            ...(o.signal ? { signal: o.signal } : {}),
          })) as { code?: number; msg?: string; data?: { image_key?: string } } | null | undefined;
          if (!r || typeof r.code !== "number")
            throw new AdapterError("upload image: Lark gave no answer code");
          return r;
        });
      } catch (err) {
        if (err instanceof AdapterError && err.message.includes(`code ${NO_SCOPE}`))
          throw new PermanentError(
            `upload image: Lark refused it for want of a permission (code ${NO_SCOPE}): the app needs im:resource (upload images)`,
          );
        throw err;
      }
      const key = res.data?.image_key;
      if (!key || !IMAGE_KEY.test(key)) throw new AdapterError("upload image: Lark returned no image key");
      return toInternal(key);
    },
  };
  readonly #o: LarkAdapterOptions;
  readonly #now: () => Date;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  #botOpenId: string | undefined;
  #conn: LarkConnection | undefined;
  #generation = 0;
  #state: ConnectionState = { connected: false, error: "not started" };
  #running = false;
  #attempts = 0;
  #retry: unknown;
  #settle: (() => void) | undefined;
  /** `#connect` is between its start and handing the SDK a new connection (the bot-info call). */
  #connecting = false;
  /** The watch: its timer, the last tick's wall-clock time, forced attempts while reachable, the probe. */
  #tick: unknown;
  #lastTick = 0;
  #forced = { count: 0, nextAt: 0 };
  #sawUnreachable = false;
  #probing = false;
  /** union_id → open_id and name, for outgoing mentions. */
  readonly #people = new Map<string, { openId: string | undefined; name: string | undefined }>();
  /** open_id → union_id: the history list names people by open_id only. */
  readonly #unionByOpen = new Map<string, string>();
  /** message_id → chat_id, for checking reply targets. */
  readonly #messageChats = new Map<string, string>();
  /** message_id → how a `text` form went out (a post, or plain text after a refused post), for its edits. */
  readonly #textTypes = new Map<string, "post" | "text">();
  /** p2p chat_id → the person's union_id. */
  readonly #dmPeers = new Map<string, string>();
  /** chat_id → the group's name, from its chat info: a shared group is named by it. */
  readonly #chatNames = new Map<string, string>();
  readonly #members = new Map<string, { at: number; value: Membership }>();
  /**
   * Live messages waiting for the one before them: a forwarded bundle is read before its event goes to the
   * sink, and the messages after it wait, so the core still gets them in the order they arrived.
   */
  #inbound: Promise<void> = Promise.resolve();
  #inboundWaiting = 0;
  /** union_id → the directory's answer (undefined: a miss), with when it was looked up. */
  readonly #contacts = new Map<string, { at: number; value: PersonInfo | undefined }>();
  /**
   * Group chat_id → its members' names by union_id, from the member list (undefined: the list couldn't
   * be read), with when it was read. Only groups FUSHI is in: a removal drops the group's entry.
   */
  readonly #memberNames = new Map<string, { at: number; names: Map<string, string> | undefined }>();
  /** Member-list reads running now, by chat_id (shared by everyone asking meanwhile). */
  readonly #memberReads = new Map<string, Promise<Map<string, string> | undefined>>();
  #contactAccess: ContactAccess = { state: "unknown", missingScopes: [] };
  /**
   * Per transcript (its labels map): the chat it was forwarded into, and when reading member lists and
   * the directory for its senders stops (wall-clock time).
   */
  readonly #namingUntil = new WeakMap<Map<string, string>, { until: number; chat: string }>();
  #contactLogged = "";
  /** Open progress cards by platform message ID: the card entity, its last sequence, what it shows. */
  readonly #progress = new Map<
    string,
    {
      cardId: string;
      chat: string;
      sequence: number;
      activity: string;
      headline: string | undefined;
      stop?: CardToken;
    }
  >();

  constructor(options: LarkAdapterOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.#clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  connection(): ConnectionState {
    return { ...this.#state };
  }

  /** Resolves once connected, once the first attempt failed (retrying), or after the first-connect timeout. */
  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    this.#attempts = 0;
    this.#forced = { count: 0, nextAt: 0 };
    this.#sawUnreachable = false;
    this.#startWatch();
    const settled = new Promise<void>((resolve) => {
      this.#settle = resolve;
    });
    let timer: unknown;
    const timeout = new Promise<void>((resolve) => {
      timer = this.#setTimer(resolve, this.#o.firstConnectTimeoutMs ?? 20_000);
    });
    try {
      await this.#connect();
      await Promise.race([settled, timeout]);
    } catch (err) {
      this.#running = false;
      this.#stopWatch();
      throw err;
    } finally {
      this.#clearTimer(timer);
      this.#settle = undefined;
    }
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#stopWatch();
    this.#generation++;
    if (this.#retry !== undefined) this.#clearTimer(this.#retry);
    this.#retry = undefined;
    const conn = this.#conn;
    this.#conn = undefined;
    try {
      conn?.close();
    } catch {}
    this.#state = { connected: false, error: "stopped" };
  }

  /** One attempt: FUSHI's bot identity, then a fresh long connection. Throws only on a permanent failure. */
  async #connect(): Promise<void> {
    const gen = ++this.#generation;
    this.#connecting = true;
    try {
      if (this.#botOpenId === undefined) this.#botOpenId = await this.#botInfo();
    } catch (err) {
      if (gen === this.#generation) this.#connecting = false;
      if (err instanceof PermanentError && this.#attempts === 0) throw err;
      this.#failed(gen, (err as Error).message);
      return;
    }
    if (gen !== this.#generation || !this.#running) return;
    this.#connecting = false;
    // Never two live clients: whatever connection is left is closed before the next one is made.
    this.#closeConn();
    const conn = this.#o.sdk.connect(this.#handlers(), {
      onReady: () => this.#up(gen),
      onReconnected: () => this.#up(gen),
      onReconnecting: () => {
        if (gen === this.#generation) this.#setState(false, "reconnecting");
      },
      onError: (err) => this.#failed(gen, err.message),
    });
    this.#conn = conn;
    try {
      await conn.start();
    } catch (err) {
      this.#failed(gen, (err as Error).message);
    }
  }

  #up(gen: number): void {
    if (gen !== this.#generation || !this.#running) return;
    this.#attempts = 0;
    this.#forced = { count: 0, nextAt: 0 };
    this.#sawUnreachable = false;
    this.#setState(true);
  }

  #closeConn(): void {
    const conn = this.#conn;
    this.#conn = undefined;
    try {
      conn?.close();
    } catch {}
  }

  // ─── the reconnect watch ───────────────────────────────────────────────────

  #watchOptions(): Required<LarkWatchOptions> | undefined {
    if (this.#o.watch === false) return undefined;
    return { ...LARK_WATCH_DEFAULTS, ...this.#o.watch };
  }

  #startWatch(): void {
    const w = this.#watchOptions();
    if (!w || this.#tick !== undefined) return;
    this.#lastTick = this.#now().getTime();
    this.#tick = this.#setTimer(() => this.#onTick(), w.tickMs);
  }

  #stopWatch(): void {
    if (this.#tick !== undefined) this.#clearTimer(this.#tick);
    this.#tick = undefined;
  }

  /** One tick: a wake from sleep when it came much later than due; otherwise the down-time check. */
  #onTick(): void {
    this.#tick = undefined;
    const w = this.#watchOptions();
    if (!w || !this.#running) return;
    const now = this.#now().getTime();
    const gap = now - this.#lastTick;
    this.#lastTick = now;
    this.#tick = this.#setTimer(() => this.#onTick(), w.tickMs);
    if (gap - w.tickMs >= w.wakeGapMs) {
      this.#woke(gap, w);
      return;
    }
    if (!this.#state.connected) void this.#whileDown(now, w);
  }

  /**
   * The process slept (`asleepMs` since the last tick). Disconnected: reconnect now. Connected: keep the
   * connection only after a short nap the SDK still calls up; after a longer sleep its pings were frozen
   * too and the server may have dropped it, so it is replaced (and the drop reported, so what was missed is
   * read back).
   */
  #woke(asleepMs: number, w: Required<LarkWatchOptions>): void {
    const asleep = `asleep ${Math.round(asleepMs / 1000)} s`;
    // If this attempt fails, the backoff goes on from its first step.
    const backoff = { count: 1, nextAt: this.#now().getTime() + w.retryMs };
    this.#forced = { count: 0, nextAt: 0 };
    if (!this.#state.connected) {
      this.#forceReconnect("wake", asleep);
      this.#forced = backoff;
      return;
    }
    const sdkUp = this.#conn?.status?.().connected ?? true;
    if (sdkUp && asleepMs < w.staleAfterMs) {
      this.#log(`woke (${asleep}); the long connection is still up`);
      return;
    }
    this.#forceReconnect("wake", sdkUp ? `${asleep}, the connection can't be trusted` : asleep);
    this.#forced = backoff;
  }

  /**
   * Disconnected: is the endpoint reachable? Once it is after being unreachable, reconnect now; while it
   * stays reachable and no attempt is running, reconnect on the backoff.
   */
  async #whileDown(now: number, w: Required<LarkWatchOptions>): Promise<void> {
    if (this.#probing) return;
    this.#probing = true;
    let reachable: boolean;
    try {
      reachable = this.#o.sdk.reachable ? await this.#o.sdk.reachable() : true;
    } catch {
      reachable = false;
    } finally {
      this.#probing = false;
    }
    if (!this.#running || this.#state.connected) return;
    if (!reachable) {
      this.#sawUnreachable = true;
      return;
    }
    if (this.#sawUnreachable) {
      // Whatever attempt is running started while the network was gone: replace it.
      this.#sawUnreachable = false;
      this.#forceReconnect("network back");
      this.#forced = { count: 1, nextAt: now + w.retryMs };
      return;
    }
    if (this.#attempting() || now < this.#forced.nextAt) return;
    this.#forceReconnect(this.#forced.count === 0 ? "dropped" : "backoff");
    const wait = Math.min(w.maxRetryMs, w.retryMs * 2 ** this.#forced.count);
    this.#forced = { count: this.#forced.count + 1, nextAt: now + wait };
  }

  /** A connection attempt is running: ours (the bot-info call) or the SDK's (pull config, handshake). */
  #attempting(): boolean {
    if (this.#connecting) return true;
    return this.#conn?.status?.().attempting ?? false;
  }

  /** Replaces the long connection with a fresh one now; the old one is closed first. */
  #forceReconnect(reason: ForcedReconnect, detail?: string): void {
    if (!this.#running) return;
    this.#log(`reconnecting now (${reason}${detail ? `: ${detail}` : ""})`);
    if (this.#retry !== undefined) this.#clearTimer(this.#retry);
    this.#retry = undefined;
    this.#generation++;
    this.#connecting = false;
    this.#closeConn();
    if (this.#state.connected) this.#setState(false, reason);
    void this.#connect().catch((e: unknown) => this.#log(`reconnect: ${(e as Error).message}`));
  }

  /** The SDK gave up (or we never got going): close, report, and try again after a backoff. */
  #failed(gen: number, error: string): void {
    if (gen !== this.#generation || !this.#running) return;
    this.#generation++;
    this.#connecting = false;
    this.#closeConn();
    this.#setState(false, error);
    const { initialMs, maxMs } = this.#o.backoff ?? { initialMs: 1_000, maxMs: 60_000 };
    const base = Math.min(maxMs, initialMs * 2 ** this.#attempts);
    const delay = Math.round(base * (0.8 + 0.4 * (this.#o.random ?? Math.random)()));
    this.#attempts++;
    this.#retry = this.#setTimer(() => {
      this.#retry = undefined;
      if (this.#running)
        void this.#connect().catch((e: unknown) => this.#log(`reconnect: ${(e as Error).message}`));
    }, delay);
  }

  #setState(connected: boolean, error?: string): void {
    const next: ConnectionState = connected ? { connected } : { connected, error: error ?? "disconnected" };
    const changed = next.connected !== this.#state.connected || next.error !== this.#state.error;
    this.#state = next;
    this.#settle?.();
    if (!changed) return;
    if (connected) this.#o.link?.connected();
    else this.#o.link?.disconnected(next.error);
  }

  async #botInfo(): Promise<string> {
    const r = (await this.#call("bot info", () =>
      this.#o.sdk.client.request({ url: "/open-apis/bot/v3/info", method: "GET" }),
    )) as { bot?: { open_id?: string } };
    const id = r.bot?.open_id;
    if (!id) throw new PermanentError("bot info: no bot identity (is the bot capability on?)");
    return id;
  }

  // ─── inbound ───────────────────────────────────────────────────────────────

  #ctx(): NormaliseContext {
    return {
      botOpenId: this.#botOpenId,
      now: this.#now,
      ...this.#names(),
      rememberPerson: (union, openId, name) => {
        const was = this.#people.get(union);
        remember(this.#people, union, { openId: openId ?? was?.openId, name: name ?? was?.name });
        if (openId) remember(this.#unionByOpen, openId, union);
      },
    };
  }

  /** The names a shared group or contact is shown by, as far as this adapter learnt them. */
  #names(): Pick<NormaliseContext, "chatName" | "personName"> {
    return {
      chatName: (chat) => this.#chatNames.get(chat),
      personName: (open) => {
        const union = this.#unionByOpen.get(open);
        return union ? this.#people.get(union)?.name : undefined;
      },
    };
  }

  #handlers(): LarkHandlers {
    const on =
      <T>(fn: (raw: T) => void) =>
      (data: unknown) => {
        try {
          fn(data as T);
        } catch (err) {
          this.#log(`event dropped: ${(err as Error).message}`);
        }
        // Never await the core: the platform redelivers events not acknowledged in time.
        return undefined;
      };
    return {
      "im.message.receive_v1": on<RawMessage>((raw) => {
        const e = normaliseMessage(raw, this.#ctx());
        if (!e) return;
        const chat = raw.message.chat_id;
        remember(this.#messageChats, raw.message.message_id, chat);
        const union = raw.sender.sender_id?.union_id;
        if (e.chatKind === "dm" && e.senderKind === "user" && union) remember(this.#dmPeers, chat, union);
        this.#inboundMessage(e, raw.message.message_id);
      }),
      "im.chat.member.bot.added_v1": on<RawBotAdded>((raw) => {
        // The setup card's metadata read lists the members, which caches their names.
        if (raw.chat_id) {
          this.#members.delete(raw.chat_id);
          this.#memberNames.delete(raw.chat_id);
        }
        const e = normaliseBotAdded(raw, this.#ctx());
        if (e) this.#o.sink(e);
      }),
      "im.chat.member.bot.deleted_v1": on<RawBotRemoved>((raw) => {
        // Not in the group any more: its member names are forgotten, never used again.
        if (raw.chat_id) {
          this.#members.delete(raw.chat_id);
          this.#memberNames.delete(raw.chat_id);
        }
        const e = normaliseBotRemoved(raw, this.#ctx());
        if (e) this.#o.sink(e);
      }),
      "im.chat.member.user.added_v1": on<RawUsersAdded>((raw) => {
        if (raw.chat_id) {
          this.#members.delete(raw.chat_id);
          this.#refreshMemberNames(raw.chat_id);
        }
        const e = normaliseUsersAdded(raw, this.#ctx());
        if (e) this.#o.sink(e);
      }),
      "im.chat.member.user.deleted_v1": on<{ chat_id?: string }>((raw) => {
        if (raw.chat_id) {
          this.#members.delete(raw.chat_id);
          this.#refreshMemberNames(raw.chat_id);
        }
      }),
      "im.message.reaction.created_v1": on<RawReaction>((raw) => this.#reaction(raw, "added")),
      "im.message.reaction.deleted_v1": on<RawReaction>((raw) => this.#reaction(raw, "removed")),
      "card.action.trigger": on<RawCardAction>((raw) => {
        const e = normaliseCardAction(raw, this.#ctx());
        if (!e) return;
        const form = cardFormInput(raw);
        if (!form) {
          this.#o.sink(e);
          return;
        }
        // A form's person picks are open_ids: mapped to internal IDs (a pick that can't be is left out);
        // its group picks are chat IDs.
        void this.#formInput(form)
          .then((input) => {
            e.input = input;
            this.#o.sink(e);
          })
          .catch((err: unknown) => this.#log(`event dropped: ${(err as Error).message}`));
      }),
      "application.bot.menu_v6": on<RawBotMenu>((raw) => {
        const e = normaliseBotMenu(raw, this.#ctx());
        if (e) this.#o.sink(e);
      }),
      // Subscribed by the app but of no use to the core: handled silently, so the SDK doesn't warn
      // "no … handle" for every read receipt, and nothing reaches the intake.
      ...Object.fromEntries(IGNORED_EVENTS.map((type) => [type, () => undefined])),
    };
  }

  /**
   * A live message to the sink: at once, unless it is a forwarded bundle (read first, never throwing) or
   * waits behind one.
   */
  #inboundMessage(e: MessageEvent, platformId: string): void {
    if (e.contentType !== "forward" && this.#inboundWaiting === 0) {
      this.#o.sink(e);
      return;
    }
    this.#inboundWaiting++;
    this.#inbound = this.#inbound
      .then(async () => {
        if (e.contentType === "forward") await this.#expandForward(e, platformId);
        this.#o.sink(e);
      })
      .catch((err: unknown) => this.#log(`event dropped: ${(err as Error).message}`))
      .finally(() => {
        this.#inboundWaiting--;
      });
  }

  /** Only reactions by people on FUSHI's own messages; 👍/👎 become ratings. */
  #reaction(raw: RawReaction, action: "added" | "removed"): void {
    const union = raw.user_id?.union_id;
    const emoji = raw.reaction_type?.emoji_type;
    if (!raw.message_id || !union || !emoji || raw.operator_type !== "user") return;
    const messageId = toInternal(raw.message_id);
    const own = this.#o.store.ownMessage(messageId);
    if (!own) return;
    const base = {
      dedupId: toInternal(
        raw.event_id ?? `reaction/${raw.message_id}/${union}/${emoji}/${action}/${raw.action_time ?? ""}`,
      ),
      receivedAt: this.#now().toISOString(),
      chatId: own.chatId,
      messageId,
      action,
    };
    const rating = RATING_EMOJI[emoji.toLowerCase()];
    if (rating) this.#o.sink({ type: "rating", ...base, raterId: toInternal(union), rating });
    else this.#o.sink({ type: "reaction", ...base, actorId: toInternal(union), emoji });
  }

  // ─── outbound ──────────────────────────────────────────────────────────────

  async send(target: SendTarget, message: OutboundMessage, options: SendOptions = {}): Promise<Sent> {
    if (message.form === "ack" || message.form === "react") {
      if (target.kind !== "chat") throw new SendRefused("a reaction needs the chat of the message it is on");
      await this.#ensureInChat(message.on, target.chatId);
      const emoji = message.form === "ack" ? ACK_EMOJI[message.signal] : REACT_EMOJI[message.emoji];
      const res = await this.#call("add reaction", () =>
        this.#o.sdk.client.im.v1.messageReaction.create({
          path: { message_id: toPlatform(message.on) },
          data: { reaction_type: { emoji_type: emoji } },
        }),
      );
      const reactionId = res.data?.reaction_id;
      return {
        messageId: message.on,
        chatId: target.chatId,
        ...(reactionId ? { reaction: { chatId: target.chatId, messageId: message.on, reactionId } } : {}),
      };
    }
    if (message.form === "sticker" && !this.#o.store.stickerKnown(message.sticker)) {
      throw new SendRefused("sticker not in the sticker library");
    }
    let rendered = renderMessage(message, toPlatform, (p) => this.#openIdOf(p));
    const uuid = options.idempotencyKey === undefined ? undefined : platformUuid(options.idempotencyKey);
    let data: { message_id?: string | undefined; chat_id?: string | undefined } | undefined;
    try {
      data = await this.#post(target, rendered, uuid);
    } catch (err) {
      // Lark refused the rich text (its content, not the connection; a refused token was already tried
      // again in #call): the same words as plain text, once.
      if (rendered.msgType !== "post" || !(err instanceof PermanentError)) throw err;
      this.#log(`post refused, sent as plain text: ${(err as Error).message}`);
      rendered = renderMessage(message, toPlatform, (p) => this.#openIdOf(p), { plain: true });
      data = await this.#post(target, rendered, uuid);
    }
    if (!data?.message_id) throw new AdapterError("send: Lark returned no message ID");
    const chatPlatform = data.chat_id ?? (target.kind === "chat" ? toPlatform(target.chatId) : undefined);
    if (!chatPlatform) throw new AdapterError("send: Lark returned no chat ID");
    if (target.kind === "chat" && chatPlatform !== toPlatform(target.chatId)) {
      // Can't happen when the reply target was checked; fail loudly rather than record a wrong chat.
      throw new AdapterError("send: message landed in another chat");
    }
    remember(this.#messageChats, data.message_id, chatPlatform);
    if (rendered.msgType === "post" || rendered.msgType === "text")
      remember(this.#textTypes, data.message_id, rendered.msgType);
    const sent = { messageId: toInternal(data.message_id), chatId: toInternal(chatPlatform) };
    this.#o.store.recordOwnMessage({ ...sent, form: message.form, at: this.#now() });
    return sent;
  }

  /** Whether Lark takes `message` as one send, rendered as `send` renders it (`fitsLark`). Pure. */
  fits(message: OutboundMessage): Fit {
    return fitsLark(message, toPlatform, (p) => this.#openIdOf(p));
  }

  /** One platform send of a rendered message: to a person, as a quote-reply, or into the chat. */
  async #post(
    target: SendTarget,
    rendered: RenderedMessage,
    uuidKey: string | undefined,
  ): Promise<{ message_id?: string | undefined; chat_id?: string | undefined } | undefined> {
    const uuid = uuidKey === undefined ? {} : { uuid: uuidKey };
    if (target.kind === "dm") {
      const res = await this.#call("send message", () =>
        this.#o.sdk.client.im.v1.message.create({
          params: { receive_id_type: "union_id" },
          data: {
            receive_id: toPlatform(target.personId),
            msg_type: rendered.msgType,
            content: rendered.content,
            ...uuid,
          },
        }),
      );
      let data = res.data;
      if (data?.message_id && !data.chat_id) {
        // The created message normally carries its chat; if not, read it back for the DM's chat ID.
        const id = data.message_id;
        const got = await this.#call("message lookup", () =>
          this.#o.sdk.client.im.v1.message.get({ path: { message_id: id } }),
        );
        data = { ...data, chat_id: got.data?.items?.[0]?.chat_id };
      }
      if (data?.chat_id) remember(this.#dmPeers, data.chat_id, toPlatform(target.personId));
      return data;
    }
    if (target.replyTo !== undefined) {
      await this.#ensureInChat(target.replyTo, target.chatId);
      const replyTo = target.replyTo;
      const res = await this.#threaded(target.inThread === true, () =>
        this.#call("reply", () =>
          this.#o.sdk.client.im.v1.message.reply({
            path: { message_id: toPlatform(replyTo) },
            data: {
              msg_type: rendered.msgType,
              content: rendered.content,
              reply_in_thread: target.inThread === true,
              ...uuid,
            },
          }),
        ),
      );
      return res.data;
    }
    const res = await this.#call("send message", () =>
      this.#o.sdk.client.im.v1.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: toPlatform(target.chatId),
          msg_type: rendered.msgType,
          content: rendered.content,
          ...uuid,
        },
      }),
    );
    return res.data;
  }

  /** Removes one of FUSHI's own reactions (`im.v1.messageReaction.delete`); Lark refuses anyone else's. */
  async unreact(handle: ReactionHandle): Promise<void> {
    const message = toPlatform(handle.messageId);
    await this.#call("remove reaction", () =>
      this.#o.sdk.client.im.v1.messageReaction.delete({
        path: { message_id: message, reaction_id: handle.reactionId },
      }),
    );
  }

  async edit(chatId: string, messageId: string, message: OutboundMessage): Promise<void> {
    const own = this.#o.store.ownMessage(messageId);
    if (!own || own.chatId !== chatId) throw new SendRefused("not FUSHI's message in this chat");
    const isText = message.form === "text";
    if (
      own.form === "sticker" ||
      own.form === "image" ||
      message.form === "sticker" ||
      message.form === "image" ||
      message.form === "ack" ||
      message.form === "react"
    ) {
      throw new SendRefused(`a ${own.form} can't be edited`);
    }
    if ((own.form === "text") !== isText)
      throw new SendRefused(`can't edit a ${own.form} into a ${message.form}`);
    const id = toPlatform(messageId);
    if (isText) {
      // The same type the message went out as (a post unless it fell back to text): one retry as plain text.
      const plain = this.#textTypes.get(id) === "text";
      const update = (r: RenderedMessage) =>
        this.#call("edit message", () =>
          this.#o.sdk.client.im.v1.message.update({
            path: { message_id: id },
            data: { msg_type: r.msgType, content: r.content },
          }),
        );
      let rendered = renderMessage(message, toPlatform, (p) => this.#openIdOf(p), { plain });
      try {
        await update(rendered);
      } catch (err) {
        if (rendered.msgType !== "post" || !(err instanceof PermanentError)) throw err;
        this.#log(`post edit refused, edited as plain text: ${(err as Error).message}`);
        rendered = renderMessage(message, toPlatform, (p) => this.#openIdOf(p), { plain: true });
        await update(rendered);
      }
      remember(this.#textTypes, id, rendered.msgType === "post" ? "post" : "text");
    } else {
      const rendered = renderMessage(message, toPlatform, (p) => this.#openIdOf(p));
      await this.#call("edit card", () =>
        this.#o.sdk.client.im.v1.message.patch({
          path: { message_id: id },
          data: { content: rendered.content },
        }),
      );
    }
  }

  /**
   * A card entity (`cardkit.v1.card.create`, streaming mode off, the Stop button with `options.stop`) sent
   * into the chat as an interactive message that references it (`im.v1.message.create`, content
   * `{type: "card", data: {card_id}}`).
   */
  async openProgress(
    chatId: string,
    view: ProgressView,
    options: ProgressOptions = {},
  ): Promise<ProgressHandle> {
    if (!this.capabilities.progressCards) throw new SendRefused("progress cards not supported");
    const chat = toPlatform(chatId);
    const created = await this.#call("create progress card", () =>
      this.#o.sdk.client.cardkit.v1.card.create({
        data: { type: "card_json", data: JSON.stringify(progressCard(view, options.stop)) },
      }),
    );
    const cardId = created.data?.card_id;
    if (!cardId) throw new AdapterError("create progress card: Lark returned no card ID");
    const content = JSON.stringify({ type: "card", data: { card_id: cardId } });
    // In a thread (the owner's DM's thread conversations and coding sessions): a reply in that thread.
    const replyTo = options.replyTo;
    if (replyTo !== undefined) await this.#ensureInChat(replyTo, chatId);
    const res = await this.#threaded(replyTo !== undefined && options.inThread === true, () =>
      this.#call("send progress card", () =>
        replyTo !== undefined
          ? this.#o.sdk.client.im.v1.message.reply({
              path: { message_id: toPlatform(replyTo) },
              data: { msg_type: "interactive", content, reply_in_thread: options.inThread === true },
            })
          : this.#o.sdk.client.im.v1.message.create({
              params: { receive_id_type: "chat_id" },
              data: { receive_id: chat, msg_type: "interactive", content },
            }),
      ),
    );
    const messageId = res.data?.message_id;
    if (!messageId) throw new AdapterError("send progress card: Lark returned no message ID");
    if (res.data?.chat_id && res.data.chat_id !== chat)
      throw new AdapterError("send progress card: message landed in another chat");
    remember(this.#messageChats, messageId, chat);
    this.#progress.set(messageId, {
      cardId,
      chat,
      sequence: 0,
      activity: view.activity,
      headline: view.headline,
      ...(options.stop ? { stop: options.stop } : {}),
    });
    return { chatId, messageId: toInternal(messageId), ref: cardId };
  }

  /** Replaces the card with the new line and the same button (`cardkit.v1.card.update`, the next sequence). */
  async updateProgress(handle: ProgressHandle, view: ProgressView): Promise<void> {
    const p = this.#openProgress(handle);
    if (view.activity === p.activity && view.headline === p.headline) return;
    const sequence = ++p.sequence;
    await this.#call("update progress card", () =>
      this.#o.sdk.client.cardkit.v1.card.update({
        path: { card_id: p.cardId },
        data: { card: { type: "card_json", data: JSON.stringify(progressCard(view, p.stop)) }, sequence },
      }),
    );
    p.activity = view.activity;
    p.headline = view.headline;
  }

  /**
   * The whole card entity replaced by the collapsed summary, without the button (`cardkit.v1.card.update`,
   * the next sequence); a failed replacement throws. The message is never recalled.
   */
  async closeProgress(handle: ProgressHandle, summary: ProgressSummary): Promise<void> {
    const p = this.#openProgress(handle);
    this.#progress.delete(toPlatform(handle.messageId));
    const sequence = ++p.sequence;
    await this.#call("collapse progress card", () =>
      this.#o.sdk.client.cardkit.v1.card.update({
        path: { card_id: p.cardId },
        data: { card: { type: "card_json", data: JSON.stringify(progressSummaryCard(summary)) }, sequence },
      }),
    );
  }

  #openProgress(handle: ProgressHandle) {
    const p = this.#progress.get(toPlatform(handle.messageId));
    if (!p || p.chat !== toPlatform(handle.chatId) || p.cardId !== handle.ref)
      throw new SendRefused("not an open progress card in this chat");
    return p;
  }

  async membership(chatId: string, options: LookupOptions = {}): Promise<Membership> {
    const chat = toPlatform(chatId);
    const peer = this.#dmPeers.get(chat);
    if (peer) return { kind: "dm", peerId: toInternal(peer) };
    const cached = this.#members.get(chat);
    const maxAge = options.maxAgeMs ?? 0;
    if (cached && maxAge > 0 && this.#now().getTime() - cached.at <= maxAge) return cached.value;
    const value = await this.#lookupMembers(chat);
    remember(this.#members, chat, { at: this.#now().getTime(), value }, 1_000);
    return value;
  }

  async #lookupMembers(chat: string): Promise<Membership> {
    const inChat = await this.#call("member check", () =>
      this.#o.sdk.client.im.v1.chatMembers.isInChat({ path: { chat_id: chat } }),
    );
    if (inChat.data?.is_in_chat !== true) {
      return { kind: "group", botIsMember: false, memberCount: 0, memberTenants: {}, external: false };
    }
    const info = await this.#chatInfo(chat);
    if (info.chat_mode === "p2p") throw new AdapterError("membership: a DM whose person is not known yet");
    const members = await this.#listMembers(chat);
    const memberTenants: Record<string, number> = {};
    for (const m of members) memberTenants[m.tenantId] = (memberTenants[m.tenantId] ?? 0) + 1;
    return {
      kind: "group",
      botIsMember: true,
      memberCount: members.length,
      memberIds: members.map((m) => m.id),
      memberTenants,
      external: info.external === true,
    };
  }

  botId(): string | undefined {
    if (this.#botOpenId === undefined) return undefined;
    try {
      return toInternal(this.#botOpenId);
    } catch {
      return undefined;
    }
  }

  async #ensureBotOpenId(): Promise<string | undefined> {
    if (this.#botOpenId !== undefined) return this.#botOpenId;
    try {
      this.#botOpenId = await this.#botInfo();
      return this.#botOpenId;
    } catch {
      return undefined;
    }
  }

  /**
   * Maps `im.v1.chat.get`'s `owner_id` + `owner_id_type` to an internal ID comparable with `acl.owner.id`
   * (union ID) and `this.botId()` (the bot's own open ID). Returns `undefined` whenever the type is missing,
   * unsupported, malformed, or can't be mapped reliably (fail closed).
   */
  async #resolveOwnerId(
    ownerId: string | undefined,
    ownerIdType: string | undefined,
  ): Promise<string | undefined> {
    if (!ownerId || !ownerIdType) return undefined;
    try {
      if (ownerIdType === "union_id") return toInternal(ownerId);
      if (ownerIdType === "app_id") {
        if (ownerId !== this.#o.appId) return undefined;
        const bot = await this.#ensureBotOpenId();
        return bot ? toInternal(bot) : undefined;
      }
      if (ownerIdType === "open_id") {
        const bot = await this.#ensureBotOpenId();
        if (bot && ownerId === bot) return toInternal(bot);
        const known = this.#unionByOpen.get(ownerId);
        if (known) return toInternal(known);
        return (await this.#contactUser(ownerId, "open_id"))?.id;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  async groupMetadata(chatId: string, homeTenant: string, addedBy?: string): Promise<GroupMetadata> {
    const chat = toPlatform(chatId);
    const info = await this.#chatInfo(chat);
    const members = await this.#listMembers(chat);
    let crossTenant = false;
    if (typeof info.tenant_key === "string" && info.tenant_key !== "") {
      try {
        crossTenant = toInternal(info.tenant_key) !== homeTenant;
      } catch {
        crossTenant = true;
      }
    }
    const external = info.external === true || crossTenant;
    let outside = members.filter((m) => m.tenantId !== homeTenant).length;
    if (external && outside === 0) outside = 1;
    const bots = Number.parseInt(info.bot_count ?? "0", 10);
    const users = Number.parseInt(info.user_count ?? "", 10);
    const ownerId = await this.#resolveOwnerId(info.owner_id, info.owner_id_type);
    const meta: GroupMetadata = {
      chatId,
      name: info.name ?? "",
      memberCount: Number.isFinite(users) ? users : members.length,
      outsideMembers: outside,
      otherBotCount: Number.isFinite(bots) ? Math.max(0, bots - 1) : 0,
      // Lark's member list leaves bots out; only their count is known.
      botMembers: [],
      ...(ownerId !== undefined ? { ownerId } : {}),
      ...(external ? { external: true } : {}),
    };
    const adder = addedBy === undefined ? undefined : members.find((m) => m.id === addedBy);
    if (adder?.name) meta.addedByName = adder.name;
    return meta;
  }

  async leaveGroup(chatId: string): Promise<void> {
    await this.#call("leave group", () =>
      this.#o.sdk.client.im.v1.chatMembers.delete({
        path: { chat_id: toPlatform(chatId) },
        params: { member_id_type: "app_id" },
        data: { id_list: [this.#o.appId] },
      }),
    );
    this.#members.delete(toPlatform(chatId));
  }

  /** The groups FUSHI is in (`im.v1.chat.list`: the bot's own groups), names only. */
  async listGroups(): Promise<GroupListing[]> {
    const out: GroupListing[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < GROUP_PAGES_MAX; page++) {
      const token = pageToken;
      const res = await this.#call("group list", () =>
        this.#o.sdk.client.im.v1.chat.list({
          params: { page_size: GROUP_PAGE_MAX, ...(token ? { page_token: token } : {}) },
        }),
      );
      for (const item of res.data?.items ?? []) {
        if (!item.chat_id) continue;
        out.push({ chatId: toInternal(item.chat_id), name: item.name ?? "" });
      }
      if (!res.data?.has_more || !res.data.page_token) break;
      pageToken = res.data.page_token;
    }
    return out;
  }

  /**
   * One retry, TOP_NOTICE_RETRY_MS later, when the put failed for a reason a retry may fix (the network, a
   * 5xx): it runs at a connection, often just after a wake while the network is still coming back, and the
   * caller's fallback (a pin) is for a chat that refuses top notices. A refusal (a Lark code, a 4xx) throws
   * at once. Logs nothing of its own.
   */
  async setTopNotice(chatId: string, messageId: string): Promise<void> {
    const own = this.#o.store.ownMessage(messageId);
    if (!own || own.chatId !== chatId) throw new SendRefused("not FUSHI's message in this chat");
    const put = () =>
      this.#call("top notice", () =>
        this.#o.sdk.client.im.v1.chatTopNotice.putTopNotice({
          path: { chat_id: toPlatform(chatId) },
          data: { chat_top_notice: [{ action_type: "1", message_id: toPlatform(messageId) }] },
        }),
      );
    try {
      await put();
    } catch (err) {
      if (err instanceof PermanentError) throw err;
      await new Promise<void>((resolve) => this.#setTimer(resolve, TOP_NOTICE_RETRY_MS));
      await put();
    }
  }

  async pin(chatId: string, messageId: string): Promise<void> {
    const own = this.#o.store.ownMessage(messageId);
    if (!own || own.chatId !== chatId) throw new SendRefused("not FUSHI's message in this chat");
    await this.#call("pin", () =>
      this.#o.sdk.client.im.v1.pin.create({ data: { message_id: toPlatform(messageId) } }),
    );
  }

  async unpin(chatId: string, messageId: string): Promise<void> {
    const own = this.#o.store.ownMessage(messageId);
    if (!own || own.chatId !== chatId) throw new SendRefused("not FUSHI's message in this chat");
    await this.#call("unpin", () =>
      this.#o.sdk.client.im.v1.pin.delete({ path: { message_id: toPlatform(messageId) } }),
    );
  }

  async pinnedMessages(chatId: string): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < PIN_PAGES_MAX; page++) {
      const token = pageToken;
      const res = await this.#call("pin list", () =>
        this.#o.sdk.client.im.v1.pin.list({
          params: {
            chat_id: toPlatform(chatId),
            page_size: PIN_PAGE_MAX,
            ...(token ? { page_token: token } : {}),
          },
        }),
      );
      for (const item of res.data?.items ?? []) ids.push(toInternal(item.message_id));
      if (!res.data?.has_more || !res.data.page_token) break;
      pageToken = res.data.page_token;
    }
    return ids;
  }

  /** The reconnect watch's check: a HEAD request to the platform's base URL answers (true without one). */
  async reachable(): Promise<boolean> {
    try {
      return this.#o.sdk.reachable ? await this.#o.sdk.reachable() : true;
    } catch {
      return false;
    }
  }

  /**
   * The newest `limit` messages sent in the chat between `since` and `until`, oldest first, normalised like
   * live ones (FUSHI's own left out). The list names people by open_id; one unknown is looked up by reading
   * that message once with union IDs (`im.v1.message.get`), and a sender still unknown is skipped.
   * Exact to the millisecond (the contract): Lark's window is in whole seconds, so the read asks for the
   * whole seconds around `[since, until]` and drops what was sent outside it before counting `limit`.
   */
  async readHistory(chatId: string, o: HistoryOptions): Promise<HistoryRead> {
    const chat = toPlatform(chatId);
    if (this.#botOpenId === undefined) this.#botOpenId = await this.#botInfo();
    const from = o.since.getTime();
    const to = o.until.getTime();
    let untimed = 0;
    /**
     * Sent inside the window. An item without a readable time can't be shown to be in it: it is left out
     * here, before `limit` and `more` count it (someone's counts as skipped, as normalising would skip it).
     */
    const inWindow = (item: HistoryItem) => {
      const at = larkTime(item.create_time);
      if (at === undefined) {
        if (!isOwnItem(item, this.#o.appId)) untimed++;
        return false;
      }
      const t = Date.parse(at);
      return t >= from && t <= to;
    };
    const items: HistoryItem[] = [];
    let more = false;
    let pageToken: string | undefined;
    for (let page = 0; items.length < o.limit; page++) {
      if (page >= 100) throw new AdapterError("history: too many pages");
      const token = pageToken;
      const res = await this.#call("history", () =>
        this.#o.sdk.client.im.v1.message.list({
          params: {
            container_id_type: "chat",
            container_id: chat,
            start_time: String(Math.floor(from / 1000)),
            end_time: String(Math.ceil(to / 1000)),
            sort_type: o.order === "oldest" ? "ByCreateTimeAsc" : "ByCreateTimeDesc",
            page_size: Math.min(HISTORY_PAGE_MAX, o.limit - items.length),
            ...(token ? { page_token: token } : {}),
          },
        }),
      );
      const d = res.data;
      for (const item of (d?.items ?? []).filter(inWindow)) {
        if (items.length < o.limit) items.push(item);
        else more = true;
      }
      if (!d?.has_more || !d.page_token) break;
      if (items.length >= o.limit) {
        more = true;
        break;
      }
      pageToken = d.page_token;
    }
    const hctx: HistoryContext = {
      chatKind: o.chatKind,
      appId: this.#o.appId,
      botOpenId: this.#botOpenId,
      unionOf: (open) => this.#unionByOpen.get(open),
    };
    const ctx = this.#ctx();
    const messages: MessageEvent[] = [];
    const own: OwnMessage[] = [];
    let skipped = 0;
    for (let item of o.order === "oldest" ? items : items.reverse()) {
      if (isOwnItem(item, this.#o.appId)) {
        const m = o.includeOwn ? ownMessageOf(item) : undefined;
        if (m) own.push(m);
        continue;
      }
      if (item.message_id && unknownPeople(item, hctx).length > 0) {
        const resolved = await this.#withUnionIds(item).catch((err: unknown) => {
          this.#log(`history: person lookup failed: ${(err as Error).message}`);
          return undefined;
        });
        if (resolved) item = resolved;
      }
      const raw = historyToRaw(item, hctx);
      const e = raw ? normaliseMessage(raw, ctx) : undefined;
      if (!raw || !e) {
        skipped++;
        continue;
      }
      remember(this.#messageChats, raw.message.message_id, raw.message.chat_id);
      const union = raw.sender.sender_id?.union_id;
      if (e.chatKind === "dm" && e.senderKind === "user" && union) remember(this.#dmPeers, chat, union);
      if (e.contentType === "forward") await this.#expandForward(e, raw.message.message_id);
      messages.push(e);
    }
    return { messages, ...(o.includeOwn ? { own } : {}), more, skipped: skipped + untimed };
  }

  /**
   * One message by ID (`im.v1.message.get`, people by union_id), only when the platform says it is in
   * `chatId`: someone's normalised like a live one, or FUSHI's own. Deleted, another chat's, or a sender
   * that can't be mapped: undefined.
   */
  async readMessage(
    chatId: string,
    messageId: string,
    options: { chatKind?: "dm" | "group" } = {},
  ): Promise<ReadBack | undefined> {
    const chat = toPlatform(chatId);
    const id = toPlatform(messageId);
    if (this.#botOpenId === undefined) this.#botOpenId = await this.#botInfo();
    const res = await this.#call("read message", () =>
      this.#o.sdk.client.im.v1.message.get({
        path: { message_id: id },
        params: { user_id_type: "union_id" },
      }),
    );
    const item = res.data?.items?.find((x) => x.message_id === id) ?? res.data?.items?.[0];
    // Same chat only: what the platform says the message belongs to, never what the caller assumed.
    if (!item || item.chat_id !== chat || item.deleted) return undefined;
    if (isOwnItem(item, this.#o.appId)) {
      const m = ownMessageOf(item);
      return m ? { kind: "own", message: m } : undefined;
    }
    const kind = options.chatKind ?? (this.#dmPeers.has(chat) ? "dm" : await this.#chatKind(chat));
    const raw = historyToRaw(item, {
      chatKind: kind,
      appId: this.#o.appId,
      botOpenId: this.#botOpenId,
      unionOf: (open) => this.#unionByOpen.get(open),
    });
    const e = raw ? normaliseMessage(raw, this.#ctx()) : undefined;
    if (!raw || !e) return undefined;
    remember(this.#messageChats, raw.message.message_id, chat);
    // The same read answered with the bundle's messages: no second call for them.
    if (e.contentType === "forward") await this.#expandForward(e, id, res.data?.items ?? []);
    return { kind: "other", message: e };
  }

  /**
   * One image of a message in `chatId` (`lark:<message_id>/<image_key>`): the message is read first
   * (`im.v1.message.get`) and must be in `chatId` and carry that image, then the image is downloaded
   * (`im.v1.messageResource.get`, type `image`) into memory, at most `maxBytes`. A forwarded bundle carries
   * the images of its messages, nested bundles' too (read like its transcript, within the same caps): Lark
   * serves them by the bundle's ID only. Undefined for a reference that isn't one, another chat's message, a
   * deleted one, or an image it doesn't carry.
   */
  async readAttachment(
    chatId: string,
    ref: string,
    o: AttachmentReadOptions,
  ): Promise<AttachmentRead | undefined> {
    const chat = toPlatform(chatId);
    let id: string;
    let key: string;
    try {
      const p = toPlatform(ref);
      const slash = p.indexOf("/");
      id = p.slice(0, slash);
      key = p.slice(slash + 1);
      if (slash <= 0 || key === "" || key.includes("/")) return undefined;
    } catch {
      return undefined;
    }
    const res = await this.#call("image message", () =>
      this.#o.sdk.client.im.v1.message.get({
        path: { message_id: id },
        params: { user_id_type: "union_id" },
      }),
    );
    const item = res.data?.items?.find((x) => x.message_id === id) ?? res.data?.items?.[0];
    // Same chat only: what the platform says the message belongs to, never what the caller assumed.
    if (!item || item.message_id !== id || item.chat_id !== chat || item.deleted) return undefined;
    const carries =
      itemAttachments(item).some((a) => a.kind === "image" && a.ref === ref) ||
      (isForwardItem(item) && (await this.#bundleCarries(id, res.data?.items ?? [], ref)));
    if (!carries) return undefined;
    o.signal?.throwIfAborted();
    const got = await this.#call("download image", async () => {
      const r = await this.#o.sdk.client.im.v1.messageResource.get({
        path: { message_id: id, file_key: key },
        params: { type: "image" },
      });
      return { ...r, code: 0 };
    });
    const bytes = await readCapped(got.getReadableStream(), o.maxBytes, o.signal);
    const s = item.sender;
    const from: AttachmentRead["from"] = isOwnItem(item, this.#o.appId)
      ? { kind: "own" }
      : {
          kind: "other",
          senderId: toInternal(s?.id ?? "unknown"),
          tenantId: s?.tenant_key ? toInternal(s.tenant_key) : UNKNOWN_TENANT,
        };
    const type = headerOf(got.headers, "content-type");
    return { messageId: toInternal(id), from, bytes, ...(type ? { mediaType: type } : {}) };
  }

  /**
   * One sticker of a message in `chatId`: the message is read first (`im.v1.message.get`) and must be in
   * `chatId`, a sticker message, and that sticker (its `file_key`); then the bytes are downloaded with
   * `im.v1.messageResource.get` type `file` (type `image` answers code 40009 for a sticker), at most
   * `maxBytes`. Undefined for another chat's message, a deleted one, or another sticker.
   */
  async readSticker(
    chatId: string,
    messageId: string,
    stickerRef: string,
    o: AttachmentReadOptions,
  ): Promise<AttachmentRead | undefined> {
    const chat = toPlatform(chatId);
    let id: string;
    let key: string;
    try {
      id = toPlatform(messageId);
      key = toPlatform(stickerRef);
    } catch {
      return undefined;
    }
    if (key === "" || key.includes("/")) return undefined;
    const res = await this.#call("sticker message", () =>
      this.#o.sdk.client.im.v1.message.get({
        path: { message_id: id },
        params: { user_id_type: "union_id" },
      }),
    );
    const item = res.data?.items?.find((x) => x.message_id === id) ?? res.data?.items?.[0];
    if (!item || item.message_id !== id || item.chat_id !== chat || item.deleted) return undefined;
    if (item.msg_type !== "sticker") return undefined;
    let fileKey: unknown;
    try {
      fileKey = (JSON.parse(item.body?.content ?? "{}") as { file_key?: unknown }).file_key;
    } catch {
      return undefined;
    }
    if (fileKey !== key) return undefined;
    o.signal?.throwIfAborted();
    const got = await this.#call("download sticker", async () => {
      const r = await this.#o.sdk.client.im.v1.messageResource.get({
        path: { message_id: id, file_key: key },
        params: { type: "file" },
      });
      return { ...r, code: 0 };
    });
    const bytes = await readCapped(got.getReadableStream(), o.maxBytes, o.signal);
    const s = item.sender;
    const from: AttachmentRead["from"] = isOwnItem(item, this.#o.appId)
      ? { kind: "own" }
      : {
          kind: "other",
          senderId: toInternal(s?.id ?? "unknown"),
          tenantId: s?.tenant_key ? toInternal(s.tenant_key) : UNKNOWN_TENANT,
        };
    const type = headerOf(got.headers, "content-type");
    return { messageId: toInternal(id), from, bytes, ...(type ? { mediaType: type } : {}) };
  }

  /** What the directory lookups found they may do: the scopes Lark said (or implied) are missing. */
  contactAccess(): ContactAccess {
    return { state: this.#contactAccess.state, missingScopes: [...this.#contactAccess.missingScopes] };
  }

  /**
   * One person from the directory by internal ID (`contact.v3.user.get` by union_id), cached
   * `CONTACT_TTL_MS` (a miss, such as a person outside the app's contact range, `CONTACT_MISS_TTL_MS`). A refusal for
   * want of a permission is recorded (`contactAccess`, logged once) and answers undefined, like an unknown
   * person: everything then works as without names. Never throws.
   */
  async lookupPerson(personId: string): Promise<PersonInfo | undefined> {
    let union: string;
    try {
      union = toPlatform(personId);
    } catch {
      return undefined;
    }
    if (union === "" || union.includes("/")) return undefined;
    return this.#contactUser(union, "union_id");
  }

  async #contactUser(id: string, idType: "union_id" | "open_id"): Promise<PersonInfo | undefined> {
    const now = this.#now().getTime();
    const key = idType === "union_id" ? id : this.#unionByOpen.get(id);
    const cached = key ? this.#contacts.get(key) : undefined;
    if (cached && now - cached.at < (cached.value ? CONTACT_TTL_MS : CONTACT_MISS_TTL_MS))
      return cached.value;
    const r = await this.#contactCall("user", () =>
      this.#o.sdk.client.contact.v3.user.get({
        path: { user_id: id },
        params: { user_id_type: idType },
      }),
    );
    const user = r?.data?.user;
    const union = user?.union_id ?? key;
    if (!user || !union) {
      if (key) remember(this.#contacts, key, { at: now, value: undefined });
      return undefined;
    }
    if (idType === "open_id") remember(this.#unionByOpen, id, union);
    const name = user.name?.trim() || undefined;
    this.#contactSeen(name ? [] : [CONTACT_SCOPES.name]);
    const value: PersonInfo = { id: toInternal(union), ...(name ? { name } : {}) };
    remember(this.#contacts, union, { at: now, value });
    if (name) {
      const was = this.#people.get(union);
      remember(this.#people, union, { openId: user.open_id ?? was?.openId, name });
    }
    return value;
  }

  /**
   * One directory call, bounded: its answer, or undefined when it failed. A refusal for want of a
   * permission records the scopes Lark names (or the call's own scope); a person outside the app's contact
   * range is a miss.
   */
  async #contactCall<T extends { code?: number | undefined; msg?: string | undefined }>(
    what: "user",
    fn: () => Promise<T>,
  ): Promise<T | undefined> {
    let timer: unknown;
    try {
      const r = await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = this.#setTimer(() => reject(new Error("timed out")), CONTACT_TIMEOUT_MS);
        }),
      ]);
      if (typeof r.code === "number" && r.code !== 0) {
        this.#contactRefused(what, r.code, r.msg);
        return undefined;
      }
      return r;
    } catch (err) {
      const e = err as { response?: { data?: { code?: number; msg?: string } }; message?: string };
      const code = e.response?.data?.code;
      if (typeof code === "number") this.#contactRefused(what, code, e.response?.data?.msg);
      else this.#log(`directory ${what} lookup failed: ${String(e.message ?? err).slice(0, 200)}`);
      return undefined;
    } finally {
      this.#clearTimer(timer);
    }
  }

  #contactRefused(what: "user", code: number, msg: string | undefined): void {
    if (OUT_OF_RANGE.has(code)) {
      this.#log(`directory ${what} lookup: outside the app's contact range (Lark code ${code})`);
      return;
    }
    if (code !== NO_SCOPE) {
      this.#log(`directory ${what} lookup refused: Lark code ${code}`);
      return;
    }
    const named = [...(msg ?? "").matchAll(/[a-z]+:[a-z][a-z._:]*[a-z]/gi)].map((m) => m[0]);
    const scopes = named.length > 0 ? named : [CONTACT_SCOPES.name];
    this.#contactAccess = {
      state: "denied",
      missingScopes: [...new Set([...this.#contactAccess.missingScopes, ...scopes])],
    };
    this.#logContact();
  }

  /** A lookup answered; `missing`: the fields it left out, by the scope that gives them. */
  #contactSeen(missing: readonly string[]): void {
    const all = [...new Set([...this.#contactAccess.missingScopes, ...missing])];
    const state = this.#contactAccess.state === "denied" ? "denied" : all.length > 0 ? "partial" : "ok";
    this.#contactAccess = { state, missingScopes: all };
    if (all.length > 0) this.#logContact();
  }

  #logContact(): void {
    const line = this.#contactAccess.missingScopes.join(", ");
    if (line === this.#contactLogged) return;
    this.#contactLogged = line;
    this.#log(`directory lookups lack permissions (names fall back to placeholders): ${line}`);
  }

  /** A submitted form as the core takes it: every pick an internal ID. */
  async #formInput(form: NonNullable<ReturnType<typeof cardFormInput>>): Promise<CardFormInput> {
    const people = await this.#pickedPeople(form.picks);
    const lists: Record<string, string[]> = {};
    for (const [field, opens] of Object.entries(form.multiPicks)) {
      const mapped = await this.#pickedPeople(Object.fromEntries(opens.map((o, i) => [String(i), o])));
      lists[field] = [...new Set(Object.values(mapped))];
    }
    for (const [field, chats] of Object.entries(form.chats))
      lists[field] = [...new Set(chats.map(toInternal))];
    return { text: form.text, people, ...(Object.keys(lists).length > 0 ? { lists } : {}) };
  }

  /** A card form's person picks (open_ids) as internal IDs: known ones at once, others by the directory. */
  async #pickedPeople(picks: Record<string, string>): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [field, open] of Object.entries(picks)) {
      const known = this.#unionByOpen.get(open);
      const id = known ? toInternal(known) : (await this.#contactUser(open, "open_id"))?.id;
      if (id) out[field] = id;
    }
    return out;
  }

  // ─── names ───────────────────────────────────────────────────────────────────

  /**
   * A person's display name for naming someone already visible (never for listing anyone): `chatId`'s
   * member list (read when not cached), the other groups' cached member lists, names learnt from messages,
   * then the directory. Never throws.
   */
  async personName(personId: string, options: { chatId?: string } = {}): Promise<string | undefined> {
    try {
      const union = toPlatform(personId);
      const chat = options.chatId === undefined ? undefined : toPlatform(options.chatId);
      return await this.#nameOf(union, chat, true);
    } catch {
      return undefined;
    }
  }

  /** The members of the groups `chatIds` (read when not cached) whose display name is `name`. Never throws. */
  async findPeople(name: string, chatIds: readonly string[]): Promise<PersonMatch[]> {
    const key = nameKey(name);
    if (key === "") return [];
    const found = new Map<string, PersonMatch>();
    for (const chatId of chatIds) {
      let chat: string;
      try {
        chat = toPlatform(chatId);
      } catch {
        continue;
      }
      for (const [union, n] of (await this.#membersOf(chat)) ?? []) {
        if (nameKey(n) !== key) continue;
        const m = found.get(union) ?? { id: toInternal(union), name: n, chatIds: [] };
        if (!m.chatIds.includes(chatId)) m.chatIds.push(chatId);
        found.set(union, m);
      }
    }
    return [...found.values()];
  }

  /** Reads the member names of these groups where not cached, one group at a time. Never throws. */
  async warmMemberNames(chatIds: readonly string[]): Promise<void> {
    for (const chatId of chatIds) {
      try {
        await this.#membersOf(toPlatform(chatId));
      } catch {}
    }
  }

  /**
   * One person's name: `chat`'s member list (read when `fetch` and not cached), the other cached member
   * lists, names learnt from messages, then (with `fetch`) the directory where it can give names at all.
   */
  async #nameOf(union: string, chat: string | undefined, fetch: boolean): Promise<string | undefined> {
    if (chat !== undefined) {
      const own = fetch ? await this.#membersOf(chat) : this.#freshMembers(chat);
      const name = own?.get(union);
      if (name) return name;
    }
    for (const c of this.#memberNames.keys()) {
      if (c === chat) continue;
      const name = this.#freshMembers(c)?.get(union);
      if (name) return name;
    }
    const learnt = this.#people.get(union)?.name;
    if (learnt) return learnt;
    if (!fetch || this.#contactAccess.missingScopes.includes(CONTACT_SCOPES.name)) return undefined;
    return (await this.#contactUser(union, "union_id"))?.name;
  }

  /** A group's cached member names while fresh (a list that couldn't be read: undefined). */
  #freshMembers(chat: string): Map<string, string> | undefined {
    const c = this.#memberNames.get(chat);
    if (!c) return undefined;
    const age = this.#now().getTime() - c.at;
    return age < (c.names ? MEMBER_NAMES_TTL_MS : MEMBER_NAMES_MISS_TTL_MS) ? c.names : undefined;
  }

  /**
   * A group's member names: cached while fresh, else read (`#listMembers`, which caches them). A known DM
   * has none; a list that can't be read (FUSHI isn't in the group, the platform refused) is undefined,
   * logged, and not tried again for `MEMBER_NAMES_MISS_TTL_MS`.
   */
  async #membersOf(chat: string): Promise<Map<string, string> | undefined> {
    const c = this.#memberNames.get(chat);
    if (c && this.#now().getTime() - c.at < (c.names ? MEMBER_NAMES_TTL_MS : MEMBER_NAMES_MISS_TTL_MS))
      return c.names;
    if (this.#dmPeers.has(chat)) return undefined;
    const running = this.#memberReads.get(chat);
    if (running) return running;
    const read = this.#listMembers(chat)
      .then(() => this.#memberNames.get(chat)?.names)
      .catch((err: unknown) => {
        this.#log(`member names: ${(err as Error).message}`);
        remember(this.#memberNames, chat, { at: this.#now().getTime(), names: undefined }, 1_000);
        return undefined;
      })
      .finally(() => this.#memberReads.delete(chat));
    this.#memberReads.set(chat, read);
    return read;
  }

  /** Someone joined or left a group whose names are cached: read its list again now. */
  #refreshMemberNames(chat: string): void {
    if (!this.#memberNames.has(chat)) return;
    this.#memberNames.delete(chat);
    void this.#membersOf(chat);
  }

  /** A forwarded bundle's event: its text becomes the transcript, its attachments the images it shows. */
  async #expandForward(e: MessageEvent, id: string, prefetched?: HistoryItem[]): Promise<void> {
    const fw = await this.#forwardRead(id, prefetched, toPlatform(e.chatId));
    e.text = fw.text;
    e.attachments = fw.attachments;
  }

  /**
   * A forwarded bundle's transcript (core/adapter/forward.ts) and the images it shows: its messages read
   * with `im.v1.message.get` (or taken from `prefetched`, a read that already answered them), nested
   * bundles read the same way up to the depth cap, at most `FORWARD_READS_MAX` reads and
   * `FORWARD_READ_TIMEOUT_MS` in all. Senders are named as the adapter knows them, else `participant 1`,
   * `participant 2`, … per transcript. Never throws: a failed read is `FORWARD_UNREADABLE`, logged.
   */
  async #forwardRead(
    id: string,
    prefetched: HistoryItem[] | undefined,
    chat: string,
  ): Promise<{ text: string; attachments: Attachment[] }> {
    const unreadable = { text: FORWARD_UNREADABLE, attachments: [] };
    const labels = new Map<string, string>();
    this.#namingUntil.set(labels, { until: Date.now() + FORWARD_NAMING_MS, chat });
    const budget = { reads: FORWARD_READS_MAX, messages: FORWARD_CAPS.messages };
    let timer: unknown;
    const timedOut = new Promise<undefined>((resolve) => {
      timer = this.#setTimer(() => resolve(undefined), FORWARD_READ_TIMEOUT_MS);
    });
    try {
      if (this.#botOpenId === undefined) this.#botOpenId = await this.#botInfo();
      const reading = this.#forwarded(id, prefetched, 1, budget, labels, id);
      // A read that fails after the timeout won must not surface as an unhandled rejection.
      reading.catch(() => {});
      const items = await Promise.race([reading, timedOut]);
      if (items === undefined) {
        this.#log("forwarded history: not read in time");
        return unreadable;
      }
      if (items.length === 0) return unreadable;
      const text = forwardTranscript(items);
      return { text, attachments: forwardImages(items, text) };
    } catch (err) {
      this.#log(`forwarded history: ${(err as Error).message}`);
      return unreadable;
    } finally {
      this.#clearTimer(timer);
    }
  }

  /**
   * Whether bundle `id` (in the chat) carries image `ref` in its messages, nested bundles' too: read like
   * its transcript (`prefetched` answers the first level), within the same caps.
   */
  async #bundleCarries(id: string, prefetched: HistoryItem[], ref: string): Promise<boolean> {
    const budget = { reads: FORWARD_READS_MAX, messages: FORWARD_CAPS.messages };
    const items = await this.#forwarded(id, prefetched, 1, budget, new Map(), id);
    const has = (list: readonly ForwardedItem[]): boolean =>
      list.some(
        (it) => it.attachments.some((a) => a.kind === "image" && a.ref === ref) || has(it.items ?? []),
      );
    return has(items);
  }

  /**
   * The messages of bundle `id` at `depth` (1: the forwarded message itself), oldest first; their
   * attachments referenced through `top`, the bundle in the chat.
   */
  async #forwarded(
    id: string,
    prefetched: HistoryItem[] | undefined,
    depth: number,
    budget: { reads: number; messages: number },
    labels: Map<string, string>,
    top: string,
  ): Promise<ForwardedItem[]> {
    let items = prefetched;
    if (!items?.some((x) => x.upper_message_id === id)) {
      budget.reads--;
      const res = await this.#call("forwarded history", () =>
        this.#o.sdk.client.im.v1.message.get({
          path: { message_id: id },
          params: { user_id_type: "union_id" },
        }),
      );
      items = res.data?.items ?? [];
    }
    const children = items
      .filter((x) => x.upper_message_id === id && x.message_id !== id && !x.deleted)
      .sort((a, b) => Number(a.create_time ?? 0) - Number(b.create_time ?? 0));
    const ctx = { appId: this.#o.appId, botOpenId: this.#botOpenId, ...this.#names() };
    const out: ForwardedItem[] = [];
    for (const child of children) {
      // Past the message cap the transcript shows "+N more": the rest are counted, not read.
      const item = forwardedOf(child, await this.#forwardSender(child, labels), ctx, top);
      out.push(item);
      if (budget.messages-- <= 0 || !isForwardItem(child) || !child.message_id) continue;
      if (depth + 1 > FORWARD_CAPS.depth) {
        item.unread = "cap";
        continue;
      }
      const nestedId = child.message_id;
      const inline = items.some((x) => x.upper_message_id === nestedId);
      if (!inline && budget.reads <= 0) {
        item.unread = "cap";
        continue;
      }
      try {
        item.items = await this.#forwarded(
          nestedId,
          inline ? items : undefined,
          depth + 1,
          budget,
          labels,
          top,
        );
        if (item.items.length === 0) {
          delete item.items;
          item.unread = "failed";
        }
      } catch (err) {
        this.#log(`forwarded history: nested bundle: ${(err as Error).message}`);
        item.unread = "failed";
      }
    }
    return out;
  }

  /**
   * Who sent a forwarded message, as the transcript names them: FUSHI; a person by a member list's name
   * (the chat it was forwarded into, then FUSHI's other groups), a name this adapter learnt (mentions) or
   * the directory's (`#nameOf`, cached); else a placeholder, the same for the same sender within one
   * transcript.
   */
  async #forwardSender(item: HistoryItem, labels: Map<string, string>): Promise<string> {
    const s = item.sender;
    if (!s) return "someone";
    if (s.sender_type === "app" && s.id === this.#o.appId) return "FUSHI";
    const union =
      s.sender_type === "user"
        ? s.id_type === "union_id"
          ? s.id
          : s.id_type === "open_id"
            ? this.#unionByOpen.get(s.id)
            : undefined
        : undefined;
    // Member lists and the directory are read while this transcript's naming budget lasts (the read has
    // its own deadline); past it, or for a bundle read only for its images, only what is cached names.
    const naming = this.#namingUntil.get(labels);
    const fetch = naming !== undefined && Date.now() < naming.until;
    let name = union ? await this.#nameOf(union, naming?.chat, fetch) : undefined;
    if (
      !name &&
      !union &&
      fetch &&
      s.sender_type === "user" &&
      s.id_type === "open_id" &&
      !this.#contactAccess.missingScopes.includes(CONTACT_SCOPES.name)
    )
      name = (await this.#contactUser(s.id, "open_id"))?.name;
    if (name) return name;
    const key = `${s.sender_type}/${s.id}`;
    let l = labels.get(key);
    if (!l) {
      const n =
        [...labels.values()].filter((x) => x.startsWith(s.sender_type === "app" ? "bot " : "participant "))
          .length + 1;
      l = s.sender_type === "app" ? `bot ${n}` : `participant ${n}`;
      labels.set(key, l);
    }
    return l;
  }

  /** A chat's kind for a message read back: the remembered DMs, else the chat's info (`p2p` or a group). */
  async #chatKind(chat: string): Promise<"dm" | "group"> {
    try {
      const info = await this.#chatInfo(chat);
      return info.chat_mode === "p2p" ? "dm" : "group";
    } catch {
      return "group";
    }
  }

  /**
   * The same message read with union IDs: learns open_id → union_id for its sender and mentions, and
   * returns the item with the union IDs filled in (the open_ids kept beside them).
   */
  async #withUnionIds(item: HistoryItem): Promise<HistoryItem | undefined> {
    const id = item.message_id;
    if (!id) return undefined;
    const res = await this.#call("history person lookup", () =>
      this.#o.sdk.client.im.v1.message.get({
        path: { message_id: id },
        params: { user_id_type: "union_id" },
      }),
    );
    const got = res.data?.items?.[0];
    if (!got) return undefined;
    const s = item.sender;
    if (s?.sender_type === "user" && s.id_type === "open_id" && got.sender?.id_type === "union_id")
      remember(this.#unionByOpen, s.id, got.sender.id);
    for (const m of item.mentions ?? []) {
      const twin = got.mentions?.find((x) => x.key === m.key);
      if (m.id_type === "open_id" && twin?.id_type === "union_id") remember(this.#unionByOpen, m.id, twin.id);
    }
    return item;
  }

  async #chatInfo(chat: string) {
    const res = await this.#call("chat info", () =>
      this.#o.sdk.client.im.v1.chat.get({ path: { chat_id: chat }, params: { user_id_type: "union_id" } }),
    );
    if (!res.data) throw new AdapterError("chat info: no data");
    if (res.data.name) remember(this.#chatNames, chat, res.data.name);
    return res.data;
  }

  async #listMembers(
    chat: string,
  ): Promise<Array<{ id: string; name: string | undefined; tenantId: string }>> {
    const out: Array<{ id: string; name: string | undefined; tenantId: string }> = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 100; page++) {
      const token = pageToken;
      const res = await this.#call("member list", () =>
        this.#o.sdk.client.im.v1.chatMembers.get({
          path: { chat_id: chat },
          params: { member_id_type: "union_id", page_size: 100, ...(token ? { page_token: token } : {}) },
        }),
      );
      const d = res.data;
      if (d?.trigger_security_conf_limit)
        throw new AdapterError("member list: limited by the group's security settings");
      for (const m of d?.items ?? []) {
        if (!m.member_id) continue;
        out.push({
          id: toInternal(m.member_id),
          name: m.name,
          tenantId: m.tenant_key ? toInternal(m.tenant_key) : toInternal("unknown-tenant"),
        });
      }
      if (!d?.has_more || !d.page_token) {
        // Every full read refreshes the group's names (for `personName`, `findPeople`).
        const names = new Map<string, string>();
        for (const m of out) {
          const n = m.name?.trim();
          if (n) names.set(toPlatform(m.id), n);
        }
        remember(this.#memberNames, chat, { at: this.#now().getTime(), names }, 1_000);
        return out;
      }
      pageToken = d.page_token;
    }
    throw new AdapterError("member list: too many pages");
  }

  /** The reply or reaction target must be a message in `chatId`: from what we saw or sent, else asked. */
  async #ensureInChat(messageId: string, chatId: string): Promise<void> {
    const message = toPlatform(messageId);
    const chat = toPlatform(chatId);
    let actual = this.#messageChats.get(message);
    if (actual === undefined) {
      const own = this.#o.store.ownMessage(messageId);
      if (own) actual = toPlatform(own.chatId);
    }
    if (actual === undefined) {
      const res = await this.#call("message lookup", () =>
        this.#o.sdk.client.im.v1.message.get({ path: { message_id: message } }),
      );
      actual = res.data?.items?.[0]?.chat_id;
      if (actual) remember(this.#messageChats, message, actual);
    }
    if (actual !== chat) throw new SendRefused("the quoted message is not in the target chat");
  }

  #openIdOf(personId: string): string | undefined {
    try {
      return this.#people.get(toPlatform(personId))?.openId;
    } catch {
      return undefined;
    }
  }

  /**
   * Runs one API call; a nonzero Lark code or an HTTP error becomes an AdapterError without request details.
   * When Lark refuses the access token (expired or revoked, as after hours offline), the cached token is
   * dropped and the same call made once more: the token, not the request, was what Lark refused.
   */
  /**
   * A post in a thread: Lark's refusal of the thread itself (the chat or the message takes no thread reply)
   * is a ThreadRefused, so the core posts in the chat instead (owner decision 2026-12-13).
   */
  async #threaded<T>(inThread: boolean, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (inThread && err instanceof PermanentError && isThreadRefusal(err))
        throw new ThreadRefused(err.message);
      throw err;
    }
  }

  async #call<T extends { code?: number | undefined; msg?: string | undefined }>(
    what: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await this.#callOnce(what, fn);
    } catch (err) {
      if (!(err instanceof PermanentError) || err.code === undefined || !TOKEN_REFUSED.has(err.code))
        throw err;
      this.#log(`${what}: access token refused (Lark code ${err.code}), trying once more with a new token`);
      this.#o.sdk.dropToken?.();
      return this.#callOnce(what, fn);
    }
  }

  async #callOnce<T extends { code?: number | undefined; msg?: string | undefined }>(
    what: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    let res: T;
    try {
      res = await fn();
    } catch (err) {
      throw describeFailure(what, err);
    }
    if (res && typeof res.code === "number" && res.code !== 0) {
      throw new PermanentError(
        `${what}: Lark code ${res.code}${res.msg ? ` (${String(res.msg).slice(0, 120)})` : ""}`,
        res.code,
      );
    }
    return res;
  }

  #log(message: string): void {
    this.#o.log?.(`lark: ${message}`);
  }
}

/** HTTP 4xx (but 408 and 429) won't get better by retrying; network errors and 5xx might. */
/**
 * Lark's codes for a reply that can't go in a thread: 230071 (the chat doesn't support replying in a thread)
 * and 230072 (an aggregated message can't be replied to in a thread); and any refusal whose words name the
 * thread, should the platform answer a one-to-one chat with another code.
 */
const THREAD_CODES: ReadonlySet<number> = new Set([230071, 230072]);
function isThreadRefusal(err: PermanentError): boolean {
  return (err.code !== undefined && THREAD_CODES.has(err.code)) || /thread|话题/i.test(err.message);
}

function describeFailure(what: string, err: unknown): AdapterError {
  const e = err as {
    response?: { status?: number; data?: { code?: number; msg?: string } };
    message?: string;
  };
  const status = e?.response?.status;
  if (status !== undefined) {
    const code = e.response?.data?.code;
    const msg = `${what}: HTTP ${status}${code === undefined ? "" : `, Lark code ${code}`}`;
    return status >= 400 && status < 500 && status !== 408 && status !== 429
      ? new PermanentError(msg, typeof code === "number" ? code : undefined)
      : new AdapterError(msg);
  }
  return new AdapterError(`${what}: ${String(e?.message ?? err).slice(0, 200)}`);
}

/** A download stream into memory: AttachmentTooLarge past `max` bytes, AdapterError once aborted. */
async function readCapped(
  stream: NodeJS.ReadableStream & { destroy?: () => void },
  max: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  const stop = () => stream.destroy?.();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    for await (const chunk of stream as AsyncIterable<Buffer | string>) {
      if (signal?.aborted) throw new AdapterError("download image: aborted");
      const b = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += b.length;
      if (total > max) {
        stop();
        throw new AttachmentTooLarge(`download image: over ${max} bytes`);
      }
      chunks.push(b);
    }
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw new AdapterError(
      signal?.aborted
        ? "download image: aborted"
        : `download image: ${String((err as Error).message).slice(0, 200)}`,
    );
  } finally {
    signal?.removeEventListener("abort", stop);
  }
  if (signal?.aborted) throw new AdapterError("download image: aborted");
  return Buffer.concat(chunks);
}

/** One response header, whatever the case of its name. */
function headerOf(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  for (const [k, v] of Object.entries(headers as Record<string, unknown>))
    if (k.toLowerCase() === name && typeof v === "string") return v.split(";")[0]?.trim() || undefined;
  return undefined;
}

/** Lark's send dedup key is at most 50 characters. */
function platformUuid(key: string): string {
  return key.length <= 50 ? key : createHash("sha256").update(key).digest("hex").slice(0, 50);
}
