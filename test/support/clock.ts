// A manual clock for tests: timers run only when `advance` passes their due time.
export class ManualClock {
  now = 0;
  #timers: Array<{ id: number; at: number; fn: () => void }> = [];
  #id = 0;

  readonly setTimer = (fn: () => void, ms: number): unknown => {
    const id = ++this.#id;
    this.#timers.push({ id, at: this.now + Math.max(0, ms), fn });
    return id;
  };

  readonly clearTimer = (handle: unknown): void => {
    this.#timers = this.#timers.filter((t) => t.id !== handle);
  };

  get pending(): number[] {
    return this.#timers.map((t) => t.at - this.now).sort((a, b) => a - b);
  }

  /**
   * The machine sleeps for `ms`: the wall clock jumps, but timers (like Node's, on a monotonic clock that
   * stops while asleep) are due no sooner than they were, measured from the wake; then due ones run.
   */
  async sleep(ms: number): Promise<void> {
    this.now += ms;
    this.#timers = this.#timers.map((t) => ({ ...t, at: t.at + ms }));
    await settle();
  }

  /** Moves time forward in steps, running due timers and letting promises settle between them. */
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      await settle();
      const due = this.#timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.now = Math.max(this.now, due.at);
      this.#timers = this.#timers.filter((t) => t !== due);
      due.fn();
    }
    this.now = end;
    await settle();
  }
}

/** Lets queued promise callbacks run. */
export async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r));
}
