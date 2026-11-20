// Genericity §4.0 and §6.1 (PR 1): the static module map. The configured adapter must be in the map, an
// internal ID's prefix must name one of its adapters, no child is passed any module's credentials, and the
// registry records its adapter at the first start and refuses a start with another one.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { larkModule } from "../src/adapters/lark/index.ts";
import { checkInternalId } from "../src/core/config/ids.ts";
import { ConfigError, loadConfig, resolvePaths } from "../src/core/config/load.ts";
import { neverPassed } from "../src/core/process/envshape.ts";
import { buildEnv } from "../src/core/process/spawn.ts";
import { MIGRATIONS, openRegistry, recordAdapter, recordedAdapter } from "../src/core/registry/index.ts";
import { adapterNames, type Modules, neverPassedOf, pickAdapter } from "../src/daemon/adapters.ts";
import { compose, StartRefused } from "../src/daemon/compose.ts";
import { loadOrReport } from "../src/daemon/config.ts";
import { BUILT_IN } from "../src/daemon/modules.ts";
import { daemonNotices } from "../src/daemon/notices.ts";
import { fakeAdapterModule, scriptedRuntimeModule } from "./support/fake-modules.ts";

const fake2 = fakeAdapterModule("fake2", {
  requiredSecrets: ["FAKE2_BOT_TOKEN"],
  secretEnvPatterns: [/^FAKE2_SDK_/i],
});
const runtime = scriptedRuntimeModule(() => [{ end: true }]);
const BOTH: Modules = { adapters: { lark: larkModule, fake2 }, defaultAdapter: "lark", runtime };

function home(acl: string, config?: string) {
  const root = mkdtempSync(join(tmpdir(), "fam-"));
  const paths = resolvePaths(root, "fushi");
  mkdirSync(paths.personaDir, { recursive: true });
  writeFileSync(paths.aclFile, acl);
  if (config !== undefined) writeFileSync(paths.personaConfigFile, config);
  return paths;
}

const aclOn = (p: string) => `owner: { id: '${p}:owner', tenantId: '${p}:home' }\nchats: []\n`;

const composeOn = (modules: Modules, paths: ReturnType<typeof home>, db = openRegistry(paths.registryFile)) =>
  compose({
    modules,
    paths,
    config: loadConfig(paths, { adapters: adapterNames(modules) }),
    db,
    notices: daemonNotices(),
    startedAt: new Date(),
    log: () => {},
    exit: () => {},
  });

describe("the module map", () => {
  it("the built-in map holds the Lark adapter and the default, never a fake", () => {
    assert.deepEqual(adapterNames(BUILT_IN), ["lark"]);
    assert.equal(BUILT_IN.defaultAdapter, "lark");
    for (const [key, m] of Object.entries(BUILT_IN.adapters)) assert.equal(m.name, key);
    assert.ok(!adapterNames(BUILT_IN).some((n) => n.startsWith("fake")));
    const pick = pickAdapter(BUILT_IN, undefined);
    assert.ok(pick.ok && pick.module === larkModule, "a config.yaml without `adapter:` runs on Lark");
  });

  it("an unknown `adapter:` refuses the start, naming the known ones", () => {
    const pick = pickAdapter(BOTH, "slack");
    assert.ok(!pick.ok);
    assert.match(pick.reason, /"slack" isn't in this build \(known: lark, fake2\)/);
    // fushid's config check refuses it, and so does compose.
    const paths = home(aclOn("lark"), "adapter: slack\n");
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      assert.equal(loadOrReport(paths, BOTH), undefined);
    } finally {
      console.error = original;
    }
    assert.match(errors.join("\n"), /known: lark, fake2/);
    const config = loadConfig(paths, { adapters: adapterNames(BOTH) });
    const db = openRegistry(paths.registryFile);
    assert.throws(
      () =>
        compose({
          modules: BOTH,
          paths,
          config,
          db,
          notices: daemonNotices(),
          startedAt: new Date(),
          log: () => {},
        }),
      (e: unknown) => e instanceof StartRefused && /known: lark, fake2/.test(e.message),
    );
    // Nothing was recorded for a refused start.
    assert.equal(recordedAdapter(db), undefined);
    db.close();
  });

  it("a map without a default and with two adapters needs `adapter:`; a module must be called by its key", () => {
    const pick = pickAdapter({ adapters: { lark: larkModule, fake2 }, runtime }, undefined);
    assert.ok(!pick.ok);
    assert.match(pick.reason, /names no adapter/);
    const solo = pickAdapter({ adapters: { fake2 }, runtime }, undefined);
    assert.ok(solo.ok && solo.module === fake2);
    const misnamed = pickAdapter({ adapters: { other: fake2 }, runtime }, "other");
    assert.ok(!misnamed.ok);
    assert.match(misnamed.reason, /"other" calls itself "fake2"/);
  });

  it("an internal ID with a prefix outside the map is refused, in the ACL and by the ID check", () => {
    assert.equal(checkInternalId("fake2:u1", adapterNames(BOTH)).ok, true);
    const r = checkInternalId("slack:U1", adapterNames(BOTH));
    assert.ok(!r.ok);
    assert.match(r.reason, /unknown adapter prefix "slack" \(known: lark, fake2\)/);
    // The built-in map knows no fake: a test adapter's IDs aren't valid in a real install's ACL.
    assert.equal(checkInternalId("fake2:u1", adapterNames(BUILT_IN)).ok, false);
    const paths = home(aclOn("slack"));
    assert.throws(() => loadConfig(paths, { adapters: adapterNames(BOTH) }), ConfigError);
  });

  it("NEVER holds FUSHI's own and every module's secret names and patterns, whichever adapter is active", () => {
    const never = neverPassedOf(BOTH);
    for (const name of [
      "FUSHI_SECRET_X",
      "LARK_APP_ID",
      "LARK_APP_SECRET",
      "lark_app_secret",
      "FEISHU_APP_SECRET",
      "FAKE2_BOT_TOKEN",
      "fake2_bot_token",
      "FAKE2_SDK_KEY",
    ])
      assert.ok(neverPassed(name, never), name);
    for (const name of ["PATH", "FAKE2_BOT_TOKENS", "LARK_DOMAIN", "GITHUB_TOKEN"])
      assert.ok(!neverPassed(name, never), name);
    // Listing a name in `sessions.env.pass` passes none of them.
    const env = buildEnv(
      { kind: "ownerMinusSecrets", pass: ["FAKE2_BOT_TOKEN", "LARK_APP_ID", "FAKE2_SDK_KEY"], never },
      new Map(),
      { FAKE2_BOT_TOKEN: "a", LARK_APP_ID: "b", FAKE2_SDK_KEY: "c", PATH: "/usr/bin" },
    );
    assert.deepEqual(Object.keys(env), ["PATH"]);
    // The built-in map's list strips what the fixed list before the map did.
    const builtIn = neverPassedOf(BUILT_IN);
    for (const name of ["FEISHU_APP_ID", "FEISHU_APP_X", "LARK_APP_ID", "LARK_APP_X", "FUSHI_SECRET_Y"])
      assert.ok(neverPassed(name, builtIn), name);
    assert.ok(!neverPassed("FAKE2_BOT_TOKEN", builtIn));
  });
});

describe("the registry records its adapter", () => {
  it("at the first start, and a recorded lark with a configured fake2 refuses the start, naming both", async () => {
    const paths = home(aclOn("lark"));
    const db = openRegistry(paths.registryFile);
    const fushid = composeOn(BOTH, paths, db);
    assert.equal(recordedAdapter(db), "lark");
    await fushid.shutdown("console");
    // The same registry, now configured for fake2 (its ACL rewritten too): refused before anything is built.
    writeFileSync(paths.aclFile, aclOn("fake2"));
    writeFileSync(paths.personaConfigFile, "adapter: fake2\n");
    const again = openRegistry(paths.registryFile);
    assert.throws(
      () => composeOn(BOTH, paths, again),
      (e: unknown) =>
        e instanceof StartRefused &&
        /belongs to the lark adapter/.test(e.message) &&
        /sets `adapter: fake2`/.test(e.message) &&
        /set `adapter: lark` in config\.yaml, or remove the key to use the default$/.test(e.message),
    );
    assert.equal(recordedAdapter(again), "lark");
    again.close();
  });

  it("a mismatch through the default says so, and names the key to set", () => {
    const paths = home(aclOn("lark"));
    const db = openRegistry(paths.registryFile);
    recordAdapter(db, "fake2");
    assert.throws(
      () => composeOn(BOTH, paths, db),
      (e: unknown) =>
        e instanceof StartRefused &&
        /belongs to the fake2 adapter and config\.yaml sets no `adapter:`, so this build's default, lark, applied/.test(
          e.message,
        ) &&
        /To start, set `adapter: fake2` in config\.yaml$/.test(e.message),
    );
    db.close();
  });

  it("a registry from before migration 26 records its adapter at its first start after the upgrade", () => {
    const paths = home(aclOn("lark"));
    const old = openRegistry(paths.registryFile, { migrations: MIGRATIONS.slice(0, 25) });
    old.close();
    const db = openRegistry(paths.registryFile);
    assert.equal(recordedAdapter(db), undefined);
    assert.deepEqual(recordAdapter(db, "lark"), { ok: true, first: true });
    assert.deepEqual(recordAdapter(db, "lark"), { ok: true, first: false });
    assert.deepEqual(recordAdapter(db, "fake2"), { ok: false, recorded: "lark" });
    // Fixed in the schema too: no write changes a recorded adapter.
    assert.throws(
      () => db.prepare("UPDATE daemon_state SET adapter = 'fake2' WHERE id = 1").run(),
      /records one chat adapter/,
    );
    db.close();
  });
});
