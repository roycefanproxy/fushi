// A session's whole process tree (safeguards §4 step 4, the kill; and every other path that ends a session's
// process: a stop, the kill switch, a kill, an episode's close, a shutdown). fushid starts each Claude Code
// process in a process group of its own, but the CLI starts each Bash command, foreground or background, in
// a new group of its own (the `[mac]` probe, test/taint-kill.test.ts): killing the CLI's group leaves them
// running, reparented to init. So before the CLI is closed or killed, the groups of every descendant of it
// are listed, and killed with it. Listed first: once the CLI is gone, its commands are init's and can't be
// told apart from anyone else's.
//
// What a command left behind once it returned isn't under the CLI any more (a loop backgrounded with `&`,
// reparented to launchd): the run's tag and its recorded process groups find it (`RunProcesses`, below).
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { killProcessGroup } from "./spawn.ts";

/** One process: its pid, its parent and its group. */
export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
}

/** `ps -A -o pid=,ppid=,pgid=` read into rows (lines it can't read are left out). */
export function parseProcessTable(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid !== undefined && Number.isInteger(ppid) && pgid) rows.push({ pid, ppid, pgid });
  }
  return rows;
}

/** `ps` gets this long, so a close or a shutdown never hangs on it. */
const PS_TIMEOUT_MS = 2_000;

/** One tag listing (`readTags`) and the bounded table read right after it, for the tagged processes' pass. */
interface TagListing {
  tags: Map<number, string[]>;
  members: MemberRow[];
}

/**
 * The listings one sweep shares (`sweep`), each taken at its first close that needs it. Set only while the
 * sweep runs; each close keeps it (`endStragglers`), since its later passes run after the sweep returned.
 */
interface Share {
  /** The tree walks' table (`processTable`). */
  rows?: ProcessRow[];
  /** The recorded groups' first pass. */
  members?: { rows: MemberRow[] | undefined };
  /** The tagged processes' SIGTERM pass, and their SIGKILL pass after the grace. */
  term?: Promise<TagListing | undefined>;
  kill?: Promise<TagListing | undefined>;
}
let shared: Share | undefined;

/**
 * The process table now (one `ps`, bounded), or the one the running `sweep` took; empty when `ps` can't
 * say, which `log` hears. Synchronous, so a close can list a session's commands before it closes the CLI.
 */
export function processTable(log?: (message: string) => void): ProcessRow[] {
  if (shared) {
    shared.rows ??= freshTable(log);
    return shared.rows;
  }
  return freshTable(log);
}

function freshTable(log?: (message: string) => void): ProcessRow[] {
  const r = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid="], {
    encoding: "utf8",
    timeout: PS_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin" },
  });
  if (r.status === 0 && typeof r.stdout === "string") return parseProcessTable(r.stdout);
  log?.(
    `ps failed (${r.error?.message ?? (r.signal ? `signal ${r.signal}` : `exit ${r.status}`)}): a session's commands may outlive it`,
  );
  return [];
}

/**
 * Runs `fn` with one process table for every close in it (a shutdown's, the kill switch's), so `ps` runs
 * once however many sessions close, and so do their sweeps' listings (`endStragglers`): one of each kind
 * for the first pass, one pair of tag listings for the SIGKILL pass. Each close stops its CLI first
 * (SIGSTOP), so nothing it lists starts new commands meanwhile.
 */
export function sweep<T>(fn: () => T): T {
  if (shared) return fn();
  shared = {};
  try {
    return fn();
  } finally {
    shared = undefined;
  }
}

/**
 * The descendants of `root` in `table`, and their process groups other than `root`'s own (the CLI's, killed
 * with it) and fushid's (`own`'s), never 0 or 1.
 */
export function descendants(
  root: number,
  table: readonly ProcessRow[],
  own: number = process.pid,
): { groups: number[]; pids: number[] } {
  const ownGroup = table.find((r) => r.pid === own)?.pgid;
  const rootGroup = table.find((r) => r.pid === root)?.pgid ?? root;
  const children = new Map<number, ProcessRow[]>();
  for (const r of table) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r]);
  const pids: number[] = [];
  const groups = new Set<number>();
  const seen = new Set<number>([root]);
  const stack = [root];
  while (stack.length > 0) {
    const p = stack.pop() as number;
    for (const c of children.get(p) ?? []) {
      if (seen.has(c.pid) || c.pid === own) continue;
      seen.add(c.pid);
      pids.push(c.pid);
      if (c.pgid > 1 && c.pgid !== ownGroup && c.pgid !== rootGroup) groups.add(c.pgid);
      stack.push(c.pid);
    }
  }
  return { groups: [...groups], pids };
}

/** The groups and pids `descendants` found, SIGKILLed (one that is gone already is skipped). */
export function killListed(found: { groups: readonly number[]; pids: readonly number[] }): void {
  for (const g of found.groups) killProcessGroup(g);
  for (const p of found.pids) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
}

/** What runs under `pid` now: its descendants and their groups (none when `ps` can't say). */
export function under(
  pid: number | undefined,
  log?: (message: string) => void,
): { groups: number[]; pids: number[] } {
  if (pid === undefined) return { groups: [], pids: [] };
  try {
    return descendants(pid, processTable(log));
  } catch (err) {
    log?.(`the process tree under ${pid} wasn't listed: ${(err as Error).message}`);
    return { groups: [], pids: [] };
  }
}

/** Pauses (SIGSTOP) or resumes (SIGCONT) one process; false when it is gone. */
export function signal(pid: number | undefined, sig: "SIGSTOP" | "SIGCONT"): boolean {
  if (pid === undefined || pid <= 1) return false;
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
}

/**
 * SIGKILLs `child` with every process it started, whatever group they made for themselves: the groups and
 * pids under it listed first, then its own group killed, then those. `approved`: the approved shells'
 * groups (`RunProcesses.approvedGroups`, decision 10), left alone (`sparingApproved`).
 */
export function killTree(
  child: { pid?: number | undefined; kill(signal: NodeJS.Signals): unknown },
  log?: (message: string) => void,
  approved: Iterable<number> = [],
): void {
  // Paused first: it starts nothing new while its tree is listed.
  signal(child.pid, "SIGSTOP");
  const found = sparingApproved(under(child.pid, log), approved, log);
  child.kill("SIGKILL");
  killListed(found);
}

/** What `ps` says of one process: when it started, its group and its program. */
export interface ProcessInfo {
  startMs: number;
  pgid: number;
  command: string;
}

/** `ps -o lstart=,pgid=,comm= -p <pid>` of one process (bounded), or undefined when it is gone. */
export function processInfo(pid: number): ProcessInfo | undefined {
  const r = spawnSync("/bin/ps", ["-o", "lstart=,pgid=,comm=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: PS_TIMEOUT_MS,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  if (r.status !== 0 || typeof r.stdout !== "string") return undefined;
  // `Fri Nov 20 17:28:00 2026  4242 /path/to/claude`
  const m = /^\s*(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(\d+)\s+(.*)$/.exec(r.stdout.trim());
  if (!m) return undefined;
  const startMs = Date.parse(m[1] as string);
  return Number.isNaN(startMs)
    ? undefined
    : { startMs, pgid: Number(m[2]), command: (m[3] as string).trim() };
}

/**
 * Whether the process now holding `pid` is still the CLI the last fushid started at `startedAt` (fushid's
 * start, killing what a crash left): it leads its own group, it started no later than then (`ps` gives
 * seconds), and it is Claude Code. Anything else may be an unrelated process that reused the pid: left
 * alone. Why not, or undefined when it is.
 */
export function notThatCli(
  pid: number,
  startedAt: string | undefined,
  info: ProcessInfo | undefined,
): string | undefined {
  if (!info) return "it is gone";
  if (info.pgid !== pid) return `it doesn't lead its own process group (${info.pgid})`;
  const at = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
  if (Number.isNaN(at)) return "its start isn't recorded";
  if (info.startMs > at + 1_000) return "it started after that CLI did: another process has the pid";
  if (!/claude/i.test(info.command)) return `it isn't Claude Code (${info.command.slice(0, 80)})`;
  return undefined;
}

// ---- A session's run: its tag, its commands' process groups, and the sweep (safeguards §4 step 4, §8) ----
//
// A Bash command that backgrounds a loop with `&` and returns leaves the loop reparented to launchd, in the
// group of the command's shell, which is gone: the tree walk above can't find it. Two signals can:
// - **The run's process groups.** Every Bash command the guard allows starts with the gate line
//   (`gateLine`): its shell stops itself, and the run lists the groups under the CLI, its own among them,
//   before it resumes it. So each command's group is known before the command runs, and what it
//   backgrounds stays in that group (no job control) unless it leaves it (`setsid`).
// - **The run's tag.** Every process a run starts inherits `RUN_VAR` from the CLI's environment, and
//   macOS `ps -E` shows the environment of the owner's own processes. Whether it shows Apple's platform
//   binaries' (`/bin/sh`, zsh, `sleep`, `curl`) depends on the version: macOS 26 leaves it out, even for
//   `ps`, which runs as root, so a shell loop there shows no tag; older versions show it. A node, python or
//   Go program shows it on both. Nothing here relies on either: a tag that shows is ended, one that doesn't
//   is the recorded group's to find.
// The sweep (`endStragglers`) ends both. The groups come from a small listing no process can make large
// (`memberTable`: pids, groups and ages, never a command line); the tags from the `ps -E` listing, read as
// a stream (`readTags`), and only added to what the groups give. A listing that fails makes the sweep
// incomplete, never quietly empty: its caller keeps the records and tries again (fail closed).

/** The variable every process of a session's run carries: set in the CLI's environment, inherited. */
export const RUN_VAR = "FUSHI_RUN";

/** A run's tag: the persona's scope (`runScope`), a dot, 128 random bits in hex. */
const TAG = /^[0-9a-f]{16}\.[0-9a-f]{32}$/;

/**
 * The part of every run tag of one FUSHI home's persona, and of no other: fushid's start sweeps leftovers
 * by it, so another persona's processes (or another home's, a test's) never match.
 */
export function runScope(home: string, persona: string): string {
  return createHash("sha256")
    .update(`${resolve(home)}\0${persona}`)
    .digest("hex")
    .slice(0, 16);
}

/** A new run's tag: unguessable, so nothing outside the run carries it by chance. */
export function newRunTag(scope: string): string {
  const tag = `${scope}.${randomBytes(16).toString("hex")}`;
  if (!TAG.test(tag)) throw new Error(`not a run scope: ${scope}`);
  return tag;
}

/** `ps`'s `etime` (`[[dd-]hh:]mm:ss`) in milliseconds, or undefined. */
export function parseEtime(s: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s);
  if (!m) return undefined;
  const [d, h, mi, se] = [m[1], m[2], m[3], m[4]].map((x) => Number(x ?? 0)) as [
    number,
    number,
    number,
    number,
  ];
  return (((d * 24 + h) * 60 + mi) * 60 + se) * 1000;
}

/** A process as the sweep sees it: its pid, parent, group and start (from `etime`, to the second). */
export interface MemberRow extends ProcessRow {
  startMs: number;
}

/** `ps -A -o pid=,ppid=,pgid=,etime=` read into rows (lines it can't read are left out). */
export function parseMemberTable(text: string, now: number = Date.now()): MemberRow[] {
  const rows: MemberRow[] = [];
  for (const line of text.split("\n")) {
    const [pid, ppid, pgid, etime] = line.trim().split(/\s+/);
    const age = parseEtime(etime ?? "");
    const row = { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid) };
    if (row.pid > 0 && Number.isInteger(row.ppid) && row.pgid > 0 && age !== undefined)
      rows.push({ ...row, startMs: now - age });
  }
  return rows;
}

/**
 * Every process now, with its group and start: one bounded `ps` whose rows hold numbers only, so no command
 * line or environment can make it large (a few dozen bytes a process, a few thousand processes). Undefined
 * when `ps` fails, which `log` hears: the sweep is then incomplete.
 */
export function memberTable(log?: (message: string) => void): MemberRow[] | undefined {
  const r = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid=,etime="], {
    encoding: "utf8",
    timeout: PS_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  if (r.status === 0 && typeof r.stdout === "string") return parseMemberTable(r.stdout);
  log?.(`ps failed (${r.error?.message ?? (r.signal ? `signal ${r.signal}` : `exit ${r.status}`)})`);
  return undefined;
}

/**
 * Parses `ps -A -o pid=,uid=,stat=` into live non-zombie PIDs owned by `uid`.
 * On macOS/XNU, root-owned `<defunct>` zombie processes (`stat` starting with `Z`) can still answer
 * `kill(pid, 0) == 0` from inside a Seatbelt sandbox, so filtering to `uid` and non-`Z` is required (W1).
 */
export function parseLiveOwnPids(text: string, uid: number): number[] {
  const pids: number[] = [];
  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const rowUid = Number(parts[1]);
    const stat = parts[2] ?? "";
    if (Number.isInteger(pid) && pid > 1 && rowUid === uid && stat !== "" && !stat.startsWith("Z")) {
      pids.push(pid);
    }
  }
  return pids;
}

/**
 * Non-blocking list of live non-zombie PIDs owned by the current user (`ps -A -o pid=,uid=,stat=`),
 * used by the `run_checks` in-sandbox supervisor verification loop (W1). Returns `undefined` on failure so
 * callers fail closed.
 */
export async function liveOwnPidsAsync(
  timeoutMs: number = PS_TIMEOUT_MS,
  uid: number = process.getuid?.() ?? -1,
): Promise<number[] | undefined> {
  if (uid < 0) return undefined;
  const chunks: Buffer[] = [];
  let total = 0;
  const maxBytes = 16 * 1024 * 1024;
  const ok = await streamPs(
    ["-A", "-o", "pid=,uid=,stat="],
    (c) => {
      if (total < maxBytes) {
        const take = c.subarray(0, maxBytes - total);
        chunks.push(take);
        total += take.length;
      }
    },
    timeoutMs,
  );
  if (!ok) return undefined;
  return parseLiveOwnPids(Buffer.concat(chunks).toString("utf8"), uid);
}

/** This machine's last boot (ms), or undefined: a record from before it is no process's now. */
export function bootTimeMs(): number | undefined {
  try {
    if (process.platform === "darwin") {
      const r = spawnSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 2_000 });
      const sec = /sec = (\d+)/.exec(typeof r.stdout === "string" ? r.stdout : "")?.[1];
      return sec === undefined ? undefined : Number(sec) * 1000;
    }
    const sec = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
    return sec === undefined ? undefined : Number(sec) * 1000;
  } catch {
    return undefined;
  }
}

// -- The tags, read as a stream --

/**
 * One `ps -o pid=,command=` listing read a chunk at a time, a line at a time, never holding a line whole:
 * each line's pid, then its bytes in pieces, then its end. A line that doesn't start with a pid is skipped.
 */
class Lines {
  #state: "head" | "body" | "skip" = "head";
  #head = "";
  readonly on: { start(pid: number): boolean; body(piece: Buffer): void; end(): void };
  constructor(on: Lines["on"]) {
    this.on = on;
  }

  push(chunk: Buffer): void {
    let i = 0;
    while (i < chunk.length) {
      if (this.#state === "head") {
        const c = chunk[i] as number;
        i++;
        if (c === 0x0a) {
          this.#head = "";
          continue;
        }
        this.#head += String.fromCharCode(c);
        if (/^ *\d+ $/.test(this.#head)) this.#state = this.on.start(Number(this.#head)) ? "body" : "skip";
        else if (!/^ *\d*$/.test(this.#head)) this.#state = "skip";
        continue;
      }
      const nl = chunk.indexOf(0x0a, i);
      const stop = nl === -1 ? chunk.length : nl;
      if (this.#state === "body" && stop > i) this.on.body(chunk.subarray(i, stop));
      if (nl === -1) return;
      if (this.#state === "body") this.on.end();
      this.#state = "head";
      this.#head = "";
      i = nl + 1;
    }
  }
}

/** ` FUSHI_RUN=<16hex>.<32hex>` delimited on both sides; `CARRY` keeps a match split across chunks whole. */
const TAG_WORD = new RegExp(` ${RUN_VAR}=([0-9a-f]{16}\\.[0-9a-f]{32})(?=[ \\n])`, "g");
const CARRY = RUN_VAR.length + 60;

/**
 * The run tags in each process's environment, from `ps -Aww -o pid=,command=` (`plain`, fed first) and the
 * same with `-E` (`withEnv`), fed in chunks of any size. `-E` appends the environment after the command
 * line, so a process's environment is what its `-E` line has beyond its plain one: compared by length and
 * hash, so a command line of any length costs time, never memory, and a tag in a command line (`grep
 * FUSHI_RUN=…`) is never read as one. `ps` writes one line per process (it escapes a newline in an argument
 * or a value as `\012`), and a process whose command line differs between the two (it exec'd meanwhile)
 * shows no tag.
 */
export class TagScan {
  readonly #plain = new Map<number, { len: number; digest: string }>();
  readonly tags = new Map<number, string[]>();
  readonly #plainLines: Lines;
  readonly #envLines: Lines;

  constructor() {
    let pid = 0;
    let len = 0;
    let hash = createHash("sha256");
    this.#plainLines = new Lines({
      start: (p) => {
        pid = p;
        len = 0;
        hash = createHash("sha256");
        return true;
      },
      body: (piece) => {
        len += piece.length;
        hash.update(piece);
      },
      end: () => {
        this.#plain.set(pid, { len, digest: hash.digest("hex") });
      },
    });
    let want: { len: number; digest: string } | undefined;
    let left = 0;
    let envHash = createHash("sha256");
    let env = "";
    let first = true;
    let found: string[] = [];
    const scan = (text: string) => {
      env = `${env}${text}`;
      for (const m of env.matchAll(TAG_WORD)) if (!found.includes(m[1] as string)) found.push(m[1] as string);
      env = env.slice(-CARRY);
    };
    this.#envLines = new Lines({
      start: (p) => {
        want = this.#plain.get(p);
        if (!want) return false;
        pid = p;
        left = want.len;
        envHash = createHash("sha256");
        env = "";
        first = true;
        found = [];
        return true;
      },
      body: (piece) => {
        const take = Math.min(left, piece.length);
        if (take > 0) envHash.update(piece.subarray(0, take));
        left -= take;
        const rest = piece.subarray(take);
        if (rest.length === 0) return;
        if (first && rest[0] !== 0x20) found = ["\0"];
        first = false;
        scan(rest.toString("latin1"));
      },
      end: () => {
        scan("\n");
        if (left === 0 && envHash.digest("hex") === want?.digest && !found.includes("\0") && found.length > 0)
          this.tags.set(pid, found);
      },
    });
  }

  plain(chunk: Buffer | string): void {
    this.#plainLines.push(typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk);
  }

  withEnv(chunk: Buffer | string): void {
    this.#envLines.push(typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk);
  }
}

/** How long one tag listing may take: a machine full of long command lines makes it slow, never large. */
const TAG_READ_TIMEOUT_MS = 15_000;

function streamPs(args: string[], feed: (chunk: Buffer) => void, timeoutMs: number): Promise<boolean> {
  return new Promise((done) => {
    const child = spawn("/bin/ps", args, {
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (c: Buffer) => feed(c));
    child.on("error", () => {
      clearTimeout(timer);
      done(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done(code === 0);
    });
  });
}

/**
 * The run tags `ps -E` shows, by pid (`TagScan`): two streamed listings, bounded in time. Empty off macOS
 * (no tag is read there, which isn't a failure); undefined when a listing failed or took too long.
 */
export async function readTags(
  log?: (message: string) => void,
  timeoutMs: number = TAG_READ_TIMEOUT_MS,
): Promise<Map<number, string[]> | undefined> {
  if (process.platform !== "darwin") return new Map();
  const scan = new TagScan();
  const cols = ["-Aww", "-o", "pid=,command="];
  const ok =
    (await streamPs(cols, (c) => scan.plain(c), timeoutMs)) &&
    (await streamPs(["-E", ...cols], (c) => scan.withEnv(c), timeoutMs));
  if (ok) return scan.tags;
  log?.("ps -E failed or took too long: the run's tags weren't read");
  return undefined;
}

/**
 * The command lines of `pids` (`ps -ww -o pid=,command= -p …`), each its first `maxBytes` bytes (`cut`: it
 * had more): read as a stream, so a long one costs time, never memory. Undefined when the listing failed or
 * took too long; a pid that is gone is left out.
 */
export async function commandLines(
  pids: readonly number[],
  maxBytes = 4_096,
  timeoutMs: number = PS_TIMEOUT_MS,
): Promise<Map<number, { line: string; cut: boolean }> | undefined> {
  const out = new Map<number, { line: string; cut: boolean }>();
  const wanted = new Set(pids.filter((p) => Number.isInteger(p) && p > 0));
  if (wanted.size === 0) return out;
  let pid = 0;
  let kept: Buffer[] = [];
  let size = 0;
  let cut = false;
  const lines = new Lines({
    start: (p) => {
      pid = p;
      kept = [];
      size = 0;
      cut = false;
      return wanted.has(p);
    },
    body: (piece) => {
      const take = piece.subarray(0, Math.max(0, maxBytes - size));
      if (take.length < piece.length) cut = true;
      if (take.length === 0) return;
      kept.push(Buffer.from(take));
      size += take.length;
    },
    end: () => {
      out.set(pid, { line: Buffer.concat(kept).toString("utf8"), cut });
    },
  });
  const ok = await streamPs(
    ["-ww", "-o", "pid=,command=", "-p", [...wanted].join(",")],
    (c) => lines.push(c),
    timeoutMs,
  );
  // `ps -p` lists those still there; it exits 1 when none is (or, cut short by the time limit, part of them).
  return ok || out.size > 0 ? out : undefined;
}

// -- The sweep --

/**
 * A process group a run's command made: when the run recorded it, and when a listing last saw a process in
 * it (ms). A run drops a group the moment a listing sees it empty, so while it is recorded its pgid has
 * been that group's all along.
 */
export interface RecordedGroup {
  pgid: number;
  at: number;
  seen?: number;
  /**
   * When the owner was first asked about it (fushid's start: a leaderless group left too long to judge, on
   * the leftover card, ../sessions/leftovers.ts): its 24 hours count from then, across restarts.
   */
  asked?: number;
}

/** What a sweep ends: processes by pid and groups by pgid. */
export interface Stragglers {
  pids: number[];
  groups: number[];
}

/**
 * What a sweep selects: what it ends, and the recorded groups it can't judge (`ambiguous`: at fushid's
 * start, leaderless and not seen alive within the crash window), which it neither ends nor forgets.
 */
export interface Selection extends Stragglers {
  ambiguous: number[];
}

/** Which processes a sweep ends. */
export interface SweepSpec {
  /** A process carrying a tag this accepts is the run's (one run's tag; at start, the persona's scope). */
  tagged: (tag: string) => boolean;
  /** The groups the run's commands made (`RunProcesses.groups`), or what a crashed fushid left recorded. */
  groups?: () => readonly RecordedGroup[];
  /** Left alone: the CLI and its own group, when the process stays (the kill switch, a soft close). */
  spare?: { pid?: number | undefined; pgid?: number | undefined };
  /** Groups never ended: the shells the owner approved to outlive the session (decision 10). */
  spareGroups?: () => Iterable<number>;
  /**
   * fushid's start, after a crash: a leaderless recorded group is ended only if it was seen alive within
   * `ms` before `at`, fushid's start. While fushid was down nobody watched it empty, so past that its pgid
   * may be someone else's: it is ambiguous (`Selection.ambiguous`), for the owner to decide. Judged against
   * the start, never the time of a retry, so a sweep tried again later decides every group the same way.
   */
  crashWindow?: { ms: number; at: number };
}

/** `ps` gives start times to the second, and `etime` rounds. */
const PID_REUSE_SLACK_MS = 2_000;
/**
 * The start's crash window (`SweepSpec.crashWindow`): launchd starts fushid again within seconds, and a
 * pgid comes back only after the pid space wraps (about 100,000 processes), which takes far longer.
 */
export const CRASH_WINDOW_MS = 5 * 60_000;

/**
 * The stragglers in `members` (the bounded table) and `tags` (`readTags`): the processes carrying an
 * accepted tag, their groups, and the recorded groups that still have a member. Never `own` (fushid) or its
 * group, never pid or group 0 or 1, never what `spare` or `spareGroups` names. A recorded group is skipped
 * when a process now holds its leader's pid but started after the group was recorded (a reused pid). A
 * leaderless one is always ended within a live run (its record was dropped had it ever been seen empty);
 * at start, only if it was seen within the crash window (`crashWindow`), else it is `ambiguous`.
 */
export function stragglers(
  members: readonly MemberRow[],
  tags: ReadonlyMap<number, readonly string[]>,
  spec: SweepSpec,
  own: number = process.pid,
): Selection {
  const ownGroup = members.find((r) => r.pid === own)?.pgid;
  const kept = new Set(spec.spareGroups?.() ?? []);
  const spared = (pgid: number) =>
    pgid <= 1 || pgid === ownGroup || pgid === spec.spare?.pgid || kept.has(pgid);
  const pids = new Set<number>();
  const groups = new Set<number>();
  const ambiguous = new Set<number>();
  for (const r of members) {
    if (r.pid <= 1 || r.pid === own || r.pid === spec.spare?.pid || spared(r.pgid)) continue;
    if (!(tags.get(r.pid) ?? []).some((t) => spec.tagged(t))) continue;
    pids.add(r.pid);
    groups.add(r.pgid);
  }
  const window = spec.crashWindow;
  for (const g of spec.groups?.() ?? []) {
    if (spared(g.pgid) || groups.has(g.pgid)) continue;
    const inIt = members.filter((r) => r.pgid === g.pgid && r.pid !== own);
    if (inIt.length === 0) continue;
    const leader = inIt.find((r) => r.pid === g.pgid);
    if (leader && leader.startMs > g.at + PID_REUSE_SLACK_MS) continue;
    if (!leader && window && window.at - (g.seen ?? g.at) > window.ms) ambiguous.add(g.pgid);
    else groups.add(g.pgid);
  }
  for (const g of groups) ambiguous.delete(g);
  return { pids: [...pids], groups: [...groups], ambiguous: [...ambiguous] };
}

/** How long the stragglers get after SIGTERM before SIGKILL. */
export const STRAGGLER_GRACE_MS = 500;

/** Signals every group and pid in `found` (one that is gone already is skipped). */
function signalAll(found: Stragglers, sig: NodeJS.Signals): void {
  for (const g of found.groups) {
    try {
      process.kill(-g, sig);
    } catch {
      // Gone already.
    }
  }
  for (const p of found.pids) {
    try {
      process.kill(p, sig);
    } catch {
      // Gone already.
    }
  }
}

/** What a sweep did: what it signalled, and whether every listing it needed worked. */
export interface SweepResult {
  ended: Stragglers;
  /** False: a listing failed, so something may be left: the caller keeps its records and tries again. */
  complete: boolean;
  /**
   * The recorded groups its first listing found it couldn't judge (`Selection.ambiguous`), left running;
   * undefined when that listing failed.
   */
  ambiguous?: number[];
}

/** A sweep under way: it settles after its SIGKILL passes (or at once when nothing was found). */
export interface Sweep {
  done: Promise<SweepResult>;
}

/** What a sweep reads; tests pass their own. */
export interface SweepReads {
  members(log?: (message: string) => void): MemberRow[] | undefined;
  tags(log?: (message: string) => void): Promise<Map<number, string[]> | undefined>;
  /** Atomic kernel check (`kill(-pgid, 0)`); defaults to `groupAlive` when omitted. */
  groupAlive?(pgid: number): boolean;
}

/**
 * Whether any process we can signal still holds process group `pgid` (`kill(-pgid, 0)`). Unlike `ps`, which
 * walks the process list unlocked and can miss a relay whose generation forks and exits mid-listing, this
 * checks the kernel's process-group membership atomically. Returns false on ESRCH (gone) and EPERM (another
 * user's group we couldn't signal anyway).
 */
export function groupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The real listings. Inside `sweep` its closes share them (`endStragglers`). */
const PS_READS: SweepReads = { members: memberTable, tags: readTags, groupAlive };
/** Re-reads of `ps` when `groupAlive` still sees a recorded group absent from a non-atomic listing. */
const MISSED_GROUP_REREADS = 2;

const later = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });

/**
 * Ends a run's stragglers (`stragglers`) in two halves that never wait for each other. The recorded groups,
 * from the bounded table: SIGTERM (and SIGCONT, so a stopped one gets it) now, synchronously, and SIGKILL
 * after `graceMs`, with the table read again. The tagged processes, from the streamed `-E` listings, which
 * a machine full of long command lines makes slow: the same, counted from when they are found. A listing
 * that fails (or keeps missing a recorded group that `groupAlive` still sees alive in the kernel, as a
 * non-atomic `ps` can mid-handoff of a relay) leaves the rest to run and makes the sweep incomplete. Inside
 * `sweep`, every close in it reads the same listings: the recorded groups' first table, the tagged
 * processes' SIGTERM pass and their SIGKILL pass (all its closes' tagged processes are found at once, so
 * their graces end together).
 */
export function endStragglers(
  spec: SweepSpec,
  log?: (message: string) => void,
  graceMs: number = STRAGGLER_GRACE_MS,
  reads: SweepReads = PS_READS,
): Sweep {
  // The running sweep's listings, kept: its SIGKILL passes run after it returned.
  const share = shared;
  const none = new Map<number, string[]>();
  const isAlive = reads.groupAlive ?? groupAlive;
  let complete = true;
  const ended: Stragglers = { pids: [], groups: [] };
  const add = (s: Stragglers) => {
    for (const p of s.pids) if (!ended.pids.includes(p)) ended.pids.push(p);
    for (const g of s.groups) if (!ended.groups.includes(g)) ended.groups.push(g);
  };
  /**
   * Recorded groups absent from `members` that the kernel still reports alive (`isAlive`). A non-atomic `ps`
   * can walk past a relay whose generation forked and exited mid-listing; re-reading catches it, and failing
   * closed if it stays missing keeps the record for the next retry.
   */
  const missed = (
    members: readonly MemberRow[],
    candidates: readonly RecordedGroup[],
    handled: ReadonlySet<number>,
  ): RecordedGroup[] => {
    const own = process.pid;
    const ownGroup = members.find((r) => r.pid === own)?.pgid;
    const kept = new Set(spec.spareGroups?.() ?? []);
    const spared = (pgid: number) =>
      pgid <= 1 || pgid === ownGroup || pgid === spec.spare?.pgid || kept.has(pgid);
    const present = new Set<number>();
    for (const r of members) if (r.pid !== own) present.add(r.pgid);
    const aliveCache = new Map<number, boolean>();
    const out: RecordedGroup[] = [];
    for (const g of candidates) {
      if (spared(g.pgid) || handled.has(g.pgid) || present.has(g.pgid)) continue;
      let up = aliveCache.get(g.pgid);
      if (up === undefined) {
        up = isAlive(g.pgid);
        aliveCache.set(g.pgid, up);
      }
      if (up) out.push(g);
    }
    return out;
  };
  const recorded = (
    sig: NodeJS.Signals,
    firstPass = false,
    alreadyKilled: ReadonlySet<number> = new Set(),
  ): Selection | undefined => {
    let members: MemberRow[] | undefined;
    if (firstPass && share) {
      share.members ??= { rows: reads.members(log) };
      members = share.members.rows;
    } else members = reads.members(log);
    if (!members) {
      complete = false;
      return undefined;
    }
    const s = stragglers(members, none, spec, process.pid);
    signalAll(s, sig);
    const handled = new Set<number>([...alreadyKilled, ...s.groups, ...s.ambiguous]);
    let pending = missed(members, spec.groups?.() ?? [], handled);
    for (let i = 0; i < MISSED_GROUP_REREADS && pending.length > 0; i++) {
      const again = reads.members(log);
      if (!again) {
        complete = false;
        return s;
      }
      const extra = stragglers(again, none, { ...spec, groups: () => pending }, process.pid);
      signalAll(extra, sig);
      for (const g of extra.groups) {
        handled.add(g);
        if (!s.groups.includes(g)) s.groups.push(g);
        const idx = s.ambiguous.indexOf(g);
        if (idx >= 0) s.ambiguous.splice(idx, 1);
      }
      for (const g of extra.ambiguous) {
        handled.add(g);
        if (!s.groups.includes(g) && !s.ambiguous.includes(g)) s.ambiguous.push(g);
      }
      pending = missed(again, pending, handled);
    }
    if (pending.length > 0) {
      const ids = [...new Set(pending.map((g) => g.pgid))];
      log?.(`recorded groups ${ids.join(", ")} were alive but missing from ps`);
      complete = false;
    }
    return s;
  };
  const listTags = async (): Promise<TagListing | undefined> => {
    const tags = await reads.tags(log);
    const members = tags && tags.size > 0 ? reads.members(log) : [];
    return tags && members ? { tags, members } : undefined;
  };
  const tagged = async (sig: NodeJS.Signals): Promise<Stragglers | undefined> => {
    const pass = sig === "SIGKILL" ? "kill" : "term";
    if (share) share[pass] ??= listTags();
    const l = await (share?.[pass] ?? listTags());
    if (!l) return undefined;
    const s = stragglers(l.members, l.tags, { ...spec, groups: () => [] }, process.pid);
    signalAll(s, sig);
    return s;
  };
  let first: Selection | undefined;
  try {
    first = recorded("SIGTERM", true);
    if (first) {
      add(first);
      signalAll(first, "SIGCONT");
    } else complete = false;
  } catch (err) {
    log?.(`a session's stragglers weren't listed: ${(err as Error).message}`);
    complete = false;
  }
  const groupsHalf = (async () => {
    if (!first || first.groups.length === 0) return;
    await later(graceMs);
    signalAll(first, "SIGKILL");
    const k = recorded("SIGKILL", false, new Set(first.groups));
    if (k) add(k);
    else complete = false;
  })();
  const tagsHalf = (async () => {
    const t = await tagged("SIGTERM");
    if (!t) {
      complete = false;
      return;
    }
    add(t);
    signalAll(t, "SIGCONT");
    if (t.pids.length + t.groups.length === 0) return;
    await later(graceMs);
    signalAll(t, "SIGKILL");
    if (!(await tagged("SIGKILL"))) complete = false;
  })();
  const ambiguous = first ? { ambiguous: first.ambiguous } : {};
  const done = Promise.all([groupsHalf, tagsHalf]).then(
    () => ({ ended, complete, ...ambiguous }),
    (err: unknown) => {
      log?.(`a session's stragglers weren't listed again: ${(err as Error).message}`);
      signalAll(ended, "SIGKILL");
      return { ended, complete: false, ...ambiguous };
    },
  );
  return { done };
}

// ---- The gate: each Bash command's group, recorded before the command runs ----

/** The word the gate line carries, and how a gated shell is found by its command line. */
export const GATE_WORD = "fushi-gate";
/** The word an approved outlive-the-session command's line carries instead (`approvedLine`). */
export const APPROVED_WORD = "fushi-approved";
const GATE_LINE =
  /^(?:: fushi-gate [0-9a-f]{16}|unset FUSHI_RUN; : fushi-approved [0-9a-f]{32}); kill -STOP \$\$\n/;
const GATE_TOKENS = /: fushi-gate ([0-9a-f]{16}); kill -STOP \$\$/g;
const APPROVED_TOKEN = /unset FUSHI_RUN; : fushi-approved ([0-9a-f]{32}); kill -STOP \$\$/;

/** A call's gate token: from its tool-use ID, in a shape the shell takes as one plain word. */
export function gateToken(callId: string): string {
  return createHash("sha256").update(callId).digest("hex").slice(0, 16);
}

/**
 * The line the guard puts before a Bash command (after its `$TMPDIR` line): the command's shell stops itself
 * at once, before the command runs, and the run resumes it once its process group is recorded.
 */
export function gateLine(token: string): string {
  return `: ${GATE_WORD} ${token}; kill -STOP $$\n`;
}

/**
 * The line the guard puts, in place of the gate line, before a command the owner approved on a card
 * because it starts a process that outlives the session (`RiskVerdict.outlives`; owner decision 10,
 * safeguards §10): the run's tag goes from the shell's environment before anything in the command runs, so
 * nothing it starts carries it, and the shell stops once, so the run sees it: a direct child of the CLI,
 * leading its own group, with no gate line and this call's token. That group, and only it, is never
 * recorded or ended (`RunProcesses.approvedGroups`).
 */
export function approvedLine(token: string): string {
  return `unset ${RUN_VAR}; : ${APPROVED_WORD} ${token}; kill -STOP $$\n`;
}

/** The command without the gate line (or the approved line), as the model wrote it. */
export function withoutGate(command: string): string {
  return command.replace(GATE_LINE, "");
}

/**
 * `found` (the processes and groups under a CLI) without `groups` (the approved shells' groups, decision
 * 10) and their members.
 */
export function sparingApproved(
  found: { groups: readonly number[]; pids: readonly number[] },
  groups: Iterable<number>,
  log?: (message: string) => void,
): { groups: number[]; pids: number[] } {
  const kept = new Set(groups);
  if (kept.size === 0) return { groups: [...found.groups], pids: [...found.pids] };
  const group = new Map(processTable(log).map((row) => [row.pid, row.pgid]));
  return {
    groups: found.groups.filter((g) => !kept.has(g)),
    pids: found.pids.filter((p) => !kept.has(p) && !kept.has(group.get(p) ?? -1)),
  };
}

/** One process for the gate: its pid, parent, group and state (`T…`: stopped). */
export interface GateRow extends ProcessRow {
  stat: string;
}

/** `ps -A -o pid=,ppid=,pgid=,stat=` read into rows. */
export function parseGateTable(text: string): GateRow[] {
  const rows: GateRow[] = [];
  for (const line of text.split("\n")) {
    const [pid, ppid, pgid, stat] = line.trim().split(/\s+/);
    const row = { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), stat: stat ?? "" };
    if (row.pid > 0 && Number.isInteger(row.ppid) && row.pgid > 0 && row.stat !== "") rows.push(row);
  }
  return rows;
}

const psAsync = (args: string[]): Promise<string | undefined> =>
  new Promise((done) => {
    execFile(
      "/bin/ps",
      args,
      { timeout: PS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } },
      (err, out) => done(err ? undefined : out),
    );
  });

/** What the gate reads of the process table, and how it resumes a shell; tests pass their own. */
export interface GateProbe {
  table(): Promise<GateRow[] | undefined>;
  /** The command lines of these pids (the stopped shells only: a few, each one command). */
  commands(pids: readonly number[]): Promise<Map<number, string> | undefined>;
  resume(pid: number): void;
  /** Atomic kernel check (`kill(-pgid, 0)`) used to confirm a group really emptied before dropping it. */
  groupAlive?(pgid: number): boolean;
}

/** `ps -A`: every process on macOS and under procps alike (a CI test runs it on both). */
const PS_PROBE: GateProbe = {
  table: async () => {
    const out = await psAsync(["-A", "-o", "pid=,ppid=,pgid=,stat="]);
    return out === undefined ? undefined : parseGateTable(out);
  },
  commands: async (pids) => {
    const out = await psAsync(["-ww", "-o", "pid=,command=", "-p", pids.join(",")]);
    if (out === undefined) return undefined;
    const m = new Map<number, string>();
    for (const line of out.split("\n")) {
      const r = /^\s*(\d+) (.*)$/.exec(line);
      if (r) m.set(Number(r[1]), r[2] as string);
    }
    return m;
  },
  resume: (pid) => {
    signal(pid, "SIGCONT");
  },
  groupAlive,
};

/** The gate's first look after a call is allowed, its longest wait between looks, and a slower one later. */
const GATE_FIRST_MS = 10;
const GATE_MAX_MS = 400;
const GATE_SLOW_MS = 2_000;
const GATE_SLOW_AFTER_MS = 30_000;
/**
 * How long a call's shell is looked for: after its call ended (a background command's ends as it starts,
 * before its shell reaches the gate), and at most (a call queued behind a long one starts that much later:
 * past the longest Bash limit, its shell would be the CLI's to time out).
 */
const AFTER_DONE_MS = 30_000;
const WAIT_MAX_MS = 15 * 60_000;
/** Command lines unread this many looks in a row: the stopped shells are resumed unread, never left hung. */
const UNREAD_LOOKS_MAX = 20;
/**
 * With groups recorded (or approved shells kept) and no call waiting, a look this often: it sees a group
 * the moment it empties, before its pgid can come back as someone else's, and when each was last alive.
 */
const WATCH_MS = 60_000;
/** A group's `seen` reaches the session's row at most this often (a change of the set, at once). */
const SEEN_KEEP_MS = 30_000;

interface Waiting {
  kind: "gate" | "approved";
  callId: string;
  since: number;
  doneAt?: number;
}

export interface RunProcessesOptions {
  /** Told whenever the recorded groups change (fushid keeps them on the session's row, for a crash). */
  onGroups?: (groups: readonly RecordedGroup[]) => void;
  log?: (message: string) => void;
  probe?: GateProbe;
  /** What the sweep reads (tests). */
  reads?: SweepReads;
  now?: () => number;
  /** The watch's period (`WATCH_MS`; tests). */
  watchMs?: number;
}

/**
 * One run of a session's process (one CLI): its tag, the process groups its commands made, the gate that
 * records them, the approved shells it leaves alone, and the sweep that ends what it left. The gate looks
 * for the calls it was told of (`gate`, `approve`) until each one's shell was seen stopped at its line, or
 * a deadline passed: a look lists every process, drops recorded groups and approved shells' groups that
 * are gone, notes when the others were seen, records the groups under the CLI, and resumes every stopped
 * group leader under it (any, so a command never hangs). With no call waiting, while anything is recorded,
 * it still looks every minute (the watch).
 */
export class RunProcesses {
  readonly tag: string;
  readonly #o: RunProcessesOptions;
  readonly #probe: GateProbe;
  readonly #now: () => number;
  #cli: number | undefined;
  #cliGroup: number | undefined;
  readonly #groups = new Map<number, { at: number; seen: number }>();
  readonly #waiting = new Map<string, Waiting>();
  readonly #approvedGroups = new Set<number>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #delay = GATE_FIRST_MS;
  #looking = false;
  #unread = 0;
  #kept = 0;
  #ended = false;

  constructor(tag: string, o: RunProcessesOptions = {}) {
    this.tag = tag;
    this.#o = o;
    this.#probe = o.probe ?? PS_PROBE;
    this.#now = o.now ?? Date.now;
  }

  /** The run's CLI, once it is spawned (it leads its own group). */
  attach(pid: number): void {
    this.#cli = pid;
    this.#cliGroup = pid;
    if (this.#waiting.size > 0) this.#soon();
    else this.#watch();
  }

  get cli(): number | undefined {
    return this.#cli;
  }

  /** The groups recorded so far, with when each was recorded and last seen alive. */
  get groups(): RecordedGroup[] {
    return [...this.#groups].map(([pgid, g]) => ({ pgid, at: g.at, seen: g.seen }));
  }

  /** Whether a call's shell is still looked for (tests). */
  waiting(callId: string): boolean {
    return [...this.#waiting.values()].some((w) => w.callId === callId);
  }

  /** The gate line for a Bash call the guard allows; its shell is looked for from now on. */
  gate(callId: string): string {
    const token = gateToken(callId);
    this.#wait(token, "gate", callId);
    return gateLine(token);
  }

  /**
   * The line for a command the owner approved because it starts a process that outlives the session
   * (`approvedLine`): no tag, no recorded group; its shell is looked for like a gated one, and its group,
   * once seen, is left alone until a look sees it empty.
   */
  approve(callId: string): string {
    const token = randomBytes(16).toString("hex");
    this.#wait(token, "approved", callId);
    return approvedLine(token);
  }

  /** The approved shells' groups (decision 10): never recorded, never ended. */
  approvedGroups(): number[] {
    return [...this.#approvedGroups];
  }

  /** The call ended: its shell is looked for a little longer (a background call ends before it stops). */
  done(callId: string): void {
    const at = this.#now();
    for (const w of this.#waiting.values()) if (w.callId === callId) w.doneAt ??= at;
  }

  /** Groups seen under the CLI (a look's, or a close's listing): recorded once each. */
  record(groups: readonly number[], at: number = this.#now()): void {
    let added = false;
    for (const g of groups) {
      if (g <= 1 || g === this.#cliGroup || this.#groups.has(g) || this.#approvedGroups.has(g)) continue;
      this.#groups.set(g, { at, seen: at });
      added = true;
    }
    if (added) {
      this.#keep();
      if (this.#timer === undefined && !this.#looking) this.#watch();
    }
  }

  /** The process is closing: no more looks. */
  end(): void {
    this.#ended = true;
    this.#waiting.clear();
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /**
   * Ends what the run left (`endStragglers`): the processes carrying its tag, their groups, and its recorded
   * groups, never an approved shell's group. `spareCli`: the CLI and its own group stay (the kill switch
   * keeps a warm process; a soft close kills it after its grace).
   */
  sweep(o: { spareCli?: boolean } = {}): Sweep {
    return endStragglers(
      {
        tagged: (t) => t === this.tag,
        groups: () => this.groups,
        ...(o.spareCli ? { spare: { pid: this.#cli, pgid: this.#cliGroup } } : {}),
        spareGroups: () => this.#approvedGroups,
      },
      this.#o.log,
      STRAGGLER_GRACE_MS,
      this.#o.reads,
    );
  }

  /** The recorded groups to the session's row. */
  #keep(): void {
    this.#kept = this.#now();
    this.#o.onGroups?.(this.groups);
  }

  #wait(token: string, kind: Waiting["kind"], callId: string): void {
    if (this.#ended) return;
    if (!this.#waiting.has(token)) this.#waiting.set(token, { kind, callId, since: this.#now() });
    this.#soon();
  }

  /** Drops what has waited too long: past its deadline, or past its call's end. */
  #expire(): void {
    const now = this.#now();
    for (const [t, w] of this.#waiting)
      if (now - w.since > WAIT_MAX_MS || (w.doneAt !== undefined && now - w.doneAt > AFTER_DONE_MS))
        this.#waiting.delete(t);
  }

  /** The next look: soon after a new call, then backing off while nothing turns up. */
  #soon(): void {
    this.#delay = GATE_FIRST_MS;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#schedule(this.#delay);
  }

  /** With no call waiting and something recorded or kept: the watch's next look. */
  #watch(): void {
    if (this.#ended || this.#cli === undefined || this.#timer !== undefined) return;
    if (this.#groups.size + this.#approvedGroups.size === 0) return;
    this.#schedule(this.#o.watchMs ?? WATCH_MS);
  }

  #schedule(ms: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#look();
    }, ms);
    this.#timer.unref?.();
  }

  async #look(): Promise<void> {
    this.#expire();
    // No CLI yet: `attach` looks once there is one.
    if (this.#ended || this.#cli === undefined) return;
    if (this.#waiting.size + this.#groups.size + this.#approvedGroups.size === 0) return;
    if (this.#looking) {
      this.#schedule(this.#delay);
      return;
    }
    this.#looking = true;
    try {
      await this.#lookOnce(this.#cli);
    } catch (err) {
      this.#o.log?.(`the gate's look failed: ${(err as Error).message}`);
    } finally {
      this.#looking = false;
    }
    this.#expire();
    if (this.#ended || this.#timer !== undefined) return;
    if (this.#waiting.size === 0) {
      this.#watch();
      return;
    }
    const oldest = Math.min(...[...this.#waiting.values()].map((w) => w.since));
    const cap = this.#now() - oldest > GATE_SLOW_AFTER_MS ? GATE_SLOW_MS : GATE_MAX_MS;
    this.#delay = Math.min(this.#delay * 2, cap);
    this.#schedule(this.#delay);
  }

  async #lookOnce(cli: number): Promise<void> {
    const table = await this.#probe.table();
    if (!table || this.#ended) return;
    // A group with no process left is gone for good: its pgid may only come back as someone else's. Those
    // still alive were seen now. `ps` is not atomic, so a relay mid-handoff can vanish from one listing
    // while still holding its pgid in the kernel; `groupAlive` (`kill(-pgid, 0)`) confirms before dropping.
    const now = this.#now();
    const live = new Set(table.map((r) => r.pgid));
    const stillUp = (g: number) => live.has(g) || (this.#probe.groupAlive?.(g) ?? false);
    let changed = false;
    for (const [g, rec] of this.#groups) {
      if (stillUp(g)) rec.seen = now;
      else {
        this.#groups.delete(g);
        changed = true;
      }
    }
    for (const g of this.#approvedGroups) if (!stillUp(g)) this.#approvedGroups.delete(g);
    if (changed || (this.#groups.size > 0 && now - this.#kept >= SEEN_KEEP_MS)) this.#keep();
    // The gate's part: only while a call waits (a session's own stopped process is otherwise its own).
    if (this.#waiting.size === 0) return;
    const under = descendants(cli, table);
    const inTree = new Set(under.pids);
    const stopped = table.filter((r) => inTree.has(r.pid) && r.pid === r.pgid && r.stat.startsWith("T"));
    if (stopped.length === 0) return;
    const lines = await this.#probe.commands(stopped.map((r) => r.pid));
    // A closing process's shells stay stopped: its close kills what is under it.
    if (this.#ended) return;
    if (!lines && ++this.#unread < UNREAD_LOOKS_MAX) return;
    if (!lines) this.#o.log?.("the stopped shells' command lines can't be read: resumed unread");
    this.#unread = 0;
    for (const r of stopped) {
      const line = lines?.get(r.pid) ?? "";
      const gated = [...line.matchAll(GATE_TOKENS)].map((m) => m[1] as string);
      for (const t of gated) if (this.#waiting.get(t)?.kind === "gate") this.#waiting.delete(t);
      // An approved shell: the CLI's own child, stopped at its approved line, carrying no gate line, with a
      // token this run is waiting for. Seen once: its token is gone, so no other process can claim it.
      const approved = gated.length === 0 && r.ppid === cli ? APPROVED_TOKEN.exec(line)?.[1] : undefined;
      if (approved !== undefined && this.#waiting.get(approved)?.kind === "approved") {
        this.#waiting.delete(approved);
        this.#approvedGroups.add(r.pgid);
        // Recorded before it was known to be approved: off the session's row at once (decision 10).
        if (this.#groups.delete(r.pgid)) this.#keep();
      }
    }
    // Recorded before any of them runs on: each gated shell's group is among them, an approved one's never.
    this.record(under.groups);
    for (const r of stopped) this.#probe.resume(r.pid);
  }
}
