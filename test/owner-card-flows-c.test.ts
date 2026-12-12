// The owner-card flows, pinned (test/support/owner-cards.ts), continued: the sticker card, an approval's DM
// card, a topic card and a skills update card. Each is sent (by the owner's ID first, then into the recorded
// DM), tapped through the intake, tapped again (the token is single use), tapped stale or with an unknown
// card or choice straight at the feature, re-checked against the state now where the feature does, its final
// edit refused and thrown, and its send refused and thrown. The snapshots were made on `main` before the
// owner-card helper (src/core/adapter/owner-card.ts) replaced the hand-written plumbing; they must not change.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fakeId as f } from "../src/adapters/fake/index.ts";
import { ApprovalDesk, Approvals } from "../src/core/approvals/index.ts";
import { PersonaConfig } from "../src/core/config/schema.ts";
import { realSourceGit } from "../src/core/packs/git.ts";
import { LockSource } from "../src/core/packs/lock.ts";
import { SkillSources } from "../src/core/packs/updates.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import { insertEpisode, recordStickerSighting } from "../src/core/registry/index.ts";
import { StickerLibrary, type StickerLibraryOptions } from "../src/core/stickers/library.ts";
import { TopicLinker } from "../src/core/topics/linker.ts";
import { declaredTopicPolicy } from "../src/core/topics/policy.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { skill, TempRepo } from "./support/gitrepo.ts";
import { assertSnapshot, cardWorld, DM, HOME, OWNER } from "./support/owner-cards.ts";

describe("owner-card flows: sticker cards", () => {
  it("sends, saves, ignores stale, unknown and unknown-sticker taps, and fails a card", async () => {
    const w = cardWorld();
    w.adapter.addGroup("team", { name: "IM team", members: { owner: HOME, bob: HOME } });
    w.adapter.directory.set("bob", { name: "Bob Li" });
    let n = 0;
    const lib = new StickerLibrary({
      db: w.db,
      audit: w.audit,
      adapter: () => w.adapter,
      frames: { image: async () => ({ ok: false as const, reason: "unused" }) },
      model: {
        describe: async () => ({ ok: false, reason: "unused" }),
      } as unknown as StickerLibraryOptions["model"],
      owner: w.owner,
      out: w.out,
      ownerId: () => OWNER,
      ownerTenant: () => f(HOME),
      chatName: async (c) => (c === f("team") ? "IM team" : undefined),
      groups: async () => [],
      now: () => w.clock.now,
      newId: () => `stk_card_${++n}`,
      log: w.log,
    });
    w.hooks.stickers = { sighted: () => {}, click: (i) => void lib.click(i) };
    let m = 0;
    /** A sticker bob sent in the team group, described as showing a real person. */
    const sticker = (key: string, person = true) => {
      const ref = f(key);
      recordStickerSighting(w.db, {
        stickerId: ref,
        chatId: f("team"),
        messageId: f(`m${++m}`),
        sender: f("bob"),
        at: w.clock.now,
      });
      w.db
        .prepare("UPDATE stickers SET description = ?, caption = ?, shows_person = ? WHERE sticker_id = ?")
        .run(`a person waves (${key})`, `Bob says hi ${key}`, person ? 1 : 0, ref);
      return ref;
    };
    const opened: unknown[] = [];
    const open = async (ref: string, reason: "real_person" | "owner_asked") => {
      try {
        opened.push([ref, reason, await lib.openCard(ref, reason)]);
      } catch (err) {
        opened.push([ref, reason, `threw: ${(err as Error).message}`]);
      }
      await settle();
    };

    // The sticker itself isn't shown (its send fails), so the DM isn't known: the card goes by the owner's
    // ID, then is edited with its chat's token.
    const a = sticker("stk_a");
    w.adapter.failSends.add("sticker");
    await open(a, "real_person");
    w.adapter.failSends.delete("sticker");
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await w.tap(first, "not_person"), "accepted");
    assert.equal(await w.tap(first, "not_person"), "rejected");
    await lib.click({ cardId: "stk_card_1", choice: "skip", by: OWNER });
    await lib.click({ cardId: "stk_card_nope", choice: "skip", by: OWNER });
    // One real-person card per sticker, ever.
    await open(a, "real_person");

    // Into the recorded DM, after the sticker; a choice it doesn't act on; Save with its final edit refused.
    const b = sticker("stk_b");
    await open(b, "owner_asked");
    await lib.click({ cardId: "stk_card_2", choice: "bogus", by: OWNER });
    const second = w.liveCards().at(-1);
    assert.ok(second);
    w.adapter.failEdits.add(second.messageId);
    assert.equal(await w.tap(second, "save"), "accepted");
    w.adapter.failEdits.delete(second.messageId);

    // The sticker is gone from the library: "unknown sticker" comes before the choice is looked at.
    const c = sticker("stk_c", false);
    await open(c, "owner_asked");
    w.db.exec("PRAGMA foreign_keys = OFF");
    w.db.prepare("DELETE FROM sticker_sightings WHERE sticker_id = ?").run(c);
    w.db.prepare("DELETE FROM stickers WHERE sticker_id = ?").run(c);
    w.db.exec("PRAGMA foreign_keys = ON");
    await lib.click({ cardId: "stk_card_3", choice: "bogus", by: OWNER });
    await lib.click({ cardId: "stk_card_3", choice: "skip", by: OWNER });

    // A final edit that throws.
    const d = sticker("stk_d", false);
    await open(d, "owner_asked");
    const fourth = w.liveCards().at(-1);
    assert.ok(fourth);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(fourth, "skip"), "accepted");

    // The platform refuses the card; then the send throws.
    const e = sticker("stk_e", false);
    w.adapter.failSends.add("sticker_card");
    await open(e, "owner_asked");
    w.adapter.failSends.delete("sticker_card");
    const g = sticker("stk_g", false);
    w.owner.throwNext = true;
    await open(g, "owner_asked");

    assertSnapshot("sticker", { opened, ...(w.state(["stickers", "sticker_cards"]) as object) });
  });
});

describe("owner-card flows: approval cards in the owner's DM", () => {
  it("sends, decides, rejects replays and stale cards, ignores unknown choices, and owes a failed card", async () => {
    const w = cardWorld();
    const now = () => w.clock.now;
    const timers = new ManualClock();
    const hub = new EventHub(w.db, { now });
    let n = 0;
    const approvals = new Approvals({
      db: w.db,
      hub,
      audit: w.audit,
      now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      newId: () => `a${++n}`,
    });
    insertEpisode(w.db, { episodeId: "e-s1", chatId: DM, at: now() });
    w.db
      .prepare(
        `INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at, label)
         VALUES ('s1', ?, 'e-s1', 'owner', ?, ?, 'tidy up')`,
      )
      .run(DM, now().toISOString(), now().toISOString());
    let notified = 0;
    const notes: Array<[string, string]> = [];
    let b = 0;
    const desk = new ApprovalDesk({
      db: w.db,
      approvals,
      audit: w.audit,
      owner: w.owner,
      out: w.out,
      ownerId: () => OWNER,
      connected: () => true,
      notify: () => {
        notified++;
      },
      addNote: (s, note) => notes.push([s, note]),
      repos: () => [],
      now,
      newId: () => `b${++b}`,
      log: w.log,
    });
    w.hooks.approvals = { decide: (i) => desk.click(i) };
    const outcomes: unknown[] = [];
    const flush = async () => {
      await settle();
      await desk.idle();
      await settle();
    };
    const request = async (command: string) => {
      const { approval, outcome } = approvals.request({
        kind: "risky_action",
        sessionId: "s1",
        chatId: DM,
        reason: "deletes files",
        action: { kind: "tool_call", tool: "Bash", input: { command } },
        outsideContent: false,
      });
      void outcome.then((o) => outcomes.push({ approvalId: approval.approvalId, status: o.status }));
      await flush();
      return approval;
    };

    const a1 = await request("rm -rf ~/a");
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await w.tap(first, "approve"), "accepted");
    await flush();
    assert.equal(await w.tap(first, "approve"), "rejected");
    // Stale and unknown taps straight at the desk; a choice it doesn't act on.
    desk.click({ approvalId: a1.approvalId, actionHash: a1.actionHash, choice: "deny", by: OWNER });
    desk.click({ approvalId: "a_nope", actionHash: a1.actionHash, choice: "approve", by: OWNER });
    const a2 = await request("rm -rf ~/b");
    desk.click({ approvalId: a2.approvalId, actionHash: a2.actionHash, choice: "bogus", by: OWNER });
    // Decided at the console meanwhile: the card's tap is refused at the intake (no longer pending).
    const second = w.liveCards().at(-1);
    assert.ok(second);
    approvals.decide(a2.approvalId, a2.actionHash, "deny", "console", "console");
    await flush();
    assert.equal(await w.tap(second, "approve"), "rejected");

    // A final edit refused, then one that throws.
    await request("rm -rf ~/c");
    const third = w.liveCards().at(-1);
    assert.ok(third);
    w.adapter.failEdits.add(third.messageId);
    assert.equal(await w.tap(third, "deny"), "accepted");
    await flush();
    w.adapter.failEdits.delete(third.messageId);
    await request("rm -rf ~/d");
    const fourth = w.liveCards().at(-1);
    assert.ok(fourth);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(fourth, "deny"), "accepted");
    await flush();

    // The platform refuses the card; then the send throws.
    w.adapter.failSends.add("approval");
    await request("rm -rf ~/e");
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    await request("rm -rf ~/f");
    await flush();
    desk.close();

    assertSnapshot("approval", {
      outcomes,
      notified,
      notes,
      ...(w.state(["approvals"]) as object),
    });
  });
});

describe("owner-card flows: topic cards", () => {
  it("sends, decides, ignores stale and unknown taps, re-checks the topic, and fails a card", async () => {
    const w = cardWorld();
    let n = 0;
    const cfg = PersonaConfig.parse({});
    const notes: Array<[string, string]> = [];
    const linker = new TopicLinker({
      db: w.db,
      audit: w.audit,
      acl: () => w.acl,
      config: () => cfg.topics,
      episodeIdleDays: () => cfg.routing.episodeIdleDays,
      policy: declaredTopicPolicy({}),
      owner: w.owner,
      out: w.out,
      sessions: { addNote: (s, note) => notes.push([s, note]) },
      chatName: () => undefined,
      now: () => w.clock.now,
      newId: () => `card${++n}`,
      log: w.log,
    });
    w.hooks.topics = { click: (i) => linker.click(i) };
    const line = async (text: string) => {
      linker.ownerLine({ chatId: DM, text });
      await settle();
      await linker.idle();
      await settle();
    };
    const tap = async (card: Parameters<typeof w.tap>[0], choice: string) => {
      const r = await w.tap(card, choice);
      await linker.idle();
      await settle();
      return r;
    };
    const click = async (cardId: string, choice: string) => {
      linker.click({ cardId, choice, by: OWNER });
      await linker.idle();
      await settle();
    };
    for (const e of ["E1", "E2", "E3", "E4", "E5"])
      insertEpisode(w.db, { episodeId: e, chatId: DM, at: w.clock.now });
    const create = (episodeId: string, words: string) =>
      linker.ownerCreate({ chatId: DM, chatKind: "dm", episodeId, words })?.topicId as string;

    // The owner's lines fail to send (the DM stays unknown): the first card goes by the owner's ID.
    w.adapter.failSends.add("text");
    const t1 = create("E1", "release prep");
    await line(`archive ${t1}`);
    await line(`delete ${t1}`);
    w.adapter.failSends.delete("text");
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await tap(first, "cancel"), "accepted");
    assert.equal(await tap(first, "cancel"), "rejected");
    await click("card1", "delete");
    await click("card_nope", "delete");

    // Into the recorded DM: a choice the card doesn't offer is ignored; the card still waits.
    const t2 = create("E2", "billing cleanup");
    await line(`archive ${t2}`);
    await line(`delete ${t2}`);
    await click("card2", "bogus");

    // Re-checked at the tap: the topic was reopened since the card, so Delete deletes nothing.
    const t3 = create("E3", "old migration");
    await line(`archive ${t3}`);
    await line(`delete ${t3}`);
    await line(`reopen ${t3}`);
    const third = w.liveCards().at(-1);
    assert.ok(third);
    assert.equal(await tap(third, "delete"), "accepted");

    // Past its expiry, straight at the linker (the token would have expired with it): edited Expired.
    const t4 = create("E4", "late card");
    await line(`archive ${t4}`);
    await line(`delete ${t4}`);
    w.clock.now = new Date(w.clock.now.getTime() + 8 * 24 * 3600_000);
    await click("card4", "delete");

    // A final edit refused (logged); then, on the same archived topic, the platform refuses the card, then
    // the send throws. (A final edit that throws isn't driven: the linker calls its edit with `void` and no
    // catch, so the throw would be an unhandled rejection.)
    const t5 = create("E5", "failing cards");
    await line(`archive ${t5}`);
    await line(`delete ${t5}`);
    const fifth = w.liveCards().at(-1);
    assert.ok(fifth);
    w.adapter.failEdits.add(fifth.messageId);
    assert.equal(await tap(fifth, "cancel"), "accepted");
    w.adapter.failEdits.delete(fifth.messageId);
    w.adapter.failSends.add("approval");
    await line(`delete ${t5}`);
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    await line(`delete ${t5}`);

    assertSnapshot("topic", { notes, ...(w.state(["topics", "topic_cards"]) as object) });
  });
});

describe("owner-card flows: skills update cards", () => {
  it("offers, declines, pins, ignores stale and unknown taps, supersedes, and fails a card", async () => {
    const w = cardWorld();
    const sourcesDir = join(w.dir, "sources");
    mkdirSync(sourcesDir, { recursive: true });
    const lockFile = join(w.dir, "lock.yaml");
    const repo = await TempRepo.create();
    const commits: string[] = [];
    const commit = async (files: Record<string, string>) => {
      const c = await repo.commit(files);
      commits.push(c);
      return c;
    };
    const c1 = await commit({ "skills/alpha/SKILL.md": skill("alpha") });
    writeFileSync(lockFile, `sources:\n  team: {commit: ${c1}}\nskills:\n  owner: [team:alpha]\n`);
    let n = 0;
    let changed = 0;
    const sources = new SkillSources({
      db: w.db,
      audit: w.audit,
      git: realSourceGit({ secrets: () => new Map() }),
      sourcesDir,
      lockFile,
      lock: new LockSource({ file: lockFile }),
      config: () =>
        PersonaConfig.parse({ skills: { sources: { team: { git: repo.dir, ref: "main" } } } }).skills,
      scripts: () => [],
      validate: () => [],
      owner: w.owner,
      out: w.out,
      ownerId: () => OWNER,
      changed: () => changed++,
      now: () => w.clock.now,
      newId: () => `so_${++n}`,
      log: w.log,
    });
    w.hooks.skills = { click: (i) => void sources.click(i) };
    const lines: string[] = [];
    const check = async (v: string) => {
      await commit({ "skills/alpha/SKILL.md": skill("alpha", v) });
      lines.push(await sources.check("team"));
      await settle();
    };
    const click = async (offerId: string, choice: string) => {
      await sources.click({ offerId, choice, by: OWNER });
      await settle();
    };
    assert.deepEqual(await sources.ensurePinned(), []);

    await check("v2");
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await w.tap(first, "not_now"), "accepted");
    assert.equal(await w.tap(first, "not_now"), "rejected");
    await click("so_1", "pin");
    await click("so_nope", "pin");

    // Into the recorded DM: a choice it doesn't act on, then Pin with its final edit refused (no log).
    await check("v3");
    await click("so_2", "bogus");
    const second = w.liveCards().at(-1);
    assert.ok(second);
    w.adapter.failEdits.add(second.messageId);
    assert.equal(await w.tap(second, "pin"), "accepted");
    await settle();
    w.adapter.failEdits.delete(second.messageId);

    // A final edit that throws.
    await check("v4");
    const third = w.liveCards().at(-1);
    assert.ok(third);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(third, "not_now"), "accepted");

    // A newer head supersedes the waiting card; the old card's tap then does nothing.
    await check("v5");
    const fourth = w.liveCards().at(-1);
    assert.ok(fourth);
    await check("v6");
    assert.equal(await w.tap(fourth, "pin"), "accepted");

    // The platform refuses the card; then the send throws (the check fails after the fetch).
    w.adapter.failSends.add("approval");
    await check("v7");
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    await check("v8");

    // Commits differ by run (their dates): numbered, and the source repo's own folder named.
    let text = JSON.stringify({ lines, changed, ...(w.state(["skill_offers"]) as object) });
    commits.forEach((c, i) => {
      text = text
        .split(c)
        .join(`<c${i + 1}>`)
        .split(c.slice(0, 12))
        .join(`<c${i + 1}>`);
    });
    text = text.split(repo.dir).join("<repo>");
    assertSnapshot("skills", JSON.parse(text));
  });
});
