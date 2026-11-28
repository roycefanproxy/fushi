// A fushid for `fushi` command tests (T15): the real console (wireConsole: socket, idempotency in the
// registry, kill switch, `daemon.status`, `secrets.set` writing the real file) and the real lifecycle with
// a fake chat adapter, plus in-memory session, approval and memory ports that count what they commit. A
// proxy between the command and the socket drops connections before or after a request commits.
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeLine, LineDecoder } from "../../protocol/ndjson.ts";
import type { Approval, Chat, MemoryFact, SessionDetail, SessionSummary } from "../../protocol/v1.ts";
import { error } from "../../protocol/v1.ts";
import type { Env } from "../../src/cli/context.ts";
import type { Io } from "../../src/cli/io.ts";
import { run } from "../../src/cli/main.ts";
import { AuditLog } from "../../src/core/audit/index.ts";
import { type Paths, resolvePaths } from "../../src/core/config/load.ts";
import type { Acl } from "../../src/core/config/schema.ts";
import type { StopHooks } from "../../src/core/killswitch/index.ts";
import type { ApprovalControl, MemoryControl, SessionControl } from "../../src/core/protocol/handlers.ts";
import { EventHub } from "../../src/core/protocol/hub.ts";
import { HandlerError } from "../../src/core/protocol/server.ts";
import { type Db, upsertGroup } from "../../src/core/registry/index.ts";
import { loadSecrets, writeSecret } from "../../src/core/secrets/file.ts";
import {
  type Console,
  type ConsoleOptions,
  chatDirectory,
  reportLifecycle,
  wireConsole,
} from "../../src/daemon/console.ts";
import { type AdapterSpec, Daemon } from "../../src/daemon/lifecycle.ts";
import type { PackReport } from "../../src/daemon/status.ts";
import { migratedRegistry } from "./registry.ts";

export const NOW = new Date("2026-11-13T14:20:00.000Z");
export const AT = "2026-11-13T14:05:00.000Z";
export const DM = "lark:oc_dm";
export const PAY = "lark:oc_pay";
export const PAYOUTS = "lark:oc_payouts";
export const CHECKOUT = "lark:oc_checkout";

export class FakeIo implements Io {
  readonly outLines: string[] = [];
  readonly errLines: string[] = [];
  written = "";
  readonly asked: string[] = [];
  readonly prompts: string[] = [];
  readonly interactive: boolean;
  readonly #answers: string[];
  readonly #secret: string | undefined;
  #interrupt: () => void = () => {};
  readonly #interrupted = new Promise<void>((r) => {
    this.#interrupt = r;
  });

  constructor(o: { interactive?: boolean; answers?: string[]; secret?: string } = {}) {
    this.interactive = o.interactive ?? false;
    this.#answers = [...(o.answers ?? [])];
    this.#secret = o.secret;
  }
  out(line: string): void {
    this.outLines.push(line);
    this.written += `${line}\n`;
  }
  write(text: string): void {
    this.written += text;
  }
  err(line: string): void {
    this.errLines.push(line);
  }
  ask(question: string): Promise<string | undefined> {
    this.asked.push(question);
    return Promise.resolve(this.#answers.shift());
  }
  secret(prompt: string): Promise<string | undefined> {
    this.prompts.push(prompt);
    return Promise.resolve(this.#secret);
  }
  interrupted(): Promise<void> {
    return this.#interrupted;
  }
  interrupt(): void {
    this.#interrupt();
  }
  now(): Date {
    return NOW;
  }
}

const sessionRow = (id: string, chatId: string, extra: Partial<SessionDetail> = {}): SessionDetail => ({
  sessionId: id,
  chatId,
  episodeId: `e-${id}`,
  profile: chatId === DM ? "owner" : "group",
  status: "active",
  turn: "idle",
  label: "",
  outsideContent: false,
  updatedAt: AT,
  createdAt: "2026-11-13T14:01:00.000Z",
  outsideSources: [],
  transcript: [],
  transcriptOmitted: 0,
  ...extra,
});

export const ID = {
  triage: "s-7f3a1111-0000-4000-8000-000000000001",
  retries: "s-51aa2222-0000-4000-8000-000000000002",
  deploy: "s-9d103333-0000-4000-8000-000000000003",
  question: "s-0c2e4444-0000-4000-8000-000000000004",
  old: "s-ee005555-0000-4000-8000-000000000005",
};

export class FakeSessions implements SessionControl {
  readonly rows: SessionDetail[];
  readonly calls = { stop: 0, start: 0, kill: 0 };
  readonly hub: EventHub;

  constructor(hub: EventHub) {
    this.hub = hub;
    const t = (m: number) => new Date(Date.parse(AT) - m * 60_000).toISOString();
    this.rows = [
      sessionRow(ID.triage, PAY, {
        label: "ALR-88123 triage",
        turn: "thinking",
        updatedAt: t(0),
        turns: 6,
        topicId: "T3",
        goal: "find why checkout-api 5xx rose in region A",
        lastReply: { at: "2026-11-13T14:03:00.000Z", text: "Error rate is 4.2%, all from one region" },
        transcript: [
          { entryId: "e1", at: "2026-11-13T14:01:00.000Z", role: "user", text: "why 5xx?" },
          {
            entryId: "e2",
            at: "2026-11-13T14:02:00.000Z",
            role: "tool",
            name: "Bash",
            step: "git log",
            text: "x",
          },
        ],
        transcriptOmitted: 31,
      }),
      sessionRow(ID.retries, DM, {
        label: "checkout retries",
        turn: "waiting_approval",
        updatedAt: t(1),
        waitingOn: { kind: "approval", approvalId: "a-7a7a0000-1", summary: "rm -rf ~/old-build" },
      }),
      sessionRow(ID.deploy, CHECKOUT, { label: "checkout deploy", warm: true, updatedAt: t(2) }),
      sessionRow(ID.question, CHECKOUT, { label: "deploy question", status: "stopped", updatedAt: t(3) }),
      sessionRow(ID.old, CHECKOUT, { label: "old thing", status: "closed", updatedAt: t(4) }),
    ];
  }

  #find(id: string): SessionDetail {
    const r = this.rows.find((x) => x.sessionId === id);
    if (!r) throw new HandlerError(error("not_found", `no session ${id}`));
    return r;
  }

  summary(r: SessionDetail): SessionSummary {
    const { sessionId, chatId, episodeId, profile, status, turn, label, outsideContent, updatedAt } = r;
    return {
      sessionId,
      chatId,
      episodeId,
      profile,
      status,
      turn,
      label,
      outsideContent,
      updatedAt,
      ...(r.warm === undefined ? {} : { warm: r.warm }),
    };
  }

  async list(
    filter: { chatId?: string | undefined; profile?: string | undefined; status?: string | undefined },
    after: string | undefined,
    limit: number,
  ) {
    let rows = this.rows.filter(
      (r) =>
        (filter.chatId === undefined || r.chatId === filter.chatId) &&
        (filter.profile === undefined || r.profile === filter.profile) &&
        (filter.status === undefined || r.status === filter.status),
    );
    if (after !== undefined) rows = rows.slice(rows.findIndex((r) => r.sessionId === after) + 1);
    return rows.slice(0, limit).map((r) => ({ item: this.summary(r), key: r.sessionId }));
  }

  async show(id: string, limit: number): Promise<SessionDetail> {
    const r = this.#find(id);
    const transcript = r.transcript.slice(-limit);
    return { ...structuredClone(r), transcript };
  }

  async stop(id: string, ctx: Parameters<SessionControl["stop"]>[1]) {
    const r = this.#find(id);
    if (r.status === "closed") throw new HandlerError(error("conflict", "closed", { reason: "closed" }));
    return ctx.commit((emit) => {
      const was = r.status;
      this.calls.stop++;
      r.status = "stopped";
      r.turn = "idle";
      emit("session.updated", { session: this.summary(r) });
      const busy = was !== "stopped";
      return {
        session: this.summary(r),
        effects: {
          turnsInterrupted: busy ? 1 : 0,
          toolsKilled: busy ? 1 : 0,
          sendsDropped: busy ? 1 : 0,
          approvalsCancelled: 0,
          followupsCancelled: 0,
        },
      };
    });
  }

  async start(id: string, ctx: Parameters<SessionControl["start"]>[1]) {
    const r = this.#find(id);
    return ctx.commit((emit) => {
      this.calls.start++;
      if (r.status === "stopped") r.status = "idle";
      emit("session.updated", { session: this.summary(r) });
      return { session: this.summary(r) };
    }).session;
  }

  async kill(id: string, ctx: Parameters<SessionControl["kill"]>[1]) {
    const r = this.#find(id);
    return ctx.commit((emit) => {
      this.calls.kill++;
      r.status = "closed";
      emit("session.updated", { session: this.summary(r) });
      return { session: this.summary(r), effects: { queuedDropped: 2, sendsBlocked: 1, approvalsDenied: 1 } };
    });
  }
}

export const HASH = "a".repeat(64);

export class FakeApprovals implements ApprovalControl {
  readonly rows: Approval[] = [];
  readonly calls = { decide: 0 };
  readonly hub: EventHub;
  /** How the approved action ends; undefined: no `approval.ran` at all. */
  ran: "succeeded" | "failed" | undefined = "succeeded";

  constructor(hub: EventHub) {
    this.hub = hub;
    this.rows.push({
      approvalId: "a-7a7a0000-1",
      kind: "risky_action",
      sessionId: ID.retries,
      chatId: DM,
      requestedAt: AT,
      expiresAt: "2026-11-14T09:00:00.000Z",
      reason: "deletes files outside the workspace",
      action: { kind: "bash", summary: "rm -rf ~/old-build", detail: "rm -rf ~/old-build" },
      actionHash: HASH,
      riskReasons: ["files: delete outside the workspace"],
      outsideContent: false,
      status: "pending",
    });
  }

  async list(
    filter: { status?: string | undefined; approvalId?: string | undefined },
    after: string | undefined,
    limit: number,
  ) {
    let rows = this.rows.filter(
      (a) =>
        (filter.approvalId === undefined || a.approvalId === filter.approvalId) &&
        (filter.status === undefined ||
          (filter.status === "pending" ? a.status === "pending" : a.status !== "pending")),
    );
    if (after !== undefined) rows = rows.slice(rows.findIndex((a) => a.approvalId === after) + 1);
    return rows.slice(0, limit).map((a) => ({ item: structuredClone(a), key: a.approvalId }));
  }

  async decide(
    p: { approvalId: string; actionHash: string; decision: "approve" | "deny" },
    ctx: Parameters<ApprovalControl["decide"]>[1],
  ): Promise<Approval> {
    const a = this.rows.find((x) => x.approvalId === p.approvalId);
    if (!a) throw new HandlerError(error("not_found", "no approval"));
    if (a.actionHash !== p.actionHash)
      throw new HandlerError(error("conflict", "hash", { reason: "action_hash_mismatch" }));
    if (a.status !== "pending")
      throw new HandlerError(
        error("conflict", "decided", {
          reason: "already_decided",
          status: a.status,
          ...(a.decidedVia ? { via: a.decidedVia } : {}),
          ...(a.decidedAt ? { decidedAt: a.decidedAt } : {}),
        }),
      );
    const out = ctx.commit((emit) => {
      this.calls.decide++;
      a.status = p.decision === "approve" ? "approved" : "denied";
      a.decidedAt = NOW.toISOString();
      a.decidedVia = "console";
      emit("approval.resolved", {
        approvalId: a.approvalId,
        sessionId: a.sessionId,
        status: a.status,
        decidedAt: a.decidedAt,
        via: "console",
      });
      return { approval: structuredClone(a) };
    }).approval;
    const ran = this.ran;
    if ((a.status as Approval["status"]) === "approved" && ran)
      setTimeout(
        () =>
          this.hub.publish("approval.ran", {
            approvalId: a.approvalId,
            sessionId: a.sessionId,
            at: NOW.toISOString(),
            outcome: ran,
            ...(ran === "failed" ? { error: "exit 1" } : {}),
          }),
        20,
      );
    return out;
  }
}

export class FakeMemory implements MemoryControl {
  readonly facts = new Map<string, MemoryFact & { text: string }>([
    [
      "persona/oncall-handover",
      {
        scope: "persona",
        factId: "oncall-handover",
        title: "Handover at 10:00",
        updatedAt: AT,
        bytes: 40,
        text: "Handover is at 10:00 in the oncall group, every weekday.",
      },
    ],
    [
      "persona/deploy-windows",
      {
        scope: "persona",
        factId: "deploy-windows",
        title: "Deploy windows",
        updatedAt: AT,
        bytes: 9,
        text: "Tue, Thu",
      },
    ],
    [
      "repo:pay/retries",
      { scope: "repo:pay", factId: "retries", title: "Retries", updatedAt: AT, bytes: 3, text: "3x" },
    ],
  ]);
  readonly calls = { forget: 0 };

  async list(scope: string | undefined, after: string | undefined, limit: number) {
    let rows = [...this.facts.entries()].filter(([, f]) => scope === undefined || f.scope === scope);
    if (after !== undefined) rows = rows.slice(rows.findIndex(([k]) => k === after) + 1);
    return rows.slice(0, limit).map(([key, { text: _t, ...f }]) => ({ item: f, key }));
  }

  async show(scope: string, factId: string) {
    const f = this.facts.get(`${scope}/${factId}`);
    if (!f) throw new HandlerError(error("not_found", "no fact"));
    return structuredClone(f);
  }

  async forget(scope: string, factId: string, ctx: Parameters<MemoryControl["forget"]>[2]) {
    if (!this.facts.has(`${scope}/${factId}`)) throw new HandlerError(error("not_found", "no fact"));
    return ctx.commit(() => {
      this.calls.forget++;
      this.facts.delete(`${scope}/${factId}`);
      return { scope, factId, forgottenAt: NOW.toISOString() };
    });
  }
}

export const ACL_CHATS = [
  {
    id: PAY,
    kind: "oncall",
    mode: "mention",
    answer: "everyone",
    allowExternalMembers: false,
    handle: "payments-oncall",
  },
  {
    id: PAYOUTS,
    kind: "team",
    mode: "mention",
    answer: "everyone",
    allowExternalMembers: false,
    handle: "payouts",
  },
  {
    id: CHECKOUT,
    kind: "team",
    mode: "active",
    answer: "everyone",
    allowExternalMembers: false,
    handle: "checkout-team",
  },
] as unknown as Acl["chats"];

export const FAST: NonNullable<Env["client"]> = {
  retryWindowMs: 3000,
  backoff: { firstMs: 10, maxMs: 100 },
  responseTimeoutMs: 3000,
  helloTimeoutMs: 2000,
};

export interface World {
  home: string;
  paths: Paths;
  db: Db;
  hub: EventHub;
  daemon: Daemon;
  wired: Console;
  sessions: FakeSessions;
  approvals: FakeApprovals;
  memory: FakeMemory;
  hooks: { dropSends: number };
  adapter: { fail: string | undefined };
  close(): Promise<void>;
}

export interface WorldOptions {
  /** Write the adapter's secret before the start (default): running; without it, a limited start. */
  secret?: boolean;
  packs?: () => PackReport;
  /** T19's `stats.report`, built on the world's registry. */
  stats?: (db: Db) => NonNullable<ConsoleOptions["stats"]>;
  /** T17's `evals.*`, built on the world's registry and paths. */
  evals?: (db: Db, paths: Paths, hub: EventHub) => NonNullable<ConsoleOptions["evals"]>;
  /**
   * `repos.list` with no clones, as every fushid since repo clones answers it (default). False: an older
   * fushid without it, which `fushi doctor` waits out (the client retries an `unavailable` method for its
   * whole retry window, 3 s with FAST) before it shows no clone rows.
   */
  repos?: boolean;
  /** Skills management's `skills.*` (built on the world's registry and paths). */
  skillsManage?: (db: Db, paths: Paths) => NonNullable<ConsoleOptions["skillsManage"]>;
}

const auditSeed = (db: Db) => new AuditLog(db);

export async function world(o: WorldOptions = {}): Promise<World> {
  const home = mkdtempSync(join(tmpdir(), "fcli-"));
  const paths = resolvePaths(home, "fushi");
  if (o.secret !== false) writeSecret(paths.secretsDir, paths.secretsFile, "BOT_SECRET", "already-set");
  const db = migratedRegistry(paths.registryFile);
  const hub = new EventHub(db);
  const sessions = new FakeSessions(hub);
  for (const s of sessions.rows) {
    db.prepare(
      "INSERT OR IGNORE INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES (?, ?, ?, ?)",
    ).run(s.episodeId, s.chatId, AT, AT);
    db.prepare(
      "INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(s.sessionId, s.chatId, s.episodeId, s.profile, AT, AT);
  }
  upsertGroup(db, { chatId: PAY, status: "allowed", name: "Payments oncall", at: NOW });
  upsertGroup(db, { chatId: PAYOUTS, status: "allowed", name: "Payouts team", at: NOW });
  upsertGroup(db, { chatId: CHECKOUT, status: "allowed", name: "Checkout team", at: NOW });
  const approvals = new FakeApprovals(hub);
  const memory = new FakeMemory();
  const hooks = { dropSends: 0 };
  const stopHooks: StopHooks = {
    dropSends: () => {
      hooks.dropSends++;
      return 3;
    },
    cancelApprovals: () => 1,
    interruptTurns: () => ({ turnsInterrupted: 2, toolsKilled: 1 }),
    interruptJobRuns: () => 0,
  };
  const adapter = { fail: undefined as string | undefined };
  const spec: AdapterSpec = {
    name: "fake",
    requiredSecrets: ["BOT_SECRET"],
    create: () => ({
      start: async () => {
        await new Promise((r) => setTimeout(r, 20));
        if (adapter.fail) throw new Error(adapter.fail);
      },
      stop: async () => {},
    }),
  };
  const audit = auditSeed(db);
  const wired = wireConsole({
    paths,
    db,
    hub,
    serverVersion: "0.1.0",
    daemon: () => daemon,
    audit,
    stopHooks,
    helloTimeoutMs: 0,
    ports: {
      sessions,
      approvals,
      memory,
      chats: chatDirectory({ acl: () => ({ chats: ACL_CHATS }), db, ownerDmChatId: () => DM }),
    },
    ...(o.packs ? { packs: o.packs } : {}),
    ...(o.stats ? { stats: o.stats(db) } : {}),
    ...(o.evals ? { evals: o.evals(db, paths, hub) } : {}),
    ...(o.skillsManage ? { skillsManage: o.skillsManage(db, paths) } : {}),
    ...(o.repos !== false
      ? { repos: { list: async () => ({ repos: [], lines: [] }), fetch: async () => undefined } }
      : {}),
  });
  const daemon = new Daemon({
    console: wired.server,
    adapters: [spec],
    loadSecrets: () => loadSecrets(paths.secretsDir, paths.secretsFile),
    audit,
  });
  await daemon.start();
  reportLifecycle(wired, daemon);
  return {
    home,
    paths,
    db,
    hub,
    daemon,
    wired,
    sessions,
    approvals,
    memory,
    hooks,
    adapter,
    close: async () => {
      await daemon.stop();
      db.close();
    },
  };
}

export interface RunOptions {
  interactive?: boolean;
  answers?: string[];
  secret?: string;
  socketFile?: string;
  waitMs?: number;
  client?: Env["client"];
  io?: FakeIo;
}

export interface Ran {
  code: number;
  out: string[];
  err: string[];
  io: FakeIo;
}

export function cliEnv(paths: Paths, o: RunOptions = {}): Env {
  const io = o.io ?? new FakeIo(o);
  return {
    io,
    paths: { ...paths, socketFile: o.socketFile ?? paths.socketFile },
    version: "0.1.0",
    client: o.client ?? FAST,
    waitMs: o.waitMs ?? 1000,
  };
}

export async function cli(paths: Paths, argv: string[], o: RunOptions = {}): Promise<Ran> {
  const env = cliEnv(paths, o);
  const io = env.io as FakeIo;
  const code = await run(argv, env);
  return { code, out: io.outLines, err: io.errLines, io };
}

/** Paths under a fresh home where nothing runs (no socket). */
export function nowhere(): Paths {
  return resolvePaths(mkdtempSync(join(tmpdir(), "fcli-none-")), "fushi");
}

export interface Seen {
  method: string;
  id: string;
  key?: string;
  params: Record<string, unknown>;
}

/**
 * Sits between the command and fushid's socket and records every request. `drop("m", "before")` closes
 * the connection when the next `m` request arrives, before fushid sees it; `"after"` lets fushid run it
 * and closes the connection in place of its response. `down` then stops accepting, as if fushid stayed
 * down.
 */
export class SocketProxy {
  readonly path: string;
  readonly seen: Seen[] = [];
  readonly #target: string;
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  #plan: { method: string; when: "before" | "after"; down: boolean } | undefined;

  private constructor(path: string, target: string) {
    this.path = path;
    this.#target = target;
    this.#server = createServer((client) => this.#accept(client));
  }

  static async start(home: string, target: string): Promise<SocketProxy> {
    // Owner-only like fushid's own socket folder, so doctor's permission check passes through it.
    const dir = join(home, "proxy");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const p = new SocketProxy(join(dir, "p.sock"), target);
    await new Promise<void>((r) => p.#server.listen(p.path, r));
    chmodSync(p.path, 0o600);
    return p;
  }

  drop(method: string, when: "before" | "after", down = false): void {
    this.#plan = { method, when, down };
  }

  /** Every request of `method` that reached the proxy. */
  of(method: string): Seen[] {
    return this.seen.filter((s) => s.method === method);
  }

  /** Drops every open connection now. */
  dropAll(): void {
    for (const s of this.#sockets) s.destroy();
  }

  async close(): Promise<void> {
    this.dropAll();
    await new Promise<void>((r) => this.#server.close(() => r()));
  }

  #accept(client: Socket): void {
    const up = createConnection(this.#target);
    this.#sockets.add(client);
    this.#sockets.add(up);
    const fromClient = new LineDecoder();
    const fromServer = new LineDecoder();
    const dropOn = new Set<string>();
    const cut = () => {
      client.destroy();
      up.destroy();
      if (this.#plan?.down) void this.close();
      this.#plan = undefined;
    };
    client.on("data", (chunk) => {
      for (const d of fromClient.push(chunk)) {
        if (!d.ok) continue;
        const m = d.value as Record<string, unknown>;
        if (m.type === "request") {
          const seen: Seen = {
            method: String(m.method),
            id: String(m.id),
            params: (m.params ?? {}) as Record<string, unknown>,
            ...(typeof m.idempotencyKey === "string" ? { key: m.idempotencyKey } : {}),
          };
          this.seen.push(seen);
          if (this.#plan?.method === seen.method) {
            if (this.#plan.when === "before") return cut();
            dropOn.add(seen.id);
          }
        }
        up.write(encodeLine(m));
      }
    });
    up.on("data", (chunk) => {
      for (const d of fromServer.push(chunk)) {
        if (!d.ok) continue;
        const m = d.value as Record<string, unknown>;
        if (m.type === "response" && dropOn.has(String(m.id))) return cut();
        client.write(encodeLine(m));
      }
    });
    for (const s of [client, up]) {
      s.on("error", () => {});
      s.on("close", () => {
        this.#sockets.delete(s);
        client.destroy();
        up.destroy();
      });
    }
  }
}

export async function until(pred: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("condition never held");
    await new Promise((r) => setTimeout(r, 5));
  }
}

export type { Chat };
