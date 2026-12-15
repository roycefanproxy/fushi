// tools/deploy-live.sh against GitHub: the lock, the repo it names, the tag's GitHub Release, no git,
// offline. The download's own refusals (a path escaping the slot, a redirect, the size cap) are
// test/upgrade-github.test.ts's: the script's download is the same code, through tools/github-release.ts.
// The world is test/support/deploy-world.ts.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  BASE,
  DEPLOY_TEST_MS,
  exists,
  makeOrigin,
  makeWorld,
  type Origin,
  originView,
  SQLITE,
  sh,
  sha12,
} from "./support/deploy-world.ts";

describe("tools/deploy-live.sh: the lock, the repo, the download and offline", {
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

  it("one deploy at a time: the lock, shared with fushid's own prepare", {
    timeout: DEPLOY_TEST_MS,
  }, async () => {
    const w = await makeWorld(origin);
    mkdirSync(join(w.app, ".deploy.lock"), { recursive: true });
    writeFileSync(join(w.app, ".deploy.lock", "pid"), String(process.pid));
    const r = await w.prepareJson("v9.0.0");
    assert.equal(r.code, 1);
    assert.equal(r.j.step, "lock");
    assert.match(String(r.j.reason), new RegExp(`another deploy is running \\(pid ${process.pid}\\)`));
    // A stale lock (its process gone) is taken over.
    writeFileSync(join(w.app, ".deploy.lock", "pid"), "999999");
    const ok = await w.prepareJson("v9.0.0");
    assert.equal(ok.code, 0, ok.err);
    assert.ok(!exists(join(w.app, ".deploy.lock")), "released at the exit");
  });

  it("the repo named by config.yaml's upgrade.github; an old upgrade.repo gets a one-line note", {
    timeout: DEPLOY_TEST_MS,
  }, async () => {
    const w = await makeWorld(origin);
    mkdirSync(join(w.home, "personas", "fushi"), { recursive: true });
    const config = join(w.home, "personas", "fushi", "config.yaml");
    writeFileSync(config, "upgrade:\n  github: someone/else\n");
    let r = await w.prepareJson("v9.0.0", { FUSHI_GITHUB_REPO: "" });
    assert.equal(r.code, 1);
    assert.equal(r.j.step, "tag");
    assert.match(
      String(r.j.reason),
      /GitHub has no \/repos\/someone\/else\/git\/matching-refs\/tags\/v \(404\), and the last scan has no v9\.0\.0/,
    );
    writeFileSync(config, `upgrade:\n  github: ${origin.gh.repo}\n  repo: fushi\n`);
    r = await w.prepareJson("v9.0.0", { FUSHI_GITHUB_REPO: "" });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err.split("\n").filter((l) => l.includes("upgrade.repo")).length, 1, `one note: ${r.err}`);
    assert.match(
      r.err,
      /deploy: note: upgrade\.repo in config\.yaml isn't used any more: releases come from GitHub \(upgrade\.github\)/,
    );
  });

  it("the tag's GitHub Release: withdrawn or none refuses resolve and get; --allow-prerelease lets that one tag's pre-release through", {
    timeout: DEPLOY_TEST_MS,
  }, async (t) => {
    const own = await originView(origin, t);
    const w = await makeWorld(own);
    own.gh.releases.set("v9.0.1", { prerelease: true });
    own.gh.releases.set("v9.0.0", null);
    const json = (r: { out: string }) => JSON.parse(r.out.trim().split("\n").at(-1) as string);
    const withdrawn =
      "v9.0.1 was withdrawn on GitHub (marked pre-release). It isn't installed while it's marked.";
    const none = "v9.0.0 has no published GitHub Release. Only published releases are installed.";
    let r = await w.tool(["resolve", "v9.0.1"]);
    assert.equal(r.code, 1);
    assert.deepEqual(json(r), { ok: false, step: "tag", reason: withdrawn });
    r = await w.tool(["resolve", "v9.0.0"]);
    assert.deepEqual(json(r), { ok: false, step: "tag", reason: none });
    // The release check's exception: that tag's pre-release only, never a tag with no Release.
    const dir = join(w.t, "check");
    r = await w.tool(["get", "v9.0.1", dir, "--allow-prerelease", "v9.0.1"]);
    assert.equal(r.code, 0, r.err + r.out);
    const got = json(r);
    assert.deepEqual([got.ok, got.commit, got.from], [true, own.c.v901, "github"]);
    assert.ok(Number.isInteger(got.bytes) && got.bytes > 0, `bytes: ${got.bytes}`);
    assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "two\n");
    r = await w.tool(["get", "v9.0.0", join(w.t, "c2"), "--allow-prerelease", "v9.0.0"]);
    assert.deepEqual(json(r), { ok: false, step: "tag", reason: none });
    r = await w.tool(["get", "v9.0.1", join(w.t, "c3"), "--allow-prerelease", "v9.0.0"]);
    assert.equal(r.code, 2, "the flag names the tag got, or it's a usage error");
    assert.match(r.err, /usage: .*--allow-prerelease <tag>/);
    r = await w.tool(["get", "v9.0.1", join(w.t, "c4"), "--only", "v9.0.0"]);
    assert.equal(r.code, 2, "--only names the tag got too");
    // --only on a fresh home scans that one tag (the release check's requests are test/release.test.ts's);
    // without --allow-prerelease it still refuses it.
    const fresh = join(w.t, "fresh-home");
    r = await w.tool(["get", "v9.0.1", join(w.t, "c6"), "--only", "v9.0.1"], { FUSHI_HOME: fresh });
    assert.deepEqual(json(r), { ok: false, step: "tag", reason: withdrawn }, "--only alone still refuses it");
    // Published again (the flag cleared): installable once a scan sees it.
    own.gh.releases.set("v9.0.1", {});
    assert.equal((await w.tool(["refresh"])).code, 0);
    r = await w.tool(["resolve", "v9.0.1"]);
    assert.equal(r.code, 0, r.out);
    assert.equal(json(r).commit, own.c.v901);
  });

  it("no git on the upgrade path: prepare and the switch run with no git binary on PATH", {
    timeout: DEPLOY_TEST_MS,
  }, async () => {
    const w = await makeWorld(origin);
    // Every program of the system folders but git's, as links in one folder.
    const bin = join(w.t, "nogit");
    mkdirSync(bin);
    for (const d of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"])
      for (const n of existsSync(d) ? readdirSync(d) : [])
        if (!/^git/.test(n) && !exists(join(bin, n))) symlinkSync(join(d, n), join(bin, n));
    const env = { PATH: bin };
    const probe = await sh(w.t, ["/bin/sh", "-c", "command -v git || echo none"], env);
    assert.equal(probe.out.trim(), "none", "no git on this PATH");
    assert.ok(exists(join(bin, "tar")), "the system tar is there");
    const r = await w.prepareJson("v9.0.0", env);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /v9\.0\.0: downloaded from GitHub \(\d+ bytes, sha256 [0-9a-f]{12}\)/);
    const slot = join(w.app, sha12(origin.c.v900 as string));
    assert.equal(r.j.slot, slot);
    for (const f of Object.keys(BASE))
      assert.equal(readFileSync(join(slot, f), "utf8"), BASE[f as keyof typeof BASE], f);
    const kept = JSON.parse(readFileSync(join(w.home, "releases", `${origin.c.v900}.json`), "utf8"));
    assert.match(kept.sha256, /^[0-9a-f]{64}$/);
    const sw = await w.run(["v9.0.1"], env);
    assert.equal(sw.code, 0, sw.err + sw.out);
    assert.equal(w.current(), sha12(origin.c.v901 as string));
  });

  it("offline (journey l): a download kept installs without GitHub; nothing kept refuses", {
    timeout: DEPLOY_TEST_MS,
  }, async (t) => {
    const own = await originView(origin, t);
    const w = await makeWorld(own);
    const away = { FUSHI_GITHUB_API: "http://127.0.0.1:1", FUSHI_GITHUB_CODELOAD: "http://127.0.0.1:1" };
    // Never scanned: nothing to go on.
    let r = await w.prepareJson("v9.0.1", away);
    assert.equal(r.j.step, "tag");
    assert.match(
      String(r.j.reason),
      /^couldn't read FUSHI's releases from GitHub: couldn't reach GitHub \(.*\), and the last scan has no v9\.0\.1$/,
    );
    // Scanned, never downloaded.
    assert.equal((await w.tool(["refresh"])).code, 0);
    r = await w.prepareJson("v9.0.1", away);
    assert.equal(r.j.step, "download");
    assert.match(String(r.j.reason), /^couldn't download v9\.0\.1: couldn't reach GitHub/);
    // Downloaded once (the slot then pruned by hand): the kept copy, its sha256 checked.
    assert.equal((await w.prepareJson("v9.0.1")).code, 0);
    rmSync(join(w.app, sha12(own.c.v901 as string)), { recursive: true });
    const before = own.gh.requests.length;
    r = await w.prepareJson("v9.0.1", away);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /v9\.0\.1: the download kept since .* \(sha256 [0-9a-f]{12} matches\)/);
    assert.equal(own.gh.requests.length, before, "no request");
  });
});
