// tools/deploy-live.sh <tag> with fushid up: the trial through a restart. The world is
// test/support/deploy-world.ts.
import assert from "node:assert/strict";
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  DEPLOY_TEST_MS,
  exists,
  liveOn,
  makeOrigin,
  makeWorld,
  type Origin,
  SQLITE,
  sha12,
  slots,
} from "./support/deploy-world.ts";

// Each test is one setup with its own world (the origin, which no test changes, is shared): under load a run
// of the script takes 20 to 40 s, and one test of six runs passed 120 s (`DEPLOY_TEST_MS`).
describe("tools/deploy-live.sh: the switch with fushid up", {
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

  it("the switch with fushid up: refused while an upgrade is open or next exists", {
    timeout: DEPLOY_TEST_MS,
  }, async () => {
    const w = await makeWorld(origin);
    await liveOn(w, "v9.0.0");
    const v900 = sha12(origin.c.v900 as string);

    writeFileSync(join(w.state, "upgrade"), "");
    let r = await w.run(["v9.0.1"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /FAILED at upgrade: an upgrade is open/);
    rmSync(join(w.state, "upgrade"));
    symlinkSync(join(w.app, v900), join(w.app, "next"));
    r = await w.run(["v9.0.1"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /FAILED at upgrade: next exists: a switch is under way/);
    rmSync(join(w.app, "next"));
    assert.ok(!w.log("cli.log").some((l) => l.startsWith("shutdown")), "nothing stopped");
    assert.deepEqual(slots(w), [v900], "nothing prepared");
  });

  it("the switch with fushid up: next and a restart", { timeout: DEPLOY_TEST_MS }, async () => {
    const w = await makeWorld(origin);
    await liveOn(w, "v9.0.0");
    const v901 = sha12(origin.c.v901 as string);

    const r = await w.run(["v9.0.1"]);
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /scanned GitHub's releases/);
    assert.match(r.out, /v9\.0\.1 is up; on trial/);
    assert.match(r.out, /live: v9\.0\.1/);
    const cli = w.log("cli.log");
    assert.equal(cli[0], "status --json");
    assert.ok(cli.includes("shutdown --restart"));
    assert.ok(!cli.some((l) => l.startsWith("releases")), "the script scans GitHub itself");
    assert.deepEqual(
      w.log("launcher.log").slice(-1),
      [`start ${v901} trial`],
      "the launcher took next, and the real trialOf found the state.json the switch wrote",
    );
    const ups = readdirSync(join(w.home, "upgrades"));
    assert.equal(ups.length, 1);
    const st = JSON.parse(readFileSync(join(w.home, "upgrades", ups[0] as string, "state.json"), "utf8"));
    assert.deepEqual(
      [st.mode, st.state, st.to.tag, st.to.commit, st.from.version, st.restart],
      ["terminal", "promoted", "v9.0.1", origin.c.v901, "v9.0.0", "switch"],
    );
    assert.equal(st.to.slot, join(w.app, v901));
    assert.equal(readlinkSync(join(w.app, "next.used")), join(w.app, v901), "next pointed at the slot");
    assert.ok(!exists(join(w.app, "next")));
    assert.ok(!exists(join(w.app, ".next.new")), "next was renamed into place");
    assert.equal(w.current(), v901);
    assert.ok(
      !w.log("launchctl.log").some((l) => l.startsWith("kickstart")),
      "no kickstart: launchd restarts it",
    );
  });

  it("the switch with fushid up: a trial that doesn't confirm, the old commit answers again", {
    timeout: DEPLOY_TEST_MS,
  }, async () => {
    const w = await makeWorld(origin);
    await liveOn(w, "v9.0.1");
    const v901 = sha12(origin.c.v901 as string);

    writeFileSync(join(w.state, "trial_fails"), "");
    const r = await w.run(["v9.0.2"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /FAILED at trial: v9\.0\.2 didn't confirm; still on v9\.0\.1; see fushi status/);
    assert.equal(w.current(), v901);
  });

  it("the switch with fushid up: GitHub unreachable is only a warning; a release downloaded and verified before installs from there", {
    timeout: DEPLOY_TEST_MS,
  }, async () => {
    const w = await makeWorld(origin);
    // v9.0.0 downloaded and verified (a deploy with fushid down), then fushid live on v9.0.1.
    const first = await w.run(["v9.0.0"]);
    assert.equal(first.code, 0, first.err);
    await liveOn(w, "v9.0.1");
    const v900 = sha12(origin.c.v900 as string);

    const r = await w.run(["v9.0.0"], {
      FUSHI_GITHUB_API: "http://127.0.0.1:1",
      FUSHI_GITHUB_CODELOAD: "http://127.0.0.1:1",
    });
    assert.match(
      r.err,
      /warning: couldn't scan GitHub's releases \(couldn't read FUSHI's releases from GitHub: couldn't reach GitHub/,
    );
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(w.current(), v900);
  });
});
