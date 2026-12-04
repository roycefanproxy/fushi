// fushid's clean shutdown (T16, design §15 Clean shutdown; walkthrough launchagent.md journey c): named
// steps run in order inside one hard deadline (15 s, within launchd's `ExitTimeOut` of 20 s). It begins
// from `daemon.shutdown` (answered first), SIGTERM (`launchctl bootout`) or SIGINT (Ctrl+C); a second
// signal exits at once. Exit codes: 0 when every step finished in time, so launchd's `KeepAlive
// {SuccessfulExit: false}` leaves fushid down; 75 when a restart was asked for (an upgrade's switch, a
// trial giving up, `daemon.shutdown {restart}`), so launchd starts it again at once; 70 past the deadline,
// so launchd restarts it; 130 for the second signal. A step that throws is logged and the next one runs.
import type { ShutdownControl } from "../core/protocol/handlers.ts";

export const SHUTDOWN_DEADLINE_MS = 15_000;
/** The sessions' share of it (design §15: 10 of the 15 s). */
export const SESSIONS_SHUTDOWN_MS = 10_000;
/** What the steps after the sessions keep of it: the chat, the console and the registry. */
const AFTER_SESSIONS_MS = 2_000;

/**
 * When the sessions' step must end: SESSIONS_SHUTDOWN_MS after it begins, and no later than
 * AFTER_SESSIONS_MS before the shutdown's deadline. The controls card's step before it (at most 3 s) leaves
 * the sessions their whole share: 3 + 10 + 2 = 15.
 */
export function sessionsDeadline(deadline: Date, now: number = Date.now()): Date {
  return new Date(Math.min(deadline.getTime() - AFTER_SESSIONS_MS, now + SESSIONS_SHUTDOWN_MS));
}

/** fushid's exit codes (walkthrough launchagent.md §2). */
export const EXIT = {
  clean: 0,
  /** The shutdown missed its deadline (EX_SOFTWARE): launchd restarts fushid. */
  deadline: 70,
  /** A restart was asked for (EX_TEMPFAIL): a clean shutdown, then launchd starts fushid again. */
  restart: 75,
  /** The start was refused: config, secrets permissions or registry (EX_CONFIG); launchd retries. */
  refused: 78,
  /** A second SIGINT or SIGTERM during a shutdown. */
  signal: 130,
} as const;

export interface ShutdownStep {
  name: string;
  run(deadline: Date): Promise<void> | void;
}

export interface ShutdownOutcome {
  /** Every step finished before the deadline. */
  ok: boolean;
  code: number;
  /** Who asked: `console` (the owner, `daemon.shutdown`), `signal`, `upgrade`, `trial`, or a test's name. */
  by: string;
  /** A restart was asked for: exit 75 when every step finished. */
  restart?: boolean;
  /** Past the deadline: the step that was running, then the ones never started. */
  pending: string[];
  /** Steps that threw (`name: message`); they don't make the exit non-zero. */
  errors: string[];
}

export interface BeginOptions {
  /** Exit 75 instead of 0: launchd starts fushid again. */
  restart?: boolean;
  /** Recorded with the shutdown's audit entry (an upgrade's ID). */
  refs?: Record<string, unknown>;
}

export interface ShutdownOptions {
  /** The steps for a shutdown asked for by `by`, in order. */
  steps: (by: string, options: BeginOptions) => readonly ShutdownStep[];
  log: (message: string) => void;
  deadlineMs?: number;
  now?: () => Date;
  /** Called once with the outcome (fushid exits with its code); and with 130 on a second signal. */
  exit?: (code: number, outcome?: ShutdownOutcome) => void;
}

/** Runs `steps` in order until they finish or `deadline` passes, whichever comes first. */
export async function runSteps(
  steps: readonly ShutdownStep[],
  deadline: Date,
  log: (message: string) => void,
  by: string,
  now: () => Date = () => new Date(),
): Promise<ShutdownOutcome> {
  const errors: string[] = [];
  let index = 0;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), Math.max(0, deadline.getTime() - now().getTime()));
  });
  const work = (async () => {
    for (; index < steps.length; index++) {
      const step = steps[index] as ShutdownStep;
      try {
        await step.run(deadline);
      } catch (err) {
        errors.push(`${step.name}: ${(err as Error).message}`);
        log(`shutdown: ${step.name} failed: ${(err as Error).message}`);
      }
    }
    return "done" as const;
  })();
  const r = await Promise.race([work, late]);
  clearTimeout(timer);
  if (r === "done") return { ok: true, code: EXIT.clean, by, pending: [], errors };
  const pending = steps.slice(index).map((s) => s.name);
  log(`shutdown: missed the deadline; still running: ${pending.join(", ")}`);
  return { ok: false, code: EXIT.deadline, by, pending, errors };
}

/** The one shutdown of a fushid process: begun once, by the console or a signal. */
export class Shutdown implements ShutdownControl {
  readonly #o: ShutdownOptions;
  #running: Promise<ShutdownOutcome> | undefined;
  #deadline: Date | undefined;
  #by: string | undefined;

  constructor(options: ShutdownOptions) {
    this.#o = options;
  }

  active(): boolean {
    return this.#running !== undefined;
  }

  /** The names of the steps a shutdown by `by` runs, in order (nothing runs). */
  stepNames(by: string, options: BeginOptions = {}): string[] {
    return this.#o.steps(by, options).map((s) => s.name);
  }

  /** Who began the shutdown, once one began. */
  by(): string | undefined {
    return this.#by;
  }

  /** `daemon.shutdown`: the deadline now; the shutdown itself begins once the answer is written. */
  request(by: string, options: BeginOptions = {}): { deadline: string } {
    const deadline = this.#deadline ?? this.#deadlineFrom();
    this.#deadline = deadline;
    setImmediate(() => void this.begin(by, options));
    return { deadline: deadline.toISOString() };
  }

  /** Begins the shutdown (once); every later call gets the same outcome. */
  begin(by: string, options: BeginOptions = {}): Promise<ShutdownOutcome> {
    if (this.#running) return this.#running;
    this.#by = by;
    const deadline = this.#deadline ?? this.#deadlineFrom();
    this.#deadline = deadline;
    this.#o.log(
      `shutdown by ${by}${options.restart ? " (restart)" : ""}: deadline ${deadline.toISOString()}`,
    );
    const steps = this.#o.steps(by, options);
    this.#running = runSteps(steps, deadline, this.#o.log, by, this.#o.now).then((done) => {
      const outcome: ShutdownOutcome =
        options.restart && done.ok ? { ...done, code: EXIT.restart, restart: true } : done;
      if (outcome.ok) this.#o.log(`shutdown: done${outcome.errors.length > 0 ? " (with errors)" : ""}`);
      this.#o.exit?.(outcome.code, outcome);
      return outcome;
    });
    return this.#running;
  }

  /** SIGTERM or SIGINT: the first begins a shutdown, a second exits at once. */
  signal(name: string): void {
    if (this.#running) {
      this.#o.log(`shutdown: second ${name}, exiting now`);
      this.#o.exit?.(EXIT.signal);
      return;
    }
    void this.begin("signal");
  }

  #deadlineFrom(): Date {
    const now = (this.#o.now ?? (() => new Date()))();
    return new Date(now.getTime() + (this.#o.deadlineMs ?? SHUTDOWN_DEADLINE_MS));
  }
}
