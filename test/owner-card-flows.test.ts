// The safety cards' flows, pinned (test/support/owner-cards.ts): the cards that gate a risky action (a
// blocked host, a folder write grant, an approval in the owner's DM). For each, the card sent (by the owner's
// ID first where the feature can send before the DM is known, then into the recorded DM), a valid tap through
// the intake, the same tap again (the token is single use) and the feature's own answer to a stale tap, a tap
// whose request is unknown or whose choice it doesn't act on, a re-check against the state now, a final edit
// the platform refuses or that throws, a send the platform refuses and a send that throws. The snapshots
// were made on `main` before the owner-card helper (src/core/adapter/owner-card.ts) replaced the hand-written
// plumbing; a change to them is a change to a safety card, reviewed as one. The other owner cards' flows are
// checked step by step by their features' own tests (test audit batch 1, 2026-12-15).
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveOwnerCard, sendOwnerCard } from "../src/core/adapter/owner-card.ts";
import { ApprovalDesk, Approvals } from "../src/core/approvals/index.ts";
import { WriteGrants } from "../src/core/grants/index.ts";
import { HostAccess } from "../src/core/network/index.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import { insertEpisode } from "../src/core/registry/index.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { assertSnapshot, type CardWorld, cardWorld, DM, OWNER } from "./support/owner-cards.ts";

describe("owner-card flows: host access", () => {
  it("sends, decides, ignores stale and unknown taps, re-checks the mark, and fails a card", async () => {
    const w = cardWorld();
    const notes: Array<[string, string]> = [];
    const widened: string[] = [];
    const marked = new Set<string>();
    let n = 0;
    const configFile = join(w.dir, "config.yaml");
    const hosts = new HostAccess({
      db: w.db,
      audit: w.audit,
      configFile,
      internalHosts: [],
      hostKinds: { private: [], multiTenant: [], credentialed: ["login.vendor.example"] },
      owner: w.owner,
      out: w.out,
      ownerId: () => OWNER,
      sessions: { addNote: (s, note) => notes.push([s, note]), widened: (s) => widened.push(s) },
      outside: (s) => marked.has(s),
      now: () => w.clock.now,
      newId: () => `host_${++n}`,
      log: w.log,
    });
    w.hooks.hosts = { decide: (i) => void hosts.decide(i) };

    // Sent by the owner's ID (the DM isn't known yet), then edited with its chat's token.
    await hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await w.tap(first, "deny"), "accepted");
    // The same tap again: the token was used.
    assert.equal(await w.tap(first, "deny"), "rejected");
    // A stale tap reaching the feature (decided already), and an unknown request.
    await hosts.decide({ requestId: "host_1", choice: "deny", by: OWNER });
    await hosts.decide({ requestId: "host_nope", choice: "deny", by: OWNER });

    // Into the recorded DM now; a choice the feature doesn't act on, then a re-check: the session was
    // marked since the card was sent.
    await hosts.blocked({ sessionId: "s2", hosts: ["files.vendor.example"], source: "Bash: curl" });
    await hosts.decide({ requestId: "host_2", choice: "bogus", by: OWNER });
    marked.add("s2");
    const second = w.liveCards().at(-1);
    assert.ok(second);
    assert.equal(await w.tap(second, "allow_session"), "accepted");

    // A credentialed host's card (Deny only, its kind in the audit), tapped Allow by a forged choice: the
    // intake refuses the choice the token never offered.
    await hosts.blocked({ sessionId: "s3", hosts: ["login.vendor.example"], source: "Bash: curl" });
    const third = w.liveCards().at(-1);
    assert.ok(third);
    assert.equal(await w.tap(third, "allow_all"), "rejected");
    // Its final edit is refused by the platform (logged; the decision stands).
    w.adapter.failEdits.add(third.messageId);
    assert.equal(await w.tap(third, "deny"), "accepted");
    w.adapter.failEdits.delete(third.messageId);
    // Another card whose final edit throws.
    await hosts.blocked({ sessionId: "s6", hosts: ["c.vendor.example"], source: "Bash: curl" });
    const fourth = w.liveCards().at(-1);
    assert.ok(fourth);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(fourth, "deny"), "accepted");

    // The platform refuses the send; then the send throws.
    w.adapter.failSends.add("approval");
    await hosts.blocked({ sessionId: "s4", hosts: ["a.vendor.example"], source: "Bash: curl" });
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    await hosts.blocked({ sessionId: "s5", hosts: ["b.vendor.example"], source: "Bash: curl" });
    await settle();

    assertSnapshot("host", { notes, widened, ...(w.state(["host_requests"]) as object) });
  });
});

describe("owner-card flows: write grants", () => {
  it("sends, grants, ignores stale and unknown taps, re-checks the mark, and fails a card", async () => {
    const w = cardWorld();
    const home = join(w.dir, "home");
    for (const d of ["notes", "docs", "a", "b"]) mkdirSync(join(home, d), { recursive: true });
    const marked = new Set<string>();
    const scope: Array<string | undefined> = [];
    let n = 0;
    const grants = new WriteGrants({
      db: w.db,
      audit: w.audit,
      owner: w.owner,
      out: w.out,
      ownerId: () => OWNER,
      home,
      fushiHome: join(w.dir, "fushi"),
      scopeChanged: (s) => scope.push(s),
      outside: (s) => marked.has(s),
      now: () => w.clock.now,
      newId: (kind) => `${kind}_${++n}`,
      log: w.log,
    });
    w.hooks.grants = { decide: (i) => void grants.decide(i) };
    const outcomes: unknown[] = [];
    const ask = async (sessionId: string, folder: string) => {
      const r = grants.ask({
        sessionId,
        folder: join(home, folder),
        target: join(home, folder, "x.md"),
        source: "Write",
        outside: false,
      });
      if ("outcome" in r) void r.outcome.then((d) => outcomes.push({ requestId: r.requestId, d }));
      else outcomes.push(r);
      await settle();
      return r;
    };

    await ask("s1", "notes");
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await w.tap(first, "session"), "accepted");
    assert.equal(await w.tap(first, "session"), "rejected");
    await grants.decide({ requestId: "request_1", choice: "always", by: OWNER });
    await grants.decide({ requestId: "request_nope", choice: "deny", by: OWNER });

    await ask("s2", "docs");
    const second = w.liveCards().at(-1);
    assert.ok(second);
    await grants.decide({ requestId: second.message.token.refId, choice: "bogus", by: OWNER });
    marked.add("s2");
    assert.equal(await w.tap(second, "always"), "accepted");

    await ask("s3", "a");
    const third = w.liveCards().at(-1);
    assert.ok(third);
    w.adapter.failEdits.add(third.messageId);
    assert.equal(await w.tap(third, "deny"), "accepted");
    w.adapter.failEdits.delete(third.messageId);
    await ask("s6", "a");
    const fourth = w.liveCards().at(-1);
    assert.ok(fourth);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(fourth, "session"), "accepted");

    w.adapter.failSends.add("approval");
    await ask("s4", "b");
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    await ask("s5", "b");
    await settle();

    assertSnapshot("grant", {
      outcomes,
      scope,
      ...(w.state(["write_grant_requests", "write_grants"]) as object),
    });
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

describe("owner cards: a resolved card's buttons are dead at the intake", () => {
  /** A research card sent through the helper; the feature behind it is a stub with no pending check. */
  async function stubCard(w: CardWorld, refId: string) {
    const r = await sendOwnerCard({
      db: w.db,
      owner: w.owner,
      purpose: "research",
      refId,
      choices: ["run", "deny"],
      now: () => w.clock.now,
      render: (token) => ({
        form: "approval",
        title: `Card ${refId}`,
        summary: "s",
        action: "a",
        reasons: [],
        token,
        buttons: [
          { label: "Run all", choice: "run" },
          { label: "No", choice: "deny" },
        ],
      }),
    });
    assert.ok(r.ok);
    const card = w.liveCards().find((c) => c.message.token.refId === refId);
    assert.ok(card);
    return { card, sent: r.sent };
  }
  const clicks = (w: CardWorld) => {
    const got: string[] = [];
    // Acts on every tap it gets: only the intake can stop a stale one.
    w.hooks.research = { click: (i) => void got.push(`${i.cardId}:${i.choice}`) };
    return got;
  };
  const rejections = (w: CardWorld) =>
    (
      w.db
        .prepare("SELECT reason FROM audit WHERE kind = 'chat.card_click' AND decision = 'rejected'")
        .all() as Array<{ reason: string }>
    ).map((r) => r.reason);

  it("a tap on a superseded card's old buttons is stale at the intake: the feature never sees it", async () => {
    const w = cardWorld();
    const got = clicks(w);
    await w.owner.send({ form: "text", text: "FUSHI is here." });
    const { card, sent } = await stubCard(w, "rc_1");
    // A newer card supersedes it: the old card is edited to its final line, buttons gone.
    const next = await stubCard(w, "rc_2");
    await resolveOwnerCard({
      db: w.db,
      out: w.out,
      purpose: "research",
      refId: "rc_1",
      chatId: sent.chatId,
      messageId: sent.messageId,
      now: w.clock.now,
      render: (token) => ({ ...card.message, token }),
      resolved: "Replaced by a newer card",
      outcome: "cancelled",
      dmWith: OWNER,
      log: w.log,
    });
    // A client still showing the old buttons taps one.
    assert.equal(await w.tap(card, "run"), "rejected");
    assert.deepEqual(got, [], "the feature got no tap");
    assert.deepEqual(rejections(w), ["expired"]);
    // A normal tap on the superseding card still works.
    assert.equal(await w.tap(next.card, "run"), "accepted");
    assert.deepEqual(got, ["rc_2:run"]);
  });

  it("its buttons are dead even when its final edit fails or throws; other cards' taps still go through", async () => {
    const w = cardWorld();
    const got = clicks(w);
    await w.owner.send({ form: "text", text: "FUSHI is here." });
    const refused = await stubCard(w, "rc_1");
    const thrown = await stubCard(w, "rc_2");
    const live = await stubCard(w, "rc_3");
    w.adapter.failEdits.add(refused.sent.messageId);
    await resolveOwnerCard({
      db: w.db,
      out: w.out,
      purpose: "research",
      refId: "rc_1",
      chatId: refused.sent.chatId,
      messageId: refused.sent.messageId,
      now: w.clock.now,
      render: (token) => ({ ...refused.card.message, token }),
      resolved: "Expired",
      outcome: "expired",
      dmWith: OWNER,
      log: w.log,
    });
    w.out.throwNextEdit = true;
    await resolveOwnerCard({
      db: w.db,
      out: w.out,
      purpose: "research",
      refId: "rc_2",
      chatId: thrown.sent.chatId,
      messageId: thrown.sent.messageId,
      now: w.clock.now,
      render: (token) => ({ ...thrown.card.message, token }),
      resolved: "Expired",
      outcome: "expired",
      dmWith: OWNER,
      log: w.log,
    });
    assert.equal(await w.tap(refused.card, "deny"), "rejected");
    assert.equal(await w.tap(thrown.card, "deny"), "rejected");
    assert.deepEqual(got, []);
    // Another card's tap still goes through.
    assert.equal(await w.tap(live.card, "run"), "accepted");
    assert.deepEqual(got, ["rc_3:run"]);
  });
});
