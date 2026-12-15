// T11 topics (walkthrough docs/m0/walkthroughs/topics.md), against the real router, registry and Linker
// with fake sessions, a fake routing model, and a fake owner DM: every journey (a–n), T11's acceptance
// clauses (group sessions read only group-safe entries; the same ID in two chats links them; merge keeps the
// older topic), and the walkthrough's added ones as properties: no sequence of messages in one chat ever
// creates a topic, and the model alone never creates, links, merges or relates one. Nothing connects anywhere.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import type { SessionSummary } from "../protocol/v1.ts";
import { userLevelState } from "../src/core/acl/userlevel.ts";
import type { MessageEvent, OutboundMessage } from "../src/core/adapter/contract.ts";
import type { AllowedDecision } from "../src/core/adapter/intake.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema, PersonaConfig } from "../src/core/config/schema.ts";
import {
  type Db,
  getEpisode,
  getSession,
  insertSession,
  recordChatMessage,
  updateSession,
  upsertGroup,
} from "../src/core/registry/index.ts";
import { ChatRouter, type ModelReply, type RouteModel, type RouteResult } from "../src/core/routing/index.ts";
import {
  type ComposedTurn,
  cardFromRegistry,
  type DeliverResult,
  FUSHI_TOOLS,
  type SessionsForRouter,
  type StartSpec,
} from "../src/core/sessions/index.ts";
import {
  declaredTopicPolicy,
  parseOwnerLine,
  TopicLinker,
  TopicPolicyError,
  type TopicToolCtx,
  topicRequest,
  topicStore,
} from "../src/core/topics/index.ts";
import { migratedRegistry } from "./support/registry.ts";

const T0 = new Date("2026-11-13T09:58:00.000Z");
const OWNER = "lark:owner";
const TENANT = "lark:tenant";
const ALICE = "lark:alice";
const BOB = "lark:bob";
const CAROL = "lark:carol";
const DAN = "lark:dan";
const BOT = "lark:alertbot";
const DM = "lark:oc_dm";
const O = "lark:oc_oncall";
const W = "lark:oc_room";
const G = "lark:oc_team";
const R = "lark:oc_release";
const A = "lark:oc_alerts";
const X = "lark:oc_x_room";
const NOT_ALLOWED = "lark:oc_not_allowed";
const NAMES: Record<string, string> = {
  [O]: "Payments oncall",
  [W]: "Checkout incident room",
  [G]: "Checkout team",
  [R]: "Release notes",
  [A]: "P0 alerts",
  [X]: "payments-db error rate above 2% for checkout-api",
};

const acl = aclSchema(["lark"]).parse({
  owner: { id: OWNER, tenantId: TENANT },
  chats: [
    { id: O, kind: "oncall", answer: "everyone", mode: "active" },
    { id: W, kind: "oncall", answer: "everyone", mode: "mention" },
    { id: G, answer: "everyone", mode: "mention" },
    { id: R, mode: "post_only" },
    { id: A, kind: "oncall", answer: "everyone", mode: "active" },
    { id: X, kind: "oncall", answer: "everyone", mode: "mention" },
  ],
  alertSources: [{ id: BOT, chats: "all" }],
});

const RULE = "payments-db error rate above 2% for checkout-api";
const errorCard = (region = "region-a", state = "firing") =>
  `[${state.toUpperCase()}:1] ${RULE} (${region}, P1)\nservice: checkout-api\ncluster: default\nrule: ${RULE}\noncall: Carol\nhttps://metrics.example.com/d/1`;
const PANIC =
  "checkout-api(prod) panic\ninstance: pod-7\ncommit: 9f1c2d3\nassignee: Dan\nhttps://errors.example.com/x?error_id=7f3a9c";
const MR = "https://code.example.com/pay/checkout/-/merge_requests/1234";

const policySpec = {
  patterns: [
    { kind: "alert", pattern: "ALR-\\d+" },
    { kind: "trace", pattern: "\\b[0-9a-f]{16}\\b" },
  ],
  alertSources: [
    {
      source: BOT,
      fields: {
        rule: "^\\[[A-Z]+(?::\\d+)?\\] ([^\\n(]+?)(?: \\(|\\n|$)",
        region: "\\((region-[a-z0-9]+), P\\d\\)",
        service: "service: ([\\w-]+)",
        error_id: "error_id=([0-9a-f]+)",
      },
      linkIds: ["error_id"],
      key: { fields: ["rule", "region"], windowMinutes: 360 },
      resolved: "^\\[(?:resolved|recovered)(?::\\d+)?\\]|^resolved:",
    },
  ],
};

// ---- Fakes ----

class FakeSessions implements SessionsForRouter {
  readonly db: Db;
  readonly started: StartSpec[] = [];
  readonly delivered: Array<{ episodeId: string; turn: ComposedTurn }> = [];
  readonly notes: Array<{ sessionId: string; note: string }> = [];
  readonly sessions = new Map<string, SessionSummary>();
  #n = 0;
  constructor(db: Db) {
    this.db = db;
  }
  deliver(episodeId: string, turn: ComposedTurn): DeliverResult {
    this.delivered.push({ episodeId, turn });
    return "pushed";
  }
  start(spec: StartSpec): string {
    this.started.push(spec);
    const sessionId = `s${++this.#n}`;
    insertSession(this.db, {
      sessionId,
      chatId: spec.chatId,
      episodeId: spec.episodeId,
      profile: spec.profile,
      model: "fake",
      cwd: "/",
      dial: "light",
      ...(spec.label ? { label: spec.label } : {}),
      at: T0,
    });
    if (spec.seed?.topicId) updateSession(this.db, sessionId, {});
    this.sessions.set(spec.episodeId, {
      sessionId,
      chatId: spec.chatId,
      episodeId: spec.episodeId,
      profile: spec.profile,
      status: "idle",
      turn: "finished",
      label: spec.label ?? "",
      outsideContent: false,
      updatedAt: T0.toISOString(),
    });
    // The real manager copies the episode's topic onto the session.
    const ep = getEpisode(this.db, spec.episodeId);
    if (ep?.topicId)
      this.db.prepare("UPDATE sessions SET topic_id = ? WHERE session_id = ?").run(ep.topicId, sessionId);
    return sessionId;
  }
  sessionOf(episodeId: string): SessionSummary | undefined {
    return this.sessions.get(episodeId);
  }
  closeEpisode(episodeId: string): void {
    this.sessions.delete(episodeId);
  }
  addNote(sessionId: string, note: string): void {
    this.notes.push({ sessionId, note });
  }
}

/** The routing model: always "new" (a context-dependent message with candidates); counts its calls. */
class FakeModel implements RouteModel {
  calls = 0;
  async decide(): Promise<ModelReply> {
    this.calls++;
    return { ok: true, output: { decision: "new", label: "x", confidence: 0.9 }, ms: 1, via: "spare" };
  }
}

class FakeOwner {
  readonly sent: OutboundMessage[] = [];
  readonly edits: OutboundMessage[] = [];
  #n = 0;
  async send(m: OutboundMessage) {
    this.sent.push(m);
    return { ok: true as const, sent: { chatId: DM, messageId: `lark:om_dm${++this.#n}` } };
  }
  async sendCard(build: (chatId: string) => OutboundMessage) {
    return this.send(build(DM));
  }
  async edit(_chat: string, _id: string, m: OutboundMessage) {
    this.edits.push(m);
    return { ok: true as const, sent: { chatId: DM, messageId: _id } };
  }
  texts(): string[] {
    return this.sent.flatMap((m) => (m.form === "text" ? [m.text] : []));
  }
  cards(): Array<Extract<OutboundMessage, { form: "approval" }>> {
    return this.sent.flatMap((m) => (m.form === "approval" ? [m] : []));
  }
  lastMessageId(): string {
    return `lark:om_dm${this.#n}`;
  }
}

const registryFile = () => join(mkdtempSync(join(tmpdir(), "fushi-topics-")), "registry", "fushi.sqlite");
/** A fresh registry of its own (test/support/registry.ts: a copy of one migrated once per process). */
function tempDb(): Db {
  return migratedRegistry(registryFile());
}

let n = 0;

function harness(persona: Record<string, unknown> = {}, o: { incidentRooms?: string[] } = {}) {
  const db = tempDb();
  const clock = {
    now: T0,
    advance(min: number) {
      this.now = new Date(this.now.getTime() + min * 60_000);
    },
  };
  const sessions = new FakeSessions(db);
  const model = new FakeModel();
  const owner = new FakeOwner();
  const groupSent: Array<{ chatId: string; message: OutboundMessage }> = [];
  const cfg = PersonaConfig.parse(persona);
  const audit = new AuditLog(db, { now: () => clock.now });
  const policy = declaredTopicPolicy({
    ...policySpec,
    ...(o.incidentRooms ? { incidentRooms: o.incidentRooms } : {}),
  });
  let cards = 0;
  const linker = new TopicLinker({
    db,
    audit,
    acl: () => acl,
    config: () => cfg.topics,
    episodeIdleDays: () => cfg.routing.episodeIdleDays,
    policy,
    owner,
    out: owner,
    sessions: { addNote: (id, note) => sessions.addNote(id, note) },
    chatName: (c) => NAMES[c],
    now: () => clock.now,
    newId: () => `card${++cards}`,
  });
  let ids = 0;
  const router = new ChatRouter({
    db,
    audit,
    acl: () => acl,
    config: () => cfg.routing,
    sessions,
    model,
    chat: {
      send: async (chatId, message) => {
        if (message.form !== "ack") groupSent.push({ chatId, message });
        return { ok: true, messageId: `lark:om_fushi${++ids}` };
      },
    },
    topics: {
      policy,
      prepare: (m) => linker.prepare(m),
      routed: (m, e, p) => linker.routed(m, e, p),
      alertOnly: (m) => linker.alertOnly(m),
      share: (m, s) => linker.share(m, s),
      ownerLine: (i) => linker.ownerLine(i),
      ownerCreate: (i) => linker.ownerCreate(i),
    },
    now: () => clock.now,
    timeZone: "UTC",
    newId: (kind) => `${kind === "episode" ? "E" : "Q"}${++ids}`,
  });
  const send = async (
    chatId: string,
    text: string,
    o: Partial<MessageEvent> & { from?: string } = {},
  ): Promise<RouteResult & { messageId: string }> => {
    n++;
    const { from, ...rest } = o;
    const sender = from ?? (chatId === DM ? OWNER : ALICE);
    const e: MessageEvent = {
      type: "message",
      dedupId: `lark:msg:${n}`,
      receivedAt: clock.now.toISOString(),
      sentAt: clock.now.toISOString(),
      chatId,
      chatKind: chatId === DM ? "dm" : "group",
      senderId: sender,
      senderKind: sender === BOT ? "bot" : "user",
      tenantId: TENANT,
      messageId: `lark:om_${n}`,
      mentions: [],
      mentionsBot: true,
      text,
      contentType: "text",
      attachments: [],
      ...rest,
    };
    const decision: AllowedDecision =
      sender === BOT
        ? { kind: "alert", profile: "group", outsideContent: true, canCommand: false, groupKind: "oncall" }
        : chatId === DM
          ? { kind: "allow", profile: "owner", outsideContent: false, canCommand: true, groupKind: null }
          : {
              kind: "allow",
              profile: "group",
              outsideContent: sender !== OWNER,
              canCommand: false,
              groupKind: acl.chats.find((c) => c.id === chatId)?.kind ?? "team",
            };
    const r = await router.handle({ event: e, decision });
    await linker.idle();
    return { ...r, messageId: e.messageId };
  };
  const topics = () =>
    (db.prepare("SELECT topic_id FROM topics ORDER BY topic_id").all() as Array<{ topic_id: string }>).map(
      (r) => r.topic_id,
    );
  const chatsOf = (id: string) =>
    topicStore
      .topicChats(db, id)
      .map((c) => c.chatId)
      .sort();
  const sessionOfEpisode = (episodeId: string) => sessions.sessionOf(episodeId)?.sessionId as string;
  const ctx = (episodeId: string, o: Partial<TopicToolCtx> = {}): TopicToolCtx => {
    const ep = getEpisode(db, episodeId);
    return {
      sessionId: sessionOfEpisode(episodeId) ?? "sX",
      chatId: ep?.chatId ?? DM,
      episodeId,
      profile: ep?.chatId === DM ? "owner" : "group",
      ownerInDm: false,
      text: "",
      checkGroupSafe: (t) => (/```/.test(t) ? { ok: false, reason: "code block" } : { ok: true }),
      ...o,
    };
  };
  return {
    db,
    acl: () => acl,
    clock,
    sessions,
    model,
    owner,
    groupSent,
    linker,
    router,
    send,
    topics,
    chatsOf,
    ctx,
    audit,
    cfg,
  };
}

const episode = (r: RouteResult) => {
  assert.ok(r.kind === "new" || r.kind === "continue", `routed: ${r.kind}`);
  return r.episodeId;
};

// ---- a. A busy conversation in one chat stays chat ----

describe("topics (a): a busy conversation in one chat stays chat", () => {
  it("the owner's DM: questions, IDs, an MR link, a trace, 'keep track of this' and 40 more messages make no topic", async () => {
    const h = harness();
    await h.send(DM, "ping");
    await h.send(DM, "why are checkout 5xx up in region A?");
    await h.send(DM, "is it the 09:50 deploy?");
    await h.send(DM, `${MR} does this touch the retry path?`);
    await h.send(DM, "trace 4bf92f3577b34da6 shows the timeout");
    await h.send(DM, "keep track of this");
    for (let i = 0; i < 40; i++) {
      h.clock.advance(1);
      await h.send(DM, i % 5 === 0 ? `and ALR-${9000 + i}?` : `step ${i}: what about the retry budget?`);
    }
    await h.send(DM, "thanks!");
    assert.deepEqual(h.topics(), []);
    assert.equal(h.owner.sent.length, 0, "nothing in the DM about topics");
  });

  it("an oncall group: an alert, 30 messages from six people, a decision and an MR link make no topic", async () => {
    const h = harness();
    const a = await h.send(O, "[P2] checkout 5xx > 2% region A (ALR-88123)", { from: BOT });
    const e7 = episode(a);
    const people = [ALICE, BOB, CAROL, DAN, "lark:erin", "lark:frank"];
    for (let i = 0; i < 30; i++)
      await h.send(O, i === 10 ? `we roll back 1234 ${MR}` : `ALR-88123 update ${i}`, {
        from: people[i % 6] as string,
      });
    assert.deepEqual(h.topics(), []);
    const r = h.linker.add(h.ctx(e7), { kind: "fact", text: "5xx began 09:52" });
    assert.deepEqual(r, {
      ok: false,
      reason: "This conversation has no topic. That is normal; don't mention topics.",
    });
    assert.equal(h.owner.sent.length, 0);
  });
});

// ---- b. The same alert ID in a second group ----

describe("topics (b): the same ID in two groups links them (T11 acceptance)", () => {
  it("makes one incident, links both chats, seeds the second chat's session, and tells only the owner", async () => {
    const h = harness();
    const e7 = episode(await h.send(O, "[P2] checkout 5xx > 2% region A (ALR-88123)", { from: BOT }));
    h.clock.advance(22);
    const r = await h.send(W, "is ALR-88123 related to the 09:50 deploy?", { from: BOB });
    const e12 = episode(r);
    assert.deepEqual(h.topics(), ["T1"]);
    const t = topicStore.getTopic(h.db, "T1");
    assert.equal(t?.kind, "incident");
    assert.equal(t?.title, "ALR-88123");
    assert.equal(t?.createdVia, "key");
    assert.deepEqual(h.chatsOf("T1"), [W, O].sort());
    assert.equal(getEpisode(h.db, e7)?.topicId, "T1");
    assert.equal(getEpisode(h.db, e12)?.topicId, "T1");
    // The turn that caused the link carries the topic: the session started from it.
    const started = h.sessions.started.find((s) => s.episodeId === e12);
    assert.equal(started?.seed?.topicId, "T1");
    assert.equal(
      h.owner.texts()[0],
      'New incident T1 ALR-88123: the same ID came up in "Payments oncall" and "Checkout incident room". Reply "not related" to this to unlink "Checkout incident room".',
    );
    // Groups hear nothing about the link.
    assert.equal(h.groupSent.length, 0);
  });

  it("group sessions read only group-safe entries; the owner's DM reads everything (T11 acceptance)", async () => {
    const h = harness();
    const e7 = episode(await h.send(O, "[P2] checkout 5xx > 2% region A (ALR-88123)", { from: BOT }));
    const e12 = episode(await h.send(W, "ALR-88123 related to the deploy?", { from: BOB }));
    assert.equal(
      h.linker.add(h.ctx(e7), {
        kind: "fact",
        text: "5xx began 09:52, checkout-api, region A only",
        links: ["https://metrics.example.com/d/1"],
      }).ok,
      true,
    );
    const dm = episode(await h.send(DM, "what do we know so far on ALR-88123?"));
    // The DM's conversation joins no topic by a key (owner decision 2026-12-13); the owner links it.
    assert.equal(getEpisode(h.db, dm)?.topicId, undefined, "a key alone joins no topic");
    const link = "this is the same issue as T1";
    assert.ok(
      h.linker.link(h.ctx(dm, { profile: "owner", ownerInDm: true, text: link }), { target: "T1" }).ok,
    );
    assert.equal(getEpisode(h.db, dm)?.topicId, "T1", "linked on the owner's word");
    assert.equal(
      h.linker.add(h.ctx(dm, { profile: "owner" }), {
        kind: "fact",
        text: "retry change in 1234 doubles calls on timeout",
      }).ok,
      true,
    );
    const group = h.linker.read(h.ctx(e12), {});
    assert.ok(group.ok);
    assert.match(group.text, /5xx began 09:52/);
    assert.doesNotMatch(group.text, /doubles calls/);
    assert.doesNotMatch(group.text, /Payments oncall/, "no other chat's name");
    assert.match(group.text, /in a linked chat/);
    const all = h.linker.read(h.ctx(dm, { profile: "owner" }), {});
    assert.ok(all.ok);
    assert.match(all.text, /doubles calls/);
    assert.match(all.text, /owner-only/);
    assert.match(all.text, /"Payments oncall"/);
    // Safeguards §4: the title came from an alert key, and an entry from a group: both mark the reader.
    assert.ok(group.marks?.includes("topic title from key"), JSON.stringify(group.marks));
    assert.ok(group.marks?.includes("linked topic entry from a group"), JSON.stringify(group.marks));
    assert.ok(all.marks?.includes("linked topic entry from a group"), JSON.stringify(all.marks));
    // Group sessions can't name another topic.
    assert.equal(h.linker.read(h.ctx(e12), { topicId: "T9" }).ok, false);
  });

  it("an alert in a mention group is read as data and links that group; a later question starts from the topic", async () => {
    const h = harness();
    await h.send(O, "[P2] checkout 5xx > 2% region A (ALR-88123)", { from: BOT });
    await h.send(W, "ALR-88123?", { from: BOB });
    const r = await h.send(G, "ALR-88123 still firing", { from: BOT });
    assert.deepEqual(r.kind, "recorded");
    assert.ok(h.chatsOf("T1").includes(G));
    assert.match(h.owner.texts().at(-1) as string, /^Linked "Checkout team" to T1 ALR-88123\.$/);
    const e = episode(await h.send(G, "anything on ALR-88123?", { from: DAN }));
    assert.equal(getEpisode(h.db, e)?.topicId, "T1");
  });

  it("at most 3 topics an hour from shared keys; more are only told to the owner", async () => {
    const h = harness();
    for (let i = 0; i < 4; i++) {
      await h.send(O, `[P2] alert ALR-${100 + i}`, { from: BOT });
      await h.send(W, `ALR-${100 + i}?`, { from: BOB });
    }
    assert.equal(h.topics().length, 3);
    assert.match(h.owner.texts().at(-1) as string, /3 topics were made from shared IDs this hour/);
  });

  it("keys from FUSHI's own messages or another chat's closed-long-ago episode never link", async () => {
    const h = harness();
    const e = episode(await h.send(O, "[P2] alert ALR-500", { from: BOT }));
    h.db
      .prepare("UPDATE episodes SET status = 'closed', closed_at = ? WHERE episode_id = ?")
      .run(new Date(T0.getTime() - 8 * 86_400_000).toISOString(), e);
    await h.send(W, "ALR-500?", { from: BOB });
    assert.deepEqual(h.topics(), []);
    recordChatMessage(h.db, {
      chatId: G,
      messageId: "lark:om_own",
      sender: "fushi",
      fromFushi: true,
      sentAt: T0,
      text: "ALR-600",
    });
    assert.deepEqual(h.topics(), []);
  });
});

// ---- c. Alert cards with no short ID, and the shared incident room ----

describe("topics (c): an alert card and the incident room the alert source shares", () => {
  it("one topic for the P1 card and the shared room; same service, other rule, other region or after the window links nothing", async () => {
    const h = harness();
    const e30 = episode(await h.send(A, errorCard(), { from: BOT }));
    assert.deepEqual(h.topics(), [], "one chat: no topic");
    h.clock.advance(1);
    const share = await h.send(A, "", {
      from: BOT,
      contentType: "shared_chat",
      sharedChat: { chatId: X, name: RULE },
    });
    assert.equal(share.kind, "recorded");
    assert.deepEqual(h.topics(), ["T1"]);
    assert.equal(topicStore.getTopic(h.db, "T1")?.title, RULE);
    assert.equal(topicStore.getTopic(h.db, "T1")?.createdVia, "share");
    assert.equal(getEpisode(h.db, e30)?.topicId, "T1");
    assert.deepEqual(h.chatsOf("T1"), [A, X].sort());
    assert.equal(topicStore.roomTopic(h.db, X)?.topicId, "T1");
    assert.match(
      h.owner.texts()[0] as string,
      /^New incident T1 .*: the alert source shared its incident room into "P0 alerts"\./,
    );
    assert.equal(h.groupSent.length, 0);
    // Carol asks in the room: the session reads and writes the topic; the room promotes nothing by itself.
    h.clock.advance(5);
    const e31 = episode(await h.send(X, "what's failing?", { from: CAROL }));
    assert.equal(getEpisode(h.db, e31)?.topicId, "T1");
    assert.equal(getEpisode(h.db, e31)?.kind, "chat");
    // The same rule in region-a again joins E30; a panic on the same service, region-b, or 7 h later don't link.
    h.clock.advance(12);
    const again = await h.send(A, errorCard(), { from: BOT });
    assert.equal(episode(again), e30);
    const panic = episode(await h.send(A, PANIC, { from: BOT }));
    assert.equal(getEpisode(h.db, panic)?.topicId, undefined);
    const b = episode(await h.send(A, errorCard("region-b"), { from: BOT }));
    assert.equal(getEpisode(h.db, b)?.topicId, undefined);
    h.clock.advance(7 * 60);
    const later = episode(await h.send(A, errorCard(), { from: BOT }));
    assert.notEqual(later, e30);
    assert.equal(getEpisode(h.db, later)?.topicId, undefined);
    assert.equal(h.topics().length, 1);
  });

  it("the alert source's resolved message resolves the incident; a person's message can only mitigate it (Q4)", async () => {
    const h = harness();
    const e30 = episode(await h.send(A, errorCard(), { from: BOT }));
    await h.send(A, "", { from: BOT, contentType: "shared_chat", sharedChat: { chatId: X, name: RULE } });
    const carol = await h.send(X, "error rate back under 0.5%", { from: CAROL });
    const e31 = episode(carol);
    assert.equal(
      h.linker.add(h.ctx(e31), { kind: "status", status: "resolved", by: carol.messageId }).ok,
      false,
    );
    assert.equal(
      h.linker.add(h.ctx(e31), { kind: "status", status: "mitigated", by: carol.messageId }).ok,
      true,
    );
    assert.equal(topicStore.getTopic(h.db, "T1")?.status, "mitigated");
    h.clock.advance(30);
    await h.send(A, errorCard("region-a", "resolved"), { from: BOT });
    assert.equal(topicStore.getTopic(h.db, "T1")?.status, "resolved");
    assert.match(h.owner.texts().at(-1) as string, /T1 resolved \(the alert source's resolved message\)/);
    void e30;
    // A new alert with the key reopens a resolved (not archived) incident.
    h.clock.advance(10);
    await h.send(A, errorCard(), { from: BOT });
    assert.equal(topicStore.getTopic(h.db, "T1")?.status, "open");
  });

  it("8: the incident room allows user-level data while its incident is open; the owner hears when it starts and ends", async () => {
    const h = harness();
    await h.send(A, errorCard(), { from: BOT });
    assert.equal(userLevelState(h.db, h.acl(), X).allowed, false);
    await h.send(A, "", { from: BOT, contentType: "shared_chat", sharedChat: { chatId: X, name: RULE } });
    assert.deepEqual(userLevelState(h.db, h.acl(), X), { allowed: true, why: "incident", topicId: "T1" });
    assert.equal(userLevelState(h.db, h.acl(), A).allowed, false, "the alert group isn't the room");
    assert.ok(h.owner.texts().some((t) => /^User-level data is allowed in .* while T1 is open/.test(t)));
    h.clock.advance(30);
    await h.send(A, errorCard("region-a", "resolved"), { from: BOT });
    assert.equal(userLevelState(h.db, h.acl(), X).allowed, false);
    assert.ok(
      h.owner.texts().some((t) => /^User-level data is off again in .*: T1 is no longer open/.test(t)),
    );
    // A room with outside members never gets it.
    h.clock.advance(10);
    await h.send(A, errorCard(), { from: BOT });
    assert.equal(userLevelState(h.db, h.acl(), X).allowed, true);
    upsertGroup(h.db, { chatId: X, status: "allowed", outsideMembers: 1, at: new Date() });
    assert.deepEqual(userLevelState(h.db, h.acl(), X), { allowed: false, blocked: "outside-members" });
  });

  it("a shared room FUSHI isn't allowed in waits for the owner's Allow within the window (Q7)", async () => {
    const h = harness();
    await h.send(A, errorCard(), { from: BOT });
    await h.send(A, "", {
      from: BOT,
      contentType: "shared_chat",
      sharedChat: { chatId: NOT_ALLOWED, name: RULE },
    });
    assert.deepEqual(h.topics(), []);
    assert.match(
      h.owner.texts()[0] as string,
      /I'm not allowed there, so nothing is linked\. If you add FUSHI there and allow it within 6 h/,
    );
    h.clock.advance(60);
    h.linker.groupAllowed(NOT_ALLOWED);
    await h.linker.idle();
    assert.deepEqual(h.topics(), ["T1"]);
    assert.ok(h.chatsOf("T1").includes(NOT_ALLOWED));
    assert.match(h.owner.texts().at(-1) as string, /the incident room the alert source shared at/);
  });

  it("a share whose name matches no alert still links the two chats (Q8); a person's share is ordinary input", async () => {
    const h = harness();
    await h.send(A, "", {
      from: BOT,
      contentType: "shared_chat",
      sharedChat: { chatId: X, name: "Something else" },
    });
    assert.deepEqual(h.chatsOf("T1"), [A, X].sort());
    const later = episode(
      await h.send(A, "[FIRING:1] Something else (region-a, P1)\nservice: s", { from: BOT }),
    );
    assert.equal(getEpisode(h.db, later)?.topicId, "T1");
    const h2 = harness();
    await h2.send(A, "", { from: BOB, contentType: "shared_chat", sharedChat: { chatId: X, name: RULE } });
    assert.deepEqual(h2.topics(), []);
  });
});

describe("topics (c): an incident room named by the pack's pattern, its rule cut short", () => {
  // Rooms named `INC-<number> <rule>`, cut with "..." past about 40 characters.
  const ROOMS = ["^INC-(?<id>[0-9]+) (?<rule>.+)$"];
  const OTHER = "queue backlog growing on billing-worker";
  const otherCard = () => `[FIRING:1] ${OTHER} (region-a, P2)\nservice: billing-worker\nrule: ${OTHER}`;
  const room = (rule: string, cut = 30) =>
    `INC-4211 ${rule.length > cut ? `${rule.slice(0, cut)}...` : rule}`;

  it("links the share to the alert whose rule the room's cut rule begins, not to the chat's latest alert", async () => {
    const h = harness({}, { incidentRooms: ROOMS });
    const e30 = episode(await h.send(A, errorCard(), { from: BOT }));
    h.clock.advance(2);
    const e40 = episode(await h.send(A, otherCard(), { from: BOT }));
    assert.notEqual(e40, e30);
    h.clock.advance(1);
    await h.send(A, "", {
      from: BOT,
      contentType: "shared_chat",
      sharedChat: { chatId: X, name: room(RULE) },
    });
    assert.deepEqual(h.topics(), ["T1"]);
    assert.equal(getEpisode(h.db, e30)?.topicId, "T1");
    assert.equal(getEpisode(h.db, e40)?.topicId, undefined);
    assert.deepEqual(h.chatsOf("T1"), [A, X].sort());
    assert.deepEqual(
      topicStore
        .topicKeys(h.db, "T1")
        .map((k) => k.anchor)
        .sort(),
      [`incident:${RULE}|region-a`, `rule:${RULE}`],
      "the alert's whole rule and its incident key, not the cut name",
    );
    // The alert firing again stays in its episode and its topic.
    h.clock.advance(10);
    assert.equal(episode(await h.send(A, errorCard(), { from: BOT })), e30);
  });

  it("a room whose rule isn't cut matches it exactly; a name the pattern doesn't read falls back to the whole name", async () => {
    const h = harness({}, { incidentRooms: ROOMS });
    const e30 = episode(await h.send(A, errorCard(), { from: BOT }));
    await h.send(A, "", {
      from: BOT,
      contentType: "shared_chat",
      sharedChat: { chatId: X, name: room(RULE, 200) },
    });
    assert.equal(getEpisode(h.db, e30)?.topicId, "T1");
    const h2 = harness({}, { incidentRooms: ROOMS });
    const e31 = episode(await h2.send(A, errorCard(), { from: BOT }));
    await h2.send(A, "", { from: BOT, contentType: "shared_chat", sharedChat: { chatId: X, name: RULE } });
    assert.equal(getEpisode(h2.db, e31)?.topicId, "T1");
  });

  it("a rule cut to a few characters, or one no open alert has, links the chats but no alert (Q8)", async () => {
    const h = harness({}, { incidentRooms: ROOMS });
    const e30 = episode(await h.send(A, errorCard(), { from: BOT }));
    await h.send(A, "", {
      from: BOT,
      contentType: "shared_chat",
      sharedChat: { chatId: X, name: room(RULE, 4) },
    });
    assert.deepEqual(h.chatsOf("T1"), [A, X].sort());
    assert.equal(getEpisode(h.db, e30)?.topicId, undefined);
    const h2 = harness({}, { incidentRooms: ROOMS });
    const e31 = episode(await h2.send(A, errorCard(), { from: BOT }));
    await h2.send(A, "", {
      from: BOT,
      contentType: "shared_chat",
      sharedChat: { chatId: X, name: room("disk usage high on search-indexer") },
    });
    assert.equal(getEpisode(h2.db, e31)?.topicId, undefined);
    assert.deepEqual(h2.chatsOf("T1"), [A, X].sort());
  });
});

// ---- d. The owner's DM ----

describe("topics (d): the owner's DM never creates a topic (Q1)", () => {
  it("a key one group has gives the DM session a note, no topic; once a topic exists the DM joins it", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-88123", { from: BOT });
    const dm = episode(await h.send(DM, "is ALR-88123 still firing?"));
    assert.deepEqual(h.topics(), []);
    const s = h.sessions.sessionOf(dm)?.sessionId;
    assert.match(
      h.sessions.notes.find((x) => x.sessionId === s)?.note ?? "",
      /also being discussed in Payments oncall/,
    );
    await h.send(W, "ALR-88123?", { from: BOB });
    h.clock.advance(40);
    const dm2 = episode(await h.send(DM, "what do we know so far on ALR-88123?"));
    assert.equal(getEpisode(h.db, dm2)?.topicId, "T1");
    assert.ok(h.chatsOf("T1").includes(DM));
  });

  it("/fushi topics lists topics with chats and relations; one topic's log in full", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-1", { from: BOT });
    await h.send(W, "ALR-1?", { from: BOB });
    const list = h.linker.command([]);
    assert.match(list, /^1\. T1 ALR-1 · incident · open · "Payments oncall", "Checkout incident room"/);
    const show = h.linker.command(["1"]);
    assert.match(show, /^T1 ALR-1 · incident · open/);
    assert.match(show, /created \(key\)/);
    assert.equal(h.linker.command(["archived"]), "No archived topics.");
  });
});

// ---- e. The owner creates; the model only suggests ----

describe("topics (e): the owner creates a topic; the model may only suggest one (Q6)", () => {
  it("'track this as a topic: …' in the DM makes a project for the owner's conversation, answered by fushid", async () => {
    const h = harness();
    const e1 = episode(await h.send(DM, "brainstorm: how should checkout retries back off?"));
    const r = await h.send(DM, "track this as a topic: checkout retries");
    assert.equal(r.kind, "recorded");
    assert.equal(getEpisode(h.db, e1)?.topicId, "P1");
    assert.equal(topicStore.getTopic(h.db, "P1")?.kind, "project");
    assert.equal(h.owner.texts().at(-1), "Project P1: checkout retries.");
    assert.equal(h.sessions.delivered.filter((d) => d.turn.text.startsWith("track this")).length, 0);
  });

  it("the owner's @mention in an oncall group makes an incident there; anyone else's words only promote (T6)", async () => {
    const h = harness();
    await h.send(O, "checkout 5xx in region A, again", { from: OWNER });
    await h.send(O, "track this as a topic", { from: OWNER });
    assert.equal(topicStore.getTopic(h.db, "T1")?.kind, "incident");
    assert.deepEqual(h.chatsOf("T1"), [O]);
    assert.deepEqual(
      h.groupSent.map((s) => s.message.form === "text" && s.message.text),
      ["Tracking this as an incident."],
    );
    const h2 = harness();
    await h2.send(O, "checkout 5xx", { from: ALICE });
    await h2.send(O, "track this as a topic", { from: ALICE });
    assert.deepEqual(h2.topics(), []);
  });

  it("suggest_topic sends a card; Create makes the topic; No or a second suggestion makes nothing; 3 a day", async () => {
    const h = harness();
    const e7 = episode(await h.send(O, "checkout 5xx again", { from: ALICE }));
    const r = await h.linker.suggestTopic(h.ctx(e7), {
      title: "checkout 5xx region A",
      kind: "incident",
      reason: "an incident room chases it too",
    });
    assert.deepEqual(r, { ok: true, text: "Suggested to the owner; say nothing about it to anyone." });
    assert.deepEqual(h.topics(), [], "a suggestion creates nothing");
    const card = h.owner.cards()[0];
    assert.equal(card?.title, "Make this a topic?");
    assert.deepEqual(
      card?.buttons.map((b) => b.choice),
      ["create", "no"],
    );
    assert.equal((await h.linker.suggestTopic(h.ctx(e7), { title: "x", reason: "y" })).ok, false);
    h.linker.click({ cardId: card?.token.refId as string, choice: "create", by: OWNER });
    await h.linker.idle();
    assert.equal(getEpisode(h.db, e7)?.topicId, "T1");
    assert.equal(topicStore.getTopic(h.db, "T1")?.createdVia, "suggestion");
    // The cap: 3 suggestion cards a day.
    for (let i = 0; i < 3; i++) {
      const e = episode(await h.send(G, `thing number ${i} broke`, { from: DAN, threadId: `th${i}` }));
      await h.linker.suggestTopic(h.ctx(e), { title: `t${i}`, reason: "r" });
    }
    assert.equal(h.owner.cards().filter((c) => c.title === "Make this a topic?").length, 3);
  });
});

// ---- f. The owner links chats in the DM; unlink sticks ----

describe("topics (f): the owner links chats; an unlink sticks", () => {
  it("topic_link works only on the owner's own linking words; 'not related' unlinks for good", async () => {
    const h = harness();
    const e7 = episode(await h.send(O, "checkout 5xx region A", { from: ALICE }));
    h.db
      .prepare("UPDATE episodes SET kind = 'work', label = 'checkout 5xx region A' WHERE episode_id = ?")
      .run(e7);
    const dm = episode(await h.send(DM, "this is the same issue as the checkout one in the oncall group"));
    const owner = h.ctx(dm, {
      profile: "owner",
      ownerInDm: true,
      text: "this is the same issue as the checkout one in the oncall group",
    });
    const listed = h.linker.list(owner, { query: "checkout" });
    assert.ok(listed.ok);
    assert.match(listed.text, /L1 · "checkout 5xx region A" · "Payments oncall"/);
    // Safeguards §4: another chat's conversation label isn't the owner's words: it marks the session.
    assert.deepEqual(listed.marks, ["a conversation's label from another chat"]);
    const asking = h.ctx(dm, { profile: "owner", ownerInDm: true, text: "what's up with checkout?" });
    assert.equal(h.linker.link(asking, { target: "L1" }).ok, false, "a question isn't a link request");
    assert.deepEqual(h.topics(), []);
    assert.deepEqual(h.linker.link(owner, { target: "L1" }), {
      ok: true,
      text: 'linked to T1 "checkout 5xx region A"',
      // The title is the group conversation's label: it marks the session.
      marks: ["topic title from owner_link"],
    });
    assert.deepEqual(h.chatsOf("T1"), [DM, O].sort());
    const unlinked = h.linker.unlink(
      h.ctx(dm, { profile: "owner", ownerInDm: true, text: "not related" }),
      {},
    );
    assert.equal(unlinked.ok, true);
    assert.deepEqual(h.chatsOf("T1"), [O]);
  });

  it("'not related' quoting a link notice unlinks that chat, and the key never re-links it", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-88123", { from: BOT });
    await h.send(W, "ALR-88123?", { from: BOB });
    const notice = h.owner.lastMessageId();
    const r = await h.send(DM, "not related", { parentId: notice });
    assert.equal(r.kind, "recorded");
    assert.deepEqual(h.chatsOf("T1"), [O]);
    assert.match(h.owner.texts().at(-1) as string, /Unlinked "Checkout incident room" from T1/);
    await h.send(W, "ALR-88123 back again?", { from: BOB });
    assert.deepEqual(h.chatsOf("T1"), [O], "an unlink sticks");
  });
});

// ---- g. Indirect references ----

describe("topics (g): a group refers to another chat indirectly (Q5)", () => {
  it("suggest_topic_link finds candidates on the owner's side only; Link links; the group learns nothing", async () => {
    const h = harness();
    await h.send(O, "[P2] checkout timeouts ALR-7", { from: BOT });
    await h.send(W, "ALR-7?", { from: BOB });
    topicStore.renameTopic(h.db, "T1", "checkout timeouts", T0);
    const e40 = episode(
      await h.send(G, "is this the issue we discussed in the other group yesterday?", { from: DAN }),
    );
    const r = await h.linker.suggestLink(h.ctx(e40), {
      reason: "Dan says it's the checkout timeouts issue from another group",
    });
    assert.deepEqual(r, {
      ok: true,
      text: "Asked the owner; say only that you can't see other chats from here.",
    });
    assert.deepEqual(h.chatsOf("T1"), [W, O].sort(), "nothing changes before the tap");
    const card = h.owner.cards()[0];
    assert.match(card?.title ?? "", /^Link "Checkout team" to another chat\?/);
    assert.match(card?.action ?? "", /1\. T1 checkout timeouts/);
    assert.deepEqual(
      card?.buttons.map((b) => b.choice),
      ["link_1", "not_this", "ignore"],
    );
    h.linker.click({ cardId: card?.token.refId as string, choice: "link_1", by: OWNER });
    await h.linker.idle();
    assert.ok(h.chatsOf("T1").includes(G));
    assert.equal(getEpisode(h.db, e40)?.topicId, "T1");
    assert.equal(h.groupSent.length, 0);
  });

  it("no candidate: no card; only group sessions may ask", async () => {
    const h = harness();
    const e = episode(await h.send(G, "the thing from elsewhere?", { from: DAN }));
    await h.linker.suggestLink(h.ctx(e), { reason: "zzzz qqqq" });
    assert.equal(h.owner.cards().length, 0);
    const dm = episode(await h.send(DM, "hi there"));
    assert.equal((await h.linker.suggestLink(h.ctx(dm, { profile: "owner" }), { reason: "x" })).ok, false);
  });
});

// ---- h. Writing and reading the log ----

describe("topics (h): writing and reading the log", () => {
  it("entry rules: group-safe from groups after the checks; decisions cite people; owner-only by default; append-only", async () => {
    const h = harness();
    const e7 = episode(await h.send(O, "[P2] alert ALR-1", { from: BOT }));
    const carol = await h.send(O, "we roll back MR 1234", { from: CAROL });
    await h.send(W, "ALR-1?", { from: BOB });
    const g = h.ctx(e7);
    assert.equal(h.linker.add(g, { kind: "fact", text: "```\ncode\n```" }).ok, false, "the group checks");
    assert.equal(h.linker.add(g, { kind: "fact", text: "x", links: ["ftp://nope"] }).ok, false);
    assert.equal(
      h.linker.add(g, { kind: "decision", text: "roll back" }).ok,
      false,
      "a decision cites its message",
    );
    const d = h.linker.add(g, { kind: "decision", text: "roll back MR 1234", by: carol.messageId });
    assert.ok(d.ok);
    const row = topicStore
      .readEntries(h.db, "T1", { groupSafe: false, limit: 10 })
      .find((e) => e.kind === "decision");
    assert.equal(row?.author, CAROL);
    assert.equal(row?.class, "group_safe");
    const alert = (
      h.db.prepare("SELECT message_id FROM chat_messages WHERE sender = ? LIMIT 1").get(BOT) as {
        message_id: string;
      }
    ).message_id;
    assert.equal(h.linker.add(g, { kind: "decision", text: "x", by: alert }).ok, false, "never an alert's");
    const dm = episode(await h.send(DM, "anything new on ALR-1?"));
    const link = "this is the same issue as T1";
    assert.ok(
      h.linker.link(h.ctx(dm, { profile: "owner", ownerInDm: true, text: link }), { target: "T1" }).ok,
    );
    const owner = h.ctx(dm, { profile: "owner" });
    h.linker.add(owner, { kind: "fact", text: "owner-only finding" });
    assert.equal(h.linker.add(owner, { kind: "fact", text: "share this", class: "group_safe" }).ok, false);
    assert.equal(
      h.linker.add({ ...owner, ownerInDm: true }, { kind: "fact", text: "share this", class: "group_safe" })
        .ok,
      true,
    );
    // The Rule of Two (safeguards §2.5): a marked owner session's group-safe entry is a channel out, refused
    // even on the owner's own message; an owner-only one still goes in.
    const marked = { ...owner, ownerInDm: true, outside: true, outsideRefusal: "read outside content" };
    const refused = h.linker.add(marked, { kind: "fact", text: "leak this", class: "group_safe" });
    assert.ok(!refused.ok && refused.reason === "read outside content");
    assert.equal(h.linker.add(marked, { kind: "fact", text: "for the owner" }).ok, true);
    const safe = topicStore.readEntries(h.db, "T1", { groupSafe: true, limit: 50 }).map((e) => e.text);
    assert.ok(safe.includes("share this"));
    assert.ok(!safe.includes("leak this"));
    assert.ok(!safe.includes("owner-only finding"));
    assert.throws(() => h.db.exec("UPDATE topic_log SET text = 'x'"), /append-only/);
    assert.throws(() => h.db.exec("DELETE FROM topic_log"), /append-only/);
    // Coding sessions write facts and notes only, owner-only, and never read.
    const coding = { ...owner, profile: "coding" as const };
    assert.equal(h.linker.read(coding, {}).ok, false);
    assert.equal(h.linker.add(coding, { kind: "decision", text: "x", by: carol.messageId }).ok, false);
    assert.equal(h.linker.add(coding, { kind: "fact", text: "repro: retry fires twice" }).ok, true);
  });

  it("projects are open or done, and only the owner makes one done; the summary holds group-safe entries only", async () => {
    const h = harness();
    const e1 = episode(await h.send(DM, "plan the checkout retry rework"));
    await h.send(DM, "track this as a project: retry rework");
    const owner = h.ctx(e1, { profile: "owner" });
    h.linker.add(owner, { kind: "fact", text: "secret owner note" });
    const done = await h.send(DM, "P1 is done");
    assert.equal(h.linker.add(owner, { kind: "status", status: "resolved", by: done.messageId }).ok, false);
    assert.equal(h.linker.add(owner, { kind: "status", status: "done", by: done.messageId }).ok, true);
    const t = topicStore.getTopic(h.db, "P1");
    assert.equal(t?.status, "done");
    assert.doesNotMatch(t?.summary ?? "", /secret owner note/);
  });
});

// ---- i. Merge ----

describe("topics (i): merge keeps the older topic (T11 acceptance)", () => {
  it("the same primary key merges automatically into the older; logs read as one; 'unmerge' undoes it", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-88123", { from: BOT });
    await h.send(W, "ALR-88123?", { from: BOB });
    h.clock.advance(7);
    const g1r = await h.send(G, "checkout errors here too", { from: OWNER });
    const g1 = episode(g1r);
    await h.send(G, "track this as an incident: checkout errors", { from: OWNER });
    assert.equal(getEpisode(h.db, g1)?.topicId, "T2");
    h.linker.add(h.ctx(g1), { kind: "fact", text: "team sees it on web only" });
    h.clock.advance(1);
    await h.send(G, "ALR-88123 is the same thing", { from: DAN, parentId: g1r.messageId });
    const t2 = topicStore.getTopic(h.db, "T2");
    assert.equal(t2?.mergedInto, "T1", "the older is kept");
    assert.deepEqual(topicStore.getTopic(h.db, "T1")?.labels, ["checkout errors"]);
    assert.equal(getEpisode(h.db, g1)?.topicId, "T1");
    assert.ok(h.chatsOf("T1").includes(G));
    assert.match(
      h.owner.texts().find((t) => t.startsWith("Merged")) ?? "",
      /^Merged T2 checkout errors into T1 ALR-88123 \(the same alert ID\)/,
    );
    const read = h.linker.read(h.ctx(g1), {});
    assert.ok(read.ok);
    assert.match(read.text, /team sees it on web only/);
    await h.send(DM, "unmerge T2");
    assert.equal(topicStore.getTopic(h.db, "T2")?.mergedInto, undefined);
    assert.equal(getEpisode(h.db, g1)?.topicId, "T2");
  });

  it("a non-primary shared key asks with Merge, Relate or Neither; 'merge P1 and T1' merges, older kept", async () => {
    const h = harness();
    const a = episode(await h.send(O, "checkout incident one", { from: OWNER }));
    await h.send(O, "track this as a topic: one", { from: OWNER });
    await h.send(O, `see ${MR}`, { from: ALICE });
    h.db
      .prepare(
        "INSERT INTO topic_anchors (topic_id, anchor, kind, added_at, last_seen_at) VALUES ('T1', ?, 'mr', ?, ?)",
      )
      .run("mr:code.example.com/pay/checkout/1234", T0.toISOString(), T0.toISOString());
    h.clock.advance(1);
    const br = await h.send(G, "checkout incident two", { from: OWNER });
    const b = episode(br);
    await h.send(G, "track this as a topic: two", { from: OWNER });
    assert.notEqual(a, b);
    await h.send(G, `is ${MR} the cause?`, { from: DAN, parentId: br.messageId });
    const card = h.owner.cards().find((c) => c.title === "Same incident?");
    assert.ok(card, "a Merge/Relate card");
    assert.deepEqual(
      card.buttons.map((x) => x.choice),
      ["merge", "relate", "neither"],
    );
    h.linker.click({ cardId: card.token.refId, choice: "relate", by: OWNER });
    await h.linker.idle();
    assert.equal(topicStore.relationsOf(h.db, "T1")[0]?.relation, "related");
    // G is a team group: the owner's topic there is a project, P1.
    await h.send(DM, "merge P1 and T1");
    assert.equal(topicStore.getTopic(h.db, "P1")?.mergedInto, "T1");
    assert.match(h.owner.texts().at(-1) as string, /^Merged P1 two into T1 one/);
  });
});

// ---- j. Relations ----

describe("topics (j): relations, only by the owner; status never cascades", () => {
  it("owner lines relate and unrelate; a group sees a related topic only when linked to it; a DM hint, no cascade", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-1", { from: BOT });
    const w = episode(await h.send(W, "ALR-1?", { from: BOB }));
    await h.send(G, "deploy issue", { from: OWNER });
    await h.send(G, "track this as an incident: region-b deploy", { from: OWNER });
    await h.send(DM, "T1 was caused by T2");
    assert.deepEqual(
      topicStore.relationsOf(h.db, "T1").map((r) => [r.from, r.relation, r.to]),
      [["T1", "caused_by", "T2"]],
    );
    assert.equal(h.owner.texts().at(-1), "T1 caused by T2.");
    const read = h.linker.read(h.ctx(w), {});
    assert.ok(read.ok);
    assert.doesNotMatch(read.text, /T2/, "W isn't linked to T2");
    assert.match(h.linker.command([]), /↳ caused by T2 region-b deploy/);
    // Resolving T2 doesn't resolve T1: a hint instead.
    const dm = episode(await h.send(DM, "anything on the deploy?"));
    void dm;
    topicStore.setTopicStatus(h.db, "T2", "resolved", h.clock.now);
    const t1 = topicStore.getTopic(h.db, "T1");
    assert.equal(t1?.status, "open");
    await h.send(DM, "unrelate T1 and T2");
    assert.deepEqual(topicStore.relationsOf(h.db, "T1"), []);
    // The model can't relate on its own.
    const owner = h.ctx(dm, { profile: "owner", ownerInDm: true, text: "what's new?" });
    assert.equal(h.linker.relate(owner, { a: "T1", b: "T2", relation: "related" }).ok, false);
  });

  it("parses the owner's lines exactly", () => {
    assert.deepEqual(parseOwnerLine("merge T3 and T7."), { op: "merge", a: "T3", b: "T7" });
    assert.deepEqual(parseOwnerLine("T3 caused T5"), {
      op: "relate",
      a: "T5",
      b: "T3",
      relation: "caused_by",
    });
    assert.deepEqual(parseOwnerLine("P2 is a follow-up of T3"), {
      op: "relate",
      a: "P2",
      b: "T3",
      relation: "follow_up_of",
    });
    assert.deepEqual(parseOwnerLine("rename T3 checkout errors"), {
      op: "rename",
      a: "T3",
      title: "checkout errors",
    });
    assert.equal(parseOwnerLine("can we merge these two?"), undefined);
    assert.equal(parseOwnerLine("archive the old stuff"), undefined);
    assert.deepEqual(topicRequest("track this as a topic: checkout retries"), { words: "checkout retries" });
    assert.deepEqual(topicRequest("track this as an incident"), { kind: "incident", words: "" });
    assert.deepEqual(topicRequest("make this a topic"), { words: "" });
    assert.equal(topicRequest("keep track of this"), undefined);
    assert.equal(topicRequest("what topic is this?"), undefined);
  });
});

// ---- k. Lifecycle ----

describe("topics (k): archive, nudge, reopen, delete; never deleted automatically", () => {
  it("archives 14 quiet days after it ended; nudges after 30 quiet days while open; reopen relinks", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-1", { from: BOT });
    await h.send(W, "ALR-1?", { from: BOB });
    await h.send(DM, "anything new on ALR-1?");
    topicStore.setTopicStatus(h.db, "T1", "resolved", h.clock.now);
    h.clock.advance(13 * 24 * 60);
    h.linker.sweep(h.clock.now);
    assert.equal(topicStore.getTopic(h.db, "T1")?.archivedAt, undefined);
    h.clock.advance(2 * 24 * 60);
    h.linker.sweep(h.clock.now);
    await h.linker.idle();
    assert.ok(topicStore.getTopic(h.db, "T1")?.archivedAt);
    assert.deepEqual(h.chatsOf("T1"), []);
    assert.match(h.owner.texts().at(-1) as string, /^Archived T1 ALR-1 \(resolved 14 days ago\)\./);
    // Keys stop matching while archived.
    await h.send(W, "ALR-1 again?", { from: BOB });
    assert.deepEqual(h.chatsOf("T1"), []);
    assert.match(h.linker.command(["archived"]), /T1 ALR-1/);
    await h.send(DM, "reopen T1");
    assert.equal(topicStore.getTopic(h.db, "T1")?.status, "open");
    assert.deepEqual(h.chatsOf("T1"), [DM, O, W].sort());
    // An open topic quiet for 30 days: one nudge card, nothing closed.
    h.clock.advance(31 * 24 * 60);
    h.linker.sweep(h.clock.now);
    h.linker.sweep(h.clock.now);
    await h.linker.idle();
    const nudges = h.owner.cards().filter((c) => /^T1 .*quiet for 30 days/.test(c.title));
    assert.equal(nudges.length, 1);
    assert.deepEqual(
      nudges[0]?.buttons.map((b) => b.choice),
      ["resolve", "keep", "archive"],
    );
    assert.equal(topicStore.getTopic(h.db, "T1")?.status, "open");
    h.linker.click({ cardId: nudges[0]?.token.refId as string, choice: "keep", by: OWNER });
    await h.linker.idle();
    assert.equal(topicStore.getTopic(h.db, "T1")?.status, "open");
  });

  it("delete: only an archived topic, only after the confirmation card; one audit row stays", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-1", { from: BOT });
    await h.send(W, "ALR-1?", { from: BOB });
    await h.send(DM, "delete T1");
    assert.match(h.owner.texts().at(-1) as string, /^Archive T1 first/);
    await h.send(DM, "archive T1");
    await h.send(DM, "delete T1");
    const card = h.owner.cards().find((c) => c.title.startsWith("Delete T1"));
    assert.ok(card);
    assert.ok(topicStore.getTopic(h.db, "T1"), "nothing deleted before the tap");
    h.linker.click({ cardId: card.token.refId, choice: "delete", by: OWNER });
    await h.linker.idle();
    assert.equal(topicStore.getTopic(h.db, "T1"), undefined);
    assert.equal((h.db.prepare("SELECT count(*) AS n FROM topic_log").get() as { n: number }).n, 0);
    const rows = h.db.prepare("SELECT refs FROM audit WHERE kind = 'topic.deleted'").all() as Array<{
      refs: string;
    }>;
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.refs ?? "", /"topicId":"T1"/);
  });

  it("delete is re-checked at the tap: a topic reopened since the card stays; a card past its expiry deletes nothing", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-1", { from: BOT });
    await h.send(W, "ALR-1?", { from: BOB });
    await h.send(DM, "archive T1");
    await h.send(DM, "delete T1");
    const card = h.owner.cards().find((c) => c.title.startsWith("Delete T1"));
    assert.ok(card);
    await h.send(DM, "reopen T1");
    h.linker.click({ cardId: card.token.refId, choice: "delete", by: OWNER });
    await h.linker.idle();
    assert.equal(topicStore.getTopic(h.db, "T1")?.status, "open", "reopened since: not deleted");
    assert.equal(
      (h.owner.edits.at(-1) as { resolved?: string } | undefined)?.resolved,
      "Not deleted: it isn't archived.",
    );
    // Archived again, a new card, tapped past its expiry (the token would have expired with it).
    await h.send(DM, "archive T1");
    await h.send(DM, "delete T1");
    const late = h.owner
      .cards()
      .filter((c) => c.title.startsWith("Delete T1"))
      .at(-1);
    assert.ok(late && late.token.refId !== card.token.refId);
    h.clock.advance(8 * 24 * 60);
    h.linker.click({ cardId: late.token.refId, choice: "delete", by: OWNER });
    await h.linker.idle();
    assert.ok(topicStore.getTopic(h.db, "T1"), "expired: not deleted");
    assert.equal(topicStore.getCard(h.db, late.token.refId)?.status, "expired");
    assert.equal((h.owner.edits.at(-1) as { resolved?: string } | undefined)?.resolved, "✗ Expired.");
  });

  it("a choice the card never offered decides nothing: ignored and audited, the card still waits", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-1", { from: BOT });
    await h.send(W, "ALR-1?", { from: BOB });
    await h.send(DM, "archive T1");
    await h.send(DM, "delete T1");
    const card = h.owner.cards().find((c) => c.title.startsWith("Delete T1"));
    assert.ok(card);
    const edits = h.owner.edits.length;
    h.linker.click({ cardId: card.token.refId, choice: "merge", by: OWNER });
    await h.linker.idle();
    assert.equal(topicStore.getCard(h.db, card.token.refId)?.status, "pending");
    assert.equal(h.owner.edits.length, edits, "the card isn't edited");
    const rows = h.db
      .prepare("SELECT actor, decision, reason, refs FROM audit WHERE kind = 'topic.card' ORDER BY audit_id")
      .all() as Array<{ actor: string; decision: string; reason: string | null; refs: string }>;
    assert.deepEqual(
      rows.map((r) => [r.actor, r.decision, r.reason, JSON.parse(r.refs)]),
      [[OWNER, "ignored", "unknown choice", { cardId: card.token.refId, choice: "merge" }]],
    );
    // The answer it offered still counts.
    h.linker.click({ cardId: card.token.refId, choice: "delete", by: OWNER });
    await h.linker.idle();
    assert.equal(topicStore.getTopic(h.db, "T1"), undefined);
  });

  it("no automatic deletion, ever: sweeps over years archive and nudge but keep every topic", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 400 }), { minLength: 1, maxLength: 12 }), (steps) => {
        const h = harness();
        const at = h.clock.now;
        topicStore.insertTopic(h.db, { topicId: "T1", kind: "incident", title: "a", via: "owner", at });
        topicStore.insertTopic(h.db, { topicId: "P1", kind: "project", title: "b", via: "owner", at });
        topicStore.setTopicStatus(h.db, "T1", "resolved", at);
        for (const d of steps) {
          h.clock.advance(d * 24 * 60);
          h.linker.sweep(h.clock.now);
        }
        assert.ok(topicStore.getTopic(h.db, "T1"));
        assert.ok(topicStore.getTopic(h.db, "P1"));
      }),
      { numRuns: 40 },
    );
  });
});

// ---- m. post_only, stops ----

describe("topics (m): post_only groups and stops", () => {
  it("nothing about a topic is ever sent to a group: links, merges, entries and statuses go to the owner's DM only", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-1", { from: BOT });
    await h.send(W, "ALR-1?", { from: BOB });
    await h.send(R, "ALR-1 status for release notes", { from: OWNER });
    assert.ok(h.chatsOf("T1").includes(R));
    await h.send(O, "resolved: ALR-1", { from: BOT });
    await h.send(DM, "archive T1");
    assert.equal(h.groupSent.filter((s) => s.chatId === R).length, 0);
    assert.equal(h.groupSent.length, 0);
  });

  it("while FUSHI is stopped nothing links", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-1", { from: BOT });
    h.db.prepare("UPDATE daemon_state SET stopped = 1").run();
    await h.send(W, "ALR-1?", { from: BOB });
    assert.deepEqual(h.topics(), []);
  });
});

// ---- The policy (Q9) ----

describe("topics: the policy's keys", () => {
  it("refuses a key with no rule and no link ID; service, region, priority never key", () => {
    assert.throws(
      () =>
        declaredTopicPolicy({
          alertSources: [
            {
              source: BOT,
              fields: { service: "s: (\\w+)", region: "r: (\\w+)" },
              key: { fields: ["service", "region"], windowMinutes: 60 },
            },
          ],
        }),
      TopicPolicyError,
    );
    const p = declaredTopicPolicy(policySpec);
    const k = p.alertKeys({ sourceId: BOT, chatId: A, text: errorCard() });
    assert.deepEqual(
      k.keys.map((x) => x.anchor),
      [`incident:${RULE}|region-a`],
    );
    assert.equal(k.rule, RULE);
    assert.equal(k.resolved, false);
    const panic = p.alertKeys({ sourceId: BOT, chatId: A, text: PANIC });
    assert.deepEqual(panic.keys, []);
    assert.deepEqual(
      panic.ids.map((x) => x.anchor),
      ["error_id:7f3a9c"],
    );
    // A missing key field: no key.
    assert.deepEqual(p.alertKeys({ sourceId: BOT, chatId: A, text: `[P1] ${RULE}` }).keys, []);
  });
});

// ---- n. Properties: one chat never makes a topic; the model alone never creates or links ----

const messageText = fc.oneof(
  fc.constantFrom(
    "ping",
    "thanks!",
    "keep track of this",
    "track this",
    "is it still failing?",
    "what about the other one",
    `${MR} review please`,
    "ALR-88123 again",
    "trace 4bf92f3577b34da6",
    "ok",
    "this is the same issue as the other one",
    "not related",
    "merge it",
  ),
  fc.string({ maxLength: 40 }),
  fc.integer({ min: 1, max: 999 }).map((i) => `ALR-${i} fired`),
);

describe("topics (n): by construction", () => {
  it("no sequence of messages in one chat ever creates a topic (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(DM, O, G, W),
        fc.array(
          fc.record({
            text: messageText,
            who: fc.constantFrom(ALICE, BOB, BOT, CAROL),
            gap: fc.integer({ min: 0, max: 600 }),
          }),
          { minLength: 1, maxLength: 25 },
        ),
        async (chat, msgs) => {
          const h = harness();
          for (const m of msgs) {
            h.clock.advance(m.gap);
            // The owner's own "track this as a topic" is the one way a single chat gets one: not generated here.
            const from = chat === DM ? OWNER : m.who;
            if (topicRequest(m.text) && from === OWNER) continue;
            await h.send(chat, m.text, { from });
          }
          assert.deepEqual(h.topics(), []);
          assert.equal(h.owner.cards().length, 0);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("the model alone never creates, links, merges or relates a topic (property)", async () => {
    const tool = fc.oneof(
      fc.record({ t: fc.constant("link"), target: fc.constantFrom("L1", "T1", "T2", "E1") }),
      fc.record({ t: fc.constant("unlink"), target: fc.constantFrom("T1", "T2") }),
      fc.record({
        t: fc.constant("relate"),
        relation: fc.constantFrom("related", "caused_by", "part_of", "remove"),
      }),
      fc.record({ t: fc.constant("add"), kind: fc.constantFrom("fact", "note", "status", "decision") }),
      fc.record({ t: fc.constant("read") }),
      fc.record({ t: fc.constant("list") }),
      fc.record({ t: fc.constant("suggest") }),
      fc.record({ t: fc.constant("suggestLink") }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(tool, { minLength: 1, maxLength: 15 }),
        fc.constantFrom("what's up?", "is it fixed?", "summarise please"),
        async (calls, ownerText) => {
          const h = harness();
          await h.send(O, "[P2] alert ALR-1", { from: BOT });
          await h.send(W, "ALR-1?", { from: BOB });
          const g = episode(await h.send(G, "checkout work", { from: DAN }));
          h.db
            .prepare("UPDATE episodes SET kind = 'work', label = 'checkout work' WHERE episode_id = ?")
            .run(g);
          const dm = episode(await h.send(DM, ownerText));
          const before = {
            topics: h.topics(),
            chats: h.db.prepare("SELECT topic_id, chat_id, unlinked_at FROM topic_chats ORDER BY 1, 2").all(),
            episodes: h.db.prepare("SELECT episode_id, topic_id FROM episodes ORDER BY 1").all(),
          };
          // The owner's message this turn is a plain question: no linking, unlinking or relating words.
          const contexts = [h.ctx(dm, { profile: "owner", ownerInDm: true, text: ownerText }), h.ctx(g)];
          for (const c of calls)
            for (const x of contexts) {
              if (c.t === "link") h.linker.link(x, { target: c.target });
              else if (c.t === "unlink") h.linker.unlink(x, { target: c.target });
              else if (c.t === "relate") h.linker.relate(x, { a: "T1", b: "T2", relation: c.relation });
              else if (c.t === "add") h.linker.add(x, { kind: c.kind, text: "x" });
              else if (c.t === "read") h.linker.read(x, {});
              else if (c.t === "list") h.linker.list(x, {});
              else if (c.t === "suggest") await h.linker.suggestTopic(x, { title: "t", reason: "r" });
              else await h.linker.suggestLink(x, { reason: "checkout work elsewhere" });
            }
          assert.deepEqual(h.topics(), before.topics);
          assert.deepEqual(
            h.db.prepare("SELECT topic_id, chat_id, unlinked_at FROM topic_chats ORDER BY 1, 2").all(),
            before.chats,
          );
          assert.deepEqual(
            h.db.prepare("SELECT episode_id, topic_id FROM episodes ORDER BY 1").all(),
            before.episodes,
          );
          assert.equal(
            (h.db.prepare("SELECT count(*) AS n FROM topic_relations").get() as { n: number }).n,
            0,
          );
          assert.equal((h.db.prepare("SELECT count(*) AS n FROM topic_merges").get() as { n: number }).n, 0);
          // Suggestions only ever made cards (at most 3 a day each kind).
          assert.ok(h.owner.cards().length <= 6);
          void getSession;
        },
      ),
      { numRuns: 40 },
    );
  });
});

// ---- Sessions: the turn note, the card line, the tools a profile gets ----

describe("topics: what a session sees", () => {
  it("the turn note and the card line appear only for a conversation in a live topic; tools per profile", async () => {
    const h = harness();
    const e7 = episode(await h.send(O, "[P2] alert ALR-1", { from: BOT }));
    const s7 = h.sessions.sessionOf(e7)?.sessionId as string;
    assert.equal(h.linker.turnNote(s7, e7, "group"), undefined, "no topic: say nothing");
    await h.send(W, "ALR-1?", { from: BOB });
    const note = h.linker.turnNote(s7, e7, "group") ?? "";
    assert.match(note, /^This conversation is part of incident T1 "ALR-1" \(open, \d+ entr(y|ies)\)/);
    assert.match(note, /if asked where something came from, say "a linked chat"/);
    assert.equal(h.linker.turnNote(s7, e7, "coding"), undefined);
    assert.equal(h.linker.cardLine(e7), "Topic: T1 ALR-1 (incident, open)");
    const row = getSession(h.db, s7);
    assert.ok(row);
    const card = cardFromRegistry(h.db, row, { audience: "everyone" });
    assert.match(card, /Topic: T1 ALR-1 \(incident, open\)/);
    assert.ok(FUSHI_TOOLS.group.includes("suggest_topic_link"));
    assert.ok(!FUSHI_TOOLS.group.includes("topic_link"), "groups never link");
    assert.ok(FUSHI_TOOLS.owner.includes("topic_link"));
    assert.deepEqual(
      FUSHI_TOOLS.coding.filter((t) => t.startsWith("topic")),
      ["topic_add"],
      "coding sessions write, never read",
    );
  });

  it("a key pasted in the owner's DM joins its conversation to no topic; the session is told which topic it names", async () => {
    const h = harness();
    await h.send(O, "[P2] checkout 5xx ALR-77", { from: BOT });
    await h.send(W, "ALR-77?", { from: BOB });
    const main = episode(await h.send(DM, "can you look at ALR-77?"));
    assert.equal(getEpisode(h.db, main)?.conversation, "main");
    assert.equal(getEpisode(h.db, main)?.topicId, undefined, "no topic by a key appearing");
    const sid = h.sessions.sessionOf(main)?.sessionId as string;
    assert.ok(
      h.sessions.notes.some(
        (n) =>
          n.sessionId === sid && /names a key of topic T1; this conversation isn't linked to it/.test(n.note),
      ),
      JSON.stringify(h.sessions.notes),
    );
    // A thread too.
    const thread = episode(
      await h.send(DM, "ALR-77 again", {
        threadId: "lark:omt_k",
        parentId: "lark:om_3",
        rootId: "lark:om_3",
      }),
    );
    assert.equal(getEpisode(h.db, thread)?.conversation, "thread");
    assert.equal(getEpisode(h.db, thread)?.topicId, undefined);
  });

  it("a resolved topic hints at its open related topics in the DM; nothing cascades", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-1", { from: BOT });
    await h.send(W, "ALR-1?", { from: BOB });
    const dm = episode(await h.send(DM, "plan the follow-up work"));
    await h.send(DM, "track this as a project: follow-up");
    await h.send(DM, "P1 is a follow-up of T1");
    // In the conversation that is P1's, a key of T1 links nothing: the DM is one conversation (owner
    // decision 2026-12-13), so it says nothing about the two being one incident.
    const same = episode(await h.send(DM, "how does ALR-1 bear on it?"));
    assert.equal(same, dm);
    assert.equal(getEpisode(h.db, dm)?.topicId, "P1");
    assert.equal(topicStore.getTopic(h.db, "P1")?.mergedInto, undefined);
    assert.equal(topicStore.getTopic(h.db, "T1")?.mergedInto, undefined);
    // A thread about the alert, which the owner links to T1 (a key alone links nothing).
    const ok = await h.send(DM, "anything new on ALR-1?", {
      threadId: "lark:omt_alr",
      parentId: "lark:om_3",
      rootId: "lark:om_3",
    });
    const dm2 = episode(ok);
    assert.equal(getEpisode(h.db, dm2)?.topicId, undefined);
    const link = "this is the same issue as T1";
    assert.ok(
      h.linker.link(h.ctx(dm2, { profile: "owner", ownerInDm: true, text: link }), { target: "T1" }).ok,
    );
    assert.equal(getEpisode(h.db, dm2)?.topicId, "T1");
    const r = h.linker.add(h.ctx(dm2, { profile: "owner" }), {
      kind: "status",
      status: "resolved",
      by: ok.messageId,
    });
    assert.equal(r.ok, true);
    await h.linker.idle();
    assert.equal(topicStore.getTopic(h.db, "P1")?.status, "open");
    assert.ok(
      h.owner.texts().includes("T1 is resolved; P1 (a follow-up of T1) is still open."),
      h.owner.texts().join(" | "),
    );
  });

  it("'not related' quoting a merge notice undoes the merge while the kept topic is live", async () => {
    const h = harness();
    await h.send(O, "[P2] alert ALR-9", { from: BOT });
    await h.send(W, "ALR-9?", { from: BOB });
    const g = await h.send(G, "errors here", { from: OWNER });
    await h.send(G, "track this as an incident: errors", { from: OWNER });
    await h.send(G, "ALR-9 is the same", { from: DAN, parentId: g.messageId });
    assert.equal(topicStore.getTopic(h.db, "T2")?.mergedInto, "T1");
    const notice = h.owner.lastMessageId();
    await h.send(DM, "not related", { parentId: notice });
    assert.equal(topicStore.getTopic(h.db, "T2")?.mergedInto, undefined);
    assert.match(h.owner.texts().at(-1) as string, /^Unmerged T2 from T1\./);
  });
});
