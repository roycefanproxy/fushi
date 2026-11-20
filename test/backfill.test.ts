// The history read at start and after each reconnect (T5): what was sent while fushid was away is judged
// by its own age. Younger than the live window, it is handled like a live message; older, it goes into the
// arrived-while-away list through the same dedup and ACL decision as live messages, and nothing of it is
// answered on its own.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, type FakeMessage, fakeId as f } from "../src/adapters/fake/index.ts";
import {
  type AwaySummary,
  awayLine,
  BACKFILL_OVERLAP_MS,
  backfill,
  startBackfill,
} from "../src/core/adapter/backfill.ts";
import type { AdapterEvent } from "../src/core/adapter/contract.ts";
import { Intake, type OwnerCommands, type RoutedMessage } from "../src/core/adapter/intake.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { KillSwitch } from "../src/core/killswitch/index.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import {
  chatCursor,
  type Db,
  listInbound,
  openArrivedListItems,
  openRegistry,
  setStopped,
} from "../src/core/registry/index.ts";
import { daemonStatus } from "../src/daemon/status.ts";

const NOW = new Date("2026-11-12T10:00:00.000Z");
const HOUR = 3_600_000;
const HOME = "home";
const OWNER = f("owner");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const acl = aclSchema(["fake"]).parse({
  owner: { id: OWNER, tenantId: f(HOME) },
  chats: [
    { id: f("team"), answer: "everyone", mode: "mention" },
    { id: f("oncall"), kind: "oncall", answer: "everyone", mode: "active" },
  ],
  alertSources: [{ id: f("alertbot"), chats: [f("oncall")] }],
});

type StartOptions = { startedAt?: Date; clockSkewMs?: number; liveWindowMs?: () => number };

function setup(config = { lookBackMs: 24 * HOUR, maxPerChat: 200 }, start: StartOptions = {}) {
  const db: Db = openRegistry(
    join(mkdtempSync(join(tmpdir(), "fushi-backfill-")), "registry", "fushi.sqlite"),
  );
  let now = NOW;
  const events: AdapterEvent[] = [];
  const adapter = new FakeAdapter({
    store: new RegistryAdapterStore(db),
    sink: (e) => events.push(e),
    now: () => now,
  });
  adapter.addGroup("team", { members: { owner: HOME, bob: HOME } });
  adapter.addGroup("oncall", { members: { owner: HOME, bob: HOME }, otherBots: 1 });
  adapter.addGroup("unlisted", { members: { bob: HOME } });
  adapter.addDm("dm", "owner", HOME);
  const routed: RoutedMessage[] = [];
  const calls: string[] = [];
  const summaries: AwaySummary[] = [];
  const commands: OwnerCommands = {
    command: (i) => calls.push(`command ${i.text}`),
    stopAll: () => calls.push("stopAll"),
    startAll: () => calls.push("startAll"),
    cardClick: () => calls.push("cardClick"),
    groupAdded: () => calls.push("groupAdded"),
    outsideMemberJoined: () => calls.push("outsideMemberJoined"),
    arrivedWhileAway: (s) => summaries.push(s),
    nonOwnerClicks: () => calls.push("nonOwnerClicks"),
  };
  const audit = new AuditLog(db, { now: () => now });
  const newIntake = (o: StartOptions) =>
    new Intake({
      db,
      audit,
      acl: () => acl,
      adapter: () => adapter,
      router: { route: (m) => routed.push(m) },
      commands,
      approvals: { decide: () => calls.push("approve") },
      ...o,
      now: () => now,
    });
  let intake = newIntake(start);
  const live = async () => {
    const out = [];
    for (const e of events.splice(0)) out.push(await intake.handle(e));
    return out;
  };
  const run = () =>
    backfill({ db, acl: () => acl, adapter, intake, config, until: now, audit, now: () => now });
  const down = (m: Partial<FakeMessage> & { id: string; sentAt: Date }) =>
    adapter.postWhileDown({ chat: "team", sender: "bob", tenant: HOME, text: m.id, ...m });
  return {
    db,
    adapter,
    get intake() {
      return intake;
    },
    /** A new fushid process on the same registry. */
    restart: (o: StartOptions) => {
      intake = newIntake(o);
    },
    routed,
    calls,
    summaries,
    live,
    run,
    down,
    commands,
    setNow: (d: Date) => {
      now = d;
    },
    queued: () => listInbound(db, {}, 0, 1000).map((m) => [m.chatId, m.text, m.reason, m.alert]),
  };
}

describe("history read at start", () => {
  it("reads each served chat since its cursor and queues what it finds, answering nothing", async () => {
    const s = setup();
    // Live before the restart: the team chat's cursor is at 3 h ago.
    s.adapter.deliverMessage({
      id: "live1",
      chat: "team",
      sender: "bob",
      tenant: HOME,
      mentionsBot: true,
      sentAt: ago(3 * HOUR),
    });
    await s.live();
    assert.equal(s.routed.length, 1);
    assert.equal(chatCursor(s.db, f("team"))?.lastMessageAt, ago(3 * HOUR).toISOString());
    // Down: one message before the cursor (already handled earlier), two after it.
    s.down({ id: "old", sentAt: ago(4 * HOUR), mentionsBot: true });
    s.down({ id: "a", sentAt: ago(2 * HOUR), mentionsBot: true });
    s.down({ id: "b", sentAt: ago(HOUR), mentionsBot: true, text: "/fushi stop", sender: "owner" });
    const summary = await s.run();
    assert.ok(summary);
    const team = s.adapter.historyReads.find((r) => r.chat === "team");
    assert.equal(team?.since.toISOString(), ago(3 * HOUR + BACKFILL_OVERLAP_MS).toISOString());
    assert.equal(team?.until.toISOString(), NOW.toISOString());
    assert.deepEqual(s.queued(), [
      [f("team"), "a", "arrived_while_down", false],
      [f("team"), "/fushi stop", "arrived_while_down", false],
    ]);
    // Nothing reached routing or the command parser: not even the owner's command.
    assert.equal(s.routed.length, 1);
    assert.deepEqual(s.calls, []);
    assert.equal(summary.queued, 2);
    assert.equal(summary.listOpened, true);
    assert.deepEqual(
      openArrivedListItems(s.db).map((m) => [m.listNumber, m.text]),
      [
        [1, "a"],
        [2, "/fushi stop"],
      ],
    );
    // The cursor moved to the newest message read.
    assert.equal(chatCursor(s.db, f("team"))?.lastMessageAt, ago(HOUR).toISOString());
  });

  it("dedupes by message ID against events already handled live", async () => {
    const s = setup();
    s.adapter.deliverMessage({
      id: "seen",
      chat: "team",
      sender: "bob",
      tenant: HOME,
      mentionsBot: true,
      sentAt: ago(HOUR),
    });
    await s.live();
    // The history read starts at the cursor, so it gets the handled message back too.
    s.down({ id: "new", sentAt: ago(HOUR / 2), mentionsBot: true });
    const summary = await s.run();
    assert.deepEqual(
      summary?.chats.find((c) => c.chatId === f("team")),
      { chatId: f("team"), read: 2, live: 0, queued: 1, alerts: 0, more: false },
    );
    assert.deepEqual(s.queued(), [[f("team"), "new", "arrived_while_down", false]]);
    // A second read (another start) queues nothing again.
    assert.equal((await s.run())?.queued, 0);
  });

  it("caps the read at the look-back and the per-chat maximum, newest first", async () => {
    const s = setup({ lookBackMs: 24 * HOUR, maxPerChat: 3 });
    s.down({ id: "ancient", sentAt: ago(25 * HOUR), mentionsBot: true });
    for (let i = 1; i <= 5; i++) s.down({ id: `m${i}`, sentAt: ago((6 - i) * 60_000), mentionsBot: true });
    const summary = await s.run();
    // No cursor: the read starts at the look-back.
    assert.equal(
      s.adapter.historyReads.find((r) => r.chat === "team")?.since.toISOString(),
      ago(24 * HOUR).toISOString(),
    );
    assert.deepEqual(
      s.queued().map((r) => r[1]),
      ["m3", "m4", "m5"],
    );
    assert.equal(summary?.chats.find((c) => c.chatId === f("team"))?.more, true);
    assert.equal(
      s.adapter.historyReads.every((r) => r.limit === 3),
      true,
    );
  });

  it("applies the ACL: dropped messages and unlisted chats are not queued", async () => {
    const s = setup();
    s.down({ id: "not-for-me", sentAt: ago(HOUR) }); // a mention group, no @mention
    s.down({ id: "other-tenant", sentAt: ago(HOUR), mentionsBot: true, tenant: "elsewhere" });
    s.down({ id: "randombot", sentAt: ago(HOUR), mentionsBot: true, sender: "somebot", senderKind: "bot" });
    s.down({ id: "unlisted", chat: "unlisted", sentAt: ago(HOUR), mentionsBot: true });
    await s.run();
    assert.deepEqual(s.queued(), []);
    // Only the allowlisted groups were read (no DM cursor yet); never the unlisted group.
    assert.deepEqual(
      s.adapter.historyReads.map((r) => r.chat),
      ["team", "oncall"],
    );
  });

  it("lists alerts first, in the summary and in the numbered list", async () => {
    const s = setup();
    s.down({ id: "team-q", sentAt: ago(3 * HOUR), mentionsBot: true });
    s.down({ id: "oncall-chat", chat: "oncall", sentAt: ago(2 * HOUR) });
    s.down({ id: "CPU high", chat: "oncall", sentAt: ago(HOUR), sender: "alertbot", senderKind: "bot" });
    const summary = await s.run();
    assert.ok(summary);
    assert.deepEqual(
      summary.chats.map((c) => [c.chatId, c.queued, c.alerts]),
      [
        [f("oncall"), 2, 1],
        [f("team"), 1, 0],
      ],
    );
    assert.equal(summary.alerts, 1);
    assert.deepEqual(
      openArrivedListItems(s.db).map((m) => [m.listNumber, m.text, m.alert]),
      [
        [1, "CPU high", true],
        [2, "team-q", false],
        [3, "oncall-chat", false],
      ],
    );
    assert.match(
      awayLine(summary),
      /^3 messages arrived while away \(1 alerts\): fake:oncall: 2 \(1 alerts\); fake:team: 1$/,
    );
  });

  it("with the kill switch on, queues them for the list the owner's start opens", async () => {
    const s = setup();
    setStopped(s.db, true, OWNER, ago(5 * HOUR));
    s.down({ id: "while-down", sentAt: ago(HOUR), mentionsBot: true });
    const summary = await s.run();
    assert.equal(summary?.stopped, true);
    assert.equal(summary?.listOpened, false);
    assert.deepEqual(openArrivedListItems(s.db), []);
    assert.equal(s.routed.length, 0);
    const status = () =>
      daemonStatus({
        serverVersion: "0",
        persona: "fushi",
        startedAt: NOW,
        db: s.db,
        snapshot: () => ({ limited: false, adapters: [] }),
      });
    const ks = new KillSwitch({ db: s.db, hub: new EventHub(s.db), status });
    assert.equal(status().arrivedWhileStopped, 1);
    const { arrived } = ks.start(OWNER);
    assert.deepEqual(arrived, [{ chatId: f("team"), count: 1 }]);
    assert.deepEqual(
      openArrivedListItems(s.db).map((m) => [m.listNumber, m.text, m.reason]),
      [[1, "while-down", "arrived_while_down"]],
    );
  });

  it("moves cursors on live events and reads the owner's DM once a cursor names it", async () => {
    const s = setup();
    s.adapter.deliverMessage({ id: "dm1", chat: "dm", sender: "owner", tenant: HOME, sentAt: ago(2 * HOUR) });
    s.adapter.deliverMessage({
      id: "u1",
      chat: "unlisted",
      sender: "bob",
      tenant: HOME,
      mentionsBot: true,
      sentAt: ago(2 * HOUR),
    });
    s.adapter.deliverMessage({ id: "t1", chat: "team", sender: "bob", tenant: HOME, sentAt: ago(2 * HOUR) });
    await s.live();
    assert.equal(chatCursor(s.db, f("dm"))?.chatKind, "dm");
    // A dropped message in an allowlisted group still moves its cursor; an unlisted chat gets none.
    assert.equal(chatCursor(s.db, f("team"))?.lastMessageId, f("t1"));
    assert.equal(chatCursor(s.db, f("unlisted")), undefined);
    s.down({ id: "dm2", chat: "dm", sender: "owner", sentAt: ago(HOUR), text: "while you were down" });
    await s.run();
    assert.deepEqual(
      s.adapter.historyReads.map((r) => [r.chat, r.chatKind]),
      [
        ["team", "group"],
        ["oncall", "group"],
        ["dm", "dm"],
      ],
    );
    assert.deepEqual(s.queued(), [[f("dm"), "while you were down", "arrived_while_down", false]]);
  });

  it("keeps going when one chat's read fails, and reports it", async () => {
    const s = setup();
    s.adapter.failHistory.add("team");
    s.down({ id: "x", chat: "oncall", sentAt: ago(HOUR) });
    const summary = await s.run();
    assert.equal(summary?.chats.find((c) => c.chatId === f("team"))?.error, "history read timed out");
    assert.equal(summary?.queued, 1);
  });

  it("does nothing on an adapter without the capability", async () => {
    const s = setup();
    const adapter = new FakeAdapter({
      store: new RegistryAdapterStore(s.db),
      sink: () => {},
      capabilities: { historyRead: false },
    });
    const summary = await backfill({
      db: s.db,
      acl: () => acl,
      adapter,
      intake: s.intake,
      config: { lookBackMs: HOUR, maxPerChat: 10 },
      until: NOW,
    });
    assert.equal(summary, undefined);
    assert.deepEqual(adapter.historyReads, []);
  });

  it("runs once, on the first connection, with the cursors as they were before live messages", async () => {
    const s = setup();
    s.adapter.deliverMessage({
      id: "before",
      chat: "team",
      sender: "bob",
      tenant: HOME,
      sentAt: ago(3 * HOUR),
    });
    await s.live();
    s.down({ id: "missed", sentAt: ago(2 * HOUR), mentionsBot: true });
    let after = 0;
    const trigger = startBackfill({
      db: s.db,
      acl: () => acl,
      adapter: () => s.adapter,
      intake: s.intake,
      config: { lookBackMs: 24 * HOUR, maxPerChat: 200 },
      now: () => NOW,
      notify: (summary) => s.commands.arrivedWhileAway(summary),
      after: () => after++,
    });
    trigger.connected();
    // A live message right after connecting moves the cursor; the read still starts at the old one.
    s.adapter.deliverMessage({ id: "live", chat: "team", sender: "bob", tenant: HOME, sentAt: NOW });
    await s.live();
    trigger.connected();
    await trigger.done;
    assert.equal(s.adapter.historyReads.filter((r) => r.chat === "team").length, 1);
    assert.equal(
      s.adapter.historyReads.find((r) => r.chat === "team")?.since.toISOString(),
      ago(3 * HOUR + BACKFILL_OVERLAP_MS).toISOString(),
      "from the old cursor, less the overlap",
    );
    assert.deepEqual(
      s.summaries.map((x) => x.queued),
      [1],
    );
    assert.equal(after, 1);
  });
});

describe("catching up after a restart", () => {
  const START = NOW;
  const at = (ms: number) => new Date(START.getTime() + ms);
  const dm = (id: string, sentAt: Date, text = id): FakeMessage & { sentAt: Date } => ({
    id,
    chat: "dm",
    sender: "owner",
    tenant: HOME,
    sentAt,
    text,
  });

  it("records the owner's DM on its first message and reads it at the next start", async () => {
    const s = setup(undefined, { startedAt: ago(5 * HOUR) });
    s.adapter.deliverMessage(dm("hi", ago(4 * HOUR)));
    assert.deepEqual(await s.live(), ["routed"]);
    assert.equal(chatCursor(s.db, f("dm"))?.chatKind, "dm");
    // fushid stops; the owner writes; fushid starts again.
    s.down(dm("missed", ago(HOUR), "while you were down"));
    s.restart({ startedAt: START });
    const summary = await s.run();
    assert.deepEqual(
      s.adapter.historyReads.map((r) => [r.chat, r.chatKind]),
      [
        ["team", "group"],
        ["oncall", "group"],
        ["dm", "dm"],
      ],
    );
    assert.deepEqual(s.queued(), [[f("dm"), "while you were down", "arrived_while_down", false]]);
    assert.deepEqual(
      summary?.chats.map((c) => [c.chatId, c.queued]),
      [
        [f("team"), 0],
        [f("oncall"), 0],
        [f("dm"), 1],
      ],
    );
    assert.equal(s.routed.length, 1);
  });

  it("queues a live message sent before the start and older than the live window, never routing it; routes one sent after", async () => {
    const s = setup(undefined, { startedAt: START });
    s.adapter.deliverMessage(dm("old", ago(31 * 60_000), "/fushi stop all"));
    s.adapter.deliverMessage(dm("new", at(1_000), "hello"));
    assert.deepEqual(await s.live(), ["queued", "routed"]);
    assert.deepEqual(s.queued(), [[f("dm"), "/fushi stop all", "arrived_while_down", false]]);
    assert.equal(listInbound(s.db, {}, 0, 10)[0]?.payload.via, "redelivered");
    // Never run as a command either.
    assert.deepEqual(s.calls, []);
    assert.deepEqual(
      s.routed.map((m) => m.event.text),
      ["hello"],
    );
    // The first DM ever, even redelivered, records the owner's DM for the next start.
    assert.equal(chatCursor(s.db, f("dm"))?.chatKind, "dm");
  });

  it("a redelivery sent before the start but younger than the live window is handled live", async () => {
    const s = setup(undefined, { startedAt: START });
    s.adapter.deliverMessage(dm("ping", ago(60_000), "ping"));
    s.adapter.deliverMessage(dm("cmd", ago(29 * 60_000), "/fushi stop all"));
    assert.deepEqual(await s.live(), ["routed", "command"]);
    assert.deepEqual(s.queued(), []);
    assert.deepEqual(s.calls, ["command /fushi stop all"]);
    // The window is the persona's: a shorter one queues the same message.
    const short = setup(undefined, { startedAt: START, liveWindowMs: () => 30_000 });
    short.adapter.deliverMessage(dm("ping", ago(60_000), "ping"));
    assert.deepEqual(await short.live(), ["queued"]);
  });

  it("allows for clock skew: within the allowance counts as after the start", async () => {
    // A zero live window: only the start time decides.
    const s = setup(undefined, { startedAt: START, liveWindowMs: () => 0 });
    s.adapter.deliverMessage(dm("skewed", ago(1_500)));
    s.adapter.deliverMessage(dm("before", ago(2_500)));
    assert.deepEqual(await s.live(), ["routed", "queued"]);
    const wide = setup(undefined, { startedAt: START, clockSkewMs: 10_000, liveWindowMs: () => 0 });
    wide.adapter.deliverMessage(dm("five-seconds", ago(5_000)));
    wide.adapter.deliverMessage(dm("eleven-seconds", ago(11_000)));
    assert.deepEqual(await wide.live(), ["routed", "queued"]);
  });

  it("queues a message once when both the history read and a redelivery bring it", async () => {
    // Redelivered first, while the read runs: the read sees a duplicate, its summary still counts it.
    const a = setup(undefined, { startedAt: START });
    const first = a.down({ id: "both", sentAt: ago(HOUR), mentionsBot: true });
    assert.equal(await a.intake.handle(first), "queued");
    const summary = await a.run();
    assert.deepEqual(a.queued(), [[f("team"), "both", "arrived_while_down", false]]);
    assert.equal(summary?.queued, 1);
    assert.equal(summary?.chats.find((c) => c.chatId === f("team"))?.queued, 1);
    a.intake.historyReadDone();
    assert.deepEqual(a.summaries, []);
    assert.deepEqual(
      openArrivedListItems(a.db).map((m) => [m.listNumber, m.text]),
      [[1, "both"]],
    );
    // Read first, redelivered after: the redelivery is a duplicate.
    const b = setup(undefined, { startedAt: START });
    const ev = b.down({ id: "both", sentAt: ago(HOUR), mentionsBot: true });
    assert.equal((await b.run())?.queued, 1);
    b.intake.historyReadDone();
    assert.equal(await b.intake.handle(ev), "duplicate");
    assert.deepEqual(b.queued(), [[f("team"), "both", "arrived_while_down", false]]);
    assert.equal(b.routed.length, 0);
  });

  it("after the read, a redelivery opens the list and tells the owner", async () => {
    const s = setup(undefined, { startedAt: START });
    await s.run();
    s.intake.historyReadDone();
    s.adapter.deliverMessage(dm("late", ago(HOUR)));
    assert.deepEqual(await s.live(), ["queued"]);
    assert.deepEqual(
      openArrivedListItems(s.db).map((m) => [m.listNumber, m.text]),
      [[1, "late"]],
    );
    assert.deepEqual(
      s.summaries.map((x) => [x.queued, x.listOpened, x.chats.map((c) => c.chatId)]),
      [[1, true, [f("dm")]]],
    );
    assert.equal(s.routed.length, 0);
  });

  it("with the kill switch on, a redelivery waits for the list the owner's start opens", async () => {
    const s = setup(undefined, { startedAt: START });
    setStopped(s.db, true, OWNER, ago(5 * HOUR));
    s.intake.historyReadDone();
    s.adapter.deliverMessage(dm("stopped", ago(HOUR)));
    assert.deepEqual(await s.live(), ["queued"]);
    assert.deepEqual(openArrivedListItems(s.db), []);
    assert.deepEqual(
      s.summaries.map((x) => [x.queued, x.stopped, x.listOpened]),
      [[1, true, false]],
    );
    const status = () =>
      daemonStatus({
        serverVersion: "0",
        persona: "fushi",
        startedAt: NOW,
        db: s.db,
        snapshot: () => ({ limited: false, adapters: [] }),
      });
    const ks = new KillSwitch({ db: s.db, hub: new EventHub(s.db), status });
    assert.equal(status().arrivedWhileStopped, 1);
    ks.start(OWNER);
    assert.deepEqual(
      openArrivedListItems(s.db).map((m) => [m.listNumber, m.text, m.reason]),
      [[1, "stopped", "arrived_while_down"]],
    );
    assert.equal(s.routed.length, 0);
  });

  it("calls the intake back once the read at the first connection is over", async () => {
    const s = setup(undefined, { startedAt: START });
    const redelivered = s.down(dm("redelivered", ago(HOUR)));
    const trigger = startBackfill({
      db: s.db,
      acl: () => acl,
      adapter: () => s.adapter,
      intake: s.intake,
      config: { lookBackMs: 24 * HOUR, maxPerChat: 200 },
      now: () => NOW,
      notify: (summary) => s.commands.arrivedWhileAway(summary),
    });
    // The owner's first DM ever comes back live while the read runs (no DM cursor to read it by).
    assert.equal(await s.intake.handle(redelivered), "queued");
    trigger.connected();
    await trigger.done;
    // One summary, with the DM in it; nothing more after the read.
    assert.deepEqual(
      s.summaries.map((x) => [x.queued, x.chats.filter((c) => c.queued > 0).map((c) => c.chatId)]),
      [[1, [f("dm")]]],
    );
    assert.deepEqual(
      openArrivedListItems(s.db).map((m) => [m.listNumber, m.text]),
      [[1, "redelivered"]],
    );
  });
});

describe("intake: bot menu", () => {
  const menu = (actorId: string, key: string, n: number): AdapterEvent => ({
    type: "bot_menu",
    dedupId: f(`menu-${n}`),
    receivedAt: NOW.toISOString(),
    actorId,
    tenantId: f(HOME),
    key,
  });

  it("never starts or stops FUSHI: every click, the owner's too, is audited and ignored", async () => {
    const s = setup();
    assert.equal(await s.intake.handle(menu(f("bob"), "fushi_start", 1)), "ignored");
    assert.equal(await s.intake.handle(menu(OWNER, "fushi_start", 2)), "ignored");
    assert.equal(await s.intake.handle(menu(OWNER, "fushi_stop", 3)), "ignored");
    assert.deepEqual(s.calls, []);
    const rows = s.db
      .prepare("SELECT actor, decision, reason FROM audit WHERE kind = 'chat.bot_menu' ORDER BY audit_id")
      .all() as Array<{ actor: string; decision: string; reason: string | null }>;
    assert.deepEqual(
      rows.map((r) => [r.actor, r.decision, r.reason]),
      [
        [f("bob"), "ignored", "no-menu"],
        [OWNER, "ignored", "no-menu"],
        [OWNER, "ignored", "no-menu"],
      ],
    );
  });
});

describe("missed messages by their own age", () => {
  const MIN = 60_000;
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  const team = (id: string, sentAt: Date) => ({
    id,
    text: id,
    chat: "team",
    sender: "bob",
    tenant: HOME,
    mentionsBot: true,
    sentAt,
  });

  function trigger(s: ReturnType<typeof setup>, now: () => Date) {
    return startBackfill({
      db: s.db,
      acl: () => acl,
      adapter: () => s.adapter,
      intake: s.intake,
      config: { lookBackMs: 24 * HOUR, maxPerChat: 200 },
      liveWindowMs: () => 30 * MIN,
      audit: new AuditLog(s.db, { now }),
      now,
      notify: (summary) => s.commands.arrivedWhileAway(summary),
    });
  }

  async function connectedOnce() {
    const s = setup();
    let now = NOW;
    const t = trigger(s, () => now);
    t.connected();
    await t.done;
    const setNow = (d: Date) => {
      now = d;
      s.setNow(d);
    };
    // A live message before the drop moves the team chat's cursor.
    setNow(at(MIN));
    s.adapter.deliverMessage(team("a", at(MIN)));
    await s.live();
    return { s, trigger: t, setNow };
  }

  const backfillAudit = (s: ReturnType<typeof setup>) =>
    s.db
      .prepare("SELECT decision, refs FROM audit WHERE kind = 'inbound.backfill' ORDER BY audit_id")
      .all() as Array<{
      decision: string;
      refs: string;
    }>;

  it("at start: missed messages younger than the live window are answered, older ones wait on the away list", async () => {
    const s = setup(undefined, { startedAt: NOW });
    s.down({ id: "old", sentAt: ago(2 * HOUR), mentionsBot: true });
    s.down({ id: "edge", sentAt: ago(30 * MIN + 1), mentionsBot: true });
    s.down({ id: "young1", sentAt: ago(20 * MIN), mentionsBot: true });
    s.down({ id: "young2", sentAt: ago(MIN), mentionsBot: true });
    const t = trigger(s, () => NOW);
    t.connected();
    // A live message right after connecting waits for the read, so the chat's order holds.
    s.adapter.deliverMessage(team("now", new Date(NOW.getTime() + 1000)));
    const live = s.live();
    await t.done;
    assert.deepEqual(await live, ["routed"]);
    assert.deepEqual(
      s.routed.map((m) => m.event.text),
      ["young1", "young2", "now"],
    );
    assert.deepEqual(
      s.queued().map((q) => q[1]),
      ["old", "edge"],
    );
    assert.deepEqual(
      s.summaries.map((x) => [x.queued, x.live]),
      [[2, 2]],
    );
    const audit = backfillAudit(s).at(-1);
    assert.equal(audit?.decision, "queued");
    assert.ok(!(audit?.refs ?? "").includes("young1"), "counts only, no text");
  });

  it("at start with only young messages: all answered, nothing for the owner's notice", async () => {
    const s = setup(undefined, { startedAt: NOW });
    s.down({ id: "y", sentAt: ago(5 * MIN), mentionsBot: true });
    const t = trigger(s, () => NOW);
    t.connected();
    await t.done;
    assert.deepEqual(
      s.routed.map((m) => m.event.text),
      ["y"],
    );
    assert.deepEqual(s.queued(), []);
    assert.deepEqual(s.summaries, []);
    assert.equal(backfillAudit(s).at(-1)?.decision, "handled");
  });

  it("a short drop: what it missed is routed live, in order, before newer live messages", async () => {
    const { s, trigger, setNow } = await connectedOnce();
    setNow(at(2 * MIN));
    trigger.disconnected();
    s.down({ id: "m1", sentAt: at(3 * MIN), mentionsBot: true });
    s.down({ id: "m2", sentAt: at(4 * MIN), mentionsBot: true });
    setNow(at(6 * MIN));
    trigger.connected();
    // A live message right after the reconnect waits for the catch-up.
    s.adapter.deliverMessage(team("m3", at(6 * MIN + 1000)));
    const live = s.live();
    await trigger.idle();
    assert.deepEqual(await live, ["routed"]);
    assert.deepEqual(
      s.routed.map((m) => m.event.text),
      ["a", "m1", "m2", "m3"],
    );
    assert.deepEqual(s.queued(), [], "nothing waits in the away list");
    assert.deepEqual(s.summaries, []);
    // Only the team chat's history from its cursor was read again.
    const read = s.adapter.historyReads.filter((r) => r.chat === "team").at(-1);
    assert.equal(read?.since.toISOString(), at(MIN - BACKFILL_OVERLAP_MS).toISOString());
    assert.equal(read?.until.toISOString(), at(6 * MIN).toISOString());
    assert.equal(backfillAudit(s).at(-1)?.decision, "handled");
  });

  it("a long drop: each message by its age, the young answered and the old listed, redeliveries too", async () => {
    // The live evidence: 127 min asleep; the owner pinged 1 min and 30 s before the reconnect.
    const { s, trigger, setNow } = await connectedOnce();
    setNow(at(2 * MIN));
    trigger.disconnected();
    s.down({ id: "x1", sentAt: at(10 * MIN), mentionsBot: true });
    s.down({ id: "ping1", sentAt: at(127 * MIN), mentionsBot: true });
    setNow(at(129 * MIN));
    trigger.connected();
    // Lark redelivers two sent during the drop as live events: the old one queued, the young one answered.
    s.adapter.deliverMessage(team("x2", at(20 * MIN)));
    s.adapter.deliverMessage(team("ping2", at(128.5 * MIN)));
    await s.live();
    await trigger.idle();
    // A message sent after the reconnect is live as usual.
    s.adapter.deliverMessage(team("x3", at(130 * MIN)));
    await s.live();
    assert.deepEqual(
      s.routed.map((m) => m.event.text),
      ["a", "ping1", "ping2", "x3"],
    );
    assert.deepEqual(
      s
        .queued()
        .map((q) => [q[1], q[2]])
        .sort(),
      [
        ["x1", "arrived_while_down"],
        ["x2", "arrived_while_down"],
      ],
    );
    assert.equal(
      s.summaries.reduce((n, x) => n + x.queued, 0),
      2,
    );
  });

  it("a reconnect with no drop reported reads nothing", async () => {
    const { s, trigger } = await connectedOnce();
    const reads = s.adapter.historyReads.length;
    trigger.connected();
    await trigger.idle();
    assert.equal(s.adapter.historyReads.length, reads);
  });
});
