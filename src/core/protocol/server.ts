// Console protocol connection handler (T2): handshake (within 5 s), strict request checks, idempotency
// backed by the registry, topic subscriptions with `sinceSeq` replay, and a bounded per-connection output
// queue (a client too far behind is dropped). The unix socket that feeds it is ./socket.ts.
import { createHmac } from "node:crypto";
import { encodeLine, LineDecoder, MAX_MESSAGE_BYTES, MessageTooLarge } from "../../../protocol/ndjson.ts";
import {
  EVENT_NAMES,
  type EventMessage,
  error,
  eventTopics,
  HELLO_TIMEOUT_MS,
  IDEMPOTENCY_RETENTION_MS,
  isLive,
  isRetryable,
  MAX_QUEUED_BYTES,
  MAX_QUEUED_EVENTS,
  MAX_TOPICS,
  METHOD_NAMES,
  type MethodName,
  methods,
  negotiate,
  type Params,
  type ProtocolError,
  parseClientMessage,
  type Request,
  type Result,
  type ServerMessage,
  SUPPORTED_VERSIONS,
} from "../../../protocol/v1.ts";
import { canonicalJson } from "../canonical.ts";
import {
  type Db,
  fingerprintKey,
  getIdempotency,
  pruneIdempotency,
  putIdempotency,
} from "../registry/index.ts";
import { type Emit, type EventHub, type Subscriber, storedMessage } from "./hub.ts";

/** Budget for one response's payload, leaving room for the envelope. */
export const RESPONSE_BUDGET = MAX_MESSAGE_BYTES - 16 * 1024;

/** Thrown by a handler to answer with a protocol error instead of `internal`. */
export class HandlerError extends Error {
  override name = "HandlerError";
  readonly error: ProtocolError;
  constructor(e: ProtocolError) {
    super(e.message);
    this.error = e;
  }
}

export interface HandlerContext {
  /** Who acts, for audit rows and kill-switch records. */
  readonly actor: "console";
  /**
   * Runs `fn` in one registry transaction together with this request's idempotency record and the events
   * `fn` emits, so a change and its key commit or roll back together. At most once per request.
   */
  commit<T>(fn: (emit: Emit) => T): T;
}

type Handled = Exclude<MethodName, "events.subscribe" | "events.unsubscribe">;
export type Handlers = {
  [M in Handled]?: (params: Params<M>, ctx: HandlerContext) => Promise<Result<M>>;
};

export type Outcome = { ok: true; result: unknown } | { ok: false; error: ProtocolError };

/** Only final outcomes are kept: a retryable failure (`unavailable`, `internal`) lets a retry run again. */
export const isFinal = (o: Outcome): boolean => o.ok || !isRetryable(o.error.code);

/** Where idempotency records live: the registry in fushid, memory in tools. */
export interface IdempotencyRecords {
  /** Key of the keyed hash; must survive restarts for a retry after one to match. */
  readonly hmacKey: Buffer;
  get(key: string, notBefore: Date): { fingerprint: string; outcome: Outcome } | undefined;
  put(key: string, fingerprint: string, method: string, outcome: Outcome, at: Date): void;
  prune(before: Date): void;
}

export class RegistryIdempotency implements IdempotencyRecords {
  readonly hmacKey: Buffer;
  readonly #db: Db;
  constructor(db: Db) {
    this.#db = db;
    this.hmacKey = fingerprintKey(db);
  }
  get(key: string, notBefore: Date) {
    const row = getIdempotency(this.#db, key, notBefore);
    return row && { fingerprint: row.fingerprint, outcome: row.outcome as Outcome };
  }
  put(key: string, fingerprint: string, method: string, outcome: Outcome, at: Date): void {
    putIdempotency(this.#db, key, fingerprint, method, outcome, at);
  }
  prune(before: Date): void {
    pruneIdempotency(this.#db, before);
  }
}

export class MemoryIdempotency implements IdempotencyRecords {
  readonly hmacKey: Buffer;
  readonly #rows = new Map<string, { fingerprint: string; outcome: Outcome; at: number }>();
  constructor(hmacKey: Buffer = Buffer.alloc(32)) {
    this.hmacKey = hmacKey;
  }
  get(key: string, notBefore: Date) {
    const row = this.#rows.get(key);
    return row && row.at >= notBefore.getTime() ? row : undefined;
  }
  put(key: string, fingerprint: string, _method: string, outcome: Outcome, at: Date): void {
    if (!this.#rows.has(key)) this.#rows.set(key, { fingerprint, outcome, at: at.getTime() });
  }
  prune(before: Date): void {
    for (const [k, r] of this.#rows) if (r.at < before.getTime()) this.#rows.delete(k);
  }
}

const reused = (): Outcome => ({
  ok: false,
  error: error("conflict", "idempotencyKey was already used for a different request", {
    reason: "idempotency_key_reused",
  }),
});

/** Runs each idempotency key's request once; keeps a keyed hash of method and params, never the params. */
export class IdempotencyStore {
  readonly #records: IdempotencyRecords;
  readonly #now: () => number;
  readonly #ttl: number;
  readonly #inflight = new Map<string, { fingerprint: string; outcome: Promise<Outcome> }>();

  constructor(
    records: IdempotencyRecords = new MemoryIdempotency(),
    now: () => number = Date.now,
    ttlMs = IDEMPOTENCY_RETENTION_MS,
  ) {
    this.#records = records;
    this.#now = now;
    this.#ttl = ttlMs;
  }

  fingerprint(method: string, params: unknown): string {
    return createHmac("sha256", this.#records.hmacKey)
      .update(canonicalJson({ method, params }))
      .digest("hex");
  }

  /**
   * Runs `fn` once per key. A repeat gets the stored outcome, or waits for the first while it still runs;
   * the same key with other params gets `conflict`. `fn` gets `record`, which stores an outcome now (inside
   * the caller's transaction); otherwise a final outcome is stored when `fn` returns.
   */
  async run(
    key: string,
    method: string,
    fingerprint: string,
    fn: (record: (o: Outcome) => void) => Promise<Outcome>,
  ): Promise<Outcome> {
    const running = this.#inflight.get(key);
    if (running) return running.fingerprint === fingerprint ? running.outcome : reused();
    const cutoff = new Date(this.#now() - this.#ttl);
    this.#records.prune(cutoff);
    const seen = this.#records.get(key, cutoff);
    if (seen) return seen.fingerprint === fingerprint ? seen.outcome : reused();
    let stored = false;
    const record = (o: Outcome) => {
      if (stored || !isFinal(o)) return;
      this.#records.put(key, fingerprint, method, o, new Date(this.#now()));
      stored = true;
    };
    const outcome = (async () => {
      const o = await fn(record);
      record(o);
      return o;
    })();
    this.#inflight.set(key, { fingerprint, outcome });
    try {
      return await outcome;
    } finally {
      this.#inflight.delete(key);
    }
  }
}

export interface ConnectionLimits {
  maxQueuedEvents: number;
  maxQueuedBytes: number;
}

export interface ConnectionOptions {
  serverVersion: string;
  handlers: Handlers;
  idempotency: IdempotencyStore;
  hub: EventHub;
  /** Writes one line; `false` means the transport is backed up until `drain()`. */
  write(line: string): boolean | undefined;
  close(): void;
  /** 0 disables the hello timer (tools); defaults to HELLO_TIMEOUT_MS. */
  helloTimeoutMs?: number;
  limits?: Partial<ConnectionLimits>;
}

type Queued =
  | { kind: "event" | "live" | "other"; line: string; bytes: number; seq?: number }
  /** Stored events with `after < seq <= until` still to replay, read from the log as the client keeps up. */
  | { kind: "replay"; after: number; until: number };

/** Events read from the log per replay step. */
const REPLAY_BATCH = 256;

/** Handles one client connection's bytes. Every request waits for the one before it. */
export class Connection implements Subscriber {
  readonly #o: ConnectionOptions;
  readonly #limits: ConnectionLimits;
  readonly #decoder = new LineDecoder();
  #version: number | undefined;
  #closed = false;
  readonly #ids = new Set<string>();
  #queue: Promise<void> = Promise.resolve();
  #helloTimer: ReturnType<typeof setTimeout> | undefined;

  readonly #topics = new Set<string>();
  #subscribedOnce = false;
  readonly #out: Queued[] = [];
  #outEvents = 0;
  #outBytes = 0;
  #blocked = false;
  #lastSeq = 0;

  constructor(options: ConnectionOptions) {
    this.#o = options;
    this.#limits = {
      maxQueuedEvents: options.limits?.maxQueuedEvents ?? MAX_QUEUED_EVENTS,
      maxQueuedBytes: options.limits?.maxQueuedBytes ?? MAX_QUEUED_BYTES,
    };
    const ms = options.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
    if (ms > 0) {
      this.#helloTimer = setTimeout(() => {
        this.#writeNow({ type: "error", error: error("bad_request", `no hello within ${ms} ms`) });
        this.#close();
      }, ms);
      this.#helloTimer.unref?.();
    }
  }

  get protocolVersion(): number | undefined {
    return this.#version;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get topics(): string[] {
    return [...this.#topics];
  }

  /** Feeds bytes from the socket; resolves once every complete line in them has been answered. */
  receive(chunk: Buffer | string): Promise<void> {
    for (const decoded of this.#decoder.push(chunk)) {
      this.#queue = this.#queue.then(() => {
        if (this.#closed) return;
        if (!decoded.ok) {
          const code = decoded.error === "too_large" ? "too_large" : "bad_request";
          this.#send({ type: "error", error: error(code, decoded.detail) });
          return;
        }
        return this.#handle(decoded.value);
      });
    }
    return this.#queue;
  }

  /** The transport can take more: write what is queued. */
  drain(): void {
    this.#blocked = false;
    this.#pump();
  }

  /** The transport closed: stop without writing. */
  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopTimer();
    this.#o.hub.remove(this);
  }

  wants(topic: string): boolean {
    return this.#topics.has(topic);
  }

  deliver(message: EventMessage, topics: readonly string[]): void {
    if (this.#closed || !topics.some((t) => this.#topics.has(t))) return;
    this.#enqueue(message);
  }

  async #handle(raw: unknown): Promise<void> {
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      if (parsed.id !== undefined && this.#version !== undefined) {
        this.#send({ type: "response", id: parsed.id, ok: false, error: parsed.error });
      } else {
        this.#send({ type: "error", error: parsed.error });
        if (this.#version === undefined) this.#close();
      }
      return;
    }
    const message = parsed.message;
    if (message.type === "hello") {
      if (this.#version !== undefined) {
        this.#send({ type: "error", error: error("bad_request", "hello was already received") });
        return;
      }
      const version = negotiate(message.protocolVersions);
      if (version === undefined) {
        this.#send({
          type: "error",
          error: error("version_unsupported", `server speaks protocol ${SUPPORTED_VERSIONS.join(", ")}`, {
            supported: [...SUPPORTED_VERSIONS],
          }),
        });
        this.#close();
        return;
      }
      this.#version = version;
      this.#stopTimer();
      this.#send({
        type: "welcome",
        protocolVersion: version,
        serverVersion: this.#o.serverVersion,
        methods: [...METHOD_NAMES],
        events: [...EVENT_NAMES],
      });
      return;
    }
    if (this.#version === undefined) {
      this.#send({ type: "error", error: error("bad_request", "send hello first") });
      this.#close();
      return;
    }
    if (this.#ids.has(message.id)) {
      this.#send({
        type: "response",
        id: message.id,
        ok: false,
        error: error("bad_request", "request id already used on this connection"),
      });
      return;
    }
    this.#ids.add(message.id);
    if (message.method === "events.subscribe") {
      // Synchronous from the head read to the replay marker: no publish can come between.
      const { outcome, replay } = this.#subscribe(message.params);
      this.#respond(message.id, outcome, replay);
      return;
    }
    if (message.method === "events.unsubscribe") {
      this.#respond(message.id, this.#unsubscribe(message.params));
      return;
    }
    const outcome =
      message.idempotencyKey === undefined
        ? await this.#dispatch(message, undefined)
        : await this.#o.idempotency.run(
            message.idempotencyKey,
            message.method,
            this.#o.idempotency.fingerprint(message.method, message.params),
            (record) => this.#dispatch(message, record),
          );
    this.#respond(message.id, outcome);
  }

  #respond(id: string, outcome: Outcome, replay?: { after: number; until: number }): void {
    this.#send(
      outcome.ok
        ? { type: "response", id, ok: true, result: outcome.result }
        : { type: "response", id, ok: false, error: outcome.error },
      replay,
    );
  }

  #subscribe(params: Params<"events.subscribe">): {
    outcome: Outcome;
    replay?: { after: number; until: number };
  } {
    const fail = (e: ProtocolError) => ({ outcome: { ok: false, error: e } as Outcome });
    if (params.sinceSeq !== undefined && this.#subscribedOnce) {
      return fail(error("bad_request", "sinceSeq is accepted only on the connection's first subscribe"));
    }
    for (const t of params.topics) {
      const sessionId = t.startsWith("session:") ? t.slice("session:".length) : undefined;
      if (sessionId !== undefined && !this.#o.hub.sessionExists(sessionId))
        return fail(error("not_found", `no session ${sessionId}`));
    }
    const next = new Set([...this.#topics, ...params.topics]);
    if (next.size > MAX_TOPICS)
      return fail(error("bad_request", `at most ${MAX_TOPICS} topics per connection`));
    const head = this.#o.hub.headSeq();
    let replay: { after: number; until: number } | undefined;
    if (params.sinceSeq !== undefined) {
      const check = this.#o.hub.checkSince(params.sinceSeq);
      if (!check.ok) {
        return fail(
          error("conflict", "sinceSeq is outside the retained events", {
            reason: "since_seq_out_of_range",
            oldestSeq: check.oldestSeq,
            headSeq: check.headSeq,
          }),
        );
      }
      if (params.sinceSeq < head) replay = { after: params.sinceSeq, until: head };
    }
    for (const t of next) this.#topics.add(t);
    this.#subscribedOnce = true;
    this.#o.hub.add(this);
    const outcome: Outcome = { ok: true, result: { topics: [...this.#topics], headSeq: head } };
    return replay ? { outcome, replay } : { outcome };
  }

  #unsubscribe(params: Params<"events.unsubscribe">): Outcome {
    if (params.topics === undefined) this.#topics.clear();
    else for (const t of params.topics) this.#topics.delete(t);
    return { ok: true, result: { topics: [...this.#topics] } };
  }

  async #dispatch(request: Request, record: ((o: Outcome) => void) | undefined): Promise<Outcome> {
    const name = request.method as Handled;
    const handler = this.#o.handlers[name] as
      | ((p: unknown, ctx: HandlerContext) => Promise<unknown>)
      | undefined;
    if (!handler) return { ok: false, error: error("unavailable", `${request.method} is not available yet`) };
    const spec = methods[request.method];
    let committed = false;
    const ctx: HandlerContext = {
      actor: "console",
      commit: <T>(fn: (emit: Emit) => T): T => {
        if (committed) throw new Error("commit() runs once per request");
        committed = true;
        return this.#o.hub.transaction((emit) => {
          const value = fn(emit);
          const checked = spec.result.safeParse(value);
          if (!checked.success) throw new Error(`invalid ${request.method} result`);
          record?.({ ok: true, result: checked.data });
          return value;
        });
      },
    };
    try {
      const result = await handler(request.params, ctx);
      const checked = spec.result.safeParse(result);
      if (!checked.success)
        return { ok: false, error: error("internal", `invalid ${request.method} result`) };
      return { ok: true, result: checked.data };
    } catch (err) {
      if (err instanceof HandlerError) return { ok: false, error: err.error };
      return { ok: false, error: error("internal", "internal error") };
    }
  }

  /** Queues a response or connection error (an oversize response becomes `too_large`), then a replay. */
  #send(message: ServerMessage, replay?: { after: number; until: number }): void {
    if (this.#closed) return;
    let line: string;
    try {
      line = encodeLine(message);
    } catch (err) {
      if (!(err instanceof MessageTooLarge) || message.type !== "response") throw err;
      line = encodeLine({
        type: "response",
        id: message.id,
        ok: false,
        error: error("too_large", err.message),
      });
    }
    this.#push({ kind: "other", line, bytes: Buffer.byteLength(line) });
    if (replay) this.#out.push({ kind: "replay", ...replay });
    this.#pump();
  }

  #enqueue(message: EventMessage): void {
    let line: string;
    try {
      line = encodeLine(message);
    } catch (err) {
      if (err instanceof MessageTooLarge) return; // producers cap event sizes; never send a broken line
      throw err;
    }
    const live = isLive(message.event);
    const pastHalf =
      this.#outEvents >= this.#limits.maxQueuedEvents / 2 ||
      this.#outBytes >= this.#limits.maxQueuedBytes / 2;
    if (pastHalf) {
      this.#dropLive();
      if (live) return;
    }
    this.#push(
      message.seq === undefined
        ? { kind: live ? "live" : "event", line, bytes: Buffer.byteLength(line) }
        : { kind: "event", line, bytes: Buffer.byteLength(line), seq: message.seq },
    );
    if (this.#outEvents > this.#limits.maxQueuedEvents || this.#outBytes > this.#limits.maxQueuedBytes) {
      this.#overflow();
      return;
    }
    this.#pump();
  }

  #push(q: Exclude<Queued, { kind: "replay" }>): void {
    this.#out.push(q);
    this.#outBytes += q.bytes;
    if (q.kind !== "other") this.#outEvents++;
  }

  #dropLive(): void {
    for (let i = this.#out.length - 1; i >= 0; i--) {
      const q = this.#out[i];
      if (q?.kind !== "live") continue;
      this.#out.splice(i, 1);
      this.#outBytes -= q.bytes;
      this.#outEvents--;
    }
  }

  /** The client fell too far behind: tell it where it got to, then drop it; it resubscribes with `sinceSeq`. */
  #overflow(): void {
    this.#out.length = 0;
    this.#writeNow({
      type: "error",
      error: error("unavailable", "too many events waiting for this connection; resubscribe with sinceSeq", {
        lastSeq: this.#lastSeq,
      }),
    });
    this.#close();
  }

  /** Writes queued lines in order until the transport backs up. */
  #pump(): void {
    while (!this.#blocked && !this.#closed) {
      const q = this.#out[0];
      if (!q) return;
      if (q.kind === "replay") {
        if (this.#replayStep(q)) this.#out.shift();
        continue;
      }
      this.#out.shift();
      this.#outBytes -= q.bytes;
      if (q.kind !== "other") this.#outEvents--;
      this.#write(q.line, q.seq);
    }
  }

  /** Sends one batch of a replay; true once it is complete. */
  #replayStep(r: { after: number; until: number }): boolean {
    if (r.after >= r.until) return true;
    const batch = this.#o.hub.range(r.after, r.until, REPLAY_BATCH);
    if (batch[0]?.seq !== r.after + 1) {
      // Pruned while this client was replaying: it must start over.
      this.#overflow();
      return false;
    }
    for (const e of batch) {
      r.after = e.seq;
      const m = storedMessage(e);
      if (!eventTopics(m.event, m.data).some((t) => this.#topics.has(t))) continue;
      this.#write(encodeLine(m), e.seq);
      if (this.#blocked || this.#closed) break;
    }
    return r.after >= r.until;
  }

  #write(line: string, seq: number | undefined): void {
    if (seq !== undefined && seq > this.#lastSeq) this.#lastSeq = seq;
    if (this.#o.write(line) === false) this.#blocked = true;
  }

  /** Writes past the queue: the hello timeout and the slow-client error. */
  #writeNow(message: ServerMessage): void {
    if (this.#closed) return;
    this.#o.write(encodeLine(message));
  }

  #stopTimer(): void {
    if (this.#helloTimer) clearTimeout(this.#helloTimer);
    this.#helloTimer = undefined;
  }

  #close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopTimer();
    this.#o.hub.remove(this);
    this.#o.close();
  }
}
