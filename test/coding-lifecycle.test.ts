// T12 coding sessions (walkthrough docs/m0/walkthroughs/coding.md, journeys a–i), against the fake Agent
// SDK, a fake chat port, a fake code-host pack (its role tools loaded through the pack loader, answered by
// a scripted runner) and a real temporary git repo with a bare `origin`: worktrees are really added and
// removed. Each T12 acceptance clause has a test here: briefs cut to their fields and limits, a new hash
// for a change, a start only from an approved brief with nothing else from the incident, worktrees only in
// registered repos, the owner's checkout never touched (every git command fushid ran is checked), git
// outside `fushi/…` waiting for a tap, a merged MR closing the session and removing its worktree, low disk
// pausing coding sessions, and a further coding session waiting at the cap. Since repo clones
// (repo-clones.md), `mono` names its `remote` and `checkout`: FUSHI's clone is made at setup, and every tree
// is a per-session clone of it under ~/.fushi/worktrees/mono/.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { actionHash } from "../src/core/approvals/hash.ts";
import { type OldRoleUse, parseToolsYaml } from "../src/core/manifests/schema.ts";
import { loadPacks } from "../src/core/packs/index.ts";
import {
  type Db,
  MIGRATIONS,
  openRegistry,
  schemaVersion,
  setStopped,
  worktreesIn,
} from "../src/core/registry/index.ts";
import { subjectOf, worktreeFolder } from "../src/core/workspace/index.ts";
import { waitUntil } from "./support/clock.ts";
import {
  approve,
  assertCheckoutUntouched,
  brief,
  CODEHOST_TOOLS,
  commitAndPush,
  git,
  MIN,
  nextBriefNumber,
  session,
  T0,
  world,
} from "./support/coding-world.ts";
import { BUNDLED, IDENTIFIERS, writePack } from "./support/packs.ts";

describe("coding (h): the kill switch, restarts and the wake", () => {
  it("while stopped no start and no MR check; after the start, queued briefs go and every MR is checked once", async () => {
    const w = await world();
    await approve(w);
    const { row, q } = await session(w);
    const tip = await commitAndPush(row.path, row.branch);
    w.answers.change_open_draft = () =>
      JSON.stringify({ url: "https://code.example/mr/2", draft: true, sha: tip });
    w.answers.change_status = () => JSON.stringify({ state: "opened", sha: tip });
    await q.tool("draft_mr", { title: "t", description: "d" });
    await w.coding.tick();
    const checks = () => w.hostRuns.filter((r) => r.tool === "mr_state").length;
    const before = checks();
    setStopped(w.db, true, "owner", new Date(w.clock.now));
    assert.match((await approve(w, brief({ scope: "while stopped" }))).line, /when FUSHI is started again/);
    w.clock.now += 30 * MIN;
    await w.coding.tick();
    assert.equal(checks(), before, "no MR check while stopped");
    setStopped(w.db, false, "owner", new Date(w.clock.now));
    await w.coding.tick();
    await w.coding.idle();
    assert.equal(checks(), before + 1, "one check at once");
    await waitUntil(() => worktreesIn(w.db, ["active"]).length === 2, 2000);
    // A wake after the machine slept 20 minutes: every MR once.
    w.clock.now += 20 * MIN;
    await w.coding.tick();
    assert.equal(checks(), before + 2);
  });

  it("restart: a creating row whose tree is whole goes on to its session; a half-made one fails and goes", async () => {
    const w = await world();
    const repo = w.repos.get("mono");
    assert.ok(repo);
    const insert = (id: string, subject: string) =>
      w.db
        .prepare(
          `INSERT INTO briefs (brief_id, hash, goal, repo_id, base, evidence, scope, acceptance_tests, status, created_at)
           VALUES (?, ?, 'fix', 'mono', 'master', '[]', ?, 't', 'approved', ?)`,
        )
        .run(id, id.padEnd(64, "0"), subject, new Date(T0).toISOString());
    insert("br1", "made before the crash");
    insert("br2", "never made");
    const root = join(w.paths.worktreesDir, "mono");
    const path1 = join(root, "fushi-made-1");
    const path2 = join(root, "fushi-never-2");
    assert.ok(
      (
        await w.trees.createTree({
          clone: join(w.paths.reposDir, "mono"),
          tree: path1,
          root,
          remote: w.origin,
          branch: "fushi/made-1",
          commit: w.head,
        })
      ).ok,
    );
    // A crash between the clone and the switch: a .git, no branch checked out.
    mkdirSync(join(path2, ".git"), { recursive: true });
    for (const [wid, bid, subject, path] of [
      ["w1", "br1", "made-1", path1],
      ["w2", "br2", "never-2", path2],
    ] as const)
      w.db
        .prepare(
          `INSERT INTO worktrees (worktree_id, repo_id, brief_id, approval_id, subject, path, branch, base, base_commit, state,
             created_at, last_activity_at, layout) VALUES (?, 'mono', ?, 'a0', ?, ?, ?, 'master', ?, 'creating', ?, ?, 'clone')`,
        )
        .run(
          wid,
          bid,
          subject,
          path,
          `fushi/${subject}`,
          w.head,
          new Date(T0).toISOString(),
          new Date(T0).toISOString(),
        );
    await w.coding.reconcile();
    const rows = Object.fromEntries(
      worktreesIn(w.db, ["active", "failed"]).map((r) => [r.worktreeId, r.state]),
    );
    assert.deepEqual(rows, { w1: "active", w2: "failed" });
    assert.ok(!existsSync(path2), "the half-made tree is deleted");
    assert.ok(existsSync(path1));
    await waitUntil(() => w.sdk.queries.some((q) => q.options.cwd === path1));
    assertCheckoutUntouched(w);
  });
});

describe("coding (i): what never starts a coding session", () => {
  it("an unregistered or read-only repo, a repo switched to read since the approval, a base git doesn't have", async () => {
    const w = await world();
    await assert.rejects(
      approve(w, brief({ repoId: "other" })),
      /other no longer allows coding, so nothing started/,
    );
    writeFileSync(w.paths.reposFile, w.reposYaml("read"));
    await assert.rejects(approve(w), /mono no longer allows coding/);
    writeFileSync(w.paths.reposFile, w.reposYaml("code", "    worktreeName: '{subject}'\n"));
    await assert.rejects(approve(w, brief({ base: "3f9c2e1" })), /base 3f9c2e1 isn't in mono's clone/);
    const card = w.owner.cards().at(-1);
    assert.match(card?.title ?? "", /didn't start/);
    assert.deepEqual(
      card?.buttons.map((b) => b.choice),
      ["retry", "discard"],
    );
    assert.equal(worktreesIn(w.db, ["failed"]).length, 1);
    assert.equal(w.sdk.queries.length, 0);
    // The repo's own folder convention (`worktreeName`), and a branch on the remote already (an earlier
    // attempt's, as FUSHI's clone last fetched it) gets `-2`.
    const next = `b${nextBriefNumber()}`;
    const b = brief({ scope: "same scope" });
    const subject = subjectOf(
      b.scope,
      actionHash({ kind: "brief", brief: { ...b, scope: `${b.scope} ${next}` } }),
    );
    await git(["-C", w.mono, "push", "-q", "origin", `HEAD:refs/heads/fushi/${subject}`]);
    assert.equal((await w.clones.fetch("mono", "owner")).ok, true);
    await approve(w, b);
    const row = worktreesIn(w.db, ["active"])[0];
    assert.equal(row?.subject, `${subject}-2`);
    assert.equal(row?.path, join(w.paths.worktreesDir, "mono", `${subject}-2`));
  });

  it("the folder and branch stay inside the worktree folder and under the prefix, for any scope (property)", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), fc.stringMatching(/^[0-9a-f]{64}$/), (scope, hash) => {
        const subject = subjectOf(scope, hash);
        assert.match(subject, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
        assert.ok(subject.length <= 37);
        const folder = worktreeFolder(
          { worktreeName: "{prefix}-{subject}", branchPrefix: "fushi/" },
          subject,
        );
        assert.ok(!folder.includes("/") && !folder.startsWith("."));
      }),
    );
  });
});

describe("coding: code-host roles in manifests (D6)", () => {
  it("a role's arguments are fixed; one loaded tool per role", () => {
    assert.throws(
      () =>
        parseToolsYaml(
          CODEHOST_TOOLS.replace(
            "      title: { type: string, maxLen: 120 }\n",
            "      title: { type: string, maxLen: 500 }\n",
          ),
        ),
      /title: maxLen at most 120/,
    );
    assert.throws(
      () =>
        parseToolsYaml(
          CODEHOST_TOOLS.replace("      url: { type: pattern", "      link: { type: pattern").replace(
            "--url={url}",
            "--url={link}",
          ),
        ),
      /role change_status takes the arguments url, and may take repo, remotePath/,
    );
    const root = mkdtempSync(join(tmpdir(), "fushi-roles-"));
    for (const name of ["hosta", "hostb"])
      writePack(root, name, {
        "pack.yaml": `name: ${name}\nversion: 1.0.0\ndescription: A code host.\n`,
        "tools.yaml": CODEHOST_TOOLS.replaceAll("name: mr_", `name: ${name}_mr_`).replace(
          "name: build_status",
          `name: ${name}_build`,
        ),
      });
    const load = loadPacks({
      names: ["hosta", "hostb"],
      bundledDir: BUNDLED,
      homeDir: root,
      reservedTools: new Set(),
      handles: new Set(),
      secrets: [],
      identifiers: IDENTIFIERS,
    });
    assert.deepEqual(
      load.refused.map((r) => r.name),
      ["hostb"],
    );
    assert.match(load.refused[0]?.reason ?? "", /role `change_open_draft` is already served \(pack hosta\)/);
  });

  // The roles' old names (a pack written for them still loads): read as the new ones when the manifest is
  // parsed, so every check and lookup sees only the new names.
  const OLD_NAMES = CODEHOST_TOOLS.replace("role: change_open_draft", "role: mr_open_draft").replace(
    "role: change_status",
    "role: mr_status",
  );

  it("an old role name parses exactly as the new one, and its use is reported", () => {
    assert.notEqual(OLD_NAMES, CODEHOST_TOOLS);
    const uses: OldRoleUse[] = [];
    assert.deepEqual(parseToolsYaml(OLD_NAMES, uses), parseToolsYaml(CODEHOST_TOOLS));
    assert.deepEqual(uses, [
      { tool: "mr_open", old: "mr_open_draft", now: "change_open_draft" },
      { tool: "mr_state", old: "mr_status", now: "change_status" },
    ]);
    const none: OldRoleUse[] = [];
    parseToolsYaml(CODEHOST_TOOLS, none);
    assert.deepEqual(none, []);
    // The role's argument check runs on the new name.
    assert.throws(
      () => parseToolsYaml(OLD_NAMES.replace("      url: { type: pattern", "      link: { type: pattern")),
      /role change_status takes the arguments url, and may take repo, remotePath/,
    );
    assert.throws(() => parseToolsYaml(CODEHOST_TOOLS.replace("role: change_status", "role: mr_state")));
  });

  it("an old and a new name for the same role are one role: a second pack serving it is refused", () => {
    const root = mkdtempSync(join(tmpdir(), "fushi-roles-old-"));
    const pack = (name: string, tools: string) =>
      writePack(root, name, {
        "pack.yaml": `name: ${name}\nversion: 1.0.0\ndescription: A code host.\n`,
        "tools.yaml": tools
          .replaceAll("name: mr_", `name: ${name}_mr_`)
          .replace("name: build_status", `name: ${name}_build`),
      });
    pack("oldhost", OLD_NAMES);
    pack("newhost", CODEHOST_TOOLS);
    const load = (names: string[]) =>
      loadPacks({
        names,
        bundledDir: BUNDLED,
        homeDir: root,
        reservedTools: new Set(),
        handles: new Set(),
        secrets: [],
        identifiers: IDENTIFIERS,
      });
    const oldFirst = load(["oldhost", "newhost"]);
    assert.deepEqual(
      oldFirst.refused.map((r) => r.name),
      ["newhost"],
    );
    assert.match(
      oldFirst.refused[0]?.reason ?? "",
      /role `change_open_draft` is already served \(pack oldhost\)/,
    );
    assert.deepEqual(
      oldFirst.tools.filter((t) => t.role).map((t) => [t.name, t.role]),
      [
        ["oldhost_mr_open", "change_open_draft"],
        ["oldhost_mr_update", "change_update"],
        ["oldhost_mr_state", "change_status"],
      ],
    );
    assert.deepEqual(oldFirst.renamed, [
      {
        pack: "oldhost",
        where: "tools.yaml (tool oldhost_mr_open)",
        old: "role: mr_open_draft",
        now: "role: change_open_draft",
      },
      {
        pack: "oldhost",
        where: "tools.yaml (tool oldhost_mr_state)",
        old: "role: mr_status",
        now: "role: change_status",
      },
    ]);
    const newFirst = load(["newhost", "oldhost"]);
    assert.match(
      newFirst.refused[0]?.reason ?? "",
      /role `change_open_draft` is already served \(pack newhost\)/,
    );
    assert.deepEqual(newFirst.renamed, [], "a refused pack's old names aren't reported");
    // In one manifest: the old and the new name of one role.
    const open = CODEHOST_TOOLS.slice(
      CODEHOST_TOOLS.indexOf("  - name: mr_open\n"),
      CODEHOST_TOOLS.indexOf("  - name: mr_update\n"),
    );
    pack(
      "mixed",
      `${CODEHOST_TOOLS}${open.replace("name: mr_open", "name: mr_open_again").replace("role: change_open_draft", "role: mr_open_draft")}`,
    );
    assert.match(
      load(["mixed"]).refused[0]?.reason ?? "",
      /role `change_open_draft` is already served \(pack mixed\)/,
    );
  });
});

describe("coding: registry migration 10", () => {
  it("migrates a v9 registry: rows kept, worktrees and close_reason added, coding card tokens allowed", () => {
    const file = join(mkdtempSync(join(tmpdir(), "fushi-v10-")), "registry", "fushi.sqlite");
    const v9 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 9) });
    assert.equal(schemaVersion(v9), 9);
    v9.prepare(
      `INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at)
       VALUES (?, 'topic', 'card1', ?, '[]', 'lark:oc_dm', ?, ?)`,
    ).run("n".repeat(32), "h".repeat(64), new Date(T0).toISOString(), new Date(T0).toISOString());
    v9.close();
    const db: Db = openRegistry(file, { migrations: MIGRATIONS.slice(0, 10) });
    assert.equal(schemaVersion(db), 10);
    assert.equal((db.prepare("SELECT count(*) AS n FROM card_tokens").get() as { n: number }).n, 1);
    db.prepare(
      `INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at)
       VALUES (?, 'coding', 'idle:w1', ?, '[]', 'lark:oc_dm', ?, ?)`,
    ).run("c".repeat(32), "h".repeat(64), new Date(T0).toISOString(), new Date(T0).toISOString());
    assert.ok(
      (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).some(
        (c) => c.name === "close_reason",
      ),
    );
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(
      (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check,
      "ok",
    );
  });
});

describe("coding: a session opened in the owner's checkout before the move finishes there (repo clones Q5)", () => {
  it("its place keeps T12's writes on the owner's .git; its cleanup runs T12's commands; new starts use the clone", async () => {
    const w = await world();
    const repo = w.repos.get("mono");
    assert.ok(repo?.ownerGitDir);
    const legacy = { ...repo, gitDir: repo.ownerGitDir };
    const path = join(w.mono, ".worktrees", "fushi-old-fix");
    assert.ok((await w.trees.create(legacy, path, "fushi/old-fix", w.head)).ok);
    w.db
      .prepare(
        `INSERT INTO briefs (brief_id, hash, goal, repo_id, base, evidence, scope, acceptance_tests, status, created_at)
           VALUES ('bq5', ?, 'fix', 'mono', 'master', '[]', 'old fix', 't', 'approved', ?)`,
      )
      .run("q".repeat(64), new Date(T0).toISOString());
    w.db
      .prepare(
        `INSERT INTO worktrees (worktree_id, repo_id, brief_id, approval_id, subject, path, branch, base, base_commit, state,
           created_at, last_activity_at, layout) VALUES ('wq5', 'mono', 'bq5', 'a0', 'old-fix', ?, 'fushi/old-fix', 'master', ?,
           'active', ?, ?, 'checkout')`,
      )
      .run(path, w.head, new Date(T0).toISOString(), new Date(T0).toISOString());
    // No session holds it any more: the reconcile cleans it up with `git worktree remove` on the owner's .git.
    await w.coding.reconcile();
    assert.equal(worktreesIn(w.db, ["removed"]).find((r) => r.worktreeId === "wq5")?.reason, "abandoned");
    assert.ok(!existsSync(path));
    assert.ok(
      w.calls.some((c) => c.args.includes(`--git-dir=${join(w.mono, ".git")}`) && c.args.includes("remove")),
    );
    // A new start uses FUSHI's clone.
    await approve(w);
    const { row } = await session(w);
    assert.equal(row.layout, "clone");
  });
});
