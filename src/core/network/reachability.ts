// Tool host reachability (owner decision 2026-11-30): when a session's manifest tool times out, or fails
// with stderr that reads like a network failure, fushid checks whether the tool's declared hosts answer at
// all, so the session can say the network or a VPN may be down instead of retrying or guessing. A check is
// a TCP connect from fushid, outside any sandbox (as the runner's proxy reaches a tool's hosts), to port
// 443 of a few declared hosts in parallel, 2 s each, the name lookup included. Each host's answer is reused
// for 60 s, so a burst of failing tools costs one check. Only names and IPv4 addresses are checked: a
// wildcard pattern names no one host to try. The line names the hosts as the pack declares them, never a
// host from the tool's output, so it is fushid's own text. `fushi doctor` checks every loaded tool's hosts
// the same way (`daemon.hostCheck`), and `daemon.status` shows the last check.
//
// Name lookups go through `LookupGate`: libuv runs at most two getaddrinfo calls at once for all of fushid
// (the runner's proxy and the chat adapter's reconnects included), and a name the resolver never answers
// holds its slot for the OS's full timeout (30 s on a network whose DNS server never says "no such name",
// as a dead VPN's internal names are), long after the probe's 2 s. The probes run one lookup at a time, and
// a lookup still queued when its probe gave up never starts, so a check never holds up fushid's other
// lookups for more than one stuck name.
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { type LookupFunction, connect as netConnect, type Socket } from "node:net";
import { checkHostPattern } from "./hosts.ts";
import type { Connector } from "./proxy.ts";

/** The port a host is probed on: HTTPS, what pack tools' CLIs speak. */
export const PROBE_PORT = 443;
/** How long one probe may take, the name lookup included. */
export const PROBE_TIMEOUT_MS = 2000;
/** How long a host's answer is reused. */
export const PROBE_REUSE_MS = 60_000;
/** Hosts one failed call checks. */
export const CALL_MAX_HOSTS = 3;
/** Hosts `daemon.hostCheck` checks across the loaded tools. */
export const ALL_MAX_HOSTS = 16;

/**
 * Wordings of a network failure in stderr, matched case-insensitively: the C library's, curl's, Go's,
 * Node's and Python's for a refused or timed-out connection, a failed name lookup, an unreachable network
 * or host, a TLS handshake timeout. A plain non-zero exit (bad arguments, a server's own error) has none.
 */
const NETWORK_WORDINGS = [
  "connection refused",
  "ECONNREFUSED",
  "connection timed out",
  "connect timed out",
  "operation timed out",
  "ETIMEDOUT",
  "i/o timeout",
  "could not resolve",
  "couldn't resolve",
  "ENOTFOUND",
  "EAI_AGAIN",
  "getaddrinfo",
  "no such host",
  "name or service not known",
  "nodename nor servname",
  "name resolution",
  "network is unreachable",
  "ENETUNREACH",
  "no route to host",
  "EHOSTUNREACH",
  "TLS handshake timeout",
  "failed to connect",
  "couldn't connect to server",
  "failed to establish a new connection",
];

/** stderr that reads like a network failure (`NETWORK_WORDINGS`). */
export const NETWORK_FAILURE = new RegExp(
  NETWORK_WORDINGS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
  "i",
);

/** One host's answer. */
export interface HostAnswer {
  host: string;
  reachable: boolean;
}

/** One check: the hosts in the order asked, and what started it. */
export interface HostCheck {
  /** When the oldest answer it uses was probed (a reused answer is up to `PROBE_REUSE_MS` old). */
  checkedAt: Date;
  hosts: HostAnswer[];
  /** The tool whose failure started it; absent for a check of every loaded tool's hosts. */
  tool?: string;
}

export interface ReachabilityOptions {
  /** Opens the probe's connection; tests point it at local ports (no real network). By default a TCP
   * connection whose name lookup goes through a `LookupGate`. */
  connect?: Connector;
  port?: number;
  timeoutMs?: number;
  reuseMs?: number;
  /** Milliseconds since the epoch. */
  now?: () => number;
}

/** The hosts a check can try, from host patterns: names and IPv4 addresses, in order, each once. */
export function checkableHosts(patterns: readonly string[], max: number): string[] {
  const out: string[] = [];
  for (const p of patterns) {
    if (out.length >= max) break;
    const c = checkHostPattern(p);
    if (c.ok && c.kind !== "wildcard" && !out.includes(p)) out.push(p);
  }
  return out;
}

/** The line a session gets when none of a failed tool's hosts answered. */
export function unreachableLine(hosts: readonly string[]): string {
  return `None of this tool's hosts (${hosts.join(", ")}) is reachable from this machine right now: the network or a VPN may be down. Say so rather than retrying or guessing.`;
}

/** Probes hosts and keeps each answer for a minute; `last()` is the latest check, for `daemon.status`. */
export class HostReachability {
  readonly #connect: Connector;
  readonly #port: number;
  readonly #timeoutMs: number;
  readonly #reuseMs: number;
  readonly #now: () => number;
  readonly #answers = new Map<string, { at: number; reachable: Promise<boolean> }>();
  #last: HostCheck | undefined;
  /** Probes started (a reused answer starts none). */
  probes = 0;

  constructor(o: ReachabilityOptions = {}) {
    this.#port = o.port ?? PROBE_PORT;
    this.#timeoutMs = o.timeoutMs ?? PROBE_TIMEOUT_MS;
    this.#reuseMs = o.reuseMs ?? PROBE_REUSE_MS;
    this.#now = o.now ?? Date.now;
    const gate = new LookupGate({ waitMs: this.#timeoutMs });
    this.#connect = o.connect ?? ((host, port) => netConnect({ host, port, lookup: gate.lookup }));
  }

  /** Checks `hosts`: each probed at most once a minute, in parallel, lookups one at a time. Never throws. */
  async check(hosts: readonly string[], tool?: string): Promise<HostCheck> {
    const list = [...new Set(hosts)];
    const answers = list.map((h) => this.#answer(h));
    const reachable = await Promise.all(answers.map((a) => a.reachable));
    const check: HostCheck = {
      checkedAt: new Date(answers.length > 0 ? Math.min(...answers.map((a) => a.at)) : this.#now()),
      hosts: list.map((host, i) => ({ host, reachable: reachable[i] === true })),
      ...(tool !== undefined ? { tool } : {}),
    };
    if (list.length > 0) this.#last = check;
    return check;
  }

  /** Checks the hosts the tools declare, at most `ALL_MAX_HOSTS` across them (`fushi doctor`). */
  checkTools(tools: readonly { hosts: readonly string[] }[]): Promise<HostCheck> {
    return this.check(
      checkableHosts(
        tools.flatMap((t) => t.hosts),
        ALL_MAX_HOSTS,
      ),
    );
  }

  /** The latest check, or undefined before the first. */
  last(): HostCheck | undefined {
    return this.#last;
  }

  #answer(host: string): { at: number; reachable: Promise<boolean> } {
    const now = this.#now();
    const kept = this.#answers.get(host);
    if (kept && now - kept.at < this.#reuseMs) return kept;
    for (const [h, a] of this.#answers) if (now - a.at >= this.#reuseMs) this.#answers.delete(h);
    const fresh = { at: now, reachable: probe(this.#connect, host, this.#port, this.#timeoutMs) };
    this.probes++;
    this.#answers.set(host, fresh);
    return fresh;
  }
}

/**
 * The line for a failed call's session when none of the tool's declared hosts answers; undefined when one
 * does, when it declares none a check can try, or when the check itself failed.
 */
export async function unreachableHint(
  reach: Pick<HostReachability, "check">,
  tool: string,
  declared: readonly string[],
): Promise<string | undefined> {
  const hosts = checkableHosts(declared, CALL_MAX_HOSTS);
  if (hosts.length === 0) return undefined;
  try {
    const c = await reach.check(hosts, tool);
    return c.hosts.some((h) => h.reachable) ? undefined : unreachableLine(hosts);
  } catch {
    return undefined;
  }
}

/** The lookup a gate runs: `dns.lookup`'s shape, with a callback taking whatever it answers. */
export type RawLookup = (
  hostname: string,
  options: LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void;

/**
 * Runs the probes' name lookups one at a time (see the header): a lookup waits its turn, and one that has
 * waited longer than its probe's time fails at its turn without starting (its probe already counted the
 * host unreachable).
 */
export class LookupGate {
  readonly #raw: RawLookup;
  readonly #waitMs: number;
  readonly #now: () => number;
  #running = false;
  readonly #queue: Array<{ since: number; start: () => void; drop: () => void }> = [];
  /** Lookups started (a dropped one never starts). */
  started = 0;

  constructor(o: { waitMs: number; lookup?: RawLookup; now?: () => number }) {
    this.#raw = o.lookup ?? (dnsLookup as RawLookup);
    this.#waitMs = o.waitMs;
    this.#now = o.now ?? Date.now;
  }

  /** For `net.connect`'s `lookup` option. */
  readonly lookup: LookupFunction = (hostname, options, callback) => {
    this.#queue.push({
      since: this.#now(),
      start: () => {
        this.#running = true;
        this.started++;
        const answer = (
          err: NodeJS.ErrnoException | null,
          address: string | LookupAddress[],
          family?: number,
        ) => {
          this.#running = false;
          try {
            callback(err, address, family);
          } finally {
            this.#next();
          }
        };
        try {
          this.#raw(hostname, options, answer);
        } catch (err) {
          answer(err as NodeJS.ErrnoException, "", 0);
        }
      },
      drop: () => {
        const err: NodeJS.ErrnoException = new Error(
          `lookup of ${hostname} not started: another was still running`,
        );
        err.code = "ETIMEOUT";
        callback(err, "", 0);
      },
    });
    this.#next();
  };

  #next(): void {
    while (!this.#running) {
      const job = this.#queue.shift();
      if (!job) return;
      if (this.#now() - job.since > this.#waitMs) job.drop();
      else job.start();
    }
  }
}

/** True once a TCP connection to `host:port` opens within `timeoutMs`; false on an error or the timeout. */
function probe(connect: Connector, host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let socket: Socket | undefined;
    const done = (reachable: boolean) => {
      clearTimeout(timer);
      socket?.destroy();
      resolve(reachable);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    try {
      socket = connect(host, port);
    } catch {
      done(false);
      return;
    }
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}
