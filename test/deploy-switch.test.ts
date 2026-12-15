// tools/deploy-live.sh <tag>: the switch not installed, its refusals, and with fushid down. The world is
// test/support/deploy-world.ts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  copyOrigin,
  DEPLOY_TEST_MS,
  exists,
  FAKE_CLI,
  liveOn,
  makeOrigin,
  makeWorld,
  type Origin,
  SQLITE,
  sha12,
} from "./support/deploy-world.ts";
import { git } from "./support/gitrepo.ts";

describe("tools/deploy-live.sh: the switch", {
  skip: !existsSync(SQLITE) && "needs sqlite3",
  concurrency: true,
}, () => {
  let origin: Origin;
  before(
    async () => {
      origin = await makeOrigin();
    },
    { timeout: DEPLOY_TEST_MS },
  );
  after(() => origin.gh.close());

  it("the switch, not installed: current points at the slot, no next, nothing started", {
    timeout: DEPLOY_TEST_MS,
  }, async () => {
    const w = await makeWorld(origin);
    const r = await w.run(["v9.0.0"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /fushid isn't answering/);
    assert.match(r.out, /scanned GitHub's releases/);
    assert.match(r.out, /slot ready: .*Not installed yet: run fushi install/);
    assert.equal(w.current(), sha12(origin.c.v900 as string));
    assert.ok(!exists(join(w.app, "next")));
    assert.ok(!exists(join(w.app, ".current.new")), "current was renamed into place");
    assert.deepEqual(
      w.log("launchctl.log").filter((l) => !l.startsWith("print")),
      [],
      "nothing started",
    );
  });

  it("the switch refuses what a failed trial couldn't fall back from, and the one-time rollout's cases", {
    timeout: DEPLOY_TEST_MS,
  }, async () => {
    const w = await makeWorld(origin);
    await liveOn(w, "v9.0.0");
    // A tag whose floor is above what current knows (§2.3 rule 7): refused, nothing written.
    let r = await w.run(["v9.3.0"]);
    assert.equal(r.code, 1);
    assert.match(
      r.err,
      /FAILED at floor: v9\.3\.0 needs a release that knows schema 25 first \(its floor is 25; v9\.0\.0 knows 19\)/,
    );
    assert.ok(!exists(join(w.app, "next")));
    assert.ok(!existsSync(join(w.home, "upgrades")), "no state.json");
    // A LaunchAgent from before the launcher.
    writeFileSync(
      w.env.FUSHI_PLIST as string,
      "<plist><string>/n</string><string>current/src/daemon/main.ts</string></plist>\n",
    );
    r = await w.run(["v9.0.1"]);
    assert.equal(r.code, 1);
    assert.match(
      r.err,
      /FAILED at bootstrap: the LaunchAgent predates the launcher.*Run fushi install first/,
    );
    writeFileSync(w.env.FUSHI_PLIST as string, "<plist><string>fushid-start</string></plist>\n");
    // current from before floors (no release file, no tools/schema.ts): refused.
    const pre = join(w.app, "0123456789ab");
    mkdirSync(join(pre, "src", "cli"), { recursive: true });
    writeFileSync(join(pre, "src", "cli", "main.ts"), FAKE_CLI);
    rmSync(join(w.app, "current"));
    symlinkSync(pre, join(w.app, "current"));
    r = await w.run(["v9.0.1"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /FAILED at bootstrap: current \(0123456789ab\) predates schema floors/);
    assert.ok(!exists(join(w.app, "next")));
  });

  it("the switch with fushid down: GitHub scanned here, next, kickstart; a moved tag refused", {
    timeout: DEPLOY_TEST_MS,
  }, async (t) => {
    const own = await copyOrigin(origin, t);
    const w = await makeWorld(own);
    await liveOn(w, "v9.0.0");
    rmSync(join(w.state, "running"));
    // Released after the last scan.
    const o = own.repo.dir;
    const v905 = await own.repo.commit({ "README.md": "five\n" }, "five");
    await git(["tag", "-a", "v9.0.5", "-m", "v9.0.5"], o);

    let r = await w.run(["v9.0.5"]);
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /fushid isn't answering/);
    assert.match(r.out, /live: v9\.0\.5/);
    assert.ok(w.log("launchctl.log").some((l) => l.startsWith("kickstart gui/")));
    assert.deepEqual(w.log("launcher.log").slice(-1), [`start ${sha12(v905)} trial`]);
    assert.equal(w.current(), sha12(v905));

    // v9.0.4 re-pointed on GitHub after the last scan saw it: the registry's ledger keeps the first commit,
    // and the deploy refuses it.
    rmSync(join(w.state, "running"));
    const head = own.c.head as string;
    await git(["tag", "-f", "-a", "v9.0.4", "-m", "moved", head], o);
    r = await w.run(["v9.0.4"]);
    assert.equal(r.code, 1);
    assert.match(
      r.err,
      /deploy: v9\.0\.4 moved on GitHub \(was [0-9a-f]{7}, now [0-9a-f]{7}\): refused for good/,
    );
    const was = (own.c.v901 as string).slice(0, 7);
    assert.match(
      r.err,
      new RegExp(`FAILED at tag: v9\\.0\\.4 moved \\(was ${was}, now ${head.slice(0, 7)}\\)`),
    );
    assert.equal(w.current(), sha12(v905));
  });
});
