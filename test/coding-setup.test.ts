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
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getWorktree, setStopped } from "../src/core/registry/index.ts";
import { waitUntil } from "./support/clock.ts";
import { approve, git, OWNER, promptText, session, T0, type World, world } from "./support/coding-world.ts";
import { init } from "./support/fake-sdk.ts";

describe("coding: fushid runs the repo's setup before the session starts (coordinator §2.9)", {
  concurrency: 8,
}, () => {
  const SETUP = `    setup:
      - name: install
        kind: install
        command: [pnpm, install, --frozen-lockfile]
        hosts: [registry.example.com]
      - name: gen
        kind: build
        command: [pnpm, gen:protocol]
`;
  const setupWorld = () => world({ monoExtra: SETUP });
  /** The newest worktree row. */
  const latest = (w: World) => {
    const r = w.db
      .prepare("SELECT worktree_id FROM worktrees ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get() as { worktree_id: string };
    return getWorktree(w.db, r.worktree_id) as NonNullable<ReturnType<typeof getWorktree>>;
  };
  const cardsTitled = (w: World, re: RegExp) => w.owner.cards().filter((c) => re.test(c.title));
  /** The newest card of a kind, by its token's ref. */
  const cardRef = (w: World, kind: string): string =>
    (
      w.db
        .prepare(
          "SELECT ref_id FROM card_tokens WHERE purpose = 'coding' AND ref_id LIKE ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(`${kind}:%`) as { ref_id: string }
    ).ref_id;
  /** Taps a card and waits for its resolved line. */
  const tap = async (w: World, kind: string, choice: string, desk = w.coding): Promise<string> => {
    const before = w.owner.edits.length;
    desk.click({ cardId: cardRef(w, kind), choice, by: OWNER });
    await waitUntil(() => w.owner.edits.length > before);
    const e = w.owner.edits.at(-1) as { resolved?: string };
    return e.resolved ?? "";
  };
  /** Taps a card that no longer waits (answered already): ignored and audited, not edited. Its reason. */
  const tapIgnored = async (w: World, kind: string, choice: string): Promise<string> => {
    const ignored = () =>
      w.db
        .prepare(
          "SELECT reason FROM audit WHERE kind = 'coding.card' AND decision = 'ignored' ORDER BY audit_id",
        )
        .all() as Array<{ reason: string }>;
    const [edits, before] = [w.owner.edits.length, ignored().length];
    w.coding.click({ cardId: cardRef(w, kind), choice, by: OWNER });
    await waitUntil(() => ignored().length > before);
    await w.coding.idle();
    assert.equal(w.owner.edits.length, edits, "the card isn't edited again");
    return ignored().at(-1)?.reason ?? "";
  };
  const header = (w: World) => w.owner.texts().find((t) => t.startsWith("**Coding:")) ?? "";
  const setupAudits = (w: World) =>
    (
      w.db
        .prepare("SELECT decision, refs FROM audit WHERE kind = 'worktree.setup' ORDER BY audit_id")
        .all() as Array<{ decision: string; refs: string }>
    ).map(
      (a): Record<string, unknown> => ({
        ...(JSON.parse(a.refs) as Record<string, unknown>),
        decision: a.decision,
      }),
    );

  it("runs the steps in the new tree, then starts the session with the setup line in its header", async () => {
    const w = await setupWorld();
    const { line } = await approve(w);
    assert.match(
      line,
      /^Preparing its tree first: setup \(install, gen\)\. The session starts when it's done\.$/,
    );
    await waitUntil(() => latest(w).state === "active");
    const row = latest(w);
    assert.equal(row.setupStatus, "ok");
    assert.deepEqual(
      w.runner.calls.map((c) => [c.name, c.scriptsOn]),
      [
        ["install", false],
        ["gen", false],
      ],
    );
    const places = w.runner.calls[0]?.places;
    assert.equal(places?.tree, row.path);
    assert.equal(places?.cache, join(w.paths.cachesDir, "mono"));
    assert.equal(places?.clone, join(w.paths.reposDir, "mono"));
    assert.equal(places?.checkout, w.mono);
    assert.match(header(w), /\nsetup: install ✓ · gen ✓ \(3 s\)\n/);
    const { q } = await session(w);
    await waitUntil(() => q.prompts.length === 1);
    assert.match(promptText(q), /\[coding brief\]/);
    assert.deepEqual(
      setupAudits(w).map((a) => [a.decision, a.step ?? ""]),
      [
        ["started", ""],
        ["ok", "install"],
        ["ok", "gen"],
      ],
    );
    // A repo with no setup starts at once.
    const plain = await world();
    const r = await approve(plain);
    assert.match(r.line, /^Coding session started/);
    assert.equal(latest(plain).setupStatus, "none");
    assert.equal(plain.runner.calls.length, 0);
  });

  it("a failed step is a card with its last lines; Retry runs from that step and starts the session", async () => {
    const w = await setupWorld();
    w.runner.script("gen", { ok: false, exitCode: 2, tail: ["compiling", "error: protocol/v1.ts: boom"] });
    await approve(w);
    await waitUntil(() => latest(w).setupStatus === "waiting");
    assert.equal(latest(w).state, "creating");
    assert.equal(latest(w).sessionId, undefined, "no session yet");
    const [card] = cardsTitled(w, /^Setup failed for "/);
    assert.ok(card);
    assert.deepEqual(
      card.buttons.map((b) => b.choice),
      ["retry_setup", "start", "discard"],
    );
    assert.match(
      card.reasons[0] ?? "",
      /^`gen` \(pnpm gen:protocol\) failed \(exit 2\)\. The session hasn't started\.$/,
    );
    assert.ok(card.reasons.includes("`error: protocol/v1.ts: boom`"));
    assert.equal(await tap(w, "setup", "retry_setup"), "✓ Running setup again from `gen`.");
    await waitUntil(() => latest(w).state === "active");
    assert.deepEqual(
      w.runner.calls.map((c) => c.name),
      ["install", "gen", "gen"],
    );
    assert.match(header(w), /setup: install ✓ · gen ✓/);
    // A second tap on the answered card is ignored: nothing changes, nothing runs.
    assert.equal(await tapIgnored(w, "setup", "retry_setup"), "decided already");
    assert.equal(w.runner.calls.length, 3);
  });

  it("Start anyway starts the session with the failure in its header and a note; Discard removes the tree", async () => {
    const w = await setupWorld();
    w.runner.script("install", { ok: false, exitCode: 1, tail: ["ERR_PNPM_OUTDATED_LOCKFILE"] });
    await approve(w);
    await waitUntil(() => latest(w).setupStatus === "waiting");
    assert.equal(await tap(w, "setup", "start"), "✓ Started without setup.");
    const row = latest(w);
    assert.equal(row.state, "active");
    assert.equal(row.setupStatus, "skipped");
    assert.match(header(w), /\nsetup: install failed \(exit 1\); started anyway\n/);
    assert.match(
      w.deskNotes.at(-1)?.note ?? "",
      /didn't finish \(install failed \(exit 1\)\).*Don't install or copy them yourself/,
    );
    assert.equal(w.runner.calls.length, 1, "gen never ran");

    const d = await setupWorld();
    d.runner.script("install", { ok: false, exitCode: 1 });
    await approve(d);
    await waitUntil(() => latest(d).setupStatus === "waiting");
    const path = latest(d).path;
    assert.ok(existsSync(path));
    assert.equal(await tap(d, "setup", "discard"), "Discarded.");
    assert.equal(latest(d).state, "failed");
    assert.equal(latest(d).reason, "setup failed; discarded by the owner");
    assert.ok(!existsSync(path));
    assert.equal(
      await git(["--git-dir", join(d.paths.reposDir, "mono"), "for-each-ref", "refs/fushi/keep/"]),
      "",
      "its keep ref goes too",
    );
  });

  it("skipped install scripts after a good install: Run once reruns that step with scripts on, Keep off goes on", async () => {
    const w = await setupWorld();
    w.runner.script("install", {
      tail: ["│   Ignored build scripts: esbuild, sharp.   │", 'Run "pnpm approve-builds"'],
    });
    await approve(w);
    await waitUntil(() => latest(w).setupStatus === "waiting");
    const [card] = cardsTitled(w, /^Setup skipped install scripts for "/);
    assert.ok(card);
    assert.deepEqual(
      card.buttons.map((b) => b.label),
      ["Run once with scripts", "Keep off"],
    );
    const text = card.reasons.join("\n");
    assert.match(text, /skipped the build scripts of: esbuild, sharp\./);
    assert.match(text, /with network to registry\.example\.com/);
    assert.match(
      text,
      /add this line to its `install` step under `setup:` in ~\/\.fushi\/repos\.yaml, at the terminal: `scripts: on`/,
    );
    assert.equal(w.runner.calls.length, 1, "gen waits for the tap");
    assert.equal(
      await tap(w, "scripts", "scripts_once"),
      "✓ Running `install` once with install scripts on.",
    );
    await waitUntil(() => latest(w).state === "active");
    assert.deepEqual(
      w.runner.calls.map((c) => [c.name, c.scriptsOn]),
      [
        ["install", false],
        ["install", true],
        ["gen", false],
      ],
    );
    assert.match(header(w), /setup: install ✓ \(scripts on\) · gen ✓/);
    assert.ok(setupAudits(w).some((a) => a.decision === "scripts_once"));
    assert.ok(setupAudits(w).some((a) => a.decision === "ok" && a.allowedOnce === true));

    const k = await setupWorld();
    k.runner.script("install", { tail: ["Ignored build scripts: esbuild."] });
    await approve(k);
    await waitUntil(() => latest(k).setupStatus === "waiting");
    assert.equal(await tap(k, "scripts", "keep_off"), "Kept off; setup goes on.");
    await waitUntil(() => latest(k).state === "active");
    assert.deepEqual(
      k.runner.calls.map((c) => [c.name, c.scriptsOn]),
      [
        ["install", false],
        ["gen", false],
      ],
    );
  });

  it("a failure that points to skipped scripts: Run once reruns the install; Keep off leaves the failure card", async () => {
    const native = { ok: false, exitCode: 1, tail: ["Error: Could not locate the bindings file. Tried:"] };
    const w = await setupWorld();
    w.runner.script("gen", native);
    await approve(w);
    await waitUntil(() => latest(w).setupStatus === "waiting");
    const [card] = cardsTitled(w, /^Setup failed for ".*": it may need install scripts$/);
    assert.ok(card);
    assert.ok(card.reasons.includes("`Error: Could not locate the bindings file. Tried:`"));
    assert.equal(
      await tap(w, "scripts", "scripts_once"),
      "✓ Running `install` once with install scripts on.",
    );
    await waitUntil(() => latest(w).state === "active");
    assert.deepEqual(
      w.runner.calls.map((c) => [c.name, c.scriptsOn]),
      [
        ["install", false],
        ["gen", false],
        ["install", true],
        ["gen", false],
      ],
    );

    const k = await setupWorld();
    k.runner.script("gen", native);
    await approve(k);
    await waitUntil(() => latest(k).setupStatus === "waiting");
    assert.equal(await tap(k, "scripts", "keep_off"), "Kept off.");
    await waitUntil(() => cardsTitled(k, /^Setup failed for "[^"]*"$/).length === 1);
    const failed = cardsTitled(k, /^Setup failed for "[^"]*"$/)[0];
    assert.match(failed?.reasons[0] ?? "", /^`gen` .* failed \(exit 1\)/);
    assert.equal(latest(k).state, "creating");
    assert.equal(latest(k).setupStatus, "waiting");
    assert.equal(k.runner.calls.length, 2);
  });

  it("a host the proxy refused is named, with the line to add", async () => {
    const w = await setupWorld();
    w.runner.script("install", { ok: false, exitCode: 1, deniedHosts: ["cdn.example.net"] });
    await approve(w);
    await waitUntil(() => latest(w).setupStatus === "waiting");
    const [card] = cardsTitled(w, /^Setup failed for "/);
    assert.ok(
      card?.reasons.includes(
        "It tried cdn.example.net, which `install` doesn't list. To allow it, add it to that step's `hosts:` in ~/.fushi/repos.yaml, at the terminal.",
      ),
      JSON.stringify(card?.reasons),
    );
    assert.deepEqual(setupAudits(w).find((a) => a.decision === "failed")?.deniedHosts, ["cdn.example.net"]);
  });

  it("a restart during setup posts its failure card; a card that waits survives a restart", async () => {
    const w = await setupWorld();
    w.runner.script("install", "block");
    await approve(w);
    await waitUntil(() => w.runner.calls.length === 1);
    // fushid restarts: a new desk on the same registry; the old process's step is gone.
    const after = w.newDesk();
    await after.reconcile();
    const row = latest(w);
    assert.equal(row.state, "creating");
    assert.equal(row.setupStatus, "waiting");
    const [card] = cardsTitled(w, /^Setup failed for "/);
    assert.match(card?.reasons[0] ?? "", /^`install` .* was refused: fushid stopped while it ran\./);
    // A second restart while the card waits: nothing new, and the card still works.
    const cards = w.owner.cards().length;
    const third = w.newDesk();
    await third.reconcile();
    assert.equal(w.owner.cards().length, cards);
    assert.equal(latest(w).setupStatus, "waiting");
    assert.equal(await tap(w, "setup", "retry_setup", third), "✓ Running setup again from `install`.");
    await waitUntil(() => latest(w).state === "active");
    assert.deepEqual(
      w.runner.calls.map((c) => c.name),
      ["install", "install", "gen"],
    );
  });

  it("the kill switch kills a running step; its card says it was stopped with FUSHI", async () => {
    const w = await setupWorld();
    w.runner.script("install", "block");
    await approve(w);
    await waitUntil(() => w.runner.calls.length === 1);
    w.coding.killSwitch(true);
    await waitUntil(() => latest(w).setupStatus === "waiting");
    const [card] = cardsTitled(w, /^Setup failed for "/);
    assert.match(card?.reasons[0] ?? "", /^`install` .* was stopped with FUSHI\./);
    // While FUSHI is stopped, a retry doesn't run anything.
    setStopped(w.db, true, "owner", new Date(T0));
    assert.equal(await tap(w, "setup", "retry_setup"), "✓ Running setup again from `install`.");
    await waitUntil(() => cardsTitled(w, /^Setup failed for "/).length === 2);
    assert.match(cardsTitled(w, /^Setup failed for "/)[1]?.reasons[0] ?? "", /was refused: FUSHI is stopped/);
    assert.equal(w.runner.calls.length, 1);
  });

  it("request_setup: a [Run setup] card bound to the changed dependency files; a changed file voids the tap", async () => {
    const w = await setupWorld();
    await approve(w);
    await waitUntil(() => latest(w).state === "active");
    const { row, q, sid } = await session(w);
    q.emit(init("sdk-s1"));
    assert.ok(q.toolNames().includes("request_setup"));
    const none = await q.tool("request_setup", {});
    assert.equal(none.isError, true);
    assert.match(none.text, /No dependency manifest/);
    writeFileSync(join(row.path, "package.json"), '{"dependencies":{"zod":"4.6.7"}}\n');
    const asked = await q.tool("request_setup", {});
    assert.equal(asked.isError, false, asked.text);
    const [card] = cardsTitled(w, /^Run setup again for "/);
    assert.match(card?.reasons[0] ?? "", /changed these dependency files since its base: package\.json\./);
    assert.match(cardRef(w, "rerun"), /^rerun:w\d+:[0-9a-f]{64}$/);
    const calls = w.runner.calls.length;
    assert.equal(await tap(w, "rerun", "run_setup"), "✓ Running setup again.");
    await waitUntil(() =>
      w.deskNotes.some((n) => n.sid === sid && /ran the repo's setup again/.test(n.note)),
    );
    assert.equal(w.runner.calls.length, calls + 2);
    assert.ok(w.owner.texts().some((t) => /^Setup ran again for "/.test(t)));
    assert.equal(latest(w).setupStatus, "ok");
    assert.equal(latest(w).state, "active");
    // Asked again, then the file changes before the tap: nothing runs.
    await q.tool("request_setup", {});
    writeFileSync(join(row.path, "package.json"), '{"dependencies":{"zod":"4.6.8"}}\n');
    assert.equal(
      await tap(w, "rerun", "run_setup"),
      "✗ The dependency files changed since this card, so setup didn't run: the session can ask again.",
    );
    assert.equal(w.runner.calls.length, calls + 2);
    // That card is answered: a second tap on it is ignored. Asked again, Not now runs nothing.
    assert.equal(await tapIgnored(w, "rerun", "run_setup"), "decided already");
    await q.tool("request_setup", {});
    assert.equal(await tap(w, "rerun", "no"), "Not run.");
    assert.equal(w.runner.calls.length, calls + 2);
  });

  it("no race: a close during a re-run cancels it, and nothing it reports afterwards counts", async () => {
    const w = await setupWorld();
    await approve(w);
    await waitUntil(() => latest(w).state === "active");
    const { row, q, sid } = await session(w);
    q.emit(init("sdk-s2"));
    writeFileSync(join(row.path, "go.mod"), "module x\n");
    await q.tool("request_setup", {});
    w.runner.script("install", "block");
    await tap(w, "rerun", "run_setup");
    await waitUntil(() => w.runner.calls.length === 3);
    assert.equal(latest(w).setupStatus, "running");
    // No new card while it runs; a second [Run setup] tap on the answered one starts nothing.
    assert.match((await q.tool("request_setup", {})).text, /^Setup is running now/);
    assert.equal(await tapIgnored(w, "rerun", "run_setup"), "decided already");
    // The owner closes the session: the cleanup cancels the run (its step is killed).
    assert.match(await w.coding.command(["close", "1"], OWNER), /^Closed/);
    await waitUntil(() => ["removed", "kept"].includes(latest(w).state));
    w.runner.release();
    await new Promise((r) => setTimeout(r, 50));
    await w.coding.idle();
    assert.equal(w.runner.calls.length, 3, "gen never ran after the close");
    assert.ok(!w.deskNotes.some((n) => n.sid === sid && /setup again/.test(n.note)));
    assert.ok(!w.owner.texts().some((t) => /^Setup('s re-run| ran again)/.test(t)));
    assert.ok(["removed", "kept"].includes(latest(w).state));
  });
});
