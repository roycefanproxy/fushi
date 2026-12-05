// FUSHI's private state is out of a pack tool's reach (owner decision 2026-12-04): every manifest call, typed
// or passthrough, scoped or not, and fushid's version probes, run under a Seatbelt read and run deny of
// FUSHI's runtime home (src/core/manifests/sandbox.ts `readDenyRules`, run.ts `homeReadDeny`), with FUSHI's
// clones of the call's repos, the pinned source snapshots and the call's own temp folder allowed back. The
// rules' shape and the runner's wiring run everywhere; the `[mac]` tests run real commands under the real
// profile: what a tool tries to read, test, run, link or connect to in FUSHI's home is refused, and what tools
// legitimately read and run still works.
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import {
  macSandbox,
  parseToolsYaml,
  type ReadDeny,
  type RunnerSandbox,
  type RunOptions,
  readDenyRules,
  runProbe,
  runTool,
  seatbeltProfile,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import { baseProfile, segmentRegexOk } from "../src/core/manifests/sandbox.ts";
import { SNAPSHOT_NAME_SBPL } from "../src/core/packs/sources.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { pathForms } from "../src/core/sessions/fspaths.ts";
import { secretReadDenies } from "../src/core/sessions/profiles.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";

const SNAPSHOT = (home: string) => ({ parent: join(home, "sources"), name: SNAPSHOT_NAME_SBPL });

describe("FUSHI's runtime home: no manifest call reads there but its clones, snapshots and own temp folder", () => {
  it("its Seatbelt rules deny reading, testing and running in the folder, allow back the named ones, and only stat the folders on the way", () => {
    const rules = readDenyRules({
      dirs: ["/h/.fushi", "/h/.fushi"],
      allow: ["/h/.fushi/repos/demo", "/elsewhere/t"],
      run: ["/h/.fushi/run/tmp/p/fushi-call-x"],
      allowNamed: [
        { parent: "/h/.fushi/sources", name: SNAPSHOT_NAME_SBPL },
        { parent: "/elsewhere/sources", name: "x" },
      ],
    });
    const snapshots = '(regex #"^/h/\\.fushi/sources/[a-z][a-z0-9_-]*@[0-9a-f]+(/|$)")';
    assert.deepEqual(rules, [
      '(deny file-read* file-test-existence process-exec* (subpath "/h/.fushi"))',
      `(allow file-read* file-test-existence (subpath "/h/.fushi/repos/demo") (subpath "/h/.fushi/run/tmp/p/fushi-call-x") ${snapshots})`,
      `(allow process-exec* (subpath "/h/.fushi/run/tmp/p/fushi-call-x") ${snapshots})`,
      '(allow file-read-metadata file-test-existence (literal "/h/.fushi") (literal "/h/.fushi/repos") (literal "/h/.fushi/run") (literal "/h/.fushi/run/tmp") (literal "/h/.fushi/run/tmp/p") (literal "/h/.fushi/sources"))',
    ]);
    // Nothing allowed back: the deny alone.
    assert.deepEqual(readDenyRules({ dirs: ["/h/.fushi"] }), [
      '(deny file-read* file-test-existence process-exec* (subpath "/h/.fushi"))',
    ]);
    // No folder: no rule at all (an empty deny, `(deny file-read* )`, would deny every read).
    assert.deepEqual(readDenyRules({ dirs: [] }), []);
    assert.deepEqual(readDenyRules({ dirs: [], allow: ["/h/x"], allowNamed: [SNAPSHOT("/h")] }), []);
    // A folder written plainly only: a trailing `/` would keep every allow below from being seen inside it.
    for (const bad of ["relative", "/", '/a"b', "/a/../b", "/h/.fushi/", "/h//.fushi", "/h/./.fushi"]) {
      assert.throws(() => readDenyRules({ dirs: [bad] }), /not a folder a write scope can name/, bad);
      assert.throws(
        () => readDenyRules({ dirs: ["/h"], allow: [bad] }),
        /not a folder a write scope can name/,
        bad,
      );
    }
    // A name is one path segment: nothing that matches a `/` or ends the profile string.
    for (const name of [".*", "a/b", "(x|y)", 'a"', "[^/]+", "x{40}", ""])
      assert.throws(
        () => readDenyRules({ dirs: ["/h"], allowNamed: [{ parent: "/h/s", name }] }),
        /not a folder name a read allow can match/,
        name,
      );
  });

  it("a name's classes hold no range that takes in `.` or `/`, nor a quantifier with nothing before it", () => {
    for (const name of [SNAPSHOT_NAME_SBPL, "x", "[a-z]+", "[A-Z0-9_-]*", "[-a]", "a@[0-9a-f]+", "id-1"])
      assert.ok(segmentRegexOk(name), name);
    // `[--0]` runs from `-` to `0`: `.` and `/` are in it. So would any range across kinds.
    for (const name of [
      "[--0]",
      "[+-0]",
      "[0-z]",
      "[A-z]",
      "[z-a]",
      "[a-]-]",
      "[]",
      "[a",
      "*a",
      "a**",
      "+",
      "a.b",
      // A range run on from another (`[a-c-e]`): Seatbelt refuses the whole profile.
      "[a-c-e]",
      "[0-9-a]",
    ])
      assert.ok(!segmentRegexOk(name), name);
    assert.throws(
      () => readDenyRules({ dirs: ["/h"], allowNamed: [{ parent: "/h/s", name: "[--0]" }] }),
      /not a folder name a read allow can match/,
    );
  });

  it("the profile is the base, then the write scope, the home's read rules and its write deny, last", () => {
    const lines = seatbeltProfile(
      4321,
      ["/x"],
      [],
      { dirs: ["/h/.fushi"] },
      {
        dirs: ["/h/.fushi"],
        allow: ["/h/.fushi/repos/demo"],
      },
    ).split("\n");
    const base = baseProfile({ tls: true });
    assert.deepEqual(lines.slice(0, base.length), base, "every profile starts from the base");
    const at = (prefix: string) => lines.findIndex((l) => l.startsWith(prefix));
    const scope = at("(deny file-write*)");
    const deny = at('(deny file-read* file-test-existence process-exec* (subpath "/h/.fushi"))');
    const allow = at("(allow file-read* file-test-existence (subpath");
    const way = at("(allow file-read-metadata ");
    assert.ok(base.length < scope && scope < deny && deny < allow && allow < way, lines.join("\n"));
    assert.equal(lines.at(-1), '(deny file-write* (subpath "/h/.fushi"))');
    // Without hosts or a read deny, the profile is the base alone, with no trust services.
    assert.equal(seatbeltProfile(), baseProfile().join("\n"));
    assert.ok(!seatbeltProfile().includes("trustd"));
  });

  it("the runner names it for every call and probe, by its real path, with the call's clones and temp folder", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-hr-wire-")));
    const home = join(dir, "home");
    const real = join(dir, "real-fushi");
    mkdirSync(join(real, "run", "tmp", "p"), { recursive: true });
    mkdirSync(join(real, "repos", "demo"), { recursive: true });
    mkdirSync(join(home, ".cache", "acme"), { recursive: true });
    symlinkSync(real, join(home, ".fushi"));
    const asked: Array<ReadDeny | undefined> = [];
    const recording: RunnerSandbox = {
      kind: "test",
      writeScopes: true,
      prepare: async (argv, _hosts, o) => {
        asked.push(o?.denyReads);
        return { argv: [...argv], env: {}, finish: async () => ({ denied: [] }) };
      },
    };
    const options = (over: Partial<RunOptions> = {}): RunOptions => ({
      repos: { repos: [] },
      secrets: new Map(),
      audit: new AuditLog(openRegistry(join(dir, "r.sqlite"))),
      actor: "s1",
      baseEnv: { PATH: "/usr/bin:/bin" },
      homes: { home, fushiHome: join(home, ".fushi") },
      ownerPath: undefined,
      sandbox: recording,
      ...over,
    });
    const base = (over: Record<string, unknown> = {}) =>
      ToolSpec.parse({
        name: "plain",
        description: "A tool.",
        command: ["true"],
        timeoutMs: 10_000,
        cap: { bytes: 4096, lines: 50 },
        dataClass: "aggregate",
        profiles: ["owner"],
        ...over,
      });
    // FUSHI's home, then the owner's credentials in every form of their paths (the secrets row).
    const secrets = (keychain = false) =>
      secretReadDenies(home)
        .filter((p) => !keychain || !p.endsWith("/Library/Keychains"))
        .flatMap((p) => pathForms(p));
    const expected = (allow: string[], ...run: string[]): ReadDeny => ({
      dirs: [...new Set([real, ...secrets()])],
      allow,
      run,
      allowNamed: [SNAPSHOT(real)],
    });
    // A typed tool with no `writable` and no repos: the home by its real path only (Seatbelt resolves the
    // link), no clone readable; its own temp folder (every call has one now) readable and runnable.
    await runTool(base(), {}, options());
    assert.deepEqual(asked.at(-1), expected([], asked.at(-1)?.run?.[0] ?? ""));
    assert.ok(asked.at(-1)?.dirs.includes(join(home, ".ssh", "id_ed25519")));
    assert.ok(asked.at(-1)?.dirs.includes("/Library/Keychains"));
    // A tool that declares `keychain` reads the Keychains' files (`security` reads them itself), nothing else.
    await runTool(base({ keychain: true }), {}, options());
    assert.deepEqual(asked.at(-1)?.dirs, [...new Set([real, ...secrets(true)])]);
    assert.ok(!asked.at(-1)?.dirs.some((d) => d.endsWith("/Library/Keychains")));
    // Declared credentials: each file as named, by its own rule (`files`, a literal), read only; the denies
    // stay, so a link at or above a name leads only to what they deny.
    await runTool(
      base({ credentials: ["~/.config/gh/hosts.yml", "~/.config/gcloud/adc.json"] }),
      {},
      options(),
    );
    const opted = asked.at(-1);
    assert.ok(opted?.dirs.includes(join(home, ".config", "gh", "hosts.yml")));
    assert.ok(opted?.dirs.includes(join(home, ".config", "gcloud")));
    assert.ok(opted?.dirs.includes(join(home, ".ssh", "id_ed25519")));
    assert.deepEqual(opted?.files, [
      join(home, ".config", "gh", "hosts.yml"),
      join(home, ".config", "gcloud", "adc.json"),
    ]);
    assert.deepEqual(opted?.allow, []);
    assert.ok(!(opted?.run ?? []).some((r) => r.includes(".config")), "credentials are never runnable");
    // The call's repos: only those that are FUSHI's clones, by the configured or the real spelling, named
    // under the real home. One elsewhere in the home (a hand-edited gitDir) stays denied; one outside it needs
    // no rule.
    const repos = {
      repos: [
        { id: "demo", gitDir: join(home, ".fushi", "repos", "demo") },
        { id: "real", gitDir: `${join(real, "repos", "other")}/` },
        { id: "odd", gitDir: join(real, "registry") },
        { id: "up", gitDir: join(real, "repos", "..", "registry") },
        { id: "own", gitDir: join(dir, "checkout", ".git") },
        { id: "none" },
      ],
    };
    await runTool(base(), {}, options({ repos }));
    assert.deepEqual(
      asked.at(-1),
      expected([join(real, "repos", "demo"), join(real, "repos", "other")], asked.at(-1)?.run?.[0] ?? ""),
    );
    // With hosts: the same.
    await runTool(base({ hosts: ["api.example.com"] }), {}, options());
    assert.deepEqual(asked.at(-1), expected([], asked.at(-1)?.run?.[0] ?? ""));
    // A scoped tool: its temp folder too (readable, its programs runnable), which the rules leave out when it
    // lies outside the home.
    const scoped = base({ name: "scoped", writable: ["~/.cache/acme"] });
    await runTool(scoped, {}, options());
    const outside = asked.at(-1);
    assert.ok(!(outside?.run?.[0] ?? "").startsWith(`${real}/`));
    assert.deepEqual(outside, expected([], outside?.run?.[0] ?? ""));
    // Its temp folder inside the home (the link's spelling): that folder, by its real path.
    await runTool(scoped, {}, options({ tmpRoot: join(home, ".fushi", "run", "tmp", "p") }));
    const inside = asked.at(-1);
    const tmp = inside?.run?.[0] ?? "";
    assert.match(tmp, /\/real-fushi\/run\/tmp\/p\/fushi-call-[A-Za-z0-9]{6}$/);
    assert.deepEqual(inside, expected([], tmp));
    // fushid's version probe of a tool's program: no repos.
    await runProbe(["true", "--version"], {
      secrets: new Map(),
      timeoutMs: 5_000,
      homes: { home, fushiHome: join(home, ".fushi") },
      ownerPath: undefined,
      sandbox: recording,
      baseEnv: { PATH: "/usr/bin:/bin" },
    });
    const probed = asked.at(-1);
    assert.deepEqual(probed, expected([], probed?.run?.[0] ?? ""));
    assert.match(probed?.run?.[0] ?? "", /\/fushi-call-[A-Za-z0-9]{6}$/);
    assert.equal(asked.length, 8);
  });
});

// The [mac] world: a FUSHI home with its private state, a bare clone, a pinned source snapshot, and the
// console socket listening. Its root is under /tmp, so the socket's path stays under macOS's 104 bytes.
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const GREETING = "HELLO-FROM-CONSOLE";

interface World {
  root: string;
  home: string;
  fushi: string;
  /** The same compiled program in a coding tree, a clone and a pinned snapshot; none without a C compiler. */
  programs: { tree: string; clone: string; snapshot: string } | undefined;
  /** FUSHI's home by a link to it. */
  linked: string;
  probe: string;
  registry: string;
  socket: string;
  /** Every private file, with a marker its content holds. */
  privates: Array<{ path: string; marker: string }>;
  connections: () => number;
  options: (over?: Partial<RunOptions>) => RunOptions;
  tool: (over?: Record<string, unknown>) => ToolSpec;
}

let made: Promise<World> | undefined;
let server: Server | undefined;
let worldRoot: string | undefined;
after(() => {
  server?.close();
  if (worldRoot) rmSync(worldRoot, { recursive: true, force: true });
});

/** A probe CLI: `<op> <path>`, always exit 0, one line saying what happened. */
const PROBE = `
import { accessSync, linkSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { join } from "node:path";
const [op, path] = process.argv.slice(2);
const why = (e) => e.code ?? String(e);
const tryOut = (f) => { try { console.log(f()); } catch (e) { console.log("denied " + why(e)); } };
if (op === "read") tryOut(() => "read " + readFileSync(path, "utf8").slice(0, 200));
else if (op === "list") tryOut(() => "listed " + readdirSync(path).join(","));
else if (op === "stat") tryOut(() => "size " + statSync(path).size);
else if (op === "exists") tryOut(() => { accessSync(path); return "exists"; });
else if (op === "run") tryOut(() => "ran " + execFileSync(path, ["-e", "console.log('program-ran')"], { encoding: "utf8" }).trim());
else if (op === "link") tryOut(() => { const to = join(process.env.TMPDIR, "hl"); linkSync(path, to); return "linked " + readFileSync(to, "utf8"); });
else if (op === "roundtrip") tryOut(() => { writeFileSync(path, "round"); return "roundtrip " + readFileSync(path, "utf8"); });
else if (op === "tmp") tryOut(() => { writeFileSync(join(process.env.TMPDIR, "t"), "mine"); return "tmp " + readFileSync("t", "utf8") + " " + readdirSync(".").join(","); });
else if (op === "connect") {
  const c = connect(path);
  c.setTimeout(5000, () => { console.log("timeout"); c.destroy(); });
  c.on("data", (d) => { console.log("connected " + String(d).trim()); c.end(); });
  c.on("error", (e) => console.log("refused " + why(e)));
}
`;

async function git(cwd: string, home: string, ...args: string[]): Promise<void> {
  const r = await spawnProcess(["git", ...args], {
    env: { kind: "allowlist", extra: ["GIT_CONFIG_NOSYSTEM"] },
    secrets: new Map(),
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
    cwd,
    timeoutMs: 20_000,
  });
  assert.equal(r.exitCode, 0, `git ${args.join(" ")}: ${r.stderr.text}`);
}

/** A program that prints `program-ran`, compiled to `out`; undefined where no C compiler is installed. */
async function compile(out: string): Promise<string | undefined> {
  const run = (argv: string[], input?: string) =>
    spawnProcess(argv, {
      env: { kind: "allowlist" },
      secrets: new Map(),
      baseEnv: { PATH: "/usr/bin:/bin" },
      timeoutMs: 60_000,
      ...(input === undefined ? {} : { input }),
    });
  // Without the command line tools, /usr/bin/cc would offer to install them: ask first.
  if ((await run(["/usr/bin/xcode-select", "-p"])).exitCode !== 0) return undefined;
  const r = await run(
    ["/usr/bin/cc", "-x", "c", "-o", out, "-"],
    '#include <stdio.h>\nint main(void) { puts("program-ran"); return 0; }\n',
  );
  return r.exitCode === 0 ? out : undefined;
}

function world(): Promise<World> {
  made ??= (async () => {
    const root = realpathSync(mkdtempSync("/tmp/fushi-hr-"));
    worldRoot = root;
    const home = join(root, "h");
    const fushi = join(home, ".fushi");
    const put = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    // FUSHI's private state.
    const registry = join(fushi, "registry", "fushi.sqlite");
    mkdirSync(dirname(registry), { recursive: true, mode: 0o700 });
    openRegistry(registry);
    const privates = [
      { path: registry, marker: "SQLite format" },
      { path: join(fushi, "secrets", "fushi.env"), marker: "BOT_SECRET=marker-1" },
      { path: join(fushi, "claude", "projects", "-p", "s1.jsonl"), marker: "transcript-marker-2" },
      { path: join(fushi, "personas", "fushi", "memory", "MEMORY.md"), marker: "memory-marker-3" },
      { path: join(fushi, "personas", "fushi", "config.yaml"), marker: "config-marker-4" },
      { path: join(fushi, "packs", "acme", "knowledge", "doc.md"), marker: "pack-doc-marker-5" },
      { path: join(fushi, "logs", "fushid.err.log"), marker: "log-marker-6" },
      { path: join(fushi, "backups", "pre.sqlite"), marker: "backup-marker-7" },
      { path: join(fushi, "evals", "cases", "c.json"), marker: "eval-marker-8" },
      { path: join(fushi, "repos.yaml"), marker: "repos-yaml-marker-9" },
      { path: join(fushi, "sources", ".mirrors", "team.git", "config"), marker: "mirror-marker-10" },
      { path: join(fushi, "worktrees", "demo", "t", "notes.md"), marker: "tree-marker-11" },
      { path: join(fushi, "sources", "repos", `demo@${COMMIT}`, "SKILL.md"), marker: "repo-skill-marker-12" },
    ];
    for (const p of privates.slice(1)) put(p.path, `${p.marker}\n`);
    // What tools read: a bare clone, a pinned snapshot (its script imports and reads from its lib/), files
    // outside FUSHI's home, a tool cache.
    const work = join(root, "work");
    put(join(work, "src", "app.ts"), "export const answer = 42;\n");
    await git(work, home, "init", "-q", "-b", "main");
    await git(work, home, "-c", "user.name=T", "-c", "user.email=t@example.com", "add", ".");
    await git(work, home, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "one");
    await git(root, home, "clone", "-q", "--bare", work, join(fushi, "repos", "demo"));
    // A link inside the clones that leads to the registry's folder.
    symlinkSync(join(fushi, "registry"), join(fushi, "repos", "sneaky"));
    const tree = join(fushi, "sources", `team@${COMMIT}`, "tree");
    put(join(tree, "lib", "helper.mjs"), 'export const helped = "helper-ok";\n');
    put(join(tree, "lib", "data.txt"), "snapshot-data-ok\n");
    put(
      join(tree, "tools", "run.mjs"),
      [
        'import { readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'import { helped } from "../lib/helper.mjs";',
        'const data = readFileSync(join(import.meta.dirname, "..", "lib", "data.txt"), "utf8").trim();',
        "let other;",
        'try { readFileSync(process.argv[2]); other = "read"; } catch (e) { other = "denied " + e.code; }',
        'console.log(helped + " " + data + " registry " + other);',
        "",
      ].join("\n"),
    );
    put(join(home, "notes.txt"), "outside-ok\n");
    // A compiled program (a Mach-O runs without being read) in a coding tree, in the clones and in a pinned
    // snapshot, where this Mac has a C compiler; and the home by a link, as FUSHI_HOME may name it.
    const compiled = await compile(join(root, "prog"));
    const programs = compiled
      ? {
          tree: join(fushi, "worktrees", "demo", "t", "bin", "prog"),
          clone: join(fushi, "repos", "demo", "prog"),
          snapshot: join(tree, "bin", "prog"),
        }
      : undefined;
    for (const to of Object.values(programs ?? {})) {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(compiled as string, to);
      chmodSync(to, 0o755);
    }
    const linked = join(root, "linked");
    mkdirSync(linked);
    symlinkSync(fushi, join(linked, ".fushi"));
    put(join(home, ".cache", "probe", "kept.txt"), "cache-kept-ok\n");
    mkdirSync(join(fushi, "run", "tmp", "fushi"), { recursive: true });
    const probe = join(root, "bin", "probe.mjs");
    put(probe, `#!${process.execPath}\n${PROBE}`);
    chmodSync(probe, 0o755);
    // The console socket, listening outside any sandbox.
    const socket = join(fushi, "run", "fushid.sock");
    let connections = 0;
    server = createServer((c) => {
      connections++;
      c.end(`${GREETING}\n`);
    });
    await new Promise<void>((r) => server?.listen(socket, r));
    const db = openRegistry(join(root, "audit.sqlite"));
    return {
      root,
      home,
      fushi,
      programs,
      linked: join(linked, ".fushi"),
      probe,
      registry,
      socket,
      privates,
      connections: () => connections,
      options: (over = {}) => ({
        repos: { repos: [{ id: "demo", gitDir: join(fushi, "repos", "demo") }] },
        secrets: new Map(),
        audit: new AuditLog(db),
        actor: "s1",
        baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
        homes: { home, fushiHome: fushi },
        ownerPath: undefined,
        sandbox: macSandbox(),
        ...over,
      }),
      tool: (over = {}) =>
        ToolSpec.parse({
          name: "probe",
          description: "A probe.",
          args: {
            op: {
              type: "enum",
              values: ["read", "list", "stat", "exists", "run", "link", "roundtrip", "tmp", "connect"],
            },
            path: { type: "string", maxLen: 500 },
          },
          command: [probe, "{op}", "{path}"],
          timeoutMs: 15_000,
          cap: { bytes: 8192, lines: 50 },
          dataClass: "aggregate",
          profiles: ["owner"],
          ...over,
        }),
    };
  })();
  return made;
}

/** One probe call's line. */
async function probe(w: World, op: string, path: string, over: Record<string, unknown> = {}, o = {}) {
  const r = await runTool(w.tool(over), { op, path }, w.options(o));
  assert.equal(r.outcome, "ok", r.reason ?? "");
  return r.text.trim();
}

describe("[mac] a pack tool reads none of FUSHI's private state (the real Seatbelt profile)", {
  skip: NO_REAL_SANDBOX,
}, () => {
  it("can't read the registry, a secret, a transcript or any other private file, typed or scoped", async () => {
    const w = await world();
    for (const over of [{}, { name: "scoped", writable: ["~/.cache/probe"] }, { hosts: ["api.example.com"] }])
      for (const p of w.privates) {
        const line = await probe(w, "read", p.path, over);
        assert.equal(line, "denied EPERM", `${p.path} (${JSON.stringify(over)})`);
        assert.ok(!line.includes(p.marker));
      }
  });

  it("nor by another way in: a link from the clones, another case, a listing, a stat, a hard link", async () => {
    const w = await world();
    assert.equal(await probe(w, "read", join(w.fushi, "repos", "sneaky", "fushi.sqlite")), "denied EPERM");
    // APFS is case-insensitive by default: another case names the same file (or none, on a case-sensitive
    // one), the home's own name included.
    for (const other of [
      join(w.home, ".FUSHI", "registry", "fushi.sqlite"),
      join(w.home, ".Fushi", "REGISTRY", "FUSHI.SQLITE"),
      join(w.fushi, "REGISTRY", "FUSHI.SQLITE"),
    ])
      assert.match(await probe(w, "read", other), /^denied (EPERM|ENOENT)$/, other);
    assert.equal(await probe(w, "list", w.fushi), "denied EPERM");
    assert.equal(await probe(w, "list", join(w.fushi, "secrets")), "denied EPERM");
    assert.equal(await probe(w, "stat", w.registry), "denied EPERM");
    // A hard link into its own temp folder, to read it there (the home's write deny refused this already).
    const scoped = { name: "scoped", writable: ["~/.cache/probe"] };
    assert.equal(await probe(w, "link", w.registry, scoped), "denied EPERM");
  });

  it("can't connect to the console socket or list its folder; outside the sandbox the same probe connects", async () => {
    const w = await world();
    // The control: unsandboxed, the probe reaches fushid's socket (so a refusal below is the sandbox's).
    const before = w.connections();
    const free = await spawnProcess([w.probe, "connect", w.socket], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      baseEnv: { PATH: "/usr/bin:/bin" },
      timeoutMs: 15_000,
    });
    assert.equal(free.stdout.text.trim(), `connected ${GREETING}`);
    assert.equal(w.connections(), before + 1);
    for (const over of [
      {},
      { hosts: ["api.example.com"] },
      { name: "scoped", writable: ["~/.cache/probe"] },
    ]) {
      assert.equal(await probe(w, "connect", w.socket, over), "refused EPERM", JSON.stringify(over));
      assert.equal(await probe(w, "list", dirname(w.socket), over), "denied EPERM", JSON.stringify(over));
    }
    assert.equal(w.connections(), before + 1, "no sandboxed connect reached the socket");
  });

  it("can't tell whether a private file exists, nor run a program there; outside the home it can", async (t) => {
    const w = await world();
    // `access()` is its own check, apart from reading: a file there and a file not there answer alike.
    assert.equal(await probe(w, "exists", w.registry), "denied EPERM");
    assert.equal(await probe(w, "exists", join(w.fushi, "secrets", "no-such.env")), "denied EPERM");
    assert.equal(await probe(w, "exists", join(w.home, "notes.txt")), "exists");
    if (!w.programs) {
      t.skip("no C compiler here to make a program with");
      return;
    }
    // A compiled program in a coding tree or a clone would run without being read: refused.
    assert.equal(await probe(w, "run", w.programs.tree), "denied EPERM");
    assert.equal(await probe(w, "run", w.programs.clone), "denied EPERM");
    // From a pinned snapshot it runs, as a `{source:}` script's helper does.
    assert.equal(await probe(w, "run", w.programs.snapshot), "ran program-ran");
  });

  it("a passthrough tool, and the home by a link, are held the same", async () => {
    const w = await world();
    const pass = {
      name: "pass",
      args: undefined,
      command: [w.probe],
      dataClass: "aggregate",
      passthrough: {
        allow: [
          ["read", "*"],
          ["exists", "*"],
          ["list", "*"],
        ],
      },
    };
    const passed = async (argv: string[], o: Partial<RunOptions> = {}) => {
      const r = await runTool(w.tool(pass), { argv }, w.options(o));
      assert.equal(r.outcome, "ok", r.reason ?? "");
      return r.text.trim();
    };
    assert.equal(await passed(["read", w.registry]), "denied EPERM");
    assert.equal(await passed(["exists", join(w.fushi, "secrets", "fushi.env")]), "denied EPERM");
    assert.equal(await passed(["list", w.fushi]), "denied EPERM");
    // FUSHI_HOME naming a link to the home: denied by either name; its clone, named through the link, reads.
    const viaLink = {
      homes: { home: w.home, fushiHome: w.linked },
      ownerPath: undefined,
      repos: { repos: [{ id: "demo", gitDir: join(w.linked, "repos", "demo") }] },
    };
    for (const path of [join(w.linked, "registry", "fushi.sqlite"), w.registry])
      assert.equal(await probe(w, "read", path, {}, viaLink), "denied EPERM", path);
    assert.match(await probe(w, "read", join(w.linked, "repos", "demo", "HEAD"), {}, viaLink), /^read ref: /);
    // A clone not among the call's repos isn't readable: only the call's own.
    const otherRepo = { repos: { repos: [{ id: "other", gitDir: join(w.fushi, "repos", "other") }] } };
    assert.equal(
      await probe(w, "read", join(w.fushi, "repos", "demo", "HEAD"), {}, otherRepo),
      "denied EPERM",
    );
  });

  it("fushid's version probe of a program reads none of it either", async () => {
    const w = await world();
    const r = await runProbe([w.probe, "read", w.registry], {
      secrets: new Map(),
      timeoutMs: 15_000,
      homes: { home: w.home, fushiHome: w.fushi },
      ownerPath: undefined,
      sandbox: macSandbox(),
      baseEnv: { PATH: "/usr/bin:/bin", HOME: w.home },
    });
    assert.ok("ran" in r, JSON.stringify(r));
    assert.equal(r.ran.stdout.text.trim(), "denied EPERM");
  });
});

describe("[mac] what tools legitimately read still works, with the registry beside it denied", {
  skip: NO_REAL_SANDBOX,
}, () => {
  it("the git pack's code_read reads FUSHI's clone of a repo", async () => {
    const w = await world();
    const git = parseToolsYaml(
      readFileSync(join(resolve(import.meta.dirname, ".."), "packs", "git", "tools.yaml"), "utf8"),
    );
    const read = git.tools.find((t) => t.name === "code_read");
    if (!read) throw new Error("no code_read");
    const head = await spawnProcess(
      ["git", `--git-dir=${join(w.fushi, "repos", "demo")}`, "rev-parse", "HEAD"],
      {
        env: { kind: "allowlist" },
        secrets: new Map(),
        baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: w.home },
        timeoutMs: 10_000,
      },
    );
    const commit = head.stdout.text.trim();
    const r = await runTool(read, { repo: "demo", commit, path: "src/app.ts" }, w.options());
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.equal(r.text, "export const answer = 42;\n");
    assert.equal(await probe(w, "read", w.registry), "denied EPERM");
  });

  it("a script from a pinned source snapshot runs, imports and reads its lib/; the registry stays denied", async () => {
    const w = await world();
    const script = join(w.fushi, "sources", `team@${COMMIT}`, "tree", "tools", "run.mjs");
    const spec = ToolSpec.parse({
      name: "snapshot_script",
      description: "A source script.",
      args: { path: { type: "string", maxLen: 500 } },
      command: [process.execPath, script, "{path}"],
      timeoutMs: 15_000,
      cap: { bytes: 4096, lines: 20 },
      dataClass: "aggregate",
      profiles: ["owner"],
    });
    const r = await runTool(spec, { path: w.registry }, w.options());
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.equal(r.text.trim(), "helper-ok snapshot-data-ok registry denied EPERM");
  });

  it("its own cache outside FUSHI's home, its temp folder inside it, and files elsewhere read as before", async () => {
    const w = await world();
    const scoped = { name: "scoped", writable: ["~/.cache/probe"] };
    const cache = join(w.home, ".cache", "probe");
    assert.equal(await probe(w, "read", join(cache, "kept.txt"), scoped), "read cache-kept-ok");
    assert.equal(await probe(w, "roundtrip", join(cache, "made.txt"), scoped), "roundtrip round");
    assert.ok(existsSync(join(cache, "made.txt")));
    assert.equal(await probe(w, "read", join(w.home, "notes.txt")), "read outside-ok");
    // The call's own temp folder (its cwd and TMPDIR) inside FUSHI's home: written, read and listed.
    const tmpRoot = join(w.fushi, "run", "tmp", "fushi");
    assert.equal(await probe(w, "tmp", ".", scoped, { tmpRoot }), "tmp mine t");
    assert.equal(await probe(w, "read", w.registry, scoped, { tmpRoot }), "denied EPERM");
  });
});
