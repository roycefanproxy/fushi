// The eval store (T17, docs/m0/walkthroughs/evals.md §2.1): everything under `~/.fushi/evals/`, written by
// fushid only (it is on the sessions' floor). Folders 0700, files 0600, owner-only.
//
//   capture/<id>/               historical captures, as the owner left them (never written here)
//   cases/<id>/case.yaml        cases; a live case's recordings move to cases/<id>/capture/ on Save
//   recordings/<date>/<episode>/NN-<tool>.json   live recordings not (yet) saved: 14 days, 1 GiB
//   runs/<run>/                 phase B's run folders
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CHAT_MESSAGE_RETENTION_MS } from "../registry/index.ts";
import { CASE_ID, type CaseFile, caseYaml, parseCase } from "./case.ts";

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;
/** Unsaved recordings are kept as long as `chat_messages` (14 days). */
export const RECORDING_RETENTION_MS = CHAT_MESSAGE_RETENTION_MS;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const RECORDING = /^(\d{2,})-[a-z][a-z0-9_]{0,63}\.json$/;
const RUN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

/** This machine's local date of `d`, `YYYY-MM-DD`: a recordings folder's name. */
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** An episode ID as a folder name: kept when safe, else its unsafe characters replaced. */
export function episodeFolder(episodeId: string): string {
  const s = episodeId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120);
  return s === "" || s.startsWith(".") ? `e_${s}` : s;
}

export interface RecordingFile {
  path: string;
  date: string;
  episode: string;
  name: string;
  bytes: number;
  mtimeMs: number;
}

export interface CaseSummary {
  caseId: string;
  title: string;
  status: "draft" | "ready";
  source: "capture" | "live";
  variants: string[];
  recordings: number;
  truth?: string;
}

export class EvalStoreError extends Error {
  override name = "EvalStoreError";
}

export class EvalStore {
  readonly dir: string;
  /** Unsaved recordings' total size, kept once counted; undefined after anything moved them. */
  #unsaved: number | undefined;
  /** The next recording number per episode folder. */
  readonly #numbers = new Map<string, number>();

  constructor(dir: string) {
    this.dir = dir;
  }

  get captureDir(): string {
    return join(this.dir, "capture");
  }
  get casesDir(): string {
    return join(this.dir, "cases");
  }
  get recordingsDir(): string {
    return join(this.dir, "recordings");
  }
  get runsDir(): string {
    return join(this.dir, "runs");
  }

  /** `dir` and every folder from the store's root down to it, made 0700. */
  ensure(dir: string): void {
    if (dir !== this.dir && !dir.startsWith(`${this.dir}/`))
      throw new EvalStoreError(`${dir} is outside evals/`);
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    let cur = dir;
    for (;;) {
      chmodSync(cur, DIR_MODE);
      if (cur === this.dir) break;
      cur = join(cur, "..");
    }
  }

  async #ensureAsync(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true, mode: DIR_MODE });
    this.ensure(dir);
  }

  // ---- Live recordings ----

  /** Writes one recording for `episodeId` on `date`; its name continues the episode's numbering. */
  async writeRecording(date: string, episodeId: string, tool: string, json: string): Promise<string> {
    const episode = episodeFolder(episodeId);
    const dir = join(this.recordingsDir, date, episode);
    await this.#ensureAsync(dir);
    const n = this.#nextNumber(episode);
    const path = join(dir, `${String(n).padStart(2, "0")}-${tool}.json`);
    await writeFile(path, json, { mode: FILE_MODE, flag: "wx" });
    if (this.#unsaved !== undefined) this.#unsaved += Buffer.byteLength(json, "utf8");
    return path;
  }

  #nextNumber(episode: string): number {
    let n = this.#numbers.get(episode);
    if (n === undefined) {
      n = 0;
      for (const f of this.recordings()) {
        if (f.episode !== episode) continue;
        n = Math.max(n, Number(RECORDING.exec(f.name)?.[1] ?? 0));
      }
    }
    this.#numbers.set(episode, n + 1);
    return n + 1;
  }

  /** Every unsaved recording, oldest first (by its date folder, then the time it was written). */
  recordings(): RecordingFile[] {
    const out: RecordingFile[] = [];
    for (const date of listDirs(this.recordingsDir).filter((d) => DATE.test(d)))
      for (const episode of listDirs(join(this.recordingsDir, date)))
        for (const name of listFiles(join(this.recordingsDir, date, episode))) {
          if (!RECORDING.test(name)) continue;
          const path = join(this.recordingsDir, date, episode, name);
          try {
            const st = statSync(path);
            out.push({ path, date, episode, name, bytes: st.size, mtimeMs: st.mtimeMs });
          } catch {}
        }
    return out.sort(
      (a, b) => a.date.localeCompare(b.date) || a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path, "en"),
    );
  }

  /** The unsaved recordings of one episode, in order. */
  recordingsOf(episodeId: string): RecordingFile[] {
    const episode = episodeFolder(episodeId);
    return this.recordings()
      .filter((f) => f.episode === episode)
      .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, "en"));
  }

  /** The unsaved recordings' total size in bytes. */
  unsavedBytes(): number {
    this.#unsaved ??= this.recordings().reduce((n, f) => n + f.bytes, 0);
    return this.#unsaved;
  }

  /** Deletes recording files (the oldest first, as given) and folders left empty. */
  remove(files: readonly RecordingFile[]): { files: number; bytes: number } {
    let n = 0;
    let bytes = 0;
    for (const f of files) {
      try {
        rmSync(f.path, { force: true });
        n++;
        bytes += f.bytes;
      } catch {}
    }
    this.#tidy();
    this.#unsaved = undefined;
    return { files: n, bytes };
  }

  /** Date folders older than the 14 days: deleted whole. */
  expire(now: Date): { folders: number; files: number } {
    const cutoff = localDate(new Date(now.getTime() - RECORDING_RETENTION_MS));
    let folders = 0;
    let files = 0;
    for (const date of listDirs(this.recordingsDir).filter((d) => DATE.test(d) && d < cutoff)) {
      const dir = join(this.recordingsDir, date);
      for (const ep of listDirs(dir)) files += listFiles(join(dir, ep)).length;
      rmSync(dir, { recursive: true, force: true });
      folders++;
    }
    if (folders > 0) this.#unsaved = undefined;
    return { folders, files };
  }

  /** `fushi eval forget --recordings [--before <date>]`: unsaved recordings written before `before`, or all. */
  forget(before?: Date): { files: number; bytes: number } {
    const all = this.recordings();
    const cut = before ? localDate(before) : undefined;
    return this.remove(cut === undefined ? all : all.filter((f) => f.date < cut));
  }

  #tidy(): void {
    for (const date of listDirs(this.recordingsDir)) {
      const dir = join(this.recordingsDir, date);
      for (const ep of listDirs(dir))
        if (listFiles(join(dir, ep)).length === 0 && listDirs(join(dir, ep)).length === 0)
          rmSync(join(dir, ep), { recursive: true, force: true });
      if (listDirs(dir).length === 0 && listFiles(dir).length === 0)
        rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- Cases ----

  /** The next case ID: after the highest under `capture/` and `cases/` (C01–C40 captured: C41). */
  nextCaseId(): string {
    let max = 0;
    for (const d of [...listDirs(this.captureDir), ...listDirs(this.casesDir)])
      if (CASE_ID.test(d)) max = Math.max(max, Number(d.slice(1)));
    return `C${String(max + 1).padStart(2, "0")}`;
  }

  caseDir(caseId: string): string {
    if (!CASE_ID.test(caseId)) throw new EvalStoreError(`"${caseId}" isn't a case ID (C followed by digits)`);
    return join(this.casesDir, caseId);
  }

  hasCase(caseId: string): boolean {
    return CASE_ID.test(caseId) && existsSync(join(this.caseDir(caseId), "case.yaml"));
  }

  readCase(caseId: string): CaseFile {
    const file = join(this.caseDir(caseId), "case.yaml");
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      throw new EvalStoreError(`no case ${caseId}`);
    }
    return parseCase(text);
  }

  /** Writes `case.yaml` (validated first), replacing the old one atomically. */
  writeCase(c: CaseFile): void {
    const dir = this.caseDir(c.id);
    this.ensure(dir);
    const text = caseYaml(c);
    const tmp = join(dir, `.case.yaml.${process.pid}.tmp`);
    writeFileSync600(tmp, text);
    renameSync(tmp, join(dir, "case.yaml"));
  }

  /** Moves the episode's unsaved recordings into `cases/<id>/capture/`; returns how many. */
  moveRecordings(episodeId: string, caseId: string): number {
    const files = this.recordingsOf(episodeId);
    if (files.length === 0) return 0;
    const to = join(this.caseDir(caseId), "capture");
    this.ensure(to);
    for (const f of files) renameSync(f.path, join(to, f.name));
    this.#tidy();
    this.#unsaved = undefined;
    return files.length;
  }

  /** The cases under `cases/`, by ID; a case.yaml that doesn't parse shows as a draft with the error. */
  listCases(): CaseSummary[] {
    const out: CaseSummary[] = [];
    for (const id of listDirs(this.casesDir)
      .filter((d) => CASE_ID.test(d))
      .sort(byCaseId)) {
      if (!existsSync(join(this.casesDir, id, "case.yaml"))) continue;
      out.push(this.summary(id));
    }
    return out;
  }

  summary(caseId: string): CaseSummary {
    let c: CaseFile;
    try {
      c = this.readCase(caseId);
    } catch (err) {
      return {
        caseId,
        title: `case.yaml doesn't validate: ${(err as Error).message.slice(0, 160)}`,
        status: "draft",
        source: "capture",
        variants: [],
        recordings: 0,
      };
    }
    return {
      caseId,
      title: c.title,
      status: c.status,
      source: c.source,
      variants: Object.keys(c.variants),
      recordings: this.recordingCount(c),
      ...(c.truth !== undefined ? { truth: c.truth } : {}),
    };
  }

  /** The JSON files in the case's `recordings` folder. */
  recordingCount(c: CaseFile): number {
    if (!c.recordings) return 0;
    const dir = join(this.dir, c.recordings);
    if (!dir.startsWith(`${this.dir}/`)) return 0;
    return listFiles(dir).filter((f) => f.endsWith(".json")).length;
  }

  /** `fushi eval delete <case>`: the case with its recordings, and its folder in every run. */
  deleteCase(caseId: string): { runs: number } {
    const dir = this.caseDir(caseId);
    if (!existsSync(dir)) throw new EvalStoreError(`no case ${caseId}`);
    rmSync(dir, { recursive: true, force: true });
    let runs = 0;
    for (const run of listDirs(this.runsDir)) {
      const inRun = join(this.runsDir, run, "cases", caseId);
      if (existsSync(inRun)) {
        rmSync(inRun, { recursive: true, force: true });
        runs++;
      }
    }
    return { runs };
  }

  // ---- Runs (phase B) ----

  /** The run folders, oldest first (their names start with the run's time). */
  runs(): string[] {
    return listDirs(this.runsDir).filter((d) => RUN.test(d));
  }

  runDir(run: string): string {
    if (!RUN.test(run)) throw new EvalStoreError(`"${run}" isn't a run folder's name`);
    return join(this.runsDir, run);
  }

  /** Writes a file under a run folder (0600, its folders 0700), replacing an older one. */
  writeRunFile(run: string, rel: string, text: string): string {
    if (rel.split("/").some((p) => p === "" || p === "." || p === ".."))
      throw new EvalStoreError(`bad run file ${rel}`);
    const path = join(this.runDir(run), rel);
    this.ensure(join(path, ".."));
    writeFileSync600(path, text);
    return path;
  }

  /** A run's JSON file, or undefined when it is missing or doesn't parse. */
  readRunJson<T>(run: string, rel: string): T | undefined {
    try {
      return JSON.parse(readFileSync(join(this.runDir(run), rel), "utf8")) as T;
    } catch {
      return undefined;
    }
  }

  /** The case's recordings folder (`recordings`, relative to evals/), or undefined. */
  caseRecordingsDir(c: CaseFile): string | undefined {
    if (!c.recordings) return undefined;
    const dir = join(this.dir, c.recordings);
    return dir.startsWith(`${this.dir}/`) ? dir : undefined;
  }

  /**
   * `fushi eval fill`: one recording into the folder the case reads its recordings from (its `recordings`:
   * a historical case's `capture/<id>/`, a live case's `cases/<id>/capture/`), numbered after the ones there.
   */
  writeCaseRecording(c: CaseFile, tool: string, json: string): string {
    const dir = this.caseRecordingsDir(c) ?? join(this.caseDir(c.id), "capture");
    this.ensure(dir);
    let n = 0;
    for (const f of listFiles(dir)) n = Math.max(n, Number(/^(\d+)-/.exec(f)?.[1] ?? 0));
    const path = join(dir, `${String(n + 1).padStart(2, "0")}-${tool}.json`);
    writeFileSync(path, json, { mode: FILE_MODE, flag: "wx" });
    return path;
  }

  /** `fushi eval delete --run <run>`: one run folder. */
  deleteRun(run: string): void {
    if (!RUN.test(run)) throw new EvalStoreError(`"${run}" isn't a run folder's name`);
    const dir = join(this.runsDir, run);
    if (!existsSync(dir)) throw new EvalStoreError(`no run ${run}`);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A new file, 0600 (a mode applies only to a file the write creates, so a leftover is removed first). */
function writeFileSync600(path: string, text: string): void {
  rmSync(path, { force: true });
  writeFileSync(path, text, { mode: FILE_MODE, flag: "wx" });
}

function byCaseId(a: string, b: string): number {
  return Number(a.slice(1)) - Number(b.slice(1));
}

function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function listFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}
