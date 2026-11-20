// The kill switch (T2 protocol and state; effects wired in T7, T9, T10, T13, T18): a full stop, like
// Ctrl+C. `stop()` sets the persisted flag, drops waiting replies, cancels pending approvals, skips an open
// arrived-while-stopped list and signals every running turn, tool and job run, all in one registry
// transaction with the `daemon.status` event (and, from the console, the idempotency key). `start()` turns
// it off and opens the arrived-while-stopped list for the owner to pick from. The console (`daemon.stop`)
// and the owner DM (`/fushi stop`, T18) call the same functions with a different `by`.
import type { DaemonStatus } from "../../../protocol/v1.ts";
import type { AuditLog } from "../audit/index.ts";
import type { Emit, EventHub } from "../protocol/hub.ts";
import {
  arrivedCounts,
  type Db,
  type KillSwitchState,
  killSwitchState,
  openArrivedList,
  setStopped,
  skipArrivedList,
} from "../registry/index.ts";

export interface StopEffects {
  turnsInterrupted: number;
  toolsKilled: number;
  jobRunsInterrupted: number;
  sendsDropped: number;
  approvalsCancelled: number;
}

/**
 * What a stop does beyond the flag. Every hook runs inside the stop's transaction and must not wait:
 * it changes registry rows (emitting events through `emit`) or sends a signal, and returns a count.
 */
export interface StopHooks {
  /** T9: mark waiting outbox rows `dropped` (reason `stopped`), except fushid's own owner-DM messages. */
  dropSends(by: string, emit: Emit): number;
  /** T10: deny every pending approval (`resolvedReason: stopped`), emitting `approval.resolved` for each. */
  cancelApprovals(by: string, emit: Emit): number;
  /** T7: send the Agent SDK interrupt to every running turn and SIGTERM every running tool's process group. */
  interruptTurns(by: string, emit: Emit): { turnsInterrupted: number; toolsKilled: number };
  /** T13: cut off job runs in progress (they end `failed`, `error: stopped`). */
  interruptJobRuns(by: string, emit: Emit): number;
}

/** Until T7, T9, T10 and T13 exist there is nothing to interrupt, drop or cancel. */
export const NO_STOP_HOOKS: StopHooks = {
  dropSends: () => 0,
  cancelApprovals: () => 0,
  interruptTurns: () => ({ turnsInterrupted: 0, toolsKilled: 0 }),
  interruptJobRuns: () => 0,
};

/** What a change of the flag did: the stop's effects, or what waits on the list the start opened. */
export type KillSwitchChange =
  | { kind: "stopped"; by: string; at: string; effects: StopEffects; listSkipped: number }
  | {
      kind: "started";
      by: string;
      at: string;
      stoppedAt: string | undefined;
      arrived: Array<{ chatId: string; count: number }>;
    };

/**
 * Told after every change of the flag commits: T13's scheduler stops or resumes starting runs; T18 sends
 * the owner the stop's confirmation card (whoever stopped it) and the start's line and away list.
 */
export type KillSwitchListener = (state: KillSwitchState, change: KillSwitchChange) => void;

/** Runs `fn` in one registry transaction; a request's `ctx.commit`, or the hub's own. */
export type Commit = <T>(fn: (emit: Emit) => T) => T;

export interface KillSwitchOptions {
  db: Db;
  hub: EventHub;
  /** The daemon's status as it is now (read inside the transaction, so it shows the new flag). */
  status: () => DaemonStatus;
  hooks?: StopHooks;
  audit?: AuditLog;
  now?: () => Date;
}

export class KillSwitch {
  readonly #o: KillSwitchOptions;
  readonly #hooks: StopHooks;
  readonly #now: () => Date;
  readonly #listeners = new Set<KillSwitchListener>();

  constructor(options: KillSwitchOptions) {
    this.#o = options;
    this.#hooks = options.hooks ?? NO_STOP_HOOKS;
    this.#now = options.now ?? (() => new Date());
  }

  get state(): KillSwitchState {
    return killSwitchState(this.#o.db);
  }

  onChange(listener: KillSwitchListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Stops everything. The hooks run on every call, so a repeat (or a retry after a crash) still clears
   * whatever is left; the flag, the audit row and `daemon.status` change only on the first.
   */
  stop(
    by: string,
    commit: Commit = (fn) => this.#o.hub.transaction(fn),
  ): {
    status: DaemonStatus;
    effects: StopEffects;
  } {
    return commit((emit) => {
      const was = killSwitchState(this.#o.db).stopped;
      const at = this.#now();
      let listSkipped = 0;
      if (!was) {
        setStopped(this.#o.db, true, by, at);
        listSkipped = skipArrivedList(this.#o.db, at);
      }
      const sendsDropped = this.#hooks.dropSends(by, emit);
      const approvalsCancelled = this.#hooks.cancelApprovals(by, emit);
      const { turnsInterrupted, toolsKilled } = this.#hooks.interruptTurns(by, emit);
      const jobRunsInterrupted = this.#hooks.interruptJobRuns(by, emit);
      const effects = { turnsInterrupted, toolsKilled, jobRunsInterrupted, sendsDropped, approvalsCancelled };
      const status = this.#o.status();
      if (!was) {
        this.#o.audit?.write({ actor: by, kind: "killswitch", decision: "stopped", refs: { effects }, at });
        emit("daemon.status", { status });
        this.#notify({ kind: "stopped", by, at: at.toISOString(), effects, listSkipped });
      }
      return { status, effects };
    });
  }

  /** Turns the kill switch off and opens the arrived-while-stopped list; nothing interrupted resumes. */
  start(
    by: string,
    commit: Commit = (fn) => this.#o.hub.transaction(fn),
  ): {
    status: DaemonStatus;
    arrived: Array<{ chatId: string; count: number }>;
  } {
    return commit((emit) => {
      const before = killSwitchState(this.#o.db);
      const was = before.stopped;
      const at = this.#now();
      if (was) {
        setStopped(this.#o.db, false, by, at);
        // The owner commands (T18) send the numbered list to the owner's DM from the change below.
        openArrivedList(this.#o.db, at);
      }
      const arrived = arrivedCounts(this.#o.db);
      const status = this.#o.status();
      if (was) {
        this.#o.audit?.write({ actor: by, kind: "killswitch", decision: "started", refs: { arrived }, at });
        emit("daemon.status", { status });
        this.#notify({ kind: "started", by, at: at.toISOString(), stoppedAt: before.changedAt, arrived });
      }
      return { status, arrived };
    });
  }

  #notify(change: KillSwitchChange): void {
    this.#o.hub.afterCommit(() => {
      const state = this.state;
      for (const l of this.#listeners) l(state, change);
    });
  }
}
