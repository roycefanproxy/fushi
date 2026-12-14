// tools/deploy-live.sh's prepare, and tools/engines.ts. The world (a fake GitHub serving a temp origin, fake
// `pnpm` and `launchctl`, the real git, node, tar and sqlite3) is test/support/deploy-world.ts; the deploy
// script's tests are split over test/deploy*.test.ts so their files run in parallel.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { satisfies } from "../tools/engines.ts";
import {
  DEPLOY_TEST_MS,
  exists,
  makeOrigin,
  makeWorld,
  SQLITE,
  sha12,
  slots,
  type World,
} from "./support/deploy-world.ts";

describe("tools/engines.ts", () => {
  it("reads engines.node ranges", () => {
    assert.equal(satisfies("26.11.0", ">=26.11 <27"), true);
    assert.equal(satisfies("26.10.9", ">=26.11 <27"), false);
    assert.equal(satisfies("27.0.0", ">=26.11 <27"), false);
    assert.equal(satisfies("26.11.0", ">=27"), false);
    assert.equal(satisfies("26.11.0", ">= 26"), true);
    assert.equal(satisfies("26.11.0", ">26.11"), false);
    assert.equal(satisfies("26.11.1", ">26.11"), true);
    assert.equal(satisfies("26.11.0", "<=26.11"), true);
    assert.equal(satisfies("26.11.0", "26.11.0"), true);
    assert.equal(satisfies("26.11.0", "=26.11"), true);
    assert.equal(satisfies("26.11.0", "v26.11.0"), true);
    assert.equal(satisfies("24.1.0", "<23 || >=26"), false);
    assert.equal(satisfies("22.3.0", "<23 || >=26"), true);
    assert.equal(satisfies("26.11.0", "*"), true);
    assert.equal(satisfies("24.1.0", "^22 || >=26"), undefined);
    assert.equal(satisfies("26.11.0", "~26"), undefined);
  });
});

describe("tools/deploy-live.sh: prepare", {
  skip: !existsSync(SQLITE) && "needs sqlite3",
  concurrency: true,
}, () => {
  it("prepare: a plain export, deps, the release file and the check; then reused", {
    timeout: DEPLOY_TEST_MS,
  }, async (t) => {
    const origin = await makeOrigin(t);
    const w = await makeWorld(origin);
    const sha = origin.c.v900 as string;
    const r = await w.prepareJson("v9.0.0");
    assert.equal(r.code, 0, r.err);
    const slot = join(w.app, sha12(sha));
    const { check, ...rest } = r.j;
    assert.deepEqual(rest, {
      ok: true,
      slot,
      commit: sha,
      describe: "v9.0.0",
      tag: "v9.0.0",
      schema: 19,
      floor: 18,
    });
    assert.deepEqual(check, {
      ok: true,
      config: { ok: true },
      schema: { registry: 19, code: 19, floor: 18, new: [], canRun: true },
    });
    assert.match(r.err, /deploy: ready: v9\.0\.0/, "human lines on stderr with --json");
    assert.ok(existsSync(join(slot, "src", "cli", "main.ts")));
    assert.ok(existsSync(join(slot, "node_modules")), "deps installed in the slot");
    assert.ok(!exists(join(slot, ".git")), "no .git: a plain export");
    assert.ok(!exists(join(w.app, `.${sha12(sha)}.partial`)), "the partial renamed away");
    const rel = JSON.parse(readFileSync(join(slot, ".fushi-release.json"), "utf8"));
    assert.equal(rel.commit, sha);
    assert.equal(rel.describe, "v9.0.0");
    assert.equal(rel.tag, "v9.0.0");
    assert.equal(rel.schema, 19);
    assert.equal(rel.floor, 18);
    assert.match(rel.builtAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.deepEqual(w.log("pnpm.log"), ["install --frozen-lockfile --offline"]);
    assert.ok(!exists(join(w.app, "current")), "prepare points nothing at the slot");

    // Again: the slot is reused (no export, no install); the check runs again.
    writeFileSync(join(slot, "MARK"), "");
    const again = await w.prepareJson("v9.0.0");
    assert.equal(again.code, 0, again.err);
    assert.equal(again.j.slot, slot);
    assert.match(again.err, /slot already built/);
    assert.ok(existsSync(join(slot, "MARK")));
    assert.equal(JSON.parse(readFileSync(join(slot, ".fushi-release.json"), "utf8")).builtAt, rel.builtAt);
    assert.deepEqual(w.log("pnpm.log"), ["install --frozen-lockfile --offline"]);
    writeFileSync(join(w.home, "CHECK_FAIL"), "sessions.maxCodingTurns: at most 3\n");
    const refused = await w.prepareJson("v9.0.0");
    assert.equal(refused.code, 1);
    assert.equal(refused.j.step, "check");

    // Human output without --json.
    rmSync(join(w.home, "CHECK_FAIL"));
    const human = await w.run(["prepare", "v9.0.0"]);
    assert.equal(human.code, 0, human.err);
    assert.match(human.out, /deploy: ready: v9\.0\.0 \(v9\.0\.0, [0-9a-f]{12}\) in .* · schema 19, floor 18/);
  });

  it("prepare: an old release without tools/schema.ts takes schema and floor from its tag message", {
    timeout: DEPLOY_TEST_MS,
  }, async (t) => {
    const origin = await makeOrigin(t);
    const w = await makeWorld(origin);
    const r = await w.prepareJson("v9.0.2");
    assert.equal(r.code, 0, r.err);
    assert.equal(r.j.schema, 18);
    assert.equal(r.j.floor, 17);
  });

  /** `prepare --json <tag>` in `w`, refused at `step` for `reason`: in the JSON and on stderr. */
  const refused = async (
    w: World,
    tag: string,
    step: string,
    reason: RegExp,
    extra: Record<string, string> = {},
  ) => {
    const r = await w.prepareJson(tag, extra);
    assert.equal(r.code, 1, `${tag}: ${r.err}`);
    assert.equal(r.j.ok, false);
    assert.equal(r.j.step, step, `${tag}: ${String(r.j.reason)}`);
    assert.match(String(r.j.reason), reason);
    assert.match(r.err, new RegExp(`deploy: FAILED at ${step}: `));
  };

  // The refusals, a test for each kind (each test runs the script up to 7 times: under load a run takes
  // 20 to 40 s, and one test of all 13 ran past 120 s).
  it("prepare: refusals name the step: the tag, and the registry's ledger of tags", {
    timeout: DEPLOY_TEST_MS,
  }, async (t) => {
    const origin = await makeOrigin(t);
    const w = await makeWorld(origin);
    await refused(w, "v2-test", "tag", /^v2-test isn't a release tag\. Only release tags can be installed/);
    await refused(w, "main", "tag", /isn't a release tag/);
    await refused(
      w,
      "v9.0.3",
      "tag",
      /^v9\.0\.3 isn't an annotated release tag \(tools\/release\.sh makes those\)$/,
    );
    const side7 = (origin.c.side as string).slice(0, 7);
    await refused(
      w,
      "v9.2.0",
      "tag",
      new RegExp(`^v9\\.2\\.0 \\(${side7}\\) isn't on main\\. Only commits on main are installed\\.$`),
    );
    await refused(w, "v9.9.9", "tag", /^v9\.9\.9 isn't a release on GitHub \(owner\/fushi\)$/);

    // The registry's release_tags ledger: another commit than first seen, or a move it recorded.
    await w.sql("DELETE FROM release_tags;");
    const v901 = origin.c.v901 as string;
    await w.sql(`INSERT INTO release_tags VALUES ('v9.0.1', '${"a".repeat(40)}', 'x', NULL, NULL);`);
    await w.sql(
      `INSERT INTO release_tags VALUES ('v9.0.0', '${origin.c.v900}', 'x', '${"b".repeat(40)}', 'y');`,
    );
    await refused(
      w,
      "v9.0.1",
      "tag",
      new RegExp(
        `^v9\\.0\\.1 moved \\(was aaaaaaa, now ${v901.slice(0, 7)}\\)\\. I won't install a moved tag: release a new version\\.$`,
      ),
    );
    await refused(w, "v9.0.0", "tag", /^v9\.0\.0 moved \(was [0-9a-f]{7}, now bbbbbbb\)/);
    assert.deepEqual(slots(w), [], "no slot was put in place");
  });

  it("prepare: refusals name the step: Node's version, the disk, the packages", {
    timeout: DEPLOY_TEST_MS,
  }, async (t) => {
    const origin = await makeOrigin(t);
    const w = await makeWorld(origin);
    const node = process.versions.node.replaceAll(".", "\\.");
    await refused(
      w,
      "v9.1.0",
      "engines",
      new RegExp(
        `^v9\\.1\\.0 needs Node >=99; this machine has ${node}\\. Upgrade Node at the terminal first\\.$`,
      ),
    );
    await refused(w, "v9.0.1", "disk", /^Not enough disk for a new slot \(\d+\.\d GiB free\)\.$/, {
      FUSHI_MIN_FREE_GIB: "100000000",
    });
    await refused(
      w,
      "v9.0.1",
      "deps",
      /^v9\.0\.1 needs packages this machine doesn't have, and the package registry couldn't be reached\.$/,
      { FAKE_PNPM_OFFLINE_FAIL: "1", FAKE_PNPM_ONLINE_FAIL: "1" },
    );
    assert.deepEqual(w.log("pnpm.log"), [
      "install --frozen-lockfile --offline",
      "install --frozen-lockfile --prefer-offline",
    ]);
    assert.deepEqual(slots(w), [], "no slot was put in place");
  });

  it("prepare: a refused check puts nothing in place; then the online retry: offline fails, --prefer-offline works", {
    timeout: DEPLOY_TEST_MS,
  }, async (t) => {
    const origin = await makeOrigin(t);
    const w = await makeWorld(origin);
    const v901 = origin.c.v901 as string;
    writeFileSync(join(w.home, "CHECK_FAIL"), "sessions.maxCodingTurns: at most 3\n");
    await refused(w, "v9.0.1", "check", /^sessions\.maxCodingTurns: at most 3$/);
    assert.ok(exists(join(w.app, `.${sha12(v901)}.partial`)), "the partial stays for a look");
    assert.deepEqual(slots(w), [], "no slot was put in place");
    rmSync(join(w.home, "CHECK_FAIL"));

    // The online retry: offline fails, --prefer-offline works.
    rmSync(join(w.state, "pnpm.log"));
    const r = await w.prepareJson("v9.0.1", { FAKE_PNPM_OFFLINE_FAIL: "1" });
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /trying once with --prefer-offline/);
    assert.deepEqual(w.log("pnpm.log"), [
      "install --frozen-lockfile --offline",
      "install --frozen-lockfile --prefer-offline",
    ]);
    assert.deepEqual(slots(w), [sha12(v901)]);
  });
});
