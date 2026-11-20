// The replay's virtual clock (T17, docs/m0/walkthroughs/evals.md §2.4, G5): it starts at the case's first
// message, runs at real speed, and jumps forward to each next message's time when that is later. It is the
// `now` of every component the Replay builds; `Date.now()` stays where code only measures durations.
export class VirtualClock {
  #base: number;
  #realAt: number;
  readonly #real: () => number;

  constructor(start: Date, real: () => number = () => Date.now()) {
    this.#real = real;
    this.#base = start.getTime();
    this.#realAt = real();
  }

  readonly now = (): Date => new Date(this.#base + (this.#real() - this.#realAt));

  /** Moves the clock to `t` when that is later than now; an earlier `t` leaves it running. */
  jumpTo(t: Date): boolean {
    if (t.getTime() <= this.now().getTime()) return false;
    this.#base = t.getTime();
    this.#realAt = this.#real();
    return true;
  }
}
