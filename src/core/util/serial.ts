// One-at-a-time queues: each job starts once the one queued before it has settled, whatever that came to.

export interface SerialOptions {
  /**
   * Where a failed job's error goes. With it, `run()`'s promise never rejects: after a failure it resolves
   * with what the handler returns, once it has run. Give it only to a queue whose jobs return nothing.
   */
  onError?: ((err: unknown) => void) | undefined;
}

/** Runs jobs one at a time, in the order they were queued. */
export class Serial {
  readonly #onError: ((err: unknown) => void) | undefined;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(o: SerialOptions = {}) {
    this.#onError = o.onError;
  }

  /**
   * Queues `fn`: it runs once every job queued before it has settled, a failed one too. The promise settles
   * as `fn` does, and a failure doesn't stop the queue. With an error handler (`onError` here, else the
   * queue's), a failure goes to the handler and the promise resolves instead (the next job starts after the
   * handler).
   */
  run<T>(fn: () => T | PromiseLike<T>, onError = this.#onError): Promise<T> {
    if (onError) {
      const next = this.#tail.then(fn, fn).catch(onError) as Promise<T>;
      this.#tail = next;
      return next;
    }
    const run = this.#tail.then(fn, fn);
    this.#tail = run.catch(() => undefined);
    return run;
  }

  /** Resolves once every job queued so far has settled (never rejects); the same promise until the next `run()`. */
  idle(): Promise<void> {
    return this.#tail as Promise<void>;
  }
}

/**
 * A Serial per key: jobs under one key run one at a time, in order; keys don't wait for each other. A key's
 * entry goes once its last job settles, so idle keys hold nothing.
 */
export class KeyedSerial<K = string> {
  readonly #tails = new Map<K, Promise<unknown>>();

  /** Queues `fn` under `key`, as `Serial.run` does without an error handler. */
  run<T>(key: K, fn: () => T | PromiseLike<T>): Promise<T> {
    const prev = this.#tails.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return run;
  }

  /** How many keys have a job queued or running. */
  get size(): number {
    return this.#tails.size;
  }

  /** Each busy key's tail: it settles (never rejects) once that key's jobs queued so far have. */
  tails(): Promise<void>[] {
    return [...this.#tails.values()] as Promise<void>[];
  }
}
