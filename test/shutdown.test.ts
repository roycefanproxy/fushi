// T16 clean shutdown (walkthrough launchagent.md journey c; tasks.md T16 acceptance): steps in order within
// the deadline, exit 0 so launchd leaves fushid down, exit 70 past the deadline so launchd restarts it,
// 130 on a second signal; `daemon.shutdown` answers first and a retry with its key shuts nothing down;
// the console refuses new work while it runs; the kill switch survives; fushid's own exit codes, run as a
// real process (78 on a refused start, 0 after SIGTERM).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CONTROLS_SHUTDOWN_DEADLINE_MS } from "../src/core/adapter/controls.ts";
import { loadConfig, resolvePaths } from "../src/core/config/load.ts";
import { spawnProcess, spawnStreaming } from "../src/core/process/spawn.ts";
import { HandlerError } from "../src/core/protocol/server.ts";
import { isStopped, openRegistry, setStopped } from "../src/core/registry/index.ts";
import { readState, writeState } from "../src/core/upgrade/files.ts";
import { readCommit } from "../src/daemon/commit.ts";
import { compose } from "../src/daemon/compose.ts";
import { movedHome } from "../src/daemon/main.ts";
import { BUILT_IN } from "../src/daemon/modules.ts";
import { daemonNotices } from "../src/daemon/notices.ts";
import {
  EXIT,
  runSteps,
  SESSIONS_SHUTDOWN_MS,
  SHUTDOWN_DEADLINE_MS,
  Shutdown,
  type ShutdownOutcome,
  sessionsDeadline,
} from "../src/daemon/shutdown.ts";
import { protocolState, supervisorOf } from "../src/daemon/status.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";

const ROOT = resolve(import.meta.dirname, "..");
const ACL = "owner: { id: 'lark:owner', tenantId: 'lark:t1' }\nchats: []\n";

describe("runSteps", () => {
  it("runs every step in order and exits 0; a step that throws is logged and the next runs", async () => {
    const ran: string[] = [];
    const logs: string[] = [];
    const out = await runSteps(
      [
        { name: "a", run: () => void ran.push("a") },
        {
          name: "b",
          run: () => {
            ran.push("b");
            throw new Error("boom");
          },
        },
        { name: "c", run: async () => void ran.push("c") },
      ],
      new Date(Date.now() + 1000),
      (m) => logs.push(m),
      "owner",
    );
    assert.deepEqual(ran, ["a", "b", "c"]);
    assert.equal(out.ok, true);
    assert.equal(out.code, EXIT.clean);
    assert.deepEqual(out.errors, ["b: boom"]);
    assert.ok(logs.some((l) => l.includes("b failed: boom")));
  });

  it("past the deadline: exit 70, naming the step that hung and the ones never started", async () => {
    const logs: string[] = [];
    const out = await runSteps(
      [
        { name: "stop new work", run: () => {} },
        { name: "sessions", run: () => new Promise(() => {}) },
        { name: "registry", run: () => {} },
      ],
      new Date(Date.now() + 50),
      (m) => logs.push(m),
      "signal",
    );
    assert.equal(out.ok, false);
    assert.equal(out.code, EXIT.deadline);
    assert.deepEqual(out.pending, ["sessions", "registry"]);
    assert.ok(logs.some((l) => /missed the deadline; still running: sessions, registry/.test(l)));
  });
});

describe("Shutdown", () => {
  it("daemon.shutdown answers the deadline first, then begins once; a second signal exits 130", async () => {
    const exits: Array<[number, ShutdownOutcome | undefined]> = [];
    const order: string[] = [];
    const now = new Date("2026-11-15T10:00:00Z");
    const s = new Shutdown({
      steps: (by) => [{ name: "only", run: () => void order.push(`ran by ${by}`) }],
      log: () => {},
      now: () => now,
      exit: (code, o) => exits.push([code, o]),
    });
    assert.equal(s.active(), false);
    const r = s.request("console");
    order.push("answered");
    assert.equal(r.deadline, "2026-11-15T10:00:15.000Z");
    await sleep(10);
    assert.deepEqual(order, ["answered", "ran by console"]);
    assert.equal(s.active(), true);
    assert.equal(exits[0]?.[0], 0);
    // A signal after it began: exit at once.
    s.signal("SIGTERM");
    assert.deepEqual(
      exits.map((e) => e[0]),
      [0, EXIT.signal],
    );
  });

  it("the first signal begins the shutdown with by=signal", async () => {
    const seen: string[] = [];
    const s = new Shutdown({ steps: (by) => [{ name: "x", run: () => void seen.push(by) }], log: () => {} });
    s.signal("SIGINT");
    await sleep(5);
    assert.deepEqual(seen, ["signal"]);
  });

  it("gives the sessions their 10 s even after the controls card's step took its 3 s", () => {
    const begun = Date.parse("2026-11-12T10:00:00.000Z");
    const deadline = new Date(begun + SHUTDOWN_DEADLINE_MS);
    // The card's step ended at once, or took its whole deadline: the sessions get their share either way.
    for (const card of [0, CONTROLS_SHUTDOWN_DEADLINE_MS]) {
      const now = begun + card;
      assert.equal(sessionsDeadline(deadline, now).getTime() - now, SESSIONS_SHUTDOWN_MS);
    }
    // Later than that, they end 2 s before the deadline, for the chat, the console and the registry.
    assert.equal(sessionsDeadline(deadline, begun + 4_000).getTime(), deadline.getTime() - 2_000);
  });
});

describe("daemon.status while shutting down", () => {
  it("is the first match, and only daemon.status answers", async () => {
    assert.equal(protocolState(true, { limited: true, adapters: [] }, true), "shutting_down");
    assert.equal(protocolState(true, { limited: false, adapters: [] }), "stopped");
    assert.equal(supervisorOf({ XPC_SERVICE_NAME: "fushi.fushid.fushi" }), "launchd");
    assert.equal(supervisorOf({ XPC_SERVICE_NAME: "0" }), "manual");
  });
});

function temp(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const paths = resolvePaths(root, "fushi");
  mkdirSync(paths.personaDir, { recursive: true });
  writeFileSync(paths.aclFile, ACL);
  return { root, paths };
}

describe("fushid's shutdown (compose)", () => {
  it("runs its steps, refuses console work meanwhile, audits `by owner`, keeps the stop flag", async () => {
    const { paths } = temp("fsd-");
    const db = openRegistry(paths.registryFile);
    // Stopped before the shutdown: it comes back stopped.
    setStopped(db, true, "console", new Date());
    const exits: number[] = [];
    const fushid = compose({
      modules: BUILT_IN,
      paths,
      config: loadConfig(paths, { adapters: LARK_ADAPTERS }),
      db,
      notices: daemonNotices(),
      startedAt: new Date(),
      log: () => {},
      exit: (code) => exits.push(code),
    });
    const before = fushid.console.status();
    assert.equal(before.state, "stopped");
    assert.equal(before.pid, process.pid);
    // The controls card is marked down right after new work stops, while the outbox still takes its edit.
    assert.deepEqual(fushid.stopper.stepNames("console"), [
      "stop new work",
      "controls card",
      "keep unsent replies",
      "stop routing",
      "sessions",
      "chat and console",
      "registry",
    ]);
    const outcome = await fushid.shutdown("console");
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.deepEqual(exits, [0]);
    // The registry is closed; reopen it: the audit row and the stop flag are there.
    const again = openRegistry(paths.registryFile);
    const row = again
      .prepare("SELECT actor, decision, refs FROM audit WHERE kind = 'daemon.shutdown'")
      .get() as { actor: string; decision: string; refs: string };
    assert.equal(row.decision, "done");
    assert.match(row.refs, /"by":"owner"/);
    assert.equal(isStopped(again), true);
    again.close();
  });

  it("stops every repeating timer it started, the repo clones' minute tick too", async () => {
    const { paths } = temp("fst-");
    const db = openRegistry(paths.registryFile);
    // The intervals compose sets up as it builds fushid, each with where it was set; cleared ones leave.
    const started = new Map<unknown, string>();
    const { setInterval: set, clearInterval: clear } = globalThis;
    let composing = true;
    globalThis.setInterval = ((fn: () => void, ms: number) => {
      const h = set(fn, ms);
      if (composing) started.set(h, (new Error().stack ?? "").split("\n").slice(2, 5).join(" < "));
      return h;
    }) as typeof setInterval;
    globalThis.clearInterval = ((h: Parameters<typeof clearInterval>[0]) => {
      started.delete(h);
      clear(h);
    }) as typeof clearInterval;
    try {
      const fushid = compose({
        modules: BUILT_IN,
        paths,
        config: loadConfig(paths, { adapters: LARK_ADAPTERS }),
        db,
        notices: daemonNotices(),
        startedAt: new Date(),
        log: () => {},
        exit: () => {},
      });
      composing = false;
      assert.ok(started.size > 0);
      const outcome = await fushid.shutdown("console");
      assert.equal(outcome.ok, true, JSON.stringify(outcome));
    } finally {
      globalThis.setInterval = set;
      globalThis.clearInterval = clear;
    }
    assert.deepEqual([...started.values()], [], "still running after the shutdown");
  });

  it("the console's handlers answer `unavailable` once a shutdown began, except daemon.status", async () => {
    const { buildHandlers } = await import("../src/core/protocol/handlers.ts");
    const { KillSwitch } = await import("../src/core/killswitch/index.ts");
    const { EventHub } = await import("../src/core/protocol/hub.ts");
    const { paths } = temp("fsh-");
    const db = openRegistry(paths.registryFile);
    const hub = new EventHub(db);
    let active = false;
    let asked = 0;
    const status = () => ({ state: active ? "shutting_down" : "running" }) as never;
    const h = buildHandlers({
      db,
      killSwitch: new KillSwitch({ db, hub, status }),
      status,
      secrets: { store: () => {}, changed: async () => {} },
      shutdown: {
        active: () => active,
        request: () => {
          asked++;
          active = true;
          return { deadline: "2026-11-15T10:00:15.000Z" };
        },
      },
    });
    const ctx = { actor: "console", commit: <T>(fn: (e: never) => T) => fn((() => {}) as never) };
    const r = await h["daemon.shutdown"]?.({}, ctx as never);
    assert.deepEqual(r, { deadline: "2026-11-15T10:00:15.000Z" });
    assert.equal(asked, 1);
    await assert.rejects(
      async () => h["inbound.list"]?.({}, ctx as never),
      (e: unknown) => e instanceof HandlerError && e.error.code === "unavailable",
    );
    assert.deepEqual(await h["daemon.status"]?.({}, ctx as never), { state: "shutting_down" });
    db.close();
  });
});

describe("fushid as a process (exit codes launchd acts on)", () => {
  const fushidEnv = (home: string, fake: string) => ({
    FUSHI_HOME: home,
    HOME: fake,
    SHELL: "/bin/sh",
    PATH: "/opt/homebrew/bin:/usr/bin:/bin",
  });

  it("a refused start exits 78 (launchd retries every 30 s)", async () => {
    const home = mkdtempSync(join(tmpdir(), "fsp-"));
    const r = await spawnProcess([process.execPath, join(ROOT, "src/daemon/main.ts")], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      set: fushidEnv(join(home, "nope"), home),
      timeoutMs: 20_000,
    });
    assert.equal(r.exitCode, EXIT.refused, r.stderr.text);
    assert.match(r.stderr.text, /missing persona folder/);
  });

  it("a refused start on trial writes its reason into state.json, in owner words (upgrade walkthrough f 2′)", async () => {
    const home = mkdtempSync(join(tmpdir(), "fsp-"));
    const fushiHome = join(home, "fushi-home");
    const commit = readCommit(ROOT) as string;
    assert.ok(commit, "this checkout's commit");
    // This checkout is the trial: state.json names its commit, and current is another slot.
    mkdirSync(join(fushiHome, "app", "old"), { recursive: true });
    symlinkSync(join(fushiHome, "app", "old"), join(fushiHome, "app", "current"));
    writeState(fushiHome, {
      id: "u7",
      state: "switching",
      from: { commit: "a".repeat(40), version: "v0.2.0" },
      to: { tag: "v0.3.0", commit, version: "v0.3.0", slot: ROOT },
      direction: "up",
      mode: "idle",
      switchedAt: new Date().toISOString(),
    });
    const r = await spawnProcess([process.execPath, join(ROOT, "src/daemon/main.ts")], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      set: fushidEnv(fushiHome, home),
      timeoutMs: 20_000,
    });
    assert.equal(r.exitCode, EXIT.refused, r.stderr.text);
    const st = readState(fushiHome, "u7");
    assert.equal(st?.state, "not_confirmed");
    assert.equal(st?.reason, "the new version refused to start: its config didn't load");
  });

  // The second signal's 130 is in "Shutdown" above: with nothing running, a real shutdown is over in
  // milliseconds, before a second signal could arrive.
  it("SIGTERM (launchctl bootout) is a clean shutdown: exit 0, so launchd leaves it down; the audit row", async () => {
    const { root, paths } = temp("fsp-");
    const child = spawnStreaming([process.execPath, join(ROOT, "src/daemon/main.ts")], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      set: fushidEnv(root, root),
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (t: string) => {
      out += t;
    });
    const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    for (let i = 0; i < 300 && !out.includes("console on"); i++) await sleep(50);
    assert.match(out, /console on/);
    assert.match(out, /, manual\)/);
    process.kill(child.pid as number, "SIGTERM");
    assert.equal(await exited, EXIT.clean);
    const db = openRegistry(paths.registryFile);
    const row = db.prepare("SELECT refs FROM audit WHERE kind = 'daemon.shutdown'").get() as { refs: string };
    assert.match(row.refs, /"by":"signal"/);
    db.close();
  });
});

describe("the moved runtime home (Q1)", () => {
  it("names `fushi install` when ~/fushi has a persona and the new home doesn't", () => {
    const home = mkdtempSync(join(tmpdir(), "fmv-"));
    const paths = resolvePaths(join(home, ".fushi"), "fushi");
    assert.equal(movedHome(paths, {}, home), undefined);
    mkdirSync(join(home, "fushi", "personas", "fushi"), { recursive: true });
    assert.match(movedHome(paths, {}, home) ?? "", /run `fushi install`/);
    assert.equal(movedHome(paths, { FUSHI_HOME: "/x" }, home), undefined);
    assert.equal(resolvePaths().home.endsWith("/.fushi") || process.env.FUSHI_HOME !== undefined, true);
  });
});
