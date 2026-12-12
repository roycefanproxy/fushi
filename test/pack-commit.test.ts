// FUSHI commits each pack update in the pack's git repo (owner decision 2026-12-12): an update FUSHI applies
// from a source folder inside a git work tree (`change`, `add_tool`, `remove_tool`, `/fushi fix`, `install`)
// is committed there once its trial holds: exactly FUSHI's files, by name, under the repo's own identity, with
// no hooks, never pushed. The card says so, and names the files that already hold the owner's own changes.
// Against scratch git repos, the real loader and the real trial.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AuditEntry } from "../src/core/audit/index.ts";
import { PersonaConfig } from "../src/core/config/schema.ts";
import {
  type ConfigChangeRecord,
  ConfigTrial,
  changeRecordFile,
  readChangeRecord,
} from "../src/core/config/trial.ts";
import { commitHeldPack, commitMessage, type PackGit, realPackGit } from "../src/core/packs/commit.ts";
import {
  asPackRequest,
  type PackRequestInput,
  PackRequests,
  packRecordKey,
} from "../src/core/packs/install.ts";
import { loadPacks, packDirHash } from "../src/core/packs/load.ts";
import { resolvedProgram } from "../src/core/process/programs.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { git as tgit } from "./support/gitrepo.ts";
import { acmeFiles, BUNDLED, IDENTIFIERS, writePack } from "./support/packs.ts";

const KEY = packRecordKey(Buffer.alloc(32, 7));
const reserved = new Set(Object.values(FUSHI_TOOLS).flat());
const STATS = "skills/metrics/tools.yaml";
const WHO = { approvalId: "apr-1", sessionId: "s1" };
const KEYCHAIN = [{ op: "set", tool: "acme_stats", path: ["keychain"], value: true }];

const change = (ops: unknown[]): PackRequestInput => {
  const r = asPackRequest({ action: "change", pack: "acme", ops });
  assert.ok(!("refused" in r), JSON.stringify(r));
  return r;
};

/** The docs CLI's group reader: a `like` an added tool can be modelled on. */
const DOCS_TOOLS = [
  "tools:",
  "  - name: doc_read_shared",
  "    description: Read a doc as the app.",
  "    args:",
  "      doc: { type: pattern, regex: '[A-Za-z0-9]{20,32}', maxLen: 32 }",
  "    command: [docs-cli, docs, +fetch, --as=bot, '--doc={doc}']",
  "    timeoutMs: 60000",
  "    cap: { bytes: 61440, lines: 1500 }",
  "    dataClass: docs",
  "    profiles: [group]",
  "    hosts: [open.example.com]",
  "",
].join("\n");

async function world(
  o: {
    source?: Record<string, string>;
    /** The source folder is in a git checkout (default), or not. */
    git?: boolean;
    /** The repo has user.name and user.email (default). */
    identity?: boolean;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "fushi-pcm-"));
  const packsDir = join(home, "packs");
  const personaDir = join(home, "personas", "fushi");
  const backupsDir = join(home, "backups", "packs");
  mkdirSync(packsDir, { recursive: true });
  mkdirSync(personaDir, { recursive: true });
  // The owner's repo: the pack in `acme/` beside an unrelated file.
  const repo = join(home, "src");
  mkdirSync(repo, { recursive: true });
  // fushid's git reads this home: no global config, so only the repo's own identity counts.
  const gitHome = join(home, "githome");
  mkdirSync(gitHome, { recursive: true });
  const source = o.source ?? acmeFiles();
  const sourceDir = writePack(repo, "acme", source);
  writeFileSync(join(repo, "README.md"), "# packs\n");
  if (o.git !== false) {
    await tgit(["init", "--quiet", "-b", "main"], repo);
    if (o.identity !== false) {
      await tgit(["config", "user.name", "Pat Owner"], repo);
      await tgit(["config", "user.email", "owner@example.com"], repo);
    }
    await tgit(["add", "-A"], repo);
    await tgit(["commit", "--quiet", "-m", "packs"], repo);
  }
  writePack(packsDir, "acme", source);
  const config = PersonaConfig.parse({
    packs: ["git", "knowledge", "acme"],
    packSources: { acme: { dir: sourceDir } },
  });
  const load = (stageAt?: { name: string; dir: string }) =>
    loadPacks({
      names: config.packs,
      bundledDir: BUNDLED,
      homeDir: packsDir,
      ...(stageAt ? { stageAt } : {}),
      reservedTools: reserved,
      handles: new Set(),
      secrets: [],
      identifiers: IDENTIFIERS,
    });
  const packGit: PackGit = realPackGit({
    secrets: () => new Map(),
    baseEnv: { ...process.env, HOME: gitHome },
  });
  const requests = new PackRequests({
    homeDir: packsDir,
    backupsDir,
    personaDir,
    config: () => config,
    snapshot: () => undefined,
    load: (name, dir) => load({ name, dir }),
    live: () => load(),
    sourceLimits: () => ({ home: join(home, "home"), inside: [packsDir, join(home, "backups")] }),
    recordKey: () => KEY,
    restart: () => {},
    tellOwner: () => true,
    programPath: (p) => (p === "docs-cli" ? "/opt/example/bin/docs-cli" : undefined),
    git: packGit,
    now: () => new Date("2026-12-12T10:00:00Z"),
  });
  const audits: AuditEntry[] = [];
  const logs: string[] = [];
  /**
   * The trial: a minute connected, so it holds; then the commit, as compose.ts runs it. `before` runs ahead of
   * each git command the commit runs (to land something else mid-commit).
   */
  const hold = async (
    before?: (args: readonly string[]) => Promise<void>,
    base: PackGit = packGit,
  ): Promise<{ line: string | undefined; record: ConfigChangeRecord }> => {
    let t = new Date("2026-12-12T10:01:00Z").getTime();
    const confirmed: ConfigChangeRecord[] = [];
    const trial = new ConfigTrial({
      recordFile: changeRecordFile(personaDir),
      now: () => new Date(t),
      setInterval: () => 1,
      clearInterval: () => {},
      confirmed: (r) => confirmed.push(r),
      gaveUp: () => assert.fail("the trial gave up"),
      ended: () => assert.fail("the trial ended"),
    });
    assert.ok(trial.start(), "a change on trial");
    trial.connected();
    for (let i = 0; i < 61; i++) {
      t += 1000;
      trial.tick();
    }
    const record = confirmed[0];
    assert.ok(record, "the trial held");
    const git: PackGit = before
      ? async (dir, args, o) => {
          await before(args);
          return base(dir, args, o);
        }
      : base;
    const line = await commitHeldPack(record, {
      git,
      audit: { write: (e) => audits.push(e) },
      log: (m) => logs.push(m),
    });
    return { line, record };
  };
  const sh = (args: string[]) => tgit(args, repo);
  const commits = async () => Number(await sh(["rev-list", "--count", "HEAD"]));
  /** `XY path` per changed file, sorted (read as porcelain v2: no leading space for the helper's trim to eat). */
  const status = async () =>
    (await sh(["status", "--porcelain=v2", "-z", "--untracked-files=all"]))
      .split("\0")
      .filter((l) => l !== "")
      .map((l) =>
        l.startsWith("? ")
          ? `?? ${l.slice(2)}`
          : `${l.split(" ")[1]?.replace(/\./g, " ")} ${l.split(" ").slice(8).join(" ")}`,
      )
      .sort();
  return {
    home,
    repo,
    gitHome,
    sourceDir,
    packsDir,
    personaDir,
    backupsDir,
    requests,
    hold,
    audits,
    logs,
    sh,
    commits,
    status,
  };
}

const read = (dir: string, rel: string) => readFileSync(join(dir, rel), "utf8");
const dotBaks = (dir: string) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((n) => /\.pre-change-.*\.bak$/.test(n));

describe("pack commit: a change in a git checkout", () => {
  it("commits every installed file that differs from HEAD once the trial holds, with FUSHI's message and trailer; no .bak in the source", async () => {
    const w = await world();
    // The owner's own changes: outside the pack (stays theirs) and in a pack file the change installs (committed:
    // owner decision 2026-12-12, the repo's history matches what FUSHI runs; the card says so).
    writeFileSync(join(w.repo, "README.md"), "# packs\nmine\n");
    writeFileSync(
      join(w.sourceDir, "skills/metrics/SKILL.md"),
      `${read(w.sourceDir, "skills/metrics/SKILL.md")}Mine.\n`,
    );
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.match(
      p.plan.shown.detail,
      /\*\*The edit to its source\*\* \(folder `[^`]*\/src\/acme`; FUSHI will commit this in `src` once the trial holds\):/,
    );
    assert.match(
      p.plan.shown.detail,
      /⚠ `skills\/metrics\/SKILL\.md` has uncommitted changes of yours; FUSHI's commit will include them\./,
    );
    assert.doesNotMatch(p.plan.shown.detail, /README/);
    const reasons = p.plan.reasons.join("\n");
    assert.match(
      reasons,
      /FUSHI will commit this in src once the trial holds: every pack file the update installs that differs from the repo's last commit \(and the ones it removes\), from FUSHI's own copy, under the repo's own git identity, with no hooks and no signing, and never pushed/,
    );
    assert.match(reasons, /copied to FUSHI's pack backups first, not beside it/);
    assert.doesNotMatch(reasons, /never commits|dot-file ending \.bak/);
    const before = await w.commits();

    const ran = await w.requests.run(p.plan.input, WHO);
    assert.equal(ran.ok, true, ran.text);
    assert.match(ran.text, /their old copies kept in FUSHI's backups/);
    assert.match(ran.text, /FUSHI commits the pack's files in `src`, a git checkout, once the trial holds\./);
    assert.doesNotMatch(ran.text, /uncommitted/);
    // No backup in the source: the pre-change copies are in FUSHI's own backups, and undo names them.
    assert.deepEqual(dotBaks(w.sourceDir), []);
    const rec = readChangeRecord(changeRecordFile(w.personaDir));
    const keep = rec?.source?.backups ?? "";
    assert.match(keep, /\/backups\/packs\/acme\/source-20261212T100000Z$/);
    assert.equal(
      readFileSync(join(keep, STATS), "utf8"),
      read(join(w.home, "packs", "acme"), STATS).replace("    keychain: true\n", ""),
    );
    assert.deepEqual(rec?.commit?.files.map((f) => f.path).sort(), Object.keys(acmeFiles()).sort());
    assert.equal(rec?.commit?.installed, join(w.packsDir, "acme"));
    assert.equal(await w.commits(), before, "nothing is committed at the tap");

    const { line } = await w.hold();
    assert.match(line ?? "", /^Committed in `src` as `[0-9a-f]{12}` \(3 files; not pushed\)\.$/);
    assert.equal(await w.commits(), before + 1);
    assert.deepEqual((await w.sh(["show", "--name-only", "--format=", "HEAD"])).split("\n").sort(), [
      "acme/pack.yaml",
      "acme/skills/metrics/SKILL.md",
      `acme/${STATS}`,
    ]);
    assert.match(await w.sh(["show", "HEAD:acme/skills/metrics/SKILL.md"]), /Mine\.$/);
    assert.equal(
      await w.sh(["log", "-1", "--format=%B"]),
      "pack acme 2.3.0 → 2.3.1: set tools[acme_stats].keychain\n\nCommitted-by: FUSHI on the owner's approval (card apr-1)",
    );
    assert.equal(
      await w.sh(["log", "-1", "--format=%an <%ae> / %cn <%ce>"]),
      "Pat Owner <owner@example.com> / Pat Owner <owner@example.com>",
    );
    // The file outside the pack stays the owner's, uncommitted; the committed ones are clean in the owner's own
    // index and work tree, and nothing is staged.
    assert.deepEqual(await w.status(), [" M README.md"]);
    assert.equal(w.audits.length, 1);
    assert.equal(w.audits[0]?.kind, "pack.commit");
    assert.equal(w.audits[0]?.decision, "committed");
    assert.deepEqual(Object.keys(w.audits[0]?.refs ?? {}).sort(), [
      "approvalId",
      "cleaned",
      "commit",
      "files",
      "id",
      "pack",
    ]);
    // Never pushed: the repo has no remote, and the commit is local only.
    assert.equal(await w.sh(["remote"]), "");
  });

  it("an edited file that holds uncommitted changes of the owner's: the card says so, and the commit includes them", async () => {
    const w = await world();
    const mine = read(w.sourceDir, STATS).replace(
      "Error rate for one service.",
      "Error rate for one service (mine).",
    );
    writeFileSync(join(w.sourceDir, STATS), mine);
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.match(
      p.plan.shown.detail,
      /⚠ `skills\/metrics\/tools\.yaml` has uncommitted changes of yours; FUSHI's commit will include them\./,
    );
    assert.doesNotMatch(p.plan.shown.detail, /`pack\.yaml` has uncommitted/);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    const { line } = await w.hold();
    assert.match(line ?? "", /^Committed in `src`/);
    const committed = await w.sh(["show", `HEAD:acme/${STATS}`]);
    assert.match(committed, /Error rate for one service \(mine\)\./, "the owner's change is in the commit");
    assert.match(committed, /keychain: true/);
    assert.deepEqual(await w.status(), []);
  });

  it("a file changed between the install and the commit: no commit, and the owner hears which and why", async () => {
    const w = await world();
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    const before = await w.commits();
    // The owner edits FUSHI's pack.yaml during the trial (the installed folder is unchanged, so it holds).
    writeFileSync(join(w.sourceDir, "pack.yaml"), `${read(w.sourceDir, "pack.yaml")}# mine\n`);
    const { line } = await w.hold();
    assert.match(
      line ?? "",
      /^FUSHI did NOT commit it in `src`: pack\.yaml changed since FUSHI wrote or installed it, so a commit would hold something else\. The pack's files stay uncommitted in `[^`]*\/src`, a git checkout: commit or revert them yourself\.$/,
    );
    assert.equal(await w.commits(), before);
    assert.equal(w.audits[0]?.decision, "not_committed");
    assert.match(w.audits[0]?.reason ?? "", /pack\.yaml changed since FUSHI/);
  });

  it("no git identity configured: no commit, and the owner is told to set one (FUSHI sets none)", async () => {
    const w = await world({ identity: false });
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    const before = await w.commits();
    const config = read(w.repo, ".git/config");
    const { line } = await w.hold();
    assert.match(
      line ?? "",
      /FUSHI did NOT commit it in `src`: the repo has no git identity \(user\.name isn't set\), and FUSHI never sets one/,
    );
    assert.equal(await w.commits(), before);
    assert.equal(read(w.repo, ".git/config"), config, "git's config is untouched");
    assert.ok(!existsSync(join(w.gitHome, ".gitconfig")));
  });

  it("runs no hook: neither the repo's hooks folder nor a core.hooksPath the repo names", async () => {
    const w = await world();
    const marker = join(w.home, "hook-ran");
    const hook = `#!/bin/sh\necho "$0" >> '${marker}'\n`;
    const hooksDirs = [join(w.repo, ".git", "hooks"), join(w.repo, "myhooks")];
    for (const d of hooksDirs) {
      mkdirSync(d, { recursive: true });
      for (const h of [
        "pre-commit",
        "prepare-commit-msg",
        "commit-msg",
        "post-commit",
        "post-index-change",
      ]) {
        writeFileSync(join(d, h), hook);
        chmodSync(join(d, h), 0o755);
      }
    }
    // The test's own commit proves the hooks work when git runs them.
    await w.sh(["-c", "core.hooksPath=myhooks", "commit", "--quiet", "--allow-empty", "-m", "probe"]);
    assert.ok(existsSync(marker), "the probe ran the hooks");
    writeFileSync(marker, "");
    await w.sh(["config", "core.hooksPath", "myhooks"]);
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    const { line } = await w.hold();
    assert.match(line ?? "", /^Committed in `src`/);
    assert.equal(readFileSync(marker, "utf8"), "", "no hook ran");
  });

  it("a file with a git filter: not committed (a filter is a program the repo names)", async () => {
    const w = await world();
    writeFileSync(join(w.repo, ".gitattributes"), "*.yaml filter=crypt\n");
    await w.sh(["add", ".gitattributes"]);
    await w.sh(["commit", "--quiet", "-m", "attrs"]);
    // The driver: a program that leaves a marker, as `status` (re-reading a file) or `add` would run it.
    const marker = join(w.home, "filter-ran");
    await w.sh(["config", "filter.crypt.clean", `touch '${marker}'; cat`]);
    await w.sh(["config", "filter.crypt.smudge", `touch '${marker}'; cat`]);
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.match(
      p.plan.shown.detail,
      /⚠ FUSHI won't be able to commit it: [a-z/]+\.yaml has a git filter \(crypt\), which runs a program, and FUSHI runs none\. The update would stay uncommitted\./,
    );
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    const before = await w.commits();
    const { line } = await w.hold();
    assert.match(
      line ?? "",
      /FUSHI did NOT commit it in `src`: [a-z/]+\.yaml has a git filter \(crypt\), which runs a program, and FUSHI runs none/,
    );
    assert.equal(await w.commits(), before);
    assert.ok(!existsSync(marker), "no filter ran");
  });

  it("a trial that fails: nothing is committed, and the edit is undone from FUSHI's backups", async () => {
    const w = await world();
    const was = read(w.sourceDir, STATS);
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    const before = await w.commits();
    let t = Date.now();
    const gaveUp: ConfigChangeRecord[] = [];
    const confirmed: ConfigChangeRecord[] = [];
    const trial = new ConfigTrial({
      recordFile: changeRecordFile(w.personaDir),
      now: () => new Date(t),
      setInterval: () => 1,
      clearInterval: () => {},
      confirmed: (r) => confirmed.push(r),
      gaveUp: (r) => gaveUp.push(r),
      ended: () => {},
    });
    assert.ok(trial.start());
    for (let i = 0; i < 180; i++) {
      t += 1000;
      trial.tick();
    }
    assert.equal(confirmed.length, 0);
    assert.equal(gaveUp[0]?.state, "rolled_back");
    assert.equal(read(w.sourceDir, STATS), was, "the edit is undone");
    assert.match(
      gaveUp[0]?.sourceUndo ?? "",
      /was undone too \(skills\/metrics\/tools\.yaml, pack\.yaml\); the edited files' backups stay in FUSHI's backups, .*source-20261212T100000Z, and nothing was committed in its git checkout\./,
    );
    assert.equal(await w.commits(), before);
    assert.deepEqual(await w.status(), []);
    assert.deepEqual(dotBaks(w.sourceDir), []);
  });

  it("a git failure (the object store unwritable): the update stays applied, the owner hears why, and the audit has a row", async () => {
    const w = await world();
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    // git can't write a new object (the test wrapper's cleanup makes it writable again).
    const objects = join(w.repo, ".git", "objects");
    for (const d of readdirSync(objects, { recursive: true, encoding: "utf8" }).map((n) => join(objects, n)))
      if (statSync(d).isDirectory()) chmodSync(d, 0o555);
    chmodSync(objects, 0o555);
    const before = await w.commits();
    const { line } = await w.hold();
    assert.match(
      line ?? "",
      /^FUSHI did NOT commit it in `src`: git hash-object: .*The pack's files stay uncommitted in `[^`]*\/src`, a git checkout: commit or revert them yourself\.$/s,
    );
    assert.equal(await w.commits(), before);
    assert.match(read(w.sourceDir, STATS), /keychain: true/, "the update stands");
    assert.equal(packDirHash(join(w.packsDir, "acme")), packDirHash(w.sourceDir));
    assert.equal(w.audits.length, 1);
    assert.equal(w.audits[0]?.kind, "pack.commit");
    assert.equal(w.audits[0]?.decision, "not_committed");
    assert.match(w.logs.join("\n"), /wasn't committed in .*\/src: git hash-object/);
  });

  it("a change B tapped during A's commit: A's commit holds A's bytes only, and B rolled back leaves no commit of B", async () => {
    const w = await world();
    const a = await w.requests.plan(change(KEYCHAIN));
    assert.ok(a.ok);
    assert.equal((await w.requests.run(a.plan.input, WHO)).ok, true);
    const before = await w.commits();
    // B: another change of the same file, tapped while A's commit runs (A's trial held, so nothing blocks it).
    let tapped = false;
    const { line } = await w.hold(async (args) => {
      if (tapped || !["add", "hash-object"].includes(args[0] as string)) return;
      tapped = true;
      const b = await w.requests.plan(
        change([{ op: "set", tool: "acme_stats", path: ["timeoutMs"], value: 20000 }]),
      );
      assert.ok(b.ok, !b.ok ? b.reason : "");
      assert.equal((await w.requests.run(b.plan.input, { approvalId: "apr-2", sessionId: "s2" })).ok, true);
    });
    assert.ok(tapped, "B landed during A's commit");
    assert.match(line ?? "", /^Committed in `src`/);
    const committed = await w.sh(["show", `HEAD:acme/${STATS}`]);
    assert.match(committed, /keychain: true/);
    assert.match(committed, /timeoutMs: 15000/, "A's bytes, not B's");
    assert.match(await w.sh(["show", "HEAD:acme/pack.yaml"]), /^version: 2\.3\.1$/m);
    assert.match(read(w.sourceDir, STATS), /timeoutMs: 20000/, "B's edit is in the source, uncommitted");
    // B's trial fails: it is rolled back, and nothing of B is ever committed.
    let t = Date.now();
    const gaveUp: ConfigChangeRecord[] = [];
    const trial = new ConfigTrial({
      recordFile: changeRecordFile(w.personaDir),
      now: () => new Date(t),
      setInterval: () => 1,
      clearInterval: () => {},
      confirmed: () => assert.fail("B held"),
      gaveUp: (r) => gaveUp.push(r),
      ended: () => {},
    });
    assert.ok(trial.start());
    for (let i = 0; i < 180; i++) {
      t += 1000;
      trial.tick();
    }
    assert.equal(gaveUp[0]?.state, "rolled_back");
    assert.equal(await w.commits(), before + 1);
    assert.equal(
      await w.sh(["log", "-1", "--format=%s"]),
      "pack acme 2.3.0 → 2.3.1: set tools[acme_stats].keychain",
    );
    assert.deepEqual(await w.status(), [], "B undone: the source is A's committed version again");
  });

  it("HEAD moved while FUSHI committed: the branch isn't moved under the owner, and FUSHI made no commit", async () => {
    const w = await world();
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    let fired = false;
    const { line } = await w.hold(async (args) => {
      if (fired || args[0] !== "update-ref") return;
      fired = true;
      await w.sh(["commit", "--quiet", "--allow-empty", "-m", "mine, meanwhile"]);
    });
    assert.ok(fired, "the commit moves the branch by compare-and-swap");
    assert.match(
      line ?? "",
      /^FUSHI did NOT commit it in `src`: the repo's HEAD moved while FUSHI committed \(or another git held the branch\), so FUSHI made no commit \(git update-ref: .*but expected/,
    );
    assert.equal(await w.sh(["log", "-1", "--format=%s"]), "mine, meanwhile");
    assert.equal(await w.sh(["log", "--format=%s", "--grep=Committed-by: FUSHI"]), "");
  });

  it("the owner's index locked just after the commit: the commit stands, and the owner hears how to tidy git status", async () => {
    const w = await world();
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    let n = 0;
    const { line } = await w.hold(async (args) => {
      // The second update-index is the owner's index (the first is FUSHI's own, temporary one).
      if (args[0] === "update-index" && ++n === 2) writeFileSync(join(w.repo, ".git", "index.lock"), "");
    });
    assert.equal(n, 2);
    assert.match(
      line ?? "",
      /^Committed in `src` as `[0-9a-f]{12}` \(2 files; not pushed\)\. Git's index there couldn't take the commit's files \(git update-index: .*index\.lock.*\), so `git status` may list them until you run `git reset` on them\.$/,
    );
    assert.equal(
      await w.sh(["log", "-1", "--format=%s"]),
      "pack acme 2.3.0 → 2.3.1: set tools[acme_stats].keychain",
    );
  });

  it("a merge in progress, or git's index locked: no commit", async () => {
    for (const [file, said] of [
      ["MERGE_HEAD", /^FUSHI did NOT commit it in `src`: a merge is in progress in the repo\./],
      [
        "index.lock",
        /^FUSHI did NOT commit it in `src`: git's index is locked \(another git command is running there/,
      ],
    ] as const) {
      const w = await world();
      const p = await w.requests.plan(change(KEYCHAIN));
      assert.ok(p.ok);
      assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
      writeFileSync(
        join(w.repo, ".git", file),
        file === "MERGE_HEAD" ? `${await w.sh(["rev-parse", "HEAD"])}\n` : "",
      );
      const before = await w.commits();
      const { line } = await w.hold();
      assert.match(line ?? "", said);
      assert.equal(await w.commits(), before);
      assert.equal(w.audits[0]?.decision, "not_committed");
    }
  });

  it("every git command FUSHI runs carries no auto gc or maintenance, and no hooks", async () => {
    const w = await world();
    // A `git` first on the PATH that records its arguments, then runs the real one.
    const bin = join(w.home, "bin");
    mkdirSync(bin);
    const argv = join(w.home, "argv.log");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argv}'\nexec '${resolvedProgram("git")}' "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const logged = realPackGit({
      secrets: () => new Map(),
      baseEnv: { ...process.env, HOME: w.gitHome, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    const { line } = await w.hold(async () => {}, logged);
    assert.match(line ?? "", /^Committed in `src`/);
    const runs = readFileSync(argv, "utf8").trim().split("\n");
    assert.ok(runs.some((l) => / commit-tree /.test(l)) && runs.some((l) => / update-ref /.test(l)));
    for (const l of runs) {
      assert.match(l, /-c gc\.auto=0 /, l);
      assert.match(l, /-c maintenance\.auto=false /, l);
      assert.match(l, /-c core\.hooksPath=\/dev\/null /, l);
    }
  });

  it("after a commit, FUSHI's own old backups beside the committed files go, and nothing else", async () => {
    const w = await world();
    const old = [
      "skills/metrics/.tools.yaml.pre-change-20261211T100000Z.bak",
      ".pack.yaml.pre-change-20261211T100000Z.bak",
      ".pack.yaml.pre-change-20261211T100000Z-1.bak",
    ];
    const kept = [
      // Tracked by the owner: stays.
      ".pack.yaml.pre-change-20261210T090000Z.bak",
      // Not FUSHI's name exactly: stay.
      ".pack.yaml.pre-change-20261211T100000Z.bak.mine",
      "pack.yaml.pre-change-20261211T100000Z.bak",
      ".pack.yaml.pre-migrate-20261211T100000Z.bak",
      // A backup of a file this commit doesn't hold: stays.
      ".policy.yaml.pre-change-20261211T100000Z.bak",
    ];
    for (const f of [...old, ...kept]) writeFileSync(join(w.sourceDir, f), "old\n");
    await w.sh(["add", "-f", "acme/.pack.yaml.pre-change-20261210T090000Z.bak"]);
    await w.sh(["commit", "--quiet", "-m", "keep that one"]);
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    const { line } = await w.hold();
    assert.match(line ?? "", /FUSHI removed 3 of its own old backup files beside them\.$/);
    for (const f of old) assert.ok(!existsSync(join(w.sourceDir, f)), `${f} goes`);
    for (const f of kept) assert.ok(existsSync(join(w.sourceDir, f)), `${f} stays`);
    assert.match(
      w.logs.join("\n"),
      /removed FUSHI's old backups in .*: \.pack\.yaml\.pre-change-20261211T100000Z-1\.bak, \.pack\.yaml\.pre-change-20261211T100000Z\.bak, skills\/metrics\/\.tools\.yaml\.pre-change-20261211T100000Z\.bak/,
    );
    assert.equal(w.audits[0]?.refs?.cleaned, 3);
  });
});

describe("pack commit: add_tool, remove_tool and install", () => {
  it("add_tool and remove_tool commit the tools.yaml they change", async () => {
    const w = await world({ source: { ...acmeFiles(), "tools.yaml": DOCS_TOOLS } });
    const p = await w.requests.plan(
      change([
        {
          op: "add_tool",
          tool: "doc_note",
          like: "doc_read_shared",
          copy: ["hosts"],
          value: {
            description: "Append a note to a doc as the app.",
            args: {
              doc: {
                type: "pattern",
                regex: "[A-Za-z0-9]{20,32}",
                maxLen: 32,
                noFileRef: true,
                description: "The doc's token.",
              },
            },
            argv: ["docs", "+append", "--as=bot", "--doc={doc}"],
          },
        },
      ]),
    );
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.match(p.plan.shown.detail, /FUSHI will commit this in `src` once the trial holds/);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    const added = await w.hold();
    assert.match(added.line ?? "", /^Committed in `src` as `[0-9a-f]{12}` \(2 files; not pushed\)\.$/);
    assert.equal(
      await w.sh(["log", "-1", "--format=%s"]),
      "pack acme 2.3.0 → 2.3.1: add_tool doc_note like doc_read_shared",
    );
    assert.match(await w.sh(["show", "HEAD:acme/tools.yaml"]), /name: doc_note/);

    const r = await w.requests.plan(change([{ op: "remove_tool", tool: "doc_note" }]));
    assert.ok(r.ok, !r.ok ? r.reason : "");
    assert.equal((await w.requests.run(r.plan.input, WHO)).ok, true);
    const removed = await w.hold();
    assert.match(removed.line ?? "", /^Committed in `src`/);
    assert.equal(await w.sh(["log", "-1", "--format=%s"]), "pack acme 2.3.1 → 2.3.2: remove_tool doc_note");
    assert.doesNotMatch(await w.sh(["show", "HEAD:acme/tools.yaml"]), /doc_note/);
    assert.deepEqual(await w.status(), []);
  });

  it("an install of the owner's edits commits exactly the pack's files, a removed one as removed", async () => {
    const w = await world();
    // The owner's edits in the source, uncommitted: a new version, a new doc, a doc removed.
    writeFileSync(join(w.sourceDir, "pack.yaml"), read(w.sourceDir, "pack.yaml").replace("2.3.0", "2.4.0"));
    writeFileSync(join(w.sourceDir, "knowledge/runbooks/new.md"), "---\nclass: owner-only\n---\n# New\n");
    // A tracked doc deleted in the work tree only: the owner's uncommitted removal.
    const gone = readdirSync(join(w.sourceDir, "knowledge/incidents"))[0] as string;
    unlinkSync(join(w.sourceDir, "knowledge/incidents", gone));
    writeFileSync(join(w.repo, "README.md"), "# packs\nmine\n");
    const p = await w.requests.plan({ action: "install", pack: "acme" });
    assert.ok(p.ok, !p.ok ? p.reason : "");
    const d = p.plan.shown.detail;
    assert.match(
      d,
      /FUSHI will commit this in `src` once the trial holds: the pack's files only, never pushed\./,
    );
    assert.match(
      d,
      /⚠ `knowledge\/incidents\/[^`]+`, `knowledge\/runbooks\/new\.md` and `pack\.yaml` have uncommitted changes of yours; FUSHI's commit will include them\./,
    );
    assert.match(
      p.plan.reasons.join("\n"),
      /FUSHI will commit this in src once the trial holds: every pack file the update installs that differs from the repo's last commit/,
    );
    const ran = await w.requests.run(p.plan.input, WHO);
    assert.equal(ran.ok, true, ran.text);
    assert.match(ran.text, /FUSHI commits its files in `src`, a git checkout, once the trial holds\./);
    const { line } = await w.hold();
    assert.match(line ?? "", /^Committed in `src` as `[0-9a-f]{12}` \(3 files; not pushed\)\.$/);
    assert.equal(
      await w.sh(["log", "-1", "--format=%s"]),
      "pack acme 2.3.0 → 2.4.0: install (no tool changed)",
    );
    assert.deepEqual((await w.sh(["show", "--name-status", "--format=", "HEAD"])).split("\n").sort(), [
      "A\tacme/knowledge/runbooks/new.md",
      `D\tacme/knowledge/incidents/${gone}`,
      "M\tacme/pack.yaml",
    ]);
    assert.deepEqual(await w.status(), [" M README.md"], "the unrelated file stays the owner's");
  });
});

describe("pack commit: a source that isn't in a git checkout", () => {
  it("is unchanged: backups beside the files, no commit planned, no word of one on the card", async () => {
    const w = await world({ git: false });
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.doesNotMatch(p.plan.shown.detail, /commit/i);
    assert.doesNotMatch(p.plan.reasons.join("\n"), /commit/i);
    assert.match(p.plan.reasons.join("\n"), /backed up beside it first \(a dot-file ending \.bak/);
    const ran = await w.requests.run(p.plan.input, WHO);
    assert.match(ran.text, /each one's old copy kept beside it/);
    assert.doesNotMatch(ran.text, /commit/i);
    assert.deepEqual(dotBaks(w.sourceDir).sort(), [
      ".pack.yaml.pre-change-20261212T100000Z.bak",
      "skills/metrics/.tools.yaml.pre-change-20261212T100000Z.bak",
    ]);
    const rec = readChangeRecord(changeRecordFile(w.personaDir));
    assert.equal(rec?.commit, undefined);
    assert.equal(rec?.source?.backups, undefined);
    const { line } = await w.hold();
    assert.equal(line, undefined);
    assert.deepEqual(w.audits, []);
  });
});

describe("pack commit: the message", () => {
  it("one subject line of key paths and tool names, a blank line, FUSHI's trailer", () => {
    const m = commitMessage(
      {
        dir: "/x",
        installed: "/y",
        repo: "/x",
        pack: "acme",
        from: null,
        to: "1.0.0",
        what: "install; tools added: a_b\nInjected: line",
        files: [],
        removed: [],
      },
      "apr-9",
    );
    assert.equal(
      m,
      "pack acme (none) → 1.0.0: install; tools added: a_b Injected: line\n\nCommitted-by: FUSHI on the owner's approval (card apr-9)\n",
    );
  });
});
