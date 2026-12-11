import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Serial } from "../src/core/util/serial.ts";
import { every } from "../src/core/util/timers.ts";

/** A fake setInterval/clearInterval pair: `fire()` runs every live timer once. */
function fakeClock() {
  const live = new Map<number, { fn: () => void; ms: number }>();
  const cleared: unknown[] = [];
  let next = 0;
  return {
    setInterval: (fn: () => void, ms: number) => {
      const h = ++next;
      live.set(h, { fn, ms });
      return h;
    },
    clearInterval: (h: unknown) => {
      cleared.push(h);
      live.delete(h as number);
    },
    fire: () => {
      for (const t of [...live.values()]) t.fn();
    },
    live,
    cleared,
  };
}

/** Runs `body` with the global setInterval recording the real timers it makes (all cleared after). */
async function recordingTimers(body: (made: NodeJS.Timeout[]) => Promise<void>): Promise<void> {
  const real = globalThis.setInterval;
  const made: NodeJS.Timeout[] = [];
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    const t = real(fn, ms);
    made.push(t);
    return t;
  }) as typeof setInterval;
  try {
    await body(made);
  } finally {
    globalThis.setInterval = real;
    for (const t of made) clearInterval(t);
  }
}

describe("every", () => {
  it("calls fn at each tick of an injected clock until stop(), and stop() clears once", () => {
    const clock = fakeClock();
    let calls = 0;
    const stop = every(
      1_000,
      () => {
        calls++;
      },
      clock,
    );
    assert.deepEqual(
      [...clock.live.values()].map((t) => t.ms),
      [1_000],
    );
    clock.fire();
    clock.fire();
    assert.equal(calls, 2);
    stop();
    stop();
    assert.deepEqual(clock.cleared, [1]);
    clock.fire();
    assert.equal(calls, 2);
  });

  it("with serial: each tick is queued, so it never overlaps the queue's other work", async () => {
    const clock = fakeClock();
    const s = new Serial();
    const log: string[] = [];
    const stop = every(
      10,
      () => {
        log.push("tick");
      },
      { ...clock, serial: s },
    );
    void s.run(async () => {
      log.push("slow start");
      await sleep(20);
      log.push("slow end");
    });
    clock.fire();
    assert.deepEqual(log, [], "the tick waits in the queue");
    await s.idle();
    assert.deepEqual(log, ["slow start", "slow end", "tick"]);
    stop();
  });

  it("a real timer is unref'd by default and kept with unref: false; stop() ends it", async () => {
    await recordingTimers(async (made) => {
      let calls = 0;
      const stop = every(5, () => {
        calls++;
      });
      assert.equal(made.length, 1);
      assert.equal(made[0]?.hasRef(), false);
      await sleep(40);
      assert.ok(calls > 0, "it ticks");
      stop();
      const after = calls;
      await sleep(30);
      assert.equal(calls, after, "no tick after stop()");

      const kept = every(60_000, () => {}, { unref: false });
      assert.equal(made[1]?.hasRef(), true);
      kept();
    });
  });

  it("an injected clock's handle is not unref'd (it may not be a Timeout)", () => {
    const clock = fakeClock();
    // A number has no unref(): calling it would throw.
    const stop = every(10, () => {}, clock);
    stop();
    assert.deepEqual(clock.cleared, [1]);
  });
});
