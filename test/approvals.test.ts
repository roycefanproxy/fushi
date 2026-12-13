// T10: approval cards in the owner's DM and their journeys (docs/m0/walkthroughs/approvals.md), with the
// real registry, approvals store, guard and intake, and a fake owner DM, adapter link and OS notifier.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import type { CardActionEvent, CardToken, OutboundMessage } from "../src/core/adapter/contract.ts";
import { Intake, type OwnerCommands } from "../src/core/adapter/intake.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import {
  APPROVAL_TTL_MS,
  ApprovalDesk,
  Approvals,
  approvalOutcome,
  changeBrief,
  memoryWriteAction,
  NOTIFICATION_TEXT,
  OsNotifier,
  outcomeLine,
  parseBrief,
  redactor,
} from "../src/core/approvals/index.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema, PersonaConfig, type ResolvedRepo } from "../src/core/config/schema.ts";
import type { ToolResult } from "../src/core/manifests/run.ts";
import { parseToolsYaml } from "../src/core/manifests/schema.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import { type Db, openRegistry } from "../src/core/registry/index.ts";
import type { RiskContext } from "../src/core/risk/classify.ts";
import { FLOOR_REASON, Guard, PUBLISH_REASON, type PublishHold } from "../src/core/sessions/guard.ts";
import { claudeToolHooks, sessionEnv } from "../src/runtimes/claude/index.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { LARK_NEVER } from "./support/modules.ts";

const T0 = Date.parse("2026-11-13T09:00:00.000Z");
const HOME_T = "home";
const OWNER = f("owner");
const DM = f("dm");
const GROUP = f("team");
const ALICE = f("alice");
const SECRET = "s3cr3t-app-value";

const acl = aclSchema(["fake"]).parse({
  owner: { id: OWNER, tenantId: f(HOME_T) },
  chats: [{ id: GROUP, answer: "everyone", mode: "mention" }],
});

const REPOS: ResolvedRepo[] = [
  {
    id: "mono",
    name: "mono",
    groupRead: true,
    gitDir: "/Users/owner/src/mono/.git",
    defaultBranch: "main",
    worktreeDir: "/Users/owner/src/mono/.worktrees",
    branchPrefix: "fushi/",
    allow: "code",
    readOwnerMemory: false,
    worktreeName: "{prefix}-{subject}",
    writable: [],
    hosts: [],
    memoryDir: "/Users/owner/fushi/personas/fushi/repos/mono/memory",
  },
  {
    id: "docs",
    name: "docs",
    groupRead: true,
    gitDir: "/Users/owner/src/docs/.git",
    defaultBranch: "main",
    worktreeDir: "/Users/owner/src/docs/.worktrees",
    branchPrefix: "fushi/",
    allow: "read",
    readOwnerMemory: false,
    worktreeName: "{prefix}-{subject}",
    writable: [],
    hosts: [],
    memoryDir: "/Users/owner/fushi/personas/fushi/repos/docs/memory",
  },
];

const OWNER_TOOLS = parseToolsYaml(`tools:
  - name: user_logs
    description: A user's request logs.
    args:
      user: { type: string, maxLen: 40 }
    command: [echo, "{user}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: user-level
    profiles: [owner]
  - name: acme_stats
    description: Query a metric.
    args:
      metric: { type: string, maxLen: 100 }
    command: [echo, "{metric}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner, group]
`).tools;

interface Card {
  message: Extract<OutboundMessage, { form: "approval" }>;
  messageId: string;
  /** Where it went in a thread (owner decision 2026-12-13): the message it replies to. */
  thread?: string;
}

function setup(o: { runTool?: (signal: AbortSignal) => Promise<ToolResult> } = {}) {
  const db: Db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-appr-")), "registry", "fushi.sqlite"));
  const clock = new ManualClock();
  clock.now = T0;
  const now = () => new Date(clock.now);
  const hub = new EventHub(db, { now });
  const audit = new AuditLog(db, { now, secretValues: () => [SECRET] });
  let n = 0;
  const redact = redactor(() => [SECRET]);
  const approvals = new Approvals({
    db,
    hub,
    audit,
    now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    newId: () => `a${++n}`,
    redact,
  });
  for (const [sid, chat, profile] of [
    ["s1", DM, "owner"],
    ["s2", GROUP, "group"],
  ] as const) {
    db.prepare(
      "INSERT INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES (?, ?, ?, ?)",
    ).run(`e-${sid}`, chat, now().toISOString(), now().toISOString());
    db.prepare(
      `INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at, label)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      sid,
      chat,
      `e-${sid}`,
      profile,
      now().toISOString(),
      now().toISOString(),
      sid === "s1" ? "old build" : "",
    );
  }
  const cards: Card[] = [];
  const edits: Card[] = [];
  const texts: string[] = [];
  const details: Array<Extract<OutboundMessage, { form: "details" }>> = [];
  const notes: Array<[string, string]> = [];
  const lines: Array<[string, string | undefined, string]> = [];
  const coding: Array<{ briefId: string; approvalId: string }> = [];
  const link = { up: true };
  let notified = 0;
  let mid = 0;
  const desk = new ApprovalDesk({
    db,
    approvals,
    audit,
    owner: {
      chatId: () => DM,
      sendCard: async (build, _options, replyTo, inThread) => {
        if (!link.up) return { ok: false, reason: "adapter-not-running" };
        const message = build(DM) as Card["message"];
        const messageId = f(`card${++mid}`);
        cards.push({ message, messageId, ...(replyTo && inThread ? { thread: replyTo } : {}) });
        return { ok: true, sent: { chatId: DM, messageId } };
      },
      send: async (m) => {
        if (m.form === "text") texts.push(m.text);
        if (m.form === "details") details.push(m);
        return { ok: true, sent: { chatId: DM, messageId: f(`m${++mid}`) } };
      },
    },
    out: {
      edit: async (_chat, messageId, message) => {
        if (!link.up) return { ok: false, reason: "adapter-not-running" };
        edits.push({ message: message as Card["message"], messageId });
        return { ok: true, sent: { chatId: DM, messageId } };
      },
    },
    ownerId: () => OWNER,
    connected: () => link.up,
    notify: () => {
      notified++;
    },
    addNote: (sid, note) => notes.push([sid, note]),
    groupLine: async (chat, replyTo, text) => {
      lines.push([chat, replyTo, text]);
    },
    chatLabel: (chatId) => (chatId === DM ? "the owner's DM" : `a team group (${chatId})`),
    repos: () => REPOS,
    ownerTool: (name) => OWNER_TOOLS.find((t) => t.name === name),
    runTool: async (spec, _input, ctx) =>
      o.runTool
        ? o.runTool(ctx.signal)
        : {
            tool: spec.name,
            dataClass: spec.dataClass,
            outcome: "ok",
            text: "user 7301234567890123: 3 failed payments",
            truncated: false,
            exitCode: 0,
            timedOut: false,
          },
    coding: {
      start: async (b) => {
        coding.push({ briefId: b.briefId, approvalId: b.approvalId });
        return "(T12 stub) coding session started.";
      },
    },
    redact,
    now,
    newId: () => `b${++n}`,
  });
  // The real intake: owner-only clicks, tokens redeemed against the registry, then the desk decides.
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {}, now });
  adapter.addDm("dm", "owner", HOME_T);
  adapter.addGroup("team", { members: { owner: HOME_T, alice: HOME_T } });
  const noop = () => {};
  const commands: OwnerCommands = {
    command: noop,
    stopAll: noop,
    startAll: noop,
    cardClick: noop,
    groupAdded: noop,
    outsideMemberJoined: noop,
    arrivedWhileAway: noop,
    nonOwnerClicks: noop,
  };
  const routed: unknown[] = [];
  const intake = new Intake({
    db,
    audit,
    acl: () => acl,
    adapter: () => adapter,
    router: { route: (m) => routed.push(m) },
    commands,
    approvals: { decide: (i) => desk.click(i) },
    ownerReplies: { take: (m) => desk.ownerReply(m) },
    now,
  });
  let k = 0;
  const click = (
    card: Card,
    o: Partial<CardActionEvent> & { choice?: string; token?: Partial<CardToken> } = {},
  ) =>
    intake.handle({
      type: "card_action",
      dedupId: f(`click-${++k}`),
      receivedAt: now().toISOString(),
      chatId: DM,
      messageId: card.messageId,
      actorId: OWNER,
      tenantId: f(HOME_T),
      ...o,
      value: { ...card.message.token, ...o.token, choice: o.choice ?? "approve" },
    });
  const audits = (kind: string) =>
    db.prepare("SELECT decision, reason FROM audit WHERE kind = ? ORDER BY audit_id").all(kind) as Array<{
      decision: string;
      reason: string | null;
    }>;
  const flush = async () => {
    await settle();
    await desk.idle();
    await settle();
  };
  return {
    db,
    hub,
    clock,
    approvals,
    desk,
    intake,
    adapter,
    routed,
    cards,
    edits,
    texts,
    details,
    notes,
    lines,
    coding,
    link,
    click,
    audits,
    flush,
    notified: () => notified,
  };
}

const RISK: RiskContext = {
  home: "/Users/owner",
  cwd: "/Users/owner/fushi/personas/fushi",
  scratch: "/Users/owner/fushi/personas/fushi/sessions/s1/tmp",
  fushiHome: "/Users/owner/fushi",
  branchPrefix: "fushi/",
  internalHosts: ["corp.example"],
};

function guardFor(
  s: ReturnType<typeof setup>,
  bashTimeoutMs = 60_000,
  extra: Partial<ConstructorParameters<typeof Guard>[0]> = {},
) {
  const turn: string[] = [];
  const guard = claudeToolHooks(
    new Guard({
      session: { sessionId: "s1", chatId: DM, profile: "owner", outside: () => false },
      allowed: new Set(["Bash", "Edit", "Read", "mcp__fushi__post_to_group", "mcp__fushi__push_branch"]),
      risk: () => RISK,
      approvals: s.approvals,
      audit: new AuditLog(s.db),
      bashTimeoutMs,
      waiting: () => turn.push("waiting_approval"),
      resumed: () => turn.push("thinking"),
      ...extra,
    }),
  );
  const pre = async (
    tool: string,
    input: Record<string, unknown>,
    id: string,
    signal = new AbortController().signal,
  ) => {
    const out = (await guard.preToolUse(
      {
        hook_event_name: "PreToolUse",
        tool_name: tool,
        tool_input: input,
        tool_use_id: id,
        session_id: "x",
        transcript_path: "x",
        cwd: "/",
      },
      id,
      { signal },
    )) as {
      hookSpecificOutput: {
        permissionDecision: string;
        permissionDecisionReason: string;
        updatedInput?: Record<string, unknown>;
      };
    };
    return out.hookSpecificOutput;
  };
  return { guard, pre, turn };
}

const BRIEF = {
  goal: "fix",
  repo: "mono",
  base: "a1b2c3d4",
  evidence: ["https://wiki.corp.example/topics/t9#f1"],
  suspectedLocation: "pay/retry.go:41@a1b2c3d4",
  scope: "Stop retrying a 503 twice: back off once.",
  acceptanceTests: "go test ./pay/... passes; a new test covers two 503s.",
  extra: "dropped: not a brief field",
};

describe("approvals: the publish card (safeguards §3)", () => {
  const post = (tool: string, input: Record<string, unknown>): PublishHold | undefined =>
    tool !== "mcp__fushi__post_to_group"
      ? undefined
      : input.text === "blocked"
        ? { refused: "not posted: blocked (code_block)" }
        : {
            input: { group: GROUP, text: String(input.text).replace("?q=1", "") },
            shown: {
              title: 'Post this in "Team"?',
              summary: 'Post to "Team"',
              detail: String(input.text).replace("?q=1", ""),
              run: "Post",
            },
            reasons: [],
          };

  it("every call gets a card naming what goes where, its own button word; Post releases the pinned input", async () => {
    const s = setup();
    const g = guardFor(s, 60_000, { publish: post });
    const held = g.pre(
      "mcp__fushi__post_to_group",
      { group: "Team", text: "Deploy at 3 https://x.example.test/a?q=1" },
      "p1",
    );
    await s.flush();
    const [card] = s.cards;
    assert.ok(card);
    assert.equal(card.message.title, 'Post this in "Team"?');
    assert.equal(card.message.action, "Deploy at 3 https://x.example.test/a");
    assert.deepEqual(
      card.message.buttons.map((b) => [b.label, b.choice]),
      [
        ["Post", "approve"],
        ["No", "deny"],
      ],
    );
    assert.equal(card.message.reasons[0], PUBLISH_REASON);
    assert.equal(s.approvals.get("a1")?.action.kind, "publish");
    assert.equal(await s.click(card), "accepted");
    const out = await held;
    assert.equal(out.permissionDecision, "allow");
    assert.deepEqual(out.updatedInput, { group: GROUP, text: "Deploy at 3 https://x.example.test/a" });
  });

  it("a refused call gets no card; a job run's publish is denied without one; other tools never ask the hook twice", async () => {
    const s = setup();
    const g = guardFor(s, 60_000, { publish: post });
    const r = await g.pre("mcp__fushi__post_to_group", { group: "Team", text: "blocked" }, "p1");
    assert.equal(r.permissionDecision, "deny");
    assert.equal(r.permissionDecisionReason, "not posted: blocked (code_block)");
    const job = guardFor(s, 60_000, {
      publish: post,
      session: {
        sessionId: "s1",
        chatId: DM,
        profile: "owner",
        outside: () => false,
        noApprovals: "job runs don't",
      },
    });
    const j = await job.pre("mcp__fushi__post_to_group", { group: "Team", text: "x" }, "p2");
    assert.deepEqual([j.permissionDecision, j.permissionDecisionReason], ["deny", "job runs don't"]);
    await s.flush();
    assert.equal(s.cards.length, 0);
    assert.equal((await g.pre("Read", { file_path: "/Users/owner/x" }, "r1")).permissionDecision, "allow");
  });
});

describe("approvals (a): a risky action in the owner's DM", () => {
  it("the guard holds the call, the card goes to the owner's DM, Approve releases exactly that input", async () => {
    const s = setup();
    const g = guardFor(s);
    const held = g.pre("Bash", { command: "rm -rf ~/old-build" }, "tu1");
    await s.flush();
    assert.deepEqual(g.turn, ["waiting_approval"]);
    const [card] = s.cards;
    assert.ok(card);
    assert.equal(card.message.title, "Approve this action?");
    assert.match(card.message.summary, /session s1 \(old build\) in the owner's DM/);
    assert.match(card.message.summary, /Expires\*\* 2026-11-14 09:00 UTC/);
    assert.match(card.message.action, /rm -rf ~\/old-build/);
    assert.ok(card.message.reasons.some((r) => r.startsWith("files:")));
    assert.deepEqual(
      card.message.buttons.map((b) => b.choice),
      ["approve", "deny"],
    );
    const a = s.approvals.get("a1");
    // The token names the approval, its action hash and a nonce.
    assert.deepEqual(
      [card.message.token.purpose, card.message.token.refId, card.message.token.hash],
      ["approval", "a1", a?.actionHash],
    );
    assert.equal(await s.click(card), "accepted");
    const out = await held;
    assert.equal(out.permissionDecision, "allow");
    assert.deepEqual(out.updatedInput, { command: "rm -rf ~/old-build", timeout: 60_000 });
    assert.deepEqual(g.turn, ["waiting_approval", "thinking"]);
    await s.flush();
    assert.equal(s.edits[0]?.message.resolved, "✓ Approved");
    assert.deepEqual(s.edits[0]?.message.buttons, []);
    assert.equal(s.edits[0]?.messageId, card.messageId);
  });

  it("a card for a session in a thread of the DM goes in that thread (owner decision 2026-12-13)", async () => {
    const s = setup();
    s.db
      .prepare(
        "UPDATE episodes SET conversation = 'thread', root_message_id = 'lark:om_root' WHERE episode_id = 'e-s1'",
      )
      .run();
    const g = guardFor(s);
    void g.pre("Bash", { command: "rm -rf ~/old-build" }, "tu1");
    await s.flush();
    assert.equal(s.cards[0]?.thread, "lark:om_root");
    // One fixed line in the chat itself, so it isn't missed there (a closed template, nothing filled in).
    assert.deepEqual(s.texts, ["A conversation in a thread needs your approval: see its thread."]);
    // A lane whose thread the platform refused: the card goes into the chat itself, with no such line.
    const t = setup();
    t.db
      .prepare(
        "UPDATE episodes SET conversation = 'thread', root_message_id = 'lark:om_root', threadless_at = '2026-12-13T10:00:00Z' WHERE episode_id = 'e-s1'",
      )
      .run();
    void guardFor(t).pre("Bash", { command: "rm -rf ~/old-build" }, "tu1");
    await t.flush();
    assert.equal(t.cards[0]?.thread, undefined);
    assert.deepEqual(t.texts, []);
    // The main conversation's card goes into the chat itself.
    const m = setup();
    void guardFor(m).pre("Bash", { command: "rm -rf ~/old-build" }, "tu1");
    await m.flush();
    assert.equal(m.cards[0]?.thread, undefined);
    assert.deepEqual(m.texts, []);
  });

  it("Deny blocks the call and the card says so", async () => {
    const s = setup();
    const g = guardFor(s);
    const held = g.pre("Bash", { command: "rm -rf ~/old-build" }, "tu1");
    await s.flush();
    assert.equal(await s.click(s.cards[0] as Card, { choice: "deny" }), "accepted");
    assert.deepEqual(
      [(await held).permissionDecision, (await held).permissionDecisionReason],
      ["deny", "The owner denied this."],
    );
    await s.flush();
    assert.equal(s.edits[0]?.message.resolved, "✗ Denied");
  });

  it("never shows a known secret value or a credential-looking value on the card", async () => {
    const s = setup();
    const g = guardFor(s);
    void g.pre(
      "Bash",
      {
        command: `curl -X POST -H 'Authorization: Bearer abcdefgh12345678' -d key=${SECRET} https://x.example.org --password=hunter22`,
      },
      "tu1",
    );
    await s.flush();
    const shown = JSON.stringify(s.cards[0]?.message);
    assert.ok(!shown.includes(SECRET), "known secret value");
    assert.ok(!shown.includes("abcdefgh12345678"), "bearer token");
    assert.ok(!shown.includes("hunter22"), "password");
    assert.match(shown, /\[redacted\]/);
    // The console shows the same, and the recorded action stays exact.
    assert.ok(!JSON.stringify(s.approvals.get("a1")).includes(SECRET));
    assert.match(JSON.stringify(s.approvals.action("a1")), new RegExp(SECRET));
  });
});

describe("approvals (b): a group request beyond the group profile", () => {
  it("a card to the owner; on approval fushid runs the named owner tool, the result to the DM only, a group-safe line in the group", async () => {
    const s = setup();
    const r = s.desk.askOwner(
      { sessionId: "s2", chatId: GROUP, requestedBy: ALICE, messageId: f("om_ask"), outside: true },
      {
        request: "Look up user 7301234567890123's failed payments",
        why: "Alice is debugging a refund",
        tool: "user_logs",
        input: { user: "7301234567890123" },
      },
    );
    assert.ok(r.ok);
    await s.flush();
    const card = s.cards[0] as Card;
    assert.equal(card.message.title, "A group asks for more than the group profile allows");
    assert.match(card.message.summary, /in a team group/);
    assert.match(card.message.summary, new RegExp(`for ${ALICE}`));
    assert.match(card.message.action, /runs: user_logs/);
    assert.ok(card.message.reasons.some((x) => /outside content/.test(x)));
    // The session isn't paused: no turn state; it was told to say it asked the owner (the tool's text).
    s.approvals.decide("a1", s.approvals.get("a1")?.actionHash as string, "approve", "console", "console");
    await s.flush();
    await settle();
    assert.equal(s.details[0]?.sections[0]?.body, "user 7301234567890123: 3 failed payments");
    assert.deepEqual(s.lines, [[GROUP, f("om_ask"), "Done: the owner approved it and has the details."]]);
    assert.ok(
      !JSON.stringify(s.lines).includes("7301234567890123"),
      "nothing beyond the group profile in the group",
    );
    assert.match(s.notes[0]?.[1] ?? "", /owner's DM only/);
    assert.equal(s.edits[0]?.message.resolved, "✓ Approved on the console");
  });

  it("refuses an unknown tool, a tool the group already has, and a fourth waiting ask", () => {
    const s = setup();
    const from = { sessionId: "s2", chatId: GROUP, outside: false };
    assert.deepEqual(s.desk.askOwner(from, { request: "x", why: "y", tool: "nope" }), {
      ok: false,
      reason: "tool: no owner tool named nope",
    });
    assert.match(
      (s.desk.askOwner(from, { request: "x", why: "y", tool: "acme_stats" }) as { reason: string }).reason,
      /call it directly/,
    );
    for (let i = 0; i < 3; i++) assert.ok(s.desk.askOwner(from, { request: `r${i}`, why: "y" }).ok);
    assert.match(
      (s.desk.askOwner(from, { request: "r4", why: "y" }) as { reason: string }).reason,
      /already waiting/,
    );
  });

  it("a denial: one fixed line in the group, nothing runs; a free-text request runs nothing on approval", async () => {
    const s = setup();
    s.desk.askOwner(
      { sessionId: "s2", chatId: GROUP, messageId: f("om_1"), outside: false },
      { request: "restart pod x", why: "stuck" },
    );
    s.desk.askOwner(
      { sessionId: "s2", chatId: GROUP, messageId: f("om_2"), outside: false },
      { request: "rotate the key", why: "leaked" },
    );
    await s.flush();
    assert.equal(await s.click(s.cards[0] as Card, { choice: "deny" }), "accepted");
    assert.equal(await s.click(s.cards[1] as Card), "accepted");
    await s.flush();
    await settle();
    assert.deepEqual(s.lines, [
      [GROUP, f("om_1"), "The owner declined this one."],
      [GROUP, f("om_2"), "The owner approved it and will follow up."],
    ]);
    assert.match(s.texts[0] ?? "", /names no tool, so nothing runs by itself/);
    assert.equal(s.details.length, 0);
  });
});

describe("approvals (c): a coding brief from a group", () => {
  it("the card holds the full brief; fields outside the brief are dropped; a read-only repo or a bad base is refused", () => {
    const s = setup();
    assert.deepEqual(
      s.desk.brief({ sessionId: "s2", chatId: GROUP, outside: false }, { ...BRIEF, repo: "docs" }),
      {
        ok: false,
        reason: "repo: docs allows reading code only",
      },
    );
    assert.match(
      (
        s.desk.brief(
          { sessionId: "s2", chatId: GROUP, outside: false },
          { ...BRIEF, base: "some-branch" },
        ) as { reason: string }
      ).reason,
      /^base:/,
    );
    assert.match(
      (
        s.desk.brief(
          { sessionId: "s2", chatId: GROUP, outside: false },
          { ...BRIEF, scope: "x".repeat(2001) },
        ) as { reason: string }
      ).reason,
      /^scope:/,
    );
    const r = parseBrief(BRIEF, REPOS, () => false);
    assert.ok(r.ok);
    assert.ok(!("extra" in r.brief));
  });

  it("approve → T12's start (stubbed) and the owner told; reply with changes → a new brief, new hash, new card", async () => {
    const s = setup();
    const r = s.desk.brief({ sessionId: "s2", chatId: GROUP, requestedBy: ALICE, outside: false }, BRIEF);
    assert.ok(r.ok);
    await s.flush();
    const first = s.cards[0] as Card;
    assert.equal(first.message.title, "Approve this coding brief?");
    assert.equal(
      first.message.action,
      [
        "goal: fix",
        "repo: mono",
        "base: a1b2c3d4",
        "evidence: https://wiki.corp.example/topics/t9#f1",
        "location: pay/retry.go:41@a1b2c3d4",
        "scope: Stop retrying a 503 twice: back off once.",
        "tests: go test ./pay/... passes; a new test covers two 503s.",
      ].join("\n"),
    );
    assert.ok(first.message.reasons.some((x) => /field: value/.test(x)));
    const id1 = first.message.token.refId;
    const hash1 = s.approvals.get(id1)?.actionHash;
    // The owner quote-replies the card in the DM: taken by the desk, not routed.
    s.adapter.addDm("dm", "owner", HOME_T);
    const ev = s.adapter.postWhileDown({
      id: "reply1",
      chat: "dm",
      sender: "owner",
      tenant: HOME_T,
      text: "base: main\ntests: go test ./pay/...\nand a regression test for two 503s",
      parent: first.messageId.slice("fake:".length),
    });
    assert.equal(await s.intake.handle(ev), "command");
    assert.equal(s.routed.length, 0);
    await s.flush();
    const old = s.approvals.get(id1);
    assert.deepEqual([old?.status, old?.resolvedReason], ["denied", "changed by owner"]);
    const next = s.approvals.pending()[0];
    assert.ok(next && next.approvalId !== id1 && next.actionHash !== hash1);
    assert.match(next.action.detail, /base: main/);
    assert.match(next.action.detail, /tests: go test \.\/pay\/\.\.\.\nand a regression test/);
    assert.equal(
      s.edits.find((e) => e.messageId === first.messageId)?.message.resolved,
      outcomeLine(old as never),
    );
    assert.equal(
      s.edits.find((e) => e.messageId === first.messageId)?.message.outcome,
      "cancelled",
      "a changed brief's old card is grey",
    );
    const second = s.cards[1] as Card;
    assert.equal(second.message.token.refId, next.approvalId);
    // Nothing is approved automatically: the changed brief waits for its own tap.
    assert.equal(s.coding.length, 0);
    assert.equal(await s.click(second), "accepted");
    await s.flush();
    await settle();
    assert.equal(s.coding.length, 1);
    assert.match(s.texts.at(-1) ?? "", /approved .*\(T12 stub\) coding session started/);
    const rows = s.db
      .prepare("SELECT status, supersedes FROM briefs ORDER BY created_at, rowid")
      .all() as Array<{
      status: string;
      supersedes: string | null;
    }>;
    assert.deepEqual(
      rows.map((x) => x.status),
      ["superseded", "approved"],
    );
    assert.ok(rows[1]?.supersedes);
  });

  it("a reply that isn't a change is answered with the format; a reply to a risky action's card is routed as usual", async () => {
    const s = setup();
    s.desk.brief({ sessionId: "s2", chatId: GROUP, outside: false }, BRIEF);
    await s.flush();
    const card = s.cards[0] as Card;
    assert.equal(
      s.desk.ownerReply({ chatId: DM, parentId: card.messageId, text: "looks good?", by: OWNER }),
      true,
    );
    await settle();
    assert.match(s.texts[0] ?? "", /is not a change/);
    assert.equal(s.approvals.get(card.message.token.refId)?.status, "pending");
    const c = changeBrief(
      (s.approvals.action(card.message.token.refId) as unknown as { brief: never }).brief,
      "goal: deploy",
      REPOS,
      () => false,
    );
    assert.equal(c.ok, false);
    const g = guardFor(s);
    void g.pre("Bash", { command: "rm -rf ~/x" }, "t1");
    await s.flush();
    assert.equal(
      s.desk.ownerReply({ chatId: DM, parentId: s.cards[1]?.messageId as string, text: "why?", by: OWNER }),
      false,
    );
  });
});

describe("approvals (d): a memory_write", () => {
  it("shows the fact and its target memory; Approve resolves it (memory.ts writes exactly the recorded fact)", async () => {
    const s = setup();
    const { outcome } = s.approvals.request({
      kind: "memory_write",
      sessionId: "s1",
      chatId: DM,
      reason: "remember after outside content",
      action: memoryWriteAction({
        scope: "persona",
        factId: "oncall-handover",
        op: "create",
        text: "Hand over at 10:00.",
        type: "other",
        title: "Oncall handover",
      }),
      outsideContent: true,
    });
    await s.flush();
    const card = s.cards[0] as Card;
    assert.equal(card.message.title, "Remember this?");
    assert.match(card.message.summary, /\*\*Memory:\*\* persona, fact `oncall-handover`/);
    assert.equal(card.message.action, "Hand over at 10:00.");
    assert.equal(await s.click(card), "accepted");
    assert.equal((await outcome).status, "approved");
  });
});

describe("approvals (e): the chat platform down", () => {
  it("no card: one OS notification; the console decides; the card still pending goes out when the adapter is back", async () => {
    const s = setup();
    s.link.up = false;
    const g = guardFor(s);
    const one = g.pre("Bash", { command: "rm -rf ~/a" }, "t1");
    void g.pre("Bash", { command: "rm -rf ~/b" }, "t2");
    await s.flush();
    assert.equal(s.cards.length, 0);
    assert.equal(s.notified(), 2, "the desk asks once per approval; OsNotifier coalesces");
    assert.deepEqual(
      s.audits("approval.card").map((x) => x.decision),
      ["owed", "owed"],
    );
    const [a1] = s.approvals.list({ status: "pending", approvalId: "a1" }, undefined, 10).map((x) => x.item);
    s.approvals.decide("a1", a1?.actionHash as string, "approve", "console", "console");
    assert.equal((await one).permissionDecision, "allow");
    s.link.up = true;
    await s.desk.connected();
    // Only a2's card: a1 was decided while the adapter was down.
    assert.deepEqual(
      s.cards.map((c) => c.message.token.refId),
      ["a2"],
    );
  });

  it("the notification is fixed text through osascript, with nothing of the action; at most one a minute", async () => {
    let t = 0;
    const calls: Array<readonly string[]> = [];
    const n = new OsNotifier({
      secrets: () => new Map(),
      platform: "darwin",
      now: () => new Date(t),
      spawn: async (argv) => {
        calls.push(argv);
        return {
          stdout: { text: "", truncated: false, lines: 0, totalLines: 0, totalBytes: 0 },
          stderr: { text: "", truncated: false, lines: 0, totalLines: 0, totalBytes: 0 },
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          durationMs: 1,
        };
      },
    });
    assert.equal(await n.notify(), true);
    assert.equal(await n.notify(), false);
    t = 61_000;
    assert.equal(await n.notify(), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.[0], "/usr/bin/osascript");
    assert.equal(calls[0]?.[1], "-e");
    assert.equal(
      calls[0]?.[2],
      `display notification ${JSON.stringify(NOTIFICATION_TEXT)} with title "FUSHI"`,
    );
    assert.match(NOTIFICATION_TEXT, /fushi approvals/);
    const linux = new OsNotifier({
      secrets: () => new Map(),
      platform: "linux",
      spawn: async () => assert.fail(),
    });
    assert.equal(await linux.notify(), false);
  });

  it("an edit that failed while the adapter was down is made once it is back", async () => {
    const s = setup();
    const g = guardFor(s);
    const held = g.pre("Bash", { command: "rm -rf ~/a" }, "t1");
    await s.flush();
    s.link.up = false;
    s.approvals.decide("a1", s.approvals.get("a1")?.actionHash as string, "deny", "console", "console");
    await held;
    await s.flush();
    assert.equal(s.edits.length, 0);
    s.link.up = true;
    await s.desk.connected();
    assert.equal(s.edits[0]?.message.resolved, "✗ Denied on the console");
    await s.desk.connected();
    assert.equal(s.edits.length, 1, "edited once");
  });
});

describe("approvals (f): 24 h expiry", () => {
  it("the sweeper denies on the wall clock (a timer a sleeping machine delayed), the session told, the card edited", async () => {
    const s = setup();
    const g = guardFor(s);
    const held = g.pre("Bash", { command: "rm -rf ~/a" }, "t1");
    s.desk.askOwner(
      { sessionId: "s2", chatId: GROUP, messageId: f("om_9"), outside: false },
      { request: "x", why: "y" },
    );
    await s.flush();
    // The wall clock jumps past the expiry without the timers firing (the machine slept).
    s.clock.now = T0 + APPROVAL_TTL_MS + 1000;
    assert.equal(s.desk.sweep(), 2);
    assert.equal((await held).permissionDecisionReason, "No decision in 24 hours.");
    await s.flush();
    await settle();
    assert.deepEqual(
      s.edits.map((e) => e.message.resolved),
      ["✗ Expired: no decision in 24 hours, so denied", "✗ Expired: no decision in 24 hours, so denied"],
    );
    assert.deepEqual(s.lines, [
      [GROUP, f("om_9"), "No answer from the owner within 24 hours, so it wasn't done."],
    ]);
    assert.match(s.notes[0]?.[1] ?? "", /not decided within 24 hours/);
    assert.equal(s.approvals.get("a1")?.status, "expired");
    // A later click on the old card is rejected.
    assert.equal(await s.click(s.cards[0] as Card), "rejected");
  });
});

describe("approvals (g): a stop or the kill switch while pending or running", () => {
  it("the kill switch cancels every pending approval and edits the cards; a running approved tool is killed", async () => {
    let aborted = false;
    const s = setup({
      runTool: (signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve({
              tool: "user_logs",
              dataClass: "user-level",
              outcome: "failed",
              text: "",
              truncated: false,
              exitCode: null,
              timedOut: false,
              reason: "killed",
            });
          });
        }),
    });
    const g = guardFor(s);
    const held = g.pre("Bash", { command: "rm -rf ~/a" }, "t1");
    s.desk.askOwner(
      { sessionId: "s2", chatId: GROUP, outside: false },
      { request: "logs", why: "y", tool: "user_logs", input: { user: "u1" } },
    );
    s.desk.askOwner({ sessionId: "s2", chatId: GROUP, outside: false }, { request: "other", why: "y" });
    await s.flush();
    s.approvals.decide("a2", s.approvals.get("a2")?.actionHash as string, "approve", "console", "console");
    await settle();
    const n = s.hub.transaction((emit) => s.approvals.cancelAll("stopped", "console", emit, "console"));
    assert.equal(n, 2);
    assert.equal((await held).permissionDecisionReason, "Stopped.");
    await s.flush();
    await settle();
    assert.ok(aborted, "the approved tool was killed");
    const resolved = new Map(s.edits.map((e) => [e.message.token.refId, e.message.resolved]));
    assert.equal(resolved.get("a1"), "✗ Cancelled: stopped");
    assert.equal(resolved.get("a3"), "✗ Cancelled: stopped");
    // A stop posts nothing in the group.
    assert.equal(s.lines.filter(([, , t]) => /declined|No answer/.test(t)).length, 0);
  });

  it("a session stop cancels only that session's approvals", async () => {
    const s = setup();
    const g = guardFor(s);
    void g.pre("Bash", { command: "rm -rf ~/a" }, "t1");
    s.desk.askOwner({ sessionId: "s2", chatId: GROUP, outside: false }, { request: "x", why: "y" });
    await s.flush();
    s.hub.transaction((emit) => s.approvals.cancelSession("s2", "stopped", "chat", emit, OWNER));
    await s.flush();
    assert.deepEqual([s.approvals.get("a1")?.status, s.approvals.get("a2")?.status], ["pending", "denied"]);
    assert.deepEqual(
      s.edits.map((e) => [e.message.token.refId, e.message.resolved]),
      [["a2", "✗ Cancelled: stopped"]],
    );
  });

  it("a restart denies held calls but keeps group asks and briefs pending", () => {
    const s = setup();
    s.approvals.request({
      kind: "risky_action",
      sessionId: "s1",
      chatId: DM,
      reason: "r",
      action: { kind: "tool_call", tool: "Bash", input: { command: "x" } },
      outsideContent: false,
    });
    s.desk.askOwner({ sessionId: "s2", chatId: GROUP, outside: false }, { request: "x", why: "y" });
    // A new store on the same registry: what the next fushid sees.
    const again = new Approvals({ db: s.db, hub: s.hub });
    assert.equal(again.denyLeftovers(), 1);
    assert.deepEqual([again.get("a1")?.resolvedReason, again.get("a2")?.status], ["restart", "pending"]);
  });
});

describe("approvals (h): clicks that don't count", () => {
  it("anyone but the owner, a replayed click, a wrong hash, an old card: rejected and audited, nothing decided", async () => {
    const s = setup();
    const g = guardFor(s);
    const held = g.pre("Bash", { command: "rm -rf ~/a" }, "t1");
    await s.flush();
    const card = s.cards[0] as Card;
    assert.equal(await s.click(card, { actorId: ALICE }), "ignored");
    assert.equal(await s.click(card, { tenantId: f("other") }), "ignored");
    assert.equal(await s.click(card, { token: { hash: "d".repeat(64) } }), "rejected");
    assert.equal(s.approvals.get("a1")?.status, "pending");
    assert.equal(await s.click(card, { choice: "deny" }), "accepted");
    assert.equal((await held).permissionDecision, "deny");
    // The same click again (a replay), and the other button of the same card.
    assert.equal(await s.click(card, { choice: "deny" }), "rejected");
    assert.equal(await s.click(card), "rejected");
    assert.deepEqual(
      s.audits("chat.card_click").map((x) => [x.decision, x.reason]),
      [
        ["ignored", "not-owner"],
        ["ignored", "not-owner"],
        ["rejected", "hash-mismatch"],
        ["accepted", null],
        ["rejected", "already-used"],
        ["rejected", "already-used"],
      ],
    );
    // A console decision quoting another hash is a conflict.
    void g.pre("Bash", { command: "rm -rf ~/b" }, "t2");
    await s.flush();
    assert.throws(
      () => s.approvals.decide("a2", "0".repeat(64), "approve", "console", "console"),
      /actionHash/,
    );
    // A card for an approval decided elsewhere: its buttons no longer count.
    s.approvals.decide("a2", s.approvals.get("a2")?.actionHash as string, "deny", "console", "console");
    assert.equal(await s.click(s.cards[1] as Card), "rejected");
    assert.equal(s.audits("chat.card_click").at(-1)?.reason, "approval-not-pending");
  });
});

describe("approvals (i): a floor action", () => {
  it("is refused with no approval and no card", async () => {
    const s = setup();
    const g = guardFor(s);
    const out = await g.pre(
      "Edit",
      { file_path: "/Users/owner/fushi/personas/fushi/acl.yaml", old_string: "a", new_string: "b" },
      "t1",
    );
    assert.deepEqual([out.permissionDecision, out.permissionDecisionReason], ["deny", FLOOR_REASON]);
    await s.flush();
    assert.equal(s.approvals.list({}, undefined, 10).length, 0);
    assert.equal(s.cards.length, 0);
    assert.equal(s.notified(), 0);
  });
});

describe("sessions: the Bash time limit (T10)", () => {
  it("the guard caps every Bash call's timeout at the limit, background commands included", async () => {
    const s = setup();
    const g = guardFor(s, 60_000);
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ command: "ls" }, 60_000],
      [{ command: "sleep 5", timeout: 10_000 }, 10_000],
      [{ command: "pnpm test", timeout: 600_000 }, 60_000],
      [{ command: "make", run_in_background: true }, 60_000],
      [{ command: "x", timeout: "lots" }, 60_000],
      [{ command: "x", timeout: -1 }, 60_000],
    ];
    for (const [i, [input, want]] of cases.entries()) {
      const out = await g.pre("Bash", input, `b${i}`);
      assert.equal(out.permissionDecision, "allow");
      const effective = out.updatedInput ?? input;
      assert.equal(effective.timeout, want, JSON.stringify(input));
      // The backstop allows the call with the input the model sent or the capped one, and runs the capped one.
      const back = await g.guard.canUseTool("Bash", input, {
        toolUseID: `b${i}`,
        signal: new AbortController().signal,
      } as never);
      assert.equal(back?.behavior, "allow");
      assert.equal((back as { updatedInput: Record<string, unknown> }).updatedInput.timeout, want);
    }
    // Other tools are left alone.
    const read = await g.pre("Read", { file_path: "/tmp/x" }, "r1");
    assert.equal(read.updatedInput, undefined);
  });

  it("Claude Code gets the same limit (BASH_DEFAULT_TIMEOUT_MS, BASH_MAX_TIMEOUT_MS); per profile, owner 120 s and coding 600 s", () => {
    assert.deepEqual(PersonaConfig.parse({}).sessions.bashTimeoutSeconds, { owner: 120, coding: 600 });
    assert.deepEqual(
      PersonaConfig.parse({ sessions: { bashTimeoutSeconds: { owner: 30 } } }).sessions.bashTimeoutSeconds,
      { owner: 30, coding: 600 },
    );
    assert.throws(() => PersonaConfig.parse({ sessions: { bashTimeoutSeconds: { owner: 4 } } }));
    assert.throws(() => PersonaConfig.parse({ sessions: { bashTimeoutSeconds: { coding: 3601 } } }));
    // Group sessions have no Bash; the old single number is gone.
    assert.throws(() => PersonaConfig.parse({ sessions: { bashTimeoutSeconds: { group: 60 } } }));
    assert.throws(() => PersonaConfig.parse({ sessions: { bashTimeoutSeconds: 60 } }));
    const env = sessionEnv({
      profile: "owner",
      outside: false,
      secrets: new Map(),
      never: LARK_NEVER,
      claudeConfigDir: "/x/claude",
      bashTimeoutMs: 90_000,
      baseEnv: { PATH: "/usr/bin", HOME: "/x" },
    });
    assert.deepEqual([env.BASH_DEFAULT_TIMEOUT_MS, env.BASH_MAX_TIMEOUT_MS], ["90000", "90000"]);
  });

  it("a home-wide search through Bash becomes an approval card", async () => {
    const s = setup();
    const g = guardFor(s);
    void g.pre("Bash", { command: "find ~ -name '*.pem'" }, "t1");
    await s.flush();
    assert.ok(s.cards[0]?.message.reasons.some((r) => r.startsWith("search:")));
  });
});

describe("approvals: a decided card's outcome (its colour)", () => {
  for (const [status, resolvedReason, want] of [
    ["approved", undefined, "approved"],
    ["denied", undefined, "denied"],
    ["denied", "risky", "denied"],
    ["expired", undefined, "expired"],
    ["denied", "stopped", "cancelled"],
    ["denied", "session killed", "cancelled"],
    ["denied", "restart", "cancelled"],
    ["denied", "changed by owner", "cancelled"],
  ] as const) {
    it(`${status}${resolvedReason ? ` (${resolvedReason})` : ""} → ${want}`, () => {
      assert.equal(approvalOutcome({ status, resolvedReason } as never), want);
    });
  }
});

describe("approvals (T11): a brief names only its drafting session's own topic", () => {
  it("another chat's topic is refused; the session's own (or the one it was merged into) is accepted", () => {
    const s = setup();
    const at = new Date(T0).toISOString();
    for (const id of ["T1", "T2"])
      s.db
        .prepare(
          "INSERT INTO topics (topic_id, title, created_at, updated_at, long_running) VALUES (?, ?, ?, ?, 1)",
        )
        .run(id, id, at, at);
    const brief = ({ topic }: { topic: string }) =>
      s.desk.brief({ sessionId: "s2", chatId: GROUP, outside: false }, { ...BRIEF, topic });
    assert.equal(brief({ topic: "T1" }).ok, false, "not the session's topic");
    s.db.prepare("UPDATE sessions SET topic_id = 'T2' WHERE session_id = 's2'").run();
    s.db.prepare("UPDATE topics SET merged_into = 'T1' WHERE topic_id = 'T2'").run();
    assert.equal(brief({ topic: "T2" }).ok, true);
    assert.equal(brief({ topic: "T1" }).ok, true, "the topic it was merged into");
  });
});
