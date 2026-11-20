// The streaming input of one runtime session (T20: a `TurnInput` each): fushid pushes one composed user
// message per turn, and `close()` ends the stream (the runtime then ends the session). Never the runtime's
// own queue: fushid's inbound queue in the registry holds what waits for a busy session. A `held` queue
// yields nothing until `release()` (skills and packs: a new process gets no input before it is checked to
// have loaded exactly its skills); closed while held, it ends without yielding what it held. A follow-up
// (docs/m0/walkthroughs/followups.md) is pushed with `onPull`, told when the runtime takes it: the session
// manager holds a follow-up itself until a tool hook, so the queue never holds one back.
export class InputQueue<T> implements AsyncIterable<T> {
  readonly #items: Array<{ message: T; onPull?: () => void }> = [];
  #wake: (() => void) | undefined;
  #closed = false;
  #held: boolean;

  constructor(o: { held?: boolean } = {}) {
    this.#held = o.held === true;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get held(): boolean {
    return this.#held;
  }

  push(message: T, onPull?: () => void): void {
    if (this.#closed) throw new Error("input queue closed");
    this.#items.push(onPull ? { message, onPull } : { message });
    if (!this.#held) this.#wake?.();
  }

  /** Lets held input through. */
  release(): void {
    if (!this.#held) return;
    this.#held = false;
    this.#wake?.();
  }

  close(): void {
    this.#closed = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      if (this.#held && this.#closed) return;
      const next = this.#held ? undefined : this.#items.shift();
      if (next) {
        try {
          next.onPull?.();
        } catch {}
        yield next.message;
        continue;
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      this.#wake = undefined;
    }
  }
}
