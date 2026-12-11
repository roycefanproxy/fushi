import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { KeyedSerial, Serial } from "../src/core/util/serial.ts";

/** A job that records when it starts and ends, and how many jobs ran at once. */
function recorder() {
  const log: string[] = [];
  let running = 0;
  let most = 0;
  const job =
    (name: string, ms = 0, fail = false) =>
    async () => {
      running++;
      most = Math.max(most, running);
      log.push(`start ${name}`);
      await sleep(ms);
      log.push(`end ${name}`);
      running--;
      if (fail) throw new Error(`${name} failed`);
      return name;
    };
  return { log, job, most: () => most };
}

describe("Serial", () => {
  it("runs jobs one at a time, in the order queued, and each promise settles with its job", async () => {
    const s = new Serial();
    const r = recorder();
    const got = await Promise.all([s.run(r.job("a", 20)), s.run(r.job("b", 1)), s.run(r.job("c", 5))]);
    assert.deepEqual(got, ["a", "b", "c"]);
    assert.deepEqual(r.log, ["start a", "end a", "start b", "end b", "start c", "end c"]);
    assert.equal(r.most(), 1);
  });

  it("a failed job rejects its own promise and the next job still runs", async () => {
    const s = new Serial();
    const r = recorder();
    const failed = s.run(r.job("a", 5, true));
    const next = s.run(r.job("b"));
    await assert.rejects(failed, /a failed/);
    assert.equal(await next, "b");
    assert.deepEqual(r.log, ["start a", "end a", "start b", "end b"]);
  });

  it("a job that throws synchronously rejects its promise and doesn't stop the queue", async () => {
    const s = new Serial();
    const thrown = s.run(() => {
      throw new Error("sync");
    });
    await assert.rejects(thrown, /sync/);
    assert.equal(await s.run(() => 7), 7);
  });

  it("with onError: a failure goes to the handler, the promise resolves, and the next job starts after it", async () => {
    const order: string[] = [];
    const s = new Serial({
      onError: (err) => {
        order.push(`logged ${(err as Error).message}`);
      },
    });
    const failed = s.run(async () => {
      order.push("a");
      throw new Error("boom");
    });
    const next = s.run(async () => {
      order.push("b");
    });
    assert.equal(await failed, undefined);
    await next;
    assert.deepEqual(order, ["a", "logged boom", "b"]);
  });

  it("a handler given to run() is used for that job instead of the queue's", async () => {
    const queue: string[] = [];
    const mine: string[] = [];
    const s = new Serial({ onError: (err) => queue.push((err as Error).message) });
    await s.run(
      () => Promise.reject(new Error("one")),
      (err) => mine.push((err as Error).message),
    );
    await s.run(() => Promise.reject(new Error("two")));
    assert.deepEqual(mine, ["one"]);
    assert.deepEqual(queue, ["two"]);
  });

  it("idle() resolves once everything queued has settled, a failure too, and stays the same promise until the next run", async () => {
    const s = new Serial();
    const r = recorder();
    void s.run(r.job("a", 10)).catch(() => undefined);
    void s.run(r.job("b", 5, true)).catch(() => undefined);
    const idle = s.idle();
    assert.equal(s.idle(), idle);
    await idle;
    assert.deepEqual(r.log, ["start a", "end a", "start b", "end b"]);
    void s.run(r.job("c"));
    assert.notEqual(s.idle(), idle);
    await s.idle();
    assert.equal(r.log.at(-1), "end c");
  });

  it("idle() of a fresh queue resolves", async () => {
    await new Serial().idle();
  });
});

describe("KeyedSerial", () => {
  it("runs one key's jobs in order and different keys at the same time", async () => {
    const q = new KeyedSerial();
    const r = recorder();
    const all = Promise.all([
      q.run("x", r.job("x1", 20)),
      q.run("y", r.job("y1", 5)),
      q.run("x", r.job("x2", 1)),
    ]);
    assert.deepEqual(await all, ["x1", "y1", "x2"]);
    // y1 ran while x1 was running; x2 waited for x1.
    assert.deepEqual(r.log, ["start x1", "start y1", "end y1", "end x1", "start x2", "end x2"]);
    assert.equal(r.most(), 2);
  });

  it("a failure rejects that job's promise and the key's next job still runs", async () => {
    const q = new KeyedSerial();
    const r = recorder();
    const failed = q.run("k", r.job("a", 5, true));
    const next = q.run("k", r.job("b"));
    await assert.rejects(failed, /a failed/);
    assert.equal(await next, "b");
  });

  it("drops a key once its last job settles, and keeps it while one is queued", async () => {
    const q = new KeyedSerial<number>();
    assert.equal(q.size, 0);
    const first = q.run(1, () => sleep(10));
    const second = q.run(1, () => sleep(10));
    void q.run(2, () => Promise.reject(new Error("no"))).catch(() => undefined);
    assert.equal(q.size, 2);
    assert.equal(q.tails().length, 2);
    await first;
    assert.equal(q.size >= 1, true, "key 1 still has its second job");
    await second;
    await Promise.all(q.tails());
    await sleep(0);
    assert.equal(q.size, 0);
    assert.deepEqual(q.tails(), []);
  });

  it("tails() settle without rejecting once the key's jobs have, a failed one too", async () => {
    const q = new KeyedSerial();
    void q.run("k", () => Promise.reject(new Error("no"))).catch(() => undefined);
    const results = await Promise.allSettled(q.tails());
    assert.deepEqual(
      results.map((x) => x.status),
      ["fulfilled"],
    );
  });
});
