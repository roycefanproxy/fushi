// fushid's own git in a coding tree (status at cleanup, the push, the dependency check, a turn's commits)
// runs outside the session's sandbox. A session that wrote its tree's `.git/commondir` (or `gitdir`,
// `config.worktree`) pointed that git at a repo it controls, whose config could run commands. These tests
// plant such a repo, with harmless markers (files in the test's temp dir), and show fushid's git refuses the
// tree or reads only the tree's own `.git`, and never runs what the planted config names.
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AuditEntry } from "../src/core/audit/index.ts";
import { READ_SAFE } from "../src/core/process/git-safe.ts";
import { gitDenies } from "../src/core/sessions/profiles.ts";
import { dependencyChanges } from "../src/core/workspace/setup.ts";
import {
  type GitExec,
  type GitRun,
  LOCAL_PUSH_REFUSED,
  pinTree,
  reportTreeRefusals,
  spawnGit,
  Trees,
} from "../src/core/workspace/worktrees.ts";
import { codeHostGitconfig, codeHostRemote, git } from "./support/gitrepo.ts";

const BRANCH = "fushi/fix";

interface TreeGitTemplate {
  dir: string;
  origin: string;
  remote: string;
  clone: string;
  tree: string;
  evil: string;
  commit: string;
}

let cachedTemplate: Promise<TreeGitTemplate> | undefined;

/** Built once per file and copied per test, so every test gets its own repos without repeating 12 git spawns. */
function treeGitTemplate(): Promise<TreeGitTemplate> {
  if (cachedTemplate) return cachedTemplate;
  cachedTemplate = (async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-treegit-tpl-")));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, "home");
    mkdirSync(home);
    codeHostGitconfig(home);
    const origin = join(dir, "origin.git");
    const remote = codeHostRemote(origin);
    await git(["init", "-q", "--bare", "-b", "main", origin]);
    const seed = join(dir, "seed");
    await git(["init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, "app.ts"), "one\n");
    writeFileSync(join(seed, "package.json"), "{}\n");
    await git(["-C", seed, "add", "."]);
    await git(["-C", seed, "commit", "-qm", "init"]);
    await git(["-C", seed, "push", "-q", origin, "main"]);
    const clone = join(dir, "clone.git");
    await git(["clone", "-q", "--bare", origin, clone]);
    const commit = await git(["--git-dir", clone, "rev-parse", "main"]);
    const root = join(dir, "worktrees");
    mkdirSync(root);
    const tree = join(root, "t1");
    const real = spawnGit({
      secrets: () => new Map(),
      baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    });
    const trees = new Trees({ git: real });
    assert.deepEqual(await trees.createTree({ clone, tree, root, remote, branch: BRANCH, commit }), {
      ok: true,
    });
    writeFileSync(join(tree, "app.ts"), "two\n");
    await git(["-C", tree, "-c", "core.hooksPath=/dev/null", "commit", "-qam", "work"]);
    const evil = join(dir, "evil.git");
    await git(["clone", "-q", "--bare", origin, evil]);
    await git(["-C", tree, "push", "-q", evil, `${BRANCH}:${BRANCH}`]);
    const mark = (name: string) => join(dir, `MARK-${name}`);
    await git(["--git-dir", evil, "config", "filter.mark.clean", `sh -c 'touch ${mark("status")}; cat'`]);
    await git([
      "--git-dir",
      evil,
      "config",
      "remote.origin.receivepack",
      `touch ${mark("push")}; git-receive-pack`,
    ]);
    rmSync(seed, { recursive: true, force: true });
    return { dir, origin, remote, clone, tree, evil, commit };
  })();
  return cachedTemplate;
}

/**
 * A clone-layout tree made by fushid (`createTree`) from FUSHI's clone of `origin`, with one commit on its
 * branch; and `evil`, a repo a session could make, holding the same history and the branch, whose config
 * runs a marker on `status` (a clean filter the tree's `.gitattributes` names) and on `push` (receivepack).
 */
async function world(o: { localRemote?: boolean } = {}) {
  const tpl = await treeGitTemplate();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-treegit-")));
  const home = join(dir, "home");
  mkdirSync(home);
  codeHostGitconfig(home);
  const origin = join(dir, "origin.git");
  // The registered remote: the code host (the bare `origin` through `insteadOf`), or the folder itself.
  const remote = o.localRemote ? origin : codeHostRemote(origin);
  const clone = join(dir, "clone.git");
  const root = join(dir, "worktrees");
  mkdirSync(root);
  const tree = join(root, "t1");
  const evil = join(dir, "evil.git");
  cpSync(tpl.origin, origin, { recursive: true });
  cpSync(tpl.clone, clone, { recursive: true });
  cpSync(tpl.tree, tree, { recursive: true });
  cpSync(tpl.evil, evil, { recursive: true });
  const rewrite = (file: string, from: string, to: string) =>
    writeFileSync(file, readFileSync(file, "utf8").replaceAll(from, to));
  rewrite(join(clone, "config"), tpl.origin, origin);
  rewrite(join(tree, ".git", "objects", "info", "alternates"), tpl.clone, clone);
  rewrite(join(tree, ".git", "config"), tpl.remote, remote);
  rewrite(join(evil, "config"), tpl.dir, dir);
  const commit = tpl.commit;
  const refusals: Array<[string, string]> = [];
  const calls: Array<{ args: readonly string[]; run: GitRun }> = [];
  const real = spawnGit({
    secrets: () => new Map(),
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
  });
  const exec: GitExec = (args, run) => {
    calls.push({ args, run });
    return real(args, run);
  };
  const trees = new Trees({ git: exec, refused: (t, r) => refusals.push([t, r]) });
  const mark = (name: string) => join(dir, `MARK-${name}`);
  const marked = () => ["status", "push"].filter((n) => existsSync(mark(n)));
  const onOrigin = () =>
    git(["--git-dir", origin, "rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}`]).then(
      () => true,
      () => false,
    );
  return {
    dir,
    origin,
    remote,
    tree,
    root,
    commit,
    evil,
    trees,
    exec,
    refusals,
    calls,
    marked,
    onOrigin,
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * What a session in the tree could write: the filter's attribute, then the redirect. A same-size edit to a
 * tracked file makes `status` hash it, through the clean filter.
 */
function plant(w: Awaited<ReturnType<typeof world>>, file = "commondir"): void {
  writeFileSync(join(w.tree, ".gitattributes"), "* filter=mark\n");
  writeFileSync(join(w.tree, "app.ts"), "TWO\n");
  writeFileSync(
    join(w.tree, ".git", file),
    file === "config.worktree" ? `[core]\n\tbare = false\n` : `${w.evil}\n`,
  );
}

describe("fushid's git in a coding tree: a planted .git/commondir", () => {
  it("cleanup's status, the push, the dependency check and a turn's commits refuse it; nothing it names runs", async () => {
    const w = await world();
    try {
      assert.equal(await w.trees.changes(w.tree), 0, "a clean tree reads as clean");
      plant(w);
      // Plain git in the tree reads the planted repo's config and runs its filter (the hole this closes).
      await git(["-C", w.tree, "-c", "core.hooksPath=/dev/null", "status", "--porcelain"]);
      assert.deepEqual(w.marked(), ["status"], "the crafted config runs under plain git");
      rmSync(join(w.dir, "MARK-status"));
      const calls = w.calls.length;

      const changes = await w.trees.changes(w.tree);
      const push = await w.trees.pushTree({
        tree: w.tree,
        root: w.root,
        remote: w.remote,
        branch: BRANCH,
        tip: w.commit,
      });
      const deps = await dependencyChanges(w.exec, w.tree, w.commit, w.trees.refused);
      const commits = await w.trees.treeCommitsSince(w.tree, w.commit);
      const tip = await w.trees.treeTip(w.tree, BRANCH);
      assert.deepEqual(w.marked(), [], "nothing the planted config names ran");
      assert.equal(await w.onOrigin(), false, "nothing was pushed");
      assert.equal(w.calls.length, calls, "no git ran in the tree");
      assert.equal(changes, undefined);
      assert.equal(push.ok, false);
      assert.match(push.ok ? "" : push.reason, /commondir exists/);
      assert.ok("error" in deps && /commondir exists/.test(deps.error));
      assert.equal(commits, undefined);
      assert.equal(tip, undefined);
      assert.ok(w.refusals.length >= 5);
      for (const [tree, reason] of w.refusals) {
        assert.equal(tree, w.tree);
        assert.match(reason, /\.git\/commondir exists/);
      }
    } finally {
      w.done();
    }
  });

  it("so do gitdir, config.worktree, and a .git that is a file or a link", async () => {
    for (const how of ["gitdir", "config.worktree", "gitfile", "symlink"] as const) {
      const w = await world();
      try {
        if (how === "gitfile" || how === "symlink") {
          rmSync(join(w.tree, ".git"), { recursive: true, force: true });
          if (how === "gitfile") writeFileSync(join(w.tree, ".git"), `gitdir: ${w.evil}\n`);
          else symlinkSync(w.evil, join(w.tree, ".git"));
          writeFileSync(join(w.tree, ".gitattributes"), "* filter=mark\n");
        } else plant(w, how);
        assert.equal(await w.trees.changes(w.tree), undefined, how);
        const push = await w.trees.pushTree({
          tree: w.tree,
          root: w.root,
          remote: w.remote,
          branch: BRANCH,
          tip: w.commit,
        });
        assert.equal(push.ok, false, how);
        assert.deepEqual(w.marked(), [], how);
        assert.equal(await w.onOrigin(), false, how);
        assert.match(
          w.refusals[0]?.[1] ?? "",
          how === "gitfile" || how === "symlink" ? /not a plain folder/ : new RegExp(how),
          how,
        );
      } finally {
        w.done();
      }
    }
  });

  it("a whole tree pushes as before: by the registered URL, pinned to its own .git", async () => {
    const w = await world();
    try {
      const tip = await w.trees.treeTip(w.tree, BRANCH);
      assert.ok(tip);
      const push = await w.trees.pushTree({
        tree: w.tree,
        root: w.root,
        remote: w.remote,
        branch: BRANCH,
        tip,
      });
      assert.equal(push.ok, true, push.ok ? "" : push.reason);
      assert.equal(await w.onOrigin(), true);
      const last = w.calls.at(-1);
      assert.deepEqual(last?.args.slice(0, READ_SAFE.length), READ_SAFE);
      assert.ok(
        last?.args.includes(w.remote) && !last.args.includes("origin"),
        "pushed to the URL, not to `origin`",
      );
      for (const c of w.calls.filter((x) => x.run.cwd === w.tree))
        assert.deepEqual(c.run.env, {
          GIT_DIR: join(w.tree, ".git"),
          GIT_COMMON_DIR: join(w.tree, ".git"),
          GIT_WORK_TREE: w.tree,
        });
      assert.equal(w.refusals.length, 0);
    } finally {
      w.done();
    }
  });

  it("a remote that is a folder on this machine is refused before any git runs: nothing reaches it", async () => {
    const w = await world({ localRemote: true });
    try {
      for (const remote of [w.origin, `file://${w.origin}`]) {
        const calls = w.calls.length;
        const push = await w.trees.pushTree({
          tree: w.tree,
          root: w.root,
          remote,
          branch: BRANCH,
          tip: w.commit,
        });
        assert.deepEqual(push, { ok: false, reason: LOCAL_PUSH_REFUSED }, remote);
        assert.equal(w.calls.length, calls, `no git ran (${remote})`);
      }
      assert.equal(await w.onOrigin(), false, "nothing was pushed");
    } finally {
      w.done();
    }
  });

  it("the pin holds on its own: with a commondir planted after the check, config still comes from the tree (GIT_COMMON_DIR)", async () => {
    const w = await world();
    try {
      const pin = pinTree(w.tree);
      assert.ok(pin.ok);
      plant(w);
      const r = await w.exec([...READ_SAFE, "status", "--porcelain"], {
        timeoutMs: 60_000,
        cwd: w.tree,
        env: pin.env,
      });
      assert.equal(r.code, 0, r.stderr);
      for (const key of ["filter.mark.clean", "remote.origin.receivepack"]) {
        const cfg = await w.exec([...READ_SAFE, "config", "--get-all", key], {
          timeoutMs: 60_000,
          cwd: w.tree,
          env: pin.env,
        });
        assert.equal(cfg.stdout, "", `${key} comes from the tree's own config`);
      }
      assert.deepEqual(w.marked(), []);
    } finally {
      w.done();
    }
  });
});

describe("fushid's git in a checkout-layout tree (a worktree of the owner's .git)", () => {
  it("is pinned to its folder in the owner's .git: a commondir planted there or a .git file naming another repo is refused", async () => {
    const w = await world();
    try {
      const owner = join(w.dir, "owner");
      await git(["clone", "-q", w.origin, owner]);
      const legacy = join(w.root, "legacy");
      await git(["-C", owner, "worktree", "add", "-q", "-b", "fushi/legacy", legacy]);
      const ownerGitDir = join(owner, ".git");
      assert.equal(await w.trees.changes(legacy, ownerGitDir), 0);
      assert.equal(await w.trees.treeCommitsSince(legacy, w.commit, ownerGitDir), 0);

      writeFileSync(join(legacy, ".gitattributes"), "* filter=mark\n");
      writeFileSync(join(legacy, "app.ts"), "ONE\n");
      writeFileSync(join(ownerGitDir, "worktrees", "legacy", "commondir"), `${w.evil}\n`);
      await git(["-C", legacy, "-c", "core.hooksPath=/dev/null", "status", "--porcelain"]);
      assert.deepEqual(w.marked(), ["status"], "the crafted config runs under plain git");
      rmSync(join(w.dir, "MARK-status"));
      assert.equal(await w.trees.changes(legacy, ownerGitDir), undefined);
      assert.match(w.refusals.at(-1)?.[1] ?? "", /commondir doesn't name the repo's \.git/);
      assert.deepEqual(w.marked(), [], "nothing the planted config names ran");
      // Its own commondir back: fushid reads it again, with the owner's config (no filter there).
      writeFileSync(join(ownerGitDir, "worktrees", "legacy", "commondir"), "../..\n");
      assert.equal(await w.trees.changes(legacy, ownerGitDir), 2, "the edit and the new .gitattributes");
      assert.deepEqual(w.marked(), []);

      writeFileSync(join(legacy, ".git"), `gitdir: ${w.evil}\n`);
      assert.equal(await w.trees.changes(legacy, ownerGitDir), undefined);
      assert.equal(await w.trees.treeCommitsSince(legacy, w.commit, ownerGitDir), undefined);
      assert.match(w.refusals.at(-1)?.[1] ?? "", /doesn't name a worktree folder/);
      assert.deepEqual(w.marked(), []);
    } finally {
      w.done();
    }
  });
});

describe("refusals and the session's sandbox", () => {
  it("each refusal is an audit row; the owner is told once per tree and reason", async () => {
    const rows: AuditEntry[] = [];
    const lines: string[] = [];
    const refused = reportTreeRefusals({
      audit: { write: (e: AuditEntry) => rows.push(e) },
      tell: (l) => lines.push(l),
    });
    refused("/t/a", "its .git/commondir exists, which could point git at another repository's config");
    refused("/t/a", "its .git/commondir exists, which could point git at another repository's config");
    refused("/t/b", "its .git is not a plain folder");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      rows.map((r) => [r.kind, r.decision, (r.refs as { tree: string }).tree]),
      [
        ["worktree.git_refused", "refused", "/t/a"],
        ["worktree.git_refused", "refused", "/t/a"],
        ["worktree.git_refused", "refused", "/t/b"],
      ],
    );
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? "", /^I didn't run git in the coding tree \/t\/a: its \.git\/commondir exists/);
  });

  it("a session may write none of commondir, gitdir and config.worktree, in either layout", () => {
    const clone = gitDenies({ gitDir: "/w/t/.git", layout: "clone", worktree: "/w/t" });
    for (const f of [
      "config",
      "hooks",
      "info",
      "objects/info/alternates",
      "commondir",
      "gitdir",
      "config.worktree",
    ])
      assert.ok(clone.includes(`/w/t/.git/${f}`), f);
    assert.ok(!clone.includes("/w/t/.git"), "a clone-layout tree writes its own .git");
    const checkout = gitDenies({
      gitDir: "/o/.git",
      layout: "checkout",
      worktree: "/w/legacy",
      ownAdmin: "/o/.git/worktrees/legacy",
    });
    for (const p of [
      "/o/.git/commondir",
      "/o/.git/gitdir",
      "/o/.git/config.worktree",
      "/o/.git/worktrees/legacy/commondir",
      "/o/.git/worktrees/legacy/gitdir",
      "/o/.git/worktrees/legacy/config.worktree",
      "/w/legacy/.git",
    ])
      assert.ok(checkout.includes(p), p);
  });
});
