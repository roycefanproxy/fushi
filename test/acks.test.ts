// The `ack` reaction ("seen, working on it") comes off when the turn that handles the message ends: the
// session manager over the real outbox, ChatOut and the fake adapter, with a fake Agent SDK. Finished,
// failed, stopped, killed, the kill switch, a reply blocked after its rewrites; kept while the turn waits on
// an approval or the message is still queued; a failed removal is logged and audited once, never retried.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import type { ReactionHandle } from "../src/core/adapter/contract.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { Approvals } from "../src/core/approvals/index.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { aclSchema, PersonaConfig } from "../src/core/config/schema.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import {
  type Db,
  getSession,
  insertEpisode,
  openRegistry,
  recordChatMessage,
  setStopped,
} from "../src/core/registry/index.ts";
import { Outbox, outboxChatPort } from "../src/core/replychecks/index.ts";
import { type ComposedTurn, PersonaMemory, SessionManager } from "../src/core/sessions/index.ts";
import { claudeRuntime } from "../src/runtimes/claude/index.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { type FakeQuery, FakeSdk, failure, init, success, until } from "./support/fake-sdk.ts";
import { LARK_ADAPTERS, LARK_SESSIONS } from "./support/modules.ts";

const AT = new Date("2026-11-12T10:00:00.000Z");
const HOME = "home";
const OWNER = f("owner");
const DM = f("dm");
const TEAM = f("team");

interface Setup {
  db: Db;
  hub: EventHub;
  adapter: FakeAdapter;
  outbox: Outbox;
  approvals: Approvals;
  mgr: SessionManager;
  sdk: FakeSdk;
  clock: ManualClock;
  logs: string[];
}

let seq = 0;

function setup(): Setup {
  const home = join(mkdtempSync(join(tmpdir(), "fushi-acks-")), "home");
  const paths = resolvePaths(join(home, "fushi"));
  mkdirSync(paths.personaDir, { recursive: true });
  const db = openRegistry(paths.registryFile);
  setStopped(db, false, "console", AT);
  const hub = new EventHub(db, { now: () => AT });
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {}, now: () => AT });
  adapter.addDm("dm", "owner", HOME);
  adapter.addGroup("team", { members: { owner: HOME, bob: HOME } });
  const acl = aclSchema(["fake"]).parse({
    owner: { id: OWNER, tenantId: f(HOME) },
    chats: [{ id: TEAM, answer: "everyone", mode: "mention" }],
  });
  const secrets = new Map<string, string>();
  const audit = new AuditLog(db, { secretValues: () => secrets.values() });
  const logs: string[] = [];
  const out = new ChatOut({ adapter: () => adapter, acl: () => acl });
  const clock = new ManualClock();
  const outbox = new Outbox({
    db,
    out,
    audit,
    resendWithinMs: () => 60 * 60_000,
    log: (m) => logs.push(m),
    setTimer: clock.setTimer,
  });
  const timers = { setTimer: clock.setTimer, clearTimer: clock.clearTimer };
  const approvals = new Approvals({ db, hub, audit, newId: () => `a${++seq}`, ...timers });
  const memory = new PersonaMemory({
    adapters: LARK_ADAPTERS,
    db,
    dir: paths.memoryDir,
    approvals,
    secrets: () => secrets,
    knownNames: () => [],
    repos: () => [],
    onApprovalOutcome: () => {},
  });
  const sdk = new FakeSdk();
  const mgr = new SessionManager({
    ...LARK_SESSIONS,
    db,
    hub,
    audit,
    approvals,
    memory,
    paths,
    // Follow-ups off: these are the next-turn paths.
    persona: PersonaConfig.parse({ sessions: { followUps: { owner: false, group: false, coding: false } } }),
    repos: () => [],
    secrets: () => secrets,
    manifest: () => [],
    chat: outboxChatPort(outbox, () => adapter.capabilities),
    clearAcks: (scope, reason, after) => void outbox.clearAcks(scope, reason, after),
    runtime: claudeRuntime({ sdk }),
    home,
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    killGroup: () => true,
    newId: () => `s${++seq}`,
    interruptGraceMs: 5000,
    ...timers,
  });
  return { db, hub, adapter, outbox, approvals, mgr, sdk, clock, logs };
}

/** Someone posts `id` in `chat`; the router links it to `episodeId` and puts the 👀 ack on it. */
async function arrive(s: Setup, chat: "dm" | "team", id: string, episodeId: string): Promise<ComposedTurn> {
  const chatId = f(chat);
  const sender = chat === "dm" ? "owner" : "bob";
  s.adapter.postWhileDown({ id, chat, sender, tenant: HOME, text: `${id}?` });
  if (!s.db.prepare("SELECT 1 FROM episodes WHERE episode_id = ?").get(episodeId))
    insertEpisode(s.db, { episodeId, chatId, at: AT });
  recordChatMessage(s.db, {
    chatId,
    messageId: f(id),
    episodeId,
    sender: f(sender),
    fromFushi: false,
    sentAt: AT,
    text: `${id}?`,
  });
  const r = await s.outbox.send(
    { kind: "chat", chatId },
    { form: "ack", on: f(id), signal: "seen" },
    { origin: "fushid" },
  );
  assert.ok(r.ok, "the ack went out");
  return {
    dedupId: f(`message-${id}`),
    chatId,
    chatKind: chat === "dm" ? "dm" : "group",
    ...(chat === "team" ? { groupKind: "team" as const } : {}),
    messageId: f(id),
    sender: f(sender),
    senderIsOwner: chat === "dm",
    text: `${id}?`,
    receivedAt: AT.toISOString(),
  };
}

/** The messages FUSHI's reactions are on right now (platform IDs). */
const reacted = (s: Setup) => [...s.adapter.reactions.values()].sort();
const unreacts = (s: Setup) => s.adapter.sent.filter((x) => x.op === "unreact").map((x) => x.messageId);

async function begin(
  s: Setup,
  episodeId: string,
  turn: ComposedTurn,
): Promise<{ q: FakeQuery; sid: string }> {
  const before = s.sdk.queries.length;
  s.mgr.deliver(episodeId, turn);
  await until(() => s.sdk.queries.length > before && s.sdk.last.prompts.length > 0);
  const q = s.sdk.last;
  q.emit(init(`sdk-${episodeId}`));
  const sid = s.mgr.sessionOf(episodeId)?.sessionId as string;
  await until(() => getSession(s.db, sid)?.sdkSessionId === `sdk-${episodeId}`);
  return { q, sid };
}

describe("the ack reaction", () => {
  it("goes on when the message is picked up and comes off once the turn finished", async () => {
    const s = setup();
    const turn = await arrive(s, "dm", "m1", "e1");
    assert.deepEqual(reacted(s), ["m1"]);
    const { q, sid } = await begin(s, "e1", turn);
    assert.equal((await q.tool("reply", { text: "**done**" })).isError, false);
    assert.deepEqual(reacted(s), ["m1"], "kept while the turn runs, replies included");
    q.emit(success("done"));
    await until(() => reacted(s).length === 0);
    assert.equal(getSession(s.db, sid)?.turn, "finished");
    assert.deepEqual(unreacts(s), ["m1"]);
    const row = s.db.prepare("SELECT unreact, reaction_id FROM outbox WHERE kind = 'ack'").get() as {
      unreact: string;
      reaction_id: string;
    };
    assert.equal(row.unreact, "done");
    assert.match(row.reaction_id, /^reaction-/);
  });

  it("comes off when the turn fails", async () => {
    const s = setup();
    const { q } = await begin(s, "e1", await arrive(s, "dm", "m1", "e1"));
    q.emit(failure(["boom"]));
    await until(() => reacted(s).length === 0);
    assert.deepEqual(unreacts(s), ["m1"]);
  });

  it("stays while the turn waits on an approval, and comes off when that turn really ends", async () => {
    const s = setup();
    const { q, sid } = await begin(s, "e1", await arrive(s, "dm", "m1", "e1"));
    const decision = q.pre("Bash", { command: "rm -rf ~/old-build" }, "tu1");
    await until(() => getSession(s.db, sid)?.turn === "waiting_approval");
    await settle();
    assert.deepEqual(reacted(s), ["m1"], "no reply yet, the turn hasn't ended");
    const a = s.approvals.list({ status: "pending" }, undefined, 10)[0]?.item;
    s.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", OWNER);
    assert.equal((await decision).permissionDecision, "allow");
    await settle();
    assert.deepEqual(reacted(s), ["m1"], "the approved call runs inside the same turn");
    q.emit(success("cleaned up"));
    // `rm`'s output marked the session (safeguards §4): the turn ends with fushid's line saying what changed,
    // which waits out the gap between messages; the ack comes off after it.
    await settle();
    await s.clock.advance(10_000);
    await until(() => reacted(s).length === 0);
  });

  it("stays on a message still queued behind the running turn, and comes off after its own turn", async () => {
    const s = setup();
    const { q } = await begin(s, "e1", await arrive(s, "dm", "m1", "e1"));
    const second = await arrive(s, "dm", "m2", "e1");
    assert.equal(s.mgr.deliver("e1", second), "queued");
    await q.tool("reply", { text: "first" });
    q.emit(success("first"));
    await until(() => unreacts(s).length === 1);
    assert.deepEqual(reacted(s), ["m2"]);
    // The queued message runs next, as its own turn; its ack comes off once that turn ends.
    await until(() => q.prompts.length === 2);
    const second_ = q.tool("reply", { text: "second" });
    await settle();
    assert.deepEqual(reacted(s), ["m2"], "the reply waits out the gap between messages; the turn runs on");
    await s.clock.advance(10_000);
    assert.equal((await second_).isError, false);
    await settle();
    assert.deepEqual(reacted(s), ["m2"], "replied, but the turn hasn't ended");
    q.emit(success("second"));
    await until(() => reacted(s).length === 0);
    assert.deepEqual(unreacts(s), ["m1", "m2"]);
  });

  it("comes off at a session stop (its queued messages' too) and at a kill", async () => {
    const s = setup();
    const { sid } = await begin(s, "e1", await arrive(s, "dm", "m1", "e1"));
    assert.equal(s.mgr.deliver("e1", await arrive(s, "dm", "m2", "e1")), "queued");
    s.hub.transaction((emit) => s.mgr.stop(sid, "console", emit));
    await until(() => reacted(s).length === 0);
    assert.deepEqual(unreacts(s).sort(), ["m1", "m2"]);

    const { sid: sid2 } = await begin(s, "e2", await arrive(s, "dm", "m3", "e2"));
    s.hub.transaction((emit) => s.mgr.kill(sid2, "console", emit));
    await until(() => reacted(s).length === 0);
    assert.ok(unreacts(s).includes("m3"));
    // The interrupted turns end after the grace: nothing is removed twice.
    await s.clock.advance(5000);
    await settle();
    assert.equal(s.adapter.unreactCalls, 3);
  });

  it("the kill switch takes every ack off, with or without a session", async () => {
    const s = setup();
    await begin(s, "e1", await arrive(s, "dm", "m1", "e1"));
    await arrive(s, "team", "g1", "e2");
    assert.deepEqual(reacted(s), ["g1", "m1"]);
    s.hub.transaction((emit) => s.mgr.interruptAll("console", emit));
    await until(() => reacted(s).length === 0);
    assert.deepEqual(unreacts(s).sort(), ["g1", "m1"]);
  });

  it("comes off after a group reply was blocked through its rewrites and the turn ended", async () => {
    const s = setup();
    const { q } = await begin(s, "e1", await arrive(s, "team", "g1", "e1"));
    const code = { text: "Run this:\n```\nrm -rf build\n```" };
    for (let i = 0; i < 3; i++) assert.equal((await q.tool("reply", code)).isError, true);
    assert.deepEqual(reacted(s), ["g1"], "the fallback note went out; the turn still runs");
    q.emit(success(""));
    await until(() => reacted(s).length === 0);
    assert.deepEqual(unreacts(s), ["g1"]);
  });

  it("an ack still on its way when its turn ended comes off as soon as it is sent", async () => {
    const s = setup();
    s.adapter.postWhileDown({ id: "m1", chat: "dm", sender: "owner", tenant: HOME, text: "hi" });
    const sending = s.outbox.send(
      { kind: "chat", chatId: DM },
      { form: "ack", on: f("m1"), signal: "seen" },
      { origin: "fushid" },
    );
    assert.equal(s.outbox.clearAcks({ kind: "messages", chatId: DM, messageIds: [f("m1")] }, "closed"), 1);
    assert.ok((await sending).ok);
    await until(() => reacted(s).length === 0);
    assert.deepEqual(unreacts(s), ["m1"]);
    // Asked once: a later scope doesn't pick it again.
    assert.equal(s.outbox.clearAcks({ kind: "all" }, "stopped"), 0);
  });

  it("a removal that fails is logged and audited once, and never retried", async () => {
    const s = setup();
    s.adapter.failUnreact = true;
    const { q } = await begin(s, "e1", await arrive(s, "team", "g1", "e1"));
    q.emit(success("ok"));
    await until(() => s.logs.some((l) => l.includes("was not removed")));
    await settle();
    assert.equal(s.adapter.unreactCalls, 1);
    assert.equal(s.logs.filter((l) => l.includes("was not removed")).length, 1);
    const audits = s.db
      .prepare("SELECT decision, reason FROM audit WHERE kind = 'chat.unreact'")
      .all() as Array<{ decision: string; reason: string }>;
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.decision, "failed");
    assert.match(audits[0]?.reason ?? "", /timed out/);
    // Nothing tries again: not the kill switch, not a restart's resume.
    assert.equal(s.outbox.clearAcks({ kind: "all" }, "stopped"), 0);
    await s.outbox.resumeAtStart();
    assert.equal(s.adapter.unreactCalls, 1);
    assert.equal(
      (s.db.prepare("SELECT unreact FROM outbox WHERE kind = 'ack'").get() as { unreact: string }).unreact,
      "failed",
    );
  });

  it("the fake adapter removes only FUSHI's own reaction on that message", async () => {
    const s = setup();
    s.adapter.postWhileDown({ id: "m1", chat: "dm", sender: "owner", tenant: HOME, text: "hi" });
    const sent = await s.adapter.send(
      { kind: "chat", chatId: DM },
      { form: "ack", on: f("m1"), signal: "seen" },
    );
    const handle = sent.reaction as ReactionHandle;
    assert.deepEqual([handle.chatId, handle.messageId], [DM, f("m1")]);
    await assert.rejects(s.adapter.unreact({ ...handle, messageId: f("other") }));
    await s.adapter.unreact(handle);
    await assert.rejects(s.adapter.unreact(handle));
  });
});
