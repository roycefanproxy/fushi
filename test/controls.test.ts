// The controls card (T5): one card at the top of the owner's DM with FUSHI's state and a Stop or Start
// button, sent to the owner by ID on the first start (which records the owner's DM), posted anew at each
// start, a start after the kill switch included (held until then; the card before it retired once the new
// one is out: tokens revoked, unpinned, edited to `replaced`), edited in place on a state change, re-posted
// when it is gone or unpinned; only the owner's click counts, and it goes to the kill switch hooks. Every
// owner notice takes the same by-ID path while the DM is unknown.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import { BACKFILL_OVERLAP_MS, backfill } from "../src/core/adapter/backfill.ts";
import type {
  AdapterEvent,
  Capabilities,
  CardActionEvent,
  OutboundMessage,
} from "../src/core/adapter/contract.ts";
import {
  CONTROLS_HOLD_MAX_MS,
  CONTROLS_MIN_INTERVAL_MS,
  CONTROLS_REPOST_RETRY_MS,
  ControlsCard,
  type ControlsHold,
  type ControlsView,
  controlsStatus,
  type SessionCounts,
  sessionsLine,
} from "../src/core/adapter/controls.ts";
import { Intake, NON_OWNER_CLICK_NOTICE_AT, type OwnerCommands } from "../src/core/adapter/intake.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { OwnerDm } from "../src/core/adapter/owner.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { KillSwitch } from "../src/core/killswitch/index.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import {
  chatCursor,
  controlsCard,
  type Db,
  killSwitchState,
  listInbound,
  openRegistry,
  ownerDmChat,
  setStopped,
} from "../src/core/registry/index.ts";
import { reportControls } from "../src/daemon/console.ts";
import { type AdapterLink, Daemon } from "../src/daemon/lifecycle.ts";
import { daemonStatus, protocolState } from "../src/daemon/status.ts";
import { ManualClock } from "./support/clock.ts";

const NOW = new Date("2026-11-12T10:00:00.000Z");
const HOME = "home";
const OWNER = f("owner");

const acl = aclSchema(["fake"]).parse({
  owner: { id: OWNER, tenantId: f(HOME) },
  chats: [{ id: f("team"), answer: "everyone", mode: "mention" }],
});

type Controls = Extract<OutboundMessage, { form: "controls" }>;

function setup(
  o: {
    capabilities?: Partial<Capabilities>;
    clock?: ManualClock;
    view?: () => ControlsView;
    heldSendsOut?: () => boolean;
  } = {},
) {
  const db: Db = openRegistry(
    join(mkdtempSync(join(tmpdir(), "fushi-controls-")), "registry", "fushi.sqlite"),
  );
  setStopped(db, false, "console", NOW);
  const events: AdapterEvent[] = [];
  const adapter = new FakeAdapter({
    store: new RegistryAdapterStore(db),
    sink: (e) => events.push(e),
    now: () => NOW,
    ...(o.capabilities ? { capabilities: o.capabilities } : {}),
  });
  adapter.addDm("dm", "owner", HOME);
  adapter.addDm("dm-bob", "bob", HOME);
  adapter.addGroup("team", { members: { owner: HOME, bob: HOME } });
  const audit = new AuditLog(db, { now: () => NOW });
  const calls: Array<[string, unknown]> = [];
  const logs: string[] = [];
  let sessions: Partial<SessionCounts> = {};
  /** No adapter running (a limited start, or one stopped). */
  const platform = { down: false };
  const running = () => (platform.down ? undefined : adapter);
  const view = (): ControlsView => {
    if (o.view) return o.view();
    const ks = killSwitchState(db);
    return {
      state: ks.stopped ? "stopped" : "running",
      sessions,
      ...(ks.stopped && ks.changedAt ? { stoppedAt: ks.changedAt } : {}),
    };
  };
  const out = new ChatOut({ adapter: running, acl: () => acl });
  const owner = new OwnerDm({ db, adapter: running, out, acl: () => acl, audit, now: () => NOW });
  /** A fushid process's controls card; a restart makes a new one over the same registry. */
  const start = () =>
    new ControlsCard({
      db,
      adapter: running,
      owner,
      out,
      acl: () => acl,
      view,
      audit,
      now: () => NOW,
      time: (d) => d.toISOString().slice(11, 16),
      log: (m) => logs.push(m),
      ...(o.heldSendsOut ? { heldSendsOut: o.heldSendsOut } : {}),
      ...(o.clock
        ? { clock: () => o.clock?.now ?? 0, setTimer: o.clock.setTimer, clearTimer: o.clock.clearTimer }
        : {}),
    });
  const controls = start();
  const commands: OwnerCommands = {
    command: (i) => calls.push(["command", i.text]),
    // The kill switch hooks, as fushid wires them.
    stopAll: (i) => {
      calls.push(["stopAll", i.via]);
      setStopped(db, true, i.by, new Date("2026-11-12T09:30:00.000Z"));
    },
    startAll: (i) => {
      calls.push(["startAll", i.via]);
      setStopped(db, false, i.by, NOW);
    },
    nonOwnerClicks: (i) => calls.push(["nonOwnerClicks", i]),
    cardClick: (i) => calls.push(["cardClick", i]),
    groupAdded: () => calls.push(["groupAdded", null]),
    outsideMemberJoined: () => calls.push(["outsideMemberJoined", null]),
    arrivedWhileAway: () => calls.push(["arrivedWhileAway", null]),
  };
  const intake = new Intake({
    db,
    audit,
    acl: () => acl,
    adapter: () => adapter,
    router: { route: () => calls.push(["route", null]) },
    commands,
    approvals: { decide: () => calls.push(["approve", null]) },
    ownerDmKnown: () => void controls.ensure(),
    now: () => NOW,
  });
  const live = async () => {
    const outcomes = [];
    for (const e of events.splice(0)) outcomes.push(await intake.handle(e));
    // Let the controls card's own work (started by the intake) finish.
    await controls.refresh();
    return outcomes;
  };
  /** The card's sends and edits, in platform terms. */
  const cards = () =>
    adapter.sent
      .filter((x) => x.message.form === "controls")
      .map((x) => ({ op: x.op, chat: x.chat, id: x.messageId, message: x.message as Controls }));
  let click = 0;
  const clickCard = (by: string, choice: string, tenant = HOME) => {
    const last = cards().at(-1);
    assert.ok(last);
    const event: CardActionEvent = {
      type: "card_action",
      dedupId: f(`click-${++click}`),
      receivedAt: NOW.toISOString(),
      chatId: f(last.chat),
      messageId: f(last.id),
      actorId: by,
      tenantId: f(tenant),
      value: { ...last.message.token, choice },
    };
    return intake.handle(event);
  };
  const ownerDm = (id: string) =>
    adapter.deliverMessage({ id, chat: "dm", sender: "owner", tenant: HOME, text: "hi", sentAt: NOW });
  const audits = (kind: string) =>
    (
      db
        .prepare("SELECT actor, decision, reason FROM audit WHERE kind = ? ORDER BY audit_id")
        .all(kind) as Array<{
        actor: string;
        decision: string;
        reason: string | null;
      }>
    ).map((r) => [r.actor, r.decision, r.reason]);
  return {
    db,
    adapter,
    platform,
    owner,
    start,
    controls,
    intake,
    calls,
    logs,
    live,
    cards,
    clickCard,
    ownerDm,
    audits,
    setSessions: (n: number) => {
      sessions = { working: n };
    },
    setCounts: (c: Partial<SessionCounts>) => {
      sessions = c;
    },
  };
}

describe("controls card", () => {
  it("on the first start sends the card to the owner by ID, records the DM there and pins it", async () => {
    const s = setup();
    assert.equal(ownerDmChat(s.db), undefined);
    await s.controls.ensure();
    const [card, reissued] = s.cards();
    assert.ok(card && reissued);
    // Sent to the owner's ID from the ACL; the chat it landed in is the owner's DM from now on. The card
    // went out with a token for no chat and is re-issued at once, in place, for the chat it landed in.
    assert.deepEqual(
      [card.op, s.adapter.sent.find((x) => x.op === "create")?.to, card.chat],
      ["create", "owner", "dm"],
    );
    assert.deepEqual([reissued.op, reissued.id, s.cards().length], ["edit", card.id, 2]);
    assert.notEqual(reissued.message.token.nonce, card.message.token.nonce);
    assert.equal(ownerDmChat(s.db), f("dm"));
    assert.deepEqual(
      [chatCursor(s.db, f("dm"))?.chatKind, chatCursor(s.db, f("dm"))?.lastMessageId],
      ["dm", f(card.id)],
    );
    assert.deepEqual(
      [card.message.state, card.message.status, card.message.buttons.map((b) => b.choice)],
      ["running", "Running · nothing in progress", ["stop"]],
    );
    assert.deepEqual(s.adapter.pins.get("dm"), [card.id]);
    const rec = controlsCard(s.db);
    assert.deepEqual([rec?.chatId, rec?.messageId, rec?.pinned], [f("dm"), f(card.id), true]);
    assert.deepEqual(s.audits("chat.owner_dm"), [["fushid", "recorded", null]]);
    // The first version's button never counts; the re-issued one's does (the owner's click only).
    const pending: CardActionEvent = {
      type: "card_action",
      dedupId: f("pending-click"),
      receivedAt: NOW.toISOString(),
      chatId: f("dm"),
      messageId: f(card.id),
      actorId: OWNER,
      tenantId: f(HOME),
      value: { ...card.message.token, choice: "stop" },
    };
    assert.equal(await s.intake.handle(pending), "rejected");
    assert.equal(await s.clickCard(OWNER, "stop"), "accepted");
    // The owner's first DM posts nothing new; the next start posts a new card into the DM, pins it and
    // retires this one.
    s.ownerDm("hi");
    await s.live();
    assert.deepEqual(
      s.cards().map((c) => c.op),
      ["create", "edit", "edit"],
    );
    await s.start().ensure();
    const next = s.cards().at(-2);
    assert.ok(next);
    assert.deepEqual(
      s
        .cards()
        .slice(3)
        .map((c) => [c.op, c.id === card.id, c.message.state]),
      [
        ["create", false, "stopped"],
        ["edit", true, "replaced"],
      ],
    );
    assert.deepEqual(s.adapter.pins.get("dm"), [next.id]);
    assert.deepEqual(s.audits("chat.controls_card"), [
      ["fushid", "posted", null],
      ["fushid", "posted", null],
      ["fushid", "replaced", null],
    ]);
    assert.deepEqual(s.audits("chat.owner_dm"), [["fushid", "recorded", null]]);
  });

  it("without sending by ID, waits for the owner's first DM and posts the card there", async () => {
    const s = setup({ capabilities: { dmByPersonId: false } });
    await s.controls.ensure();
    assert.deepEqual(s.cards(), []);
    assert.deepEqual(await s.owner.send({ form: "text", text: "stopped" }), {
      ok: false,
      reason: "owner-dm-unknown",
    });
    s.ownerDm("hi");
    await s.live();
    const [card] = s.cards();
    assert.ok(card);
    assert.deepEqual(
      [card.op, card.chat, s.adapter.sent.find((x) => x.op === "create")?.to],
      ["create", "dm", undefined],
    );
    assert.deepEqual(s.adapter.pins.get("dm"), [card.id]);
    assert.equal(await s.clickCard(OWNER, "stop"), "accepted");
  });

  it("sends an owner notice by ID before any DM, and the next start reads that DM's history", async () => {
    const s = setup();
    const r = await s.owner.send({ form: "text", text: "Stopped. Start on the controls card." });
    assert.ok(r.ok);
    assert.deepEqual([s.adapter.sent.at(-1)?.op, s.adapter.sent.at(-1)?.to], ["create", "owner"]);
    assert.equal(ownerDmChat(s.db), f("dm"));
    // Another notice goes the same way and records nothing new.
    await s.owner.send({ form: "text", text: "2 messages arrived while away" });
    assert.deepEqual(s.audits("chat.owner_dm"), [["fushid", "recorded", null]]);
    // fushid is down; the owner writes in the DM. The next start's history read covers it.
    s.adapter.postWhileDown({
      id: "while-down",
      chat: "dm",
      sender: "owner",
      tenant: HOME,
      text: "are you there?",
      sentAt: new Date(NOW.getTime() + 60_000),
    });
    const summary = await backfill({
      db: s.db,
      acl: () => acl,
      adapter: s.adapter,
      intake: s.intake,
      config: { lookBackMs: 24 * 60 * 60 * 1000, maxPerChat: 50 },
      until: new Date(NOW.getTime() + 120_000),
      now: () => NOW,
    });
    assert.deepEqual(
      s.adapter.historyReads.map((h) => [h.chat, h.chatKind, h.since.toISOString()]),
      [
        ["team", "group", new Date(NOW.getTime() + 120_000 - 24 * 60 * 60 * 1000).toISOString()],
        // From the DM's cursor, less the overlap.
        ["dm", "dm", new Date(NOW.getTime() - BACKFILL_OVERLAP_MS).toISOString()],
      ],
    );
    assert.equal(summary?.queued, 1);
    assert.deepEqual(
      listInbound(s.db, {}, 0, 10).map((m) => [m.chatId, m.text, m.reason]),
      [[f("dm"), "are you there?", "arrived_while_down"]],
    );
  });

  it("edits the same card in place when the state changes, and only then", async () => {
    const s = setup();
    s.ownerDm("hi");
    await s.live();
    await s.controls.refresh();
    assert.equal(s.cards().length, 1);
    s.setSessions(2);
    await s.controls.refresh();
    setStopped(s.db, true, OWNER, new Date("2026-11-12T09:30:00.000Z"));
    await s.controls.refresh();
    const [first, ...edits] = s.cards();
    assert.deepEqual(
      edits.map((c) => [c.op, c.id === first?.id, c.message.status, c.message.buttons.map((b) => b.choice)]),
      [
        ["edit", true, "Running · 2 working", ["stop"]],
        ["edit", true, "Stopped since 09:30", ["start"]],
      ],
    );
    assert.equal(s.adapter.pins.get("dm")?.length, 1);
  });

  it("posts and pins a fresh card when the old one was unpinned or is gone", async () => {
    const s = setup();
    s.ownerDm("hi");
    await s.live();
    const old = s.cards()[0];
    assert.ok(old);
    s.adapter.platformUnpin("dm", old.id);
    await s.controls.ensure();
    const fresh = s
      .cards()
      .filter((c) => c.op === "create")
      .at(-1);
    assert.ok(fresh);
    assert.notEqual(fresh.id, old.id);
    assert.deepEqual(s.adapter.pins.get("dm"), [fresh.id]);
    assert.equal(controlsCard(s.db)?.messageId, f(fresh.id));
    // A pin list that fails keeps the card rather than posting a second one.
    s.adapter.failPins.add("dm");
    await s.controls.ensure();
    assert.deepEqual(
      s.cards().map((c) => [c.op, c.id === old.id ? "old" : "fresh", c.message.state]),
      [
        ["create", "old", "running"],
        ["create", "fresh", "running"],
        ["edit", "old", "replaced"],
        ["edit", "fresh", "running"],
      ],
    );
  });

  it("goes to the kill switch hooks on the owner's click, each button once", async () => {
    const s = setup();
    s.ownerDm("hi");
    await s.live();
    // The card offers only Stop while running.
    assert.equal(await s.clickCard(OWNER, "start"), "rejected");
    assert.equal(await s.clickCard(OWNER, "stop"), "accepted");
    assert.deepEqual(
      s.calls.filter(([k]) => k === "stopAll" || k === "startAll"),
      [["stopAll", "controls_card"]],
    );
    // The same token again is spent.
    const card = s.cards().at(-1);
    assert.ok(card);
    await s.controls.refresh();
    const stopped = s.cards().at(-1);
    assert.deepEqual(
      [stopped?.op, stopped?.message.status, stopped?.message.buttons.map((b) => b.choice)],
      ["edit", "Stopped since 09:30", ["start"]],
    );
    assert.equal(await s.clickCard(OWNER, "start"), "accepted");
    await s.controls.refresh();
    assert.deepEqual(
      s.calls.filter(([k]) => k === "stopAll" || k === "startAll"),
      [
        ["stopAll", "controls_card"],
        ["startAll", "controls_card"],
      ],
    );
    assert.equal(s.cards().at(-1)?.message.state, "running");
    assert.deepEqual(
      s.audits("chat.card_click").map((r) => [r[1], r[2]]),
      [
        ["rejected", "choice-not-offered"],
        ["accepted", null],
        ["accepted", null],
      ],
    );
    // An old version's token no longer works once used.
    const stale: CardActionEvent = {
      type: "card_action",
      dedupId: f("stale"),
      receivedAt: NOW.toISOString(),
      chatId: f(card.chat),
      messageId: f(card.id),
      actorId: OWNER,
      tenantId: f(HOME),
      value: { ...card.message.token, choice: "stop" },
    };
    assert.equal(await s.intake.handle(stale), "rejected");
  });

  it("ignores and audits anyone else's click, and tells the owner once when it keeps happening", async () => {
    const s = setup();
    s.ownerDm("hi");
    await s.live();
    for (let i = 0; i < NON_OWNER_CLICK_NOTICE_AT + 2; i++) {
      assert.equal(await s.clickCard(f("bob"), "stop"), "ignored");
    }
    // The owner's own ID from another tenant doesn't count either.
    assert.equal(await s.clickCard(OWNER, "stop", "elsewhere"), "ignored");
    assert.deepEqual(
      s.calls.filter(([k]) => k === "stopAll" || k === "nonOwnerClicks"),
      [["nonOwnerClicks", { actorId: f("bob"), count: NON_OWNER_CLICK_NOTICE_AT, via: "card" }]],
    );
    assert.equal(
      s.audits("chat.card_click").filter((r) => r[1] === "ignored" && r[2] === "not-owner").length,
      NON_OWNER_CLICK_NOTICE_AT + 3,
    );
    // Bot-menu clicks are ignored as `no-menu` and count toward nothing.
    const menu = (n: number): AdapterEvent => ({
      type: "bot_menu",
      dedupId: f(`menu-${n}`),
      receivedAt: NOW.toISOString(),
      actorId: f("carol"),
      tenantId: f(HOME),
      key: "fushi_stop",
    });
    for (let i = 0; i < NON_OWNER_CLICK_NOTICE_AT; i++)
      assert.equal(await s.intake.handle(menu(i)), "ignored");
    assert.equal(s.calls.filter(([k]) => k === "nonOwnerClicks").length, 1);
  });

  it("is not posted without card buttons, and the status line names each state", async () => {
    const s = setup();
    const plain = new FakeAdapter({
      store: new RegistryAdapterStore(s.db),
      sink: () => {},
      capabilities: { cardButtons: false },
    });
    const plainOut = new ChatOut({ adapter: () => plain, acl: () => acl });
    const controls = new ControlsCard({
      db: s.db,
      adapter: () => plain,
      owner: new OwnerDm({ db: s.db, adapter: () => plain, out: plainOut, acl: () => acl }),
      out: plainOut,
      acl: () => acl,
      view: () => ({ state: "running" }),
    });
    s.ownerDm("hi");
    await s.live();
    await controls.ensure();
    assert.deepEqual(plain.sent, []);
    const t = (d: Date) => d.toISOString().slice(11, 16);
    assert.equal(controlsStatus({ state: "running" }, t), "Running · nothing in progress");
    assert.equal(
      controlsStatus({ state: "running", sessions: { working: 1, warm: 2 } }, t),
      "Running · 1 working · 2 warm",
    );
    assert.equal(
      controlsStatus({ state: "running", sessions: { working: 1, waiting: 1, warm: 0 } }, t),
      "Running · 1 working · 1 waiting for you",
    );
    assert.equal(sessionsLine({ working: 0, waiting: 0, warm: 3 }), "3 warm");
    assert.equal(sessionsLine({ working: 0, waiting: 2, warm: 0 }), "2 waiting for you");
    assert.equal(sessionsLine({ working: 0, waiting: 0, warm: 0 }), "nothing in progress");
    assert.equal(
      controlsStatus({ state: "replaced", replacedAt: "2026-11-12T08:05:00.000Z" }, t),
      "Replaced by a newer card · 08:05",
    );
    assert.equal(
      controlsStatus({ state: "stopped", stoppedAt: "2026-11-12T08:05:00.000Z" }, t),
      "Stopped since 08:05",
    );
    assert.equal(controlsStatus({ state: "limited" }, t), "Limited start: console only");
    assert.equal(controlsStatus({ state: "adapter_disconnected" }, t), "Chat adapter disconnected");
  });
});

describe("controls card as a view of the daemon's status", () => {
  const ops = (s: ReturnType<typeof setup>) =>
    s.cards().map((c) => [c.op, c.message.status, c.message.buttons.map((b) => b.choice)]);

  it("coalesces changes into one edit per interval, and edits nothing when nothing changed", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    s.ownerDm("hi");
    await s.live();
    assert.equal(s.cards().length, 1);
    // Three session count changes in a burst: one edit, CONTROLS_MIN_INTERVAL_MS after the last write.
    for (const n of [1, 2, 3]) {
      s.setSessions(n);
      s.controls.changed();
    }
    assert.deepEqual(clock.pending, [CONTROLS_MIN_INTERVAL_MS]);
    await clock.advance(CONTROLS_MIN_INTERVAL_MS - 1);
    assert.equal(s.cards().length, 1);
    await clock.advance(1);
    assert.deepEqual(ops(s).slice(1), [["edit", "Running · 3 working", ["stop"]]]);
    // A change that changes nothing shown (2 → 3 → back to 3) edits nothing.
    s.setSessions(2);
    s.controls.changed();
    s.setSessions(3);
    await clock.advance(60_000);
    s.controls.changed();
    await clock.advance(60_000);
    assert.equal(s.cards().length, 2);
    // Long after the last write, a change is edited at once.
    s.setSessions(4);
    s.controls.changed();
    assert.deepEqual(clock.pending, [0]);
    await clock.advance(0);
    assert.equal(s.cards().at(-1)?.message.status, "Running · 4 working");
  });

  it("waits out the adapter's own edit interval when it is longer", async () => {
    const clock = new ManualClock();
    const s = setup({ clock, capabilities: { editInPlace: { minIntervalMs: 8_000, maxEdits: null } } });
    s.ownerDm("hi");
    await s.live();
    s.setSessions(1);
    s.controls.changed();
    assert.deepEqual(clock.pending, [8_000]);
  });

  it("follows the lifecycle: posted while limited, edited to running, disconnects, the kill switch, sessions", async () => {
    const clock = new ManualClock();
    let secrets = new Map<string, string>();
    const links: AdapterLink[] = [];
    const seenWhileStarting: string[] = [];
    let working = 0;
    let daemon: Daemon | undefined;
    let db: Db | undefined;
    const view = (): ControlsView => {
      const ks = killSwitchState(db as Db);
      return {
        state: protocolState(ks.stopped, (daemon as Daemon).snapshot()),
        sessions: { working },
        ...(ks.stopped && ks.changedAt ? { stoppedAt: ks.changedAt } : {}),
      };
    };
    const s = setup({ clock, view });
    db = s.db;
    daemon = new Daemon({
      console: { start: async () => {}, stop: async () => {} },
      loadSecrets: () => secrets,
      adapters: [
        {
          name: "fake",
          requiredSecrets: ["BOT"],
          create: (_secrets, link) => {
            links.push(link);
            return {
              start: async () => {
                // The adapter's first connection, inside its start: the card's view already sees it.
                link.connected();
                seenWhileStarting.push(view().state);
              },
              stop: async () => {},
            };
          },
        },
      ],
    });
    const hub = new EventHub(s.db, { now: () => NOW });
    const killSwitch = new KillSwitch({
      db: s.db,
      hub,
      now: () => NOW,
      status: () =>
        daemonStatus({
          serverVersion: "0.0.0",
          persona: "test",
          startedAt: NOW,
          db: s.db,
          snapshot: () => (daemon as Daemon).snapshot(),
        }),
    });
    const off = reportControls({ hub, killSwitch }, daemon, s.controls);
    // A limited start (no bot secret yet); the card goes out showing it.
    await daemon.start();
    await clock.advance(0);
    assert.deepEqual(ops(s), [
      ["create", "Limited start: console only", ["stop"]],
      ["edit", "Limited start: console only", ["stop"]],
    ]);
    // The secret is set and the adapter connects: the same card shows running.
    secrets = new Map([["BOT", "x"]]);
    await daemon.secretsChanged();
    assert.deepEqual(seenWhileStarting, ["running"]);
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    assert.deepEqual(ops(s).slice(2), [["edit", "Running · nothing in progress", ["stop"]]]);
    const link = links[0];
    assert.ok(link);
    link.disconnected("dropped");
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    link.connected();
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    // A drop and reconnect inside one interval: nothing to show.
    link.disconnected("dropped");
    link.connected();
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    killSwitch.stop(OWNER);
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    killSwitch.start(OWNER);
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    // Sessions start: their `session.updated` events change the count, coalesced into one edit.
    for (const id of ["s1", "s2"]) {
      working++;
      hub.publish("session.updated", {
        session: {
          sessionId: id,
          chatId: f("team"),
          episodeId: `e-${id}`,
          profile: "group",
          status: "active",
          turn: "idle",
          label: id,
          outsideContent: false,
          updatedAt: NOW.toISOString(),
        },
      });
    }
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    assert.deepEqual(ops(s).slice(3), [
      ["edit", "Chat adapter disconnected", ["stop"]],
      ["edit", "Running · nothing in progress", ["stop"]],
      ["edit", "Stopped since 10:00", ["start"]],
      ["edit", "Running · nothing in progress", ["stop"]],
      ["edit", "Running · 2 working", ["stop"]],
    ]);
    assert.equal(new Set(s.cards().map((c) => c.id)).size, 1);
    // A clean shutdown marks the card down; nothing edits it after that.
    await s.controls.shutdown();
    assert.deepEqual(ops(s).at(-1), ["edit", "Down (shutdown at 10:00)", []]);
    assert.equal(s.cards().at(-1)?.message.state, "down");
    link.disconnected("stopping");
    await daemon.stop();
    await clock.advance(60_000);
    assert.equal(s.cards().at(-1)?.message.state, "down");
    assert.deepEqual(clock.pending, []);
    off();
  });

  it("marks the card down at shutdown after waiting out the adapter's edit interval, if the deadline allows", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    s.ownerDm("hi");
    await s.live();
    // The card was written just now: the fake adapter allows an edit a second later.
    const done = s.controls.shutdown(3_000);
    await clock.advance(999);
    assert.equal(s.cards().length, 1);
    await clock.advance(1);
    await done;
    assert.deepEqual(ops(s).at(-1), ["edit", "Down (shutdown at 10:00)", []]);
    // A later start posts a new card with its button, and the down one says it was replaced.
    await s.start().ensure();
    assert.deepEqual(ops(s).slice(-2), [
      ["create", "Running · nothing in progress", ["stop"]],
      ["edit", "Replaced by a newer card · 10:00", []],
    ]);

    // With a deadline shorter than the adapter's interval, the card is left as it is.
    const slow = setup({ clock, capabilities: { editInPlace: { minIntervalMs: 8_000, maxEdits: null } } });
    slow.ownerDm("hi");
    await slow.live();
    const late = slow.controls.shutdown(3_000);
    await clock.advance(3_000);
    await late;
    assert.equal(slow.cards().length, 1);
    assert.match(slow.logs.join("\n"), /not marked down: no time left before the deadline/);
  });

  it("an upgrade's switch marks the card down for the upgrade, not a plain shutdown (walkthrough a 7)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    s.ownerDm("hi");
    await s.live();
    await clock.advance(1_000);
    await s.controls.shutdown(3_000, "upgrade to v0.3.0");
    assert.deepEqual(ops(s).at(-1), ["edit", "Down (upgrade to v0.3.0, 10:00)", []]);
  });

  it("makes the card the DM's top notice where the adapter offers it, and pins it where that is refused", async () => {
    const s = setup({ capabilities: { topNotice: true } });
    await s.controls.ensure();
    const card = s.cards()[0];
    assert.ok(card);
    assert.equal(s.adapter.topNotices.get("dm"), card.id);
    assert.equal(s.adapter.pins.get("dm"), undefined);
    assert.equal(controlsCard(s.db)?.placement, "top_notice");
    assert.deepEqual(
      (
        s.db.prepare("SELECT refs FROM audit WHERE kind = 'chat.controls_card'").all() as Array<{
          refs: string;
        }>
      ).map((r) => JSON.parse(r.refs).placement),
      ["top_notice"],
    );
    // A reconnection within the run puts it again (it can't be read back).
    s.adapter.topNotices.clear();
    await s.controls.ensure();
    assert.equal(s.adapter.topNotices.get("dm"), card.id);
    // The next start's card takes the top notice; where that is refused, the new card is pinned.
    await s.start().ensure();
    const creates = () => s.cards().filter((c) => c.op === "create");
    assert.equal(s.adapter.topNotices.get("dm"), creates()[1]?.id);
    s.adapter.refuseTopNotice.add("dm");
    await s.start().ensure();
    assert.deepEqual(s.adapter.pins.get("dm"), [creates()[2]?.id]);
    assert.deepEqual([controlsCard(s.db)?.placement, controlsCard(s.db)?.pinned], ["pin", true]);
    assert.equal(creates().length, 3);
    assert.match(s.logs.join("\n"), /top notice refused, pinning instead/);
  });
});

describe("controls card: a new card at each start", () => {
  const creates = (s: ReturnType<typeof setup>) => s.cards().filter((c) => c.op === "create");
  /** Unused, unexpired controls tokens on any message but the current card's (or on none). */
  const liveTokensOffCard = (s: ReturnType<typeof setup>) =>
    (
      s.db
        .prepare(
          `SELECT count(*) AS n FROM card_tokens WHERE purpose = 'controls' AND used_at IS NULL
             AND expires_at > ? AND (message_id IS NULL OR message_id <> ?)`,
        )
        .get(NOW.toISOString(), controlsCard(s.db)?.messageId ?? "") as { n: number }
    ).n;

  it("posts a new card at each start, makes it the top notice and records only it", async () => {
    const s = setup({ capabilities: { topNotice: true } });
    for (let i = 0; i < 3; i++) await s.start().ensure();
    const [a, b, c] = creates(s);
    assert.ok(a && b && c);
    assert.equal(new Set([a.id, b.id, c.id]).size, 3);
    assert.equal(s.adapter.topNotices.get("dm"), c.id);
    assert.deepEqual([controlsCard(s.db)?.messageId, controlsCard(s.db)?.placement], [f(c.id), "top_notice"]);
    assert.equal((s.db.prepare("SELECT count(*) AS n FROM controls_card").get() as { n: number }).n, 1);
    assert.equal(liveTokensOffCard(s), 0);
    // Each card before is edited once, to the muted replaced line.
    const replaced = s.cards().filter((x) => x.op === "edit" && x.message.state === "replaced");
    assert.deepEqual(
      replaced.map((x) => [x.id, x.message.status, x.message.buttons]),
      [
        [a.id, "Replaced by a newer card · 10:00", []],
        [b.id, "Replaced by a newer card · 10:00", []],
      ],
    );
    // Within one run, a state change still edits the current card in place.
    s.setCounts({ working: 1, warm: 2 });
    const run = s.start();
    await run.ensure();
    const current = creates(s).at(-1);
    s.setCounts({ working: 1, waiting: 1, warm: 1 });
    await run.refresh();
    assert.deepEqual(
      [s.cards().at(-1)?.op, s.cards().at(-1)?.id === current?.id, s.cards().at(-1)?.message.status],
      ["edit", true, "Running · 1 working · 1 waiting for you · 1 warm"],
    );
  });

  it("rejects and audits a click on the previous card's buttons", async () => {
    const s = setup();
    await s.start().ensure();
    const old = s.cards().at(-1);
    assert.ok(old);
    await s.start().ensure();
    const click: CardActionEvent = {
      type: "card_action",
      dedupId: f("old-click"),
      receivedAt: NOW.toISOString(),
      chatId: f(old.chat),
      messageId: f(old.id),
      actorId: OWNER,
      tenantId: f(HOME),
      value: { ...old.message.token, choice: "stop" },
    };
    assert.equal(await s.intake.handle(click), "rejected");
    assert.deepEqual(s.audits("chat.card_click"), [[OWNER, "rejected", "replaced"]]);
    assert.deepEqual(
      s.calls.filter(([k]) => k === "stopAll"),
      [],
    );
    // The new card's button works.
    assert.notEqual(s.cards().at(-2)?.id, old.id);
    const fresh = creates(s).at(-1);
    assert.ok(fresh);
    assert.equal(
      await s.intake.handle({
        ...click,
        dedupId: f("new-click"),
        messageId: f(fresh.id),
        value: { ...fresh.message.token, choice: "stop" },
      }),
      "accepted",
    );
  });

  it("unpins the previous card where the pin fallback held it", async () => {
    const s = setup();
    await s.start().ensure();
    const old = creates(s)[0];
    assert.deepEqual(s.adapter.pins.get("dm"), [old?.id]);
    await s.start().ensure();
    const fresh = creates(s)[1];
    assert.deepEqual(s.adapter.pins.get("dm"), [fresh?.id]);
  });

  it("logs failures retiring the previous card once, and they don't hold the start", async () => {
    const s = setup();
    await s.start().ensure();
    const old = creates(s)[0];
    assert.ok(old);
    s.adapter.failUnpin = true;
    s.adapter.failEdits.add(old.id);
    await s.start().ensure();
    const fresh = creates(s)[1];
    assert.ok(fresh);
    assert.equal(controlsCard(s.db)?.messageId, f(fresh.id));
    assert.deepEqual(s.adapter.pins.get("dm"), [fresh.id, old.id]);
    const lines = s.logs.filter((l) => l.includes("previous card"));
    assert.equal(lines.length, 1);
    assert.match(
      lines[0] ?? "",
      /not unpinned: unpin timed out; not marked replaced: failed: edit timed out/,
    );
    // Its tokens are revoked all the same.
    assert.equal(liveTokensOffCard(s), 0);
    const refs = (
      s.db
        .prepare("SELECT refs FROM audit WHERE kind = 'chat.controls_card' AND decision = 'replaced'")
        .get() as {
        refs: string;
      }
    ).refs;
    assert.deepEqual(JSON.parse(refs), {
      chatId: f("dm"),
      messageId: f(old.id),
      by: f(fresh.id),
      unpinned: false,
      edited: false,
    });
  });

  it("audits nothing once the registry has closed (a send can outlast the shutdown's last step)", async () => {
    const s = setup();
    await s.start().ensure();
    assert.ok(creates(s)[0]);
    // The registry closes while the platform unpins the card before; the new card is out by then.
    const unpin = s.adapter.unpin.bind(s.adapter);
    s.adapter.unpin = async (chatId, messageId) => {
      await unpin(chatId, messageId);
      s.db.close();
    };
    await s.start().ensure();
    assert.ok(creates(s)[1]);
    // The retire's edit fails on the closed registry and is logged; its audit is skipped, not thrown.
    assert.match(s.logs.join("\n"), /previous card .+: not marked replaced: /);
    assert.deepEqual(
      s.logs.filter((l) => l.startsWith("controls card: failed:")),
      [],
    );
  });
});

describe("controls card: a fresh card at a start after the kill switch", () => {
  const creates = (s: ReturnType<typeof setup>) => s.cards().filter((c) => c.op === "create");
  const ops = (s: ReturnType<typeof setup>, from = 0) =>
    s
      .cards()
      .slice(from)
      .map((c) => [c.op, c.id, c.message.status, c.message.buttons.map((b) => b.choice)]);
  const STOPPED_AT = new Date("2026-11-12T09:30:00.000Z");
  const REPLACED = "Replaced by a newer card · 10:00";
  /** The kill switch as fushid wires it: the flag, then the card's own listener. */
  const stop = (s: ReturnType<typeof setup>) => {
    setStopped(s.db, true, OWNER, STOPPED_AT);
    s.controls.changed();
  };
  /** A start in fushid's order: the owner commands' hold first, then the card's own listener. */
  const start = (s: ReturnType<typeof setup>): ControlsHold => {
    setStopped(s.db, false, OWNER, NOW);
    const held = s.controls.hold();
    s.controls.changed();
    return held;
  };
  /** The first card, posted at t=0, and stopped: edited at t=CONTROLS_MIN_INTERVAL_MS. */
  const stoppedCard = async (s: ReturnType<typeof setup>, clock: ManualClock) => {
    s.ownerDm("hi");
    await s.live();
    const [a] = creates(s);
    assert.ok(a);
    stop(s);
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    assert.deepEqual(ops(s, 1), [["edit", a.id, "Stopped since 09:30", ["start"]]]);
    return a;
  };

  it("holds the card about to be replaced, then posts a fresh one and retires it", async () => {
    const clock = new ManualClock();
    const s = setup({ clock, capabilities: { topNotice: true } });
    const a = await stoppedCard(s, clock);
    await clock.advance(60_000);
    // The start's own change, which would edit the old card to "Running", comes after the hold: only noted.
    // The one timer is the hold's limit.
    const held = start(s);
    assert.deepEqual(clock.pending, [CONTROLS_HOLD_MAX_MS]);
    // Until the repost nothing edits, re-places or renews the old card.
    s.setSessions(1);
    s.controls.changed();
    assert.deepEqual(clock.pending, [CONTROLS_HOLD_MAX_MS]);
    await s.controls.refresh();
    await s.controls.ensure();
    assert.equal(s.cards().length, 2);
    await s.controls.repost(held);
    const b = creates(s)[1];
    assert.ok(b);
    assert.deepEqual(ops(s, 2), [
      ["create", b.id, "Running · 1 working", ["stop"]],
      ["edit", a.id, REPLACED, []],
    ]);
    // The fresh card shows what changed while held: no edit left waiting, and the hold's limit is gone.
    assert.deepEqual(clock.pending, []);
    assert.equal(s.adapter.topNotices.get("dm"), b.id);
    assert.deepEqual([controlsCard(s.db)?.messageId, controlsCard(s.db)?.placement], [f(b.id), "top_notice"]);
    assert.deepEqual(
      s.audits("chat.controls_card").map((r) => r[1]),
      ["posted", "posted", "replaced"],
    );
    // The old card's Start no longer counts; the fresh card's Stop does.
    const oldClick: CardActionEvent = {
      type: "card_action",
      dedupId: f("old-start"),
      receivedAt: NOW.toISOString(),
      chatId: f(a.chat),
      messageId: f(a.id),
      actorId: OWNER,
      tenantId: f(HOME),
      value: { ...(s.cards()[1]?.message.token as Controls["token"]), choice: "start" },
    };
    assert.equal(await s.intake.handle(oldClick), "rejected");
    assert.equal(
      await s.intake.handle({
        ...oldClick,
        dedupId: f("fresh-stop"),
        messageId: f(b.id),
        value: { ...b.message.token, choice: "stop" },
      }),
      "accepted",
    );
    // After the repost the hold is over: a change edits the fresh card in place.
    s.setSessions(2);
    s.controls.changed();
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    assert.deepEqual(ops(s).at(-1), ["edit", b.id, "Stopped since 09:30", ["start"]]);
  });

  it("waits out the adapter's edit interval before marking the card it just wrote replaced", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    // A start right after the stop's edit: the fresh card goes out at once, the old card's edit a second on.
    const done = s.controls.repost(start(s));
    await clock.advance(0);
    const b = creates(s)[1];
    assert.ok(b);
    assert.deepEqual(clock.pending, [1_000, CONTROLS_HOLD_MAX_MS]);
    assert.equal(s.cards().at(-1)?.id, b.id);
    await clock.advance(999);
    assert.equal(s.cards().at(-1)?.id, b.id);
    await clock.advance(1);
    await done;
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, REPLACED, []]);
    assert.deepEqual(clock.pending, []);
  });

  it("posts one fresh card per start through quick stops and starts, retiring each one before", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    s.ownerDm("hi");
    await s.live();
    await clock.advance(60_000);
    // stop, start, stop, start before the card's work runs: two holds, two reposts.
    stop(s);
    const first = start(s);
    stop(s);
    const second = start(s);
    const both = Promise.all([s.controls.repost(first), s.controls.repost(second)]);
    // The second fresh card retires the first a second after posting it.
    await clock.advance(1_000);
    await both;
    const [a, b, c] = creates(s);
    assert.ok(a && b && c);
    assert.equal(creates(s).length, 3);
    const replaced = s.cards().filter((x) => x.op === "edit" && x.message.state === "replaced");
    assert.deepEqual(
      replaced.map((x) => x.id),
      [a.id, b.id],
    );
    // No edit to "Running" or "Stopped" reached a card about to be replaced.
    assert.deepEqual(
      s
        .cards()
        .filter((x) => x.op === "edit" && x.message.state !== "replaced")
        .map((x) => x.id),
      [],
    );
    assert.equal(controlsCard(s.db)?.messageId, f(c.id));
    assert.deepEqual(s.adapter.pins.get("dm"), [c.id]);
    assert.deepEqual(clock.pending, []);
  });

  it("a stop just after a start's fresh card edits that card in place once its interval has passed", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    await clock.advance(60_000);
    await s.controls.repost(start(s));
    const b = creates(s)[1];
    assert.ok(b);
    // Stop again a second later: no card is posted, and the fresh one shows it 5 s after its post.
    await clock.advance(1_000);
    stop(s);
    assert.deepEqual(clock.pending, [CONTROLS_MIN_INTERVAL_MS - 1_000]);
    await clock.advance(CONTROLS_MIN_INTERVAL_MS - 1_001);
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, REPLACED, []]);
    await clock.advance(1);
    assert.deepEqual(ops(s).at(-1), ["edit", b.id, "Stopped since 09:30", ["start"]]);
    assert.equal(creates(s).length, 2);
  });

  it("a change while the platform takes the fresh card is edited on only after the interval since its post (A)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    await clock.advance(60_000);
    // A session starts just as the platform takes the fresh card, before the card's post is recorded.
    const send = s.adapter.send.bind(s.adapter);
    s.adapter.send = async (target, message, options) => {
      const sent = await send(target, message, options);
      if (message.form === "controls") {
        s.setSessions(1);
        s.controls.changed();
      }
      return sent;
    };
    await s.controls.repost(start(s));
    const b = creates(s)[1];
    assert.ok(b);
    assert.deepEqual(ops(s, 2), [
      ["create", b.id, "Running · nothing in progress", ["stop"]],
      ["edit", a.id, REPLACED, []],
    ]);
    assert.deepEqual(clock.pending, [CONTROLS_MIN_INTERVAL_MS]);
    await clock.advance(CONTROLS_MIN_INTERVAL_MS - 1);
    assert.equal(s.cards().length, 4);
    await clock.advance(1);
    assert.deepEqual(ops(s).at(-1), ["edit", b.id, "Running · 1 working", ["stop"]]);
  });

  it("a coalesced edit due just after a fresh card's post waits for that card's interval (A)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    s.ownerDm("hi");
    await s.live();
    const [a] = creates(s);
    assert.ok(a);
    await clock.advance(60_000);
    // A change is due now; before its edit runs, a reconnection finds the card unpinned and posts another.
    s.setSessions(1);
    s.controls.changed();
    assert.deepEqual(clock.pending, [0]);
    s.adapter.platformUnpin("dm", a.id);
    await s.controls.ensure();
    const b = creates(s)[1];
    assert.ok(b);
    // Another change before the due edit runs: it waits for the interval since the new card's post.
    s.setSessions(2);
    s.controls.changed();
    await clock.advance(0);
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, REPLACED, []]);
    assert.deepEqual(clock.pending, [CONTROLS_MIN_INTERVAL_MS]);
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    assert.deepEqual(ops(s).at(-1), ["edit", b.id, "Running · 2 working", ["stop"]]);
  });

  it("a retire after a repost that couldn't post still waits out the interval since the card's last edit (B)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    // A start 100 ms after the stop's edit, with no adapter running (a limited start): nothing is posted.
    await clock.advance(100);
    s.platform.down = true;
    await s.controls.repost(start(s));
    assert.equal(s.cards().length, 2);
    // 200 ms on the adapter is back and its connection posts the card; the old card's edit waits until a
    // second after the stop's.
    await clock.advance(200);
    s.platform.down = false;
    const ensured = s.controls.ensure();
    await clock.advance(0);
    const b = creates(s)[1];
    assert.ok(b);
    assert.deepEqual(ops(s, 2), [["create", b.id, "Running · nothing in progress", ["stop"]]]);
    await clock.advance(699);
    assert.equal(s.cards().length, 3);
    await clock.advance(1);
    await ensured;
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, REPLACED, []]);
  });

  it("a start that holds the card while a reconnection reads the pin list: only the repost posts (C)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    s.ownerDm("hi");
    await s.live();
    await clock.advance(60_000);
    // The card was unpinned on the platform, and the start comes while the reconnection reads the pin list.
    const [a] = creates(s);
    assert.ok(a);
    s.adapter.platformUnpin("dm", a.id);
    let held: ControlsHold | undefined;
    const list = s.adapter.pinnedMessages.bind(s.adapter);
    s.adapter.pinnedMessages = async (chatId) => {
      const pinned = await list(chatId);
      held ??= start(s);
      return pinned;
    };
    await s.controls.ensure();
    assert.ok(held);
    assert.equal(creates(s).length, 1);
    await s.controls.repost(held);
    const b = creates(s)[1];
    assert.ok(b);
    assert.equal(creates(s).length, 2);
    assert.deepEqual(s.adapter.pins.get("dm"), [b.id]);
  });

  it("when the platform fails the fresh card, shows the state on the card before and tries once more (D)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    // 100 ms after the stop's edit, a start; the platform times out on the fresh card.
    await clock.advance(100);
    s.adapter.failSends.add("controls");
    const done = s.controls.repost(start(s));
    // The card before still says Stopped, with Start: it shows FUSHI running, with Stop, once the adapter's
    // interval since the stop's edit has passed.
    await clock.advance(899);
    assert.equal(s.cards().length, 2);
    await clock.advance(1);
    await done;
    assert.deepEqual(ops(s, 2), [["edit", a.id, "Running · nothing in progress", ["stop"]]]);
    assert.match(s.logs.join("\n"), /controls card: not posted: failed: send timed out/);
    // It stays the card: recorded, its Stop the live button, and a change edits it in place.
    assert.equal(controlsCard(s.db)?.messageId, f(a.id));
    assert.deepEqual(clock.pending, [CONTROLS_REPOST_RETRY_MS]);
    s.setSessions(1);
    s.controls.changed();
    await clock.advance(CONTROLS_MIN_INTERVAL_MS);
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, "Running · 1 working", ["stop"]]);
    // The platform is back: the one more try posts the fresh card and retires the one before.
    s.adapter.failSends.clear();
    await clock.advance(CONTROLS_REPOST_RETRY_MS - CONTROLS_MIN_INTERVAL_MS);
    const b = creates(s)[1];
    assert.ok(b);
    assert.deepEqual(ops(s, 4), [
      ["create", b.id, "Running · 1 working", ["stop"]],
      ["edit", a.id, REPLACED, []],
    ]);
    assert.equal(controlsCard(s.db)?.messageId, f(b.id));
    // Exactly one fresh card for the one start; nothing more is tried.
    await s.controls.ensure();
    assert.equal(creates(s).length, 2);
    assert.deepEqual(clock.pending, []);
  });

  it("when the one more try fails too, the card before stays the card, showing the state (D)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    await clock.advance(60_000);
    s.adapter.failSends.add("controls");
    await s.controls.repost(start(s));
    assert.deepEqual(ops(s, 2), [["edit", a.id, "Running · nothing in progress", ["stop"]]]);
    await clock.advance(CONTROLS_REPOST_RETRY_MS);
    assert.equal(creates(s).length, 1);
    assert.match(s.logs.at(-1) ?? "", /no fresh card after one more try: the card before stays/);
    assert.deepEqual(clock.pending, []);
    // A reconnection keeps it (still pinned) and renews it in place.
    s.adapter.failSends.clear();
    await s.controls.ensure();
    assert.equal(creates(s).length, 1);
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, "Running · nothing in progress", ["stop"]]);
  });

  it("a hold its repost doesn't end in time ends by itself; the late repost ends only its own (E)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    // A start whose repost doesn't come (the owner commands' queue busy): the card shows it after the limit.
    const first = start(s);
    await clock.advance(CONTROLS_HOLD_MAX_MS - 1);
    assert.equal(s.cards().length, 2);
    await clock.advance(1);
    assert.deepEqual(ops(s, 2), [["edit", a.id, "Running · nothing in progress", ["stop"]]]);
    assert.match(s.logs.join("\n"), /no fresh card within the hold's limit: the card is edited in place/);
    // Another stop and start hold it again; then the first repost comes at last.
    stop(s);
    const second = start(s);
    const late = s.controls.repost(first);
    await clock.advance(1_000);
    await late;
    const b = creates(s)[1];
    assert.ok(b);
    assert.deepEqual(ops(s, 3), [
      ["create", b.id, "Running · nothing in progress", ["stop"]],
      ["edit", a.id, REPLACED, []],
    ]);
    // The late repost ended only its own hold, which had ended already: the second start still holds.
    s.setSessions(1);
    s.controls.changed();
    assert.deepEqual(clock.pending, [CONTROLS_HOLD_MAX_MS - 1_000]);
    await clock.advance(1_000);
    await s.controls.repost(second);
    assert.equal(creates(s).length, 3);
    assert.deepEqual(clock.pending, []);
  });

  it("logs the hold's limit only once no other hold is left (E)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    const limit = () => s.logs.filter((l) => l.includes("hold's limit")).length;
    // Two starts a second apart, neither reposted.
    start(s);
    await clock.advance(1_000);
    stop(s);
    start(s);
    // The first hold ends; the second still holds the card: nothing is edited or logged.
    await clock.advance(CONTROLS_HOLD_MAX_MS - 1_000);
    assert.equal(limit(), 0);
    assert.equal(s.cards().length, 2);
    await clock.advance(1_000);
    assert.equal(limit(), 1);
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, "Running · nothing in progress", ["stop"]]);
  });

  it("a stop before the one more try: the try posts nothing (D)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    await clock.advance(60_000);
    s.adapter.failSends.add("controls");
    await s.controls.repost(start(s));
    assert.deepEqual(ops(s, 2), [["edit", a.id, "Running · nothing in progress", ["stop"]]]);
    // The owner stops FUSHI again 10 s on; the platform is back when the try comes.
    await clock.advance(10_000);
    stop(s);
    s.adapter.failSends.clear();
    await clock.advance(CONTROLS_REPOST_RETRY_MS);
    assert.equal(creates(s).length, 1);
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, "Stopped since 09:30", ["start"]]);
  });

  it("a fresh card whose send ends after the shutdown began: no interval wait, and it is audited", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    await stoppedCard(s, clock);
    // The platform is slow to take the fresh card, and the shutdown begins meanwhile.
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = s.adapter.send.bind(s.adapter);
    s.adapter.send = async (target, message, options) => {
      if (message.form === "controls") await slow;
      return send(target, message, options);
    };
    const reposted = s.controls.repost(start(s));
    await clock.advance(0);
    const audited = s.audits("chat.controls_card").length;
    const down = s.controls.shutdown(3_000);
    release();
    await clock.advance(0);
    const b = creates(s)[1];
    assert.ok(b);
    // The old card's edit is skipped at once rather than after its interval. The card that landed is audited,
    // as is the retire: the registry is still open.
    assert.match(s.logs.join("\n"), /not marked replaced: shutting down/);
    assert.deepEqual(s.audits("chat.controls_card").slice(audited), [
      ["fushid", "posted", null],
      ["fushid", "replaced", null],
    ]);
    // The new card is marked down once its own interval has passed.
    await clock.advance(1_000);
    await Promise.all([reposted, down]);
    assert.deepEqual(ops(s).at(-1), ["edit", b.id, "Down (shutdown at 10:00)", []]);
  });

  it("a shutdown during the retire's interval wait skips that edit and marks the new card down in time (F)", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    // A start right after the stop's edit: the fresh card is out, the old card's edit waits a second.
    const reposted = s.controls.repost(start(s));
    await clock.advance(200);
    const b = creates(s)[1];
    assert.ok(b);
    // The shutdown ends that wait: the old card isn't edited after it.
    const down = s.controls.shutdown(3_000);
    await clock.advance(0);
    await reposted;
    assert.deepEqual(ops(s, 2), [["create", b.id, "Running · nothing in progress", ["stop"]]]);
    assert.match(
      s.logs.join("\n"),
      new RegExp(`previous card ${f(a.id)}: not marked replaced: shutting down`),
    );
    // The new card is marked down once its own interval has passed, well within the deadline.
    await clock.advance(800);
    await down;
    assert.deepEqual(ops(s, 3), [["edit", b.id, "Down (shutdown at 10:00)", []]]);
    assert.deepEqual(clock.pending, []);
  });

  it("an ensure queued behind the shutdown's Down edit changes nothing: no Running edit, no new card", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    s.ownerDm("hi");
    await s.live();
    const [a] = creates(s);
    assert.ok(a);
    // The shutdown waits out the interval since the card's post; a reconnection's ensure comes meanwhile.
    const down = s.controls.shutdown(3_000);
    const ensured = s.controls.ensure();
    await clock.advance(1_000);
    await Promise.all([down, ensured]);
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, "Down (shutdown at 10:00)", []]);
    // Nor once the card is gone from the pin list, nor on a refresh.
    s.adapter.platformUnpin("dm", a.id);
    await s.controls.ensure();
    await s.controls.refresh();
    assert.equal(creates(s).length, 1);
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, "Down (shutdown at 10:00)", []]);
  });

  it("an ensure reading the pin list when the shutdown begins stops there: no new card", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    s.ownerDm("hi");
    await s.live();
    await clock.advance(60_000);
    const [a] = creates(s);
    assert.ok(a);
    // The card is gone from the pin list, and the shutdown begins while a reconnection reads it.
    s.adapter.platformUnpin("dm", a.id);
    let down: Promise<void> | undefined;
    const list = s.adapter.pinnedMessages.bind(s.adapter);
    s.adapter.pinnedMessages = async (chatId) => {
      const pinned = await list(chatId);
      down ??= s.controls.shutdown(3_000);
      return pinned;
    };
    await s.controls.ensure();
    await clock.advance(1_000);
    await down;
    assert.equal(creates(s).length, 1);
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, "Down (shutdown at 10:00)", []]);
  });

  it("a shutdown while held marks the card down; the repost after it posts nothing and leaves no timer", async () => {
    const clock = new ManualClock();
    const s = setup({ clock });
    const a = await stoppedCard(s, clock);
    await clock.advance(60_000);
    const held = start(s);
    await s.controls.shutdown(3_000);
    assert.deepEqual(ops(s).at(-1), ["edit", a.id, "Down (shutdown at 10:00)", []]);
    await s.controls.repost(held);
    assert.equal(creates(s).length, 1);
    assert.deepEqual(clock.pending, []);
  });

  it("posts no card before the sends held for the connection are out, then at the connection's ensure (G)", async () => {
    let out = false;
    const s = setup({ heldSendsOut: () => out });
    s.ownerDm("hi");
    await s.live();
    s.controls.changed();
    await s.controls.refresh();
    await s.controls.repost(start(s));
    assert.deepEqual(s.cards(), []);
    out = true;
    await s.controls.ensure();
    assert.equal(creates(s).length, 1);
  });

  it("a reconnection while held posts nothing: the repost does, once", async () => {
    const s = setup();
    s.ownerDm("hi");
    await s.live();
    const held = start(s);
    // The pinned card went missing and the adapter reconnects before the repost: no card of its own.
    s.adapter.pins.set("dm", []);
    await s.controls.ensure();
    assert.equal(creates(s).length, 1);
    await s.controls.repost(held);
    assert.equal(creates(s).length, 2);
    assert.deepEqual(s.adapter.pins.get("dm"), [creates(s)[1]?.id]);
  });

  it("posts nothing once shutting down", async () => {
    const s = setup();
    s.ownerDm("hi");
    await s.live();
    await s.controls.shutdown();
    const before = s.cards().length;
    await s.controls.repost(start(s));
    assert.equal(s.cards().length, before);
    assert.equal(s.cards().at(-1)?.message.state, "down");
  });

  it("posts nothing without card buttons", async () => {
    const s = setup({ capabilities: { cardButtons: false } });
    s.ownerDm("hi");
    await s.live();
    await s.controls.repost(start(s));
    assert.deepEqual(s.cards(), []);
  });

  it("without sending by ID and the owner's DM unknown, posts the card at the owner's first DM", async () => {
    const s = setup({ capabilities: { dmByPersonId: false } });
    await s.controls.repost(start(s));
    assert.deepEqual(s.cards(), []);
    s.ownerDm("hi");
    await s.live();
    const [card] = s.cards();
    assert.ok(card);
    assert.deepEqual(
      [card.op, card.chat, card.message.status],
      ["create", "dm", "Running · nothing in progress"],
    );
    assert.equal(s.cards().length, 1);
  });
});
