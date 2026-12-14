// FUSHI changes a pack on the owner's tap (owner decision 2026-12-11): an owner DM session's
// `pack_request change` proposes typed operations on a pack's tools.yaml (a tool by its name), policy.yaml or
// pack.yaml; fushid plans them read-only on the source's files (comments and order kept), bumps the version,
// and shows ONE card: the diff of the source's files and the install's own field-by-field changes and
// warnings. The tap writes the edit into the source folder (each file backed up beside it), then installs it
// as an install's tap does; a trial that fails rolls both back. The session never writes the source.
// Against temp packs, the real loader, and the session manager on the fake Agent SDK.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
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
import { ApprovalDesk } from "../src/core/approvals/desk.ts";
import { PersonaConfig } from "../src/core/config/schema.ts";
import {
  type ConfigChangeRecord,
  ConfigTrial,
  changeRecordFile,
  readChangeRecord,
  rollbackAtStart,
} from "../src/core/config/trial.ts";
import { bumpPatch, keepLayout } from "../src/core/packs/change.ts";
import {
  asPackRequest,
  DETAIL_TO_OWNER,
  type PackRequestInput,
  PackRequests,
  packRecordKey,
  packRequestKey,
} from "../src/core/packs/install.ts";
import { loadPacks, packDirHash } from "../src/core/packs/load.ts";
import type { RefusalDetail } from "../src/core/packs/refusal-notice.ts";
import type { SnapshotInfo } from "../src/core/packs/sources.ts";
import { getSession, type SessionRow } from "../src/core/registry/index.ts";
import { packPinned, packRefusal } from "../src/core/sessions/manager-packs.ts";
import type { Live } from "../src/core/sessions/manager-types.ts";
import { FUSHI_TOOLS, JOB_RUN_EXCLUDED } from "../src/core/sessions/profiles.ts";
import { OWNER_RULES } from "../src/core/sessions/prompt.ts";
import { success, until } from "./support/fake-sdk.ts";
import { acmeFiles, BUNDLED, IDENTIFIERS, writePack } from "./support/packs.ts";
import { DM, dm, grp, type Harness, harness, OWNER, restarted, started } from "./support/sessions-world.ts";

const TOOL = "mcp__fushi__pack_request";
const KEY = packRecordKey(Buffer.alloc(32, 7));
const reserved = new Set(Object.values(FUSHI_TOOLS).flat());
const STATS = "skills/metrics/tools.yaml";
const WHO = { approvalId: "a1", sessionId: "s1" };

/** The owner's own fix: the stats tool reaches the Keychain. */
const KEYCHAIN = [{ op: "set", tool: "acme_stats", path: ["keychain"], value: true }];
const change = (ops: unknown[], pack = "acme"): PackRequestInput => {
  const r = asPackRequest({ action: "change", pack, ops });
  assert.ok(!("refused" in r), JSON.stringify(r));
  return r;
};

function world(
  o: {
    /** The source's files (default: acme as installed). */
    source?: Record<string, string>;
    installed?: Record<string, string> | null;
    sources?: (sourceDir: string) => Record<string, unknown>;
    skills?: Record<string, unknown>;
    snapshot?: (id: string) => SnapshotInfo | undefined;
    /** The source folder is inside a git checkout (a `.git` folder above it). */
    git?: boolean;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "fushi-pc-"));
  const packsDir = join(home, "packs");
  const personaDir = join(home, "personas", "fushi");
  const backupsDir = join(home, "backups", "packs");
  mkdirSync(packsDir, { recursive: true });
  mkdirSync(personaDir, { recursive: true });
  const srcRoot = join(home, "src");
  mkdirSync(srcRoot, { recursive: true });
  if (o.git) mkdirSync(join(srcRoot, ".git"));
  const sourceDir = writePack(srcRoot, "acme", o.source ?? acmeFiles());
  if (o.installed !== null) writePack(packsDir, "acme", o.installed ?? o.source ?? acmeFiles());
  const config = PersonaConfig.parse({
    packs: ["git", "knowledge", "acme"],
    packSources: o.sources?.(sourceDir) ?? { acme: { dir: sourceDir } },
    ...(o.skills ? { skills: { sources: o.skills } } : {}),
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
  const restarts: ConfigChangeRecord[] = [];
  const told: RefusalDetail[] = [];
  const requests = new PackRequests({
    homeDir: packsDir,
    backupsDir,
    personaDir,
    config: () => config,
    snapshot: o.snapshot ?? (() => undefined),
    load: (name, dir) => load({ name, dir }),
    live: () => load(),
    sourceLimits: () => ({ home: join(home, "home"), inside: [packsDir, join(home, "backups")] }),
    recordKey: () => KEY,
    restart: (r) => restarts.push(r),
    tellOwner: (r) => {
      told.push(r);
      return true;
    },
    now: () => new Date("2026-12-11T10:00:00Z"),
  });
  return { home, srcRoot, packsDir, personaDir, backupsDir, sourceDir, requests, restarts, told, load };
}

const read = (dir: string, rel: string) => readFileSync(join(dir, rel), "utf8");

/** acme with a tools.yaml whose acme_b shares acme_a's hosts through a YAML alias (`&h`, `*h`). */
function aliased(): Record<string, string> {
  const f = acmeFiles();
  f["tools.yaml"] = [
    "tools:",
    "  - name: acme_a",
    "    description: A.",
    "    command: [metrics-cli, a]",
    "    timeoutMs: 1000",
    "    cap: { bytes: 1000, lines: 10 }",
    "    dataClass: aggregate",
    "    profiles: [owner]",
    "    hosts: &h [a.example.com]",
    "  - name: acme_b",
    "    description: B.",
    "    command: [metrics-cli, b]",
    "    timeoutMs: 1000",
    "    cap: { bytes: 1000, lines: 10 }",
    "    dataClass: aggregate",
    "    profiles: [owner]",
    "    hosts: *h",
    "",
  ].join("\n");
  return f;
}

/** What the YAML library says of an alias left without its node: it names the source's anchor. */
const YAML_ALIAS_ERROR = /Unresolved alias|anchor must be set/;

/** A guard's decision that must come at once (a refusal): a held card would wait for a tap that never comes. */
function soon<T>(p: Promise<T>, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error("the guard held the call instead of refusing it")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

describe("pack change: the card, the tap, the reload", () => {
  it("adds keychain: true to a tool: one card with the diff and the Keychain warning; the tap edits, bumps, installs", async () => {
    const w = world();
    const before = read(w.sourceDir, STATS);
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok, !p.ok ? p.reason : "");
    const card = p.plan.shown;
    assert.equal(card.kind, "pack_request");
    assert.equal(card.title, "Change pack acme? It widens what FUSHI can do");
    assert.equal(card.run, "Apply");
    // The audit keeps key paths and versions only.
    assert.equal(card.summary, "pack acme: set tools[acme_stats].keychain; version 2.3.0 → 2.3.1");
    const d = card.detail;
    assert.match(d, /^pack acme: set tools\[acme_stats\]\.keychain; version 2\.3\.0 → 2\.3\.1 \(FUSHI bumps/);
    assert.match(d, /\*\*The edit to its source\*\* \(folder `[^`]*\/src\/acme`\):/);
    assert.match(d, /`skills\/metrics\/tools\.yaml` \(\+1 −0\):\n```\n@@ line 14\n\+ {4}keychain: true\n```/);
    assert.match(d, /`pack\.yaml` \(\+1 −1\):\n```\n@@ line 3\n-version: 2\.3\.0\n\+version: 2\.3\.1\n```/);
    // Then the install's own card: the Keychain widening keeps its warning, the tool's changed lines.
    assert.match(
      d,
      /\*\*Then FUSHI installs the result:\*\*\npack acme: 2\.3\.0 → 2\.3\.1; 0 new, 1 changed, 0 removed tools; 2 files/,
    );
    assert.match(d, /⚠ Tool `acme_stats` may reach the login Keychain/);
    assert.match(
      d,
      /\*\*Changed tool `acme_stats`\*\*\n```\n\+ keychain: yes \(it reaches the login Keychain/,
    );
    assert.doesNotMatch(d, /already differed/);
    assert.match(p.plan.reasons.join("\n"), /backed up beside it first.*dot-file/);
    assert.match(p.plan.reasons.join("\n"), /the edit in the source folder is undone/);
    const input = p.plan.input;
    assert.equal(input.action, "change");
    assert.deepEqual(Object.keys(input.pinned).sort(), ["candidate", "installed", "source"]);
    assert.equal(input.pinned.source, packDirHash(w.sourceDir));
    // Planning wrote nothing.
    assert.equal(read(w.sourceDir, STATS), before);
    assert.deepEqual(readdirSync(join(w.sourceDir, "skills", "metrics")).sort(), ["SKILL.md", "tools.yaml"]);

    const ran = await w.requests.run(input, WHO);
    assert.equal(ran.ok, true, ran.text);
    assert.match(
      ran.text,
      /^Changed pack acme in its source folder `[^`]*\/src\/acme` \(2 files, each one's old copy kept beside it\) and installed 2\.3\.1 over 2\.3\.0/,
    );
    assert.doesNotMatch(ran.text, /uncommitted/);
    // The source: exactly the card's edit, each file backed up beside it as a dot-file.
    assert.equal(
      read(w.sourceDir, STATS),
      before.replace("    profiles: [owner, group]\n", "    profiles: [owner, group]\n    keychain: true\n"),
    );
    assert.match(read(w.sourceDir, "pack.yaml"), /^version: 2\.3\.1$/m);
    assert.equal(read(w.sourceDir, "skills/metrics/.tools.yaml.pre-change-20261211T100000Z.bak"), before);
    assert.match(read(w.sourceDir, ".pack.yaml.pre-change-20261211T100000Z.bak"), /^version: 2\.3\.0$/m);
    // Installed: what the source holds now (the backups are dot-files, outside every pack hash).
    assert.equal(packDirHash(join(w.packsDir, "acme")), packDirHash(w.sourceDir));
    assert.equal(packDirHash(join(w.packsDir, "acme")), input.pinned.candidate);
    const rec = readChangeRecord(changeRecordFile(w.personaDir));
    assert.equal(rec?.target, "pack");
    assert.equal(rec?.summary, "pack acme 2.3.0 → 2.3.1: set tools[acme_stats].keychain");
    assert.deepEqual(
      rec?.source?.files.map((f) => f.path),
      [STATS, "pack.yaml"],
    );
    assert.equal(w.restarts.length, 1);
    // The reload: the tool's manifest now has keychain.
    const reloaded = w.load().packs.find((x) => x.name === "acme");
    assert.equal(reloaded?.version, "2.3.1");
    assert.equal(reloaded?.tools.find((t) => t.name === "acme_stats")?.keychain, true);
    // Once: the same pinned input again changes nothing.
    const again = await w.requests.run(input, WHO);
    assert.equal(again.ok, false);
    assert.match(again.text, /^Not changed: nothing to change: the pack's source already says so/);
  });

  it("comments, order and flow style are kept in tools.yaml and policy.yaml; only the edit's lines change", async () => {
    const tools = [
      "# acme's metrics tools",
      "tools:",
      "  # the stats tool (owner: metrics team)",
      "  - name: acme_stats",
      "    profiles: [owner, group]   # who may call it",
      "    description: Error rate for one service.",
      "    command: [metrics-cli, query, '--service={service}']",
      "    args:",
      "      service: { type: pattern, regex: '[a-z0-9-]+', maxLen: 60 }",
      "    cap: { bytes: 65536, lines: 300 }",
      "    timeoutMs: 15000",
      "    dataClass: aggregate",
      "",
      "  # a second tool, after a blank line",
      "  - name: acme_trend",
      "    description: The trend.",
      '    command: ["metrics-cli", "trend"]',
      "    cap: { bytes: 65536, lines: 300 }",
      "    timeoutMs: 15000",
      "    dataClass: aggregate",
      "    profiles: [owner]",
      "",
    ].join("\n");
    const source: Record<string, string> = { ...acmeFiles(), [STATS]: tools };
    source["policy.yaml"] = `# the pack's policy\n${source["policy.yaml"]}`;
    const w = world({ source });
    const p = await w.requests.plan(
      change([
        { op: "set", tool: "acme_stats", path: ["keychain"], value: true },
        { op: "add", tool: "acme_trend", path: ["profiles"], value: "coding" },
        { op: "set", tool: "acme_stats", path: ["timeoutMs"], value: 20000 },
        {
          op: "add",
          file: "policy.yaml",
          path: ["id_patterns"],
          value: { name: "order", regex: "ORD-[0-9]{6}" },
        },
      ]),
    );
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    assert.equal(
      read(w.sourceDir, STATS),
      tools
        .replace(
          "    timeoutMs: 15000\n    dataClass: aggregate\n\n",
          "    timeoutMs: 20000\n    dataClass: aggregate\n    keychain: true\n\n",
        )
        .replace("    profiles: [owner]\n", "    profiles: [owner, coding]\n"),
    );
    const policy = read(w.sourceDir, "policy.yaml");
    assert.ok(policy.startsWith("# the pack's policy\nid_patterns:\n  - name: ticket\n"));
    assert.match(
      policy,
      /regex: 'TCK-\[0-9\]\{4,8\}'\n {2}- name: order\n {4}regex: ORD-\[0-9\]\{6\}\nperson_patterns:/,
    );
    // Everything else in policy.yaml as it was.
    assert.equal(policy.split("\n").length, (source["policy.yaml"] as string).split("\n").length + 2);
  });

  it("a source inside a git checkout: the card and the answer say FUSHI commits it there once the trial holds", async () => {
    const w = world({ git: true });
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.match(
      p.plan.shown.detail,
      /\*\*The edit to its source\*\* \(folder `[^`]*`; FUSHI will commit this in `src` once the trial holds\):/,
    );
    assert.match(p.plan.reasons.join("\n"), /FUSHI will commit this in src once the trial holds/);
    assert.doesNotMatch(p.plan.shown.detail, /uncommitted|never commits/);
    const ran = await w.requests.run(p.plan.input, WHO);
    assert.match(ran.text, /FUSHI commits the pack's files in `src`, a git checkout, once the trial holds\./);
    // The tap commits nothing: the checkout's git folder is untouched, and the record holds what to commit.
    assert.deepEqual(readdirSync(join(w.srcRoot, ".git")), []);
    const rec = readChangeRecord(changeRecordFile(w.personaDir));
    assert.equal(rec?.commit?.repo.endsWith("/src"), true);
    assert.equal(rec?.commit?.what, "set tools[acme_stats].keychain");
    // No backup beside the files in a checkout (2026-12-12): they are in FUSHI's own backups.
    assert.deepEqual(readdirSync(join(w.sourceDir, "skills", "metrics")).sort(), ["SKILL.md", "tools.yaml"]);
    assert.ok(existsSync(join(w.backupsDir, "acme", "source-20261211T100000Z", STATS)));
  });

  it("a source that already differed from the installed version: the card says the install brings that too", async () => {
    const installed = acmeFiles();
    const source = acmeFiles();
    source["knowledge/extra.md"] = "# Extra\n";
    const w = world({ source, installed });
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.match(
      p.plan.shown.detail,
      /⚠ The source already differed from the installed version before this edit/,
    );
    assert.match(p.plan.shown.detail, /^\+ knowledge\/extra\.md /m);
  });

  it("the version bump: a patch release; a pre-release becomes its release", () => {
    assert.equal(bumpPatch("2.3.0"), "2.3.1");
    assert.equal(bumpPatch("1.2.9"), "1.2.10");
    assert.equal(bumpPatch("2.4.0-rc.1"), "2.4.0");
    assert.equal(bumpPatch("1.0.99999999999999999999"), "1.0.100000000000000000000");
  });

  it("keepLayout: the original's bytes wherever the edit didn't reach", () => {
    const orig = "a: { x: 1 }\nb: [1, 2]\n# note\nc: 3";
    const r0 = "a: {x: 1}\nb: [1, 2]\n# note\nc: 3\n";
    const r1 = "a: {x: 1}\nb: [1, 2, 3]\n# note\nc: 3\n";
    assert.equal(keepLayout(orig, r0, r1), "a: { x: 1 }\nb: [1, 2, 3]\n# note\nc: 3");
    assert.equal(keepLayout(orig, r0, r0), orig);
  });
});

describe("pack change: refused before any card", () => {
  it("a file other than tools.yaml, policy.yaml and pack.yaml; a tool's name; pack.yaml's version", async () => {
    const refused = (ops: unknown[]) => {
      const r = asPackRequest({ action: "change", pack: "acme", ops });
      assert.ok("refused" in r, JSON.stringify(ops));
      return r.refused;
    };
    for (const file of ["skills/metrics/SKILL.md", "tools.yaml", "knowledge/index.md", "../x"])
      assert.match(
        refused([{ op: "set", file, path: ["x"], value: 1 }]),
        /^operation 1: `file` is pack\.yaml or policy\.yaml, and a tool's fields are named by `tool`\. FUSHI changes only a pack's tools\.yaml, policy\.yaml and pack\.yaml/,
      );
    assert.match(refused([{ op: "set", path: ["x"], value: 1 }]), /name a `tool` .* or a `file`/);
    assert.match(
      refused([{ op: "set", tool: "acme_stats", file: "pack.yaml", path: ["x"], value: 1 }]),
      /one of the two/,
    );
    assert.match(refused([{ op: "set", tool: "acme_stats", path: ["name"], value: "x" }]), /renaming a tool/);
    assert.match(
      refused([{ op: "set", file: "pack.yaml", path: ["version"], value: "9.9.9" }]),
      /fushid bumps the version itself/,
    );
    assert.match(refused([{ op: "set", tool: "acme_stats", path: ["0"], value: 1 }]), /no list positions/);
    assert.match(refused([]), /`change` needs `ops`/);
    // The guard: no card for any of them.
    const w = world();
    const hold = await packPinned({ audit: { write: () => {} }, packRequests: w.requests } as never, {
      action: "change",
      pack: "acme",
      ops: [{ op: "set", file: "run.sh", path: ["x"], value: 1 }],
    });
    assert.ok(hold && "refused" in hold);
    assert.match(hold.refused, /^not asked: operation 1: `file` is pack\.yaml or policy\.yaml/);
    // The key a tap is remembered by: the parsed request, canonical.
    assert.equal(
      packRequestKey({ ops: KEYCHAIN, pack: "acme", action: "change" }),
      packRequestKey({
        action: "change",
        pack: "acme",
        ops: [{ value: true, path: ["keychain"], tool: "acme_stats", op: "set" }],
      }),
    );
  });

  it("no registered source, a skills source, a source checkPackSource refuses", async () => {
    const none = world({ sources: () => ({}) });
    const a = await none.requests.plan(change(KEYCHAIN));
    assert.ok(!a.ok);
    assert.match(
      a.reason,
      /^pack acme has no source: config\.yaml's `packSources\.acme` registers one \(a `config_request`, on the owner's tap\)/,
    );
    const root = mkdtempSync(join(tmpdir(), "fushi-snap-"));
    writePack(join(root, "tree", "packs"), "acme", acmeFiles());
    const snap = { id: "team", commit: "0123456789abcdef0123", tree: join(root, "tree") } as SnapshotInfo;
    const skills = world({
      sources: () => ({ acme: { source: "team", path: "packs/acme" } }),
      skills: { team: { git: "https://example.com/team.git" } },
      snapshot: (id) => (id === "team" ? snap : undefined),
    });
    const b = await skills.requests.plan(change(KEYCHAIN));
    assert.ok(!b.ok);
    assert.match(
      b.reason,
      /comes from skills source team at the commit the lock pins: FUSHI changes only a pack whose source is a folder/,
    );
    const named = world({
      source: {
        ...acmeFiles(),
        "pack.yaml": "schemaVersion: 1\nname: other\nversion: 1.0.0\ndescription: x\n",
      },
      installed: acmeFiles(),
    });
    const c = await named.requests.plan(change(KEYCHAIN));
    assert.ok(!c.ok);
    assert.match(c.reason, /^the folder `[^`]*` has a pack\.yaml that doesn't name pack `acme`/);
    const bundled = await none.requests.plan(change(KEYCHAIN, "git"));
    assert.ok(!bundled.ok);
    assert.match(bundled.reason, /bundled with FUSHI/);
  });

  it("a no-op, an unknown tool, a tool declared twice", async () => {
    const on = acmeFiles();
    on[STATS] = `${on[STATS]}    keychain: true\n`;
    const w = world({ source: on });
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(!p.ok);
    assert.equal(p.reason, "nothing to change: the pack's source already says so");
    const same = await w.requests.plan(
      change([{ op: "set", tool: "acme_stats", path: ["timeoutMs"], value: 15000 }]),
    );
    assert.ok(!same.ok);
    assert.match(same.reason, /^nothing to change/);
    const drop = await w.requests.plan(
      change([{ op: "drop", tool: "acme_stats", path: ["hosts"], value: "x" }]),
    );
    assert.ok(!drop.ok);
    assert.match(drop.reason, /^nothing to change/);
    const nope = await w.requests.plan(
      change([{ op: "set", tool: "acme_nope", path: ["keychain"], value: true }]),
    );
    assert.ok(!nope.ok);
    assert.equal(nope.reason, "the pack's source declares no tool `acme_nope`");
    const twice = acmeFiles();
    twice["tools.yaml"] = twice[STATS] as string;
    const t = world({ source: twice, installed: acmeFiles() });
    const tw = await t.requests.plan(change(KEYCHAIN));
    assert.ok(!tw.ok);
    assert.equal(tw.reason, "the pack's source declares tool `acme_stats` more than once");
  });

  it("a result the loader or the install planner refuses: the session's own values back to it, the source's detail to the owner", async () => {
    const w = world();
    // The session's own value against the format (owner decision 2026-12-14): precisely, and no notice.
    const bad = await w.requests.plan(
      change([{ op: "set", tool: "acme_stats", path: ["dataClass"], value: "bogus" }]),
    );
    assert.ok(!bad.ok);
    assert.match(
      bad.reason,
      /^your draft has a problem in its own values .*\n- operation 1 \(`set tools\[acme_stats\]\.dataClass`\): dataClass: one of "aggregate", "user-level", "code", "docs"\n/,
    );
    const unknown = await w.requests.plan(
      change([{ op: "set", tool: "acme_stats", path: ["sudo"], value: true }]),
    );
    assert.ok(!unknown.ok);
    assert.match(unknown.reason, /: sudo: unknown key "sudo" \(it takes name, description, args, command/);
    // A value the loader refuses only with the rest of the tool: the source loads without it, so it's the
    // change's, and the owner hears nothing.
    const deep = await w.requests.plan(
      change([{ op: "set", tool: "acme_stats", path: ["args", "service", "maxLen"], value: 99999 }]),
    );
    assert.ok(!deep.ok);
    assert.match(
      deep.reason,
      /^your change doesn't load as pack acme: a tools\.yaml .*The source loads without your change/,
    );
    assert.equal(w.told.length, 0, "nothing of the session's own goes to the owner");
    const shape = await w.requests.plan(
      change([{ op: "add", tool: "acme_stats", path: ["timeoutMs"], value: 1 }]),
    );
    assert.ok(!shape.ok);
    assert.match(shape.reason, /^operation 1 \(`tools\[acme_stats\]\.timeoutMs`\): not a list/);
    const noPolicy = acmeFiles();
    delete noPolicy["policy.yaml"];
    const np = world({ source: noPolicy });
    const r = await np.requests.plan(
      change([{ op: "set", file: "policy.yaml", path: ["id_patterns"], value: [] }]),
    );
    assert.ok(!r.ok);
    assert.match(r.reason, /no policy\.yaml: adding one is the owner's own edit/);
    // A tools.yaml shared through a YAML alias: refused, the places named to the owner only.
    const alias = aliased();
    const aw = world({ source: alias });
    const al = await aw.requests.plan(
      change([{ op: "add", tool: "acme_a", path: ["hosts"], value: "x.example.com" }]),
    );
    assert.ok(!al.ok);
    assert.match(
      al.reason,
      /^the change would also change places in a tools\.yaml that no operation names .*YAML alias.*: the owner edits that/,
    );
    assert.doesNotMatch(al.reason, /acme_b/);
    assert.match(aw.told.at(-1)?.detail ?? "", /tools\.acme_b\.hosts in tools\.yaml/);
  });

  it("set or unset of a node a YAML alias elsewhere names: the alias refusal, the library's words to the owner only", async () => {
    for (const op of [
      { op: "set", tool: "acme_a", path: ["hosts"], value: ["z.example.com"] },
      { op: "unset", tool: "acme_a", path: ["hosts"] },
    ]) {
      const w = world({ source: aliased() });
      const before = packDirHash(w.sourceDir);
      const p = await w.requests.plan(change([op]));
      assert.ok(!p.ok, op.op);
      assert.equal(
        p.reason,
        `the change would also change places in a tools.yaml that no operation names (the file shares them through a YAML alias): the owner edits that. ${DETAIL_TO_OWNER}`,
      );
      assert.doesNotMatch(p.reason, YAML_ALIAS_ERROR);
      assert.match(
        w.told.at(-1)?.detail ?? "",
        YAML_ALIAS_ERROR,
        "the owner's notice has the library's words",
      );
      assert.equal(packDirHash(w.sourceDir), before, "nothing written");
      assert.deepEqual(
        readdirSync(w.sourceDir).filter((n) => n.startsWith(".")),
        [],
      );
      assert.equal(w.restarts.length, 0);
    }
  });

  it("a stale card: the source or the installed folder changed after it; nothing written", async () => {
    const w = world();
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    writeFileSync(join(w.sourceDir, "knowledge", "note.md"), "by hand after the card\n");
    const moved = await w.requests.run(p.plan.input, WHO);
    assert.equal(moved.ok, false);
    assert.match(moved.text, /^Not changed: the source of pack acme changed since the card was made/);
    assert.doesNotMatch(read(w.sourceDir, STATS), /keychain/);
    assert.ok(!readdirSync(join(w.sourceDir, "skills", "metrics")).some((n) => n.endsWith(".bak")));
    const w2 = world();
    const p2 = await w2.requests.plan(change(KEYCHAIN));
    assert.ok(p2.ok);
    writeFileSync(join(w2.packsDir, "acme", "extra.md"), "by hand\n");
    const edited = await w2.requests.run(p2.plan.input, WHO);
    assert.match(edited.text, /^Not changed: the installed pack acme changed since the card was made/);
    assert.doesNotMatch(read(w2.sourceDir, STATS), /keychain/);
    assert.equal(existsSync(changeRecordFile(w2.personaDir)), false);
    assert.equal(w2.restarts.length, 0);
    const noPin = await w2.requests.run(change(KEYCHAIN), WHO);
    assert.match(noPin.text, /isn't the one its card showed/);
  });

  it("a source folder FUSHI can't write: nothing changed, nothing installed, the file's name to the owner only", async () => {
    const w = world();
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    const before = packDirHash(join(w.packsDir, "acme"));
    chmodSync(join(w.sourceDir, "skills", "metrics"), 0o555);
    try {
      const ran = await w.requests.run(p.plan.input, WHO);
      assert.equal(ran.ok, false);
      assert.match(ran.text, /^Not changed: the edit couldn't be written into the pack's source folder/);
      assert.doesNotMatch(ran.text, /metrics/);
    } finally {
      chmodSync(join(w.sourceDir, "skills", "metrics"), 0o755);
    }
    assert.match(w.told.at(-1)?.detail ?? "", /skills\/metrics/);
    assert.doesNotMatch(read(w.sourceDir, STATS), /keychain/);
    assert.match(read(w.sourceDir, "pack.yaml"), /^version: 2\.3\.0$/m);
    assert.deepEqual(
      readdirSync(w.sourceDir).filter((n) => n.endsWith(".bak")),
      [],
    );
    assert.equal(packDirHash(join(w.packsDir, "acme")), before);
    assert.equal(existsSync(changeRecordFile(w.personaDir)), false);
    assert.equal(w.restarts.length, 0);
  });
});

describe("pack change: the trial", () => {
  it("a start that can't run with it: the old version goes back and the source edit is undone", async () => {
    const w = world();
    const was = { stats: read(w.sourceDir, STATS), meta: read(w.sourceDir, "pack.yaml") };
    const installed = packDirHash(join(w.packsDir, "acme"));
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    const r = rollbackAtStart(w.personaDir, "the pack loader refused it", { otherRunning: false });
    assert.equal(r?.state, "rolled_back");
    assert.equal(packDirHash(join(w.packsDir, "acme")), installed, "the old version is back");
    assert.equal(read(w.sourceDir, STATS), was.stats, "the source edit is undone");
    assert.equal(read(w.sourceDir, "pack.yaml"), was.meta);
    assert.match(
      r?.sourceUndo ?? "",
      /^The edit to the pack's source folder .* was undone too \(skills\/metrics\/tools\.yaml, pack\.yaml\)/,
    );
    // The backups stay beside the files.
    assert.ok(existsSync(join(w.sourceDir, ".pack.yaml.pre-change-20261211T100000Z.bak")));
  });

  it("not healthy within 3 minutes: rolled back; a source file the owner changed since is left as it is", async () => {
    const w = world();
    const p = await w.requests.plan(change(KEYCHAIN));
    assert.ok(p.ok);
    assert.equal((await w.requests.run(p.plan.input, WHO)).ok, true);
    // The owner edits the bumped pack.yaml by hand during the trial.
    const mine = read(w.sourceDir, "pack.yaml").replace("description: ", "description: Mine. ");
    writeFileSync(join(w.sourceDir, "pack.yaml"), mine);
    let t = Date.now();
    const gaveUp: ConfigChangeRecord[] = [];
    const trial = new ConfigTrial({
      recordFile: changeRecordFile(w.personaDir),
      now: () => new Date(t),
      setInterval: () => 1,
      clearInterval: () => {},
      confirmed: () => {},
      gaveUp: (r) => gaveUp.push(r),
      ended: () => {},
    });
    assert.ok(trial.start());
    for (let i = 0; i < 180; i++) {
      t += 1000;
      trial.tick();
    }
    assert.equal(gaveUp[0]?.state, "rolled_back");
    assert.doesNotMatch(read(w.sourceDir, STATS), /keychain/, "the tools.yaml edit is undone");
    assert.equal(read(w.sourceDir, "pack.yaml"), mine, "the owner's own edit is left");
    assert.match(
      gaveUp[0]?.sourceUndo ?? "",
      /pack\.yaml changed again since FUSHI's edit, so FUSHI left it as it is/,
    );
  });
});

describe("pack change: show names what a change can edit", () => {
  it("each tool of a folder-sourced pack with its declared fields, no values; and how to fix a pack", () => {
    const w = world();
    const r = w.requests.show();
    assert.match(
      r.text,
      /^- `acme_stats` \(pack acme\): runs `metrics-cli query`; fields args, cap, command, dataClass, description, profiles, timeoutMs$/m,
    );
    assert.match(r.text, /propose `change` with typed operations, naming a tool by its name/);
    assert.match(r.text, /Never edit a pack's files or tell the owner to edit them by hand/);
    // The program and the plain words its command starts with (owner decision 2026-12-14), no other value: no
    // option, placeholder, description or limit.
    assert.doesNotMatch(r.text, /--service|Error rate for one service|65536/);
    // A pack from a skills source isn't listed: `change` edits only a folder.
    const root = mkdtempSync(join(tmpdir(), "fushi-snap-"));
    writePack(join(root, "tree", "packs"), "acme", acmeFiles());
    const snap = { id: "team", commit: "0123456789abcdef0123", tree: join(root, "tree") } as SnapshotInfo;
    const s = world({
      sources: () => ({ acme: { source: "team", path: "packs/acme" } }),
      skills: { team: { git: "https://example.com/team.git" } },
      snapshot: (id) => (id === "team" ? snap : undefined),
    });
    assert.doesNotMatch(s.requests.show().text, /Tools `change` can edit/);
  });

  it("the owner sessions are told to propose `change` for a pack fix, never a hand edit", () => {
    assert.match(
      OWNER_RULES,
      /When the owner asks you to fix or change a pack .*propose `change` with the exact operations \(for a tool-health fix, the operation `show` names\), never a hand edit/,
    );
    assert.match(
      OWNER_RULES,
      /with the pack fix it gave \(which `pack_request` `change` can apply, if the owner wants it\)/,
    );
  });
});

/** The owner's DM with the approval desk, as pack-requests.test.ts's. */
function sessionWorld(o: { manifest?: string; source?: Record<string, string> } = {}) {
  const w = world(o.source ? { source: o.source } : {});
  const h: Harness = harness({
    ...(o.manifest ? { manifest: o.manifest } : {}),
    extra: { packRequests: w.requests },
  });
  const cards: OutboundMessage[] = [];
  new ApprovalDesk({
    db: h.db,
    approvals: h.approvals,
    audit: h.audit,
    owner: {
      chatId: () => DM,
      sendCard: async (build) => {
        cards.push(build(DM));
        return { ok: true, sent: { chatId: DM, messageId: `lark:om_a${cards.length}` } };
      },
      send: async () => ({ ok: true, sent: { chatId: DM, messageId: "lark:om_t" } }),
    },
    out: { edit: async (_c, messageId) => ({ ok: true, sent: { chatId: DM, messageId } }) },
    ownerId: () => OWNER,
    connected: () => true,
    notify: () => {},
    addNote: () => {},
    repos: () => [],
  });
  const pending = () => h.approvals.list({ status: "pending" }, undefined, 10).map((x) => x.item);
  const rows = (kind: string) =>
    h.db
      .prepare("SELECT actor, decision, reason, refs FROM audit WHERE kind = ? ORDER BY audit_id")
      .all(kind) as Array<{ actor: string; decision: string; reason: string | null; refs: string }>;
  return { w, h, cards, pending, rows };
}

describe("pack_request change in an owner DM session: the guard, the card, the tap", () => {
  const ask = { action: "change", pack: "acme", ops: KEYCHAIN };

  it("held for the owner's tap on one card; the tap writes and installs once; the audit keeps key paths", async () => {
    const { w, h, cards, pending, rows } = sessionWorld();
    const { q: x } = await started(h, "e0", dm("disk alert", { alert: true }));
    const refused = await soon(x.pre(TOOL, ask, "t0"));
    assert.equal(refused.permissionDecision, "deny");
    assert.match(String(refused.permissionDecisionReason), /owner's own message/);
    assert.equal(pending().length, 0);
    const { q, sid } = await started(h, "e1", dm("give acme_stats the keychain"));
    const d = q.pre(TOOL, ask, "t1");
    await until(() => pending().length === 1 && cards.length === 1);
    const [a] = pending();
    const card = cards[0] as Extract<OutboundMessage, { form: "approval" }>;
    assert.equal(card.title, "Change pack acme? It widens what FUSHI can do");
    assert.deepEqual(
      card.buttons?.map((b) => b.label),
      ["Apply", "No"],
    );
    const act = h.approvals.action(a?.approvalId as string);
    assert.ok(act?.kind === "tool_call");
    const pinned = act.input as Record<string, unknown>;
    assert.match((await q.tool("pack_request", pinned)).text, /owner's tap/, "nothing runs before the tap");
    assert.doesNotMatch(read(w.sourceDir, STATS), /keychain/);
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", OWNER);
    const allowed = await d;
    assert.equal(allowed.permissionDecision, "allow");
    assert.deepEqual(allowed.updatedInput, pinned);
    const ran = await q.tool("pack_request", pinned);
    assert.equal(ran.isError, false, ran.text);
    assert.match(ran.text, /^Changed pack acme in its source folder/);
    // The session's answer quotes no file content.
    assert.doesNotMatch(ran.text, /keychain: true|metrics-cli|profiles/);
    assert.match(read(w.sourceDir, STATS), /^ {4}keychain: true$/m);
    assert.equal(w.restarts.length, 1);
    const done = rows("pack.request");
    assert.equal(done.length, 1);
    assert.equal(done[0]?.decision, "changed");
    assert.deepEqual(JSON.parse(done[0]?.refs as string), {
      pack: "acme",
      paths: "set tools[acme_stats].keychain",
      approvalId: a?.approvalId,
      changed: true,
    });
    const asks = rows("guard.request").filter((r) => r.decision === "ask");
    assert.equal(asks[0]?.reason, "pack acme: set tools[acme_stats].keychain; version 2.3.0 → 2.3.1");
    assert.match((await q.tool("pack_request", pinned)).text, /owner's tap/, "a replay asks again");
    q.emit(success());
    await until(() => getSession(h.db, sid)?.turn === "finished");
  });

  it("declining changes nothing", async () => {
    const { w, h, cards, pending } = sessionWorld();
    const { q } = await started(h, "e1", dm("give acme_stats the keychain"));
    const d = q.pre(TOOL, ask, "t1");
    await until(() => pending().length === 1 && cards.length === 1);
    const [a] = pending();
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "chat", OWNER);
    assert.equal((await d).permissionDecision, "deny");
    assert.doesNotMatch(read(w.sourceDir, STATS), /keychain/);
    assert.equal(w.restarts.length, 0);
  });

  it("unset of a node a YAML alias names: the guard refuses with the alias refusal; no audit row holds the YAML error", async () => {
    const { w, h, pending, rows } = sessionWorld({ source: aliased() });
    const before = packDirHash(w.sourceDir);
    const { q } = await started(h, "e1", dm("drop acme_a's hosts"));
    for (const [n, op] of [
      { op: "unset", tool: "acme_a", path: ["hosts"] },
      { op: "set", tool: "acme_a", path: ["hosts"], value: ["z.example.com"] },
    ].entries()) {
      const r = await soon(q.pre(TOOL, { action: "change", pack: "acme", ops: [op] }, `t${n}`));
      assert.equal(r.permissionDecision, "deny");
      assert.match(
        String(r.permissionDecisionReason),
        /the change would also change places in a tools\.yaml that no operation names \(the file shares them through a YAML alias\)/,
      );
      assert.doesNotMatch(String(r.permissionDecisionReason), YAML_ALIAS_ERROR);
    }
    assert.equal(rows("guard.error").length, 0, "not a guard failure");
    const all = h.db.prepare("SELECT kind, reason, refs FROM audit").all() as Array<Record<string, unknown>>;
    assert.ok(
      !all.some((x) => YAML_ALIAS_ERROR.test(JSON.stringify(x))),
      "no audit row holds the YAML error",
    );
    assert.equal(pending().length, 0);
    assert.equal(packDirHash(w.sourceDir), before, "nothing written");
    assert.match(w.told.at(-1)?.detail ?? "", YAML_ALIAS_ERROR);
  });

  it("a tainted session can show but not change; a group isn't offered the tool; a job run is refused", async () => {
    const manifest = `tools:
  - name: log_lines
    description: Recent log lines for a service.
    args:
      service: { type: string, maxLen: 100 }
    command: [echo, "{service}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: user-level
    profiles: [owner]
`;
    const { w, h, pending } = sessionWorld({ manifest });
    const { q, sid } = await started(h, "e1", dm("check the logs, then fix acme"));
    await q.hook("PostToolUse", {
      tool_name: "mcp__fushi__log_lines",
      tool_input: { service: "checkout" },
      tool_use_id: "l1",
      tool_response: "",
    });
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    await q.pre("Read", { file_path: "/etc/hosts" }, "r0");
    const next = await restarted(h, q, sid);
    const r = await soon(next.pre(TOOL, ask, "t1"));
    assert.equal(r.permissionDecision, "deny");
    assert.match(
      String(r.permissionDecisionReason),
      /read outside content.*installed or changed only from a clean one.*`\/fushi new`/,
    );
    assert.equal((await next.pre(TOOL, { action: "show" }, "s1")).permissionDecision, "allow");
    assert.equal(pending().length, 0);
    const { q: g } = await started(h, "g1", grp("fix the acme pack"));
    assert.ok(!g.toolNames().includes("pack_request"));
    assert.ok(JOB_RUN_EXCLUDED.has("pack_request"));
    assert.equal(
      packRefusal(
        { audit: h.audit, packRequests: w.requests },
        { job: { jobId: "j1" }, integrity: { outside: false } } as unknown as Live,
        {} as SessionRow,
        ask,
      ),
      "job runs don't install or change packs",
    );
    assert.doesNotMatch(read(w.sourceDir, STATS), /keychain/);
  });
});
