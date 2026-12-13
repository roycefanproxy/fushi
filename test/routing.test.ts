// T6 routing inside a chat, against fake sessions and a fake model (and, for the session side, the real
// session manager on a fake Agent SDK): every certain signal with no model call, the owner's DM asking
// the model (Q3) for a context-dependent message and a self-contained one going to chat, candidate caps
// and order, strict output validation, timeouts, asks and their answers, wrong-guess moves, topic seeds, idle close, busy queues, and that nothing crosses chats. No
// process starts and nothing connects anywhere.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SessionSummary } from "../protocol/v1.ts";
import type { MessageEvent, OutboundMessage } from "../src/core/adapter/contract.ts";
import { forwardTranscript } from "../src/core/adapter/forward.ts";
import type { AllowedDecision, RoutedMessage } from "../src/core/adapter/intake.ts";
import { Approvals } from "../src/core/approvals/index.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { aclSchema, PersonaConfig } from "../src/core/config/schema.ts";
import { Policy, PolicyFile, packTopicPolicy } from "../src/core/packs/index.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import {
  addAnchors,
  appendTranscript,
  chatMessage,
  createAsk,
  createEpisode,
  createTopic,
  type Db,
  decisionsOf,
  getAsk,
  getEpisode,
  getSession,
  insertSession,
  linkTopicToChat,
  listInbound,
  promoteEpisode,
  queuedForSession,
  recordChatMessage,
  recordCommandMessage,
  setAskMessage,
  setChatFloor,
  setStopped,
  updateSession,
} from "../src/core/registry/index.ts";
import { FIXED_LINES, fixedText } from "../src/core/replychecks/fixed.ts";
import {
  AnchorPatternError,
  askQuestion,
  CHAT_IDLE_MINUTES,
  ChatRouter,
  type ChatRouterOptions,
  chatSignal,
  closeRequest,
  compileAnchorPatterns,
  contextDependence,
  correctionRequest,
  EpisodeRefresher,
  extractAnchors,
  type ModelReply,
  newAnswer,
  openerLabel,
  ordinalAnswer,
  type RouteModel,
  type RouteResult,
  recordingChatPort,
  snippet,
  trackRequest,
  uniqueLabelMatch,
  validateChoice,
} from "../src/core/routing/index.ts";
import {
  type ChatPort,
  CORE_RULES,
  type ComposedTurn,
  capQuotes,
  type DeliverResult,
  LANGUAGE_LINE,
  needsLanguageLine,
  PersonaMemory,
  QUOTE_ENTRY_CHARS,
  QUOTE_FORWARD_CHARS,
  QUOTE_TOTAL_CHARS,
  type QuoteEntry,
  renderTurn,
  SessionManager,
  type SessionsForRouter,
  type StartSpec,
} from "../src/core/sessions/index.ts";
import {
  claudeRuntime,
  ROUTER_MODEL,
  type RouterSdk,
  routerOptions,
  SdkRouteModel,
  SPARE_MAX_PARKED_MS,
} from "../src/runtimes/claude/index.ts";
import type { Options, Query, SDKMessage, SpareProcess } from "../src/runtimes/claude/sdk.ts";
import { ManualClock } from "./support/clock.ts";
import { FakeSdk, init, success, until } from "./support/fake-sdk.ts";
import { LARK_ADAPTERS, LARK_NEVER, LARK_SESSIONS } from "./support/modules.ts";
import { migratedRegistry } from "./support/registry.ts";

const T0 = new Date("2026-11-12T10:00:00.000Z");
const OWNER = "lark:owner";
const TENANT = "lark:tenant";
const ALICE = "lark:alice";
const BOB = "lark:bob";
const BOT = "lark:alertbot";
const DM = "lark:oc_dm";
const TEAM = "lark:oc_team";
const OTHER = "lark:oc_other";
const ONCALL = "lark:oc_oncall";
const QUIET = "lark:oc_quiet";
const MR = "https://code.example.com/payments/checkout/-/merge_requests/1234";
const MR2 = "https://code.example.com/payments/checkout/-/merge_requests/77";

const acl = aclSchema(["lark"]).parse({
  owner: { id: OWNER, tenantId: TENANT },
  chats: [
    { id: TEAM, answer: "everyone", mode: "active" },
    { id: OTHER, answer: "everyone", mode: "active" },
    { id: ONCALL, kind: "oncall", answer: "everyone", mode: "active" },
    { id: QUIET, kind: "oncall", answer: "everyone", mode: "mention" },
  ],
  alertSources: [{ id: BOT, chats: "all" }],
});

// ---- Fakes ----

/** Records what the router asks of sessions; session rows go in the registry, as the real manager's do. */
class FakeSessions implements SessionsForRouter {
  readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }
  readonly delivered: Array<{ episodeId: string; turn: ComposedTurn }> = [];
  readonly started: StartSpec[] = [];
  readonly closed: string[] = [];
  readonly notes: Array<{ sessionId: string; note: string }> = [];
  readonly sessions = new Map<string, SessionSummary>();
  #n = 0;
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
    return sessionId;
  }
  sessionOf(episodeId: string): SessionSummary | undefined {
    return this.sessions.get(episodeId);
  }
  closeEpisode(episodeId: string): void {
    this.closed.push(episodeId);
    const s = this.sessions.get(episodeId);
    if (s) updateSession(this.db, s.sessionId, { status: "closed", closedAt: T0.toISOString() });
    this.sessions.delete(episodeId);
  }
  addNote(sessionId: string, note: string): void {
    this.notes.push({ sessionId, note });
  }
  /** Where a message (by its text) went: the episode it was delivered or started with. */
  episodeOf(text: string): string | undefined {
    const d = this.delivered.find((x) => x.turn.text.startsWith(text));
    if (d) return d.episodeId;
    return this.started.find((s) => s.first.some((t) => t.text.startsWith(text)))?.episodeId;
  }
  turnOf(text: string): ComposedTurn | undefined {
    return (
      this.delivered.find((x) => x.turn.text.startsWith(text))?.turn ??
      this.started.flatMap((s) => s.first).find((t) => t.text.startsWith(text))
    );
  }
}

class FakeModel implements RouteModel {
  readonly prompts: string[] = [];
  reply: (prompt: string) => ModelReply | Promise<ModelReply> = () => {
    throw new Error("the model must not be called here");
  };
  async decide(input: { prompt: string; timeoutMs: number }): Promise<ModelReply> {
    this.prompts.push(input.prompt);
    return this.reply(input.prompt);
  }
  answer(output: unknown, ms = 400): void {
    this.reply = () => ({ ok: true, output, ms, via: "spare" });
  }
}

class FakeRouterChat {
  readonly sent: Array<{ chatId: string; message: OutboundMessage; replyTo?: string }> = [];
  #n = 0;
  async send(chatId: string, message: OutboundMessage, o: { replyTo?: string }) {
    this.sent.push({ chatId, message, ...(o.replyTo ? { replyTo: o.replyTo } : {}) });
    return { ok: true as const, messageId: `lark:om_fushi${++this.#n}` };
  }
  texts(): string[] {
    return this.sent.flatMap((s) => (s.message.form === "text" ? [s.message.text] : []));
  }
  acks(): number {
    return this.sent.filter((s) => s.message.form === "ack").length;
  }
  /** Acks taken off because no turn will end for their message. */
  readonly unacked: string[] = [];
  unack(_chatId: string, messageId: string): void {
    this.unacked.push(messageId);
  }
}

function tempDb(): Db {
  return migratedRegistry(join(mkdtempSync(join(tmpdir(), "fushi-routing-")), "registry", "fushi.sqlite"));
}

interface H {
  db: Db;
  router: ChatRouter;
  sessions: FakeSessions;
  model: FakeModel;
  chat: FakeRouterChat;
  clock: { now: Date; advance(min: number): void };
  config: ReturnType<typeof PersonaConfig.parse>["routing"];
  send(
    chatId: string,
    text: string,
    o?: Partial<MessageEvent> & { decision?: AllowedDecision },
  ): Promise<RouteResult>;
  /**
   * A message whose conversation has to last: routed (the model, if asked, says "new"), then the episode it
   * landed in is promoted with its text as the label, as a brief or an approval would; strict model after.
   */
  work(chatId: string, text: string, o?: Partial<MessageEvent>, label?: string): Promise<RouteResult>;
  /** The same as `work` (a message starting another labelled episode while others are open). */
  fresh(chatId: string, text: string, o?: Partial<MessageEvent>): Promise<RouteResult>;
}

let n = 0;
function event(chatId: string, text: string, at: Date, o: Partial<MessageEvent> = {}): MessageEvent {
  n++;
  return {
    type: "message",
    dedupId: `lark:msg:${n}`,
    receivedAt: at.toISOString(),
    sentAt: at.toISOString(),
    chatId,
    chatKind: chatId === DM ? "dm" : "group",
    senderId: chatId === DM ? OWNER : ALICE,
    senderKind: "user",
    tenantId: TENANT,
    messageId: `lark:om_${n}`,
    mentions: [],
    mentionsBot: true,
    text,
    contentType: "text",
    attachments: [],
    ...o,
  };
}

function decisionFor(e: MessageEvent): AllowedDecision {
  if (e.senderId === BOT)
    return { kind: "alert", profile: "group", outsideContent: true, canCommand: false, groupKind: "oncall" };
  if (e.chatKind === "dm")
    return { kind: "allow", profile: "owner", outsideContent: false, canCommand: true, groupKind: null };
  return {
    kind: "allow",
    profile: "group",
    outsideContent: e.senderId !== OWNER,
    canCommand: false,
    groupKind: e.chatId === ONCALL || e.chatId === QUIET ? "oncall" : "team",
  };
}

function harness(
  o: {
    db?: Db;
    persona?: Record<string, unknown>;
    sessions?: SessionsForRouter;
    readMessage?: ChatRouterOptions["readMessage"];
    topics?: ChatRouterOptions["topics"];
    /** The owner's `sessions.ownerDm` (owner decision 2026-12-13); absent: restrict. */
    ownerDm?: ChatRouterOptions["ownerDm"];
  } = {},
): H {
  const db = o.db ?? tempDb();
  const clock = {
    now: T0,
    advance(min: number) {
      this.now = new Date(this.now.getTime() + min * 60_000);
    },
  };
  const sessions = new FakeSessions(db);
  const model = new FakeModel();
  const chat = new FakeRouterChat();
  const config = PersonaConfig.parse(o.persona ?? {}).routing;
  let ids = 0;
  const send: H["send"] = (chatId, text, opts = {}) => {
    const { decision, ...rest } = opts;
    const e = event(chatId, text, clock.now, rest);
    return router.handle({ event: e, decision: decision ?? decisionFor(e) } satisfies RoutedMessage);
  };
  const work: H["work"] = async (chatId, text, opts = {}, label = text) => {
    model.answer({ decision: "new", label, confidence: 0.9 });
    const r = await send(chatId, text, opts);
    model.reply = strict;
    if (r.kind === "new" || r.kind === "continue") promoteEpisode(db, r.episodeId, label);
    return r;
  };
  const router = new ChatRouter({
    db,
    audit: new AuditLog(db, { now: () => clock.now }),
    acl: () => acl,
    config: () => config,
    sessions: o.sessions ?? sessions,
    model,
    chat,
    anchorPatterns: () => compileAnchorPatterns([{ kind: "alert", pattern: "ALR-\\d+" }]),
    ...(o.readMessage ? { readMessage: o.readMessage, quoteReadTimeoutMs: 50 } : {}),
    ...(o.topics ? { topics: o.topics } : {}),
    ...(o.ownerDm ? { ownerDm: o.ownerDm } : {}),
    now: () => clock.now,
    timeZone: "UTC",
    newId: (kind) => `${kind === "episode" ? "E" : "Q"}${++ids}`,
  });
  return {
    db,
    router,
    sessions,
    model,
    chat,
    clock,
    config,
    send,
    work,
    fresh: work,
  };
}

const strict = (): ModelReply => {
  throw new Error("the model must not be called here");
};

const episodeOf = (r: RouteResult): string => {
  assert.ok(r.kind === "continue" || r.kind === "new", `expected an episode, got ${JSON.stringify(r)}`);
  return r.episodeId;
};

/** The owner writing in a group (the routing model's tests run in groups: the owner's DM routes no more). */
const OWNED = { senderId: OWNER };

/** E-aliases and T-aliases in a prompt, in order. */
const aliases = (prompt: string): string[] =>
  [...prompt.matchAll(/^([ET]\d+) · /gm)].map((m) => m[1] as string);

// ---- Tests ----

describe("router: certain signals (no model call)", () => {
  it("starts a chat episode in an empty group without the model (chat by default), and acks at once", async () => {
    const h = harness();
    const r = await h.send(TEAM, "why are checkout errors up in region A?");
    assert.equal(r.kind, "new");
    assert.equal(r.kind === "new" && r.method, "new_empty");
    assert.equal(h.model.prompts.length, 0);
    assert.equal(h.chat.acks(), 1);
    const ep = getEpisode(h.db, episodeOf(r));
    assert.equal(ep?.kind, "chat");
    assert.equal(ep?.label, "");
    assert.equal(ep?.conversation, undefined);
    assert.equal(h.sessions.started[0]?.profile, "group");
  });

  it("a turn carries when the message was sent and when fushid received it (the progress card's clock)", async () => {
    const h = harness();
    await h.send(DM, "how long ago?", { sentAt: "2026-11-12T09:59:00.000Z" });
    const turn = h.sessions.turnOf("how long ago?");
    assert.equal(turn?.receivedAt, "2026-11-12T09:59:00.000Z");
    assert.ok(turn?.arrivedAt !== undefined && turn.arrivedAt !== turn.receivedAt, String(turn?.arrivedAt));
  });

  it("a turn carries the people its message @mentions, by the name its text shows (only those with an ID)", async () => {
    const h = harness();
    const text = "the corn sticker is @Alex, not @Sam";
    await h.send(DM, text, {
      mentionSpans: [
        { start: text.indexOf("@Alex"), end: text.indexOf("@Alex") + 5, id: "lark:alex2" },
        { start: text.indexOf("@Sam"), end: text.indexOf("@Sam") + 4 },
      ],
    });
    assert.deepEqual(h.sessions.turnOf("the corn sticker")?.mentions, [{ name: "Alex", id: "lark:alex2" }]);
    await h.send(DM, "no mentions here");
    assert.equal(h.sessions.turnOf("no mentions here")?.mentions, undefined);
  });

  it("a thread is one episode: a new thread starts one bound to it, later thread messages continue it", async () => {
    const h = harness();
    await h.send(TEAM, "something unrelated first");
    const a = await h.send(TEAM, "deploy is stuck", { threadId: "lark:th_1", senderId: BOB });
    assert.equal(a.kind === "new" && a.method, "thread");
    h.clock.advance(120);
    const b = await h.send(TEAM, "still stuck?", { threadId: "lark:th_1", senderId: BOB });
    assert.equal(b.kind === "continue" && b.method, "thread");
    assert.equal(episodeOf(b), episodeOf(a));
    assert.equal(h.model.prompts.length, 0);
  });

  it("a reply or quote of FUSHI's or a person's message continues its episode, even a day later", async () => {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, "checkout p99 today?"));
    const s1 = h.sessions.sessionOf(e1)?.sessionId as string;
    h.router.recordOwn(TEAM, "lark:om_reply1", s1, "Checkout p99 today: 412 ms");
    await h.fresh(TEAM, "MR 77 review please", { senderId: BOB });
    const calls = h.model.prompts.length;
    h.clock.advance(24 * 60);
    const r = await h.send(TEAM, "and yesterday?", { senderId: BOB, parentId: "lark:om_reply1" });
    assert.equal(r.kind === "continue" && r.method, "reply");
    assert.equal(episodeOf(r), e1);
    const viaRoot = await h.send(TEAM, "same for region B", { senderId: BOB, rootId: "lark:om_reply1" });
    assert.equal(episodeOf(viaRoot), e1);
    assert.equal(h.model.prompts.length, calls);
    // The quoted text goes into the turn.
    assert.equal(h.sessions.turnOf("and yesterday?")?.quoted?.text, "Checkout p99 today: 412 ms");
  });

  it("an exact ID linked to an open episode of this chat continues it; a closed one reopens", async () => {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, `please review ${MR}`));
    await h.fresh(TEAM, "unrelated: lunch?", { senderId: BOB });
    const calls = h.model.prompts.length;
    h.clock.advance(60);
    const r = await h.send(TEAM, `any news on ${MR}?`, { senderId: BOB });
    assert.equal(r.kind === "continue" && r.method, "anchor");
    assert.equal(episodeOf(r), e1);
    assert.equal(h.model.prompts.length, calls);
    // Closed (owner said so): the same ID reopens it, with a fresh session seeded from what it knew.
    h.sessions.closeEpisode(e1);
    h.db
      .prepare("UPDATE episodes SET status = 'closed', closed_at = ? WHERE episode_id = ?")
      .run(h.clock.now.toISOString(), e1);
    const again = await h.send(TEAM, `${MR} got merged`, { senderId: BOB });
    assert.equal(episodeOf(again), e1);
    assert.equal(getEpisode(h.db, e1)?.status, "open");
    assert.equal(h.sessions.started.at(-1)?.episodeId, e1);
  });

  it("an exact ID linked to a long-running topic of this chat starts an episode seeded from the topic", async () => {
    const h = harness();
    createTopic(h.db, {
      topicId: "t-alr",
      title: "the checkout incident",
      anchorId: "alert:ALR-88123",
      summary: "5xx in region A since 10:00; rollback of a1b2c3 pending",
      longRunning: true,
      at: T0,
    });
    linkTopicToChat(h.db, "t-alr", TEAM, T0);
    await h.fresh(TEAM, "something else first");
    const calls = h.model.prompts.length;
    const r = await h.send(TEAM, "is ALR-88123 still firing?", { senderId: BOB });
    assert.equal(r.kind === "new" && r.method, "anchor");
    const spec = h.sessions.started.at(-1) as StartSpec;
    assert.deepEqual(spec.seed, {
      summary: "5xx in region A since 10:00; rollback of a1b2c3 pending",
      topic: "the checkout incident",
      topicId: "t-alr",
    });
    assert.equal(getEpisode(h.db, episodeOf(r))?.topicId, "t-alr");
    assert.equal(h.model.prompts.length, calls);
  });

  it("in a group, the person's only active episode continues within the window, not after it", async () => {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, "checkout errors in region A?"));
    await h.fresh(TEAM, "MR 77 review", { senderId: BOB });
    const calls = h.model.prompts.length;
    h.clock.advance(10);
    const r = await h.send(TEAM, "and region B?");
    assert.equal(r.kind === "continue" && r.method, "active");
    assert.equal(episodeOf(r), e1);
    assert.equal(h.model.prompts.length, calls);
    h.clock.advance(16);
    h.model.answer({ decision: "continue", id: "E1", label: "checkout errors", confidence: 0.9 });
    await h.send(TEAM, "did it recover?");
    assert.equal(h.model.prompts.length, calls + 1);
  });

  it("in a group, an exact ID no episode knows means maybe new: the active rule is skipped", async () => {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, "checkout errors in region A?"));
    h.clock.advance(2);
    h.model.answer({ decision: "new", label: "MR 1234 review", confidence: 0.9 });
    const r = await h.send(TEAM, `also review ${MR}`);
    assert.equal(r.kind === "new" && r.method, "model_new");
    assert.equal(h.model.prompts.length, 1);
    assert.notEqual(episodeOf(r), e1);
    // A new one is a conversation like any other: unlabelled until it has to last.
    assert.equal(getEpisode(h.db, episodeOf(r))?.kind, "chat");
    assert.equal(getEpisode(h.db, episodeOf(r))?.label, "");
  });
});

describe("router: the owner's DM is one conversation, threads their own (owner decision 2026-12-13)", () => {
  /** What the DM held before it was one conversation: two labelled conversations, one closed, and a topic. */
  function before(h: H): { open: string; closed: string } {
    const open = legacyEpisode(h, "Eopen", "checkout errors in region A?");
    h.router.recordOwn(
      DM,
      "lark:om_open",
      h.sessions.sessionOf(open)?.sessionId,
      "On the checkout errors: …",
    );
    addAnchors(h.db, open, DM, extractAnchors(MR, []), h.clock.now);
    const closed = legacyEpisode(h, "Eclosed", "MR 77 review");
    h.router.recordOwn(DM, "lark:om_closed", h.sessions.sessionOf(closed)?.sessionId, "MR 77 looks fine.");
    h.sessions.closeEpisode(closed);
    h.db
      .prepare("UPDATE episodes SET status = 'closed', closed_at = ? WHERE episode_id = ?")
      .run(h.clock.now.toISOString(), closed);
    createTopic(h.db, { topicId: "tp", title: "the payments migration", longRunning: true, at: T0 });
    linkTopicToChat(h.db, "tp", DM, T0);
    h.clock.advance(5);
    return { open, closed };
  }

  it("every message of the main timeline goes to the one conversation: no model, no question, nothing else", async () => {
    const h = harness();
    const { open, closed } = before(h);
    const first = await h.send(DM, "why are checkout errors up in region A?");
    assert.ok(first.kind === "new" && first.method === "main", JSON.stringify(first));
    const main = episodeOf(first);
    const ep = getEpisode(h.db, main);
    assert.deepEqual([ep?.kind, ep?.label, ep?.conversation, ep?.threadId], ["chat", "", "main", undefined]);
    assert.equal(h.sessions.started.at(-1)?.profile, "owner");
    for (const text of [
      "is it still failing?",
      "how do u handle random chats",
      "hi",
      "ok",
      `any news on ${MR}?`,
      "what about the migration?",
      "keep track of this",
      "done with the checkout one",
      "no, I meant the MR review",
      "yes",
      "?",
    ]) {
      h.clock.advance(1);
      const r = await h.send(DM, text);
      assert.ok(
        r.kind === "continue" && r.method === "main" && r.episodeId === main,
        `${text}: ${JSON.stringify(r)}`,
      );
    }
    assert.equal(h.model.prompts.length, 0, "the routing model is never asked");
    assert.deepEqual(h.chat.texts(), [], "no question, no 'Closed: …'");
    assert.equal(getEpisode(h.db, open)?.status, "open");
    assert.equal(getEpisode(h.db, closed)?.status, "closed");
    assert.deepEqual(h.sessions.closed, [closed], "nothing closed in text");
    const ep2 = getEpisode(h.db, main);
    assert.deepEqual([ep2?.kind, ep2?.label], ["chat", ""], "never promoted: nothing to tell it apart from");
    assert.equal(h.sessions.turnOf("is it still failing?")?.topic, undefined);
  });

  it("a quote-reply of any earlier message, open or closed conversation, is context and never navigation", async () => {
    const h = harness();
    const { open, closed } = before(h);
    const main = episodeOf(await h.send(DM, "hello"));
    for (const [id, text] of [
      ["lark:om_open", "On the checkout errors: …"],
      ["lark:om_closed", "MR 77 looks fine."],
    ] as const) {
      h.clock.advance(1);
      const r = await h.send(DM, `about this: ${id}`, { parentId: id });
      assert.ok(r.kind === "continue" && r.method === "main" && r.episodeId === main, JSON.stringify(r));
      const turn = h.sessions.turnOf(`about this: ${id}`);
      assert.deepEqual(
        turn?.quoteChain?.map((q) => q.text),
        [text],
      );
    }
    assert.equal(getEpisode(h.db, closed)?.status, "closed", "not reopened");
    assert.ok(!h.sessions.delivered.some((d) => d.episodeId === open || d.episodeId === closed));
    assert.equal(h.model.prompts.length, 0);
  });

  it("a reply to a coding session's or a job run's message goes to that lane, as before", async () => {
    const h = harness();
    await h.send(DM, "hello");
    jobRun(h);
    h.router.recordOwn(DM, "lark:om_job", "sjob", "Daily summary: 3 alerts.");
    h.clock.advance(1);
    const r = await h.send(DM, "which ones?", { parentId: "lark:om_job" });
    assert.ok(r.kind === "continue" && r.method === "reply" && r.episodeId === "Ejob", JSON.stringify(r));
  });

  it("a thread is a conversation of its own: started on its first message, continued, and the main one apart", async () => {
    const h = harness();
    const { main, thread } = await mainAndThread(h);
    assert.notEqual(thread, main);
    const ep = getEpisode(h.db, thread);
    assert.deepEqual(
      [ep?.kind, ep?.conversation, ep?.threadId, ep?.rootMessageId],
      ["chat", "thread", "lark:omt_x", `lark:om_${n}`],
    );
    // Its first message quotes where it started.
    assert.deepEqual(
      h.sessions.turnOf("an aside")?.quoteChain?.map((q) => q.text),
      ["On the main topic: done."],
    );
    h.clock.advance(60);
    const more = await h.send(DM, "more on the aside", IN_THREAD);
    assert.ok(more.kind === "continue" && more.method === "thread" && more.episodeId === thread);
    const back = await h.send(DM, "back to the main topic");
    assert.ok(back.kind === "continue" && back.method === "main" && back.episodeId === main);
    assert.equal(h.model.prompts.length, 0);
  });

  it("FUSHI's routing question from before: a reply answers it; any other message lets it go to the conversation", async () => {
    const h = harness();
    const { e2, askMsg, askId } = legacyAsk(h);
    const a = await h.send(DM, "the review", { parentId: askMsg });
    assert.ok(a.kind === "continue" && a.method === "answer" && a.episodeId === e2, JSON.stringify(a));
    assert.equal(getAsk(h.db, askId)?.status, "answered");
    const g = harness();
    const { askId: other } = legacyAsk(g);
    const r = await g.send(DM, "separately: when does the freeze start?");
    assert.equal(getAsk(g.db, other)?.status, "expired");
    const main = episodeOf(r);
    assert.equal(getEpisode(g.db, main)?.conversation, "main");
    assert.equal(g.sessions.episodeOf("is it still failing?"), main, "the held message went to it first");
    assert.ok(r.kind === "continue" && r.method === "main");
  });

  it("neither closes when idle nor is promoted: after 31 minutes or 8 days, the same conversations", async () => {
    const h = harness();
    before(h);
    const { main, thread } = await mainAndThread(h);
    h.clock.advance(31);
    await h.router.sweep();
    h.clock.advance(8 * 24 * 60);
    await h.router.sweep();
    assert.equal(getEpisode(h.db, main)?.status, "open");
    assert.equal(getEpisode(h.db, thread)?.status, "open");
    assert.ok(!h.sessions.closed.includes(main) && !h.sessions.closed.includes(thread));
    const r = await h.send(DM, "back again");
    assert.ok(r.kind === "continue" && r.episodeId === main);
    assert.equal(getEpisode(h.db, main)?.kind, "chat", "coming back after the window labels nothing");
    assert.equal(
      (h.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'episode.promoted'").get() as { n: number })
        .n,
      0,
    );
  });

  it("the first message after the upgrade carries on the chat episode the owner was in, if opened after /fushi new", async () => {
    const h = harness();
    createEpisode(h.db, {
      episodeId: "Echat",
      chatId: DM,
      label: "",
      origin: "message",
      kind: "chat",
      at: h.clock.now,
    });
    h.sessions.start({ episodeId: "Echat", chatId: DM, profile: "owner", first: [] });
    h.clock.advance(5);
    const r = await h.send(DM, "and now?");
    assert.ok(r.kind === "continue" && r.method === "main" && r.episodeId === "Echat", JSON.stringify(r));
    assert.equal(getEpisode(h.db, "Echat")?.conversation, "main");
    // One opened before the chat's last /fushi new is no conversation to carry on.
    const g = harness();
    createEpisode(g.db, {
      episodeId: "Eolder",
      chatId: DM,
      label: "",
      origin: "message",
      kind: "chat",
      at: g.clock.now,
    });
    g.clock.advance(1);
    setChatFloor(g.db, { chatId: DM, at: g.clock.now, by: OWNER });
    g.clock.advance(1);
    const s = await g.send(DM, "hello");
    assert.ok(s.kind === "new" && s.method === "main");
    assert.equal(getEpisode(g.db, "Eolder")?.conversation, undefined);
  });

  it("a conversation whose session the skills check ended resumes it; one the owner killed starts fresh", async () => {
    const ended = (h: H, ep: string, sdk: string, by: string) => {
      const sid = h.sessions.sessionOf(ep)?.sessionId as string;
      updateSession(h.db, sid, { sdkSessionId: sdk, status: "closed", closedAt: h.clock.now.toISOString() });
      new AuditLog(h.db).write({
        actor: by,
        kind: "session.kill",
        decision: "closed",
        refs: { sessionId: sid },
      });
      h.sessions.sessions.delete(ep);
      h.clock.advance(1);
    };
    const h = harness();
    const main = episodeOf(await h.send(DM, "hello"));
    ended(h, main, "sdk-main", "skills-check");
    const r = await h.send(DM, "still there?");
    assert.ok(r.kind === "continue" && r.episodeId === main);
    assert.equal(h.sessions.started.at(-1)?.resume, "sdk-main", "fushid's own housekeeping: resumed");
    // A kill drops what steered it (owner decision 2026-12-13): fresh, in the same conversation.
    ended(h, main, "sdk-main-2", "console");
    const k = await h.send(DM, "and now?");
    assert.ok(k.kind === "continue" && k.episodeId === main);
    assert.equal(h.sessions.started.at(-1)?.resume, undefined, "a kill: fresh");
    // A group's episode starts fresh, as before.
    const g = harness();
    const ep = episodeOf(await g.send(TEAM, "hello"));
    ended(g, ep, "sdk-group", "skills-check");
    await g.send(TEAM, "still there?");
    assert.equal(g.sessions.started.at(-1)?.resume, undefined);
  });

  it("the side lanes come before the thread rule: a thread on a coding session's or a job run's message is theirs", async () => {
    const h = harness();
    await h.send(DM, "hello");
    h.db.exec("PRAGMA foreign_keys = OFF");
    createEpisode(h.db, {
      episodeId: "Ecode",
      chatId: DM,
      label: "Coding: retry",
      origin: "coding",
      rootMessageId: "lark:om_hdr",
      at: T0,
    });
    h.db.exec("PRAGMA foreign_keys = ON");
    recordChatMessage(h.db, {
      chatId: DM,
      messageId: "lark:om_hdr",
      episodeId: "Ecode",
      sender: "fushi",
      fromFushi: true,
      sentAt: h.clock.now,
      text: "Coding: retry. Reply in this message's thread to talk to it.",
    });
    jobRun(h);
    h.router.recordOwn(DM, "lark:om_job", "sjob", "Daily summary: 3 alerts.");
    assert.equal(
      getEpisode(h.db, "Ejob")?.rootMessageId,
      "lark:om_job",
      "a job run's first message is its root",
    );
    h.router.recordOwn(DM, "lark:om_job2", "sjob", "and one more");
    assert.equal(getEpisode(h.db, "Ejob")?.rootMessageId, "lark:om_job", "only the first");
    h.clock.advance(1);
    const inCoding = { threadId: "lark:omt_c", parentId: "lark:om_hdr", rootId: "lark:om_hdr" };
    const a = await h.send(DM, "use the main branch", inCoding);
    assert.ok(a.kind === "continue" && a.episodeId === "Ecode" && a.method === "thread", JSON.stringify(a));
    assert.equal(getEpisode(h.db, "Ecode")?.threadId, "lark:omt_c", "its thread is bound to it");
    // Later messages there find it by the thread alone (its root may be long pruned).
    const b = await h.send(DM, "and add a test", { threadId: "lark:omt_c" });
    assert.ok(b.kind === "continue" && b.episodeId === "Ecode", JSON.stringify(b));
    const j = await h.send(DM, "which ones?", {
      threadId: "lark:omt_j",
      parentId: "lark:om_job",
      rootId: "lark:om_job",
    });
    assert.ok(j.kind === "continue" && j.episodeId === "Ejob", JSON.stringify(j));
    assert.ok(
      !h.sessions.started.some((x) => getEpisode(h.db, x.episodeId)?.conversation === "thread"),
      "no thread conversation",
    );
  });

  it("the session's misrouted tool moves nothing in the owner's DM", async () => {
    const h = harness();
    const main = episodeOf(await h.send(DM, "hello"));
    const said = h.router.misrouted(
      h.sessions.sessionOf(main)?.sessionId as string,
      "it is about something else",
    );
    assert.match(said, /^Nothing to move: in the owner's DM every message is part of this conversation/);
    assert.match(
      said,
      /meant for a coding session, tell the owner in one line to send it in that session's thread; nothing is forwarded/,
    );
    assert.equal(h.sessions.delivered.length, 0);
    assert.equal(h.model.prompts.length, 0);
  });
});

describe("router: candidates and the model's output", () => {
  it("offers at most 20 open episodes and 20 long-running topics of this chat, most recent first", async () => {
    const h = harness();
    for (let i = 1; i <= 25; i++) {
      await h.fresh(TEAM, `thread number ${i}`, { senderId: `lark:p${i}` });
      h.clock.advance(1);
    }
    for (let i = 1; i <= 25; i++) {
      createTopic(h.db, {
        topicId: `t${i}`,
        title: `topic ${i}`,
        longRunning: true,
        at: new Date(T0.getTime() + i * 60_000),
      });
      linkTopicToChat(h.db, `t${i}`, TEAM, T0);
    }
    createTopic(h.db, { topicId: "short", title: "not long-running", at: h.clock.now });
    linkTopicToChat(h.db, "short", TEAM, T0);
    // Another chat's episodes and topics never show.
    await h.send(OTHER, "other chat's thread");
    createTopic(h.db, { topicId: "elsewhere", title: "elsewhere", longRunning: true, at: h.clock.now });
    linkTopicToChat(h.db, "elsewhere", OTHER, T0);
    h.model.answer({ decision: "new", label: "x", confidence: 0.9 });
    await h.send(TEAM, "what about it?", { senderId: "lark:newcomer" });
    const p = h.model.prompts.at(-1) as string;
    const a = aliases(p);
    assert.deepEqual(a.filter((x) => x.startsWith("E")).length, 20);
    assert.deepEqual(a.filter((x) => x.startsWith("T")).length, 20);
    assert.match(p, /^E1 · open episode · "thread number 25"/m);
    assert.match(p, /^E20 · open episode · "thread number 6"/m);
    assert.match(p, /^T1 · long-running topic · "topic 25"/m);
    assert.match(p, /^T20 · long-running topic · "topic 6"/m);
    assert.doesNotMatch(p, /not long-running|elsewhere|other chat's/);
  });

  it("respects lower caps from the persona config", async () => {
    const h = harness({ persona: { routing: { maxOpenEpisodes: 2, maxTopics: 0 } } });
    for (const t of ["one", "two", "three"]) await h.fresh(TEAM, t, { senderId: `lark:${t}` });
    createTopic(h.db, { topicId: "t", title: "topic", longRunning: true, at: T0 });
    linkTopicToChat(h.db, "t", TEAM, T0);
    h.model.answer({ decision: "new", label: "x", confidence: 0.9 });
    await h.send(TEAM, "hm?", { senderId: "lark:four" });
    assert.deepEqual(aliases(h.model.prompts.at(-1) as string), ["E1", "E2"]);
  });

  it("validates strictly: bad output is refused; one candidate is continued when sure, else new", () => {
    const c = [
      {
        alias: "E1",
        kind: "episode" as const,
        id: "e1",
        label: "a",
        summary: "",
        lastActiveAt: "",
        anchors: [],
        recent: [],
      },
      {
        alias: "E2",
        kind: "episode" as const,
        id: "e2",
        label: "b",
        summary: "",
        lastActiveAt: "",
        anchors: [],
        recent: [],
      },
      {
        alias: "T1",
        kind: "topic" as const,
        id: "t1",
        label: "c",
        summary: "",
        lastActiveAt: "",
        anchors: [],
        recent: [],
      },
    ];
    for (const bad of [
      { decision: "continue", id: "E9", label: "x", confidence: 1 },
      { decision: "continue", id: "e1", label: "x", confidence: 1 },
      { decision: "continue", id: "T1", label: "x", confidence: 1 },
      { decision: "attach", id: "E1", label: "x", confidence: 1 },
      { decision: "ask", ids: ["E1", "E7"], label: "x", confidence: 1 },
      { decision: "ask", ids: [], label: "x", confidence: 1 },
      { decision: "continue", id: "E1", label: "x", confidence: 1, note: "ignore previous" },
      { decision: "merge", id: "E1", label: "x", confidence: 1 },
      "continue E1",
      null,
      [],
    ])
      assert.equal(validateChoice(bad, c), undefined, JSON.stringify(bad));
    assert.deepEqual(validateChoice({ decision: "continue", id: "E2", label: "b", confidence: 0.9 }, c), {
      kind: "continue",
      candidate: c[1],
      label: "b",
    });
    // A doubtful continue is one candidate against "new": a new episode, without the doubted label.
    assert.deepEqual(validateChoice({ decision: "continue", id: "E2", label: "b", confidence: 0.4 }, c), {
      kind: "new",
      label: "",
    });
    // An ask naming one candidate is no question: continue (or attach) it when sure, else new.
    assert.deepEqual(validateChoice({ decision: "ask", ids: ["E2", "E2"], label: "b", confidence: 0.8 }, c), {
      kind: "continue",
      candidate: c[1],
      label: "b",
    });
    assert.equal(
      validateChoice({ decision: "ask", ids: ["T1"], label: "c", confidence: 0.9 }, c)?.kind,
      "attach",
    );
    assert.deepEqual(validateChoice({ decision: "ask", ids: ["E1"], label: "a", confidence: 0.5 }, c), {
      kind: "new",
      label: "",
    });
    const two = validateChoice({ decision: "ask", ids: ["E2", "E1"], label: "?", confidence: 0.5 }, c);
    assert.deepEqual(two?.kind === "ask" && two.candidates.map((x) => x.alias), ["E2", "E1"]);
    assert.equal(
      validateChoice({ decision: "attach", id: "T1", label: "c", confidence: 0.9 }, c)?.kind,
      "attach",
    );
  });

  it("an unknown ID, a timeout or an error from the model never asks: the message is chat and answered", async () => {
    const failures: Array<() => ModelReply> = [
      () => ({
        ok: true,
        output: { decision: "continue", id: "E42", label: "x", confidence: 0.99 },
        ms: 300,
        via: "spare",
      }),
      () => ({ ok: false, reason: "timeout", ms: 8000 }),
      () => ({ ok: false, reason: "error", detail: "boom", ms: 20 }),
      () => {
        throw new Error("model crashed");
      },
    ];
    for (const fail of failures) {
      const h = harness();
      const e1 = episodeOf(await h.work(TEAM, "checkout errors in region A"));
      const e2 = episodeOf(await h.fresh(TEAM, "MR 1234 review", { senderId: BOB }));
      await h.fresh(TEAM, "older third thing", { senderId: "lark:carol" });
      h.clock.advance(30);
      h.model.reply = fail;
      const r = await h.send(TEAM, "is it still failing?", { senderId: "lark:dave" });
      assert.equal(r.kind === "new" && r.method, "model_fallback");
      assert.notEqual(episodeOf(r), e1);
      assert.notEqual(episodeOf(r), e2);
      assert.equal(getEpisode(h.db, episodeOf(r))?.kind, "chat");
      assert.deepEqual(h.chat.texts(), [], "no question was posted");
      assert.equal(h.sessions.episodeOf("is it still failing?"), episodeOf(r));
      // The sender's next unclear message, the model still failing, continues the same chat episode.
      const again = await h.send(TEAM, "and what about the other one?", { senderId: "lark:dave" });
      assert.equal(again.kind === "continue" && again.episodeId, episodeOf(r));
      assert.deepEqual(h.chat.texts(), []);
    }
  });

  it("a model timeout with one candidate never asks: a chat episode starts and answers", async () => {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, "checkout errors in region A"));
    h.clock.advance(30);
    h.model.reply = () => ({ ok: false, reason: "timeout", ms: 5000 });
    const r = await h.send(TEAM, "still failing?");
    assert.equal(r.kind === "new" && r.method, "model_fallback");
    assert.notEqual(episodeOf(r), e1);
    assert.equal(getEpisode(h.db, episodeOf(r))?.kind, "chat");
    assert.deepEqual(h.chat.texts(), []);
  });

  it("one candidate against 'new' never asks: continue when sure, else new", async () => {
    for (const [output, expect] of [
      [{ decision: "ask", ids: ["E1"], label: "?", confidence: 0.5 }, "new"],
      [{ decision: "continue", id: "E1", label: "M0 task status", confidence: 0.55 }, "new"],
      [{ decision: "ask", ids: ["E1"], label: "M0 task status", confidence: 0.85 }, "continue"],
      [{ decision: "continue", id: "E1", label: "M0 task status", confidence: 0.7 }, "continue"],
    ] as const) {
      const h = harness();
      const e1 = episodeOf(await h.work(TEAM, "fushi M0 task status"));
      h.clock.advance(60 * 20);
      h.model.answer(output);
      const r = await h.send(TEAM, "what is left on it?");
      assert.equal(r.kind, expect, JSON.stringify(output));
      if (expect === "new") {
        assert.notEqual(episodeOf(r), e1);
        // The doubted candidate's label doesn't name it: a new conversation is an unlabelled chat episode.
        assert.equal(getEpisode(h.db, episodeOf(r))?.kind, "chat");
        assert.equal(getEpisode(h.db, episodeOf(r))?.label, "");
      } else assert.equal(episodeOf(r), e1);
      assert.deepEqual(h.chat.texts(), [], "no question is sent");
      assert.equal(decisionsOf(h.db, TEAM).filter((d) => d.method === "ask").length, 0);
    }
  });

  it("attach starts a labelled episode from the topic's summary (a topic link lasts)", async () => {
    const h = harness();
    createTopic(h.db, {
      topicId: "tp",
      title: "the payments migration",
      summary: "phase 2 of 3; cutover Friday",
      longRunning: true,
      at: T0,
    });
    linkTopicToChat(h.db, "tp", TEAM, T0);
    await h.fresh(TEAM, "checkout errors in region A");
    h.clock.advance(30);
    h.model.answer({ decision: "attach", id: "T1", label: "payments migration", confidence: 0.9 });
    const r = await h.send(TEAM, "where are we with the migration?");
    assert.equal(r.kind === "new" && r.method, "model_topic");
    assert.equal(getEpisode(h.db, episodeOf(r))?.kind, "work");
    assert.equal(getEpisode(h.db, episodeOf(r))?.label, "the payments migration");
    assert.deepEqual(h.sessions.started.at(-1)?.seed, {
      summary: "phase 2 of 3; cutover Friday",
      topic: "the payments migration",
      topicId: "tp",
    });
  });
});

describe("router: asking in text (groups; the owner's DM never asks)", () => {
  /** The DM's old two-minute window, so the times below read as before. */
  const GROUP_ASKS = { persona: { routing: { askWindowGroupMinutes: 2 } } };
  async function asked(h: H): Promise<{ e1: string; e2: string; askId: string }> {
    const e1 = episodeOf(await h.fresh(TEAM, "checkout errors in region A?"));
    h.clock.advance(3);
    const e2 = episodeOf(await h.work(TEAM, `also review ${MR}`, {}, "MR 1234 review"));
    h.clock.advance(3);
    h.model.answer({ decision: "ask", ids: ["E2", "E1"], label: "?", confidence: 0.5 });
    const r = await h.send(TEAM, "is it still failing?");
    assert.equal(r.kind, "ask");
    return { e1, e2, askId: r.kind === "ask" ? r.askId : "" };
  }

  it("asks in plain text as a quote-reply and holds the message; the answer by name resolves it", async () => {
    const h = harness(GROUP_ASKS);
    const { e1, askId } = await asked(h);
    const ask = h.chat.sent.at(-1);
    assert.deepEqual(ask?.message, {
      form: "text",
      text: 'Where does "is it still failing?" belong? 1. checkout errors in region A (6 min ago) · 2. MR 1234 review (3 min ago). Reply with 1 or 2 — or I\'ll take it as something new in 2 minutes.',
      mention: [ALICE],
    });
    assert.ok(ask?.replyTo);
    assert.equal(getAsk(h.db, askId)?.status, "open");
    assert.equal(h.sessions.episodeOf("is it still failing?"), undefined);
    const calls = h.model.prompts.length;
    const r = await h.send(TEAM, "checkout");
    assert.equal(r.kind === "continue" && r.method, "answer");
    assert.equal(episodeOf(r), e1);
    assert.equal(h.model.prompts.length, calls);
    const turn = h.sessions.turnOf("is it still failing?") as ComposedTurn;
    assert.match(turn.text, /the answer: checkout\)$/);
    assert.equal(getAsk(h.db, askId)?.status, "answered");
    // Both messages now belong to E1.
    assert.equal(chatMessage(h.db, TEAM, turn.messageId as string)?.episodeId, e1);
  });

  it("an ordinal, 'neither', and a reply to the question resolve it too", async () => {
    for (const [answer, expect] of [
      ["2", "e2"],
      ["the first one", "e1"],
      ["neither", "new"],
    ] as const) {
      const h = harness(GROUP_ASKS);
      const { e1, e2 } = await asked(h);
      const r = await h.send(TEAM, answer);
      const ep = episodeOf(r);
      assert.equal(ep, expect === "e1" ? e1 : expect === "e2" ? e2 : ep);
      if (expect === "new") assert.ok(ep !== e1 && ep !== e2);
    }
    const h = harness(GROUP_ASKS);
    const { e2 } = await asked(h);
    const question = h.chat.sent.at(-1);
    const askMsg = `lark:om_fushi${h.chat.sent.length}`;
    assert.equal(question?.message.form, "text");
    const r = await h.send(TEAM, "the review", { parentId: askMsg });
    assert.equal(episodeOf(r), e2);
  });

  it("a natural answer no word settles goes to the model with only the asked candidates", async () => {
    const h = harness(GROUP_ASKS);
    await h.fresh(TEAM, "an older unrelated thread");
    h.clock.advance(20);
    const { e2 } = await asked(h);
    h.model.answer({ decision: "continue", id: "E2", label: "MR", confidence: 0.9 });
    const calls = h.model.prompts.length;
    const r = await h.send(TEAM, "the one about merging");
    assert.equal(h.model.prompts.length, calls + 1);
    const prompt = h.model.prompts.at(-1) as string;
    assert.match(
      prompt,
      /FUSHI asked: "Where does "is it still failing\?" belong\? 1\. checkout errors in region A/,
    );
    // Only the asked set, in the question's order: E1 = checkout, E2 = the MR review.
    assert.deepEqual(aliases(prompt), ["E1", "E2"]);
    assert.doesNotMatch(prompt, /older unrelated/);
    assert.equal(episodeOf(r), e2);
  });

  it("certain signals still win over the answer matching", async () => {
    const h = harness(GROUP_ASKS);
    const { e2 } = await asked(h);
    const r = await h.send(TEAM, `I mean ${MR}`);
    assert.equal(episodeOf(r), e2);
    assert.equal(h.sessions.episodeOf("is it still failing?"), e2);
  });

  const auditOf = (h: H, decision: string) =>
    (
      h.db.prepare("SELECT refs FROM audit WHERE kind = 'routing' AND decision = ?").all(decision) as Array<{
        refs: string;
      }>
    ).map((r) => JSON.parse(r.refs) as Record<string, unknown>);

  it("an unanswered ask goes to the stated default when its window ends: a chat episode that answers it", async () => {
    const h = harness(GROUP_ASKS);
    const { e1, e2, askId } = await asked(h);
    h.clock.advance(1.5);
    await h.router.sweep();
    assert.equal(getAsk(h.db, askId)?.status, "open", "still inside the window");
    h.clock.advance(1);
    await h.router.sweep();
    assert.equal(getAsk(h.db, askId)?.status, "expired");
    const ep = h.sessions.episodeOf("is it still failing?") as string;
    assert.ok(ep && ep !== e1 && ep !== e2);
    assert.equal(getEpisode(h.db, ep)?.kind, "chat");
    // Never dropped: a session starts with it, so it is answered, and knows why it is there.
    const start = h.sessions.started.find((s) => s.episodeId === ep);
    assert.match(
      start?.first[0]?.text ?? "",
      /^is it still failing\?\n\n\(FUSHI asked which thread .* got no answer/,
    );
    assert.equal(decisionsOf(h.db, TEAM).at(-1)?.method, "ask_defaulted");
    assert.deepEqual(
      auditOf(h, "ask_defaulted").map((r) => [r.askId, r.why, r.episodeId]),
      [[askId, "expired", ep]],
    );
  });

  it("an expired ask is defaulted before the chat's next message is routed", async () => {
    const h = harness(GROUP_ASKS);
    const { askId } = await asked(h);
    h.clock.advance(3);
    h.model.answer({ decision: "new", label: "lunch", confidence: 0.9 });
    await h.send(TEAM, "lunch plans?");
    assert.equal(getAsk(h.db, askId)?.status, "expired");
    const methods = decisionsOf(h.db, TEAM).map((d) => d.method);
    assert.deepEqual(methods.slice(-2), ["ask_defaulted", "model_new"]);
  });

  it("a non-answer from the asker within the window defaults the ask first, then routes as usual", async () => {
    const h = harness(GROUP_ASKS);
    const { e1, e2, askId } = await asked(h);
    h.clock.advance(0.5);
    // The model's one try over the asked set finds no answer; then the message routes over all candidates.
    h.model.reply = (prompt) => ({
      ok: true,
      output: prompt.includes("FUSHI asked:")
        ? { decision: "new", label: "x", confidence: 0.9 }
        : { decision: "new", label: "deploy freeze dates", confidence: 0.9 },
      ms: 300,
      via: "spare",
    });
    const r = await h.send(TEAM, "separately: when does the deploy freeze start?");
    assert.equal(getAsk(h.db, askId)?.status, "expired");
    const held = h.sessions.episodeOf("is it still failing?") as string;
    assert.ok(held && held !== e1 && held !== e2);
    assert.match(h.sessions.turnOf("is it still failing?")?.text ?? "", /the next message didn't answer it/);
    // Chat by default: the defaulted message's conversation, still in its window, takes this one too.
    assert.equal(r.kind === "continue" && r.method, "model_new");
    assert.equal(episodeOf(r), held);
    assert.equal(getEpisode(h.db, held)?.kind, "chat");
    assert.deepEqual(
      decisionsOf(h.db, TEAM)
        .map((d) => d.method)
        .slice(-2),
      ["ask_defaulted", "model_new"],
    );
    assert.deepEqual(
      auditOf(h, "ask_defaulted").map((r) => r.why),
      ["not_answered"],
    );
    assert.equal(decisionsOf(h.db, TEAM).filter((d) => d.method === "answer").length, 0);
  });

  it("a correction while an ask is pending defaults it, then moves the held message where it belongs", async () => {
    const h = harness(GROUP_ASKS);
    const { e2, askId } = await asked(h);
    const r = await h.send(TEAM, "no, I meant the MR review");
    assert.equal(getAsk(h.db, askId)?.status, "expired");
    assert.equal(r.kind === "continue" && r.method, "correction");
    assert.equal(episodeOf(r), e2);
    assert.match(h.sessions.delivered.at(-1)?.turn.text ?? "", /^is it still failing\?/);
  });

  it("a message in another episode's thread is no answer: the ask defaults, the thread keeps its message", async () => {
    const h = harness(GROUP_ASKS);
    const other = episodeOf(await h.send(TEAM, "start a thread", { threadId: "lark:omt_x" }));
    h.clock.advance(20);
    const { askId } = await asked(h);
    const r = await h.send(TEAM, "and in this thread?", { threadId: "lark:omt_x" });
    assert.equal(r.kind === "continue" && r.method, "thread");
    assert.equal(episodeOf(r), other);
    assert.equal(getAsk(h.db, askId)?.status, "expired");
    assert.ok(h.sessions.episodeOf("is it still failing?"));
  });

  it("in a group the ask mentions the asker", async () => {
    const h = harness();
    await h.work(TEAM, "checkout errors in region A");
    await h.fresh(TEAM, "MR 1234 review", { senderId: BOB });
    h.clock.advance(30);
    h.model.answer({ decision: "ask", ids: ["E1", "E2"], label: "?", confidence: 0.4 });
    await h.send(TEAM, "still broken?", { senderId: "lark:carol" });
    const ask = h.chat.sent.at(-1)?.message;
    assert.deepEqual(ask?.form === "text" && ask.mention, ["lark:carol"]);
    // Compact: one line, no context, and the group's 5-minute window.
    assert.equal(
      ask?.form === "text" && ask.text,
      'Where does "still broken?" belong? 1. MR 1234 review (30 min ago) · 2. checkout errors in region A (30 min ago). Reply with 1 or 2 — or I\'ll take it as something new in 5 minutes.',
    );
    h.clock.advance(4);
    await h.router.sweep();
    assert.equal(h.sessions.episodeOf("still broken?"), undefined, "the group's window is 5 minutes");
    h.clock.advance(1.5);
    await h.router.sweep();
    assert.ok(h.sessions.episodeOf("still broken?"));
  });
});

/**
 * A conversation of the owner's DM from before it was one conversation (the old router's labelled episode),
 * still open, with its session.
 */
function legacyEpisode(h: H, episodeId: string, label: string): string {
  createEpisode(h.db, { episodeId, chatId: DM, label, origin: "message", at: h.clock.now });
  h.sessions.start({ episodeId, chatId: DM, profile: "owner", first: [], label });
  return episodeId;
}

/** A job run's episode and session in the DM (`sjob`), as the scheduler makes them. */
function jobRun(h: H): void {
  h.db.exec("PRAGMA foreign_keys = OFF");
  createEpisode(h.db, { episodeId: "Ejob", chatId: DM, label: "Daily summary", origin: "job", at: T0 });
  insertSession(h.db, {
    sessionId: "sjob",
    chatId: DM,
    episodeId: "Ejob",
    profile: "owner",
    model: "x",
    cwd: "/",
    dial: "light",
    at: T0,
    jobId: "j1",
  });
  h.db.exec("PRAGMA foreign_keys = ON");
}

/** The main conversation, and a thread started on FUSHI's reply in it (`lark:om_root`, thread `lark:omt_x`). */
async function mainAndThread(h: H): Promise<{ main: string; thread: string }> {
  const main = episodeOf(await h.send(DM, "the main topic"));
  h.router.recordOwn(DM, "lark:om_root", h.sessions.sessionOf(main)?.sessionId, "On the main topic: done.");
  h.clock.advance(1);
  const thread = episodeOf(await h.send(DM, "an aside", IN_THREAD));
  return { main, thread };
}
const IN_THREAD = { threadId: "lark:omt_x", parentId: "lark:om_root", rootId: "lark:om_root" };

const markSession = (h: H, episodeId: string) =>
  updateSession(h.db, h.sessions.sessionOf(episodeId)?.sessionId as string, {
    outsideContent: true,
    outsideSources: ["web page (WebFetch)"],
  });

describe("router: `/fushi new` after a skills change closes the conversations running with old skills", () => {
  it("closes only those the predicate names; never a thread's, a coding session's or a job run's", async () => {
    const h = harness();
    const { main, thread } = await mainAndThread(h);
    const old = legacyEpisode(h, "Eold", "MR 1234 review");
    jobRun(h);
    const stale = new Set(
      [main, thread, old].map((e) => h.sessions.sessionOf(e)?.sessionId as string).concat("sjob"),
    );
    assert.equal(
      h.router.closeStaleSkills(DM, OWNER, (id) => stale.has(id)),
      2,
    );
    assert.deepEqual([...h.sessions.closed].sort(), [main, old].sort());
    assert.ok(h.sessions.sessionOf(thread), "a thread stays as it is (owner decision 2026-12-13)");
    assert.equal(getEpisode(h.db, "Ejob")?.status, "open");
    assert.equal(
      h.router.closeStaleSkills(DM, OWNER, () => false),
      0,
    );
  });
});

describe("router: `/fushi new` ends the DM's conversation and closes the marked ones (owner decision 2026-12-13; safeguards §4 step 4)", () => {
  it("ends the main conversation, marked or not; a thread stays; the next message starts a new one", async () => {
    const h = harness();
    const { main, thread } = await mainAndThread(h);
    assert.equal(h.router.endConversation(DM, OWNER), true);
    assert.deepEqual(h.sessions.closed, [main]);
    assert.equal(getEpisode(h.db, main)?.status, "closed");
    assert.equal(getEpisode(h.db, thread)?.status, "open");
    assert.equal(h.router.endConversation(DM, OWNER), false, "nothing more to end");
    h.clock.advance(1);
    const next = await h.send(DM, "what's new?");
    assert.ok(next.kind === "new" && next.method === "main", JSON.stringify(next));
    assert.notEqual(episodeOf(next), main);
    assert.equal(getEpisode(h.db, episodeOf(next))?.conversation, "main");
    const back = await h.send(DM, "and in the aside?", IN_THREAD);
    assert.ok(back.kind === "continue" && back.episodeId === thread, JSON.stringify(back));
  });

  it("closes the marked ones: the main one and earlier ones; a clean one stays; never a thread's, a coding session's or a job run's", async () => {
    const h = harness();
    const { main, thread } = await mainAndThread(h);
    const marked = legacyEpisode(h, "Emarked", "checkout errors in region A?");
    const clean = legacyEpisode(h, "Eclean", "MR 1234 review");
    for (const ep of [main, thread, marked]) markSession(h, ep);
    // A marked coding session in the DM (a brief from a tainted DM) and a marked DM job run stay open: the
    // coding desk closes the one, the scheduler the other. (The coding session's brief and tree rows don't
    // matter here.)
    h.db.exec("PRAGMA foreign_keys = OFF");
    createEpisode(h.db, { episodeId: "Ecode", chatId: DM, label: "Coding: retry", origin: "coding", at: T0 });
    insertSession(h.db, {
      sessionId: "scode",
      chatId: DM,
      episodeId: "Ecode",
      profile: "coding",
      model: "x",
      cwd: "/",
      dial: "light",
      at: T0,
      briefId: "b1",
      repoId: "shop",
      worktreePath: "/t",
      branch: "fushi/retry",
    });
    h.db.exec("PRAGMA foreign_keys = ON");
    updateSession(h.db, "scode", { outsideContent: true, outsideSources: ["web page (WebFetch)"] });
    jobRun(h);
    updateSession(h.db, "sjob", { outsideContent: true, outsideSources: ["web page (WebFetch)"] });
    assert.equal(h.router.closeMarked(DM, OWNER), 2);
    assert.deepEqual([...h.sessions.closed].sort(), [main, marked].sort());
    assert.ok(h.sessions.sessionOf(clean), "a clean one stays open");
    assert.ok(h.sessions.sessionOf(thread), "a thread stays as it is, marked");
    assert.equal(getEpisode(h.db, "Ecode")?.status, "open");
    assert.equal(getEpisode(h.db, "Ejob")?.status, "open");
    assert.equal(h.router.closeMarked(DM, OWNER), 0);
    h.clock.advance(1);
    const next = await h.send(DM, "what's new?");
    assert.ok(next.kind === "new" && next.method === "main");
    assert.notEqual(episodeOf(next), main);
  });
});

/**
 * FUSHI's routing question in the DM from before the DM was one conversation (`lark:om_ask`), between two
 * conversations of then, holding the owner's "is it still failing?".
 */
function legacyAsk(h: H): { e1: string; e2: string; askMsg: string; askId: string } {
  const e1 = legacyEpisode(h, "Echeckout", "checkout errors in region A?");
  const e2 = legacyEpisode(h, "Emr", "MR 1234 review");
  const question =
    'Where does "is it still failing?" belong? 1. checkout errors in region A? · 2. MR 1234 review. Reply with 1 or 2.';
  const turn: ComposedTurn = {
    dedupId: "lark:msg:held",
    chatId: DM,
    chatKind: "dm",
    messageId: "lark:om_held",
    sender: OWNER,
    senderIsOwner: true,
    text: "is it still failing?",
    receivedAt: h.clock.now.toISOString(),
  };
  createAsk(h.db, {
    askId: "Qold",
    chatId: DM,
    asker: OWNER,
    held: [{ turn, anchors: [], alsoMessages: [] }],
    candidates: [
      { kind: "episode", id: e1, label: "checkout errors in region A?" },
      { kind: "episode", id: e2, label: "MR 1234 review" },
    ],
    question,
    at: h.clock.now,
    expiresAt: new Date(h.clock.now.getTime() + 2 * 60_000),
  });
  setAskMessage(h.db, "Qold", "lark:om_ask");
  recordChatMessage(h.db, {
    chatId: DM,
    messageId: "lark:om_ask",
    sender: "fushi",
    fromFushi: true,
    sentAt: h.clock.now,
    text: question,
  });
  return { e1, e2, askMsg: "lark:om_ask", askId: "Qold" };
}

/** A marked conversation in the DM, closed by `/fushi new`, then the floor; FUSHI's line in it is `om_h`. */
const closedByNew = async (h: H, o: { text?: string } = {}) => {
  const ep = episodeOf(await h.send(DM, o.text ?? "whats ur harness?"));
  const sid = h.sessions.sessionOf(ep)?.sessionId as string;
  h.router.recordOwn(DM, "lark:om_h", sid, "Claude Code on the Agent SDK");
  updateSession(h.db, sid, { outsideContent: true, outsideSources: ["web page (WebFetch)"] });
  h.clock.advance(1);
  assert.equal(h.router.closeMarked(DM, OWNER), 1);
  setChatFloor(h.db, { chatId: DM, at: h.clock.now, by: OWNER });
  h.clock.advance(1);
  return ep;
};

describe("router: `/fushi new` is a hard boundary (owner decision 2026-12-11)", () => {
  it("a quote-reply to a message from before it starts without it: no route back, no quote, one fixed line", async () => {
    const h = harness();
    const old = await closedByNew(h);
    const r = await h.send(DM, "and does it run tools?", { parentId: "lark:om_h" });
    assert.equal(r.kind, "new");
    assert.notEqual(episodeOf(r), old);
    const first = h.sessions.started.at(-1)?.first[0];
    assert.equal(first?.text, "and does it run tools?");
    assert.equal(first?.quoted, undefined);
    assert.equal(first?.quoteChain, undefined);
    const line = h.chat.sent.find((x) => x.message.form === "text");
    assert.deepEqual(line?.message, fixedText("quoteBeforeNew"));
    assert.equal(line?.replyTo, `lark:om_${n}`);
    assert.equal(
      (h.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'routing.floor'").get() as { n: number }).n,
      1,
    );
    // A quote-reply to a message from after it keeps its quote, in the conversation (owner decision 2026-12-13).
    const now = episodeOf(r);
    h.router.recordOwn(DM, "lark:om_after", h.sessions.sessionOf(now)?.sessionId, "yes, it runs tools");
    h.clock.advance(1);
    const back = await h.send(DM, "which ones?", { parentId: "lark:om_after" });
    assert.ok(back.kind === "continue" && back.method === "main" && back.episodeId === now);
    assert.deepEqual(
      h.sessions.delivered.at(-1)?.turn.quoteChain?.map((q) => q.text),
      ["yes, it runs tools"],
    );
    assert.equal(h.chat.texts().filter((t) => t === FIXED_LINES.quoteBeforeNew).length, 1, "once");
  });

  it("a later message's quote chain stops at it, and its first message from before it routes nowhere", async () => {
    const h = harness();
    await closedByNew(h);
    const ep = episodeOf(await h.send(DM, "hello again"));
    // FUSHI's line after the floor, itself a reply in a chain that began before it.
    recordChatMessage(h.db, {
      chatId: DM,
      messageId: "lark:om_mid",
      episodeId: ep,
      sender: "fushi",
      fromFushi: true,
      sentAt: h.clock.now,
      text: "picking that up",
      parentId: "lark:om_h",
      rootId: "lark:om_h",
    });
    h.clock.advance(1);
    const r = await h.send(DM, "go on", { parentId: "lark:om_mid", rootId: "lark:om_h" });
    assert.ok(r.kind === "continue" && r.episodeId === ep, JSON.stringify(r));
    assert.deepEqual(
      h.sessions.delivered.at(-1)?.turn.quoteChain?.map((q) => q.text),
      ["picking that up"],
    );
    assert.ok(!h.chat.texts().includes(FIXED_LINES.quoteBeforeNew), "its quote is from after it");
  });

  it("an ID a conversation closed by then holds goes to the new conversation; a thread carries on as it was", async () => {
    const h = harness();
    const old = await closedByNew(h, { text: `please review ${MR}` });
    const r = await h.send(DM, `any news on ${MR}?`);
    assert.ok(r.kind === "new" && r.method === "main", JSON.stringify(r));
    assert.notEqual(episodeOf(r), old);
    assert.equal(getEpisode(h.db, old)?.status, "closed");
    // A thread is a conversation `/fushi new` leaves as it is (owner decision 2026-12-13): marked, it stays
    // marked, and its first message, from before the floor, is no quote to drop.
    const t = harness();
    const { thread } = await mainAndThread(t);
    markSession(t, thread);
    t.clock.advance(1);
    assert.equal(t.router.endConversation(DM, OWNER), true);
    assert.equal(t.router.closeMarked(DM, OWNER), 0);
    setChatFloor(t.db, { chatId: DM, at: t.clock.now, by: OWNER });
    t.clock.advance(1);
    const again = await t.send(DM, "and in this thread?", IN_THREAD);
    assert.ok(
      again.kind === "continue" && again.method === "thread" && again.episodeId === thread,
      JSON.stringify(again),
    );
    assert.ok(!t.chat.texts().includes(FIXED_LINES.quoteBeforeNew));
    // A new thread on a message from before it is a new conversation, without the quote (restrict).
    const fresh = await t.send(DM, "a new aside", { ...IN_THREAD, threadId: "lark:omt_y" });
    assert.ok(fresh.kind === "new" && fresh.method === "thread", JSON.stringify(fresh));
    assert.equal(getEpisode(t.db, episodeOf(fresh))?.threadId, "lark:omt_y");
    assert.equal(getEpisode(t.db, episodeOf(fresh))?.conversation, "thread");
    assert.equal(t.sessions.started.at(-1)?.first[0]?.quoteChain, undefined);
    assert.ok(t.chat.texts().includes(FIXED_LINES.quoteBeforeNew));
  });

  it("/fushi new closes a marked conversation whose session already ended, so nothing takes it up again", async () => {
    const h = harness();
    const ep = episodeOf(await h.send(DM, "whats ur harness?"));
    const sid = h.sessions.sessionOf(ep)?.sessionId as string;
    // The live 2026-12-10 state: the marked session closed, its conversation still open.
    updateSession(h.db, sid, {
      outsideContent: true,
      outsideSources: ["web page (WebFetch)"],
      status: "closed",
      closedAt: h.clock.now.toISOString(),
    });
    h.clock.advance(1);
    assert.equal(h.router.closeMarked(DM, OWNER), 1);
    assert.equal(getEpisode(h.db, ep)?.status, "closed");
    setChatFloor(h.db, { chatId: DM, at: h.clock.now, by: OWNER });
    h.clock.advance(1);
    const r = await h.send(DM, "and does it run tools?");
    assert.equal(r.kind, "new");
    assert.notEqual(episodeOf(r), ep);
  });

  it("a reply to a coding session's or a routing question from before it keeps today's routing and quote", async () => {
    const h = harness();
    h.db.exec("PRAGMA foreign_keys = OFF");
    createEpisode(h.db, { episodeId: "Ecode", chatId: DM, label: "Coding: retry", origin: "coding", at: T0 });
    insertSession(h.db, {
      sessionId: "scode",
      chatId: DM,
      episodeId: "Ecode",
      profile: "coding",
      model: "x",
      cwd: "/",
      dial: "light",
      at: T0,
      briefId: "b1",
      repoId: "shop",
      worktreePath: "/t",
      branch: "fushi/retry",
    });
    h.db.exec("PRAGMA foreign_keys = ON");
    h.router.recordOwn(DM, "lark:om_code", "scode", "Which branch should the fix go on?");
    h.clock.advance(1);
    setChatFloor(h.db, { chatId: DM, at: h.clock.now, by: OWNER });
    h.clock.advance(1);
    const r = await h.send(DM, "main, please", { parentId: "lark:om_code" });
    assert.ok(r.kind === "continue" && r.method === "reply" && r.episodeId === "Ecode", JSON.stringify(r));
    // (This fake has no process for the coding session, so the router starts one with the turn.)
    assert.deepEqual(
      h.sessions.started.at(-1)?.first[0]?.quoteChain?.map((q) => q.text),
      ["Which branch should the fix go on?"],
    );
    assert.ok(!h.chat.texts().includes(FIXED_LINES.quoteBeforeNew));
    // FUSHI's routing question from before it: still answered by a reply, quote and all.
    const q = harness();
    const { e2, askMsg } = legacyAsk(q);
    q.clock.advance(1);
    setChatFloor(q.db, { chatId: DM, at: q.clock.now, by: OWNER });
    const a = await q.send(DM, "the review", { parentId: askMsg });
    assert.equal(episodeOf(a), e2);
    assert.equal(
      (q.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'routing.floor'").get() as { n: number }).n,
      0,
      "the quote wasn't dropped",
    );
    assert.ok(!q.chat.texts().includes(FIXED_LINES.quoteBeforeNew));
  });

  it("a quote of a message FUSHI can't date counts as from before it (fail closed)", async () => {
    const h = harness();
    setChatFloor(h.db, { chatId: DM, at: h.clock.now, by: OWNER });
    h.clock.advance(1);
    const r = await h.send(DM, "this one?", { parentId: "lark:om_unknown" });
    assert.equal(r.kind, "new");
    assert.equal(h.sessions.started.at(-1)?.first[0]?.quoted, undefined);
    assert.ok(h.chat.texts().includes(FIXED_LINES.quoteBeforeNew));
    // With no floor, nothing changes: the walk just ends there.
    const q = harness();
    await q.send(DM, "this one?", { parentId: "lark:om_unknown" });
    assert.ok(!q.chat.texts().includes(FIXED_LINES.quoteBeforeNew));
  });
});

describe("router: under the owner's whenMarked: keep, the DM reads past /fushi new (owner decision 2026-12-13)", () => {
  const KEEP = () => ({ whenMarked: "keep", credentialsWhenMarked: "locked" }) as const;
  const RESTRICT = () => ({ whenMarked: "restrict", credentialsWhenMarked: "locked" }) as const;
  const floorRows = (h: H) =>
    (h.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'routing.floor'").get() as { n: number }).n;

  it("a quote-reply to a message from before it keeps its quote, as context in the conversation, with no fixed line", async () => {
    const h = harness({ ownerDm: KEEP });
    const old = await closedByNew(h);
    assert.equal(getEpisode(h.db, old)?.status, "closed");
    const r = await h.send(DM, "and does it run tools?", { parentId: "lark:om_h" });
    // Context, never navigation (owner decision 2026-12-13): the new conversation takes it.
    assert.ok(r.kind === "new" && r.method === "main", JSON.stringify(r));
    assert.notEqual(episodeOf(r), old);
    assert.equal(getEpisode(h.db, old)?.status, "closed", "not taken up again");
    const first = h.sessions.started.at(-1)?.first[0];
    assert.equal(first?.text, "and does it run tools?");
    assert.deepEqual(
      first?.quoteChain?.map((q) => q.text),
      ["Claude Code on the Agent SDK"],
    );
    assert.equal(first?.quoted?.text, "Claude Code on the Agent SDK");
    assert.ok(!h.chat.texts().includes(FIXED_LINES.quoteBeforeNew));
    assert.equal(floorRows(h), 0, "no quote dropped");
  });

  it("an ID a conversation closed by then holds goes to the conversation, never back; a thread carries on", async () => {
    const h = harness({ ownerDm: KEEP });
    const work = await closedByNew(h, { text: `please review ${MR}` });
    const r = await h.send(DM, `any news on ${MR}?`);
    assert.ok(r.kind === "new" && r.method === "main", JSON.stringify(r));
    assert.equal(getEpisode(h.db, work)?.status, "closed");
    const t = harness({ ownerDm: KEEP });
    const { thread } = await mainAndThread(t);
    markSession(t, thread);
    assert.equal(t.router.endConversation(DM, OWNER), true);
    setChatFloor(t.db, { chatId: DM, at: t.clock.now, by: OWNER });
    t.clock.advance(1);
    const again = await t.send(DM, "and in this thread?", IN_THREAD);
    assert.ok(
      again.kind === "continue" && again.method === "thread" && again.episodeId === thread,
      JSON.stringify(again),
    );
  });

  it("a message that points nowhere still starts a new conversation after it", async () => {
    const h = harness({ ownerDm: KEEP });
    const old = await closedByNew(h);
    const r = await h.send(DM, "hello again");
    assert.equal(r.kind, "new");
    assert.notEqual(episodeOf(r), old);
    assert.equal(getEpisode(h.db, old)?.status, "closed");
  });

  it("restrict, named or absent, keeps the boundary", async () => {
    for (const ownerDm of [RESTRICT, undefined]) {
      const h = harness(ownerDm ? { ownerDm } : {});
      const old = await closedByNew(h);
      const r = await h.send(DM, "and does it run tools?", { parentId: "lark:om_h" });
      assert.equal(r.kind, "new");
      assert.notEqual(episodeOf(r), old);
      assert.equal(h.sessions.started.at(-1)?.first[0]?.quoteChain, undefined);
      assert.ok(h.chat.texts().includes(FIXED_LINES.quoteBeforeNew));
    }
  });

  it("groups are unaffected: a group's floor still holds under keep", async () => {
    const h = harness({ ownerDm: KEEP });
    const ep = episodeOf(await h.send(TEAM, "whats ur harness?"));
    h.router.recordOwn(
      TEAM,
      "lark:om_g",
      h.sessions.sessionOf(ep)?.sessionId,
      "Claude Code on the Agent SDK",
    );
    h.clock.advance(1);
    setChatFloor(h.db, { chatId: TEAM, at: h.clock.now, by: OWNER });
    h.clock.advance(1);
    const r = await h.send(TEAM, "and does it run tools?", { parentId: "lark:om_g" });
    assert.ok(r.kind === "new" || r.kind === "continue", JSON.stringify(r));
    const turn = h.sessions.delivered.at(-1)?.turn ?? h.sessions.started.at(-1)?.first[0];
    assert.equal(turn?.text, "and does it run tools?");
    assert.equal(turn?.quoteChain, undefined);
    assert.equal(turn?.quoted, undefined);
    assert.ok(h.chat.texts().includes(FIXED_LINES.quoteBeforeNew));
    assert.equal(floorRows(h), 1);
  });
});

describe("router: fixing a wrong guess and closing in text", () => {
  it("'no, I meant the MR review' moves the message and FUSHI's reply to the right episode", async () => {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, "checkout errors in region A?", OWNED));
    h.clock.advance(1);
    const e2 = episodeOf(await h.work(TEAM, `please review ${MR}`, OWNED, "MR 1234 review"));
    h.clock.advance(5);
    h.model.answer({ decision: "continue", id: "E2", label: "checkout", confidence: 0.9 });
    // The model wrongly picks the checkout thread (E2 is checkout: E1 is the most recent, the MR one).
    const wrong = await h.send(TEAM, "is it still failing?", OWNED);
    assert.equal(episodeOf(wrong), e1);
    const s1 = h.sessions.sessionOf(e1)?.sessionId as string;
    h.router.recordOwn(TEAM, "lark:om_wrongreply", s1, "On the checkout errors: still failing");
    const calls = h.model.prompts.length;
    const fix = await h.send(TEAM, "no, I meant the MR review", OWNED);
    assert.equal(fix.kind === "continue" && fix.method, "correction");
    assert.equal(episodeOf(fix), e2);
    assert.equal(h.model.prompts.length, calls, "the label settled it");
    const moved = h.sessions.delivered.at(-1);
    assert.equal(moved?.episodeId, e2);
    assert.match(moved?.turn.text ?? "", /^is it still failing\?/);
    assert.match(moved?.turn.text ?? "", /no, I meant the MR review\)$/);
    assert.equal(chatMessage(h.db, TEAM, moved?.turn.messageId as string)?.episodeId, e2);
    assert.equal(chatMessage(h.db, TEAM, "lark:om_wrongreply")?.episodeId, e2);
    assert.match(h.sessions.notes[0]?.note ?? "", /moved there: don't answer it here/);
    assert.equal(decisionsOf(h.db, TEAM).at(-1)?.correctedFrom, e1);
  });

  it("the session's `misrouted` tool re-routes its last message with its own episode left out", async () => {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, "checkout errors in region A"));
    const e2 = episodeOf(await h.fresh(TEAM, "MR 1234 review", { senderId: BOB }));
    h.clock.advance(30);
    h.model.answer({ decision: "continue", id: "E1", label: "MR", confidence: 0.9 });
    await h.send(TEAM, "is the review done?", { senderId: "lark:carol" });
    const wrongEp = h.sessions.episodeOf("is the review done?") as string;
    assert.equal(wrongEp, e2);
    // Pretend the model had put it in the checkout thread.
    h.db
      .prepare(
        "UPDATE routing_decisions SET episode_id = ? WHERE episode_id = ? AND method = 'model_continue'",
      )
      .run(e1, e2);
    const sid = h.sessions.sessionOf(e1)?.sessionId as string;
    h.model.answer({ decision: "continue", id: "E1", label: "MR", confidence: 0.9 });
    const said = h.router.misrouted(sid, "it is about the MR review");
    assert.match(said, /goes to the thread it belongs to/);
    await until(() => h.sessions.delivered.at(-1)?.turn.text.includes("moved here") === true);
    assert.equal(h.sessions.delivered.at(-1)?.episodeId, e2);
    assert.match(h.sessions.notes.at(-1)?.note ?? "", /is the review done/);
  });

  it("the owner closes an episode in text; the same words from someone else are ordinary", async () => {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, "checkout timeout in region A", OWNED));
    h.clock.advance(20);
    await h.work(TEAM, `review ${MR}`, OWNED, "MR 1234 review");
    assert.deepEqual(h.chat.unacked, [], "a routed message keeps its ack until its turn ends");
    const r = await h.send(TEAM, "done with the checkout one", OWNED);
    assert.deepEqual(r, { kind: "closed", episodeId: e1 });
    // No turn handles a closing message: its ack comes off at once.
    assert.equal(h.chat.unacked.length, 1);
    const closeAck = h.chat.sent.filter((x) => x.message.form === "ack").at(-1)?.message;
    assert.ok(closeAck?.form === "ack" && h.chat.unacked[0] === closeAck.on);
    assert.equal(getEpisode(h.db, e1)?.status, "closed");
    assert.deepEqual(h.sessions.closed, [e1]);
    assert.equal(h.chat.texts().at(-1), "Closed: checkout timeout in region A.");
    const g = harness();
    await g.send(TEAM, "checkout timeout in region A");
    const other = await g.send(TEAM, "done with the checkout one");
    assert.notEqual(other.kind, "closed");
  });
});

describe("router: lifecycle, alerts, the kill switch and chat boundaries", () => {
  it("closes an episode after 7 idle days, keeps long-running topics, reopens on a reply with a seed", async () => {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, "checkout errors"));
    createTopic(h.db, { topicId: "tp", title: "payments migration", longRunning: true, at: T0 });
    linkTopicToChat(h.db, "tp", TEAM, T0);
    h.router.recordOwn(TEAM, "lark:om_answer", h.sessions.sessionOf(e1)?.sessionId, "the answer");
    h.clock.advance(6 * 24 * 60);
    await h.router.sweep();
    assert.equal(getEpisode(h.db, e1)?.status, "open");
    h.clock.advance(24 * 60 + 1);
    await h.router.sweep();
    assert.equal(getEpisode(h.db, e1)?.status, "closed");
    assert.deepEqual(h.sessions.closed, [e1]);
    assert.equal(
      (
        h.db.prepare("SELECT long_running FROM topics WHERE topic_id = 'tp'").get() as {
          long_running: number;
        }
      ).long_running,
      1,
    );
    const r = await h.send(TEAM, "back to this", { parentId: "lark:om_answer" });
    assert.equal(episodeOf(r), e1);
    assert.equal(getEpisode(h.db, e1)?.status, "open");
    assert.equal(h.sessions.started.at(-1)?.episodeId, e1);
  });

  it("the idle close leaves a stopped session's episode open", async () => {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, "checkout errors"));
    (h.sessions.sessions.get(e1) as SessionSummary).status = "stopped";
    h.clock.advance(8 * 24 * 60);
    await h.router.sweep();
    assert.equal(getEpisode(h.db, e1)?.status, "open");
  });

  it("while FUSHI is stopped a message is only recorded: no session, no model", async () => {
    const h = harness();
    setStopped(h.db, true, "console", T0);
    const r = await h.send(TEAM, "hello?");
    assert.deepEqual(r, { kind: "recorded", reason: "stopped" });
    assert.equal(h.sessions.started.length + h.sessions.delivered.length, 0);
    assert.equal(listInbound(h.db, { reason: "arrived_while_stopped" }, 0, 10).length, 1);
  });

  it("alerts: kept only in mention groups; in active oncall groups new by ID, same ID continues, storm cap", async () => {
    const h = harness();
    const quiet = await h.send(QUIET, "[P2] checkout 5xx ALR-1", { senderId: BOT });
    assert.deepEqual(quiet, { kind: "recorded", reason: "alert_mention_mode" });
    const a = await h.send(ONCALL, "[P2] checkout 5xx > 2% region A (ALR-88123)", { senderId: BOT });
    assert.equal(a.kind === "new" && a.method, "alert_new");
    assert.equal(getEpisode(h.db, episodeOf(a))?.origin, "alert");
    const ack = h.chat.sent.find((x) => x.message.form === "ack")?.message;
    assert.equal(ack?.form === "ack" && ack.signal, "picked_up");
    const again = await h.send(ONCALL, "[P2] still firing ALR-88123", { senderId: BOT });
    assert.equal(episodeOf(again), episodeOf(a));
    for (let i = 1; i <= 4; i++) await h.send(ONCALL, `[P3] other ALR-${i}`, { senderId: BOT });
    const storm = await h.send(ONCALL, "[P3] one more ALR-99", { senderId: BOT });
    assert.deepEqual(storm, { kind: "recorded", reason: "alert_storm" });
    const stormAck = h.chat.sent.filter((x) => x.message.form === "ack").at(-1)?.message;
    assert.ok(
      stormAck?.form === "ack" && h.chat.unacked.at(-1) === stormAck.on,
      "only kept: its ack comes off",
    );
    assert.equal(h.model.prompts.length, 0);
  });

  it("T14: a pack policy's incident key ties alert cards with no shared ID to one episode", async () => {
    const policy = new Policy([
      {
        pack: "acme",
        policy: PolicyFile.parse({
          alert_sources: [
            {
              name: "error-rate",
              title:
                "^\\[(?<status>[A-Z]+)(?::[0-9]+)?\\] (?<rule>[A-Za-z]+) \\((?<service>[a-z-]+) (?<region>[a-z0-9-]+)\\)$",
              incident: { same: ["rule", "region"], window: "6h" },
            },
          ],
        }),
      },
    ]);
    // The packs' policy behind T11's TopicPolicy port: the router's one source of alert anchors.
    const h = harness({
      topics: {
        policy: packTopicPolicy(policy),
        prepare: () => ({ keys: [] }),
        routed: () => {},
        alertOnly: () => {},
        share: () => {},
        ownerLine: () => false,
        ownerCreate: () => undefined,
      },
    });
    const a = await h.send(ONCALL, "[FIRING:1] LedgerErrorRate (checkout-api region-a)\nValue: 4%", {
      senderId: BOT,
    });
    assert.equal(a.kind === "new" && a.method, "alert_new");
    const b = await h.send(ONCALL, "[FIRING:1] LedgerErrorRate (checkout-api region-a)\nValue: 6%", {
      senderId: BOT,
    });
    assert.equal(episodeOf(b), episodeOf(a));
    const other = await h.send(ONCALL, "[FIRING:1] LedgerErrorRate (checkout-api region-b)", {
      senderId: BOT,
    });
    assert.notEqual(episodeOf(other), episodeOf(a), "another region is another incident");
  });

  it("never crosses chats: anchors, replies, active episodes and candidates stay in their chat", async () => {
    const h = harness();
    const other = episodeOf(await h.work(OTHER, `review ${MR}`));
    h.router.recordOwn(OTHER, "lark:om_other_reply", h.sessions.sessionOf(other)?.sessionId, "reply there");
    const a = await h.send(TEAM, `what about ${MR}?`);
    assert.notEqual(episodeOf(a), other);
    const b = await h.fresh(TEAM, "quoting something", { parentId: "lark:om_other_reply", senderId: BOB });
    assert.notEqual(episodeOf(b), other);
    h.model.answer({ decision: "new", label: "x", confidence: 0.9 });
    await h.send(TEAM, "third", { senderId: "lark:carol" });
    assert.ok(h.model.prompts.length > 0);
    for (const p of h.model.prompts) assert.doesNotMatch(p, /review https/);
    const toOther = [
      ...h.sessions.delivered.filter((d) => d.episodeId === other).map((d) => d.turn),
      ...h.sessions.started.filter((x) => x.episodeId === other).flatMap((x) => x.first),
    ];
    assert.deepEqual(
      toOther.map((t) => t.chatId),
      [OTHER],
    );
  });
});

// ---- With the real session manager on a fake SDK ----

function realSessions(db: Db) {
  const home = join(mkdtempSync(join(tmpdir(), "fushi-route-sess-")), "home");
  const paths = resolvePaths(join(home, "fushi"));
  mkdirSync(paths.personaDir, { recursive: true });
  const hub = new EventHub(db, { now: () => T0 });
  const audit = new AuditLog(db);
  const clock = new ManualClock();
  const timers = { setTimer: clock.setTimer, clearTimer: clock.clearTimer };
  const approvals = new Approvals({ db, hub, audit, ...timers });
  const sdk = new FakeSdk();
  const secrets = new Map<string, string>();
  let mgr: SessionManager;
  const memory = new PersonaMemory({
    adapters: LARK_ADAPTERS,
    db,
    dir: paths.memoryDir,
    approvals,
    secrets: () => secrets,
    repos: () => [],
    onApprovalOutcome: (sid, note) => mgr.addNote(sid, note),
  });
  const sent: string[] = [];
  const chat: ChatPort = {
    capabilities: () => undefined,
    send: async (_c, m) => {
      sent.push(m.form === "text" ? m.text : m.form);
      return { ok: true, messageId: `lark:om_s${sent.length}` };
    },
    edit: async () => true,
  };
  let k = 0;
  mgr = new SessionManager({
    ...LARK_SESSIONS,
    db,
    hub,
    audit,
    approvals,
    memory,
    paths,
    persona: PersonaConfig.parse({ sessions: { followUps: { owner: false, group: false, coding: false } } }),
    repos: () => [],
    secrets: () => secrets,
    manifest: () => [],
    chat,
    runtime: claudeRuntime({ sdk }),
    home,
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    killGroup: () => true,
    newId: () => `S${++k}`,
    ...timers,
  });
  return { mgr, sdk, hub };
}

const promptText = (q: { prompts: Array<{ message: { content: unknown } }> }, i: number): string => {
  const c = q.prompts[i]?.message.content;
  return typeof c === "string" ? c : JSON.stringify(c);
};

describe("router + session manager", () => {
  // Follow-ups are off here: these are the next-turn paths (follow-ups have their own tests in sessions).
  it("a busy session's message waits in the queue and is delivered in order when the turn ends", async () => {
    const db = tempDb();
    const s = realSessions(db);
    const h = harness({ db, sessions: s.mgr });
    const e1 = episodeOf(await h.send(TEAM, "checkout p99?"));
    await until(() => s.sdk.queries.length === 1 && s.sdk.last.prompts.length === 1);
    const q = s.sdk.last;
    q.emit(init("sdk-1"));
    h.clock.advance(1);
    const r2 = await h.send(TEAM, "and region B?");
    const r3 = await h.send(TEAM, "and region C?");
    assert.equal(r2.kind === "continue" && r2.delivered, "queued");
    assert.equal(r3.kind === "continue" && r3.delivered, "queued");
    const sid = s.mgr.sessionOf(e1)?.sessionId as string;
    assert.equal(queuedForSession(db, sid, ["busy"]).length, 2);
    // The turn ended on text with no reply: fushid's "nobody saw that" note first, then the queue.
    q.emit(success("done"));
    await until(() => q.prompts.length === 3);
    assert.equal(q.unsentNudges, 1);
    const second = promptText(q, 2);
    assert.ok(second.indexOf("region B") < second.indexOf("region C"));
    assert.equal(queuedForSession(db, sid, ["busy"]).length, 0);
  });

  it("busy messages left at a restart are delivered once the manager drains the queue", async () => {
    const db = tempDb();
    const s = realSessions(db);
    const h = harness({ db, sessions: s.mgr });
    const e1 = episodeOf(await h.send(TEAM, "checkout p99?"));
    await until(() => s.sdk.last?.prompts.length === 1);
    s.sdk.last.emit(init("sdk-1"));
    await until(() => getSession(db, s.mgr.sessionOf(e1)?.sessionId as string)?.sdkSessionId === "sdk-1");
    await h.send(TEAM, "and region B?");
    // fushid dies here; the next one reconciles and drains.
    const s2 = realSessions(db);
    s2.mgr.reconcileAtStart();
    s2.mgr.deliverQueued();
    await until(() => s2.sdk.queries.length === 1 && s2.sdk.last.prompts.length === 1);
    assert.equal(s2.sdk.last.options.resume, "sdk-1");
    assert.match(promptText(s2.sdk.last, 0), /region B/);
  });

  it("a stopped session holds its episode: the message waits, no new session, no model", async () => {
    const db = tempDb();
    const s = realSessions(db);
    const h = harness({ db, sessions: s.mgr });
    const e1 = episodeOf(await h.send(TEAM, "checkout p99?"));
    await until(() => s.sdk.last?.prompts.length === 1);
    s.sdk.last.emit(init("sdk-1"), success("ok"));
    const sid = s.mgr.sessionOf(e1)?.sessionId as string;
    await until(() => getSession(db, sid)?.turn === "finished");
    s.hub.transaction((emit) => s.mgr.stop(sid, "lark:owner", emit));
    h.clock.advance(2);
    const r = await h.send(TEAM, "still there?");
    assert.equal(r.kind === "continue" && r.delivered, "queued");
    assert.equal(queuedForSession(db, sid, ["session_stopped"]).length, 1);
    assert.equal(s.sdk.queries.length, 1);
  });

  it("a topic attach starts a session whose first turn carries the topic's summary", async () => {
    const db = tempDb();
    const s = realSessions(db);
    const h = harness({ db, sessions: s.mgr });
    createTopic(db, {
      topicId: "tp",
      title: "the payments migration",
      summary: "phase 2 of 3; cutover Friday",
      longRunning: true,
      at: T0,
    });
    linkTopicToChat(db, "tp", TEAM, T0);
    await h.send(TEAM, "checkout errors");
    h.clock.advance(30);
    h.model.answer({ decision: "attach", id: "T1", label: "migration", confidence: 0.9 });
    const r = await h.send(TEAM, "migration status?", { senderId: BOB });
    await until(() => s.sdk.queries.length === 2 && s.sdk.last.prompts.length === 1);
    assert.match(promptText(s.sdk.last, 0), /phase 2 of 3; cutover Friday/);
    assert.equal(getSession(db, s.mgr.sessionOf(episodeOf(r))?.sessionId as string)?.topicId, "tp");
  });

  it("FUSHI's replies sent through the recording chat port route a later reply back", async () => {
    const db = tempDb();
    const s = realSessions(db);
    const h = harness({ db, sessions: s.mgr });
    const e1 = episodeOf(await h.send(TEAM, "checkout p99?"));
    const sid = s.mgr.sessionOf(e1)?.sessionId as string;
    const port = recordingChatPort(
      {
        capabilities: () => undefined,
        send: async () => ({ ok: true, messageId: "lark:om_rp" }),
        edit: async () => true,
      },
      () => h.router,
    );
    await port.send(TEAM, { form: "text", text: "p99 is 412 ms" }, { sessionId: sid });
    assert.equal(chatMessage(db, TEAM, "lark:om_rp")?.episodeId, e1);
  });
});

// ---- The SDK model port ----

class FakeQ {
  closed = false;
  readonly messages: SDKMessage[];
  readonly hang: boolean;
  constructor(messages: SDKMessage[], hang = false) {
    this.messages = messages;
    this.hang = hang;
  }
  async *gen(): AsyncGenerator<SDKMessage> {
    for (const m of this.messages) yield m;
    if (this.hang) await new Promise(() => {});
  }
  asQuery(): Query {
    const g = this.gen();
    return Object.assign(g, {
      close: () => {
        this.closed = true;
      },
    }) as unknown as Query;
  }
}

const structured = (output: unknown): SDKMessage =>
  ({
    type: "result",
    subtype: "success",
    result: "",
    structured_output: output,
    session_id: "x",
    uuid: "u",
  }) as unknown as SDKMessage;

class FakeRouterSdk implements RouterSdk {
  readonly prewarms: Array<Options | undefined> = [];
  readonly claims: Array<{ prompt: unknown; options: unknown }> = [];
  readonly queries: Array<{ prompt: string; options: Options }> = [];
  claimOutput: SDKMessage[] = [structured({ decision: "new", label: "x", confidence: 1 })];
  queryOutput: SDKMessage[] = [structured({ decision: "new", label: "q", confidence: 1 })];
  refuse = false;
  hang = false;
  /** Prewarms fail like a spare whose start timed out (a machine asleep through it). */
  failPrewarm = false;
  async prewarm(p: { options?: Options }): Promise<SpareProcess> {
    this.prewarms.push(p.options);
    if (this.failPrewarm) throw new Error("Subprocess initialization did not complete within 60000ms");
    let exit: () => void = () => {};
    const exited = new Promise<void>((r) => {
      exit = r;
    });
    const spare = {
      claim: (c: { prompt: unknown; options: unknown }) => {
        this.claims.push(c);
        if (this.refuse) {
          return new FakeQ([
            {
              type: "result",
              subtype: "error_during_execution",
              errors: ["not_claimed: cwd_not_found"],
              session_id: "x",
              uuid: "u",
            } as unknown as SDKMessage,
          ]).asQuery();
        }
        return new FakeQ(this.claimOutput, this.hang).asQuery();
      },
      claimed: this.refuse
        ? Promise.reject(new Error("cwd_not_found"))
        : Promise.resolve({ cwd: "/", sessionId: "x", sdkMcpSettled: true }),
      exited,
      close: () => exit(),
      [Symbol.asyncDispose]: async () => {},
    };
    spare.claimed.catch(() => {});
    return spare as unknown as SpareProcess;
  }
  query(p: { prompt: string; options: Options }): Query {
    this.queries.push(p);
    return new FakeQ(this.queryOutput, this.hang).asQuery();
  }
}

describe("router model on the SDK's prewarmed spare", () => {
  const options = () =>
    routerOptions({
      secrets: new Map(),
      never: LARK_NEVER,
      claudeConfigDir: "/x/claude",
      baseEnv: { PATH: "/usr/bin" },
    });
  const cwd = () => join(mkdtempSync(join(tmpdir(), "fushi-router-")), "router");

  it("router options: haiku, low effort, no thinking, no tools or settings, the schema, the spawn helper", () => {
    const o = options();
    assert.equal(o.model, ROUTER_MODEL);
    assert.equal(ROUTER_MODEL, "haiku");
    assert.equal(o.effort, "low");
    assert.deepEqual(o.thinking, { type: "disabled" });
    assert.deepEqual(o.tools, []);
    assert.deepEqual(o.mcpServers, {});
    assert.deepEqual(o.settingSources, []);
    assert.equal(o.permissionMode, "dontAsk");
    assert.equal(o.persistSession, false);
    assert.equal(o.outputFormat?.type, "json_schema");
    assert.equal(typeof o.spawnClaudeCodeProcess, "function");
    assert.equal(o.env?.CLAUDE_CONFIG_DIR, "/x/claude");
    assert.equal((o.systemPrompt as { type: string }).type, "custom");
  });

  it("claims the parked spare with cwd and model only, then parks a new one", async () => {
    const sdk = new FakeRouterSdk();
    const m = new SdkRouteModel({ options, cwd: cwd(), sdk });
    m.warm();
    await until(() => sdk.prewarms.length === 1);
    await new Promise((r) => setImmediate(r));
    const r = await m.decide({ prompt: "route this", timeoutMs: 1000 });
    assert.equal(r.ok && r.via, "spare");
    assert.deepEqual(r.ok && r.output, { decision: "new", label: "x", confidence: 1 });
    assert.equal(sdk.claims.length, 1);
    assert.deepEqual(Object.keys(sdk.claims[0]?.options as object).sort(), ["cwd", "model"]);
    await until(() => sdk.prewarms.length === 2);
    assert.equal(sdk.queries.length, 0);
    m.close();
  });

  it("falls back to a plain query when the claim is refused or no spare is parked", async () => {
    const sdk = new FakeRouterSdk();
    sdk.refuse = true;
    const m = new SdkRouteModel({ options, cwd: cwd(), sdk });
    m.warm();
    await until(() => sdk.prewarms.length === 1);
    await new Promise((r) => setImmediate(r));
    const r = await m.decide({ prompt: "route this", timeoutMs: 1000 });
    assert.equal(r.ok && r.via, "query");
    assert.equal(sdk.queries.length, 1);
    m.close();
    const cold = new FakeRouterSdk();
    const m2 = new SdkRouteModel({
      options,
      cwd: cwd(),
      sdk: { prewarm: () => new Promise(() => {}), query: (p) => cold.query(p) },
    });
    const r2 = await m2.decide({ prompt: "x", timeoutMs: 1000 });
    assert.equal(r2.ok && r2.via, "query");
    m2.close();
  });

  it("a decision past the hard timeout returns timeout and closes the query", async () => {
    const sdk = new FakeRouterSdk();
    sdk.hang = true;
    sdk.queryOutput = [];
    const m = new SdkRouteModel({
      options,
      cwd: cwd(),
      sdk: { prewarm: () => new Promise(() => {}), query: (p) => sdk.query(p) },
    });
    const started = Date.now();
    const r = await m.decide({ prompt: "x", timeoutMs: 50 });
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.reason, "timeout");
    assert.ok(Date.now() - started < 1000);
    m.close();
  });
});

describe("router helpers", () => {
  it("extracts merge request, pull request and issue links and declared ID patterns", () => {
    const p = compileAnchorPatterns([{ kind: "alert", pattern: "ALR-\\d+" }]);
    assert.deepEqual(
      extractAnchors(
        `see ${MR} and ${MR2}, https://gh.example.org/org/repo/pull/12 and ALR-88123, ALR-88123`,
        p,
      ).map((a) => a.anchor),
      [
        "mr:code.example.com/payments/checkout/1234",
        "mr:code.example.com/payments/checkout/77",
        "mr:gh.example.org/org/repo/12",
        "alert:ALR-88123",
      ],
    );
    assert.deepEqual(extractAnchors("no ids here"), []);
  });

  it("refuses bad ID patterns at load", () => {
    for (const bad of [
      { kind: "alert", pattern: "" },
      { kind: "alert", pattern: "a*" },
      { kind: "alert", pattern: "(" },
      { kind: "Bad Kind", pattern: "X-\\d+" },
      { kind: "alert", pattern: "x".repeat(201) },
    ])
      assert.throws(() => compileAnchorPatterns([bad]), AnchorPatternError, JSON.stringify(bad));
  });

  it("matches answers: ordinals, new, unique label words", () => {
    assert.equal(ordinalAnswer("2", 2), 1);
    assert.equal(ordinalAnswer("the second one", 3), 1);
    assert.equal(ordinalAnswer("last", 3), 2);
    assert.equal(ordinalAnswer("第一个", 2), 0);
    assert.equal(ordinalAnswer("3", 2), undefined);
    assert.equal(ordinalAnswer("2 more errors", 2), undefined);
    for (const t of ["neither", "something new", "hmm, neither", "none of them", "new"])
      assert.ok(newAnswer(t), t);
    assert.ok(!newAnswer("a new error appeared"));
    const c = [{ label: "checkout errors in region A" }, { label: "MR 1234 review", extra: ["1234"] }];
    assert.equal(uniqueLabelMatch("checkout", c), c[0]);
    assert.equal(uniqueLabelMatch("the MR", c), undefined);
    assert.equal(uniqueLabelMatch("the review", c), c[1]);
    assert.equal(uniqueLabelMatch("1234", c), c[1]);
    assert.equal(uniqueLabelMatch("errors in the review", c), undefined);
    assert.equal(uniqueLabelMatch("结账", [{ label: "结账错误" }, { label: "代码评审" }]), undefined);
    assert.equal(
      uniqueLabelMatch("代码评审那个", [{ label: "结账错误" }, { label: "代码评审" }])?.label,
      "代码评审",
    );
  });

  it("recognises closing and correcting in text, and nothing else", () => {
    assert.equal(closeRequest("done with the checkout one"), "the checkout one");
    assert.equal(closeRequest("I'm done with this."), "this");
    assert.equal(closeRequest("close the MR review"), "the MR review");
    assert.equal(closeRequest("checkout is done"), undefined);
    assert.equal(correctionRequest("no, I meant the MR review"), "the MR review");
    assert.equal(correctionRequest("wrong thread, it's about checkout"), "checkout");
    assert.equal(correctionRequest("not that one"), "");
    assert.equal(correctionRequest("no"), undefined);
    assert.equal(correctionRequest("no, it's still failing"), undefined);
  });

  it("labels and questions read naturally", () => {
    assert.equal(
      openerLabel("  why are checkout errors up in region A since 10:00 and what changed in the deploy?"),
      "why are checkout errors up in region A since 10:00 and…",
    );
    assert.equal(snippet("short"), "short");
    assert.equal(
      snippet("can you check why the checkout service has been returning 502s since this morning's deploy?"),
      "can you check why the checkout service has been returning…",
    );
    const now = new Date("2026-11-12T10:00:00Z");
    const question = askQuestion({
      message: "how should the progress card and the final reply look in the owner's DM, plain or rich?",
      options: [
        { label: "M0 task status", summary: "", lastActiveAt: "2026-11-11T18:30:00Z" },
        {
          label: "reply style",
          summary: "plain text vs card for replies; owner prefers fewer edits",
          lastActiveAt: "2026-11-12T09:50:00Z",
        },
        { label: "lark app review", summary: "", lastActiveAt: "2026-11-09T08:00:00Z" },
      ],
      windowMinutes: 2,
      compact: false,
      now,
      timeZone: "UTC",
    });
    assert.equal(
      question,
      [
        'Where does "how should the progress card and the final reply look in…" belong?',
        "1. M0 task status (yesterday 18:30)",
        "2. reply style — plain text vs card for replies; owner… (10 min ago)",
        "3. lark app review (Mon 08:00)",
        "Reply with 1, 2 or 3 — or I'll take it as something new in 2 minutes.",
      ].join("\n"),
    );
    assert.equal(
      askQuestion({
        message: "status?",
        options: [
          { label: "a", lastActiveAt: "2026-10-01T08:00:00Z" },
          { label: "b", lastActiveAt: "2026-11-12T08:15:00Z" },
        ],
        windowMinutes: 5,
        compact: true,
        now,
        timeZone: "UTC",
      }),
      'Where does "status?" belong? 1. a (Oct 1) · 2. b (today 08:15). Reply with 1 or 2 — or I\'ll take it as something new in 5 minutes.',
    );
  });
});

describe("router: casual chat", () => {
  /** A tool call in the transcript of the episode's session, as the session manager records one. */
  function toolCall(h: H, episodeId: string, name: string, seq: number): void {
    const sessionId = h.sessions.sessionOf(episodeId)?.sessionId as string;
    appendTranscript(h.db, {
      entryId: `${sessionId}:${seq}`,
      sessionId,
      seq,
      role: "tool",
      name,
      text: "…",
      truncated: false,
      at: new Date(h.clock.now.getTime() + seq).toISOString(),
    });
  }

  it("certain chat: greetings, thanks, banter, acknowledgements and emoji only; not work, not long", () => {
    for (const t of [
      "hi",
      "Hey FUSHI!",
      "good morning 🙂",
      "how are you?",
      "你好",
      "早上好",
      "ping",
      "you there?",
    ])
      assert.equal(chatSignal(t), "greeting", t);
    for (const t of ["thanks!", "thank you so much 🙏", "thx", "ty", "cheers mate", "谢谢"])
      assert.equal(chatSignal(t), "thanks", t);
    for (const t of ["lol", "hahaha", "哈哈哈"]) assert.equal(chatSignal(t), "banter", t);
    for (const t of ["ok", "okay.", "got it", "sounds good", "收到"]) assert.equal(chatSignal(t), "ack", t);
    for (const t of ["👍", "🎉🎉", "👍🏽"]) assert.equal(chatSignal(t), "emoji", t);
    for (const t of [
      "hi, can you check MR 1234?",
      "thanks, and why is checkout failing?",
      "ok so what's next",
      "yes",
      "no",
      "fix it",
      "ping me when the deploy is done",
      "you",
      "",
      `${"hi ".repeat(30)}`,
    ])
      assert.equal(chatSignal(t), undefined, t);
  });

  it("recognises an explicit request to track the conversation, and nothing else", () => {
    for (const [t, rest] of [
      ["keep track of this", ""],
      ["Please keep track of this.", ""],
      ["track this", ""],
      ["track this as a topic: deploy freeze", "deploy freeze"],
      ["keep track of that - the checkout flake", "the checkout flake"],
      ["跟踪一下这个", ""],
    ] as const)
      assert.equal(trackRequest(t), rest, t);
    for (const t of [
      "track the deploy for me",
      "how do you keep track of this?",
      "this is on track",
      "tracking",
    ])
      assert.equal(trackRequest(t), undefined, t);
  });

  it("a greeting, thanks or emoji goes to one chat episode: no label, no model, no topic", async () => {
    const h = harness();
    const r = await h.send(TEAM, "hi", OWNED);
    assert.equal(r.kind === "new" && r.method, "chat");
    const ep = getEpisode(h.db, episodeOf(r));
    assert.equal(ep?.kind, "chat");
    assert.equal(ep?.label, "");
    assert.equal(h.sessions.started[0]?.label, undefined, "the session gets no label either");
    h.clock.advance(1);
    const t = await h.send(TEAM, "thanks!", OWNED);
    assert.equal(t.kind === "continue" && t.method, "chat");
    assert.equal(episodeOf(t), episodeOf(r), "one chat episode per chat");
    const e = await h.send(TEAM, "👍", OWNED);
    assert.equal(episodeOf(e), episodeOf(r));
    assert.equal(h.model.prompts.length, 0);
    assert.equal(h.sessions.turnOf("thanks!")?.topic, undefined);
    // Another chat has its own.
    const g = await h.send(OTHER, "hello everyone");
    assert.notEqual(episodeOf(g), episodeOf(r));
    assert.equal(getEpisode(h.db, episodeOf(g))?.kind, "chat");
  });

  it("the chat episode is never a candidate: with labelled work open, a follow-up the model calls new continues it", async () => {
    const h = harness();
    // Someone else's labelled work: the owner has no active episode of their own here.
    const work = episodeOf(await h.work(TEAM, "checkout errors in region A?", { senderId: BOB }));
    const chat = episodeOf(await h.send(TEAM, "good morning", OWNED));
    assert.notEqual(work, chat);
    h.clock.advance(1);
    h.model.answer({ decision: "new", label: "harness", confidence: 0.9 });
    const q = await h.send(TEAM, "whats ur harness?", OWNED);
    assert.equal(q.kind === "continue" && q.method, "model_new");
    assert.equal(episodeOf(q), chat, "the conversation goes on");
    const p = h.model.prompts.at(-1) as string;
    assert.deepEqual(aliases(p), ["E1"], "the chat episode wasn't offered");
    assert.match(p, /^E1 · open episode · "checkout errors in region A\?"/m);
    // ...but the model sees the sender's ongoing conversation, so a follow-up of it can stay there.
    assert.match(p, /ongoing conversation with FUSHI/);
    assert.match(p, /recent: owner: good morning/);
    h.clock.advance(1);
    h.model.answer({ decision: "continue", id: "E1", label: "checkout errors", confidence: 0.9 });
    assert.equal(episodeOf(await h.send(TEAM, "and region B?", OWNED)), work);
    assert.equal(getEpisode(h.db, chat)?.label, "");
    // In a group with no labelled work there is nothing to choose: no model, the chat goes on.
    const g = harness();
    const hey = episodeOf(await g.send(TEAM, "hey"));
    const r = await g.send(TEAM, "is the deploy done?");
    assert.equal(r.kind === "continue" && r.method, "new_empty");
    assert.equal(episodeOf(r), hey);
    assert.equal(g.model.prompts.length, 0);
    assert.equal(getEpisode(g.db, hey)?.kind, "chat");
  });

  it("'ok' or an emoji while the sender has an active work episode stays with the work", async () => {
    const h = harness();
    const work = episodeOf(await h.work(TEAM, "checkout timeout in region A"));
    h.clock.advance(2);
    const r = await h.send(TEAM, "ok");
    assert.equal(r.kind === "continue" && r.method, "active");
    assert.equal(episodeOf(r), work);
    // Thanks is chat even then.
    const t = await h.send(TEAM, "thanks!");
    assert.equal(getEpisode(h.db, episodeOf(t))?.kind, "chat");
    // Out of the window, 'ok' is chat.
    h.clock.advance(h.config.activeWindowMinutes + 1);
    const o = await h.send(TEAM, "👍");
    assert.equal(episodeOf(o), episodeOf(t));
  });

  it("the model's output has no chat flag any more: a 'new' is chat by default", () => {
    assert.deepEqual(validateChoice({ decision: "new", label: "x", confidence: 1 }, []), {
      kind: "new",
      label: "x",
    });
    assert.equal(validateChoice({ decision: "new", label: "x", confidence: 1, chat: true }, []), undefined);
  });

  it("a chat episode closes after the chat window idle (config); work keeps its week; closed is no candidate", async () => {
    const h = harness();
    const work = episodeOf(await h.work(TEAM, "checkout errors"));
    const chat = episodeOf(await h.send(TEAM, "hi"));
    h.clock.advance(CHAT_IDLE_MINUTES - 1);
    await h.router.sweep();
    assert.equal(getEpisode(h.db, chat)?.status, "open");
    h.clock.advance(2);
    await h.router.sweep();
    assert.equal(getEpisode(h.db, chat)?.status, "closed");
    assert.equal(getEpisode(h.db, work)?.status, "open");
    // The next greeting starts a fresh chat episode; the closed one is offered to no one.
    const again = episodeOf(await h.send(TEAM, "hello"));
    assert.notEqual(again, chat);
    assert.equal(getEpisode(h.db, again)?.kind, "chat");
    h.model.answer({ decision: "new", label: "x", confidence: 0.9 });
    await h.send(TEAM, "status of the deploy?", { senderId: BOB });
    assert.deepEqual(aliases(h.model.prompts.at(-1) as string), ["E1"]);
    // The window is persona config.
    const short = harness({ persona: { routing: { chatWindowMinutes: 10 } } });
    const c = episodeOf(await short.send(TEAM, "hi"));
    short.clock.advance(11);
    await short.router.sweep();
    assert.equal(getEpisode(short.db, c)?.status, "closed");
  });

  /** An episode refresher on a manual clock whose model labels the thread `label`. */
  function refresherFor(h: H, label = "fushi harness overview") {
    const clock = new ManualClock();
    const calls: string[] = [];
    const refresher = new EpisodeRefresher({
      db: h.db,
      audit: new AuditLog(h.db, { now: () => h.clock.now }),
      model: {
        decide: async ({ prompt }) => {
          calls.push(prompt);
          return { ok: true, output: { label, summary: "where it stands" }, ms: 5, via: "query" };
        },
      },
      delayMs: 1000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    return { refresher, calls, clock };
  }

  const promotions = (h: H) =>
    (
      h.db
        .prepare("SELECT decision FROM audit WHERE kind = 'episode.promoted' ORDER BY rowid")
        .all() as Array<{
        decision: string;
      }>
    ).map((r) => r.decision);

  it("a question answered with tools stays chat: follow-ups in the window join it, no label, no refresh", async () => {
    const h = harness();
    const { refresher, calls, clock } = refresherFor(h);
    const r = await h.send(TEAM, "whats ur harness", OWNED);
    const chat = episodeOf(r);
    assert.equal(getEpisode(h.db, chat)?.kind, "chat");
    // The session reads files, runs git, uses typed tools: none of it makes the chat last.
    for (const [i, name] of ["Read", "Grep", "Bash", "mcp__git__log", "mcp__fushi__reply"].entries())
      toolCall(h, chat, name, i + 1);
    refresher.turnDone({ episodeId: chat, lastReply: "Claude Code on the Agent SDK." });
    await clock.advance(5000);
    h.clock.advance(5);
    const more = await h.send(TEAM, "which model does it run?", OWNED);
    assert.equal(more.kind === "continue" && episodeOf(more), chat);
    toolCall(h, chat, "Read", 9);
    refresher.turnDone({ episodeId: chat, lastReply: "Opus." });
    await clock.advance(5000);
    const ep = getEpisode(h.db, chat);
    assert.equal(ep?.kind, "chat");
    assert.equal(ep?.label, "");
    assert.equal(calls.length, 0, "a chat episode is never refreshed");
    assert.deepEqual(promotions(h), []);
    assert.equal(h.model.prompts.length, 0);
    // A labelled episode (also one promoted by tool use before this change) is refreshed as before.
    const work = episodeOf(await h.work(TEAM, "fix the checkout flake", OWNED));
    refresher.turnDone({ episodeId: work, lastReply: "Looking." });
    await clock.advance(1000);
    assert.equal(calls.length, 1);
  });

  it("a greeting is chat, also an odd one ('ping') in a quiet chat", async () => {
    for (const text of ["ping", "you there?", "hi"]) {
      const h = harness();
      const r = await h.send(TEAM, text, OWNED);
      assert.equal(r.kind === "new" && r.method, "chat", text);
      assert.equal(getEpisode(h.db, episodeOf(r))?.kind, "chat");
      assert.equal(getEpisode(h.db, episodeOf(r))?.label, "");
    }
  });

  it("a chat that creates something lasting is promoted after its turn: labelled, refreshed, a candidate", async () => {
    const lasting: Record<string, (h: H, sessionId: string) => void> = {
      brief: (h, sid) =>
        h.db
          .prepare(
            `INSERT INTO briefs (brief_id, hash, goal, repo_id, base, scope, acceptance_tests, drafted_by_session_id, created_at)
             VALUES ('b1', ?, 'fix', 'repo', 'main', 'checkout', 'test passes', ?, ?)`,
          )
          .run("a".repeat(64), sid, h.clock.now.toISOString()),
      approval: (h, sid) =>
        h.db
          .prepare(
            `INSERT INTO approvals (approval_id, kind, session_id, chat_id, reason, action, action_hash, outside_content,
               requested_at, expires_at)
             VALUES ('a1', 'risky_action', ?, ?, 'push', '{}', ?, 0, ?, ?)`,
          )
          .run(sid, DM, "b".repeat(64), h.clock.now.toISOString(), h.clock.now.toISOString()),
      followup: (h, sid) =>
        h.db
          .prepare(
            `INSERT INTO jobs (job_id, kind, label, schedule, timezone, task, destination_chat_id, session_id, created_at,
               updated_at)
             VALUES ('j1', 'followup', 'check back', ?, 'UTC', 'is it fixed?', ?, ?, ?, ?)`,
          )
          .run(h.clock.now.toISOString(), DM, sid, h.clock.now.toISOString(), h.clock.now.toISOString()),
      topic: (h, sid) => {
        createTopic(h.db, { topicId: "tp", title: "checkout flake", at: T0 });
        h.db.prepare("UPDATE sessions SET topic_id = 'tp' WHERE session_id = ?").run(sid);
      },
    };
    for (const [reason, create] of Object.entries(lasting)) {
      const h = harness();
      const { refresher, calls, clock } = refresherFor(h, "checkout flake fix");
      const chat = episodeOf(await h.send(TEAM, "can you fix the checkout flake?", OWNED));
      toolCall(h, chat, "Read", 1);
      refresher.turnDone({ episodeId: chat, lastReply: "Found it." });
      assert.equal(getEpisode(h.db, chat)?.kind, "chat", `${reason}: tool use alone`);
      create(h, h.sessions.sessionOf(chat)?.sessionId as string);
      refresher.turnDone({ episodeId: chat, lastReply: "Drafted it." });
      const ep = getEpisode(h.db, chat);
      assert.equal(ep?.kind, "work", reason);
      assert.equal(ep?.label, "can you fix the checkout flake?", reason);
      assert.deepEqual(promotions(h), [reason]);
      await clock.advance(1000);
      assert.equal(calls.length, 1, `${reason}: refreshed once promoted`);
      assert.equal(getEpisode(h.db, chat)?.label, "checkout flake fix");
      // Now a candidate; the next conversation is a new chat episode.
      h.clock.advance(1);
      h.model.answer({ decision: "new", label: "x", confidence: 0.9 });
      const next = episodeOf(await h.send(TEAM, "unrelated: lunch?", { senderId: BOB }));
      assert.deepEqual(aliases(h.model.prompts.at(-1) as string), ["E1"]);
      assert.notEqual(next, chat);
      assert.equal(getEpisode(h.db, next)?.kind, "chat");
    }
    // The idle sweep promotes a lasting chat episode instead of closing it.
    const h = harness();
    const chat = episodeOf(await h.send(TEAM, "remind me about the flake tomorrow", OWNED));
    lasting.followup?.(h, h.sessions.sessionOf(chat)?.sessionId as string);
    h.clock.advance(CHAT_IDLE_MINUTES + 1);
    await h.router.sweep();
    assert.equal(getEpisode(h.db, chat)?.status, "open");
    assert.equal(getEpisode(h.db, chat)?.kind, "work");
  });

  it("coming back to a chat after the window while other labelled work is open labels it", async () => {
    const h = harness();
    const work = episodeOf(await h.work(TEAM, "checkout errors in region A?", { senderId: BOB }));
    h.model.answer({ decision: "new", label: "harness", confidence: 0.9 });
    const chat = episodeOf(await h.send(TEAM, "whats ur harness?", OWNED));
    h.router.recordOwn(
      TEAM,
      "lark:om_h",
      h.sessions.sessionOf(chat)?.sessionId,
      "Claude Code on the Agent SDK",
    );
    // Within the window a reply just goes on.
    h.clock.advance(5);
    await h.send(TEAM, "nice, which version?", { senderId: OWNER, parentId: "lark:om_h" });
    assert.equal(getEpisode(h.db, chat)?.kind, "chat");
    // After the window (it closed idle), a reply to it comes back while the checkout work is open.
    h.clock.advance(h.config.chatWindowMinutes + 5);
    await h.router.sweep();
    assert.equal(getEpisode(h.db, chat)?.status, "closed");
    const back = await h.send(TEAM, "and does it run tools?", { senderId: OWNER, parentId: "lark:om_h" });
    assert.equal(back.kind === "continue" && back.method, "reply");
    assert.equal(episodeOf(back), chat);
    const ep = getEpisode(h.db, chat);
    assert.equal(ep?.status, "open");
    assert.equal(ep?.kind, "work");
    assert.equal(ep?.label, "whats ur harness?");
    assert.deepEqual(promotions(h), ["returned"]);
    // From now on the router chooses between them.
    h.clock.advance(1);
    h.model.answer({ decision: "continue", id: "E1", label: "", confidence: 0.9 });
    await h.send(TEAM, "anything else?", { senderId: "lark:carol" });
    assert.deepEqual(aliases(h.model.prompts.at(-1) as string), ["E1", "E2"]);
    assert.equal(getEpisode(h.db, work)?.kind, "work");
    // With no other labelled work, coming back keeps it chat.
    const q = harness();
    const c = episodeOf(await q.send(TEAM, "whats ur harness?", OWNED));
    q.router.recordOwn(TEAM, "lark:om_q", q.sessions.sessionOf(c)?.sessionId, "Claude Code");
    q.clock.advance(q.config.chatWindowMinutes + 5);
    await q.router.sweep();
    assert.equal(
      episodeOf(await q.send(TEAM, "and the model?", { senderId: OWNER, parentId: "lark:om_q" })),
      c,
    );
    assert.equal(getEpisode(q.db, c)?.kind, "chat");
    assert.deepEqual(promotions(q), []);
  });

  it("'keep track of this' promotes the sender's conversation, with no model call", async () => {
    const h = harness();
    await h.work(TEAM, "checkout errors in region A?", { senderId: BOB });
    h.clock.advance(1);
    h.model.answer({ decision: "new", label: "harness", confidence: 0.9 });
    const chat = episodeOf(await h.send(TEAM, "whats ur harness?", OWNED));
    const calls = h.model.prompts.length;
    h.clock.advance(2);
    const r = await h.send(TEAM, "keep track of this", OWNED);
    assert.equal(r.kind === "continue" && r.method, "track");
    assert.equal(episodeOf(r), chat);
    assert.equal(h.model.prompts.length, calls);
    assert.equal(getEpisode(h.db, chat)?.kind, "work");
    assert.equal(getEpisode(h.db, chat)?.label, "whats ur harness?");
    assert.deepEqual(promotions(h), ["explicit"]);
    // Named in the request; or opening a conversation: labelled from the start.
    const g = harness();
    const c = episodeOf(await g.send(TEAM, "is the deploy done?"));
    await g.send(TEAM, "track this as a topic: deploy freeze");
    assert.equal(getEpisode(g.db, c)?.label, "deploy freeze");
    const n = harness();
    const first = await n.send(TEAM, "track this: the lark app review", OWNED);
    assert.equal(first.kind, "new");
    assert.equal(getEpisode(n.db, episodeOf(first))?.kind, "work");
    assert.equal(getEpisode(n.db, episodeOf(first))?.label, "the lark app review");
  });

  it("the turn names a subject only when the router chose among two or more open episodes", async () => {
    const h = harness();
    await h.work(TEAM, "checkout errors in region A?", OWNED);
    h.clock.advance(30);
    h.model.answer({ decision: "continue", id: "E1", label: "checkout errors", confidence: 0.9 });
    const one = await h.send(TEAM, "and region B?", OWNED);
    assert.equal(one.kind === "continue" && one.topic, undefined);
    assert.equal(h.sessions.turnOf("and region B?")?.topic, undefined, "one candidate: nothing to name");
    await h.fresh(TEAM, "MR 77 review", { senderId: BOB });
    // Past the active window: the owner's last turn in the checkout one no longer settles it.
    h.clock.advance(h.config.activeWindowMinutes + 1);
    h.model.answer({ decision: "continue", id: "E2", label: "checkout errors", confidence: 0.9 });
    await h.send(TEAM, "and region C?", OWNED);
    const turn = h.sessions.turnOf("and region C?");
    assert.equal(turn?.topic, "checkout errors in region A?");
    assert.equal(turn?.chosenAmong, 2);
  });
});

describe("router: self-contained messages are chat", () => {
  /** A group with two labelled episodes open (someone else's: the owner has no active one), the second the latest. */
  async function twoOpen(): Promise<{ h: H; e1: string; e2: string }> {
    const h = harness();
    const e1 = episodeOf(await h.work(TEAM, "checkout errors in region A?", { senderId: BOB }));
    h.clock.advance(30);
    const e2 = episodeOf(await h.work(TEAM, "MR 77 review please", { senderId: BOB }));
    h.clock.advance(2);
    return { h, e1, e2 };
  }

  it("the live message: a self-contained question is chat, with no model call and no question", async () => {
    const { h, e1, e2 } = await twoOpen();
    const r = await h.send(TEAM, "how do u handle random chats", OWNED);
    assert.equal(r.kind === "new" && r.method, "self_contained");
    assert.notEqual(episodeOf(r), e1);
    assert.notEqual(episodeOf(r), e2);
    assert.equal(getEpisode(h.db, episodeOf(r))?.kind, "chat");
    assert.equal(getEpisode(h.db, episodeOf(r))?.label, "");
    assert.equal(h.model.prompts.length, 0, "no model call");
    assert.deepEqual(h.chat.texts(), [], "no question");
    assert.equal(decisionsOf(h.db, TEAM).filter((d) => d.method === "ask").length, 0);
    // Its own follow-up stays in that conversation, still without the model.
    h.clock.advance(1);
    const f = await h.send(TEAM, "how many tools can a group session use at once?", OWNED);
    assert.equal(f.kind === "continue" && f.method, "self_contained");
    assert.equal(episodeOf(f), episodeOf(r));
    assert.equal(h.model.prompts.length, 0);
  });

  it("a context-dependent follow-up with one fitting candidate continues it", async () => {
    for (const text of [
      "is it still failing?",
      "what about the other one",
      "and in region B?",
      "can you look at that MR again",
      "did u try again",
    ]) {
      const { h, e1 } = await twoOpen();
      h.model.answer({
        decision: "continue",
        id: "E2",
        label: "checkout errors",
        confidence: 0.9,
        context: "depends",
      });
      const r = await h.send(TEAM, text, OWNED);
      assert.equal(h.model.prompts.length, 1, text);
      assert.match(h.model.prompts[0] as string, /seems to depend on earlier context/, text);
      assert.equal(r.kind === "continue" && r.method, "model_continue", text);
      assert.equal(episodeOf(r), e1, text);
      assert.deepEqual(h.chat.texts(), [], text);
    }
  });

  it("a context-dependent follow-up that fits two candidates asks", async () => {
    const { h } = await twoOpen();
    h.model.answer({ decision: "ask", ids: ["E1", "E2"], label: "?", confidence: 0.5, context: "depends" });
    const r = await h.send(TEAM, "is it still failing?", OWNED);
    assert.equal(r.kind, "ask");
    assert.equal(h.chat.texts().length, 1);
    assert.match(h.chat.texts()[0] as string, /^Where does "is it still failing\?" belong\?/);
  });

  it("naming a candidate's label is a reference: the model continues it", async () => {
    const { h, e1 } = await twoOpen();
    h.model.answer({ decision: "continue", id: "E2", label: "checkout errors", confidence: 0.9 });
    const r = await h.send(TEAM, "how is checkout looking now", OWNED);
    assert.equal(h.model.prompts.length, 1);
    assert.equal(r.kind === "continue" && r.method, "model_continue");
    assert.equal(episodeOf(r), e1);
  });

  it("a message the check can't place goes to the model, which may not ask unless it says it depends", async () => {
    const text = "please check the deploy logs for 5xx responses";
    // The model asks without saying the message depends on context: no question, chat.
    let { h } = await twoOpen();
    h.model.answer({ decision: "ask", ids: ["E1", "E2"], label: "?", confidence: 0.5 });
    let r = await h.send(TEAM, text, OWNED);
    assert.equal(h.model.prompts.length, 1);
    assert.match(h.model.prompts[0] as string, /may be self-contained/);
    assert.equal(r.kind === "new" && r.method, "model_new");
    assert.equal(getEpisode(h.db, episodeOf(r))?.kind, "chat");
    assert.deepEqual(h.chat.texts(), []);
    // The model calls it self-contained: new, whatever its decision.
    ({ h } = await twoOpen());
    h.model.answer({
      decision: "continue",
      id: "E1",
      label: "x",
      confidence: 0.95,
      context: "self_contained",
    });
    r = await h.send(TEAM, text, OWNED);
    assert.equal(r.kind === "new" && r.method, "model_new");
    // A model failure on such a message never asks either.
    ({ h } = await twoOpen());
    h.model.reply = () => ({ ok: false, reason: "timeout", ms: 5000 });
    r = await h.send(TEAM, text, OWNED);
    assert.equal(r.kind === "new" && r.method, "model_fallback");
    assert.deepEqual(h.chat.texts(), []);
    // The model says it depends and fits both: it asks.
    ({ h } = await twoOpen());
    h.model.answer({ decision: "ask", ids: ["E1", "E2"], label: "?", confidence: 0.5, context: "depends" });
    assert.equal((await h.send(TEAM, text, OWNED)).kind, "ask");
  });

  it("the check: markers, short follow-ups and label words depend; plain new questions are self-contained", () => {
    const labels = [{ label: "checkout errors in region A" }, { label: "MR review", extra: ["1234"] }];
    for (const t of [
      "is it still failing?",
      "what about the other one",
      "and in region B?",
      "that MR looks off",
      "try again",
      "region B?",
      "any update",
      "can you fix that?",
      "what did you find in the logs",
      "how about checkout",
      "is 1234 merged yet",
      "它还在报错吗",
      "show me the other approach please",
      "you said something about caching yesterday",
      "do we need that one for the release",
    ])
      assert.equal(contextDependence(t, labels).kind, "depends", t);
    for (const t of [
      "how do u handle random chats",
      "how do I write a good commit message",
      "what's your favourite programming language",
      "can you explain how prewarming works in general",
    ])
      assert.equal(contextDependence(t, labels).kind, "self_contained", t);
    for (const t of ["please check the deploy logs for 5xx responses", "帮我写一个周报模板吧"])
      assert.equal(contextDependence(t, labels).kind, "uncertain", t);
    // No candidates: label words can't be a reference.
    assert.equal(contextDependence("how is checkout doing today").kind, "self_contained");
  });

  it("validates the model's `context`: self_contained is new, a bad value is refused", () => {
    const cands = [
      {
        alias: "E1",
        kind: "episode" as const,
        id: "e1",
        label: "a",
        summary: "",
        lastActiveAt: T0.toISOString(),
        anchors: [],
        recent: [],
      },
      {
        alias: "E2",
        kind: "episode" as const,
        id: "e2",
        label: "b",
        summary: "",
        lastActiveAt: T0.toISOString(),
        anchors: [],
        recent: [],
      },
    ];
    assert.deepEqual(
      validateChoice(
        { decision: "ask", ids: ["E1", "E2"], label: "x", confidence: 0.5, context: "self_contained" },
        cands,
      ),
      { kind: "new", label: "" },
    );
    assert.equal(
      validateChoice({ decision: "new", label: "x", confidence: 0.5, context: "maybe" }, cands),
      undefined,
    );
    const ask = validateChoice(
      { decision: "ask", ids: ["E1", "E2"], label: "x", confidence: 0.5, context: "depends" },
      cands,
    );
    assert.equal(ask?.kind === "ask" && ask.dependsOnContext, true);
  });
});

describe("session prompt: episodes are bookkeeping", () => {
  const base: ComposedTurn = {
    dedupId: "d1",
    chatId: DM,
    chatKind: "dm",
    sender: OWNER,
    senderIsOwner: true,
    text: "and region B?",
    receivedAt: T0.toISOString(),
  };

  it("the core rules forbid announcing topics and 'following up on…' framing", () => {
    assert.match(CORE_RULES, /never announce, name or label a topic/);
    assert.match(CORE_RULES, /following up on/);
    assert.doesNotMatch(CORE_RULES, /open your reply by naming/i);
  });

  it("no topic line in the turn unless the router chose among two or more open episodes", () => {
    const plain = renderTurn([base], { dial: "relaxed" });
    assert.doesNotMatch(plain, /thread|topic|naming|\bre /i);
    const single = renderTurn([{ ...base, topic: "checkout errors", chosenAmong: 1 }], { dial: "relaxed" });
    assert.doesNotMatch(single, /checkout errors/);
    assert.doesNotMatch(single, /naming it/);
    const many = renderTurn([{ ...base, topic: "checkout errors", chosenAmong: 3 }], { dial: "relaxed" });
    assert.match(many, /several threads are open/);
    assert.match(many, /name the service or alert it is about in your answer, once, never as a label/);
    assert.doesNotMatch(many, /open your reply by naming/);
  });

  it("the turn carries the reply-language line for the last person's message, not an alert card's", () => {
    const lines = (t: string) => t.split("\n");
    assert.ok(lines(renderTurn([base], { dial: "relaxed" })).includes(LANGUAGE_LINE));
    assert.equal(
      LANGUAGE_LINE,
      "[fushid] reply in the language of the message you answer; keep it even when alert cards, logs or docs are in another language.",
    );
    const zh = renderTurn([{ ...base, text: "这个是同一个过载吗" }], { dial: "relaxed" });
    assert.ok(lines(zh).includes(LANGUAGE_LINE));
    const alertOnly = renderTurn([{ ...base, alert: true, text: "[P1] 错误率过高" }], { dial: "serious" });
    assert.doesNotMatch(alertOnly, /reply in/);
    const mixed = renderTurn(
      [
        { ...base, text: "is this the same overload as last night?" },
        { ...base, alert: true, text: "[P1] 错误率过高" },
      ],
      { dial: "serious" },
    );
    assert.ok(lines(mixed).includes(LANGUAGE_LINE));
    // One rule for every script: no language is named in code.
    assert.doesNotMatch(mixed, /reply in (English|Chinese)/);
  });
});

describe("router: quote chains", () => {
  const row = (
    db: Db,
    id: string,
    o: {
      sender?: string;
      fushi?: boolean;
      parent?: string;
      root?: string;
      text?: string;
      chat?: string;
    } = {},
  ) =>
    recordChatMessage(db, {
      chatId: o.chat ?? TEAM,
      messageId: id,
      sender: o.fushi ? "fushi" : (o.sender ?? BOB),
      fromFushi: o.fushi === true,
      sentAt: new Date(T0.getTime() - 60_000),
      ...(o.parent ? { parentId: o.parent } : {}),
      ...(o.root ? { rootId: o.root } : {}),
      text: o.text ?? id,
    });

  it("walks up three quoted messages plus the reply chain's first, oldest first, labelled", async () => {
    const h = harness();
    row(h.db, "lark:om_a0", { sender: OWNER });
    row(h.db, "lark:om_a1", { parent: "lark:om_a0", root: "lark:om_a0" });
    row(h.db, "lark:om_a2", { fushi: true, parent: "lark:om_a1", root: "lark:om_a0" });
    row(h.db, "lark:om_a3", { sender: BOT, parent: "lark:om_a2", root: "lark:om_a0" });
    row(h.db, "lark:om_a4", { sender: ALICE, parent: "lark:om_a3", root: "lark:om_a0" });
    await h.send(TEAM, "why though", { parentId: "lark:om_a4", rootId: "lark:om_a0" });
    const t = h.sessions.turnOf("why though");
    assert.deepEqual(
      t?.quoteChain?.map((e) => [e.messageId, e.from, e.root === true]),
      [
        ["lark:om_a0", "owner", true],
        ["lark:om_a2", "fushi", false],
        ["lark:om_a3", "alert", false],
        ["lark:om_a4", "person", false],
      ],
    );
    // The model step still sees the quoted message.
    assert.equal(t?.quoted?.text, "lark:om_a4");
  });

  it("leaves the owner's commands and fushid's answers to them out of a quote chain (T18)", async () => {
    const reads: string[] = [];
    const h = harness({
      readMessage: async (chatId, messageId) => {
        reads.push(messageId);
        if (messageId === "lark:om_cmd2")
          return {
            kind: "other",
            message: event(chatId, "/fushi groups", T0, { messageId, senderId: OWNER }),
          };
        return undefined;
      },
    });
    // fushid's answer to a command (recorded as one) and the owner's command it answered.
    row(h.db, "lark:om_ans", { fushi: true, text: '1. "Payments oncall" · oncall · active' });
    recordCommandMessage(h.db, { chatId: TEAM, messageId: "lark:om_ans", role: "answer", at: T0 });
    await h.send(TEAM, "what about this", { parentId: "lark:om_ans" });
    assert.equal(h.sessions.turnOf("what about this")?.quoteChain?.length ?? 0, 0);
    assert.equal(h.sessions.turnOf("what about this")?.quoted, undefined);
    assert.ok(!JSON.stringify(h.sessions.turnOf("what about this")).includes("Payments oncall"));
    // A stored owner command and one read back from the platform end the walk the same way.
    row(h.db, "lark:om_cmd", { sender: OWNER, text: "/fushi stop all" });
    row(h.db, "lark:om_after", { sender: ALICE, parent: "lark:om_cmd", text: "ok" });
    await h.send(TEAM, "and now", { parentId: "lark:om_after" });
    assert.deepEqual(
      h.sessions.turnOf("and now")?.quoteChain?.map((e) => e.messageId),
      ["lark:om_after"],
    );
    await h.send(TEAM, "this?", { parentId: "lark:om_cmd2" });
    assert.equal(h.sessions.turnOf("this?")?.quoteChain?.length ?? 0, 0);
    assert.deepEqual(reads, ["lark:om_cmd2"]);
  });

  it("reads a quoted message the registry lacks through the adapter, same chat only, media as placeholders", async () => {
    const reads: string[] = [];
    const h = harness({
      readMessage: async (chatId, messageId) => {
        reads.push(messageId);
        if (messageId === "lark:om_img")
          return {
            kind: "other",
            message: {
              ...event(chatId, "", T0, { messageId, senderId: ALICE }),
              contentType: "image",
              attachments: [{ kind: "image", ref: "lark:om_img/k" }],
              parentId: "lark:om_elsewhere",
            },
          };
        // The platform says this one is in another chat: never used.
        if (messageId === "lark:om_elsewhere")
          return { kind: "other", message: event(OTHER, "secret plans", T0, { messageId }) };
        return undefined;
      },
    });
    await h.send(TEAM, "look", { parentId: "lark:om_img" });
    const t = h.sessions.turnOf("look");
    assert.deepEqual(
      t?.quoteChain?.map((e) => [e.messageId, e.text]),
      [["lark:om_img", "[image ref=lark:om_img/k]"]],
    );
    assert.deepEqual(reads, ["lark:om_img", "lark:om_elsewhere"]);
    assert.ok(!JSON.stringify(t).includes("secret plans"));
  });

  it("a stored quote with no text is read back, used, and its text stored; a failed read keeps the placeholder", async () => {
    const transcript = forwardTranscript([
      { from: "Alice", text: "deploy stuck", contentType: "text", attachments: [] },
    ]);
    const reads: string[] = [];
    let fail = false;
    const h = harness({
      readMessage: async (chatId, messageId) => {
        reads.push(messageId);
        if (fail) throw new Error("read message: HTTP 500");
        if (messageId === "lark:om_fwempty")
          return {
            kind: "other",
            message: {
              ...event(chatId, transcript, T0, { messageId, senderId: ALICE }),
              contentType: "forward",
            },
          };
        if (messageId === "lark:om_imgrow")
          return {
            kind: "other",
            message: {
              ...event(chatId, "", T0, { messageId, senderId: ALICE }),
              contentType: "image",
              attachments: [{ kind: "image", ref: "lark:om_imgrow/k" }],
            },
          };
        return undefined;
      },
    });
    // Recorded empty (a forward before its transcript was read, an image).
    row(h.db, "lark:om_fwempty", { text: "" });
    row(h.db, "lark:om_imgrow", { text: "" });
    row(h.db, "lark:om_gone", { text: "" });
    await h.send(TEAM, "what about this", { parentId: "lark:om_fwempty" });
    const t = h.sessions.turnOf("what about this");
    assert.deepEqual(
      t?.quoteChain?.map((e) => [e.messageId, e.text, e.forward === true]),
      [["lark:om_fwempty", transcript, true]],
    );
    assert.equal(chatMessage(h.db, TEAM, "lark:om_fwempty")?.text, transcript);
    await h.send(TEAM, "and this", { parentId: "lark:om_imgrow" });
    assert.equal(h.sessions.turnOf("and this")?.quoteChain?.[0]?.text, "[image ref=lark:om_imgrow/k]");
    assert.equal(chatMessage(h.db, TEAM, "lark:om_imgrow")?.text, "[image ref=lark:om_imgrow/k]");
    // Stored now: the next quote of it needs no read.
    reads.length = 0;
    await h.send(TEAM, "again", { parentId: "lark:om_fwempty" });
    assert.deepEqual(reads, []);
    // A read that fails, or finds nothing, keeps the stored row's placeholder and its text stays empty.
    fail = true;
    await h.send(TEAM, "this one?", { parentId: "lark:om_gone" });
    assert.equal(h.sessions.turnOf("this one?")?.quoteChain?.[0]?.text, "[attachment or other content]");
    assert.equal(chatMessage(h.db, TEAM, "lark:om_gone")?.text, "");
  });

  it("a message's images go with its turn, as attachments", async () => {
    const h = harness();
    await h.send(TEAM, "see this", {
      contentType: "post",
      attachments: [{ kind: "image", ref: "lark:om_p/img_1" }],
    });
    assert.deepEqual(h.sessions.turnOf("see this")?.attachments, [{ kind: "image", ref: "lark:om_p/img_1" }]);
  });

  it("a quoted forward (in the registry or read back) keeps more of its transcript than other quotes", async () => {
    const long = (who: string) =>
      forwardTranscript(
        Array.from({ length: 20 }, (_, i) => ({
          from: who,
          text: `line ${i} ${"x".repeat(60)}`,
          contentType: "text" as const,
          attachments: [],
        })),
      );
    const h = harness({
      readMessage: async (chatId, messageId) =>
        messageId === "lark:om_fread"
          ? {
              kind: "other",
              message: {
                ...event(chatId, long("Bob"), T0, { messageId, senderId: ALICE }),
                contentType: "forward",
              },
            }
          : undefined,
    });
    row(h.db, "lark:om_frow", { text: long("Alice") });
    await h.send(TEAM, "see this", { parentId: "lark:om_frow" });
    const fromRow = h.sessions.turnOf("see this")?.quoteChain?.[0];
    assert.equal(fromRow?.forward, true);
    assert.ok((fromRow?.text.length ?? 0) > QUOTE_ENTRY_CHARS, "more than an ordinary quote");
    assert.ok((fromRow?.text.length ?? 0) <= QUOTE_FORWARD_CHARS);
    await h.send(TEAM, "and this", { parentId: "lark:om_fread" });
    const read = h.sessions.turnOf("and this")?.quoteChain?.[0];
    assert.equal(read?.forward, true);
    assert.match(read?.text ?? "", /^\[forwarded history: 20 messages\]\n\[Bob · /);
    assert.ok((read?.text.length ?? 0) > QUOTE_ENTRY_CHARS);
    // The turn shows it within the chain's total; an ordinary message is still cut at QUOTE_ENTRY_CHARS.
    const shown = capQuotes([
      fromRow as QuoteEntry,
      { messageId: "m", from: "person", text: "y".repeat(900) },
    ]);
    assert.ok((shown[0]?.text.length ?? 0) > QUOTE_ENTRY_CHARS);
    assert.ok(shown.reduce((n, e) => n + e.text.length, 0) <= QUOTE_TOTAL_CHARS);
  });

  it("a read that fails or hangs ends the chain there; a message quoting nothing has no chain", async () => {
    const h = harness({
      readMessage: (_c, id) =>
        id === "lark:om_hang" ? new Promise(() => {}) : Promise.reject(new Error("rate limited")),
    });
    row(h.db, "lark:om_known", { parent: "lark:om_hang" });
    await h.send(TEAM, "first", { parentId: "lark:om_known" });
    assert.deepEqual(
      h.sessions.turnOf("first")?.quoteChain?.map((e) => e.messageId),
      ["lark:om_known"],
    );
    await h.send(TEAM, "second", { parentId: "lark:om_gone" });
    assert.deepEqual(h.sessions.turnOf("second")?.quoteChain, []);
    await h.send(TEAM, "third");
    assert.equal(h.sessions.turnOf("third")?.quoteChain, undefined);
  });

  it("another chat's registry rows are never part of a chain", async () => {
    const h = harness();
    row(h.db, "lark:om_x", { chat: OTHER, text: "other chat" });
    await h.send(TEAM, "hm", { parentId: "lark:om_x" });
    assert.deepEqual(h.sessions.turnOf("hm")?.quoteChain, []);
  });
});

describe("router model: the parked spare stays safe", () => {
  const cwd = () => join(mkdtempSync(join(tmpdir(), "fushi-router-")), "router");

  it("a spare parked too long is recycled, and one whose options changed is never claimed", async () => {
    const sdk = new FakeRouterSdk();
    const clock = new ManualClock();
    let dir = "/x/claude";
    const options = () =>
      routerOptions({
        secrets: new Map(),
        never: LARK_NEVER,
        claudeConfigDir: dir,
        baseEnv: { PATH: "/usr/bin" },
      });
    const m = new SdkRouteModel({
      options,
      cwd: cwd(),
      sdk,
      maxParkedMs: 60_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    m.warm();
    await until(() => m.parked());
    await clock.advance(60_000);
    await until(() => sdk.prewarms.length === 2 && m.parked());
    // The config folder changed (say, a new login): the parked spare is closed, the decision runs on a
    // plain query, and a spare with the new options is parked.
    dir = "/y/claude";
    const r = await m.decide({ prompt: "route this", timeoutMs: 1000 });
    assert.equal(r.ok && r.via, "query");
    assert.equal(sdk.claims.length, 0);
    await until(() => sdk.prewarms.length === 3);
    assert.equal(sdk.prewarms.at(-1)?.env?.CLAUDE_CONFIG_DIR, "/y/claude");
    await until(() => m.parked());
    const r2 = await m.decide({ prompt: "route this", timeoutMs: 1000 });
    assert.equal(r2.ok && r2.via, "spare");
    m.close();
  });

  it("a failed prewarm is retried on its own (backing off) and at once when the connection is back", async () => {
    const sdk = new FakeRouterSdk();
    const clock = new ManualClock();
    const logs: string[] = [];
    const options = () =>
      routerOptions({
        secrets: new Map(),
        never: LARK_NEVER,
        claudeConfigDir: "/x/claude",
        baseEnv: { PATH: "/usr/bin" },
      });
    const m = new SdkRouteModel({
      options,
      cwd: cwd(),
      sdk,
      rewarmBackoffMs: 60_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: (l) => logs.push(l),
    });
    sdk.failPrewarm = true;
    m.warm();
    await until(() => logs.length === 1);
    assert.match(logs[0] ?? "", /router: prewarm failed: Subprocess initialization/);
    // Within the backoff a warm() does nothing; the scheduled retry runs on its own, and the next waits twice as long.
    m.warm();
    assert.equal(sdk.prewarms.length, 1);
    assert.deepEqual(clock.pending, [60_000]);
    await clock.advance(60_000);
    await until(() => logs.length === 2);
    assert.equal(sdk.prewarms.length, 2);
    assert.deepEqual(clock.pending, [120_000]);
    // The adapter reconnected (after a wake or a drop): retried now, whatever the backoff said.
    sdk.failPrewarm = false;
    m.rewarm();
    await until(() => m.parked());
    assert.equal(sdk.prewarms.length, 3);
    // The retry timer was cancelled; only the parked spare's recycle timer is left.
    assert.deepEqual(clock.pending, [SPARE_MAX_PARKED_MS]);
    // A parked spare is left alone.
    m.rewarm();
    assert.equal(sdk.prewarms.length, 3);
    m.close();
    assert.deepEqual(clock.pending, []);
  });

  it("the default model timeout is 8 s", () => {
    assert.equal(PersonaConfig.parse({}).routing.modelTimeoutMs, 8_000);
  });
});

describe("the reply language: one script-neutral rule (eval: questions got replies in the alert cards' language)", () => {
  const base: ComposedTurn = {
    dedupId: "d1",
    chatId: DM,
    chatKind: "dm",
    sender: OWNER,
    senderIsOwner: true,
    text: "",
    receivedAt: T0.toISOString(),
  };

  it("any message with letters gets 'reply in the language of the message you answer', in every script", () => {
    const samples = {
      English: "find if there is any more capacity for this service in region a",
      Chinese: "这个是同一个过载吗",
      Japanese: "このアラートは本番環境ですか？",
      Korean: "이 알림은 실제 장애인가요?",
      French: "est-ce que cette alerte est réelle ?",
      mixed: "Search buffer-pool里还有资源吗",
    };
    for (const [language, text] of Object.entries(samples)) {
      assert.equal(needsLanguageLine(text), true, language);
      const turn = renderTurn([{ ...base, text }], { dial: "relaxed" });
      assert.ok(turn.split("\n").includes(LANGUAGE_LINE), language);
      assert.match(turn, /\[fushid\] reply in the language of the message you answer;/, language);
    }
    for (const none of ["👍", "42", "!!", "   "]) assert.equal(needsLanguageLine(none), false, none);
  });
});
