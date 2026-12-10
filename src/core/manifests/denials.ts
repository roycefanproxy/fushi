// The word of macOS's sandbox on a call's denials (owner decision 2026-12-10), read only during a diagnosis
// or around a watched call. Every runner profile names its call and rule in each deny's message (./sandbox.ts
// `denyTag`), and the denial's line carries that message: `Sandbox: <name>(<pid>) deny(<n>) <op> <target>`, a
// newline, then `fushi:<nonce> <tag>` (probed 2026-12-10, macOS 26). The line comes from one of two writers,
// never both (probed 2026-12-10/11, 32 of 32 runs): the kernel itself (process 0, as the Sandbox extension),
// or sandboxd, to which the kernel hands a program's first denials (two or so in a few minutes, for a program
// that isn't the system's own); sandboxd then writes a violation report that starts with the same two lines,
// as root, under `com.apple.sandbox.reporting`, and the kernel writes no line. A CLI called now and then (the
// incident's: a node launcher, a native binary, its keyring library's `security` in a forked child) has
// nearly every denial reported by sandboxd, so a reader that took only the kernel's lines saw none of them.
// Neither writer's lines are kept for `log show` in full (the kernel's not at all, sandboxd's throttled), so a
// diagnosis starts a `log stream` of its own (`openDenialStream`), waits for its header (the stream is attached
// once it prints "Filtering the log data"; a denial made before it was caught 6 times in 10, after it 20 in
// 20), re-runs the tool, takes that run's nonce's lines and stops the stream. A call of a tool FUSHI can't
// otherwise diagnose (no `check`, not safe to run again) gets a stream of its own the same way, around the call
// itself (`config.yaml` `toolHealth.captureCalls`, default on). A stream keeps only the nonces it was told to
// expect (each try's, before its child starts) and drops every other line as it arrives. No reader runs between
// calls. A reader left by a fushid killed hard (no exit hook ran) is stopped at the next start
// (`sweepLeftoverStreams`).
//
// A line that came is the sandbox's: only the kernel (process 0) writes as the Sandbox extension, and only root's
// sandboxd writes as /usr/libexec/sandboxd (a copy a tool or the owner runs isn't root); a nonce is new for each
// try, so it is this call's and this rule's. sandboxd's report goes on with fields of its own (`Process:` and
// the rest), none of which is read. A line that didn't come proves nothing: the probes lost about 1 line in 10
// when only the kernel's were read. The stream is a child in its own process group, stopped when the diagnosis
// ends, when its header doesn't come, and when fushid exits.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type StreamingChild, spawnProcess, spawnStreaming } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";
import { DENY_TAGS, type DenyTag, TAG_NONCE } from "./sandbox.ts";

/** One denial the sandbox reported for a tagged profile (the kernel's line, or sandboxd's report). */
export interface Denial {
  nonce: string;
  tag: DenyTag;
  /** The operation, e.g. `mach-lookup`, `file-read-data`, `process-exec*`, `network-outbound`. */
  op: string;
  /** What it was denied: a path, a service name, `remote:*:443`; bounded, never shown to a session. */
  target: string;
}

const HEAD = /^(?:\d+ duplicate reports? for )?Sandbox: .*?\(\d+\) deny\(\d+\) (\S+)(?: (.*))?$/s;
const MESSAGE = /^fushi:([0-9a-f]{12}) ([a-z-]+)$/;
const TARGET_MAX = 512;

/**
 * A kernel Sandbox line's denial (or the same two lines at the head of sandboxd's report: `reportHead`), or
 * undefined when it isn't one of FUSHI's tagged lines. The message is the last line that starts `fushi:`; the
 * target is everything between the operation and it (a path may hold spaces or a newline), bounded.
 */
export function parseDenial(eventMessage: string): Denial | undefined {
  const i = eventMessage.lastIndexOf("\nfushi:");
  if (i < 0) return undefined;
  const head = HEAD.exec(eventMessage.slice(0, i));
  if (!head) return undefined;
  const msg = MESSAGE.exec((eventMessage.slice(i + 1).split("\n")[0] ?? "").trim());
  if (!msg) return undefined;
  const tag = msg[2] as DenyTag;
  if (!DENY_TAGS.includes(tag)) return undefined;
  return {
    nonce: msg[1] as string,
    tag,
    op: head[1] as string,
    target: (head[2] ?? "").slice(0, TARGET_MAX),
  };
}

/** Where sandboxd is: its violation reports are written by root's copy of it, there. */
export const SANDBOXD = "/usr/libexec/sandboxd";
const REPORTING = { subsystem: "com.apple.sandbox.reporting", category: "violation" };
/**
 * The kernel's two lines at the head of sandboxd's report: up to the first tag line that its own `Process:`
 * field follows. A target can't move that end later (a tag line in it comes earlier), and one that ends it
 * early carries a nonce no call expects, so its line is dropped.
 */
const REPORT_HEAD = /^([\s\S]*?\nfushi:[0-9a-f]{12} [a-z-]+)\nProcess: /;

/**
 * One ndjson record of `log stream`: a denial when it is the kernel's tagged Sandbox line, or sandboxd's
 * violation report of one (`reportHead`).
 */
export function denialOfRecord(line: string): Denial | undefined {
  let j: unknown;
  try {
    j = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof j !== "object" || j === null) return undefined;
  const r = j as {
    processID?: unknown;
    userID?: unknown;
    processImagePath?: unknown;
    senderImagePath?: unknown;
    subsystem?: unknown;
    category?: unknown;
    eventMessage?: unknown;
  };
  if (typeof r.eventMessage !== "string") return undefined;
  // The kernel: no process can write a line as process 0 through the Sandbox extension.
  if (r.processID === 0 && typeof r.senderImagePath === "string" && r.senderImagePath.endsWith("/Sandbox"))
    return parseDenial(r.eventMessage);
  // sandboxd's report: root's sandboxd, in its own reporting subsystem (a copy run by anyone else isn't root).
  if (
    r.userID === 0 &&
    r.processImagePath === SANDBOXD &&
    r.senderImagePath === SANDBOXD &&
    r.subsystem === REPORTING.subsystem &&
    r.category === REPORTING.category
  ) {
    const head = REPORT_HEAD.exec(r.eventMessage)?.[1];
    return head === undefined ? undefined : parseDenial(head);
  }
  return undefined;
}

/** The kernel's lines (process 0, the Sandbox extension). */
const KERNEL_LINES = 'processID == 0 AND senderImagePath ENDSWITH "/Sandbox"';
/** sandboxd's violation reports. */
const SANDBOXD_REPORTS = `processImagePath == "${SANDBOXD}" AND subsystem == "${REPORTING.subsystem}" AND category == "${REPORTING.category}"`;

/** The `log stream` filter: the kernel's Sandbox lines and sandboxd's violation reports that carry one of FUSHI's tags. */
export const STREAM_PREDICATE = `((${KERNEL_LINES}) OR (${SANDBOXD_REPORTS})) AND eventMessage CONTAINS "fushi:"`;
/** The filter v0.3.29 ran (the kernel's lines only): a reader it left is this install's too (`leftoverStreams`). */
const PREVIOUS_PREDICATE = `${KERNEL_LINES} AND eventMessage CONTAINS "fushi:"`;

/** A per-install reader ID: 16 lower-case hex characters. */
export const READER_ID = /^[0-9a-f]{16}$/;

/**
 * This install's filter: `STREAM_PREDICATE` and a clause none of its lines fails (the kernel's carry no
 * subsystem, sandboxd's its own), naming this install's reader ID, so a reader's command line is this install's
 * alone (`leftoverStreams`).
 */
export function streamPredicate(id?: string, base: string = STREAM_PREDICATE): string {
  if (id === undefined) return base;
  if (!READER_ID.test(id)) throw new Error("bad reader id");
  return `${base} AND subsystem != "fushi.${id}"`;
}

/** A reader's argv: what `openDenialStream` runs (`log` may be a test's stand-in). */
export function streamArgv(id?: string, log: string = LOG): string[] {
  return [log, "stream", "--style", "ndjson", "--predicate", streamPredicate(id)];
}

/** A reader's own command line, as `ps` shows it. */
export function streamCommand(id?: string): string {
  return streamArgv(id).join(" ");
}

/** This install's readers' command lines: this release's, and the previous release's (left before an upgrade). */
function streamCommands(id: string): string[] {
  return [
    streamCommand(id),
    [LOG, "stream", "--style", "ndjson", "--predicate", streamPredicate(id, PREVIOUS_PREDICATE)].join(" "),
  ];
}

/**
 * The live readers' pids, in a file in FUSHI's home (`readers.json`), and this install's reader ID
 * (`reader.id`, made once): what the next start's sweep (`sweepLeftoverStreams`) may stop, and nothing else.
 */
export class ReaderRecord {
  readonly id: string;
  readonly #file: string;
  readonly #pids = new Set<number>();

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const idFile = join(dir, "reader.id");
    let id = "";
    try {
      id = readFileSync(idFile, "utf8").trim();
    } catch {}
    if (!READER_ID.test(id)) {
      id = randomBytes(8).toString("hex");
      writeFileSync(idFile, `${id}\n`, { mode: 0o600 });
    }
    this.id = id;
    this.#file = join(dir, "readers.json");
  }

  /** The pids a previous fushid recorded (its readers still running when it died). */
  recorded(): Set<number> {
    try {
      const v = JSON.parse(readFileSync(this.#file, "utf8")) as unknown;
      return new Set(Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x) && x > 1) : []);
    } catch {
      return new Set();
    }
  }

  add(pid: number): void {
    this.#pids.add(pid);
    this.#write();
  }

  remove(pid: number): void {
    if (this.#pids.delete(pid)) this.#write();
  }

  /** After the start's sweep: only this process's readers are recorded. */
  reset(): void {
    this.#write();
  }

  #write(): void {
    const tmp = `${this.#file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify([...this.#pids]), { mode: 0o600 });
      renameSync(tmp, this.#file);
    } catch {}
  }
}
export const LOG = "/usr/bin/log";
/** How long a stream may take to print its header before the diagnosis goes on without it. */
export const ATTACH_TIMEOUT_MS = 3000;
/**
 * How long a call waits for its own stream's header before it runs without one (owner decision 2026-12-10:
 * a broken stream never blocks a call). The header came 25-40 ms after spawn in the probes.
 */
export const CALL_ATTACH_MS = 750;
/** How long after a run ends its lines are waited for (they came ≤1 ms after the child's exit, probed). */
export const LINES_GRACE_MS = 50;
/** The most denials kept for one nonce. */
const PER_NONCE = 64;

/**
 * An open stream for one diagnosis or one call: it keeps the lines of the nonces it was told to expect,
 * each (tag, op, target) once, and drops every other line as it arrives, unread past its nonce: another
 * process's or another call's line is never stored, logged or audited.
 */
export interface DenialStream {
  /** Keep `nonce`'s lines from now on (a try's nonce, told before its child starts: run.ts `tagged`). */
  expect(nonce: string): void;
  /** The denials seen for `nonce` so far, each (tag, op, target) once; none for a nonce not expected. */
  take(nonce: string): Denial[];
  /** Stops the stream's process group. Idempotent. */
  close(): void;
}

/**
 * Opens a stream, or says why there is none (not macOS, `log` refused, no header in `attachMs`, default
 * `ATTACH_TIMEOUT_MS`).
 */
export type OpenDenialStream = (
  signal?: AbortSignal,
  attachMs?: number,
) => Promise<DenialStream | { unavailable: string }>;

/** Live streams, stopped if fushid exits while one is open. */
const open = new Set<StreamingChild>();
let exitHook = false;

/** The real stream: `log stream` in its own process group, filtered to FUSHI's tagged kernel lines. */
export function openDenialStream(
  o: {
    secrets?: () => Secrets;
    log?: string;
    platform?: NodeJS.Platform;
    /** This install's reader ID and its record of live readers' pids (`ReaderRecord`). */
    record?: Pick<ReaderRecord, "id" | "add" | "remove">;
  } = {},
) {
  return async (
    signal?: AbortSignal,
    attachMs = ATTACH_TIMEOUT_MS,
  ): Promise<DenialStream | { unavailable: string }> => {
    if ((o.platform ?? process.platform) !== "darwin")
      return { unavailable: "no kernel log on this platform" };
    if (!exitHook) {
      exitHook = true;
      process.once("exit", () => {
        for (const c of open) c.kill("SIGKILL");
      });
    }
    const stop = new AbortController();
    let child: StreamingChild;
    try {
      child = spawnStreaming(streamArgv(o.record?.id, o.log), {
        env: { kind: "allowlist" },
        secrets: o.secrets?.() ?? new Map(),
        signal: stop.signal,
        killGraceMs: 500,
      });
    } catch (err) {
      return { unavailable: `log stream didn't start: ${(err as Error).message}` };
    }
    open.add(child);
    const pid = child.pid;
    if (pid !== undefined) o.record?.add(pid);
    const seen = new Map<string, Map<string, Denial>>();
    const expected = new Set<string>();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      stop.abort();
      open.delete(child);
    };
    child.once("exit", () => {
      open.delete(child);
      if (pid !== undefined) o.record?.remove(pid);
    });
    const onAbort = () => close();
    signal?.addEventListener("abort", onAbort, { once: true });
    let buf = "";
    let header: () => void = () => {};
    const attached = new Promise<void>((r) => {
      header = r;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      // Bounded: a line over 64 KB isn't one of ours.
      if (buf.length > 65_536 && !buf.includes("\n")) buf = "";
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.startsWith("Filtering the log data")) {
          header();
          continue;
        }
        // Not one of this stream's own nonces: dropped before it is even parsed.
        let ours = false;
        for (const n of expected) if (line.includes(n)) ours = true;
        if (!ours) continue;
        const d = denialOfRecord(line);
        if (!d || !expected.has(d.nonce)) continue;
        const mine = seen.get(d.nonce) ?? new Map<string, Denial>();
        if (mine.size >= PER_NONCE) continue;
        mine.set(`${d.tag} ${d.op} ${d.target}`, d);
        seen.set(d.nonce, mine);
      }
    });
    child.stdout.on("error", () => {});
    const gone = new Promise<string>((r) => {
      child.once("exit", (code) => r(`log stream ended (${code ?? "signal"})`));
      child.once("error", (err) => r(`log stream failed: ${err.message}`));
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((r) => {
      timer = setTimeout(() => r(`log stream printed no header in ${attachMs} ms`), attachMs);
    });
    const outcome = await Promise.race([attached.then(() => undefined), gone, late]);
    clearTimeout(timer);
    if (outcome !== undefined || signal?.aborted) {
      close();
      signal?.removeEventListener("abort", onAbort);
      return { unavailable: signal?.aborted ? "stopped" : (outcome ?? "stopped") };
    }
    return {
      expect: (nonce) => {
        if (TAG_NONCE.test(nonce)) expected.add(nonce);
      },
      take: (nonce) => [...(seen.get(nonce)?.values() ?? [])],
      close: () => {
        signal?.removeEventListener("abort", onAbort);
        close();
      },
    };
  };
}

/**
 * Readers a fushid killed hard (SIGKILL: no exit hook runs) left behind, from `ps -axo pid=,ppid=,uid=,command=`:
 * this user's, adopted by launchd (ppid 1), running exactly this install's reader command (`streamCommand`
 * with its ID, or the previous release's filter with it), and recorded by the fushid that started them
 * (`recorded`). Anything else, a reader the owner
 * started with the same filter included, is left alone. Such a leftover would end by itself at its next
 * matching line (its pipe is gone); fushid stops it at start instead (`sweepLeftoverStreams`).
 */
export function leftoverStreams(
  psText: string,
  uid: number,
  id: string,
  recorded: ReadonlySet<number>,
): number[] {
  const commands = streamCommands(id);
  const out: number[] = [];
  for (const line of psText.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    if (Number(m[2]) !== 1 || Number(m[3]) !== uid || !recorded.has(pid)) continue;
    if (!commands.includes((m[4] as string).trim())) continue;
    out.push(pid);
  }
  return out;
}

/** At fushid's start: stops this install's recorded readers a killed fushid left; returns their pids. */
export async function sweepLeftoverStreams(o: {
  record: Pick<ReaderRecord, "id" | "recorded" | "reset">;
  platform?: NodeJS.Platform;
}): Promise<number[]> {
  if ((o.platform ?? process.platform) !== "darwin" || process.getuid === undefined) return [];
  const recorded = o.record.recorded();
  let text = "";
  try {
    const r = await spawnProcess(["/bin/ps", "-axo", "pid=,ppid=,uid=,command="], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 5000,
      capture: { bytes: 8 * 1_048_576 },
    });
    text = r.stdout.text;
  } catch {
    return [];
  }
  const pids = recorded.size === 0 ? [] : leftoverStreams(text, process.getuid(), o.record.id, recorded);
  for (const pid of pids)
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  o.record.reset();
  return pids;
}

/** Whether `nonce` has a nonce's shape. */
export const isNonce = (nonce: string): boolean => TAG_NONCE.test(nonce);
