// The pack format's version (genericity plan §4.4, PR 11): `pack.yaml` says `schemaVersion: 1`; absent reads
// as 1, with one owner notice per pack across restarts; a newer version is refused, naming the version it
// needs, before any of that version's own fields could fail the schema. Both code-host role names load.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig, resolvePaths } from "../src/core/config/load.ts";
import { SchemaVersionError } from "../src/core/config/version.ts";
import { ManifestError, parsePackFile, parseToolsYaml } from "../src/core/manifests/schema.ts";
import { type LoadPacksOptions, loadPacks, unversionedPackLine } from "../src/core/packs/index.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { compose } from "../src/daemon/compose.ts";
import { BUILT_IN } from "../src/daemon/modules.ts";
import { daemonNotices } from "../src/daemon/notices.ts";
import { CODEHOST_TOOLS } from "./support/coding-world.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";
import { acmeFiles, BUNDLED, IDENTIFIERS, tempPacks, writePack } from "./support/packs.ts";

const META = "name: acme\nversion: 2.3.0\ndescription: An in-house pack (test fixture).\n";
const NEWER =
  "pack.yaml has schemaVersion 2, newer than this FUSHI reads (schemaVersion 1 only): it needs a FUSHI that reads schemaVersion 2; upgrade FUSHI to load this pack";

function opts(home: string): LoadPacksOptions {
  return {
    names: ["git", "knowledge", "acme"],
    bundledDir: BUNDLED,
    homeDir: home,
    reservedTools: new Set(Object.values(FUSHI_TOOLS).flat()),
    handles: new Set(["sec-gateway-incident"]),
    secrets: [],
    identifiers: IDENTIFIERS,
    now: () => new Date("2026-11-13T10:00:00Z"),
  };
}

function acmeHome(meta: string): string {
  const home = tempPacks();
  writePack(home, "acme", { ...acmeFiles(), "pack.yaml": meta });
  return home;
}

describe("pack.yaml schemaVersion", () => {
  it("absent reads as 1, undeclared; 1 is declared", () => {
    assert.deepEqual(parsePackFile(META), {
      pack: { name: "acme", version: "2.3.0", description: "An in-house pack (test fixture)." },
      declared: false,
    });
    const v1 = parsePackFile(`schemaVersion: 1\n${META}`);
    assert.equal(v1.declared, true);
    assert.equal(v1.pack.schemaVersion, 1);
  });

  it("a newer version is refused, naming it, even with fields this version doesn't know", () => {
    assert.throws(() => parsePackFile(`schemaVersion: 2\n${META}`), {
      name: "SchemaVersionError",
      message: NEWER,
    });
    // A v2 field would be an unknown key here: the version is what the owner hears.
    assert.throws(
      () => parsePackFile(`schemaVersion: 2\n${META}requires: [x]\n`),
      (err: unknown) => {
        assert.ok(err instanceof SchemaVersionError);
        assert.equal((err as Error).message, NEWER);
        return true;
      },
    );
    assert.throws(() => parsePackFile(`schemaVersion: "1"\n${META}`), /schemaVersion must be a whole number/);
    assert.throws(() => parsePackFile(`schemaVersion: 0\n${META}`), /schemaVersion must be a whole number/);
    // Other mistakes are still the schema's.
    assert.throws(() => parsePackFile(`schemaVersion: 1\n${META}extra: 1\n`), ManifestError);
  });

  it("the bundled packs declare it; an in-house pack without it loads, listed as unversioned", () => {
    const load = loadPacks(opts(acmeHome(META)));
    assert.deepEqual(
      load.packs.map((p) => p.name),
      ["git", "knowledge", "acme"],
    );
    assert.deepEqual(load.unversioned, ["acme"]);
    assert.deepEqual(loadPacks(opts(acmeHome(`schemaVersion: 1\n${META}`))).unversioned, []);
  });

  it("a pack of a newer version is refused as a whole, by name, and the rest load", () => {
    const load = loadPacks(opts(acmeHome(`schemaVersion: 3\n${META}`)));
    assert.deepEqual(
      load.packs.map((p) => p.name),
      ["git", "knowledge"],
    );
    assert.deepEqual(load.refused, [
      { name: "acme", reason: NEWER.replaceAll("2", "3"), fault: "pack-version" },
    ]);
  });

  it("both code-host role names load: the new ones, and the old ones read as them", () => {
    const oldNames = CODEHOST_TOOLS.replace("role: change_open_draft", "role: mr_open_draft").replace(
      "role: change_status",
      "role: mr_status",
    );
    const old: Parameters<typeof parseToolsYaml>[1] = [];
    const roles = (text: string, o?: typeof old) => parseToolsYaml(text, o).tools.map((t) => t.role);
    assert.deepEqual(roles(CODEHOST_TOOLS), [
      "change_open_draft",
      "change_update",
      "change_status",
      undefined,
    ]);
    assert.deepEqual(roles(oldNames, old), [
      "change_open_draft",
      "change_update",
      "change_status",
      undefined,
    ]);
    assert.deepEqual(old, [
      { tool: "mr_open", old: "mr_open_draft", now: "change_open_draft" },
      { tool: "mr_state", old: "mr_status", now: "change_status" },
    ]);
  });
});

describe("fushid: the one-time notice for a pack without schemaVersion", () => {
  const ACL = "owner: { id: 'lark:owner', tenantId: 'lark:t1' }\nchats: []\n";

  function start(root: string, meta: string) {
    const paths = resolvePaths(root, "fushi");
    mkdirSync(paths.personaDir, { recursive: true });
    writeFileSync(paths.aclFile, ACL);
    writeFileSync(paths.personaConfigFile, "packs: [git, knowledge, acme]\n");
    writePack(join(root, "packs"), "acme", { ...acmeFiles(), "pack.yaml": meta });
    const db = openRegistry(paths.registryFile);
    const fushid = compose({
      modules: BUILT_IN,
      paths,
      config: loadConfig(paths, { adapters: LARK_ADAPTERS }),
      db,
      notices: daemonNotices(),
      startedAt: new Date(),
      log: () => {},
    });
    const told = () =>
      (
        db.prepare("SELECT payload FROM outbox WHERE origin = 'owner_notice'").all() as Array<{
          payload: string;
        }>
      )
        .map((r) => {
          const p = JSON.parse(r.payload) as { text?: string; message?: { text?: string } };
          return p.text ?? p.message?.text ?? "";
        })
        .filter((t) => t === unversionedPackLine("acme"));
    return { fushid, told };
  }

  it("is told at the first start only, across a restart; a pack that then says its version clears it", async () => {
    const root = mkdtempSync(join(tmpdir(), "fushi-ps-"));
    const first = start(root, META);
    assert.equal(first.told().length, 1);
    assert.match(
      unversionedPackLine("acme"),
      /^Pack acme: its pack\.yaml has no `schemaVersion`.*`schemaVersion: 1`/,
    );
    await first.fushid.shutdown();

    const second = start(root, META);
    assert.equal(second.told().length, 1, "the registry's outbox still holds the first one only");
    await second.fushid.shutdown();

    // Declared, the slot is cleared: taking the field out again is a new problem, told again.
    const third = start(root, `schemaVersion: 1\n${META}`);
    assert.equal(third.told().length, 1);
    await third.fushid.shutdown();
    const fourth = start(root, META);
    assert.equal(fourth.told().length, 2);
    await fourth.fushid.shutdown();
  });
});
