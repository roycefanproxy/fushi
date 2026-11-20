// `session.delta` coalescing (T2; T7 feeds it from the Agent SDK's stream): partial assistant text is sent
// at most DELTA_INTERVAL_MS after it was written or at a sentence end, whichever comes first, in pieces of
// at most DELTA_MAX_CHARS. Offsets count every character written, sent or not, so a client that joins
// late (from `sessions.show`'s `inProgress`) can continue; nothing is sent when nobody follows the session.
import { DELTA_INTERVAL_MS, DELTA_MAX_CHARS, type EventData } from "../../../protocol/v1.ts";

export interface DeltaOptions {
  emit(delta: EventData<"session.delta">): void;
  /** Whether anyone follows this session; defaults to always. */
  wants?(sessionId: string): boolean;
  intervalMs?: number;
  maxChars?: number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

interface Pending {
  sessionId: string;
  entryId: string;
  /** Offset of `buffer`'s first character. */
  offset: number;
  buffer: string;
  timer: unknown;
}

const SENTENCE_END = /[.!?\n]/g;

export class DeltaCoalescer {
  readonly #o: Required<Omit<DeltaOptions, "wants">> & Pick<DeltaOptions, "wants">;
  readonly #entries = new Map<string, Pending>();

  constructor(options: DeltaOptions) {
    this.#o = {
      intervalMs: DELTA_INTERVAL_MS,
      maxChars: DELTA_MAX_CHARS,
      setTimer: (fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      },
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      ...options,
    };
  }

  /** More text of `entryId`, appended to what was written before. */
  append(sessionId: string, entryId: string, text: string): void {
    if (text === "") return;
    const key = `${sessionId}\u0000${entryId}`;
    let p = this.#entries.get(key);
    if (!p) {
      p = { sessionId, entryId, offset: 0, buffer: "", timer: undefined };
      this.#entries.set(key, p);
    }
    p.buffer += text;
    this.#flushFull(p);
    let lastEnd = -1;
    for (const m of p.buffer.matchAll(SENTENCE_END)) lastEnd = m.index;
    if (lastEnd >= 0) this.#send(p, lastEnd + 1);
    if (p.buffer === "") this.#stopTimer(p);
    else if (p.timer === undefined) {
      const pending = p;
      p.timer = this.#o.setTimer(() => {
        pending.timer = undefined;
        this.#send(pending, pending.buffer.length);
      }, this.#o.intervalMs);
    }
  }

  /** The entry is complete (`session.message` follows): sends what is left and forgets it. */
  end(sessionId: string, entryId: string): void {
    const key = `${sessionId}\u0000${entryId}`;
    const p = this.#entries.get(key);
    if (!p) return;
    this.#stopTimer(p);
    this.#flushFull(p);
    this.#send(p, p.buffer.length);
    this.#entries.delete(key);
  }

  #flushFull(p: Pending): void {
    while (p.buffer.length >= this.#o.maxChars) {
      let n = this.#o.maxChars;
      const code = p.buffer.charCodeAt(n - 1);
      if (code >= 0xd800 && code <= 0xdbff) n--;
      this.#send(p, n);
    }
  }

  /** Sends the first `n` buffered characters (or only advances the offset when nobody follows). */
  #send(p: Pending, n: number): void {
    if (n <= 0) return;
    const text = p.buffer.slice(0, n);
    p.buffer = p.buffer.slice(n);
    const offset = p.offset;
    p.offset += text.length;
    if (this.#o.wants && !this.#o.wants(p.sessionId)) return;
    this.#o.emit({ sessionId: p.sessionId, entryId: p.entryId, offset, text });
  }

  #stopTimer(p: Pending): void {
    if (p.timer !== undefined) this.#o.clearTimer(p.timer);
    p.timer = undefined;
  }
}
