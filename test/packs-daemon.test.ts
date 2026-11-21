// T14 wired into fushid (walkthrough knowledge.md journey a.4–5): compose loads the persona config's packs,
// links their skills into the persona, reports them in `daemon.status`, tells the owner what loaded, and
// refuses a bad pack without stopping. Nothing starts: compose only builds.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig, resolvePaths } from "../src/core/config/load.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { compose } from "../src/daemon/compose.ts";
import { BUILT_IN } from "../src/daemon/modules.ts";
import { daemonNotices } from "../src/daemon/notices.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";
import { acmeFiles, writePack } from "./support/packs.ts";

const ACL = [
  "owner: { id: 'lark:owner', tenantId: 'lark:t1' }",
  "chats:",
  "  - { id: 'lark:oc_sec', kind: oncall, answer: everyone, mode: active, handle: sec-gateway-incident }",
].join("\n");

function build(
  packs: string,
  edit: (f: Record<string, string>) => void = () => {},
  o: { config?: string; log?: (line: string) => void } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "fushi-pd-"));
  const paths = resolvePaths(root, "fushi");
  mkdirSync(paths.personaDir, { recursive: true });
  writeFileSync(paths.aclFile, ACL);
  writeFileSync(paths.personaConfigFile, `packs: ${packs}\n${o.config ?? ""}`);
  const files = acmeFiles();
  edit(files);
  writePack(join(root, "packs"), "acme", files);
  const db = openRegistry(paths.registryFile);
  const fushid = compose({
    modules: BUILT_IN,
    paths,
    config: loadConfig(paths, { adapters: LARK_ADAPTERS }),
    db,
    notices: daemonNotices(),
    startedAt: new Date(),
    log: o.log ?? (() => {}),
  });
  const notices = () =>
    (
      db.prepare("SELECT payload FROM outbox WHERE origin = 'owner_notice'").all() as Array<{
        payload: string;
      }>
    ).map((r) => {
      const p = JSON.parse(r.payload) as { text?: string; message?: { text?: string } };
      return p.text ?? p.message?.text ?? "";
    });
  return { paths, db, fushid, notices };
}

describe("fushid loads its packs at start", () => {
  it("status reports them, skills are linked, the owner is told, the audit has the hash", async () => {
    const b = build("[git, knowledge, acme]");
    await new Promise((r) => setTimeout(r, 50));
    const st = b.fushid.console.status();
    assert.deepEqual(
      st.packs?.map((p) => [p.name, p.tools, p.skills, p.docs, p.alertSources]),
      [
        ["git", 4, 0, 0, 0],
        ["knowledge", 0, 1, 0, 0],
        ["acme", 1, 1, 6, 2],
      ],
    );
    assert.deepEqual(st.packsRefused, []);
    const skills = join(b.paths.personaClaudeDir, "skills");
    assert.ok(lstatSync(join(skills, "knowledge")).isSymbolicLink());
    assert.ok(lstatSync(join(skills, "metrics")).isSymbolicLink());
    const notice = b.notices().find((t) => t.startsWith("Packs loaded:"));
    assert.match(
      notice ?? "",
      /^Packs loaded: git 0\.1\.1, knowledge 0\.1\.0, acme 2\.3\.0 \(5 tools, 2 skills, 6 docs, 2 alert sources\)\./,
    );
    assert.match(notice ?? "", /acme\/runbooks\/old-pager \(no `updated` in its header\)/);
    const rows = b.db.prepare("SELECT refs FROM audit WHERE kind = 'packs.loaded'").all() as Array<{
      refs: string;
    }>;
    assert.equal(rows.length, 3);
    assert.match(rows[2]?.refs ?? "", /"hash":"[0-9a-f]{64}"/);
    await b.fushid.shutdown();
  });

  it("a bad pack is refused as a whole and fushid builds without it", async () => {
    const b = build("[git, knowledge, acme]", (f) => {
      f["pack.yaml"] = "name: acme\nversion: nope\ndescription: x\n";
    });
    await new Promise((r) => setTimeout(r, 50));
    const st = b.fushid.console.status();
    assert.deepEqual(
      st.packs?.map((p) => p.name),
      ["git", "knowledge"],
    );
    assert.equal(st.packsRefused?.[0]?.name, "acme");
    assert.ok(b.notices().some((t) => /^Pack acme not loaded: pack\.yaml: .*FUSHI runs without it/m.test(t)));
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'packs.refused'").get()?.n, 1);
    await b.fushid.shutdown();
  });

  it("the default packs alone, nothing wrong: no notice", async () => {
    const b = build("[git, knowledge]");
    assert.deepEqual(
      b.fushid.console.status().packs?.map((p) => p.name),
      ["git", "knowledge"],
    );
    assert.ok(!b.notices().some((t) => t.startsWith("Packs loaded:")));
    await b.fushid.shutdown();
  });

  it("11: packs reload live: a broken pack is refused, fixed it loads again, the list is read again; no restart", async () => {
    const b = build("[git, knowledge, acme]");
    await new Promise((r) => setTimeout(r, 50));
    const dir = join(b.paths.home, "packs", "acme");
    const good = readFileSync(join(dir, "pack.yaml"), "utf8");
    writeFileSync(join(dir, "pack.yaml"), "name: acme\nversion: nope\ndescription: x\n");
    b.fushid.watchPacks();
    assert.deepEqual(
      b.fushid.console.status().packs?.map((p) => p.name),
      ["git", "knowledge"],
    );
    await new Promise((r) => setTimeout(r, 50));
    const refused = b.notices().find((t) => t.startsWith("Packs reloaded."));
    assert.match(refused ?? "", /Pack acme not loaded: .*it loads by itself\./);
    assert.doesNotMatch(b.notices().join("\n"), /restart/);
    writeFileSync(join(dir, "pack.yaml"), good);
    b.fushid.watchPacks();
    assert.deepEqual(
      b.fushid.console.status().packs?.map((p) => p.name),
      ["git", "knowledge", "acme"],
    );
    writeFileSync(b.paths.personaConfigFile, "packs: [git, knowledge]\n");
    b.fushid.watchPacks();
    assert.deepEqual(
      b.fushid.console.status().packs?.map((p) => p.name),
      ["git", "knowledge"],
    );
    assert.ok(
      !lstatOrUndefined(join(b.paths.personaClaudeDir, "skills", "metrics")),
      "its skill link is gone",
    );
    await b.fushid.shutdown();
  });
});

describe("old names load as the new ones, said once", () => {
  it("config.yaml's sessions.companyHosts and a pack's war_rooms: one log line each, again none after a reload", async () => {
    const lines: string[] = [];
    const b = build(
      "[git, knowledge, acme]",
      (f) => {
        f["policy.yaml"] = (f["policy.yaml"] ?? "").replace("incident_rooms:", "war_rooms:");
      },
      { config: "sessions:\n  companyHosts: [corp.example]\n", log: (l) => lines.push(l) },
    );
    await new Promise((r) => setTimeout(r, 50));
    const st = b.fushid.console.status();
    assert.deepEqual(st.packsRefused, []);
    assert.deepEqual(st.configRenamed, [{ old: "sessions.companyHosts", now: "sessions.internalHosts" }]);
    const said = () => ({
      config: lines.filter((l) =>
        l.includes("sessions.companyHosts is the old name of sessions.internalHosts"),
      ),
      pack: lines.filter((l) => l.includes("pack acme: policy.yaml uses `war_rooms`")),
    });
    assert.equal(said().config.length, 1);
    assert.equal(said().pack.length, 1);
    assert.match(said().pack[0] ?? "", /the old name of `incident_rooms`, read as it: rename it/);
    // A reload (the pack changed, still on the old key) says nothing new.
    const dir = join(b.paths.home, "packs", "acme");
    const meta = readFileSync(join(dir, "pack.yaml"), "utf8");
    writeFileSync(join(dir, "pack.yaml"), meta.replace("version: 2.3.0", "version: 2.3.1"));
    b.fushid.watchPacks();
    assert.equal(b.fushid.console.status().packs?.find((p) => p.name === "acme")?.version, "2.3.1");
    assert.equal(said().pack.length, 1);
    await b.fushid.shutdown();
  });

  it("the new names: no line, no configRenamed", async () => {
    const lines: string[] = [];
    const b = build("[git, knowledge, acme]", () => {}, {
      config: "sessions:\n  internalHosts: [corp.example]\n",
      log: (l) => lines.push(l),
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(b.fushid.console.status().configRenamed, undefined);
    assert.deepEqual(
      lines.filter((l) => /old name/.test(l)),
      [],
    );
    await b.fushid.shutdown();
  });
});

describe("sessions.taint against the loaded packs (safeguards §4)", () => {
  const taintConfig = (lines: string[]) =>
    ["sessions:", "  taint:", "    tools:", ...lines.map((l) => `      ${l}`)].join("\n");
  const tick = () => new Promise((r) => setTimeout(r, 50));
  const taintDms = (b: ReturnType<typeof build>) =>
    b.notices().filter((t) => t.startsWith("config.yaml `sessions.taint`: some overrides don't apply"));
  const toolsFile = (b: ReturnType<typeof build>) =>
    join(b.paths.home, "packs", "acme", "skills", "metrics", "tools.yaml");

  it("status and one DM at start; a reload with the same problems says nothing; a renamed tool says once", async () => {
    const b = build("[git, knowledge, acme]", () => {}, {
      config: taintConfig(["acme/acme_stats: mark", "acme/old_stats: mark", "nope/x: mark"]),
    });
    await tick();
    const st = b.fushid.console.status();
    assert.deepEqual(
      st.taint?.active.map((a) => [a.key, a.mode, a.dataClass]),
      [["acme/acme_stats", "mark", "aggregate"]],
    );
    assert.match(st.taint?.active[0]?.hash ?? "", /^[0-9a-f]{16}$/);
    assert.deepEqual(
      st.taint?.problems.map((p) => [p.key, p.kind]),
      [
        ["acme/old_stats", "tool_missing"],
        ["nope/x", "pack_not_loaded"],
      ],
    );
    assert.equal(taintDms(b).length, 1);
    assert.match(
      taintDms(b)[0] ?? "",
      /- acme\/old_stats: pack acme has no tool old_stats \(renamed or removed\?\)/,
    );
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'taint.config'").get()?.n, 1);
    // A reload that leaves the same problems: no second DM.
    const dir = join(b.paths.home, "packs", "acme");
    const meta = readFileSync(join(dir, "pack.yaml"), "utf8");
    writeFileSync(join(dir, "pack.yaml"), meta.replace("version: 2.3.0", "version: 2.3.1"));
    b.fushid.watchPacks();
    await tick();
    assert.equal(taintDms(b).length, 1);
    // The tool renamed: the `mark` no longer applies to it, and the owner hears once.
    writeFileSync(
      toolsFile(b),
      readFileSync(toolsFile(b), "utf8").replace("name: acme_stats", "name: acme_rate"),
    );
    b.fushid.watchPacks();
    await tick();
    assert.deepEqual(b.fushid.console.status().taint?.active, []);
    assert.equal(taintDms(b).length, 2);
    assert.match(taintDms(b)[1] ?? "", /- acme\/acme_stats: pack acme has no tool acme_stats/);
    b.fushid.watchPacks();
    await tick();
    assert.equal(taintDms(b).length, 2, "said once");
    await b.fushid.shutdown();
  });

  it("a `clean` pin is in force at its hash; the manifest edited, it isn't, and the DM names the new hash", async () => {
    const first = build("[git, knowledge, acme]", () => {}, {
      config: taintConfig(["acme/acme_stats: mark"]),
    });
    await tick();
    const hash = first.fushid.console.status().taint?.active[0]?.hash as string;
    await first.fushid.shutdown();
    const b = build("[git, knowledge, acme]", () => {}, {
      config: taintConfig([`acme/acme_stats: { mode: clean, hash: "${hash}" }`]),
    });
    await tick();
    assert.deepEqual(b.fushid.console.status().taint, {
      active: [{ key: "acme/acme_stats", mode: "clean", dataClass: "aggregate", hash }],
      problems: [],
    });
    assert.deepEqual(taintDms(b), [], "nothing wrong: no DM");
    writeFileSync(
      toolsFile(b),
      readFileSync(toolsFile(b), "utf8").replace(
        "query, '--service={service}'",
        "query, --raw, '--service={service}'",
      ),
    );
    b.fushid.watchPacks();
    await tick();
    const problem = b.fushid.console.status().taint?.problems[0];
    assert.equal(problem?.kind, "hash_mismatch");
    assert.match(problem?.hash ?? "", /^[0-9a-f]{16}$/);
    assert.notEqual(problem?.hash, hash);
    assert.equal(taintDms(b).length, 1);
    assert.ok(taintDms(b)[0]?.includes(`hash: "${problem?.hash}"`), String(taintDms(b)[0]));
    await b.fushid.shutdown();
  });

  it("none configured, or an empty map: no `taint` in status, no DM", async () => {
    for (const config of ["", "sessions:\n  taint: {}\n", "sessions:\n  taint:\n    tools: {}\n"]) {
      const b = build("[git, knowledge, acme]", () => {}, { config });
      await tick();
      assert.equal(b.fushid.console.status().taint, undefined, config);
      assert.deepEqual(taintDms(b), []);
      await b.fushid.shutdown();
    }
  });

  it("the DM is per problem: one resolving doesn't repeat the others; one coming back is told again", async () => {
    const b = build("[git, knowledge, acme]", () => {}, {
      config: taintConfig(["acme/acme_stats: mark", "acme/acme_rate: mark", "nope/x: mark"]),
    });
    await tick();
    assert.equal(taintDms(b).length, 1);
    assert.match(taintDms(b)[0] ?? "", /- acme\/acme_rate: .*\n- nope\/x: /);
    const original = readFileSync(toolsFile(b), "utf8");
    // acme_rate appears (acme_stats renamed): its problem resolves, acme_stats' is new, nope/x unchanged.
    writeFileSync(toolsFile(b), original.replace("name: acme_stats", "name: acme_rate"));
    b.fushid.watchPacks();
    await tick();
    assert.equal(taintDms(b).length, 2);
    assert.match(taintDms(b)[1] ?? "", /- acme\/acme_stats: pack acme has no tool acme_stats/);
    assert.doesNotMatch(taintDms(b)[1] ?? "", /nope\/x|acme_rate:/, "only what changed");
    // Back as it was: acme_stats resolves (nothing said), acme_rate's problem returns and is told again.
    writeFileSync(toolsFile(b), original);
    b.fushid.watchPacks();
    await tick();
    assert.equal(taintDms(b).length, 3);
    assert.match(taintDms(b)[2] ?? "", /- acme\/acme_rate: /);
    assert.doesNotMatch(taintDms(b)[2] ?? "", /nope\/x|acme_stats:/);
    await b.fushid.shutdown();
  });
});

function lstatOrUndefined(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}
