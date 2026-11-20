// The trial (upgrade walkthrough §2.7, journeys a, f, g): a start from `next` promotes itself after 60 s of
// awake time connected, or gives up after 3 min; a clean shutdown asked to restart exits 75.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  linkTarget,
  readRelease,
  readState,
  setLink,
  type UpgradeState,
  unreportedState,
  writeState,
} from "../src/core/upgrade/files.ts";
import { Trial, trialExitCode, trialOf } from "../src/core/upgrade/trial.ts";
import { readCommit, readVersion } from "../src/daemon/commit.ts";
import { EXIT, Shutdown, type ShutdownOutcome } from "../src/daemon/shutdown.ts";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

function world() {
  const home = mkdtempSync(join(tmpdir(), "fushi-trial-"));
  const app = join(home, "app");
  const oldSlot = join(app, OLD.slice(0, 12));
  const newSlot = join(app, NEW.slice(0, 12));
  for (const [slot, commit, tag] of [
    [oldSlot, OLD, "v0.2.0"],
    [newSlot, NEW, "v0.3.0"],
  ] as const) {
    mkdirSync(slot, { recursive: true });
    writeFileSync(
      join(slot, ".fushi-release.json"),
      JSON.stringify({ commit, describe: tag, tag, schema: 19, floor: 18, builtAt: "2026-11-17T17:20:00Z" }),
    );
  }
  symlinkSync(oldSlot, join(app, "current"));
  const state: UpgradeState = {
    id: "u7",
    state: "switching",
    from: { commit: OLD, version: "v0.2.0", slot: oldSlot },
    to: { tag: "v0.3.0", commit: NEW, version: "v0.3.0", slot: newSlot },
    direction: "up",
    mode: "idle",
    switchedAt: "2026-11-17T17:21:00.000Z",
  };
  writeState(home, state);
  let t = Date.parse("2026-11-17T17:21:30.000Z");
  const events: string[] = [];
  const trial = (root = newSlot, commit = NEW.slice(0, 12)) =>
    new Trial({
      home,
      appDir: app,
      root,
      commit,
      via: "next",
      now: () => new Date(t),
      setInterval: () => 1,
      clearInterval: () => {},
      promoted: (s) => events.push(`promoted ${s.downMs}`),
      gaveUp: (s) => events.push(`gave up: ${s.reason}`),
    });
  const advance = (tr: Trial, ms: number, step = 1_000) => {
    for (let done = 0; done < ms; done += step) {
      t += step;
      tr.tick();
    }
  };
  return {
    home,
    app,
    oldSlot,
    newSlot,
    events,
    trial,
    advance,
    sleep: (ms: number) => {
      t += ms;
    },
  };
}

describe("upgrade: the trial", () => {
  it("a slot's release file gives the commit and the version; a dev checkout reads as dev <commit>", () => {
    const w = world();
    assert.equal(readCommit(w.newSlot), NEW.slice(0, 12));
    assert.equal(readVersion(w.newSlot), "v0.3.0");
    assert.equal(readRelease(w.newSlot)?.schema, 19);
    assert.equal(readVersion(join(w.home, "nowhere")), undefined);
  });

  it("an ordinary start isn't a trial: its slot is current, or no unreported switch names its commit", () => {
    const w = world();
    assert.equal(
      trialOf({ home: w.home, appDir: w.app, root: w.oldSlot, commit: OLD.slice(0, 12) }),
      undefined,
    );
    const other = "c".repeat(12);
    assert.equal(trialOf({ home: w.home, appDir: w.app, root: w.newSlot, commit: other }), undefined);
    assert.equal(
      trialOf({ home: w.home, appDir: w.app, root: w.newSlot, commit: NEW.slice(0, 12) })?.id,
      "u7",
    );
  });

  it("journey a: 60 s connected promotes it: current → its slot, state.json promoted with the downtime", () => {
    const w = world();
    const tr = w.trial();
    assert.equal(tr.start()?.state, "trial");
    assert.equal(readState(w.home, "u7")?.state, "trial");
    assert.equal(readState(w.home, "u7")?.trial?.via, "next");
    assert.ok(tr.active());
    w.advance(tr, 8_000);
    tr.connected();
    w.advance(tr, 59_000);
    assert.ok(tr.active(), "not before 60 s connected");
    assert.equal(linkTarget(w.app, "current"), w.oldSlot);
    w.advance(tr, 1_000);
    assert.equal(tr.active(), false);
    assert.equal(readlinkSync(join(w.app, "current")), w.newSlot);
    const s = readState(w.home, "u7");
    assert.equal(s?.state, "promoted");
    assert.equal(s?.downMs, 38_000, "from the switch to the chat connecting");
    assert.deepEqual(w.events, ["promoted 38000"]);
    assert.equal(unreportedState(w.home)?.id, "u7", "the report is still owed");
  });

  it("a disconnect restarts the 60 s; a sleep counts for nothing and restarts it too", () => {
    const w = world();
    const tr = w.trial();
    tr.start();
    tr.connected();
    w.advance(tr, 50_000);
    tr.disconnected();
    tr.connected();
    w.advance(tr, 50_000);
    assert.ok(tr.active());
    w.sleep(10 * 60_000);
    tr.tick();
    w.advance(tr, 50_000);
    assert.ok(tr.active(), "asleep for 10 min: neither clock moved past the gap");
    w.advance(tr, 10_000);
    assert.equal(readState(w.home, "u7")?.state, "promoted");
  });

  it("journey f: no connection within 3 min of awake time: not_confirmed, current untouched, gave up", () => {
    const w = world();
    const tr = w.trial();
    tr.start();
    w.advance(tr, 179_000);
    assert.ok(tr.active());
    w.advance(tr, 1_000);
    assert.equal(tr.active(), false);
    const s = readState(w.home, "u7");
    assert.equal(s?.state, "not_confirmed");
    assert.match(s?.reason ?? "", /didn't connect within 3 min/);
    assert.equal(s?.restart, "gave_up", "its restart is marked for the old version's resume note");
    assert.equal(linkTarget(w.app, "current"), w.oldSlot);
    assert.equal(w.events.length, 1);
    assert.match(w.events[0] as string, /^gave up/);
  });

  it("setLink replaces a symlink atomically, never writing through it", () => {
    const w = world();
    setLink(w.app, "next", w.newSlot);
    setLink(w.app, "next", w.oldSlot);
    assert.equal(readlinkSync(join(w.app, "next")), w.oldSlot);
    assert.equal(linkTarget(w.app, "next.used"), undefined);
  });
});

describe("upgrade: exit 75", () => {
  it("an unpromoted trial never exits 0 (it would stay down under KeepAlive), but for the owner's shutdown", () => {
    assert.equal(trialExitCode(0, true, "signal"), 75);
    assert.equal(trialExitCode(0, true, undefined), 75, "the event loop drained");
    assert.equal(trialExitCode(0, true, "console"), 0, "the owner's fushi shutdown stays down");
    assert.equal(trialExitCode(0, false, "signal"), 0, "an ordinary start");
    assert.equal(trialExitCode(70, true, "signal"), 70);
  });

  it("a clean shutdown asked to restart exits 75; without it 0", async () => {
    for (const restart of [true, false]) {
      const codes: number[] = [];
      const s = new Shutdown({
        steps: () => [{ name: "one", run: () => {} }],
        log: () => {},
        exit: (code) => codes.push(code),
      });
      const out: ShutdownOutcome = await s.begin("upgrade", restart ? { restart: true } : {});
      assert.deepEqual(codes, [restart ? EXIT.restart : EXIT.clean]);
      assert.equal(out.code, restart ? 75 : 0);
    }
  });

  it("a restart past the deadline still exits 70, which launchd restarts as well", async () => {
    const codes: number[] = [];
    const s = new Shutdown({
      steps: () => [{ name: "slow", run: () => new Promise((r) => setTimeout(r, 200)) }],
      log: () => {},
      deadlineMs: 20,
      exit: (code) => codes.push(code),
    });
    await s.begin("upgrade", { restart: true });
    assert.deepEqual(codes, [EXIT.deadline]);
  });
});
