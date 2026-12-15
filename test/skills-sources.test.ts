// Skills and packs against real temp git repos: pinned snapshots written from git objects (2), the lock
// read live (3), each session's explicit skill set and the post-start comparison (4), a repo's skills and
// instructions at the base commit (5), `{source:<id>}` in manifests (6), the update check, its card, Pin,
// Not now and rollback (9), CLI fingerprints (10) and the `/fushi skills` lines (12).
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { OutboundMessage } from "../src/core/adapter/contract.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { PersonaConfig } from "../src/core/config/schema.ts";
import { buildCall } from "../src/core/manifests/build.ts";
import { taintHash } from "../src/core/manifests/hash.ts";
import { parseToolsYaml } from "../src/core/manifests/schema.ts";
import { ToolFingerprints } from "../src/core/packs/fingerprints.ts";
import { realSourceGit } from "../src/core/packs/git.ts";
import { type LoadPacksOptions, loadPacks } from "../src/core/packs/load.ts";
import { LockFile, LockSource, readLock, skillsFor, writePin } from "../src/core/packs/lock.ts";
import { compareLoaded, SkillSets } from "../src/core/packs/skillsets.ts";
import {
  materialise,
  mirrorDir,
  REPO_PLUGIN,
  readSnapshot,
  repoSnapshotDir,
  SnapshotRefused,
  snapshotFile,
  snapshotInstructions,
  sourceSnapshotDir,
  verifySnapshot,
} from "../src/core/packs/sources.ts";
import { skillsLines, skillsStatus } from "../src/core/packs/status.ts";
import { taintReport, toolTaint } from "../src/core/packs/taint.ts";
import { SkillSources } from "../src/core/packs/updates.ts";
import { type Db, offers, openRegistry } from "../src/core/registry/index.ts";
import { skill, TempRepo, git as tgit } from "./support/gitrepo.ts";
import { HOMES } from "./support/homes.ts";
import { BUNDLED, IDENTIFIERS, writePack } from "./support/packs.ts";

const sgit = realSourceGit({ secrets: () => new Map() });

function home() {
  const root = mkdtempSync(join(tmpdir(), "fushi-skills-"));
  const sourcesDir = join(root, "sources");
  mkdirSync(sourcesDir, { recursive: true });
  return { root, sourcesDir, lockFile: join(root, "lock.yaml") };
}

/** The team skills source: nested skills, a shared lib the scripts walk up to, a duplicate name. */
async function teamRepo(): Promise<{ repo: TempRepo; c1: string }> {
  const repo = await TempRepo.create();
  const c1 = await repo.commit({
    "skills/alpha/SKILL.md": skill("alpha"),
    "skills/alpha/scripts/run.py": { exec: "import lib\nprint('[]')\n" },
    "skills/alpha/shared": { link: "../../lib" },
    "skills/plugins/oncall/skills/beta/SKILL.md": skill("beta"),
    "skills/dup/SKILL.md": skill("dup"),
    "other/dup/SKILL.md": skill("dup"),
    "lib/__init__.py": "x = 1\n",
    ".hidden/gamma/SKILL.md": skill("gamma"),
  });
  return { repo, c1 };
}

async function snapshotOf(h: ReturnType<typeof home>, repo: TempRepo, commit: string, id = "team") {
  await sgit.fetch(mirrorDir(h.sourcesDir, id), repo.dir, "main");
  return materialise({
    git: sgit,
    gitDir: mirrorDir(h.sourcesDir, id),
    dir: sourceSnapshotDir(h.sourcesDir, id, commit),
    id,
    plugin: id,
    commit,
  });
}

describe("skills and packs 2: snapshots from git objects", () => {
  it("writes the whole subtree at the commit, never the working tree; read-only; verifiable", async () => {
    const h = home();
    const { repo, c1 } = await teamRepo();
    repo.write({ "skills/alpha/SKILL.md": "uncommitted edit\n", "skills/new/SKILL.md": skill("new") });
    const info = await snapshotOf(h, repo, c1);
    assert.equal(info.dir, join(h.sourcesDir, `team@${c1}`));
    assert.deepEqual(info.skills, { alpha: "skills/alpha", beta: "skills/plugins/oncall/skills/beta" });
    assert.deepEqual(info.duplicates, ["dup"]);
    assert.equal(readFileSync(join(info.tree, "skills/alpha/SKILL.md"), "utf8"), skill("alpha"));
    assert.ok(!existsSync(join(info.tree, "skills/new")), "uncommitted files never reach a snapshot");
    assert.ok(existsSync(join(info.tree, "lib/__init__.py")), "the shared lib comes with the subtree");
    assert.ok(lstatSync(join(info.tree, "skills/alpha/shared")).isSymbolicLink());
    assert.ok((lstatSync(join(info.tree, "skills/alpha/scripts/run.py")).mode & 0o111) !== 0);
    const plugin = JSON.parse(readFileSync(join(info.dir, ".claude-plugin/plugin.json"), "utf8"));
    assert.deepEqual(plugin, {
      name: "team",
      version: "0.0.0",
      description: `team at ${c1.slice(0, 12)} (a fushid snapshot)`,
      skills: ["./tree/skills/alpha", "./tree/skills/plugins/oncall/skills/beta"],
      agents: [],
      commands: [],
    });
    // Only fushid's files at the root: no hooks, agents or commands a plugin loader could pick up.
    assert.deepEqual(readdirSync(info.dir).sort(), [".claude-plugin", "snapshot.json", "tree"]);
    assert.throws(() => writeFileSync(join(info.tree, "planted"), "x"), /EACCES|EPERM/);
    assert.ok(verifySnapshot(info));
    assert.ok(snapshotFile(info, "skills/alpha/scripts/run.py"));
    assert.ok(!snapshotFile(info, "skills/alpha/shared/__init__.py"), "not through a link");
    assert.ok(!snapshotFile(info, "../snapshot.json"));
    assert.deepEqual(readSnapshot(info.dir), info);
    // Tampering is seen.
    chmodSync(join(info.tree, "skills/alpha"), 0o755);
    chmodSync(join(info.tree, "skills/alpha/SKILL.md"), 0o644);
    writeFileSync(join(info.tree, "skills/alpha/SKILL.md"), "rewritten\n");
    assert.ok(!verifySnapshot(info));
    const tampered: string[] = [];
    const sets = new SkillSets({
      lock: () => ({ pins: new Map([["team", c1]]), skills: {}, missing: false, stamp: "" }),
      sourcesDir: h.sourcesDir,
      packSkills: () => [],
      tampered: (i) => tampered.push(i.dir),
    });
    assert.equal(sets.snapshot("team", c1), undefined);
    assert.deepEqual(tampered, [info.dir]);
  });

  it("refuses a commit whose link leaves the tree; nothing is left behind", async () => {
    const h = home();
    const repo = await TempRepo.create();
    const c = await repo.commit({
      "skills/a/SKILL.md": skill("a"),
      "skills/a/out": { link: "../../../etc" },
    });
    await assert.rejects(snapshotOf(h, repo, c), SnapshotRefused);
    assert.deepEqual(
      readdirSync(h.sourcesDir).filter((n) => !n.startsWith(".mirrors")),
      [],
    );
  });
});

describe("skills and packs 5: a repo's skills and instructions at the base commit", () => {
  it("snapshots the repo's skillsDir and its root CLAUDE.md / AGENTS.md (a link read once)", async () => {
    const h = home();
    const repo = await TempRepo.create();
    const base = await repo.commit({
      "skills/lint/SKILL.md": skill("lint"),
      "skills/test/SKILL.md": skill("test"),
      "AGENTS.md": "Run make test.\n",
      "CLAUDE.md": { link: "AGENTS.md" },
      ".claude/settings.json": '{"hooks":{"SessionStart":[]}}',
      "src/main.go": "package main\n",
    });
    repo.write({ "AGENTS.md": "a working-tree edit\n" });
    const info = await materialise({
      git: sgit,
      gitDir: repo.gitDir,
      dir: repoSnapshotDir(h.sourcesDir, "web", base),
      id: "repo:web",
      plugin: REPO_PLUGIN,
      commit: base,
      path: "skills",
      instructions: true,
    });
    assert.deepEqual(info.skills, { lint: "lint", test: "test" });
    assert.ok(!existsSync(join(info.tree, "src")), "only the skills folder");
    assert.deepEqual(info.instructions, ["AGENTS.md"]);
    const text = snapshotInstructions(info);
    assert.match(text, /Run make test\./);
    assert.doesNotMatch(text, /working-tree edit/);
    // No skills folder: the instructions only.
    const only = await materialise({
      git: sgit,
      gitDir: repo.gitDir,
      dir: repoSnapshotDir(h.sourcesDir, "api", base),
      id: "repo:api",
      plugin: REPO_PLUGIN,
      commit: base,
      tree: false,
      instructions: true,
    });
    assert.deepEqual([only.skills, only.files], [{}, 0]);
    // A coding session's set: the repo's own skills by bare name, its instructions, filtered by the lock.
    const sets = new SkillSets({
      lock: () => ({
        pins: new Map(),
        skills: { "coding/web": ["lint", "nope"] },
        missing: false,
        stamp: "",
      }),
      sourcesDir: h.sourcesDir,
      packSkills: () => ["knowledge"],
      repoSnapshot: (id, b) => readSnapshot(repoSnapshotDir(h.sourcesDir, id, b)),
    });
    const set = sets.forSession({ profile: "coding", repoId: "web", base });
    assert.deepEqual(set.skills, ["repo:lint"]);
    assert.deepEqual(set.plugins, [info.dir]);
    assert.deepEqual(set.commands, ["repo:lint", "repo:test"]);
    assert.match(set.absent[0]?.reason ?? "", /not in the repo's skills/);
    assert.match(set.instructions ?? "", /Run make test/);
  });
});

describe("skills and packs 3: the lock", () => {
  it("refuses group skills, unpinned sources, two skills of one name and unknown kinds", () => {
    const pin = "a".repeat(40);
    const bad = (raw: unknown) => !LockFile.safeParse(raw).success;
    assert.ok(bad({ skills: { group: ["x"] } }));
    assert.ok(bad({ skills: { owner: ["team:x"] } }));
    assert.ok(
      bad({
        sources: { team: { commit: pin }, other: { commit: pin } },
        skills: { owner: ["team:x", "other:x"] },
      }),
    );
    assert.ok(bad({ skills: { coder: [] } }));
    assert.ok(bad({ sources: { team: { commit: "abc" } } }));
    assert.ok(bad({ sources: { repo: { commit: pin } } }), "`repo` is the repo snapshots' plugin");
    assert.ok(
      !bad({
        sources: { team: { commit: pin } },
        skills: { owner: ["knowledge", "team:x"], "coding/web": ["lint"], group: [] },
      }),
    );
  });

  it("is read live: a bad file keeps the last good lock (owner told once); a fixed one is picked up", () => {
    const h = home();
    const pin = "b".repeat(40);
    writeFileSync(
      h.lockFile,
      `# reviewed\nsources:\n  team: {commit: ${pin}}\nskills:\n  owner: [team:alpha]\n`,
    );
    const invalid: string[] = [];
    const changes: string[] = [];
    const src = new LockSource({
      file: h.lockFile,
      onInvalid: (m) => invalid.push(m),
      onChange: (l) => changes.push(l.pins.get("team") ?? ""),
    });
    assert.deepEqual(skillsFor(src.current(), "owner", ["knowledge"]), ["team:alpha"]);
    writeFileSync(h.lockFile, "skills:\n  group: [team:alpha]\n");
    assert.equal(src.current().pins.get("team"), pin, "the last good lock stays");
    src.current();
    assert.equal(invalid.length, 1, "told once per bad file");
    assert.match(src.invalid() ?? "", /group sessions get no skills/);
    writeFileSync(h.lockFile, `sources:\n  team: {commit: ${"c".repeat(40)}}\n`);
    assert.equal(src.current().pins.get("team"), "c".repeat(40));
    assert.deepEqual(changes, ["c".repeat(40)]);
    assert.equal(src.invalid(), undefined);
    // writePin keeps the file's comments.
    writeFileSync(h.lockFile, `# reviewed by the owner\nsources:\n  team: {commit: ${pin}}\n`);
    assert.deepEqual(writePin(h.lockFile, "team", "d".repeat(40)), { changed: true, before: pin });
    assert.match(readFileSync(h.lockFile, "utf8"), /# reviewed by the owner/);
    assert.equal(readLock(h.lockFile).pins.get("team"), "d".repeat(40));
    // No file: the owner gets the packs' skills, nothing else; groups never.
    const none = readLock(join(h.root, "missing.yaml"));
    assert.deepEqual(skillsFor(none, "owner", ["knowledge"]), ["knowledge"]);
    assert.deepEqual(skillsFor(none, "coding/web", ["knowledge"]), []);
    assert.deepEqual(skillsFor({ ...none, skills: { group: ["x"] } }, "group", []), []);
  });
});

describe("skills and packs 4: each session's explicit skill set", () => {
  it("owner: the lock's pack and source skills, qualified; what isn't there is reported, never added", async () => {
    const h = home();
    const { repo, c1 } = await teamRepo();
    const info = await snapshotOf(h, repo, c1);
    const persona = join(h.root, "persona-skills");
    mkdirSync(join(persona, "hand-copied"), { recursive: true });
    const sets = new SkillSets({
      lock: () => ({
        pins: new Map([["team", c1]]),
        skills: { owner: ["knowledge", "team:alpha", "team:dup", "missing"] },
        missing: false,
        stamp: "",
      }),
      sourcesDir: h.sourcesDir,
      packSkills: () => ["knowledge"],
      personaSkillsDir: persona,
    });
    const set = sets.forSession({ profile: "owner" });
    assert.deepEqual(set.skills, ["knowledge", "team:alpha"]);
    assert.deepEqual(set.plugins, [info.dir]);
    assert.deepEqual(set.sources, [{ id: "team", commit: c1 }]);
    assert.deepEqual(
      set.absent.map((a) => a.entry),
      ["team:dup", "missing"],
    );
    assert.deepEqual(set.commands, ["hand-copied", "knowledge", "team:alpha", "team:beta"]);
    assert.deepEqual(sets.forSession({ profile: "group" }).skills, []);
    // The comparison after start.
    const ok = {
      visible: ["knowledge", "team:alpha"],
      commands: ["team:beta"],
      agents: ["claude", "Explore"],
    };
    assert.deepEqual(compareLoaded(set, ok, ["code-search"]), []);
    assert.equal(compareLoaded(set, { ...ok, visible: ["knowledge"] }, []).length, 1);
    assert.equal(compareLoaded(set, { ...ok, agents: ["team:x"] }, []).length, 1);
    // Live: a skill whose declared name differs from its folder, and the CLI's own web-fetch agent.
    assert.deepEqual(
      compareLoaded(set, { ...ok, commands: ["team:beta", "team:declared-name"], agents: ["web-fetch"] }, []),
      [],
    );
    assert.equal(compareLoaded(set, { ...ok, commands: ["other:x"] }, []).length, 1);
  });
});

describe("skills and packs 6: {source:<id>} in tool manifests", () => {
  const tool = (command: string) => `tools:
  - name: run_alpha
    description: Runs alpha.
    command: ${command}
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner, group]
`;
  async function setup(command: string) {
    const h = home();
    const { repo, c1 } = await teamRepo();
    const info = await snapshotOf(h, repo, c1);
    const packs = join(h.root, "packs");
    writePack(packs, "acme", {
      "pack.yaml": "name: acme\nversion: 1.0.0\ndescription: In-house.\n",
      "tools.yaml": tool(command),
    });
    const o: LoadPacksOptions = {
      names: ["acme"],
      bundledDir: BUNDLED,
      homeDir: packs,
      reservedTools: new Set(),
      handles: new Set(),
      secrets: [],
      identifiers: IDENTIFIERS,
      sources: { dir: h.sourcesDir, resolve: (id) => (id === "team" ? info : undefined) },
    };
    return { h, info, c1, o, repo };
  }

  it("resolves to the pinned snapshot's file, run by an interpreter; records the script", async () => {
    const { info, c1, o } = await setup('[python3, -I, "{source:team}/skills/alpha/scripts/run.py", --json]');
    const load = loadPacks(o);
    assert.deepEqual(load.refused, []);
    assert.deepEqual(load.tools[0]?.command, [
      "python3",
      "-I",
      join(info.tree, "skills/alpha/scripts/run.py"),
      "--json",
    ]);
    assert.deepEqual(load.scripts, [
      { tool: "run_alpha", source: "team", commit: c1, path: "skills/alpha/scripts/run.py" },
    ]);
    const built = buildCall(load.tools[0] as never, {}, { repos: { repos: [] }, now: new Date() });
    assert.equal(built.ok, true);
  });

  it("a new pinned commit changes the tool's manifest hash, so a `clean` pin (sessions.taint) stops applying", async () => {
    const { h, o, repo } = await setup('[python3, -I, "{source:team}/skills/alpha/scripts/run.py", --json]');
    const before = loadPacks(o);
    const hash1 = taintHash(before.tools[0] as never);
    const pin = { "acme/run_alpha": { mode: "clean" as const, hash: hash1 } };
    assert.equal(toolTaint(pin, "acme", before.tools[0] as never, "owner")?.mode, "clean");
    // The source moves on and the lock pins its new commit: same tools.yaml, a new resolved path.
    const c2 = await repo.commit({ "skills/alpha/scripts/run.py": { exec: "import lib\nprint('[1]')\n" } });
    const info2 = await snapshotOf(h, repo, c2);
    const after = loadPacks({ ...o, sources: { dir: h.sourcesDir, resolve: () => info2 } });
    assert.deepEqual(after.refused, []);
    const hash2 = taintHash(after.tools[0] as never);
    assert.notEqual(hash2, hash1);
    assert.equal(toolTaint(pin, "acme", after.tools[0] as never, "owner"), undefined);
    const report = taintReport(pin, after);
    assert.deepEqual(
      report.problems.map((p) => [p.kind, p.hash]),
      [["hash_mismatch", hash2]],
    );
  });

  for (const [what, command, reason] of [
    [
      "a file the snapshot doesn't have",
      '[python3, -I, "{source:team}/skills/alpha/nope.py"]',
      /isn't a file in team@/,
    ],
    ["a source without a pin", '[python3, -I, "{source:other}/x.py"]', /no pinned snapshot in the lock/],
    [
      "a path through a link",
      '[python3, -I, "{source:team}/skills/alpha/shared/__init__.py"]',
      /isn't a file/,
    ],
  ] as const) {
    it(`refuses the pack for ${what}`, async () => {
      const { o } = await setup(command);
      const load = loadPacks(o);
      assert.match(load.refused[0]?.reason ?? "", reason);
    });
  }

  it("never lets command[0] be a source path, or a program inside the sources folder", async () => {
    const { h, info, o } = await setup("[python3]");
    const bad = (command: string) => {
      writePack(join(h.root, "packs"), "acme", {
        "pack.yaml": "name: acme\nversion: 1.0.0\ndescription: In-house.\n",
        "tools.yaml": tool(command),
      });
      return loadPacks(o).refused[0]?.reason ?? "";
    };
    assert.match(bad('["{source:team}/skills/alpha/scripts/run.py"]'), /command\[0\]/);
    assert.match(bad(`["${join(info.tree, "skills/alpha/scripts/run.py")}"]`), /inside a pack or a source/);
    assert.match(bad('[python3, "-I{source:team}/x.py"]'), /must open its element/);
    assert.match(bad('[python3, "{source:team}/x/{name}"]'), /fixed file path|names no declared/);
    // An unresolved prefix (a tool from outside the loader) is refused at call time.
    const raw = parseToolsYaml(tool('[python3, "{source:team}/skills/alpha/scripts/run.py"]')).tools[0];
    const r = buildCall(raw as never, {}, { repos: { repos: [] }, now: new Date() });
    assert.equal(r.ok, false);
  });
});

class FakeOwner {
  readonly cards: OutboundMessage[] = [];
  readonly edits: OutboundMessage[] = [];
  #n = 0;
  readonly owner = {
    sendCard: async (build: (chatId: string) => OutboundMessage) => {
      this.cards.push(build("lark:oc_dm"));
      return { ok: true as const, sent: { chatId: "lark:oc_dm", messageId: `lark:om_${++this.#n}` } };
    },
    send: async () => ({ ok: true as const, sent: { chatId: "lark:oc_dm", messageId: "lark:om_x" } }),
  };
  readonly out = {
    edit: async (_c: string, _m: string, message: OutboundMessage) => {
      this.edits.push(message);
      return { ok: true as const };
    },
  };
}

describe("skills and packs 9: updates, Pin, Not now and rollback", () => {
  async function setup(validate: () => string[] = () => []) {
    const h = home();
    const { repo, c1 } = await teamRepo();
    writeFileSync(h.lockFile, `sources:\n  team: {commit: ${c1}}\nskills:\n  owner: [team:alpha]\n`);
    const db: Db = openRegistry(join(h.root, "registry", "fushi.sqlite"));
    const audit = new AuditLog(db, { secretValues: () => [] });
    const lock = new LockSource({ file: h.lockFile });
    const fake = new FakeOwner();
    let changed = 0;
    let ids = 0;
    const sources = new SkillSources({
      db,
      audit,
      git: sgit,
      sourcesDir: h.sourcesDir,
      lockFile: h.lockFile,
      lock,
      config: () =>
        PersonaConfig.parse({ skills: { sources: { team: { git: repo.dir, ref: "main" } } } }).skills,
      scripts: () => [{ tool: "run_alpha", source: "team", commit: c1, path: "skills/alpha/scripts/run.py" }],
      validate,
      owner: fake.owner as never,
      out: fake.out as never,
      ownerId: () => "lark:owner",
      changed: () => changed++,
      newId: () => `so_${++ids}`,
    });
    return { h, repo, c1, db, lock, fake, sources, changed: () => changed };
  }

  it("writes the pinned snapshots at start; a check offers a moved source once, with what changed", async () => {
    const s = await setup();
    assert.deepEqual(await s.sources.ensurePinned(), []);
    assert.ok(readSnapshot(sourceSnapshotDir(s.h.sourcesDir, "team", s.c1)));
    assert.match(await s.sources.check("team"), /up to date/);
    const c2 = await s.repo.commit({
      "skills/alpha/scripts/run.py": { exec: "print('changed')\n" },
      "skills/plugins/oncall/skills/beta/SKILL.md": skill("beta", "New wording."),
      "skills/delta/SKILL.md": skill("delta"),
    });
    assert.match(await s.sources.check("team"), /offered/);
    assert.equal(s.fake.cards.length, 1);
    const card = s.fake.cards[0] as Extract<OutboundMessage, { form: "approval" }>;
    const text = [card.title, card.summary, ...(card.reasons ?? [])].join("\n");
    assert.match(text, /Skills update: team/);
    assert.match(text, new RegExp(`moved from ${s.c1.slice(0, 12)} to ${c2.slice(0, 12)}`));
    assert.match(text, /Skills changed: alpha, beta, delta · new: delta/);
    assert.match(text, /Scripts changed: skills\/alpha\/scripts\/run\.py/);
    assert.match(text, /Typed tools those scripts back: run_alpha/);
    assert.match(text, /owner-session skills changed: alpha/);
    assert.match(text, /typed-tool scripts changed: run_alpha/);
    assert.match(text, /3 files changed/);
    assert.deepEqual(
      card.buttons?.map((b) => b.label),
      ["Pin", "Not now"],
    );
    assert.match(await s.sources.check("team"), /offered already/);
    assert.equal(s.fake.cards.length, 1, "one card per head");
    // Not now: declined, the lock unchanged, the card resolved.
    await s.sources.click({ offerId: "so_1", choice: "not_now", by: "lark:owner" });
    assert.equal(offers(s.db, {})[0]?.state, "declined");
    assert.equal(s.lock.current().pins.get("team"), s.c1);
    assert.match((s.fake.edits[0] as { resolved?: string }).resolved ?? "", /^Not now/);
    // A newer head gets a new card; Pin writes its snapshot and the lock.
    const c3 = await s.repo.commit({ "skills/alpha/SKILL.md": skill("alpha", "v3") });
    await s.sources.check("team");
    assert.equal(s.fake.cards.length, 2);
    await s.sources.click({ offerId: "so_2", choice: "pin", by: "lark:owner" });
    assert.equal(s.lock.current().pins.get("team"), c3);
    assert.ok(readSnapshot(sourceSnapshotDir(s.h.sourcesDir, "team", c3)));
    assert.equal(s.changed(), 1);
    assert.match((s.fake.edits.at(-1) as { resolved?: string }).resolved ?? "", /^Pinned team at/);
    const row = s.db
      .prepare("SELECT refs FROM audit WHERE kind = 'skills.pin' AND decision = 'pinned'")
      .get() as {
      refs: string;
    };
    assert.match(row.refs, new RegExp(`"from":"${s.c1}","to":"${c3}"`));
    // Rollback: an old commit by its short hash; the kept snapshot is used.
    assert.match(await s.sources.pin("team", s.c1.slice(0, 8), "lark:owner"), /^Pinned team at .* \(was /);
    assert.equal(s.lock.current().pins.get("team"), s.c1);
    assert.match(s.sources.sourceLines()[0] ?? "", /pinned .*, upstream .*, 2 snapshots kept/);
  });

  it("a newer head supersedes the waiting card, which says so; that card's Pin pins nothing", async () => {
    const s = await setup();
    assert.deepEqual(await s.sources.ensurePinned(), []);
    await s.repo.commit({ "skills/alpha/SKILL.md": skill("alpha", "v2") });
    await s.sources.check("team");
    const c3 = await s.repo.commit({ "skills/alpha/SKILL.md": skill("alpha", "v3") });
    await s.sources.check("team");
    assert.equal(s.fake.cards.length, 2, "a new card for the newer head");
    assert.match(
      (s.fake.edits.at(-1) as { resolved?: string }).resolved ?? "",
      new RegExp(`^Superseded: team moved on to ${c3.slice(0, 12)}\\S* \\(a new card\\)\\.$`),
    );
    // A late Pin on the superseded card (its own check, whatever the intake let through): nothing pinned.
    await s.sources.click({ offerId: "so_1", choice: "pin", by: "lark:owner" });
    assert.equal(s.lock.current().pins.get("team"), s.c1);
    assert.equal(s.changed(), 0);
    assert.equal(
      (s.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'skills.pin'").get() as { n: number }).n,
      0,
    );
    // The newer card's Pin pins.
    await s.sources.click({ offerId: "so_2", choice: "pin", by: "lark:owner" });
    assert.equal(s.lock.current().pins.get("team"), c3);
  });

  it("a pin whose typed tools don't load with the new snapshot is refused; the lock stays", async () => {
    const s = await setup(() => ["tool run_alpha doesn't load"]);
    const c2 = await s.repo.commit({ "skills/alpha/scripts/run.py": null });
    await s.sources.check("team");
    await s.sources.click({ offerId: "so_1", choice: "pin", by: "lark:owner" });
    assert.equal(s.lock.current().pins.get("team"), s.c1);
    assert.equal(offers(s.db, {})[0]?.state, "failed");
    assert.match(
      (s.fake.edits.at(-1) as { resolved?: string }).resolved ?? "",
      /Not pinned: the tools that use it/,
    );
    assert.match(await s.sources.pin("team", "zz", "lark:owner"), /isn't a commit hash/);
    assert.match(await s.sources.pin("team", "0".repeat(40), "lark:owner"), /no commit/);
    assert.ok(c2);
  });

  it("12: /fushi skills shows each kind's skills with source@commit, and the updates waiting", async () => {
    const s = await setup();
    await s.sources.ensurePinned();
    await s.repo.commit({ "skills/alpha/SKILL.md": skill("alpha", "v2") });
    await s.sources.check("team");
    const sets = new SkillSets({
      lock: () => s.lock.current(),
      sourcesDir: s.h.sourcesDir,
      packSkills: () => ["knowledge"],
    });
    const status = skillsStatus({
      lock: s.lock.current(),
      packSkills: ["knowledge"],
      sets,
      sources: s.sources,
      codingRepos: ["web"],
    });
    assert.deepEqual(
      status.kinds.map((k) => k.kind),
      ["owner", "coding/web", "group"],
    );
    const lines = skillsLines(status, s.sources.sourceLines()).join("\n");
    assert.match(lines, new RegExp(`\\*\\*owner\\*\\*:\\n- alpha · team@${s.c1.slice(0, 12)}`));
    assert.match(lines, /\*\*coding\/web\*\*: no skills/);
    assert.match(lines, /\*\*group\*\*: no skills \(typed tools are their only power\)/);
    assert.match(lines, /Updates waiting[\s\S]*team: .* → .* · owner-session skills changed: alpha/);
  });
});

describe("skills and packs 10: CLI fingerprints", () => {
  it("records each program on PATH and tells the owner once when one changes; nothing blocks", async () => {
    const h = home();
    const bin = join(h.root, "bin");
    mkdirSync(bin);
    const cli = join(bin, "alertcli");
    writeFileSync(cli, "#!/bin/sh\necho v1\n");
    chmodSync(cli, 0o755);
    const db = openRegistry(join(h.root, "registry", "fushi.sqlite"));
    const notes: string[] = [];
    const fp = new ToolFingerprints({
      db,
      homes: HOMES,
      ownerPath: () => undefined,
      audit: new AuditLog(db, { secretValues: () => [] }),
      notify: (t) => notes.push(t),
      path: () => bin,
      sandbox: {
        kind: "test",
        prepare: async (argv) => ({ argv: [...argv], env: {}, finish: async () => ({ denied: [] }) }),
      },
    });
    const tools = parseToolsYaml(`tools:
  - name: alert_show
    description: Shows an alert.
    command: [alertcli, show]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner]
  - name: not_on_path
    description: Missing.
    command: [no-such-cli-anywhere]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner]
`).tools;
    assert.deepEqual((await fp.check({ tools })).changes, []);
    assert.deepEqual((await fp.check({ tools })).changes, []);
    writeFileSync(cli, "#!/bin/sh\necho v2\n");
    const changes = (await fp.check({ tools })).changes;
    assert.deepEqual(
      changes.map((c) => [c.program, c.tools]),
      [["alertcli", ["alert_show"]]],
    );
    assert.equal(notes.length, 1);
    assert.match(notes[0] ?? "", /`alertcli` changed .*Tools that run it: alert_show\. .*Nothing is blocked/);
    assert.deepEqual((await fp.check({ tools })).changes, [], "told once");
    assert.equal(notes.length, 1);
  });
});

describe("skills and packs: the source git", () => {
  it("fetches only the followed branch into fushid's own mirror", async () => {
    const h = home();
    const { repo, c1 } = await teamRepo();
    await tgit(["checkout", "--quiet", "-b", "side"], repo.dir);
    await repo.commit({ "side.txt": "x" });
    const head = await sgit.fetch(mirrorDir(h.sourcesDir, "team"), repo.dir, "main");
    assert.equal(head, c1);
    assert.equal(await sgit.resolve(mirrorDir(h.sourcesDir, "team"), "refs/heads/side"), undefined);
  });
});
