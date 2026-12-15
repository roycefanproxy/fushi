// The kernel's Sandbox lines, read only during a diagnosis (src/core/manifests/denials.ts): every runner
// profile names its call and rule in each deny's message (src/core/manifests/sandbox.ts `denyTag`); a
// diagnosis starts a `log stream` of its own, waits for its header, takes one nonce's lines, and stops it.
// The fixtures are the kernel's own lines, captured on macOS 26 (2026-12-10). The stream here is a fake `log`
// (a node script), so this runs on every platform.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import { memoryNotices } from "../src/core/audit/once.ts";
import {
  CALL_ATTACH_MS,
  denialOfRecord,
  leftoverStreams,
  openDenialStream,
  parseDenial,
  ReaderRecord,
  streamCommand,
  streamPredicate,
} from "../src/core/manifests/denials.ts";
import { denyTag, newTag, sandboxTags, seatbeltProfile, TAG_NONCE } from "../src/core/manifests/sandbox.ts";
import { ToolSpec } from "../src/core/manifests/schema.ts";
import { ToolHealth } from "../src/core/packs/health.ts";
import { waitUntil } from "./support/clock.ts";
import { alive } from "./support/real-cli.ts";
import { migratedRegistry } from "./support/registry.ts";

const SANDBOX = "/System/Library/Extensions/Sandbox.kext/Contents/MacOS/Sandbox";
const record = (eventMessage: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    eventMessage,
    processID: 0,
    senderImagePath: SANDBOX,
    processImagePath: "/kernel",
    ...over,
  });

describe("denials: the kernel's tagged lines", () => {
  it("reads the operation, the target and the message's call and rule", () => {
    assert.deepEqual(
      parseDenial(
        "Sandbox: fakecli(53422) deny(1) mach-lookup com.apple.SecurityServer\nfushi:0123456789ab keychain",
      ),
      { nonce: "0123456789ab", tag: "keychain", op: "mach-lookup", target: "com.apple.SecurityServer" },
    );
    assert.deepEqual(
      parseDenial(
        "Sandbox: fakecli(53423) deny(1) network-outbound remote:*:443\nfushi:0123456789ab network",
      ),
      { nonce: "0123456789ab", tag: "network", op: "network-outbound", target: "remote:*:443" },
    );
    // A path with spaces or a newline stays whole; the kernel's count of repeats is read past.
    assert.equal(
      parseDenial("Sandbox: a b(1) deny(1) file-write-create /Users/x/My Docs/a\nb\nfushi:0123456789ab write")
        ?.target,
      "/Users/x/My Docs/a\nb",
    );
    assert.equal(
      parseDenial(
        "2 duplicate reports for Sandbox: fakecli(37025) deny(1) process-exec* /usr/bin/security\nfushi:0123456789ab keychain",
      )?.op,
      "process-exec*",
    );
  });

  it("anything else is no denial: an untagged line, a tag FUSHI doesn't write, an allow, a bad nonce", () => {
    for (const m of [
      "Sandbox: fakecli(1) deny(1) mach-lookup com.apple.SecurityServer",
      "Sandbox: fakecli(1) deny(1) mach-lookup x\nfushi:0123456789ab bogus",
      "Sandbox: fakecli(1) allow mach-lookup x\nfushi:0123456789ab keychain",
      "Sandbox: fakecli(1) deny(1) mach-lookup x\nfushi:XYZ keychain",
      "fushi:0123456789ab keychain",
    ])
      assert.equal(parseDenial(m), undefined, m);
  });

  it("only the kernel's own line counts: process 0, from the Sandbox extension", () => {
    const m = "Sandbox: cli(1) deny(1) mach-lookup com.apple.SecurityServer\nfushi:0123456789ab keychain";
    assert.equal(denialOfRecord(record(m))?.tag, "keychain");
    // A tool that logs the same words itself is not the kernel.
    assert.equal(denialOfRecord(record(m, { processID: 4242, senderImagePath: "/tmp/cli" })), undefined);
    assert.equal(denialOfRecord(record(m, { processID: 4242 })), undefined);
    assert.equal(denialOfRecord(record(m, { senderImagePath: "/usr/lib/libSystem.B.dylib" })), undefined);
    assert.equal(denialOfRecord("not json"), undefined);
  });

  it("sandboxd's violation report counts too (the kernel hands it a program's first denials instead of writing its own line): root's sandboxd, its reporting subsystem; the report's own fields are never the target", () => {
    // As sandboxd wrote it for a CLI's native binary whose child was denied `security` (macOS 26, 2026-12-10).
    assert.deepEqual(denialOfRecord(sandboxdRecord(report("process-exec* /usr/bin/security", "keychain"))), {
      nonce: "0123456789ab",
      tag: "keychain",
      op: "process-exec*",
      target: "/usr/bin/security",
    });
    // A target with spaces or a newline stays whole, and stops at the report's own fields.
    assert.equal(
      denialOfRecord(sandboxdRecord(report("file-write-create /Users/x/My Docs/a\nb", "write")))?.target,
      "/Users/x/My Docs/a\nb",
    );
    // Not sandboxd's report: a copy of it the owner (or a tool) ran, another subsystem or category, another
    // program, or the kernel's sender with no kernel process.
    const r = report("process-exec* /usr/bin/security", "keychain");
    for (const over of [
      { userID: 501 },
      { subsystem: "com.apple.sandbox" },
      { category: "default" },
      { processImagePath: "/tmp/sandboxd", senderImagePath: "/tmp/sandboxd" },
      { senderImagePath: "/usr/lib/libSystem.B.dylib" },
    ])
      assert.equal(denialOfRecord(sandboxdRecord(r, over)), undefined, JSON.stringify(over));
    // A report with no tag line before its fields is no denial.
    assert.equal(
      denialOfRecord(
        sandboxdRecord("Sandbox: cli(1) deny(1) process-exec* /usr/bin/security\nProcess: cli [1]"),
      ),
      undefined,
    );
  });

  it("the reader's filter takes sandboxd's violation reports as well as the kernel's lines", () => {
    assert.match(
      streamPredicate(),
      /processImagePath == "\/usr\/libexec\/sandboxd" AND subsystem == "com\.apple\.sandbox\.reporting" AND category == "violation"/,
    );
    assert.match(streamPredicate(), /processID == 0 AND senderImagePath ENDSWITH "\/Sandbox"/);
    assert.match(streamPredicate(), /\) AND eventMessage CONTAINS "fushi:"$/);
  });
});

/** sandboxd's violation report as `log stream --style ndjson` gives it: the kernel's line, then the report. */
function report(denied: string, tag: string, nonce = "0123456789ab"): string {
  return [
    `Sandbox: acme-cli(91713) deny(1) ${denied}`,
    `fushi:${nonce} ${tag}`,
    "Process:         acme-cli [91713]",
    "Path:            /opt/acme/lib/acme-cli/bin/acme-cli",
    "Load Address:    0",
    "Identifier:      a.out",
    "Version:         ??? (???)",
    "Code Type:       unknown (Native)",
    "Parent Process:  acme-cli [91712]",
    "Responsible:     /usr/local/bin/node",
    "User ID:         501",
    "",
    "Date/Time:       2026-12-10 23:23:08.011 GMT+8",
    "OS Version:      macOS 26.6.2 (25G83)",
    "Release Type:    User",
    "Report Version:  8",
    "",
    `MetaData: {"operation":"${denied.split(" ")[0]}","message":"fushi:${nonce} ${tag}","platform_binary":"no","process":"acme-cli","uid":501,"errno":1}`,
    "",
    "Failed to symbolicate: NULL symbolicator",
  ].join("\n");
}
const SANDBOXD = "/usr/libexec/sandboxd";
const sandboxdRecord = (eventMessage: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    eventMessage,
    processID: 407,
    userID: 0,
    processImagePath: SANDBOXD,
    senderImagePath: SANDBOXD,
    subsystem: "com.apple.sandbox.reporting",
    category: "violation",
    messageType: "Error",
    ...over,
  });

describe("denials: the profile's tags", () => {
  it("a nonce is 12 hex characters; a tag is a fixed message, and nothing else is accepted", () => {
    const t = newTag();
    assert.ok(t !== undefined && TAG_NONCE.test(t));
    assert.equal(denyTag("0123456789ab", "read"), ' (with message "fushi:0123456789ab read")');
    assert.equal(denyTag(undefined, "read"), "");
    assert.throws(() => denyTag('x") (allow default', "read"), /bad sandbox tag/);
  });

  // The goldens (test/golden/seatbelt/) pin each tagged deny's message, the Keychain's denies of an undeclared
  // tool among them, and the profile of a tool that declares `keychain`, which has none.
  it("every deny of a tagged profile names the call; an untagged profile is as before; allows are the same", () => {
    const tagged = seatbeltProfile(
      12345,
      ["/tmp/w"],
      [],
      { dirs: ["/h/.fushi"] },
      { dirs: ["/h/.fushi"] },
      {
        tag: "0123456789ab",
      },
    );
    const plain = seatbeltProfile(12345, ["/tmp/w"], [], { dirs: ["/h/.fushi"] }, { dirs: ["/h/.fushi"] });
    for (const line of tagged.split("\n").filter((l) => l.startsWith("(deny ")))
      assert.ok(/\(with (message "fushi:0123456789ab [a-z-]+"|no-report)\)\)$/.test(line), line);
    assert.doesNotMatch(plain, /with message|no-report/);
    const allows = (p: string) => p.split("\n").filter((l) => l.startsWith("(allow "));
    assert.deepEqual(allows(tagged), allows(plain));
  });

  it("tags off: no nonce", () => {
    sandboxTags(false);
    try {
      assert.equal(newTag(), undefined);
    } finally {
      sandboxTags(true);
    }
  });
});

/**
 * A fake `log`: prints the header (unless told not to), then the records in `early` at once and those in
 * `lines` after `delayMs`, then waits. Runs as `/bin/sh` (fast startup, immediate SIGTERM exit).
 */
function fakeLog(o: { header?: boolean; lines?: string[]; early?: string[]; delayMs?: number } = {}): {
  path: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "fushi-fake-log-"));
  const path = join(dir, "log");
  const earlyFile = join(dir, "early.txt");
  const linesFile = join(dir, "lines.txt");
  const script = ["#!/bin/sh"];
  if (o.header !== false) script.push(`printf '%s\\n' 'Filtering the log data using "x"'`);
  if (o.early && o.early.length > 0) {
    writeFileSync(earlyFile, `${o.early.join("\n")}\n`);
    script.push(`cat "${earlyFile}"`);
  }
  if (o.lines && o.lines.length > 0) {
    writeFileSync(linesFile, `${o.lines.join("\n")}\n`);
    if (o.delayMs && o.delayMs > 0) script.push(`sleep ${(o.delayMs / 1000).toFixed(3)}`);
    script.push(`cat "${linesFile}"`);
  }
  script.push("exec sleep 60");
  writeFileSync(path, `${script.join("\n")}\n`);
  chmodSync(path, 0o755);
  return { path };
}

/** Records the pid `openDenialStream` spawned as soon as `spawnStreaming` returns (no pid-file race). */
function pidRecorder() {
  let pid: number | undefined;
  return {
    pid: () => {
      assert.ok(pid !== undefined, "expected openDenialStream to spawn a child");
      return pid;
    },
    record: {
      id: "0123456789abcdef",
      add: (p: number) => {
        pid = p;
      },
      remove: () => {},
    },
  };
}

describe("denials: a diagnosis's own stream", () => {
  it("attaches at the header, keeps only the nonces it expects, drops every other line, and stops when closed", async () => {
    const line = (nonce: string, pid = 9) =>
      `Sandbox: cli(${pid}) deny(1) mach-lookup com.apple.SecurityServer\nfushi:${nonce} keychain`;
    const log = fakeLog({
      // Before the call's nonce was expected: dropped, never kept for later.
      early: [record(line("cccccccccccc"))],
      lines: [
        record(line("0123456789ab")),
        record(line("0123456789ab")),
        // Another call's line, and another process's line carrying this call's nonce.
        record(line("ba9876543210", 8)),
        record(line("0123456789ab", 77), { processID: 77, senderImagePath: "/tmp/other" }),
        record(line("cccccccccccc")),
        // A sentinel line delivered last so we wait for the whole batch without a fixed sleep.
        sandboxdRecord(report("process-exec* /usr/bin/security", "keychain", "dddddddddddd")),
      ],
      delayMs: 100,
    });
    const rec = pidRecorder();
    const s = await openDenialStream({ log: log.path, platform: "darwin", record: rec.record })();
    assert.ok(!("unavailable" in s));
    try {
      s.expect("0123456789ab");
      s.expect("dddddddddddd");
      await waitUntil(() => s.take("dddddddddddd").length > 0, 3_000);
      assert.deepEqual(s.take("0123456789ab"), [
        { nonce: "0123456789ab", tag: "keychain", op: "mach-lookup", target: "com.apple.SecurityServer" },
      ]);
      assert.deepEqual(s.take("dddddddddddd"), [
        { nonce: "dddddddddddd", tag: "keychain", op: "process-exec*", target: "/usr/bin/security" },
      ]);
      assert.deepEqual(s.take("ba9876543210"), []);
      // A nonce expected only now gets nothing of what came before.
      s.expect("cccccccccccc");
      assert.deepEqual(s.take("cccccccccccc"), []);
      const pid = rec.pid();
      assert.ok(alive(pid));
      s.close();
      await waitUntil(() => !alive(pid), 3_000);
    } finally {
      s.close();
    }
  });

  it("no header in time, or not macOS: unavailable, and nothing left running", async () => {
    const log = fakeLog({ header: false });
    const rec = pidRecorder();
    const t0 = Date.now();
    const s = await openDenialStream({ log: log.path, platform: "darwin", record: rec.record })(
      undefined,
      150,
    );
    assert.ok("unavailable" in s);
    assert.match(s.unavailable, /no header/);
    assert.ok(Date.now() - t0 < 2000);
    await waitUntil(() => !alive(rec.pid()), 3_000);
    const linux = await openDenialStream({ log: log.path, platform: "linux" })();
    assert.ok("unavailable" in linux);
  });

  it("an aborted diagnosis stops its stream", async () => {
    const log = fakeLog();
    const rec = pidRecorder();
    const stop = new AbortController();
    const s = await openDenialStream({ log: log.path, platform: "darwin", record: rec.record })(stop.signal);
    assert.ok(!("unavailable" in s));
    stop.abort();
    await waitUntil(() => !alive(rec.pid()), 3_000);
  });
});

describe("denials: a watched call's own reader (tool health, owner decision 2026-12-10)", () => {
  /** A tool FUSHI can't otherwise diagnose: no check, hosts and a writable folder, not idempotent. */
  const blind = ToolSpec.parse({
    name: "doc_read",
    description: "Read a doc.",
    command: ["acme-docs", "fetch"],
    timeoutMs: 10_000,
    cap: { bytes: 4096, lines: 100 },
    dataClass: "docs",
    profiles: ["owner"],
    hosts: ["api.acme.example"],
    writable: ["~/.acme-docs"],
  });
  /** `attachMs`: a slow machine's fake `log` may take a moment to start; the bound has its own test. */
  const health = (
    log: string,
    attachMs = 15_000,
    o: {
      record?: ReturnType<typeof pidRecorder>["record"];
      openStream?: ConstructorParameters<typeof ToolHealth>[0]["openStream"];
    } = {},
  ) => {
    const db = migratedRegistry(join(mkdtempSync(join(tmpdir(), "fushi-watch-")), "r.sqlite"));
    return new ToolHealth({
      db,
      audit: new AuditLog(db),
      notify: () => {},
      notices: memoryNotices(),
      version: "v1",
      homes: { home: "/nonexistent-home/owner", fushiHome: "/nonexistent-home/owner/.fushi" },
      packOf: () => ({ name: "acme" }),
      tools: () => [blind],
      run: async () => {
        throw new Error("a watched call is never re-run");
      },
      openStream:
        o.openStream ??
        openDenialStream({ log, platform: "darwin", ...(o.record ? { record: o.record } : {}) }),
      captureCalls: () => true,
      callAttachMs: attachMs,
      stopped: () => false,
    });
  };

  it("a call whose only line is sandboxd's report (a program's first denial) gets FUSHI's words naming keychain: true", async () => {
    const line = sandboxdRecord(report("process-exec* /usr/bin/security", "keychain"));
    const expected = new Set<string>();
    const h = health("", 15_000, {
      openStream: async () => ({
        expect: (nonce) => expected.add(nonce),
        take: (nonce) => {
          if (!expected.has(nonce)) return [];
          const d = denialOfRecord(line);
          return d && d.nonce === nonce ? [d] : [];
        },
        close: () => {},
      }),
    });
    const watch = await h.watchCall(blind, new AbortController().signal);
    assert.ok(watch);
    let captured: Awaited<ReturnType<typeof watch.finish>>;
    try {
      watch.tagged("0123456789ab");
      captured = await watch.finish("failed");
    } finally {
      watch.close();
    }
    assert.deepEqual(
      captured.map((d) => `${d.tag} ${d.op} ${d.target}`),
      ["keychain process-exec* /usr/bin/security"],
    );
    const served = await h.afterCall(
      blind,
      {},
      {
        tool: "doc_read",
        dataClass: "docs",
        outcome: "failed",
        text: "",
        truncated: false,
        exitCode: 1,
        timedOut: false,
        reason: "exited with code 1: keychain access blocked; move your key into a plain file",
      },
      { tool: "doc_read", outcome: "failed", nonces: ["0123456789ab"], deniedHosts: [], stopped: false },
      { owner: true, signal: new AbortController().signal },
      captured,
    );
    assert.match(served.reason ?? "", /^likely a FUSHI setup problem, not your input/);
    assert.match(served.reason ?? "", /its pack needs keychain: true/);
    assert.doesNotMatch(served.reason ?? "", /plain file/);
  });

  it("the reader stops with the call", async () => {
    const log = fakeLog();
    const rec = pidRecorder();
    const watch = await health(log.path, 15_000, { record: rec.record }).watchCall(
      blind,
      new AbortController().signal,
    );
    assert.ok(watch);
    assert.ok(alive(rec.pid()));
    await watch.finish("failed");
    watch.close();
    await waitUntil(() => !alive(rec.pid()), 3_000);
  });

  it("a stopped call (its turn's signal, as a session stop or the kill switch sends) and the kill switch's stop hook both stop it", async () => {
    const log = fakeLog();
    const rec = pidRecorder();
    const stop = new AbortController();
    const watch = await health(log.path, 15_000, { record: rec.record }).watchCall(blind, stop.signal);
    assert.ok(watch);
    stop.abort();
    await waitUntil(() => !alive(rec.pid()), 3_000);
    watch.close();

    const log2 = fakeLog();
    const rec2 = pidRecorder();
    const h = health(log2.path, 15_000, { record: rec2.record });
    const watch2 = await h.watchCall(blind, new AbortController().signal);
    assert.ok(watch2);
    h.interrupt();
    await waitUntil(() => !alive(rec2.pid()), 3_000);
    watch2.close();
  });

  it("a reader with no header within the bound: the call runs without one, nothing is left running, doctor counts it", async () => {
    assert.equal(CALL_ATTACH_MS, 750);
    const bound = 150;
    const log = fakeLog({ header: false });
    const rec = pidRecorder();
    const h = health(log.path, bound, { record: rec.record });
    const t0 = Date.now();
    const watch = await h.watchCall(blind, new AbortController().signal);
    const waited = Date.now() - t0;
    assert.equal(watch, undefined);
    // Not held up past the bound (a busy machine's timers run a little late).
    assert.ok(waited >= bound - 5 && waited < bound + 5000, `${waited} ms`);
    assert.equal(h.captureReport().missed, 1);
    assert.match(h.captureReport().lastMiss?.why ?? "", /no header/);
    await waitUntil(() => !alive(rec.pid()), 3_000);
  });
});

describe("denials: readers a hard-killed fushid left", () => {
  const ID = "0123456789abcdef";
  it("only this install's recorded readers that launchd adopted, running this install's own command", () => {
    const uid = 501;
    const ps = [
      `  4242     1   501 ${streamCommand(ID)}`,
      // The shared filter without this install's ID (the owner's own reader, say): left alone.
      `  4241     1   501 ${streamCommand()}`,
      // This install's command but not recorded by its fushid: left alone.
      `  4240     1   501 ${streamCommand(ID)}`,
      // A live fushid's own reader: its child, not adopted.
      `  4243  9000   501 ${streamCommand(ID)}`,
      // Another user's, another install's, another command.
      `  4244     1   502 ${streamCommand(ID)}`,
      `  4245     1   501 ${streamCommand("fedcba9876543210")}`,
      `  4246     1   501 ${streamCommand(ID)} --extra`,
      "garbage",
    ].join("\n");
    assert.deepEqual(leftoverStreams(ps, uid, ID, new Set([4242, 4241, 4243, 4244, 4245, 4246])), [4242]);
    // A reader the previous release left (its filter took the kernel's lines only) is this install's too.
    const previous = `/usr/bin/log stream --style ndjson --predicate processID == 0 AND senderImagePath ENDSWITH "/Sandbox" AND eventMessage CONTAINS "fushi:" AND subsystem != "fushi.${ID}"`;
    assert.deepEqual(leftoverStreams(`  4247     1   501 ${previous}`, uid, ID, new Set([4247])), [4247]);
    assert.notEqual(streamCommand(ID), previous);
    // The ID's clause is one no kernel line fails (they carry no subsystem).
    assert.match(streamPredicate(ID), / AND subsystem != "fushi\.0123456789abcdef"$/);
    assert.throws(() => streamPredicate('x" OR 1'), /bad reader id/);
  });

  it("the record: an ID made once and kept; a reader's pid recorded while it runs, gone once it stops", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "fushi-readers-")), "tool-health");
    const a = new ReaderRecord(dir);
    assert.match(a.id, /^[0-9a-f]{16}$/);
    assert.equal(new ReaderRecord(dir).id, a.id);
    const log = fakeLog();
    const s = await openDenialStream({ log: log.path, platform: "darwin", record: a })();
    assert.ok(!("unavailable" in s));
    const [pid] = [...a.recorded()];
    assert.ok(pid !== undefined);
    assert.ok(alive(pid));
    s.close();
    await waitUntil(() => !alive(pid) && !a.recorded().has(pid), 3_000);
  });
});
