// The owner-card flows, pinned (test/support/owner-cards.ts), continued: the research card, the weekly
// report's offer and time-saved cards, the eval suite's save card and the knowledge change notice. Each is
// sent (by the owner's ID first where the feature can send before the DM is known, then into the recorded
// DM), tapped validly through the intake, tapped again (the token is single use) and tapped stale straight
// at the feature, tapped with an unknown card or a choice the feature doesn't act on, re-checked against the
// state now where the feature does, its final edit refused and thrown, and its send refused and thrown.
// The snapshots were made on `main` before the owner-card helper replaced the hand-written plumbing.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { auditNotices } from "../src/core/audit/once.ts";
import { resolveRepo } from "../src/core/config/load.ts";
import { RepoEntry, type ResolvedRepo } from "../src/core/config/schema.ts";
import { EvalCards } from "../src/core/evals/cards.ts";
import { EvalStore } from "../src/core/evals/store.ts";
import { KnowledgeAccess, KnowledgeMarks, KnowledgeRefs } from "../src/core/knowledge/index.ts";
import { UsageReports } from "../src/core/metrics/weekly.ts";
import { loadPacks, realSourceGit } from "../src/core/packs/index.ts";
import { insertEvalCard, recordChatMessage } from "../src/core/registry/index.ts";
import { ResearchCards } from "../src/core/research/card.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { settle } from "./support/clock.ts";
import { git, TempRepo } from "./support/gitrepo.ts";
import { assertSnapshot, type CardWorld, cardWorld, DM, OWNER } from "./support/owner-cards.ts";
import { BUNDLED, IDENTIFIERS, tempPacks, writePack } from "./support/packs.ts";

/** `value` with each `[from, to]` replaced in its JSON text, in order. */
function masked(value: unknown, subs: ReadonlyArray<readonly [string, string]>): unknown {
  let text = JSON.stringify(value);
  for (const [from, to] of subs) if (from !== "") text = text.split(from).join(to);
  return JSON.parse(text) as unknown;
}

/** Runs `fn`, returning the message of what it threw (a rejected send the feature lets go), or undefined. */
async function thrown(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

describe("owner-card flows: research card", () => {
  it("sends, runs, ignores stale and unknown taps, re-checks expiry and the session, and fails a card", async () => {
    const w = cardWorld();
    const delivered: Array<{ sessionId: string; text: string; dedupId: string }> = [];
    const asked: string[] = [];
    const closed = new Set<string>();
    let n = 0;
    const cards = new ResearchCards({
      db: w.db,
      audit: w.audit,
      owner: w.owner,
      out: w.out,
      ownerId: () => OWNER,
      secrets: () => [],
      ask: async (a) => {
        asked.push(`${a.sessionId}: ${a.question}`);
        return {
          ok: true,
          text: `Answer to ${a.question}`,
          sources: ["https://docs.example/a"],
          summaryChars: 9,
          copied: 0,
        };
      },
      open: (s) => !closed.has(s),
      deliver: (sessionId, text, dedupId) => {
        delivered.push({ sessionId, text, dedupId });
        return "delivered";
      },
      now: () => w.clock.now,
      newId: () => `rc_${++n}`,
      log: w.log,
    });
    w.hooks.research = { click: (i) => void cards.click(i) };
    const results: unknown[] = [];
    const ask = async (sessionId: string, questions: string[]) => {
      results.push(cards.ask({ sessionId, chatId: DM, questions }));
      await cards.idle();
      await settle();
    };

    // By the owner's ID (the DM isn't known yet), then edited with its chat's token; Run all.
    await ask("s1", ["What changed in widget 4.2?"]);
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await w.tap(first, "run"), "accepted");
    await cards.idle();
    // The same tap again (the token was used); a stale tap and an unknown card at the feature.
    assert.equal(await w.tap(first, "run"), "rejected");
    await cards.click({ cardId: "rc_1", choice: "run", by: OWNER });
    await cards.click({ cardId: "rc_nope", choice: "run", by: OWNER });

    // Into the recorded DM; a choice the feature doesn't act on, then No.
    await ask("s2", ["Is widget 5 out?", "When?"]);
    await cards.click({ cardId: "rc_2", choice: "bogus", by: OWNER });
    const second = w.liveCards().at(-1);
    assert.ok(second);
    assert.equal(await w.tap(second, "deny"), "accepted");
    await cards.idle();

    // Re-checks against the state now: the card expired (the feature's own check), the session closed,
    // a newer card from the same session replaces the waiting one.
    await ask("s3", ["Old question?"]);
    w.clock.now = new Date(w.clock.now.getTime() + 31 * 60_000);
    await cards.click({ cardId: "rc_3", choice: "run", by: OWNER });
    await cards.idle();
    await ask("s4", ["Closed question?"]);
    closed.add("s4");
    const fourth = w.liveCards().at(-1);
    assert.ok(fourth);
    assert.equal(await w.tap(fourth, "run"), "accepted");
    await cards.idle();
    await ask("s5", ["First?"]);
    await ask("s5", ["Second?"]);

    // The final edit refused (logged), then thrown (logged).
    const fifth = w.liveCards().at(-1);
    assert.ok(fifth);
    w.adapter.failEdits.add(fifth.messageId);
    assert.equal(await w.tap(fifth, "deny"), "accepted");
    await cards.idle();
    w.adapter.failEdits.delete(fifth.messageId);
    await ask("s6", ["Another?"]);
    const sixth = w.liveCards().at(-1);
    assert.ok(sixth);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(sixth, "deny"), "accepted");
    await cards.idle();

    // The platform refuses the send; then the send throws.
    w.adapter.failSends.add("approval");
    await ask("s7", ["Refused?"]);
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    await ask("s8", ["Thrown?"]);
    await settle();

    assertSnapshot("research", { results, asked, delivered, ...(w.state() as object) });
  });
});

/** The weekly report's cards, wired as fushid wires them, with a fake job store. */
function reportsOf(w: CardWorld) {
  const jobs: unknown[] = [];
  const job = { exists: false, line: "✓ Created: Weekly usage report, Mondays at 09:00." };
  let n = 0;
  const reports = new UsageReports({
    db: w.db,
    audit: w.audit,
    acl: () => w.acl,
    owner: w.owner,
    out: w.out,
    createJob: (j) => {
      jobs.push(j);
      return job.line;
    },
    hasJob: () => job.exists,
    timeZone: () => "Asia/Singapore",
    now: () => w.clock.now,
    newId: () => `mc_${++n}`,
    log: w.log,
  });
  w.hooks.metrics = { click: (i) => void reports.click(i) };
  return { reports, jobs, job };
}

describe("owner-card flows: weekly report offer", () => {
  it("offers once the DM is known, creates, ignores stale and unknown taps, and fails a card", async () => {
    const w = cardWorld();
    const { reports, jobs } = reportsOf(w);
    const errors: Array<string | undefined> = [];
    // Not before the owner's DM is known: the offer needs it (no card by the owner's ID).
    await reports.offer();
    await w.owner.send({ form: "text", text: "FUSHI is here." });
    // The platform refuses the send, then the send throws (the offer goes at the next connection).
    w.adapter.failSends.add("approval");
    await reports.offer();
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    errors.push(await thrown(() => reports.offer()));
    await reports.offer();
    const card = w.liveCards().at(-1);
    assert.ok(card);
    const cardId = card.message.token.refId;
    // A choice the offer doesn't act on, and an unknown card: nothing.
    await reports.click({ cardId, choice: "bogus", by: OWNER });
    await reports.click({ cardId: "mc_nope", choice: "create", by: OWNER });
    assert.equal(await w.tap(card, "create"), "accepted");
    assert.equal(await w.tap(card, "create"), "rejected");
    await reports.click({ cardId, choice: "not_now", by: OWNER });
    await settle();

    // A second world: Not now, its final edit refused (no log: the offer's edit isn't checked).
    const w2 = cardWorld();
    const r2 = reportsOf(w2);
    await w2.owner.send({ form: "text", text: "FUSHI is here." });
    await r2.reports.offer();
    const c2 = w2.liveCards().at(-1);
    assert.ok(c2);
    w2.adapter.failEdits.add(c2.messageId);
    assert.equal(await w2.tap(c2, "not_now"), "accepted");
    await settle();

    // A third: Create fails (the job couldn't be made: the card is edited, still pending), its edit throws.
    const w3 = cardWorld();
    const r3 = reportsOf(w3);
    r3.job.line = "Not created: the schedule store is closed.";
    await w3.owner.send({ form: "text", text: "FUSHI is here." });
    await r3.reports.offer();
    const c3 = w3.liveCards().at(-1);
    assert.ok(c3);
    w3.out.throwNextEdit = true;
    assert.equal(await w3.tap(c3, "create"), "accepted");
    await settle();
    // A fourth: the job exists already when Create is tapped.
    const w4 = cardWorld();
    const r4 = reportsOf(w4);
    await w4.owner.send({ form: "text", text: "FUSHI is here." });
    await r4.reports.offer();
    r4.job.exists = true;
    const c4 = w4.liveCards().at(-1);
    assert.ok(c4);
    assert.equal(await w4.tap(c4, "create"), "accepted");
    await settle();

    assertSnapshot("metrics-offer", {
      jobs,
      errors,
      main: w.state(["metrics_cards"]),
      notNow: w2.state(["metrics_cards"]),
      createFails: { jobs: r3.jobs, ...(w3.state(["metrics_cards"]) as object) },
      jobExists: { jobs: r4.jobs, ...(w4.state(["metrics_cards"]) as object) },
    });
  });
});

describe("owner-card flows: weekly report time-saved question", () => {
  it("asks after each report, takes the answer, ignores stale and unknown taps, and fails a card", async () => {
    const w = cardWorld();
    const { reports } = reportsOf(w);
    const runs: unknown[] = [];
    const week = (k: number) => new Date(Date.parse("2026-11-02T01:00:00.000Z") + k * 7 * 24 * 3600_000);
    // The report goes by the owner's ID and records the DM; the question follows in the DM.
    runs.push(await reports.run(week(0)));
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await w.tap(first, "under_half_hour"), "accepted");
    assert.equal(await w.tap(first, "under_half_hour"), "rejected");
    await reports.click({ cardId: first.message.token.refId, choice: "none", by: OWNER });
    await reports.click({ cardId: "mc_nope", choice: "none", by: OWNER });

    // A choice it doesn't take; then the final edit refused (not logged).
    runs.push(await reports.run(week(1)));
    const second = w.liveCards().at(-1);
    assert.ok(second);
    await reports.click({ cardId: second.message.token.refId, choice: "bogus", by: OWNER });
    w.adapter.failEdits.add(second.messageId);
    assert.equal(await w.tap(second, "none"), "accepted");
    w.adapter.failEdits.delete(second.messageId);
    // The final edit throws (logged).
    runs.push(await reports.run(week(2)));
    const third = w.liveCards().at(-1);
    assert.ok(third);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(third, "over_two_hours"), "accepted");

    // The platform refuses the question's send; then it throws (the run fails with it).
    w.adapter.failSends.add("approval");
    runs.push(await reports.run(week(3)));
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    runs.push(await thrown(() => reports.run(week(4))));
    await settle();

    assertSnapshot("metrics-saved", { runs, ...(w.state(["metrics_cards"]) as object) });
  });
});

describe("owner-card flows: eval save card", () => {
  it("sends due cards, saves, ignores stale and unknown taps, expires, and fails a card", async () => {
    const w = cardWorld();
    const store = new EvalStore(join(w.dir, "evals"));
    let n = 0;
    const cards = new EvalCards({
      db: w.db,
      audit: w.audit,
      acl: () => w.acl,
      owner: w.owner,
      out: w.out,
      store,
      enabled: () => true,
      quietMs: () => 30 * 60_000,
      adapters: ["fake"],
      now: () => w.clock.now,
      newId: () => `ec_${++n}`,
      log: w.log,
    });
    w.hooks.evals = { click: (i) => void cards.click(i) };
    const errors: Array<string | undefined> = [];
    /** One episode in the owner's DM with one question, and its card due now. */
    const due = (k: number) => {
      const at = w.clock.now.toISOString();
      w.db
        .prepare(
          "INSERT INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES (?, ?, ?, ?)",
        )
        .run(`e${k}`, DM, at, at);
      recordChatMessage(w.db, {
        chatId: DM,
        messageId: `fake:m${k}`,
        episodeId: `e${k}`,
        sender: OWNER,
        fromFushi: false,
        sentAt: w.clock.now,
        text: `Why is checkout ${k} slow?`,
      });
      insertEvalCard(w.db, {
        cardId: `card_${k}`,
        episodeId: `e${k}`,
        chatId: DM,
        via: "incident",
        dueAt: w.clock.now,
        at: w.clock.now,
      });
    };

    // By the owner's ID, then edited; a choice it doesn't take; Save.
    due(1);
    await cards.tick();
    const first = w.liveCards().at(-1);
    assert.ok(first);
    await cards.click({ cardId: "card_1", choice: "bogus", by: OWNER });
    assert.equal(await w.tap(first, "save"), "accepted");
    await cards.idle();
    assert.equal(await w.tap(first, "save"), "rejected");
    await cards.click({ cardId: "card_1", choice: "not_now", by: OWNER });
    await cards.click({ cardId: "card_nope", choice: "save", by: OWNER });

    // Into the DM: Not this one, its final edit refused (not logged); another whose edit throws.
    due(2);
    await cards.tick();
    const second = w.liveCards().at(-1);
    assert.ok(second);
    w.adapter.failEdits.add(second.messageId);
    assert.equal(await w.tap(second, "not_now"), "accepted");
    await cards.idle();
    w.adapter.failEdits.delete(second.messageId);
    due(3);
    await cards.tick();
    const third = w.liveCards().at(-1);
    assert.ok(third);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(third, "not_now"), "accepted");
    await cards.idle();

    // The platform refuses the send (the card stays due), then the send throws, then it goes.
    due(4);
    w.adapter.failSends.add("approval");
    await cards.tick();
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    errors.push(await thrown(() => cards.tick()));
    await cards.tick();
    // A week later it expires (the tick's own check), edited to say so.
    w.clock.now = new Date(w.clock.now.getTime() + 8 * 24 * 3600_000);
    await cards.tick();
    await settle();

    assertSnapshot("evals", { errors, ...(w.state(["eval_cards"]) as object) });
  });
});

describe("owner-card flows: knowledge change notice", () => {
  it("notices a change, keeps, answers stale taps, supersedes, and fails a notice", async () => {
    const w = cardWorld();
    const shop = await TempRepo.create("fushi-ocf-kr-");
    const commits: string[] = [];
    const push = async (files: Record<string, string>) => {
      const c = await shop.commit(files);
      commits.push(c);
      await git(["update-ref", "refs/remotes/origin/main", c], shop.dir);
    };
    await push({
      "docs/regions.md": "# Regions\n\nEast.\n",
      "data/map.yaml": "geo:\n  east:\n    - dc-east-1b\n",
    });
    const repo: ResolvedRepo = resolveRepo(
      RepoEntry.parse({
        id: "shop",
        gitDir: shop.gitDir,
        defaultBranch: "main",
        worktreeDir: join(shop.dir, ".worktrees"),
        allow: "read",
      }),
      { persona: "fushi", personaDir: join(shop.dir, "..", "persona") },
    );
    const home = tempPacks();
    writePack(home, "acme", {
      "pack.yaml": "name: acme\nversion: 1.0.0\ndescription: Test pack.\n",
      "knowledge/index.md": "# Acme\n- [Regions](regions.md): region names\n",
      "knowledge/regions.md":
        "---\ntitle: Regions\nowner: platform team\nclass: group-safe\nsummary: Region names.\nlink: https://code.example/shop/docs/regions.md\nfrom: { repo: shop, paths: [docs/regions.md, data/map.yaml] }\n---\nLocal note.\n",
    });
    const load = loadPacks({
      names: ["acme"],
      bundledDir: BUNDLED,
      homeDir: home,
      reservedTools: new Set(Object.values(FUSHI_TOOLS).flat()),
      handles: new Set(),
      secrets: [],
      identifiers: IDENTIFIERS,
      now: () => w.clock.now,
    });
    let n = 0;
    const refs = new KnowledgeRefs({
      db: w.db,
      audit: w.audit,
      git: realSourceGit({ secrets: () => new Map(), readOnly: true }),
      repos: () => [repo],
      checks: () => ({ secrets: [], identifiers: IDENTIFIERS }),
      owner: w.owner,
      out: w.out,
      ownerId: () => OWNER,
      now: () => w.clock.now,
      newId: () => `kn_${++n}`,
      commitTtlMs: 0,
      notices: auditNotices(w.db, w.audit),
      log: w.log,
    });
    w.hooks.knowledge = { click: (i) => void refs.click(i) };
    const access = new KnowledgeAccess({
      library: () => load.library,
      marks: new KnowledgeMarks(w.db),
      audit: w.audit,
      acl: () => w.acl,
      refs,
    });
    const read = () => access.read("s1", "owner", DM, { doc: "acme/regions" });
    const change = async (k: number) => {
      await push({ "data/map.yaml": `geo:\n  east:\n    - dc-east-${k}\n` });
      await access.prepare();
      await refs.idle();
      await settle();
    };
    await access.prepare();
    read();

    // By the owner's ID, then edited; a choice it doesn't act on; Keep.
    await change(2);
    const first = w.liveCards().at(-1);
    assert.ok(first);
    const firstId = first.message.token.refId;
    await refs.click({ noticeId: firstId, choice: "bogus", by: OWNER });
    assert.equal(await w.tap(first, "keep"), "accepted");
    // The same tap again (the token was used); a stale tap at the feature edits it "Already answered".
    assert.equal(await w.tap(first, "keep"), "rejected");
    await refs.click({ noticeId: firstId, choice: "keep", by: OWNER });
    await refs.click({ noticeId: "kn_nope", choice: "keep", by: OWNER });
    await settle();

    // Into the DM; a newer change supersedes the waiting notice, whose tap is answered so.
    await change(3);
    const second = w.liveCards().at(-1);
    assert.ok(second);
    await change(4);
    await refs.click({ noticeId: second.message.token.refId, choice: "keep", by: OWNER });
    // Keep, its final edit thrown (logged).
    const third = w.liveCards().at(-1);
    assert.ok(third);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(third, "keep"), "accepted");
    await settle();

    // The platform refuses the send; then the send throws.
    w.adapter.failSends.add("approval");
    await change(5);
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    await change(6);
    // Make owner-only, its final edit refused (not logged); an owner-only doc's change asks nothing.
    await change(7);
    const fourth = w.liveCards().at(-1);
    assert.ok(fourth);
    w.adapter.failEdits.add(fourth.messageId);
    assert.equal(await w.tap(fourth, "owner_only"), "accepted");
    w.adapter.failEdits.delete(fourth.messageId);
    await change(8);
    await settle();

    const subs = commits.flatMap((c, i) => [
      [c, `<commit ${i + 1}>`] as const,
      [c.slice(0, 12), `<commit ${i + 1}>`] as const,
    ]);
    assertSnapshot(
      "knowledge",
      masked(w.state(["knowledge_ref_notices", "knowledge_ref_files", "knowledge_class_overrides"]), [
        ...subs,
        [shop.dir, "<repo>"],
        [home, "<packs>"],
      ]),
    );
  });
});
