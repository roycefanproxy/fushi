// Tool health on the real macOS sandbox and the kernel's real log stream (owner decision 2026-12-10). A fake
// CLI (a node script) plays the incident's: it needs the Keychain, its tool doesn't declare `keychain`, and
// when refused it prints its own error with advice to move its key into a plain file. The session must get
// FUSHI's words instead, naming the pack fix; the owner hears it once; doctor warns; a passing check brings
// the tool back. Nothing here reaches the real Keychain: undeclared, the sandbox refuses `security` and the
// Keychains' folder (of a home made for the test) before either is touched, and once "fixed" the fake CLI
// skips them. Then one probe per block kind: each profile's tag reaches the kernel's line.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { toolHealthRows } from "../src/cli/doctor.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { memoryNotices } from "../src/core/audit/once.ts";
import {
  type DenialStream,
  openDenialStream,
  ReaderRecord,
  streamArgv,
} from "../src/core/manifests/denials.ts";
import { type RunOptions, type RunSignals, runTool } from "../src/core/manifests/run.ts";
import { ToolSpec } from "../src/core/manifests/schema.ts";
import { ToolHealth } from "../src/core/packs/health.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { toolHealthRow } from "../src/core/registry/index.ts";
import { mcpName } from "../src/core/sessions/profiles.ts";
import { audits, migratedRegistry } from "./support/registry.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";
import { dm, finish, harness, started } from "./support/sessions-world.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-health-mac-")));
const home = join(root, "home");
const fushiHome = join(home, ".fushi");
mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
mkdirSync(fushiHome, { recursive: true });
const homes = { home, fushiHome };
const marker = join(root, "fixed");
const cli = join(root, "acme-docs.cjs");
writeFileSync(
  cli,
  `// A CLI that keeps its login key in the Keychain (as the incident's did): refused, it gives its own advice.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const [, , marker, home, mode, arg] = process.argv;
const fail = (m) => { process.stderr.write(m + "\\n"); process.exit(1); };
if (mode === "fetch" || mode === "status") {
  if (!fs.existsSync(marker)) {
    const r = spawnSync("/usr/bin/security", ["help"]);
    let blocked = r.error !== undefined;
    try { fs.closeSync(fs.openSync(home + "/Library/Keychains/login.keychain-db", "r")); } catch (e) { if (e.code === "EPERM") blocked = true; }
    if (blocked) fail("keychain access blocked; move your key into a plain file with --insecure-key-file");
  }
  process.stdout.write(mode === "fetch" ? "# The doc\\n" : "logged in\\n");
} else if (mode === "exec3") {
  // Looks the key up through \`security\`, three times, each in a child of its own and 200 ms apart (as a CLI
  // retrying would): the kernel drops lines in bursts when the machine is busy, so one call's attempts are
  // spread past one burst.
  let blocked = false;
  for (let i = 0; i < 3; i++) {
    if (i > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    if (spawnSync("/usr/bin/security", ["help"]).error) blocked = true;
  }
  if (blocked) fail("keychain access blocked; move your key into a plain file with --insecure-key-file");
  process.stdout.write("# The doc\\n");
} else if (mode === "netrc") {
  try { fs.readFileSync(home + "/.netrc"); } catch (e) { fail("netrc: " + e.code); }
} else if (mode === "write") {
  try { fs.writeFileSync(arg, "x"); } catch (e) { fail("write: " + e.code); }
} else if (mode === "incidental_write_own_error") {
  // Attempts incidental writes outside declared folders (as git/OS libraries do), ignores the sandbox denies,
  // and fails with a self-contained missing-path error (exit 128) — the 2026-12-17 live false-alarm shape.
  for (let i = 0; i < 3; i++) {
    if (i > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    try { fs.writeFileSync(arg, "x"); } catch {}
  }
  process.stderr.write("fatal: path 'services/app/x.go' does not exist in '0123456789abcdef0123456789abcdef01234567'\\n");
  process.exit(128);
} else if (mode === "launchctl") {
  const r = spawnSync("/bin/launchctl", ["version"]);
  if (r.error) fail("launchctl: " + r.error.code);
} else if (mode === "connect") {
  const s = require("node:net").connect(443, "192.0.2.1");
  s.on("error", (e) => fail("connect: " + e.code));
  s.on("connect", () => process.exit(0));
}
`,
);

const program = process.execPath;
const docRead = ToolSpec.parse({
  name: "doc_read",
  description: "Read a doc.",
  args: { doc: { type: "string", maxLen: 100 } },
  command: [program, cli, marker, home, "fetch", "{doc}"],
  timeoutMs: 20_000,
  cap: { bytes: 4096, lines: 100 },
  dataClass: "docs",
  profiles: ["owner"],
  check: { args: [cli, marker, home, "status"], timeoutMs: 20_000 },
});

const baseEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C" };
const runOptions = (db: ReturnType<typeof migratedRegistry>, over: Partial<RunOptions> = {}): RunOptions => ({
  repos: { repos: [] },
  secrets: new Map(),
  audit: new AuditLog(db),
  actor: "s1",
  homes,
  ownerPath: undefined,
  baseEnv,
  killGraceMs: 200,
  ...over,
});

/**
 * A watched call's waits (`ToolHealth`'s `callAttachMs`, and its `sleep` for the lines after a failure) in
 * the tests that check a call's diagnosis: fushid's own (`CALL_ATTACH_MS`, 750 ms for the reader's header,
 * and `LINES_GRACE_MS`, 50 ms for the lines) are product limits these tests don't check. On a Mac whose
 * endpoint scanner checks every new process, during the whole suite, a watched call's diagnosis came back
 * empty (its result was the tool's own words) three times, and passed alone: what a reader whose header comes
 * late, or a sandboxd report written late, gives. Here each gets seconds; a call whose reader never starts,
 * or whose line never comes, still fails.
 */
const WATCH = {
  callAttachMs: 10_000,
  sleep: () => new Promise<void>((r) => setTimeout(r, 3_000)),
};

describe("tool health on the real sandbox", () => {
  it("[mac] a CLI that needs the Keychain, undeclared: FUSHI's words, the owner told once, doctor warns, a fix brings it back", {
    skip: NO_REAL_SANDBOX,
    timeout: 120_000,
  }, async (t) => {
    const probe = await openDenialStream()();
    if ("unavailable" in probe) {
      t.skip(`no kernel log stream here: ${probe.unavailable}`);
      return;
    }
    probe.close();
    const db = migratedRegistry(join(root, "r1", "fushi.sqlite"));
    const audit = new AuditLog(db);
    const told: string[] = [];
    const health = new ToolHealth({
      db,
      audit,
      notify: (x) => told.push(x),
      notices: memoryNotices(),
      version: "v0.3.29",
      homes,
      packOf: () => ({ name: "acme" }),
      tools: () => [docRead],
      run: (spec, args, r) =>
        runTool(spec, args, {
          ...runOptions(db, { actor: "fushid", signal: r.signal, signals: r.signals, tagged: r.tagged }),
          audit: { write: (row) => audit.write({ ...row, kind: r.kind }) },
        }),
      openStream: openDenialStream(),
      stopped: () => false,
    });

    // The session's call, as the session manager runs it: the runner's signals, then tool health.
    let signals: RunSignals | undefined;
    const ran = await runTool(docRead, { doc: "d1" }, runOptions(db, { signals: (s) => (signals = s) }));
    assert.equal(ran.outcome, "failed");
    assert.match(ran.reason ?? "", /plain file/, "the CLI's own advice, as the runner got it");
    const served = await health.afterCall(docRead, { doc: "d1" }, ran, signals, {
      owner: true,
      signal: new AbortController().signal,
    });
    assert.equal(served.outcome, "failed");
    assert.doesNotMatch(served.reason ?? "", /plain file|insecure|move your key/);
    assert.match(served.reason ?? "", /^(likely )?a FUSHI setup problem, not your input/);
    assert.match(served.reason ?? "", /the Keychain/);
    assert.match(served.reason ?? "", /its pack needs keychain: true/);
    assert.equal(told.length, 1, told.join("\n"));
    assert.match(told[0] ?? "", /If doc_read is meant to use the Keychain, add `keychain: true` to it/);
    assert.equal(toolHealthRow(db, "doc_read")?.state, "setup");
    const doctor = toolHealthRows(health.report());
    assert.ok(doctor.some((r) => r.level === "warn" && /doc_read: .*out of service/.test(r.detail)));

    // The owner's pack fix (here: the CLI no longer needs it); the owner's request re-checks it.
    writeFileSync(marker, "");
    const again = await health.diagnose("doc_read", new AbortController().signal);
    assert.match(again.text, /^doc_read: working\. Its check passed under watch/);
    assert.equal(toolHealthRow(db, "doc_read")?.state, "working");
    assert.equal(told.length, 2);
    assert.match(told[1] ?? "", /doc_read works again/);
  });
});

/**
 * Runs `spec` with a stream open and returns the tags the kernel reported for its nonces: up to three tries
 * until one names `want` (when given), since the kernel drops lines, more under load (a diagnosis retries
 * once; this checks the kernel itself, not the diagnosis).
 */
async function watched(
  spec: ToolSpec,
  db: ReturnType<typeof migratedRegistry>,
  want?: RegExp,
): Promise<{
  tags: string[];
  signals: RunSignals | undefined;
}> {
  let last: RunSignals | undefined;
  for (let i = 0; i < 3; i++) {
    const s = (await openDenialStream()()) as DenialStream;
    try {
      let sig: RunSignals | undefined;
      await runTool(spec, {}, runOptions(db, { signals: (x) => (sig = x), tagged: (n) => s.expect(n) }));
      await new Promise((r) => setTimeout(r, 100));
      last = sig;
      const tags = (sig?.nonces ?? []).flatMap((n) => s.take(n)).map((d) => `${d.tag} ${d.op}`);
      const done = want
        ? tags.some((t) => want.test(t))
        : tags.length > 0 || (sig?.deniedHosts.length ?? 0) > 0;
      if (done) return { tags, signals: sig };
    } finally {
      s.close();
    }
  }
  return { tags: [], signals: last };
}

describe("tool health: each block kind's tag reaches the kernel's line", () => {
  const kind = (mode: string, extra: string[] = [], over: Record<string, unknown> = {}) =>
    ToolSpec.parse({
      name: `probe_${mode}`,
      description: "A probe.",
      command: [program, cli, `${marker}-none`, home, mode, ...extra],
      timeoutMs: 20_000,
      cap: { bytes: 4096, lines: 100 },
      dataClass: "aggregate",
      profiles: ["owner"],
      ...over,
    });

  it("[mac] the Keychain, a credential file, a write outside its folders, a denied program, a direct connection, a refused host", {
    skip: NO_REAL_SANDBOX,
    timeout: 120_000,
  }, async (t) => {
    const probe = await openDenialStream()();
    if ("unavailable" in probe) {
      t.skip(`no kernel log stream here: ${probe.unavailable}`);
      return;
    }
    probe.close();
    const db = migratedRegistry(join(root, "r2", "fushi.sqlite"));
    const has = (tags: string[], want: RegExp) =>
      assert.ok(
        tags.some((x) => want.test(x)),
        tags.join("; "),
      );
    const tagged = async (spec: ToolSpec, want: RegExp) => has((await watched(spec, db, want)).tags, want);
    await tagged(kind("status"), /^keychain process-exec/);
    writeFileSync(join(home, ".netrc"), "machine example.com login x password y\n");
    await tagged(kind("netrc"), /^read file-(read|test)/);
    await tagged(kind("write", [join(root, "outside.txt")]), /^write file-write/);
    await tagged(kind("launchctl"), /^program process-exec/);
    await tagged(kind("connect"), /^network network-outbound/);
    // A refused host is the proxy's (lossless), named by the call itself.
    const curl = ToolSpec.parse({
      name: "probe_host",
      description: "A probe.",
      command: ["/usr/bin/curl", "-sS", "-o", "/dev/null", "http://evil.example/"],
      timeoutMs: 20_000,
      cap: { bytes: 4096, lines: 100 },
      dataClass: "aggregate",
      profiles: ["owner"],
      hosts: ["api.example.com"],
    });
    const host = await watched(curl, db);
    assert.deepEqual(host.signals?.deniedHosts, ["evil.example"]);
  });
});

describe("tool health on the real sandbox: a tool FUSHI can't otherwise diagnose", () => {
  it("[mac] no check, with hosts (not safe to run again): its FIRST failed call gets FUSHI's words naming keychain: true as likely, and no reader outlives it", {
    skip: NO_REAL_SANDBOX,
    timeout: 120_000,
  }, async (t) => {
    const probe = await openDenialStream()();
    if ("unavailable" in probe) {
      t.skip(`no kernel log stream here: ${probe.unavailable}`);
      return;
    }
    probe.close();
    const manifest = `tools:
  - name: doc_read
    description: Read a doc.
    args:
      doc: { type: string, maxLen: 100 }
    command: [${JSON.stringify(program)}, ${JSON.stringify(cli)}, ${JSON.stringify(`${marker}-never`)}, ${JSON.stringify(home)}, exec3, "{doc}"]
    timeoutMs: 20000
    cap: { bytes: 4096, lines: 100 }
    dataClass: docs
    profiles: [owner]
    hosts: [api.acme.example]
`;
    const db = migratedRegistry(join(root, "r3", "fushi.sqlite"));
    const told: string[] = [];
    const health = new ToolHealth({
      db,
      audit: new AuditLog(db),
      notify: (x) => told.push(x),
      notices: memoryNotices(),
      version: "v0.3.29",
      homes,
      packOf: () => ({ name: "acme" }),
      // The loaded manifest, as the session's (a call is judged only against its own tool's manifest).
      tools: () => [
        ToolSpec.parse({
          name: "doc_read",
          description: "Read a doc.",
          command: [program],
          timeoutMs: 20_000,
          cap: { bytes: 4096, lines: 100 },
          dataClass: "docs",
          profiles: ["owner"],
        }),
      ],
      run: async () => {
        throw new Error("never re-run: it isn't safe to run again");
      },
      openStream: openDenialStream(),
      captureCalls: () => true,
      ...WATCH,
      stopped: () => false,
    });
    const h = harness({
      manifest,
      extra: {
        toolHealth: health,
        // The real runner, sandbox and stream, with the session's own options.
        runTool: (spec, args, o) => runTool(spec, args, { ...o, baseEnv, killGraceMs: 200 }),
      },
    });
    const { q, sid } = await started(h, "e1", dm("read the design doc"));
    await q.pre(mcpName("doc_read"), { doc: "d1" }, "t1");
    const res = await q.tool("doc_read", { doc: "d1" });
    assert.equal(res.isError, true);
    assert.match(
      res.text,
      /^failed: likely a FUSHI setup problem, not your input: FUSHI's sandbox kept doc_read from the Keychain/,
    );
    assert.match(res.text, /If it is meant to use the Keychain, its pack needs keychain: true/);
    assert.doesNotMatch(res.text, /plain file|insecure|move your key/);
    assert.equal(told.length, 1);
    assert.match(told[0] ?? "", /^Likely a FUSHI setup problem: doc_read/);
    assert.equal(health.captureReport().watched, 1);
    // No reader outlives the call: none of this process's children is a log stream.
    const mine = async () => {
      const ps = await spawnProcess(["/bin/ps", "-axo", "ppid=,command="], {
        env: { kind: "allowlist" },
        secrets: new Map(),
        timeoutMs: 10_000,
        capture: { bytes: 1_048_576 },
      });
      return ps.stdout.text
        .split("\n")
        .filter((l) => l.trim().startsWith(`${process.pid} `) && l.includes("log stream"));
    };
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(await mine(), []);
    await q.hook("PostToolUse", {
      tool_name: mcpName("doc_read"),
      tool_input: { doc: "d1" },
      tool_use_id: "t1",
      tool_response: res.text,
    });
    await finish(h, q, sid);
  });
});

describe("tool health on the real sandbox: a CLI whose launcher runs a native binary that asks `security` (the incident's shape)", () => {
  it("[mac] its FIRST failed call names keychain: true, whether the kernel or sandboxd reports the denial", {
    skip: NO_REAL_SANDBOX,
    timeout: 120_000,
  }, async (t) => {
    const probe = await openDenialStream()();
    if ("unavailable" in probe) {
      t.skip(`no kernel log stream here: ${probe.unavailable}`);
      return;
    }
    probe.close();
    // As the incident's CLI: a node launcher execs a native binary, whose Keychain lookup runs
    // /usr/bin/security in a forked child (a Go CLI's keyring library does), and which prints its own advice
    // when that is refused. The binary is built new for each run, with a name and code of its own: the
    // kernel hands a program's first denials to sandboxd, whose report is then the only line there is.
    const dir = join(root, `native-${randomBytes(4).toString("hex")}`);
    mkdirSync(dir, { recursive: true });
    const bin = join(dir, `acme-cli-${randomBytes(4).toString("hex")}`);
    writeFileSync(
      `${bin}.c`,
      `#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>
static const char build[] = "${randomBytes(8).toString("hex")}";
int main(void) {
  if (build[0] == 0) return 2;
  pid_t p = fork();
  if (p < 0) return 3;
  if (p == 0) {
    char *args[] = {"/usr/bin/security", "help", NULL};
    execv(args[0], args);
    _exit(127);
  }
  int st = 0;
  waitpid(p, &st, 0);
  if (WIFEXITED(st) && WEXITSTATUS(st) == 127) {
    fprintf(stderr, "keychain access blocked; move your key into a plain file with --insecure-key-file\\n");
    return 1;
  }
  printf("# The doc\\n");
  return 0;
}
`,
    );
    const tools = await spawnProcess(["/usr/bin/xcode-select", "-p"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 10_000,
    });
    if (tools.exitCode !== 0) {
      t.skip("no compiler here (no developer tools)");
      return;
    }
    const cc = await spawnProcess(["/usr/bin/cc", "-O1", "-o", bin, `${bin}.c`], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 60_000,
    });
    assert.equal(cc.exitCode, 0, cc.stderr.text);
    const launcher = join(dir, "acme-cli.cjs");
    writeFileSync(
      launcher,
      `const { execFileSync } = require("node:child_process");
try { execFileSync(${JSON.stringify(bin)}, process.argv.slice(2), { stdio: "inherit" }); }
catch (e) { process.exit(e.status || 1); }
`,
    );
    // The incident's tool as installed: no check, hosts and writable folders, not idempotent (watched).
    const manifest = `tools:
  - name: doc_read
    description: Read a doc.
    args:
      doc: { type: string, maxLen: 100 }
    command: [${JSON.stringify(program)}, ${JSON.stringify(launcher)}, fetch, "{doc}"]
    timeoutMs: 20000
    cap: { bytes: 4096, lines: 100 }
    dataClass: docs
    profiles: [owner]
    hosts: [api.acme.example]
    writable: ["~/.acme-cli"]
`;
    const loaded = ToolSpec.parse({
      name: "doc_read",
      description: "Read a doc.",
      command: [program],
      timeoutMs: 20_000,
      cap: { bytes: 4096, lines: 100 },
      dataClass: "docs",
      profiles: ["owner"],
      hosts: ["api.acme.example"],
      writable: ["~/.acme-cli"],
    });
    const db = migratedRegistry(join(root, "r5", "fushi.sqlite"));
    const told: string[] = [];
    const health = new ToolHealth({
      db,
      audit: new AuditLog(db),
      notify: (x) => told.push(x),
      notices: memoryNotices(),
      version: "v0.3.29",
      homes,
      packOf: () => ({ name: "acme" }),
      tools: () => [loaded],
      run: async () => {
        throw new Error("never re-run: it isn't safe to run again");
      },
      openStream: openDenialStream(),
      captureCalls: () => true,
      ...WATCH,
      stopped: () => false,
    });
    const h = harness({
      manifest,
      extra: {
        toolHealth: health,
        // The real runner, sandbox and reader, with the session's own options.
        runTool: (spec, args, o) => runTool(spec, args, { ...o, homes, baseEnv, killGraceMs: 200 }),
      },
    });
    const { q, sid } = await started(h, "e1", dm("read the design doc"));
    await q.pre(mcpName("doc_read"), { doc: "d1" }, "t1");
    const res = await q.tool("doc_read", { doc: "d1" });
    assert.equal(res.isError, true);
    assert.match(
      res.text,
      /^failed: likely a FUSHI setup problem, not your input: FUSHI's sandbox kept doc_read from the Keychain/,
      res.text,
    );
    assert.match(res.text, /If it is meant to use the Keychain, its pack needs keychain: true/);
    assert.doesNotMatch(res.text, /plain file|insecure|move your key/);
    assert.equal(told.length, 1);
    assert.equal(health.captureReport().watched, 1);
    await q.hook("PostToolUse", {
      tool_name: mcpName("doc_read"),
      tool_input: { doc: "d1" },
      tool_use_id: "t1",
      tool_response: res.text,
    });
    await finish(h, q, sid);
  });
});

describe("tool health: the production reader on the real kernel log", () => {
  it("[mac] this install's exact reader command (its ID clause included) receives a real tagged denial, parsed to its nonce and tag", {
    skip: NO_REAL_SANDBOX,
    timeout: 120_000,
  }, async (t) => {
    // A scratch install: its own reader ID and record, as fushid makes them in its home.
    const record = new ReaderRecord(join(root, "readers"));
    assert.ok(streamArgv(record.id).at(-1)?.endsWith(`AND subsystem != "fushi.${record.id}"`));
    const open = openDenialStream({ record });
    const db = migratedRegistry(join(root, "r4", "fushi.sqlite"));
    const probe = ToolSpec.parse({
      name: "probe_keychain",
      description: "A probe.",
      command: [program, cli, `${marker}-none`, home, "status"],
      timeoutMs: 20_000,
      cap: { bytes: 4096, lines: 100 },
      dataClass: "aggregate",
      profiles: ["owner"],
    });
    // Up to three tries: the kernel drops a line now and then (this checks the reader, not the loss).
    let got: Array<{ nonce: string; tag: string; op: string }> = [];
    let nonce = "";
    for (let i = 0; i < 3 && got.length === 0; i++) {
      const s = await open();
      if ("unavailable" in s) {
        t.skip(`no kernel log stream here: ${s.unavailable}`);
        return;
      }
      try {
        await runTool(
          probe,
          {},
          runOptions(db, {
            tagged: (n) => {
              nonce = n;
              s.expect(n);
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 200));
        got = s.take(nonce).filter((d) => d.tag === "keychain");
      } finally {
        s.close();
      }
    }
    assert.ok(got.length > 0, "no tagged line reached this install's reader");
    assert.equal(got[0]?.nonce, nonce);
    assert.equal(got[0]?.tag, "keychain");
    assert.match(got[0]?.op ?? "", /^process-exec/);
    // Stopped: none of this process's children is a reader any more.
    await new Promise((r) => setTimeout(r, 300));
    const ps = await spawnProcess(["/bin/ps", "-axo", "ppid=,command="], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 10_000,
      capture: { bytes: 1_048_576 },
    });
    assert.ok(
      !ps.stdout.text
        .split("\n")
        .some((l) => l.trim().startsWith(`${process.pid} `) && l.includes(record.id)),
    );
  });
});

describe("tool health on the real sandbox: call's own error with incidental write denies (owner decision 2026-12-17)", () => {
  it("[mac] exit 128 with `fatal: path … does not exist` plus real Seatbelt write denies: no setup verdict, no notice, tool stays working", {
    skip: NO_REAL_SANDBOX,
    timeout: 120_000,
  }, async (t) => {
    const probe = await openDenialStream()();
    if ("unavailable" in probe) {
      t.skip(`no kernel log stream here: ${probe.unavailable}`);
      return;
    }
    probe.close();
    const outside = join(root, "incidental-outside.txt");
    // Re-runnable tool with no check, no hosts, no writable folders — same shape as `code_read`.
    const readTool = ToolSpec.parse({
      name: "code_read_sim",
      description: "Read a file at a commit.",
      command: [program, cli, `${marker}-none`, home, "incidental_write_own_error", outside],
      timeoutMs: 20_000,
      cap: { bytes: 4096, lines: 100 },
      dataClass: "code",
      profiles: ["owner"],
      hosts: [],
    });
    const db = migratedRegistry(join(root, "r6", "fushi.sqlite"));
    const audit = new AuditLog(db);
    const told: string[] = [];
    const health = new ToolHealth({
      db,
      audit,
      notify: (x) => told.push(x),
      notices: memoryNotices(),
      version: "v0.3.29",
      homes,
      packOf: () => ({ name: "git" }),
      tools: () => [readTool],
      run: (spec, args, r) =>
        runTool(spec, args, {
          ...runOptions(db, {
            actor: "fushid",
            signal: r.signal,
            signals: r.signals,
            tagged: r.tagged,
            ...(r.built ? { built: r.built } : {}),
          }),
          audit: { write: (row) => audit.write({ ...row, kind: r.kind }) },
        }),
      openStream: openDenialStream(),
      ...WATCH,
      stopped: () => false,
    });
    // Start from known-working, as in production.
    await health.afterCall(
      readTool,
      {},
      {
        tool: "code_read_sim",
        dataClass: "code",
        outcome: "ok",
        text: "package app\n",
        truncated: false,
        exitCode: 0,
        timedOut: false,
      },
      { tool: "code_read_sim", outcome: "ok", nonces: [], deniedHosts: [], stopped: false },
      { owner: true, signal: new AbortController().signal },
    );
    assert.equal(toolHealthRow(db, "code_read_sim")?.state, "working");

    let signals: RunSignals | undefined;
    const ran = await runTool(readTool, {}, runOptions(db, { signals: (s) => (signals = s) }));
    assert.equal(ran.outcome, "failed");
    assert.equal(ran.exitCode, 128);
    assert.match(ran.reason ?? "", /fatal: path 'services\/app\/x\.go' does not exist/);

    const served = await health.afterCall(readTool, {}, ran, signals, {
      owner: true,
      signal: new AbortController().signal,
    });
    assert.deepEqual(served, ran, "session keeps the tool's own stderr, not FUSHI's setup text");
    assert.equal(toolHealthRow(db, "code_read_sim")?.state, "working");
    assert.equal(told.length, 0, told.join("\n"));
    const diags = audits(db, "tool.diagnosis");
    assert.equal(diags.at(-1)?.decision, "own_error");
    const refs = JSON.parse(diags.at(-1)?.refs ?? "{}");
    assert.equal(refs.verdict, "own_error");
    assert.ok(Array.isArray(refs.blocks) && refs.blocks.includes("write"), JSON.stringify(refs));
  });
});
