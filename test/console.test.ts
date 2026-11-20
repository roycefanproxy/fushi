import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { encodeLine, LineDecoder, MAX_MESSAGE_BYTES } from "../protocol/ndjson.ts";
import { EVENT_NAMES, type EventData, METHOD_NAMES, methods, type SessionSummary } from "../protocol/v1.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { KillSwitch, type StopHooks } from "../src/core/killswitch/index.ts";
import { DeltaCoalescer } from "../src/core/protocol/delta.ts";
import { buildHandlers, type ConsoleServices, type SessionControl } from "../src/core/protocol/handlers.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import { decodeCursor, encodeCursor, fitTranscript } from "../src/core/protocol/page.ts";
import {
  Connection,
  HandlerError,
  type Handlers,
  IdempotencyStore,
  RegistryIdempotency,
} from "../src/core/protocol/server.ts";
import { SocketError, SocketServer } from "../src/core/protocol/socket.ts";
import { type Db, enqueueInbound, isStopped, openRegistry } from "../src/core/registry/index.ts";
import { loadSecrets } from "../src/core/secrets/file.ts";
import { reportLifecycle, wireConsole } from "../src/daemon/console.ts";
import { type AdapterLink, type AdapterSpec, Daemon } from "../src/daemon/lifecycle.ts";
import { daemonStatus, protocolState } from "../src/daemon/status.ts";
import { migratedRegistry } from "./support/registry.ts";

const AT = "2026-11-11T10:00:00.000Z";
type Msg = Record<string, unknown>;

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "fushi-con-"));
}

function registry(file = join(tempHome(), "registry", "fushi.sqlite")): { db: Db; file: string } {
  return { db: migratedRegistry(file), file };
}

function seedSession(db: Db, id = "s1"): void {
  db.prepare(
    "INSERT INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES (?, ?, ?, ?)",
  ).run(`e-${id}`, "lark:oncall", AT, AT);
  db.prepare(
    "INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at) VALUES (?, ?, ?, 'group', ?, ?)",
  ).run(id, "lark:oncall", `e-${id}`, AT, AT);
}

const summary = (id = "s1", extra: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: id,
  chatId: "lark:oncall",
  episodeId: `e-${id}`,
  profile: "group",
  status: "active",
  turn: "idle",
  label: "checkout errors",
  outsideContent: false,
  updatedAt: AT,
  ...extra,
});

const hello = (versions = [1]) => ({
  type: "hello",
  client: "fushi",
  clientVersion: "0.0.0",
  protocolVersions: versions,
});

let reqId = 0;
const req = (method: string, params: unknown = {}, key?: string): Msg => ({
  type: "request",
  id: `r${++reqId}`,
  method,
  params,
  ...((methods as Record<string, { mutates: boolean }>)[method]?.mutates
    ? { idempotencyKey: key ?? `key-${reqId}-0000` }
    : {}),
});
const code = (m: Msg | undefined) => (m?.error as { code?: string } | undefined)?.code;
const details = (m: Msg | undefined) =>
  (m?.error as { details?: Record<string, unknown> } | undefined)?.details;

interface Setup {
  db: Db;
  hub: EventHub;
  store: IdempotencyStore;
  handlers?: Handlers;
}

function connect(
  s: Setup,
  opts: { write?: (line: string) => boolean; helloTimeoutMs?: number; limits?: object } = {},
) {
  const sent: Msg[] = [];
  let closed = false;
  const conn = new Connection({
    serverVersion: "0.0.0",
    handlers: s.handlers ?? {},
    idempotency: s.store,
    hub: s.hub,
    helloTimeoutMs: opts.helloTimeoutMs ?? 0,
    ...(opts.limits ? { limits: opts.limits } : {}),
    write: (line) => {
      sent.push(JSON.parse(line));
      return opts.write ? opts.write(line) : true;
    },
    close: () => {
      closed = true;
    },
  });
  const send = (m: unknown) => conn.receive(encodeLine(m));
  return { conn, sent, send, isClosed: () => closed };
}

function base(handlers?: Handlers): Setup {
  const { db } = registry();
  const hub = new EventHub(db, { now: () => new Date(AT) });
  const store = new IdempotencyStore(new RegistryIdempotency(db));
  return handlers ? { db, hub, store, handlers } : { db, hub, store };
}

const jobRan = (i: number): EventData<"job.ran"> => ({
  jobId: `j${i}`,
  slot: AT,
  at: AT,
  outcome: "posted",
});

describe("connection: handshake and requests", () => {
  it("welcome lists methods and events; an unsupported version closes", async () => {
    const s = base();
    const c = connect(s);
    await c.send(hello([0, 1]));
    assert.equal(c.sent[0]?.type, "welcome");
    assert.deepEqual(c.sent[0]?.methods, METHOD_NAMES);
    assert.deepEqual(c.sent[0]?.events, EVENT_NAMES);
    const d = connect(s);
    await d.send(hello([2]));
    assert.equal(code(d.sent[0]), "version_unsupported");
    assert.ok(d.isClosed());
  });

  it("a request before hello is refused and closes", async () => {
    const c = connect(base());
    await c.send(req("daemon.status"));
    assert.equal(code(c.sent[0]), "bad_request");
    assert.ok(c.isClosed());
  });

  it("no hello within the timeout: bad_request and close; a hello in time clears the timer", async () => {
    const s = base();
    const late = connect(s, { helloTimeoutMs: 20 });
    const quick = connect(s, { helloTimeoutMs: 20 });
    await quick.send(hello());
    await sleep(60);
    assert.equal(code(late.sent[0]), "bad_request");
    assert.match(JSON.stringify(late.sent[0]), /no hello/);
    assert.ok(late.isClosed());
    assert.equal(quick.isClosed(), false);
  });

  it("unknown params, unwired methods, reused ids and oversize lines get fixed codes", async () => {
    const c = connect(base({ "daemon.status": async () => ({}) as never }));
    await c.send(hello());
    await c.send(req("daemon.status", { verbose: true }));
    await c.send(req("jobs.list"));
    await c.send({ ...req("events.unsubscribe"), id: "same" });
    await c.send({ ...req("events.unsubscribe"), id: "same" });
    await c.conn.receive(`${"x".repeat(MAX_MESSAGE_BYTES + 1)}\n`);
    assert.deepEqual(
      c.sent.slice(1).map((m) => (m.ok === true ? "ok" : code(m))),
      ["bad_request", "unavailable", "ok", "bad_request", "too_large"],
    );
  });

  it("handler errors pass through; unexpected throws become internal and carry no detail", async () => {
    const c = connect(
      base({
        "sessions.show": async () => {
          throw new HandlerError({ code: "not_found", message: "no session s9", retryable: false });
        },
        "jobs.list": async () => {
          throw new Error("boom /Users/owner/fushi");
        },
      }),
    );
    await c.send(hello());
    await c.send(req("sessions.show", { sessionId: "s9" }));
    await c.send(req("jobs.list"));
    assert.equal(code(c.sent[1]), "not_found");
    assert.deepEqual(c.sent[2]?.error, { code: "internal", message: "internal error", retryable: true });
  });
});

describe("connection: idempotency", () => {
  it("a repeat returns the first result on any connection; other params get conflict", async () => {
    let runs = 0;
    const s = base({
      "sessions.start": async () => {
        runs++;
        return { session: summary("s1", { status: "active" }) };
      },
    });
    const a = connect(s);
    const b = connect(s);
    await a.send(hello());
    await b.send(hello());
    await a.send(req("sessions.start", { sessionId: "s1" }, "K1-00000"));
    await b.send(req("sessions.start", { sessionId: "s1" }, "K1-00000"));
    assert.equal(runs, 1);
    assert.deepEqual(a.sent[1]?.result, b.sent[1]?.result);
    await b.send(req("sessions.start", { sessionId: "s2" }, "K1-00000"));
    assert.equal(code(b.sent[2]), "conflict");
    assert.deepEqual(details(b.sent[2]), { reason: "idempotency_key_reused" });
  });

  it("a repeat while the first still runs waits for it", async () => {
    let release: () => void = () => {};
    let runs = 0;
    const s = base({
      "jobs.delete": async () => {
        runs++;
        await new Promise<void>((r) => {
          release = r;
        });
        return { jobId: "j1", deleted: true as const };
      },
    });
    const a = connect(s);
    const b = connect(s);
    await a.send(hello());
    await b.send(hello());
    const first = a.send(req("jobs.delete", { jobId: "j1" }, "K2-00000"));
    const second = b.send(req("jobs.delete", { jobId: "j1" }, "K2-00000"));
    await sleep(5);
    release();
    await Promise.all([first, second]);
    assert.equal(runs, 1);
    assert.deepEqual(a.sent[1]?.result, b.sent[1]?.result);
  });

  it("failed results (internal, unavailable) are never replayed: a retry runs again", async () => {
    let runs = 0;
    const s = base({
      "jobs.pause": async () => {
        runs++;
        if (runs === 1) throw new Error("disk full");
        if (runs === 2) throw new HandlerError({ code: "unavailable", message: "later", retryable: true });
        return {
          job: {
            jobId: "j1",
            kind: "timed",
            label: "l",
            schedule: "* * * * *",
            timeZone: "UTC",
            destinationChatId: "c",
            brief: "b",
            status: "paused",
          },
        };
      },
    });
    const c = connect(s);
    await c.send(hello());
    for (let i = 0; i < 3; i++) await c.send(req("jobs.pause", { jobId: "j1" }, "K3-00000"));
    assert.deepEqual(
      c.sent.slice(1).map((m) => (m.ok === true ? "ok" : code(m))),
      ["internal", "unavailable", "ok"],
    );
    assert.equal(runs, 3);
    assert.equal((s.db.prepare("SELECT count(*) AS n FROM idempotency_keys").get() as { n: number }).n, 1);
    await c.send(req("jobs.pause", { jobId: "j1" }, "K3-00000"));
    assert.equal(runs, 3);
  });

  it("keys expire after the retention window", async () => {
    let now = Date.parse(AT);
    let runs = 0;
    const s = base({
      "jobs.delete": async () => {
        runs++;
        return { jobId: "j1", deleted: true as const };
      },
    });
    s.store = new IdempotencyStore(new RegistryIdempotency(s.db), () => now, 1000);
    const c = connect(s);
    await c.send(hello());
    await c.send(req("jobs.delete", { jobId: "j1" }, "K4-00000"));
    now += 2000;
    await c.send(req("jobs.delete", { jobId: "j1" }, "K4-00000"));
    assert.equal(runs, 2);
  });

  it("a retry across a simulated restart returns the first result without acting again", async () => {
    const { db, file } = registry();
    const calls: string[] = [];
    const hooks: StopHooks = {
      dropSends: () => {
        calls.push("drop");
        return 3;
      },
      cancelApprovals: () => 1,
      interruptTurns: () => ({ turnsInterrupted: 2, toolsKilled: 1 }),
      interruptJobRuns: () => 0,
    };
    const boot = (d: Db) => {
      const hub = new EventHub(d);
      const status = () =>
        daemonStatus({
          serverVersion: "0",
          persona: "fushi",
          startedAt: new Date(AT),
          db: d,
          snapshot: () => ({ limited: false, adapters: [] }),
        });
      const killSwitch = new KillSwitch({ db: d, hub, status, hooks });
      const services: ConsoleServices = {
        db: d,
        killSwitch,
        status,
        secrets: { store: () => {}, changed: async () => {} },
      };
      return {
        db: d,
        hub,
        store: new IdempotencyStore(new RegistryIdempotency(d)),
        handlers: buildHandlers(services),
      };
    };
    const first = connect(boot(db));
    await first.send(hello());
    await first.send(req("daemon.stop", {}, "K13-0000"));
    const result = first.sent[1]?.result;
    assert.equal((result as { status: { state: string } }).status.state, "stopped");
    db.close();

    const again = openRegistry(file);
    const second = connect(boot(again));
    await second.send(hello());
    await second.send(req("daemon.stop", {}, "K13-0000"));
    assert.deepEqual(second.sent[1]?.result, result);
    assert.deepEqual(calls, ["drop"]);
    await second.send(req("daemon.start", {}, "K13-0000"));
    assert.equal(code(second.sent[2]), "conflict");
    assert.equal(isStopped(again), true);
    again.close();
  });
});

describe("connection: subscriptions, replay and fan-out", () => {
  it("subscribe adds topics and returns the full set; unsubscribe removes, without topics all", async () => {
    const s = base();
    seedSession(s.db);
    const c = connect(s);
    await c.send(hello());
    await c.send(req("events.subscribe", { topics: ["jobs"] }));
    await c.send(req("events.subscribe", { topics: ["daemon", "session:s1", "jobs"] }));
    assert.deepEqual(c.sent[2]?.result, { topics: ["jobs", "daemon", "session:s1"], headSeq: 0 });
    await c.send(req("events.unsubscribe", { topics: ["jobs"] }));
    assert.deepEqual(c.sent[3]?.result, { topics: ["daemon", "session:s1"] });
    await c.send(req("events.unsubscribe", {}));
    assert.deepEqual(c.sent[4]?.result, { topics: [] });
    await c.send(req("events.subscribe", { topics: ["session:nope"] }));
    assert.equal(code(c.sent[5]), "not_found");
  });

  it("sends an event once even when several subscribed topics match, and only matching ones", async () => {
    const s = base();
    seedSession(s.db);
    const c = connect(s);
    await c.send(hello());
    await c.send(req("events.subscribe", { topics: ["sessions", "session:s1"] }));
    s.hub.publish("session.updated", { session: summary() });
    s.hub.publish("job.ran", jobRan(1));
    const events = c.sent.filter((m) => m.type === "event");
    assert.deepEqual(
      events.map((e) => [e.seq, e.event]),
      [[1, "session.updated"]],
    );
  });

  it("replays after sinceSeq (exclusive): response first, then the replay, then live events", async () => {
    const s = base();
    for (let i = 1; i <= 5; i++) s.hub.publish("job.ran", jobRan(i));
    s.hub.publish("daemon.status", {
      status: daemonStatus({
        serverVersion: "0",
        persona: "fushi",
        startedAt: new Date(AT),
        db: s.db,
        snapshot: () => ({ limited: false, adapters: [] }),
      }),
    });
    const c = connect(s);
    await c.send(hello());
    await c.send(req("events.subscribe", { topics: ["jobs"], sinceSeq: 2 }));
    s.hub.publish("job.ran", jobRan(7));
    assert.deepEqual(c.sent[1]?.result, { topics: ["jobs"], headSeq: 6 });
    assert.deepEqual(
      c.sent.slice(2).map((m) => m.seq),
      [3, 4, 5, 7],
    );
    await c.send(req("events.subscribe", { topics: ["daemon"], sinceSeq: 0 }));
    assert.equal(code(c.sent.at(-1)), "bad_request");
  });

  it("sinceSeq too old or ahead of the head: conflict with oldestSeq and headSeq", async () => {
    const { db } = registry();
    const hub = new EventHub(db, { retention: 3 });
    for (let i = 1; i <= 5; i++) hub.publish("job.ran", jobRan(i));
    const s = { db, hub, store: new IdempotencyStore() };
    for (const sinceSeq of [1, 9]) {
      const c = connect(s);
      await c.send(hello());
      await c.send(req("events.subscribe", { topics: ["jobs"], sinceSeq }));
      assert.equal(code(c.sent[1]), "conflict");
      assert.deepEqual(details(c.sent[1]), { reason: "since_seq_out_of_range", oldestSeq: 3, headSeq: 5 });
    }
    const ok = connect(s);
    await ok.send(hello());
    await ok.send(req("events.subscribe", { topics: ["jobs"], sinceSeq: 2 }));
    assert.deepEqual(
      ok.sent.slice(2).map((m) => m.seq),
      [3, 4, 5],
    );
  });

  it("deltas are live: sent to followers with live and no seq, never stored or replayed", async () => {
    const s = base();
    seedSession(s.db);
    const c = connect(s);
    await c.send(hello());
    await c.send(req("events.subscribe", { topics: ["session:s1"] }));
    s.hub.live("session.delta", { sessionId: "s1", entryId: "e1", offset: 0, text: "Hello." });
    s.hub.publish("session.message", {
      sessionId: "s1",
      entry: { entryId: "e1", at: AT, role: "assistant", text: "Hello." },
    });
    const live = c.sent[2];
    assert.equal(live?.live, true);
    assert.equal("seq" in (live ?? {}), false);
    assert.equal(s.hub.headSeq(), 1);
    const r = connect(s);
    await r.send(hello());
    await r.send(req("events.subscribe", { topics: ["session:s1"], sinceSeq: 0 }));
    assert.deepEqual(
      r.sent.slice(2).map((m) => m.event),
      ["session.message"],
    );
    assert.throws(() =>
      s.hub.publish("session.delta", { sessionId: "s1", entryId: "e1", offset: 0, text: "x" }),
    );
  });

  it("events emitted in a transaction are sent only after it commits, and not at all on a rollback", async () => {
    const s = base();
    const c = connect(s);
    await c.send(hello());
    await c.send(req("events.subscribe", { topics: ["jobs"] }));
    assert.throws(() =>
      s.hub.transaction((emit) => {
        emit("job.ran", jobRan(1));
        throw new Error("boom");
      }),
    );
    assert.equal(s.hub.headSeq(), 0);
    s.hub.transaction((emit) => {
      emit("job.ran", jobRan(2));
      assert.equal(c.sent.length, 2);
    });
    assert.equal(c.sent.length, 3);
  });

  it("a replay under backpressure resumes on drain, in order, ahead of later events", async () => {
    const s = base();
    for (let i = 1; i <= 600; i++) s.hub.publish("job.ran", jobRan(i));
    let writes = 0;
    const c = connect(s, { write: () => ++writes % 100 !== 0 });
    await c.send(hello());
    await c.send(req("events.subscribe", { topics: ["jobs"], sinceSeq: 0 }));
    s.hub.publish("job.ran", jobRan(601));
    for (let i = 0; i < 20; i++) c.conn.drain();
    assert.equal(c.sent[1]?.type, "response");
    const seqs = c.sent.slice(2).map((m) => m.seq);
    assert.deepEqual(
      seqs,
      Array.from({ length: 601 }, (_, i) => i + 1),
    );
    assert.equal(c.isClosed(), false);
  });

  it("a slow client is dropped at the cap with lastSeq; deltas go first past half", async () => {
    const s = base();
    seedSession(s.db);
    let open = true;
    const c = connect(s, { write: () => open, limits: { maxQueuedEvents: 10 } });
    await c.send(hello());
    await c.send(req("events.subscribe", { topics: ["session:s1", "jobs"] }));
    s.hub.publish("job.ran", jobRan(1)); // written; then the transport backs up
    open = false;
    s.hub.publish("job.ran", jobRan(2)); // written, blocked from here
    for (let i = 0; i < 4; i++)
      s.hub.live("session.delta", { sessionId: "s1", entryId: "e", offset: i, text: "x" });
    for (let i = 3; i <= 6; i++) s.hub.publish("job.ran", jobRan(i)); // 8 queued: past half, deltas dropped
    s.hub.live("session.delta", { sessionId: "s1", entryId: "e", offset: 9, text: "y" });
    for (let i = 7; i <= 16; i++) s.hub.publish("job.ran", jobRan(i));
    const last = c.sent.at(-1);
    assert.equal(code(last), "unavailable");
    assert.deepEqual(details(last), { lastSeq: 2 });
    assert.ok(c.isClosed());
    assert.equal(s.hub.wants("jobs"), false);
  });
});

describe("console socket", () => {
  const client = (path: string) => {
    const socket = createConnection(path);
    const decoder = new LineDecoder();
    const got: Msg[] = [];
    let ended = false;
    socket.on("data", (chunk) => {
      for (const d of decoder.push(chunk)) if (d.ok) got.push(d.value as Msg);
    });
    socket.on("close", () => {
      ended = true;
    });
    socket.on("error", () => {});
    const until = async (pred: () => boolean, ms = 2000) => {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) throw new Error(`timed out; got ${JSON.stringify(got)}`);
        await sleep(5);
      }
    };
    return {
      socket,
      got,
      ended: () => ended,
      until,
      send: (m: unknown) => socket.write(encodeLine(m)),
    };
  };
  const server = (home: string, extra: { helloTimeoutMs?: number; maxConnections?: number } = {}) => {
    const { db } = registry(join(home, "registry", "fushi.sqlite"));
    const hub = new EventHub(db);
    const path = join(home, "run", "fushid.sock");
    return new SocketServer({
      path,
      connection: {
        serverVersion: "0.0.0",
        handlers: {},
        idempotency: new IdempotencyStore(),
        hub,
        ...(extra.helloTimeoutMs === undefined ? {} : { helloTimeoutMs: extra.helloTimeoutMs }),
      },
      ...(extra.maxConnections === undefined ? {} : { maxConnections: extra.maxConnections }),
    });
  };

  it("creates the folder 0700 and the socket 0600, and speaks the protocol", async () => {
    const home = tempHome();
    const s = server(home);
    await s.start();
    assert.equal(statSync(join(home, "run")).mode & 0o777, 0o700);
    assert.equal(statSync(s.path).mode & 0o777, 0o600);
    const c = client(s.path);
    c.send(hello());
    await c.until(() => c.got.length === 1);
    assert.equal(c.got[0]?.type, "welcome");
    c.socket.destroy();
    await s.stop();
  });

  it("refuses to start on a looser socket folder", async () => {
    const home = tempHome();
    mkdirSync(join(home, "run"), { mode: 0o700 });
    chmodSync(join(home, "run"), 0o750);
    await assert.rejects(
      server(home).start(),
      (err: Error) => err instanceof SocketError && /750/.test(err.message),
    );
  });

  it("removes a stale socket, refuses a live one and a non-socket file", async () => {
    const home = tempHome();
    const run = join(home, "run");
    mkdirSync(run, { mode: 0o700 });
    const path = join(run, "fushid.sock");
    // A stale socket: bound, then the process "crashed" without unlinking.
    const stale = createServer();
    await new Promise<void>((r) => stale.listen(path, r));
    const sockets: Socket[] = [];
    stale.on("connection", (sock) => sockets.push(sock));
    const other = server(home);
    await assert.rejects(other.start(), /another fushid/);
    // Closing a listening server removes its file; recreate a dead socket file instead.
    await new Promise<void>((r) => stale.close(() => r()));
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(path, r));
    // Simulate a crash: stop accepting without unlinking.
    (dead as unknown as { _handle: { close(): void } | null })._handle?.close();
    const s = server(home);
    await s.start();
    await s.stop();

    writeFileSync(path, "not a socket");
    await assert.rejects(server(home).start(), /not a socket/);
  });

  it("closes a connection that sends no hello in time", async () => {
    const home = tempHome();
    const s = server(home, { helloTimeoutMs: 50 });
    await s.start();
    const c = client(s.path);
    await c.until(() => c.ended());
    assert.equal(code(c.got[0]), "bad_request");
    await s.stop();
  });

  it("caps connections: one more gets unavailable and is closed", async () => {
    const home = tempHome();
    const s = server(home, { maxConnections: 2 });
    await s.start();
    const a = client(s.path);
    const b = client(s.path);
    a.send(hello());
    b.send(hello());
    await a.until(() => a.got.length === 1);
    await b.until(() => b.got.length === 1);
    const third = client(s.path);
    await third.until(() => third.ended());
    assert.equal(code(third.got[0]), "unavailable");
    assert.equal(s.connections, 2);
    a.socket.destroy();
    await a.until(() => s.connections === 1);
    const fourth = client(s.path);
    fourth.send(hello());
    await fourth.until(() => fourth.got.length === 1);
    assert.equal(fourth.got[0]?.type, "welcome");
    for (const c of [b, fourth]) c.socket.destroy();
    await s.stop();
  });
});

describe("kill switch and daemon state", () => {
  const counting = () => {
    const calls: string[] = [];
    const hooks: StopHooks = {
      dropSends: (by) => {
        calls.push(`drop:${by}`);
        return 3;
      },
      cancelApprovals: (_by, emit) => {
        emit("approval.resolved", {
          approvalId: "a1",
          sessionId: "s1",
          status: "denied",
          decidedAt: AT,
          via: "console",
          resolvedReason: "stopped",
        });
        return 1;
      },
      interruptTurns: () => ({ turnsInterrupted: 2, toolsKilled: 1 }),
      interruptJobRuns: () => 0,
    };
    return { calls, hooks };
  };
  const make = (snapshot = () => ({ limited: false, adapters: [] as never[] })) => {
    const { db } = registry();
    const hub = new EventHub(db, { now: () => new Date(AT) });
    const status = () =>
      daemonStatus({ serverVersion: "0", persona: "fushi", startedAt: new Date(AT), db, snapshot });
    const { calls, hooks } = counting();
    const audit = new AuditLog(db);
    const killSwitch = new KillSwitch({ db, hub, status, hooks, audit, now: () => new Date(AT) });
    const handlers = buildHandlers({
      db,
      killSwitch,
      status,
      secrets: { store: () => {}, changed: async () => {} },
      // The kill switch's clock: a list numbered at AT must not look a day old to the wall clock.
      now: () => new Date(AT),
    });
    return { db, hub, store: new IdempotencyStore(new RegistryIdempotency(db)), handlers, calls, killSwitch };
  };

  it("daemon.stop: one transaction sets the flag, runs the hooks and sends daemon.status; a repeat changes nothing", async () => {
    const s = make();
    const seen: boolean[] = [];
    s.killSwitch.onChange((st) => seen.push(st.stopped));
    const c = connect(s);
    await c.send(hello());
    await c.send(req("events.subscribe", { topics: ["daemon", "approvals"] }));
    await c.send(req("daemon.stop"));
    const events = c.sent.filter((m) => m.type === "event").map((m) => m.event);
    assert.deepEqual(events, ["approval.resolved", "daemon.status"]);
    const result = c.sent.at(-1)?.result as { status: Record<string, unknown>; effects: unknown };
    assert.equal(result.status.state, "stopped");
    assert.equal(result.status.stopped, true);
    assert.equal(result.status.stoppedBy, "console");
    assert.deepEqual(result.effects, {
      turnsInterrupted: 2,
      toolsKilled: 1,
      jobRunsInterrupted: 0,
      sendsDropped: 3,
      approvalsCancelled: 1,
    });
    assert.equal(isStopped(s.db), true);
    assert.deepEqual(seen, [true]);
    await c.send(req("daemon.stop"));
    assert.deepEqual(c.sent.filter((m) => m.event === "daemon.status").length, 1);
    const audits = s.db.prepare("SELECT decision FROM audit WHERE kind = 'killswitch'").all();
    assert.equal(audits.length, 1);
  });

  it("daemon.start: arrived counts per chat; inbound.list shows the numbered list", async () => {
    const s = make();
    const c = connect(s);
    await c.send(hello());
    await c.send(req("daemon.stop"));
    for (const [i, chat] of [
      [1, "lark:oncall"],
      [2, "lark:oncall"],
      [3, "lark:dm"],
    ] as const)
      enqueueInbound(s.db, {
        dedupId: `d${i}`,
        chatId: chat,
        sender: "lark:u1",
        text: `m${i}`,
        reason: "arrived_while_stopped",
        receivedAt: new Date(AT),
      });
    await c.send(req("daemon.status"));
    const st = c.sent.at(-1)?.result as { arrivedWhileStopped: number };
    assert.equal(st.arrivedWhileStopped, 3);
    await c.send(req("daemon.start"));
    const r = c.sent.at(-1)?.result as { status: { state: string }; arrived: unknown };
    assert.equal(r.status.state, "running");
    assert.deepEqual(r.arrived, [
      { chatId: "lark:oncall", count: 2 },
      { chatId: "lark:dm", count: 1 },
    ]);
    await c.send(req("inbound.list", { reason: "arrived_while_stopped" }));
    const listed = c.sent.at(-1)?.result as { items: Array<{ number: number; text: string }> };
    const items = listed.items;
    assert.deepEqual(
      items.map((i) => [i.number, i.text]),
      [
        [1, "m1"],
        [2, "m2"],
        [3, "m3"],
      ],
    );
  });

  it("limited, adapter_disconnected, stopped and running are separate states", () => {
    const missing = { name: "lark", connected: false, missingSecrets: ["LARK_APP_SECRET"] };
    const dropped = { name: "lark", connected: false, missingSecrets: [], error: "socket closed" };
    const up = { name: "lark", connected: true, missingSecrets: [] };
    assert.equal(protocolState(false, { limited: true, adapters: [missing] }), "limited");
    assert.equal(protocolState(false, { limited: false, adapters: [dropped] }), "adapter_disconnected");
    assert.equal(protocolState(false, { limited: false, adapters: [up] }), "running");
    assert.equal(protocolState(true, { limited: true, adapters: [missing] }), "stopped");
    const s = make(() => ({ limited: false, adapters: [dropped] as never[] }));
    const st = daemonStatus({
      serverVersion: "0",
      persona: "fushi",
      startedAt: new Date(AT),
      db: s.db,
      snapshot: () => ({ limited: false, adapters: [dropped] }),
    });
    assert.equal(st.state, "adapter_disconnected");
    assert.equal(st.limited, false);
    assert.equal(st.stopped, false);
    assert.equal(st.adapters[0]?.error, "socket closed");
  });
});

describe("pagination and response size", () => {
  it("inbound.list pages with a cursor to the end; a foreign or broken cursor is bad_request", async () => {
    const { db } = registry();
    for (let i = 1; i <= 120; i++)
      enqueueInbound(db, {
        dedupId: `d${i}`,
        chatId: "lark:oncall",
        sender: "lark:u1",
        text: `m${i}`,
        reason: "busy",
        receivedAt: new Date(AT),
      });
    const hub = new EventHub(db);
    const status = () =>
      daemonStatus({
        serverVersion: "0",
        persona: "fushi",
        startedAt: new Date(AT),
        db,
        snapshot: () => ({ limited: false, adapters: [] }),
      });
    const handlers = buildHandlers({
      db,
      killSwitch: new KillSwitch({ db, hub, status }),
      status,
      secrets: { store: () => {}, changed: async () => {} },
    });
    const c = connect({ db, hub, store: new IdempotencyStore(), handlers });
    await c.send(hello());
    const seen: number[] = [];
    let cursor: string | undefined;
    for (;;) {
      await c.send(req("inbound.list", cursor ? { cursor } : {}));
      const r = c.sent.at(-1)?.result as { items: Array<{ queueId: number }>; nextCursor?: string };
      seen.push(...r.items.map((i) => i.queueId));
      if (!r.nextCursor) break;
      assert.equal(r.items.length, 50);
      cursor = r.nextCursor;
    }
    assert.deepEqual(
      seen,
      Array.from({ length: 120 }, (_, i) => i + 1),
    );
    await c.send(req("inbound.list", { cursor: encodeCursor("sessions.list", "1") }));
    assert.equal(code(c.sent.at(-1)), "bad_request");
    assert.deepEqual(details(c.sent.at(-1)), { reason: "bad_cursor" });
    await c.send(req("inbound.list", { cursor: "%%%" }));
    assert.equal(code(c.sent.at(-1)), "bad_request");
  });

  it("cuts a page to fit 1 MiB and continues from the last item sent", async () => {
    const all = Array.from({ length: 500 }, (_, i) =>
      summary(`s${String(i).padStart(3, "0")}`, { label: "x".repeat(4000) }),
    );
    const sessions: SessionControl = {
      list: async (_f, after, n) => {
        const start = after === undefined ? 0 : all.findIndex((x) => x.sessionId === after) + 1;
        return all.slice(start, start + n).map((item) => ({ item, key: item.sessionId }));
      },
      show: async () => {
        throw new Error("unused");
      },
      stop: async () => ({
        session: all[0] as SessionSummary,
        effects: {
          turnsInterrupted: 0,
          toolsKilled: 0,
          sendsDropped: 0,
          approvalsCancelled: 0,
          followupsCancelled: 0,
        },
      }),
      start: async () => all[0] as SessionSummary,
      kill: async () => ({
        session: all[0] as SessionSummary,
        effects: { queuedDropped: 0, sendsBlocked: 0, approvalsDenied: 0 },
      }),
    };
    const s = base();
    const status = () =>
      daemonStatus({
        serverVersion: "0",
        persona: "fushi",
        startedAt: new Date(AT),
        db: s.db,
        snapshot: () => ({ limited: false, adapters: [] }),
      });
    s.handlers = buildHandlers({
      db: s.db,
      killSwitch: new KillSwitch({ db: s.db, hub: s.hub, status }),
      status,
      secrets: { store: () => {}, changed: async () => {} },
      sessions,
    });
    const c = connect(s);
    await c.send(hello());
    await c.send(req("sessions.list", { limit: 500 }));
    const r = c.sent.at(-1)?.result as { sessions: SessionSummary[]; nextCursor?: string };
    assert.ok(r.sessions.length < 500 && r.sessions.length > 100, String(r.sessions.length));
    assert.ok(encodeLine(c.sent.at(-1)).length <= MAX_MESSAGE_BYTES);
    assert.equal(decodeCursor("sessions.list", r.nextCursor), r.sessions.at(-1)?.sessionId);
    await c.send(req("sessions.list", { limit: 500, cursor: r.nextCursor }));
    const next = c.sent.at(-1)?.result as { sessions: SessionSummary[] };
    assert.equal(next.sessions[0]?.sessionId, all[r.sessions.length]?.sessionId);
    // Unwired ports answer unavailable.
    await c.send(req("jobs.list"));
    assert.equal(code(c.sent.at(-1)), "unavailable");
  });

  it("sessions.show drops the oldest entries, counted, when the transcript would pass 1 MiB", () => {
    const entries = Array.from({ length: 100 }, (_, i) => ({
      entryId: `e${i}`,
      at: AT,
      role: "tool" as const,
      text: "y".repeat(16 * 1024),
    }));
    const fitted = fitTranscript({
      ...summary(),
      createdAt: AT,
      outsideSources: [],
      transcript: entries,
      transcriptOmitted: 5,
    });
    assert.ok(fitted.transcript.length < 100);
    assert.equal(fitted.transcriptOmitted, 5 + 100 - fitted.transcript.length);
    assert.equal(fitted.transcript.at(-1)?.entryId, "e99");
    assert.ok(Buffer.byteLength(JSON.stringify(fitted)) < MAX_MESSAGE_BYTES);
  });
});

describe("delta coalescer", () => {
  const harness = (wants = true) => {
    const out: Array<{ offset: number; text: string }> = [];
    const timers: Array<() => void> = [];
    const c = new DeltaCoalescer({
      emit: (d) => out.push({ offset: d.offset, text: d.text }),
      wants: () => wants,
      setTimer: (fn) => {
        timers.push(fn);
        return timers.length;
      },
      clearTimer: () => {
        timers.length = 0;
      },
      maxChars: 16,
    });
    const fire = () => {
      for (const f of timers.splice(0)) f();
    };
    return { c, out, fire };
  };

  it("sends at a sentence end at once, the rest on the timer, in pieces of at most maxChars", () => {
    const h = harness();
    h.c.append("s1", "e1", "Hi");
    assert.deepEqual(h.out, []);
    h.c.append("s1", "e1", " there. Wh");
    assert.deepEqual(h.out, [{ offset: 0, text: "Hi there." }]);
    h.fire();
    assert.deepEqual(h.out.at(-1), { offset: 9, text: " Wh" });
    h.c.append("s1", "e1", "abcdefghijklmnopqrstu");
    assert.deepEqual(h.out.slice(2), [{ offset: 12, text: "abcdefghijklmnop" }]);
    h.c.end("s1", "e1");
    assert.deepEqual(h.out.at(-1), { offset: 28, text: "qrstu" });
  });

  it("sends nothing when nobody follows, but keeps offsets for those who join later", () => {
    const out: number[] = [];
    let following = false;
    const c = new DeltaCoalescer({ emit: (d) => out.push(d.offset), wants: () => following });
    c.append("s1", "e1", "One. ");
    following = true;
    c.append("s1", "e1", "Two.");
    // "One." went unsent at offset 0; " Two." follows from offset 4.
    assert.deepEqual(out, [4]);
    c.end("s1", "e1");
  });
});

describe("fushid console wiring", () => {
  it("a limited start serves the console; secrets.set stores the secret, answers, then the adapter connects", async () => {
    const home = tempHome();
    const paths = resolvePaths(home, "fushi");
    const { db } = registry(paths.registryFile);
    let link: AdapterLink | undefined;
    let releaseStart: () => void = () => {};
    const spec: AdapterSpec = {
      name: "fake",
      requiredSecrets: ["BOT_SECRET"],
      create: (_secrets, l) => {
        link = l;
        return {
          start: () =>
            new Promise<void>((r) => {
              releaseStart = r;
            }),
          stop: async () => {},
        };
      },
    };
    const wired = wireConsole({ paths, db, serverVersion: "0.0.0", daemon: () => daemon, helloTimeoutMs: 0 });
    const daemon = new Daemon({
      console: wired.server,
      adapters: [spec],
      loadSecrets: () => loadSecrets(paths.secretsDir, paths.secretsFile),
    });
    await daemon.start();
    reportLifecycle(wired, daemon);
    assert.equal(wired.status().state, "limited");

    const sock = createConnection(paths.socketFile);
    const decoder = new LineDecoder();
    const got: Msg[] = [];
    sock.on("data", (chunk) => {
      for (const d of decoder.push(chunk)) if (d.ok) got.push(d.value as Msg);
    });
    const until = async (pred: () => boolean) => {
      for (let i = 0; i < 400 && !pred(); i++) await sleep(5);
      assert.ok(pred(), JSON.stringify(got));
    };
    sock.write(encodeLine(hello()));
    sock.write(encodeLine(req("events.subscribe", { topics: ["daemon"], sinceSeq: 0 })));
    sock.write(encodeLine(req("secrets.set", { name: "BOT_SECRET", value: "very-secret" })));
    await until(() => got.some((m) => (m.result as { name?: string } | undefined)?.name === "BOT_SECRET"));
    // The response came while the adapter is still starting.
    assert.equal(daemon.state, "limited");
    assert.equal(statSync(paths.secretsFile).mode & 0o777, 0o600);
    assert.equal(loadSecrets(paths.secretsDir, paths.secretsFile)?.get("BOT_SECRET"), "very-secret");
    releaseStart();
    await until(() =>
      got.some(
        (m) =>
          m.event === "daemon.status" && (m.data as { status: { state: string } }).status.state === "running",
      ),
    );
    link?.disconnected("socket closed");
    await until(() =>
      got.some(
        (m) =>
          m.event === "daemon.status" &&
          (m.data as { status: { state: string } }).status.state === "adapter_disconnected",
      ),
    );
    const states = got
      .filter((m) => m.event === "daemon.status")
      .map((m) => (m.data as { status: { state: string } }).status.state);
    assert.deepEqual(states, ["limited", "running", "adapter_disconnected"]);
    assert.ok(!JSON.stringify(got).includes("very-secret"));
    sock.destroy();
    await daemon.stop();
    db.close();
  });
});
