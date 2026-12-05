// Enum arguments that take aliases (docs/m0/walkthroughs/skills.md §4c): the schema, the table compiled from
// a mapping file, the argv builder's resolution and refusals, the alias index reading a registered repo at
// its read commit (tracked files only, refreshed when the commit moves), the runner's note and the session's
// tool schema.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import { AuditLog } from "../src/core/audit/index.ts";
import { auditNotices } from "../src/core/audit/once.ts";
import { valuesAt } from "../src/core/config/fieldpath.ts";
import { resolveRepo } from "../src/core/config/load.ts";
import { RepoEntry, type ResolvedRepo } from "../src/core/config/schema.ts";
import { AliasIndex } from "../src/core/knowledge/aliases.ts";
import { manifestHash } from "../src/core/manifests/hash.ts";
import {
  type AliasLookup,
  type ArgAliases,
  buildCall,
  compileAliases,
  type EnumArgSpec,
  parseToolsYaml,
  type RunnerSandbox,
  runTool,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import { realSourceGit } from "../src/core/packs/index.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { buildFushiServer, type FushiToolsOptions } from "../src/core/sessions/tools.ts";
import { git, TempRepo } from "./support/gitrepo.ts";
import { HOMES } from "./support/homes.ts";

const VALUES = ["region-a", "region-b", "region-c"];
const MAPPING = "mapping/acme_zones.yaml";
const MAPPING_YAML = [
  "areas:",
  "  - regions:",
  "      - id: region-a",
  "        zones: [zone-a1, zone-a2]",
  "      - id: region-b",
  "        zones: [ZONE-B1, zone-b2]",
  "        retired: zone-b-old",
  "  - regions:",
  "      - id: region-c",
  "        zones: [zone-c1]",
  "",
].join("\n");

const aliasesOf = (over: Record<string, unknown> = {}) => ({
  from: { repo: "acme_app", path: MAPPING },
  each: "areas[].regions[]",
  value: "id",
  names: ["zones[]"],
  ...over,
});

type AliasedArg = EnumArgSpec & { aliases: NonNullable<EnumArgSpec["aliases"]> };
const argOf = (over: Record<string, unknown> = {}, values = VALUES): AliasedArg =>
  ({ type: "enum", values, optional: false, aliases: aliasesOf(over) }) as AliasedArg;

function toolOf(args: Record<string, unknown> = {}, command = ["/bin/echo", "--region={region}"]): ToolSpec {
  return ToolSpec.parse({
    name: "acme_status",
    description: "A region's status.",
    args: { region: { type: "enum", values: VALUES, aliases: aliasesOf(), ...args } },
    command,
    timeoutMs: 10_000,
    cap: { bytes: 4096, lines: 50 },
    dataClass: "aggregate",
    profiles: ["owner", "group"],
  });
}

/** A lookup over one table compiled from `data`. */
function lookupOf(data: unknown, over: Record<string, unknown> = {}): AliasLookup {
  return {
    table: (arg) =>
      compileAliases(data, { ...arg, aliases: { ...arg.aliases, ...over } }, "c".repeat(40)).table,
  };
}

const parsedMapping = () => ({
  areas: [
    {
      regions: [
        { id: "region-a", zones: ["zone-a1", "zone-a2"] },
        { id: "region-b", zones: ["ZONE-B1", "zone-b2"], retired: "zone-b-old" },
      ],
    },
    { regions: [{ id: "region-c", zones: ["zone-c1"] }] },
  ],
});

const NOW = new Date("2026-11-20T10:00:00Z");
const REPOS = { repos: [] };

describe("the aliases schema", () => {
  it("takes aliases on an enum argument, with field paths and a YAML or JSON file", () => {
    const t = toolOf();
    const a = t.args.region;
    assert.equal(a?.type, "enum");
    assert.deepEqual(a?.type === "enum" ? a.aliases?.names : undefined, ["zones[]"]);
    for (const each of ["[]", "[].regions[]", "regions", "a.b[].c[]"])
      assert.doesNotThrow(() => toolOf({ aliases: aliasesOf({ each }) }), each);
  });

  it("refuses a bad field path, a file that isn't YAML or JSON, a path out of the repo, aliases elsewhere", () => {
    const bad = [
      { aliases: aliasesOf({ each: "areas[*]" }) },
      { aliases: aliasesOf({ each: "areas..regions" }) },
      { aliases: aliasesOf({ names: [] }) },
      { aliases: aliasesOf({ names: ["zones[]", "zones[]"] }) },
      { aliases: aliasesOf({ from: { repo: "acme_app", path: "mapping/notes.md" } }) },
      { aliases: aliasesOf({ from: { repo: "acme_app", path: "../outside.yaml" } }) },
      { aliases: aliasesOf({ from: { repo: "Acme App", path: MAPPING } }) },
      { aliases: aliasesOf({ extra: true }) },
    ];
    for (const b of bad) assert.throws(() => toolOf(b), JSON.stringify(b));
    assert.throws(() =>
      ToolSpec.parse({
        ...toolOf(),
        args: { region: { type: "pattern", regex: "[a-z-]+", maxLen: 40, aliases: aliasesOf() } },
      }),
    );
  });
});

describe("the aliases schema's skip", () => {
  it("takes up to 50 unique entries of 1 to 200 characters, none of them a value", () => {
    const t = toolOf({ aliases: aliasesOf({ skip: ["staging", "region-old"] }) });
    const a = t.args.region;
    assert.deepEqual(a?.type === "enum" ? a.aliases?.skip : undefined, ["staging", "region-old"]);
    assert.doesNotThrow(() =>
      toolOf({ aliases: aliasesOf({ skip: Array.from({ length: 50 }, (_, i) => `s${i}`) }) }),
    );
    assert.doesNotThrow(() => toolOf({ aliases: aliasesOf({ skip: ["x".repeat(200)] }) }));
    const a2 = toolOf().args.region;
    assert.equal(a2?.type === "enum" ? a2.aliases?.skip : "", undefined, "absent unless declared");
  });

  it("refuses an entry that is one of the values, duplicates, too many, empty or too long ones", () => {
    const issues = (skip: unknown) => {
      const r = ToolSpec.safeParse({
        ...toolOf(),
        args: { region: { type: "enum", values: VALUES, aliases: aliasesOf({ skip }) } },
      });
      return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    };
    assert.deepEqual(issues(["staging", "region-b"]), [
      "args.region.aliases.skip: aliases.skip: region-b is a value of the argument",
    ]);
    assert.match(issues(["region-a", "region-c"]).join("\n"), /region-a, region-c are values/);
    assert.match(issues(["staging", "staging"]).join("\n"), /skip entries must be unique/);
    assert.notDeepEqual(issues(Array.from({ length: 51 }, (_, i) => `s${i}`)), []);
    assert.notDeepEqual(issues([""]), []);
    assert.notDeepEqual(issues(["x".repeat(201)]), []);
    assert.notDeepEqual(issues("staging"), [], "a list");
  });

  it("is part of the manifest's hash; an argument without it hashes as before", () => {
    const plain = toolOf();
    const same = toolOf({ aliases: aliasesOf() });
    const skipped = toolOf({ aliases: aliasesOf({ skip: ["staging"] }) });
    assert.equal(manifestHash(plain), manifestHash(same));
    assert.notEqual(manifestHash(plain), manifestHash(skipped));
    assert.notEqual(
      manifestHash(skipped),
      manifestHash(toolOf({ aliases: aliasesOf({ skip: ["staging", "qa"] }) })),
    );
  });
});

describe("the alias table", () => {
  it("maps each alias to its canonical value, ignoring case, and the values to themselves", () => {
    const { table, warnings, names } = compileAliases(parsedMapping(), argOf(), "c".repeat(40));
    assert.deepEqual(warnings, []);
    assert.equal(names, 5);
    assert.deepEqual(table.get("zone-a1"), { value: "region-a" });
    assert.deepEqual(table.get("zone-b1"), { value: "region-b" }, "written ZONE-B1");
    assert.deepEqual(table.get("ZONE-A2"), { value: "region-a" });
    assert.deepEqual(table.get(" zone-c1 "), { value: "region-c" });
    assert.deepEqual(table.get("REGION-B"), { value: "region-b" });
    assert.equal(table.get("zone-b-old"), undefined, "not under a names path");
    assert.equal(table.get("zone-zz"), undefined);
    assert.equal(table.source, `acme_app:${MAPPING}`);
  });

  it("reads the field-path variants: a list file, a single string, several names paths, JSON", () => {
    const list = [
      { region: "region-a", zone: "zone-a1" },
      { region: "region-b", zone: "zone-b1", more: { old: ["zone-b9"] } },
    ];
    const t1 = compileAliases(
      list,
      argOf({ each: "[]", value: "region", names: ["zone", "more.old[]"] }),
      "c".repeat(40),
    );
    assert.deepEqual(t1.table.get("zone-a1"), { value: "region-a" });
    assert.deepEqual(t1.table.get("zone-b9"), { value: "region-b" });
    const json = JSON.parse('{"regions": [{"id": {"name": "region-c"}, "sites": [{"zone": "zone-c7"}]}]}');
    const t2 = compileAliases(
      json,
      argOf({ each: "regions[]", value: "id.name", names: ["sites[].zone"] }),
      "c".repeat(40),
    );
    assert.deepEqual(t2.table.get("zone-c7"), { value: "region-c" });
    assert.deepEqual(valuesAt({ a: [{ b: [1, 2] }, { b: [3] }] }, "a[].b[]"), [1, 2, 3]);
    assert.deepEqual(valuesAt([{ n: "x" }, { n: "y" }], "[].n"), ["x", "y"]);
    assert.deepEqual(valuesAt({}, "constructor"), [], "own keys only");
  });

  it("keeps an alias naming two values as ambiguous, and warns", () => {
    const data = {
      areas: [
        { regions: [{ id: "region-a", zones: ["zone-x", "zone-a1"] }] },
        { regions: [{ id: "region-b", zones: ["ZONE-X", "Region-A"] }] },
      ],
    };
    const { table, warnings } = compileAliases(data, argOf(), "c".repeat(40));
    assert.deepEqual(table.get("zone-x"), { ambiguous: ["region-a", "region-b"] });
    assert.deepEqual(
      table.get("region-a"),
      { ambiguous: ["region-a", "region-b"] },
      "an alias that is a value",
    );
    assert.deepEqual(table.get("zone-a1"), { value: "region-a" });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] as string, /2 aliases name more than one value.*zone-x \(region-a, region-b\)/);
  });

  it("leaves out entries whose value isn't one of the values, and malformed ones", () => {
    const data = {
      areas: [
        {
          regions: [
            { id: "region-z", zones: ["zone-z1"] },
            { zones: ["zone-q1"] },
            { id: ["region-a", "region-b"], zones: ["zone-q2"] },
          ],
        },
      ],
    };
    const { table, warnings } = compileAliases(data, argOf(), "c".repeat(40));
    assert.equal(table.get("zone-z1"), undefined);
    assert.equal(table.get("zone-q1"), undefined);
    assert.equal(table.get("zone-q2"), undefined);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0] as string, /region-z/);
    assert.match(warnings[1] as string, /2 entries have no single text value at `id`/);
  });
});

describe("the alias table's skip", () => {
  const data = {
    areas: [
      {
        regions: [
          { id: "region-a", zones: ["zone-a1"] },
          { id: "staging", zones: ["zone-s1", "region-b"] },
          { id: "region-z", zones: ["zone-z1"] },
        ],
      },
    ],
  };

  it("leaves out a skipped value's entries without a warning; its names alias nothing", () => {
    const { table, warnings, notes, names } = compileAliases(
      data,
      argOf({ skip: ["staging"] }),
      "c".repeat(40),
    );
    assert.equal(table.get("zone-s1"), undefined);
    assert.deepEqual(
      table.get("region-b"),
      { value: "region-b" },
      "a skipped entry's name doesn't make a value ambiguous",
    );
    assert.deepEqual(table.get("zone-a1"), { value: "region-a" });
    assert.equal(names, 1);
    assert.deepEqual(notes, []);
    assert.equal(warnings.length, 1, "region-z is neither a value nor skipped");
    assert.match(warnings[0] as string, /left out: region-z$/);
    assert.doesNotMatch(warnings[0] as string, /staging/);
  });

  it("says nothing when every outside value is skipped", () => {
    const r = compileAliases(data, argOf({ skip: ["region-z", "staging"] }), "c".repeat(40));
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.notes, []);
    assert.equal(r.table.get("zone-z1"), undefined);
  });

  it("notes a skip entry the file doesn't have, without a warning", () => {
    const r = compileAliases(data, argOf({ skip: ["staging", "region-z", "qa", "dev"] }), "c".repeat(40));
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.notes, ["skip lists dev, qa, which the file doesn't have"]);
  });

  it("refuses a skipped value's name at call time like any unknown", () => {
    const tool = toolOf({ aliases: aliasesOf({ skip: ["staging"] }) });
    const b = buildCall(tool, { region: "zone-s1" }, { repos: REPOS, now: NOW, aliases: lookupOf(data) });
    assert.ok(!b.ok && /"zone-s1" is neither/.test(b.reason));
  });
});

describe("resolving at call time", () => {
  const tool = toolOf();
  const lookup = lookupOf(parsedMapping());

  it("runs an alias as its canonical value, and says so", () => {
    const b = buildCall(tool, { region: "ZONE-B1" }, { repos: REPOS, now: NOW, aliases: lookup });
    assert.ok(b.ok);
    assert.deepEqual(b.argv, ["/bin/echo", "--region=region-b"]);
    assert.deepEqual(b.args, { region: "region-b" });
    assert.deepEqual(b.aliased, [{ arg: "region", from: "ZONE-B1", to: "region-b" }]);
    const v = buildCall(tool, { region: "region-c" }, { repos: REPOS, now: NOW, aliases: lookup });
    assert.ok(v.ok);
    assert.equal(v.aliased, undefined, "a value is no alias");
  });

  it("refuses an unknown value, listing the values and saying aliases are taken", () => {
    const b = buildCall(tool, { region: "zone-zz" }, { repos: REPOS, now: NOW, aliases: lookup });
    assert.equal(b.ok, false);
    assert.equal(
      b.ok ? "" : b.reason,
      `argument "region" must be one of: region-a, region-b, region-c, or a known alias of one from acme_app:${MAPPING}; "zone-zz" is neither`,
    );
    const long = buildCall(
      tool,
      { region: `zone-${"x".repeat(300)}` },
      { repos: REPOS, now: NOW, aliases: lookup },
    );
    assert.equal(long.ok, false);
    assert.ok(!long.ok && !long.reason.includes("xxxx"), "a long value isn't echoed");
    const num = buildCall(tool, { region: 7 }, { repos: REPOS, now: NOW, aliases: lookup });
    assert.ok(!num.ok && /must be one of/.test(num.reason));
  });

  it("refuses an ambiguous alias", () => {
    const amb = lookupOf({
      areas: [
        {
          regions: [
            { id: "region-a", zones: ["zone-x"] },
            { id: "region-b", zones: ["zone-x"] },
          ],
        },
      ],
    });
    const b = buildCall(tool, { region: "zone-x" }, { repos: REPOS, now: NOW, aliases: amb });
    assert.equal(b.ok, false);
    assert.match(
      b.ok ? "" : b.reason,
      /"zone-x" is an alias of more than one value \(region-a, region-b\).*give the value itself/,
    );
  });

  it("says why aliases can't be used now, and still takes the values", () => {
    const down: AliasLookup = {
      table: () => ({ unavailable: "repo acme_app isn't registered", source: "x" }),
    };
    const b = buildCall(tool, { region: "zone-a1" }, { repos: REPOS, now: NOW, aliases: down });
    assert.match(
      b.ok ? "" : b.reason,
      /or a known alias of one from x \(its aliases are unavailable now: repo acme_app isn't registered\)/,
    );
    assert.ok(buildCall(tool, { region: "region-a" }, { repos: REPOS, now: NOW, aliases: down }).ok);
    const none = buildCall(tool, { region: "zone-a1" }, { repos: REPOS, now: NOW });
    assert.match(none.ok ? "" : none.reason, /aliases aren't available here/);
    assert.ok(buildCall(tool, { region: "region-a" }, { repos: REPOS, now: NOW }).ok);
  });

  it("never lets a value outside the values through, whatever a table answers", () => {
    const hostile: AliasLookup = {
      table: () => ({ source: "x", commit: "c".repeat(40), get: () => ({ value: "region-z; rm -rf /" }) }),
    };
    const b = buildCall(tool, { region: "zone-a1" }, { repos: REPOS, now: NOW, aliases: hostile });
    assert.equal(b.ok, false);
    assert.match(b.ok ? "" : b.reason, /must be one of: region-a, region-b, region-c$/);
    // A table compiled from a file can't either: an entry outside the values is left out.
    const z1 = lookupOf({ areas: [{ regions: [{ id: "region-z", zones: ["zone-z1"] }] }] });
    assert.equal(buildCall(tool, { region: "zone-z1" }, { repos: REPOS, now: NOW, aliases: z1 }).ok, false);
  });

  it("guards and defaults see the canonical value", () => {
    const guarded = toolOf({ optional: true, default: "region-a" }, [
      "/bin/echo",
      "{if:region=region-b}--legacy",
      "--region={region}",
    ]);
    const b = buildCall(guarded, { region: "zone-b2" }, { repos: REPOS, now: NOW, aliases: lookup });
    assert.ok(b.ok);
    assert.deepEqual(b.argv, ["/bin/echo", "--legacy", "--region=region-b"]);
    const d = buildCall(guarded, {}, { repos: REPOS, now: NOW, aliases: lookup });
    assert.ok(d.ok);
    assert.deepEqual(d.argv, ["/bin/echo", "--region=region-a"]);
    assert.throws(() => toolOf({ optional: true, default: "zone-a1" }), /default/);
  });
});

// ---- The alias index, over a real repo ----

const gitPort = realSourceGit({ secrets: () => new Map(), readOnly: true });

async function pushed(r: TempRepo, commit: string): Promise<void> {
  await git(["update-ref", "refs/remotes/origin/main", commit], r.dir);
}

function repoOf(r: TempRepo): ResolvedRepo {
  const entry = RepoEntry.parse({
    id: "acme_app",
    gitDir: r.gitDir,
    defaultBranch: "main",
    worktreeDir: join(r.dir, ".worktrees"),
    allow: "read",
  });
  return resolveRepo(entry, { persona: "fushi", personaDir: join(r.dir, "..", "persona") });
}

async function world(o: { files?: Record<string, string>; ttl?: number; tools?: ToolSpec[] } = {}) {
  const repo = await TempRepo.create("fushi-aliases-");
  await pushed(repo, await repo.commit(o.files ?? { [MAPPING]: MAPPING_YAML }));
  const repos: ResolvedRepo[] = [repoOf(repo)];
  const told: string[] = [];
  const index = new AliasIndex({
    git: gitPort,
    repos: () => repos,
    tools: () => o.tools ?? [toolOf()],
    notify: (l) => told.push(l),
    commitTtlMs: o.ttl ?? 0,
  });
  const resolve = async (v: string) => {
    await index.refresh();
    const b = buildCall(toolOf(), { region: v }, { repos: REPOS, now: NOW, aliases: index });
    return b.ok ? (b.args.region as string) : `refused: ${b.reason}`;
  };
  return { repo, repos, told, index, resolve };
}

describe("the alias index (§4c)", () => {
  it("reads the mapping at the repo's read commit, and follows the commit when it moves", async () => {
    const w = await world();
    assert.equal(await w.resolve("zone-a1"), "region-a");
    assert.equal(await w.resolve("zone-b2"), "region-b");
    assert.deepEqual(w.told, []);
    const moved = MAPPING_YAML.replace("zones: [zone-c1]", "zones: [zone-c1, zone-c2]").replace(
      "zone-a2",
      "zone-a3",
    );
    const c2 = await w.repo.commit({ [MAPPING]: moved });
    assert.match(await w.resolve("zone-c2"), /^refused: .*"zone-c2" is neither/, "a local commit isn't read");
    await pushed(w.repo, c2);
    assert.equal(await w.resolve("zone-c2"), "region-c");
    assert.equal(await w.resolve("zone-a3"), "region-a");
    assert.match(await w.resolve("zone-a2"), /is neither/, "a removed alias is gone");
  });

  it("uses tracked files only, never the working tree", async () => {
    const w = await world();
    w.repo.write({ [MAPPING]: MAPPING_YAML.replace("zone-a1", "zone-a9") });
    writeFileSync(join(w.repo.dir, "mapping", "untracked.yaml"), "x: 1\n");
    assert.equal(await w.resolve("zone-a1"), "region-a");
    assert.match(await w.resolve("zone-a9"), /is neither/);
    // A file that exists only in the working tree isn't read either.
    const u = await world({
      tools: [toolOf({ aliases: aliasesOf({ from: { repo: "acme_app", path: "mapping/untracked.yaml" } }) })],
    });
    writeFileSync(join(u.repo.dir, "mapping", "untracked.yaml"), MAPPING_YAML);
    await u.index.refresh();
    const t = u.index.table(argOf({ from: { repo: "acme_app", path: "mapping/untracked.yaml" } }));
    assert.ok("unavailable" in t && /isn't a file/.test(t.unavailable));
  });

  it("looks the commit up at most every 5 s, unless forced (the daemon's tick)", async () => {
    const w = await world({ ttl: 60_000 });
    assert.equal(await w.resolve("zone-a1"), "region-a");
    await pushed(w.repo, await w.repo.commit({ [MAPPING]: MAPPING_YAML.replace("zone-a1", "zone-a5") }));
    assert.equal(await w.resolve("zone-a1"), "region-a", "the cached commit");
    await w.index.refresh(true);
    assert.equal(await w.resolve("zone-a5"), "region-a");
  });

  it("makes the aliases unavailable when the repo or file is missing, tells the owner once, keeps the enum", async () => {
    const w = await world({ files: { "README.md": "x\n" } });
    assert.match(
      await w.resolve("zone-a1"),
      /its aliases are unavailable now: mapping\/acme_zones\.yaml isn't a file/,
    );
    assert.equal(await w.resolve("region-a"), "region-a");
    await w.index.refresh(true);
    assert.equal(w.told.length, 1);
    assert.match(
      w.told[0] as string,
      /^Aliases from acme_app:mapping\/acme_zones\.yaml are unavailable .*acme_status's `region` takes only its values/,
    );
    // It comes back by itself once the file is there, and a later outage is told again.
    await pushed(w.repo, await w.repo.commit({ [MAPPING]: MAPPING_YAML }));
    assert.equal(await w.resolve("zone-a1"), "region-a");
    w.repos.length = 0;
    assert.match(await w.resolve("zone-a1"), /unavailable now: repo acme_app isn't registered/);
    await w.index.refresh(true);
    assert.equal(w.told.length, 2);
    assert.match(w.told[1] as string, /repo acme_app isn't registered/);
  });

  it("refuses a file that doesn't parse", async () => {
    const w = await world({ files: { [MAPPING]: "areas: [unclosed\n" } });
    assert.match(await w.resolve("zone-a1"), /isn't valid YAML/);
    assert.equal(w.told.length, 1);
  });

  it("warns about ambiguous aliases once per mapping version, and refuses them", async () => {
    const amb = MAPPING_YAML.replace("zones: [zone-c1]", "zones: [zone-c1, zone-a1]");
    const w = await world({ files: { [MAPPING]: amb } });
    assert.match(
      await w.resolve("zone-a1"),
      /"zone-a1" is an alias of more than one value \(region-a, region-c\)/,
    );
    assert.equal(await w.resolve("zone-a2"), "region-a");
    await w.index.refresh(true);
    await w.index.refresh(true);
    assert.equal(w.told.length, 1);
    assert.match(
      w.told[0] as string,
      /acme_status's `region` aliases from .*1 alias names more than one value.*zone-a1 \(region-a, region-c\)/,
    );
  });

  it("tells a warning once across restarts: not for a commit move with the same text; again when it changes or comes back", async () => {
    // A value outside the enum: "entries with a value that isn't one of the argument's values are left out".
    const outside = (v: string) => MAPPING_YAML.replace("id: region-c", `id: ${v}`);
    const w = await world({ files: { [MAPPING]: outside("region-y") } });
    const registry = join(mkdtempSync(join(tmpdir(), "fushi-aliases-once-")), "r.sqlite");
    // One fushid start: a fresh index on the same registry, refreshed as the daemon's start tick does.
    const start = async () => {
      const db = openRegistry(registry);
      const index = new AliasIndex({
        git: gitPort,
        repos: () => w.repos,
        tools: () => [toolOf()],
        notify: (l) => w.told.push(l),
        notices: auditNotices(db, new AuditLog(db)),
        commitTtlMs: 0,
      });
      await index.refresh(true);
      return { db, index };
    };
    const restart = async () => (await start()).db.close();
    const commit = async (yaml: string) => pushed(w.repo, await w.repo.commit({ [MAPPING]: yaml }));
    await restart();
    assert.equal(w.told.length, 1);
    assert.match(w.told[0] as string, /left out: region-y\.$/);
    await restart();
    assert.equal(w.told.length, 1, "the same warning at the next start: no DM");
    // The mapping's commit moves (another alias added), the warning's text the same: nothing at the move or
    // the next start.
    const s = await start();
    await commit(outside("region-y").replace("zone-a2]", "zone-a2, zone-a3]"));
    await s.index.refresh(true);
    s.db.close();
    await restart();
    assert.equal(w.told.length, 1, "a commit move with the same text: no DM");
    await commit(outside("region-x"));
    await restart();
    assert.equal(w.told.length, 2, "a changed warning: a new DM");
    assert.match(w.told[1] as string, /left out: region-x\.$/);
    await commit(MAPPING_YAML);
    await restart();
    assert.equal(w.told.length, 2, "the file reads clean: nothing to say");
    await commit(outside("region-x"));
    await restart();
    assert.equal(w.told.length, 3, "resolved, then back: told again");
  });

  it("logs a stale skip entry, tells the owner nothing, and keys a skip's table apart", async () => {
    const withStaging = MAPPING_YAML.replace("id: region-c", "id: staging");
    const skipping = (skip: string[]) => toolOf({ aliases: aliasesOf({ skip }) });
    const w = await world({ files: { [MAPPING]: withStaging } });
    const logs: string[] = [];
    const tools = [skipping(["staging", "qa"])];
    const index = new AliasIndex({
      git: gitPort,
      repos: () => w.repos,
      tools: () => tools,
      notify: (l) => w.told.push(l),
      log: (l) => logs.push(l),
      commitTtlMs: 0,
    });
    await index.refresh(true);
    assert.deepEqual(w.told, []);
    assert.equal(logs.length, 1);
    assert.match(
      logs[0] as string,
      /^aliases: acme_status's `region` aliases from acme_app:mapping\/acme_zones\.yaml \(at [0-9a-f]{12}\), a note: skip lists qa, which the file doesn't have\.$/,
    );
    const arg = tools[0]?.args.region as AliasedArg;
    const t = index.table(arg);
    assert.ok(!("unavailable" in t) && t.get("zone-c1") === undefined);
    // The same mapping without the skip is another table, and warns.
    tools.push({ ...toolOf(), name: "acme_other" });
    await index.refresh(true);
    assert.equal(w.told.length, 1);
    assert.match(String(w.told[0]), /acme_other's `region` aliases .*left out: staging\.$/);
  });

  it("an unavailable mapping is told once across restarts, its reason's commit left out", async () => {
    const w = await world({ files: { "README.md": "x\n" } });
    const registry = join(mkdtempSync(join(tmpdir(), "fushi-aliases-once-")), "r.sqlite");
    const restart = async () => {
      const db = openRegistry(registry);
      await new AliasIndex({
        git: gitPort,
        repos: () => w.repos,
        tools: () => [toolOf()],
        notify: (l) => w.told.push(l),
        notices: auditNotices(db, new AuditLog(db)),
        commitTtlMs: 0,
      }).refresh(true);
      db.close();
    };
    await restart();
    await restart();
    assert.equal(w.told.length, 1);
    assert.match(w.told[0] as string, /mapping\/acme_zones\.yaml isn't a file at [0-9a-f]{12}/);
    await pushed(w.repo, await w.repo.commit({ "README.md": "y\n" }));
    await restart();
    assert.equal(w.told.length, 1, "the same reason at another commit: no DM");
    await pushed(w.repo, await w.repo.commit({ [MAPPING]: MAPPING_YAML }));
    await restart();
    w.repos.length = 0;
    await restart();
    assert.equal(w.told.length, 2, "back, then another reason: told");
  });
});

describe("the runner and the session's schema", () => {
  const OPEN: RunnerSandbox = {
    kind: "test",
    prepare: async (argv) => ({ argv: [...argv], env: {}, finish: async () => ({ denied: [] }) }),
  };

  it("refreshes before the call, runs the canonical value and notes the alias", async () => {
    const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-aliases-db-")), "r.sqlite"));
    let refreshed = 0;
    const lookup = lookupOf(parsedMapping());
    const aliases: ArgAliases = {
      refresh: async () => {
        refreshed++;
      },
      table: lookup.table,
    };
    const opts = {
      repos: REPOS,
      secrets: new Map(),
      homes: HOMES,
      ownerPath: undefined,
      audit: new AuditLog(db),
      actor: "session:test",
      sandbox: OPEN,
      aliases,
    };
    const r = await runTool(toolOf(), { region: "zone-a2" }, opts);
    assert.equal(r.outcome, "ok");
    assert.equal(r.text, "--region=region-a\n");
    assert.equal(r.note, "region: `zone-a2` → `region-a`");
    assert.equal(refreshed, 1);
    const row = db.prepare("SELECT refs FROM audit WHERE kind = 'tool.call'").get() as { refs: string };
    assert.deepEqual(JSON.parse(row.refs).aliased, [{ arg: "region", from: "zone-a2", to: "region-a" }]);
    // A tool without aliases doesn't refresh.
    const plain = parseToolsYaml(
      "tools:\n  - name: plain\n    description: x\n    args: { r: { type: enum, values: [a] } }\n    command: [/bin/echo, '{r}']\n    timeoutMs: 1000\n    cap: { bytes: 100, lines: 5 }\n    dataClass: aggregate\n    profiles: [owner]\n",
    ).tools[0] as ToolSpec;
    assert.equal((await runTool(plain, { r: "a" }, opts)).outcome, "ok");
    assert.equal(refreshed, 1);
  });

  it("offers an aliased enum as text, and the description says aliases are taken", () => {
    const own: Partial<FushiToolsOptions> = {
      profile: "owner",
      manifest: [toolOf({ description: "Which region." })],
      runManifest: async () => {
        throw new Error("not run");
      },
    };
    const anything: unknown = new Proxy(() => anything, { get: () => anything });
    const o = new Proxy(own, {
      get: (t, k) => (k in t ? t[k as keyof FushiToolsOptions] : k === "jobRun" ? undefined : anything),
      has: () => true,
    }) as FushiToolsOptions;
    const def = buildFushiServer(o).tools.find((t) => t.name === "acme_status");
    assert.ok(def);
    assert.equal(
      def.description,
      `A region's status.\n\n\`region\` also takes a known alias of one of its values, from acme_app:${MAPPING}.`,
    );
    const schema = z.object(def.inputSchema);
    assert.ok(schema.safeParse({ region: "zone-a1" }).success);
    assert.equal(
      (schema.shape.region as z.ZodString | undefined)?.description,
      `Which region. One of: region-a, region-b, region-c, or a known alias of one from acme_app:${MAPPING}.`,
    );
  });
});
