// `fushi config migrate` (genericity plan §5.1, PR 14): the persona's config.yaml and acl.yaml rewritten in
// place to the current shape, `schemaVersion: 1` added and the old key names moved to their new ones, with
// comments and order kept and a timestamped backup beside each file; `--dry-run` shows the diff and writes
// nothing; a second run changes nothing; refused while an upgrade is on trial.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { configVersionChecks } from "../src/cli/doctor.ts";
import { run } from "../src/cli/main.ts";
import { loadConfig, type Paths, resolvePaths } from "../src/core/config/load.ts";
import { backupName, planMigration, unifiedDiff, upgradeGuard } from "../src/core/config/migrate.ts";
import { PersonaConfig, renamedConfigKeys } from "../src/core/config/schema.ts";
import { setLink, writeState } from "../src/core/upgrade/files.ts";
import { cliEnv, FakeIo } from "./support/cli-world.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";

const CONFIG = `# FUSHI persona config (example)
packs: [git, knowledge, acme]
sessions:
  # the hosts this organisation runs
  companyHosts:
    - corp.example      # the apex
    - wiki.corp.example
  docHosts: [docs.example.com]
research:
  enabled: false
  # v0.3.2's name
  companyDomains: [example-corp.test]
logs:
  maxMiB: 20 # bigger logs
`;

const ACL = `# who FUSHI answers
owner: { id: "lark:owner", tenantId: "lark:t1" }
chats:
  - { id: "lark:team", kind: team, mode: mention, answer: everyone } # the team group
`;

const NOW = new Date("2026-11-22T10:15:00.123Z");

/** A persona folder with these files; `null` leaves one out. */
function persona(config: string | null = CONFIG, acl: string | null = ACL): Paths {
  const paths = resolvePaths(mkdtempSync(join(tmpdir(), "fushi-mig-")), "fushi");
  mkdirSync(paths.personaDir, { recursive: true });
  if (config !== null) writeFileSync(paths.personaConfigFile, config, { mode: 0o600 });
  if (acl !== null) writeFileSync(paths.aclFile, acl, { mode: 0o600 });
  return paths;
}

async function migrate(paths: Paths, ...args: string[]) {
  const io = new FakeIo();
  io.now = () => NOW;
  const env = {
    ...cliEnv(paths, { io }),
    runtime: {
      home: paths.home,
      persona: paths.persona,
      socketFile: paths.socketFile,
      registryFile: paths.registryFile,
    },
  };
  const code = await run(["config", "migrate", ...args], env);
  return { code, out: io.outLines, err: io.errLines };
}

const read = (f: string) => readFileSync(f, "utf8");
const backups = (p: Paths) =>
  readdirSync(p.personaDir)
    .filter((f) => f.endsWith(".bak"))
    .sort();

describe("fushi config migrate", () => {
  it("rewrites both files with a backup beside each: the version added, the old keys renamed, comments kept", async () => {
    const p = persona();
    const r = await migrate(p);
    assert.equal(r.code, 0, r.err.join("\n"));
    assert.equal(
      read(p.personaConfigFile),
      `# FUSHI persona config (example)
schemaVersion: 1
packs: [git, knowledge, acme]
sessions:
  # the hosts this organisation runs
  internalHosts:
    - corp.example # the apex
    - wiki.corp.example
  docHosts: [docs.example.com]
research:
  enabled: false
company:
  # v0.3.2's name
  domains: [example-corp.test]
logs:
  maxMiB: 20 # bigger logs
`,
    );
    assert.equal(
      read(p.aclFile),
      ACL.replace("# who FUSHI answers\n", "# who FUSHI answers\nschemaVersion: 1\n"),
    );
    // The backups: the bytes as they were, the files' own mode, named for the time.
    assert.deepEqual(backups(p), [
      "acl.yaml.pre-migrate-20261122T101500Z.bak",
      "config.yaml.pre-migrate-20261122T101500Z.bak",
    ]);
    assert.equal(read(backupName(p.personaConfigFile, NOW)), CONFIG);
    assert.equal(read(backupName(p.aclFile, NOW)), ACL);
    for (const f of [p.personaConfigFile, p.aclFile, backupName(p.aclFile, NOW)])
      assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.deepEqual(r.out, [
      `config.yaml rewritten: move \`research.companyDomains\` to \`company.domains\`; rename \`sessions.companyHosts\` to \`sessions.internalHosts\`; add \`schemaVersion: 1\`. Backup: ${backupName(p.personaConfigFile, NOW)}`,
      `acl.yaml rewritten: add \`schemaVersion: 1\`. Backup: ${backupName(p.aclFile, NOW)}`,
      "A running fushid reads them live. A release from before config schema versions refuses these files: before going back to one, put each backup back over its file.",
    ]);
  });

  it("the migrated files load to the same config and ACL, with no old names left", async () => {
    const p = persona();
    const before = loadConfig(p, { adapters: LARK_ADAPTERS });
    assert.equal(renamedConfigKeys(before.persona).length, 1);
    await migrate(p);
    const after = loadConfig(p, { adapters: LARK_ADAPTERS });
    assert.deepEqual(renamedConfigKeys(after.persona), []);
    assert.equal(after.persona.research.companyDomains, undefined);
    assert.equal(after.persona.sessions.companyHosts, undefined);
    assert.deepEqual(after.persona.sessions.internalHosts, before.persona.sessions.internalHosts);
    assert.deepEqual(after.persona.company.domains, before.persona.company.domains);
    const { schemaVersion: _, ...acl } = after.acl;
    assert.deepEqual(acl, before.acl);
  });

  it("is idempotent: a second run changes nothing and writes no backup", async () => {
    const p = persona();
    await migrate(p);
    const [config, acl, bak] = [read(p.personaConfigFile), read(p.aclFile), backups(p)];
    const again = await migrate(p);
    assert.equal(again.code, 0);
    assert.deepEqual(again.out, [
      "config.yaml: already the current shape, nothing to change",
      "acl.yaml: already the current shape, nothing to change",
    ]);
    assert.deepEqual([read(p.personaConfigFile), read(p.aclFile), backups(p)], [config, acl, bak]);
  });

  it("--dry-run prints the diff and writes nothing", async () => {
    const p = persona(
      "packs: [git, knowledge]   # the bundled two\nsessions:\n  companyHosts: [corp.example]\n",
    );
    const r = await migrate(p, "--dry-run");
    assert.equal(r.code, 0);
    assert.deepEqual(r.out, [
      "config.yaml would change: rename `sessions.companyHosts` to `sessions.internalHosts`; add `schemaVersion: 1`",
      `--- ${p.personaConfigFile}`,
      `+++ ${p.personaConfigFile} (migrated)`,
      "@@ -1,3 +1,4 @@",
      "+schemaVersion: 1",
      " packs: [git, knowledge]   # the bundled two",
      " sessions:",
      "-  companyHosts: [corp.example]",
      "+  internalHosts: [corp.example]",
      "acl.yaml would change: add `schemaVersion: 1`",
      `--- ${p.aclFile}`,
      `+++ ${p.aclFile} (migrated)`,
      "@@ -1,4 +1,5 @@",
      " # who FUSHI answers",
      "+schemaVersion: 1",
      ' owner: { id: "lark:owner", tenantId: "lark:t1" }',
      " chats:",
      '   - { id: "lark:team", kind: team, mode: mention, answer: everyone } # the team group',
      "Dry run: nothing written. Without --dry-run, each file is written with a backup beside it.",
    ]);
    assert.equal(read(p.aclFile), ACL);
    assert.deepEqual(backups(p), []);
  });

  it("renames merge into a new key already there, each entry once, in the loader's order", () => {
    const p = persona(
      [
        "sessions:",
        "  internalHosts: [corp.example]",
        "  companyHosts:",
        "    - corp.example",
        "    - git.corp.example # the code host",
        "company:",
        "  domains: [example-corp.test]",
        "research:",
        "  companyDomains: [example-corp.test, example-other.test]",
        "",
      ].join("\n"),
    );
    const before = PersonaConfig.parse(loadConfig(p, { adapters: LARK_ADAPTERS }).persona);
    const [config] = planMigration(p);
    assert.equal(config?.state, "changes");
    assert.equal(
      config?.after,
      [
        "schemaVersion: 1",
        "sessions:",
        "  internalHosts:",
        "    - corp.example",
        "    - git.corp.example # the code host",
        "company:",
        "  domains: [example-corp.test, example-other.test]",
        "",
      ].join("\n"),
    );
    writeFileSync(p.personaConfigFile, config?.after ?? "");
    const after = loadConfig(p, { adapters: LARK_ADAPTERS }).persona;
    assert.deepEqual(after.sessions.internalHosts, before.sessions.internalHosts);
    assert.deepEqual(after.company.domains, before.company.domains);
  });

  it("company without domains gets them; an empty or missing file is fine", () => {
    const [c1] = planMigration(
      persona("company: {}\nresearch:\n  enabled: true\n  companyDomains: [a.test]\n"),
    );
    assert.equal(c1?.after, "schemaVersion: 1\ncompany:\n  domains: [a.test]\nresearch:\n  enabled: true\n");
    const [empty] = planMigration(persona(""));
    assert.equal(empty?.after, "schemaVersion: 1\n");
    const [missing, acl] = planMigration(persona(null));
    assert.equal(missing?.state, "missing");
    assert.equal(acl?.state, "changes");
  });

  it("refuses a newer or broken file, writing neither", async () => {
    const newer = persona("schemaVersion: 2\nsomethingNew: 1\n");
    const r = await migrate(newer);
    assert.equal(r.code, 1);
    assert.deepEqual(r.err, [
      "config.yaml has schemaVersion 2, newer than this FUSHI reads (schemaVersion 1 only): it needs a FUSHI that reads schemaVersion 2; upgrade FUSHI to a release that reads it, or, going back to this release, put back the backup `fushi config migrate` left beside the file. Nothing written.",
    ]);
    assert.equal(read(newer.aclFile), ACL, "the ACL waits too");
    const broken = persona("sessions:\n  internalHosts: nope\n");
    const b = await migrate(broken);
    assert.equal(b.code, 1);
    assert.match(
      b.err[0] ?? "",
      /^config\.yaml: it doesn't load now \(sessions\.internalHosts: .*fix it first/,
    );
    assert.deepEqual(backups(broken), []);
  });

  it("refuses to write while an upgrade waits in next or runs on trial; the dry run still shows it", async () => {
    const p = persona();
    const app = join(p.home, "app");
    mkdirSync(join(app, "slot-new"), { recursive: true });
    setLink(app, "next", join(app, "slot-new"));
    assert.match(upgradeGuard(p.home) ?? "", /^an upgrade is waiting to start/);
    const r = await migrate(p);
    assert.equal(r.code, 1);
    assert.match(r.err[0] ?? "", /^Not now: an upgrade is waiting to start .*Nothing written\.$/);
    const dry = await migrate(p, "--dry-run");
    assert.equal(dry.code, 0);
    assert.match(
      dry.out.at(-1) ?? "",
      /^Dry run: nothing written\. Writing is refused now: an upgrade is waiting/,
    );
    assert.equal(read(p.personaConfigFile), CONFIG);

    const t = persona();
    const state = {
      id: "u1",
      state: "trial" as const,
      from: { commit: "a".repeat(40), version: "v0.6.0" },
      to: { tag: "v0.7.0", commit: "b".repeat(40), version: "v0.7.0", slot: join(t.home, "app", "b") },
      direction: "up" as const,
      mode: "now" as const,
      switchedAt: "2026-11-22T10:00:00Z",
    };
    writeState(t.home, state);
    const tr = await migrate(t);
    assert.equal(tr.code, 1);
    assert.match(
      tr.err[0] ?? "",
      /^Not now: v0\.7\.0 is on trial \(upgrade u1\), not promoted yet: if the trial doesn't confirm, v0\.6\.0 runs again/,
    );
    // Promoted: migrate goes ahead.
    writeState(t.home, { ...state, state: "promoted" });
    assert.equal((await migrate(t)).code, 0);
    assert.equal(backups(t).length, 2);
  });

  it("keeps a file's own mode and never overwrites an earlier backup", async () => {
    const p = persona();
    chmodSync(p.aclFile, 0o640);
    writeFileSync(backupName(p.aclFile, NOW), "an earlier backup\n");
    await migrate(p);
    assert.equal(statSync(p.aclFile).mode & 0o777, 0o640);
    assert.equal(read(backupName(p.aclFile, NOW)), "an earlier backup\n");
    assert.equal(read(backupName(p.aclFile, NOW).replace(/\.bak$/, "-1.bak")), ACL);
  });
});

describe("fushi doctor: the config files' schemaVersion", () => {
  it("FAILs a newer file by name (fushid then won't start); says nothing for files it reads", () => {
    const env = (p: Paths) => ({
      ...cliEnv(p),
      runtime: { home: p.home, persona: p.persona, socketFile: p.socketFile, registryFile: p.registryFile },
    });
    assert.deepEqual(configVersionChecks(env(persona())), []);
    const p = persona("schemaVersion: 2\n", `schemaVersion: 1\n${ACL}`);
    assert.deepEqual(configVersionChecks(env(p)), [
      {
        name: "config files",
        level: "FAIL",
        detail: `${p.personaConfigFile} has schemaVersion 2, newer than this FUSHI reads (schemaVersion 1 only): it needs a FUSHI that reads schemaVersion 2; upgrade FUSHI to a release that reads it, or, going back to this release, put back the backup \`fushi config migrate\` left beside the file`,
      },
    ]);
  });
});

describe("unifiedDiff", () => {
  it("hunks with three lines of context; nothing for equal texts", () => {
    const a = Array.from({ length: 12 }, (_, i) => `l${i}`).join("\n");
    const b = a.replace("l1\n", "l1\nnew\n").replace("l10", "L10");
    assert.deepEqual(unifiedDiff(a, a, "a", "b"), []);
    assert.deepEqual(unifiedDiff(a, b, "a", "b"), [
      "--- a",
      "+++ b",
      "@@ -1,5 +1,6 @@",
      " l0",
      " l1",
      "+new",
      " l2",
      " l3",
      " l4",
      "@@ -8,5 +9,5 @@",
      " l7",
      " l8",
      " l9",
      "-l10",
      "+L10",
      " l11",
    ]);
  });
});
