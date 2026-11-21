// The scheduler (T13, walkthrough docs/m0/walkthroughs/scheduler.md): timed jobs, follow-ups and the
// owner's internal-tool logins. Everything that runs is a session: a job run is a fresh session in the
// destination chat with that chat's profile, linked to its job; a follow-up resumes the session that set
// it. A 5 s tick on the wall clock finds what is due (a tick much later than due means the machine slept):
//   - the persisted stop flag is read in the transaction that starts each run, so nothing starts while
//     FUSHI is stopped; a slot due while stopped is skipped (`stopped`) and never caught up; a follow-up due
//     while stopped is skipped for good and the owner told at the due time (Q4);
//   - a job runs at most once per slot (`job_runs` key); after sleep or downtime only the newest missed
//     slot runs, once, if under 6 hours late, the rest skipped (`missed`, Q1);
//   - skip if the previous run is still going (`overlap`); the destination checked before the session
//     starts and again at every send (`destination`); a run's replies are held until it ends and posted
//     only when its state changed, or every run when the owner asked for a post each time (Q2);
//   - a condition follow-up re-checks its manifest tool on an interval and compares the result in code,
//     with no model call, until it holds or times out;
//   - login reminders go to the owner's DM 3 days and 1 day before a recorded login runs out, and at
//     expiry, also while stopped (Q5).
// Jobs are made only by the owner's tap on a `job` approval card (the approval desk), drafted on the
// owner's own message. `JobControl` (the console) and `JobCommands` (T18's `/fushi jobs …`) manage them.
import { createHash, randomUUID } from "node:crypto";
import type { Approval } from "../../../protocol/v1.ts";
import { error, type JobSummary, type LoginSummary } from "../../../protocol/v1.ts";
import type { JobAction } from "../approvals/store.ts";
import type { AuditLog } from "../audit/index.ts";
import { canonicalJson } from "../canonical.ts";
import type { JobCommandResult, JobCommands } from "../commands/jobs.ts";
import type { Acl } from "../config/schema.ts";
import type { ToolResult } from "../manifests/run.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import { ranTool } from "../packs/taint.ts";
import type { Emit, EventHub } from "../protocol/hub.ts";
import type { Keyed } from "../protocol/page.ts";
import type { HandlerContext } from "../protocol/server.ts";
import { HandlerError } from "../protocol/server.ts";
import {
  type BuiltinAction,
  chatMessage,
  closeEpisodeRow,
  countActiveTimed,
  countRuns,
  createEpisode,
  type Db,
  dueJobs,
  finishRun,
  getJob,
  getLogin,
  getSession,
  insertJob,
  insertRun,
  insertSkippedRun,
  isStopped,
  type JobCondition,
  type JobRow,
  jobListKey,
  lastRun,
  listJobs,
  markLoginReminded,
  markLoginUnrecordedNoticed,
  type RunOutcome,
  recordLogin,
  runOfSession,
  type SkipReason,
  setRunSession,
  unfinishedRuns,
  updateJob,
} from "../registry/index.ts";
import type { HeldReply } from "../replychecks/path.ts";
import type { RanTool } from "../risk/outside.ts";
import type {
  ComposedTurn,
  DeliverResult,
  JobRunSpec,
  ScheduleContext,
  ScheduleToolResult,
  StartSpec,
  TurnEnded,
} from "../sessions/index.ts";
import { offers, othersAsk, outflowsRefused, profileDef } from "../sessions/profile-registry.ts";
import { dataBlock } from "../sessions/prompt.ts";
import { outflowRefusal } from "../sessions/ruleoftwo.ts";
import { describeCheck, holds, parseCheck } from "./condition.ts";
import {
  BUSY_RUNS_PER_DAY,
  checkSchedule,
  describeSchedule,
  nextSlot,
  nextSlots,
  runsPerDay,
  slotLabel,
  slotsBetween,
} from "./cron.ts";

/** A job's mark when the session that drafted it had read outside content (safeguards §2.6). */
export const JOB_DRAFTED_OUTSIDE = "a job drafted in a session that read outside content";

/**
 * The job card's cost line: runs in the next 24 hours and the most they can cost at the run budget. Any
 * frequency is allowed; above `BUSY_RUNS_PER_DAY` it points to a condition follow-up, which runs no model
 * until the condition holds.
 */
export function costLine(perDay: number, budget: { minutes: number; usd?: number }): string {
  const runs = perDay === 1 ? "1 run" : `≈ ${perDay} runs`;
  const total = budget.usd === undefined ? undefined : perDay * budget.usd;
  const usd = total === undefined ? "" : ` · up to $${total.toFixed(total < 10 ? 2 : 0)} a day`;
  const busy =
    perDay > BUSY_RUNS_PER_DAY
      ? " · each run is a model session: for a check, a condition follow-up costs almost nothing until it holds"
      : "";
  return `**Cost** ${runs} a day${usd}${busy}`;
}

/** The tick: due work is looked for this often on the wall clock. */
export const TICK_MS = 5_000;
/** A tick at least this much later than due means the machine slept (the scheduler's own threshold). */
export const WAKE_GAP_MS = 20_000;
/** A missed slot older than this when it could run is skipped, not caught up (Q1). */
export const CATCH_UP_WITHIN_MS = 6 * 60 * 60 * 1000;
/** A due run waits this long for the chat adapter (after a wake or a start), then goes on without it. */
export const ADAPTER_WAIT_MS = 2 * 60_000;
/** Job runs at once; past it a run waits, and fails `busy` after `BUSY_WAIT_MS`. */
export const MAX_RUNS = 2;
export const BUSY_WAIT_MS = 5 * 60_000;
/** Timed jobs (active or paused) at once. */
export const MAX_TIMED_JOBS = 30;
/** A run's default and largest budget. */
export const DEFAULT_BUDGET = { minutes: 10, usd: 2 };
export const MAX_BUDGET = { minutes: 20, usd: 10 };
/** A run's state record, as canonical JSON. */
export const STATE_MAX_BYTES = 2048;
/** Failed or destination-skipped runs in a row that pause a job. */
export const PAUSE_AFTER_FAILURES = 3;
/** A condition follow-up: the interval's bounds and default, the timeout's default and largest. */
export const CHECK_EVERY = { min: 1, max: 60, default: 5 };
export const CHECK_TIMEOUT = { defaultMs: 24 * 60 * 60 * 1000, maxMs: 7 * 24 * 60 * 60 * 1000 };
/** Failed checks in a row that end a condition follow-up. */
export const CHECK_FAILURES = 3;
/** What a condition follow-up's turn shows of the tool's output. */
export const CHECK_OUTPUT_CHARS = 4096;
/** At most one owner notice per job in this window (failures, skips). */
export const NOTICE_WINDOW_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One internal tool's login, from the persona config (`logins`). */
export interface LoginConfig {
  id: string;
  label: string;
  refreshDays: number;
  how: string;
}

/** The session manager as the scheduler uses it. */
export interface SchedulerSessions {
  start(spec: StartSpec): string;
  resumeFor(sessionId: string, turn: ComposedTurn): DeliverResult | "gone";
  kill(sessionId: string, by: string, emit: Emit): unknown;
}

export type DestinationCheck = { ok: true } | { ok: false; reason: string };

export interface SchedulerOptions {
  db: Db;
  hub: EventHub;
  audit: Pick<AuditLog, "write">;
  sessions: SchedulerSessions;
  /** Records a `job` approval for the owner's tap (the approval desk). */
  requestJob?: (
    from: { sessionId: string; chatId: string; requestedBy?: string; outside: boolean },
    action: JobAction,
    reason: string,
  ) => string;
  acl: () => Acl;
  /** The owner's DM, once known. */
  ownerDmChat: () => string | undefined;
  /** Whether the chat adapter is connected now. */
  connected: () => boolean;
  /** The upgrade's start hold: timed job runs wait (neither started nor skipped) while it is on. */
  held?: () => boolean;
  /**
   * The destination check before a run starts (and before a draft): the chat is still allowlisted, the bot
   * a member, nobody from outside your organisation; `ownerSetUp` lets a `post_only` group through.
   */
  checkDestination: (chatId: string, ownerSetUp: boolean) => Promise<DestinationCheck>;
  /** A group's display name, where the adapter knows it. */
  chatName?: (chatId: string) => Promise<string | undefined>;
  /** fushid's own notice to the owner's DM: goes out while stopped. */
  notifyOwner: (text: string) => void;
  /** The group reply checks on a job card's text, as the drafting session's replies pass them. */
  groupCheck?: (text: string, sessionId: string) => { ok: true } | { ok: false; reason: string };
  /** The installed manifest tools (a condition follow-up names one). */
  manifest: () => readonly ToolSpec[];
  /**
   * The pack each manifest tool came from (`sessions.taint`'s `<pack>/<tool>` keys): what a check's `RanTool`
   * names, read with the spec from the same pack load.
   */
  packOf?: (tool: string) => string | undefined;
  /** Runs a condition follow-up's check through the manifest runner, as its session, without the model. */
  runTool?: (
    spec: ToolSpec,
    input: unknown,
    ctx: { sessionId: string; signal: AbortSignal },
  ) => Promise<ToolResult>;
  /** The persona config's logins. */
  logins: () => readonly LoginConfig[];
  /**
   * A built-in job's run (T19, `jobs.action`): fushid's own code, no session and no model. `slot` fixes
   * what the run covers, so a late run does the same work.
   */
  builtin?: (
    action: BuiltinAction,
    run: { jobId: string; slot: Date; lateMs: number; manual: boolean; destinationChatId: string },
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** This machine's time zone: drafts without one, and the owner's notices. */
  timeZone?: () => string;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  newId?: (prefix: "j" | "f" | "e") => string;
  log?: (message: string) => void;
}

/** A job run going on in this process: its session's held state record. */
interface LiveRun {
  jobId: string;
  slot: string;
  sessionId: string;
  episodeId: string;
  state?: unknown;
  /** The run was cut off (a stop, a shutdown): its replies never go out. */
  cut?: boolean;
}

export class Scheduler {
  readonly #o: SchedulerOptions;
  readonly #now: () => Date;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  #timer: unknown;
  #running = false;
  #lastTick: number | undefined;
  /** When fushid started or last woke: due runs wait for the adapter from then (ADAPTER_WAIT_MS). */
  #awakeSince = 0;
  /** Jobs whose due slot is being handled now (an async check is in flight). */
  readonly #busy = new Set<string>();
  /** When a due job first waited for a free run slot. */
  readonly #waitingSince = new Map<string, number>();
  readonly #runs = new Map<string, LiveRun>();
  readonly #noticeAt = new Map<string, number>();
  /** Condition checks in flight, by job, with their abort. */
  readonly #checks = new Map<string, AbortController>();
  /** Group names seen at draft time (cards read them synchronously). */
  readonly #names = new Map<string, string>();
  #lastLoginCheck = 0;
  #seq = 0;

  constructor(options: SchedulerOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.#clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  // ---- Lifecycle ----

  /**
   * At start: runs a crashed or stopped fushid left going are failed (`restart`) and never redone, their
   * sessions closed; then the tick starts (missed slots follow "catch up once" on the first tick).
   */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#awakeSince = this.#now().getTime();
    const left = unfinishedRuns(this.#o.db);
    if (left.length > 0) {
      this.#o.hub.transaction((emit) => {
        for (const r of left) {
          this.#finish(emit, r.jobId, r.slot, "failed", {
            error: "restart",
            ...(r.sessionId ? { sessionId: r.sessionId } : {}),
          });
          if (r.sessionId) this.#closeRunSession(emit, r.sessionId);
        }
      });
      for (const r of left) {
        const job = getJob(this.#o.db, r.jobId);
        if (job)
          this.#notice(
            job,
            `Job "${job.label}" (${this.#at(new Date(r.slot), job.timezone)}) was cut off by a restart; nothing was posted.`,
            true,
          );
      }
    }
    this.#schedule(0);
  }

  /** Clean shutdown: the tick stops first; runs still going are failed (`shutdown`); checks aborted. */
  stop(): void {
    this.#running = false;
    if (this.#timer !== undefined) this.#clearTimer(this.#timer);
    this.#timer = undefined;
    for (const c of this.#checks.values()) c.abort();
    this.#checks.clear();
    try {
      const cut = unfinishedRuns(this.#o.db);
      this.#o.hub.transaction((emit) => {
        for (const r of cut) {
          this.#finish(emit, r.jobId, r.slot, "failed", {
            error: "shutdown",
            ...(r.sessionId ? { sessionId: r.sessionId } : {}),
          });
          const live = r.sessionId ? this.#runs.get(r.sessionId) : undefined;
          if (live) live.cut = true;
        }
      });
      // The owner's line (journey c 3′): kept in the outbox, it goes out after the next start.
      for (const r of cut) {
        const job = getJob(this.#o.db, r.jobId);
        if (job)
          this.#notice(
            job,
            `Job "${job.label}" (${this.#at(new Date(r.slot), job.timezone)}) was cut off by a restart of FUSHI; nothing was posted. It isn't redone.`,
            true,
          );
      }
    } catch (err) {
      this.#log(`shutdown: ${(err as Error).message}`);
    }
  }

  /** The kill switch changed (after its commit): a start ticks at once; nothing missed is caught up. */
  killSwitchChanged(state: { stopped: boolean }): void {
    if (!state.stopped && this.#running) this.#schedule(0);
  }

  /** The upgrade's hold is off: what waited for it goes now. */
  holdReleased(): void {
    if (this.#running) this.#schedule(0);
  }

  /** The chat adapter connected: runs waiting for it go now. */
  connected(): void {
    if (this.#running) this.#schedule(0);
  }

  /**
   * The kill switch's `StopHooks.interruptJobRuns`, inside the stop's transaction: every run going is
   * failed (`stopped`) and its held replies dropped; the sessions are interrupted by the turns' own hook.
   * Condition checks in flight are aborted.
   */
  interruptRuns(_by: string, emit: Emit): number {
    let n = 0;
    for (const r of unfinishedRuns(this.#o.db)) {
      if (
        this.#finish(emit, r.jobId, r.slot, "failed", {
          error: "stopped",
          ...(r.sessionId ? { sessionId: r.sessionId } : {}),
        })
      )
        n++;
      const live = r.sessionId ? this.#runs.get(r.sessionId) : undefined;
      if (live) live.cut = true;
    }
    this.#o.hub.afterCommit(() => {
      for (const c of this.#checks.values()) c.abort();
    });
    return n;
  }

  // ---- The tick ----

  #schedule(ms: number): void {
    if (!this.#running) return;
    if (this.#timer !== undefined) this.#clearTimer(this.#timer);
    this.#timer = this.#setTimer(() => {
      this.#timer = undefined;
      void this.tick().finally(() => this.#schedule(TICK_MS));
    }, ms);
  }

  /** One tick: a wake when it came much later than due, login reminders, then everything due. */
  async tick(): Promise<void> {
    const now = this.#now();
    const t = now.getTime();
    if (this.#lastTick !== undefined && t - this.#lastTick >= TICK_MS + WAKE_GAP_MS) {
      const asleepMs = t - this.#lastTick - TICK_MS;
      this.#awakeSince = t;
      this.#o.audit.write({
        actor: "fushid",
        kind: "scheduler.wake",
        decision: "woke",
        refs: { asleepMs },
        at: now,
      });
    }
    this.#lastTick = t;
    if (t - this.#lastLoginCheck >= 60_000) {
      this.#lastLoginCheck = t;
      this.#loginReminders(now);
    }
    const due = dueJobs(this.#o.db, now);
    await Promise.all(due.map((j) => this.#due(j, now)));
  }

  async #due(job: JobRow, now: Date): Promise<void> {
    if (this.#busy.has(job.jobId)) return;
    this.#busy.add(job.jobId);
    try {
      if (job.kind === "timed") await this.#dueTimed(job, now);
      else if (job.condition) await this.#dueCondition(job, now);
      else this.#dueAt(job, now);
    } catch (err) {
      this.#log(`${job.jobId}: ${(err as Error).message}`);
    } finally {
      this.#busy.delete(job.jobId);
    }
  }

  // ---- Timed jobs ----

  async #dueTimed(job: JobRow, now: Date): Promise<void> {
    const db = this.#o.db;
    const first = new Date(job.nextRunAt as string);
    const slots = [first, ...slotsBetween(job.schedule, job.timezone, first, now)];
    const latest = slots.at(-1) as Date;
    const ends = job.endsAt ? Date.parse(job.endsAt) : undefined;
    const next = this.#nextAfter(job, now);
    // While stopped: every slot that came due is skipped and never caught up.
    if (isStopped(db)) {
      this.#o.hub.transaction((emit) => {
        for (const s of slots) this.#skip(emit, job, s, "stopped");
        this.#advance(emit, job, next, ends);
      });
      return;
    }
    const lateMs = Math.max(0, now.getTime() - latest.getTime());
    const older = slots.slice(0, -1);
    // A built-in job's slot fixes what it covers (T19: last week's numbers), so its newest missed slot runs
    // once however late.
    if (lateMs > CATCH_UP_WITHIN_MS && !job.action) {
      this.#o.hub.transaction((emit) => {
        for (const s of slots) this.#skip(emit, job, s, "missed");
        this.#advance(emit, job, next, ends);
      });
      const ago = Math.round(lateMs / 3_600_000);
      this.#notice(
        job,
        `Job "${job.label}" missed ${this.#at(latest, job.timezone)} while this machine was asleep or FUSHI was down (${ago} h ago), so it didn't run.${next ? ` Next: ${this.#at(next, job.timezone)}.` : ""}`,
      );
      return;
    }
    if (ends !== undefined && latest.getTime() > ends) {
      this.#o.hub.transaction((emit) => this.#advance(emit, job, undefined, ends));
      return;
    }
    // The upgrade's start hold (walkthrough §2.6, G8): the slot is neither started nor skipped; it stays due,
    // and after the restart the newest missed slot runs under the catch-up rule.
    if (this.#o.held?.()) return;
    // After a start or a wake the chat adapter needs a moment: wait for it, at most ADAPTER_WAIT_MS.
    if (
      !this.#o.connected() &&
      now.getTime() - Math.max(this.#awakeSince, latest.getTime()) < ADAPTER_WAIT_MS
    )
      return;
    // At most MAX_RUNS at once; a run that can't start within BUSY_WAIT_MS fails `busy`.
    if (unfinishedRuns(db, job.jobId).length === 0 && unfinishedRuns(db).length >= MAX_RUNS) {
      const since = this.#waitingSince.get(job.jobId) ?? now.getTime();
      this.#waitingSince.set(job.jobId, since);
      if (now.getTime() - since < BUSY_WAIT_MS) return;
      this.#waitingSince.delete(job.jobId);
      this.#o.hub.transaction((emit) => {
        for (const s of older) this.#skip(emit, job, s, "missed");
        if (insertRun(db, { jobId: job.jobId, slot: latest.toISOString(), at: now }))
          this.#finish(emit, job.jobId, latest.toISOString(), "failed", { error: "busy" });
        this.#advance(emit, job, next, ends);
        this.#failed(emit, job);
      });
      return;
    }
    this.#waitingSince.delete(job.jobId);
    await this.#runSlot(job, latest, { lateMs, older, next, ends, manual: false });
  }

  /** Checks the destination, then starts the run in one transaction with the stop flag and the slot's row. */
  async #runSlot(
    job: JobRow,
    slot: Date,
    o: { lateMs: number; older: Date[]; next: Date | undefined; ends: number | undefined; manual: boolean },
  ): Promise<
    | { ok: true; sessionId?: string }
    | { ok: false; reason: "stopped" | "overlap" | "destination"; detail?: string }
  > {
    const db = this.#o.db;
    const slotIso = slot.toISOString();
    const dest = await this.#o
      .checkDestination(job.destinationChatId, job.ownerSetUp)
      .catch((err: unknown): DestinationCheck => ({ ok: false, reason: (err as Error).message }));
    const now = this.#now();
    const started = this.#o.hub.transaction((emit) => {
      const current = getJob(db, job.jobId);
      if (current?.status !== "active" && !o.manual) return { ok: false as const, reason: "gone" as const };
      if (!o.manual && current?.nextRunAt !== job.nextRunAt)
        return { ok: false as const, reason: "gone" as const };
      for (const s of o.older) this.#skip(emit, job, s, "missed");
      if (isStopped(db)) {
        if (!o.manual) {
          this.#skip(emit, job, slot, "stopped");
          this.#advance(emit, job, o.next, o.ends);
        }
        return { ok: false as const, reason: "stopped" as const };
      }
      if (unfinishedRuns(db, job.jobId).length > 0) {
        if (!o.manual) {
          this.#skip(emit, job, slot, "overlap");
          this.#advance(emit, job, o.next, o.ends);
        }
        return { ok: false as const, reason: "overlap" as const };
      }
      if (!dest.ok) {
        if (!o.manual) {
          this.#skip(emit, job, slot, "destination", dest.reason);
          this.#advance(emit, job, o.next, o.ends);
          this.#failed(emit, job);
        }
        return { ok: false as const, reason: "destination" as const, detail: dest.reason };
      }
      if (
        !insertRun(db, {
          jobId: job.jobId,
          slot: slotIso,
          at: now,
          ...(o.lateMs > 60_000 ? { lateMs: o.lateMs } : {}),
          manual: o.manual,
        })
      )
        return { ok: false as const, reason: "gone" as const };
      if (job.action) {
        if (!o.manual) this.#advance(emit, job, o.next, o.ends);
        this.#o.audit.write({
          actor: o.manual ? "owner" : "fushid",
          kind: "job.run",
          decision: "started",
          refs: { jobId: job.jobId, slot: slotIso, lateMs: o.lateMs, manual: o.manual, action: job.action },
          at: now,
        });
        return { ok: true as const, episodeId: undefined };
      }
      const episodeId = this.#id("e");
      createEpisode(db, {
        episodeId,
        chatId: job.destinationChatId,
        label: `${job.label} ${this.#day(slot, job.timezone)}`,
        origin: "job",
        kind: "work",
        at: now,
      });
      if (!o.manual) this.#advance(emit, job, o.next, o.ends);
      this.#o.audit.write({
        actor: o.manual ? "owner" : "fushid",
        kind: "job.run",
        decision: "started",
        refs: { jobId: job.jobId, slot: slotIso, lateMs: o.lateMs, manual: o.manual },
        at: now,
      });
      return { ok: true as const, episodeId };
    });
    if (!started.ok) {
      if (started.reason === "destination" && !o.manual)
        this.#notice(
          job,
          `Job "${job.label}" skipped ${this.#at(slot, job.timezone)}: ${this.#plain(started.detail ?? "")}${this.#pausedNote(job)}`,
        );
      if (started.reason === "gone") return { ok: false, reason: "overlap" };
      return started.reason === "destination"
        ? { ok: false, reason: "destination", detail: started.detail ?? "" }
        : { ok: false, reason: started.reason };
    }
    if (job.action || started.episodeId === undefined) return this.#runBuiltin(job, slot, o);
    const spec: JobRunSpec = {
      jobId: job.jobId,
      slot: slotIso,
      minutes: Math.min(job.budget.minutes ?? DEFAULT_BUDGET.minutes, MAX_BUDGET.minutes),
      usd: Math.min(job.budget.usd ?? DEFAULT_BUDGET.usd, MAX_BUDGET.usd),
    };
    const dm = this.#isDm(job.destinationChatId);
    let sessionId: string;
    try {
      sessionId = this.#o.sessions.start({
        episodeId: started.episodeId,
        chatId: job.destinationChatId,
        profile: dm ? "owner" : "group",
        first: [this.#jobTurn(job, slot, now, o.lateMs)],
        label: `${job.label} ${this.#day(slot, job.timezone)}`.slice(0, 60),
        job: spec,
      });
    } catch (err) {
      this.#o.hub.transaction((emit) => {
        this.#finish(emit, job.jobId, slotIso, "failed", { error: (err as Error).message });
        this.#failed(emit, job);
      });
      return { ok: false, reason: "destination", detail: (err as Error).message };
    }
    setRunSession(db, job.jobId, slotIso, sessionId);
    this.#runs.set(sessionId, { jobId: job.jobId, slot: slotIso, sessionId, episodeId: started.episodeId });
    return { ok: true, sessionId };
  }

  /** A built-in job's run (T19): fushid's code does the work and posts; the run's row records how it went. */
  async #runBuiltin(
    job: JobRow,
    slot: Date,
    o: { lateMs: number; manual: boolean },
  ): Promise<{ ok: true } | { ok: false; reason: "destination"; detail: string }> {
    const slotIso = slot.toISOString();
    const started = Date.now();
    const run = this.#o.builtin;
    let r: { ok: true } | { ok: false; error: string };
    try {
      r =
        run && job.action
          ? await run(job.action, {
              jobId: job.jobId,
              slot,
              lateMs: o.lateMs,
              manual: o.manual,
              destinationChatId: job.destinationChatId,
            })
          : { ok: false, error: "this fushid can't run built-in jobs" };
    } catch (err) {
      r = { ok: false, error: (err as Error).message };
    }
    const cost = { ms: Date.now() - started };
    this.#o.hub.transaction((emit) => {
      const done = this.#finish(emit, job.jobId, slotIso, r.ok ? "posted" : "failed", {
        cost,
        ...(r.ok ? {} : { error: r.error }),
      });
      if (!done) return;
      if (r.ok) {
        const current = getJob(this.#o.db, job.jobId);
        if (current && current.failures > 0) {
          const after = updateJob(this.#o.db, job.jobId, { failures: 0 }, this.#now());
          emit("job.updated", { job: this.#summary(after) });
        }
      } else this.#failed(emit, job);
    });
    if (!r.ok) {
      this.#notice(
        job,
        `Job "${job.label}" (${this.#at(slot, job.timezone)}) failed: ${r.error.slice(0, 200)}.${this.#pausedNote(job)}`,
      );
      return { ok: false, reason: "destination", detail: r.error };
    }
    return { ok: true };
  }

  /** The run's first turn: who and where, the owner's brief, the last run's state as data. */
  #jobTurn(job: JobRow, slot: Date, now: Date, lateMs: number): ComposedTurn {
    const dm = this.#isDm(job.destinationChatId);
    const chat = this.#acl().chats.find((c) => c.id === job.destinationChatId);
    const name = this.#names.get(job.destinationChatId);
    const last = lastRun(this.#o.db, job.jobId, { ran: true });
    const late =
      lateMs > 60_000 ? `, late by ${minutes(lateMs)}: this machine was asleep or FUSHI was down` : "";
    const lines = [
      `[scheduled run] Job ${job.jobId} "${job.label}", the run for ${slotLabel(slot, job.timezone)} (${job.timezone}), started ${this.#at(now, job.timezone)}${late}.`,
      dm
        ? "Where it posts: the owner's DM; you have the owner profile."
        : `Where it posts: ${name ? `"${name}"` : job.destinationChatId}, ${chat?.kind === "oncall" ? "an oncall" : "a team"} group${chat?.mode === "post_only" ? " (post_only: FUSHI posts there only because the owner set this job up)" : ""}; you have the group profile.`,
      `Your replies are held until the run ends. ${job.posts === "always" ? "This job posts every run." : "This job posts only when this run's state differs from the last run's."}`,
      `Brief (from the owner): ${job.task}`,
    ];
    if (last?.outcome) {
      lines.push(
        `Last run: ${this.#at(new Date(last.slot), job.timezone)}, ${last.outcome}. Its state (data):`,
      );
      lines.push(dataBlock("the last run's state record", canonicalJson(job.state ?? {}), false));
    } else lines.push("No earlier run.");
    lines.push(
      "Call job_result with this run's state, then reply with the post. You can't ask the owner for approvals here.",
    );
    return {
      dedupId: `job:${job.jobId}:${slot.toISOString()}`,
      chatId: job.destinationChatId,
      chatKind: dm ? "dm" : "group",
      ...(name ? { chatName: name } : {}),
      ...(dm ? {} : { groupKind: chat?.kind ?? "team" }),
      sender: "fushid",
      senderIsOwner: false,
      text: lines.join("\n"),
      receivedAt: now.toISOString(),
      scheduled: {
        kind: "job",
        jobId: job.jobId,
        ownerSetUp: job.ownerSetUp,
        // Safeguards §2.6: a job seeded by marked text runs marked.
        ...(job.outsideSource !== undefined ? { outside: job.outsideSource } : {}),
      },
    };
  }

  /**
   * Every turn's end (the session manager's hook): a job run's turn ended, so the run did. Held replies go
   * out when it ended well and its state changed (or the job posts every run); the run's row records how
   * it ended; its session and episode close (a quote-reply to its post reopens the episode).
   */
  async turnEnded(e: TurnEnded): Promise<void> {
    const live = this.#runs.get(e.sessionId);
    const row =
      live ?? (getSession(this.#o.db, e.sessionId)?.jobId ? this.#runFromRegistry(e.sessionId) : undefined);
    if (!row) return;
    this.#runs.delete(e.sessionId);
    const job = getJob(this.#o.db, row.jobId);
    if (!job) return;
    const cost = { ms: e.ms, ...(e.costUsd !== undefined ? { usd: e.costUsd } : {}) };
    const finishWith = (outcome: RunOutcome, extra: { error?: string; posted?: string } = {}) =>
      this.#o.hub.transaction((emit) => {
        const done = this.#finish(emit, row.jobId, row.slot, outcome, {
          sessionId: e.sessionId,
          cost,
          ...(extra.error !== undefined ? { error: extra.error } : {}),
        });
        if (done) {
          const patch: Parameters<typeof updateJob>[2] = {};
          if (outcome === "failed") this.#failed(emit, job);
          else {
            patch.failures = 0;
            if (row.state !== undefined) {
              patch.state = row.state;
              // Safeguards §2.6: a marked run's state record seeds the next run, so the job is marked.
              const s = getSession(this.#o.db, e.sessionId);
              if (job.outsideSource === undefined && s?.outsideContent)
                patch.outsideSource = `job state a run wrote after reading ${s.outsideSources[0] ?? "outside content"}`;
            }
            if (extra.posted !== undefined) patch.lastPostedHash = extra.posted;
            const after = updateJob(this.#o.db, job.jobId, patch, this.#now());
            emit("job.updated", { job: this.#summary(after) });
          }
        }
        this.#closeRunSession(emit, e.sessionId);
        closeEpisodeRow(this.#o.db, row.episodeId, "fushid:scheduler", this.#now());
        return done;
      });
    if (live?.cut || e.outcome !== "ok") {
      const error = this.#runError(e);
      const done = finishWith("failed", { error });
      if (done && error !== "stopped" && error !== "shutdown" && error !== "stopped by owner")
        this.#notice(
          job,
          error === "budget"
            ? `Job "${job.label}" (${this.#at(new Date(row.slot), job.timezone)}) stopped at its ${job.budget.minutes ?? DEFAULT_BUDGET.minutes}-minute budget; nothing was posted.`
            : `Job "${job.label}" (${this.#at(new Date(row.slot), job.timezone)}) failed: ${error.slice(0, 200)}. Nothing was posted. \`fushi sessions show ${e.sessionId}\``,
        );
      return;
    }
    if (e.out.heldBlocked) {
      const done = finishWith("failed", { error: "reply_blocked" });
      if (done)
        this.#notice(
          job,
          `Job "${job.label}" (${this.#at(new Date(row.slot), job.timezone)}) wasn't posted: its reply failed the group checks. \`fushi sessions show ${e.sessionId}\``,
        );
      return;
    }
    const held = [...e.out.held];
    const text = held.map(heldText).join("\n");
    const hash = text === "" ? undefined : createHash("sha256").update(text).digest("hex");
    const changed =
      row.state !== undefined
        ? canonicalJson(row.state) !== canonicalJson(job.state ?? {})
        : hash !== job.lastPostedHash;
    if (row.state === undefined)
      this.#o.audit.write({
        actor: e.sessionId,
        kind: "job.no_state",
        decision: "compared_text",
        refs: { jobId: job.jobId, slot: row.slot },
      });
    if (held.length === 0 || (job.posts === "changed" && !changed)) {
      finishWith("silent");
      return;
    }
    // Stopped since the turn ended (or the run was cut meanwhile): nothing goes out.
    if (isStopped(this.#o.db) || this.#runCut(row)) {
      finishWith("failed", { error: "stopped" });
      return;
    }
    const posted: string[] = [];
    let refused: string | undefined;
    for (const m of held) {
      const r = await e.out.release(m);
      if (r.ok) posted.push(r.messageId);
      else {
        refused = r.reason;
        break;
      }
    }
    if (posted.length === 0) {
      const done = finishWith("failed", { error: `not posted: ${refused ?? "refused"}` });
      if (done)
        this.#notice(
          job,
          `Job "${job.label}" (${this.#at(new Date(row.slot), job.timezone)}) wasn't posted: ${this.#plain(refused ?? "")}.`,
        );
      return;
    }
    this.#o.audit.write({
      actor: e.sessionId,
      kind: "job.run",
      decision: "posted",
      refs: { jobId: job.jobId, slot: row.slot, posted },
    });
    finishWith("posted", hash ? { posted: hash } : {});
  }

  #runCut(row: { jobId: string; slot: string }): boolean {
    const db = this.#o.db;
    const r = db
      .prepare("SELECT finished_at FROM job_runs WHERE job_id = ? AND slot = ?")
      .get(row.jobId, row.slot) as { finished_at: string | null } | undefined;
    return r?.finished_at !== null && r?.finished_at !== undefined;
  }

  #runFromRegistry(sessionId: string): LiveRun | undefined {
    const r = runOfSession(this.#o.db, sessionId);
    const s = getSession(this.#o.db, sessionId);
    return r && s
      ? { jobId: r.jobId, slot: r.slot, sessionId, episodeId: s.episodeId, cut: r.finishedAt !== undefined }
      : undefined;
  }

  #runError(e: TurnEnded): string {
    const why = e.error ?? "";
    if (/^FUSHI was stopped/.test(why)) return "stopped";
    if (why === "stopped by owner") return "stopped by owner";
    if (why === "fushid shut down") return "shutdown";
    if (/time limit|max_budget|budget/i.test(why)) return "budget";
    return why || "failed";
  }

  #closeRunSession(emit: Emit, sessionId: string): void {
    const s = getSession(this.#o.db, sessionId);
    if (!s || s.status === "closed") return;
    try {
      this.#o.sessions.kill(sessionId, "fushid:scheduler", emit);
    } catch (err) {
      this.#log(`run session ${sessionId} not closed: ${(err as Error).message}`);
    }
  }

  /** `job_result`: a job run's state record, kept until the run ends. */
  jobResult(ctx: ScheduleContext, args: { state: unknown }): ScheduleToolResult {
    const run = ctx.job ? this.#runs.get(ctx.sessionId) : undefined;
    if (!ctx.job || !run) return { ok: false, reason: "only a job run records a state" };
    if (typeof args.state !== "object" || args.state === null || Array.isArray(args.state))
      return { ok: false, reason: "state: an object" };
    const json = canonicalJson(args.state);
    if (Buffer.byteLength(json) > STATE_MAX_BYTES)
      return {
        ok: false,
        reason: `state: at most ${STATE_MAX_BYTES} bytes as JSON; keep counts, IDs and statuses`,
      };
    run.state = JSON.parse(json) as unknown;
    const job = getJob(this.#o.db, ctx.job.jobId);
    const changed = canonicalJson(job?.state ?? {}) !== json;
    return {
      ok: true,
      text: `recorded. It ${changed ? "differs from" : "is the same as"} the last run's state${
        job?.posts === "changed" && !changed ? ": this run stays silent, whatever you reply" : ""
      }.`,
    };
  }

  // ---- Follow-ups ----

  /** `follow_up`: at a time, or when a manifest tool's result holds; this same session resumes. */
  async followUp(ctx: ScheduleContext, raw: unknown): Promise<ScheduleToolResult> {
    if (ctx.job) return { ok: false, reason: "job runs don't set follow-ups" };
    if (!offers(ctx.profile, "follow_up")) return { ok: false, reason: "not in this session" };
    const a = (raw ?? {}) as { note?: unknown; at?: unknown; condition?: unknown };
    const note = typeof a.note === "string" ? a.note.trim() : "";
    if (note === "" || note.length > 500) return { ok: false, reason: "note: 1 to 500 characters" };
    if ((a.at === undefined) === (a.condition === undefined))
      return { ok: false, reason: "give either `at` (a time) or `condition`, not both" };
    const now = this.#now();
    const tz = this.#tz();
    if (a.at !== undefined) {
      const at = typeof a.at === "string" ? parseTime(a.at) : undefined;
      if (!at)
        return {
          ok: false,
          reason:
            "at: an RFC 3339 time with its offset (`2026-11-13T17:00:00Z`, or with a local offset such as `-05:00`)",
        };
      if (at.getTime() <= now.getTime()) return { ok: false, reason: "at: that time has passed" };
      const id = this.#create(ctx, { note, at, tz, now });
      return {
        ok: true,
        text: `Set for ${slotLabel(at, tz, now)} (${id}). Tell them when you'll come back.`,
      };
    }
    const c = (a.condition ?? {}) as {
      tool?: unknown;
      input?: unknown;
      check?: unknown;
      everyMinutes?: unknown;
      until?: unknown;
    };
    const spec = typeof c.tool === "string" ? this.#o.manifest().find((t) => t.name === c.tool) : undefined;
    if (!spec?.profiles.includes(profileDef(ctx.profile).keys.manifest))
      return { ok: false, reason: `condition.tool: not a tool this session has (${String(c.tool)})` };
    if (spec.risky)
      return { ok: false, reason: `condition.tool: ${spec.name} is risky; a check must only read` };
    const input = c.input ?? {};
    if (typeof input !== "object" || input === null || Array.isArray(input))
      return { ok: false, reason: "condition.input: the tool's arguments as an object" };
    if (JSON.stringify(input).length > 8000)
      return { ok: false, reason: "condition.input: at most 8000 characters" };
    const check = parseCheck(c.check);
    if (!check.ok) return { ok: false, reason: `condition.${check.reason}` };
    const every = c.everyMinutes === undefined ? CHECK_EVERY.default : Number(c.everyMinutes);
    if (!Number.isFinite(every) || every < CHECK_EVERY.min || every > CHECK_EVERY.max)
      return { ok: false, reason: `condition.everyMinutes: ${CHECK_EVERY.min} to ${CHECK_EVERY.max}` };
    const until =
      c.until === undefined
        ? new Date(now.getTime() + CHECK_TIMEOUT.defaultMs)
        : typeof c.until === "string"
          ? parseTime(c.until)
          : undefined;
    if (!until) return { ok: false, reason: "condition.until: an RFC 3339 time with its offset" };
    if (until.getTime() <= now.getTime())
      return { ok: false, reason: "condition.until: that time has passed" };
    if (until.getTime() - now.getTime() > CHECK_TIMEOUT.maxMs)
      return { ok: false, reason: "condition.until: at most 7 days ahead (a check must end)" };
    const condition: JobCondition = {
      tool: spec.name,
      input: input as Record<string, unknown>,
      check: check.check,
      everyMinutes: every,
    };
    // One check now: a condition that already holds needs no follow-up. Whatever it answers (the output, its
    // failure's stderr, or only whether it held) comes from the tool: the session is marked as for calling
    // it (safeguards §4, §5; `read`), never through `follow_up`'s own result. `read` is the spec that runs,
    // taken now from the same pack load, before the check awaits (a reload can't swap it).
    const read = ranTool(spec, this.#o.packOf?.(spec.name));
    const first = await this.#check(spec, condition, ctx.sessionId, new AbortController().signal);
    if (!first.ok) return { ok: false, reason: `the check failed just now: ${first.reason}`, read };
    if (first.matched)
      return {
        ok: true,
        text: `It already holds (${describeCheck(check.check)}): no follow-up was set. Output (data):\n${dataBlock(`${spec.name} output`, first.text.slice(0, CHECK_OUTPUT_CHARS), false)}`,
        read,
      };
    const id = this.#create(ctx, { note, at: until, tz, now, condition, first: first.text });
    return {
      ok: true,
      text: `Watching: ${spec.name} ${describeCheck(check.check)}, every ${every} min until ${slotLabel(until, tz, now)} (${id}). Tell them you'll post here when it holds.`,
      read,
    };
  }

  #create(
    ctx: ScheduleContext,
    f: { note: string; at: Date; tz: string; now: Date; condition?: JobCondition; first?: string },
  ): string {
    const id = this.#id("f");
    this.#o.hub.transaction((emit) => {
      const row = insertJob(this.#o.db, {
        jobId: id,
        kind: "followup",
        label: f.note.slice(0, 60),
        schedule: f.at.toISOString(),
        timezone: f.tz,
        task: f.note,
        destinationChatId: ctx.chatId,
        sessionId: ctx.sessionId,
        ...(f.condition ? { condition: f.condition } : {}),
        ownerSetUp: ctx.ownerInstruction,
        ...(ctx.messageId ? { originMessageId: ctx.messageId } : {}),
        createdBy: ctx.sender ?? "fushid",
        nextRunAt: (f.condition
          ? new Date(f.now.getTime() + f.condition.everyMinutes * 60_000)
          : f.at
        ).toISOString(),
        at: f.now,
      });
      if (f.first !== undefined) updateJob(this.#o.db, id, { state: { last: f.first.slice(0, 500) } }, f.now);
      emit("job.updated", { job: this.#summary(getJob(this.#o.db, id) ?? row) });
      this.#o.audit.write({
        actor: ctx.sessionId,
        kind: "followup.created",
        decision: f.condition ? "condition" : "at",
        refs: {
          jobId: id,
          sessionId: ctx.sessionId,
          chatId: ctx.chatId,
          at: f.at.toISOString(),
          ...(f.condition ? { tool: f.condition.tool } : {}),
        },
        at: f.now,
      });
    });
    return id;
  }

  /** `follow_up_cancel`: one of this session's follow-ups. */
  followUpCancel(ctx: ScheduleContext, args: { id: string }): ScheduleToolResult {
    const job = getJob(this.#o.db, args.id);
    if (job?.kind !== "followup" || job.sessionId !== ctx.sessionId)
      return { ok: false, reason: `no follow-up ${args.id} in this session` };
    if (job.status !== "active")
      return { ok: false, reason: `${args.id} already ended (${job.ended ?? job.status})` };
    this.#o.hub.transaction((emit) => this.#endFollowUp(emit, job, "cancelled", ctx.sessionId));
    return { ok: true, text: `Cancelled ${args.id}: ${job.label}.` };
  }

  /** A session stop, kill or close (inside its transaction): its follow-ups end, never to fire. */
  cancelForSession(sessionId: string, reason: "stopped" | "killed", emit: Emit): number {
    const rows = listJobs(this.#o.db, { kind: "followup", sessionId }, undefined, 1000).filter(
      (j) => j.status === "active",
    );
    for (const j of rows) {
      this.#endFollowUp(emit, j, "cancelled", `session ${reason}`);
      this.#checks.get(j.jobId)?.abort();
    }
    return rows.length;
  }

  #endFollowUp(
    emit: Emit,
    job: JobRow,
    ended: "fired" | "timed_out" | "failed" | "cancelled" | "stopped",
    by: string,
  ): void {
    const after = updateJob(this.#o.db, job.jobId, { status: "done", ended, nextRunAt: null }, this.#now());
    emit("job.updated", { job: this.#summary(after) });
    this.#o.audit.write({
      actor: by,
      kind: "followup.ended",
      decision: ended,
      refs: { jobId: job.jobId, sessionId: job.sessionId },
    });
  }

  /** A follow-up at a time came due: its session resumes (late ones say how late). */
  #dueAt(job: JobRow, now: Date): void {
    const due = new Date(job.schedule);
    if (isStopped(this.#o.db)) {
      this.#stoppedFollowUp(job, due);
      return;
    }
    const lateMs = Math.max(0, now.getTime() - due.getTime());
    const late =
      lateMs > 60_000 ? ` (late by ${minutes(lateMs)}: this machine was asleep or FUSHI was down)` : "";
    const lines = [
      `[follow-up] You set this at ${this.#at(new Date(job.createdAt), job.timezone)} for ${this.#at(due, job.timezone)}; it is ${this.#at(now, job.timezone)}${late}.`,
      `Note: ${job.task}`,
      "Do what the note says now and answer in this chat.",
    ];
    this.#fire(job, now, lines.join("\n"), "fired", due);
  }

  /** A follow-up came due while FUSHI is stopped: skipped for good, and the owner told now (Q4). */
  #stoppedFollowUp(job: JobRow, due: Date): void {
    this.#o.hub.transaction((emit) => {
      insertSkippedRun(this.#o.db, {
        jobId: job.jobId,
        slot: due.toISOString(),
        at: this.#now(),
        reason: "stopped",
      });
      emit("job.ran", {
        jobId: job.jobId,
        slot: due.toISOString(),
        at: this.#now().toISOString(),
        outcome: "skipped",
        reason: "stopped",
        ...(job.sessionId ? { sessionId: job.sessionId } : {}),
      });
      this.#endFollowUp(emit, job, "stopped", "fushid");
    });
    const session = job.sessionId ? getSession(this.#o.db, job.sessionId) : undefined;
    this.#o.notifyOwner(
      `While FUSHI is stopped, a follow-up came due and was skipped: ${job.label} (${session?.label ? `${session.label}, ` : ""}set ${this.#at(new Date(job.createdAt), job.timezone)}).`,
    );
  }

  /** A condition follow-up's turn: one check through the runner, compared in code; no model while it waits. */
  async #dueCondition(job: JobRow, now: Date): Promise<void> {
    const c = job.condition as JobCondition;
    const until = new Date(job.schedule);
    if (isStopped(this.#o.db)) {
      if (now.getTime() >= until.getTime()) this.#stoppedFollowUp(job, until);
      else
        this.#o.hub.transaction(() =>
          updateJob(
            this.#o.db,
            job.jobId,
            { nextRunAt: new Date(now.getTime() + c.everyMinutes * 60_000).toISOString() },
            now,
          ),
        );
      return;
    }
    const spec = this.#o.manifest().find((t) => t.name === c.tool);
    // The spec that runs, as its output's turn is judged (safeguards §4), taken before the check awaits.
    const ran = spec ? ranTool(spec, this.#o.packOf?.(spec.name)) : undefined;
    const abort = new AbortController();
    this.#checks.set(job.jobId, abort);
    const r = spec
      ? await this.#check(spec, c, job.sessionId as string, abort.signal)
      : ({ ok: false, reason: `${c.tool} is no longer installed` } as const);
    this.#checks.delete(job.jobId);
    const at = this.#now();
    const current = getJob(this.#o.db, job.jobId);
    if (current?.status !== "active" || isStopped(this.#o.db) || abort.signal.aborted) return;
    const words = `${c.tool} ${describeCheck(c.check)}`;
    this.#o.audit.write({
      actor: "fushid",
      kind: "followup.check",
      decision: r.ok ? (r.matched ? "matched" : "not_matched") : "failed",
      refs: { jobId: job.jobId, sessionId: job.sessionId },
      ...(r.ok ? {} : { reason: r.reason.slice(0, 300) }),
      at,
    });
    if (r.ok && r.matched) {
      this.#fire(
        current,
        at,
        [
          `[follow-up] The condition you were watching holds (checked ${this.#at(at, current.timezone)}): ${words}.`,
          `Note: ${current.task}`,
          dataBlock(`${c.tool} output`, r.text.slice(0, CHECK_OUTPUT_CHARS), false),
          "Tell them now, in this chat.",
        ].join("\n"),
        "fired",
        at,
        ran,
      );
      return;
    }
    if (!r.ok) {
      const failures = current.failures + 1;
      if (failures >= CHECK_FAILURES) {
        this.#fire(
          current,
          at,
          [
            `[follow-up] The check failed ${failures} times in a row, so it stopped: ${r.reason.slice(0, 300)}.`,
            `It was watching: ${words}. Note: ${current.task}`,
            "Tell them you couldn't check it.",
          ].join("\n"),
          "failed",
          at,
          // The reason holds the start of the tool's stderr: marked like its output.
          ran,
        );
        return;
      }
      this.#o.hub.transaction(() =>
        updateJob(
          this.#o.db,
          job.jobId,
          { failures, nextRunAt: new Date(at.getTime() + c.everyMinutes * 60_000).toISOString() },
          at,
        ),
      );
      return;
    }
    if (at.getTime() >= until.getTime()) {
      this.#fire(
        current,
        at,
        [
          `[follow-up] The condition didn't hold by ${this.#at(until, current.timezone)}: ${words}.`,
          `Note: ${current.task}`,
          dataBlock(`${c.tool} last output`, r.text.slice(0, CHECK_OUTPUT_CHARS), false),
          "Tell them it didn't happen in time.",
        ].join("\n"),
        "timed_out",
        at,
        ran,
      );
      return;
    }
    this.#o.hub.transaction(() =>
      updateJob(
        this.#o.db,
        job.jobId,
        {
          failures: 0,
          state: { last: r.text.slice(0, 500), at: at.toISOString() },
          nextRunAt: new Date(at.getTime() + c.everyMinutes * 60_000).toISOString(),
        },
        at,
      ),
    );
  }

  async #check(
    spec: ToolSpec,
    c: JobCondition,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ ok: true; matched: boolean; text: string } | { ok: false; reason: string }> {
    if (!this.#o.runTool) return { ok: false, reason: "the manifest runner isn't available" };
    try {
      const r = await this.#o.runTool(spec, c.input, { sessionId, signal });
      if (r.outcome !== "ok") return { ok: false, reason: r.reason ?? r.outcome };
      return { ok: true, matched: holds(r.text, c.check), text: r.text };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  /** The follow-up's session takes the scheduler's turn; the follow-up ends as `ended`. */
  #fire(
    job: JobRow,
    now: Date,
    text: string,
    ended: "fired" | "timed_out" | "failed",
    slot: Date,
    output?: RanTool,
  ): void {
    const sessionId = job.sessionId as string;
    const origin = job.originMessageId
      ? chatMessage(this.#o.db, job.destinationChatId, job.originMessageId)
      : undefined;
    const dm = this.#isDm(job.destinationChatId);
    const chat = this.#acl().chats.find((c) => c.id === job.destinationChatId);
    const owner = this.#acl().owner.id;
    const asker = job.createdBy === "fushid" ? undefined : job.createdBy;
    const turn: ComposedTurn = {
      dedupId: `followup:${job.jobId}`,
      chatId: job.destinationChatId,
      chatKind: dm ? "dm" : "group",
      ...(dm ? {} : { groupKind: chat?.kind ?? "team" }),
      ...(job.originMessageId ? { messageId: job.originMessageId } : {}),
      sender: asker ?? "fushid",
      senderIsOwner: asker === owner,
      text,
      ...(origin
        ? {
            quoted: {
              sender: origin.sender,
              senderIsOwner: origin.sender === owner,
              text: origin.text.slice(0, 600),
            },
          }
        : {}),
      receivedAt: now.toISOString(),
      scheduled: {
        kind: "followup",
        jobId: job.jobId,
        ownerSetUp: job.ownerSetUp,
        ...(output ? { output: { ...output } } : {}),
      },
    };
    const r = this.#o.sessions.resumeFor(sessionId, turn);
    const slotIso = slot.toISOString();
    this.#o.hub.transaction((emit) => {
      if (r === "gone") {
        this.#endFollowUp(emit, job, "cancelled", "fushid");
        return;
      }
      if (insertRun(this.#o.db, { jobId: job.jobId, slot: slotIso, at: now }))
        this.#finish(emit, job.jobId, slotIso, ended === "failed" ? "failed" : "posted", {
          sessionId,
          ...(ended === "failed" ? { error: "check failed" } : {}),
        });
      this.#endFollowUp(emit, job, ended, "fushid");
    });
  }

  // ---- Drafting jobs ----

  /**
   * `job_draft`: only on the owner's own message, in an owner session (any destination) or in a group
   * session for that group; a `job` approval for the owner's tap, its card in the chat the job posts to.
   */
  async jobDraft(ctx: ScheduleContext, raw: unknown): Promise<ScheduleToolResult> {
    if (ctx.job) return { ok: false, reason: "job runs don't draft jobs" };
    if (!ctx.ownerInstruction)
      return {
        ok: false,
        reason: "only on the owner's own message, in the DM or in the group the job posts to",
      };
    if (!this.#o.requestJob) return { ok: false, reason: "the scheduler can't take jobs now" };
    const a = (raw ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string).trim() : undefined);
    const now = this.#now();
    let base: JobRow | undefined;
    const jobId = str("jobId");
    if (jobId) {
      base = getJob(this.#o.db, jobId);
      if (base?.kind !== "timed" || base.status === "deleted" || base.status === "done")
        return { ok: false, reason: `jobId: no timed job ${jobId}` };
    } else if (countActiveTimed(this.#o.db) >= MAX_TIMED_JOBS)
      return { ok: false, reason: `at most ${MAX_TIMED_JOBS} timed jobs; delete one first` };
    const label = str("label") ?? base?.label;
    const schedule = str("schedule") ?? base?.schedule;
    const brief = str("brief") ?? base?.task;
    const timeZone = str("timeZone") ?? base?.timezone ?? this.#tz();
    if (!label || label.length > 60) return { ok: false, reason: "label: 1 to 60 characters" };
    if (!schedule) return { ok: false, reason: "schedule: a 5-field cron expression" };
    if (!brief || brief.length > 2000) return { ok: false, reason: "brief: 1 to 2000 characters" };
    const sc = checkSchedule(schedule, timeZone, now);
    if (!sc.ok) return { ok: false, reason: sc.reason };
    const destRaw = str("destination");
    const dest =
      destRaw !== undefined
        ? await this.#resolveDestination(destRaw, ctx)
        : base
          ? { ok: true as const, chatId: base.destinationChatId }
          : { ok: false as const, reason: "destination: `dm`, or an allowlisted group by name or id" };
    if (!dest.ok) return { ok: false, reason: dest.reason };
    // Where anyone in the chat may ask (a group), a job posts only to that chat.
    if (othersAsk(profileDef(ctx.profile)) && dest.chatId !== ctx.chatId)
      return {
        ok: false,
        reason: "in a group, a job can only post to this group; for another chat, ask in our DM",
      };
    // The Rule of Two (safeguards §2.5): a job for a group shows its card in that group and posts there, so
    // an owner session that read outside content drafts none.
    if (outflowsRefused(profileDef(ctx.profile), ctx.outside === true) && !this.#isDm(dest.chatId))
      return { ok: false, reason: outflowRefusal(ctx.outsideSource) };
    if (!this.#isDm(dest.chatId)) {
      const check = await this.#o.checkDestination(dest.chatId, true);
      if (!check.ok) return { ok: false, reason: `destination: ${this.#plain(check.reason)}` };
    }
    const posts = a.posts === "always" || a.posts === "changed" ? a.posts : (base?.posts ?? "changed");
    let endsAt: string | undefined = base?.endsAt;
    if (str("endsAt") !== undefined) {
      const e = parseTime(str("endsAt") as string);
      if (!e || e.getTime() <= now.getTime()) return { ok: false, reason: "endsAt: a future RFC 3339 time" };
      endsAt = e.toISOString();
    }
    const minutesRaw = a.budgetMinutes ?? base?.budget.minutes ?? DEFAULT_BUDGET.minutes;
    const budgetMinutes = Number(minutesRaw);
    if (!Number.isFinite(budgetMinutes) || budgetMinutes < 1 || budgetMinutes > MAX_BUDGET.minutes)
      return { ok: false, reason: `budgetMinutes: 1 to ${MAX_BUDGET.minutes}` };
    const action: JobAction = {
      kind: "job",
      ...(base ? { jobId: base.jobId } : {}),
      label,
      schedule,
      timeZone,
      ...(endsAt ? { endsAt } : {}),
      brief,
      destinationChatId: dest.chatId,
      posts,
      budget: { minutes: budgetMinutes, usd: base?.budget.usd ?? DEFAULT_BUDGET.usd },
    };
    const approvalId = this.#o.requestJob(
      {
        sessionId: ctx.sessionId,
        chatId: ctx.chatId,
        ...(ctx.sender ? { requestedBy: ctx.sender } : {}),
        outside: ctx.outside,
      },
      action,
      base ? `The owner asked to change the job "${base.label}"` : "The owner asked for a new job",
    );
    this.#o.audit.write({
      actor: ctx.sessionId,
      kind: "job.draft",
      decision: "drafted",
      refs: { approvalId, ...(base ? { jobId: base.jobId } : {}) },
    });
    const where = this.#isDm(dest.chatId) ? "our DM" : `"${this.#names.get(dest.chatId) ?? dest.chatId}"`;
    return {
      ok: true,
      text: `Drafted (${approvalId}): the owner's card is in ${where} (or the owner's DM if it can't be shown there). Tell the owner to tap Create on it; nothing runs until then.`,
    };
  }

  async #resolveDestination(
    raw: string,
    ctx: ScheduleContext,
  ): Promise<{ ok: true; chatId: string } | { ok: false; reason: string }> {
    const want = raw.trim();
    const lower = want.toLowerCase().replace(/[’']/g, "'");
    const dmWords = new Set(["dm", "our dm", "the owner's dm", "my dm", "owner dm", "the dm", "here (dm)"]);
    const ownerDm = this.#o.ownerDmChat() ?? (ctx.chatKind === "dm" ? ctx.chatId : undefined);
    if (dmWords.has(lower) || want === ownerDm || (lower === "here" && ctx.chatKind === "dm")) {
      if (!ownerDm) return { ok: false, reason: "destination: the owner's DM isn't known yet" };
      return { ok: true, chatId: ownerDm };
    }
    if (lower === "here" || lower === "this group") return { ok: true, chatId: ctx.chatId };
    const chats = this.#acl().chats;
    const byId = chats.find((c) => c.id === want);
    if (byId) {
      await this.#learnName(byId.id);
      return { ok: true, chatId: byId.id };
    }
    const named: string[] = [];
    for (const c of chats) {
      const name = await this.#learnName(c.id);
      if (!name) continue;
      const n = name.toLowerCase();
      if (n === lower) return { ok: true, chatId: c.id };
      if (n.includes(lower)) named.push(c.id);
    }
    if (named.length === 1) return { ok: true, chatId: named[0] as string };
    if (named.length > 1)
      return {
        ok: false,
        reason: `destination: ${named.length} groups match "${want}": ${named.map((id) => `"${this.#names.get(id)}"`).join(", ")}`,
      };
    return { ok: false, reason: `destination: no allowlisted group "${want}"` };
  }

  async #learnName(chatId: string): Promise<string | undefined> {
    const known = this.#names.get(chatId);
    if (known) return known;
    const name = await this.#o.chatName?.(chatId).catch(() => undefined);
    if (name) this.#names.set(chatId, name);
    return name;
  }

  // ---- The approval desk's job cards (JobDesk) ----

  /** Where a job's card goes: the group it posts to, or the owner's DM. */
  cardDestination(action: JobAction): { kind: "dm" } | { kind: "group"; chatId: string; name: string } {
    if (this.#isDm(action.destinationChatId)) return { kind: "dm" };
    return {
      kind: "group",
      chatId: action.destinationChatId,
      name: this.#names.get(action.destinationChatId) ?? action.destinationChatId,
    };
  }

  /** The job card's lines. */
  cardLines(action: JobAction): { summary: string; detail: string; reasons: string[] } {
    const now = this.#now();
    const next = nextSlots(action.schedule, action.timeZone, now, 3).map((d) =>
      slotLabel(d, action.timeZone),
    );
    const dm = this.#isDm(action.destinationChatId);
    const chat = this.#acl().chats.find((c) => c.id === action.destinationChatId);
    const name = this.#names.get(action.destinationChatId) ?? "the group";
    const lines = [
      `**${action.label}** · ${describeSchedule(action.schedule, action.timeZone)}${action.endsAt ? ` · until ${slotLabel(new Date(action.endsAt), action.timeZone)}` : ""}`,
      `**Next:** ${next.join(" · ")}`,
      dm
        ? "**Posts to** our DM"
        : `**Posts to** "${name}" (${chat?.kind ?? "team"} group: group profile, conclusions and aggregates only)`,
      action.posts === "always"
        ? "**Posts** every run, also when nothing changed"
        : "**Posts** only when the result changed",
      `**Budget** ${action.budget.minutes} min a run`,
      costLine(runsPerDay(action.schedule, action.timeZone, now), action.budget),
    ];
    if (action.jobId) {
      const before = getJob(this.#o.db, action.jobId);
      if (before) {
        const changes: string[] = [];
        if (before.schedule !== action.schedule || before.timezone !== action.timeZone)
          changes.push(
            `schedule: ${describeSchedule(before.schedule, before.timezone)} → ${describeSchedule(action.schedule, action.timeZone)}`,
          );
        if (before.destinationChatId !== action.destinationChatId) changes.push("where it posts");
        if (before.task !== action.brief) changes.push("the brief");
        if (before.posts !== action.posts) changes.push(`posts: ${before.posts} → ${action.posts}`);
        if (before.label !== action.label) changes.push(`label: ${before.label} → ${action.label}`);
        if (changes.length > 0) lines.push(`**Changes:** ${changes.join("; ")}`);
      }
    }
    const reasons: string[] = [];
    if (chat?.mode === "post_only")
      reasons.push("post_only group: FUSHI posts here only because you set this job up.");
    return { summary: lines.join("\n"), detail: action.brief, reasons };
  }

  /** The group reply checks on a job card's text. */
  cardCheck(text: string, sessionId: string): { ok: true } | { ok: false; reason: string } {
    return this.#o.groupCheck?.(text, sessionId) ?? { ok: true };
  }

  /**
   * A built-in job the owner created by a tap on fushid's own offer card (T19): runs `action` in code on
   * `schedule`, posting to `destinationChatId`. The owner's line.
   */
  createBuiltin(j: {
    action: BuiltinAction;
    label: string;
    schedule: string;
    timeZone: string;
    destinationChatId: string;
    task: string;
    by: string;
  }): string {
    const now = this.#now();
    return this.#o.hub.transaction((emit) => {
      if (countActiveTimed(this.#o.db) >= MAX_TIMED_JOBS)
        return `Not created: at most ${MAX_TIMED_JOBS} timed jobs; delete one first.`;
      const id = this.#id("j");
      const next = nextSlot(j.schedule, j.timeZone, now);
      const row = insertJob(this.#o.db, {
        jobId: id,
        kind: "timed",
        label: j.label,
        schedule: j.schedule,
        timezone: j.timeZone,
        task: j.task,
        destinationChatId: j.destinationChatId,
        posts: "always",
        ownerSetUp: true,
        createdBy: j.by,
        nextRunAt: next?.toISOString(),
        action: j.action,
        at: now,
      });
      emit("job.updated", { job: this.#summary(row) });
      this.#o.audit.write({
        actor: j.by,
        kind: "job.created",
        decision: "created",
        refs: { jobId: id, action: j.action, after: this.#auditView(row) },
        at: now,
      });
      return `✓ Created ${id}${next ? ` · next run ${slotLabel(next, j.timeZone)}` : ""}`;
    });
  }

  /** The owner's Create (the desk, after the decision): the job is created, or changed. */
  approved(a: Approval, action: JobAction, by: string): string {
    const now = this.#now();
    return this.#o.hub.transaction((emit) => {
      if (action.jobId) {
        const before = getJob(this.#o.db, action.jobId);
        if (before?.kind !== "timed" || before.status === "deleted" || before.status === "done")
          throw new Error(`job ${action.jobId} no longer exists`);
        const next = before.status === "active" ? nextSlot(action.schedule, action.timeZone, now) : undefined;
        const after = updateJob(
          this.#o.db,
          action.jobId,
          {
            label: action.label,
            schedule: action.schedule,
            timezone: action.timeZone,
            endsAt: action.endsAt ?? null,
            task: action.brief,
            destinationChatId: action.destinationChatId,
            budget: action.budget,
            posts: action.posts,
            approvalId: a.approvalId,
            ...(a.outsideContent && before.outsideSource === undefined
              ? { outsideSource: JOB_DRAFTED_OUTSIDE }
              : {}),
            ...(before.status === "active" ? { nextRunAt: next?.toISOString() ?? null } : {}),
          },
          now,
        );
        emit("job.updated", { job: this.#summary(after) });
        this.#o.audit.write({
          actor: by,
          kind: "job.changed",
          decision: "changed",
          refs: {
            jobId: after.jobId,
            approvalId: a.approvalId,
            before: this.#auditView(before),
            after: this.#auditView(after),
          },
          at: now,
        });
        return `✓ Changed ${after.jobId}${next ? ` · next run ${slotLabel(next, after.timezone)}` : ""}`;
      }
      if (countActiveTimed(this.#o.db) >= MAX_TIMED_JOBS)
        throw new Error(`at most ${MAX_TIMED_JOBS} timed jobs`);
      const id = this.#id("j");
      const next = nextSlot(action.schedule, action.timeZone, now);
      const row = insertJob(this.#o.db, {
        jobId: id,
        kind: "timed",
        label: action.label,
        schedule: action.schedule,
        timezone: action.timeZone,
        ...(action.endsAt ? { endsAt: action.endsAt } : {}),
        task: action.brief,
        destinationChatId: action.destinationChatId,
        budget: action.budget,
        posts: action.posts,
        ownerSetUp: true,
        approvalId: a.approvalId,
        createdBy: by,
        nextRunAt: next?.toISOString(),
        ...(a.outsideContent ? { outsideSource: JOB_DRAFTED_OUTSIDE } : {}),
        at: now,
      });
      emit("job.updated", { job: this.#summary(row) });
      this.#o.audit.write({
        actor: by,
        kind: "job.created",
        decision: "created",
        refs: { jobId: id, approvalId: a.approvalId, after: this.#auditView(row) },
        at: now,
      });
      return `✓ Created ${id}${next ? ` · next run ${slotLabel(next, action.timeZone)}` : ""}`;
    });
  }

  #auditView(j: JobRow): Record<string, unknown> {
    return {
      schedule: j.schedule,
      timezone: j.timezone,
      destination: j.destinationChatId,
      posts: j.posts,
      status: j.status,
      endsAt: j.endsAt,
    };
  }

  // ---- Managing jobs (JobControl and T18's JobCommands) ----

  #get(jobId: string): JobRow {
    const j = getJob(this.#o.db, jobId);
    if (!j || j.status === "deleted") throw new HandlerError(error("not_found", `no job ${jobId}`));
    return j;
  }

  pause(
    jobId: string,
    by: string,
    commit: <T>(fn: (emit: Emit) => T) => T = (fn) => this.#o.hub.transaction(fn),
  ): JobSummary {
    const j = this.#get(jobId);
    if (j.kind === "followup")
      throw new HandlerError(
        error("conflict", "follow-ups can't be paused; delete cancels one", { reason: "followup" }),
      );
    if (j.status !== "active") return this.#summary(j);
    return commit((emit) => {
      const after = updateJob(this.#o.db, jobId, { status: "paused", nextRunAt: null }, this.#now());
      emit("job.updated", { job: this.#summary(after) });
      this.#o.audit.write({ actor: by, kind: "job.paused", decision: "paused", refs: { jobId } });
      return this.#summary(after);
    });
  }

  resume(
    jobId: string,
    by: string,
    commit: <T>(fn: (emit: Emit) => T) => T = (fn) => this.#o.hub.transaction(fn),
  ): JobSummary {
    const j = this.#get(jobId);
    if (j.kind === "followup")
      throw new HandlerError(
        error("conflict", "follow-ups can't be paused or resumed", { reason: "followup" }),
      );
    if (j.status !== "paused") return this.#summary(j);
    const now = this.#now();
    const next = nextSlot(j.schedule, j.timezone, now);
    return commit((emit) => {
      const after = updateJob(
        this.#o.db,
        jobId,
        { status: "active", failures: 0, nextRunAt: next?.toISOString() ?? null },
        now,
      );
      emit("job.updated", { job: this.#summary(after) });
      this.#o.audit.write({ actor: by, kind: "job.resumed", decision: "resumed", refs: { jobId } });
      return this.#summary(after);
    });
  }

  delete(
    jobId: string,
    by: string,
    commit: <T>(fn: (emit: Emit) => T) => T = (fn) => this.#o.hub.transaction(fn),
  ): JobSummary {
    const j = this.#get(jobId);
    return commit((emit) => {
      if (j.kind === "followup") {
        if (j.status === "active") this.#endFollowUp(emit, j, "cancelled", by);
        this.#checks.get(jobId)?.abort();
        const after = getJob(this.#o.db, jobId) as JobRow;
        return this.#summary(after);
      }
      const after = updateJob(this.#o.db, jobId, { status: "deleted", nextRunAt: null }, this.#now());
      emit("job.updated", { job: this.#summary(after) });
      this.#o.audit.write({ actor: by, kind: "job.deleted", decision: "deleted", refs: { jobId } });
      return this.#summary(after);
    });
  }

  /** `jobs.run`: a manual slot now, with the same checks. */
  async runNow(jobId: string, by: string): Promise<JobSummary> {
    const j = this.#get(jobId);
    if (j.kind === "followup")
      throw new HandlerError(
        error("conflict", "a follow-up runs only when it comes due", { reason: "followup" }),
      );
    if (j.status === "done") throw new HandlerError(error("not_found", `job ${jobId} has ended`));
    if (isStopped(this.#o.db))
      throw new HandlerError(error("conflict", "FUSHI is stopped", { reason: "stopped" }));
    const now = this.#now();
    const r = await this.#runSlot(j, now, {
      lateMs: 0,
      older: [],
      next: undefined,
      ends: undefined,
      manual: true,
    });
    if (!r.ok)
      throw new HandlerError(
        error(
          "conflict",
          r.reason === "destination"
            ? `its destination can't be posted to: ${r.detail ?? ""}`
            : r.reason === "stopped"
              ? "FUSHI is stopped"
              : "a run of this job is still going",
          {
            reason: r.reason,
          },
        ),
      );
    this.#o.audit.write({
      actor: by,
      kind: "job.run",
      decision: "manual",
      refs: { jobId, ...(r.sessionId ? { sessionId: r.sessionId } : {}) },
    });
    return this.#summary(getJob(this.#o.db, jobId) as JobRow);
  }

  /** The console's `JobControl`. */
  control(): {
    list(
      filter: { kind?: "timed" | "followup"; sessionId?: string },
      after: string | undefined,
      limit: number,
    ): Promise<Keyed<JobSummary>[]>;
    pause(jobId: string, ctx: HandlerContext): Promise<JobSummary>;
    resume(jobId: string, ctx: HandlerContext): Promise<JobSummary>;
    delete(jobId: string, ctx: HandlerContext): Promise<void>;
    run(jobId: string, ctx: HandlerContext): Promise<JobSummary>;
  } {
    return {
      list: async (filter, after, limit) =>
        listJobs(this.#o.db, filter, after, limit).map((j) => ({
          item: this.#summary(j),
          key: jobListKey(j),
        })),
      pause: async (jobId, ctx) => this.pause(jobId, ctx.actor, (fn) => ctx.commit(fn)),
      resume: async (jobId, ctx) => this.resume(jobId, ctx.actor, (fn) => ctx.commit(fn)),
      delete: async (jobId, ctx) => {
        this.delete(jobId, ctx.actor, (fn) => ctx.commit(fn));
      },
      run: async (jobId, ctx) => this.runNow(jobId, ctx.actor),
    };
  }

  /** The console's `LoginControl`. */
  loginControl(): {
    list(): Promise<LoginSummary[]>;
    record(loginId: string, ctx: HandlerContext): Promise<LoginSummary>;
  } {
    return {
      list: async () => this.logins(),
      record: async (loginId, ctx) => {
        const r = this.recordLogin(loginId, ctx.actor);
        if (!r.ok) throw new HandlerError(error("not_found", r.text));
        return r.login;
      },
    };
  }

  /** T18's `/fushi jobs …` and `/fushi login <id>`: the same calls, with the owner's line. */
  commands(): JobCommands {
    const wrap = (fn: () => JobSummary, ok: (j: JobSummary) => string): JobCommandResult => {
      try {
        const job = fn();
        return { ok: true, job, text: ok(job) };
      } catch (err) {
        const reason = err instanceof HandlerError ? err.error.message : (err as Error).message;
        return { ok: false, reason, text: commandRefusal(reason) };
      }
    };
    return {
      list: () => listJobs(this.#o.db, {}, undefined, 500).map((j) => this.#summary(j)),
      show: (jobId) => {
        const j = getJob(this.#o.db, jobId);
        if (!j || j.status === "deleted") return undefined;
        const runs = this.#o.db
          .prepare(
            "SELECT slot, outcome, reason, error, session_id FROM job_runs WHERE job_id = ? ORDER BY slot DESC LIMIT 10",
          )
          .all(jobId) as Array<{
          slot: string;
          outcome: RunOutcome | null;
          reason: SkipReason | null;
          error: string | null;
          session_id: string | null;
        }>;
        return {
          job: this.#summary(j),
          runs: runs.map((r) => ({
            slot: r.slot,
            ...(r.outcome ? { outcome: r.outcome } : {}),
            ...(r.reason ? { reason: r.reason } : {}),
            ...(r.error ? { error: r.error } : {}),
            ...(r.session_id ? { sessionId: r.session_id } : {}),
          })),
        };
      },
      pause: (jobId, by) =>
        wrap(
          () => this.pause(jobId, by),
          (j) => `Paused: ${j.label}. \`/fushi jobs resume\` restarts it from the next slot.`,
        ),
      resume: (jobId, by) =>
        wrap(
          () => this.resume(jobId, by),
          (j) =>
            `Resumed: ${j.label}${j.nextRunAt ? `, next ${slotLabel(new Date(j.nextRunAt), j.timeZone)}` : ""}.`,
        ),
      delete: (jobId, by) =>
        wrap(
          () => this.delete(jobId, by),
          (j) =>
            j.kind === "followup"
              ? `Cancelled the follow-up: ${j.label}.`
              : `Deleted: ${j.label} (${j.jobId}). Its ${countRuns(this.#o.db, j.jobId)} past runs stay in \`fushi jobs\`.`,
        ),
      run: async (jobId, by) => {
        try {
          const job = await this.runNow(jobId, by);
          return { ok: true, job, text: `Running ${job.label} now.` };
        } catch (err) {
          const reason = err instanceof HandlerError ? err.error.message : (err as Error).message;
          return { ok: false, reason, text: commandRefusal(reason) };
        }
      },
      recordLogin: (loginId, by) => this.recordLogin(loginId, by),
      logins: () => this.logins(),
      editHelp: (jobId) => `Tell me in words what to change, for example "move job ${jobId} to 10:00".`,
    };
  }

  #summary(j: JobRow): JobSummary {
    const last = lastRun(this.#o.db, j.jobId);
    const s: JobSummary = {
      jobId: j.jobId,
      kind: j.kind,
      label: j.label,
      schedule: j.schedule,
      timeZone: j.timezone,
      destinationChatId: j.destinationChatId,
      brief: j.task,
      status: j.status,
    };
    if (j.endsAt) s.endsAt = j.endsAt;
    if (j.kind === "timed") {
      s.posts = j.posts;
      s.budget = {
        minutes: j.budget.minutes ?? DEFAULT_BUDGET.minutes,
        usd: j.budget.usd ?? DEFAULT_BUDGET.usd,
      };
    }
    if (j.sessionId) s.sessionId = j.sessionId;
    if (j.condition)
      s.condition = {
        tool: j.condition.tool,
        check: describeCheck(j.condition.check),
        everyMinutes: j.condition.everyMinutes,
      };
    if (j.ended) s.ended = j.ended;
    if (last) {
      s.lastRunAt = last.finishedAt ?? last.startedAt;
      if (last.outcome) s.lastOutcome = last.outcome;
      if (last.sessionId) s.lastRunSessionId = last.sessionId;
    }
    if (j.nextRunAt && j.status === "active") s.nextRunAt = j.nextRunAt;
    return s;
  }

  // ---- Logins ----

  logins(): LoginSummary[] {
    const now = this.#now().getTime();
    return this.#o.logins().map((l) => {
      const row = getLogin(this.#o.db, l.id);
      const s: LoginSummary = {
        loginId: l.id,
        label: l.label,
        refreshDays: l.refreshDays,
        how: l.how,
        due: "unrecorded",
      };
      if (row) {
        s.loggedInAt = row.loggedInAt;
        s.expiresAt = row.expiresAt;
        const left = Date.parse(row.expiresAt) - now;
        s.due = left <= 0 ? "expired" : left <= 3 * DAY_MS ? "soon" : "ok";
      }
      return s;
    });
  }

  recordLogin(
    loginId: string,
    by: string,
  ): { ok: true; login: LoginSummary; text: string } | { ok: false; text: string } {
    const l = this.#o.logins().find((x) => x.id === loginId);
    if (!l) {
      const known = this.#o
        .logins()
        .map((x) => x.id)
        .join(", ");
      return {
        ok: false,
        text: `No login "${loginId}" in the persona config${known ? ` (known: ${known})` : ""}.`,
      };
    }
    const now = this.#now();
    const row = recordLogin(this.#o.db, {
      loginId,
      at: now,
      expiresAt: new Date(now.getTime() + l.refreshDays * DAY_MS),
      by,
    });
    this.#o.audit.write({
      actor: by,
      kind: "login.recorded",
      decision: "recorded",
      refs: { loginId, expiresAt: row.expiresAt },
      at: now,
    });
    const login = this.logins().find((x) => x.loginId === loginId) as LoginSummary;
    return {
      ok: true,
      login,
      text: `Recorded: ${l.label} login, due ${slotLabel(new Date(row.expiresAt), this.#tz())}. I'll remind you 3 days and 1 day before.`,
    };
  }

  /** Each minute, also while stopped: a login with none recorded (once), 3 days and 1 day before, at expiry. */
  #loginReminders(now: Date): void {
    if (!this.#o.connected()) return;
    const tz = this.#tz();
    const morning =
      Number(
        new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(now),
      ) >= 9;
    for (const l of this.#o.logins()) {
      const row = getLogin(this.#o.db, l.id);
      const say = (stage: string, text: string) => {
        this.#o.audit.write({
          actor: "fushid",
          kind: "login.reminded",
          decision: stage,
          refs: { loginId: l.id },
          at: now,
        });
        this.#o.notifyOwner(text);
      };
      if (!row) {
        if (markLoginUnrecordedNoticed(this.#o.db, l.id, now))
          say(
            "none_recorded",
            `No login recorded for: ${l.label}. After you log in, send \`/fushi login ${l.id}\`.`,
          );
        continue;
      }
      const expires = new Date(row.expiresAt);
      const left = expires.getTime() - now.getTime();
      const due = slotLabel(expires, tz, now);
      if (left <= 0) {
        if (markLoginReminded(this.#o.db, l.id, "expired", now))
          say(
            "expired",
            `The ${l.label} login has run out: tools that use it will fail until you log in. To log in: ${l.how}. Then \`/fushi login ${l.id}\`.`,
          );
      } else if (left <= DAY_MS) {
        if (morning && markLoginReminded(this.#o.db, l.id, "1d", now)) {
          markLoginReminded(this.#o.db, l.id, "3d", now);
          say(
            "1d",
            `The ${l.label} login runs out in 1 day (${due}). To log in: ${l.how}. Then \`/fushi login ${l.id}\`.`,
          );
        }
      } else if (left <= 3 * DAY_MS) {
        if (morning && markLoginReminded(this.#o.db, l.id, "3d", now))
          say(
            "3d",
            `The ${l.label} login runs out in 3 days (${due}). To log in: ${l.how}. Then \`/fushi login ${l.id}\`.`,
          );
      }
    }
  }

  // ---- Helpers ----

  /** A slot that didn't run: its `skipped` row and `job.ran`. */
  #skip(emit: Emit, job: JobRow, slot: Date, reason: SkipReason, detail?: string): void {
    const at = this.#now();
    if (
      !insertSkippedRun(this.#o.db, {
        jobId: job.jobId,
        slot: slot.toISOString(),
        at,
        reason,
        ...(detail ? { error: detail.slice(0, 300) } : {}),
      })
    )
      return;
    emit("job.ran", {
      jobId: job.jobId,
      slot: slot.toISOString(),
      at: at.toISOString(),
      outcome: "skipped",
      reason,
    });
    this.#o.audit.write({
      actor: "fushid",
      kind: "job.skipped",
      decision: reason,
      refs: { jobId: job.jobId, slot: slot.toISOString() },
      at,
    });
  }

  /** Ends a run still going: its row, `job.ran`; false when it had ended already. */
  #finish(
    emit: Emit,
    jobId: string,
    slot: string,
    outcome: RunOutcome,
    o: { error?: string; sessionId?: string; cost?: { usd?: number; ms?: number } } = {},
  ): boolean {
    const at = this.#now();
    if (
      !finishRun(this.#o.db, {
        jobId,
        slot,
        at,
        outcome,
        ...(o.error ? { error: o.error } : {}),
        ...(o.cost ? { cost: o.cost } : {}),
      })
    )
      return false;
    const run = this.#o.db
      .prepare("SELECT late_ms, manual, session_id FROM job_runs WHERE job_id = ? AND slot = ?")
      .get(jobId, slot) as { late_ms: number | null; manual: number; session_id: string | null } | undefined;
    const sessionId = o.sessionId ?? run?.session_id ?? undefined;
    emit("job.ran", {
      jobId,
      slot,
      at: at.toISOString(),
      outcome,
      ...(sessionId ? { sessionId } : {}),
      ...(o.error ? { error: o.error.slice(0, 1000) } : {}),
      ...(run?.late_ms ? { lateMs: run.late_ms } : {}),
      ...(run?.manual ? { manual: true } : {}),
    });
    this.#o.audit.write({
      actor: "fushid",
      kind: "job.run",
      decision: outcome,
      refs: {
        jobId,
        slot,
        ...(sessionId ? { sessionId } : {}),
        ...(o.error ? { error: o.error.slice(0, 200) } : {}),
        ...(o.cost ? { cost: o.cost } : {}),
      },
      at,
    });
    return true;
  }

  /** The job's next slot after `now`, or none past its end. */
  #nextAfter(job: JobRow, now: Date): Date | undefined {
    return nextSlot(job.schedule, job.timezone, now);
  }

  /** Moves a timed job on to `next`; past its end (or with no next slot) it is done. */
  #advance(emit: Emit, job: JobRow, next: Date | undefined, ends: number | undefined): void {
    const over = next === undefined || (ends !== undefined && next.getTime() > ends);
    const current = getJob(this.#o.db, job.jobId);
    if (current?.status !== "active") return;
    const after = updateJob(
      this.#o.db,
      job.jobId,
      over
        ? { status: "done", ended: "ended", nextRunAt: null }
        : { nextRunAt: (next as Date).toISOString() },
      this.#now(),
    );
    emit("job.updated", { job: this.#summary(after) });
  }

  /** A failed or destination-skipped run: three in a row pause the job and tell the owner. */
  #failed(emit: Emit, job: JobRow): void {
    const current = getJob(this.#o.db, job.jobId);
    if (!current) return;
    const failures = current.failures + 1;
    const paused = failures >= PAUSE_AFTER_FAILURES && current.status === "active";
    const after = updateJob(
      this.#o.db,
      job.jobId,
      { failures, ...(paused ? { status: "paused" as const, nextRunAt: null } : {}) },
      this.#now(),
    );
    if (paused) {
      emit("job.updated", { job: this.#summary(after) });
      this.#o.audit.write({
        actor: "fushid",
        kind: "job.paused",
        decision: "auto",
        refs: { jobId: job.jobId, failures },
      });
      this.#o.hub.afterCommit(() =>
        this.#o.notifyOwner(
          `Job "${job.label}" failed or was skipped ${failures} times in a row, so I paused it. \`/fushi jobs resume ${job.jobId}\` restarts it.`,
        ),
      );
    }
  }

  #pausedNote(job: JobRow): string {
    const j = getJob(this.#o.db, job.jobId);
    return j?.status === "paused"
      ? ` I paused it after ${j.failures} in a row: \`/fushi jobs resume ${job.jobId}\`.`
      : "";
  }

  /** An owner notice about one job, at most one per job per hour (`force`: always). */
  #notice(job: JobRow, text: string, force = false): void {
    const now = this.#now().getTime();
    const last = this.#noticeAt.get(job.jobId);
    if (!force && last !== undefined && now - last < NOTICE_WINDOW_MS) return;
    this.#noticeAt.set(job.jobId, now);
    this.#o.notifyOwner(text);
  }

  /** A send or check refusal in the owner's words. */
  #plain(reason: string): string {
    if (reason === "outside-members") return "it has a member from outside your organisation";
    if (reason === "bot-not-member") return "FUSHI is no longer a member";
    if (reason === "chat-not-allowlisted") return "it is no longer allowlisted";
    if (reason === "post-only") return "it is post_only and this job wasn't set up by the owner";
    if (reason.startsWith("adapter-not-running") || reason.startsWith("membership-check-failed"))
      return "the chat platform couldn't be reached to check it";
    return reason;
  }

  #isDm(chatId: string): boolean {
    if (chatId === this.#o.ownerDmChat()) return true;
    return !this.#acl().chats.some((c) => c.id === chatId);
  }

  #acl(): Acl {
    return this.#o.acl();
  }

  #tz(): string {
    return this.#o.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  #at(d: Date, tz: string): string {
    return slotLabel(d, tz, this.#now());
  }

  #day(d: Date, tz: string): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, month: "2-digit", day: "2-digit" }).format(d);
  }

  #id(prefix: "j" | "f" | "e"): string {
    return this.#o.newId?.(prefix) ?? `${prefix}-${randomUUID().slice(0, 8)}${(++this.#seq).toString(36)}`;
  }

  #log(message: string): void {
    this.#o.log?.(`scheduler: ${message}`);
  }
}

function heldText(m: HeldReply): string {
  return m.form === "text"
    ? m.text
    : [m.title, m.summary, ...m.sections.flatMap((s) => [s.title, s.body])].join("\n");
}

function minutes(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`;
}

/** An RFC 3339 time with an offset (or `Z`). */
function parseTime(s: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s.trim())) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t);
}

function commandRefusal(reason: string): string {
  if (/^no job /.test(reason)) return `${reason[0]?.toUpperCase()}${reason.slice(1)}: nothing changed.`;
  if (reason.includes("follow-ups can't be paused"))
    return "Follow-ups can't be paused: `/fushi jobs delete` cancels one.";
  if (reason === "FUSHI is stopped") return "FUSHI is stopped: `/fushi start all` first.";
  return `Not done: ${reason}.`;
}
