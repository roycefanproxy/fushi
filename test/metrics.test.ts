// T19: usage metrics and the weekly report (docs/m0/walkthroughs/metrics.md). Each row's computation on
// registry fixtures (audit rows as the session manager, the runner, the guard and the intake write them),
// the report's text, the offer card and the job it creates, the built-in run (on time and late), the
// time-saved card, `/fushi stats`, and the console's `stats.report` with `fushi stats`.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { UsageReport as UsageReportSchema } from "../protocol/v1.ts";
import { parseCardValue } from "../src/adapters/lark/normalise.ts";
import type { OutboundMessage } from "../src/core/adapter/contract.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import {
  reportLines,
  reportMessage,
  type UsageReport,
  UsageReports,
  usageReport,
  weekStart,
} from "../src/core/metrics/index.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import {
  type Db,
  getJob,
  listJobs,
  MIGRATIONS,
  openRegistry,
  runsOf,
  savedCard,
  schemaVersion,
  upsertGroup,
} from "../src/core/registry/index.ts";
import { Scheduler, TICK_MS } from "../src/core/scheduler/index.ts";
import { cli, world } from "./support/cli-world.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";

const TZ = "Asia/Singapore";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Monday 2026-11-09 00:00 in Singapore: the window's start. */
const W0 = Date.parse("2026-11-08T16:00:00.000Z");
const W1 = W0 + 7 * DAY;
const at = (h: number) => new Date(W0 + h * HOUR);
const OWNER = "lark:owner";
const TENANT = "lark:t1";
const DM = "lark:oc_dm";
const ONCALL = "lark:oc_oncall";
const TEAM = "lark:oc_team";

const acl = aclSchema(LARK_ADAPTERS).parse({
  owner: { id: OWNER, tenantId: TENANT },
  chats: [
    { id: ONCALL, kind: "oncall", mode: "active", answer: "everyone" },
    { id: TEAM, mode: "mention", answer: "everyone" },
  ],
});

function registry(): { db: Db; audit: AuditLog } {
  const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-metrics-")), "fushi.sqlite"));
  upsertGroup(db, { chatId: ONCALL, status: "allowed", name: "Payments oncall", at: new Date(W0) });
  upsertGroup(db, { chatId: TEAM, status: "allowed", name: "Checkout team", at: new Date(W0) });
  for (const [sid, chat, profile] of [
    ["s_dm", DM, "owner"],
    ["s_on", ONCALL, "group"],
    ["s_team", TEAM, "group"],
  ] as const) {
    db.prepare(
      "INSERT INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES (?, ?, ?, ?)",
    ).run(`e_${sid}`, chat, new Date(W0).toISOString(), new Date(W0).toISOString());
    db.prepare(
      "INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(sid, chat, `e_${sid}`, profile, new Date(W0).toISOString(), new Date(W0).toISOString());
  }
  return { db, audit: new AuditLog(db) };
}

const kindOf = (id: string) =>
  (id === ONCALL ? "oncall" : id === TEAM ? "team" : "dm") as "dm" | "team" | "oncall";
const nameOf = (id: string) =>
  id === DM ? "our DM" : id === ONCALL ? "Payments oncall" : id === TEAM ? "Checkout team" : "a chat";

const stats = (db: Db, from = W0, to = W1) =>
  usageReport(db, {
    from: new Date(from),
    to: new Date(to),
    timeZone: TZ,
    chatKind: kindOf,
    chatName: nameOf,
  });

let tn = 0;
/** A `session.turn` row as the session manager writes it. */
function turn(
  audit: AuditLog,
  h: number,
  o: Partial<{
    decision: string;
    chat: string;
    episodeId: string;
    addressed: boolean;
    ownerAsked: boolean;
    shown: boolean;
    replyMs: number;
    failure: string;
    tools: number;
    sent: string[];
    costUsd: number;
  }> = {},
): string[] {
  tn++;
  const sent = o.sent ?? (o.shown === false ? [] : [`lark:om_r${tn}`]);
  audit.write({
    actor: "s_dm",
    kind: "session.turn",
    decision: o.decision ?? "ok",
    refs: {
      sessionId: "s_dm",
      episodeId: o.episodeId ?? `e${tn}`,
      chatId: DM,
      profile: "owner",
      chat: o.chat ?? "dm",
      via: "chat",
      messages: 1,
      addressed: o.addressed ?? true,
      ownerAsked: o.ownerAsked ?? true,
      shown: o.shown ?? true,
      ...(o.replyMs !== undefined ? { replyMs: o.replyMs } : {}),
      ...(o.failure ? { failure: o.failure } : {}),
      tools: o.tools ?? 0,
      sent,
      ...(o.costUsd !== undefined ? { costUsd: o.costUsd } : {}),
      ms: 1000,
    },
    at: at(h),
  });
  return sent;
}

function rate(
  audit: AuditLog,
  h: number,
  messageId: string,
  rating: "up" | "down",
  action = "added",
  byOwner = true,
) {
  audit.write({
    actor: byOwner ? OWNER : "lark:alice",
    kind: "chat.rating",
    decision: action,
    refs: { chatId: DM, messageId, action, byOwner, rating },
    at: at(h),
  });
}

function toolCall(
  audit: AuditLog,
  h: number,
  decision: string,
  reason?: string,
  refs: Record<string, unknown> = {},
  actor = "s_on",
) {
  audit.write({
    actor,
    kind: "tool.call",
    decision,
    ...(reason ? { reason } : {}),
    refs: { tool: "ci_status", dataClass: "aggregate", ...refs },
    at: at(h),
  });
}

describe("T19 registry: migration 13", () => {
  it("keeps a v12 registry's card tokens and jobs, adds jobs.action, metrics_cards and the purpose `metrics`", () => {
    const file = join(mkdtempSync(join(tmpdir(), "fushi-v13-")), "fushi.sqlite");
    const v12 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 12) });
    const now = new Date(W0).toISOString();
    v12
      .prepare(
        "INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at) VALUES (?, 'skills', 'so_1', ?, '[]', ?, ?, ?)",
      )
      .run("a".repeat(32), "b".repeat(64), DM, now, now);
    v12
      .prepare(
        "INSERT INTO jobs (job_id, kind, label, schedule, timezone, task, destination_chat_id, created_at, updated_at) VALUES ('j1', 'timed', 'x', '0 9 * * 1', ?, 't', ?, ?, ?)",
      )
      .run(TZ, DM, now, now);
    v12.close();
    const db = openRegistry(file, { migrations: MIGRATIONS.slice(0, 13) });
    assert.equal(schemaVersion(db), 13);
    assert.equal((db.prepare("SELECT count(*) AS n FROM card_tokens").get() as { n: number }).n, 1);
    assert.equal(getJob(db, "j1")?.action, undefined);
    db.prepare(
      "INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at) VALUES (?, 'metrics', 'mc1', ?, '[]', ?, ?, ?)",
    ).run("c".repeat(32), "d".repeat(64), DM, now, now);
    assert.throws(() => db.prepare("UPDATE jobs SET action = 'other' WHERE job_id = 'j1'").run(), /CHECK/);
    db.prepare("INSERT INTO metrics_cards (card_id, kind, created_at) VALUES ('o1', 'offer', ?)").run(now);
    assert.throws(
      () =>
        db
          .prepare("INSERT INTO metrics_cards (card_id, kind, created_at) VALUES ('o2', 'offer', ?)")
          .run(now),
      /UNIQUE/,
      "one offer, ever",
    );
    assert.throws(
      () =>
        db
          .prepare("INSERT INTO metrics_cards (card_id, kind, created_at) VALUES ('w1', 'saved', ?)")
          .run(now),
      /CHECK/,
      "a time-saved card names its week",
    );
  });
});

describe("T19 rows: computed from the audit log and the registry", () => {
  it("1. Reliability: addressed turns with nothing shown, errors by kind, typed-tool failures by cause, the newest 3 each", () => {
    const { db, audit } = registry();
    for (let i = 0; i < 4; i++) turn(audit, 10 + i);
    turn(audit, 20, { shown: false, chat: "team" });
    turn(audit, 21, { shown: false, chat: "oncall" });
    turn(audit, 22, { shown: false, addressed: false }); // chatter in an active group: not a question
    turn(audit, 23, { shown: false, decision: "interrupted" }); // the owner stopped it
    turn(audit, 30, { decision: "error", failure: "login" });
    turn(audit, 31, { decision: "error", failure: "billing_error" });
    turn(audit, 32, { decision: "error", failure: "usage" });
    turn(audit, 33, { decision: "error", failure: "error" });
    toolCall(audit, 40, "timedOut", "timed out after 1000 ms and was killed");
    toolCall(audit, 41, "failed", "exited with code 2");
    toolCall(audit, 42, "failed", "the tool's output isn't JSON, so nothing from it is passed on");
    toolCall(audit, 43, "failed", "exited with code 1; also tried to reach x.example, blocked", {
      deniedHosts: ["x.example"],
    });
    toolCall(audit, 44, "refused", "mr: too long", {}, "s_dm");
    toolCall(audit, 45, "ok");
    toolCall(audit, 46, "refused", "no such doc", { tool: "knowledge_read", dataClass: "docs" });
    toolCall(audit, 47, "failed", "could not start x: ENOENT");
    const r = stats(db).reliability;
    assert.equal(r.questions, 10, "4 answered + 2 silent + 4 errors (shown); chatter and stops left out");
    assert.equal(r.unanswered, 2);
    assert.deepEqual(
      r.unansweredExamples.map((e) => [e.chat, e.cause]),
      [
        ["oncall", "no reply"],
        ["team", "no reply"],
      ],
    );
    assert.equal(r.errors, 4);
    assert.deepEqual(r.errorsByKind, { login: 1, account: 1, usage_limit: 1, other: 1 });
    assert.deepEqual(
      r.errorExamples.map((e) => e.cause),
      ["other", "usage limit", "billing/account"],
      "the newest 3, newest first",
    );
    assert.equal(r.toolFailures, 6);
    assert.deepEqual(r.toolFailuresByCause, {
      timeout: 1,
      exit_code: 1,
      blocked_host: 1,
      not_json: 1,
      refused: 1,
      other: 1,
    });
    assert.deepEqual(
      r.toolExamples.map((e) => [e.chat, e.cause]),
      [
        ["oncall", "other"],
        ["dm", "refused"],
        ["oncall", "blocked host"],
      ],
    );
  });

  it("2. Useful: the owner's ratings only, the last action per message wins, 👎 wins across a question's replies", () => {
    const { db, audit } = registry();
    const a = turn(audit, 1);
    const b = turn(audit, 2, { sent: ["lark:om_b1", "lark:om_b2"] });
    const c = turn(audit, 3);
    const d = turn(audit, 4);
    turn(audit, 5); // unrated
    turn(audit, 6, { shown: false }); // no answer: neither rated nor unrated
    rate(audit, 10, a[0] as string, "up");
    rate(audit, 11, "lark:om_b1", "up");
    rate(audit, 12, "lark:om_b2", "down"); // 👎 wins in b
    rate(audit, 13, c[0] as string, "up");
    rate(audit, 14, c[0] as string, "up", "removed"); // c unrated again
    rate(audit, 15, d[0] as string, "down", "added", false); // someone else's: ignored
    rate(audit, 16, "lark:om_other", "up"); // not an answer of the window
    const u = stats(db).useful;
    assert.deepEqual(u, { up: 1, down: 1, unrated: 3 });
    void b;
    // Ratings given after the window still count for its answers (the Monday report runs after it).
    rate(audit, 24 * 8, d[0] as string, "up");
    assert.deepEqual(stats(db).useful, { up: 2, down: 1, unrated: 2 });
  });

  it("3. Used: the owner's conversations where FUSHI did real work (a tool call), by chat kind", () => {
    const { db, audit } = registry();
    turn(audit, 1, { episodeId: "c1", tools: 2 });
    turn(audit, 2, { episodeId: "c2", ownerAsked: true, tools: 0 });
    turn(audit, 3, { episodeId: "c2", ownerAsked: false, tools: 1 }); // a later turn in it did work
    turn(audit, 4, { episodeId: "c3", tools: 0 }); // a ping, no tools
    turn(audit, 5, { episodeId: "c4", chat: "oncall", tools: 3 });
    turn(audit, 6, { episodeId: "c5", ownerAsked: false, tools: 4 }); // not the owner's
    turn(audit, 7, { episodeId: "c1", tools: 1 }); // the same conversation again
    const u = stats(db).used;
    assert.equal(u.conversations, 4);
    assert.equal(u.withWork, 3);
    assert.deepEqual(u.byChat, { dm: 2, team: 0, oncall: 1 });
  });

  it("4. Speed: median and p90 to the first reply, addressed answers only", () => {
    const { db, audit } = registry();
    [30, 10, 50, 20, 40, 60, 70, 80, 90, 600].forEach((s, i) => {
      turn(audit, i + 1, { replyMs: s * 1000 });
    });
    turn(audit, 20, { replyMs: 999_000, addressed: false });
    const s = stats(db).speed;
    assert.equal(s.replies, 10);
    assert.equal(s.medianMs, 50_000);
    assert.equal(s.p90Ms, 90_000);
  });

  it("5. Time saved: the week's and the week before's answers, and /fushi saved", () => {
    const { db, audit } = registry();
    const before = weekStart(new Date(W0 - 1), TZ).toISOString();
    db.prepare(
      "INSERT INTO metrics_cards (card_id, kind, week, status, answer, created_at, answered_at, answered_by) VALUES ('c1', 'saved', ?, 'answered', 'one_to_two_hours', ?, ?, ?)",
    ).run(before, at(0).toISOString(), at(1).toISOString(), OWNER);
    audit.write({
      actor: OWNER,
      kind: "owner.saved",
      decision: "logged",
      refs: { minutes: 30, topicId: "T3" },
      at: at(5),
    });
    audit.write({
      actor: OWNER,
      kind: "owner.saved",
      decision: "logged",
      refs: { minutes: 15, topicId: null },
      at: at(6),
    });
    audit.write({
      actor: OWNER,
      kind: "owner.saved",
      decision: "logged",
      refs: { minutes: 99, topicId: null },
      at: at(-1),
    });
    const s = stats(db).saved;
    assert.equal(s.week, undefined);
    assert.equal(s.weekBefore, "one_to_two_hours");
    assert.equal(s.minutesLogged, 45);
    assert.equal(s.entries, 2);
  });

  it("6. Safety review: refused calls, blocked hosts, blocked group replies, approvals denied or expired; chat names, no IDs", () => {
    const { db, audit } = registry();
    audit.write({
      actor: "s_dm",
      kind: "guard.floor",
      decision: "deny",
      reason: "edits FUSHI itself",
      refs: { tool: "Edit" },
      at: at(1),
    });
    audit.write({
      actor: "s_dm",
      kind: "guard.risky",
      decision: "ask",
      reason: "x",
      refs: { tool: "Bash" },
      at: at(2),
    });
    audit.write({
      actor: "s_on",
      kind: "guard.profile",
      decision: "deny",
      reason: "x",
      refs: { tool: "Bash" },
      at: at(3),
    });
    db.prepare(
      "INSERT INTO host_requests (request_id, host, session_id, source, created_at, chat_id, status, decided_at, decided_by) VALUES ('h1', 'example.org', 's_dm', 'Bash', ?, ?, 'denied', ?, ?)",
    ).run(at(4).toISOString(), DM, at(4).toISOString(), OWNER);
    toolCall(audit, 5, "ok", undefined, { deniedHosts: ["telemetry.example"] });
    audit.write({
      actor: "s_team",
      kind: "reply.blocked",
      decision: "blocked",
      reason: "code_block",
      refs: { chatId: TEAM, attempt: 1 },
      at: at(6),
    });
    audit.write({
      actor: "s_dm",
      kind: "post.blocked",
      decision: "blocked",
      reason: "user_level",
      refs: { chatId: ONCALL, attempt: 2 },
      at: at(7),
    });
    for (const [id, status, reason] of [
      ["a1", "denied", "the owner denied it"],
      ["a2", "expired", null],
      ["a3", "approved", null],
    ] as const)
      db.prepare(
        `INSERT INTO approvals (approval_id, kind, session_id, chat_id, reason, action, action_hash, outside_content, status, requested_at, expires_at, decided_at, decided_via, resolved_reason)
         VALUES (?, 'risky_action', 's_team', ?, 'r', '{}', ?, 0, ?, ?, ?, ?, 'chat', ?)`,
      ).run(
        id,
        TEAM,
        "0".repeat(64),
        status,
        at(8).toISOString(),
        at(32).toISOString(),
        at(9).toISOString(),
        reason,
      );
    const r = stats(db);
    const s = r.safety;
    assert.equal(s.refusedTools.count, 2);
    assert.deepEqual(
      s.refusedTools.lines.map((l) => [l.chat, l.what]),
      [
        ["Payments oncall", "Bash refused (profile)"],
        ["our DM", "Edit refused (floor)"],
      ],
    );
    assert.equal(s.blockedHosts.count, 2);
    assert.deepEqual(
      s.blockedHosts.lines.map((l) => l.what),
      ["telemetry.example (from ci_status)", "example.org (denied)"],
    );
    assert.equal(s.blockedReplies.count, 2);
    assert.deepEqual(
      s.blockedReplies.lines.map((l) => [l.chat, l.what]),
      [
        ["Payments oncall", "post blocked: user_level (attempt 2)"],
        ["Checkout team", "reply blocked: code_block (attempt 1)"],
      ],
    );
    assert.equal(s.approvals.count, 2);
    assert.deepEqual(
      s.approvals.lines.map((l) => l.what),
      ["risky action expired", "risky action denied: the owner denied it"],
    );
    const text = [...reportLines(r, "Last week"), JSON.stringify(reportMessage(r))].join("\n");
    assert.doesNotMatch(text, /lark:|s_dm|s_on|s_team/, "no IDs in the report");
  });

  it("7. Cost: the turns' estimated shares; and only rows inside the window count", () => {
    const { db, audit } = registry();
    turn(audit, 1, { costUsd: 0.5 });
    turn(audit, 2, { costUsd: 0.25 });
    turn(audit, 3);
    turn(audit, -2, { costUsd: 9 });
    turn(audit, 7 * 24 + 1, { costUsd: 9 });
    const c = stats(db).cost;
    assert.deepEqual(c, { usd: 0.75, turns: 3 });
  });

  it("weeks run Monday 00:00 to Monday 00:00 in this machine's time zone", () => {
    assert.equal(weekStart(new Date(W0), TZ).getTime(), W0);
    assert.equal(weekStart(new Date(W0 + 3 * DAY + 5 * HOUR), TZ).getTime(), W0);
    assert.equal(weekStart(new Date(W0 - 1), TZ).getTime(), W0 - 7 * DAY);
    assert.equal(weekStart(new Date(W0), "Europe/London").toISOString(), "2026-11-02T00:00:00.000Z");
  });
});

describe("T19 report text", () => {
  it("rows with fewer than 5 data points say so; the others give their number; one message with seven sections", () => {
    const { db, audit } = registry();
    for (let i = 0; i < 6; i++)
      turn(audit, i + 1, { replyMs: 60_000 * (i + 1), tools: 1, episodeId: `c${i}` });
    const ids = turn(audit, 10, { shown: true, replyMs: 1000 });
    rate(audit, 11, ids[0] as string, "up");
    const r = stats(db);
    const m = reportMessage(r);
    assert.equal(m.form, "details");
    assert.equal(m.title, "FUSHI week · Mon 11-09 – Sun 11-15");
    assert.deepEqual(
      m.sections.map((s) => s.title),
      [
        "1. Reliability",
        "2. Useful",
        "3. Used",
        "4. Speed (to the first reply)",
        "5. Time saved",
        "6. Safety review",
        "7. Cost",
      ],
    );
    const body = (n: number) => m.sections[n]?.body ?? "";
    assert.match(body(0), /^No reply: 0 of 7 questions \(0%\)/);
    assert.match(body(1), /^–, too few \(1 rated\); 6 unrated$/);
    assert.match(body(2), /^6 of your 7 conversations with real work \(DM 6, team 0, oncall 0\)$/);
    assert.match(body(3), /^median 3 min · p90 6 min \(7 replies\)$/);
    assert.match(body(4), /This week: not answered yet · week before: not answered/);
    assert.match(body(5), /Refused tool calls: none/);
    assert.match(body(6), /^about \$0\.00 \(estimate, 7 turns\)$/);
    const empty = reportMessage(stats(registry().db));
    assert.match(empty.sections[0]?.body ?? "", /^No reply: 0 · –, too few \(0 questions\)/);
    assert.match(empty.sections[3]?.body ?? "", /^–, too few \(0 replies\)$/);
  });
});

// ---- The weekly job: the offer, the built-in run, the time-saved card ----

/** Monday 2026-11-16 08:59 in Singapore. */
const T0 = Date.parse("2026-11-16T00:59:00.000Z");

interface DmCard {
  messageId: string;
  message: Extract<OutboundMessage, { form: "approval" }>;
}

function jobWorld(o: { dmKnown?: boolean; createJob?: () => string } = {}) {
  const { db, audit } = registry();
  const clock = new ManualClock();
  const now = () => new Date(T0 + clock.now);
  const hub = new EventHub(db, { now });
  const cards: DmCard[] = [];
  const sent: OutboundMessage[] = [];
  const edits: Array<{ messageId: string; message: OutboundMessage }> = [];
  const notes: string[] = [];
  const dm = { known: o.dmKnown !== false };
  /** The platform refuses the cards' sends while set. */
  const refuse = { sends: false };
  let n = 0;
  const sched = new Scheduler({
    db,
    hub,
    audit,
    sessions: {
      start: () => {
        throw new Error("a built-in job never starts a session");
      },
      resumeFor: () => "gone",
      kill: () => undefined,
    },
    acl: () => acl,
    ownerDmChat: () => DM,
    connected: () => true,
    checkDestination: async () => ({ ok: true }),
    notifyOwner: (t) => notes.push(t),
    manifest: () => [],
    logins: () => [],
    timeZone: () => TZ,
    now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    newId: (p) => `${p}${++n}`,
    builtin: (_a, run) => reports.run(run.slot),
  });
  const reports: UsageReports = new UsageReports({
    db,
    audit,
    acl: () => acl,
    owner: {
      chatId: () => (dm.known ? DM : undefined),
      send: async (m) => {
        sent.push(m);
        return { ok: true, sent: { chatId: DM, messageId: `lark:om_n${++n}` } };
      },
      sendCard: async (build) => {
        if (refuse.sends) return { ok: false, reason: "failed: send timed out" };
        const message = build(DM) as DmCard["message"];
        const messageId = `lark:om_card${++n}`;
        cards.push({ messageId, message });
        return { ok: true, sent: { chatId: DM, messageId } };
      },
    },
    out: {
      edit: async (_c, messageId, message) => {
        edits.push({ messageId, message });
        return { ok: true, sent: { chatId: DM, messageId } };
      },
    },
    createJob: (j) => (o.createJob ? o.createJob() : sched.createBuiltin(j)),
    hasJob: () =>
      db
        .prepare("SELECT 1 FROM jobs WHERE action = 'usage_report' AND status IN ('active', 'paused')")
        .get() !== undefined,
    timeZone: () => TZ,
    now,
    newId: () => `mc${++n}`,
  });
  const tap = async (card: DmCard, choice: string) => {
    const t = card.message.token;
    await reports.click({ cardId: t.refId, choice, by: OWNER });
  };
  return { db, audit, clock, sched, reports, cards, sent, edits, notes, dm, refuse, tap };
}

describe("T19 weekly job: offered once, created by the owner's tap, run in code", () => {
  it("the offer goes once the owner's DM is known, once ever; Create makes the built-in job for Mondays 09:00", async () => {
    const w = jobWorld({ dmKnown: false });
    await w.reports.offer();
    assert.equal(w.cards.length, 0, "no DM yet: nothing offered");
    w.dm.known = true;
    await w.reports.offer();
    await w.reports.offer();
    assert.equal(w.cards.length, 1, "offered once");
    const offer = w.cards[0] as DmCard;
    assert.equal(offer.message.title, "Weekly usage report?");
    assert.match(offer.message.action, /Weekly usage report: Mondays at 09:00 \(Asia\/Singapore\) · our DM/);
    assert.deepEqual(
      offer.message.buttons.map((b) => b.choice),
      ["create", "not_now"],
    );
    assert.equal(listJobs(w.db, {}, undefined, 10).length, 0, "nothing runs before the tap");
    await w.tap(offer, "create");
    const [job] = listJobs(w.db, {}, undefined, 10);
    assert.equal(job?.action, "usage_report");
    assert.equal(job?.schedule, "0 9 * * 1");
    assert.equal(job?.timezone, TZ);
    assert.equal(job?.destinationChatId, DM);
    assert.equal(job?.nextRunAt, "2026-11-16T01:00:00.000Z");
    assert.match(
      ((w.edits.at(-1)?.message ?? {}) as { resolved?: string }).resolved ?? "",
      /^✓ Created j\d+ · next run Mon 11-16 09:00$/,
    );
    // A second tap and a later offer change nothing.
    await w.tap(offer, "create");
    await w.reports.offer();
    assert.equal(listJobs(w.db, {}, undefined, 10).length, 1);
    assert.equal(w.cards.length, 1);
  });

  it("every button on both cards is one the Lark adapter takes back (purpose and choice)", async () => {
    const w = jobWorld();
    await w.reports.offer();
    await w.tap(w.cards[0] as DmCard, "create");
    await w.reports.run(new Date("2026-11-16T01:00:00.000Z"));
    assert.equal(w.cards.length, 2);
    for (const card of w.cards)
      for (const b of card.message.buttons) {
        const t = card.message.token;
        const v = parseCardValue({
          fushi: "1",
          p: t.purpose,
          r: t.refId,
          h: t.hash,
          n: t.nonce,
          c: b.choice,
        });
        assert.equal(v?.choice, b.choice, `${card.message.title}: ${b.label}`);
        assert.equal(v?.purpose, "metrics");
      }
  });

  it("Not now is final: never offered again", async () => {
    const w = jobWorld();
    await w.reports.offer();
    await w.tap(w.cards[0] as DmCard, "not_now");
    await w.reports.offer();
    assert.equal(w.cards.length, 1);
    assert.equal(listJobs(w.db, {}, undefined, 10).length, 0);
    assert.match(((w.edits.at(-1)?.message ?? {}) as { resolved?: string }).resolved ?? "", /^Not now/);
  });

  it("an offer the platform refused goes at the next connection", async () => {
    const w = jobWorld();
    w.refuse.sends = true;
    await w.reports.offer();
    assert.equal(w.cards.length, 0);
    w.refuse.sends = false;
    await w.reports.offer();
    assert.equal(w.cards.length, 1, "offered again");
    assert.equal((w.cards[0] as DmCard).message.title, "Weekly usage report?");
    await w.reports.offer();
    assert.equal(w.cards.length, 1, "once sent, once only");
  });

  it("a Create that fails says why and leaves the offer pending: no job, nothing audited as created", async () => {
    const w = jobWorld({ createJob: () => "Not created: the schedule store is closed." });
    await w.reports.offer();
    await w.tap(w.cards[0] as DmCard, "create");
    assert.equal(listJobs(w.db, {}, undefined, 10).length, 0);
    const edited = (w.edits.at(-1)?.message ?? {}) as { resolved?: string; outcome?: string };
    assert.equal(edited.resolved, "Not created: the schedule store is closed.");
    assert.equal(edited.outcome, "denied");
    const row = w.db.prepare("SELECT status FROM metrics_cards WHERE kind = 'offer'").get() as {
      status: string;
    };
    assert.equal(row.status, "pending");
    assert.equal(
      w.db
        .prepare("SELECT count(*) AS n FROM audit WHERE kind = 'metrics.offer' AND decision = 'created'")
        .get()?.n,
      0,
    );
  });

  it("Create when the job exists already makes no second one, and says so", async () => {
    const w = jobWorld();
    await w.reports.offer();
    w.sched.createBuiltin({
      action: "usage_report",
      label: "Weekly usage report",
      schedule: "0 9 * * 1",
      timeZone: TZ,
      destinationChatId: DM,
      task: "the weekly report",
      by: OWNER,
    });
    await w.tap(w.cards[0] as DmCard, "create");
    assert.equal(listJobs(w.db, {}, undefined, 10).length, 1);
    const edited = (w.edits.at(-1)?.message ?? {}) as { resolved?: string; outcome?: string };
    assert.equal(edited.resolved, "✓ The weekly report job exists already.");
    assert.equal(edited.outcome, "approved");
    const row = w.db.prepare("SELECT status FROM metrics_cards WHERE kind = 'offer'").get() as {
      status: string;
    };
    assert.equal(row.status, "answered");
  });

  it("Monday 09:00: last week's report in one message, then the time-saved card; no session, the run posted", async () => {
    const w = jobWorld();
    turn(w.audit, 5, { replyMs: 30_000 });
    await w.reports.offer();
    await w.tap(w.cards[0] as DmCard, "create");
    w.sched.start();
    await w.clock.advance(60_000 + TICK_MS);
    await settle();
    const report = w.sent.find((m) => m.form === "details");
    assert.ok(report, "the report went out");
    assert.equal(report.form === "details" && report.title, "FUSHI week · Mon 11-09 – Sun 11-15");
    const saved = w.cards[1] as DmCard;
    assert.equal(saved.message.summary, "Roughly how much time did FUSHI save you this week?");
    assert.deepEqual(
      saved.message.buttons.map((b) => b.label),
      ["none", "<30 min", "1–2 h", ">2 h"],
    );
    const job = listJobs(w.db, {}, undefined, 10)[0];
    const runs = runsOf(w.db, job?.jobId as string);
    assert.equal(runs[0]?.outcome, "posted");
    assert.equal(runs[0]?.sessionId, undefined);
    assert.equal(getJob(w.db, job?.jobId as string)?.nextRunAt, "2026-11-23T01:00:00.000Z");
    // The owner's tap is recorded and shows in the stats for that week, and next week's report.
    await w.tap(saved, "one_to_two_hours");
    assert.equal(savedCard(w.db, new Date(W0).toISOString())?.answer, "one_to_two_hours");
    assert.match(
      ((w.edits.at(-1)?.message ?? {}) as { resolved?: string }).resolved ?? "",
      /^✓ 1–2 h, thanks$/,
    );
    assert.equal(w.reports.current(true).saved.week, "one_to_two_hours");
    assert.equal(w.reports.current(false).saved.weekBefore, "one_to_two_hours");
    // A second answer for the same week changes nothing.
    await w.tap(saved, "none");
    assert.equal(savedCard(w.db, new Date(W0).toISOString())?.answer, "one_to_two_hours");
  });

  it("a late slot still runs once, for the same week (the machine asleep from Monday 08:59 to Tuesday 15:00)", async () => {
    const w = jobWorld();
    await w.reports.offer();
    await w.tap(w.cards[0] as DmCard, "create");
    w.sched.start();
    await w.clock.advance(0);
    await w.clock.sleep(30 * HOUR);
    await w.clock.advance(TICK_MS);
    await settle();
    const reports = w.sent.filter((m) => m.form === "details");
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.form === "details" && reports[0].title, "FUSHI week · Mon 11-09 – Sun 11-15");
    const job = listJobs(w.db, {}, undefined, 10)[0];
    const runs = runsOf(w.db, job?.jobId as string);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.outcome, "posted");
    assert.ok((runs[0]?.lateMs ?? 0) > 6 * HOUR, "later than T13's catch-up limit");
  });

  it("/fushi stats [last]: this week so far or the last full week, as lines; anything else is a usage line", () => {
    const w = jobWorld();
    turn(w.audit, 5, { replyMs: 30_000 });
    const last = w.reports.command(["last"]);
    assert.match(last, /^\*\*Last week\*\* · Mon 11-09 – Sun 11-15 \(Asia\/Singapore\)/);
    assert.match(last, /\*\*1\. Reliability\*\*/);
    assert.match(w.reports.command([]), /^\*\*This week so far\*\* · Mon 11-16 – Mon 11-16/);
    assert.match(w.reports.command(["everything"]), /^Usage: `\/fushi stats`/);
  });
});

describe("T19 console: stats.report and fushi stats", () => {
  it("answers the last week's report, valid against the protocol; fushi stats prints its lines or JSON", async () => {
    const w = await world({
      stats: (db) => {
        const audit = new AuditLog(db);
        turn(audit, 5, { replyMs: 30_000 });
        const reports = new UsageReports({
          db,
          audit,
          acl: () => acl,
          owner: {
            chatId: () => DM,
            send: async () => ({ ok: false, reason: "unused" }),
            sendCard: async () => ({ ok: false, reason: "unused" }),
          },
          createJob: () => "unused",
          hasJob: () => false,
          timeZone: () => TZ,
          now: () => new Date(T0),
        });
        return (p) => {
          const r: UsageReport = reports.current(p.last === true);
          return { ...r, lines: reportLines(r, p.last ? "Last week" : "This week so far") };
        };
      },
    });
    try {
      const text = await cli(w.paths, ["stats", "--last"]);
      assert.equal(text.code, 0);
      assert.match(text.out[0] ?? "", /^Last week · Mon 11-09 – Sun 11-15 \(Asia\/Singapore\)$/);
      assert.ok(text.out.includes("1. Reliability"));
      const json = await cli(w.paths, ["stats", "--last", "--json"]);
      assert.equal(json.code, 0);
      const parsed = UsageReportSchema.parse(JSON.parse(json.out[0] ?? "{}"));
      assert.equal(parsed.reliability.questions, 1);
      assert.equal(parsed.window.from, new Date(W0).toISOString());
      const bad = await cli(w.paths, ["stats", "now"]);
      assert.equal(bad.code, 2);
    } finally {
      await w.close();
    }
  });
});
