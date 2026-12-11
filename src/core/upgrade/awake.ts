// The awake-time clock of a start on trial: an upgrade's (./trial.ts) or a config change's
// (../config/trial.ts). It counts only time the machine is awake (a gap between ticks much longer than a
// tick was a sleep, which counts for nothing) and how long the chat adapter has stayed connected (a
// disconnect, or a sleep, starts that count over). `confirm` once connected for `confirmMs`; `giveUp`
// once awake for `giveUpMs` without that. Either stops the clock.
import { every } from "../util/timers.ts";

const TICK_MS = 1_000;
const SLEEP_GAP_MS = 5_000;

export interface AwakeClockOptions {
  confirmMs: number;
  giveUpMs: number;
  now: () => Date;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
  confirm: () => void;
  giveUp: (reason: string) => void;
}

export class AwakeClock {
  readonly #o: AwakeClockOptions;
  #stopTimer: (() => void) | undefined;
  #running = false;
  #last = 0;
  #awake = 0;
  #connectedFor = 0;
  #connected = false;
  #firstConnectedAt: number | undefined;

  constructor(o: AwakeClockOptions) {
    this.#o = o;
  }

  start(): void {
    this.#running = true;
    this.#last = this.#o.now().getTime();
    this.#stopTimer = every(TICK_MS, () => this.tick(), {
      setInterval: this.#o.setInterval,
      clearInterval: this.#o.clearInterval,
    });
  }

  /** When the chat first connected, or undefined. */
  firstConnectedAt(): number | undefined {
    return this.#firstConnectedAt;
  }

  connected(): void {
    this.#connected = true;
    if (this.#firstConnectedAt === undefined) this.#firstConnectedAt = this.#o.now().getTime();
  }

  disconnected(): void {
    this.#connected = false;
    this.#connectedFor = 0;
  }

  /** One tick (tests call it directly). */
  tick(): void {
    if (!this.#running) return;
    const t = this.#o.now().getTime();
    const delta = t - this.#last;
    this.#last = t;
    if (delta > SLEEP_GAP_MS) {
      // Asleep: neither clock counts it, and the connected count starts over after the wake.
      this.#connectedFor = 0;
      return;
    }
    this.#awake += delta;
    if (this.#connected) this.#connectedFor += delta;
    if (this.#connectedFor >= this.#o.confirmMs) {
      this.stop();
      this.#o.confirm();
    } else if (this.#awake >= this.#o.giveUpMs) {
      this.stop();
      this.#o.giveUp(
        this.#firstConnectedAt === undefined
          ? `the chat didn't connect within ${Math.round(this.#o.giveUpMs / 60_000)} min`
          : `the chat didn't stay connected for ${Math.round(this.#o.confirmMs / 1000)} s within ${Math.round(this.#o.giveUpMs / 60_000)} min`,
      );
    }
  }

  stop(): void {
    this.#running = false;
    this.#stopTimer?.();
    this.#stopTimer = undefined;
  }
}
