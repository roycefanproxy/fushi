// The workspace tools (owner decision 2026-11-18, walkthrough workspace.md): `workspace`, `workspace_fetch`
// and the `workspace_request` actions, against the coding tests' world (real git repos and remotes, FUSHI's
// real clones, the coding desk) and the session manager on the fake Agent SDK; `repos.yaml`'s writer; the
// import checks; and an eval-like replay of the DM questions that showed FUSHI guessing.
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parse } from "yaml";
import { AuditLog } from "../src/core/audit/index.ts";
import { resolvePaths, stampOf } from "../src/core/config/load.ts";
import { isLocalRemote, RepoRegistry } from "../src/core/config/schema.ts";
import type { ComposedTurn } from "../src/core/sessions/index.ts";
import { checkRegistry, folderInode, RepoSource } from "../src/core/workspace/repos.ts";
import { validBranchName, writeRepos } from "../src/core/workspace/reposfile.ts";
import { remoteHost, Workspace } from "../src/core/workspace/workspace.ts";
import { waitUntil } from "./support/clock.ts";
import { approve, DM, git, OWNER, session, type World, world } from "./support/coding-world.ts";
import { init } from "./support/fake-sdk.ts";
import { migratedRegistry } from "./support/registry.ts";

/** Folders outside /tmp (which the import refuses, and where Linux test runs keep their temp folder). */
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function outsideTmp(): string {
  const r = realpathSync(mkdtempSync("/var/tmp/fushi-ws-"));
  roots.push(r);
  return r;
}

/** Minimal `.git` files read by `repos.ts` (`HEAD`, `objects/`, `refs/heads/main`, `config`): no git spawns. */
function fakeRepoWithOrigin(dir: string, name: string): { work: string; origin: string } {
  const origin = join(dir, `${name}-origin.git`);
  const work = join(dir, name);
  mkdirSync(origin, { recursive: true });
  mkdirSync(join(work, ".git", "objects"), { recursive: true });
  mkdirSync(join(work, ".git", "refs", "heads"), { recursive: true });
  writeFileSync(join(work, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(work, ".git", "refs", "heads", "main"), `${"0".repeat(40)}\n`);
  writeFileSync(join(work, ".git", "config"), `[remote "origin"]\n\turl = ${origin}\n`);
  writeFileSync(join(work, "README"), `${name}\n`);
  return { work, origin };
}

let sideTemplate: Promise<{ work: string; origin: string }> | undefined;

/** A real git repo with a commit and bare `origin`, built once per file and copied per test. */
async function repoWithOrigin(dir: string, name: string): Promise<{ work: string; origin: string }> {
  if (!sideTemplate) {
    sideTemplate = (async () => {
      const base = outsideTmp();
      const origin = join(base, "tpl-origin.git");
      const work = join(base, "tpl");
      await git(["init", "-q", "--bare", "-b", "main", origin]);
      await git(["init", "-q", "-b", "main", work]);
      writeFileSync(join(work, "README"), "side\n");
      await git(["-C", work, "add", "."]);
      await git(["-C", work, "commit", "-qm", "init"]);
      await git(["-C", work, "remote", "add", "origin", origin]);
      await git(["-C", work, "push", "-q", "origin", "main"]);
      return { work, origin };
    })();
  }
  const tpl = await sideTemplate;
  const origin = join(dir, `${name}-origin.git`);
  const work = join(dir, name);
  cpSync(tpl.origin, origin, { recursive: true });
  cpSync(tpl.work, work, { recursive: true });
  writeFileSync(
    join(work, ".git", "config"),
    readFileSync(join(work, ".git", "config"), "utf8").replaceAll(tpl.origin, origin),
  );
  if (name !== "side") writeFileSync(join(work, "README"), `${name}\n`);
  return { work, origin };
}

const dmTurn = (text: string, n: number): ComposedTurn => ({
  dedupId: `ws${n}`,
  chatId: DM,
  chatKind: "dm",
  messageId: `lark:om_ws${n}`,
  sender: OWNER,
  senderIsOwner: true,
  text,
  receivedAt: "2026-11-14T09:00:00.000Z",
});

/** An owner DM session in the world, its first turn running. */
async function ownerSession(w: World, text: string) {
  const before = w.sdk.queries.length;
  w.mgr.deliver("ws-e1", dmTurn(text, 1));
  await waitUntil(() => w.sdk.queries.length > before && (w.sdk.last.prompts.length ?? 0) > 0);
  const q = w.sdk.last;
  q.emit(init("sdk-ws"));
  return q;
}

describe("repos.yaml: fushid's writes", () => {
  const file = () => {
    const f = join(outsideTmp(), "repos.yaml");
    writeFileSync(
      f,
      "# The owner's repos.\nfetch:\n  everyMinutes: 30 # twice an hour\nrepos:\n  # the big one\n  - id: mono\n    remote: git@github.com:acme/mono.git\n    defaultBranch: master\n    allow: code\n",
    );
    return f;
  };
  const entry = {
    id: "r-7f3a",
    name: "tools",
    remote: "git@github.com:acme/tools.git",
    defaultBranch: "main",
    allow: "read" as const,
    groupRead: false as const,
  };

  it("adds an entry through the Document API: comments and order kept, exactly the entry added", () => {
    const f = file();
    const w = writeRepos(f, { op: "add", entry });
    assert.ok(w.ok);
    const text = readFileSync(f, "utf8");
    for (const c of ["# The owner's repos.", "# twice an hour", "# the big one"])
      assert.ok(text.includes(c), c);
    const js = parse(text) as { repos: Array<Record<string, unknown>> };
    assert.deepEqual(js.repos[1], entry);
    assert.equal(RepoRegistry.parse(js).repos[1]?.groupRead, false);
  });

  it("refuses a value with a line break (no injected keys), a stale stamp, an extra field and a bad branch", () => {
    const f = file();
    const before = readFileSync(f, "utf8");
    const inj = writeRepos(f, { op: "rename", id: "mono", name: "x\n    allow: code\n    setup: []" });
    assert.deepEqual(inj, { ok: false, reason: "a value holds a line break" });
    const sep = writeRepos(f, { op: "rename", id: "mono", name: "x allow: code" });
    assert.equal(sep.ok, false);
    const stale = writeRepos(f, { op: "rename", id: "mono", name: "Mono" }, { expectStamp: "0:0:0" });
    assert.match(stale.ok ? "" : stale.reason, /changed since the card/);
    const extra = writeRepos(f, { op: "add", entry: { ...entry, setup: [] } as never });
    assert.match(extra.ok ? "" : extra.reason, /unexpected field/);
    const code = writeRepos(f, { op: "add", entry: { ...entry, allow: "code" } as never });
    assert.match(code.ok ? "" : code.reason, /read only and owner-only/);
    const branch = writeRepos(f, { op: "add", entry: { ...entry, defaultBranch: "main..x" } });
    assert.match(branch.ok ? "" : branch.reason, /isn't a branch name/);
    assert.equal(readFileSync(f, "utf8"), before, "nothing written");
  });

  it("renames, sets a remote and removes: only that field or entry changes", () => {
    const f = file();
    assert.ok(writeRepos(f, { op: "rename", id: "mono", name: "Monorepo" }).ok);
    const a = parse(readFileSync(f, "utf8")) as { repos: Array<Record<string, unknown>> };
    assert.deepEqual(a.repos[0], {
      id: "mono",
      remote: "git@github.com:acme/mono.git",
      defaultBranch: "master",
      allow: "code",
      name: "Monorepo",
    });
    const stamp = stampOf(f);
    assert.ok(writeRepos(f, { op: "add", entry }, { expectStamp: stamp }).ok);
    assert.ok(writeRepos(f, { op: "remove", id: "r-7f3a" }).ok);
    assert.equal((parse(readFileSync(f, "utf8")) as { repos: unknown[] }).repos.length, 1);
    assert.match(readFileSync(f, "utf8"), /# the big one/);
  });

  it("branch names follow git check-ref-format's rules", () => {
    for (const ok of ["main", "master", "release/1.2", "feat/x-y_z", "v1.0"])
      assert.ok(validBranchName(ok), ok);
    for (const bad of [
      "",
      "@",
      "-x",
      "a..b",
      "a b",
      "a~1",
      "a^",
      "a:b",
      "a?",
      "a*",
      "a[b",
      "a\\b",
      "x/",
      "x.",
      ".x",
      "a/.b",
      "x.lock",
      "a//b",
      "a@{1}",
      "a\nb",
    ])
      assert.equal(validBranchName(bad), false, JSON.stringify(bad));
  });
});

describe("workspace_request import: the checks", () => {
  const ws = (dir: string, writable: string[] = [], reposYaml = "repos: []\n") => {
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const paths = resolvePaths(join(home, ".fushi"));
    mkdirSync(paths.personaDir, { recursive: true });
    writeFileSync(paths.reposFile, reposYaml);
    const db = migratedRegistry(paths.registryFile);
    const source = new RepoSource({ file: paths.reposFile, paths, audit: new AuditLog(db), home });
    const clones = {
      list: async () => [],
      fetch: async () => ({ ok: true, moved: 0 }),
      fetchNow: async (id: string) => ({ ok: true, text: `Cloning ${id} now.` }),
    };
    return new Workspace({
      repos: source,
      clones,
      reposFile: paths.reposFile,
      fushiHome: paths.home,
      home,
      internalHosts: () => [],
      sessionWritable: () => writable,
      newId: () => "r-7f3a",
    });
  };

  it("takes a real repo: its real path and git dir, origin marked unverified; the entry is owner-only and read", async () => {
    const dir = outsideTmp();
    const { work, origin } = fakeRepoWithOrigin(dir, "lib");
    const w = ws(dir);
    const p = w.plan({ action: "import", path: work });
    assert.ok(p.ok, p.ok ? "" : p.reason);
    assert.equal(p.plan.title, `Import \`${work}\` as a FUSHI clone?`);
    assert.ok(
      p.plan.reasons.some((r) => r === `origin (unverified: read from the repo's own config): ${origin}.`),
    );
    assert.deepEqual(p.plan.change, {
      op: "add",
      entry: {
        id: "r-7f3a",
        name: "lib",
        remote: join(work, ".git"),
        remoteInode: folderInode(join(work, ".git")),
        defaultBranch: "main",
        allow: "read",
        groupRead: false,
      },
    });
    const r = await w.run({ action: "import", path: work }, OWNER);
    assert.ok(r.ok, r.text);
  });

  it("refuses a symlink anywhere on the path, a gitdir redirect into a session-writable folder, and a duplicate by real path", async () => {
    const dir = outsideTmp();
    const { work } = fakeRepoWithOrigin(dir, "lib");
    symlinkSync(dir, join(dir, "link"));
    const w = ws(dir, [join(dir, "scratch")]);
    const viaLink = w.plan({ action: "import", path: join(dir, "link", "lib") });
    assert.match(viaLink.ok ? "" : viaLink.reason, /is a symlink/);
    // A worktree-style `.git` file pointing into a folder a session can write: checked as the real git dir.
    mkdirSync(join(dir, "scratch"));
    renameSync(join(work, ".git"), join(dir, "scratch", "real.git"));
    writeFileSync(join(work, ".git"), `gitdir: ${join(dir, "scratch", "real.git")}\n`);
    const redirect = w.plan({ action: "import", path: work });
    assert.match(
      redirect.ok ? "" : redirect.reason,
      /real\.git is inside .*scratch, which FUSHI or a session can write/,
    );
    // A `commondir` redirect is followed too.
    const { work: two } = fakeRepoWithOrigin(dir, "two");
    writeFileSync(join(two, ".git", "commondir"), `${join(dir, "scratch", "real.git")}\n`);
    const common = w.plan({ action: "import", path: two });
    assert.match(common.ok ? "" : common.reason, /scratch, which FUSHI or a session can write/);
    // Duplicates by real path, whatever the origin says.
    const { work: three } = fakeRepoWithOrigin(dir, "three");
    const dup = ws(
      dir,
      [],
      `repos:\n  - id: three\n    gitDir: ${join(three, ".git")}\n    worktreeDir: ${join(three, ".worktrees")}\n    defaultBranch: main\n    allow: read\n`,
    );
    const d = dup.plan({ action: "import", path: three });
    assert.match(d.ok ? "" : d.reason, /already registered as three/);
    // FUSHI's own home and /tmp.
    const inHome = ws(dir).plan({ action: "import", path: join(dir, "home", ".fushi") });
    assert.equal(inHome.ok, false);
    const tmp = ws(dir).plan({ action: "import", path: "/tmp/x" });
    assert.equal(tmp.ok, false);
  });

  it("the folder's device and inode are checked again at every registry load", async () => {
    const dir = outsideTmp();
    const { work } = fakeRepoWithOrigin(dir, "lib");
    const gitDir = join(work, ".git");
    const inode = folderInode(gitDir) as string;
    const raw = RepoRegistry.parse({
      repos: [{ id: "lib", remote: gitDir, remoteInode: inode, defaultBranch: "main", allow: "read" }],
    });
    const paths = resolvePaths(join(dir, "home", ".fushi"));
    assert.equal(checkRegistry(raw, paths, join(dir, "home")).refused.length, 0);
    renameSync(gitDir, join(work, "old.git"));
    mkdirSync(gitDir);
    const after = checkRegistry(raw, paths, join(dir, "home"));
    assert.deepEqual(after.repos, []);
    assert.match(after.refused[0]?.reason ?? "", /was replaced since you approved it/);
  });
});

describe("repos.yaml: a legacy read-only entry's worktreeDir", () => {
  const legacy = () => {
    const dir = outsideTmp();
    const { work } = fakeRepoWithOrigin(dir, "mono");
    const gitDir = join(work, ".git");
    const paths = resolvePaths(join(dir, "home", ".fushi"));
    const entry = (extra: Record<string, unknown> = {}) =>
      RepoRegistry.parse({
        repos: [{ id: "mono", gitDir, defaultBranch: "main", allow: "read", ...extra }],
      });
    return { dir, work, gitDir, paths, home: join(dir, "home"), entry };
  };
  const NOTE = "mono: `worktreeDir` is no longer used (a read-only entry has no coding trees); remove it.";

  it("isn't needed: the entry loads without it and still reads the owner's checkout", () => {
    const t = legacy();
    const r = checkRegistry(t.entry(), t.paths, t.home);
    assert.deepEqual(r.refused, []);
    assert.deepEqual(r.notes, []);
    assert.equal(r.repos[0]?.gitDir, t.gitDir);
    assert.equal(r.repos[0]?.allow, "read");
    assert.equal(r.repos[0]?.worktreeDir, join(t.paths.home, "worktrees", "mono"));
  });

  it("still set: it loads as before, and the owner is told once to remove it", () => {
    const t = legacy();
    const stale = t.entry({ worktreeDir: join(t.work, ".worktrees") });
    const r = checkRegistry(stale, t.paths, t.home);
    assert.deepEqual(r.refused, []);
    assert.deepEqual(r.notes, [NOTE]);
    assert.equal(r.repos[0]?.gitDir, t.gitDir);
    // RepoSource tells it once, not at every load.
    const yaml = `repos:\n  - id: mono\n    gitDir: ${t.gitDir}\n    defaultBranch: main\n    worktreeDir: ${join(t.work, ".worktrees")}\n    allow: read\n`;
    mkdirSync(t.paths.home, { recursive: true });
    writeFileSync(t.paths.reposFile, yaml);
    const told: string[] = [];
    const db = migratedRegistry(join(t.dir, "registry.sqlite"));
    const source = new RepoSource({
      file: t.paths.reposFile,
      paths: t.paths,
      audit: new AuditLog(db),
      home: t.home,
      notify: (text) => told.push(text),
    });
    assert.equal(source.get("mono")?.allow, "read");
    assert.deepEqual(told, [NOTE]);
    // The file changes (a comment): read again, and the line isn't repeated.
    writeFileSync(t.paths.reposFile, `# edited\n${yaml}`);
    assert.equal(source.current().length, 1);
    assert.deepEqual(told, [NOTE]);
    // A coding entry still uses it for its legacy coding trees: no such line.
    const code = checkRegistry(
      t.entry({ allow: "code", worktreeDir: join(t.dir, "trees") }),
      t.paths,
      t.home,
    );
    assert.equal(
      code.notes.some((n) => n.includes("no longer used")),
      false,
    );
  });
});

describe("workspace: an imported folder can't be `allow: code`", () => {
  /** An imported `lib` at `allow: code` with FUSHI's clone of it ready: only its remote keeps it `read`. */
  const imported = () => {
    const dir = outsideTmp();
    const { work } = fakeRepoWithOrigin(dir, "lib");
    const gitDir = join(work, ".git");
    const paths = resolvePaths(join(dir, "home", ".fushi"));
    const cloneDir = join(paths.reposDir, "lib");
    mkdirSync(join(cloneDir, "objects"), { recursive: true });
    mkdirSync(join(cloneDir, "refs", "remotes", "origin"), { recursive: true });
    writeFileSync(join(cloneDir, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(cloneDir, "refs", "remotes", "origin", "main"), `${"0".repeat(40)}\n`);
    const entry = (remote: string) =>
      RepoRegistry.parse({
        repos: [
          { id: "lib", remote, remoteInode: folderInode(gitDir), defaultBranch: "main", allow: "code" },
        ],
      });
    const ready = (remote: string) => (id: string) => ({
      repoId: id,
      remote,
      path: join(paths.reposDir, id),
      state: "ready" as const,
      waitReason: undefined,
      sizeBytes: undefined,
      estimateBytes: undefined,
      createdAt: "2026-11-18T00:00:00.000Z",
      lastFetchAt: undefined,
      lastFetchOkAt: undefined,
      lastFetchError: undefined,
      failCount: 0,
      reportedAt: undefined,
      lastGcAt: undefined,
      formerGitDir: undefined,
    });
    return { dir, work, gitDir, paths, entry, ready };
  };

  it("its folder remote loads as read, the owner told why and how to fix it; the code host's remote codes", () => {
    const t = imported();
    writeFileSync(join(t.gitDir, "config"), '[remote "origin"]\n\turl = git@github.com:acme/lib.git\n');
    const home = join(t.dir, "home");
    const local = checkRegistry(t.entry(t.gitDir), t.paths, home, t.ready(t.gitDir));
    assert.equal(local.repos[0]?.allow, "read");
    assert.deepEqual(local.refused, [
      { repo: "lib", reason: "its remote is a folder on this machine; coding needs its code-host remote" },
    ]);
    assert.deepEqual(local.notes, [
      "lib: set `remote:` to its code host (its origin, `git@github.com:acme/lib.git`), then coding is allowed.",
    ]);
    // The fix: `remote:` set to the code host (the import's `remoteInode` left in place) codes.
    const host = "git@github.com:acme/lib.git";
    const fixed = checkRegistry(t.entry(host), t.paths, home, t.ready(host));
    assert.deepEqual(fixed.refused, []);
    assert.equal(fixed.repos[0]?.allow, "code");
  });

  it("a folder whose origin is a folder too: the note names no origin", () => {
    const t = imported();
    const r = checkRegistry(t.entry(t.gitDir), t.paths, join(t.dir, "home"), t.ready(t.gitDir));
    assert.equal(r.repos[0]?.allow, "read");
    assert.deepEqual(r.notes, [
      "lib: set `remote:` to its code host (its origin, e.g. `git@…`), then coding is allowed.",
    ]);
  });
});

describe("workspace: the live view, scoped", () => {
  it("owner: kind, path, branch and tip, last fetch and freshness, allow and why read-only, state; trees", async () => {
    const dir = outsideTmp();
    const side = await repoWithOrigin(dir, "side");
    const w = await world({
      fakeGit: true,
      workspace: true,
      extraYaml: () =>
        `  - id: acme_app\n    gitDir: ${join(side.work, ".git")}\n    worktreeDir: ${join(side.work, ".worktrees")}\n    defaultBranch: main\n    allow: read\n    purpose: the main backend\n`,
    });
    const tip = (await git(["-C", side.work, "rev-parse", "HEAD"])).trim();
    const v = await w.workspace.view({ profile: "owner" });
    assert.match(
      v,
      new RegExp(
        `- mono · name: mono\\n  kind: FUSHI's own clone of ${w.remote} · path: ${w.paths.reposDir}/mono`,
      ),
    );
    assert.match(v, new RegExp(`default branch: master at ${w.head.trim()}`));
    assert.match(v, /freshness: fresh: fetched just now, every 60 min/);
    assert.match(v, /allow: code · state: ready/);
    assert.match(
      v,
      new RegExp(
        `- acme_app · name: acme_app · purpose: the main backend\\n  kind: reads your checkout \\(FUSHI has no clone of it\\) · path: ${side.work}`,
      ),
    );
    assert.match(v, new RegExp(`default branch: main at ${tip}`));
    assert.match(v, /last fetch: never: FUSHI doesn't fetch your checkout/);
    assert.match(v, /Coding trees:\n- none/);
    // A coding tree appears with its branch, clean or dirty and setup.
    await approve(w);
    const s = await session(w);
    const withTree = await w.workspace.view({ profile: "owner" });
    assert.match(withTree, /- mono · branch fushi\/[^ ]+ · path .* · clean · active · setup /);
    writeFileSync(join(s.row.path, "new.go"), "package x\n");
    assert.match(await w.workspace.view({ profile: "owner" }), /dirty \(uncommitted changes\)/);
    // Coding: its own repo and tree only.
    const mine = await w.workspace.view({ profile: "coding", repoId: "mono", sessionId: s.sid });
    assert.ok(!mine.includes("acme_app"));
    assert.match(mine, /- mono · branch fushi\//);
    const other = await w.workspace.view({ profile: "coding", repoId: "mono", sessionId: "s-other" });
    assert.match(other, /Coding trees:\n- none/);
    // Group: ids, names and purposes of the repos open to groups; never a path.
    const group = await w.workspace.view({ profile: "group" });
    assert.equal(
      group,
      "Repos open to this group (live, from fushid):\n- mono · name: mono\n- acme_app · name: acme_app · purpose: the main backend",
    );
    assert.ok(!group.includes("/"));
  });

  it("an owner-only repo is hidden from groups, and group sessions' code tools can't read it", async () => {
    const w = await world({ fakeGit: true, workspace: true, monoExtra: "    groupRead: false\n" });
    assert.equal(await w.workspace.view({ profile: "group" }), "No repos are open to this group.");
    assert.equal(w.repos.get("mono")?.groupRead, false);
    // A group session's code tool: the repo isn't there for it.
    const before = w.sdk.queries.length;
    w.mgr.deliver("ws-g1", {
      ...dmTurn("what does pay/retry.go do?", 9),
      chatId: "lark:oc_group",
      chatKind: "group",
      groupKind: "team",
      senderIsOwner: false,
      sender: "lark:alice",
    });
    await waitUntil(() => w.sdk.queries.length > before && (w.sdk.last.prompts.length ?? 0) > 0);
    const g = w.sdk.last;
    g.emit(init("sdk-g1"));
    const read = await g.tool("code_head", { repo: "mono", branch: "master" });
    assert.equal(read.isError, true);
    assert.match(read.text, /must be a registered repo id \(none registered\)/);
  });
});

describe("workspace_fetch: FUSHI's clone now, once a minute; never the owner's checkout", () => {
  it("fetches and says the new tip; a second fetch within the minute waits; a checkout-read repo is the owner's to fetch", async () => {
    const dir = outsideTmp();
    const side = await repoWithOrigin(dir, "side");
    const w = await world({
      workspace: true,
      extraYaml: () =>
        `  - id: acme_app\n    gitDir: ${join(side.work, ".git")}\n    worktreeDir: ${join(side.work, ".worktrees")}\n    defaultBranch: main\n    allow: read\n`,
    });
    writeFileSync(join(w.mono, "pay", "more.go"), "package pay\n");
    await git(["-C", w.mono, "add", "."]);
    await git(["-C", w.mono, "commit", "-qm", "more"]);
    await git(["-C", w.mono, "push", "-q", "origin", "master"]);
    const tip = (await git(["-C", w.mono, "rev-parse", "HEAD"])).trim();
    const f = await w.workspace.fetch("mono", { profile: "owner" }, OWNER);
    assert.ok(f.ok, f.text);
    assert.match(f.text, new RegExp(`master is now at ${tip}`));
    const again = await w.workspace.fetch("mono", { profile: "owner" }, OWNER);
    assert.equal(again.ok, false);
    assert.match(again.text, /once a minute per repo/);
    w.clock.now += 61_000;
    assert.ok((await w.workspace.fetch("mono", { profile: "owner" }, OWNER)).ok);
    const legacy = await w.workspace.fetch("acme_app", { profile: "owner" }, OWNER);
    assert.equal(legacy.ok, false);
    assert.match(legacy.text, /reads your checkout: FUSHI never fetches it. Fetch it yourself/);
    // A coding session fetches only its own repo.
    const no = await w.workspace.fetch("acme_app", { profile: "coding", repoId: "mono" }, OWNER);
    assert.match(no.text, /no repo "acme_app"/);
  });
});

describe("workspace_request: each action's card and result", () => {
  it("clone: an internal or known code host only; a new owner-only read entry with a generated id", async () => {
    const w = await world({ fakeGit: true, workspace: true });
    const dir = outsideTmp();
    const fake = {
      list: () => w.clones.list(),
      fetch: (id: string) => w.clones.fetch(id, "owner"),
      fetchNow: async (id: string) => ({ ok: true, text: `Cloning ${id} now.` }),
    };
    const ws = new Workspace({
      repos: w.repos,
      clones: fake,
      reposFile: w.paths.reposFile,
      fushiHome: w.paths.home,
      home: w.home,
      internalHosts: () => ["code.corp.example"],
      sessionWritable: () => [dir],
      newId: () => "r-7f3a",
    });
    assert.match(
      (ws.plan({ action: "clone", remote: "https://evil.example/x.git" }) as { reason: string }).reason,
      /neither an internal host nor a known code host/,
    );
    assert.match(
      (ws.plan({ action: "clone", remote: w.origin }) as { reason: string }).reason,
      /an `import`/,
    );
    const input = { action: "clone", remote: "git@code.corp.example:team/tools.git", purpose: "build tools" };
    const p = ws.plan(input);
    assert.ok(p.ok);
    assert.equal(
      ws.card(input)?.title,
      "Clone `git@code.corp.example:team/tools.git` into FUSHI's workspace?",
    );
    const r = await ws.run(input, OWNER);
    assert.ok(r.ok, r.text);
    assert.match(r.text, /Added r-7f3a \(tools\)\. Cloning r-7f3a now\./);
    const entry = (
      parse(readFileSync(w.paths.reposFile, "utf8")) as { repos: Array<Record<string, unknown>> }
    ).repos[1];
    assert.deepEqual(entry, {
      id: "r-7f3a",
      name: "tools",
      purpose: "build tools",
      remote: "git@code.corp.example:team/tools.git",
      defaultBranch: "main",
      allow: "read",
      groupRead: false,
    });
    // Run twice: the card was used.
    assert.match((await ws.run(input, OWNER)).text, /no card was shown/);
    assert.equal(remoteHost("ssh://git@github.com:22/a/b.git"), "github.com");
  });

  it("convert, rename (name only; names resolve to ids, asking when ambiguous), remove; a changed file refuses", async () => {
    const dir = outsideTmp();
    const side = await repoWithOrigin(dir, "side");
    const w = await world({
      workspace: true,
      extraYaml: () =>
        `  - id: acme_app\n    gitDir: ${join(side.work, ".git")}\n    worktreeDir: ${join(side.work, ".worktrees")}\n    defaultBranch: main\n    allow: read\n`,
    });
    const ws = w.workspace;
    const conv = { action: "convert", repo: "acme_app" };
    const p = ws.plan(conv);
    assert.ok(p.ok, p.ok ? "" : p.reason);
    assert.equal(p.plan.title, "Move `acme_app` to FUSHI's own clone?");
    assert.equal(
      p.plan.action,
      `repos.yaml: acme_app gets \`remote: ${side.origin}\` (your checkout's origin)`,
    );
    const done = await ws.run(conv, OWNER);
    assert.ok(done.ok, done.text);
    assert.equal(w.repos.get("acme_app")?.remote, side.origin);
    assert.match((ws.plan(conv) as { reason: string }).reason, /FUSHI's own clone already/);
    // Rename: only `name`; the id stays the key.
    const ren = { action: "rename", repo: "acme_app", name: "Backend" };
    assert.ok(ws.plan(ren).ok);
    assert.ok((await ws.run(ren, OWNER)).ok);
    const e = (parse(readFileSync(w.paths.reposFile, "utf8")) as { repos: Array<Record<string, unknown>> })
      .repos[1];
    assert.equal(e?.id, "acme_app");
    assert.equal(e?.name, "Backend");
    const byName = ws.resolveRepo("backend");
    assert.equal(byName.ok ? byName.repo.id : byName.reason, "acme_app");
    assert.match(
      (ws.plan({ action: "rename", repo: "mono", name: "backend" }) as { reason: string }).reason,
      /already acme_app's name/,
    );
    // A changed file between the card and the tap refuses.
    const rem = { action: "remove", repo: "Backend" };
    const rp = ws.plan(rem);
    assert.ok(rp.ok);
    assert.match(rp.plan.reasons.join(" "), /never touched/);
    writeFileSync(w.paths.reposFile, `${readFileSync(w.paths.reposFile, "utf8")}# the owner's note\n`);
    assert.match((await ws.run(rem, OWNER)).text, /changed since the card/);
    assert.ok(ws.plan(rem).ok);
    const removed = await ws.run(rem, OWNER);
    assert.ok(removed.ok, removed.text);
    assert.equal(w.repos.get("acme_app"), undefined);
    assert.match(readFileSync(w.paths.reposFile, "utf8"), /# the owner's note/);
    // The checkout is untouched.
    assert.equal(readFileSync(join(side.work, "README"), "utf8"), "side\n");
  });

  it("close: the coding desk's own close (a dirty tree keeps its card)", async () => {
    const w = await world({ fakeGit: true, workspace: true });
    await approve(w);
    const s = await session(w);
    const input = { action: "close", tree: s.row.branch };
    const p = await w.workspace.planClose(input);
    assert.ok(p.ok, p.ok ? "" : p.reason);
    assert.match(p.plan.title, /^Close the coding tree `fushi\//);
    const r = await w.workspace.run(input, OWNER);
    assert.match(r.text, /^Closed "/);
    await w.coding.idle();
    await waitUntil(
      () => w.db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(s.sid) !== undefined,
    );
  });

  it("the guard: only on the owner's own words (no card otherwise); held for the tap; runs once after it", async () => {
    const w = await world({ fakeGit: true, workspace: true });
    const q = await ownerSession(w, "rename mono to Monorepo");
    const tool = "mcp__fushi__workspace_request";
    const input = { action: "rename", repo: "mono", name: "Monorepo" };
    const d = q.pre(tool, input, "t1");
    await waitUntil(() => w.approvals.list({ status: "pending" }, undefined, 10).length === 1);
    const [a] = w.approvals.list({ status: "pending" }, undefined, 10).map((x) => x.item);
    assert.deepEqual(a?.riskReasons, ["workspace: renames mono to Monorepo"]);
    assert.match((await q.tool("workspace_request", input)).text, /owner's tap/);
    w.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", OWNER);
    assert.equal((await d).permissionDecision, "allow");
    const ran = await q.tool("workspace_request", input);
    assert.equal(ran.isError, false, ran.text);
    assert.equal(w.repos.get("mono")?.name, "Monorepo");
    assert.match((await q.tool("workspace_request", input)).text, /owner's tap/);
    // The action's result marked the session (safeguards §4): its next call is refused while its process
    // restarts in the tainted owner (step 4).
    const cut = await q.pre("Read", { file_path: "/etc/hosts" }, "r0");
    assert.match(String(cut.permissionDecisionReason), /FUSHI is restarting it/);
    await waitUntil(() => q.closed && w.sdk.queries.length === 2);
    // A bad request is refused before any card (asked in the restarted process: the old one's calls are
    // refused once it was replaced).
    const bad = await w.sdk.last.pre(tool, { action: "clone", remote: "https://evil.example/x.git" }, "t2");
    assert.equal(bad.permissionDecision, "deny");
    assert.match(String(bad.permissionDecisionReason), /not asked: .*neither an internal host/);
    assert.equal(w.approvals.list({ status: "pending" }, undefined, 10).length, 0);
  });
});

describe("workspace: an eval-like replay of the DM that showed FUSHI guessing", () => {
  it("'pwd of your acme_app', 'sync to latest master', 'clone it into your workspace': the tools answer with facts", async () => {
    const dir = outsideTmp();
    const side = await repoWithOrigin(dir, "side");
    const w = await world({
      workspace: true,
      extraYaml: () =>
        `  - id: acme_app\n    gitDir: ${join(side.work, ".git")}\n    worktreeDir: ${join(side.work, ".worktrees")}\n    defaultBranch: main\n    allow: read\n`,
    });
    const q = await ownerSession(w, "what's the pwd of your acme_app?");
    assert.ok(q.toolNames().includes("workspace") && q.toolNames().includes("workspace_fetch"));
    // The rule every session is given.
    assert.match(
      JSON.stringify(q.options.systemPrompt),
      /Facts about your own environment \(repos, trees, files, versions\) come from your tools. If no tool tells you, say you don't know./,
    );
    // 1. "pwd of your acme_app": the path is the owner's checkout, read as is; FUSHI has no clone.
    const view = (await q.tool("workspace", {})).text;
    assert.match(
      view,
      new RegExp(
        `acme_app · name: acme_app\\n  kind: reads your checkout \\(FUSHI has no clone of it\\) · path: ${side.work}`,
      ),
    );
    for (const invented of ["mirror", "~/.fushi/run", "refreshed on a schedule"])
      assert.ok(!view.includes(invented), invented);
    // 2. "sync to latest master": a checkout-read repo isn't FUSHI's to fetch; FUSHI's own clone is, and the
    //    answer names the new tip.
    const sync = await q.tool("workspace_fetch", { repo: "acme_app" });
    assert.equal(sync.isError, true);
    assert.match(sync.text, /reads your checkout: FUSHI never fetches it/);
    writeFileSync(join(w.mono, "pay", "x.go"), "package pay\n");
    await git(["-C", w.mono, "add", "."]);
    await git(["-C", w.mono, "commit", "-qm", "x"]);
    await git(["-C", w.mono, "push", "-q", "origin", "master"]);
    const tip = (await git(["-C", w.mono, "rev-parse", "HEAD"])).trim();
    const fetched = await q.tool("workspace_fetch", { repo: "mono" });
    assert.match(fetched.text, new RegExp(`master is now at ${tip}`));
    // 3. "clone it into your workspace": a card for the owner, naming the origin it will clone from.
    const d = q.pre("mcp__fushi__workspace_request", { action: "convert", repo: "acme_app" }, "c1");
    await waitUntil(() => w.approvals.list({ status: "pending" }, undefined, 10).length === 1);
    const card = w.workspace.card({ action: "convert", repo: "acme_app" });
    assert.equal(card?.title, "Move `acme_app` to FUSHI's own clone?");
    assert.ok(card?.action.includes(side.origin));
    const [a] = w.approvals.list({ status: "pending" }, undefined, 10).map((x) => x.item);
    w.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "chat", OWNER);
    assert.equal((await d).permissionDecision, "deny");
    assert.equal(w.repos.get("acme_app")?.remote, undefined, "nothing changed without the tap");
  });
});

describe("fetches from a folder on this machine: upload-pack hardened, local transport only", () => {
  it("every fetch from a local remote (the seed, the first clone, a scheduled fetch, a commit's) names its own upload-pack and allows only file", async () => {
    // The world's `mono` remote is a local bare repo and its seed is the owner's checkout: both local.
    const w = await world({ workspace: true, localRemote: true });
    writeFileSync(join(w.mono, "pay", "y.go"), "package pay\n");
    await git(["-C", w.mono, "add", "."]);
    await git(["-C", w.mono, "commit", "-qm", "y"]);
    await git(["-C", w.mono, "push", "-q", "origin", "master"]);
    const sha = (await git(["-C", w.mono, "rev-parse", "HEAD"])).trim();
    assert.ok((await w.workspace.fetch("mono", { profile: "owner" }, OWNER)).ok);
    await w.clones.fetchSha("mono", "f".repeat(40));
    const fetches = w.calls.filter((c) => c.args.includes("fetch"));
    assert.ok(fetches.length >= 4, `fetches: ${fetches.length}`);
    const pack =
      "--upload-pack=git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.alternateRefsCommand=true -c uploadpack.allowFilter=false upload-pack";
    for (const c of fetches) {
      assert.equal(c.args[c.args.indexOf("fetch") + 1], pack, c.args.join(" "));
      assert.equal(c.env?.GIT_ALLOW_PROTOCOL, "file", c.args.join(" "));
    }
    // A seed from the checkout was among them.
    assert.ok(fetches.some((c) => c.args.includes(join(w.mono, ".git"))));
    // The folder remote keeps mono read, and the view says why.
    assert.match(
      await w.workspace.view({ profile: "owner" }),
      /allow: read \(read-only: its remote is a folder on this machine; coding needs its code-host remote\)/,
    );
    assert.equal(w.repos.get("mono") && (await w.clones.list())[0]?.tip, sha);
    // FUSHI's clone borrows no other repo's objects.
    assert.equal(existsSync(join(w.paths.reposDir, "mono", "objects", "info", "alternates")), false);
  });

  it("a network remote keeps its own transport: only a folder or file:// URL is local", () => {
    for (const r of ["/Users/o/src/lib/.git", "~/src/lib", "file:///Users/o/src/lib"])
      assert.equal(isLocalRemote(r), true, r);
    for (const r of [
      "git@github.com:acme/x.git",
      "ssh://git@code.example/x.git",
      "https://github.com/a/b.git",
    ])
      assert.equal(isLocalRemote(r), false, r);
  });
});
