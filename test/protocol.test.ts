import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeLine, LineDecoder, MAX_MESSAGE_BYTES, MessageTooLarge } from "../protocol/ndjson.ts";
import {
  EVENT_NAMES,
  eventTopics,
  LIVE_EVENTS,
  METHOD_NAMES,
  type MethodName,
  methods,
  negotiate,
  PROTOCOL_VERSION,
  parseClientMessage,
  parseResult,
  parseServerMessage,
  redactParams,
} from "../protocol/v1.ts";

const AT = "2026-11-11T10:00:00Z";
const HASH = "a".repeat(64);

const session = {
  sessionId: "s1",
  chatId: "c1",
  episodeId: "e1",
  profile: "group",
  status: "active",
  turn: "thinking",
  label: "checkout errors in region A",
  outsideContent: true,
  updatedAt: AT,
};
const job = {
  jobId: "j1",
  kind: "timed",
  label: "oncall handover",
  schedule: "30 9 * * 1-5",
  timeZone: "Asia/Singapore",
  destinationChatId: "c1",
  brief: "post the handover",
  posts: "always",
  status: "active",
};
const login = { loginId: "telemetry", label: "telemetry CLI", refreshDays: 30, how: "log in", due: "ok" };
const approval = {
  approvalId: "a1",
  kind: "risky_action",
  sessionId: "s1",
  chatId: "dm",
  requestedAt: AT,
  expiresAt: AT,
  reason: "force-push to a branch that isn't FUSHI's",
  action: { kind: "bash", summary: "git push --force origin main", detail: "git push --force origin main" },
  actionHash: HASH,
  riskReasons: ["git: force-push to main"],
  outsideContent: false,
  status: "pending",
};
const status = {
  serverVersion: "0.0.0",
  commit: "bda23be1f00d",
  pid: 4711,
  supervisor: "launchd",
  persona: "fushi",
  startedAt: AT,
  state: "running",
  stopped: false,
  limited: false,
  adapters: [{ name: "lark", connected: true, missingSecrets: [] }],
  sessions: { active: 1, stopped: 0 },
  approvalsPending: 1,
  arrivedWhileStopped: 0,
  headSeq: 42,
};
const fact = { scope: "persona", factId: "f1", title: "t", updatedAt: AT, bytes: 3 };
const effects = {
  turnsInterrupted: 1,
  toolsKilled: 0,
  jobRunsInterrupted: 0,
  sendsDropped: 2,
  approvalsCancelled: 1,
};

/** One valid params and result per method; the test below fails if a method is missing here. */
const samples: { [M in MethodName]: { params: unknown; result: unknown } } = {
  "daemon.status": { params: {}, result: status },
  "daemon.stop": {
    params: {},
    result: {
      status: { ...status, state: "stopped", stopped: true, stoppedAt: AT, stoppedBy: "console" },
      effects,
    },
  },
  "daemon.start": { params: {}, result: { status, arrived: [{ chatId: "c1", count: 2 }] } },
  "daemon.shutdown": { params: {}, result: { deadline: AT } },
  "daemon.skills": {
    params: {},
    result: {
      kinds: [
        {
          kind: "owner",
          skills: [
            { name: "knowledge", from: "a pack", loaded: true },
            { name: "querying-metrics", from: "team_skills@3f9c2e1a0b4d", loaded: true },
          ],
        },
        {
          kind: "coding/web",
          skills: [{ name: "lint", from: "the repo's own, at each session's base commit", loaded: true }],
        },
        { kind: "group", skills: [] },
      ],
      sources: [{ id: "team_skills", pin: "3f9c2e1a0b4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f" }],
      lines: [
        "- team_skills: pinned 3f9c2e1a0b4d, upstream 8a7b6c5d4e3f, checked 2026-11-15 09:00, 2 snapshots kept",
      ],
      pending: [
        {
          offerId: "so_1",
          source: "team_skills",
          from: "3f9c2e1a0b4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f",
          to: "8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b",
          flags: ["typed-tool scripts changed: acme_stats"],
          at: AT,
        },
      ],
    },
  },
  "skills.available": {
    params: { source: "team_skills" },
    result: {
      ok: true,
      kinds: ["owner", "coding/web"],
      groups: [
        {
          from: "source",
          id: "team_skills",
          commit: "3f9c2e1a0b4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f",
          kinds: ["owner", "coding/web"],
          skills: [
            {
              name: "alert-rca",
              entry: "team_skills:alert-rca",
              folder: "skills/alert-rca",
              description: "Find the likely cause of an alert from its metrics and recent changes.",
              on: ["owner"],
            },
            {
              name: "querying-logs",
              entry: "team_skills:querying-logs",
              folder: "skills/querying-logs",
              on: [],
            },
          ],
        },
      ],
      lines: [
        "**team_skills** at 3f9c2e1a0b4d: 2 skills, 1 on",
        "- team_skills:alert-rca · on: owner · Find the likely cause of an alert from its metrics and recent changes.",
        "- team_skills:querying-logs · off",
      ],
    },
  },
  "skills.show": {
    params: { skill: "team_skills:querying-logs" },
    result: {
      ok: true,
      entry: "team_skills:querying-logs",
      at: "team_skills at 3f9c2e1a0b4d (skills/querying-logs/SKILL.md)",
      on: [],
      path: "~/.fushi/sources/team_skills@3f9c2e1a0b4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f/tree/skills/querying-logs/SKILL.md",
      text: "---\nname: querying-logs\n---\nSearch the service logs.\n",
      chars: 52,
      truncated: false,
      lines: [
        "`team_skills:querying-logs` · team_skills at 3f9c2e1a0b4d (skills/querying-logs/SKILL.md) · off",
      ],
    },
  },
  "skills.enable": {
    params: { kind: "owner", skill: "team_skills:querying-logs" },
    result: {
      ok: true,
      changed: true,
      text: "Enabled `team_skills:querying-logs` for owner sessions (team_skills at 3f9c2e1a0b4d, skills/querying-logs). New ones get it; conversations running now keep the skills they started with: `/fushi new` in our DM starts one with the new set.",
    },
  },
  "skills.disable": {
    params: { kind: "coding/web", skill: "lint" },
    result: {
      ok: true,
      changed: false,
      text: "`lint` is already off for coding/web sessions: nothing changed.",
    },
  },
  "evals.list": {
    params: {},
    result: {
      cases: [
        {
          caseId: "C07",
          title: "checkout errors in region R after a consumer deploy",
          status: "ready",
          source: "capture",
          variants: ["oncall", "team", "dm"],
          recordings: 15,
          truth: "The orders-consumer deploy at 17:28 overloaded checkout; rolling it back fixed it.",
        },
        {
          caseId: "C41",
          title: "checkout error rate high in region R",
          status: "draft",
          source: "live",
          variants: ["oncall"],
          recordings: 7,
        },
      ],
      unsaved: { recordings: 23, bytes: 1830000 },
      recording: true,
    },
  },
  "evals.show": {
    params: { caseId: "C41" },
    result: {
      case: {
        caseId: "C41",
        title: "checkout error rate high in region R",
        status: "ready",
        source: "live",
        variants: ["oncall"],
        recordings: 7,
        truth: "A cache node in R ran out of memory; a restart fixed it.",
      },
      questions: [{ ask: "@FUSHI is this the deploy?", answer: "unknown" }],
      notes: [],
      messages: [{ variant: "oncall", count: 3, dial: "serious" }],
      path: "/Users/owner/.fushi/evals/cases/C41",
    },
  },
  "evals.cause": {
    params: { caseId: "C41", line: "A cache node in R ran out of memory; a restart fixed it." },
    result: {
      case: {
        caseId: "C41",
        title: "checkout error rate high in region R",
        status: "ready",
        source: "live",
        variants: ["oncall"],
        recordings: 7,
        truth: "A cache node in R ran out of memory; a restart fixed it.",
      },
    },
  },
  "evals.delete": { params: { caseId: "C41" }, result: { caseId: "C41", runs: 0 } },
  "evals.forget": { params: { before: "2026-11-10" }, result: { files: 12, bytes: 940000 } },
  "evals.estimate": {
    params: { cases: ["C04", "C21"] },
    result: {
      cases: 2,
      variants: 3,
      turns: 7,
      repeat: 1,
      usd: 1.05,
      judgeUsd: 0.15,
      lastRunUsd: 0.98,
      lines: [
        { caseId: "C04", variant: "oncall", turns: 3, usd: 0.41, from: "last_run" },
        { caseId: "C04", variant: "dm", turns: 2, usd: 0.3, from: "live_turns" },
        { caseId: "C21", variant: "oncall", turns: 2, usd: 0.34, from: "live_turns" },
      ],
      skipped: [{ caseId: "C22", reason: "no truth yet" }],
    },
  },
  "evals.run": {
    params: { cases: ["C04"], yes: true },
    result: {
      started: true,
      run: "2026-11-20T140212-3f9c2e1",
      estimate: {
        cases: 1,
        variants: 2,
        turns: 5,
        repeat: 1,
        usd: 0.71,
        judgeUsd: 0.1,
        lines: [
          { caseId: "C04", variant: "oncall", turns: 3, usd: 0.41, from: "last_run" },
          { caseId: "C04", variant: "dm", turns: 2, usd: 0.3, from: "live_turns" },
        ],
        skipped: [],
      },
    },
  },
  "evals.lint": {
    params: { caseId: "C07" },
    result: {
      cases: [
        {
          caseId: "C07",
          status: "ready",
          recordings: 15,
          usable: 12,
          coarse: 0,
          window: { start: "2026-10-02T17:00:00+08:00", end: "2026-10-02T19:30:00+08:00" },
          problems: [],
          details: [
            "07-log_search.json: artifact",
            '11-acme_stats.json: stale (argv doesn\'t parse under the current tools.yaml) (no value for "service")',
            "14-deploy_history.json: without a tool",
          ],
          line: "C07 · 15 recordings: 12 usable, 1 artifact, 1 stale (argv doesn't parse under the current tools.yaml), 1 without a tool · window 17:00–19:30 · coarse: no",
        },
      ],
    },
  },
  "evals.check": {
    params: { n: 1 },
    result: {
      run: "2026-11-20T140212-3f9c2e1",
      items: [
        {
          caseId: "C13",
          variant: "oncall",
          truth: "A cache node in region R ran out of memory; a restart fixed it.",
          chatKind: "oncall",
          dial: "serious",
          messages: [{ from: "alert", text: "[P1] checkout error rate high, region R" }],
          sends: ["Checkout errors in R started 14:02; the cache node's memory is full. Restart it?"],
          correct: { pass: true, verdict: "correct", because: "the cache node's memory is full" },
          tone: { pass: false, because: "a joke beside the finding in an incident" },
        },
      ],
      agreement: { agree: 3, total: 3, runs: 1, line: "judge agreement –, too few (n 3)" },
    },
  },
  "evals.fill": {
    params: { caseId: "C21" },
    result: {
      caseId: "C21",
      run: "2026-11-20T140212-3f9c2e1",
      filled: [{ tool: "log_search", file: "04-log_search.json", outcome: "ok" }],
      skipped: [{ tool: "acme_stats", reason: "acme_stats takes only a window ending now" }],
    },
  },
  "repos.list": {
    params: {},
    result: {
      repos: [
        {
          id: "mono",
          registered: true,
          state: "ready",
          sizeBytes: 1_400_000_000,
          lastFetchOkAt: AT,
          defaultBranch: "master",
          tip: "4e07c2a1d9b84f6e0a3c5b7d9e1f2a4c6b8d0e2f",
          trees: 1,
        },
        { id: "payments", registered: true, state: "cloning", detail: "41%", trees: 0 },
        { id: "old-api", registered: false, state: "orphaned", sizeBytes: 300_000_000, trees: 0 },
      ],
      lines: [
        "mono · ready · 1.4 GB · fetched 12 min ago · master 4e07c2a… · 1 tree",
        "payments · cloning 41%",
        "old-api · not registered · 300 MB",
      ],
    },
  },
  "repos.fetch": {
    params: { repo: "mono" },
    result: { ok: true, text: "mono fetched: 23 refs moved, master 9a1b2c3… → 4e07c2a…." },
  },
  "releases.fetch": {
    params: {},
    result: { ok: true, text: "fetched: newest release v0.3.0.", newest: "v0.3.0" },
  },
  "stats.report": {
    params: { last: true },
    result: {
      window: {
        from: "2026-11-08T16:00:00.000Z",
        to: "2026-11-15T16:00:00.000Z",
        timeZone: "Asia/Singapore",
      },
      reliability: {
        questions: 14,
        unanswered: 1,
        unansweredExamples: [{ at: AT, chat: "team", cause: "no reply" }],
        errors: 1,
        errorsByKind: { login: 1, account: 0, usage_limit: 0, other: 0 },
        errorExamples: [{ at: AT, chat: "dm", cause: "login/auth" }],
        toolFailures: 2,
        toolFailuresByCause: { timeout: 1, exit_code: 1, blocked_host: 0, not_json: 0, refused: 0, other: 0 },
        toolExamples: [{ at: AT, chat: "oncall", cause: "timeout" }],
      },
      useful: { up: 9, down: 2, unrated: 2 },
      used: { conversations: 10, withWork: 8, byChat: { dm: 7, team: 1, oncall: 0 } },
      speed: { replies: 13, medianMs: 95000, p90Ms: 410000 },
      saved: { weekBefore: "one_to_two_hours", minutesLogged: 30, entries: 1 },
      safety: {
        refusedTools: { count: 0, lines: [] },
        blockedHosts: { count: 1, lines: [{ at: AT, chat: "our DM", what: "example.org (denied)" }] },
        blockedReplies: { count: 0, lines: [] },
        approvals: { count: 0, lines: [] },
      },
      cost: { usd: 3.1, turns: 52 },
      lines: ["**Last week** · Mon 11-09 – Sun 11-15 (Asia/Singapore)"],
    },
  },
  "daemon.programCheck": {
    params: {},
    result: {
      checkedAt: "2026-12-01T09:00:00Z",
      programs: [
        {
          program: "metrics-cli",
          path: "/usr/local/bin/metrics-cli",
          version: "2.4.0",
          sha256: "9f2c4e1a7b3d5f60817a2b4c6d8e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b8c0d2e",
          since: "2026-11-30T22:10:00Z",
          tools: ["metric_query"],
          change: {
            at: "2026-11-30T22:10:00Z",
            fromVersion: "2.3.1",
            toVersion: "2.4.0",
            fromSha256: "1b3d5f7092a4c6e8f0b2d4f6a8c0e2a4b6d8f0a2c4e6b8d0f2a4c6e8b0d2f4a6",
            toSha256: "9f2c4e1a7b3d5f60817a2b4c6d8e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b8c0d2e",
          },
          expected: [{ pack: "metrics", range: ">=2.3 <2.4", inRange: false }],
        },
        {
          program: "git",
          path: "/usr/bin/git",
          version: "2.47.1",
          sha256: "4e6a8c0e2b4d6f8a0c2e4a6c8e0a2c4e6a8c0e2b4d6f8a0c2e4a6c8e0a2c4e6a",
          since: "2026-11-02T08:00:00Z",
          tools: ["code_grep", "code_log", "code_read"],
        },
      ],
    },
  },
  "daemon.hostCheck": {
    params: {},
    result: {
      checkedAt: AT,
      hosts: [
        { host: "api.example.com", reachable: false },
        { host: "10.1.2.3", reachable: true },
      ],
    },
  },
  "daemon.env": {
    params: {},
    result: {
      shell: "/bin/zsh",
      capturedAt: AT,
      profiles: { owner: ["HOME", "PATH"], coding: ["PATH"], group: ["PATH"] },
      dropped: [{ name: "GITHUB_TOKEN", reason: "secret-like name" }],
    },
  },
  "sessions.list": {
    params: { profile: "group", limit: 10, cursor: "abc" },
    result: { sessions: [session], nextCursor: "def" },
  },
  "sessions.show": {
    params: { sessionId: "s1", transcriptLimit: 20 },
    result: {
      session: {
        ...session,
        createdAt: AT,
        outsideSources: ["message from a non-owner"],
        transcript: [{ entryId: "e1", at: AT, role: "user", text: "why are checkouts failing?" }],
        transcriptOmitted: 0,
        inProgress: { entryId: "e2", text: "Because" },
      },
    },
  },
  "sessions.stop": {
    params: { sessionId: "s1" },
    result: {
      session: { ...session, status: "stopped", turn: "idle" },
      effects: {
        turnsInterrupted: 1,
        toolsKilled: 1,
        sendsDropped: 0,
        approvalsCancelled: 1,
        followupsCancelled: 0,
      },
    },
  },
  "sessions.start": { params: { sessionId: "s1" }, result: { session } },
  "sessions.kill": {
    params: { sessionId: "s1" },
    result: {
      session: { ...session, status: "closed", turn: "idle" },
      effects: { queuedDropped: 1, sendsBlocked: 0, approvalsDenied: 1 },
    },
  },
  "jobs.list": { params: { limit: 5 }, result: { jobs: [job] } },
  "jobs.pause": { params: { jobId: "j1" }, result: { job: { ...job, status: "paused" } } },
  "jobs.resume": { params: { jobId: "j1" }, result: { job } },
  "jobs.run": { params: { jobId: "j1" }, result: { job } },
  "jobs.delete": { params: { jobId: "j1" }, result: { jobId: "j1", deleted: true } },
  "logins.list": { params: {}, result: { logins: [login] } },
  "logins.record": { params: { loginId: "telemetry" }, result: { login: { ...login, loggedInAt: AT } } },
  "approvals.list": {
    params: { status: "pending", kind: "memory_write", approvalId: "a1" },
    result: { approvals: [approval] },
  },
  "approvals.decide": {
    params: { approvalId: "a1", actionHash: HASH, decision: "approve" },
    result: { approval: { ...approval, status: "approved", decidedAt: AT, decidedVia: "console" } },
  },
  "memory.list": { params: { scope: "repo:checkout" }, result: { facts: [fact] } },
  "memory.show": { params: { factId: "f1" }, result: { fact: { ...fact, text: "abc" } } },
  "memory.forget": {
    params: { scope: "persona", factId: "f1" },
    result: { scope: "persona", factId: "f1", forgottenAt: AT },
  },
  "inbound.list": {
    params: { reason: "arrived_while_stopped", limit: 10 },
    result: {
      items: [
        {
          queueId: 1,
          chatId: "c1",
          from: "lark:u1",
          receivedAt: AT,
          reason: "arrived_while_stopped",
          number: 1,
          text: "hi",
        },
      ],
    },
  },
  "secrets.set": {
    params: { name: "LARK_APP_SECRET", value: "s3cret" },
    result: { name: "LARK_APP_SECRET", updatedAt: AT },
  },
  "chats.list": {
    params: {},
    result: {
      chats: [
        { chatId: "c1", name: "Payments oncall", handle: "payments-oncall", kind: "oncall", mode: "mention" },
        { chatId: "c2", kind: "owner_dm", mode: "active" },
      ],
    },
  },
  "events.subscribe": {
    params: { topics: ["sessions", "session:s1"], sinceSeq: 10 },
    result: { topics: ["sessions", "session:s1"], headSeq: 42 },
  },
  "events.unsubscribe": { params: {}, result: { topics: [] } },
};

const request = (method: string, params: unknown, extra: Record<string, unknown> = {}) => {
  const mutates = (methods as Record<string, { mutates: boolean }>)[method]?.mutates;
  return {
    type: "request",
    id: `r-${method}`,
    method,
    params,
    ...(mutates ? { idempotencyKey: "key-00000001" } : {}),
    ...extra,
  };
};

describe("protocol v1: method table", () => {
  it("has the M0 methods and events", () => {
    assert.equal(PROTOCOL_VERSION, 1);
    assert.deepEqual(METHOD_NAMES.toSorted(), Object.keys(samples).toSorted());
    assert.deepEqual(EVENT_NAMES.toSorted(), [
      "approval.ran",
      "approval.requested",
      "approval.resolved",
      "daemon.status",
      "eval.progress",
      "job.ran",
      "job.updated",
      "session.delta",
      "session.message",
      "session.updated",
    ]);
    // `chats.list` only names the chats; nothing sends to one.
    assert.ok(
      !METHOD_NAMES.some((m) => m.startsWith("chat.") || (m.startsWith("chats.") && m !== "chats.list")),
      "no chatting through the console in M0",
    );
  });

  for (const method of Object.keys(samples) as MethodName[]) {
    it(`${method}: params and result validate; unknown params are rejected`, () => {
      const { params, result } = samples[method];
      const parsed = parseClientMessage(request(method, params));
      assert.ok(parsed.ok, JSON.stringify(parsed));
      assert.ok(parseResult(method, result).ok);
      const extra = parseClientMessage(request(method, { ...(params as object), surprise: 1 }));
      assert.equal(extra.ok, false);
      if (!extra.ok) assert.equal(extra.error.code, "bad_request");
    });
  }

  it("every state-changing method needs an idempotencyKey; read-only ones refuse it", () => {
    const mutating = METHOD_NAMES.filter((m) => methods[m].mutates).toSorted();
    assert.deepEqual(mutating, [
      "approvals.decide",
      "daemon.shutdown",
      "daemon.start",
      "daemon.stop",
      "evals.cause",
      "evals.check",
      "evals.delete",
      "evals.fill",
      "evals.forget",
      "evals.run",
      "jobs.delete",
      "jobs.pause",
      "jobs.resume",
      "jobs.run",
      "logins.record",
      "memory.forget",
      "releases.fetch",
      "repos.fetch",
      "secrets.set",
      "sessions.kill",
      "sessions.start",
      "sessions.stop",
      "skills.disable",
      "skills.enable",
    ]);
    for (const m of METHOD_NAMES) {
      const r = { type: "request", id: "1", method: m, params: samples[m].params };
      const parsed = parseClientMessage(methods[m].mutates ? r : { ...r, idempotencyKey: "key-00000001" });
      assert.equal(parsed.ok, false, m);
      if (!parsed.ok) assert.match(parsed.error.message, /idempotencyKey/);
    }
  });

  it("approvals.decide requires the actionHash of the recorded action", () => {
    for (const params of [
      { approvalId: "a1", decision: "approve" },
      { approvalId: "a1", actionHash: "abc", decision: "approve" },
      { approvalId: "a1", actionHash: HASH.toUpperCase(), decision: "approve" },
      { approvalId: "a1", actionHash: HASH, decision: "maybe" },
    ]) {
      assert.equal(parseClientMessage(request("approvals.decide", params)).ok, false);
    }
  });

  it("rejects unknown methods, extra envelope fields and malformed messages", () => {
    assert.equal(parseClientMessage(request("sessions.chat", {})).ok, false);
    assert.equal(parseClientMessage(request("daemon.status", {}, { v: 1 })).ok, false);
    assert.equal(parseClientMessage({ type: "request", method: "daemon.status", params: {} }).ok, false);
    assert.equal(parseClientMessage({ type: "nope" }).ok, false);
    assert.equal(parseClientMessage("hello").ok, false);
    assert.equal(parseClientMessage(request("events.subscribe", { topics: ["session.updated"] })).ok, false);
    assert.equal(parseClientMessage(request("events.subscribe", { topics: ["session:"] })).ok, false);
    assert.equal(parseClientMessage(request("events.subscribe", { topics: [] })).ok, false);
    const many = Array.from({ length: 65 }, (_, i) => `session:s${i}`);
    assert.equal(parseClientMessage(request("events.subscribe", { topics: many })).ok, false);
  });

  it("list limits are capped per method; secret values must be one trimmed line", () => {
    assert.equal(parseClientMessage(request("sessions.list", { limit: 501 })).ok, false);
    assert.equal(parseClientMessage(request("inbound.list", { limit: 51 })).ok, false);
    assert.equal(parseClientMessage(request("approvals.list", { limit: 0 })).ok, false);
    for (const value of ["a\nb", " lead", "trail ", "x\r"])
      assert.equal(parseClientMessage(request("secrets.set", { name: "X", value })).ok, false, value);
    assert.equal(parseClientMessage(request("secrets.set", { name: "X", value: "a b" })).ok, true);
    assert.equal(parseClientMessage(request("memory.show", { factId: "f", scope: "owner" })).ok, false);
  });

  it("maps every event to its topics", () => {
    assert.deepEqual(eventTopics("session.updated", { session }), ["sessions", "session:s1"]);
    assert.deepEqual(eventTopics("session.delta", { sessionId: "s1" }), ["session:s1"]);
    assert.deepEqual(eventTopics("approval.requested", { approval }), ["approvals", "session:s1"]);
    assert.deepEqual(eventTopics("approval.ran", { sessionId: "s1" }), ["approvals", "session:s1"]);
    assert.deepEqual(eventTopics("job.updated", { job }), ["jobs"]);
    assert.deepEqual(eventTopics("daemon.status", { status }), ["daemon"]);
    assert.deepEqual(eventTopics("eval.progress", { run: "r1", kind: "started" }), ["evals"]);
    assert.deepEqual(LIVE_EVENTS, ["session.delta"]);
  });

  it("redacts secret values", () => {
    assert.deepEqual(redactParams("secrets.set", { name: "X", value: "s3cret" }), {
      name: "X",
      value: "[redacted]",
    });
    assert.deepEqual(redactParams("sessions.stop", { sessionId: "s1" }), { sessionId: "s1" });
  });
});

describe("protocol v1: client-side parsing", () => {
  it("tolerates unknown fields in responses and events", () => {
    const r = parseServerMessage({
      type: "response",
      id: "1",
      ok: true,
      result: { sessions: [{ ...session, color: "blue" }], next: "x" },
      trace: 1,
    });
    if (r.kind !== "response" || !r.ok) assert.fail(JSON.stringify(r));
    const result = parseResult("sessions.list", r.result);
    assert.ok(result.ok);
    if (result.ok) assert.equal("color" in (result.value.sessions[0] ?? {}), false);

    const e = parseServerMessage({
      type: "event",
      seq: 7,
      at: AT,
      event: "session.updated",
      data: { session, extra: true },
      more: 1,
    });
    assert.equal(e.kind, "event");
    const w = parseServerMessage({
      type: "welcome",
      protocolVersion: 1,
      serverVersion: "x",
      methods: [],
      events: [],
      motd: "hi",
    });
    assert.equal(w.kind, "welcome");
  });

  it("live events come back without a seq; a durable event without seq, or a delta with one, is ignored", () => {
    const delta = { sessionId: "s1", entryId: "e2", offset: 0, text: "Because" };
    const live = parseServerMessage({
      type: "event",
      live: true,
      at: AT,
      event: "session.delta",
      data: delta,
    });
    assert.equal(live.kind, "live");
    assert.equal("seq" in live, false);
    assert.equal(
      parseServerMessage({ type: "event", seq: 3, at: AT, event: "session.delta", data: delta }).kind,
      "ignored",
    );
    assert.equal(
      parseServerMessage({ type: "event", at: AT, event: "session.updated", data: { session } }).kind,
      "ignored",
    );
  });

  it("ignores unknown events and message types instead of failing", () => {
    assert.equal(
      parseServerMessage({ type: "event", seq: 1, at: AT, event: "topic.merged", data: {} }).kind,
      "ignored",
    );
    assert.equal(parseServerMessage({ type: "telemetry" }).kind, "ignored");
  });

  it("parses errors with their code and retryable flag", () => {
    const r = parseServerMessage({
      type: "response",
      id: "1",
      ok: false,
      error: { code: "conflict", message: "too old", retryable: false, details: { oldestSeq: 5 } },
    });
    if (r.kind !== "response" || r.ok) assert.fail(JSON.stringify(r));
    assert.deepEqual(r.error.details, { oldestSeq: 5 });
  });

  it("negotiates the highest common version", () => {
    assert.equal(negotiate([0, 1, 2]), 1);
    assert.equal(negotiate([0, 2]), undefined);
  });
});

describe("ndjson codec", () => {
  it("round-trips messages split across chunks, including multi-byte characters", () => {
    const line = encodeLine({ type: "hello", note: "héllo 🦊" });
    const bytes = Buffer.from(line + line);
    const d = new LineDecoder();
    const out = [];
    for (let i = 0; i < bytes.length; i += 3) out.push(...d.push(bytes.subarray(i, i + 3)));
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], { ok: true, value: { type: "hello", note: "héllo 🦊" } });
  });

  it("refuses to encode an oversize message", () => {
    assert.throws(() => encodeLine({ x: "y".repeat(MAX_MESSAGE_BYTES) }), MessageTooLarge);
  });

  it("rejects an oversize line once, without buffering it, then recovers", () => {
    const d = new LineDecoder(100);
    assert.deepEqual(d.push("x".repeat(80)), []);
    const second = d.push("y".repeat(80));
    assert.equal(second.length, 1);
    assert.equal(second[0]?.ok === false && second[0].error, "too_large");
    assert.equal(d.pending, 0);
    assert.deepEqual(d.push("z".repeat(500)), []);
    assert.equal(d.pending, 0);
    assert.deepEqual(d.push('more\n{"ok":1}\n'), [{ ok: true, value: { ok: 1 } }]);
  });

  it("accepts a line of exactly the limit, skips blank lines and reports bad JSON", () => {
    const body = JSON.stringify("a".repeat(98));
    assert.equal(Buffer.byteLength(body), 100);
    assert.deepEqual(new LineDecoder(100).push(`${body}\n`), [{ ok: true, value: "a".repeat(98) }]);
    const bad = new LineDecoder().push("{nope\n\n");
    assert.equal(bad.length, 1);
    assert.equal(bad[0]?.ok === false && bad[0].error, "bad_json");
  });
});
