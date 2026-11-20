// Event fan-out (T2): durable events are written to the registry's event log in the same transaction as
// the state change and sent to subscribed connections after it commits; live events (`session.delta`) are
// sent to subscribers only, never stored. Everything here is synchronous (node:sqlite), so a subscribe that
// reads the head and replays from the log can't interleave with a publish.
import {
  type EventData,
  type EventMessage,
  type EventName,
  events,
  eventTopics,
  isLive,
} from "../../../protocol/v1.ts";
import {
  appendEvent,
  checkSince,
  type Db,
  eventsBetween,
  headSeq,
  type StoredEvent,
} from "../registry/index.ts";

export type Emit = <E extends EventName>(event: E, data: EventData<E>) => void;

/** A connection, as the hub sees it. */
export interface Subscriber {
  /** Offered every event; sends it if one of `topics` is subscribed. */
  deliver(message: EventMessage, topics: readonly string[]): void;
  /** Whether this subscriber receives `topic`. */
  wants(topic: string): boolean;
}

export interface EventHubOptions {
  now?: () => Date;
  /** Events kept for replay; defaults to EVENT_RETENTION. */
  retention?: number;
  /** Whether a session exists, for `session:<id>` topics; defaults to the registry's sessions table. */
  sessionExists?: (sessionId: string) => boolean;
}

interface Tx {
  pending: EventMessage[];
  after: Array<() => void>;
}

export class EventHub {
  readonly db: Db;
  readonly #now: () => Date;
  readonly #retention: number | undefined;
  readonly #sessionExists: (sessionId: string) => boolean;
  readonly #subs = new Set<Subscriber>();
  #tx: Tx | undefined;

  constructor(db: Db, options: EventHubOptions = {}) {
    this.db = db;
    this.#now = options.now ?? (() => new Date());
    this.#retention = options.retention;
    this.#sessionExists =
      options.sessionExists ??
      ((sessionId) => db.prepare("SELECT 1 FROM sessions WHERE session_id = ?").get(sessionId) !== undefined);
  }

  add(sub: Subscriber): void {
    this.#subs.add(sub);
  }

  remove(sub: Subscriber): void {
    this.#subs.delete(sub);
  }

  /** Whether any connection receives `topic`: lets producers skip work nobody watches. */
  wants(topic: string): boolean {
    for (const s of this.#subs) if (s.wants(topic)) return true;
    return false;
  }

  sessionExists(sessionId: string): boolean {
    return this.#sessionExists(sessionId);
  }

  headSeq(): number {
    return headSeq(this.db);
  }

  checkSince(sinceSeq: number): ReturnType<typeof checkSince> {
    return checkSince(this.db, sinceSeq);
  }

  /** Up to `limit` stored events with `after < seq <= until`. */
  range(after: number, until: number, limit: number): StoredEvent[] {
    return eventsBetween(this.db, after, until, limit);
  }

  /**
   * Runs `fn` in one registry transaction. Durable events it emits are stored in that transaction and
   * sent after the commit; nothing is sent on a rollback. A call inside another transaction joins it.
   */
  transaction<T>(fn: (emit: Emit) => T): T {
    if (this.#tx) return fn(this.#emit);
    this.db.exec("BEGIN IMMEDIATE");
    const tx: Tx = { pending: [], after: [] };
    this.#tx = tx;
    let result: T;
    try {
      result = fn(this.#emit);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.#tx = undefined;
    }
    for (const m of tx.pending) this.#fanOut(m);
    for (const f of tx.after) f();
    return result;
  }

  /** Runs `fn` once the current transaction commits, or now when none is open. */
  afterCommit(fn: () => void): void {
    if (this.#tx) this.#tx.after.push(fn);
    else fn();
  }

  /** Stores and sends one durable event (inside the open transaction, if any). */
  publish<E extends EventName>(event: E, data: EventData<E>): void {
    this.transaction((emit) => emit(event, data));
  }

  /** Sends one live event to its subscribers now; never stored. */
  live<E extends EventName>(event: E, data: EventData<E>): void {
    if (!isLive(event)) throw new Error(`${event} is durable: publish it`);
    const checked = events[event].parse(data);
    this.#fanOut({ type: "event", live: true, at: this.#now().toISOString(), event, data: checked });
  }

  readonly #emit: Emit = (event, data) => {
    if (isLive(event)) throw new Error(`${event} is live: send it with live()`);
    const tx = this.#tx;
    if (!tx) throw new Error("emit outside a transaction");
    const checked = events[event].parse(data);
    const at = this.#now();
    const seq = appendEvent(this.db, event, checked, at, this.#retention);
    tx.pending.push({ type: "event", seq, at: at.toISOString(), event, data: checked });
  };

  #fanOut(message: EventMessage): void {
    const topics = eventTopics(message.event, message.data);
    for (const s of [...this.#subs]) s.deliver(message, topics);
  }
}

/** A stored event as the message sent on the wire. */
export const storedMessage = (e: StoredEvent): EventMessage => ({
  type: "event",
  seq: e.seq,
  at: e.at,
  event: e.event,
  data: e.data,
});
