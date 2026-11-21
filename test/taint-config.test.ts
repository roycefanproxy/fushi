// The owner's taint per pack tool (safeguards §4, owner decision 2026-11-21): the `sessions.taint` schema,
// each override resolved for a session (`toolTaint`), how the mark reads it (`outsideSource`,
// `privateSource`, `trustedByConfig`), the report against a pack load (`daemon.status`, `fushi doctor`, the
// owner's DM), and eval replays without it.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { DaemonStatus } from "../protocol/v1.ts";
import { stateCheck } from "../src/cli/doctor.ts";
import { PersonaConfig, TAINT_KEY } from "../src/core/config/schema.ts";
import { manifestHash } from "../src/core/manifests/hash.ts";
import { PACK_NAME, TOOL_NAME, ToolSpec } from "../src/core/manifests/schema.ts";
import {
  ranRule,
  ranTool,
  type TaintTools,
  taintNotice,
  taintReport,
  toolTaint,
} from "../src/core/packs/taint.ts";
import {
  type ManifestToolRule,
  outsideSource,
  privateSource,
  trustedByConfig,
} from "../src/core/risk/outside.ts";
import { PROFILE_IDS } from "../src/core/sessions/profile-registry.ts";
import { replayPersona } from "../src/daemon/evals.ts";
import { daemonStatus } from "../src/daemon/status.ts";
import { migratedRegistry } from "./support/registry.ts";

const registry = () =>
  migratedRegistry(join(mkdtempSync(join(tmpdir(), "fushi-taintcfg-")), "r", "fushi.sqlite"));

const spec = (over: Record<string, unknown> = {}): ToolSpec =>
  ToolSpec.parse({
    name: "user_records",
    description: "A user's records.",
    args: { id: { type: "string", maxLen: 20 } },
    command: ["echo", "{id}"],
    timeoutMs: 1000,
    cap: { bytes: 1000, lines: 10 },
    dataClass: "user-level",
    profiles: ["owner", "group"],
    ...over,
  });

const passthrough = (): ToolSpec =>
  ToolSpec.parse({
    name: "acme_cli",
    description: "The credentialed CLI.",
    command: ["/opt/acmecli/bin/acme"],
    timeoutMs: 10_000,
    cap: { bytes: 4096, lines: 50 },
    dataClass: "user-level",
    profiles: ["owner"],
    passthrough: { allow: [["logs", "search"]] },
  });

const taintOf = (tools: unknown) =>
  PersonaConfig.safeParse({ sessions: { taint: { tools } } }) as
    | { success: true; data: PersonaConfig }
    | { success: false; error: { issues: Array<{ path: PropertyKey[] }> } };

describe("sessions.taint: the schema", () => {
  it("absent by default, so a config without it is as before", () => {
    assert.equal(PersonaConfig.parse({}).sessions.taint, undefined);
  });

  it("takes `<pack>/<tool>: mark` and `{ mode: clean, hash }`", () => {
    const r = taintOf({
      "acme/acme_stats": "mark",
      "acme-2/user_records": { mode: "clean", hash: "0123456789abcdef" },
    });
    assert.ok(r.success);
    assert.deepEqual(r.data.sessions.taint?.tools, {
      "acme/acme_stats": "mark",
      "acme-2/user_records": { mode: "clean", hash: "0123456789abcdef" },
    });
  });

  const refused: Array<[string, unknown]> = [
    ["a bare tool name", { acme_stats: "mark" }],
    ["a tool name with a dash", { "acme/acme-stats": "mark" }],
    ["two slashes", { "acme/x/y": "mark" }],
    ["a bad mode", { "acme/acme_stats": "trust" }],
    ["`clean` as a string, with no hash", { "acme/acme_stats": "clean" }],
    ["a `clean` without a hash", { "acme/acme_stats": { mode: "clean" } }],
    ["a hash that isn't 16 hex digits", { "acme/acme_stats": { mode: "clean", hash: "abc" } }],
    ["`mark` as an object", { "acme/acme_stats": { mode: "mark" } }],
    ["an unknown field", { "acme/acme_stats": { mode: "clean", hash: "0123456789abcdef", why: "x" } }],
  ];
  for (const [what, tools] of refused)
    it(`refuses ${what}`, () => {
      const r = taintOf(tools);
      assert.equal(r.success, false);
      if (!r.success) assert.deepEqual(r.error.issues[0]?.path.slice(0, 3), ["sessions", "taint", "tools"]);
    });

  it("refuses an unknown key beside `tools`, and more than 100 tools", () => {
    assert.equal(PersonaConfig.safeParse({ sessions: { taint: { tools: {}, groups: {} } } }).success, false);
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`acme/t${i}`, "mark"]));
    assert.equal(taintOf(many).success, false);
  });

  it("the key pattern is the pack and tool name patterns, joined by a slash", () => {
    assert.equal(TAINT_KEY.source, `${PACK_NAME.source.slice(0, -1)}\\/${TOOL_NAME.source.slice(1)}`);
  });
});

describe("sessions.taint: one tool's override in one session (toolTaint)", () => {
  const s = spec();
  const hash = manifestHash(s);

  it("`mark` applies in every profile, whatever the hash", () => {
    for (const profile of PROFILE_IDS)
      assert.deepEqual(toolTaint({ "acme/user_records": "mark" }, "acme", s, profile), {
        mode: "mark",
        pack: "acme",
        hash,
      });
  });

  it("`clean` applies in an owner session only, at its pinned hash", () => {
    const tools: TaintTools = { "acme/user_records": { mode: "clean", hash } };
    assert.deepEqual(toolTaint(tools, "acme", s, "owner"), { mode: "clean", pack: "acme", hash });
    assert.equal(toolTaint(tools, "acme", s, "group"), undefined);
    assert.equal(toolTaint(tools, "acme", s, "coding"), undefined);
  });

  it("a hash mismatch is ignored: a changed manifest marks by its class again", () => {
    const tools: TaintTools = { "acme/user_records": { mode: "clean", hash } };
    const edited = spec({ command: ["echo", "--all", "{id}"] });
    assert.notEqual(manifestHash(edited), hash);
    assert.equal(toolTaint(tools, "acme", edited, "owner"), undefined);
  });

  it("`clean` never applies to a passthrough tool", () => {
    const p = passthrough();
    assert.equal(
      toolTaint({ "acme/acme_cli": { mode: "clean", hash: manifestHash(p) } }, "acme", p, "owner"),
      undefined,
    );
    assert.equal(toolTaint({ "acme/acme_cli": "mark" }, "acme", p, "owner")?.mode, "mark");
  });

  it("a tool as it ran (`ranTool`, `ranRule`): the same rules, from its captured name, pack and hash", () => {
    const ran = ranTool(s, "acme");
    assert.deepEqual(ran, { tool: "user_records", dataClass: "user-level", pack: "acme", hash });
    const clean: TaintTools = { "acme/user_records": { mode: "clean", hash } };
    assert.deepEqual(ranRule(ran, clean, "owner"), {
      dataClass: "user-level",
      pack: "acme",
      taint: { mode: "clean", pack: "acme", hash },
    });
    assert.equal(ranRule(ran, clean, "group").taint, undefined);
    assert.equal(ranRule({ ...ran, hash: "0123456789abcdef" }, clean, "owner").taint, undefined);
    assert.equal(ranRule({ ...ran, passthrough: true }, clean, "owner").taint, undefined);
    assert.equal(ranRule({ ...ran, pack: "other" }, clean, "owner").taint, undefined);
    assert.equal(ranRule(ran, { "acme/user_records": "mark" }, "coding").taint?.mode, "mark");
    const p = ranTool(passthrough(), undefined);
    assert.equal(p.passthrough, true);
    assert.equal(p.pack, undefined);
  });

  it("keyed by pack: the same tool name in another pack, or an unknown pack, takes nothing", () => {
    assert.equal(toolTaint({ "acme/user_records": "mark" }, "other", s, "owner"), undefined);
    assert.equal(toolTaint({ "acme/user_records": "mark" }, undefined, s, "owner"), undefined);
    assert.equal(toolTaint(undefined, "acme", s, "owner"), undefined);
  });
});

describe("sessions.taint: how the mark reads an override (outside.ts)", () => {
  const t = (mode: "mark" | "clean") => ({ mode, pack: "acme", hash: "0123456789abcdef" });
  const rules = (rule: ManifestToolRule) => ({ manifestTools: new Map([["mcp__fushi__x", rule]]) });
  const src = { kind: "tool" as const, tool: "mcp__fushi__x" };

  it("`mark` marks a tool its class keeps clean, and names the override", () => {
    for (const dataClass of ["aggregate", "code", "docs"] as const) {
      assert.deepEqual(outsideSource(src, rules({ dataClass })), { outside: false });
      assert.deepEqual(outsideSource(src, rules({ dataClass, taint: t("mark") })), {
        outside: true,
        source: `${dataClass} data from mcp__fushi__x (sessions.taint: mark)`,
      });
    }
  });

  it("`clean` keeps a user-level read clean, and it is still a private read (research questions get the card)", () => {
    const r = rules({ dataClass: "user-level", taint: t("clean") });
    assert.deepEqual(outsideSource(src, r), { outside: false });
    assert.equal(privateSource(src, r), "user-level data (x)");
    assert.deepEqual(trustedByConfig(src, r), {
      ...t("clean"),
      tool: "x",
      dataClass: "user-level",
    });
    // Without the override: marked, and not a private read (it marks anyway).
    assert.equal(outsideSource(src, rules({ dataClass: "user-level" })).outside, true);
    assert.equal(privateSource(src, rules({ dataClass: "user-level" })), undefined);
  });

  it("a `clean` that reaches a passthrough tool anyway marks (defence in depth), and isn't audited as trusted", () => {
    const r = rules({ dataClass: "aggregate", passthrough: true, taint: t("clean") });
    assert.equal(outsideSource(src, r).outside, true);
    assert.equal(trustedByConfig(src, r), undefined);
    // Nor counted as a clean private read: it marks, as a user-level passthrough tool always does.
    const ul = rules({ dataClass: "user-level", passthrough: true, taint: t("clean") });
    assert.equal(outsideSource(src, ul).outside, true);
    assert.equal(privateSource(src, ul), undefined);
  });

  it("a `clean` on a class that is clean anyway changed nothing: no audit row", () => {
    assert.equal(trustedByConfig(src, rules({ dataClass: "aggregate", taint: t("clean") })), undefined);
  });

  it("only manifest tools: Bash, the web, fushid's tools and messages are judged as before", () => {
    const r = {
      manifestTools: new Map([["mcp__fushi__x", { dataClass: "code" as const, taint: t("clean") }]]),
    };
    assert.equal(
      outsideSource({ kind: "tool", tool: "Bash", input: { command: "python3 x.py" } }, r).outside,
      true,
    );
    assert.equal(outsideSource({ kind: "tool", tool: "WebFetch" }, r).outside, true);
    assert.equal(outsideSource({ kind: "message", senderIsOwner: false }, r).outside, true);
    assert.equal(outsideSource({ kind: "carried", source: "a marked fact" }, r).outside, true);
  });
});

describe("sessions.taint: the report against a pack load", () => {
  const stats = spec({ name: "acme_stats", dataClass: "aggregate" });
  const records = spec();
  const cli = passthrough();
  const load = {
    packs: [
      { name: "git", tools: [] },
      { name: "acme", tools: [stats, records, cli] },
    ],
    refused: [{ name: "broken", reason: "pack.yaml: version: semantic version" }],
  };

  it("active overrides with their hash; each problem with what to do, and the tool's hash when it has one", () => {
    const r = taintReport(
      {
        "acme/acme_stats": "mark",
        "acme/user_records": { mode: "clean", hash: manifestHash(records) },
        "acme/old_records": "mark",
        "acme/acme_cli": { mode: "clean", hash: manifestHash(cli) },
        "broken/x": "mark",
        "absent/y": { mode: "clean", hash: "0123456789abcdef" },
        "git/acme_stats": "mark",
      },
      load,
    );
    assert.deepEqual(r.active, [
      { key: "acme/acme_stats", mode: "mark", dataClass: "aggregate", hash: manifestHash(stats) },
      { key: "acme/user_records", mode: "clean", dataClass: "user-level", hash: manifestHash(records) },
    ]);
    assert.deepEqual(
      r.problems.map((p) => [p.key, p.kind, p.hash]),
      [
        ["absent/y", "pack_not_loaded", undefined],
        ["acme/acme_cli", "clean_passthrough", manifestHash(cli)],
        ["acme/old_records", "tool_missing", undefined],
        ["broken/x", "pack_not_loaded", undefined],
        ["git/acme_stats", "tool_missing", undefined],
      ],
    );
    const by = (k: string) => r.problems.find((p) => p.key === k)?.detail ?? "";
    assert.match(by("broken/x"), /pack broken was refused \(pack\.yaml: version/);
    assert.match(by("absent/y"), /pack absent isn't loaded/);
    assert.match(by("acme/old_records"), /renamed or removed\?\), so this mark override applies to nothing/);
    assert.match(by("git/acme_stats"), /pack acme has one/);
    assert.match(by("acme/acme_cli"), /passthrough tool, which `clean` never applies to/);
  });

  it("a drifted `clean` hash: the new hash, in the problem and the owner's DM line", () => {
    const r = taintReport({ "acme/user_records": { mode: "clean", hash: "0123456789abcdef" } }, load);
    assert.deepEqual(r.active, []);
    const p = r.problems[0];
    assert.equal(p?.kind, "hash_mismatch");
    assert.equal(p?.hash, manifestHash(records));
    const dm = taintNotice(r);
    assert.match(dm, /^config\.yaml `sessions\.taint`: some overrides don't apply \(each fails closed\):\n/);
    assert.ok(dm.includes(`hash: "${manifestHash(records)}"`), dm);
    // A drifted `mark` is no problem: it marks whatever the manifest says.
    assert.equal(taintNotice(taintReport({ "acme/user_records": "mark" }, load)), "");
  });

  it("nothing configured: nothing to report", () => {
    assert.deepEqual(taintReport(undefined, load), { active: [], problems: [] });
    assert.equal(taintNotice({ active: [], problems: [] }), "");
  });

  it("`daemon.status` carries it, and `fushi doctor` prints active ones as ok lines and problems as warnings", () => {
    const report = taintReport(
      {
        "acme/acme_stats": "mark",
        "acme/user_records": { mode: "clean", hash: manifestHash(records) },
        "acme/old_records": "mark",
      },
      load,
    );
    const st = daemonStatus({
      serverVersion: "0",
      persona: "fushi",
      startedAt: new Date(),
      db: registry(),
      snapshot: () => ({ limited: false, adapters: [] }),
      taint: () => report,
    });
    assert.deepEqual(st.taint, report);
    const lines = stateCheck(st as DaemonStatus, new Date()).map((c) => `${c.level} ${c.detail}`);
    assert.ok(
      lines.includes(
        `ok taint override acme/acme_stats: mark (aggregate, every session; hash ${manifestHash(stats)})`,
      ),
      lines.join("\n"),
    );
    assert.ok(
      lines.includes(
        `ok taint override acme/user_records: clean (user-level, owner sessions only; hash ${manifestHash(records)})`,
      ),
    );
    assert.ok(
      lines.some((l) => /^warn taint override acme\/old_records not in force: pack acme has no tool/.test(l)),
    );
    // None configured: no field, no line.
    const none = daemonStatus({
      serverVersion: "0",
      persona: "fushi",
      startedAt: new Date(),
      db: registry(),
      snapshot: () => ({ limited: false, adapters: [] }),
      taint: () => undefined,
    });
    assert.equal(none.taint, undefined);
    assert.ok(!stateCheck(none, new Date()).some((c) => /taint/.test(c.detail)));
  });
});

describe("sessions.taint: eval replays test the baseline policy", () => {
  it("the replay's persona has no overrides, and run.json names the ones it ignored", () => {
    const live = PersonaConfig.parse({
      sessions: {
        trustedFolders: ["~/notes"],
        taint: {
          tools: {
            "acme/user_records": { mode: "clean", hash: "0123456789abcdef" },
            "acme/acme_stats": "mark",
          },
        },
      },
    });
    const r = replayPersona(live);
    assert.equal(r.persona.sessions.taint, undefined);
    assert.deepEqual(r.persona.sessions.trustedFolders, ["~/notes"], "everything else is kept");
    assert.deepEqual(r.taintIgnored, ["acme/acme_stats", "acme/user_records"]);
    const plain = PersonaConfig.parse({});
    assert.equal(replayPersona(plain).persona, plain);
    assert.deepEqual(replayPersona(plain).taintIgnored, []);
  });
});
