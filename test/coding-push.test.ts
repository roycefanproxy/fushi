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
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { waitUntil } from "./support/clock.ts";
import {
  approve,
  assertCheckoutUntouched,
  git,
  MIN,
  session,
  type World,
  world,
} from "./support/coding-world.ts";
import { assistant, init, success } from "./support/fake-sdk.ts";
import { published } from "./support/publish.ts";
import { audits as auditRows } from "./support/registry.ts";

describe("coding: fushid pushes the session's own branch (push_branch, owner decision 2026-11-17)", () => {
  /** What the session does in its tree before it asks: a change and a commit, no push. */
  const commit = async (path: string, text: string): Promise<string> => {
    writeFileSync(join(path, "pay", "retry.go"), `package pay\n// ${text}\n`);
    await git(["-C", path, "commit", "-qam", `fix: ${text}`]);
    return git(["-C", path, "rev-parse", "HEAD"]);
  };
  const audits = (w: World) => auditRows(w.db, "branch.push", "decision", "reason", "refs");

  it("the turn's end closes its progress card with fushid's own summary: its time, the commits made, the push", async () => {
    const w = await world({ progress: true, persona: { replies: { progressAfterMs: 0 } } });
    await approve(w);
    const { row, q } = await session(w);
    q.emit(init("sdk-p9"));
    q.emit(
      assistant([{ type: "tool_use", id: "b1", name: "Bash", input: { command: "go test ./pay/..." } }]),
    );
    await waitUntil(() => w.chat.cards.some((c) => c.op === "open"));
    await commit(row.path, "retry once");
    await commit(row.path, "and log it");
    assert.equal((await q.tool("push_branch", {})).isError, false);
    w.clock.now += 12 * MIN;
    q.emit(success(""));
    await waitUntil(() => w.chat.cards.some((c) => c.op === "close"));
    const summary = w.chat.cards.find((c) => c.op === "close")?.summary;
    assert.match(summary?.line ?? "", /^✓ Done · /);
    assert.match(
      summary?.turn ?? "",
      new RegExp(`^Turn: 12 min( \\d+ s)? · 2 commits · pushed ${row.branch}$`),
    );
    // The count ran in the session's own tree, pinned to its own .git, never the owner's checkout.
    assert.ok(
      w.calls.some(
        (c) => c.args.includes("rev-list") && c.cwd === row.path && c.env?.GIT_DIR === join(row.path, ".git"),
      ),
    );
    assertCheckoutUntouched(w);
  });

  it("pushes from the tree to origin with no force, fetches FUSHI's clone, audits it and says so in the thread", async () => {
    const w = await world();
    await approve(w);
    const { row, q } = await session(w);
    q.emit(init("sdk-p1"));
    assert.ok(q.toolNames().includes("push_branch"));
    const tip = await commit(row.path, "retry once");
    const r = await q.tool("push_branch", {});
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, new RegExp(`Pushed: ${row.branch} at ${tip}`));
    assert.equal(await git(["--git-dir", w.origin, "rev-parse", `refs/heads/${row.branch}`]), tip);
    // FUSHI's clone has it now, not at the next hourly fetch.
    assert.equal(
      await git([
        "--git-dir",
        join(w.paths.reposDir, "mono"),
        "rev-parse",
        `refs/remotes/origin/${row.branch}`,
      ]),
      tip,
    );
    // The push named exactly one refspec, the session's own branch, to the registered remote by URL, from the
    // tree's own .git (GIT_DIR and GIT_COMMON_DIR pinned).
    const push = w.calls.find((c) => c.args.includes("push"));
    assert.ok(push);
    assert.deepEqual(push.env, {
      GIT_DIR: join(row.path, ".git"),
      GIT_COMMON_DIR: join(row.path, ".git"),
      GIT_WORK_TREE: row.path,
    });
    assert.deepEqual(push.args.slice(push.args.indexOf("push")), [
      "push",
      "--porcelain",
      "--no-verify",
      "--receive-pack=git-receive-pack",
      w.remote,
      // The commit fushid reviewed, by its ID (clean writers step 3): never whatever the branch says later.
      `${tip}:refs/heads/${row.branch}`,
    ]);
    // No replace refs or commit-graph a session could plant decide what is sent.
    assert.ok(push.args.includes("--no-replace-objects") && push.args.includes("core.commitGraph=false"));
    assert.ok(
      !push.args.some((a) => /^(-f|--force|--delete|--mirror|--all|--tags)/.test(a) || a.startsWith("+")),
    );
    const [a1] = audits(w);
    assert.equal(a1?.decision, "pushed");
    assert.equal(JSON.parse(a1?.refs ?? "{}").tip, tip);
    // A line in the coding thread (quote-replying its header), and no approval was asked.
    const line = w.owner.sent.find(
      (m) => m.message.form === "text" && /^Pushed `fushi\//.test(m.message.text),
    );
    assert.ok(line);
    assert.equal(line.replyTo, w.owner.sent[0]?.messageId);
    assert.equal(w.db.prepare("SELECT count(*) AS n FROM approvals WHERE kind <> 'brief'").get()?.n, 0);
    // Pushing again with nothing new says it's already there.
    const again = await q.tool("push_branch", {});
    assert.equal(again.isError, false);
    assert.match(again.text, /^Already pushed/);
    assertCheckoutUntouched(w);
  });

  it("repos.yaml commitAs is the tree's commit identity (live: the global work email reached the host)", async () => {
    const w = await world({
      monoExtra: "    commitAs: { name: Owner Here, email: fushi@personal.example }\n",
    });
    await approve(w);
    const { row } = await session(w);
    const cfg = (k: string) => git(["--git-dir", join(row.path, ".git"), "config", "--local", "--get", k]);
    assert.deepEqual(
      [await cfg("user.name"), await cfg("user.email")],
      ["Owner Here", "fushi@personal.example"],
    );
  });

  it("never forces: a branch someone else pushed to is refused, and nothing on the host changes", async () => {
    const w = await world();
    await approve(w);
    const { row, q } = await session(w);
    q.emit(init("sdk-p2"));
    // A teammate's commit on the MR branch, pushed from elsewhere.
    const other = join(w.root, "other");
    await git(["clone", "-q", w.origin, other]);
    await git(["-C", other, "switch", "-q", "-c", row.branch]);
    writeFileSync(join(other, "pay", "other.go"), "package pay\n");
    await git(["-C", other, "add", "."]);
    await git(["-C", other, "commit", "-qm", "theirs"]);
    await git(["-C", other, "push", "-q", "origin", row.branch]);
    const theirs = await git(["-C", other, "rev-parse", "HEAD"]);
    await commit(row.path, "mine");
    const r = await q.tool("push_branch", {});
    assert.equal(r.isError, true);
    assert.match(r.text, /non-fast-forward/);
    assert.match(r.text, /don't force anything/);
    assert.equal(await git(["--git-dir", w.origin, "rev-parse", `refs/heads/${row.branch}`]), theirs);
    assert.equal(audits(w).at(-1)?.decision, "failed");
  });

  it("refuses a tree whose origin isn't the registered remote, a branch outside fushi/, and a closed tree", async () => {
    const w = await world();
    await approve(w);
    const { row, q, sid } = await session(w);
    q.emit(init("sdk-p3"));
    await commit(row.path, "x");
    // A tree whose origin was changed (only fushid can write its config; this is fushid's own check).
    const evil = join(w.root, "evil.git");
    await git(["init", "-q", "--bare", evil]);
    await git(["--git-dir", join(row.path, ".git"), "config", "remote.origin.url", evil]);
    const r1 = await q.tool("push_branch", {});
    assert.equal(r1.isError, true);
    assert.match(r1.text, /isn't the repo's registered remote/);
    await git(["--git-dir", join(row.path, ".git"), "config", "remote.origin.url", w.remote]);
    await git(["--git-dir", join(row.path, ".git"), "config", "remote.origin.pushurl", evil]);
    const r2 = await q.tool("push_branch", {});
    assert.match(r2.text, /push URL fushid didn't write/);
    await git(["--git-dir", join(row.path, ".git"), "config", "--unset", "remote.origin.pushurl"]);
    assert.equal(await git(["--git-dir", evil, "for-each-ref"]), "");
    // A row whose branch isn't under the persona's prefix (only fushid names branches; this is the check).
    w.db.prepare("UPDATE worktrees SET branch = 'main' WHERE worktree_id = ?").run(row.worktreeId);
    const r3 = await w.coding.pushBranch(sid, new AbortController().signal);
    assert.deepEqual(r3, { ok: false, text: "main isn't under fushi/, so fushid doesn't push it." });
    w.db
      .prepare("UPDATE worktrees SET branch = ?, state = 'kept' WHERE worktree_id = ?")
      .run(row.branch, row.worktreeId);
    const r4 = await w.coding.pushBranch(sid, new AbortController().signal);
    assert.equal(r4.ok, false);
    assert.match(r4.text, /isn't open/);
    assert.deepEqual(
      audits(w).map((a) => [a.decision, a.reason]),
      [
        ["failed", "the tree's origin isn't the repo's registered remote"],
        ["failed", "the tree's origin has a push URL fushid didn't write"],
        ["refused", "prefix"],
        ["refused", "not open"],
      ],
    );
    assert.ok(!w.calls.some((c) => c.args.includes("push")), "no push ran");
  });

  it("a repo whose remote became a folder on this machine: an open tree's push is refused, audited, and the owner told", async () => {
    const w = await world();
    await approve(w);
    const { row, q, sid } = await session(w);
    q.emit(init("sdk-p4"));
    await commit(row.path, "x");
    // The entry now names the bare repo by its path: the registry keeps it read, but this tree is open.
    writeFileSync(
      w.paths.reposFile,
      `repos:\n  - id: mono\n    remote: ${w.origin}\n    checkout: ${w.mono}\n    defaultBranch: master\n    allow: code\n`,
    );
    assert.equal(w.repos.get("mono")?.allow, "read");
    const r = await w.coding.pushBranch(sid, new AbortController().signal);
    assert.equal(r.ok, false);
    assert.match(r.text, /remote is a folder on this machine, so fushid doesn't push it/);
    assert.deepEqual(
      audits(w).map((a) => [a.decision, a.reason]),
      [["refused", "local remote"]],
    );
    assert.ok(
      w.owner.sent.some(
        (m) =>
          m.message.form === "text" &&
          m.message.text.startsWith(
            `I didn't push \`${row.branch}\` of mono: its remote is a folder on this machine`,
          ),
      ),
    );
    assert.ok(!w.calls.some((c) => c.args.includes("push")), "no push ran");
    assert.equal(
      await git(["--git-dir", w.origin, "for-each-ref", `refs/heads/${row.branch}`]),
      "",
      "nothing reached the folder",
    );
  });

  it("a checkout-layout tree (opened before the move) is refused: fushid never pushes from the owner's .git", async () => {
    const w = await world();
    await approve(w);
    const { row, sid } = await session(w);
    w.db.prepare("UPDATE worktrees SET layout = 'checkout' WHERE worktree_id = ?").run(row.worktreeId);
    const r = await w.coding.pushBranch(sid, new AbortController().signal);
    assert.equal(r.ok, false);
    assert.match(r.text, /has no remote of FUSHI's own/);
    assert.equal(audits(w).at(-1)?.reason, "no remote");
  });
  it("safeguards §2.3: a repo marked readsHome pushes on the owner's card: it shows the commits, diffstat, new and binary files and large literals; No pushes nothing", async () => {
    const w = await world({ monoExtra: "    readsHome: true\n" });
    await approve(w);
    const { row, q } = await session(w);
    q.emit(init("sdk-p5"));
    writeFileSync(join(row.path, "pay", "blob.go"), `package pay\nvar k = "${"A".repeat(120)}"\n`);
    writeFileSync(join(row.path, "pay", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 0]));
    await git(["-C", row.path, "add", "."]);
    await git(["-C", row.path, "commit", "-qm", "feat: add blob"]);
    const tip = await git(["-C", row.path, "rev-parse", "HEAD"]);
    const p = await published(w.approvals, q, "push_branch", {}, "deny");
    assert.ok(p.approval);
    assert.equal(p.approval.action.kind, "publish");
    assert.equal(p.approval.action.summary, `Push ${row.branch} at ${tip.slice(0, 7)}`);
    const d = p.approval.action.detail;
    assert.match(d, new RegExp(`^\`${row.branch}\` at ${tip.slice(0, 7)}: 1 commit on top of `));
    assert.match(d, /Commits:\n {2}[0-9a-f]{7} feat: add blob/);
    assert.match(d, /Changes:\n(?: {2}.*\n)*? {2}pay\/blob\.go/);
    assert.match(d, /New files: \n {2}pay\/blob\.go\n {2}pay\/logo\.png/);
    assert.match(d, /Binary files: \n {2}pay\/logo\.png/);
    assert.match(d, /Large literal additions: \n {2}pay\/blob\.go: \+A{40}… \(120 characters unbroken\)/);
    assert.equal(p.decision.permissionDecision, "deny");
    assert.ok(!w.calls.some((c) => c.args.includes("push")), "no push ran");
    assert.equal(await git(["--git-dir", w.origin, "for-each-ref", `refs/heads/${row.branch}`]), "");
  });

  it("safeguards §2.3: readsHome: a commit made after the card isn't pushed; a call without the card pushes nothing", async () => {
    const w = await world({ monoExtra: "    readsHome: true\n" });
    await approve(w);
    const { row, q, sid } = await session(w);
    q.emit(init("sdk-p6"));
    await commit(row.path, "shown");
    const held = q.pre("mcp__fushi__push_branch", {}, "pb1");
    await waitUntil(() => w.approvals.pending().length === 1);
    const [a] = w.approvals.pending();
    await commit(row.path, "added after the card");
    w.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", "owner");
    const out = await held;
    assert.equal(out.permissionDecision, "allow");
    const r = await q.tool("push_branch", out.updatedInput);
    assert.equal(r.isError, true);
    assert.match(r.text, /moved since fushid checked it/);
    // Straight to the tool, or with a tip of its own: refused before git runs.
    assert.match((await q.tool("push_branch", {})).text, /runs only from the owner's card/);
    const forged = await q.tool("push_branch", { tip: "a".repeat(40) });
    assert.match(forged.text, /runs only from the owner's card/);
    assert.deepEqual(await w.coding.pushBranch(sid, new AbortController().signal), {
      ok: false,
      text: "push_branch runs only from the owner's card: call it again.",
    });
    assert.ok(!w.calls.some((c) => c.args.includes("push")), "no push ran");
    assert.equal(await git(["--git-dir", w.origin, "for-each-ref", `refs/heads/${row.branch}`]), "");
  });
});
