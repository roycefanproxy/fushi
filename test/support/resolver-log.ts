// What macOS's system resolver is asked, as it happens: every getaddrinfo (libc, Python, Node's
// `dns.lookup`, curl), `dscacheutil` and the CLI's own lookups go to mDNSResponder, which logs each request
// with the client's pid and process name and a hash of the name (`name hash: %x`, FNV-1a over the name in
// DNS wire form; the name itself is redacted). `log stream` needs no root, so a test can see whether a
// lookup of a name it made up reached the resolver, and from which process, without the name leaving the
// log. Seen on macOS 26 (2026-11-19).
import { setTimeout as sleep } from "node:timers/promises";
import { type StreamingChild, spawnStreaming } from "../../src/core/process/spawn.ts";

/** mDNSResponder's `name hash` of `name`: 32-bit FNV-1a over its DNS wire form (length-prefixed labels). */
export function nameHash(name: string): string {
  let h = 0x811c9dc5;
  const eat = (b: number) => {
    h = Math.imul(h ^ b, 0x01000193) >>> 0;
  };
  for (const label of name.toLowerCase().replace(/\.$/, "").split(".")) {
    const bytes = Buffer.from(label, "utf8");
    eat(bytes.length);
    for (const b of bytes) eat(b);
  }
  eat(0);
  return h.toString(16);
}

/** One request mDNSResponder logged. */
export interface ResolverRequest {
  hash: string;
  pid: number;
  process: string;
}

const REQUEST = /client pid: (\d+) \(([^)]*)\), name hash: ([0-9a-f]+)/;

/** A running `log stream` of mDNSResponder's requests. */
export class ResolverLog {
  readonly #child: StreamingChild;
  readonly #seen: ResolverRequest[] = [];
  #buf = "";

  private constructor(child: StreamingChild) {
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      this.#buf += d;
      for (let i = this.#buf.indexOf("\n"); i >= 0; i = this.#buf.indexOf("\n")) {
        const line = this.#buf.slice(0, i);
        this.#buf = this.#buf.slice(i + 1);
        let msg = "";
        try {
          msg = String((JSON.parse(line) as { eventMessage?: unknown }).eventMessage ?? "");
        } catch {
          continue;
        }
        const m = REQUEST.exec(msg);
        if (m) this.#seen.push({ pid: Number(m[1]), process: m[2] as string, hash: m[3] as string });
      }
    });
  }

  /**
   * Starts the stream and waits until it shows a lookup `probe` makes (a name of its own, outside any
   * sandbox): the log is live from then on. Undefined when no lookup shows within `timeoutMs` (no
   * `log`, or mDNSResponder's messages aren't readable here).
   */
  static async start(probe: (name: string) => Promise<void>, timeoutMs = 20_000) {
    const child = spawnStreaming(
      [
        "/usr/bin/log",
        "stream",
        "--style",
        "ndjson",
        "--predicate",
        'process == "mDNSResponder" AND eventMessage CONTAINS "name hash"',
      ],
      { env: { kind: "allowlist" }, secrets: new Map() },
    );
    child.on("error", () => {});
    const log = new ResolverLog(child);
    const end = Date.now() + timeoutMs;
    for (let i = 0; Date.now() < end; i++) {
      const name = `live-${process.pid}-${Date.now()}-${i}.fushi-probe.test`;
      await probe(name);
      if (await log.waitFor(name, 1500)) return log;
    }
    log.stop();
    return undefined;
  }

  /** Requests for `name` so far. */
  requests(name: string): ResolverRequest[] {
    const h = nameHash(name);
    return this.#seen.filter((r) => r.hash === h);
  }

  /** Whether a request for `name` shows within `ms`. */
  async waitFor(name: string, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (this.requests(name).length > 0) return true;
      await sleep(50);
    }
    return this.requests(name).length > 0;
  }

  stop(): void {
    this.#child.kill("SIGTERM");
  }
}
