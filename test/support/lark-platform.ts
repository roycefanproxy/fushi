// A mocked Lark SDK for tests: a fake REST client with a little platform state (chats, members, messages)
// and fake long connections whose events go through the SDK's real EventDispatcher (offline), so the
// adapter's handlers see exactly what the SDK hands them, and `larkWorld`, the Lark adapter over it. Nothing
// here touches the network.
import { Readable } from "node:stream";
import * as lark from "@larksuiteoapi/node-sdk";
import { LarkAdapter, type LarkAdapterOptions } from "../../src/adapters/lark/adapter.ts";
import type { HistoryItem } from "../../src/adapters/lark/normalise.ts";
import type {
  LarkClient,
  LarkConnectionCallbacks,
  LarkHandlers,
  LarkSdk,
} from "../../src/adapters/lark/sdk.ts";
import type { AdapterEvent } from "../../src/core/adapter/contract.ts";
import { RegistryAdapterStore } from "../../src/core/adapter/store.ts";
import { ManualClock } from "./clock.ts";
import { tempRegistry } from "./registry.ts";

export interface LarkCall {
  api: string;
  payload: Record<string, unknown>;
}

export interface FakeLarkChat {
  name: string;
  mode: "group" | "p2p";
  external: boolean;
  botIn: boolean;
  botCount: number;
  users: Array<{ union: string; name: string; tenant: string }>;
  ownerId?: string;
  ownerIdType?: string;
  tenantKey?: string;
}

const quiet: lark.Logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};

export class FakeConnection {
  readonly dispatcher: lark.EventDispatcher;
  started = 0;
  closed = false;
  /** What `status()` reports (the SDK's view of its socket). */
  sdkStatus = { connected: false, attempting: false };
  readonly callbacks: LarkConnectionCallbacks;
  readonly onStart: (c: FakeConnection) => void;
  constructor(
    handlers: LarkHandlers,
    callbacks: LarkConnectionCallbacks,
    onStart: (c: FakeConnection) => void,
  ) {
    this.callbacks = callbacks;
    this.onStart = onStart;
    this.dispatcher = new lark.EventDispatcher({ logger: quiet }).register(handlers as lark.EventHandles);
  }
  async start(): Promise<void> {
    this.started++;
    this.onStart(this);
  }
  close(): void {
    this.closed = true;
  }
  status(): { connected: boolean; attempting: boolean } {
    return { ...this.sdkStatus };
  }
}

export class FakeLarkPlatform {
  readonly botOpenId = "ou_fushibot";
  readonly tenant = "tenant_home";
  readonly calls: LarkCall[] = [];
  readonly chats = new Map<string, FakeLarkChat>();
  /** message_id → chat_id. */
  readonly messages = new Map<string, string>();
  readonly connections: FakeConnection[] = [];
  /**
   * What a new connection does on start: `ready`; `error` (the SDK gives up); `hang` (the attempt never
   * ends); `retrying` (the attempt failed and the SDK waits for its own next try, silently).
   */
  connectMode: "ready" | "error" | "hang" | "retrying" = "ready";
  /** What the reachability check answers; each check is counted. */
  reachable = true;
  reachableChecks = 0;
  /** Bot info: answer, fail with a network error, or with a Lark error code. */
  botInfoMode: "ok" | "network" | "denied" = "ok";
  /** APIs that fail with a network error until cleared. */
  readonly failing = new Set<string>();
  /**
   * Failures queued by API, one per call (`message.create`, `message.reply`, `message.update`): a Lark code
   * in the answer, or with `status` an HTTP error that carries it.
   */
  readonly failNext = new Map<string, { code: number; msg: string; status?: number }[]>();
  /** How many times the adapter dropped the cached access token (`LarkSdk.dropToken`). */
  tokenDrops = 0;
  /** Chat history as `im.v1.message.list` returns it (people by open_id), by chat_id. */
  readonly history = new Map<string, HistoryItem[]>();
  /** Pinned message IDs by chat_id, newest first. */
  readonly pins = new Map<string, string[]>();
  /** The top notice's message ID by chat_id. */
  readonly topNotices = new Map<string, string>();
  /** `chatTopNotice.putTopNotice` answers with a Lark error (as it may in a one-to-one chat). */
  refuseTopNotice = false;
  /** Sends and edits with `msg_type: "post"` answer with a Lark content error. */
  refusePost = false;
  /** FUSHI's reactions on the platform: reaction_id → message_id. */
  readonly reactions = new Map<string, string>();
  /** `messageReaction.delete` answers with a Lark error. */
  refuseReactionDelete = false;
  /** `message.create` answers without the created message's chat_id (read back with `message.get`). */
  createOmitsChatId = false;
  /** `message.delete` (recall) answers with a Lark error. */
  refuseRecall = false;
  /** Recalled message IDs. */
  readonly recalled = new Set<string>();
  /** `cardkit.v1.card.update` answers with a Lark error. */
  refuseCardUpdate = false;
  /** CardKit card entities: card_id → the card JSON, the last sequence and whether it still streams. */
  readonly cards = new Map<string, { card: Record<string, unknown>; sequence: number; streaming: boolean }>();
  /** open_id → union_id, what `message.get` with `user_id_type: union_id` answers. */
  readonly unionIds = new Map<string, string>();
  /**
   * Forwarded bundles (`merge_forward`) by message ID: their messages, which `message.get` on the bundle
   * answers after the bundle itself (each with `upper_message_id`). `inline`: a nested bundle's messages
   * come in the same answer (else they need their own `message.get`).
   */
  readonly forwards = new Map<string, { items: HistoryItem[]; inline?: boolean }>();
  /** Bundles whose `message.get` answers with a Lark error, or never answers. */
  readonly refuseForward = new Set<string>();
  readonly hangForward = new Set<string>();
  /**
   * Message resources `messageResource.get` hands out, by `<message_id>/<file_key>`: the bytes and the
   * content type it answers with. An image of a message inside a forwarded bundle is keyed by that
   * message's ID but, like Lark, served only by the ID of the top-level bundle in the chat (nested bundles
   * searched too); asked by the forwarded message's own ID, or a nested bundle's, it answers HTTP 400 code
   * 234003 "File not in msg.". Anything else answers like Lark (HTTP 400, code 234003).
   */
  readonly resources = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  /** Images uploaded with `POST /open-apis/im/v1/images`, by the key it answered (`img_v3_<n>`). */
  readonly uploads = new Map<string, Buffer>();
  /** An upload answers like an app without the `im:resource` permission. */
  refuseUpload = false;
  /**
   * Sticker bytes by `<message_id>/<file_key>`: served only with `type: "file"`; `type: "image"` answers
   * code 40009 like Lark does for a sticker.
   */
  readonly stickerResources = new Map<string, Uint8Array>();
  /**
   * The directory: union_id → the person (open_id, name), as `contact.v3.user.get` gives it; anyone else
   * is outside the app's contact range (code 41050).
   */
  readonly directory = new Map<string, { openId?: string; name?: string }>();
  /**
   * How the directory answers: `ok`; `denied` (HTTP 400, code 99991672, naming the scopes); `withheld`
   * (the person, but without the name the app may not read).
   */
  contactMode: "ok" | "denied" | "withheld" = "ok";
  #next = 0;
  #event = 0;

  addGroup(chat: string, o: Partial<FakeLarkChat> = {}): FakeLarkChat {
    const c: FakeLarkChat = {
      name: o.name ?? chat,
      mode: "group",
      external: o.external ?? false,
      botIn: o.botIn ?? true,
      botCount: o.botCount ?? 1,
      users: o.users ?? [],
      ...(o.ownerId !== undefined ? { ownerId: o.ownerId } : {}),
      ...(o.ownerIdType !== undefined ? { ownerIdType: o.ownerIdType } : {}),
      ...(o.tenantKey !== undefined ? { tenantKey: o.tenantKey } : {}),
    };
    this.chats.set(chat, c);
    return c;
  }

  get conn(): FakeConnection {
    const c = this.connections.at(-1);
    if (!c) throw new Error("no connection yet");
    return c;
  }

  /** Delivers one v2 event envelope through the latest connection's dispatcher. */
  async deliver(eventType: string, event: Record<string, unknown>, eventId?: string): Promise<unknown> {
    const header = {
      event_id: eventId ?? `ev_${++this.#event}`,
      event_type: eventType,
      tenant_key: this.tenant,
      app_id: "cli_0123456789abcdef",
      create_time: "1700000000000",
    };
    return this.conn.dispatcher.invoke({ schema: "2.0", header, event }, { needCheck: false });
  }

  /** A message someone sends; records it in the platform so reply targets resolve. */
  async message(m: {
    id: string;
    chat: string;
    chatType?: "p2p" | "group";
    sender?: { union?: string; open?: string; type?: string; tenant?: string };
    type?: string;
    content: unknown;
    mentions?: Array<{ key: string; union?: string; open?: string; name: string }>;
    parent?: string;
    root?: string;
    thread?: string;
    eventId?: string;
  }): Promise<void> {
    this.messages.set(m.id, m.chat);
    const s = m.sender ?? {};
    await this.deliver(
      "im.message.receive_v1",
      {
        sender: {
          sender_id: { union_id: s.union, open_id: s.open, user_id: undefined },
          sender_type: s.type ?? "user",
          tenant_key: s.tenant ?? this.tenant,
        },
        message: {
          message_id: m.id,
          chat_id: m.chat,
          chat_type: m.chatType ?? "group",
          message_type: m.type ?? "text",
          content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
          create_time: "1700000000000",
          parent_id: m.parent,
          root_id: m.root,
          thread_id: m.thread,
          mentions: m.mentions?.map((x) => ({
            key: x.key,
            id: { union_id: x.union, open_id: x.open },
            name: x.name,
          })),
        },
      },
      m.eventId,
    );
  }

  /** A message sent while nobody was connected: only in the chat's history (people by open_id). */
  postWhileDown(m: {
    id: string;
    chat: string;
    at: number;
    sender?: { open?: string; union?: string; type?: string; appId?: string; tenant?: string };
    text?: string;
    mentions?: Array<{ key: string; open: string; name: string }>;
    deleted?: boolean;
  }): void {
    const s = m.sender ?? {};
    const sender =
      s.type === "app"
        ? {
            id: s.appId ?? "cli_other",
            id_type: "app_id",
            sender_type: "app",
            tenant_key: s.tenant ?? this.tenant,
          }
        : s.union !== undefined
          ? { id: s.union, id_type: "union_id", sender_type: "user", tenant_key: s.tenant ?? this.tenant }
          : {
              id: s.open ?? "ou_someone",
              id_type: "open_id",
              sender_type: s.type ?? "user",
              tenant_key: s.tenant ?? this.tenant,
            };
    const item: HistoryItem = {
      message_id: m.id,
      chat_id: m.chat,
      msg_type: "text",
      create_time: String(m.at),
      deleted: m.deleted ?? false,
      sender,
      body: { content: JSON.stringify({ text: m.text ?? "" }) },
      mentions: m.mentions?.map((x) => ({ key: x.key, id: x.open, id_type: "open_id", name: x.name })),
    };
    const list = this.history.get(m.chat) ?? [];
    list.push(item);
    this.history.set(m.chat, list);
    this.messages.set(m.id, m.chat);
  }

  /** A forwarded bundle as `message.get` answers it: the bundle, then its messages. */
  #bundle(id: string, unionIds: boolean) {
    const fw = this.forwards.get(id);
    if (!fw) return undefined;
    if (this.refuseForward.has(id)) return { code: 230027, msg: "no permission to read" };
    const own = [...this.history.values()].flat().find((i) => i.message_id === id);
    const parent: HistoryItem = own ?? {
      message_id: id,
      chat_id: this.messages.get(id),
      msg_type: "merge_forward",
      create_time: "1700000000000",
      body: { content: "Merged and Forwarded Message" },
    };
    const items: HistoryItem[] = [];
    const add = (bid: string) => {
      for (const it of this.forwards.get(bid)?.items ?? []) {
        items.push({ ...it, upper_message_id: bid });
        if (fw.inline && it.message_id && this.forwards.has(it.message_id)) add(it.message_id);
      }
    };
    add(id);
    const mapped = (i: HistoryItem): HistoryItem => {
      const s = i.sender;
      const union = s && unionIds && s.id_type === "open_id" ? this.unionIds.get(s.id) : undefined;
      return union && s ? { ...i, sender: { ...s, id: union, id_type: "union_id" } } : i;
    };
    return { code: 0, data: { items: [parent, ...items].map(mapped) } };
  }

  /** An image of a message in bundle `id` (nested bundles' too), by the forwarded message's own key. */
  #bundleResource(
    id: string,
    key: string,
    seen = new Set<string>(),
  ): { bytes: Uint8Array; contentType?: string } | undefined {
    if (seen.has(id)) return undefined;
    seen.add(id);
    for (const it of this.forwards.get(id)?.items ?? []) {
      if (!it.message_id) continue;
      const r = it.body?.content.includes(`"${key}"`)
        ? this.resources.get(`${it.message_id}/${key}`)
        : undefined;
      if (r) return r;
      if (this.forwards.has(it.message_id)) {
        const nested = this.#bundleResource(it.message_id, key, seen);
        if (nested) return nested;
      }
    }
    return undefined;
  }

  #record(api: string, payload: unknown) {
    this.calls.push({ api, payload: (payload ?? {}) as Record<string, unknown> });
    if (this.failing.has(api)) throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
  }

  /** The next queued failure for `api` (see `failNext`): thrown as an HTTP error, or the answer to give. */
  #queuedFailure(api: string): { code: number; msg: string } | undefined {
    const f = this.failNext.get(api)?.shift();
    if (!f) return undefined;
    if (f.status !== undefined)
      throw Object.assign(new Error(`Request failed with status code ${f.status}`), {
        response: { status: f.status, data: { code: f.code, msg: f.msg } },
      });
    return { code: f.code, msg: f.msg };
  }

  #sentId(chat: string): string {
    const id = `om_sent_${++this.#next}`;
    this.messages.set(id, chat);
    return id;
  }

  sdk(): LarkSdk {
    const client = {
      request: async (payload: unknown) => {
        // Uploads (`POST /open-apis/im/v1/images`, the `images` facet): the key Lark gives, its bytes kept.
        const p = payload as { url?: string; data?: { image_type?: string; image?: Buffer } };
        if (p.url === "/open-apis/im/v1/images") {
          this.#record("image.create", { data: { image_type: p.data?.image_type } });
          if (this.refuseUpload)
            return {
              code: 99991672,
              msg: "Access denied. One of the following scopes is required: [im:resource]",
            };
          const image_key = `img_v3_${++this.#next}`;
          this.uploads.set(image_key, Buffer.from(p.data?.image ?? Buffer.alloc(0)));
          return { code: 0, msg: "success", data: { image_key } };
        }
        this.#record("bot.info", payload);
        if (this.botInfoMode === "network") throw new Error("getaddrinfo ENOTFOUND");
        if (this.botInfoMode === "denied") return { code: 99991663, msg: "app access denied" };
        return { code: 0, bot: { open_id: this.botOpenId, app_name: "FUSHI" } };
      },
      im: {
        v1: {
          message: {
            create: async (payload: {
              params: { receive_id_type: string };
              data: { receive_id: string; msg_type?: string };
            }) => {
              this.#record("message.create", payload);
              const failed = this.#queuedFailure("message.create");
              if (failed) return failed;
              if (this.refusePost && payload.data.msg_type === "post")
                return { code: 230001, msg: "invalid message content" };
              const chat =
                payload.params.receive_id_type === "chat_id"
                  ? payload.data.receive_id
                  : `oc_dm_${payload.data.receive_id}`;
              const message_id = this.#sentId(chat);
              return {
                code: 0,
                data: this.createOmitsChatId ? { message_id } : { message_id, chat_id: chat },
              };
            },
            reply: async (payload: { path: { message_id: string }; data?: { msg_type?: string } }) => {
              this.#record("message.reply", payload);
              const failed = this.#queuedFailure("message.reply");
              if (failed) return failed;
              if (this.refusePost && payload.data?.msg_type === "post")
                return { code: 230001, msg: "invalid message content" };
              const chat = this.messages.get(payload.path.message_id);
              if (!chat) return { code: 230011, msg: "message not found" };
              return { code: 0, data: { message_id: this.#sentId(chat), chat_id: chat } };
            },
            update: async (payload: { data?: { msg_type?: string } }) => {
              this.#record("message.update", payload);
              const failed = this.#queuedFailure("message.update");
              if (failed) return failed;
              if (this.refusePost && payload.data?.msg_type === "post")
                return { code: 230001, msg: "invalid message content" };
              return { code: 0, data: {} };
            },
            patch: async (payload: unknown) => {
              this.#record("message.patch", payload);
              return { code: 0, data: {} };
            },
            delete: async (payload: { path: { message_id: string } }) => {
              this.#record("message.delete", payload);
              if (this.refuseRecall) return { code: 230026, msg: "no permission to recall" };
              if (!this.messages.has(payload.path.message_id)) return { code: 230011, msg: "not found" };
              this.recalled.add(payload.path.message_id);
              return { code: 0, data: {} };
            },
            get: async (payload: { path: { message_id: string }; params?: { user_id_type?: string } }) => {
              this.#record("message.get", payload);
              if (this.hangForward.has(payload.path.message_id)) await new Promise(() => {});
              const bundle = this.#bundle(
                payload.path.message_id,
                payload.params?.user_id_type === "union_id",
              );
              if (bundle) return bundle;
              const item = [...this.history.values()]
                .flat()
                .find((i) => i.message_id === payload.path.message_id);
              if (item && payload.params?.user_id_type === "union_id") {
                const union = (id: string, type: string) =>
                  type === "open_id" && this.unionIds.has(id)
                    ? { id: this.unionIds.get(id) as string, id_type: "union_id" }
                    : { id, id_type: type };
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        ...item,
                        ...(item.sender
                          ? { sender: { ...item.sender, ...union(item.sender.id, item.sender.id_type) } }
                          : {}),
                        mentions: item.mentions?.map((m) => ({ ...m, ...union(m.id, m.id_type) })),
                      },
                    ],
                  },
                };
              }
              const chat = this.messages.get(payload.path.message_id);
              return chat
                ? { code: 0, data: { items: [{ chat_id: chat }] } }
                : { code: 230011, msg: "not found" };
            },
            list: async (payload: {
              params: {
                container_id: string;
                start_time?: string;
                end_time?: string;
                sort_type?: string;
                page_size?: number;
                page_token?: string;
              };
            }) => {
              this.#record("message.list", payload);
              const p = payload.params;
              const from = Number(p.start_time ?? "0") * 1000;
              const to = p.end_time === undefined ? Number.MAX_SAFE_INTEGER : Number(p.end_time) * 1000 + 999;
              const all = (this.history.get(p.container_id) ?? [])
                .filter((i) => Number(i.create_time) >= from && Number(i.create_time) <= to)
                .sort((a, b) => Number(a.create_time) - Number(b.create_time));
              if (p.sort_type === "ByCreateTimeDesc") all.reverse();
              const size = p.page_size ?? 20;
              const start = Number(p.page_token ?? "0");
              const page = all.slice(start, start + size);
              const more = start + size < all.length;
              return {
                code: 0,
                data: { items: page, has_more: more, ...(more ? { page_token: String(start + size) } : {}) },
              };
            },
          },
          messageResource: {
            get: async (payload: {
              path: { message_id: string; file_key: string };
              params: { type: string };
            }) => {
              this.#record("messageResource.get", payload);
              const { message_id: id, file_key: key } = payload.path;
              const sticker = this.stickerResources.get(`${id}/${key}`);
              if (sticker) {
                if (payload.params.type !== "file")
                  throw Object.assign(new Error("Request failed with status code 400"), {
                    response: { status: 400, data: { code: 40009, msg: "invalid param" } },
                  });
                return {
                  headers: { "Content-Type": "application/octet-stream" },
                  getReadableStream: () => Readable.from([Buffer.from(sticker)]),
                  writeFile: async () => {},
                };
              }
              // A message inside a bundle isn't in the chat: its own ID never serves its resources.
              const inBundle = [...this.forwards.values()].some((f) =>
                f.items.some((i) => i.message_id === id),
              );
              const r = inBundle
                ? undefined
                : this.forwards.has(id)
                  ? this.#bundleResource(id, key)
                  : this.resources.get(`${id}/${key}`);
              if (!r || payload.params.type !== "image")
                throw Object.assign(new Error("Request failed with status code 400"), {
                  response: { status: 400, data: { code: 234003, msg: "File not in msg." } },
                });
              return {
                headers: { "Content-Type": r.contentType ?? "application/octet-stream" },
                getReadableStream: () => Readable.from([Buffer.from(r.bytes)]),
                writeFile: async () => {},
              };
            },
          },
          chatTopNotice: {
            putTopNotice: async (payload: {
              path: { chat_id: string };
              data: { chat_top_notice: Array<{ action_type?: "1" | "2"; message_id?: string }> };
            }) => {
              this.#record("chatTopNotice.putTopNotice", payload);
              if (this.refuseTopNotice) return { code: 232999, msg: "top notice not supported in this chat" };
              const notice = payload.data.chat_top_notice[0];
              const id = notice?.message_id;
              if (notice?.action_type !== "1" || !id || this.messages.get(id) !== payload.path.chat_id)
                return { code: 230011, msg: "message not found" };
              this.topNotices.set(payload.path.chat_id, id);
              return { code: 0, data: {} };
            },
          },
          pin: {
            create: async (payload: { data: { message_id: string } }) => {
              this.#record("pin.create", payload);
              const chat = this.messages.get(payload.data.message_id);
              if (!chat) return { code: 230011, msg: "message not found" };
              this.pins.set(chat, [payload.data.message_id, ...(this.pins.get(chat) ?? [])]);
              return { code: 0, data: { pin: { message_id: payload.data.message_id, chat_id: chat } } };
            },
            delete: async (payload: { path: { message_id: string } }) => {
              this.#record("pin.delete", payload);
              const chat = this.messages.get(payload.path.message_id);
              if (!chat) return { code: 230011, msg: "message not found" };
              this.pins.set(
                chat,
                (this.pins.get(chat) ?? []).filter((m) => m !== payload.path.message_id),
              );
              return { code: 0, data: {} };
            },
            list: async (payload: {
              params: { chat_id: string; page_size?: number; page_token?: string };
            }) => {
              this.#record("pin.list", payload);
              const all = this.pins.get(payload.params.chat_id) ?? [];
              const size = payload.params.page_size ?? 20;
              const start = Number(payload.params.page_token ?? "0");
              const more = start + size < all.length;
              return {
                code: 0,
                data: {
                  items: all.slice(start, start + size).map((message_id) => ({ message_id })),
                  has_more: more,
                  ...(more ? { page_token: String(start + size) } : {}),
                },
              };
            },
          },
          messageReaction: {
            create: async (payload: { path: { message_id: string } }) => {
              this.#record("reaction.create", payload);
              const reaction_id = `rc_${++this.#next}`;
              this.reactions.set(reaction_id, payload.path.message_id);
              return { code: 0, data: { reaction_id } };
            },
            delete: async (payload: { path: { message_id: string; reaction_id: string } }) => {
              this.#record("reaction.delete", payload);
              if (this.refuseReactionDelete) return { code: 231003, msg: "reaction not found" };
              if (this.reactions.get(payload.path.reaction_id) !== payload.path.message_id)
                return { code: 231003, msg: "reaction not found" };
              this.reactions.delete(payload.path.reaction_id);
              return { code: 0, data: { reaction_id: payload.path.reaction_id } };
            },
          },
          chat: {
            list: async (payload: { params?: { page_size?: number; page_token?: string } }) => {
              this.#record("chat.list", payload);
              const all = [...this.chats.entries()].filter(([, c]) => c.mode === "group" && c.botIn);
              const size = payload.params?.page_size ?? 20;
              const start = Number(payload.params?.page_token ?? "0");
              const items = all.slice(start, start + size).map(([id, c]) => ({ chat_id: id, name: c.name }));
              const more = start + size < all.length;
              return {
                code: 0,
                data: { items, has_more: more, ...(more ? { page_token: String(start + size) } : {}) },
              };
            },
            get: async (payload: { path: { chat_id: string } }) => {
              this.#record("chat.get", payload);
              const c = this.chats.get(payload.path.chat_id);
              if (!c) return { code: 232011, msg: "not in chat" };
              return {
                code: 0,
                data: {
                  name: c.name,
                  chat_mode: c.mode,
                  external: c.external,
                  user_count: String(c.users.length),
                  bot_count: String(c.botCount),
                  ...(c.ownerId !== undefined ? { owner_id: c.ownerId } : {}),
                  ...(c.ownerIdType !== undefined ? { owner_id_type: c.ownerIdType } : {}),
                  ...(c.tenantKey !== undefined ? { tenant_key: c.tenantKey } : {}),
                },
              };
            },
          },
          chatMembers: {
            isInChat: async (payload: { path: { chat_id: string } }) => {
              this.#record("members.isInChat", payload);
              return { code: 0, data: { is_in_chat: this.chats.get(payload.path.chat_id)?.botIn === true } };
            },
            get: async (payload: {
              path: { chat_id: string };
              params: { page_size?: number; page_token?: string };
            }) => {
              this.#record("members.get", payload);
              const c = this.chats.get(payload.path.chat_id);
              if (!c) return { code: 232011, msg: "not in chat" };
              const size = payload.params.page_size ?? 100;
              const start = Number(payload.params.page_token ?? "0");
              const page = c.users.slice(start, start + size);
              const more = start + size < c.users.length;
              return {
                code: 0,
                data: {
                  items: page.map((u) => ({
                    member_id_type: "union_id",
                    member_id: u.union,
                    name: u.name,
                    tenant_key: u.tenant,
                  })),
                  has_more: more,
                  ...(more ? { page_token: String(start + size) } : {}),
                  member_total: c.users.length,
                },
              };
            },
            delete: async (payload: unknown) => {
              this.#record("members.delete", payload);
              return { code: 0, data: {} };
            },
          },
        },
      },
    };
    const sequenced = (cardId: string, sequence: number) => {
      const c = this.cards.get(cardId);
      if (!c) return { code: 200750, msg: "card not found" };
      if (sequence <= c.sequence) return { code: 300317, msg: "sequence number compare failed" };
      c.sequence = sequence;
      return undefined;
    };
    const denied = (scopes: string) =>
      Object.assign(new Error("Request failed with status code 400"), {
        response: {
          status: 400,
          data: {
            code: 99991672,
            msg: `Access denied. One of the following scopes is required: [${scopes}]. 应用尚未开通所需的应用身份权限`,
          },
        },
      });
    Object.assign(client, {
      contact: {
        v3: {
          user: {
            get: async (payload: { path: { user_id: string }; params?: { user_id_type?: string } }) => {
              this.#record("contact.user.get", payload);
              if (this.contactMode === "denied")
                throw denied("contact:user.base:readonly, contact:contact.base:readonly");
              const byOpen = payload.params?.user_id_type === "open_id";
              const entry = [...this.directory.entries()].find(([union, p]) =>
                byOpen ? p.openId === payload.path.user_id : union === payload.path.user_id,
              );
              if (!entry) return { code: 41050, msg: "no user authority error" };
              const [union, p] = entry;
              const withheld = this.contactMode === "withheld";
              return {
                code: 0,
                data: {
                  user: {
                    union_id: union,
                    ...(p.openId ? { open_id: p.openId } : {}),
                    ...(!withheld && p.name ? { name: p.name } : {}),
                  },
                },
              };
            },
          },
        },
      },
      cardkit: {
        v1: {
          card: {
            create: async (payload: { data: { type: string; data: string } }) => {
              this.#record("card.create", payload);
              const card_id = `card_${++this.#next}`;
              const card = JSON.parse(payload.data.data) as Record<string, unknown>;
              const config = card.config as { streaming_mode?: boolean } | undefined;
              this.cards.set(card_id, { card, sequence: 0, streaming: config?.streaming_mode === true });
              return { code: 0, data: { card_id } };
            },
            settings: async (payload: {
              path: { card_id: string };
              data: { settings: string; sequence: number };
            }) => {
              this.#record("card.settings", payload);
              const bad = sequenced(payload.path.card_id, payload.data.sequence);
              if (bad) return bad;
              const s = JSON.parse(payload.data.settings) as { config?: { streaming_mode?: boolean } };
              const c = this.cards.get(payload.path.card_id);
              if (c && s.config?.streaming_mode !== undefined) c.streaming = s.config.streaming_mode;
              return { code: 0, data: {} };
            },
            update: async (payload: {
              path: { card_id: string };
              data: { card: { type: string; data: string }; sequence: number };
            }) => {
              this.#record("card.update", payload);
              if (this.refuseCardUpdate) return { code: 300500, msg: "card update failed" };
              const bad = sequenced(payload.path.card_id, payload.data.sequence);
              if (bad) return bad;
              const c = this.cards.get(payload.path.card_id);
              if (c) {
                c.card = JSON.parse(payload.data.card.data) as Record<string, unknown>;
                const config = c.card.config as { streaming_mode?: boolean } | undefined;
                c.streaming = config?.streaming_mode === true;
              }
              return { code: 0, data: {} };
            },
          },
          cardElement: {
            content: async (payload: {
              path: { card_id: string; element_id: string };
              data: { content: string; sequence: number };
            }) => {
              this.#record("cardElement.content", payload);
              const c = this.cards.get(payload.path.card_id);
              if (c && !c.streaming) return { code: 300309, msg: "streaming mode is closed" };
              return sequenced(payload.path.card_id, payload.data.sequence) ?? { code: 0, data: {} };
            },
          },
        },
      },
    });
    return {
      client: client as unknown as LarkClient,
      connect: (handlers, callbacks) => {
        const conn = new FakeConnection(handlers, callbacks, (c) => {
          if (this.connectMode === "ready")
            queueMicrotask(() => {
              c.sdkStatus = { connected: true, attempting: false };
              c.callbacks.onReady();
            });
          else if (this.connectMode === "error")
            queueMicrotask(() => c.callbacks.onError(new Error("handshake failed")));
          else if (this.connectMode === "hang") c.sdkStatus = { connected: false, attempting: true };
        });
        this.connections.push(conn);
        return conn;
      },
      reachable: async () => {
        this.reachableChecks++;
        return this.reachable;
      },
      dropToken: () => {
        this.tokenDrops++;
      },
    };
  }
}

/**
 * A Lark adapter over a new FakeLarkPlatform, not started: on a fresh migrated registry, its events in
 * `events` and its log lines in `logs`, its timers on `clock` (a new manual clock unless given), no reconnect
 * watch, a 5 s wait for the first connection. Any other adapter option replaced.
 */
export function larkWorld({
  clock = new ManualClock(),
  ...o
}: Partial<Omit<LarkAdapterOptions, "sdk" | "store">> & { clock?: ManualClock } = {}) {
  const platform = new FakeLarkPlatform();
  const events: AdapterEvent[] = [];
  const logs: string[] = [];
  const db = tempRegistry("fushi-lark-");
  const store = new RegistryAdapterStore(db);
  const adapter = new LarkAdapter({
    appId: "cli_0123456789abcdef",
    sdk: platform.sdk(),
    store,
    sink: (e) => events.push(e),
    watch: false,
    log: (m) => logs.push(m),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    firstConnectTimeoutMs: 5_000,
    ...o,
  });
  return { platform, events, logs, clock, db, store, adapter };
}
