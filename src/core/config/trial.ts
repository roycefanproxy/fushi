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
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import type { PackCommitPlan } from "../packs/commit.ts";
import { packDirHash } from "../packs/load.ts";
import { AwakeClock } from "../upgrade/awake.ts";
import { fileStamp } from "../util/time.ts";
import { writeFileAtomic } from "./write.ts";

export const CONFIG_TRIAL_CONFIRM_MS = 60_000;
export const CONFIG_TRIAL_GIVE_UP_MS = 3 * 60_000;

export type ConfigTarget = "config" | "repos";
/** What a change wrote: config.yaml, repos.yaml, or a pack's folder (pack install, `pack_request`). */
export type ChangeTarget = ConfigTarget | "pack";

/** `rollback_failed`: the trial ended and the old version couldn't be put back (`failed` says what is where). */
export type ChangeState = "applied" | "rolled_back" | "not_written" | "edited" | "rollback_failed";

/** A config change written on the owner's tap, until it is confirmed or ended and reported. */
export interface ConfigChangeRecord {
  id: string;
  target: ChangeTarget;
  /** The file written, absolute; for a pack, its folder (`~/.fushi/packs/<name>`). */
  file: string;
  /** Its backup (a file beside it, a pack's old folder); null when there was none (a rollback removes it). */
  backup: string | null;
  /** sha256 of the file before and after; for a pack, of its files as the loader hashes them. */
  base: string;
  after: string;
  /** For a pack: the folder a rejected version is kept in (its backups' folder). */
  keep?: string;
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
  /** State `rollback_failed`: why the old version isn't back, and what is in place instead. */
  failed?: string;
  /**
   * A pack change (`pack_request change`, owner decision 2026-12-11): the edit fushid wrote into the pack's
   * source folder before the install, so a rollback can undo it too (`undoSourceEdit`).
   */
  source?: SourceEdit;
  /** What became of that edit when the change ended without holding, in the owner's words. */
  sourceUndo?: string;
  /**
   * A pack update from a source folder inside a git work tree (owner decision 2026-12-12): what the start whose
   * trial holds commits there (../packs/commit.ts). None is made for a change that ends without holding.
   */
  commit?: PackCommitPlan;
}

/** The files a pack change wrote in its source folder: each with its backup and both hashes. */
export interface SourceEdit {
  /** The source folder, by the real path fushid read and wrote. */
  dir: string;
  /**
   * Where the files as they were are kept when not beside them: a folder in FUSHI's pack backups (a source in a
   * git checkout, owner decision 2026-12-12, where the commit is the record and no `.bak` goes into the repo).
   */
  backups?: string;
  files: Array<{
    /** Relative to `dir`. */
    path: string;
    /** The file as it was: beside it (a dot-file the pack's hash leaves out), or under `backups`. */
    backup: string;
    /** sha256 of the file's bytes before and after the edit. */
    base: string;
    after: string;
    mode: number;
  }>;
}

/** What a change wrote, as the owner calls it: `config.yaml`, `repos.yaml`, `pack company`. */
export function changeLabel(r: Pick<ConfigChangeRecord, "target" | "file">): string {
  return r.target === "config"
    ? "config.yaml"
    : r.target === "repos"
      ? "repos.yaml"
      : `pack ${basename(r.file)}`;
}

/** `personas/<persona>/config-change.json`. */
export function changeRecordFile(personaDir: string): string {
  return join(personaDir, "config-change.json");
}

export function newChangeId(now: Date): string {
  return `cfg-${fileStamp(now)}-${randomBytes(3).toString("hex")}`;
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
const STATES: ReadonlySet<string> = new Set([
  "applied",
  "rolled_back",
  "not_written",
  "edited",
  "rollback_failed",
]);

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
    (r.target !== "config" && r.target !== "repos" && r.target !== "pack") ||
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

/** The hash of what the change wrote, as it is now (a file's text, a pack folder's files). */
function hashNow(r: Pick<ConfigChangeRecord, "target" | "file">): string {
  return r.target === "pack" ? packDirHash(r.file) : sha256(readText(r.file) ?? "");
}

/** The file now against the change: "after" (it is the change's), "base" (never written), or "other". */
export function fileState(r: ConfigChangeRecord): "after" | "base" | "other" {
  let h: string;
  try {
    h = hashNow(r);
  } catch {
    return "other";
  }
  return h === r.after ? "after" : h === r.base ? "base" : "other";
}

/**
 * Undoes a pack change's edit in its source folder (owner decision 2026-12-11): each file that still holds
 * exactly what fushid wrote gets its backup back (written atomically, its mode kept); one that is already as
 * it was is left; one changed again since is left as it is, and said. The backups stay where they are (beside
 * the files, or in FUSHI's backups for a source in a git checkout).
 * Returns the owner's words for what happened, or undefined when the change wrote no source. Never throws.
 */
export function undoSourceEdit(r: Pick<ConfigChangeRecord, "source">): string | undefined {
  const e = r.source;
  if (!e || typeof e.dir !== "string" || !Array.isArray(e.files) || e.files.length === 0) return undefined;
  const undone: string[] = [];
  const kept: string[] = [];
  const failed: string[] = [];
  for (const f of e.files) {
    const file = join(e.dir, f.path);
    try {
      const now = existsSync(file) ? sha256Bytes(readFileSync(file)) : undefined;
      if (now === f.base) continue;
      if (now !== f.after) {
        kept.push(f.path);
        continue;
      }
      writeFileAtomic(file, readFileSync(f.backup), f.mode);
      undone.push(f.path);
    } catch (err) {
      failed.push(`${f.path} (${(err as Error).message.slice(0, 160)})`);
    }
  }
  const where = `the pack's source folder ${e.dir}`;
  const kept1 = typeof e.backups === "string" ? `in FUSHI's backups, ${e.backups}` : "beside it";
  const parts = [
    undone.length > 0 || (kept.length === 0 && failed.length === 0)
      ? `The edit to ${where} was undone too (${undone.length > 0 ? undone.join(", ") : "its files were already as before"}); ${typeof e.backups === "string" ? `the edited files' backups stay in FUSHI's backups, ${e.backups}, and nothing was committed in its git checkout` : "the edited files' backups stay beside them"}.`
      : "",
    kept.length > 0
      ? `In ${where}, ${kept.join(", ")} changed again since FUSHI's edit, so FUSHI left ${kept.length === 1 ? "it" : "them"} as ${kept.length === 1 ? "it is" : "they are"} (the file before the edit is kept ${kept1}).`
      : "",
    failed.length > 0
      ? `In ${where}, FUSHI could NOT undo its edit to ${failed.join(", ")}: put the backup ${kept1} back by hand.`
      : "",
  ];
  return parts.filter((x) => x !== "").join(" ");
}

function sha256Bytes(b: Buffer): string {
  return createHash("sha256").update(b).digest("hex");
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
  if (r.target === "pack") return rollbackPack(recordFile, r, reason, now);
  const current = readText(r.file);
  if (sha256(current ?? "") === r.base) {
    const out: ConfigChangeRecord = { ...r, state: "not_written", reason };
    writeChangeRecord(recordFile, out);
    return out;
  }
  let rejected: string | undefined;
  if (current !== undefined) {
    rejected = `${r.file}.rejected-${fileStamp(now)}`;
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
 * A pack's rollback: the folder as it is now moves to its backups' folder (`rejected-<time>`), then the old
 * folder moves back (none, for a first install). Renames within FUSHI's home: each one atomic. The folder
 * must then hash as the old version (or be gone, for a first install) before it is recorded `rolled_back`;
 * otherwise, or when a rename fails, it is recorded `rollback_failed` with what is where, and never throws.
 */
function rollbackPack(
  recordFile: string,
  r: ConfigChangeRecord,
  reason: string,
  now: Date,
): ConfigChangeRecord {
  let h: string | undefined;
  try {
    h = hashNow(r);
  } catch {}
  // A pack change's edit in its source folder goes with the version it made (owner decision 2026-12-11).
  const undo = undoSourceEdit(r);
  const withUndo = undo ? { sourceUndo: undo } : {};
  if (h === r.base) {
    const out: ConfigChangeRecord = { ...r, state: "not_written", reason, ...withUndo };
    writeChangeRecord(recordFile, out);
    return out;
  }
  let rejected: string | undefined;
  let error: string | undefined;
  try {
    if (existsSync(r.file)) {
      const keep = r.keep ?? `${r.file}.rejected`;
      mkdirSync(keep, { recursive: true, mode: 0o700 });
      rejected = join(keep, `rejected-${fileStamp(now)}`);
      renameSync(r.file, rejected);
    }
    if (r.backup !== null) {
      if (!existsSync(r.backup)) throw new Error(`the old version's folder ${r.backup} is gone`);
      renameSync(r.backup, r.file);
    }
  } catch (err) {
    error = (err as Error).message;
  }
  let restored: string | undefined;
  try {
    restored = r.backup === null ? (existsSync(r.file) ? "present" : undefined) : packDirHash(r.file);
  } catch (err) {
    error ??= (err as Error).message;
  }
  const back = r.backup === null ? restored === undefined : restored === r.base;
  const out: ConfigChangeRecord =
    error === undefined && back
      ? { ...r, state: "rolled_back", reason, ...(rejected ? { rejected } : {}), ...withUndo }
      : {
          ...r,
          state: "rollback_failed",
          reason,
          ...(rejected ? { rejected } : {}),
          failed: packRestoreProblem(r, error, rejected),
          ...withUndo,
        };
  writeChangeRecord(recordFile, out);
  return out;
}

/** What a failed pack rollback left where, in the owner's words. */
function packRestoreProblem(
  r: ConfigChangeRecord,
  error: string | undefined,
  rejected: string | undefined,
): string {
  let now: string;
  try {
    const h = existsSync(r.file) ? packDirHash(r.file) : undefined;
    now =
      h === undefined
        ? "no folder"
        : h === r.after
          ? "the new version"
          : h === r.base
            ? "the old version"
            : "neither version";
  } catch {
    now = "a folder that can't be read";
  }
  return [
    error ? `the restore failed (${error.slice(0, 200)})` : "the folder doesn't hash as the old version",
    `${r.file} now holds ${now}`,
    r.backup !== null
      ? `the old version is at ${existsSync(r.backup) ? r.backup : `${r.backup} (gone)`}`
      : "",
    rejected ? `the rejected version is at ${rejected}` : "",
  ]
    .filter((x) => x !== "")
    .join("; ");
}

/**
 * A pack swap cut off between its two renames (fushid stopped after the old folder moved to the backups and
 * before the new one moved in): no folder, the old one in the backups. The next start puts it back.
 */
export function interruptedSwap(r: ConfigChangeRecord): boolean {
  return r.target === "pack" && r.backup !== null && !existsSync(r.file) && existsSync(r.backup);
}

const INTERRUPTED =
  "the swap to the new version was cut off (FUSHI stopped after the old folder moved out and before the new one moved in)";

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
  if (interruptedSwap(r)) return rollbackChange(file, r, INTERRUPTED, o.now ?? new Date());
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
    // A swap cut off between its renames (countStart puts it back first; this start may not have counted).
    if (interruptedSwap(r)) {
      this.#record = r;
      this.#giveUp(INTERRUPTED);
      return undefined;
    }
    if (!this.#fileIsTheChange(r)) return undefined;
    this.#record = r;
    this.#o.log?.(
      `config: ${changeLabel(r)} change ${r.id} on trial; it holds after ${(this.#o.confirmMs ?? CONFIG_TRIAL_CONFIRM_MS) / 1000} s connected`,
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
    // A pack change whose new version never went in: its edit in the source folder goes too.
    const undo = st === "base" ? undoSourceEdit(r) : undefined;
    const ended: ConfigChangeRecord =
      st === "base"
        ? {
            ...r,
            state: "not_written",
            reason: "the file is still the one before the change",
            ...(undo ? { sourceUndo: undo } : {}),
          }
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
      rolled = {
        ...r,
        state: "rollback_failed",
        reason,
        failed: `the restore failed (${(err as Error).message.slice(0, 200)}); ${r.backup ? `the backup is at ${r.backup}` : "there was no backup"}`,
      };
      try {
        writeChangeRecord(this.#o.recordFile, rolled);
      } catch {}
    }
    this.#o.gaveUp(rolled);
  }
}
