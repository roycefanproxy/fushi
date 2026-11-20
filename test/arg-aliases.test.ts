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
import { valuesAt } from "../src/core/config/fieldpath.ts";
import { resolveRepo } from "../src/core/config/load.ts";
import { RepoEntry, type ResolvedRepo } from "../src/core/config/schema.ts";
import { AliasIndex } from "../src/core/knowledge/aliases.ts";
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

const VALUES = ["region-a", "region-b", "region-c"];
const MAPPING = "mapping/acme_mapping.yaml";
const MAPPING_YAML = [
  "groups:",
  "  - members:",
  "      - name: region-a",
  "        dcs: [dc-a1, dc-a2]",
  "      - name: region-b",
  "        dcs: [DC-B1, dc-b2]",
  "        legacy: dc-b-old",
  "  - members:",
  "      - name: region-c",
  "        dcs: [dc-c1]",
  "",
].join("\n");

const aliasesOf = (over: Record<string, unknown> = {}) => ({
  from: { repo: "acme_monorepo", path: MAPPING },
  each: "groups[].members[]",
  value: "name",
  names: ["dcs[]"],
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
  groups: [
    {
      members: [
        { name: "region-a", dcs: ["dc-a1", "dc-a2"] },
        { name: "region-b", dcs: ["DC-B1", "dc-b2"], legacy: "dc-b-old" },
      ],
    },
    { members: [{ name: "region-c", dcs: ["dc-c1"] }] },
  ],
});

const NOW = new Date("2026-11-20T10:00:00Z");
const REPOS = { repos: [] };

describe("the aliases schema", () => {
  it("takes aliases on an enum argument, with field paths and a YAML or JSON file", () => {
    const t = toolOf();
    const a = t.args.region;
    assert.equal(a?.type, "enum");
    assert.deepEqual(a?.type === "enum" ? a.aliases?.names : undefined, ["dcs[]"]);
    for (const each of ["[]", "[].members[]", "regions", "a.b[].c[]"])
      assert.doesNotThrow(() => toolOf({ aliases: aliasesOf({ each }) }), each);
  });

  it("refuses a bad field path, a file that isn't YAML or JSON, a path out of the repo, aliases elsewhere", () => {
    const bad = [
      { aliases: aliasesOf({ each: "groups[*]" }) },
      { aliases: aliasesOf({ each: "groups..members" }) },
      { aliases: aliasesOf({ names: [] }) },
      { aliases: aliasesOf({ names: ["dcs[]", "dcs[]"] }) },
      { aliases: aliasesOf({ from: { repo: "acme_monorepo", path: "mapping/notes.md" } }) },
      { aliases: aliasesOf({ from: { repo: "acme_monorepo", path: "../outside.yaml" } }) },
      { aliases: aliasesOf({ from: { repo: "Acme Monorepo", path: MAPPING } }) },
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

describe("the alias table", () => {
  it("maps each alias to its canonical value, ignoring case, and the values to themselves", () => {
    const { table, warnings, names } = compileAliases(parsedMapping(), argOf(), "c".repeat(40));
    assert.deepEqual(warnings, []);
    assert.equal(names, 5);
    assert.deepEqual(table.get("dc-a1"), { value: "region-a" });
    assert.deepEqual(table.get("dc-b1"), { value: "region-b" }, "written DC-B1");
    assert.deepEqual(table.get("DC-A2"), { value: "region-a" });
    assert.deepEqual(table.get(" dc-c1 "), { value: "region-c" });
    assert.deepEqual(table.get("REGION-B"), { value: "region-b" });
    assert.equal(table.get("dc-b-old"), undefined, "not under a names path");
    assert.equal(table.get("dc-zz"), undefined);
    assert.equal(table.source, `acme_monorepo:${MAPPING}`);
  });

  it("reads the field-path variants: a list file, a single string, several names paths, JSON", () => {
    const list = [
      { region: "region-a", dc: "dc-a1" },
      { region: "region-b", dc: "dc-b1", more: { old: ["dc-b9"] } },
    ];
    const t1 = compileAliases(
      list,
      argOf({ each: "[]", value: "region", names: ["dc", "more.old[]"] }),
      "c".repeat(40),
    );
    assert.deepEqual(t1.table.get("dc-a1"), { value: "region-a" });
    assert.deepEqual(t1.table.get("dc-b9"), { value: "region-b" });
    const json = JSON.parse('{"regions": [{"id": {"name": "region-c"}, "sites": [{"dc": "dc-c7"}]}]}');
    const t2 = compileAliases(
      json,
      argOf({ each: "regions[]", value: "id.name", names: ["sites[].dc"] }),
      "c".repeat(40),
    );
    assert.deepEqual(t2.table.get("dc-c7"), { value: "region-c" });
    assert.deepEqual(valuesAt({ a: [{ b: [1, 2] }, { b: [3] }] }, "a[].b[]"), [1, 2, 3]);
    assert.deepEqual(valuesAt([{ n: "x" }, { n: "y" }], "[].n"), ["x", "y"]);
    assert.deepEqual(valuesAt({}, "constructor"), [], "own keys only");
  });

  it("keeps an alias naming two values as ambiguous, and warns", () => {
    const data = {
      groups: [
        { members: [{ name: "region-a", dcs: ["dc-x", "dc-a1"] }] },
        { members: [{ name: "region-b", dcs: ["DC-X", "Region-A"] }] },
      ],
    };
    const { table, warnings } = compileAliases(data, argOf(), "c".repeat(40));
    assert.deepEqual(table.get("dc-x"), { ambiguous: ["region-a", "region-b"] });
    assert.deepEqual(
      table.get("region-a"),
      { ambiguous: ["region-a", "region-b"] },
      "an alias that is a value",
    );
    assert.deepEqual(table.get("dc-a1"), { value: "region-a" });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] as string, /2 aliases name more than one value.*dc-x \(region-a, region-b\)/);
  });

  it("leaves out entries whose value isn't one of the values, and malformed ones", () => {
    const data = {
      groups: [
        {
          members: [
            { name: "region-z", dcs: ["dc-z1"] },
            { dcs: ["dc-q1"] },
            { name: ["region-a", "region-b"], dcs: ["dc-q2"] },
          ],
        },
      ],
    };
    const { table, warnings } = compileAliases(data, argOf(), "c".repeat(40));
    assert.equal(table.get("dc-z1"), undefined);
    assert.equal(table.get("dc-q1"), undefined);
    assert.equal(table.get("dc-q2"), undefined);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0] as string, /region-z/);
    assert.match(warnings[1] as string, /2 entries have no single text value at `name`/);
  });
});

describe("resolving at call time", () => {
  const tool = toolOf();
  const lookup = lookupOf(parsedMapping());

  it("runs an alias as its canonical value, and says so", () => {
    const b = buildCall(tool, { region: "DC-B1" }, { repos: REPOS, now: NOW, aliases: lookup });
    assert.ok(b.ok);
    assert.deepEqual(b.argv, ["/bin/echo", "--region=region-b"]);
    assert.deepEqual(b.args, { region: "region-b" });
    assert.deepEqual(b.aliased, [{ arg: "region", from: "DC-B1", to: "region-b" }]);
    const v = buildCall(tool, { region: "region-c" }, { repos: REPOS, now: NOW, aliases: lookup });
    assert.ok(v.ok);
    assert.equal(v.aliased, undefined, "a value is no alias");
  });

  it("refuses an unknown value, listing the values and saying aliases are taken", () => {
    const b = buildCall(tool, { region: "dc-zz" }, { repos: REPOS, now: NOW, aliases: lookup });
    assert.equal(b.ok, false);
    assert.equal(
      b.ok ? "" : b.reason,
      `argument "region" must be one of: region-a, region-b, region-c, or a known alias of one from acme_monorepo:${MAPPING}; "dc-zz" is neither`,
    );
    const long = buildCall(
      tool,
      { region: `dc-${"x".repeat(300)}` },
      { repos: REPOS, now: NOW, aliases: lookup },
    );
    assert.equal(long.ok, false);
    assert.ok(!long.ok && !long.reason.includes("xxxx"), "a long value isn't echoed");
    const num = buildCall(tool, { region: 7 }, { repos: REPOS, now: NOW, aliases: lookup });
    assert.ok(!num.ok && /must be one of/.test(num.reason));
  });

  it("refuses an ambiguous alias", () => {
    const amb = lookupOf({
      groups: [
        {
          members: [
            { name: "region-a", dcs: ["dc-x"] },
            { name: "region-b", dcs: ["dc-x"] },
          ],
        },
      ],
    });
    const b = buildCall(tool, { region: "dc-x" }, { repos: REPOS, now: NOW, aliases: amb });
    assert.equal(b.ok, false);
    assert.match(
      b.ok ? "" : b.reason,
      /"dc-x" is an alias of more than one value \(region-a, region-b\).*give the value itself/,
    );
  });

  it("says why aliases can't be used now, and still takes the values", () => {
    const down: AliasLookup = {
      table: () => ({ unavailable: "repo acme_monorepo isn't registered", source: "x" }),
    };
    const b = buildCall(tool, { region: "dc-a1" }, { repos: REPOS, now: NOW, aliases: down });
    assert.match(
      b.ok ? "" : b.reason,
      /or a known alias of one from x \(its aliases are unavailable now: repo acme_monorepo isn't registered\)/,
    );
    assert.ok(buildCall(tool, { region: "region-a" }, { repos: REPOS, now: NOW, aliases: down }).ok);
    const none = buildCall(tool, { region: "dc-a1" }, { repos: REPOS, now: NOW });
    assert.match(none.ok ? "" : none.reason, /aliases aren't available here/);
    assert.ok(buildCall(tool, { region: "region-a" }, { repos: REPOS, now: NOW }).ok);
  });

  it("never lets a value outside the values through, whatever a table answers", () => {
    const hostile: AliasLookup = {
      table: () => ({ source: "x", commit: "c".repeat(40), get: () => ({ value: "region-z; rm -rf /" }) }),
    };
    const b = buildCall(tool, { region: "dc-a1" }, { repos: REPOS, now: NOW, aliases: hostile });
    assert.equal(b.ok, false);
    assert.match(b.ok ? "" : b.reason, /must be one of: region-a, region-b, region-c$/);
    // A table compiled from a file can't either: an entry outside the values is left out.
    const z1 = lookupOf({ groups: [{ members: [{ name: "region-z", dcs: ["dc-z1"] }] }] });
    assert.equal(buildCall(tool, { region: "dc-z1" }, { repos: REPOS, now: NOW, aliases: z1 }).ok, false);
  });

  it("guards and defaults see the canonical value", () => {
    const guarded = toolOf({ optional: true, default: "region-a" }, [
      "/bin/echo",
      "{if:region=region-b}--legacy",
      "--region={region}",
    ]);
    const b = buildCall(guarded, { region: "dc-b2" }, { repos: REPOS, now: NOW, aliases: lookup });
    assert.ok(b.ok);
    assert.deepEqual(b.argv, ["/bin/echo", "--legacy", "--region=region-b"]);
    const d = buildCall(guarded, {}, { repos: REPOS, now: NOW, aliases: lookup });
    assert.ok(d.ok);
    assert.deepEqual(d.argv, ["/bin/echo", "--region=region-a"]);
    assert.throws(() => toolOf({ optional: true, default: "dc-a1" }), /default/);
  });
});

// ---- The alias index, over a real repo ----

const gitPort = realSourceGit({ secrets: () => new Map(), readOnly: true });

async function pushed(r: TempRepo, commit: string): Promise<void> {
  await git(["update-ref", "refs/remotes/origin/main", commit], r.dir);
}

function repoOf(r: TempRepo): ResolvedRepo {
  const entry = RepoEntry.parse({
    id: "acme_monorepo",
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
    assert.equal(await w.resolve("dc-a1"), "region-a");
    assert.equal(await w.resolve("dc-b2"), "region-b");
    assert.deepEqual(w.told, []);
    const moved = MAPPING_YAML.replace("dcs: [dc-c1]", "dcs: [dc-c1, dc-c2]").replace("dc-a2", "dc-a3");
    const c2 = await w.repo.commit({ [MAPPING]: moved });
    assert.match(await w.resolve("dc-c2"), /^refused: .*"dc-c2" is neither/, "a local commit isn't read");
    await pushed(w.repo, c2);
    assert.equal(await w.resolve("dc-c2"), "region-c");
    assert.equal(await w.resolve("dc-a3"), "region-a");
    assert.match(await w.resolve("dc-a2"), /is neither/, "a removed alias is gone");
  });

  it("uses tracked files only, never the working tree", async () => {
    const w = await world();
    w.repo.write({ [MAPPING]: MAPPING_YAML.replace("dc-a1", "dc-a9") });
    writeFileSync(join(w.repo.dir, "mapping", "untracked.yaml"), "x: 1\n");
    assert.equal(await w.resolve("dc-a1"), "region-a");
    assert.match(await w.resolve("dc-a9"), /is neither/);
    // A file that exists only in the working tree isn't read either.
    const u = await world({
      tools: [
        toolOf({ aliases: aliasesOf({ from: { repo: "acme_monorepo", path: "mapping/untracked.yaml" } }) }),
      ],
    });
    writeFileSync(join(u.repo.dir, "mapping", "untracked.yaml"), MAPPING_YAML);
    await u.index.refresh();
    const t = u.index.table(argOf({ from: { repo: "acme_monorepo", path: "mapping/untracked.yaml" } }));
    assert.ok("unavailable" in t && /isn't a file/.test(t.unavailable));
  });

  it("looks the commit up at most every 5 s, unless forced (the daemon's tick)", async () => {
    const w = await world({ ttl: 60_000 });
    assert.equal(await w.resolve("dc-a1"), "region-a");
    await pushed(w.repo, await w.repo.commit({ [MAPPING]: MAPPING_YAML.replace("dc-a1", "dc-a5") }));
    assert.equal(await w.resolve("dc-a1"), "region-a", "the cached commit");
    await w.index.refresh(true);
    assert.equal(await w.resolve("dc-a5"), "region-a");
  });

  it("makes the aliases unavailable when the repo or file is missing, tells the owner once, keeps the enum", async () => {
    const w = await world({ files: { "README.md": "x\n" } });
    assert.match(
      await w.resolve("dc-a1"),
      /its aliases are unavailable now: mapping\/acme_mapping\.yaml isn't a file/,
    );
    assert.equal(await w.resolve("region-a"), "region-a");
    await w.index.refresh(true);
    assert.equal(w.told.length, 1);
    assert.match(
      w.told[0] as string,
      /^Aliases from acme_monorepo:mapping\/acme_mapping\.yaml are unavailable .*acme_status's `region` takes only its values/,
    );
    // It comes back by itself once the file is there, and a later outage is told again.
    await pushed(w.repo, await w.repo.commit({ [MAPPING]: MAPPING_YAML }));
    assert.equal(await w.resolve("dc-a1"), "region-a");
    w.repos.length = 0;
    assert.match(await w.resolve("dc-a1"), /unavailable now: repo acme_monorepo isn't registered/);
    await w.index.refresh(true);
    assert.equal(w.told.length, 2);
    assert.match(w.told[1] as string, /repo acme_monorepo isn't registered/);
  });

  it("refuses a file that doesn't parse", async () => {
    const w = await world({ files: { [MAPPING]: "groups: [unclosed\n" } });
    assert.match(await w.resolve("dc-a1"), /isn't valid YAML/);
    assert.equal(w.told.length, 1);
  });

  it("warns about ambiguous aliases once per mapping version, and refuses them", async () => {
    const amb = MAPPING_YAML.replace("dcs: [dc-c1]", "dcs: [dc-c1, dc-a1]");
    const w = await world({ files: { [MAPPING]: amb } });
    assert.match(
      await w.resolve("dc-a1"),
      /"dc-a1" is an alias of more than one value \(region-a, region-c\)/,
    );
    assert.equal(await w.resolve("dc-a2"), "region-a");
    await w.index.refresh(true);
    await w.index.refresh(true);
    assert.equal(w.told.length, 1);
    assert.match(
      w.told[0] as string,
      /acme_status's `region` aliases from .*1 alias names more than one value.*dc-a1 \(region-a, region-c\)/,
    );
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
      audit: new AuditLog(db),
      actor: "session:test",
      sandbox: OPEN,
      aliases,
    };
    const r = await runTool(toolOf(), { region: "dc-a2" }, opts);
    assert.equal(r.outcome, "ok");
    assert.equal(r.text, "--region=region-a\n");
    assert.equal(r.note, "region: `dc-a2` → `region-a`");
    assert.equal(refreshed, 1);
    const row = db.prepare("SELECT refs FROM audit WHERE kind = 'tool.call'").get() as { refs: string };
    assert.deepEqual(JSON.parse(row.refs).aliased, [{ arg: "region", from: "dc-a2", to: "region-a" }]);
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
      `A region's status.\n\n\`region\` also takes a known alias of one of its values, from acme_monorepo:${MAPPING}.`,
    );
    const schema = z.object(def.inputSchema);
    assert.ok(schema.safeParse({ region: "dc-a1" }).success);
    assert.equal(
      (schema.shape.region as z.ZodString | undefined)?.description,
      `Which region. One of: region-a, region-b, region-c, or a known alias of one from acme_monorepo:${MAPPING}.`,
    );
  });
});
