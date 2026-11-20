// The alert poll (T5): where the platform doesn't push other bots' messages (Lark, and the fake adapter
// mirroring it), the groups with an alert source are polled, their history read from a persisted cursor;
// only the bots' messages are taken, through the intake's dedup and audited ACL decision (`via: "poll"`).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, type FakeMessage, fakeId as f } from "../src/adapters/fake/index.ts";
import {
  AlertPoll,
  POLL_BACKOFF_MAX_MS,
  POLL_OFF_RECHECK_MS,
  polledChats,
} from "../src/core/adapter/alertpoll.ts";
import { backfill } from "../src/core/adapter/backfill.ts";
import type { AdapterEvent } from "../src/core/adapter/contract.ts";
import { Intake, type OwnerCommands, type RoutedMessage } from "../src/core/adapter/intake.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { type Acl, aclSchema } from "../src/core/config/schema.ts";
import {
  alertPollCursors,
  type Db,
  listInbound,
  MIGRATIONS,
  openRegistry,
  schemaVersion,
  setStopped,
} from "../src/core/registry/index.ts";

const NOW = new Date("2026-11-12T10:00:00.000Z");
const SEC = 1000;
const MIN = 60 * SEC;
const HOME = "home";
const OWNER = f("owner");
const at = (ms: number) => new Date(NOW.getTime() + ms);

const parse = aclSchema(["fake"]).parse;
const ACL: Acl = parse({
  owner: { id: OWNER, tenantId: f(HOME) },
  chats: [
    { id: f("oncall"), kind: "oncall", answer: "everyone", mode: "active" },
    { id: f("team"), answer: "everyone", mode: "mention" },
    { id: f("quiet"), mode: "post_only" },
  ],
  alertSources: [{ id: f("alertbot"), chats: [f("oncall")] }],
});

function setup(
  o: { file?: string; startedAt?: Date; history?: { done: Promise<void>; reading(): boolean } } = {},
) {
  const file = o.file ?? join(mkdtempSync(join(tmpdir(), "fushi-alertpoll-")), "registry", "fushi.sqlite");
  const db: Db = openRegistry(file);
  setStopped(db, false, "test");
  let now = o.startedAt ?? NOW;
  let acl = ACL;
  let pollSeconds = 60;
  const events: AdapterEvent[] = [];
  const adapter = new FakeAdapter({
    store: new RegistryAdapterStore(db),
    sink: (e) => events.push(e),
    now: () => now,
  });
  adapter.addGroup("oncall", { name: "Payments oncall", members: { owner: HOME, bob: HOME }, otherBots: 2 });
  adapter.addGroup("team", { name: "Checkout team", members: { owner: HOME, bob: HOME } });
  adapter.addGroup("quiet", { members: { owner: HOME } });
  const routed: RoutedMessage[] = [];
  const summaries: Parameters<OwnerCommands["arrivedWhileAway"]>[0][] = [];
  const nop = () => {};
  const audit = new AuditLog(db, { now: () => now });
  const intake = new Intake({
    db,
    audit,
    acl: () => acl,
    adapter: () => adapter,
    router: { route: (m) => routed.push(m) },
    commands: {
      command: nop,
      stopAll: nop,
      startAll: nop,
      cardClick: nop,
      groupAdded: nop,
      outsideMemberJoined: nop,
      arrivedWhileAway: (s) => summaries.push(s),
      nonOwnerClicks: nop,
    },
    approvals: { decide: nop },
    startedAt: o.startedAt ?? NOW,
    now: () => now,
  });
  // The start's history read is over (fushid's poll waits for it).
  intake.historyReadDone();
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const notices: string[] = [];
  const logs: string[] = [];
  const poll = new AlertPoll({
    db,
    acl: () => acl,
    adapter: () => adapter,
    intake,
    pollSeconds: () => pollSeconds,
    startedAt: o.startedAt ?? NOW,
    ...(o.history ? { history: o.history } : {}),
    notify: (t) => notices.push(t),
    now: () => now,
    log: (m) => logs.push(m),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => {},
  });
  /** A message on the platform that is never pushed (bots') or not delivered here. */
  const post = (m: Partial<FakeMessage> & { id: string; sentAt: Date }) =>
    adapter.postWhileDown({
      chat: "oncall",
      sender: "alertbot",
      senderKind: "bot",
      tenant: HOME,
      text: m.id,
      contentType: "card",
      ...m,
    });
  const audits = () =>
    (
      db
        .prepare(
          "SELECT actor, decision, reason, refs FROM audit WHERE kind = 'acl.decision' ORDER BY audit_id",
        )
        .all() as Array<{ actor: string; decision: string; reason: string; refs: string }>
    ).map((r) => ({ ...r, refs: JSON.parse(r.refs) as Record<string, unknown> }));
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    db,
    adapter,
    intake,
    poll,
    routed,
    summaries,
    events,
    timers,
    notices,
    logs,
    post,
    audits,
    settle,
    cursor: (chat: string) => alertPollCursors(db).find((c) => c.chatId === f(chat))?.lastMessageAt,
    setNow: (d: Date) => {
      now = d;
    },
    setAcl: (a: Acl) => {
      acl = a;
    },
    setPollSeconds: (n: number) => {
      pollSeconds = n;
    },
    live: async () => {
      const out = [];
      for (const e of events.splice(0)) out.push(await intake.handle(e));
      return out;
    },
    queued: () =>
      listInbound(db, {}, 0, 1000).map((m) => [m.chatId, m.text, m.reason, m.alert, m.payload.via]),
  };
}

describe("alert poll: what is polled and taken", () => {
  it("polls only served groups with an alert source, from the start, oldest first, bots' messages only", async () => {
    const s = setup();
    await s.adapter.start();
    assert.deepEqual(polledChats(ACL), [f("oncall")]);
    s.poll.start();
    assert.deepEqual(alertPollCursors(s.db), [
      { chatId: f("oncall"), lastMessageId: undefined, lastMessageAt: NOW.toISOString() },
    ]);
    // Before the start: the start's history read covered it, the poll doesn't read it.
    s.post({ id: "before", sentAt: at(-5 * MIN) });
    s.post({ id: "a1", sentAt: at(10 * SEC), text: "[P1] checkout 5xx" });
    s.post({ id: "p1", sentAt: at(15 * SEC), sender: "bob", senderKind: "user", text: "on it" });
    s.post({ id: "a2", sentAt: at(20 * SEC), text: "[P1] checkout 5xx resolved" });
    s.post({ id: "o1", sentAt: at(25 * SEC), sender: "cibot", text: "build green" });
    s.post({ id: "t1", sentAt: at(30 * SEC), chat: "team", text: "not polled here" });
    s.post({ id: "q1", sentAt: at(30 * SEC), chat: "quiet", text: "never read" });
    s.setNow(at(MIN));
    const r = await s.poll.poll();
    assert.deepEqual(r.read, [f("oncall")]);
    assert.deepEqual(r.outcomes, { routed: 2, dropped: 1 });
    // Only the polled group was read, oldest first, from the cursor less the overlap.
    assert.deepEqual(
      s.adapter.historyReads.map((x) => [x.chat, x.order, x.since.toISOString(), x.until.toISOString()]),
      [["oncall", "oldest", at(-10 * SEC).toISOString(), at(MIN).toISOString()]],
    );
    // The alert source's messages reach the router as alerts, in the order they were sent.
    assert.deepEqual(
      s.routed.map((m) => [m.event.messageId, m.decision.kind]),
      [
        [f("a1"), "alert"],
        [f("a2"), "alert"],
      ],
    );
    // Another bot's is dropped with its reason; every decision is marked as read by the poll.
    assert.deepEqual(
      s.audits().map((a) => [a.actor, a.decision, a.reason, a.refs.via]),
      [
        [f("alertbot"), "alert", "alert-source", "poll"],
        [f("alertbot"), "alert", "alert-source", "poll"],
        [f("cibot"), "drop", "sender-is-bot", "poll"],
      ],
    );
    // The person's message is left to the live event; the cursor moved past everything read.
    assert.equal(s.cursor("oncall"), at(25 * SEC).toISOString());
    assert.equal(s.queued().length, 0);
  });

  it("doesn't poll where the platform pushes bot messages", async () => {
    const s = setup();
    await s.adapter.start();
    Object.assign(s.adapter.capabilities, { botMessagesPushed: true });
    s.poll.start();
    assert.equal((await s.poll.poll()).skipped, "pushed");
    delete (s.adapter.capabilities as { botMessagesPushed?: boolean }).botMessagesPushed;
    assert.equal((await s.poll.poll()).skipped, "pushed");
    assert.equal(s.adapter.historyReads.length, 0);
  });

  it("dedups against live events: a bot message pushed live, or read again, is handled once", async () => {
    const s = setup();
    await s.adapter.start();
    s.poll.start();
    // Should the platform push one after all, the poll's read of it is a duplicate.
    s.adapter.deliverMessage({
      id: "pushed",
      chat: "oncall",
      sender: "alertbot",
      senderKind: "bot",
      tenant: HOME,
      text: "[P2] latency",
      sentAt: at(5 * SEC),
    });
    // A person's live message in the same window: the poll never hands it over.
    s.adapter.deliverMessage({
      id: "person",
      chat: "oncall",
      sender: "bob",
      tenant: HOME,
      text: "@FUSHI look",
      mentionsBot: true,
      sentAt: at(6 * SEC),
    });
    assert.deepEqual(await s.live(), ["routed", "routed"]);
    s.post({ id: "polled", sentAt: at(7 * SEC) });
    s.setNow(at(MIN));
    assert.deepEqual((await s.poll.poll()).outcomes, { duplicate: 1, routed: 1 });
    // The next poll reads the overlap again: nothing is taken twice.
    s.setNow(at(2 * MIN));
    assert.deepEqual((await s.poll.poll()).outcomes, { duplicate: 2 });
    assert.deepEqual(
      s.routed.map((m) => m.event.messageId),
      [f("pushed"), f("person"), f("polled")],
    );
  });

  it("reads a busy group page after page within one poll", async () => {
    const s = setup();
    await s.adapter.start();
    s.poll.start();
    for (let i = 0; i < 120; i++) s.post({ id: `m${i}`, sentAt: at((i + 1) * 100) });
    s.setNow(at(MIN));
    const r = await s.poll.poll();
    assert.equal(r.outcomes.routed, 120);
    assert.equal(s.adapter.historyReads.length, 3);
    assert.deepEqual(
      s.routed.slice(0, 3).map((m) => m.event.messageId),
      [f("m0"), f("m1"), f("m2")],
    );
    assert.equal(s.routed.at(-1)?.event.messageId, f("m119"));
  });
});

describe("alert poll: cadence and live config", () => {
  it("polls every pollSeconds (60 by default), read again before each poll; 0 turns it off", async () => {
    const s = setup();
    await s.adapter.start();
    s.poll.start();
    assert.deepEqual(
      s.timers.map((t) => t.ms),
      [60 * SEC],
    );
    s.post({ id: "a1", sentAt: at(10 * SEC) });
    s.setNow(at(MIN));
    s.setPollSeconds(15);
    s.timers.at(-1)?.fn();
    await s.settle();
    assert.equal(s.routed.length, 1);
    assert.deepEqual(
      s.timers.map((t) => t.ms),
      [60 * SEC, 15 * SEC],
    );
    // Off: nothing is read; the setting is looked at again later.
    s.setPollSeconds(0);
    s.post({ id: "a2", sentAt: at(70 * SEC) });
    s.setNow(at(75 * SEC));
    const reads = s.adapter.historyReads.length;
    s.timers.at(-1)?.fn();
    await s.settle();
    assert.equal(s.adapter.historyReads.length, reads);
    assert.equal(s.timers.at(-1)?.ms, POLL_OFF_RECHECK_MS);
    // On again: what was posted meanwhile is read from the cursor.
    s.setPollSeconds(30);
    s.setNow(at(2 * MIN));
    s.timers.at(-1)?.fn();
    await s.settle();
    assert.deepEqual(
      s.routed.map((m) => m.event.messageId),
      [f("a1"), f("a2")],
    );
    assert.equal(s.timers.at(-1)?.ms, 30 * SEC);
    // Stopped (shutdown): no further poll is scheduled.
    s.poll.stop();
    const n = s.timers.length;
    s.timers.at(-1)?.fn();
    await s.settle();
    assert.equal(s.timers.length, n);
  });
});

describe("alert poll: across restarts", () => {
  it("keeps its cursor across a restart: nothing missed, nothing twice (also against the start's history read)", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "fushi-alertpoll-")), "registry", "fushi.sqlite");
    const s1 = setup({ file });
    await s1.adapter.start();
    s1.poll.start();
    s1.post({ id: "a1", sentAt: at(10 * SEC) });
    s1.setNow(at(MIN));
    await s1.poll.poll();
    assert.equal(s1.routed.length, 1);
    // Posted after the last poll, before fushid stopped, and while it was down.
    s1.post({ id: "a2", sentAt: at(70 * SEC) });
    s1.db.close();
    const s2 = setup({ file, startedAt: at(10 * MIN) });
    s2.adapter.history.set("oncall", s1.adapter.history.get("oncall") ?? []);
    s2.post({ id: "a3", sentAt: at(5 * MIN) });
    assert.equal(s2.cursor("oncall"), at(10 * SEC).toISOString());
    await s2.adapter.start();
    // The start's history read (from the chat cursor) takes the young ones live first.
    await backfill({
      db: s2.db,
      acl: () => ACL,
      adapter: s2.adapter,
      intake: s2.intake,
      config: { lookBackMs: 24 * 60 * MIN, maxPerChat: 200 },
      until: at(10 * MIN),
      liveSince: at(-20 * MIN),
      now: () => at(10 * MIN),
    });
    s2.poll.start();
    // The existing cursor is kept, not reset to the new start.
    assert.equal(s2.cursor("oncall"), at(10 * SEC).toISOString());
    s2.post({ id: "a4", sentAt: at(10 * MIN + 10 * SEC) });
    s2.setNow(at(11 * MIN));
    const r = await s2.poll.poll();
    assert.deepEqual(r.outcomes, { duplicate: 3, routed: 1 });
    assert.deepEqual(
      s2.routed.map((m) => m.event.messageId),
      [f("a2"), f("a3"), f("a4")],
    );
    assert.equal(s2.cursor("oncall"), at(10 * MIN + 10 * SEC).toISOString());
  });

  it("migration 12 adds the poll cursors to a v11 registry, rows kept", () => {
    const file = join(mkdtempSync(join(tmpdir(), "fushi-v12-")), "registry", "fushi.sqlite");
    const v11 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 11) });
    v11
      .prepare(
        "INSERT INTO chat_cursors (chat_id, chat_kind, last_message_id, last_message_at, updated_at) VALUES (?, 'group', ?, ?, ?)",
      )
      .run(f("oncall"), f("m1"), NOW.toISOString(), NOW.toISOString());
    v11.close();
    const db = openRegistry(file, { migrations: MIGRATIONS.slice(0, 12) });
    assert.equal(schemaVersion(db), 12);
    assert.equal((db.prepare("SELECT count(*) AS n FROM chat_cursors").get() as { n: number }).n, 1);
    assert.deepEqual(alertPollCursors(db), []);
  });
});

describe("alert poll: kill switch, disconnects, history reads", () => {
  it("reads nothing and moves no cursor while stopped; after the start catches up by age", async () => {
    const s = setup();
    await s.adapter.start();
    s.poll.start();
    s.setNow(at(MIN));
    await s.poll.poll();
    setStopped(s.db, true, OWNER);
    s.post({ id: "old", sentAt: at(2 * MIN), text: "[P1] db down" });
    s.post({ id: "young", sentAt: at(50 * MIN), text: "[P1] db down again" });
    s.setNow(at(60 * MIN));
    const reads = s.adapter.historyReads.length;
    assert.equal((await s.poll.poll()).skipped, "stopped");
    assert.equal(s.adapter.historyReads.length, reads);
    assert.equal(s.cursor("oncall"), NOW.toISOString());
    setStopped(s.db, false, OWNER);
    assert.deepEqual((await s.poll.poll()).outcomes, { queued: 1, routed: 1 });
    // Older than the live window: the away list, as an alert, and the owner's summary once.
    assert.deepEqual(s.queued(), [[f("oncall"), "[P1] db down", "arrived_while_down", true, "poll"]]);
    assert.deepEqual(
      s.summaries.map((x) => [x.queued, x.alerts, x.chats.map((c) => c.chatId)]),
      [[1, 1, [f("oncall")]]],
    );
    // Younger: handled now.
    assert.deepEqual(
      s.routed.map((m) => m.event.messageId),
      [f("young")],
    );
  });

  it("pauses while the adapter is disconnected and while a history read runs", async () => {
    let reading = false;
    let ready: () => void = () => {};
    const done = new Promise<void>((r) => {
      ready = r;
    });
    const s = setup({ history: { done, reading: () => reading } });
    await s.adapter.start();
    s.poll.start();
    s.post({ id: "a1", sentAt: at(10 * SEC) });
    s.setNow(at(MIN));
    // Until the start's history read is over.
    assert.equal((await s.poll.poll()).skipped, "history");
    ready();
    await done;
    s.adapter.drop();
    assert.equal((await s.poll.poll()).skipped, "disconnected");
    s.adapter.restore();
    reading = true;
    assert.equal((await s.poll.poll()).skipped, "history");
    assert.equal(s.adapter.historyReads.length, 0);
    reading = false;
    assert.deepEqual((await s.poll.poll()).outcomes, { routed: 1 });
  });
});

describe("alert poll: failures", () => {
  it("backs off exponentially to 5 min, tells the owner once after 30 min, and again when it reads", async () => {
    const s = setup();
    await s.adapter.start();
    s.poll.start();
    s.adapter.failHistory.add("oncall");
    s.post({ id: "a1", sentAt: at(10 * SEC) });
    let t = MIN;
    const tries: number[] = [];
    // Poll every minute for 40 minutes: only due groups are read.
    for (; t <= 40 * MIN; t += MIN) {
      s.setNow(at(t));
      const r = await s.poll.poll();
      if (r.failed.length > 0) tries.push(t / MIN);
      await s.settle();
    }
    // 2, 4, then 5 min (the cap) between tries.
    assert.deepEqual(tries.slice(0, 4), [1, 3, 7, 12]);
    for (let i = 3; i < tries.length - 1; i++)
      assert.equal(((tries[i + 1] as number) - (tries[i] as number)) * MIN, POLL_BACKOFF_MAX_MS);
    assert.equal(s.notices.length, 1);
    assert.match(
      s.notices[0] ?? "",
      /^Alerts in "Payments oncall" haven't been read for 3\d min: its history can't be read \(history read timed out\)/,
    );
    assert.equal(s.cursor("oncall"), NOW.toISOString());
    // Readable again: the next due try reads it; what was posted meanwhile is caught up (by age).
    s.adapter.failHistory.delete("oncall");
    for (; s.notices.length < 2 && t <= 50 * MIN; t += MIN) {
      s.setNow(at(t));
      await s.poll.poll();
      await s.settle();
    }
    assert.equal(
      s.notices[1],
      `Alerts in "Payments oncall" are read again; what was posted meanwhile was caught up.`,
    );
    assert.deepEqual(s.queued(), [[f("oncall"), "a1", "arrived_while_down", true, "poll"]]);
    assert.equal(s.summaries.length, 1);
  });
});

describe("alert poll: groups that start being polled", () => {
  it("a new alert source or a newly allowed group is polled from now, never replaying its history", async () => {
    const s = setup();
    await s.adapter.start();
    s.poll.start();
    s.post({ id: "m1", chat: "team", sender: "monbot", sentAt: at(10 * SEC) });
    s.setNow(at(MIN));
    await s.poll.poll();
    // The owner adds monbot as an alert source in the team group (the command's ACL write tells the poll).
    s.setAcl(parse({ ...ACL, alertSources: [...ACL.alertSources, { id: f("monbot"), chats: [f("team")] }] }));
    s.poll.aclChanged();
    assert.equal(s.cursor("team"), at(MIN).toISOString());
    s.post({ id: "m2", chat: "team", sender: "monbot", sentAt: at(70 * SEC) });
    s.setNow(at(2 * MIN));
    await s.poll.poll();
    assert.deepEqual(
      s.routed.map((m) => [m.event.messageId, m.decision.kind]),
      [[f("m2"), "alert"]],
    );
    // A group allowed later, and monbot no longer a source (an edit by hand): the poll that first sees it
    // starts the new group from then and stops polling the team group.
    s.adapter.addGroup("incident", { members: { owner: HOME } });
    s.post({ id: "i1", chat: "incident", sender: "alertbot", sentAt: at(2 * MIN + 10 * SEC) });
    s.setAcl(
      parse({
        ...ACL,
        chats: [...ACL.chats, { id: f("incident"), kind: "oncall", answer: "everyone", mode: "active" }],
        alertSources: [{ id: f("alertbot"), chats: [f("oncall"), f("incident")] }],
      }),
    );
    s.setNow(at(3 * MIN));
    await s.poll.poll();
    assert.equal(s.cursor("incident"), at(3 * MIN).toISOString());
    assert.equal(s.cursor("team"), undefined);
    assert.equal(
      s.routed.some((m) => m.event.messageId === f("i1")),
      false,
    );
    s.post({ id: "i2", chat: "incident", sender: "alertbot", sentAt: at(3 * MIN + 10 * SEC) });
    s.setNow(at(4 * MIN));
    await s.poll.poll();
    assert.equal(s.routed.at(-1)?.event.messageId, f("i2"));
  });
});
