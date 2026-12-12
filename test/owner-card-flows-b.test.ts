// The owner-card flows, pinned (test/support/owner-cards.ts), part b: the upgrade cards (the confirm card,
// the offline card, the deadline question, the held notice), a coding card (the idle card), a repo clone's
// delete card, and the kill switch's stop card. As in test/owner-card-flows.test.ts: each card sent (by the
// owner's ID first, then into the recorded DM), a valid tap through the intake, the same tap again (the
// token is single use) and the feature's own answer to a stale tap, an unknown card or choice, a final edit
// the platform refuses or that throws, a send the platform refuses and a send that throws. The snapshots were
// made on `main` before the owner-card helper replaced the hand-written plumbing; they must not change.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { OwnerCommandHandler } from "../src/core/commands/index.ts";
import { PersonaConfig } from "../src/core/config/schema.ts";
import { KillSwitch } from "../src/core/killswitch/index.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import { insertEpisode, insertSession, insertWorktree, updateWorktree } from "../src/core/registry/index.ts";
import type { RunningTurn } from "../src/core/sessions/manager-types.ts";
import { type Assessment, type Releases, type ReleaseTag, sightTag } from "../src/core/upgrade/releases.ts";
import { DRAIN_DEADLINE_MS, type PrepareResult, Upgrades } from "../src/core/upgrade/upgrades.ts";
import { CloneBook, Clones, CodingDesk, DiskGuard, GIB, type GitExec } from "../src/core/workspace/index.ts";
import { daemonStatus } from "../src/daemon/status.ts";
import { settle } from "./support/clock.ts";
import { assertSnapshot, type CardWorld, cardWorld, NOW0, OWNER } from "./support/owner-cards.ts";

// The cards show local times (`hhmm`): one zone on every machine.
process.env.TZ = "UTC";

const wait = async () => {
  await settle();
  await new Promise((r) => setTimeout(r, 20));
  await settle();
};
const later = (w: CardWorld, ms: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + ms);
};

// ---- upgrades ----

const LIVE = "a".repeat(40);
const NEW = "b".repeat(40);

const tag = (name: string, commit = NEW): ReleaseTag => ({
  tag: name,
  semver: { major: 0, minor: Number(name.split(".")[1]), patch: 0 },
  commit,
  annotated: true,
  date: "2026-11-30T08:00:00+08:00",
  message: "tests: 12 (run twice) · node 26.11.0 · schema 20 · floor 19",
  schema: 20,
  floor: 19,
});

/** An Upgrades on the card world, as test/upgrades.test.ts makes it: fake releases, prepare and sessions. */
function upgradeWorld(o: { offline?: boolean } = {}) {
  const w = cardWorld();
  const home = join(w.dir, "upg");
  const app = join(home, "app");
  const liveSlot = join(app, LIVE.slice(0, 12));
  mkdirSync(liveSlot, { recursive: true });
  mkdirSync(join(app, NEW.slice(0, 12), "src", "daemon"), { recursive: true });
  writeFileSync(join(app, NEW.slice(0, 12), "src", "daemon", "main.ts"), "");
  symlinkSync(liveSlot, join(app, "current"));
  const running: RunningTurn[] = [];
  const holds: Array<string | undefined> = [];
  const released: string[] = [];
  const restarts: Array<Record<string, unknown>> = [];
  const prepares: string[] = [];
  const prepared: PrepareResult = {
    ok: true,
    slot: join(app, NEW.slice(0, 12)),
    commit: NEW,
    describe: "v0.3.0",
    tag: "v0.3.0",
    schema: 20,
    floor: 19,
    check: {
      schema: {
        registry: 19,
        code: 20,
        floor: 19,
        new: [{ version: 20, name: "question cards", kind: "expand" }],
        canRun: true,
      },
    },
  };
  const v030 = { ok: true as const, tag: tag("v0.3.0"), direction: "up" as const };
  const releases = {
    repo: "owner/fushi",
    latest: async () => ({ kind: "fallback" as const, why: "none" as const }),
    fetch: async () =>
      o.offline ? { ok: false, reason: "could not resolve host", moved: [] } : { ok: true, moved: [] },
    scannedAt: () => new Date(NOW0.getTime() - 60 * 60_000),
    scan: async () => [v030],
    downloaded: (c: string) =>
      o.offline && c === NEW
        ? {
            repo: "owner/fushi",
            tag: "v0.3.0",
            commit: NEW,
            sha256: "c".repeat(64),
            message: "",
            date: "",
            downloadedAt: new Date(NOW0.getTime() - 3_600_000).toISOString(),
            bytes: 1,
          }
        : undefined,
    pick: async () => ({ kind: "ok" as const, a: v030, skipped: [] }),
    pin: async (_f: unknown, t: string) => ({ ok: true, tag: tag(t), direction: "up" }) as Assessment,
    subjects: async () =>
      o.offline ? undefined : { lines: ["feat: question cards", "fix: a typo"], more: 0 },
  } as unknown as Releases;
  let n = 0;
  const up = new Upgrades({
    db: w.db,
    audit: w.audit,
    home,
    appDir: app,
    live: { root: liveSlot, commit: LIVE, version: "v0.2.0", tag: "v0.2.0" },
    schema: () => ({ code: 19, floor: 18 }),
    releases: () => releases,
    prepare: async (t: string) => {
      prepares.push(t);
      return prepared;
    },
    sessions: { running: () => running, setStartHold: (r) => holds.push(r) },
    starter: { holdReleased: () => released.push("starter"), setupRunning: () => false },
    scheduler: { holdReleased: () => released.push("scheduler") },
    owner: w.owner,
    out: w.out,
    ownerId: () => OWNER,
    restart: (refs) => restarts.push(refs),
    daemon: () => ({ state: "running", startedAt: new Date(NOW0.getTime() - 3 * 86_400_000) }),
    onTrial: () => false,
    logDir: join(home, "logs", "upgrade"),
    now: () => w.clock.now,
    setInterval: () => 1,
    clearInterval: () => {},
    newId: () => `u${++n}`,
    log: w.log,
  });
  w.hooks.upgrade = { click: (i) => up.click(i) };
  const lines: string[] = [];
  const ask = async (args: string[] = []) => {
    lines.push(await up.command(args, OWNER));
    await up.settled();
    await wait();
  };
  const click = async (cardId: string, choice: string) => {
    up.click({ cardId, choice, by: OWNER });
    await wait();
    await up.settled();
  };
  const turn = (label: string): RunningTurn => ({
    sessionId: `s-${label}`,
    profile: "coding",
    chatId: "fake:dm",
    label,
    turn: true,
    since: w.clock.now.getTime() - 38 * 60_000,
    step: "Bash pnpm test",
    waiting: false,
    background: 0,
  });
  /** What the snapshot pins besides the world's state. */
  const outputs = () => ({ lines, holds, released, restarts, prepares });
  return { w, up, running, ask, click, turn, outputs };
}

describe("owner-card flows: the upgrade confirm card", () => {
  it("sends, drains on a tap, ignores stale and unknown taps, cancels, and fails a card", async () => {
    const u = upgradeWorld();
    const { w } = u;
    u.running.push(u.turn("split the router"));
    // Sent by the owner's ID (the DM isn't known yet), then edited with its chat's token.
    await u.ask();
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await w.tap(first, "when_idle"), "accepted");
    await wait();
    // The same tap again: the token was used. Then the feature's own answers.
    assert.equal(await w.tap(first, "when_idle"), "rejected");
    await u.click("u1", "when_idle");
    await u.click("u9", "now");
    await u.click("u1", "bogus");
    // The card as edited (Upgrade now, Cancel): Cancel, its final edit refused by the platform.
    const drained = w.liveCards().at(-1);
    assert.ok(drained);
    w.adapter.failEdits.add(drained.messageId);
    assert.equal(await w.tap(drained, "cancel"), "accepted");
    await wait();
    w.adapter.failEdits.delete(drained.messageId);

    // A second upgrade's card goes into the recorded DM; its Cancel's final edit throws.
    await u.ask();
    const second = w.liveCards().at(-1);
    assert.ok(second);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(second, "cancel"), "accepted");
    await wait();

    // The platform refuses the card; the upgrade is cancelled by command.
    w.adapter.failSends.add("approval");
    await u.ask();
    w.adapter.failSends.delete("approval");
    await u.ask(["cancel"]);
    // The send throws.
    w.owner.throwNext = true;
    await u.ask();
    await u.ask(["cancel"]);

    assertSnapshot("upgrade-confirm", { ...u.outputs(), ...(w.state(["upgrades"]) as object) });
  });
});

describe("owner-card flows: the upgrade offline card", () => {
  it("sends, installs the kept download on a tap, ignores stale and unknown taps, and fails a card", async () => {
    const u = upgradeWorld({ offline: true });
    const { w } = u;
    sightTag(w.db, "v0.3.0", NEW, new Date(NOW0.getTime() - 2 * 3_600_000));
    await u.ask();
    const offline = w.liveCards().at(-1);
    assert.ok(offline);
    // A choice this card doesn't offer: the intake refuses it.
    assert.equal(await w.tap(offline, "now"), "rejected");
    assert.equal(await w.tap(offline, "install_anyway"), "accepted");
    await wait();
    await u.up.settled();
    await wait();
    assert.equal(await w.tap(offline, "install_anyway"), "rejected");
    await u.click("u1", "install_anyway");
    await u.click("u9", "install_anyway");
    await u.click("u1", "bogus");
    // The confirm card that followed, cancelled.
    const confirm = w.liveCards().at(-1);
    assert.ok(confirm);
    assert.equal(await w.tap(confirm, "cancel"), "accepted");
    await wait();

    // A second offline card: its final edit refused, then a third whose edit throws.
    await u.ask();
    const second = w.liveCards().at(-1);
    assert.ok(second);
    w.adapter.failEdits.add(second.messageId);
    assert.equal(await w.tap(second, "cancel"), "accepted");
    await wait();
    w.adapter.failEdits.delete(second.messageId);
    await u.ask();
    const third = w.liveCards().at(-1);
    assert.ok(third);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(third, "cancel"), "accepted");
    await wait();

    // The platform refuses the card, then the send throws.
    w.adapter.failSends.add("approval");
    await u.ask();
    w.adapter.failSends.delete("approval");
    await u.ask(["cancel"]);
    w.owner.throwNext = true;
    await u.ask();
    await u.ask(["cancel"]);

    assertSnapshot("upgrade-offline", { ...u.outputs(), ...(w.state(["upgrades"]) as object) });
  });
});

describe("owner-card flows: the upgrade deadline question", () => {
  it("asks, keeps waiting on a tap, asks again, interrupts, and fails a question", async () => {
    const a = upgradeWorld();
    a.running.push(a.turn("split the router"));
    await a.ask();
    const card = a.w.liveCards().at(-1);
    assert.ok(card);
    assert.equal(await a.w.tap(card, "when_idle"), "accepted");
    await wait();
    later(a.w, DRAIN_DEADLINE_MS);
    await a.up.tick();
    await wait();
    const q1 = a.w.liveCards().at(-1);
    assert.ok(q1);
    assert.equal(await a.w.tap(q1, "keep_waiting"), "accepted");
    await wait();
    assert.equal(await a.w.tap(q1, "keep_waiting"), "rejected");
    await a.click("u1:q", "keep_waiting");
    await a.click("u9:q", "keep_waiting");
    await a.click("u1:q", "bogus");
    // Asked again: the old question says so; the new one's edit is refused at the interrupt.
    later(a.w, DRAIN_DEADLINE_MS);
    await a.up.tick();
    await wait();
    const q2 = a.w.liveCards().at(-1);
    assert.ok(q2);
    a.w.adapter.failEdits.add(q2.messageId);
    assert.equal(await a.w.tap(q2, "interrupt"), "accepted");
    await wait();

    // Another world: the question refused by the platform, then a send that throws, then a question whose
    // Keep waiting edit throws.
    const b = upgradeWorld();
    b.running.push(b.turn("split the router"));
    await b.ask();
    const bcard = b.w.liveCards().at(-1);
    assert.ok(bcard);
    assert.equal(await b.w.tap(bcard, "when_idle"), "accepted");
    await wait();
    const errors: string[] = [];
    b.w.adapter.failSends.add("approval");
    later(b.w, DRAIN_DEADLINE_MS);
    await b.up.tick().catch((err: unknown) => errors.push((err as Error).message));
    await wait();
    b.w.adapter.failSends.delete("approval");
    b.w.owner.throwNext = true;
    later(b.w, DRAIN_DEADLINE_MS);
    await b.up.tick().catch((err: unknown) => errors.push((err as Error).message));
    await wait();
    later(b.w, DRAIN_DEADLINE_MS);
    await b.up.tick().catch((err: unknown) => errors.push((err as Error).message));
    await wait();
    const bq = b.w.liveCards().at(-1);
    assert.ok(bq);
    b.w.out.throwNextEdit = true;
    assert.equal(await b.w.tap(bq, "keep_waiting"), "accepted");
    await wait();

    assertSnapshot("upgrade-question", {
      a: { ...a.outputs(), ...(a.w.state(["upgrades"]) as object) },
      b: { errors, ...b.outputs(), ...(b.w.state(["upgrades"]) as object) },
    });
  });
});

describe("owner-card flows: the upgrade held notice", () => {
  it("sends one per held brief or session, switches on a tap, and fails a notice", async () => {
    const a = upgradeWorld();
    a.running.push(a.turn("split the router"));
    await a.ask();
    const card = a.w.liveCards().at(-1);
    assert.ok(card);
    assert.equal(await a.w.tap(card, "when_idle"), "accepted");
    await wait();
    await a.up.heldBrief("B9");
    const brief = a.w.liveCards().at(-1);
    assert.ok(brief);
    await a.up.held("coding split the router");
    const session = a.w.liveCards().at(-1);
    assert.ok(session);
    await a.click("u1:held", "bogus");
    await a.click("u9:held", "now");
    assert.equal(await a.w.tap(session, "now"), "accepted");
    await wait();
    assert.equal(await a.w.tap(session, "now"), "rejected");
    // The switch ended both notices (edited to its line, no buttons): the brief's old token is refused.
    assert.equal(await a.w.tap(brief, "cancel"), "rejected");
    await wait();

    const b = upgradeWorld();
    b.running.push(b.turn("split the router"));
    await b.ask();
    const bcard = b.w.liveCards().at(-1);
    assert.ok(bcard);
    assert.equal(await b.w.tap(bcard, "when_idle"), "accepted");
    await wait();
    const errors: string[] = [];
    b.w.adapter.failSends.add("approval");
    await b.up.heldBrief("B1").catch((err: unknown) => errors.push((err as Error).message));
    b.w.adapter.failSends.delete("approval");
    b.w.owner.throwNext = true;
    await b.up.heldBrief("B2").catch((err: unknown) => errors.push((err as Error).message));
    await wait();

    assertSnapshot("upgrade-held", {
      a: { ...a.outputs(), ...(a.w.state(["upgrades"]) as object) },
      b: { errors, ...b.outputs(), ...(b.w.state(["upgrades"]) as object) },
    });
  });
});

// ---- coding: the idle card ----

describe("owner-card flows: coding (the idle card)", () => {
  it("sends, keeps or closes on a tap, answers stale and unknown taps, and fails a card", async () => {
    const w = cardWorld();
    const lines: Array<[string, string | undefined]> = [];
    const killed: string[] = [];
    let n = 0;
    const coding = PersonaConfig.parse({}).coding;
    const desk = new CodingDesk({
      db: w.db,
      hub: { transaction: (fn: (emit: () => void) => unknown) => fn(() => {}) } as never,
      audit: w.audit,
      repos: { get: () => undefined, invalid: () => undefined },
      trees: {} as never,
      host: {} as never,
      disk: {} as never,
      sessions: { kill: (id: string) => killed.push(id) } as never,
      owner: w.owner,
      dmLine: async (text, replyTo) => {
        lines.push([text, replyTo]);
        return { ok: true, sent: { chatId: "fake:dm", messageId: `line-${lines.length}` } };
      },
      out: w.out,
      ownerId: () => OWNER,
      config: () => ({ maxCodingSessions: 2, coding }),
      now: () => w.clock.now,
      newId: (p) => `${p}${++n}`,
      log: w.log,
    });
    w.hooks.coding = { click: (i) => desk.click(i) };
    const tree = (id: string) => {
      const path = join(w.dir, "trees", id);
      mkdirSync(path, { recursive: true });
      w.db
        .prepare(
          `INSERT INTO briefs (brief_id, hash, goal, repo_id, base, evidence, scope, acceptance_tests, status, created_at)
           VALUES (?, ?, 'fix', 'mono', 'master', '[]', 'x', 't', 'approved', ?)`,
        )
        .run(`b-${id}`, `b-${id}`.padEnd(64, "0"), w.clock.now.toISOString());
      insertEpisode(w.db, { episodeId: `e-${id}`, chatId: "fake:dm", at: w.clock.now });
      insertSession(w.db, {
        sessionId: `s-${id}`,
        chatId: "fake:dm",
        episodeId: `e-${id}`,
        profile: "coding",
        briefId: `b-${id}`,
        repoId: "mono",
        model: "m",
        cwd: path,
        dial: "relaxed",
        at: w.clock.now,
      });
      insertWorktree(w.db, {
        worktreeId: id,
        repoId: "mono",
        briefId: `b-${id}`,
        approvalId: `a-${id}`,
        subject: `fix ${id}`,
        path,
        branch: `fushi/${id}`,
        base: "master",
        state: "creating",
        at: w.clock.now,
      });
      updateWorktree(w.db, id, { state: "active", sessionId: `s-${id}` });
    };
    const sweep = async () => {
      await desk.sweep();
      await desk.idle();
      await wait();
    };
    const click = async (cardId: string, choice: string) => {
      desk.click({ cardId, choice, by: OWNER });
      await desk.idle();
      await wait();
    };

    // Two quiet trees: the first card by the owner's ID, the second into the DM.
    tree("w1");
    tree("w2");
    later(w, coding.idleCardDays * 86_400_000 + 60_000);
    await sweep();
    const [c1, c2] = w.liveCards();
    assert.ok(c1 && c2);
    assert.equal(await w.tap(c1, "keep"), "accepted");
    await desk.idle();
    await wait();
    assert.equal(await w.tap(c1, "keep"), "rejected");
    await click("idle:w1", "keep");
    await click("idle:nope", "keep");
    await click("idle:w2", "bogus");
    assert.equal(await w.tap(c2, "close"), "accepted");
    await desk.idle();
    await wait();

    // A third card whose final edit is refused, a fourth whose final edit throws.
    tree("w3");
    tree("w4");
    later(w, coding.idleCardDays * 86_400_000 + 60_000);
    updateWorktree(w.db, "w1", { keepUntil: new Date(w.clock.now.getTime() + 86_400_000).toISOString() });
    updateWorktree(w.db, "w2", { state: "removed" });
    await sweep();
    const c3 = w.liveCards().find((c) => c.message.token.refId === "idle:w3");
    const c4 = w.liveCards().find((c) => c.message.token.refId === "idle:w4");
    assert.ok(c3 && c4);
    w.adapter.failEdits.add(c3.messageId);
    assert.equal(await w.tap(c3, "keep"), "accepted");
    await desk.idle();
    await wait();
    w.adapter.failEdits.delete(c3.messageId);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(c4, "keep"), "accepted");
    await desk.idle();
    await wait();

    // The platform refuses a card; then the send throws.
    tree("w5");
    later(w, coding.idleCardDays * 86_400_000 + 60_000);
    for (const id of ["w1", "w3", "w4"])
      updateWorktree(w.db, id, { keepUntil: new Date(w.clock.now.getTime() + 86_400_000).toISOString() });
    w.adapter.failSends.add("approval");
    await sweep();
    w.adapter.failSends.delete("approval");
    tree("w6");
    later(w, coding.idleCardDays * 86_400_000 + 60_000);
    for (const id of ["w1", "w3", "w4", "w5"])
      updateWorktree(w.db, id, { keepUntil: new Date(w.clock.now.getTime() + 86_400_000).toISOString() });
    w.owner.throwNext = true;
    await sweep();

    assertSnapshot("coding", { lines, killed, ...(w.state(["worktrees", "sessions"]) as object) });
  });
});

// ---- repo clones: the delete card ----

describe("owner-card flows: repos (a removed repo's clone)", () => {
  it("sends, keeps or deletes on a tap, answers stale and unknown taps, and fails a card", async () => {
    const w = cardWorld();
    const reposDir = join(w.dir, "repos");
    const worktreesDir = join(w.dir, "worktrees");
    const book = new CloneBook(w.db);
    const gitCalls: string[][] = [];
    const git: GitExec = async (args) => {
      gitCalls.push([...args]);
      return { code: 0, stdout: "", stderr: "" } as unknown as Awaited<ReturnType<GitExec>>;
    };
    const coding = PersonaConfig.parse({}).coding;
    const clones = new Clones({
      db: w.db,
      book,
      audit: w.audit,
      git,
      paths: { reposDir, worktreesDir },
      repos: () => [],
      everyMinutes: () => 60,
      disk: new DiskGuard({ free: () => 100 * GIB, limits: () => coding }),
      owner: w.owner,
      out: w.out,
      ownerId: () => OWNER,
      now: () => w.clock.now,
      sleep: async () => {},
      log: w.log,
    });
    w.hooks.repos = { click: (i) => clones.click(i) };
    /** A ready clone no longer in repos.yaml: the next tick orphans it and sends its card. */
    const orphan = async (id: string) => {
      const path = join(reposDir, id);
      mkdirSync(path, { recursive: true });
      book.insert({ repoId: id, remote: `https://git.example.com/acme/${id}.git`, path, at: w.clock.now });
      book.update(id, { state: "ready", sizeBytes: 2048 });
      await clones.tick();
      await wait();
    };
    const click = async (cardId: string, choice: string) => {
      clones.click({ cardId, choice, by: OWNER });
      await clones.idle();
      await wait();
    };

    await orphan("mono");
    await orphan("lib");
    const mono = w.liveCards().find((c) => c.message.token.refId === "delete:mono");
    const lib = w.liveCards().find((c) => c.message.token.refId === "delete:lib");
    assert.ok(mono && lib);
    assert.equal(await w.tap(mono, "keep"), "accepted");
    await clones.idle();
    await wait();
    assert.equal(await w.tap(mono, "keep"), "rejected");
    await click("delete:mono", "keep");
    await click("delete:nope", "keep");
    await click("delete:lib", "bogus");
    assert.equal(await w.tap(lib, "delete"), "accepted");
    await clones.idle();
    await wait();

    // A card whose final edit is refused, another whose final edit throws.
    await orphan("app");
    const app = w.liveCards().find((c) => c.message.token.refId === "delete:app");
    assert.ok(app);
    w.adapter.failEdits.add(app.messageId);
    assert.equal(await w.tap(app, "keep"), "accepted");
    await clones.idle();
    await wait();
    w.adapter.failEdits.delete(app.messageId);
    await orphan("web");
    const web = w.liveCards().find((c) => c.message.token.refId === "delete:web");
    assert.ok(web);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(web, "keep"), "accepted");
    await clones.idle();
    await wait();

    // The platform refuses a card; then the send throws.
    w.adapter.failSends.add("approval");
    await orphan("big");
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    await orphan("huge");

    assertSnapshot("repos", { gitCalls, ...(w.state(["repo_clones"]) as object) });
  });
});

// ---- the kill switch's stop card ----

describe("owner-card flows: the stop card", () => {
  it("sends on a stop, starts on a tap, is revoked by another start, and fails a card", async () => {
    const w = cardWorld();
    const hub = new EventHub(w.db, { now: () => w.clock.now });
    const status = () =>
      daemonStatus({
        serverVersion: "0",
        persona: "fushi",
        startedAt: NOW0,
        db: w.db,
        snapshot: () => ({ limited: false, adapters: [] }),
      });
    const ks = new KillSwitch({ db: w.db, hub, status, audit: w.audit, now: () => w.clock.now });
    const aclFile = join(w.dir, "acl.yaml");
    writeFileSync(aclFile, "", { mode: 0o600 });
    const handler = new OwnerCommandHandler({
      db: w.db,
      audit: w.audit,
      acl: () => w.acl,
      aclFile,
      adapters: ["fake"],
      adapter: () => w.adapter,
      owner: w.owner,
      out: w.out,
      killSwitch: ks,
      sessions: { rows: () => [], liveState: () => undefined, stop: () => {}, start: () => 0 },
      picked: async () => "dropped",
      now: () => w.clock.now,
      log: w.log,
    });
    w.hooks.commands = {
      stopAll: (i) => handler.stopAll(i),
      startAll: (i) => handler.startAll(i),
    };
    const idle = async () => {
      await wait();
      await handler.idle();
      await wait();
    };
    const step = () => later(w, 60_000);

    // Stopped by the owner: the card by the owner's ID, then its chat's token.
    ks.stop(OWNER);
    await idle();
    const first = w.liveCards().at(-1);
    assert.ok(first);
    // A choice the card doesn't offer, then its Start.
    assert.equal(await w.tap(first, "stop"), "rejected");
    step();
    assert.equal(await w.tap(first, "start"), "accepted");
    await idle();
    assert.equal(await w.tap(first, "start"), "rejected");
    // A stale Start reaching the commands (FUSHI runs): nothing.
    handler.startAll({ by: OWNER, via: "controls_card" });
    await idle();

    // Stopped again (into the DM); started from elsewhere: the card's Start is revoked.
    step();
    ks.stop("console");
    await idle();
    const second = w.liveCards().at(-1);
    assert.ok(second);
    step();
    ks.start("console");
    await idle();
    assert.equal(await w.tap(second, "start"), "rejected");

    // A stop whose card's "Started" edit is refused; another whose edit throws.
    step();
    ks.stop(OWNER);
    await idle();
    const third = w.liveCards().at(-1);
    assert.ok(third);
    w.adapter.failEdits.add(third.messageId);
    step();
    assert.equal(await w.tap(third, "start"), "accepted");
    await idle();
    w.adapter.failEdits.delete(third.messageId);
    step();
    ks.stop(OWNER);
    await idle();
    const fourth = w.liveCards().at(-1);
    assert.ok(fourth);
    w.out.throwNextEdit = true;
    step();
    assert.equal(await w.tap(fourth, "start"), "accepted");
    await idle();

    // The platform refuses the card; then the send throws.
    step();
    w.adapter.failSends.add("controls");
    ks.stop(OWNER);
    await idle();
    w.adapter.failSends.delete("controls");
    step();
    ks.start(OWNER);
    await idle();
    step();
    w.owner.throwNext = true;
    ks.stop(OWNER);
    await idle();
    step();
    ks.start(OWNER);
    await idle();
    handler.close();

    assertSnapshot("stop", w.state(["daemon_state", "command_messages"]));
  });
});
