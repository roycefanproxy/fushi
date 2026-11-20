// A session's whole process tree (safeguards §4 step 4, the kill; and every other path that ends a session's
// process: a stop, the kill switch, a kill, an episode's close, a shutdown). fushid starts each Claude Code
// process in a process group of its own, but the CLI starts each Bash command, foreground or background, in
// a new group of its own (the `[mac]` probe, test/taint-kill.test.ts): killing the CLI's group leaves them
// running, reparented to init. So before the CLI is closed or killed, the groups of every descendant of it
// are listed, and killed with it. Listed first: once the CLI is gone, its commands are init's and can't be
// told apart from anyone else's.
import { spawnSync } from "node:child_process";
import { killProcessGroup } from "./spawn.ts";

/** One process: its pid, its parent and its group. */
export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
}

/** `ps -axo pid=,ppid=,pgid=` read into rows (lines it can't read are left out). */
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
/** The snapshot one sweep shares (`sweep`): set only while it runs, taken at its first close that needs it. */
let shared: { rows?: ProcessRow[] } | undefined;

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
  const r = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,pgid="], {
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
 * once however many sessions close. Each close stops its CLI first (SIGSTOP), so nothing it lists starts new
 * commands meanwhile.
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
 * pids under it listed first, then its own group killed, then those.
 */
export function killTree(
  child: { pid?: number | undefined; kill(signal: NodeJS.Signals): unknown },
  log?: (message: string) => void,
): void {
  // Paused first: it starts nothing new while its tree is listed.
  signal(child.pid, "SIGSTOP");
  const found = under(child.pid, log);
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
