// tools/deploy-live.sh --restore, pruning and usage errors. The world is test/support/deploy-world.ts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  copyOrigin,
  DEPLOY_TEST_MS,
  exists,
  liveOn,
  makeOrigin,
  makeWorld,
  type Origin,
  SQLITE,
  sh,
  sha12,
  slots,
} from "./support/deploy-world.ts";
import { git } from "./support/gitrepo.ts";

describe("tools/deploy-live.sh: --restore, pruning and usage", {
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

  it("--restore: asks, stops fushid, replaces the registry, points current directly, removes next", {
    timeout: DEPLOY_TEST_MS,
  }, async () => {
    const w = await makeWorld(origin);
    await w.sql("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('now');");
    mkdirSync(join(w.home, "backups"), { recursive: true });
    const backup = join(w.home, "backups", "20261118T100200Z-pre-v9.0.1.sqlite");
    const b = await sh(w.t, [SQLITE, backup, "CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('then');"]);
    assert.equal(b.code, 0, b.err);
    await liveOn(w, "v9.0.1");
    writeFileSync(`${w.registry}-wal`, "");
    const v900 = sha12(origin.c.v900 as string);
    const v901 = sha12(origin.c.v901 as string);
    // The live registry is out of v9.0.0's reach: the restore goes ahead anyway (the backup replaces it).
    writeFileSync(join(w.home, "CANNOT_RUN"), "");

    // No answer to y/N: nothing changes.
    let r = await w.run(["--restore", backup, "v9.0.0"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /taken 2026-11-18 10:02:00 UTC; everything since is lost/);
    assert.match(r.out, /not restored; nothing changed/);
    assert.equal(await w.sql("SELECT x FROM t;"), "now");
    assert.equal(w.current(), v901);
    assert.ok(!w.log("cli.log").includes("shutdown"));

    symlinkSync(join(w.app, v901), join(w.app, "next"));
    r = await w.run(["--restore", backup, "v9.0.0"], { FUSHI_YES: "1" });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.err, /warning: the check says: registry floor 22 is above this release's 19/);
    assert.match(
      r.out,
      /live: v9\.0\.0 \([0-9a-f]{12}\), restored from 20261118T100200Z-pre-v9\.0\.1\.sqlite/,
    );
    assert.equal(await w.sql("SELECT x FROM t;"), "then");
    assert.ok(!existsSync(`${w.registry}-wal`));
    assert.equal(w.current(), v900);
    assert.ok(!exists(join(w.app, "next")), "next removed");
    // Unloaded before the registry was touched (nothing respawns meanwhile), then loaded again.
    const lc = w.log("launchctl.log").filter((l) => !l.startsWith("print"));
    assert.deepEqual(
      lc.map((l) => l.split(" ")[0]),
      ["bootout", "bootstrap"],
    );
    assert.equal(lc[1], `bootstrap gui/${process.getuid?.()} ${w.env.FUSHI_PLIST}`);
    assert.ok(!w.log("cli.log").includes("shutdown --restart"));
    assert.deepEqual(w.log("launcher.log").slice(-1), [`start ${v900}`], "started from current, no trial");
    const kept = readdirSync(join(w.home, "backups")).filter((f) => f.endsWith("-pre-restore.sqlite"));
    assert.equal(kept.length, 1, "the registry as it was is kept");

    r = await w.run(["--restore", join(w.t, "nope.sqlite"), "v9.0.0"], { FUSHI_YES: "1" });
    assert.equal(r.code, 1);
    assert.match(r.err, /FAILED at restore: no backup at/);

    // A backup the tag can't run on is refused before anything stops: checked against a temp copy.
    const tooNew = join(w.home, "backups", "20261118T110000Z-pre-v9.9.sqlite");
    assert.equal((await sh(w.t, [SQLITE, tooNew, "CREATE TABLE TOO_NEW (x TEXT);"])).code, 0);
    rmSync(join(w.state, "launchctl.log"), { force: true });
    r = await w.run(["--restore", tooNew, "v9.0.1"], { FUSHI_YES: "1" });
    assert.equal(r.code, 1);
    assert.match(r.err, /FAILED at check: v9\.0\.1 can't run on 20261118T110000Z-pre-v9\.9\.sqlite/);
    assert.equal(await w.sql("SELECT x FROM t;"), "then", "the registry untouched");
    assert.ok(!w.log("launchctl.log").some((l) => l.startsWith("bootout")), "nothing stopped");
  });

  it("--restore scans GitHub for a tag the last scan hasn't seen", { timeout: DEPLOY_TEST_MS }, async (t) => {
    const own = await copyOrigin(origin, t);
    const w = await makeWorld(own);
    const o = own.repo.dir;
    const c = await own.repo.commit({ "README.md": "seven\n" }, "seven");
    await git(["tag", "-a", "v9.0.7", "-m", "v9.0.7"], o);
    const backup = join(w.t, "20261118T100200Z-pre-x.sqlite");
    assert.equal((await sh(w.t, [SQLITE, backup, "CREATE TABLE t (x TEXT);"])).code, 0);
    const r = await w.run(["--restore", backup, "v9.0.7"], { FUSHI_YES: "1" });
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(w.current(), sha12(c));
  });

  it("pruning keeps current, next, the new slot and the newest 3 others; 10 backups; 20 upgrade folders", {
    timeout: DEPLOY_TEST_MS,
  }, async () => {
    const w = await makeWorld(origin);
    mkdirSync(w.app, { recursive: true });
    const now = Date.now() / 1000;
    const age = (p: string, s: number) => utimesSync(p, now - s, now - s);
    // Oldest last: a (newest) … f, then 000000000000, an old worktree slot (a .git file).
    const names = ["a", "b", "c", "d", "e", "f", "0"].map((ch) => ch.repeat(12));
    for (const n of names) {
      mkdirSync(join(w.app, n));
      writeFileSync(join(w.app, n, "x"), "");
    }
    writeFileSync(join(w.app, "000000000000", ".git"), "gitdir: /nowhere\n");
    names.forEach((n, i) => {
      age(join(w.app, n), 1000 * (i + 1));
    });
    // current and next point at two of the oldest; next.used and the last switch's from slot at two more.
    symlinkSync(join(w.app, "ffffffffffff"), join(w.app, "current"));
    symlinkSync(join(w.app, "eeeeeeeeeeee"), join(w.app, "next"));
    symlinkSync(join(w.app, "dddddddddddd"), join(w.app, "next.used"));
    mkdirSync(join(w.home, "upgrades", "u99"), { recursive: true });
    writeFileSync(
      join(w.home, "upgrades", "u99", "state.json"),
      JSON.stringify({ id: "u99", from: { slot: join(w.app, "000000000000") } }),
    );
    mkdirSync(join(w.home, "logs", "upgrade"), { recursive: true });
    for (let i = 0; i < 23; i++) {
      const f = join(w.home, "logs", "upgrade", `u${i}.log`);
      writeFileSync(f, "");
      age(f, 100 * i);
    }
    mkdirSync(join(w.home, "backups"), { recursive: true });
    for (let i = 0; i < 12; i++) {
      const f = join(w.home, "backups", `b${String(i).padStart(2, "0")}.sqlite`);
      writeFileSync(f, "");
      age(f, 100 * i);
    }
    for (let i = 0; i < 22; i++) {
      const d = join(w.home, "upgrades", `u${i}`);
      mkdirSync(d, { recursive: true });
      age(d, 100 * i);
    }

    const r = await w.prepareJson("v9.0.0");
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(
      slots(w).sort(),
      [
        "aaaaaaaaaaaa",
        "bbbbbbbbbbbb",
        "cccccccccccc",
        "dddddddddddd",
        "eeeeeeeeeeee",
        "ffffffffffff",
        "000000000000",
        sha12(origin.c.v900 as string),
      ].sort(),
    );
    assert.equal(readdirSync(join(w.home, "logs", "upgrade")).length, 20);
    const backups = readdirSync(join(w.home, "backups")).sort();
    assert.deepEqual(
      backups,
      ["b00", "b01", "b02", "b03", "b04", "b05", "b06", "b07", "b08", "b09"].map((n) => `${n}.sqlite`),
    );
    const ups = readdirSync(join(w.home, "upgrades"));
    assert.equal(ups.length, 20);
  });

  it("usage errors exit 2", { timeout: DEPLOY_TEST_MS }, async () => {
    const w = await makeWorld(origin);
    for (const args of [
      [],
      ["prepare"],
      ["prepare", "--json"],
      ["prepare", "--json", "v9.0.0", "x"],
      ["--restore", "b.sqlite"],
      ["v9.0.0", "v9.0.1"],
      ["--json", "v9.0.0"],
    ]) {
      const r = await w.run(args);
      assert.equal(r.code, 2, args.join(" "));
      assert.match(
        r.err,
        /^usage: tools\/deploy-live\.sh prepare \[--json\] <tag> \| <tag> \| --restore <backup> <tag>$/m,
      );
    }
  });
});
