// fushid's log rotation (T16 Q4, walkthrough launchagent.md): launchd writes fushid's stdout and stderr to
// `logs/fushid.out.log` and `logs/fushid.err.log` and never rotates them; `newsyslog` needs root. So fushid
// rotates them itself, at start and every 10 minutes: a file past `logs.maxMiB` is copied to `.1` (older
// copies shifted up to `logs.keep`) and emptied in place. launchd opened it with O_APPEND, so writes go on
// at the start of the emptied file. Sizes come from the persona config at each check (live).
import { copyFileSync, existsSync, renameSync, rmSync, statSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { every } from "../core/util/timers.ts";

export const LOG_FILES = ["fushid.out.log", "fushid.err.log"] as const;

export interface RotateLimits {
  maxBytes: number;
  keep: number;
}

/** Rotates one file when it is at or past `maxBytes`; true when it did. */
export function rotateLog(file: string, limits: RotateLimits): boolean {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return false;
  }
  if (size < limits.maxBytes) return false;
  rmSync(`${file}.${limits.keep}`, { force: true });
  for (let n = limits.keep - 1; n >= 1; n--) {
    if (existsSync(`${file}.${n}`)) renameSync(`${file}.${n}`, `${file}.${n + 1}`);
  }
  // Copy, then empty in place: the file stays the one launchd holds open.
  copyFileSync(file, `${file}.1`);
  truncateSync(file, 0);
  return true;
}

export interface LogRotatorOptions {
  dir: string;
  limits: () => { maxMiB: number; keep: number };
  log?: (message: string) => void;
  everyMs?: number;
}

export class LogRotator {
  readonly #o: LogRotatorOptions;
  #stopTimer: (() => void) | undefined;

  constructor(options: LogRotatorOptions) {
    this.#o = options;
  }

  /** Checks every log file once; never throws. */
  check(): string[] {
    const l = this.#o.limits();
    const rotated: string[] = [];
    for (const name of LOG_FILES) {
      const file = join(this.#o.dir, name);
      try {
        if (rotateLog(file, { maxBytes: Math.round(l.maxMiB * 1024 * 1024), keep: l.keep }))
          rotated.push(name);
      } catch (err) {
        this.#o.log?.(`logs: rotating ${name} failed: ${(err as Error).message}`);
      }
    }
    if (rotated.length > 0) this.#o.log?.(`logs: rotated ${rotated.join(", ")}`);
    return rotated;
  }

  start(): void {
    this.check();
    this.#stopTimer = every(this.#o.everyMs ?? 10 * 60_000, () => this.check());
  }

  stop(): void {
    this.#stopTimer?.();
    this.#stopTimer = undefined;
  }
}
