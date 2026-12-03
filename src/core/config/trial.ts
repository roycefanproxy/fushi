// A config change on trial (config-requests walkthrough §2.4): after an owner-approved `config_request`
// writes config.yaml or repos.yaml, fushid restarts to load it, and the next start runs on trial, as an
// upgrade's does (../upgrade/trial.ts, sharing its awake clock). Before the file is written, fushid records
// the change beside the persona's files (`config-change.json`: the file, its backup, the hashes before and
// after, the changed key paths, the approval). Then:
//   - each start counts itself in the record before loading anything (`countStart`): a second start with
//     the change still unconfirmed (the first crashed, or was stopped, during its trial) puts the backup
//     back first, as an upgrade's `next` gets one start only;
//   - a start refused or crashed with the change on trial puts the backup back (main.ts);
//   - a running start checks the file is the change's (sha256 = "after"), then after 60 s of awake time
//     with the chat connected the change holds: the record goes and the owner hears it took. Not within
//     3 min of awake time: the backup goes back and fushid restarts.
// A file that is still the one before ("never written") or neither ("edited" by someone meanwhile) ends
// the trial without a rollback. Every ended record stays until the next start with the chat connected has
// told the owner; the record and the audit hold key paths, never values.
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { AwakeClock } from "../upgrade/awake.ts";
import { writeFileAtomic } from "./write.ts";

export const CONFIG_TRIAL_CONFIRM_MS = 60_000;
export const CONFIG_TRIAL_GIVE_UP_MS = 3 * 60_000;

export type ConfigTarget = "config" | "repos";

export type ChangeState = "applied" | "rolled_back" | "not_written" | "edited";

/** A config change written on the owner's tap, until it is confirmed or ended and reported. */
export interface ConfigChangeRecord {
  id: string;
  target: ConfigTarget;
  /** The file written, absolute. */
  file: string;
  /** Its backup beside it; null when there was no file (a rollback removes it). */
  backup: string | null;
  /** sha256 of the file before and after. */
  base: string;
  after: string;
  /** What changed, by key path only (`add sessions.docHosts`): never a value. */
  summary: string;
  approvalId: string;
  sessionId: string;
  appliedAt: string;
  state: ChangeState;
  /** Starts that loaded the change. */
  starts?: number;
  /** Why the trial ended without holding. */
  reason?: string;
  /** Where the rolled-back file was kept, beside the original. */
  rejected?: string;
}

/** `personas/<persona>/config-change.json`. */
export function changeRecordFile(personaDir: string): string {
  return join(personaDir, "config-change.json");
}

export function newChangeId(now: Date): string {
  return `cfg-${stamp(now)}-${randomBytes(3).toString("hex")}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The file's text, or undefined when there is none. */
export function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const STATES: ReadonlySet<string> = new Set(["applied", "rolled_back", "not_written", "edited"]);

/** The record, or undefined: none, or one this code can't read (left in place for the owner). */
export function readChangeRecord(file: string): ConfigChangeRecord | undefined {
  let text: string | undefined;
  try {
    text = readText(file);
  } catch {
    return undefined;
  }
  if (text === undefined) return undefined;
  let r: Partial<ConfigChangeRecord>;
  try {
    r = JSON.parse(text) as Partial<ConfigChangeRecord>;
  } catch {
    return undefined;
  }
  if (
    typeof r.id !== "string" ||
    (r.target !== "config" && r.target !== "repos") ||
    typeof r.file !== "string" ||
    !(r.backup === null || typeof r.backup === "string") ||
    !HEX64.test(r.base ?? "") ||
    !HEX64.test(r.after ?? "") ||
    typeof r.summary !== "string" ||
    typeof r.approvalId !== "string" ||
    typeof r.sessionId !== "string" ||
    typeof r.appliedAt !== "string" ||
    !STATES.has(r.state as string)
  )
    return undefined;
  return r as ConfigChangeRecord;
}

export function writeChangeRecord(file: string, r: ConfigChangeRecord): void {
  writeFileAtomic(file, `${JSON.stringify(r, null, 2)}\n`, 0o600);
}

export function clearChangeRecord(file: string): void {
  removeFile(file);
}

function removeFile(file: string): void {
  try {
    unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** The change on trial (written, not yet confirmed), or undefined. */
export function changeOnTrial(recordFile: string): ConfigChangeRecord | undefined {
  const r = readChangeRecord(recordFile);
  return r?.state === "applied" ? r : undefined;
}

function stamp(now: Date): string {
  return now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
}

/** The file now against the change: "after" (it is the change's), "base" (never written), or "other". */
export function fileState(r: ConfigChangeRecord): "after" | "base" | "other" {
  let h: string;
  try {
    h = sha256(readText(r.file) ?? "");
  } catch {
    return "other";
  }
  return h === r.after ? "after" : h === r.base ? "base" : "other";
}

/**
 * Puts the file back as it was before the change: the file as it is now is kept beside it
 * (`<file>.rejected-<time>`), with anything else written to it since, then the backup is written over it
 * (or the file removed, when there was none). A file that is still the one before (the write never
 * happened) is left alone and recorded `not_written`. Records the outcome and returns the record.
 */
export function rollbackChange(
  recordFile: string,
  r: ConfigChangeRecord,
  reason: string,
  now: Date,
): ConfigChangeRecord {
  const current = readText(r.file);
  if (sha256(current ?? "") === r.base) {
    const out: ConfigChangeRecord = { ...r, state: "not_written", reason };
    writeChangeRecord(recordFile, out);
    return out;
  }
  let rejected: string | undefined;
  if (current !== undefined) {
    rejected = `${r.file}.rejected-${stamp(now)}`;
    copyFileSync(r.file, rejected);
  }
  if (r.backup === null) removeFile(r.file);
  else {
    const text = readFileSync(r.backup, "utf8");
    let mode = 0o600;
    try {
      mode = statSync(r.backup).mode & 0o777;
    } catch {}
    writeFileAtomic(r.file, text, mode);
  }
  const out: ConfigChangeRecord = { ...r, state: "rolled_back", reason, ...(rejected ? { rejected } : {}) };
  writeChangeRecord(recordFile, out);
  return out;
}

/**
 * At the very start, before anything is loaded: counts this start against the change on trial. The first
 * start with it runs its trial; a second one (the first crashed, was stopped, or the Mac restarted before
 * it confirmed) puts the backup back first. Nothing happens while another fushid runs (`otherRunning`: its
 * console socket answered, main.ts): this start is a second one beside it and will be refused at the
 * socket. Returns the record rolled back, if any.
 */
export function countStart(
  personaDir: string,
  o: { otherRunning: boolean; now?: Date },
): ConfigChangeRecord | undefined {
  if (o.otherRunning) return undefined;
  const file = changeRecordFile(personaDir);
  const r = changeOnTrial(file);
  if (!r) return undefined;
  if ((r.starts ?? 0) >= 1)
    return rollbackChange(
      file,
      r,
      "FUSHI started again before the change was confirmed (the start that loaded it crashed, was stopped or restarted, or the Mac restarted, during its trial)",
      o.now ?? new Date(),
    );
  const { pid: _old, ...rest } = r as ConfigChangeRecord & { pid?: number };
  writeChangeRecord(file, { ...rest, starts: 1 });
  return undefined;
}

/**
 * A start that can't run with the change on trial (refused, or crashed): the backup goes back. Undefined
 * when no change is on trial, or another fushid runs (it runs the change itself).
 */
export function rollbackAtStart(
  personaDir: string,
  why: string,
  o: { otherRunning: boolean; now?: Date },
): ConfigChangeRecord | undefined {
  if (o.otherRunning) return undefined;
  const file = changeRecordFile(personaDir);
  const r = changeOnTrial(file);
  if (!r) return undefined;
  return rollbackChange(
    file,
    r,
    `FUSHI couldn't start with it: ${why.trim().slice(0, 300)}`,
    o.now ?? new Date(),
  );
}

export interface ConfigTrialOptions {
  recordFile: string;
  confirmMs?: number;
  giveUpMs?: number;
  now?: () => Date;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
  /** The change held: its record is gone. */
  confirmed: (r: ConfigChangeRecord) => void;
  /** The change was rolled back (the backup is back): fushid restarts. */
  gaveUp: (r: ConfigChangeRecord) => void;
  /** The trial ended without holding or a rollback (the file was never written, or edited meanwhile). */
  ended: (r: ConfigChangeRecord) => void;
  log?: (message: string) => void;
}

/** The awake-time clock over a change on trial. */
export class ConfigTrial {
  readonly #o: ConfigTrialOptions;
  readonly #now: () => Date;
  readonly #clock: AwakeClock;
  #record: ConfigChangeRecord | undefined;
  #done = false;

  constructor(o: ConfigTrialOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
    this.#clock = new AwakeClock({
      confirmMs: o.confirmMs ?? CONFIG_TRIAL_CONFIRM_MS,
      giveUpMs: o.giveUpMs ?? CONFIG_TRIAL_GIVE_UP_MS,
      now: this.#now,
      ...(o.setInterval ? { setInterval: o.setInterval } : {}),
      ...(o.clearInterval ? { clearInterval: o.clearInterval } : {}),
      confirm: () => this.#confirm(),
      giveUp: (reason) => this.#giveUp(`FUSHI didn't come back healthy: ${reason}`),
    });
  }

  /**
   * At start: the change on trial, whose clock starts now; undefined when there is none, or when the file
   * isn't the change's (never written, or edited meanwhile: the trial ends there).
   */
  start(): ConfigChangeRecord | undefined {
    const r = changeOnTrial(this.#o.recordFile);
    if (!r) return undefined;
    if (!this.#fileIsTheChange(r)) return undefined;
    this.#record = r;
    this.#o.log?.(
      `config: ${r.target === "config" ? "config.yaml" : "repos.yaml"} change ${r.id} on trial; it holds after ${(this.#o.confirmMs ?? CONFIG_TRIAL_CONFIRM_MS) / 1000} s connected`,
    );
    this.#clock.start();
    return r;
  }

  active(): boolean {
    return this.#record !== undefined && !this.#done;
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

  /** The shutdown began for another reason: the clock stops; the record stays for the next start. */
  stop(): void {
    this.#clock.stop();
  }

  /** The file is the change's; else the trial ends, recorded and told. */
  #fileIsTheChange(r: ConfigChangeRecord): boolean {
    const st = fileState(r);
    if (st === "after") return true;
    const ended: ConfigChangeRecord =
      st === "base"
        ? { ...r, state: "not_written", reason: "the file is still the one before the change" }
        : {
            ...r,
            state: "edited",
            reason: "the file was changed again while the change was on trial; FUSHI left it as it is",
          };
    this.#done = true;
    try {
      writeChangeRecord(this.#o.recordFile, ended);
    } catch (err) {
      this.#o.log?.(`config: recording the end of ${r.id} failed: ${(err as Error).message}`);
    }
    this.#o.ended(ended);
    return false;
  }

  #confirm(): void {
    const r = this.#record as ConfigChangeRecord;
    // The record must still be this change's, on trial, and the file still the change's.
    const now = changeOnTrial(this.#o.recordFile);
    if (now?.id !== r.id) {
      this.#done = true;
      this.#o.log?.(`config: the record of ${r.id} changed during its trial; nothing confirmed`);
      return;
    }
    if (!this.#fileIsTheChange(now)) return;
    this.#done = true;
    try {
      clearChangeRecord(this.#o.recordFile);
    } catch (err) {
      this.#o.log?.(`config: clearing the record of ${r.id} failed: ${(err as Error).message}`);
    }
    this.#o.confirmed(r);
  }

  #giveUp(reason: string): void {
    const r = this.#record as ConfigChangeRecord;
    this.#done = true;
    let rolled: ConfigChangeRecord;
    try {
      rolled = rollbackChange(this.#o.recordFile, r, reason, this.#now());
    } catch (err) {
      this.#o.log?.(`config: rolling back ${r.id} failed: ${(err as Error).message}`);
      rolled = { ...r, state: "rolled_back", reason: `the rollback failed: ${(err as Error).message}` };
    }
    this.#o.gaveUp(rolled);
  }
}
