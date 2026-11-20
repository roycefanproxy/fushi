// The progress card (T5, T9; §4 Streaming to chat). The console gets fast deltas (about every 100 ms, from
// DeltaCoalescer) and every sanitised step in the transcript; a chat gets no edited replies. A normal reply
// gets no card at all: the ack reaction while the session works, then the answer. Only long work does: once
// a segment has done real work (a step that is not FUSHI's bookkeeping, or text being written) and more than
// a threshold (`replies.progressAfterMs`, 20 s) has passed since the segment's clock started (the turn's
// triggering message arriving, for the first segment; the reply going out, for a later one), one card shows
// activity only, in the owner's DM only (never in a group): the sanitised steps so far and the elapsed time
// since that start (`Read file ×2 · git log · code_search · 42 s`), and a Stop button for the owner. It
// never shows the answer or the model's thinking: the answer appears only as the reply message (owner
// decision 2026-11-13). The one exception (owner decision 2026-11-17) is the headline: the session's own
// status line (`session_note`'s `now`, one line of at most 120 characters), shown above the activity and
// replaced in place, so the session can say what it is doing without a message that notifies anyone. It
// passes the checks a DM reply gets (alert cards' persons) and the known-secret check before it gets here
// (`TurnOut.checkNow`), and cards are never in groups. A turn is split at each reply
// into segments, one possible card each: before a reply goes out, the segment's card is switched off and
// collapsed to one quiet line over its own steps (`✓ Done · read 2 files · ran 1 search · 42 s`), with no
// button; work after the reply gets a new card below it only if it again outlasts the threshold, and the
// turn's end collapses the last segment's card (done, Stopped or Failed, with the turn's own line under it:
// fushid's facts, `Turn: 12 min · 2 commits · pushed …`), so the chat reads card → reply →
// card → reply and no card ever stays live above its reply. It is never recalled: a recall leaves a notice
// in the chat. A platform without the capability gets only the messages. A follow-up (a message that joins
// the running turn, docs/m0/walkthroughs/followups.md §2.6) shows as one line of times only
// (`↳ took in your 10:01 message`), never its text, and counts in the summary (`1 follow-up`); it opens no
// card by itself.
import type {
  ProgressHandle,
  ProgressOutcome,
  ProgressStep,
  ProgressSummary,
  ProgressView,
} from "./contract.ts";

/**
 * A turn's segment gets a progress card once this long has passed since its clock started (the triggering
 * message's arrival, or the previous reply) without a reply, and it did real work (a non-bookkeeping step or
 * text) (`replies.progressAfterMs`).
 */
export const PROGRESS_AFTER_MS = 20_000;
/** At most one card update this often; never faster than the adapter declares. */
export const PROGRESS_MIN_INTERVAL_MS = 500;
/** An open card's elapsed time moves on this often (with no new step, nothing else changes). */
export const PROGRESS_TICK_MS = 5_000;
/** What the card says before the session did anything it names. */
export const PROGRESS_IDLE = "working on it…";
/** The live card names at most this many of the latest steps (repeats folded: `Read file ×3`), then `…`. */
export const PROGRESS_TRAIL_MAX = 5;
/** The collapsed card lists at most this many steps, then `+N more`. */
export const PROGRESS_STEPS_MAX = 20;

/** How a step counts in the summary line: `read` 2 `files`. */
export interface ProgressTally {
  verb: string;
  one: string;
  many: string;
}

/** Where the card goes (ChatOut in fushid): an open that returns `undefined` means no card this segment. */
export interface ProgressTarget {
  open(view: ProgressView): Promise<ProgressHandle | undefined>;
  update(handle: ProgressHandle, view: ProgressView): Promise<boolean>;
  close(
    handle: ProgressHandle,
    summary: ProgressSummary,
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export interface ProgressCardOptions {
  target: ProgressTarget;
  afterMs?: number;
  /**
   * When the segment's clock started, in the `now` clock's milliseconds: the triggering message's arrival
   * for a turn's first segment. The threshold and the elapsed time run from here; never later than now.
   * Default: now (a segment after a reply).
   */
  since?: number;
  /** The adapter's declared minimum; raised to PROGRESS_MIN_INTERVAL_MS. */
  minIntervalMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string) => void;
}

/**
 * One segment's progress card: made when the turn starts and again after each reply; feed it steps and
 * activity (never bookkeeping), then `close` (before the next reply, or at the turn's end). It opens only
 * once `afterMs` passed since `since` and the segment did real work (at once, when that work comes later).
 * It takes no answer text: nothing of the answer or the model's thinking can reach a card. The only model
 * text it takes is the checked status line, `headline`.
 */
export class ProgressCard {
  readonly #target: ProgressTarget;
  readonly #interval: number;
  readonly #now: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #log: ((message: string) => void) | undefined;
  readonly #startedAt: number;
  /** A line that is no step (`writing the answer…`); cleared by the next step. */
  #note = "";
  /** The session's checked status line (`session_note`'s `now`), above the activity. */
  #headline = "";
  /** The latest follow-up line (`↳ took in your 10:01 message`), and the follow-ups read in this segment. */
  #followUp = "";
  #followUps = 0;
  /** The segment's step labels, repeats folded, for the live line. */
  readonly #trail: Array<{ label: string; n: number }> = [];
  readonly #steps: ProgressStep[] = [];
  #moreSteps = 0;
  /** Counts by tally, in the order first seen. */
  readonly #tallies = new Map<string, { tally: ProgressTally; n: number }>();
  #output = false;
  #due = false;
  #dueTimer: unknown;
  #timer: unknown;
  #tickTimer: unknown;
  #handle: ProgressHandle | undefined;
  #shown: ProgressView | undefined;
  #lastWriteAt = Number.NEGATIVE_INFINITY;
  #chain: Promise<void> = Promise.resolve();
  #busy = false;
  #failed = false;
  #closed: Promise<void> | undefined;

  constructor(o: ProgressCardOptions) {
    this.#target = o.target;
    this.#interval = Math.max(PROGRESS_MIN_INTERVAL_MS, o.minIntervalMs ?? 0);
    this.#now = o.now ?? Date.now;
    this.#setTimer =
      o.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.#clearTimer = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.#log = o.log;
    const now = this.#now();
    this.#startedAt = o.since !== undefined && Number.isFinite(o.since) ? Math.min(o.since, now) : now;
    const wait = this.#startedAt + (o.afterMs ?? PROGRESS_AFTER_MS) - now;
    if (wait <= 0) this.#due = true;
    else
      this.#dueTimer = this.#setTimer(() => {
        this.#dueTimer = undefined;
        this.#due = true;
        this.#kick();
      }, wait);
  }

  /** The card's message, once sent. */
  get messageId(): string | undefined {
    return this.#handle?.messageId;
  }

  /** A short line that is no step (`writing the answer…`), shown after the steps until the next step. */
  activity(line: string): void {
    if (this.#closed) return;
    this.#note = line;
    this.#work();
    this.#kick();
  }

  /**
   * The session's status line (`session_note`'s `now`, already checked by the caller): shown above the
   * activity on the open card, replaced in place (an edit notifies nobody); "" removes it. It opens no card
   * by itself (it is bookkeeping, not work) and goes when the card collapses.
   */
  headline(line: string): void {
    if (this.#closed) return;
    this.#headline = line;
    this.#kick();
  }

  /** The session is producing something it doesn't name (text being written): enough for a card. */
  working(): void {
    if (this.#closed || this.#output) return;
    this.#work();
    this.#kick();
  }

  /**
   * A follow-up's line: times and counts only, never message text. Opens no card by itself; `seen` counts it
   * in the summary.
   */
  followUp(line: string, seen = false): void {
    if (this.#closed) return;
    this.#followUp = line;
    if (seen) this.#followUps++;
    this.#kick();
  }

  /**
   * One thing the session did (a tool call): for the live line, the collapsed steps list and, with a tally,
   * the counts in the summary line. Recorded from the segment's start, whether or not the card is open yet.
   */
  step(step: ProgressStep, tally?: ProgressTally): void {
    if (this.#closed) return;
    if (this.#steps.length < PROGRESS_STEPS_MAX) this.#steps.push(step);
    else this.#moreSteps++;
    const last = this.#trail.at(-1);
    if (last?.label === step.label) last.n++;
    else this.#trail.push({ label: step.label, n: 1 });
    this.#note = "";
    this.#work();
    if (tally) {
      const key = `${tally.verb}\u0000${tally.one}\u0000${tally.many}`;
      const t = this.#tallies.get(key);
      if (t) t.n++;
      else this.#tallies.set(key, { tally, n: 1 });
    }
    this.#kick();
  }

  /**
   * The segment ended (before a reply goes out, at the turn's end, or a stop): no card updates from now
   * on; an open card is switched off and collapsed to the summary for `outcome`. A failed collapse is logged
   * once and the card stays as it was. Safe to call more than once: the first call's outcome holds. `turn`:
   * the turn's summary line when this is its last card (fushid's facts); the collapse waits for it, so the
   * caller bounds it.
   */
  close(outcome: ProgressOutcome = "done", turn?: Promise<string | undefined>): Promise<void> {
    if (this.#closed) return this.#closed;
    for (const t of [this.#dueTimer, this.#timer, this.#tickTimer]) if (t !== undefined) this.#clearTimer(t);
    this.#dueTimer = undefined;
    this.#timer = undefined;
    this.#tickTimer = undefined;
    const summary = this.summary(outcome);
    this.#closed = this.#chain.then(async () => {
      const handle = this.#handle;
      if (!handle) return;
      const line = await turn?.catch(() => undefined);
      if (line) summary.turn = line;
      let r: { ok: true } | { ok: false; reason: string };
      try {
        r = await this.#target.close(handle, summary);
      } catch (err) {
        r = { ok: false, reason: (err as Error).message };
      }
      if (!r.ok) this.#log?.(`progress card ${handle.messageId} not collapsed: ${r.reason.slice(0, 200)}`);
    });
    return this.#closed;
  }

  /** What the card collapses to if the segment ended now with `outcome`. */
  summary(outcome: ProgressOutcome): ProgressSummary {
    const head = outcome === "done" ? "✓ Done" : outcome === "stopped" ? "✗ Stopped" : "✗ Failed";
    const counts = [...this.#tallies.values()].map(
      ({ tally, n }) => `${tally.verb} ${n} ${n === 1 ? tally.one : tally.many}`,
    );
    const followUps =
      this.#followUps === 0
        ? []
        : [`${this.#followUps} ${this.#followUps === 1 ? "follow-up" : "follow-ups"}`];
    const line = [head, ...counts, ...followUps, formatDuration(this.#now() - this.#startedAt)].join(" · ");
    return { outcome, line, steps: [...this.#steps], more: this.#moreSteps };
  }

  /** Real work was done (bookkeeping never reaches the card): once the threshold passed, a card may open. */
  #work(): void {
    this.#output = true;
  }

  /** The live line: the latest steps, a note, the elapsed time. */
  #view(): ProgressView {
    const trail = this.#trail
      .slice(-PROGRESS_TRAIL_MAX)
      .map(({ label, n }) => (n > 1 ? `${label} ×${n}` : label));
    if (this.#trail.length > PROGRESS_TRAIL_MAX) trail.unshift("…");
    if (this.#note !== "") trail.push(this.#note);
    if (trail.length === 0) trail.push(PROGRESS_IDLE);
    if (this.#followUp !== "") trail.push(this.#followUp);
    const activity = [...trail, formatDuration(this.#now() - this.#startedAt)].join(" · ");
    return this.#headline === "" ? { activity } : { headline: this.#headline, activity };
  }

  #tick(): void {
    if (this.#closed || this.#failed || this.#tickTimer !== undefined) return;
    this.#tickTimer = this.#setTimer(() => {
      this.#tickTimer = undefined;
      this.#kick();
      this.#tick();
    }, PROGRESS_TICK_MS);
  }

  #kick(): void {
    if (this.#closed || this.#failed || this.#busy || this.#timer !== undefined) return;
    if (this.#handle === undefined) {
      if (!this.#due || !this.#output) return;
      this.#run(async () => {
        const view = this.#view();
        const handle = await this.#target.open(view);
        if (!handle) {
          this.#failed = true;
          return;
        }
        this.#handle = handle;
        this.#shown = view;
        this.#lastWriteAt = this.#now();
        this.#tick();
      });
      return;
    }
    if (same(this.#view(), this.#shown)) return;
    const wait = Math.max(0, this.#lastWriteAt + this.#interval - this.#now());
    this.#timer = this.#setTimer(() => {
      this.#timer = undefined;
      this.#run(async () => {
        const handle = this.#handle;
        const view = this.#view();
        if (this.#closed || !handle || same(view, this.#shown)) return;
        if (!(await this.#target.update(handle, view))) {
          this.#failed = true;
          return;
        }
        this.#shown = view;
        this.#lastWriteAt = this.#now();
      });
    }, wait);
  }

  #run(fn: () => Promise<void>): void {
    this.#busy = true;
    this.#chain = this.#chain
      .then(fn)
      .catch(() => {
        this.#failed = true;
      })
      .finally(() => {
        this.#busy = false;
        this.#kick();
      });
  }
}

function same(a: ProgressView, b: ProgressView | undefined): boolean {
  return b !== undefined && a.activity === b.activity && a.headline === b.headline;
}

/** `42 s`, `3 min 5 s`, `1 h 2 min`. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return m > 0 ? `${h} h ${m} min` : `${h} h`;
  if (m > 0) return sec > 0 ? `${m} min ${sec} s` : `${m} min`;
  return `${sec} s`;
}
