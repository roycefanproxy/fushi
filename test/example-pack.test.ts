// The example pack (genericity plan §5.2 item 6, PR 16; docs/guides/pack-authoring.md): packs/example loads
// as a pack the owner copied to ~/.fushi/packs/example, with nothing refused or noted, and its one tool
// builds the argv the guide describes.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildCall } from "../src/core/manifests/build.ts";
import { loadPacks, packNotice } from "../src/core/packs/index.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { BUNDLED, IDENTIFIERS } from "./support/packs.ts";

const load = () =>
  loadPacks({
    names: ["git", "knowledge", "example"],
    bundledDir: BUNDLED,
    // Where the owner puts it, ~/.fushi/packs: here the repo's own packs/ folder, which holds it.
    homeDir: BUNDLED,
    reservedTools: new Set(Object.values(FUSHI_TOOLS).flat()),
    handles: new Set(),
    secrets: [],
    identifiers: IDENTIFIERS,
    now: () => new Date("2026-12-01T00:00:00Z"),
  });

describe("packs/example", () => {
  it("loads whole, after the bundled packs, with nothing refused or noted", () => {
    const l = load();
    assert.deepEqual(l.refused, []);
    assert.deepEqual(l.refusedDocs, []);
    assert.deepEqual(l.docNotes, []);
    assert.deepEqual(l.indexNotes, []);
    assert.deepEqual(
      l.packs.map((p) => [p.name, p.bundled]),
      [
        ["git", true],
        ["knowledge", true],
        ["example", false],
      ],
    );
    const ex = l.packs[2];
    assert.equal(ex?.version, "0.1.0");
    assert.deepEqual(
      ex?.tools.map((t) => t.name),
      ["example_clock"],
    );
    assert.deepEqual(
      ex?.skills.map((s) => s.name),
      ["clock"],
    );
    assert.equal(ex?.docs, 1);
    assert.equal(ex?.groupSafeDocs, 1);
    assert.equal(ex?.alertSources, 0);
    assert.deepEqual(ex?.executables, []);
    // The start notice names the packs and nothing else: no refusal, no doc or index note.
    assert.equal(
      packNotice(l),
      "Packs loaded: git 0.1.1, knowledge 0.1.0, example 0.1.0 (5 tools, 2 skills, 1 doc).",
    );
  });

  it("its tool runs date, with -u only for zone utc, and no network", async () => {
    const tool = load().tools.find((t) => t.name === "example_clock");
    assert.ok(tool);
    assert.deepEqual(tool.hosts, []);
    assert.equal(tool.dataClass, "aggregate");
    const ctx = { repos: { repos: [] }, now: new Date() };
    const local = buildCall(tool, {}, ctx);
    const utc = buildCall(tool, { zone: "utc" }, ctx);
    assert.ok(local.ok && utc.ok);
    assert.deepEqual(local.argv, ["date", "+%Y-%m-%dT%H:%M:%S%z"]);
    assert.deepEqual(utc.argv, ["date", "-u", "+%Y-%m-%dT%H:%M:%S%z"]);
    assert.equal(buildCall(tool, { zone: "mars" }, ctx).ok, false);
    // The argv prints what the tool's description promises.
    const ran = await spawnProcess(utc.argv, {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 5000,
      capture: { bytes: 256 },
    });
    assert.equal(ran.exitCode, 0);
    assert.match(ran.stdout.text, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+0000\n$/);
  });

  it("is the folder the guide names", () => {
    assert.equal(join(BUNDLED, "example"), join(import.meta.dirname, "..", "packs", "example"));
  });
});
