// The schema rule (upgrade walkthrough §2.10): from migration 19 on, a migration not marked `contract` is
// additive, so the previous release can still run on what it leaves; a contract step raises the floor, and
// the floor never passes the previous release's schema. Also the floor at opening, the backup taken before
// a migration, and `inspectRegistry` (`fushid --check --json`).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { resolvePaths } from "../src/core/config/load.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import {
  codeFloor,
  getCardToken,
  inspectRegistry,
  MIGRATIONS,
  type Migration,
  type OpenEvent,
  openRegistry,
  outboxByKey,
  RegistryError,
  schemaFloor,
  schemaVersion,
} from "../src/core/registry/index.ts";
import { checkJson } from "../src/daemon/config.ts";
import { BUILT_IN } from "../src/daemon/modules.ts";

/** The first migration the rule applies to: 1-18 are history (some were destructive). */
const FIRST_RULED = 19;
/** v0.1.0's schema: the release before floors, whose tag message carries no schema. */
const PRE_FLOOR_SCHEMA = 18;
const ROOT = resolve(import.meta.dirname, "..");

const tempDir = () => mkdtempSync(join(tmpdir(), "fushi-schema-"));

interface Column {
  type: string;
  notnull: number;
  dflt: string | null;
  pk: number;
}

/** Every table's columns, and its CREATE text. */
function shape(db: DatabaseSync): Map<string, { sql: string; columns: Map<string, Column> }> {
  const out = new Map<string, { sql: string; columns: Map<string, Column> }>();
  const tables = db
    .prepare(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string; sql: string }>;
  for (const t of tables) {
    const cols = new Map<string, Column>();
    for (const c of db.prepare("SELECT * FROM pragma_table_info(?)").all(t.name) as unknown as Array<
      Column & { name: string }
    >)
      cols.set(c.name, { type: c.type, notnull: c.notnull, dflt: c.dflt, pk: c.pk });
    out.set(t.name, { sql: t.sql, columns: cols });
  }
  return out;
}

/** Each `IN ('a', 'b', …)` list of string literals in a CREATE text. */
function inLists(sql: string): string[][] {
  const lists: string[][] = [];
  for (const m of sql.matchAll(/\bIN\s*\(((?:\s*'(?:[^']|'')*'\s*,?)+)\)/gi))
    lists.push([...(m[1] as string).matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1] as string));
  return lists;
}

function migrated(count: number, list: readonly Migration[] = MIGRATIONS): DatabaseSync {
  const dir = tempDir();
  openRegistry(join(dir, "r.sqlite"), { migrations: list.slice(0, count) }).close();
  return new DatabaseSync(join(dir, "r.sqlite"));
}

const norm = (sql: string | null) => (sql ?? "").replace(/\s+/g, " ").replace(/"/g, "").trim();

/** Each CHECK (...) expression of a CREATE text, its parentheses balanced. */
function checks(sql: string): string[] {
  const out: string[] = [];
  const re = /\bCHECK\s*\(/gi;
  for (let m = re.exec(sql); m; m = re.exec(sql)) {
    let depth = 1;
    let i = m.index + m[0].length;
    let quote = false;
    for (; i < sql.length && depth > 0; i++) {
      const ch = sql[i];
      if (ch === "'") quote = !quote;
      else if (!quote && ch === "(") depth++;
      else if (!quote && ch === ")") depth--;
    }
    out.push(norm(sql.slice(m.index + m[0].length, i - 1)));
  }
  return out;
}

/** What else a table has: its indexes, triggers, foreign keys and options, by name or as text. */
function extras(
  db: DatabaseSync,
  table: string,
): { indexes: Map<string, string>; triggers: Map<string, string>; fks: string[]; strict: number } {
  const rows = db
    .prepare("SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = ? AND type IN ('index', 'trigger')")
    .all(table) as Array<{ type: string; name: string; sql: string | null }>;
  const indexes = new Map<string, string>();
  const triggers = new Map<string, string>();
  for (const r of rows) {
    if (r.name.startsWith("sqlite_autoindex")) continue;
    (r.type === "index" ? indexes : triggers).set(
      r.name,
      norm(r.sql).replace(new RegExp(`\\b${table}_v\\d+\\b`, "g"), table),
    );
  }
  const fks = (
    db.prepare("SELECT * FROM pragma_foreign_key_list(?)").all(table) as Array<Record<string, unknown>>
  )
    .map((f) => `${f.from}→${f.table}.${f.to} ${f.on_update}/${f.on_delete}`)
    .sort();
  const t = db.prepare("SELECT strict FROM pragma_table_list WHERE name = ?").get(table) as
    | { strict: number }
    | undefined;
  return { indexes, triggers, fks, strict: t?.strict ?? 0 };
}

/** Additive problems of `m` against the schema before it (empty: additive). */
function additiveProblems(m: Migration, list: readonly Migration[] = MIGRATIONS): string[] {
  const beforeDb = migrated(m.version - 1, list);
  const afterDb = migrated(m.version, list);
  const before = shape(beforeDb);
  const after = shape(afterDb);
  const problems: string[] = [];
  for (const table of before.keys()) {
    if (!after.has(table)) continue;
    const b = extras(beforeDb, table);
    const a = extras(afterDb, table);
    for (const [name, sql] of b.indexes)
      if (a.indexes.get(name) !== sql)
        problems.push(`${table}: index ${name} ${a.indexes.has(name) ? "changed" : "is gone"}`);
    for (const [name, sql] of b.triggers)
      if (a.triggers.get(name) !== sql)
        problems.push(`${table}: trigger ${name} ${a.triggers.has(name) ? "changed" : "is gone"}`);
    for (const fk of b.fks) if (!a.fks.includes(fk)) problems.push(`${table}: foreign key ${fk} is gone`);
    if (a.strict !== b.strict) problems.push(`${table}: STRICT changed`);
  }
  beforeDb.close();
  afterDb.close();
  for (const [table, b] of before) {
    const a = after.get(table);
    if (!a) {
      problems.push(`table ${table} is gone`);
      continue;
    }
    for (const [col, c] of b.columns) {
      const n = a.columns.get(col);
      if (!n) problems.push(`${table}.${col} is gone`);
      else if (n.type !== c.type) problems.push(`${table}.${col} changed type ${c.type} → ${n.type}`);
      else if (n.notnull > c.notnull && n.dflt === null) problems.push(`${table}.${col} became NOT NULL`);
    }
    for (const [col, n] of a.columns)
      if (!b.columns.has(col) && n.notnull === 1 && n.dflt === null && n.pk === 0)
        problems.push(`${table}.${col} is new, NOT NULL and has no default`);
    const newLists = inLists(a.sql);
    for (const list of inLists(b.sql))
      if (!newLists.some((l) => list.every((v) => l.includes(v))))
        problems.push(`${table}: the CHECK list (${list.join(", ")}) lost a value`);
    // Every other CHECK stays exactly as it was (one with an IN list may only grow, above).
    const newChecks = checks(a.sql);
    for (const c of checks(b.sql))
      if (!/\bIN\s*\(/i.test(c) && !newChecks.includes(c))
        problems.push(`${table}: CHECK (${c}) changed or is gone`);
  }
  return problems;
}

async function run(argv: string[]): Promise<string | undefined> {
  const r = await spawnProcess(argv, {
    env: { kind: "allowlist" },
    secrets: new Map(),
    timeoutMs: 30_000,
    capture: { bytes: 4_000_000 },
  });
  return r.exitCode === 0 ? r.stdout.text : undefined;
}

/**
 * The newest release tag reachable from HEAD: its schema from its message (v0.1.0's carries none: 18), and
 * whether its registry code reads a floor. Undefined without tags (a shallow CI checkout).
 */
async function previousRelease(): Promise<{ tag: string; schema: number; floorAware: boolean } | undefined> {
  // Plain vX.Y.Z releases only (a pre-release isn't one); the newest reachable from HEAD.
  const tags = (
    (await run(["git", "-C", ROOT, "tag", "--merged", "HEAD", "-l", "v*", "--sort=-v:refname"])) ?? ""
  )
    .split("\n")
    .map((x) => x.trim())
    .filter((x) => /^v\d+\.\d+\.\d+$/.test(x));
  const tag = tags[0];
  if (!tag) return undefined;
  const message = (await run(["git", "-C", ROOT, "tag", "-l", "--format=%(contents)", tag])) ?? "";
  const schema = Number(message.match(/\bschema (\d+)/)?.[1] ?? PRE_FLOOR_SCHEMA);
  const migrations = await run(["git", "-C", ROOT, "show", `${tag}:src/core/registry/migrations.ts`]);
  return { tag, schema, floorAware: migrations?.includes("codeFloor") === true };
}

describe("schema compat: the rule from migration 19 on", () => {
  it("every migration from 19 has a kind and a name; a contract step raises the floor; expand steps don't set one", () => {
    let floor: number | undefined;
    for (const m of MIGRATIONS) {
      if (m.version < FIRST_RULED) {
        assert.equal(m.kind, undefined, `migration ${m.version} is history: no kind`);
        assert.equal(m.floor, undefined, `migration ${m.version} is history: no floor`);
        continue;
      }
      assert.ok(m.kind === "expand" || m.kind === "contract", `migration ${m.version} needs a kind`);
      assert.ok(m.name && m.name.length <= 80, `migration ${m.version} needs a short name`);
      if (m.version === FIRST_RULED) {
        assert.equal(
          m.floor,
          PRE_FLOOR_SCHEMA,
          "migration 19 starts the floor at the last schema before floors",
        );
      } else if (m.kind === "contract") {
        assert.ok(
          m.floor !== undefined && floor !== undefined && m.floor > floor,
          `contract ${m.version} must raise the floor`,
        );
        assert.ok(m.floor < m.version, `contract ${m.version}: its floor must be an earlier schema`);
      } else assert.equal(m.floor, undefined, `expand ${m.version} leaves the floor alone`);
      if (m.floor !== undefined) floor = m.floor;
    }
    assert.equal(codeFloor(MIGRATIONS), floor);
  });

  for (const m of MIGRATIONS.filter((x) => x.version >= FIRST_RULED && x.kind !== "contract")) {
    it(`migration ${m.version} (${m.kind}) is additive: tables and columns survive, CHECK lists only grow`, () => {
      assert.deepEqual(additiveProblems(m), []);
    });
  }

  it("the additive check catches a dropped trigger, a lost index, a narrowed CHECK and a lost STRICT", () => {
    const n = MIGRATIONS.length;
    const bad = (sql: string): Migration => ({ version: n + 1, sql, kind: "expand", name: "bad" });
    const withBad = (m: Migration) => additiveProblems(m, [...MIGRATIONS, m]);
    assert.match(
      withBad(bad("DROP TRIGGER approvals_no_delete;")).join("; "),
      /trigger approvals_no_delete is gone/,
    );
    assert.match(withBad(bad("DROP INDEX approvals_status;")).join("; "), /index approvals_status is gone/);
    assert.match(
      withBad(
        bad(`CREATE TABLE schema_compat_x (id INTEGER PRIMARY KEY CHECK (id = 1), floor INTEGER NOT NULL CHECK (floor >= 5)) STRICT;
             INSERT INTO schema_compat_x SELECT * FROM schema_compat; DROP TABLE schema_compat;
             ALTER TABLE schema_compat_x RENAME TO schema_compat;`),
      ).join("; "),
      /schema_compat: CHECK \(floor >= 1\) changed or is gone/,
    );
    assert.match(
      withBad(
        bad(`CREATE TABLE release_tags_x (tag TEXT PRIMARY KEY, commit_sha TEXT NOT NULL CHECK (length(commit_sha) = 40),
             first_seen_at TEXT NOT NULL, moved_to TEXT, moved_seen_at TEXT);
             INSERT INTO release_tags_x SELECT * FROM release_tags; DROP TABLE release_tags;
             ALTER TABLE release_tags_x RENAME TO release_tags;`),
      ).join("; "),
      /release_tags: STRICT changed/,
    );
  });

  it("the floor never passes the previous release's schema, so a trial that doesn't confirm falls back safely", async () => {
    const prevSchema = (await previousRelease())?.schema ?? PRE_FLOOR_SCHEMA;
    const floor = codeFloor(MIGRATIONS) ?? 0;
    assert.ok(floor <= prevSchema, `floor ${floor} > previous release's schema ${prevSchema}`);
  });

  it("the previous release's registry code opens a registry this code migrated, and reads and writes it", async (t) => {
    // The seed is this code's own rows: it must hold here first.
    const probe = openRegistry(join(tempDir(), "r.sqlite"));
    seedRows(probe);
    probe.close();
    const prev = await previousRelease();
    if (!prev?.floorAware) {
      // v0.1.0 predates floors and refuses any newer registry: going back to it is a terminal restore.
      t.skip("no floor-aware release tag reachable from HEAD (v0.1.0 predates floors)");
      return;
    }
    const dir = tempDir();
    const old = join(dir, "old");
    mkdirSync(old);
    const out = await run([
      "sh",
      "-c",
      // The whole source and protocol of that release (its registry imports both), on this checkout's deps.
      `git -C "$1" archive "$2" src protocol package.json | tar -x -C "$3" && ln -s "$1/node_modules" "$3/node_modules"`,
      "sh",
      ROOT,
      prev.tag,
      old,
    ]);
    assert.notEqual(out, undefined, `git archive ${prev.tag}`);
    const file = join(dir, "r.sqlite");
    const seeded = openRegistry(file);
    seedRows(seeded);
    seeded.close();
    const mod = (await import(join(old, "src/core/registry/index.ts"))) as Record<string, unknown> & {
      openRegistry: (f: string) => DatabaseSync;
    };
    const db = mod.openRegistry(file);
    assert.equal(schemaVersion(db), MIGRATIONS.length);
    // Its own reads over rows this code wrote, the new enum values among them.
    for (const [fn, args] of [
      ["listInbound", [{}, 0, 100]],
      ["listInbound", [{ status: "queued" }, 0, 100]],
      ["getCardToken", ["n".repeat(32)]],
      ["countAway", []],
    ] as const) {
      const f = mod[fn];
      if (typeof f === "function") (f as (...a: unknown[]) => unknown)(db, ...args);
    }
    // Its own writes over the migrated registry: rows inserted and updated through its registry functions
    // (inbound, card tokens, outbox) and its approvals store, as it would after a trial falls back to it.
    const call = (fn: string, ...args: unknown[]): unknown => {
      const f = mod[fn];
      assert.equal(typeof f, "function", `${prev.tag}'s registry has ${fn}`);
      return (f as (...a: unknown[]) => unknown)(db, ...args);
    };
    const at = new Date("2026-11-18T11:00:00.000Z");
    const later = new Date("2026-11-19T11:00:00.000Z").toISOString();
    const message = (dedupId: string) => ({
      dedupId,
      chatId: "lark:c",
      sessionId: "s1",
      sender: "o",
      text: "t",
      reason: "busy",
      receivedAt: at,
    });
    // The inbound queue: a turn taken and held at a clean shutdown, one finished, then the start's release,
    // which also comes over the row this code held (restarted_by, held_at_shutdown).
    const held = call("enqueueInbound", message("old-d2")) as number;
    assert.equal(call("takeInbound", held, "s1:2", at), true);
    call("holdTakenAtShutdown", "s1:2", at, false);
    const done = call("enqueueInbound", message("old-d3")) as number;
    call("takeInbound", done, "s1:3", at);
    call("finishTaken", "s1:3", "handled", at);
    call("releaseTakenAtStart", at);
    // Card tokens: issued, bound to a message, used.
    const nonce = "o".repeat(32);
    call("insertCardToken", {
      nonce,
      purpose: "upgrade",
      refId: "u1",
      hash: "h".repeat(64),
      choices: ["now", "cancel"],
      chatId: "lark:c",
      createdAt: at.toISOString(),
      expiresAt: later,
    });
    call("setCardTokenMessage", nonce, "lark:om_1");
    assert.equal(call("useCardToken", nonce, "lark:o", "now", at), true);
    // The outbox: a send inserted, claimed and marked sent.
    const row = call("insertOutbox", {
      key: "old-o1",
      origin: "session",
      chatId: "lark:c",
      target: { chatId: "lark:c" },
      sessionId: "s1",
      episodeId: "e1",
      kind: "text",
      payload: { form: "text", text: "hi" },
      at,
    }) as { outboxId: number };
    assert.equal((call("claimOutbox", row.outboxId, at) as { ok: boolean }).ok, true);
    call("markOutboxSent", row.outboxId, { chatId: "lark:c", messageId: "lark:om_2" }, at);
    // Approvals: one approved by the owner, one a restart leaves behind (cancelled at the start).
    const hubMod = (await import(join(old, "src/core/protocol/hub.ts"))) as {
      EventHub: new (db: DatabaseSync) => unknown;
    };
    const storeMod = (await import(join(old, "src/core/approvals/store.ts"))) as {
      Approvals: new (
        o: Record<string, unknown>,
      ) => {
        request(r: Record<string, unknown>): { approval: { approvalId: string; actionHash: string } };
        decide(id: string, hash: string, d: "approve" | "deny", via: "console", by: string): unknown;
        denyLeftovers(): number;
      };
    };
    const ask = () => ({
      kind: "risky_action",
      sessionId: "s1",
      chatId: "lark:c",
      reason: "a push",
      action: { kind: "tool_call", tool: "Bash", input: { command: "git push" } },
      outsideContent: false,
    });
    const store = new storeMod.Approvals({
      db,
      hub: new hubMod.EventHub(db),
      now: () => at,
      setTimer: () => 0,
      clearTimer: () => {},
    });
    const first = store.request(ask()).approval;
    store.decide(first.approvalId, first.actionHash, "approve", "console", "lark:o");
    const left = store.request(ask()).approval;
    const leftovers = new storeMod.Approvals({ db, hub: new hubMod.EventHub(db), now: () => at });
    assert.equal(leftovers.denyLeftovers(), 1);
    db.close();
    // This code opens what the old release wrote, and reads its rows as it wrote them.
    const back = openRegistry(file);
    assert.deepEqual(back.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(
      (back.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check,
      "ok",
    );
    const rows = back
      .prepare(
        "SELECT dedup_id AS d, status, reason, restarted_by AS by FROM inbound_queue ORDER BY queue_id",
      )
      .all()
      .map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      { d: "d1", status: "queued", reason: "busy", by: "shutdown" },
      { d: "old-d2", status: "queued", reason: "busy", by: "shutdown" },
      { d: "old-d3", status: "handled", reason: "busy", by: null },
    ]);
    assert.equal(getCardToken(back, nonce)?.usedChoice, "now");
    assert.equal(outboxByKey(back, "old-o1")?.status, "sent");
    const statuses = back
      .prepare(
        "SELECT approval_id AS id, status FROM approvals WHERE approval_id IN (?, ?) ORDER BY requested_at",
      )
      .all(first.approvalId, left.approvalId)
      .map((r) => (r as { status: string }).status);
    assert.deepEqual(statuses.sort(), ["approved", "cancelled"]);
    back.close();
  });
});

/** Rows in the tables this release added or widened, with the values the previous release never wrote. */
function seedRows(db: DatabaseSync): void {
  const at = "2026-11-18T10:00:00.000Z";
  db.exec(`
    INSERT INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES ('e1', 'lark:c', '${at}', '${at}');
    INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at)
      VALUES ('s1', 'lark:c', 'e1', 'owner', '${at}', '${at}');
    INSERT INTO inbound_queue (dedup_id, chat_id, session_id, sender, text, reason, received_at, taken_by, taken_at,
      held_at_shutdown, restarted_by) VALUES ('d1', 'lark:c', 's1', 'o', 't', 'taken', '${at}', 's1:1', '${at}', '${at}', 'shutdown');
    INSERT INTO approvals (approval_id, kind, session_id, chat_id, reason, action, action_hash, outside_content, status,
      requested_at, expires_at, decided_at, decided_via, resolved_reason)
      VALUES ('a1', 'risky_action', 's1', 'lark:c', 'r', '{}', '${"h".repeat(64)}', 0, 'cancelled', '${at}', '${at}', '${at}', 'timeout', 'restart');
    INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at)
      VALUES ('${"n".repeat(32)}', 'upgrade', 'u1', '${"h".repeat(64)}', '[]', 'lark:c', '${at}', '${at}');
    INSERT INTO upgrades (upgrade_id, from_commit, state, requested_at) VALUES ('u1', 'abc', 'trial', '${at}');
    INSERT INTO release_tags (tag, commit_sha, first_seen_at) VALUES ('v0.2.0', '${"a".repeat(40)}', '${at}');
  `);
}

describe("schema compat: opening a registry", () => {
  const prefloor = MIGRATIONS.slice(0, PRE_FLOOR_SCHEMA);

  it("migration 19 starts the floor at 18; code from before floors (v0.1.0) refuses the registry after it", () => {
    const dir = tempDir();
    const file = join(dir, "r.sqlite");
    const db = openRegistry(file);
    assert.equal(schemaFloor(db), 18);
    db.close();
    assert.throws(() => openRegistry(file, { migrations: prefloor }), /reads no schema floor/);
  });

  it("a newer registry at or above the floor is run on without migrating, and reported", () => {
    const dir = tempDir();
    const file = join(dir, "r.sqlite");
    openRegistry(file).close();
    // A made-up release N+1 that adds an expand step: this code (N) runs on its registry.
    const next: Migration[] = [
      ...MIGRATIONS,
      {
        version: MIGRATIONS.length + 1,
        sql: "CREATE TABLE later (x TEXT) STRICT;",
        kind: "expand",
        name: "later",
      },
    ];
    openRegistry(file, { migrations: next }).close();
    const events: OpenEvent[] = [];
    const db = openRegistry(file, { report: (e) => events.push(e) });
    assert.equal(schemaVersion(db), MIGRATIONS.length + 1);
    db.close();
    assert.deepEqual(events, [
      { kind: "newer", registry: MIGRATIONS.length + 1, code: MIGRATIONS.length, floor: 18 },
    ]);
  });

  it("a contract step raises the floor in its own transaction; older code then refuses it with the restore hint", () => {
    const dir = tempDir();
    const file = join(dir, "r.sqlite");
    const n = MIGRATIONS.length;
    const expand: Migration = {
      version: n + 1,
      sql: "CREATE TABLE a (x TEXT) STRICT;",
      kind: "expand",
      name: "a",
    };
    const contract: Migration = {
      version: n + 2,
      sql: "DROP TABLE a;",
      kind: "contract",
      name: "drop a",
      floor: n + 1,
    };
    const db = openRegistry(file, { migrations: [...MIGRATIONS, expand, contract] });
    assert.equal(schemaFloor(db), n + 1);
    db.close();
    // Release N+1 knows n+1 = the floor: it runs. Release N (this code) doesn't: refused, the terminal
    // restore named (never a fresh registry), and nothing changed.
    openRegistry(file, { migrations: [...MIGRATIONS, expand] }).close();
    assert.throws(
      () => openRegistry(file),
      (err: unknown) =>
        err instanceof RegistryError &&
        err.message.includes(`schema floor ${n + 1}`) &&
        err.message.includes("tools/deploy-live.sh --restore") &&
        !/fresh one/.test(err.message),
    );
    const after = new DatabaseSync(file);
    assert.equal(schemaVersion(after), n + 2);
    after.close();
    // A migration that would lower the floor fails and changes nothing.
    const file2 = join(dir, "r2.sqlite");
    const lower: Migration = { version: n + 1, sql: "SELECT 1;", kind: "contract", name: "x", floor: 3 };
    assert.throws(
      () => openRegistry(file2, { migrations: [...MIGRATIONS, lower] }),
      /lower the schema floor/,
    );
  });

  it("backs the registry up before migrating it, keeping the newest 10; never for a new file or an up-to-date one", () => {
    const dir = tempDir();
    const backups = join(dir, "backups");
    const file = join(dir, "r.sqlite");
    const events: OpenEvent[] = [];
    const report = (e: OpenEvent) => events.push(e);
    openRegistry(file, { migrations: prefloor, backup: { dir: backups, label: "v0.1.0" }, report }).close();
    assert.equal(existsSync(backups), false, "a new registry has nothing to back up");
    mkdirSync(backups, { mode: 0o700 });
    for (let i = 0; i < 12; i++) {
      const old = join(backups, `2026010${i % 10}T00000${i}Z-old-${i}.sqlite`);
      writeFileSync(old, "x");
      utimesSync(old, new Date(2026, 0, 1, 0, i), new Date(2026, 0, 1, 0, i));
    }
    const db = openRegistry(file, { backup: { dir: backups, label: "v0.2.0" }, report });
    db.close();
    assert.equal(events.length, 1);
    const e = events[0] as Extract<OpenEvent, { kind: "backup" }>;
    assert.equal(e.kind, "backup");
    assert.deepEqual([e.from, e.to], [PRE_FLOOR_SCHEMA, MIGRATIONS.length]);
    assert.match(e.file, /-pre-v0\.2\.0\.sqlite$/);
    const copy = new DatabaseSync(e.file, { readOnly: true });
    assert.equal(schemaVersion(copy), PRE_FLOOR_SCHEMA);
    copy.close();
    const left = readdirSync(backups);
    assert.equal(left.length, 10);
    assert.ok(left.includes(e.file.split("/").pop() as string));
    openRegistry(file, { backup: { dir: backups, label: "v0.2.0" }, report }).close();
    assert.equal(events.length, 1, "an up-to-date registry isn't backed up");
  });

  it("inspectRegistry reads the registry read-only: what would run, the floor after, and canRun", () => {
    const dir = tempDir();
    const file = join(dir, "r.sqlite");
    const none = inspectRegistry(file);
    assert.deepEqual([none.registry, none.code, none.floor, none.canRun], [0, MIGRATIONS.length, 18, true]);
    assert.equal(existsSync(file), false, "nothing is created");
    openRegistry(file, { migrations: prefloor }).close();
    const before = inspectRegistry(file);
    assert.equal(before.registry, PRE_FLOOR_SCHEMA);
    assert.deepEqual(
      before.new.map((m) => [m.version, m.kind]),
      MIGRATIONS.slice(PRE_FLOOR_SCHEMA).map((m) => [m.version, m.kind]),
    );
    assert.equal(before.floor, 18);
    assert.equal(schemaVersion(new DatabaseSync(file, { readOnly: true })), PRE_FLOOR_SCHEMA, "not migrated");
    openRegistry(file).close();
    const raw = new DatabaseSync(file);
    raw.exec(
      `PRAGMA user_version = ${MIGRATIONS.length + 3}; UPDATE schema_compat SET floor = ${MIGRATIONS.length + 2};`,
    );
    raw.close();
    const newer = inspectRegistry(file);
    assert.equal(newer.canRun, false);
    assert.equal(newer.floor, MIGRATIONS.length + 2);
    assert.match(newer.reason ?? "", /--restore/);
    // Pre-floor code (v0.1.0) can't run on anything newer than it knows.
    assert.equal(inspectRegistry(file, prefloor).canRun, false);
  });
});

describe("schema compat: fushid --check --json", () => {
  it("one JSON line: the config and the schema read only; not ok when either refuses", () => {
    const home = tempDir();
    const paths = resolvePaths(home);
    const lines: string[] = [];
    // No config at all: the config refuses; no registry yet, which this code can run on.
    assert.equal(
      checkJson(paths, BUILT_IN, (l) => lines.push(l)),
      1,
    );
    const first = JSON.parse(lines[0] as string) as {
      ok: boolean;
      config: { ok: boolean; error?: string };
      schema: { registry: number; code: number; floor: number | null; canRun: boolean };
    };
    assert.equal(first.ok, false);
    assert.equal(first.config.ok, false);
    assert.ok((first.config.error ?? "").length > 0);
    assert.deepEqual(
      [first.schema.registry, first.schema.code, first.schema.floor, first.schema.canRun],
      [0, MIGRATIONS.length, 18, true],
    );
    assert.equal(existsSync(paths.registryFile), false, "the check creates no registry");
    // A registry past this code's floor: canRun false, with the restore hint.
    openRegistry(paths.registryFile).close();
    const raw = new DatabaseSync(paths.registryFile);
    raw.exec(
      `PRAGMA user_version = ${MIGRATIONS.length + 2}; UPDATE schema_compat SET floor = ${MIGRATIONS.length + 1};`,
    );
    raw.close();
    lines.length = 0;
    assert.equal(
      checkJson(paths, BUILT_IN, (l) => lines.push(l)),
      1,
    );
    const second = JSON.parse(lines[0] as string) as { schema: { canRun: boolean; reason?: string } };
    assert.equal(second.schema.canRun, false);
    assert.match(second.schema.reason ?? "", /--restore/);
  });
});

describe("schema compat: config files' schemaVersion (genericity plan §5.1)", () => {
  it("--check --json: a config without the field passes; a newer one fails, naming the version it needs", () => {
    const home = tempDir();
    const paths = resolvePaths(home);
    mkdirSync(paths.personaDir, { recursive: true });
    writeFileSync(paths.aclFile, "owner: { id: 'lark:owner', tenantId: 'lark:t1' }\nchats: []\n");
    writeFileSync(paths.personaConfigFile, "packs: [git, knowledge]\n");
    const run = () => {
      const lines: string[] = [];
      const code = checkJson(paths, BUILT_IN, (l) => lines.push(l));
      return { code, out: JSON.parse(lines[0] as string) as { config: { ok: boolean; error?: string } } };
    };
    const absent = run();
    assert.deepEqual([absent.code, absent.out.config], [0, { ok: true }]);
    // What an older release sees after a newer one's migrate: refused before anything stops.
    writeFileSync(paths.personaConfigFile, "schemaVersion: 2\npacks: [git, knowledge]\n");
    const newer = run();
    assert.equal(newer.code, 1);
    assert.equal(newer.out.config.ok, false);
    assert.match(
      newer.out.config.error ?? "",
      /config\.yaml has schemaVersion 2, newer than this FUSHI reads \(schemaVersion 1 only\): it needs a FUSHI that reads schemaVersion 2/,
    );
    writeFileSync(paths.personaConfigFile, "packs: [git, knowledge]\n");
    writeFileSync(paths.aclFile, "schemaVersion: 3\nowner: { id: 'lark:owner', tenantId: 'lark:t1' }\n");
    assert.match(run().out.config.error ?? "", /acl\.yaml has schemaVersion 3, newer than this FUSHI reads/);
  });
});
