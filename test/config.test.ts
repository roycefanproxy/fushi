import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { checkInternalId } from "../src/core/config/ids.ts";
import { AclSource, ConfigError, loadConfig, resolvePaths } from "../src/core/config/load.ts";
import { setPersonaConfig, writeAcl } from "../src/core/config/write.ts";
import { UPSTREAM } from "../src/core/upgrade/upstream.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";

const GOOD_ACL = [
  "owner: { id: 'lark:owner', tenantId: 'lark:t1' }",
  "chats:",
  "  - { id: 'lark:oncall', kind: oncall, answer: everyone, mode: active }",
  "  - { id: 'lark:team', answer: ['lark:alice'], mode: mention }",
].join("\n");

function home(files: Record<string, string>, persona = true) {
  const root = mkdtempSync(join(tmpdir(), "fushi-cfg-"));
  if (persona) mkdirSync(join(root, "personas", "fushi"), { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  return resolvePaths(root, "fushi");
}

const withAcl = (acl: string, extra: Record<string, string> = {}) =>
  home({ "personas/fushi/acl.yaml": acl, ...extra });

const repos = (...lines: string[]) => withAcl(GOOD_ACL, { "repos.yaml": ["repos:", ...lines].join("\n") });

describe("loadConfig", () => {
  it("loads a valid ACL and defaults the repo registry", () => {
    const cfg = loadConfig(withAcl(GOOD_ACL), { adapters: LARK_ADAPTERS });
    assert.equal(cfg.acl.owner.id, "lark:owner");
    assert.equal(cfg.acl.chats[0]?.allowExternalMembers, false);
    assert.equal(cfg.acl.chats[0]?.kind, "oncall");
    assert.equal(cfg.acl.chats[1]?.kind, "team");
    assert.deepEqual(cfg.repos.repos, []);
  });

  it("upgrade.github names FUSHI's GitHub repo; an old upgrade.repo still loads (unused)", () => {
    const load = (yaml: string) =>
      loadConfig(withAcl(GOOD_ACL, { "personas/fushi/config.yaml": yaml }), { adapters: LARK_ADAPTERS })
        .persona.upgrade;
    assert.deepEqual(load("upgrade:\n  github: someone/fork\n"), { github: "someone/fork" });
    assert.deepEqual(load("upgrade:\n  repo: fushi\n"), { github: UPSTREAM, repo: "fushi" });
    assert.throws(() => load("upgrade:\n  github: not a repo\n"), /a GitHub repo, owner\/name/);
  });

  it("defaults the persona config: the history read at start looks back 24 h, at most 200 per chat", () => {
    assert.deepEqual(loadConfig(withAcl(GOOD_ACL), { adapters: LARK_ADAPTERS }).persona, {
      logins: [],
      process: { env: { include: [], exclude: [] } },
      logs: { maxMiB: 10, keep: 5 },
      // Safeguards §5: the researcher is off until turned on with your organisation's domains (`company.domains`).
      research: { enabled: false, internalNetwork: true },
      company: { domains: [] },
      evals: { record: true },
      // Tool health: calls of tools FUSHI can't otherwise diagnose are watched (owner decision 2026-12-10).
      toolHealth: { captureCalls: true },
      upgrade: { github: UPSTREAM },
      backfill: { lookBackHours: 24, maxMessagesPerChat: 200 },
      alerts: { pollSeconds: 60 },
      packs: ["git", "knowledge"],
      packSources: {},
      skills: { sources: {}, checkEveryHours: 24 },
      sessions: {
        internalHosts: [],
        publicDocHosts: [],
        docHosts: [],
        hostKinds: { private: [], multiTenant: [], credentialed: [] },
        env: { pass: [] },
        // Owner decision 2026-12-13: a marked DM restarts restricted unless the owner chose `keep`.
        ownerDm: { whenMarked: "restrict", credentialsWhenMarked: "locked" },
        maxRunningTurns: 6,
        maxCodingTurns: 4,
        maxCodingSessions: 6,
        maxWarmProcesses: 8,
        warmMinutes: 30,
        backgroundLimitMinutes: 15,
        styleEntryMaxChars: 300,
        trustedFolders: [],
        followUps: { owner: true, group: true, coding: true },
        followUpCap: { dm: 5, group: 3 },
        bashTimeoutSeconds: { owner: 120, coding: 600 },
      },
      voice: { on: true, stickers: true },
      routing: {
        maxOpenEpisodes: 20,
        maxTopics: 20,
        episodeIdleDays: 7,
        activeWindowMinutes: 15,
        askWindowDmMinutes: 2,
        askWindowGroupMinutes: 5,
        chatWindowMinutes: 30,
        modelTimeoutMs: 8000,
        alertEpisodesPerHour: 5,
      },
      coding: { diskPauseGiB: 20, diskResumeGiB: 30, idleCardDays: 7, idleCloseDays: 3, mrCheckMinutes: 10 },
      topics: { autoPerHour: 3, suggestPerDay: 3, archiveAfterDays: 14, nudgeAfterDays: 30 },
      replies: {
        overlapLines: 3,
        overlapMinChars: 8,
        minGapMs: 1500,
        progressAfterMs: 20000,
        maxRewrites: 2,
        resendWithinMinutes: 60,
        identifierPatterns: [],
      },
    });
    const set = withAcl(GOOD_ACL, { "personas/fushi/config.yaml": "backfill: { lookBackHours: 6 }" });
    assert.deepEqual(loadConfig(set, { adapters: LARK_ADAPTERS }).persona.backfill, {
      lookBackHours: 6,
      maxMessagesPerChat: 200,
    });
    const warm = withAcl(GOOD_ACL, { "personas/fushi/config.yaml": "sessions: { warmMinutes: 240 }" });
    assert.equal(loadConfig(warm, { adapters: LARK_ADAPTERS }).persona.sessions.warmMinutes, 240);
    for (const bad of [
      "backfill: { lookBackHours: 0 }",
      "backfill: { maxMessagesPerChat: 5000 }",
      "other: 1",
      "replies: { identifierPatterns: [{ name: x, regex: '(' }] }",
      "replies: { maxRewrites: 9 }",
      "sessions: { warmMinutes: 0 }",
      "sessions: { warmMinutes: 241 }",
      "sessions: { warmMinutes: 1.5 }",
    ]) {
      assert.throws(
        () =>
          loadConfig(withAcl(GOOD_ACL, { "personas/fushi/config.yaml": bad }), { adapters: LARK_ADAPTERS }),
        ConfigError,
      );
    }
  });

  it("resolves repo entries: defaults, ~ expansion, FUSHI's repo memory folder", () => {
    const p = repos(
      "  - id: mono",
      "    gitDir: ~/src/mono/.git",
      "    defaultBranch: master",
      "    worktreeDir: /src/mono/.worktrees",
      "    allow: code",
      "  - { id: docs, gitDir: /src/docs/.git, defaultBranch: main, worktreeDir: /w, allow: read,",
      "      branchPrefix: bot/, readOwnerMemory: true }",
    );
    const [mono, docs] = loadConfig(p, { adapters: LARK_ADAPTERS }).repos.repos;
    assert.equal(mono?.gitDir, join(homedir(), "src/mono/.git"));
    assert.equal(mono?.branchPrefix, "fushi/");
    assert.equal(mono?.readOwnerMemory, false);
    assert.equal(mono?.memoryDir, join(p.personaDir, "repos", "mono", "memory"));
    assert.equal(docs?.branchPrefix, "bot/");
    assert.equal(docs?.readOwnerMemory, true);
  });

  const repo = (over: string) =>
    `  - { id: m, gitDir: /a/.git, defaultBranch: m, worktreeDir: /w, allow: read${over} }`;
  const failures: Array<[string, () => ReturnType<typeof resolvePaths>]> = [
    ["no persona folder", () => home({}, false)],
    ["no ACL", () => home({})],
    ["an empty ACL file", () => withAcl("")],
    ["unparsable YAML", () => withAcl("owner: [")],
    ["an unknown field", () => withAcl(`${GOOD_ACL}\nsurprise: true\n`)],
    ["an unprefixed owner", () => withAcl("owner: { id: owner, tenantId: 'lark:t1' }")],
    ["an unprefixed tenant", () => withAcl("owner: { id: 'lark:o', tenantId: t1 }")],
    ["an unknown adapter prefix", () => withAcl("owner: { id: 'slack:o', tenantId: 'lark:t1' }")],
    ["an unprefixed chat", () => withAcl(GOOD_ACL.replace("'lark:oncall'", "oncall"))],
    ["an unprefixed person in answer", () => withAcl(GOOD_ACL.replace("'lark:alice'", "alice"))],
    ["an empty platform ID", () => withAcl(GOOD_ACL.replace("'lark:alice'", "'lark:'"))],
    ["whitespace in an ID", () => withAcl(GOOD_ACL.replace("'lark:alice'", "'lark:al ice'"))],
    [
      "a duplicate chat",
      () => withAcl(`${GOOD_ACL}\n  - { id: 'lark:oncall', kind: oncall, answer: everyone, mode: active }`),
    ],
    [
      "a DM in the allowlist",
      () => withAcl(GOOD_ACL.replace("kind: oncall, answer: every", "kind: dm, answer: every")),
    ],
    [
      "an unknown group kind",
      () => withAcl(GOOD_ACL.replace("kind: oncall, answer: every", "kind: incident, answer: every")),
    ],
    [
      "the old group kind literal",
      () => withAcl(GOOD_ACL.replace("kind: oncall, answer: every", "kind: group, answer: every")),
    ],
    ["a relative repo path", () => repos(repo("").replace("/a/.git", "src/.git"))],
    ["a duplicate repo", () => repos(repo(""), repo(""))],
    ["a bad repo id", () => repos(repo("").replace("id: m", "id: ../x"))],
    ["an unknown repo use", () => repos(repo("").replace("allow: read", "allow: write"))],
    ["a bad branch prefix", () => repos(repo(", branchPrefix: 'a b'"))],
    ["an unknown repo field", () => repos(repo(", memoryDir: /tmp"))],
  ];
  for (const [name, make] of failures) {
    it(`fails closed on ${name}`, () => {
      assert.throws(() => loadConfig(make(), { adapters: LARK_ADAPTERS }), ConfigError);
    });
  }

  it("loads alert sources, defaulting to none", () => {
    assert.deepEqual(loadConfig(withAcl(GOOD_ACL), { adapters: LARK_ADAPTERS }).acl.alertSources, []);
    const acl = loadConfig(
      withAcl(
        `${GOOD_ACL}\nalertSources:\n  - { id: 'lark:alerts', chats: ['lark:oncall'] }\n  - { id: 'lark:ci', chats: all }`,
      ),
      { adapters: LARK_ADAPTERS },
    ).acl;
    assert.deepEqual(acl.alertSources, [
      { id: "lark:alerts", chats: ["lark:oncall"] },
      { id: "lark:ci", chats: "all" },
    ]);
  });

  const alerts = (...entries: string[]) => withAcl(`${GOOD_ACL}\nalertSources:\n${entries.join("\n")}`);
  const alertFailures: Array<[string, () => ReturnType<typeof resolvePaths>]> = [
    ["an unprefixed alert source", () => alerts("  - { id: alerts, chats: all }")],
    ["an alert source with an unknown adapter", () => alerts("  - { id: 'slack:alerts', chats: all }")],
    ["an alert source with no chats", () => alerts("  - { id: 'lark:alerts' }")],
    ["an alert source with an empty chat list", () => alerts("  - { id: 'lark:alerts', chats: [] }")],
    ["an alert source with chats: everyone", () => alerts("  - { id: 'lark:alerts', chats: everyone }")],
    [
      "an alert source in an unlisted chat",
      () => alerts("  - { id: 'lark:alerts', chats: ['lark:random'] }"),
    ],
    ["an unprefixed alert-source chat", () => alerts("  - { id: 'lark:alerts', chats: [oncall] }")],
    [
      "a chat named twice for one alert source",
      () => alerts("  - { id: 'lark:alerts', chats: ['lark:oncall', 'lark:oncall'] }"),
    ],
    [
      "a duplicate alert source",
      () =>
        alerts("  - { id: 'lark:alerts', chats: all }", "  - { id: 'lark:alerts', chats: ['lark:team'] }"),
    ],
    ["the owner as an alert source", () => alerts("  - { id: 'lark:owner', chats: all }")],
    [
      "an unknown alert-source field",
      () => alerts("  - { id: 'lark:alerts', chats: all, canCommand: true }"),
    ],
  ];
  for (const [name, make] of alertFailures) {
    it(`fails closed on ${name}`, () => {
      assert.throws(() => loadConfig(make(), { adapters: LARK_ADAPTERS }), ConfigError);
    });
  }

  it("accepts another adapter's prefix only when that adapter is known", () => {
    const p = withAcl("owner: { id: 'fake:o', tenantId: 'fake:t' }");
    assert.throws(() => loadConfig(p, { adapters: LARK_ADAPTERS }), ConfigError);
    assert.equal(loadConfig(p, { adapters: ["lark", "fake"] }).acl.owner.id, "fake:o");
  });

  it("refuses an invalid persona id", () => {
    assert.throws(() => resolvePaths("/tmp/x", "../evil"), ConfigError);
  });
});

describe("internal IDs", () => {
  it("only `lark:<non-space>` passes", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.string().map((s) => `lark:${s}`),
        ),
        (s) => {
          // biome-ignore lint/suspicious/noControlCharactersInRegex: the property is about control characters.
          const expected = /^lark:\S+$/.test(s) && s.length <= 256 && !/[\u0000-\u001f\u007f]/.test(s);
          return checkInternalId(s, LARK_ADAPTERS).ok === expected;
        },
      ),
    );
  });

  it("says why an ID is refused", () => {
    const reason = (s: string) => {
      const r = checkInternalId(s, LARK_ADAPTERS);
      return r.ok ? "" : r.reason;
    };
    assert.match(reason("abc"), /no adapter prefix/);
    assert.match(reason("slack:abc"), /unknown adapter prefix "slack"/);
  });
});

describe("AclSource: hot reload", () => {
  it("swaps in a valid edit, keeps the last good ACL on a bad one, and reports it once", () => {
    const p = withAcl(GOOD_ACL);
    const bad: string[] = [];
    const src = new AclSource(p.aclFile, {
      adapters: LARK_ADAPTERS,
      onAclInvalid: (e) => bad.push(e.message),
    });
    assert.equal(src.current().chats.length, 2);

    const edit = (body: string, t: number) => {
      writeFileSync(p.aclFile, body);
      utimesSync(p.aclFile, t, t);
    };
    edit("owner: { id: owner, tenantId: t1 }\n", 2_000_000_000);
    assert.equal(src.current().chats.length, 2);
    assert.equal(src.current().chats.length, 2);
    assert.equal(bad.length, 1);

    edit(GOOD_ACL.split("\n").slice(0, 3).join("\n"), 2_000_000_100);
    assert.equal(src.current().chats.length, 1);
    assert.equal(bad.length, 1);
  });

  it("fails closed when there is no valid ACL at startup", () => {
    const p = withAcl("owner: { id: owner, tenantId: t1 }\n");
    assert.throws(() => new AclSource(p.aclFile, { adapters: LARK_ADAPTERS }), ConfigError);
  });
});

describe("schemaVersion in config.yaml and acl.yaml (genericity plan §5.1)", () => {
  const newer = (file: string) =>
    `${file} has schemaVersion 2, newer than this FUSHI reads (schemaVersion 1 only): it needs a FUSHI that reads schemaVersion 2; upgrade FUSHI to a release that reads it, or, going back to this release, put back the backup \`fushi config migrate\` left beside the file`;

  it("absent reads as 1: both files load as they are; 1 loads the same", () => {
    const absent = loadConfig(withAcl(GOOD_ACL, { "personas/fushi/config.yaml": "packs: [git]\n" }), {
      adapters: LARK_ADAPTERS,
    });
    const one = loadConfig(
      withAcl(`schemaVersion: 1\n${GOOD_ACL}`, {
        "personas/fushi/config.yaml": "schemaVersion: 1\npacks: [git]\n",
      }),
      { adapters: LARK_ADAPTERS },
    );
    assert.equal(absent.persona.schemaVersion, undefined);
    assert.equal(one.persona.schemaVersion, 1);
    assert.equal(one.acl.schemaVersion, 1);
    const { schemaVersion: _p, ...persona } = one.persona;
    const { schemaVersion: _a, ...acl } = one.acl;
    assert.deepEqual(persona, absent.persona);
    assert.deepEqual(acl, absent.acl);
  });

  it("a newer version is refused, naming it, before a key of that version could fail first", () => {
    const cfg = withAcl(GOOD_ACL, { "personas/fushi/config.yaml": "schemaVersion: 2\nsomethingNew: true\n" });
    assert.throws(() => loadConfig(cfg, { adapters: LARK_ADAPTERS }), {
      name: "ConfigError",
      message: newer(cfg.personaConfigFile),
    });
    const acl = withAcl(`schemaVersion: 2\n${GOOD_ACL}\ntiers: []\n`);
    assert.throws(() => loadConfig(acl, { adapters: LARK_ADAPTERS }), {
      name: "ConfigError",
      message: newer(acl.aclFile),
    });
    const odd = withAcl(GOOD_ACL, { "personas/fushi/config.yaml": "schemaVersion: one\n" });
    assert.throws(() => loadConfig(odd, { adapters: LARK_ADAPTERS }), /schemaVersion must be a whole number/);
  });

  it("an ACL edit to a newer version keeps the last good ACL and says why", () => {
    const p = withAcl(GOOD_ACL);
    const bad: string[] = [];
    const src = new AclSource(p.aclFile, {
      adapters: LARK_ADAPTERS,
      onAclInvalid: (e) => bad.push(e.message),
    });
    writeFileSync(p.aclFile, `schemaVersion: 2\n${GOOD_ACL}`);
    utimesSync(p.aclFile, 2_000_000_000, 2_000_000_000);
    assert.equal(src.current().chats.length, 2);
    assert.deepEqual(bad, [newer(p.aclFile)]);
  });

  it("fushid's own writes refuse a newer file and leave it as it is", () => {
    const p = withAcl(`schemaVersion: 2\n${GOOD_ACL}`, {
      "personas/fushi/config.yaml": "schemaVersion: 2\n",
    });
    assert.throws(() => setPersonaConfig(p.personaConfigFile, ["voice", "on"], true), {
      name: "ConfigWriteRefused",
      message: newer("config.yaml"),
    });
    assert.throws(
      () => writeAcl(p.aclFile, { op: "kind", chatId: "lark:team", kind: "oncall" }, LARK_ADAPTERS),
      { name: "ConfigWriteRefused", message: newer("acl.yaml") },
    );
    assert.equal(readFileSync(p.personaConfigFile, "utf8"), "schemaVersion: 2\n");
    assert.equal(readFileSync(p.aclFile, "utf8"), `schemaVersion: 2\n${GOOD_ACL}`);
  });
});
