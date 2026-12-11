// Repeating timers: `every(ms, fn)` instead of each owner's own setInterval, unref and clear.
import type { Serial } from "./serial.ts";

export interface EveryOptions {
  /** Each tick queues `fn` here instead of calling it, so a tick never overlaps the queue's other work. */
  serial?: Serial | undefined;
  /** Default true: the timer doesn't keep the process alive. Not applied to an injected `setInterval`'s handle. */
  unref?: boolean | undefined;
  /** Tests: a fake clock's `setInterval`; its handle goes to `clearInterval`. */
  setInterval?: ((fn: () => void, ms: number) => unknown) | undefined;
  clearInterval?: ((handle: unknown) => void) | undefined;
}

/** Calls `fn` every `ms` until the returned `stop()` (which does nothing after its first call). */
export function every(ms: number, fn: () => unknown, o: EveryOptions = {}): () => void {
  const serial = o.serial;
  const tick = serial ? () => void serial.run(fn) : () => void fn();
  let handle: unknown;
  if (o.setInterval) handle = o.setInterval(tick, ms);
  else {
    const t = setInterval(tick, ms);
    if (o.unref !== false) t.unref();
    handle = t;
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    (o.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>)))(handle);
  };
}
