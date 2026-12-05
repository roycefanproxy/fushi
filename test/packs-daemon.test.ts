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
import { git, TempRepo } from "./support/gitrepo.ts";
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
  o: { config?: string; log?: (line: string) => void; root?: string; repos?: string } = {},
) {
  // A given `root` is the next start of the same fushid: its registry and files as they were.
  const root = o.root ?? mkdtempSync(join(tmpdir(), "fushi-pd-"));
  const paths = resolvePaths(root, "fushi");
  mkdirSync(paths.personaDir, { recursive: true });
  writeFileSync(paths.aclFile, ACL);
  writeFileSync(paths.personaConfigFile, `packs: ${packs}\n${o.config ?? ""}`);
  if (o.repos !== undefined) writeFileSync(paths.reposFile, o.repos);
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
  return { root, paths, db, fushid, notices };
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
    assert.ok(
      b
        .notices()
        .some((t) => /^Pack acme not loaded: FUSHI runs without it[^\n]*\n```\npack\.yaml: /m.test(t)),
    );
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

describe("the packs' start report is told once per distinct content, across restarts", () => {
  const tick = () => new Promise((r) => setTimeout(r, 50));
  const reports = (b: ReturnType<typeof build>) => b.notices().filter((t) => /^Packs (re)?loaded/.test(t));
  // One fushid start on `root` (a fresh one without it): the report DMs it sent and the lines it logged.
  const start = async (
    root: string | undefined,
    o: {
      packs?: string;
      edit?: (f: Record<string, string>) => void;
      during?: (b: ReturnType<typeof build>) => void;
    } = {},
  ) => {
    const lines: string[] = [];
    const b = build(o.packs ?? "[git, knowledge, acme]", o.edit, {
      log: (l) => lines.push(l),
      ...(root ? { root } : {}),
    });
    await tick();
    o.during?.(b);
    await tick();
    const dms = reports(b);
    await b.fushid.shutdown();
    return { root: b.root, dms, logged: lines.filter((l) => l.startsWith("packs: Packs loaded:")).length };
  };

  it("the same packs over two starts: one DM, logged at each; a version, a count or an added pack: one more each", async () => {
    const first = await start(undefined);
    assert.equal(first.dms.length, 1);
    assert.match(first.dms[0] ?? "", /^Packs loaded: git 0\.1\.1, knowledge 0\.1\.0, acme 2\.3\.0 \(5 tools/);
    assert.equal(first.logged, 1);
    const root = first.root;
    const again = await start(root);
    assert.equal(again.dms.length, 1, "the same content: no second DM");
    assert.equal(again.logged, 1, "still logged at the second start");
    const version = (f: Record<string, string>) => {
      f["pack.yaml"] = "name: acme\nversion: 2.4.0\ndescription: An in-house pack (test fixture).\n";
    };
    const bumped = await start(root, { edit: version });
    assert.equal(bumped.dms.length, 2, "a new version: told");
    assert.match(bumped.dms[1] ?? "", /acme 2\.4\.0 \(5 tools, 2 skills,/);
    assert.equal((await start(root, { edit: version })).dms.length, 2, "and then quiet");
    const skill = (f: Record<string, string>) => {
      version(f);
      f["skills/triage/SKILL.md"] =
        "---\nname: triage\ndescription: Sort incoming alerts.\n---\nRead the alert.\n";
    };
    const counted = await start(root, { edit: skill });
    assert.equal(counted.dms.length, 3, "a count changed: told");
    assert.match(counted.dms[2] ?? "", /\(5 tools, 3 skills,/);
    writePack(join(root, "packs"), "beta", {
      "pack.yaml": "name: beta\nversion: 1.0.0\ndescription: Another pack (test fixture).\n",
    });
    const added = await start(root, { packs: "[git, knowledge, acme, beta]", edit: skill });
    assert.equal(added.dms.length, 4, "a pack added: told");
    assert.match(added.dms[3] ?? "", /acme 2\.4\.0, beta 1\.0\.0 \(/);
    assert.equal((await start(root, { packs: "[git, knowledge, acme, beta]", edit: skill })).dms.length, 4);
  });

  it("a refused pack is told when it is new: at a start, with another reason, and back after it loaded", async () => {
    const broken = (name: string, version: string) => (f: Record<string, string>) => {
      f["pack.yaml"] = `name: ${name}\nversion: ${version}\ndescription: x\n`;
    };
    const badVersion = broken("acme", "nope");
    const misnamed = broken("acme2", "2.3.0");
    const refusals = (r: { dms: string[] }) => r.dms.filter((t) => /^Pack acme not loaded: /m.test(t));
    const first = await start(undefined);
    const root = first.root;
    const refused = await start(root, { edit: badVersion });
    assert.equal(refused.dms.length, 2, "newly refused: told, though git and knowledge are as before");
    assert.match(
      refused.dms[1] ?? "",
      /^Pack acme not loaded: FUSHI runs without it[^\n]*\n```\npack\.yaml: /m,
    );
    assert.equal(refusals(await start(root, { edit: badVersion })).length, 1, "the same refusal: told once");
    const other = refusals(await start(root, { edit: misnamed }));
    assert.equal(other.length, 2, "another reason: told");
    assert.match(
      other[1] ?? "",
      /^Pack acme not loaded: [^\n]*\n```\npack\.yaml names it "acme2", not "acme"$/m,
    );
    assert.equal((await start(root)).dms.length, 4, "loaded again: told");
    assert.equal(
      refusals(await start(root, { edit: misnamed })).length,
      3,
      "refused again after it loaded: told",
    );
    const missing = await start(root, { packs: "[git, knowledge, acme, gone]" });
    assert.equal(missing.dms.length, 6);
    assert.match(
      missing.dms[5] ?? "",
      /^Pack gone not loaded: [^\n]*\n```\n.*\/gone doesn't exist$/m,
      "a pack that isn't there: told",
    );
  });

  it("a reload with identical content says nothing, after a restart too; a changed one says it once", async () => {
    const touch = (b: ReturnType<typeof build>, body: string) => {
      writeFileSync(
        join(b.paths.home, "packs", "acme", "skills", "metrics", "SKILL.md"),
        `---\nname: metrics\ndescription: Query service metrics.\n---\n${body}\n`,
      );
      b.fushid.watchPacks();
    };
    const live = (b: ReturnType<typeof build>) =>
      b.db
        .prepare(
          "SELECT count(*) AS n FROM audit WHERE kind = 'packs.loaded' AND refs LIKE '%\"live\":true%'",
        )
        .get()?.n;
    let reloads = 0;
    const first = await start(undefined, {
      during: (b) => {
        touch(b, "Use metrics-cli, the newer flags.");
        reloads = Number(live(b));
      },
    });
    assert.equal(reloads, 1, "the pack did reload");
    assert.equal(first.dms.length, 1, "the same report: no `Packs reloaded.`");
    const second = await start(first.root, {
      during: (b) => {
        touch(b, "Use metrics-cli.");
        touch(b, "Use metrics-cli, once more.");
      },
    });
    assert.equal(second.dms.length, 1, "a restart and two reloads, all the same: one DM in all");
    const changed = await start(first.root, {
      during: (b) => {
        writePack(join(b.paths.home, "packs"), "acme", {
          "skills/triage/SKILL.md": "---\nname: triage\ndescription: Sort incoming alerts.\n---\nRead it.\n",
        });
        b.fushid.watchPacks();
        touch(b, "Use metrics-cli, and again.");
      },
    });
    assert.equal(changed.dms.length, 2, "a reload that changes the counts: told once");
    assert.match(changed.dms[1] ?? "", /^Packs reloaded\.\nPacks loaded: .*\(5 tools, 3 skills,/);
  });
});

describe("standing problems are told once per content, across restarts", () => {
  const tick = () => new Promise((r) => setTimeout(r, 50));
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 100 && !ok(); i++) await tick();
  };

  it("an alias mapping's warning: one DM over two starts; a changed one, and one back after a clean read, again", async () => {
    const repo = await TempRepo.create("fushi-pd-aliases-");
    const mapping = (v: string) =>
      ["areas:", "  - id: region-a", "    zones: [zone-a1]", `  - id: ${v}`, "    zones: [zone-z1]", ""].join(
        "\n",
      );
    const commit = async (v: string | undefined) => {
      const c = await repo.commit({
        "mapping/zones.yaml": v === undefined ? mapping("region-b") : mapping(v),
      });
      await git(["update-ref", "refs/remotes/origin/main", c], repo.dir);
    };
    const repos = [
      "repos:",
      `  - { id: acme_app, gitDir: '${repo.gitDir}', defaultBranch: main, worktreeDir: '${join(repo.dir, ".wt")}', allow: read }`,
      "",
    ].join("\n");
    const aliased = (f: Record<string, string>) => {
      f["skills/metrics/tools.yaml"] = [
        (f["skills/metrics/tools.yaml"] ?? "").trimEnd(),
        "  - name: acme_region",
        "    description: A region's status.",
        "    args:",
        "      region:",
        "        type: enum",
        "        values: [region-a, region-b]",
        "        aliases:",
        "          from: { repo: acme_app, path: mapping/zones.yaml }",
        "          each: 'areas[]'",
        "          value: id",
        "          names: ['zones[]']",
        "    command: [/bin/echo, '{region}']",
        "    timeoutMs: 5000",
        "    cap: { bytes: 4096, lines: 50 }",
        "    dataClass: aggregate",
        "    profiles: [owner]",
        "",
      ].join("\n");
    };
    let root: string | undefined;
    const warnings: string[] = [];
    // One fushid start on the same root (and registry): the start's knowledge tick reads the mapping, done
    // once it logs the warning (or, for a clean read, clears the record).
    const start = async (clean = false) => {
      const lines: string[] = [];
      const b = build("[git, knowledge, acme]", aliased, {
        repos,
        log: (l) => lines.push(l),
        ...(root ? { root } : {}),
      });
      root = b.root;
      const cleared = () =>
        b.db
          .prepare(
            "SELECT count(*) AS n FROM audit WHERE kind = 'notice.once' AND decision = 'cleared' AND reason LIKE 'alias-warning:%'",
          )
          .get()?.n as number;
      const before = cleared();
      await until(() =>
        clean ? cleared() > before : lines.some((l) => l.startsWith("aliases: acme_region's")),
      );
      assert.ok(clean ? cleared() > before : true, "the start read the mapping");
      await tick();
      warnings.splice(
        0,
        warnings.length,
        ...b.notices().filter((t) => t.startsWith("acme_region's `region` aliases")),
      );
      await b.fushid.shutdown();
    };
    await commit("region-y");
    await start();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /left out: region-y\.$/);
    await start();
    assert.equal(warnings.length, 1, "the same warning at the second start: no second DM");
    // The mapping's commit moves, the warning's text the same: nothing.
    await repo.commit({ "README.md": "moved\n" });
    await commit("region-y");
    await start();
    assert.equal(warnings.length, 1, "a commit move with the same text: no DM");
    await commit("region-x");
    await start();
    assert.equal(warnings.length, 2, "a changed warning: a new DM");
    assert.match(warnings[1] ?? "", /left out: region-x\.$/);
    await commit(undefined);
    await start(true);
    assert.equal(warnings.length, 2, "reads clean: nothing");
    await commit("region-x");
    await start();
    assert.equal(warnings.length, 3, "resolved, then back: told again");
  });

  it("an alias mapping's skip: a skipped value says nothing, a stale skip is only logged, a skipped value refuses the pack", async () => {
    const repo = await TempRepo.create("fushi-pd-alias-skip-");
    const mapping = [
      "areas:",
      "  - id: region-a",
      "    zones: [zone-a1]",
      "  - id: staging",
      "    zones: [zone-s1]",
      "",
    ];
    await git(
      [
        "update-ref",
        "refs/remotes/origin/main",
        await repo.commit({ "mapping/zones.yaml": mapping.join("\n") }),
      ],
      repo.dir,
    );
    const repos = [
      "repos:",
      `  - { id: acme_app, gitDir: '${repo.gitDir}', defaultBranch: main, worktreeDir: '${join(repo.dir, ".wt")}', allow: read }`,
      "",
    ].join("\n");
    const aliased = (skip: string) => (f: Record<string, string>) => {
      f["skills/metrics/tools.yaml"] = [
        (f["skills/metrics/tools.yaml"] ?? "").trimEnd(),
        "  - name: acme_region",
        "    description: A region's status.",
        "    args:",
        "      region:",
        "        type: enum",
        "        values: [region-a, region-b]",
        "        aliases:",
        "          from: { repo: acme_app, path: mapping/zones.yaml }",
        "          each: 'areas[]'",
        "          value: id",
        "          names: ['zones[]']",
        `          skip: ${skip}`,
        "    command: [/bin/echo, '{region}']",
        "    timeoutMs: 5000",
        "    cap: { bytes: 4096, lines: 50 }",
        "    dataClass: aggregate",
        "    profiles: [owner]",
        "",
      ].join("\n");
    };
    const lines: string[] = [];
    const b = build("[git, knowledge, acme]", aliased("[staging, qa]"), { repos, log: (l) => lines.push(l) });
    await until(() => lines.some((l) => l.startsWith("aliases: acme_region's")));
    await tick();
    assert.deepEqual(
      lines.filter((l) => l.startsWith("aliases: ")),
      [
        `aliases: acme_region's \`region\` aliases from acme_app:mapping/zones.yaml (at ${(await git(["rev-parse", "HEAD"], repo.dir)).trim().slice(0, 12)}), a note: skip lists qa, which the file doesn't have.`,
      ],
    );
    assert.deepEqual(
      b.notices().filter((t) => t.includes("aliases")),
      [],
      "a skipped value and a stale skip: no DM",
    );
    await b.fushid.shutdown();
    // A skip entry that is one of the values: the pack is refused.
    const bad = build("[git, knowledge, acme]", aliased("[region-b]"), { repos });
    await tick();
    assert.equal(bad.fushid.console.status().packsRefused?.[0]?.name, "acme");
    assert.ok(
      bad
        .notices()
        .some((t) =>
          /^Pack acme not loaded: [^\n]*\n```\n.*aliases\.skip: region-b is a value of the argument/m.test(t),
        ),
    );
    await bad.fushid.shutdown();
  });

  it("the taint config's problems: one DM over two starts; resolved, then back, told again", async () => {
    const config = (lines: string[]) =>
      ["sessions:", "  taint:", "    tools:", ...lines.map((l) => `      ${l}`)].join("\n");
    const taintDms = (b: ReturnType<typeof build>) =>
      b.notices().filter((t) => t.startsWith("config.yaml `sessions.taint`: some overrides don't apply"));
    const start = async (root: string | undefined, lines: string[]) => {
      const b = build("[git, knowledge, acme]", () => {}, {
        config: config(lines),
        ...(root ? { root } : {}),
      });
      await tick();
      const n = taintDms(b).length;
      await b.fushid.shutdown();
      return { root: b.root, n };
    };
    const first = await start(undefined, ["acme/acme_stats: mark", "nope/x: mark"]);
    assert.equal(first.n, 1);
    assert.equal((await start(first.root, ["acme/acme_stats: mark", "nope/x: mark"])).n, 1, "no second DM");
    assert.equal((await start(first.root, ["acme/acme_stats: mark"])).n, 1, "resolved: nothing");
    assert.equal((await start(first.root, ["acme/acme_stats: mark", "nope/x: mark"])).n, 2, "back: again");
  });

  it("the network floor's note: one DM over two starts; a changed note again", async () => {
    const floorDms = (b: ReturnType<typeof build>) => b.notices().filter((t) => /isn't classified/.test(t));
    const start = async (root: string | undefined, hosts: string) => {
      const b = build("[git, knowledge]", () => {}, {
        config: `sessions:\n  internalHosts: [${hosts}]\n`,
        ...(root ? { root } : {}),
      });
      await tick();
      const n = floorDms(b).length;
      await b.fushid.shutdown();
      return { root: b.root, n };
    };
    const first = await start(undefined, "corp.example");
    assert.equal(first.n, 1);
    assert.equal((await start(first.root, "corp.example")).n, 1, "the same note: no second DM");
    assert.equal((await start(first.root, "corp2.example")).n, 2, "a changed note: told");
  });
});
