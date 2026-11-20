// T14 in sessions (walkthrough knowledge.md journeys b, c, e, f, g, i.6, j), against the fake Agent SDK: the
// knowledge tools offered by profile and chat, the marks they leave, a marked owner session's group post
// held for the owner's approval of its exact text (a paraphrase or a split post gets no way past it), the
// session card's line, inheritance, marks travelling with memory and people notes, the sandbox and guard
// denying the packs' folders, and alert cards' person fields kept out of every reply.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Capabilities, OutboundMessage } from "../src/core/adapter/contract.ts";
import { Approvals } from "../src/core/approvals/index.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { aclSchema, PersonaConfig } from "../src/core/config/schema.ts";
import { KnowledgeAccess, KnowledgeMarks } from "../src/core/knowledge/index.ts";
import { AlertPersons, loadPacks } from "../src/core/packs/index.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import { type Db, getSession, openRegistry } from "../src/core/registry/index.ts";
import { realPathOf } from "../src/core/sessions/fspaths.ts";
import {
  type ChatPort,
  type ComposedTurn,
  FUSHI_TOOLS,
  PersonaMemory,
  SessionManager,
  type SessionManagerOptions,
  sessionControl,
} from "../src/core/sessions/index.ts";
import { claudeRuntime } from "../src/runtimes/claude/index.ts";
import { ManualClock } from "./support/clock.ts";
import { assistant, type FakeQuery, FakeSdk, init, success, toolResult, until } from "./support/fake-sdk.ts";
import { LARK_ADAPTERS, LARK_SESSIONS } from "./support/modules.ts";
import { acmeFiles, BUNDLED, IDENTIFIERS, writePack } from "./support/packs.ts";

const AT = "2026-11-13T10:00:00.000Z";
const OWNER = "lark:owner";
const DM = "lark:oc_dm";
const TEAM = "lark:oc_team";
const SEC = "lark:oc_sec";
const ALICE = "lark:alice";

const CAPS: Capabilities = {
  threads: true,
  quoteReply: true,
  mentions: true,
  cards: true,
  cardButtons: true,
  editInPlace: { minIntervalMs: 0, maxEdits: 20 },
  reactions: true,
  stickers: true,
  askerOnly: false,
  membershipLookup: true,
  botMenu: false,
  topNotice: false,
  pins: true,
  historyRead: true,
  dmByPersonId: true,
  progressCards: false,
  attachmentRead: false,
};

class Chat implements ChatPort {
  readonly sent: Array<{ chatId: string; message: OutboundMessage }> = [];
  capabilities() {
    return CAPS;
  }
  async send(chatId: string, message: OutboundMessage) {
    this.sent.push({ chatId, message });
    return { ok: true as const, messageId: `lark:om_s${this.sent.length}` };
  }
  async edit() {
    return true;
  }
}

const ACL = aclSchema(LARK_ADAPTERS).parse({
  owner: { id: OWNER, tenantId: "lark:t1" },
  chats: [
    { id: SEC, kind: "oncall", mode: "active", answer: "everyone", handle: "sec-gateway-incident" },
    { id: TEAM, kind: "team", mode: "mention", answer: "everyone", handle: "checkout-team" },
  ],
});

interface H {
  db: Db;
  sdk: FakeSdk;
  chat: Chat;
  mgr: SessionManager;
  approvals: Approvals;
  access: KnowledgeAccess;
  persons: AlertPersons;
  paths: ReturnType<typeof resolvePaths>;
  home: string;
  knowledgeDir: string;
}

let seq = 0;
function harness(o: { empty?: boolean; services?: SessionManagerOptions["services"] } = {}): H {
  const home = join(mkdtempSync(join(tmpdir(), "fushi-ks-")), "home");
  const paths = resolvePaths(join(home, "fushi"));
  mkdirSync(paths.personaDir, { recursive: true });
  const packsHome = join(paths.home, "packs");
  writePack(packsHome, "acme", acmeFiles());
  const load = loadPacks({
    names: o.empty ? ["git", "knowledge"] : ["git", "knowledge", "acme"],
    bundledDir: BUNDLED,
    homeDir: packsHome,
    reservedTools: new Set(Object.values(FUSHI_TOOLS).flat()),
    handles: new Set(["sec-gateway-incident", "checkout-team"]),
    secrets: [],
    identifiers: IDENTIFIERS,
    now: () => new Date(AT),
  });
  const db = openRegistry(paths.registryFile);
  const hub = new EventHub(db, { now: () => new Date(AT) });
  const audit = new AuditLog(db);
  const clock = new ManualClock();
  const timers = { setTimer: clock.setTimer, clearTimer: clock.clearTimer };
  const approvals = new Approvals({ db, hub, audit, newId: () => `a${++seq}`, ...timers });
  const sdk = new FakeSdk();
  const chat = new Chat();
  let mgr: SessionManager;
  const memory = new PersonaMemory({
    adapters: LARK_ADAPTERS,
    db,
    dir: paths.memoryDir,
    approvals,
    secrets: () => new Map(),
    knownNames: () => [],
    repos: () => [],
    audit,
    onApprovalOutcome: (sid, note) => mgr.addNote(sid, note),
  });
  const access = new KnowledgeAccess({
    library: () => load.library,
    marks: new KnowledgeMarks(db),
    audit,
    acl: () => ACL,
  });
  const persons = new AlertPersons(() => Date.parse(AT));
  mgr = new SessionManager({
    ...LARK_SESSIONS,
    db,
    hub,
    audit,
    approvals,
    memory,
    paths,
    persona: PersonaConfig.parse({}),
    repos: () => [],
    secrets: () => new Map(),
    manifest: () => load.tools,
    chat,
    runtime: claudeRuntime({ sdk }),
    home,
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    killGroup: () => true,
    newId: () => `s${++seq}`,
    groups: () => [
      { chatId: SEC, name: "Sec Gateway Incident", kind: "oncall" },
      { chatId: TEAM, name: "Checkout team", kind: "team" },
    ],
    knowledge: access,
    ...(o.services ? { services: o.services } : {}),
    packDirs: () => ({ bundled: BUNDLED, knowledge: load.knowledgeDirs }),
    policyIdentifiers: () => load.policy.personPatterns(),
    alertPersons: () => persons.values(),
    ...timers,
  });
  return {
    db,
    sdk,
    chat,
    mgr,
    approvals,
    access,
    persons,
    paths,
    home,
    knowledgeDir: load.knowledgeDirs[0] ?? "",
  };
}

let k = 0;
const turn = (chatId: string, text: string, owner = chatId === DM): ComposedTurn => ({
  dedupId: `d${++k}`,
  chatId,
  chatKind: chatId === DM ? "dm" : "group",
  ...(chatId === DM ? {} : { groupKind: "team" as const }),
  messageId: `lark:om_${k}`,
  sender: owner ? OWNER : ALICE,
  senderIsOwner: owner,
  text,
  receivedAt: AT,
});

async function started(h: H, episodeId: string, t: ComposedTurn): Promise<{ q: FakeQuery; sid: string }> {
  const before = h.sdk.queries.length;
  h.mgr.deliver(episodeId, t);
  await until(() => h.sdk.queries.length > before && h.sdk.last.prompts.length > 0);
  const q = h.sdk.last;
  q.emit(init(`sdk-${episodeId}`));
  const sid = h.mgr.sessionOf(episodeId)?.sessionId as string;
  await until(() => getSession(h.db, sid)?.sdkSessionId === `sdk-${episodeId}`);
  return { q, sid };
}

const pending = (h: H) => h.approvals.list({ status: "pending" }, undefined, 10).map((x) => x.item);
const POST = "mcp__fushi__post_to_group";

describe("knowledge tools in sessions (journeys b, c, e)", () => {
  it("offered to owner sessions and to group sessions that may see a doc; not without docs", async () => {
    const h = harness();
    const { q } = await started(h, "e1", turn(DM, "how does the refund job retry?"));
    assert.ok(q.toolNames().includes("knowledge_search") && q.toolNames().includes("knowledge_read"));
    const g = await started(h, "e2", turn(TEAM, "@FUSHI runbook for checkout 5xx?"));
    assert.ok(g.q.toolNames().includes("knowledge_search"));
    assert.ok((g.q.options.allowedTools ?? []).includes("mcp__fushi__knowledge_read"));
    q.emit(success());
    g.q.emit(success());
    const empty = harness({ empty: true });
    const e = await started(empty, "e3", turn(DM, "hi"));
    assert.ok(!e.q.toolNames().includes("knowledge_search"), "no docs, no tools");
    e.q.emit(success());
  });

  it("b the owner's search and read; c the group's read of a group-safe doc; e restricted per chat", async () => {
    const h = harness();
    const { q } = await started(h, "e1", turn(DM, "how does the refund job retry?"));
    const s = await q.tool("knowledge_search", { query: "refund retry" });
    assert.match(s.text, /acme\/runbooks\/refund-retries · "Refund job retries" · updated 2026-09-14/);
    q.emit(success());
    const team = await started(h, "e2", turn(TEAM, "@FUSHI anything on a gateway auth bypass?"));
    assert.equal(
      (await team.q.tool("knowledge_read", { doc: "acme/security/gateway-auth-bypass" })).text,
      "No doc acme/security/gateway-auth-bypass.",
    );
    const ok = await team.q.tool("knowledge_read", { doc: "acme/runbooks/checkout-5xx" });
    assert.equal(ok.isError, false);
    assert.match(ok.text, /https:\/\/docs\.example\/runbooks\/checkout-5xx/);
    team.q.emit(success());
    const sec = await started(h, "e3", turn(SEC, "@FUSHI mitigation for the gateway auth bypass?"));
    const r = await sec.q.tool("knowledge_read", { doc: "acme/security/gateway-auth-bypass" });
    assert.equal(r.isError, false);
    assert.match(r.text, /Block the legacy token path at the edge\./);
    sec.q.emit(success());
  });
});

describe("service hints in sessions (§2.8)", () => {
  /** A service index port: one known service, the hint once per session. */
  const port = () => {
    const told = new Set<string>();
    const calls: Array<{ profile: string; text: string }> = [];
    const services: NonNullable<SessionManagerOptions["services"]> = {
      offered: () => true,
      refresh: async () => {},
      hints: (sid, profile, _chat, text) => {
        calls.push({ profile, text });
        if (!/(?<![\w.])acme\.svc\.orders(?![\w])/.test(text) || told.has(sid)) return [];
        told.add(sid);
        return ["`acme.svc.orders` is in `shop:services/orders`."];
      },
      lookup: (_p, _c, a) => ({ text: `looked up ${(a as { name: string }).name}`, isError: false }),
    };
    return { services, calls };
  };
  const promptText = (q: FakeQuery, i = 0) => {
    const c = q.prompts[i]?.message.content;
    return typeof c === "string" ? c : JSON.stringify(c);
  };

  it("the owner's message gets the hint in the turn's header; a tool call naming it later gets none", async () => {
    const { services } = port();
    const h = harness({ services });
    const { q } = await started(h, "e1", turn(DM, "errors in acme.svc.orders since 10:00?"));
    assert.match(promptText(q), /\[fushid\] `acme\.svc\.orders` is in `shop:services\/orders`\./);
    assert.ok(q.toolNames().includes("service_lookup"));
    assert.equal((await q.tool("service_lookup", { name: "acme.svc" })).text, "looked up acme.svc");
    const out = (await q.hook(
      "PostToolUse",
      {
        tool_name: "mcp__fushi__acme_stats",
        tool_input: { service: "acme.svc.orders" },
        tool_use_id: "t1",
        tool_response: "ok",
      },
      "t1",
    )) as { hookSpecificOutput?: { additionalContext?: string } };
    assert.ok(
      !(out.hookSpecificOutput?.additionalContext ?? "").includes("acme.svc.orders"),
      "once per session",
    );
    q.emit(success());
  });

  it("a group message and a tool call's arguments: the hint comes with the tool's result", async () => {
    const { services, calls } = port();
    const h = harness({ services });
    const g = await started(h, "e2", turn(TEAM, "@FUSHI checkout looks slow"));
    assert.ok(!promptText(g.q).includes("is in `shop:"));
    const out = (await g.q.hook(
      "PostToolUse",
      {
        tool_name: "mcp__fushi__acme_stats",
        tool_input: { service: "acme.svc.orders" },
        tool_use_id: "t2",
        tool_response: "ok",
      },
      "t2",
    )) as { hookSpecificOutput?: { additionalContext?: string } };
    assert.match(out.hookSpecificOutput?.additionalContext ?? "", /\[fushid\] `acme\.svc\.orders` is in/);
    assert.ok(calls.some((c) => c.profile === "group"));
    // The lookup and FUSHI's own replies never hint.
    const before = calls.length;
    await g.q.hook(
      "PostToolUse",
      {
        tool_name: "mcp__fushi__reply",
        tool_input: { text: "acme.svc.orders" },
        tool_use_id: "t3",
        tool_response: "ok",
      },
      "t3",
    );
    assert.equal(calls.length, before);
    g.q.emit(success());
  });

  it("not offered without an index", async () => {
    const h = harness({ services: { ...port().services, offered: () => false } });
    const { q } = await started(h, "e3", turn(DM, "hi"));
    assert.ok(!q.toolNames().includes("service_lookup"));
    q.emit(success());
  });
});

describe("a marked session's group post (journey f)", () => {
  it("f.4–6 after an owner-only read, a paraphrase is held for the owner's tap; deny blocks it; each post asks", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", turn(DM, "what caused last month's refund outage?"));
    await q.tool("knowledge_read", { doc: "acme/incidents/2026-10-refunds" });
    const text =
      "Last month's refund outage came from a retry storm against the ledger; a backoff cap is shipping.";
    const held = q.pre(POST, { group: "Checkout team", text }, "p1");
    await until(() => pending(h).length === 1);
    const [a] = pending(h);
    assert.equal(a?.kind, "risky_action");
    assert.equal(a?.sessionId, sid);
    assert.match(
      a?.reason ?? "",
      /read owner-only knowledge: acme\/incidents\/2026-10-refunds; a post to a group needs your tap, whatever its wording/,
    );
    assert.equal(a?.action.detail.includes(text), true, "the card shows the exact text");
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "chat", OWNER);
    const out = await held;
    assert.equal(out.permissionDecision, "deny");
    assert.equal(out.permissionDecisionReason, "The owner denied this.");
    // A call the guard didn't release (here: called straight) is refused by the post path too.
    const direct = await q.tool("post_to_group", {
      group: "Checkout team",
      text: "A retry storm hit the ledger.",
    });
    assert.match(direct.text, /needs the owner's approval \(read owner-only knowledge/);
    assert.equal(h.chat.sent.length, 0);
    // Reworded and split: each post its own card.
    const p2 = q.pre(POST, { group: TEAM, text: "Ledger retries overloaded it." }, "p2");
    const p3 = q.pre(POST, { group: TEAM, text: "A cap is shipping." }, "p3");
    await until(() => pending(h).length === 2);
    for (const x of pending(h)) h.approvals.decide(x.approvalId, x.actionHash, "deny", "chat", OWNER);
    assert.equal((await p2).permissionDecision, "deny");
    assert.equal((await p3).permissionDecision, "deny");
    q.emit(success());
  });

  it("f.5′ approved: exactly that call goes out (once), through the DM→group checks", async () => {
    const h = harness();
    const { q } = await started(h, "e1", turn(DM, "post a short summary to Checkout team"));
    await q.tool("knowledge_read", { doc: "acme/incidents/2026-10-refunds" });
    const input = { group: "Checkout team", text: "A retry storm hit the ledger; a cap is shipping." };
    const held = q.pre(POST, input, "p1");
    await until(() => pending(h).length === 1);
    const [a] = pending(h);
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", OWNER);
    assert.equal((await held).permissionDecision, "allow");
    const r = await q.tool("post_to_group", input);
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(h.chat.sent[0], { chatId: TEAM, message: { form: "text", text: input.text } });
    const again = await q.tool("post_to_group", input);
    assert.match(again.text, /needs the owner's approval/, "one approval, one post");
    q.emit(success());
  });

  it("f.5″ a card post: the hold's card shows every field, and the approval covers all of them", async () => {
    const h = harness();
    const { q } = await started(h, "e1", turn(DM, "post a status card to Checkout team"));
    await q.tool("knowledge_read", { doc: "acme/incidents/2026-10-refunds" });
    const input = {
      group: "Checkout team",
      title: "Ledger retries",
      summary: "A retry storm hit the ledger.",
      sections: [
        { title: "Cause", body: "Retries with no cap." },
        { title: "Fix", body: "A cap is shipping." },
      ],
    };
    const held = q.pre(POST, input, "p1");
    await until(() => pending(h).length === 1);
    const [a] = pending(h);
    assert.equal(a?.action.summary, "Post a card to Checkout team");
    for (const part of [
      "Ledger retries",
      input.summary,
      "Cause",
      "Retries with no cap.",
      "Fix",
      "A cap is shipping.",
    ])
      assert.ok(a?.action.detail.includes(part), `${part} in ${a?.action.detail}`);
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", OWNER);
    assert.equal((await held).permissionDecision, "allow");
    // Approved for these fields only: one section changed is another post.
    const changed = await q.tool("post_to_group", {
      ...input,
      sections: [input.sections[0], { title: "Fix", body: "A cap shipped; also see the ledger IDs." }],
    });
    assert.match(changed.text, /needs the owner's approval/);
    const r = await q.tool("post_to_group", input);
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(h.chat.sent[0], {
      chatId: TEAM,
      message: { form: "details", title: input.title, summary: input.summary, sections: input.sections },
    });
    q.emit(success());
  });

  it("f.4′/4″ after a restricted read: its audience's chat as today, any other group held", async () => {
    const h = harness();
    const { q } = await started(h, "e1", turn(DM, "summarise the gateway bypass for the security group"));
    await q.tool("knowledge_read", { doc: "acme/security/gateway-auth-bypass" });
    const inside = await q.pre(POST, { group: SEC, text: "Block the legacy token path." }, "p1");
    assert.equal(inside.permissionDecision, "allow");
    assert.equal(pending(h).length, 0);
    const r = await q.tool("post_to_group", { group: SEC, text: "Block the legacy token path." });
    assert.equal(r.isError, false, r.text);
    const outside = q.pre(POST, { group: TEAM, text: "Block the legacy token path." }, "p2");
    await until(() => pending(h).length === 1);
    assert.match(pending(h)[0]?.reason ?? "", /read restricted knowledge for sec-gateway-incident/);
    const [a] = pending(h);
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "chat", OWNER);
    assert.equal((await outside).permissionDecision, "deny");
    q.emit(success());
  });

  it("an unmarked session posts as today, with no card", async () => {
    const h = harness();
    const { q } = await started(h, "e1", turn(DM, "tell the team the deploy is at 3"));
    await q.tool("knowledge_read", { doc: "acme/runbooks/refund-retries" });
    assert.equal(
      (await q.pre(POST, { group: TEAM, text: "Deploy at 3." }, "p1")).permissionDecision,
      "allow",
    );
    q.emit(success());
  });

  it("f.7–8 the card says so; a new session of the episode inherits the marks", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", turn(DM, "what caused the outage?"));
    await q.tool("knowledge_read", { doc: "acme/incidents/2026-10-refunds" });
    const card = (await q.hook("SessionStart", { source: "compact" })) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    assert.match(
      card.hookSpecificOutput?.additionalContext ?? "",
      /Read owner-only knowledge \(acme\/incidents\/2026-10-refunds\): posts to groups need the owner's tap\./,
    );
    q.emit(success());
    h.db.prepare("UPDATE sessions SET status = 'closed' WHERE session_id = ?").run(sid);
    const next = h.mgr.start({ episodeId: "e1", chatId: DM, profile: "owner", first: [] });
    assert.notEqual(next, sid);
    assert.equal(h.access.marks.of(next)[0]?.via, "inherited");
    assert.ok(h.access.postApproval(next, TEAM));
  });
});

describe("marks travel (Q7) and the floor (Q6)", () => {
  it("a fact a marked session remembers carries its marks; whoever recalls it is marked", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", turn(DM, "remember the outage cause"));
    await q.tool("knowledge_read", { doc: "acme/incidents/2026-10-refunds" });
    const r = await q.tool("remember", {
      type: "other",
      title: "refund-outage",
      text: "A ledger retry storm.",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(h.access.marks.carried("fact:persona/refund-outage").length, 1);
    q.emit(success());
    h.db.prepare("UPDATE sessions SET status = 'closed' WHERE session_id = ?").run(sid);
    const other = await started(h, "e2", turn(DM, "what do you remember about refunds?"));
    await other.q.tool("recall", { query: "refund" });
    assert.equal(h.access.marks.of(other.sid)[0]?.via, "carried:fact:persona/refund-outage");
    other.q.emit(success());
  });

  it("every session's sandbox denies the packs' knowledge folders; the guard refuses Read and Grep there", async () => {
    const h = harness();
    const { q } = await started(h, "e1", turn(DM, "read the doc file"));
    const fs = q.options.sandbox?.filesystem as { denyRead: string[]; denyWrite: string[] };
    assert.ok(fs.denyRead.includes(realPathOf(h.knowledgeDir)));
    assert.ok(fs.denyWrite.includes(realPathOf(BUNDLED)), "the install's packs are on the floor");
    const file = join(h.knowledgeDir, "incidents", "2026-10-refunds.md");
    assert.equal((await q.pre("Read", { file_path: file }, "r1")).permissionDecision, "deny");
    assert.equal(
      (await q.pre("Grep", { pattern: "x", path: h.knowledgeDir }, "r2")).permissionDecision,
      "deny",
    );
    const write = await q.pre("Write", { file_path: join(h.knowledgeDir, "new.md"), content: "x" }, "w1");
    assert.equal(write.permissionDecision, "deny");
    q.emit(success());
    const g = await started(h, "e2", turn(TEAM, "@FUSHI hi"));
    const gfs = g.q.options.sandbox?.filesystem as { denyRead: string[] };
    assert.ok(gfs.denyRead.includes(realPathOf(h.knowledgeDir)));
    g.q.emit(success());
  });
});

describe("alert cards' person fields are never repeated (Q8, journey i.6)", () => {
  it("blocked in a group reply, in the owner's DM and in a post", async () => {
    const h = harness();
    h.persons.add(["Alice Wong"]);
    const g = await started(h, "e1", turn(TEAM, "@FUSHI who's on call for the alert?"));
    const r = await g.q.tool("reply", { text: "Alice Wong is on call." });
    assert.match(r.text, /blocked \(alert_person\): line 1 names a person from an alert card.s person field/);
    const ok = await g.q.tool("reply", { text: "The oncall has it." });
    assert.equal(ok.isError, false);
    g.q.emit(success());
    const d = await started(h, "e2", turn(DM, "who is the assignee?"));
    assert.match((await d.q.tool("reply", { text: "It's alice wong." })).text, /blocked \(alert_person\)/);
    assert.match(
      (await d.q.tool("post_to_group", { group: TEAM, text: "Ask Alice Wong." })).text,
      /blocked \(alert_person\)/,
    );
    assert.equal(
      (await d.q.tool("reply", { text: "Alice Wongson is someone else." })).isError,
      false,
      "whole words only",
    );
    d.q.emit(success());
  });
});

describe("T15: what sessions.list and sessions.show add (fushi sessions)", () => {
  it("turns, the goal line, the last reply, what it waits on; warm while its process is open", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", turn(DM, "what caused the outage?"));
    await q.tool("session_note", { task: "find the outage's cause" });
    const sent = await q.tool("reply", { text: "Looking at the postmortem now." });
    q.emit(
      assistant([
        {
          type: "tool_use",
          id: "t1",
          name: "mcp__fushi__reply",
          input: { text: "Looking at the postmortem now." },
        },
      ]),
    );
    q.emit(toolResult("t1", sent.text));
    await until(
      () =>
        (
          h.db
            .prepare("SELECT count(*) AS n FROM transcript WHERE session_id = ? AND role = 'tool'")
            .get(sid) as { n: number }
        ).n > 0,
    );
    await q.tool("knowledge_read", { doc: "acme/incidents/2026-10-refunds" });
    const held = q.pre(POST, { group: TEAM, text: "A retry storm." }, "p1");
    await until(() => pending(h).length === 1);
    const ctl = sessionControl(h.mgr);
    const d = await ctl.show(sid, 50);
    assert.ok((d.turns ?? 0) >= 1);
    assert.equal(d.goal, "find the outage's cause");
    assert.equal(d.lastReply?.text, "Looking at the postmortem now.");
    assert.equal(d.waitingOn?.kind, "approval");
    assert.equal(d.waitingOn?.approvalId, pending(h)[0]?.approvalId);
    const [a] = pending(h);
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "chat", OWNER);
    await held;
    q.emit(success());
    await until(() => getSession(h.db, sid)?.turn === "finished");
    const listed = (await ctl.list({}, undefined, 10)).map((x) => x.item);
    assert.equal(listed.find((x) => x.sessionId === sid)?.warm, true);
  });
});
