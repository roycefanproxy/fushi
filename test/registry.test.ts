import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { actionHash, memoryWriteAction } from "../src/core/approvals/index.ts";
import {
  advanceChatCursor,
  appendEvent,
  arrivedCounts,
  awayCounts,
  chatCursor,
  controlsCard,
  countAway,
  countInbound,
  createEpisode,
  type Db,
  enqueueInbound,
  enqueueTaken,
  eventsSince,
  expireArrivedList,
  fingerprintKey,
  getCardToken,
  getIdempotency,
  getSession,
  headSeq,
  holdTakenAtShutdown,
  insertCardToken,
  insertSession,
  isStopped,
  killSwitchState,
  listChatCursors,
  listInbound,
  listStickers,
  MIGRATIONS,
  markEventSeen,
  openArrivedList,
  openRegistry,
  ownMessage,
  pickArrived,
  pruneEventDedup,
  pruneIdempotency,
  putIdempotency,
  RegistryError,
  recordControlsCard,
  recordOwnMessage,
  recordStickerSighting,
  releaseTakenAtStart,
  requeueBusyAsStopped,
  resolveInbound,
  schemaVersion,
  sessionVersion,
  setControlsCardPlacement,
  setSessionVersion,
  setStopped,
  skipArrivedList,
  stickerKnown,
  stickerSightings,
  takeInbound,
  useCardToken,
} from "../src/core/registry/index.ts";
import { LEGACY_MIGRATIONS } from "./fixtures/registry-legacy-migrations.ts";

const TABLES = [
  "alert_poll_cursors",
  "approvals",
  "audit",
  "briefs",
  "card_tokens",
  "chat_cursors",
  "chat_floors",
  "chat_messages",
  "command_lists",
  "command_messages",
  "controls_card",
  "daemon_state",
  "episode_anchors",
  "episode_people",
  "episodes",
  "eval_cards",
  "event_dedup",
  "groups",
  "host_requests",
  "idempotency_keys",
  "inbound_queue",
  "job_runs",
  "jobs",
  "knowledge_carried",
  "knowledge_class_overrides",
  "knowledge_reads",
  "knowledge_ref_files",
  "knowledge_ref_notices",
  "memory_writes",
  "metrics_cards",
  "outbox",
  "own_messages",
  "pending_shares",
  "people_writes",
  "protocol_events",
  "release_tags",
  "repo_clones",
  "route_asks",
  "routing_decisions",
  "schema_compat",
  "session_links",
  "session_reads",
  "session_service_hints",
  "sessions",
  "skill_checks",
  "skill_offers",
  "sticker_cards",
  "sticker_sightings",
  "sticker_writes",
  "stickers",
  "stop_lines",
  "tool_fingerprints",
  "tool_health",
  "tool_logins",
  "tool_logins_unrecorded_notice",
  "topic_anchors",
  "topic_cards",
  "topic_chats",
  "topic_log",
  "topic_merges",
  "topic_notices",
  "topic_relations",
  "topics",
  "transcript",
  "trust_cards",
  "upgrades",
  "worktrees",
  "write_grant_requests",
  "write_grants",
];

const AT = "2026-11-11T10:00:00.000Z";

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), "fushi-reg-")), "registry", "fushi.sqlite");
}

function schema(db: Db): string[] {
  return (
    db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all() as Array<{
      type: string;
      name: string;
      sql: string | null;
    }>
  ).map((r) => `${r.type} ${r.name} ${r.sql ?? ""}`);
}

function seedSession(db: Db, id = "s1"): void {
  db.prepare(
    "INSERT INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES (?, ?, ?, ?)",
  ).run(`e-${id}`, "lark:oncall", AT, AT);
  db.prepare(
    "INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at) VALUES (?, ?, ?, 'group', ?, ?)",
  ).run(id, "lark:oncall", `e-${id}`, AT, AT);
}

describe("registry: open and migrate", () => {
  it("creates every table from empty, in WAL mode with foreign keys on, owner-only", () => {
    const file = tempFile();
    const db = openRegistry(file);
    assert.equal(schemaVersion(db), MIGRATIONS.length);
    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    assert.deepEqual(tables, TABLES);
    assert.equal((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
    assert.equal((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(file, "..")).mode & 0o777, 0o700);
    db.close();
  });

  it("re-opens cleanly: migrations are idempotent and data is kept", () => {
    const file = tempFile();
    const first = openRegistry(file);
    const before = schema(first);
    seedSession(first);
    first.close();
    for (let i = 0; i < 2; i++) {
      const again = openRegistry(file);
      assert.equal(schemaVersion(again), MIGRATIONS.length);
      assert.deepEqual(schema(again), before);
      assert.equal((again.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n, 1);
      again.close();
    }
  });

  it("migration 2 adds the transcript's step column to a baseline registry, keeping its rows", () => {
    const file = tempFile();
    const v1 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 1) });
    seedSession(v1);
    v1.close();
    const db = openRegistry(file);
    assert.equal(schemaVersion(db), MIGRATIONS.length);
    const cols = (
      db.prepare("SELECT name FROM pragma_table_info('transcript')").all() as Array<{ name: string }>
    ).map((c) => c.name);
    assert.equal(cols.at(-1), "step");
    assert.equal((db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n, 1);
    db.close();
  });

  it("migration 6 (T13) rebuilds jobs, job_runs and approvals on a v5 registry, keeping rows and rules", () => {
    const file = tempFile();
    const v5 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 5) });
    assert.equal(schemaVersion(v5), 5);
    seedSession(v5);
    v5.prepare(
      `INSERT INTO jobs (job_id, kind, label, schedule, timezone, task, destination_chat_id, session_id, status,
         created_at, updated_at) VALUES ('j1', 'timed', 'digest', '0 9 * * *', 'UTC', 'post it', 'lark:oncall',
         NULL, 'paused', ?, ?), ('f1', 'followup', 'check back', ?, 'UTC', 'look', 'lark:oncall', 's1', 'active', ?, ?)`,
    ).run(AT, AT, AT, AT, AT);
    v5.prepare(
      "INSERT INTO job_runs (job_id, slot, started_at, finished_at, outcome) VALUES ('j1', ?, ?, ?, 'posted')",
    ).run(AT, AT, AT);
    const action = memoryWriteAction({ scope: "persona", factId: "f", op: "create", text: "x" });
    v5.prepare(
      `INSERT INTO approvals (approval_id, kind, session_id, chat_id, reason, action, action_hash, outside_content,
         status, requested_at, expires_at, decided_at, decided_via) VALUES
         ('a1', 'memory_write', 's1', 'lark:oncall', 'r', ?, ?, 0, 'approved', ?, ?, ?, 'chat')`,
    ).run(JSON.stringify(action), actionHash(action), AT, AT, AT);
    // Main's v5 tables, so the rebuild is seen to leave them alone.
    v5.prepare(
      "INSERT INTO groups (chat_id, status, added_at, updated_at) VALUES ('lark:oncall', 'allowed', ?, ?)",
    ).run(AT, AT);
    v5.prepare(
      "INSERT INTO people_writes (at, person_id, diff, actor, session_id) VALUES (?, 'lark:ou_a', '+role', 'owner', 's1')",
    ).run(AT);
    const count = (db: Db, t: string) =>
      (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
    const before = Object.fromEntries(
      ["sessions", "jobs", "job_runs", "approvals", "groups", "people_writes"].map((t) => [t, count(v5, t)]),
    );
    v5.close();

    const db = openRegistry(file);
    assert.equal(schemaVersion(db), MIGRATIONS.length);
    for (const [t, n] of Object.entries(before)) assert.equal(count(db, t), n, t);
    assert.deepEqual(
      db
        .prepare("PRAGMA integrity_check")
        .all()
        .map((r) => ({ ...r })),
      [{ integrity_check: "ok" }],
    );
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    // New columns take their defaults; the old rows are as they were.
    assert.deepEqual(
      {
        ...(db
          .prepare(
            "SELECT status, posts, owner_set_up, failures, created_by, ended FROM jobs WHERE job_id = 'j1'",
          )
          .get() as object),
      },
      { status: "paused", posts: "changed", owner_set_up: 0, failures: 0, created_by: "fushid", ended: null },
    );
    assert.deepEqual(
      {
        ...(db
          .prepare("SELECT outcome, manual, session_id FROM job_runs WHERE job_id = 'j1'")
          .get() as object),
      },
      { outcome: "posted", manual: 0, session_id: null },
    );
    assert.ok(
      (db.prepare("SELECT name FROM pragma_table_info('sessions')").all() as Array<{ name: string }>).some(
        (c) => c.name === "job_id",
      ),
    );
    // job_runs still references the rebuilt jobs table.
    const fks = db.prepare(`SELECT "table" AS t FROM pragma_foreign_key_list('job_runs')`).all() as Array<{
      t: string;
    }>;
    assert.deepEqual(fks.map((r) => r.t).sort(), ["jobs", "sessions"]);
    assert.throws(
      () => db.prepare("INSERT INTO job_runs (job_id, slot, started_at) VALUES ('nope', ?, ?)").run(AT, AT),
      /FOREIGN KEY/,
    );
    // The approvals' rules came back with the rebuild, and `job` is a kind now.
    assert.throws(
      () => db.prepare("UPDATE approvals SET status = 'denied' WHERE approval_id = 'a1'").run(),
      /decided once/,
    );
    assert.throws(() => db.prepare("DELETE FROM approvals").run(), /approvals are kept/);
    const insertJobApproval = (id: string, act: string) =>
      db
        .prepare(
          `INSERT INTO approvals (approval_id, kind, session_id, chat_id, reason, action, action_hash,
             outside_content, requested_at, expires_at) VALUES (?, 'job', 's1', 'lark:oncall', 'r', ?, ?, 0, ?, ?)`,
        )
        .run(id, act, "0".repeat(64), AT, AT);
    insertJobApproval("a2", JSON.stringify({ kind: "job", label: "x" }));
    assert.throws(() => insertJobApproval("a3", "{}"), /CHECK/);
    // Main's v5 append-only rule on people_writes still holds.
    assert.throws(() => db.prepare("DELETE FROM people_writes").run(), /append-only/);
    db.close();
  });

  it("runs on a newer registry at or above its floor, and refuses one past it with the terminal restore", () => {
    // Since the schema floor (upgrade walkthrough §2.10): a newer registry is run on as it is while its floor
    // is at most what this fushid knows; past that it is refused, and nothing is changed.
    const ok = tempFile();
    openRegistry(ok).close();
    const bump = new DatabaseSync(ok);
    bump.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    bump.close();
    const db = openRegistry(ok);
    assert.equal(schemaVersion(db), MIGRATIONS.length + 1);
    db.close();
    for (const floor of [MIGRATIONS.length + 1, MIGRATIONS.length + 5]) {
      const file = tempFile();
      openRegistry(file).close();
      const raw = new DatabaseSync(file);
      raw.exec(`PRAGMA user_version = ${floor + 1}; UPDATE schema_compat SET floor = ${floor};`);
      raw.close();
      assert.throws(
        () => openRegistry(file),
        (err: unknown) =>
          err instanceof RegistryError &&
          err.message.includes(`schema floor ${floor}`) &&
          err.message.includes("tools/deploy-live.sh --restore") &&
          !/fresh one/.test(err.message),
      );
      const after = new DatabaseSync(file);
      assert.equal(schemaVersion(after), floor + 1);
      after.close();
    }
  });

  it("rolls a failed migration back whole", () => {
    const file = tempFile();
    const migrations = [
      { version: 1, sql: "CREATE TABLE a (x INTEGER) STRICT;" },
      { version: 2, sql: "CREATE TABLE b (x INTEGER) STRICT; INSERT INTO nope VALUES (1);" },
    ];
    assert.throws(() => openRegistry(file, { migrations }), RegistryError);
    const db = openRegistry(file, { migrations: migrations.slice(0, 1) });
    assert.equal(schemaVersion(db), 1);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'b'").get(), undefined);
    db.close();
  });

  it("refuses a loose registry folder", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "fushi-reg-")), "registry");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    assert.throws(() => openRegistry(join(dir, "fushi.sqlite")), RegistryError);
  });
});

describe("registry: constraints", () => {
  it("enforces foreign keys", () => {
    const db = openRegistry(tempFile());
    assert.throws(() =>
      db
        .prepare(
          "INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at) VALUES ('s', 'lark:c', 'missing', 'owner', ?, ?)",
        )
        .run(AT, AT),
    );
    db.close();
  });

  it("rejects UPDATE and DELETE on the audit log, topic log and memory writes", () => {
    const db = openRegistry(tempFile());
    db.prepare("INSERT INTO audit (at, actor, kind, decision) VALUES (?, 'fushid', 'k', 'd')").run(AT);
    db.prepare("INSERT INTO topics (topic_id, title, created_at, updated_at) VALUES ('t', 'T', ?, ?)").run(
      AT,
      AT,
    );
    db.prepare(
      "INSERT INTO topic_log (topic_id, at, kind, class, text, author) VALUES ('t', ?, 'fact', 'group_safe', 'x', 'lark:a')",
    ).run(AT);
    db.prepare(
      "INSERT INTO memory_writes (at, scope, fact_id, op, diff, actor) VALUES (?, 'persona', 'f', 'create', '+x', 'lark:o')",
    ).run(AT);
    for (const [table, col] of [
      ["audit", "decision"],
      ["topic_log", "text"],
      ["memory_writes", "diff"],
    ] as const) {
      assert.throws(() => db.exec(`UPDATE ${table} SET ${col} = 'changed'`), /append-only/);
      assert.throws(() => db.exec(`DELETE FROM ${table}`), /append-only/);
      assert.equal((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n, 1);
    }
    db.close();
  });

  it("keeps an approval's recorded action fixed and decides it once", () => {
    const db = openRegistry(tempFile());
    seedSession(db);
    db.prepare(
      `INSERT INTO approvals (approval_id, kind, session_id, chat_id, reason, action, action_hash, outside_content,
         requested_at, expires_at) VALUES ('a', 'risky_action', 's1', 'lark:oncall', 'r', '{"cmd":"x"}', ?, 0, ?, ?)`,
    ).run("a".repeat(64), AT, AT);
    assert.throws(() => db.exec(`UPDATE approvals SET action = '{"cmd":"y"}'`), /fixed/);
    assert.throws(() => db.exec(`UPDATE approvals SET action_hash = '${"b".repeat(64)}'`), /fixed/);
    db.prepare("UPDATE approvals SET status = 'approved', decided_at = ?, decided_via = 'console'").run(AT);
    assert.throws(() => db.exec("UPDATE approvals SET status = 'denied'"), /decided once/);
    assert.throws(() => db.exec("DELETE FROM approvals"), /kept/);
    db.close();
  });

  it("lets the outside-content mark only go up, and fixes a session's chat and profile", () => {
    const db = openRegistry(tempFile());
    seedSession(db);
    db.exec("UPDATE sessions SET outside_content = 1");
    assert.throws(() => db.exec("UPDATE sessions SET outside_content = 0"), /only goes up/);
    assert.throws(() => db.exec("UPDATE sessions SET profile = 'owner'"), /fixed/);
    db.close();
  });

  it("refuses a coding session without a brief", () => {
    const db = openRegistry(tempFile());
    seedSession(db);
    assert.throws(() =>
      db
        .prepare(
          "INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at) VALUES ('c', 'lark:dm', 'e-s1', 'coding', ?, ?)",
        )
        .run(AT, AT),
    );
    db.close();
  });
});

describe("registry: kill switch and fingerprint key", () => {
  it("starts not stopped and persists across re-open", () => {
    const file = tempFile();
    const db = openRegistry(file);
    assert.equal(isStopped(db), false);
    setStopped(db, true, "lark:owner", new Date(AT));
    db.close();

    const again = openRegistry(file);
    assert.deepEqual(killSwitchState(again), { stopped: true, changedAt: AT, changedBy: "lark:owner" });
    setStopped(again, false, "console");
    again.close();
    const third = openRegistry(file);
    assert.equal(isStopped(third), false);
    third.close();
  });

  it("generates the fingerprint key once and keeps it across re-open", () => {
    const file = tempFile();
    const db = openRegistry(file);
    const key = fingerprintKey(db);
    assert.equal(key.length, 32);
    assert.deepEqual(fingerprintKey(db), key);
    db.close();
    const again = openRegistry(file);
    assert.deepEqual(fingerprintKey(again), key);
    again.close();
    const other = openRegistry(tempFile());
    assert.notDeepEqual(fingerprintKey(other), key);
    other.close();
  });
});

describe("registry: stop flag and approvals", () => {
  it("has the stop flag and the stopped session status, not paused", () => {
    const db = openRegistry(tempFile());
    seedSession(db);
    assert.throws(() => db.exec("UPDATE daemon_state SET paused = 1"), /no such column/);
    db.exec("UPDATE sessions SET status = 'stopped'");
    assert.throws(() => db.exec("UPDATE sessions SET status = 'paused'"), /CHECK/);
    const columns = (db.prepare("PRAGMA table_info(approvals)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    assert.ok(columns.includes("resolved_reason"));
    db.close();
  });

  it("accepts a memory_write approval only with its target memory, fact and text", () => {
    const db = openRegistry(tempFile());
    seedSession(db);
    const insert = (id: string, action: unknown) =>
      db
        .prepare(
          `INSERT INTO approvals (approval_id, kind, session_id, chat_id, reason, action, action_hash, outside_content,
             requested_at, expires_at) VALUES (?, 'memory_write', 's1', 'lark:dm', 'outside content', ?, ?, 1, ?, ?)`,
        )
        .run(id, JSON.stringify(action), actionHash(action), AT, AT);
    const action = memoryWriteAction({
      scope: "persona",
      factId: "deploys",
      op: "create",
      text: "needs sign-off",
    });
    insert("m1", action);
    assert.equal(
      (db.prepare("SELECT kind FROM approvals WHERE approval_id = 'm1'").get() as { kind: string }).kind,
      "memory_write",
    );
    assert.throws(() => insert("m2", { kind: "memory_write", factId: "f", text: "t" }), /CHECK/);
    assert.throws(() => insert("m3", { ...action, scope: "owner" }), /CHECK/);
    assert.throws(() => insert("m4", { ...action, text: undefined }), /CHECK/);
    db.exec(
      `UPDATE approvals SET status = 'denied', decided_at = '${AT}', decided_via = 'console', resolved_reason = 'stopped'`,
    );
    db.close();
  });

  it("the memory_write hash covers the target memory and fact as well as the text", () => {
    const a = memoryWriteAction({ scope: "persona", factId: "f", op: "create", text: "t" });
    assert.notEqual(actionHash(a), actionHash({ ...a, scope: "repo:x" }));
    assert.notEqual(actionHash(a), actionHash({ ...a, factId: "g" }));
    assert.notEqual(actionHash(a), actionHash({ ...a, text: "u" }));
    assert.equal(
      actionHash(a),
      actionHash({ text: "t", op: "create", factId: "f", scope: "persona", kind: "memory_write" }),
    );
  });
});

describe("registry: idempotency records", () => {
  it("keeps the first record, reads only unexpired ones, prunes", () => {
    const db = openRegistry(tempFile());
    const t0 = new Date(AT);
    putIdempotency(db, "k1", "f".repeat(64), "daemon.stop", { ok: true, result: 1 }, t0);
    putIdempotency(db, "k1", "e".repeat(64), "daemon.stop", { ok: true, result: 2 }, t0);
    assert.deepEqual(getIdempotency(db, "k1", t0)?.outcome, { ok: true, result: 1 });
    assert.equal(getIdempotency(db, "k1", new Date(t0.getTime() + 1)), undefined);
    assert.equal(pruneIdempotency(db, new Date(t0.getTime() + 1)), 1);
    db.close();
  });
});

describe("registry: inbound queue", () => {
  const msg = (
    n: number,
    chatId = "lark:oncall",
    reason: "busy" | "arrived_while_stopped" = "arrived_while_stopped",
  ) => ({
    dedupId: `d${n}`,
    chatId,
    sender: "lark:u1",
    text: `message ${n}`,
    reason,
    receivedAt: new Date(Date.parse(AT) + n * 1000),
  });

  it("is persisted across re-open, in arrival order, once per dedup ID", () => {
    const file = tempFile();
    const db = openRegistry(file);
    assert.equal(enqueueInbound(db, msg(1)), 1);
    assert.equal(enqueueInbound(db, msg(2, "lark:dm")), 2);
    assert.equal(enqueueInbound(db, msg(1)), 1);
    const busy = enqueueInbound(db, msg(3, "lark:oncall", "busy"));
    db.close();

    const again = openRegistry(file);
    assert.deepEqual(
      listInbound(again, {}, 0, 10).map((m) => [m.queueId, m.reason, m.text]),
      [
        [1, "arrived_while_stopped", "message 1"],
        [2, "arrived_while_stopped", "message 2"],
        [busy, "busy", "message 3"],
      ],
    );
    assert.equal(countInbound(again, "arrived_while_stopped"), 2);
    assert.deepEqual(arrivedCounts(again), [
      { chatId: "lark:oncall", count: 1 },
      { chatId: "lark:dm", count: 1 },
    ]);
    assert.equal(resolveInbound(again, busy, "handled"), true);
    assert.equal(resolveInbound(again, busy, "handled"), false);
    again.close();
  });

  it("numbers the arrived-while-stopped list at a start; the pick handles some and skips the rest", () => {
    const db = openRegistry(tempFile());
    for (let i = 1; i <= 4; i++) enqueueInbound(db, msg(i));
    const list = openArrivedList(db, new Date(AT));
    assert.deepEqual(
      list.map((m) => [m.listNumber, m.text]),
      [
        [1, "message 1"],
        [2, "message 2"],
        [3, "message 3"],
        [4, "message 4"],
      ],
    );
    // Numbers are stable while the list is open.
    assert.deepEqual(
      openArrivedList(db).map((m) => m.listNumber),
      [1, 2, 3, 4],
    );
    const { handled, skipped } = pickArrived(db, [3, 1]);
    assert.deepEqual(
      handled.map((m) => m.text),
      ["message 1", "message 3"],
    );
    assert.equal(skipped, 2);
    assert.equal(countInbound(db, "arrived_while_stopped"), 0);
    db.close();
  });

  it("G13: a job run's own waiting turn never joins the away list; a stop drops it, other busy messages are listed", () => {
    const db = openRegistry(tempFile());
    enqueueInbound(db, msg(1, "lark:oncall", "busy"));
    const jobTurn = (slot: string, reason: "busy" | "arrived_while_stopped") => ({
      dedupId: `job:j1:${slot}`,
      chatId: "lark:oncall",
      sender: "fushid",
      text: '[scheduled run] Job j1 "Oncall handover"',
      reason,
      receivedAt: new Date(AT),
    });
    const busyRun = enqueueInbound(db, jobTurn("2026-11-16T01:30:00.000Z", "busy"));
    // One that got there another way is left out of the list and its counts as well.
    enqueueInbound(db, jobTurn("2026-11-17T01:30:00.000Z", "arrived_while_stopped"));
    // A person's message whose ID happens to look like one is still listed: only fushid's own count.
    enqueueInbound(db, { ...msg(2), dedupId: "job:lookalike" });
    assert.equal(requeueBusyAsStopped(db, new Date(AT)), 1);
    assert.deepEqual(
      { ...(db.prepare("SELECT status FROM inbound_queue WHERE queue_id = ?").get(busyRun) as object) },
      { status: "dropped" },
    );
    assert.deepEqual(
      openArrivedList(db, new Date(AT)).map((m) => [m.listNumber, m.sender, m.text]),
      [
        [1, "lark:u1", "message 1"],
        [2, "lark:u1", "message 2"],
      ],
    );
    assert.equal(countAway(db), 2);
    assert.deepEqual(arrivedCounts(db), [{ chatId: "lark:oncall", count: 2 }]);
    db.close();
  });

  it("skips an open list at the next stop or after 24 hours unanswered", () => {
    const db = openRegistry(tempFile());
    enqueueInbound(db, msg(1));
    openArrivedList(db, new Date(AT));
    assert.equal(expireArrivedList(db, new Date(Date.parse(AT) + 23 * 3600_000)), 0);
    assert.equal(expireArrivedList(db, new Date(Date.parse(AT) + 25 * 3600_000)), 1);
    enqueueInbound(db, msg(2));
    openArrivedList(db, new Date(AT));
    assert.equal(skipArrivedList(db), 1);
    assert.equal(countInbound(db), 0);
    db.close();
  });
});

describe("registry: protocol event log", () => {
  it("keeps seq rising across re-open and prunes beyond the retention window", () => {
    const file = tempFile();
    const db = openRegistry(file);
    assert.equal(headSeq(db), 0);
    assert.deepEqual(eventsSince(db, 0), { ok: true, events: [] });
    for (let i = 1; i <= 5; i++) assert.equal(appendEvent(db, "job.ran", { i }, new Date(AT), 3), i);
    db.close();

    const again = openRegistry(file);
    assert.equal(headSeq(again), 5);
    const replay = eventsSince(again, 3);
    assert.ok(replay.ok);
    assert.deepEqual(
      replay.events.map((e) => [e.seq, e.data]),
      [
        [4, { i: 4 }],
        [5, { i: 5 }],
      ],
    );
    assert.equal(eventsSince(again, 2).ok, true);
    // sinceSeq is exclusive: 2 replays 3..5; 1 needs the pruned 2; ahead of the head is out of range too.
    assert.deepEqual(eventsSince(again, 1), { ok: false, oldestSeq: 3, headSeq: 5 });
    assert.deepEqual(eventsSince(again, 9), { ok: false, oldestSeq: 3, headSeq: 5 });
    assert.deepEqual(eventsSince(again, 5), { ok: true, events: [] });
    assert.equal(appendEvent(again, "job.ran", {}, new Date(AT), 3), 6);
    again.close();
  });
});

describe("registry: chat adapter", () => {
  it("records sticker sightings once per message, with where and when", () => {
    const db = openRegistry(tempFile());
    const at = new Date(AT);
    const s = {
      stickerId: "lark:stk_1",
      chatId: "lark:oc_1",
      messageId: "lark:om_1",
      sender: "lark:on_1",
      at,
    };
    assert.equal(recordStickerSighting(db, s), true);
    assert.equal(recordStickerSighting(db, s), false);
    assert.equal(recordStickerSighting(db, { ...s, messageId: "lark:om_2", chatId: "lark:oc_2" }), true);
    assert.equal(stickerKnown(db, "lark:stk_1"), true);
    assert.equal(stickerKnown(db, "lark:stk_2"), false);
    assert.equal(listStickers(db)[0]?.timesSeen, 2);
    assert.deepEqual(
      stickerSightings(db, "lark:stk_1").map((x) => x.chatId),
      ["lark:oc_1", "lark:oc_2"],
    );
  });

  it("dedupes inbound events and prunes old dedup IDs", () => {
    const db = openRegistry(tempFile());
    assert.equal(markEventSeen(db, "lark:ev_1", new Date(AT)), true);
    assert.equal(markEventSeen(db, "lark:ev_1", new Date(AT)), false);
    assert.equal(pruneEventDedup(db, new Date(Date.parse(AT) + 8 * 86_400_000)), 1);
    assert.equal(markEventSeen(db, "lark:ev_1"), true);
  });

  it("keeps a card token fixed and usable once", () => {
    const db = openRegistry(tempFile());
    insertCardToken(db, {
      nonce: "b".repeat(32),
      purpose: "stop",
      refId: "s1",
      hash: "a".repeat(64),
      choices: ["stop"],
      chatId: "lark:oc_1",
      createdAt: AT,
      expiresAt: AT,
    });
    assert.throws(() => db.exec("UPDATE card_tokens SET hash = 'x'"), /fixed/);
    assert.equal(useCardToken(db, "b".repeat(32), "lark:on_owner", "stop", new Date(AT)), true);
    assert.equal(useCardToken(db, "b".repeat(32), "lark:on_owner", "stop", new Date(AT)), false);
    assert.throws(() => db.exec("UPDATE card_tokens SET used_at = 'x'"), /used once/);
    recordOwnMessage(db, { messageId: "lark:om_1", chatId: "lark:oc_1", form: "text", at: new Date(AT) });
    assert.deepEqual(ownMessage(db, "lark:om_1"), { chatId: "lark:oc_1", form: "text" });
  });
});

describe("registry: history read at start", () => {
  it("keeps the inbound queue's list, the arrived-while-down reason and chat cursors", () => {
    const db = openRegistry(tempFile());
    db.prepare(
      `INSERT INTO inbound_queue (dedup_id, chat_id, sender, text, reason, received_at, list_number, listed_at)
       VALUES ('d1', 'lark:oncall', 'lark:u1', 'hi', 'arrived_while_stopped', ?, 1, ?)`,
    ).run(AT, AT);
    const [row] = listInbound(db, {}, 0, 10);
    assert.deepEqual(
      { reason: row?.reason, alert: row?.alert, number: row?.listNumber, text: row?.text },
      { reason: "arrived_while_stopped", alert: false, number: 1, text: "hi" },
    );
    // New rows continue after the old IDs.
    assert.equal(
      enqueueInbound(db, {
        dedupId: "d2",
        chatId: "lark:oncall",
        sender: "lark:u1",
        text: "x",
        reason: "arrived_while_down",
        receivedAt: new Date(AT),
      }),
      2,
    );
    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO inbound_queue (dedup_id, chat_id, sender, text, reason, received_at, list_number, listed_at) VALUES ('b', 'c', 's', 't', 'busy', ?, 9, ?)",
          )
          .run(AT, AT),
      /CHECK/,
    );
    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO inbound_queue (dedup_id, chat_id, sender, text, reason, received_at) VALUES ('d3', 'c', 's', 't', 'later', ?)",
          )
          .run(AT),
      /CHECK/,
    );
    assert.deepEqual(listChatCursors(db), []);
    db.close();
  });

  it("moves a chat's cursor only forward", () => {
    const db = openRegistry(tempFile());
    const at = (s: number) => new Date(Date.parse(AT) + s * 1000);
    assert.equal(
      advanceChatCursor(db, { chatId: "lark:oc", chatKind: "group", messageId: "m2", at: at(2) }),
      true,
    );
    assert.equal(
      advanceChatCursor(db, { chatId: "lark:oc", chatKind: "group", messageId: "m1", at: at(1) }),
      false,
    );
    assert.equal(
      advanceChatCursor(db, { chatId: "lark:oc", chatKind: "group", messageId: "m3", at: at(3) }),
      true,
    );
    assert.deepEqual(
      { id: chatCursor(db, "lark:oc")?.lastMessageId, at: chatCursor(db, "lark:oc")?.lastMessageAt },
      { id: "m3", at: at(3).toISOString() },
    );
    db.close();
  });

  it("numbers the arrived-while-away list alerts first, then by when each was sent", () => {
    const db = openRegistry(tempFile());
    const q = (
      n: number,
      reason: "arrived_while_stopped" | "arrived_while_down",
      chatId: string,
      alert = false,
    ) =>
      enqueueInbound(db, {
        dedupId: `d${n}`,
        chatId,
        sender: "lark:u1",
        text: `message ${n}`,
        reason,
        alert,
        receivedAt: new Date(Date.parse(AT) + n * 1000),
      });
    q(3, "arrived_while_down", "lark:team");
    q(1, "arrived_while_down", "lark:team");
    q(4, "arrived_while_down", "lark:oncall", true);
    q(2, "arrived_while_stopped", "lark:oncall");
    enqueueInbound(db, {
      dedupId: "busy",
      chatId: "lark:team",
      sender: "lark:u1",
      text: "busy",
      reason: "busy",
      receivedAt: new Date(AT),
    });
    assert.equal(countAway(db), 4);
    assert.deepEqual(awayCounts(db), [
      { chatId: "lark:oncall", count: 2, alerts: 1, whileDown: 1 },
      { chatId: "lark:team", count: 2, alerts: 0, whileDown: 2 },
    ]);
    assert.deepEqual(
      openArrivedList(db, new Date(AT)).map((m) => [m.listNumber, m.text]),
      [
        [1, "message 4"],
        [2, "message 1"],
        [3, "message 2"],
        [4, "message 3"],
      ],
    );
    const { handled } = pickArrived(db, "all");
    assert.deepEqual(
      handled.map((m) => m.text),
      ["message 1", "message 2", "message 3", "message 4"],
    );
    db.close();
  });
});

describe("registry: controls card", () => {
  it("keeps card tokens and own messages, allows the controls purpose and form", () => {
    const db = openRegistry(tempFile());
    insertCardToken(db, {
      nonce: "a".repeat(32),
      purpose: "stop",
      refId: "s1",
      hash: "b".repeat(64),
      choices: ["stop"],
      chatId: "lark:oc_1",
      createdAt: AT,
      expiresAt: AT,
    });
    recordOwnMessage(db, { messageId: "lark:om_1", chatId: "lark:oc_1", form: "status", at: new Date(AT) });
    assert.equal(getCardToken(db, "a".repeat(32))?.purpose, "stop");
    assert.deepEqual(ownMessage(db, "lark:om_1"), { chatId: "lark:oc_1", form: "status" });
    insertCardToken(db, {
      nonce: "c".repeat(32),
      purpose: "controls",
      refId: "fushi",
      hash: "d".repeat(64),
      choices: ["stop"],
      chatId: "lark:oc_dm",
      createdAt: AT,
      expiresAt: AT,
    });
    recordOwnMessage(db, {
      messageId: "lark:om_2",
      chatId: "lark:oc_dm",
      form: "controls",
      at: new Date(AT),
    });
    assert.throws(() => db.exec("UPDATE card_tokens SET hash = 'x'"), /fixed/);
    assert.equal(controlsCard(db), undefined);
    recordControlsCard(db, {
      personId: "lark:owner",
      chatId: "lark:oc_dm",
      messageId: "lark:om_2",
      shown: "running",
      at: new Date(AT),
    });
    assert.equal(controlsCard(db)?.messageId, "lark:om_2");
    assert.equal(controlsCard(db)?.pinned, false);
  });
});

describe("registry: controls card placement", () => {
  it("starts a recorded card unplaced and records what holds a card", () => {
    const db = openRegistry(tempFile());
    db.prepare(
      `INSERT INTO controls_card (id, person_id, chat_id, message_id, posted_at, pinned, shown, updated_at)
       VALUES (1, 'lark:owner', 'lark:oc_dm', 'lark:om_1', ?, 1, 'x', ?)`,
    ).run(AT, AT);
    assert.deepEqual(
      [controlsCard(db)?.messageId, controlsCard(db)?.pinned, controlsCard(db)?.placement],
      ["lark:om_1", true, "none"],
    );
    setControlsCardPlacement(db, "lark:om_1", "top_notice", new Date(AT));
    assert.deepEqual([controlsCard(db)?.placement, controlsCard(db)?.pinned], ["top_notice", true]);
    // Another message's placement changes nothing; a new card starts unplaced.
    setControlsCardPlacement(db, "lark:om_other", "pin", new Date(AT));
    assert.equal(controlsCard(db)?.placement, "top_notice");
    recordControlsCard(db, {
      personId: "lark:owner",
      chatId: "lark:oc_dm",
      messageId: "lark:om_2",
      shown: "x",
      at: new Date(AT),
    });
    assert.deepEqual([controlsCard(db)?.placement, controlsCard(db)?.pinned], ["none", false]);
    setControlsCardPlacement(db, "lark:om_2", "pin", new Date(AT));
    assert.deepEqual([controlsCard(db)?.placement, controlsCard(db)?.pinned], ["pin", true]);
    assert.throws(() => db.exec("UPDATE controls_card SET placement = 'banner'"), /CHECK/);
  });
});

// The baseline (migration 1) is the pre-release migrations v1-v13 squashed: it must build exactly the schema
// applying them in order built, compared object by object after normalising the SQL text.
describe("registry: squashed baseline", () => {
  /** Applies the legacy sequence the way the old migrator did (foreign keys off around a rebuild). */
  function legacyDb(count = LEGACY_MIGRATIONS.length): DatabaseSync {
    const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
    for (const m of LEGACY_MIGRATIONS.slice(0, count)) {
      if (m.rebuildsReferencedTable) db.exec("PRAGMA foreign_keys = OFF");
      db.exec("BEGIN IMMEDIATE");
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec("COMMIT");
      if (m.rebuildsReferencedTable) db.exec("PRAGMA foreign_keys = ON");
    }
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    return db;
  }

  /**
   * SQL text as tokens: comments and whitespace dropped, quoted identifiers unquoted (SQLite quotes a table
   * name when it renames one), string literals and everything else kept exactly.
   */
  function normalizeSql(sql: string | null): string | null {
    if (sql === null) return null;
    const token =
      /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"((?:[^"]|"")*)"|[A-Za-z_][A-Za-z0-9_]*|\d+|<>|<=|>=|!=|==|\|\||\S/y;
    const out: string[] = [];
    while (token.lastIndex < sql.length) {
      const at = token.lastIndex;
      const m = token.exec(sql);
      assert.ok(m, `cannot tokenise SQL at ${at}: ${sql.slice(at, at + 20)}`);
      const t = m[0];
      if (/^\s/.test(t) || t.startsWith("--") || t.startsWith("/*")) continue;
      out.push(m[1] !== undefined ? m[1].replaceAll('""', '"') : t);
    }
    return out.join(" ");
  }

  const rows = (db: DatabaseSync, sql: string, ...params: string[]) =>
    db
      .prepare(sql)
      .all(...params)
      .map((r) => ({ ...r }));

  /** Everything that defines the schema, plus the rows a fresh registry starts with. */
  function snapshot(db: DatabaseSync) {
    const master = (
      db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all() as Array<{
        type: string;
        name: string;
        tbl_name: string;
        sql: string | null;
      }>
    ).map((r) => ({ type: r.type, name: r.name, table: r.tbl_name, sql: normalizeSql(r.sql) }));
    const tables = master.filter((r) => r.type === "table").map((r) => r.name);
    const indexes = master.filter((r) => r.type === "index").map((r) => r.name);
    return {
      master,
      tableList: rows(
        db,
        "SELECT name, type, ncol, wr, strict FROM pragma_table_list WHERE schema = 'main' ORDER BY name",
      ),
      tables: Object.fromEntries(
        tables.map((t) => [
          t,
          {
            columns: rows(db, "SELECT * FROM pragma_table_xinfo(?)", t),
            indexes: rows(db, "SELECT * FROM pragma_index_list(?) ORDER BY name", t),
            foreignKeys: rows(db, "SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq", t),
            // A zero-row INSERT ... SELECT into an AUTOINCREMENT table (the legacy rebuilds) leaves a
            // sqlite_sequence row at 0, which means the same as no row: the next ID is 1 either way.
            data: rows(
              db,
              `SELECT * FROM "${t}" ${t === "sqlite_sequence" ? "WHERE seq > 0 " : ""}ORDER BY 1`,
            ),
          },
        ]),
      ),
      indexColumns: Object.fromEntries(
        indexes.map((i) => [i, rows(db, "SELECT * FROM pragma_index_xinfo(?)", i)]),
      ),
    };
  }

  it("builds exactly the schema of applying v1-v13 in order", () => {
    const legacy = legacyDb();
    const baseline = openRegistry(tempFile(), { migrations: MIGRATIONS.slice(0, 1) });
    assert.equal(LEGACY_MIGRATIONS.length, 13);
    assert.equal(schemaVersion(baseline), 1);
    const want = snapshot(legacy);
    const got = snapshot(baseline);
    // Migration 3 added `sticker_cards`, migration 5 the owner commands' tables, migration 6 (T13) the login
    // tables, migration 7 `sticker_writes`, migration 8 (T11) the topics', migration 9 (T14) the marks,
    // migration 10 (T12) `worktrees`, migration 11 (skills and packs) the offers, checks and fingerprints,
    // migration 12 (T5) `alert_poll_cursors`, migration 13 (T19) `metrics_cards`, migration 14 (T17)
    // `eval_cards`, migration 17 (repo clones) `repo_clones`, migration 19 (upgrades) the floor, the upgrades
    // and the release tags, migration 20 the owner sessions' write grants.
    const later = [
      "sticker_cards",
      "groups",
      "stop_lines",
      "command_messages",
      "command_lists",
      "people_writes",
      "topic_anchors",
      "topic_relations",
      "topic_merges",
      "topic_notices",
      "topic_cards",
      "pending_shares",
      "tool_logins",
      "tool_logins_unrecorded_notice",
      "sticker_writes",
      "knowledge_reads",
      "knowledge_carried",
      "worktrees",
      "skill_offers",
      "skill_checks",
      "tool_fingerprints",
      "alert_poll_cursors",
      "metrics_cards",
      "eval_cards",
      "repo_clones",
      "schema_compat",
      "upgrades",
      "write_grant_requests",
      "write_grants",
      "release_tags",
      // Migration 24: knowledge read from repos.
      "knowledge_ref_files",
      "knowledge_ref_notices",
      "knowledge_class_overrides",
      "session_service_hints",
      // Migration 33: tools' health.
      "tool_health",
      // Migration 34: each chat's floor at its last `/fushi new`.
      "chat_floors",
      // Migration 35: the owner's Trust this cards.
      "trust_cards",
      // Migration 37: the links a conversation knows.
      "session_links",
    ];
    assert.deepEqual(
      Object.keys(got.tables).sort(),
      [...TABLES.filter((t) => !later.includes(t)), "sqlite_sequence"].sort(),
    );
    // Object by object first, so a mismatch names what differs.
    assert.deepEqual(
      got.master.map((r) => `${r.type} ${r.name}`),
      want.master.map((r) => `${r.type} ${r.name}`),
    );
    for (const [i, r] of want.master.entries()) assert.deepEqual(got.master[i], r, `${r.type} ${r.name}`);
    for (const [t, info] of Object.entries(want.tables)) assert.deepEqual(got.tables[t], info, `table ${t}`);
    for (const [i, cols] of Object.entries(want.indexColumns))
      assert.deepEqual(got.indexColumns[i], cols, `index ${i}`);
    assert.deepEqual(got, want);
    legacy.close();
    baseline.close();
  });

  it("would notice a difference: the baseline doesn't match v1-v12", () => {
    const legacy = legacyDb(12);
    const baseline = openRegistry(tempFile(), { migrations: MIGRATIONS.slice(0, 1) });
    assert.notDeepEqual(snapshot(baseline), snapshot(legacy));
    legacy.close();
    baseline.close();
  });
});

describe("registry migration 15 (follow-ups §2.7)", () => {
  it("keeps a v14 registry's inbound rows; adds the taken columns, the reason `taken` and the turn counter", () => {
    const file = join(mkdtempSync(join(tmpdir(), "fushi-v15-")), "fushi.sqlite");
    const v14 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 14) });
    const at = new Date("2026-11-16T10:00:00.000Z");
    enqueueInbound(v14, {
      dedupId: "d1",
      chatId: "lark:c",
      sender: "s",
      text: "t",
      reason: "busy",
      receivedAt: at,
    });
    assert.throws(() =>
      v14
        .prepare(
          "INSERT INTO inbound_queue (dedup_id, chat_id, sender, text, reason, received_at) VALUES ('d2', 'c', 's', 't', 'taken', ?)",
        )
        .run(at.toISOString()),
    );
    v14.close();
    const db = openRegistry(file, { migrations: MIGRATIONS.slice(0, 15) });
    assert.equal(schemaVersion(db), 15);
    assert.deepEqual(
      {
        ...(db
          .prepare("SELECT dedup_id, reason, taken_by, taken_at, restarted FROM inbound_queue")
          .get() as object),
      },
      { dedup_id: "d1", reason: "busy", taken_by: null, taken_at: null, restarted: 0 },
    );
    // A `taken` row names its session; a taken row says when.
    assert.throws(() =>
      db
        .prepare(
          "INSERT INTO inbound_queue (dedup_id, chat_id, sender, text, reason, received_at) VALUES ('d3', 'c', 's', 't', 'taken', ?)",
        )
        .run(at.toISOString()),
    );
    assert.throws(() =>
      db
        .prepare(
          "INSERT INTO inbound_queue (dedup_id, chat_id, sender, text, reason, received_at, taken_by) VALUES ('d4', 'c', 's', 't', 'busy', ?, 's1:1')",
        )
        .run(at.toISOString()),
    );
    assert.equal(countInbound(db, "busy"), 1);
    db.close();
    // Migration 16: a follow-up's uuid and when it was read.
    const v16 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 16) });
    assert.equal(schemaVersion(v16), 16);
    assert.deepEqual(
      { ...(v16.prepare("SELECT uuid, seen_at FROM inbound_queue WHERE dedup_id = 'd1'").get() as object) },
      { uuid: null, seen_at: null },
    );
    v16.close();
    // Migration 17 (repo clones): the clone rows, a worktree's layout and keep ref, the `repos` card purpose.
    const v17 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 17) });
    assert.equal(schemaVersion(v17), 17);
    const cols = (
      v17.prepare("SELECT name FROM pragma_table_info('worktrees')").all() as Array<{ name: string }>
    ).map((c) => c.name);
    assert.deepEqual(cols.slice(-2), ["layout", "keep_ref"]);
    v17
      .prepare(
        "INSERT INTO repo_clones (repo_id, remote, path, state, created_at) VALUES ('mono', 'git@code.example.com:p/mono.git', '/x', 'waiting', ?)",
      )
      .run(at.toISOString());
    assert.throws(() => v17.prepare("UPDATE repo_clones SET state = 'gone'").run());
    v17
      .prepare(
        `INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at)
           VALUES (?, 'repos', 'delete:mono', ?, '[]', 'c', ?, ?)`,
      )
      .run("n".repeat(32), "h".repeat(64), at.toISOString(), at.toISOString());
    v17.close();
    // Migration 18 (setup): where a tree's setup stands, and fushid's JSON note of the run.
    const v18 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 18) });
    assert.equal(schemaVersion(v18), 18);
    const cols18 = (
      v18.prepare("SELECT name FROM pragma_table_info('worktrees')").all() as Array<{ name: string }>
    ).map((c) => c.name);
    assert.deepEqual(cols18.slice(-2), ["setup_status", "setup_note"]);
    const sql = (
      v18.prepare("SELECT sql FROM sqlite_schema WHERE name = 'worktrees'").get() as { sql: string }
    ).sql;
    assert.match(sql, /setup_status IN \('running', 'waiting', 'ok', 'skipped', 'none'\)/);
    assert.match(sql, /json_valid\(setup_note\)/);
    v18.close();
  });
});

// Upgrade walkthrough §2.9: a clean shutdown keeps a turn's rows; a scheduled turn's are resolved.
describe("registry migration 38 (owner decision 2026-12-15)", () => {
  it("records the release a session last ran on; a session from before it has none", () => {
    const file = join(mkdtempSync(join(tmpdir(), "fushi-v38-")), "fushi.sqlite");
    const v37 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 37) });
    const at = new Date("2026-12-14T09:39:00.000Z");
    createEpisode(v37, { episodeId: "e1", chatId: "lark:dm", label: "main", origin: "message", at });
    insertSession(v37, {
      sessionId: "s1",
      chatId: "lark:dm",
      episodeId: "e1",
      profile: "owner",
      model: "m",
      cwd: "/tmp",
      dial: "relaxed",
      at,
    });
    v37.close();
    const db = openRegistry(file, { migrations: MIGRATIONS.slice(0, 38) });
    assert.equal(schemaVersion(db), 38);
    assert.equal(sessionVersion(db, "s1"), undefined, "it ran on a release before the column");
    setSessionVersion(db, "s1", "v0.3.45");
    assert.equal(sessionVersion(db, "s1"), "v0.3.45");
    assert.equal(getSession(db, "s1")?.sessionId, "s1", "the session row reads as before");
    assert.equal(sessionVersion(db, "nobody"), undefined);
    db.close();
  });
});

describe("registry: rows kept at a clean shutdown", () => {
  it("held rows come back uncounted; scheduled ones are resolved; a crash counts once, a second drops", () => {
    const db = openRegistry(tempFile());
    seedSession(db);
    const at = new Date(AT);
    const msg = (dedupId: string, sender = "lark:owner") => ({
      dedupId,
      chatId: "lark:c",
      sessionId: "s1",
      sender,
      text: dedupId,
      receivedAt: at,
    });
    enqueueTaken(db, msg("owner-1"), "s1:1", at);
    enqueueTaken(db, msg("job:j1:2026-11-17T08:00:00.000Z", "fushid"), "s1:1", at);
    enqueueTaken(db, msg("followup:j2", "fushid"), "s1:1", at);
    assert.deepEqual(holdTakenAtShutdown(db, "s1:1", at), { held: 1, resolved: 2 });
    const r1 = releaseTakenAtStart(db, at);
    assert.deepEqual([r1.back, r1.backShutdown, r1.dropped, r1.crashedTwice.length], [1, 1, 0, 0]);
    const row = listInbound(db, { reason: "busy" }, 0, 10)[0];
    assert.deepEqual([row?.restarted, row?.restartedBy, row?.heldAtShutdown], [false, "shutdown", undefined]);
    // Taken again; this turn crashes: back once, counted; taken again, crashes again: dropped.
    takeInbound(db, row?.queueId as number, "s1:2", at);
    assert.equal(releaseTakenAtStart(db, at).back, 1);
    takeInbound(db, row?.queueId as number, "s1:3", at);
    const r3 = releaseTakenAtStart(db, at);
    assert.deepEqual([r3.back, r3.dropped, r3.crashedTwice.map((q) => q.dedupId)], [0, 1, ["owner-1"]]);
    // A job run's turn at a shutdown: all its rows resolved.
    enqueueTaken(db, msg("owner-2"), "s1:4", at);
    assert.deepEqual(holdTakenAtShutdown(db, "s1:4", at, true), { held: 0, resolved: 1 });
    db.close();
  });
});
