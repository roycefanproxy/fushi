// Tool host reachability (owner decision 2026-11-30, src/core/network/reachability.ts): a session's
// manifest tool that times out, or fails with a network error, gets fushid's one line when none of its
// declared hosts answers; `fushi doctor` and `daemon.status` show the check outside sessions. Every host
// here is a name the probe's connector maps to a local port, listening (reachable) or closed
// (unreachable): nothing touches the real network, and the runner's sandbox is a pass-through one, so the
// tests run on every platform.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DaemonStatus, ToolHostCheck } from "../protocol/v1.ts";
import { toolHostChecks, toolHostRows } from "../src/cli/doctor.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { type RunOptions, type RunRecord, runTool, ToolSpec } from "../src/core/manifests/index.ts";
import {
  checkableHosts,
  HostReachability,
  LookupGate,
  NETWORK_FAILURE,
  type RawLookup,
  unreachableLine,
} from "../src/core/network/reachability.ts";
import { getSession } from "../src/core/registry/index.ts";
import { mcpName } from "../src/core/sessions/profiles.ts";
import { daemonStatus, toolHostCheck } from "../src/daemon/status.ts";
import { fakeSpawn } from "./support/fake-spawn.ts";
import { HOMES } from "./support/homes.ts";
import { migratedRegistry } from "./support/registry.ts";
import { passSandbox } from "./support/runner-sandbox.ts";
import { dm, finish, harness, started } from "./support/sessions-world.ts";

/** The line, written out: what a session reads after `[fushid] `. */
const LINE_ONE_TWO =
  "None of this tool's hosts (api.one.test, api.two.test) is reachable from this machine right now: the network or a VPN may be down. Say so rather than retrying or guessing.";

/** A pass-through runner sandbox: what's under test is the runner's, on every platform. */
const OPEN = passSandbox();

/** A port on 127.0.0.1 that accepts connections, and its close. */
async function listening(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((s) => s.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** A port on 127.0.0.1 that nothing listens on: one that was free a moment ago, closed again. */
async function closedPort(): Promise<number> {
  const l = await listening();
  await l.close();
  return l.port;
}

/** A checker whose hosts are local ports: a host in `up` answers, any other is refused. */
function reach(
  up: Record<string, number>,
  down: number,
  now?: () => number,
): { r: HostReachability; dialed: string[] } {
  const dialed: string[] = [];
  const r = new HostReachability({
    connect: (host, port) => {
      dialed.push(`${host}:${port}`);
      return netConnect({ host: "127.0.0.1", port: up[host] ?? down });
    },
    ...(now ? { now } : {}),
  });
  return { r, dialed };
}

const tool = (over: Record<string, unknown>): ToolSpec =>
  ToolSpec.parse({
    name: "acme_query",
    description: "test tool",
    command: [process.execPath, "-e", "0"],
    timeoutMs: 5000,
    cap: { bytes: 65536, lines: 1000 },
    dataClass: "aggregate",
    profiles: ["owner"],
    hosts: ["api.one.test", "api.two.test"],
    ...over,
  });

/** Commands answered by `spawn` below (no child process started). */
const HANG = ["fake-host-tool", "hang"];
/** Exits 1 with Go's wording for a failed name lookup. */
const NO_SUCH_HOST = ["fake-host-tool", "no-such-host"];
/** Exits 2 for a bad flag: the tool's own failure, nothing about the network. */
const BAD_FLAG = ["fake-host-tool", "bad-flag"];

const spawn = fakeSpawn(({ argv }) => {
  switch (argv[1]) {
    case "hang":
      return { timedOut: true };
    case "no-such-host":
      return { stderr: "dial tcp: lookup api.one.test: no such host\n", exitCode: 1 };
    case "bad-flag":
      return { stderr: "unknown flag: --bogus\n", exitCode: 2 };
    default:
      return { exitCode: 0 };
  }
});

function options(over: Partial<RunOptions> = {}): RunOptions & { db: ReturnType<typeof migratedRegistry> } {
  const db = migratedRegistry(join(mkdtempSync(join(tmpdir(), "fushi-toolhosts-")), "registry.db"));
  return {
    db,
    repos: { repos: [] },
    secrets: new Map(),
    homes: HOMES,
    ownerPath: undefined,
    audit: new AuditLog(db),
    actor: "session:test",
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), LANG: "C" },
    sandbox: OPEN,
    spawn,
    killGraceMs: 100,
    ...over,
  };
}

describe("a failed tool's session hears when none of its hosts is reachable", { concurrency: true }, () => {
  it("a timeout with every declared host unreachable gets the line, after the audit row and the recording", async () => {
    const down = await closedPort();
    const { r, dialed } = reach({}, down);
    const records: RunRecord[] = [];
    const o = options({ reachability: r, record: (x) => records.push(x) });
    const res = await runTool(
      tool({ command: HANG, timeoutMs: 300, hosts: ["api.one.test", "*.wild.test", "api.two.test"] }),
      {},
      o,
    );
    assert.equal(res.outcome, "timedOut");
    assert.equal(res.hint, LINE_ONE_TWO);
    assert.equal(res.hint, unreachableLine(["api.one.test", "api.two.test"]));
    // Port 443 of the declared names, never the wildcard.
    assert.deepEqual(dialed.sort(), ["api.one.test:443", "api.two.test:443"]);
    // fushid's line, not the tool's: neither the audit row nor the recording holds it.
    const audit = JSON.stringify(o.db.prepare("SELECT * FROM audit").all());
    assert.ok(!audit.includes("reachable from this machine"), audit);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.result.hint, undefined);
    // `daemon.status`'s last check names the tool that started it.
    assert.equal(r.last()?.tool, "acme_query");
    assert.deepEqual(r.last()?.hosts, [
      { host: "api.one.test", reachable: false },
      { host: "api.two.test", reachable: false },
    ]);
  });

  it("a timeout with one reachable host gets no line", async () => {
    const up = await listening();
    try {
      const { r } = reach({ "api.two.test": up.port }, await closedPort());
      const res = await runTool(tool({ command: HANG, timeoutMs: 300 }), {}, options({ reachability: r }));
      assert.equal(res.outcome, "timedOut");
      assert.equal(res.hint, undefined);
      assert.equal(r.probes, 2, "both hosts were checked");
      assert.deepEqual(r.last()?.hosts, [
        { host: "api.one.test", reachable: false },
        { host: "api.two.test", reachable: true },
      ]);
    } finally {
      await up.close();
    }
  });

  it("a network error triggers the check; a plain non-zero exit (bad arguments) doesn't", async () => {
    const { r } = reach({}, await closedPort());
    const net = await runTool(tool({ command: NO_SUCH_HOST }), {}, options({ reachability: r }));
    assert.equal(net.outcome, "failed");
    assert.match(net.reason ?? "", /^exited with code 1: dial tcp: lookup api\.one\.test: no such host/);
    assert.equal(net.hint, LINE_ONE_TWO);
    assert.equal(r.probes, 2);

    const { r: r2 } = reach({}, await closedPort());
    const bad = await runTool(tool({ command: BAD_FLAG }), {}, options({ reachability: r2 }));
    assert.equal(bad.outcome, "failed");
    assert.equal(bad.reason, "exited with code 2: unknown flag: --bogus");
    assert.equal(bad.hint, undefined);
    assert.equal(r2.probes, 0, "no check for a failure that isn't the network's");
    assert.equal(r2.last(), undefined);
  });

  it("no check without `reachability`, for a tool with no host to try, or for a refused call", async () => {
    const plain = await runTool(tool({ command: NO_SUCH_HOST }), {}, options());
    assert.equal(plain.hint, undefined);
    const { r } = reach({}, await closedPort());
    const wild = await runTool(
      tool({ command: NO_SUCH_HOST, hosts: ["*.wild.test"] }),
      {},
      options({ reachability: r }),
    );
    assert.equal(wild.outcome, "failed");
    assert.equal(wild.hint, undefined);
    const none = await runTool(
      tool({ command: HANG, timeoutMs: 200, hosts: [] }),
      {},
      options({ reachability: r }),
    );
    assert.equal(none.outcome, "timedOut");
    assert.equal(none.hint, undefined);
    const refused = await runTool(tool({ command: HANG }), { nope: 1 }, options({ reachability: r }));
    assert.equal(refused.outcome, "refused");
    assert.equal(r.probes, 0);
  });

  it("the cache: two failures within 60 s make one check; a third after it makes another", async () => {
    let now = 1_000_000;
    const { r } = reach({}, await closedPort(), () => now);
    const spec = tool({ command: NO_SUCH_HOST, hosts: ["api.one.test"] });
    const first = await runTool(spec, {}, options({ reachability: r }));
    now += 59_000;
    const second = await runTool(spec, {}, options({ reachability: r }));
    assert.equal(r.probes, 1, "one probe for two failures within a minute");
    assert.equal(first.hint, second.hint);
    assert.match(second.hint ?? "", /^None of this tool's hosts \(api\.one\.test\) is reachable/);
    assert.equal(r.last()?.checkedAt.getTime(), 1_000_000, "the answer's own time, not the second ask's");
    now += 2_000;
    await runTool(spec, {}, options({ reachability: r }));
    assert.equal(r.probes, 2, "a minute later the host is probed again");
  });

  it("failures at the same moment share one probe per host", async () => {
    const { r } = reach({}, await closedPort());
    const spec = tool({ command: NO_SUCH_HOST });
    const all = await Promise.all([1, 2, 3].map(() => runTool(spec, {}, options({ reachability: r }))));
    assert.ok(all.every((x) => x.hint === LINE_ONE_TWO));
    assert.equal(r.probes, 2);
  });

  it("the default probe resolves a name through the gate and connects: localhost, from the hosts file", async () => {
    const up = await listening();
    try {
      const open = new HostReachability({ port: up.port });
      const c = await open.check(["localhost", "127.0.0.1"]);
      assert.deepEqual(c.hosts, [
        { host: "localhost", reachable: true },
        { host: "127.0.0.1", reachable: true },
      ]);
      const shut = new HostReachability({ port: await closedPort() });
      assert.deepEqual((await shut.check(["localhost"])).hosts, [{ host: "localhost", reachable: false }]);
    } finally {
      await up.close();
    }
  });

  it("a probe that hangs counts as unreachable after its timeout", async () => {
    // A connector that never connects: the name lookup of a dead VPN's resolver, a dropped SYN.
    const { Socket } = await import("node:net");
    const r = new HostReachability({ connect: () => new Socket(), timeoutMs: 100 });
    const started = Date.now();
    const c = await r.check(["api.one.test"]);
    assert.deepEqual(c.hosts, [{ host: "api.one.test", reachable: false }]);
    assert.ok(Date.now() - started < 1500);
  });
});

describe("the network-failure wordings", () => {
  it("match the common connection, lookup, route and TLS failures, not a tool's own errors", () => {
    for (const s of [
      "curl: (7) Failed to connect to api.example.com port 443 after 3 ms: Connection refused",
      "curl: (6) Could not resolve host: api.example.com",
      "curl: (28) Connection timed out after 10001 milliseconds",
      "Error: connect ECONNREFUSED 10.0.0.1:443",
      "Error: getaddrinfo ENOTFOUND api.example.com",
      "Error: connect ETIMEDOUT 10.0.0.1:443",
      'Get "https://api.example.com/v1": dial tcp 10.0.0.1:443: i/o timeout',
      'Get "https://api.example.com/v1": net/http: TLS handshake timeout',
      "dial tcp: lookup api.example.com: no such host",
      "ssh: connect to host git.example.com port 22: Network is unreachable",
      "connect: No route to host",
      "socket.gaierror: [Errno 8] nodename nor servname provided, or not known",
      "Temporary failure in name resolution",
      "urllib3.exceptions.NewConnectionError: Failed to establish a new connection: [Errno 61]",
    ])
      assert.ok(NETWORK_FAILURE.test(s), s);
    for (const s of [
      "unknown flag: --bogus",
      "Error: service checkout not found",
      "401 Unauthorized: run login first",
      "query exceeded the row limit",
      "Operation not permitted",
    ])
      assert.ok(!NETWORK_FAILURE.test(s), s);
  });

  it("only names and IPs are tried, in order, each once, at most the cap", () => {
    assert.deepEqual(checkableHosts(["*.a.test", "b.test", "10.1.2.3", "b.test", "c.test", "d.test"], 3), [
      "b.test",
      "10.1.2.3",
      "c.test",
    ]);
    assert.deepEqual(checkableHosts(["*.a.test"], 3), []);
  });
});

describe("the probes' name lookups run one at a time", () => {
  it("a lookup waits its turn; one that waited past its probe's time never starts; answers pass through", () => {
    let now = 0;
    const calls: Array<{ host: string; all: boolean; answer: Parameters<RawLookup>[2] }> = [];
    const gate = new LookupGate({
      waitMs: 2000,
      now: () => now,
      lookup: (host, options, answer) => calls.push({ host, all: options.all === true, answer }),
    });
    const got: unknown[][] = [];
    const ask = (host: string, all: boolean) =>
      gate.lookup(host, { all }, (err, address, family) => got.push([host, err?.code, address, family]));
    ask("a.test", true);
    ask("b.test", false);
    ask("c.test", false);
    assert.deepEqual(
      calls.map((c) => c.host),
      ["a.test"],
      "one at a time: a stuck name holds one of libuv's two slots, never both",
    );
    // a.test answers in time (the `all` form, an array): b.test starts.
    now = 500;
    calls[0]?.answer(null, [{ address: "10.0.0.1", family: 4 }]);
    assert.deepEqual(got[0], ["a.test", undefined, [{ address: "10.0.0.1", family: 4 }], undefined]);
    assert.deepEqual(
      calls.map((c) => [c.host, c.all]),
      [
        ["a.test", true],
        ["b.test", false],
      ],
    );
    // b.test hangs past c.test's probe: when it ends, c.test fails at its turn without a lookup.
    now = 30_000;
    const err: NodeJS.ErrnoException = new Error("not found");
    err.code = "ENOTFOUND";
    calls[1]?.answer(err, "", 0);
    assert.deepEqual(got[1], ["b.test", "ENOTFOUND", "", 0]);
    assert.equal(got[2]?.[0], "c.test");
    assert.equal(got[2]?.[1], "ETIMEOUT");
    assert.equal(calls.length, 2, "c.test's lookup never started");
    assert.equal(gate.started, 2);
    // The gate is free again.
    ask("d.test", false);
    assert.equal(calls.at(-1)?.host, "d.test");
  });
});

describe("outside sessions: fushi doctor and daemon.status", () => {
  it("doctor: N of M reachable, a warning naming the hosts at 0, nothing with no host to check", () => {
    const h = (host: string, reachable: boolean) => ({ host, reachable });
    assert.deepEqual(toolHostRows({ hosts: [h("a.test", true), h("b.test", true), h("c.test", false)] }), [
      { name: "tool hosts", level: "ok", detail: "2 of 3 reachable; not reachable: c.test" },
    ]);
    assert.deepEqual(toolHostRows({ hosts: [h("a.test", true)] }), [
      { name: "tool hosts", level: "ok", detail: "1 of 1 reachable" },
    ]);
    assert.deepEqual(toolHostRows({ hosts: [h("api.one.test", false), h("api.two.test", false)] }), [
      {
        name: "tool hosts",
        level: "warn",
        detail: "0 of 2 reachable (api.one.test, api.two.test): the network or a VPN may be down",
      },
    ]);
    const many = Array.from({ length: 7 }, (_, i) => h(`h${i}.test`, false));
    assert.equal(
      toolHostRows({ hosts: many })[0]?.detail,
      "0 of 7 reachable (h0.test, h1.test, h2.test, h3.test, h4.test and 2 more): the network or a VPN may be down",
    );
    assert.deepEqual(toolHostRows({ hosts: [] }), []);
  });

  it("doctor asks fushid for the check now; an older fushid without the method adds no line", async () => {
    const asked: string[] = [];
    const rows = await toolHostChecks({
      request: (async (method: string) => {
        asked.push(method);
        return { checkedAt: "2026-11-30T09:00:00Z", hosts: [{ host: "api.one.test", reachable: false }] };
      }) as never,
    });
    assert.deepEqual(asked, ["daemon.hostCheck"]);
    assert.equal(rows[0]?.level, "warn");
    assert.equal(rows[0]?.detail, "0 of 1 reachable (api.one.test): the network or a VPN may be down");
    const old = await toolHostChecks({
      request: (async () => {
        throw new Error("daemon.hostCheck is not available yet");
      }) as never,
    });
    assert.deepEqual(old, []);
  });

  it("checkTools checks every loaded tool's names once, and daemon.status shows the last check", async () => {
    const up = await listening();
    try {
      const { r } = reach({ "api.two.test": up.port }, await closedPort(), () =>
        Date.parse("2026-11-30T09:00:00Z"),
      );
      const c = await r.checkTools([
        { hosts: ["api.one.test", "*.wild.test"] },
        { hosts: [] },
        { hosts: ["api.one.test", "api.two.test"] },
      ]);
      const view = toolHostCheck(c);
      assert.deepEqual(view, {
        checkedAt: "2026-11-30T09:00:00.000Z",
        hosts: [
          { host: "api.one.test", reachable: false },
          { host: "api.two.test", reachable: true },
        ],
      });
      ToolHostCheck.parse(view);
      assert.deepEqual(toolHostRows(view), [
        { name: "tool hosts", level: "ok", detail: "1 of 2 reachable; not reachable: api.one.test" },
      ]);

      const db = migratedRegistry(join(mkdtempSync(join(tmpdir(), "fushi-toolhosts-")), "registry.db"));
      const base = {
        serverVersion: "0",
        persona: "fushi",
        startedAt: new Date("2026-11-30T08:00:00Z"),
        db,
        snapshot: () => ({ limited: false, adapters: [] }),
      };
      assert.equal(daemonStatus(base).toolHosts, undefined, "absent before the first check");
      const last = r.last();
      const st = daemonStatus({ ...base, toolHosts: () => (last ? toolHostCheck(last) : undefined) });
      assert.deepEqual(st.toolHosts, view);
      DaemonStatus.parse(st);
    } finally {
      await up.close();
    }
  });
});

describe("taint: the line is fushid's, so it marks no session", () => {
  it("a clean owner session's aggregate tool times out with its hosts unreachable: the line, and still clean", async () => {
    const { r } = reach({}, await closedPort());
    const yaml = (name: string, dataClass: string) => `  - name: ${name}
    description: A service's error rate by day.
    args:
      q: { type: string, maxLen: 200 }
    command: ${JSON.stringify([...HANG, "{q}"])}
    timeoutMs: 300
    cap: { bytes: 4000, lines: 40 }
    dataClass: ${dataClass}
    profiles: [owner]
    hosts: [api.one.test, api.two.test]
`;
    const h = harness({
      manifest: `tools:\n${yaml("acme_metrics", "aggregate")}${yaml("acme_user_metrics", "user-level")}`,
      userLevel: () => true,
      extra: {
        reachability: r,
        // The real runner in a pass-through sandbox with the spawn seam, and the manager's `reachability`.
        runTool: (spec, args, o) => runTool(spec, args, { ...o, sandbox: OPEN, spawn, killGraceMs: 100 }),
      },
    });
    const { q, sid } = await started(h, "e1", dm("is checkout's error rate up this week?"));
    const input = { q: "checkout 7d" };
    assert.equal((await q.pre(mcpName("acme_metrics"), input, "t1")).permissionDecision, "allow");
    const res = await q.tool("acme_metrics", input);
    assert.equal(res.isError, true);
    assert.equal(res.text, `timed out\n[fushid] ${LINE_ONE_TWO}`);
    await q.hook("PostToolUse", {
      tool_name: mcpName("acme_metrics"),
      tool_input: input,
      tool_use_id: "t1",
      tool_response: res.text,
    });
    const s = getSession(h.db, sid);
    assert.equal(s?.outsideContent, false, `marked: ${s?.outsideSources.join("; ")}`);
    assert.deepEqual(s?.outsideSources, []);
    assert.equal(r.probes, 2);

    // The twin: the same failure from a user-level tool marks, by the tool's class, as any of its reads.
    const twin = { q: "user 42" };
    await q.pre(mcpName("acme_user_metrics"), twin, "t2");
    const res2 = await q.tool("acme_user_metrics", twin);
    assert.equal(res2.text, `timed out\n[fushid] ${LINE_ONE_TWO}`);
    assert.equal(r.probes, 2, "the minute's answers are reused");
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    await finish(h, q, sid);
  });
});
