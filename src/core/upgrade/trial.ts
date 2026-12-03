// The trial (upgrade walkthrough §2.7, Q5 decided): a fushid started from `next` runs on trial. It finds
// that out at start (its own slot isn't `current`'s target, and the newest `state.json` names its commit),
// records `trial {pid, startedAt}` and works normally. After 60 s of awake time with the chat adapter
// connected (a disconnect, or a sleep, restarts the count) it promotes itself: `current` → its own slot,
// atomically. If that hasn't happened within 3 min of awake time it gives up: `not_confirmed {reason}`,
// and a clean shutdown with exit 75, so the next start runs `current`, the untouched old version. The
// trial never touches `current` except to promote.
import { AwakeClock } from "./awake.ts";
import {
  linkTarget,
  listStates,
  readState,
  samePlace,
  setLink,
  type UpgradeState,
  writeState,
} from "./files.ts";

export const TRIAL_CONFIRM_MS = 60_000;
export const TRIAL_GIVE_UP_MS = 3 * 60_000;

export interface TrialOptions {
  home: string;
  appDir: string;
  /** This fushid's own slot (the folder its code runs from). */
  root: string;
  /** This fushid's commit (12 characters or more). */
  commit: string | undefined;
  /** `FUSHI_START_VIA` from the launcher: `next` or `current`. */
  via?: "next" | "current";
  confirmMs?: number;
  giveUpMs?: number;
  now?: () => Date;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
  /** After the promotion is written: the report, the registry row, the audit. */
  promoted: (s: UpgradeState) => void;
  /** After `not_confirmed` is written: the clean shutdown with exit 75. */
  gaveUp: (s: UpgradeState) => void;
  log?: (message: string) => void;
}

/** The state this start is the trial of, or undefined (an ordinary start). */
export function trialOf(
  o: Pick<TrialOptions, "home" | "appDir" | "root" | "commit">,
): UpgradeState | undefined {
  if (!o.commit) return undefined;
  if (samePlace(linkTarget(o.appDir, "current"), o.root)) return undefined;
  const s = listStates(o.home)[0];
  if (!s || s.reportedAt) return undefined;
  if (s.state !== "switching" && s.state !== "trial") return undefined;
  const commit = o.commit;
  if (!s.to.commit.startsWith(commit) && !commit.startsWith(s.to.commit)) return undefined;
  return s;
}

/**
 * A start on trial that never got going (upgrade walkthrough f 2′): its start was refused (exit 78) or it
 * threw. `state.json` gets the reason in the owner's words, so the old version's report says what failed
 * ("v0.4.0 didn't confirm: the new version refused to start: <why>") rather than an exit code. True when
 * this start was a trial.
 */
export function recordFailedStart(
  o: Pick<TrialOptions, "home" | "appDir" | "root" | "commit">,
  how: "refused" | "crashed",
  why: string,
): boolean {
  const s = trialOf(o);
  if (!s) return false;
  const what = how === "refused" ? "the new version refused to start" : "the new version crashed at start";
  const reason = `${what}: ${why.trim().replace(/\.$/, "").slice(0, 300)}`;
  try {
    writeState(o.home, { ...s, state: "not_confirmed", reason });
  } catch {
    return false;
  }
  return true;
}

/**
 * A trial must never leave FUSHI down: under `KeepAlive {SuccessfulExit: false}` an exit 0 stays down. While
 * still on trial (not promoted, not given up), any exit 0 but the owner's own shutdown becomes 75, so
 * launchd starts `current`, the old version.
 */
export function trialExitCode(code: number, onTrial: boolean, by: string | undefined): number {
  return code === 0 && onTrial && by !== "console" ? 75 : code;
}

export class Trial {
  readonly #o: TrialOptions;
  readonly #now: () => Date;
  readonly #clock: AwakeClock;
  #state: UpgradeState | undefined;
  #done = false;

  constructor(o: TrialOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
    this.#clock = new AwakeClock({
      confirmMs: o.confirmMs ?? TRIAL_CONFIRM_MS,
      giveUpMs: o.giveUpMs ?? TRIAL_GIVE_UP_MS,
      now: this.#now,
      ...(o.setInterval ? { setInterval: o.setInterval } : {}),
      ...(o.clearInterval ? { clearInterval: o.clearInterval } : {}),
      confirm: () => this.#promote(),
      giveUp: (reason) => this.#giveUp(reason),
    });
  }

  /** At start, after `reconcileAtStart`: on trial or not; when on trial the awake clock starts. */
  start(): UpgradeState | undefined {
    const s = trialOf(this.#o);
    if (!s) return undefined;
    const now = this.#now();
    this.#state = {
      ...s,
      state: "trial",
      trial: {
        pid: process.pid,
        startedAt: now.toISOString(),
        ...(this.#o.via ? { via: this.#o.via } : {}),
      },
    };
    writeState(this.#o.home, this.#state);
    this.#o.log?.(
      `trial: ${s.to.version} on trial (upgrade ${s.id}); promotes after ${(this.#o.confirmMs ?? TRIAL_CONFIRM_MS) / 1000} s connected`,
    );
    this.#clock.start();
    return this.#state;
  }

  /** True while on trial: started from `next`, not promoted, not given up. */
  active(): boolean {
    return this.#state !== undefined && !this.#done;
  }

  state(): UpgradeState | undefined {
    return this.#state;
  }

  connected(): void {
    this.#clock.connected();
  }

  disconnected(): void {
    this.#clock.disconnected();
  }

  /** One tick of the awake clock (tests call it directly). */
  tick(): void {
    if (!this.active()) return;
    this.#clock.tick();
  }

  /** The shutdown began for another reason: the clock stops; state.json stays `trial` for the next start. */
  stop(): void {
    this.#stopTimer();
  }

  #promote(): void {
    const s = this.#state as UpgradeState;
    this.#done = true;
    this.#stopTimer();
    try {
      setLink(this.#o.appDir, "current", this.#o.root);
    } catch (err) {
      this.#o.log?.(`trial: promotion failed: ${(err as Error).message}`);
      this.#done = false;
      this.#giveUp(`making it current failed: ${(err as Error).message}`);
      return;
    }
    const now = this.#now();
    const switched = Date.parse(s.switchedAt);
    const up = this.#clock.firstConnectedAt() ?? now.getTime();
    const next: UpgradeState = {
      ...(readState(this.#o.home, s.id) ?? s),
      state: "promoted",
      promotedAt: now.toISOString(),
      ...(Number.isFinite(switched) ? { downMs: Math.max(0, up - switched) } : {}),
    };
    this.#state = next;
    writeState(this.#o.home, next);
    this.#o.log?.(`trial: promoted ${s.to.version}; current → ${this.#o.root}`);
    this.#o.promoted(next);
  }

  #giveUp(reason: string): void {
    const s = this.#state as UpgradeState;
    this.#done = true;
    this.#stopTimer();
    const { restartSeenAt: _, ...was } = readState(this.#o.home, s.id) ?? s;
    const next: UpgradeState = { ...was, state: "not_confirmed", reason, restart: "gave_up" };
    this.#state = next;
    writeState(this.#o.home, next);
    this.#o.log?.(`trial: giving up on ${s.to.version}: ${reason}`);
    this.#o.gaveUp(next);
  }

  #stopTimer(): void {
    this.#clock.stop();
  }
}
