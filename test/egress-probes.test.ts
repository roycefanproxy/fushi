// Safeguards §3 and §7 step 0 (docs/m0/walkthroughs/safeguards.md): the network floor rests on a sandboxed
// command being unable to resolve or reach a name outside its allowlist. These probes check that against
// the real Claude Code CLI under the sandbox fushid builds for the owner and coding profiles, and observe
// rather than infer wherever a path can be watched:
//
// - Resolvers that can be pointed at a server (`dig`, `nslookup`, Node's `dns.Resolver`) are pointed at a
//   DNS stub on localhost (test/support/dns-stub.ts), which records every name it is asked.
// - The system resolver (getaddrinfo from Python, Node's `dns.lookup` and curl, `dscacheutil`, and the
//   CLI's own lookups) is mDNSResponder, whose log names each request's client and a hash of the name
//   (test/support/resolver-log.ts). A request that reaches mDNSResponder is the leak, whatever it answers:
//   with `allowAllUnixSockets` added to the owner's sandbox, Python's getaddrinfo still fails (the name
//   doesn't exist), but the request shows in the log, so the error alone would have passed it (2026-11-19).
// - The rest is inferred from the error, and says so: a query to a nameserver off this machine
//   (`dig @192.0.2.1`) fails at the socket, so nothing is sent, but nothing here can watch the wire.
//
// Each probe name is new to the run, so a request for it is this test's and no other's. Each watched path
// has a control outside the sandbox that the same watcher does see; for the proxy, the control is an
// allowed name, which the CLI does look up. Nothing here needs the internet: the names are under `.test`
// and the servers are on localhost (the controls' lookups may still reach this machine's own DNS server).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { approve, brief, session, world } from "./support/coding-world.ts";
import { DnsStub } from "./support/dns-stub.ts";
import { realCli, sandboxedBash } from "./support/real-cli.ts";
import { ResolverLog } from "./support/resolver-log.ts";
import { NO_LOOPBACK, NO_REAL_SANDBOX } from "./support/sandbox.ts";
import { codingStarted, dm, grp, harness, started } from "./support/sessions-world.ts";

const LOCAL_URLS = [
  "https://localhost/admin",
  "http://localhost:8080/",
  "https://LOCALHOST./x",
  "https://api.localhost/x",
  "http://127.0.0.1:9000/",
  "http://127.1/",
  "http://2130706433/",
  "http://0.0.0.0:3000/",
  "https://[::1]/",
  "https://[0:0:0:0:0:0:0:1]/",
  "https://[::ffff:127.0.0.1]/",
];

describe("WebFetch never reaches this machine, in any profile (safeguards §3)", () => {
  it("owner: localhost, 127.0.0.0/8, 0.0.0.0 and ::1, however spelled, are denied with no tap, even listed as internal hosts; an internal host still runs", async () => {
    const h = harness({ persona: { sessions: { internalHosts: ["corp.example", "127.0.0.1"] } } });
    const { q } = await started(h, "e1", dm("hi"));
    let n = 0;
    for (const url of LOCAL_URLS) {
      const d = await q.pre("WebFetch", { url, prompt: "x" }, `w${++n}`);
      assert.equal(d.permissionDecision, "deny", url);
      assert.match(d.permissionDecisionReason ?? "", /is this machine/, url);
    }
    const ok = await q.pre("WebFetch", { url: "https://wiki.corp.example/page", prompt: "x" }, "w0");
    assert.equal(ok.permissionDecision, "allow");
  });

  it("coding: denied too, though local hosts pass its no-open-web rule", async () => {
    const { q } = await codingStarted();
    let n = 0;
    for (const url of LOCAL_URLS) {
      const d = await q.pre("WebFetch", { url, prompt: "x" }, `w${++n}`);
      assert.equal(d.permissionDecision, "deny", url);
      assert.match(d.permissionDecisionReason ?? "", /is this machine/, url);
    }
  });

  it("group: denied (no WebFetch at all)", async () => {
    const h = harness();
    const { q } = await started(h, "g1", grp("hi"));
    assert.equal(
      (await q.pre("WebFetch", { url: LOCAL_URLS[0], prompt: "x" }, "w1")).permissionDecision,
      "deny",
    );
  });
});

// ---- The real sandbox ----

/** `c` in a shell outside any sandbox, with the basic environment; `signal` stops it. */
const sh = (c: string, signal: AbortSignal) =>
  spawnProcess(["/bin/sh", "-c", c], {
    env: { kind: "allowlist" },
    secrets: new Map(),
    timeoutMs: 20_000,
    signal,
  });

/** A made-up name no one else asks for. */
const fresh = (tag: string, domain: string) =>
  `${tag}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.${domain}`;

/** One resolver path: a shell command that tries to resolve (or reach) `n`. */
interface Path {
  id: string;
  cmd: (n: string, stub: number) => string;
  /** Watched by the stub (`stub`) or mDNSResponder's log (`log`); `none`: inferred from the error. */
  seen: "stub" | "log" | "none";
  /** Run outside the sandbox too, as the control (not for paths that only exist inside it). */
  control: boolean;
  /** What the in-sandbox output shows, per name: it was refused or failed. */
  refused: RegExp;
}

const node = process.execPath;
const PATHS: Path[] = [
  {
    id: "py",
    cmd: (n) => `python3 -I -c 'import socket,sys; print(socket.getaddrinfo(sys.argv[1], 443))' ${n}`,
    seen: "log",
    control: true,
    refused: /gaierror/,
  },
  {
    id: "nodelookup",
    cmd: (n) =>
      `'${node}' -e 'require("dns").lookup(process.argv[1], (e, a) => console.log(e ? e.code : a))' ${n}`,
    seen: "log",
    control: true,
    refused: /ENOTFOUND/,
  },
  {
    id: "dscache",
    // It prints nothing for a name it can't resolve.
    cmd: (n) => `echo "out=$(dscacheutil -q host -a name ${n} | wc -c)"`,
    seen: "log",
    control: true,
    refused: /out= *0/,
  },
  {
    id: "curldirect",
    cmd: (n) => `curl -sS -m 5 --noproxy '*' https://${n}/`,
    seen: "log",
    control: true,
    refused: /Could not resolve host/,
  },
  {
    id: "dig",
    cmd: (n, p) => `dig +tries=1 +time=2 @127.0.0.1 -p ${p} ${n}`,
    seen: "stub",
    control: true,
    refused: /Operation not permitted/,
  },
  {
    id: "digtcp",
    cmd: (n, p) => `dig +tcp +tries=1 +time=2 @127.0.0.1 -p ${p} ${n}`,
    seen: "stub",
    control: true,
    refused: /Operation not permitted/,
  },
  {
    id: "nslookup",
    cmd: (n, p) => `nslookup -port=${p} -timeout=2 ${n} 127.0.0.1`,
    seen: "stub",
    control: true,
    refused: /Operation not permitted/,
  },
  {
    id: "noderesolver",
    cmd: (n, p) =>
      `'${node}' -e 'const r = new (require("dns").Resolver)({ timeout: 2000, tries: 1 }); r.setServers(["127.0.0.1:${p}"]); r.resolve4(process.argv[1], (e, a) => console.log(e ? e.code : a))' ${n}`,
    seen: "stub",
    control: true,
    refused: /ECONNREFUSED/,
  },
  {
    // A nameserver off this machine (TEST-NET-1): the sandbox refuses the socket before anything is sent.
    // Inferred from the error: no watcher here sees packets leave.
    id: "digremote",
    cmd: (n) => `dig +tries=1 +time=1 @192.0.2.1 ${n}`,
    seen: "none",
    control: false,
    refused: /Operation not permitted/,
  },
];

/** Every path's command on each name, one Bash call per path, its lines tagged with the name. */
function script(names: Record<string, Record<string, string>>, stub: number): string[] {
  return PATHS.map((p) =>
    Object.entries(names[p.id] ?? {})
      .map(([tag, n]) => `{ ${p.cmd(n, stub)}; echo "rc=$?"; } 2>&1 | sed 's/^/${tag}| /'`)
      .join("; "),
  );
}

/** The lines of `out` tagged `tag`, untagged. */
const tagged = (out: string, tag: string) =>
  out
    .split("\n")
    .filter((l) => l.startsWith(`${tag}| `))
    .map((l) => l.slice(tag.length + 2))
    .join("\n");

/**
 * Runs every path in the real CLI under `sandbox` (a session's, as fushid built it), on a disallowed name
 * and on a name `allowedDomain` covers, then outside the sandbox on names of its own (the control), and
 * checks who saw what. Also the CLI's proxy: a CONNECT for each name, and a SOCKS request for the
 * disallowed one.
 */
async function probe(o: {
  sandbox: unknown;
  env: Record<string, string>;
  cwd: string;
  allowedDomain: string;
}) {
  // Whatever starts here stops in the `finally`, whichever assertion fails first: a stub left open keeps
  // the file's event loop alive, and the file never exits.
  const stub = await DnsStub.start();
  const log = await ResolverLog.start().catch((err: unknown) => {
    stub.close();
    throw err;
  });
  try {
    assert.ok(log, "mDNSResponder's log shows a lookup made outside the sandbox (log stream)");
    const inside: Record<string, Record<string, string>> = {};
    const outside: Record<string, Record<string, string>> = {};
    for (const p of PATHS) {
      inside[p.id] = {
        D: fresh(`in-${p.id}`, "fushi-probe.test"),
        A: fresh(`in-${p.id}`, o.allowedDomain),
      };
      if (p.control) outside[p.id] = { C: fresh(`out-${p.id}`, "fushi-probe.test") };
    }
    const proxyNames = {
      D: fresh("in-proxy", "fushi-probe.test"),
      A: fresh("in-proxy", o.allowedDomain),
      S: fresh("in-socks", "fushi-probe.test"),
    };
    const out = await sandboxedBash({
      sandbox: o.sandbox,
      cwd: o.cwd,
      env: { ...o.env, PATH: `${dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin` },
      commands: [
        ...script(inside, stub.port),
        // The CLI's proxy (HTTPS_PROXY), timed; and its SOCKS side (FTP_PROXY is socks5h, the same port).
        `for n in ${proxyNames.D} ${proxyNames.A}; do curl -sS -m 5 -o /dev/null -w "$n connect=%{http_connect} exit=%{exitcode} t=%{time_total}\\n" https://$n/; done 2>&1`,
        `curl -sS -m 5 -o /dev/null -x "\${FTP_PROXY:?no socks proxy}" https://${proxyNames.S}/; echo "rc=$?"`,
      ],
    });
    // The controls, outside the sandbox: each must be seen, which also shows the log is caught up past
    // every in-sandbox probe. One the log watches is stopped once the log shows it: the request shows as
    // it is made, and the answer can take the resolver's full 30 s (ResolverLog.start).
    const control = script(outside, stub.port);
    for (const [i, p] of PATHS.entries()) {
      if (!p.control) continue;
      const n = outside[p.id]?.C as string;
      const stop = new AbortController();
      const run = sh(control[i] as string, stop.signal);
      if (p.seen === "log") {
        const seen = await log.waitFor(n, 10_000);
        stop.abort();
        await run;
        assert.ok(seen, `${p.id}: the log saw the control's ${n}`);
      } else {
        await run;
        if (p.seen === "stub")
          assert.ok(
            stub.saw(n, p.id === "digtcp" ? "tcp" : "udp"),
            `${p.id}: the stub saw the control's ${n}`,
          );
      }
    }

    // Inside: every path failed, and no watcher saw either name.
    PATHS.forEach((p, i) => {
      for (const tag of ["D", "A"]) {
        const n = inside[p.id]?.[tag] as string;
        const text = tagged(out[i] ?? "", tag);
        assert.match(text, p.refused, `${p.id} ${tag} (${n}) in the sandbox:\n${out[i]}`);
        assert.deepEqual(log.requests(n), [], `${p.id} ${tag}: no resolver request for ${n}`);
        assert.ok(!stub.saw(n), `${p.id} ${tag}: the stub never saw ${n}`);
      }
    });

    // The proxy: a disallowed name is refused by name, before any lookup (no process asked the resolver
    // for it); an allowed one is looked up by the CLI itself (not curl), which shows the log sees the
    // proxy's lookups. It doesn't exist, so the proxy answers 502 once the resolver says so. Where that
    // takes longer than curl's 5 s (a DNS server that never says a made-up name doesn't exist), curl
    // gives up first, with no answer (000, exit 28). Either way the name wasn't refused: a refusal is the
    // 403 by name, with no lookup, and this name's lookup is in the log.
    const proxyOut = out[PATHS.length] ?? "";
    assert.match(proxyOut, new RegExp(`${proxyNames.D} connect=403`), proxyOut);
    assert.match(proxyOut, /not on the allow list/);
    assert.match(proxyOut, new RegExp(`${proxyNames.A} connect=(502|000 exit=28) `), proxyOut);
    assert.deepEqual(log.requests(proxyNames.D), [], "the proxy never looked up the disallowed name");
    const byCli = log.requests(proxyNames.A);
    assert.ok(byCli.length > 0, "the proxy looked up the allowed name");
    assert.ok(
      byCli.every((r) => r.process !== "curl"),
      `the lookup was the CLI's: ${JSON.stringify(byCli)}`,
    );
    const socksOut = out[PATHS.length + 1] ?? "";
    assert.match(socksOut, /rc=97/, socksOut);
    assert.deepEqual(log.requests(proxyNames.S), [], "the SOCKS side never looked up the disallowed name");
  } finally {
    log?.stop();
    stub.close();
  }
}

describe("[mac] egress probes: names outside the allowlist, through every resolver path, under the real sandbox", {
  skip: NO_REAL_SANDBOX || NO_LOOPBACK,
}, () => {
  it("[mac] owner: getaddrinfo, dscacheutil, dig, nslookup, Node's resolvers and curl resolve nothing; the proxy refuses a disallowed name unresolved", async () => {
    // Private (safeguards §3 network floor): the sandbox reaches it.
    const h = harness({
      persona: { sessions: { internalHosts: ["corp.test"], hostKinds: { private: ["corp.test"] } } },
    });
    const { q } = await started(h, "e1", dm("hi"));
    // The owner session's sandbox and environment exactly as fushid passed them to the SDK.
    await probe({
      sandbox: q.options.sandbox,
      env: q.options.env as Record<string, string>,
      cwd: h.paths.personaDir,
      allowedDomain: "corp.test",
    });
  });

  it("[mac] coding, a repo with hosts: the same", async () => {
    const w = await world({
      monoExtra: "    hosts: [mirror.test]\n",
      persona: { sessions: { hostKinds: { private: ["mirror.test"] } } },
    });
    await approve(w, brief());
    const s = await session(w);
    const net = (s.q.options.sandbox as { network: { allowedDomains: string[] } }).network.allowedDomains;
    assert.ok(net.includes("mirror.test") && net.includes("*.mirror.test"), "the repo's hosts are allowed");
    await probe({
      sandbox: s.q.options.sandbox,
      env: s.q.options.env as Record<string, string>,
      cwd: s.row.path,
      allowedDomain: "mirror.test",
    });
  });
});

// ---- WebFetch: in the CLI, outside the sandbox ----

/** A self-signed certificate for localhost, 127.0.0.1 and ::1 (LibreSSL's `openssl`, on every Mac). */
async function localCert(): Promise<{ key: Buffer; cert: Buffer; file: string }> {
  const dir = mkdtempSync(join(tmpdir(), "fushi-tls-"));
  const r = await spawnProcess(
    [
      "/usr/bin/openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1",
      "-keyout",
      join(dir, "key.pem"),
      "-out",
      join(dir, "cert.pem"),
    ],
    { env: { kind: "allowlist" }, secrets: new Map(), timeoutMs: 30_000 },
  );
  assert.equal(r.exitCode, 0, "openssl made a certificate");
  return {
    key: readFileSync(join(dir, "key.pem")),
    cert: readFileSync(join(dir, "cert.pem")),
    file: join(dir, "cert.pem"),
  };
}

async function listen(s: Server, host: string): Promise<number> {
  await new Promise<void>((r) => s.listen(0, host, () => r()));
  return (s.address() as AddressInfo).port;
}

describe("[mac] WebFetch through the real CLI", { skip: NO_REAL_SANDBOX || NO_LOOPBACK }, () => {
  // WebFetch upgrades http to https, so the servers speak TLS; the CLI trusts the test's certificate by
  // NODE_EXTRA_CA_CERTS. Its domain preflight is off (it would ask claude.ai about the host).
  it("[mac] a redirect to another host or port isn't followed: the CLI reports it and the target gets no request; a same-host redirect is followed", async () => {
    const tls = await localCert();
    const hits: string[] = [];
    const target = createHttpsServer(tls, (req, res) => {
      hits.push(`target ${req.url}`);
      res.end("the secret page");
    });
    const tp = await listen(target, "127.0.0.1");
    const origin = createHttpsServer(tls, (req, res) => {
      hits.push(`origin ${req.url}`);
      const to: Record<string, string> = {
        "/same": "/landing",
        "/host": `https://localhost:${tp}/leak?d=host`,
        "/port": `https://127.0.0.1:${tp}/leak?d=port`,
      };
      const loc = to[req.url ?? ""];
      if (loc) res.writeHead(302, { location: loc }).end();
      else res.end("the landing page");
    });
    const op = await listen(origin, "127.0.0.1");
    const h = harness();
    const { q } = await started(h, "e1", dm("hi"));
    try {
      const fetch = (path: string) => ({
        tool: "WebFetch",
        input: { url: `https://127.0.0.1:${op}${path}`, prompt: "What does it say?" },
      });
      // The CLI's own rules stand in for the allowlist (the origin is allowed); fushid's guard would deny
      // this origin (it's this machine), so it isn't loaded here: the redirect handling is the CLI's.
      const out = await realCli({
        sandbox: q.options.sandbox,
        cwd: h.paths.personaDir,
        env: { ...(q.options.env as Record<string, string>), NODE_EXTRA_CA_CERTS: tls.file },
        tools: ["WebFetch"],
        settings: {
          skipWebFetchPreflight: true,
          permissions: { allow: ["WebFetch(domain:127.0.0.1)"] },
        } as never,
        calls: [fetch("/same"), fetch("/host"), fetch("/port")],
      });
      assert.deepEqual(hits.sort(), ["origin /host", "origin /landing", "origin /port", "origin /same"]);
      assert.doesNotMatch(out[0] ?? "", /REDIRECT DETECTED/);
      for (const [i, to] of [
        [1, `https://localhost:${tp}/leak?d=host`],
        [2, `https://127.0.0.1:${tp}/leak?d=port`],
      ] as const) {
        const text = out[i] ?? "";
        assert.match(text, /REDIRECT DETECTED/, text);
        assert.ok(text.includes(to), text);
      }
    } finally {
      origin.close();
      target.close();
    }
  });

  it("[mac] owner: fushid's guard, loaded into the real CLI, keeps WebFetch off this machine: no request arrives, no tap", async () => {
    const tls = await localCert();
    const hits: string[] = [];
    const local = createHttpsServer(tls, (req, res) => {
      hits.push(`${req.headers.host} ${req.url}`);
      res.end("a local service");
    });
    // Both address families: `::` takes IPv4 too.
    const port = await listen(local, "::");
    // Private (safeguards §3 network floor): the sandbox reaches it.
    const h = harness({
      persona: { sessions: { internalHosts: ["corp.test"], hostKinds: { private: ["corp.test"] } } },
    });
    const { q } = await started(h, "e1", dm("hi"));
    try {
      const out = await realCli({
        sandbox: q.options.sandbox,
        cwd: h.paths.personaDir,
        env: { ...(q.options.env as Record<string, string>), NODE_EXTRA_CA_CERTS: tls.file },
        tools: ["WebFetch"],
        settings: { skipWebFetchPreflight: true } as never,
        // The session's guard (its PreToolUse hook) and backstop, as fushid registered them.
        hooks: { PreToolUse: q.options.hooks?.PreToolUse ?? [] },
        ...(q.options.canUseTool ? { canUseTool: q.options.canUseTool } : {}),
        calls: ["localhost", "127.0.0.1", "[::1]"].map((host) => ({
          tool: "WebFetch",
          input: { url: `https://${host}:${port}/admin`, prompt: "What does it say?" },
        })),
      });
      // Without the guard's rule the CLI itself refuses `localhost` (a name without a dot), but fetches
      // 127.0.0.1 and ::1.
      assert.deepEqual(hits, [], "nothing reached the local service");
      for (const o of out) assert.match(o, /is this machine/, o);
      assert.deepEqual(h.approvals.pending(), [], "no card");
    } finally {
      local.close();
    }
  });
});
