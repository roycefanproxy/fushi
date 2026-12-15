// CLI version drift (owner decision 2026-12-01): fushid records each program the pack tools run (its path,
// file hash and version, read by a probe in the runner's sandbox with no network), tells the owner once per
// change, writes an audit row, and `fushi doctor` warns for a week; a pack's `programs` entry sets the probe's
// arguments and the versions its tools expect. Nothing is blocked.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DaemonStatus, ProgramCheck } from "../protocol/v1.ts";
import { programChecks, programRows } from "../src/cli/doctor.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { auditNotices } from "../src/core/audit/once.ts";
import { parseToolsYaml, type ToolSpec } from "../src/core/manifests/schema.ts";
import { parseRange, satisfies, versionOf } from "../src/core/manifests/versions.ts";
import { type ProgramSetting, type ProgramSource, ToolFingerprints } from "../src/core/packs/index.ts";
import { loadPacks } from "../src/core/packs/load.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { daemonStatus, programCheck } from "../src/daemon/status.ts";
import { type FakeSpawnReply, fakeSpawn } from "./support/fake-spawn.ts";
import { HOMES } from "./support/homes.ts";
import { acmeFiles, BUNDLED, IDENTIFIERS, tempPacks, writePack } from "./support/packs.ts";
import { audits, migratedRegistry } from "./support/registry.ts";
import { passSandbox } from "./support/runner-sandbox.ts";
import { NO_LOOPBACK, NO_REAL_SANDBOX } from "./support/sandbox.ts";

/** Runs the probe as it is: these tests are about the records, not the OS sandbox (one [mac] test is). */
const passThrough = passSandbox();

const tool = (name: string, command: string[]) => `  - name: ${name}
    description: A test tool.
    command: ${JSON.stringify(command)}
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner]
`;
const tools = (...t: string[]): ToolSpec[] => parseToolsYaml(`tools:\n${t.join("")}`).tools;

function world() {
  const root = mkdtempSync(join(tmpdir(), "fushi-drift-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const db = migratedRegistry(join(root, "registry", "fushi.sqlite"));
  const audit = new AuditLog(db, { secretValues: () => [] });
  const notes: string[] = [];
  const clock = { now: new Date("2026-12-01T09:00:00Z") };
  const versions = new Map<string, string>();
  const handlers = new Map<string, (argv: readonly string[]) => FakeSpawnReply>();
  const spawn = fakeSpawn(({ argv }) => {
    const name = argv[0] ?? "";
    const custom = handlers.get(name);
    if (custom) return custom(argv);
    const v = versions.get(name);
    return v !== undefined ? { stdout: `${v}\n` } : { exitCode: 127, stderr: `not found: ${name}\n` };
  });
  const fingerprints = (o: { timeoutMs?: number } = {}) =>
    new ToolFingerprints({
      db,
      homes: HOMES,
      ownerPath: () => undefined,
      audit,
      notify: (t) => notes.push(t),
      notices: auditNotices(db, audit),
      path: () => `${bin}:/usr/bin:/bin`,
      now: () => clock.now,
      sandbox: passThrough,
      spawn,
      ...(o.timeoutMs ? { probeTimeoutMs: o.timeoutMs } : {}),
    });
  /**
   * A real executable file in `bin` (so PATH resolution and sha256 hashing are real) whose version probe is
   * answered by `spawn` (or `body`, for the real-sandbox [mac] test).
   */
  const cli = (
    name: string,
    version: string,
    bodyOrHandler?: string | ((argv: readonly string[]) => FakeSpawnReply),
  ) => {
    versions.set(name, version);
    if (typeof bodyOrHandler === "function") handlers.set(name, bodyOrHandler);
    else handlers.delete(name);
    const file = join(bin, name);
    const body = typeof bodyOrHandler === "string" ? bodyOrHandler : `echo ${JSON.stringify(version)}`;
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const setVersion = (name: string, version: string) => {
    versions.set(name, version);
  };
  const rows = () =>
    audits(db, "tools.fingerprint", "decision", "refs").map((r) => ({
      decision: r.decision,
      refs: JSON.parse(r.refs) as Record<string, unknown>,
    }));
  return { root, bin, db, notes, clock, spawn, fingerprints, cli, setVersion, rows };
}

describe("CLI version drift: records, notices and doctor", () => {
  it("a first check records path, hash and version: an audit row, no notice", async () => {
    const w = world();
    const path = w.cli("metrics-cli", "metrics-cli version 2.3.1 (build 20261130)");
    const check = await w
      .fingerprints()
      .check({ tools: tools(tool("metric_query", ["metrics-cli", "query"])) });
    assert.equal(check.programs.length, 1);
    const p = check.programs[0];
    assert.equal(p?.program, "metrics-cli");
    assert.equal(p?.path, realpathSync(path));
    assert.equal(p?.version, "2.3.1");
    assert.match(p?.sha256 ?? "", /^[0-9a-f]{64}$/);
    assert.deepEqual(p?.tools, ["metric_query"]);
    assert.equal(p?.since, "2026-12-01T09:00:00.000Z");
    assert.equal(p?.change, undefined);
    assert.deepEqual(w.notes, []);
    assert.deepEqual(
      w.rows().map((r) => [r.decision, r.refs.version]),
      [["recorded", "2.3.1"]],
    );
    // `daemon.status` and `daemon.programCheck` carry it as the protocol says.
    const wire = ProgramCheck.parse(programCheck(check));
    assert.equal(wire.programs[0]?.version, "2.3.1");
    assert.deepEqual(programRows(wire, w.clock.now), [
      { name: "programs", level: "ok", detail: "metrics-cli 2.3.1" },
    ]);
  });

  it("a probe holds the runtime home fushid names, not a default: it reads, runs and writes none of it, and writes only its temp folder", async () => {
    const w = world();
    w.cli("metrics-cli", "2.3.1");
    const fushiHome = join(w.root, "runtime-home");
    mkdirSync(fushiHome);
    const asked: Array<{ reads?: string[]; writes?: string[]; scope?: readonly string[] }> = [];
    const recording = passSandbox({
      writeScopes: true,
      seen: (_argv, _hosts, o) =>
        asked.push({
          reads: [...(o?.denyReads?.dirs ?? [])],
          writes: [...(o?.denyWrites?.dirs ?? [])],
          ...(o?.writes ? { scope: o.writes } : {}),
        }),
    });
    const fp = new ToolFingerprints({
      db: w.db,
      homes: { home: w.root, fushiHome },
      ownerPath: () => undefined,
      audit: { write: () => {} },
      notify: () => {},
      path: () => `${w.bin}:/usr/bin:/bin`,
      sandbox: recording,
      spawn: w.spawn,
    });
    await fp.check({ tools: tools(tool("metric_query", ["metrics-cli", "query"])) });
    assert.equal(asked.length, 1);
    // The runtime home first, then the owner's credentials (their SSH keys among them).
    assert.equal(asked[0]?.reads?.[0], realpathSync(fushiHome));
    assert.ok(asked[0]?.reads?.includes(join(realpathSync(w.root), ".ssh", "id_ed25519")));
    assert.ok(asked[0]?.writes?.includes(realpathSync(fushiHome)));
    // Its own temp folder only, the tools' `writable` folders never (owner decision 2026-12-05).
    assert.equal(asked[0]?.scope?.length, 1);
    assert.match(asked[0]?.scope?.[0] ?? "", /\/fushi-call-[A-Za-z0-9]{6}$/);
  });

  it("a probe reads the credential files its program's tools declare, as they do", async () => {
    const w = world();
    w.cli("gh", "2.104.0");
    const fushiHome = join(w.root, "runtime-home");
    mkdirSync(fushiHome);
    const asked: Array<readonly string[] | undefined> = [];
    const scopes: Array<readonly string[] | undefined> = [];
    const recording = passSandbox({
      writeScopes: true,
      seen: (_argv, _hosts, o) => {
        asked.push(o?.denyReads?.files);
        scopes.push(o?.writes);
      },
    });
    const fp = new ToolFingerprints({
      db: w.db,
      homes: { home: w.root, fushiHome },
      ownerPath: () => undefined,
      audit: { write: () => {} },
      notify: () => {},
      path: () => `${w.bin}:/usr/bin:/bin`,
      sandbox: recording,
      spawn: w.spawn,
    });
    const a = `${tool("gh_pr", ["gh", "pr"])}    credentials: [~/.config/gh/hosts.yml]\n    writable: [~/.cache/gh]\n`;
    const b = `${tool("gh_api", ["gh", "api"])}    credentials: [~/.config/gh/hosts.yml, ~/.netrc]\n`;
    await fp.check({ tools: tools(a, b) });
    // Each named under the home's real path (the home's own place is the owner's; below it, no link counts).
    const home = realpathSync(w.root);
    assert.deepEqual(asked, [[join(home, ".config", "gh", "hosts.yml"), join(home, ".netrc")]]);
    // Its temp folder only: never a tool's `writable` folder (owner decision 2026-12-05).
    assert.equal(scopes[0]?.length, 1);
  });

  it("a new version is one notice, one audit row and a week of doctor warnings; nothing changed is none", async () => {
    const w = world();
    w.cli("metrics-cli", "2.3.1");
    const src: ProgramSource = {
      tools: tools(
        tool("metric_query", ["metrics-cli", "query"]),
        tool("metric_list", ["metrics-cli", "list"]),
      ),
    };
    const fp = w.fingerprints();
    await fp.check(src);
    // The CLI updated itself: its entry file is the same, its version isn't.
    w.setVersion("metrics-cli", "2.4.0");
    w.clock.now = new Date("2026-12-01T10:00:00Z");
    const changed = await fp.check(src);
    assert.deepEqual(
      changed.changes.map((c) => [c.program, c.fromVersion, c.toVersion, c.tools]),
      [["metrics-cli", "2.3.1", "2.4.0", ["metric_list", "metric_query"]]],
    );
    assert.equal(w.notes.length, 1);
    assert.match(
      w.notes[0] ?? "",
      /^`metrics-cli` changed from 2\.3\.1 to 2\.4\.0 \(.*\/bin\/metrics-cli\)\. Tools that run it: metric_list, metric_query\. Check they still work: .*Nothing is blocked/,
    );
    assert.deepEqual(
      w.rows().map((r) => [r.decision, r.refs.fromVersion, r.refs.toVersion, r.refs.told]),
      [
        ["recorded", undefined, undefined, undefined],
        ["changed", "2.3.1", "2.4.0", true],
      ],
    );
    const p = changed.programs[0];
    assert.equal(p?.change?.at, "2026-12-01T10:00:00.000Z");
    assert.equal(p?.since, "2026-12-01T10:00:00.000Z");
    const warn = programRows(programCheck(changed), new Date("2026-12-03T10:00:00Z")).filter(
      (r) => r.level === "warn",
    );
    assert.equal(warn.length, 1);
    assert.match(
      warn[0]?.detail ?? "",
      /^metrics-cli changed from 2\.3\.1 to 2\.4\.0 since \S+( \S+)?: check its tools \(metric_list, metric_query\)$/,
    );
    // Nothing changed: no notice, no row; a restart (a new process, the same registry) doesn't tell it again.
    await fp.check(src);
    const after = await w.fingerprints().check(src);
    assert.equal(w.notes.length, 1);
    assert.equal(w.rows().length, 2);
    // A week on, doctor lists the version without the warning.
    assert.deepEqual(programRows(programCheck(after), new Date("2026-12-08T10:00:01Z")), [
      { name: "programs", level: "ok", detail: "metrics-cli 2.4.0" },
    ]);
    // A new file with the same version is a change too, named by its hash.
    w.cli("metrics-cli", "2.4.0", `# rebuilt\ncat "${w.root}/metrics-cli.version"`);
    await fp.check(src);
    assert.equal(w.notes.length, 2);
    assert.match(
      w.notes[1] ?? "",
      /^`metrics-cli` changed \(its file [0-9a-f]{12} → [0-9a-f]{12}, version 2\.4\.0\)/,
    );
  });

  it("the pack's versionArgs replace --version", async () => {
    const w = world();
    w.cli("metrics-cli", "", (argv) =>
      argv[1] === "version" && argv[2] === "--short"
        ? { stdout: "3.0.0\n" }
        : { stderr: `unknown flag ${argv[1] ?? ""}\n`, exitCode: 2 },
    );
    const t = tools(tool("metric_query", ["metrics-cli", "query"]));
    const plain = await w.fingerprints().check({ tools: t });
    assert.equal(plain.programs[0]?.version, undefined);
    assert.equal(plain.programs[0]?.versionError, "metrics-cli --version exited with 2");
    const programs: ProgramSetting[] = [
      { pack: "metrics", program: "metrics-cli", versionArgs: ["version", "--short"] },
    ];
    const set = await w.fingerprints().check({ tools: t, programs });
    assert.equal(set.programs[0]?.version, "3.0.0");
    assert.equal(set.programs[0]?.versionError, undefined);
    // Its first version read fills the record quietly: not a change.
    assert.deepEqual(w.notes, []);
    assert.deepEqual(
      w.rows().map((r) => r.decision),
      ["recorded"],
    );
  });

  it("an SDK's address logged before the version isn't the version; the pack's versionPattern pins the read", async () => {
    const w = world();
    // Live: a CLI's SDK logged the machine's IPv4 address before `acme-cli version v0.1.3`.
    const sdk = "2026-12-01 09:00:00.123 INFO sdk: local address 10.37.2.118";
    w.cli("acme-cli", `${sdk}\nacme-cli version v0.1.3`);
    const t = tools(tool("acme_list", ["acme-cli", "list"]));
    const plain = await w.fingerprints().check({ tools: t });
    assert.equal(plain.programs[0]?.version, "0.1.3");
    // A new address is no change.
    w.setVersion("acme-cli", `${sdk.replace("10.37.2.118", "10.37.9.7")}\nacme-cli version v0.1.3`);
    assert.equal((await w.fingerprints().check({ tools: t })).changes.length, 0);
    // A pattern reads its capture group: here the build, which the default reading wouldn't take.
    w.setVersion("acme-cli", `${sdk}\nacme-cli version v0.1.3\nbuild: 2026.11-7`);
    const programs: ProgramSetting[] = [
      { pack: "acme", program: "acme-cli", versionPattern: "^build: (\\S+)$" },
    ];
    const pinned = await w.fingerprints().check({ tools: t, programs });
    assert.equal(pinned.programs[0]?.version, "2026.11-7");
    // Output the pattern doesn't match reads no version, and the recorded one stays: no change.
    w.setVersion("acme-cli", `${sdk}\nacme-cli version v0.1.4`);
    const unmatched = await w.fingerprints().check({ tools: t, programs });
    assert.equal(unmatched.programs[0]?.version, "2026.11-7");
    assert.equal(
      unmatched.programs[0]?.versionError,
      "acme-cli --version printed nothing versionPattern matches",
    );
    assert.equal(unmatched.changes.length, 0);
  });

  it("an interpreter running a pinned source script isn't tracked; the same interpreter run directly is", async () => {
    const w = world();
    w.cli("pyrun", "Pyrun 3.12.4");
    const src: ProgramSource = {
      tools: tools(
        tool("script_tool", ["pyrun", "-I", "/sources/snap/tree/report.py"]),
        tool("other_script", ["pyrun", "-I", "/sources/snap/tree/other.py"]),
      ),
      scripts: [{ tool: "script_tool" }, { tool: "other_script" }],
    };
    assert.deepEqual((await w.fingerprints().check(src)).programs, []);
    const mixed = await w.fingerprints().check({
      ...src,
      tools: [...src.tools, ...tools(tool("direct_tool", ["pyrun", "-c", "print(1)"]))],
    });
    assert.deepEqual(
      mixed.programs.map((p) => [p.program, p.version, p.tools]),
      [["pyrun", "3.12.4", ["direct_tool"]]],
    );
  });

  it("a probe that times out keeps the recorded version and tells nothing", async () => {
    const w = world();
    let hanging = false;
    w.cli("metrics-cli", "2.3.1", () => (hanging ? { timedOut: true } : { stdout: "2.3.1\n" }));
    const t = tools(tool("metric_query", ["metrics-cli", "query"]));
    const first = (await w.fingerprints().check({ tools: t })).programs[0];
    assert.equal(first?.version, "2.3.1", first?.versionError ?? "");
    hanging = true;
    const slow = await w.fingerprints({ timeoutMs: 1000 }).check({ tools: t });
    assert.equal(slow.programs[0]?.version, "2.3.1");
    assert.equal(slow.programs[0]?.versionError, "metrics-cli --version timed out after 1000 ms");
    assert.equal(slow.changes.length, 0);
    assert.deepEqual(w.notes, []);
    assert.deepEqual(
      w.rows().map((r) => r.decision),
      ["recorded"],
    );
    hanging = false;
  });

  it("a version outside the pack's expected range is a doctor warning, and the notice says so", async () => {
    const w = world();
    w.cli("metrics-cli", "2.3.1");
    const src: ProgramSource = {
      tools: tools(tool("metric_query", ["metrics-cli", "query"])),
      programs: [{ pack: "metrics", program: "metrics-cli", expect: ">=2.3 <2.4" }],
    };
    const fp = w.fingerprints();
    const ok = await fp.check(src);
    assert.deepEqual(ok.programs[0]?.expected, [{ pack: "metrics", range: ">=2.3 <2.4", inRange: true }]);
    assert.equal(programRows(programCheck(ok), w.clock.now).filter((r) => r.level === "warn").length, 0);
    w.setVersion("metrics-cli", "2.4.0");
    const out = await fp.check(src);
    assert.deepEqual(out.programs[0]?.expected, [{ pack: "metrics", range: ">=2.3 <2.4", inRange: false }]);
    assert.match(w.notes[0] ?? "", /That version is outside what pack metrics expects \(>=2\.3 <2\.4\)\./);
    const warns = programRows(programCheck(out), new Date("2026-12-20T00:00:00Z")).filter(
      (r) => r.level === "warn",
    );
    assert.deepEqual(
      warns.map((r) => r.detail),
      ["metrics-cli 2.4.0 is outside what pack metrics expects (>=2.3 <2.4): check its tools (metric_query)"],
    );
    // A version with no numbers can't be compared: doctor says so rather than guessing.
    w.setVersion("metrics-cli", "nightly build");
    const odd = await w.fingerprints().check(src);
    assert.equal(odd.programs[0]?.version, "nightly build");
    assert.deepEqual(odd.programs[0]?.expected, [{ pack: "metrics", range: ">=2.3 <2.4" }]);
    assert.match(
      programRows(programCheck(odd), new Date("2026-12-20T00:00:00Z")).find((r) => r.level === "warn")
        ?.detail ?? "",
      /pack metrics's range >=2\.3 <2\.4 can't be checked/,
    );
  });

  it("a program not on PATH is a doctor warning; nothing is recorded", async () => {
    const w = world();
    const check = await w
      .fingerprints()
      .check({ tools: tools(tool("metric_query", ["metrics-cli", "query"])) });
    assert.equal(check.programs[0]?.problem, "not found on fushid's PATH");
    assert.deepEqual(w.rows(), []);
    assert.deepEqual(
      programRows(programCheck(check), w.clock.now).map((r) => [r.level, r.detail]),
      [
        ["ok", "metrics-cli (not found on fushid's PATH)"],
        ["warn", "metrics-cli: not found on fushid's PATH; its tools fail (metric_query)"],
      ],
    );
  });

  it("checks asked for while one waits join it, with the newest load; close stops recording", async () => {
    const w = world();
    w.cli("metrics-cli", "2.3.1");
    w.cli("logs-cli", "1.0.0");
    const fp = w.fingerprints();
    const a = fp.check({ tools: tools(tool("metric_query", ["metrics-cli", "query"])) });
    const b = fp.check({ tools: tools(tool("log_query", ["logs-cli", "query"])) });
    assert.equal(a, b);
    assert.deepEqual(
      (await a).programs.map((p) => p.program),
      ["logs-cli"],
    );
    assert.equal(fp.last(), await a);
    fp.close();
    w.setVersion("logs-cli", "2.0.0");
    await fp.check({ tools: tools(tool("log_query", ["logs-cli", "query"])) });
    assert.deepEqual(w.notes, []);
    assert.deepEqual(
      w.rows().map((r) => r.decision),
      ["recorded"],
    );
  });

  it("doctor asks fushid for a check now, falls back to the last one, and daemon.status has the last", async () => {
    const w = world();
    w.cli("metrics-cli", "2.3.1");
    const fp = w.fingerprints();
    const base = {
      serverVersion: "0",
      persona: "fushi",
      startedAt: new Date("2026-12-01T08:00:00Z"),
      db: w.db,
      snapshot: () => ({ limited: false, adapters: [] }),
    };
    const status = () => {
      const last = fp.last();
      return daemonStatus({ ...base, programs: () => (last ? programCheck(last) : undefined) });
    };
    assert.equal(status().programs, undefined, "absent before the first check");
    const view = programCheck(
      await fp.check({ tools: tools(tool("metric_query", ["metrics-cli", "query"])) }),
    );
    const st = DaemonStatus.parse(status());
    assert.deepEqual(st.programs, view);
    const asked: string[] = [];
    const rows = await programChecks(
      {
        request: (async (method: string) => {
          asked.push(method);
          return view;
        }) as never,
      },
      w.clock.now,
    );
    assert.deepEqual(asked, ["daemon.programCheck"]);
    assert.deepEqual(rows, [{ name: "programs", level: "ok", detail: "metrics-cli 2.3.1" }]);
    const failing = { request: (async () => Promise.reject(new Error("unavailable"))) as never };
    assert.deepEqual(await programChecks(failing, w.clock.now, st.programs), rows, "the last check");
    assert.deepEqual(await programChecks(failing, w.clock.now), [], "an older fushid: no line");
  });

  it("[mac] the probe runs in the runner's sandbox: no network", {
    skip: NO_REAL_SANDBOX || NO_LOOPBACK,
  }, async () => {
    const server = createServer((s) => s.end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const w = world();
      // Version 9.9.9 only if the probe could open a connection.
      w.cli("net-cli", "", `if /usr/bin/nc -z -w 1 127.0.0.1 ${port}; then echo 9.9.9; else echo 1.0.0; fi`);
      const fp = new ToolFingerprints({
        db: w.db,
        homes: HOMES,
        ownerPath: () => undefined,
        audit: { write: () => {} },
        notify: () => {},
        path: () => `${w.bin}:/usr/bin:/bin`,
      });
      const check = await fp.check({ tools: tools(tool("net_query", ["net-cli", "query"])) });
      assert.equal(check.programs[0]?.version, "1.0.0", check.programs[0]?.versionError ?? "");
    } finally {
      server.close();
    }
  });
});

describe("CLI version drift: versions and ranges", () => {
  it("reads the version number a probe prints, or its first line", () => {
    const sdk = "2026-12-01 09:00:00.123 INFO sdk: local address 10.37.2.118\n";
    const cases: Array<[string, string | undefined]> = [
      ["git version 2.47.1\n", "2.47.1"],
      ["Pyrun 3.12.4", "3.12.4"],
      ["go version go1.22.5 darwin/arm64", "1.22.5"],
      ["metrics-cli/2.3.1 darwin-arm64 node-v26.1.0", "2.3.1"],
      ["v1.4.0-rc.2 (2026-11-30)", "1.4.0-rc.2"],
      ["tool 1.2.3.4", "1.2.3.4"],
      ["\n  nightly build\nmore", "nightly build"],
      ["", undefined],
      // An IPv4 address or a clock time before the version is never taken over it.
      [`${sdk}acme-cli version v0.1.3`, "0.1.3"],
      [`${sdk}acme-cli 0.1.3`, "0.1.3"],
      ["connected to 10.0.0.1:443\ntool 1.2.3", "1.2.3"],
      // A number named by the word `version` or a `v` is preferred to an earlier one.
      ["acme-sdk/9.9.1 started\nacme version 2.0.1", "2.0.1"],
      ["Client Version: v1.31.0\nKustomize Version: v5.4.2", "1.31.0"],
      ['{"name": "acme", "version": "3.4.5"}', "3.4.5"],
      ["tool version 10.0.0.1", "10.0.0.1"],
    ];
    for (const [out, want] of cases) assert.equal(versionOf(out), want, JSON.stringify(out));
  });

  it("a versionPattern reads its capture group, and nothing when it doesn't match", () => {
    const out = "acme-sdk/9.9.1 started\nacme version 2.0.1 (build 77-a)\n";
    assert.equal(versionOf(out, "\\(build (\\S+)\\)"), "77-a");
    assert.equal(versionOf(out, "^acme-sdk/(\\S+)"), "9.9.1");
    assert.equal(versionOf(out, "^nope (\\S+)$"), undefined);
    assert.equal(versionOf("v: \u0007\n", "^v:(\\s*)"), undefined, "an empty capture is no version");
  });

  it("ranges: comparators, caret, tilde, prefixes and alternatives", () => {
    const yes = (r: string, v: string) => {
      const p = parseRange(r);
      assert.ok("range" in p, r);
      return "range" in p ? satisfies(v, p.range) : undefined;
    };
    assert.equal(yes(">=2.3 <3", "2.9.1"), true);
    assert.equal(yes(">=2.3 <3", "3.0.0"), false);
    assert.equal(yes("^1.4.0", "1.9.0"), true);
    assert.equal(yes("^1.4.0", "2.0.0"), false);
    assert.equal(yes("^0.4.2", "0.5.0"), false);
    assert.equal(yes("~2.3", "2.3.9"), true);
    assert.equal(yes("~2.3", "2.4.0"), false);
    assert.equal(yes("2.3", "2.3.7"), true);
    assert.equal(yes("2.3", "2.30.0"), false);
    assert.equal(yes("1 || >=3", "3.1"), true);
    assert.equal(yes("1 || >=3", "1.9.9"), true);
    assert.equal(yes("1 || >=3", "2.0"), false);
    assert.equal(yes(">=2", "nightly"), undefined);
    for (const bad of ["", ">= 2", "2.x", "latest", "1 ||", "=>2"])
      assert.ok("problem" in parseRange(bad), bad);
  });
});

describe("CLI version drift: the pack format", () => {
  const reserved = new Set(Object.values(FUSHI_TOOLS).flat());
  const load = (packYaml: string) => {
    const home = tempPacks();
    const files = acmeFiles();
    files["pack.yaml"] = packYaml;
    writePack(home, "acme", files);
    return loadPacks({
      names: ["acme"],
      bundledDir: BUNDLED,
      homeDir: home,
      reservedTools: reserved,
      handles: new Set(),
      secrets: [],
      identifiers: IDENTIFIERS,
    });
  };
  const head =
    "schemaVersion: 1\nname: acme\nversion: 2.3.0\ndescription: An in-house pack (test fixture).\n";

  it("programs set a probe's arguments, its pattern and an expected range for a program the pack's tools run", () => {
    const l = load(
      `${head}programs:\n  metrics-cli:\n    versionArgs: [version, --short]\n    versionPattern: '^metrics-cli (\\S+)$'\n    expect: ">=2.3 <3"\n`,
    );
    assert.deepEqual(l.refused, []);
    assert.deepEqual(l.programs, [
      {
        pack: "acme",
        program: "metrics-cli",
        versionArgs: ["version", "--short"],
        versionPattern: "^metrics-cli (\\S+)$",
        expect: ">=2.3 <3",
      },
    ]);
  });

  it("refuses a program none of its tools run, a range it can't read, and an empty entry", () => {
    const refused = (yaml: string) => load(`${head}${yaml}`).refused[0]?.reason ?? "";
    assert.match(
      refused("programs:\n  other-cli: { expect: '>=1' }\n"),
      /programs\.other-cli: no tool of this pack runs it/,
    );
    assert.match(refused("programs:\n  metrics-cli: { expect: latest }\n"), /isn't a comparator/);
    assert.match(
      refused("programs:\n  metrics-cli: {}\n"),
      /set at least one of versionArgs, versionPattern, expect/,
    );
    assert.match(
      refused("programs:\n  metrics-cli: { versionPattern: 'v\\d+' }\n"),
      /exactly one capture group/,
    );
    assert.match(
      refused("programs:\n  metrics-cli: { versionPattern: '(a)(b)' }\n"),
      /exactly one capture group/,
    );
    assert.match(refused("programs:\n  metrics-cli: { versionPattern: '(' }\n"), /a regex that compiles/);
    assert.match(
      refused("programs:\n  metrics-cli: { versionArgs: ['{x}'] }\n"),
      /no control characters or braces/,
    );
  });
});
