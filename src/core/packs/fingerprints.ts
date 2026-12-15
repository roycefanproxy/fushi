// CLI fingerprints and version drift (skills and packs, owner decision 2026-11-14; version drift, owner
// decision 2026-12-01). Manifest tools run programs from PATH or absolute paths, and those change outside
// FUSHI: a CLI that updates itself can change its flags and break a tool silently. For each distinct program
// the loaded packs' tools run as `command[0]`, fushid records its resolved path, a sha256 of the file (the
// binary, or a script CLI's entry file) and its version, read by a probe (`--version`, or the pack's
// `versionArgs`; its output read by `versions.ts`, or the pack's `versionPattern`) run in the runner's
// sandbox with no network and a short timeout. An interpreter running a pinned source script
// (`python3 -I {source:…}/x.py`) isn't tracked for that tool: the source's pin covers the script. When the
// hash or the version changes, the owner is told once (the once store, slot `program:<program>`), an audit
// row is written, and `fushi doctor` warns for a week; a pack's `expect` range turns a version outside it
// into a doctor warning. Checked at each pack load, hourly and on `daemon.programCheck`. Nothing is ever
// blocked: it only reports.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { memoryNotices, type OnceNotices } from "../audit/once.ts";
import { runProbe } from "../manifests/run.ts";
import type { RunnerSandbox } from "../manifests/sandbox.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import { CHANGE_WARN_DAYS, changeWords, parseRange, satisfies, versionOf } from "../manifests/versions.ts";
import type { SpawnOptions, SpawnResult } from "../process/spawn.ts";
import { type Db, fingerprint, recordFingerprint, type ToolFingerprint } from "../registry/index.ts";
import type { Secrets } from "../secrets/file.ts";
import { Serial } from "../util/serial.ts";
import type { ProgramSetting, ScriptRef } from "./load.ts";

/** Where `program` resolves on `path` (a bare name), or the program itself (absolute); real path. */
export function resolveProgram(program: string, path: string | undefined): string | undefined {
  const candidates = isAbsolute(program)
    ? [program]
    : program.includes("/")
      ? []
      : (path ?? "")
          .split(delimiter)
          .filter((d) => d !== "")
          .map((d) => join(d, program));
  for (const c of candidates) {
    try {
      const st = statSync(c);
      if (st.isFile() && (st.mode & 0o111) !== 0) return realpathSync(c);
    } catch {}
  }
  return undefined;
}

/** The probe's arguments when the pack sets none. */
export const DEFAULT_VERSION_ARGS: readonly string[] = ["--version"];
/** How long a version probe may run. */
export const PROBE_TIMEOUT_MS = 5000;
/** How many probes run at once. */
const PROBES_AT_ONCE = 4;

export interface FingerprintChange {
  program: string;
  path: string;
  before: string;
  after: string;
  fromVersion?: string;
  toVersion?: string;
  tools: string[];
}

/** One program as `daemon.status` and `daemon.programCheck` report it. */
export interface ProgramReport {
  program: string;
  /** Its resolved real path; absent when it isn't found. */
  path?: string;
  /** The version recorded: this check's, or the last one read when this probe failed. */
  version?: string;
  /** Why this check read no version (a timeout, an exit code, nothing printed). */
  versionError?: string;
  sha256?: string;
  /** When this path, hash and version were first recorded. */
  since?: string;
  /** The tools that run it (an interpreter's tools that run a pinned script left out). */
  tools: string[];
  /** The last change of hash or version. */
  change?: { at: string; fromVersion?: string; toVersion?: string; fromSha256: string; toSha256: string };
  /** The packs' expected ranges; `inRange` absent when the version can't be compared. */
  expected?: Array<{ pack: string; range: string; inRange?: boolean }>;
  /** Why it isn't checked now: not found on fushid's PATH, its file unreadable. */
  problem?: string;
}

export interface ProgramCheck {
  checkedAt: Date;
  programs: ProgramReport[];
  /** The changes this check told the owner about. */
  changes: FingerprintChange[];
}

export interface ToolFingerprintsOptions {
  db: Db;
  audit: {
    write(row: { actor: string; kind: string; decision: string; refs?: Record<string, unknown> }): void;
  };
  /** The owner's DM (one line per change). */
  notify: (text: string) => void;
  /** The owner's once-notices (src/core/audit/once.ts): one notice per change, across restarts. */
  notices?: OnceNotices;
  /** fushid's PATH (tools resolve their program on it, and probes run with it). */
  path?: () => string | undefined;
  now?: () => Date;
  /** The loaded secrets, kept from a probe as from a tool. */
  secrets?: () => Secrets;
  /** The sandbox probes run in (src/core/manifests/run.ts `runProbe`); default this platform's runner's. */
  sandbox?: RunnerSandbox;
  /** The owner's home and FUSHI's runtime home, which a probe reads, runs from and writes in as a tool does. */
  homes: { home: string; fushiHome: string };
  /**
   * The owner's PATH as an owner session gets it (src/core/manifests/run.ts `RunOptions.ownerPath`), read at
   * each probe: a probe writes in none of its folders, as a tool doesn't. Required, as `homes` is.
   */
  ownerPath: () => string | undefined;
  /** fushid's log, for a path the probe's sandbox leaves out (src/core/manifests/run.ts `RunOptions.log`). */
  log?: (message: string) => void;
  /** How long a probe may run; default PROBE_TIMEOUT_MS. */
  probeTimeoutMs?: number;
  /** Tests only: replaces the probe's child process spawn. */
  spawn?: (argv: readonly string[], options: SpawnOptions) => Promise<SpawnResult>;
}

/** What a pack load gives the check. */
export interface ProgramSource {
  tools: readonly ToolSpec[];
  /** Tools that run a pinned source script: their interpreter isn't tracked for them. */
  scripts?: readonly Pick<ScriptRef, "tool">[];
  programs?: readonly ProgramSetting[];
}

interface Program {
  program: string;
  tools: string[];
  env: Set<string>;
  /** Its tools' `credentials`: a probe reads them as they do (`gh` reads its `hosts.yml` as it starts). */
  credentials: Set<string>;
  versionArgs: readonly string[];
  /** The pack's `versionPattern`: how the probe's output is read; the default reading when absent. */
  versionPattern?: string;
  expected: Array<{ pack: string; range: string }>;
}

/** The programs a load's tools run, each with what its probe needs. */
export function programsOf(src: ProgramSource): Program[] {
  const pinned = new Set((src.scripts ?? []).map((s) => s.tool));
  const by = new Map<string, Program>();
  for (const t of src.tools) {
    const program = t.command[0];
    if (!program || pinned.has(t.name)) continue;
    let p = by.get(program);
    if (!p) {
      p = {
        program,
        tools: [],
        env: new Set(),
        credentials: new Set(),
        versionArgs: DEFAULT_VERSION_ARGS,
        expected: [],
      };
      by.set(program, p);
    }
    p.tools.push(t.name);
    for (const e of t.env) p.env.add(e);
    for (const c of t.credentials ?? []) p.credentials.add(c);
  }
  const argsSet = new Set<string>();
  for (const s of src.programs ?? []) {
    const p = by.get(s.program);
    if (!p) continue;
    // The first pack that sets the probe's arguments wins, and the first that sets its pattern; every
    // pack's range is checked.
    if (s.versionArgs && !argsSet.has(s.program)) {
      p.versionArgs = s.versionArgs;
      argsSet.add(s.program);
    }
    if (s.versionPattern !== undefined && p.versionPattern === undefined) p.versionPattern = s.versionPattern;
    if (s.expect) p.expected.push({ pack: s.pack, range: s.expect });
  }
  for (const p of by.values()) p.tools.sort();
  return [...by.values()].sort((a, b) => (a.program < b.program ? -1 : 1));
}

/** Whether `version` is outside `range`: false also when either can't be read. */
function outside(version: string | undefined, range: string): boolean | undefined {
  const parsed = parseRange(range);
  if (version === undefined || "problem" in parsed) return undefined;
  const ok = satisfies(version, parsed.range);
  return ok === undefined ? undefined : !ok;
}

/** Records each manifest program's path, hash and version, and tells the owner once when one changed. */
export class ToolFingerprints {
  readonly #o: ToolFingerprintsOptions;
  readonly #notices: OnceNotices;
  readonly #abort = new AbortController();
  readonly #hashes = new Map<string, { key: string; sha: string }>();
  readonly #serial = new Serial();
  /** A check queued and not started yet: a later call joins it, with the newer load. */
  #pending: { src: ProgramSource; done: Promise<ProgramCheck> } | undefined;
  #last: ProgramCheck | undefined;
  #closed = false;

  constructor(o: ToolFingerprintsOptions) {
    this.#o = o;
    this.#notices = o.notices ?? memoryNotices();
  }

  /** The last check, for `daemon.status`; undefined before the first. */
  last(): ProgramCheck | undefined {
    return this.#last;
  }

  /** Stops: a running probe is killed, and no later check touches the registry. */
  close(): void {
    this.#closed = true;
    this.#abort.abort();
  }

  /**
   * Checks every program `src`'s tools run, after any check already running; calls that come while one
   * waits join it (a start's loads and reloads make one check).
   */
  check(src: ProgramSource): Promise<ProgramCheck> {
    if (this.#pending) {
      this.#pending.src = src;
      return this.#pending.done;
    }
    const pending = { src } as { src: ProgramSource; done: Promise<ProgramCheck> };
    pending.done = this.#serial.run(() => {
      if (this.#pending === pending) this.#pending = undefined;
      return this.#check(pending.src);
    });
    this.#pending = pending;
    return pending.done;
  }

  async #check(src: ProgramSource): Promise<ProgramCheck> {
    const now = this.#o.now?.() ?? new Date();
    if (this.#closed) return this.#last ?? { checkedAt: now, programs: [], changes: [] };
    const programs = programsOf(src);
    const results: Array<{ report: ProgramReport; change?: FingerprintChange }> = [];
    for (let i = 0; i < programs.length && !this.#closed; i += PROBES_AT_ONCE) {
      const batch = programs.slice(i, i + PROBES_AT_ONCE);
      // Probes run side by side; the registry is written one program at a time, in order.
      const probed = await Promise.all(batch.map((p) => this.#read(p)));
      for (const [j, p] of batch.entries()) {
        if (this.#closed) break;
        results.push(this.#record(p, probed[j] as Read, now));
      }
    }
    const check: ProgramCheck = {
      checkedAt: now,
      programs: results.map((r) => r.report),
      changes: results.flatMap((r) => (r.change ? [r.change] : [])),
    };
    if (!this.#closed) this.#last = check;
    return check;
  }

  /** The program's path, hash and version as they are now. */
  async #read(p: Program): Promise<Read> {
    const path = resolveProgram(p.program, this.#path());
    if (!path) return { problem: "not found on fushid's PATH" };
    const sha = this.#hash(path);
    if (sha === undefined) return { path, problem: "its file can't be read" };
    return { path, sha, ...(await this.#probe(p)) };
  }

  #record(p: Program, r: Read, now: Date): { report: ProgramReport; change?: FingerprintChange } {
    const base: ProgramReport = { program: p.program, tools: p.tools };
    if (r.sha === undefined || r.path === undefined)
      return { report: { ...base, ...(r.path ? { path: r.path } : {}), problem: r.problem ?? "unknown" } };
    const { path, sha } = r;
    const was = fingerprint(this.#o.db, p.program);
    const slot = `program:${p.program}`;
    let change: FingerprintChange | undefined;
    if (!was) {
      recordFingerprint(this.#o.db, {
        program: p.program,
        path,
        sha256: sha,
        at: now,
        ...(r.version !== undefined ? { version: r.version } : {}),
      });
      this.#o.audit.write({
        actor: "fushid",
        kind: "tools.fingerprint",
        decision: "recorded",
        refs: { program: p.program, path, sha256: sha, ...(r.version ? { version: r.version } : {}) },
      });
      // The first record is the baseline: nothing to tell.
      this.#notices.claim(slot, `${sha}|${r.version ?? ""}`);
    } else {
      // A probe that failed keeps the recorded version: a slow start isn't a change.
      const version = r.version ?? was.version;
      const versionChanged =
        r.version !== undefined && was.version !== undefined && r.version !== was.version;
      if (was.sha256 !== sha || versionChanged) {
        const told = this.#notices.claim(slot, `${sha}|${version ?? ""}`);
        recordFingerprint(this.#o.db, {
          program: p.program,
          path,
          sha256: sha,
          at: now,
          ...(r.version !== undefined ? { version: r.version } : {}),
          change: {
            at: now,
            previous: {
              sha256: was.sha256,
              path: was.path,
              ...(was.version ? { version: was.version } : {}),
            },
          },
          // Kept for a fushid older than the once store, which tells a hash it hasn't noted.
          ...(told ? { notifiedSha: sha } : {}),
        });
        const c: FingerprintChange = {
          program: p.program,
          path,
          before: was.sha256,
          after: sha,
          ...(was.version !== undefined ? { fromVersion: was.version } : {}),
          ...(version !== undefined ? { toVersion: version } : {}),
          tools: p.tools,
        };
        this.#o.audit.write({
          actor: "fushid",
          kind: "tools.fingerprint",
          decision: "changed",
          refs: { ...c, told },
        });
        if (told) {
          change = c;
          this.#o.notify(this.#notice(c, p));
        }
      } else if (was.path !== path || (r.version !== undefined && was.version === undefined)) {
        // Moved (the same file), or its first version read: recorded quietly, still since the same day.
        recordFingerprint(this.#o.db, {
          program: p.program,
          path,
          sha256: sha,
          at: new Date(was.recordedAt),
          ...(r.version !== undefined ? { version: r.version } : {}),
        });
        if (was.path !== path)
          this.#o.audit.write({
            actor: "fushid",
            kind: "tools.fingerprint",
            decision: "moved",
            refs: { program: p.program, from: was.path, to: path, sha256: sha },
          });
        this.#notices.claim(slot, `${sha}|${version ?? ""}`);
      }
    }
    const rec = fingerprint(this.#o.db, p.program) as ToolFingerprint;
    const report: ProgramReport = {
      ...base,
      path,
      sha256: sha,
      ...(rec.version !== undefined ? { version: rec.version } : {}),
      ...(r.error !== undefined ? { versionError: r.error } : {}),
      since: rec.recordedAt,
    };
    if (rec.changedAt && rec.previous)
      report.change = {
        at: rec.changedAt,
        ...(rec.previous.version !== undefined ? { fromVersion: rec.previous.version } : {}),
        ...(rec.version !== undefined ? { toVersion: rec.version } : {}),
        fromSha256: rec.previous.sha256,
        toSha256: rec.sha256,
      };
    if (p.expected.length > 0)
      report.expected = p.expected.map((e) => {
        const out = outside(rec.version, e.range);
        return { ...e, ...(out !== undefined ? { inRange: !out } : {}) };
      });
    return { report, ...(change ? { change } : {}) };
  }

  #notice(c: FingerprintChange, p: Program): string {
    const words = changeWords({
      fromVersion: c.fromVersion,
      toVersion: c.toVersion,
      fromSha256: c.before,
      toSha256: c.after,
    });
    return [
      `\`${c.program}\` changed ${words} (${c.path}). Tools that run it: ${c.tools.join(", ")}.`,
      ...p.expected
        .filter((e) => outside(c.toVersion, e.range) === true)
        .map((e) => `That version is outside what pack ${e.pack} expects (${e.range}).`),
      `Check they still work: a CLI that updates itself can change its flags. Nothing is blocked; \`fushi doctor\` lists the change for ${CHANGE_WARN_DAYS} days.`,
    ].join(" ");
  }

  #path(): string | undefined {
    return this.#o.path ? this.#o.path() : process.env.PATH;
  }

  /** The file's sha256, hashed again only when its inode, size or mtime moved. */
  #hash(path: string): string | undefined {
    try {
      const st = statSync(path, { bigint: true });
      const key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
      const known = this.#hashes.get(path);
      if (known?.key === key) return known.sha;
      const sha = createHash("sha256").update(readFileSync(path)).digest("hex");
      this.#hashes.set(path, { key, sha });
      return sha;
    } catch {
      return undefined;
    }
  }

  async #probe(p: Program): Promise<{ version?: string; error?: string }> {
    const timeoutMs = this.#o.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    const argv = [p.program, ...p.versionArgs];
    const shown = argv.join(" ");
    let r: Awaited<ReturnType<typeof runProbe>>;
    try {
      r = await runProbe(argv, {
        homes: this.#o.homes,
        ownerPath: this.#o.ownerPath(),
        ...(this.#o.log ? { log: this.#o.log } : {}),
        secrets: this.#o.secrets?.() ?? new Map(),
        timeoutMs,
        env: [...p.env],
        ...(p.credentials.size > 0 ? { credentials: [...p.credentials] } : {}),
        signal: this.#abort.signal,
        baseEnv: { ...process.env, PATH: this.#path() ?? "" },
        killGraceMs: 500,
        ...(this.#o.sandbox ? { sandbox: this.#o.sandbox } : {}),
        ...(this.#o.spawn ? { spawn: this.#o.spawn } : {}),
      });
    } catch (err) {
      return { error: `${shown} failed: ${(err as Error).message}` };
    }
    if ("refused" in r) return { error: `${shown} was refused: ${r.refused}` };
    const ran = r.ran;
    if (ran.timedOut) return { error: `${shown} timed out after ${timeoutMs} ms` };
    if (ran.error !== undefined) return { error: `${shown} could not start: ${ran.error}` };
    if (ran.exitCode !== 0)
      return { error: `${shown} exited with ${ran.exitCode ?? ran.signal ?? "a signal"}` };
    const version = versionOf(
      ran.stdout.text.trim() !== "" ? ran.stdout.text : ran.stderr.text,
      p.versionPattern,
    );
    if (version !== undefined) return { version };
    return {
      error:
        p.versionPattern === undefined
          ? `${shown} printed nothing`
          : `${shown} printed nothing versionPattern matches`,
    };
  }
}

/** A program as one check read it. */
interface Read {
  path?: string;
  sha?: string;
  version?: string;
  error?: string;
  problem?: string;
}
