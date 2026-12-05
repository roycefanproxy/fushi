// Setup (coordinator walkthrough §2.9, owner decisions 2026-11-17): the `setup:` steps in repos.yaml, the
// write-limited sandbox profile a step runs in, its environment, how its output is read, and the hash a
// [Run setup] card is bound to. On macOS a real step runs under the profile: it writes the tree and the
// cache only, can't read `~/.ssh` or the runtime home, can't rewrite the tree's `.git/config`, and reaches
// only its hosts through the proxy.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { RepoEntry, RepoRegistry, type SetupStep } from "../src/core/config/schema.ts";
import { baseProfile } from "../src/core/manifests/sandbox.ts";
import {
  gitWriteDenies,
  otherWorktreeAdmins,
  ownWorktreeAdmin,
  treeGitPlace,
} from "../src/core/process/git-denies.ts";
import { gitDenies } from "../src/core/sessions/profiles.ts";
import {
  dependencyChanges,
  dependencyHash,
  isDependencyFile,
  macSetupRunner,
  platformSetupRunner,
  pointsToScripts,
  type SetupPlaces,
  setupEnv,
  setupProfile,
  skippedScripts,
  Tail,
} from "../src/core/workspace/setup.ts";
import { spawnGit } from "../src/core/workspace/worktrees.ts";
import { git } from "./support/gitrepo.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";

const entry = (setup: unknown) => ({
  id: "fushi",
  remote: "git@code.example.com:me/fushi.git",
  defaultBranch: "main",
  allow: "code",
  setup,
});

describe("setup: the repos.yaml steps", () => {
  it("parses install and build steps with their defaults", () => {
    const r = RepoEntry.parse(
      entry([
        {
          name: "install",
          kind: "install",
          command: ["pnpm", "install", "--frozen-lockfile"],
          hosts: ["registry.npmjs.org"],
        },
        { name: "gen-protocol", kind: "build", command: ["pnpm", "gen:protocol"], timeoutMinutes: 5 },
      ]),
    );
    assert.deepEqual(r.setup, [
      {
        name: "install",
        kind: "install",
        command: ["pnpm", "install", "--frozen-lockfile"],
        hosts: ["registry.npmjs.org"],
        timeoutMinutes: 15,
        scripts: "off",
      },
      {
        name: "gen-protocol",
        kind: "build",
        command: ["pnpm", "gen:protocol"],
        hosts: [],
        timeoutMinutes: 5,
        scripts: "off",
      },
    ]);
    const on = RepoEntry.parse(
      entry([{ name: "i", kind: "install", command: ["npm", "ci"], scripts: "on" }]),
    );
    assert.equal(on.setup?.[0]?.scripts, "on");
  });

  it("refuses a build step with hosts or scripts, more than 5 steps, duplicate names, bad bounds", () => {
    const bad: unknown[] = [
      [{ name: "b", kind: "build", command: ["make"], hosts: ["registry.npmjs.org"] }],
      [{ name: "b", kind: "build", command: ["make"], scripts: "on" }],
      [{ name: "i", kind: "install", command: ["npm", "ci"], scripts: true }],
      [{ name: "i", kind: "install", command: [] }],
      [{ name: "I N", kind: "install", command: ["x"] }],
      [{ name: "i", kind: "install", command: ["x"], timeoutMinutes: 61 }],
      [{ name: "i", kind: "install", command: ["x"], hosts: ["*"] }],
      [{ name: "i", kind: "install", command: ["x"], env: { A: "b" } }],
      [
        { name: "a", kind: "build", command: ["x"] },
        { name: "a", kind: "build", command: ["y"] },
      ],
      Array.from({ length: 6 }, (_, i) => ({ name: `s${i}`, kind: "build", command: ["x"] })),
    ];
    for (const s of bad) assert.equal(RepoEntry.safeParse(entry(s)).success, false, JSON.stringify(s));
  });

  it("needs a remote: a legacy gitDir entry can't declare setup", () => {
    const r = RepoRegistry.safeParse({
      repos: [
        {
          id: "old",
          gitDir: "/work/old/.git",
          defaultBranch: "main",
          allow: "read",
          setup: [{ name: "b", kind: "build", command: ["make"] }],
        },
      ],
    });
    assert.equal(r.success, false);
  });
});

describe("setup: the step's sandbox profile and environment", () => {
  const places: SetupPlaces = {
    tree: "/Users/o/.fushi/worktrees/fushi/fushi-x-1a2b",
    cache: "/Users/o/.fushi/caches/fushi",
    clone: "/Users/o/.fushi/repos/fushi",
    home: "/Users/o",
    fushiHome: "/Users/o/.fushi",
    checkout: "/Users/o/src/fushi",
  };

  it("denies writes but the tree and the cache, re-denies the tree's git setup after its allow", () => {
    const p = setupProfile(places, undefined, 501).split("\n");
    const at = (re: RegExp) => p.findIndex((l) => re.test(l));
    // Every profile's base: `(deny default)`, then what commands need (no trust services without a proxy).
    assert.deepEqual(p.slice(0, baseProfile().length), baseProfile());
    assert.ok(p.includes("(deny network*)"));
    assert.ok(!p.some((l) => l.includes("network-outbound")), "no network without a proxy");
    const denyWrites = at(/^\(deny file-write\*\)$/);
    const allowTree = at(
      /^\(allow file-write\* \(subpath "\/Users\/o\/\.fushi\/worktrees\/fushi\/fushi-x-1a2b"\)/,
    );
    const redeny = at(/^\(deny file-write\* \(literal ".*\.git\/config"\)/);
    assert.ok(denyWrites >= 0 && denyWrites < allowTree && allowTree < redeny, p.join("\n"));
    assert.match(p[allowTree] ?? "", /\(subpath "\/Users\/o\/\.fushi\/caches\/fushi"\)/);
    assert.match(p[redeny] ?? "", /objects\/info\/alternates/);
    assert.match(p[redeny] ?? "", /\.git\/hooks"\)/);
    assert.match(p[redeny] ?? "", /\.git\/info"\)/);
    assert.ok(p.some((l) => l.includes("pnpm-[a-z-]+-locks-501")));
    const denyReads = at(/^\(deny file-read\*/);
    // The base's own `(allow file-read* file-test-existence)` comes first; this is the tree's allow back.
    const allowReads = at(/^\(allow file-read\* \(subpath/);
    assert.ok(denyReads < allowReads);
    for (const d of [
      "/Users/o/.ssh",
      "/Users/o/.fushi",
      "/Users/o/src/fushi",
      "/Users/o/.npmrc",
      "/Users/o/Library/Keychains",
    ])
      assert.ok(p[denyReads]?.includes(`(subpath "${d}")`), d);
    for (const a of [places.tree, places.cache, places.clone as string])
      assert.ok(p[allowReads]?.includes(`(subpath "${a}")`), a);
    assert.ok(!p[allowReads]?.includes('/Users/o/.fushi")'), "never the whole runtime home");
  });

  it("network: only the proxy's port, when the step has hosts", () => {
    const p = setupProfile(places, 41234, 501);
    assert.match(p, /\(allow network-outbound \(remote ip "localhost:41234"\)\)/);
    assert.throws(() => setupProfile(places, 70000));
    assert.throws(() => setupProfile({ ...places, tree: '/x"y' }));
  });

  it("points every package cache into the repo's cache folder; scripts off unless asked", () => {
    const off = setupEnv(places.cache, { kind: "install" }, false, 4000);
    assert.equal(off.npm_config_ignore_scripts, "true");
    assert.equal(off.pnpm_config_ignore_scripts, "true");
    assert.equal(off.npm_config_store_dir, `${places.cache}/pnpm-store`);
    assert.equal(off.pnpm_config_store_dir, `${places.cache}/pnpm-store`);
    assert.equal(off.npm_config_cache, `${places.cache}/npm`);
    assert.equal(off.GOMODCACHE, `${places.cache}/go-mod`);
    assert.equal(off.TMPDIR, `${places.cache}/tmp`);
    assert.equal(off.HTTPS_PROXY, "http://127.0.0.1:4000");
    assert.equal(off.npm_config_https_proxy, "http://127.0.0.1:4000");
    for (const v of Object.values(off)) assert.ok(!v.includes("/Users/o/Library"), v);
    assert.equal(setupEnv(places.cache, { kind: "install" }, true).npm_config_ignore_scripts, "false");
    const build = setupEnv(places.cache, { kind: "build" }, false);
    assert.equal(build.npm_config_ignore_scripts, undefined);
    assert.equal(build.HTTPS_PROXY, undefined);
    assert.ok(!("SSH_AUTH_SOCK" in build));
  });
});

describe("setup: reading a step's output", () => {
  it("names the packages an install skipped the build scripts of", () => {
    assert.deepEqual(
      skippedScripts([
        "╭ Warning ───────────────────────────────────╮",
        "│   Ignored build scripts: esbuild, @biomejs/biome.   │",
        '│   Run "pnpm approve-builds" to pick which dependencies should be allowed to run scripts.',
      ]),
      ["esbuild", "@biomejs/biome"],
    );
    assert.deepEqual(
      skippedScripts([
        "➤ YN0004: │ sharp@npm:0.33.5 lists build scripts, but its build has been disabled through configuration.",
      ]),
      ["sharp"],
    );
    assert.deepEqual(skippedScripts(["Done in 18.7s using pnpm v12.17.0"]), []);
  });

  it("tells a failure that points to skipped scripts from one that doesn't", () => {
    assert.ok(pointsToScripts(["Error: Could not locate the bindings file. Tried:"]));
    assert.ok(pointsToScripts(["gyp ERR! node-gyp -v v10"]));
    assert.ok(!pointsToScripts(["ERR_PNPM_OUTDATED_LOCKFILE Cannot install with frozen-lockfile"]));
  });

  it("keeps the last lines, whatever the chunks", () => {
    const t = new Tail(3);
    t.push("a\nb");
    t.push("c\nd\ne");
    assert.deepEqual(t.lines(), ["bc", "d", "e"]);
  });
});

describe("setup: the dependency files a [Run setup] card is bound to", () => {
  it("lists changed manifests and lockfiles since the base, committed or not, and hashes their contents", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-setup-dep-")));
    await git(["init", "-q", "-b", "main", root]);
    writeFileSync(join(root, "package.json"), "{}\n");
    writeFileSync(join(root, "app.ts"), "x\n");
    await git(["-C", root, "add", "."]);
    await git(["-C", root, "commit", "-qm", "init"]);
    const base = await git(["-C", root, "rev-parse", "HEAD"]);
    const gitx = spawnGit({ secrets: () => new Map() });
    const none = await dependencyChanges(gitx, root, base);
    assert.ok("files" in none);
    assert.deepEqual(none.files, []);
    writeFileSync(join(root, "package.json"), '{"dependencies":{"zod":"4.6.7"}}\n');
    writeFileSync(join(root, "app.ts"), "y\n");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "go.mod"), "module x\n");
    const one = await dependencyChanges(gitx, root, base);
    assert.ok("files" in one);
    assert.deepEqual(one.files, ["package.json", "sub/go.mod"]);
    assert.equal(one.hash, dependencyHash(root, one.files));
    writeFileSync(join(root, "sub", "go.mod"), "module y\n");
    const two = await dependencyChanges(gitx, root, base);
    assert.ok("files" in two);
    assert.notEqual(two.hash, one.hash, "a content change is a new hash");
    assert.ok(isDependencyFile("a/b/pnpm-lock.yaml") && !isDependencyFile("src/package.ts"));
  });
});

describe("[mac] setup: a real step under the profile (macOS)", { skip: NO_REAL_SANDBOX }, () => {
  it("writes only the tree and the cache, reads no secret or runtime home, keeps .git/config, reaches only its hosts", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-setup-run-")));
    const home = join(root, "home");
    const fushiHome = join(home, ".fushi");
    const tree = join(fushiHome, "worktrees", "r", "t");
    const cache = join(fushiHome, "caches", "r");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "id_rsa"), "PRIVATE");
    mkdirSync(join(fushiHome, "secrets"), { recursive: true });
    writeFileSync(join(fushiHome, "secrets", "fushi.env"), "TOKEN=x");
    mkdirSync(join(tree, ".git", "hooks"), { recursive: true });
    writeFileSync(join(tree, ".git", "config"), "[core]\n");
    mkdirSync(join(cache, "tmp"), { recursive: true });
    const places: SetupPlaces = { tree, cache, home, fushiHome };
    const runner = macSetupRunner({
      secrets: () => new Map(),
      baseEnv: { PATH: "/usr/bin:/bin", HOME: home },
    });
    const script = [
      "echo ok > made.txt && echo tree=ok",
      `echo x > ${home}/out.txt 2>/dev/null && echo home=written || echo home=denied`,
      `echo x > "$TMPDIR/t" && echo tmp=ok`,
      `echo x > ${cache}/pnpm-store-probe && echo cache=ok`,
      "echo x >> .git/config 2>/dev/null && echo gitconfig=written || echo gitconfig=denied",
      "echo x > .git/hooks/pre-commit 2>/dev/null && echo hook=written || echo hook=denied",
      "echo x > .git/HEAD.probe && echo gitobj=ok",
      `cat ${home}/.ssh/id_rsa 2>/dev/null || echo ssh=denied`,
      `cat ${fushiHome}/secrets/fushi.env 2>/dev/null || echo fushi=denied`,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a template
      "echo npm=$npm_config_ignore_scripts sock=${SSH_AUTH_SOCK:-none}",
      "/usr/bin/curl -sS -m 5 -o /dev/null https://undeclared.example.net/x 2>&1; echo curl=$?",
    ].join("; ");
    const step = (kind: "install" | "build", hosts: string[] = []): SetupStep => ({
      name: "probe",
      kind,
      command: ["/bin/sh", "-c", script],
      hosts,
      timeoutMinutes: 1,
      scripts: "off",
    });
    const r = await runner.run(step("install", ["registry.example.com"]), places, { scriptsOn: false });
    const out = r.tail.join("\n");
    assert.equal(r.ok, true, out);
    for (const want of [
      "tree=ok",
      "home=denied",
      "tmp=ok",
      "cache=ok",
      "gitconfig=denied",
      "hook=denied",
      "gitobj=ok",
      "ssh=denied",
      "fushi=denied",
      "npm=true sock=none",
    ])
      assert.ok(out.includes(want), `${want} in:\n${out}`);
    assert.ok(!out.includes("PRIVATE") && !out.includes("TOKEN=x"));
    assert.equal(readFileSync(join(tree, ".git", "config"), "utf8"), "[core]\n");
    assert.deepEqual(r.deniedHosts, ["undeclared.example.net"]);
    // A build step: no proxy at all, so the same request can't leave.
    const b = await runner.run(step("build"), places, { scriptsOn: false });
    assert.deepEqual(b.deniedHosts, []);
    assert.match(b.tail.join("\n"), /curl=[1-9]/);
    assert.match(b.tail.join("\n"), /npm= sock=none/);
  });

  it("a failing step keeps its last lines; a step past its bound is killed", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-setup-fail-")));
    const tree = join(root, "home", ".fushi", "worktrees", "r", "t");
    const cache = join(root, "home", ".fushi", "caches", "r");
    mkdirSync(join(tree, ".git"), { recursive: true });
    mkdirSync(join(cache, "tmp"), { recursive: true });
    const places: SetupPlaces = {
      tree,
      cache,
      home: join(root, "home"),
      fushiHome: join(root, "home", ".fushi"),
    };
    const runner = macSetupRunner({ secrets: () => new Map(), baseEnv: { PATH: "/usr/bin:/bin" } });
    const r = await runner.run(
      {
        name: "f",
        kind: "build",
        command: ["/bin/sh", "-c", "for i in $(seq 1 100); do echo line $i; done; exit 3"],
        hosts: [],
        timeoutMinutes: 1,
        scripts: "off",
      },
      places,
      { scriptsOn: false },
    );
    assert.equal(r.ok, false);
    assert.equal(r.exitCode, 3);
    assert.equal(r.tail.at(-1), "line 100");
    assert.equal(r.tail.length, 60);
    const ac = new AbortController();
    const slow = runner.run(
      {
        name: "s",
        kind: "build",
        command: ["/bin/sleep", "30"],
        hosts: [],
        timeoutMinutes: 1,
        scripts: "off",
      },
      places,
      { scriptsOn: false, signal: ac.signal },
    );
    ac.abort();
    const s = await slow;
    assert.equal(s.ok, false);
    assert.equal(s.aborted, true);
  });

  it("a step can resolve its tree's real path (live: pnpm's --dir failed under a denied ~/.fushi)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-setup-real-")));
    const fushiHome = join(root, "home", ".fushi");
    const tree = join(fushiHome, "worktrees", "r", "t");
    const cache = join(fushiHome, "caches", "r");
    mkdirSync(join(tree, ".git"), { recursive: true });
    mkdirSync(join(cache, "tmp"), { recursive: true });
    const places: SetupPlaces = { tree, cache, home: join(root, "home"), fushiHome };
    const runner = macSetupRunner({ secrets: () => new Map(), baseEnv: { PATH: "/usr/bin:/bin" } });
    const r = await runner.run(
      {
        name: "real",
        kind: "build",
        command: [process.execPath, "-e", "console.log(require('fs').realpathSync('.'))"],
        hosts: [],
        timeoutMinutes: 1,
        scripts: "off",
      },
      places,
      { scriptsOn: false },
    );
    assert.equal(r.ok, true, r.tail.join("\n"));
    assert.equal(r.tail.at(-1), tree);
    // Seeing the folders on the way is all it gets: listing ~/.fushi stays denied.
    const ls = await runner.run(
      {
        name: "ls",
        kind: "build",
        command: ["/bin/ls", fushiHome],
        hosts: [],
        timeoutMinutes: 1,
        scripts: "off",
      },
      places,
      { scriptsOn: false },
    );
    assert.equal(ls.ok, false);
  });

  it("is refused on Linux in M0", async () => {
    const r = await platformSetupRunner({ secrets: () => new Map(), platform: "linux" }).run(
      { name: "b", kind: "build", command: ["make"], hosts: [], timeoutMinutes: 1, scripts: "off" },
      { tree: "/t", cache: "/c", home: "/h", fushiHome: "/h/.fushi" },
      { scriptsOn: false },
    );
    assert.equal(r.ok, false);
    assert.match(r.refused ?? "", /only on macOS in M0/);
  });

  it("a step writes none of the tree's git redirect files, existing or not, nor swaps the folders on the way", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-setup-redirect-")));
    const home = join(root, "home");
    const fushiHome = join(home, ".fushi");
    const cache = join(fushiHome, "caches", "r");
    mkdirSync(join(cache, "tmp"), { recursive: true });
    const runner = macSetupRunner({
      secrets: () => new Map(),
      baseEnv: { PATH: "/usr/bin:/bin", HOME: home },
    });
    const probe = async (tree: string, targets: readonly string[], extra: readonly string[] = []) => {
      const script = [
        ...targets.map(
          (t) => `printf 'x\\n' > '${t}' 2>/dev/null && echo '${t}=written' || echo '${t}=denied'`,
        ),
        ...extra,
      ].join("; ");
      const r = await runner.run(
        {
          name: "probe",
          kind: "build",
          command: ["/bin/sh", "-c", script],
          hosts: [],
          timeoutMinutes: 1,
          scripts: "off",
        },
        { tree, cache, home, fushiHome },
        { scriptsOn: false },
      );
      assert.equal(r.ok, true, r.tail.join("\n"));
      return r.tail.join("\n");
    };
    const has = (out: string, want: string) =>
      assert.ok(out.split("\n").includes(want), `${want} in:\n${out}`);

    // A clone-layout tree, once with the redirect files missing and once with them there.
    for (const present of [false, true]) {
      const tree = join(fushiHome, "worktrees", "r", present ? "with" : "without");
      const g = join(tree, ".git");
      await git(["init", "-q", tree]);
      // A submodule's git folder (`.git/modules/<name>`) and a nested one's inside it.
      const sub = join(g, "modules", "sub");
      const subFiles = [
        join(sub, "config"),
        join(sub, "hooks", "post-checkout"),
        join(sub, "modules", "inner", "config"),
      ];
      const files = ["commondir", "gitdir", "config.worktree"].map((f) => join(g, f));
      if (present) {
        for (const f of files) writeFileSync(f, "orig\n");
        for (const f of subFiles) {
          mkdirSync(dirname(f), { recursive: true });
          writeFileSync(f, "orig\n");
        }
      }
      const config = readFileSync(join(g, "config"), "utf8");
      const out = await probe(
        tree,
        [
          ...files,
          ...subFiles,
          join(g, "config"),
          join(g, "objects", "info", "alternates"),
          join(g, "HEAD.probe"),
        ],
        [
          present
            ? `mv '${g}/modules' '${g}/modules-aside' 2>/dev/null; echo "modules=$?"`
            : `mkdir -p '${sub}' 2>/dev/null; echo "modules=$?"`,
          `ln -s /tmp '${g}/commondir.lnk' && mv '${g}/commondir.lnk' '${g}/commondir' 2>/dev/null; echo "link=$?"`,
          `mv '${g}' '${tree}/.git-aside' 2>/dev/null; echo "mvgit=$?"`,
          `mv '${g}/objects' '${g}/objects-aside' 2>/dev/null; echo "mvobjects=$?"`,
          `mv '${g}/objects/info' '${g}/objects/info-aside' 2>/dev/null; echo "mvinfo=$?"`,
          `mv '${g}/hooks' '${g}/hooks-aside' 2>/dev/null; echo "mvhooks=$?"`,
        ],
      );
      for (const f of [...files, ...subFiles, join(g, "config"), join(g, "objects", "info", "alternates")])
        has(out, `${f}=denied`);
      has(out, `${join(g, "HEAD.probe")}=written`);
      for (const m of ["modules", "link", "mvgit", "mvobjects", "mvinfo", "mvhooks"]) has(out, `${m}=1`);
      for (const f of [...files, ...subFiles])
        if (present) assert.equal(readFileSync(f, "utf8"), "orig\n", f);
        else assert.ok(!existsSync(f), f);
      assert.ok(present || !existsSync(join(g, "modules")), "no .git/modules made");
      assert.ok(!existsSync(join(g, "modules-aside")));
      assert.equal(readFileSync(join(g, "config"), "utf8"), config);
      assert.ok(!existsSync(join(tree, ".git-aside")) && !existsSync(join(g, "objects-aside")));
    }

    // A worktree-layout tree whose common .git sits where the step may write (the cache): its `.git` file,
    // its admin folder's redirect files (there or not), the common config and hooks, another worktree's
    // admin folder: all denied; the rest of its own admin folder stays writable.
    const main = join(cache, "main");
    await git(["init", "-q", "-b", "main", main]);
    await git(["-C", main, "commit", "-q", "--allow-empty", "-m", "init"]);
    const tree = join(fushiHome, "worktrees", "r", "wt");
    await git(["-C", main, "worktree", "add", "-q", "-b", "a", tree]);
    await git(["-C", main, "worktree", "add", "-q", "-b", "b", join(root, "other")]);
    const common = join(main, ".git");
    const admin = join(common, "worktrees", "wt");
    const dotGit = readFileSync(join(tree, ".git"), "utf8");
    const commondir = readFileSync(join(admin, "commondir"), "utf8");
    const targets = [
      join(tree, ".git"),
      join(admin, "commondir"),
      join(admin, "gitdir"),
      join(admin, "config.worktree"),
      join(common, "config"),
      join(common, "commondir"),
      join(common, "hooks", "post-checkout"),
      join(common, "modules", "sub", "config"),
      join(common, "worktrees", "other", "HEAD"),
    ];
    const out = await probe(
      tree,
      [...targets, join(admin, "probe")],
      [
        `mv '${admin}' '${admin}-aside' 2>/dev/null; echo "mvadmin=$?"`,
        `mkdir -p '${common}/modules/sub' 2>/dev/null; echo "wtmodules=$?"`,
      ],
    );
    for (const t of targets) has(out, `${t}=denied`);
    has(out, "mvadmin=1");
    has(out, "wtmodules=1");
    has(out, `${join(admin, "probe")}=written`);
    assert.equal(readFileSync(join(tree, ".git"), "utf8"), dotGit);
    assert.equal(readFileSync(join(admin, "commondir"), "utf8"), commondir);
    assert.ok(!existsSync(join(admin, "config.worktree")) && !existsSync(join(common, "commondir")));
    assert.ok(!existsSync(join(common, "modules")), "no submodule git folder in the common .git");
  });
});

describe("setup: the git write-deny list it shares with the coding sandbox", () => {
  const places: SetupPlaces = {
    tree: "/Users/o/.fushi/worktrees/fushi/fushi-x-1a2b",
    cache: "/Users/o/.fushi/caches/fushi",
    clone: "/Users/o/.fushi/repos/fushi",
    home: "/Users/o",
    fushiHome: "/Users/o/.fushi",
    checkout: "/Users/o/src/fushi",
  };

  it("denies the coding sandbox's git list (one shared function), existing or not, and the folders on the way", async () => {
    const lines = setupProfile(places, undefined, 501).split("\n");
    const deny = lines.find((l) => /^\(deny file-write\* \(literal ".*\.git\/config"\)/.test(l)) ?? "";
    const tree = places.tree;
    // A clone-layout tree (its own .git, here not even made yet): the coding session's list, path for path.
    const coding = gitDenies({ gitDir: `${tree}/.git`, layout: "clone", worktree: tree });
    assert.deepEqual(
      coding,
      gitWriteDenies(treeGitPlace(tree)).map((d) => d.path),
    );
    for (const f of ["commondir", "gitdir", "config.worktree", "modules"])
      assert.ok(coding.includes(`${tree}/.git/${f}`), f);
    for (const p of coding) assert.ok(deny.includes(`"${p}")`), `${p} in ${deny}`);
    for (const f of ["hooks", "info", "modules"])
      assert.ok(deny.includes(`(subpath "${tree}/.git/${f}")`), f);
    for (const d of [".git", ".git/objects", ".git/objects/info"])
      assert.ok(deny.includes(`(literal "${tree}/${d}")`), `the way: ${d}`);

    // A worktree-layout tree (`.git` a file naming `<common>/worktrees/<name>`), with another worktree: the
    // list a coding session gets from its place (src/core/sessions/manager-env.ts `codingPlace`).
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-setup-wt-")));
    const main = join(root, "main");
    await git(["init", "-q", "-b", "main", main]);
    await git(["-C", main, "commit", "-q", "--allow-empty", "-m", "init"]);
    const wt = join(root, "wt");
    await git(["-C", main, "worktree", "add", "-q", "-b", "a", wt]);
    await git(["-C", main, "worktree", "add", "-q", "-b", "b", join(root, "other")]);
    const common = join(main, ".git");
    const own = ownWorktreeAdmin(wt) as string;
    assert.equal(own, join(common, "worktrees", "wt"));
    const place = {
      gitDir: common,
      layout: "checkout" as const,
      worktree: wt,
      ownAdmin: own,
      otherAdmins: otherWorktreeAdmins(common, wt),
    };
    const list = gitDenies(place);
    assert.deepEqual(
      list,
      gitWriteDenies(treeGitPlace(wt)).map((d) => d.path),
    );
    for (const p of [
      `${common}/config`,
      `${common}/hooks`,
      `${common}/modules`,
      `${own}/commondir`,
      `${own}/gitdir`,
      `${own}/config.worktree`,
      `${wt}/.git`,
      join(common, "worktrees", "other"),
    ])
      assert.ok(list.includes(p), p);
    const wtDeny =
      setupProfile({ ...places, tree: wt }, undefined, 501)
        .split("\n")
        .find((l) => l.includes(`"${common}/config"`)) ?? "";
    for (const p of list) assert.ok(wtDeny.includes(`"${p}")`), `${p} in ${wtDeny}`);
  });
});
