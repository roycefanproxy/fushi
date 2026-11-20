// The `fushi` command's protocol client (T15): connects to fushid's console socket, says hello, sends
// requests and parses their results with protocol/v1.ts, and follows topics. A state-changing request gets
// one idempotency key, made once and reused for every retry of it; a dropped connection, a response
// missing after 30 s, or a retryable error (`unavailable`, `internal`) reconnects with backoff (0.2 s
// doubling to 5 s, at most 30 s in all), says hello again, resubscribes with `sinceSeq` (the highest `seq`
// seen) and resends. A `conflict` or `not_found` is never retried. Nothing is kept between runs.
import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { encodeLine, LineDecoder } from "../../protocol/ndjson.ts";
import {
  type EventName,
  HELLO_TIMEOUT_MS,
  type MethodName,
  methods,
  type Params,
  PROTOCOL_VERSION,
  type ProtocolError,
  parseResult,
  parseServerMessage,
  type Result,
  SUPPORTED_VERSIONS,
  type Welcome,
} from "../../protocol/v1.ts";

export const RESPONSE_TIMEOUT_MS = 30_000;
export const RETRY_WINDOW_MS = 30_000;
export const BACKOFF = { firstMs: 200, maxMs: 5000 } as const;

/** fushid can't be reached: not running, a stale socket, no welcome, or no version in common. */
export class Unreachable extends Error {
  override name = "Unreachable";
  readonly reason: "not_running" | "stale" | "refused" | "no_welcome" | "version" | "closed";
  readonly serverVersions: readonly number[] | undefined;
  constructor(reason: Unreachable["reason"], message: string, serverVersions?: readonly number[]) {
    super(message);
    this.reason = reason;
    this.serverVersions = serverVersions;
  }
}

/** The connection dropped and didn't come back within the retry window: the request's fate is unknown. */
export class Lost extends Error {
  override name = "Lost";
}

/** fushid answered with a protocol error. */
export class RequestFailed extends Error {
  override name = "RequestFailed";
  readonly error: ProtocolError;
  constructor(e: ProtocolError) {
    super(e.message);
    this.error = e;
  }
  get code(): ProtocolError["code"] {
    return this.error.code;
  }
  get reason(): unknown {
    return this.error.details?.reason;
  }
}

/** A response this client can't read: not the method's result schema. */
export class BadResponse extends Error {
  override name = "BadResponse";
}

export type ClientEvent =
  | { kind: "event"; seq: number; at: string; event: EventName; data: unknown }
  | { kind: "live"; at: string; event: EventName; data: unknown };

export interface ClientOptions {
  socketPath: string;
  clientVersion: string;
  helloTimeoutMs?: number;
  responseTimeoutMs?: number;
  retryWindowMs?: number;
  backoff?: { firstMs: number; maxMs: number };
  newKey?: () => string;
  /** The connection dropped; the client is reconnecting. */
  onReconnecting?: () => void;
  /** Reconnected and resubscribed; `gap` when the replay couldn't cover what was missed. */
  onReconnected?: (r: { gap: boolean }) => void;
}

type Outcome = { ok: true; result: unknown } | { ok: false; error: ProtocolError };

/** The connection closed, or a response didn't come in time: resend after a reconnect. */
class Dropped extends Error {
  override name = "Dropped";
}

/** One socket after its handshake. */
class Link {
  readonly socket: Socket;
  readonly welcome: Welcome;
  readonly #pending = new Map<string, (o: Outcome | Dropped) => void>();
  #closed = false;
  readonly #onClose: () => void;

  private constructor(socket: Socket, welcome: Welcome, onClose: () => void) {
    this.socket = socket;
    this.welcome = welcome;
    this.#onClose = onClose;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Connects and says hello; resolves on `welcome`. */
  static open(o: ClientOptions, onEvent: (e: ClientEvent) => void, onClose: () => void): Promise<Link> {
    return new Promise<Link>((resolve, reject) => {
      const socket = createConnection(o.socketPath);
      const decoder = new LineDecoder();
      let link: Link | undefined;
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(e);
      };
      const ms = o.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
      const timer = setTimeout(
        () => fail(new Unreachable("no_welcome", `fushid didn't answer hello within ${ms / 1000} s`)),
        ms,
      );
      socket.on("connect", () => {
        socket.write(
          encodeLine({
            type: "hello",
            client: "fushi",
            clientVersion: o.clientVersion,
            protocolVersions: [...SUPPORTED_VERSIONS],
          }),
        );
      });
      socket.on("error", (err: NodeJS.ErrnoException) => {
        if (link) return;
        const where = o.socketPath;
        if (err.code === "ENOENT") fail(new Unreachable("not_running", `no socket at ${where}`));
        else if (err.code === "ECONNREFUSED")
          fail(new Unreachable("stale", `a stale socket at ${where}: nothing listens on it`));
        else fail(new Unreachable("refused", `can't open ${where}: ${err.code ?? err.message}`));
      });
      socket.on("close", () => {
        if (!link) fail(new Unreachable("closed", "fushid closed the connection before its welcome"));
        else link.#close();
      });
      socket.on("data", (chunk) => {
        for (const d of decoder.push(chunk)) {
          if (!d.ok) continue;
          const m = parseServerMessage(d.value);
          if (!link) {
            if (m.kind === "welcome") {
              settled = true;
              clearTimeout(timer);
              link = new Link(socket, m.message, onClose);
              resolve(link);
            } else if (m.kind === "error") {
              const supported = m.error.details?.supported;
              if (m.error.code === "version_unsupported")
                fail(
                  new Unreachable(
                    "version",
                    `fushid speaks protocol ${Array.isArray(supported) ? supported.join(", ") : "?"}; this fushi speaks ${PROTOCOL_VERSION}`,
                    Array.isArray(supported) ? (supported as number[]) : undefined,
                  ),
                );
              else fail(new Unreachable("refused", m.error.message));
            }
            continue;
          }
          if (m.kind === "response") {
            const done = link.#pending.get(m.id);
            if (!done) continue;
            link.#pending.delete(m.id);
            done(m.ok ? { ok: true, result: m.result } : { ok: false, error: m.error });
          } else if (m.kind === "event") {
            onEvent({ kind: "event", seq: m.seq, at: m.at, event: m.event, data: m.data });
          } else if (m.kind === "live") {
            onEvent({ kind: "live", at: m.at, event: m.event, data: m.data });
          }
          // A connection error (too slow, oversize): the server closes next; `close` handles it.
        }
      });
    });
  }

  /** Sends one request; resolves with its outcome, or a Dropped when the connection closes or it times out. */
  send(message: Record<string, unknown>, timeoutMs: number): Promise<Outcome | Dropped> {
    if (this.#closed) return Promise.resolve(new Dropped("closed"));
    const id = message.id as string;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        resolve(new Dropped("no response in time"));
        this.destroy();
      }, timeoutMs);
      this.#pending.set(id, (o) => {
        clearTimeout(timer);
        resolve(o);
      });
      this.socket.write(encodeLine(message));
    });
  }

  destroy(): void {
    this.socket.destroy();
    this.#close();
  }

  #close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const done of this.#pending.values()) done(new Dropped("closed"));
    this.#pending.clear();
    this.#onClose();
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Client {
  readonly #o: ClientOptions;
  #link: Link;
  #nextId = 0;
  readonly #topics = new Set<string>();
  /** The highest `seq` seen, or the subscribe result's `headSeq` if higher: where a replay starts. */
  #resume: number | undefined;
  readonly #listeners = new Set<(e: ClientEvent) => void>();
  #closing = false;
  #reconnecting: Promise<void> | undefined;

  private constructor(o: ClientOptions, link: Link) {
    this.#o = o;
    this.#link = link;
  }

  /** Connects and says hello; throws Unreachable. */
  static async open(o: ClientOptions): Promise<Client> {
    let client: Client | undefined;
    const link = await Link.open(
      o,
      (e) => {
        if (client) client.#dispatch(e);
      },
      () => {
        if (client) client.#dropped();
      },
    );
    client = new Client(o, link);
    return client;
  }

  get welcome(): Welcome {
    return this.#link.welcome;
  }

  /** The resume point after the last event or subscribe. */
  get resumeSeq(): number | undefined {
    return this.#resume;
  }

  /** Calls `fn` for every event on the subscribed topics, replays after a reconnect included. */
  onEvent(fn: (e: ClientEvent) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /**
   * Calls one method. A state-changing one carries a key made here, once, and reused for its retries.
   * `retryUnavailable: false` answers `unavailable` at once (a method fushid doesn't offer yet).
   */
  async request<M extends MethodName>(
    method: M,
    params: Params<M>,
    opts: { retryUnavailable?: boolean; timeoutMs?: number } = {},
  ): Promise<Result<M>> {
    const key = methods[method].mutates ? (this.#o.newKey ?? randomUUID)() : undefined;
    const outcome = await this.#call(method, params as Record<string, unknown>, key, opts);
    if (!outcome.ok) throw new RequestFailed(outcome.error);
    const parsed = parseResult(method, outcome.result);
    if (!parsed.ok) throw new BadResponse(`${method}: ${parsed.why}`);
    return parsed.value;
  }

  /** Adds topics; the first subscribe sets the resume point to `headSeq`. */
  async subscribe(topics: string[]): Promise<{ headSeq: number }> {
    for (const t of topics) this.#topics.add(t);
    const r = await this.request("events.subscribe", { topics });
    if (this.#resume === undefined || r.headSeq > this.#resume) this.#resume = r.headSeq;
    return { headSeq: r.headSeq };
  }

  close(): void {
    this.#closing = true;
    this.#link.destroy();
  }

  async #call(
    method: string,
    params: Record<string, unknown>,
    key: string | undefined,
    opts: { retryUnavailable?: boolean; timeoutMs?: number },
  ): Promise<Outcome> {
    const windowMs = this.#o.retryWindowMs ?? RETRY_WINDOW_MS;
    const backoff = this.#o.backoff ?? BACKOFF;
    let deadline: number | undefined;
    let delay = backoff.firstMs;
    for (;;) {
      const message: Record<string, unknown> = {
        type: "request",
        id: String(++this.#nextId),
        method,
        params,
      };
      if (key !== undefined) message.idempotencyKey = key;
      // A call that works for minutes (an eval fill) waits longer than the default; silence past the wait
      // reads as a dropped link and the call is retried under its idempotency key.
      const got = await this.#link.send(
        message,
        opts.timeoutMs ?? this.#o.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS,
      );
      if (!(got instanceof Dropped)) {
        if (got.ok) return got;
        const retry =
          got.error.retryable && (opts.retryUnavailable !== false || got.error.code !== "unavailable");
        if (!retry) return got;
      }
      deadline ??= Date.now() + windowMs;
      if (got instanceof Dropped || this.#link.closed) {
        await this.#reconnect(deadline);
      } else {
        if (Date.now() + delay > deadline) throw new Lost(`${method} kept failing: ${got.error.message}`);
        await sleep(delay);
        delay = Math.min(delay * 2, backoff.maxMs);
      }
    }
  }

  /** One reconnect at a time; every request waiting on the old link waits for the same one. */
  #reconnect(deadline: number): Promise<void> {
    this.#reconnecting ??= this.#reconnectOnce(deadline).finally(() => {
      this.#reconnecting = undefined;
    });
    return this.#reconnecting;
  }

  async #reconnectOnce(deadline: number): Promise<void> {
    if (this.#closing) throw new Lost("closed");
    if (!this.#link.closed) this.#link.destroy();
    this.#o.onReconnecting?.();
    const backoff = this.#o.backoff ?? BACKOFF;
    let delay = backoff.firstMs;
    for (;;) {
      if (Date.now() + delay > deadline) throw new Lost("fushid didn't come back in time");
      await sleep(delay);
      delay = Math.min(delay * 2, backoff.maxMs);
      let link: Link;
      try {
        link = await Link.open(
          this.#o,
          (e) => this.#dispatch(e),
          () => this.#dropped(),
        );
      } catch (err) {
        if (err instanceof Unreachable && err.reason === "version") throw err;
        continue;
      }
      this.#link = link;
      try {
        const gap = await this.#resubscribe();
        this.#o.onReconnected?.({ gap });
        return;
      } catch (err) {
        if (err instanceof Dropped) continue;
        throw err;
      }
    }
  }

  /** The same topics on the new connection, replaying after the resume point; true when that fell short. */
  async #resubscribe(): Promise<boolean> {
    if (this.#topics.size === 0) return false;
    const topics = [...this.#topics];
    const send = async (params: Record<string, unknown>) => {
      const got = await this.#link.send(
        { type: "request", id: String(++this.#nextId), method: "events.subscribe", params },
        this.#o.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS,
      );
      if (got instanceof Dropped) throw got;
      return got;
    };
    let gap = false;
    let got =
      this.#resume === undefined ? await send({ topics }) : await send({ topics, sinceSeq: this.#resume });
    if (!got.ok && got.error.code === "conflict" && got.error.details?.reason === "since_seq_out_of_range") {
      gap = true;
      got = await send({ topics });
    }
    if (!got.ok) throw new RequestFailed(got.error);
    const head = (got.result as { headSeq?: unknown }).headSeq;
    if (typeof head === "number" && (this.#resume === undefined || head > this.#resume)) this.#resume = head;
    return gap;
  }

  #dispatch(e: ClientEvent): void {
    if (e.kind === "event" && (this.#resume === undefined || e.seq > this.#resume)) this.#resume = e.seq;
    for (const fn of this.#listeners) fn(e);
  }

  #dropped(): void {
    // A waiting request notices through its Dropped; a follower with nothing waiting reconnects here.
    if (this.#closing || this.#topics.size === 0 || this.#reconnecting) return;
    void this.#reconnect(Date.now() + (this.#o.retryWindowMs ?? RETRY_WINDOW_MS)).catch((err: unknown) => {
      for (const fn of this.#lostListeners) fn(err as Error);
    });
  }

  readonly #lostListeners = new Set<(err: Error) => void>();

  /** Calls `fn` when a follow-only connection drops and doesn't come back (no request was waiting). */
  onLost(fn: (err: Error) => void): () => void {
    this.#lostListeners.add(fn);
    return () => this.#lostListeners.delete(fn);
  }
}
