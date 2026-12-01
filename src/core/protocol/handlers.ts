// Console method handlers (T2). Built here: `daemon.*`, `inbound.list`, `secrets.set`, and pagination and
// size limits for every list. The rest call narrow ports owned by later tasks; a port that isn't wired yet
// leaves its methods out, and they answer `unavailable`. With the chats port (T15), results that name a
// chat carry its `chatName`, set inside the request's transaction so a retry's stored result has it too.
import {
  type Approval,
  type Chat,
  type DaemonStatus,
  ENTRY_MAX_CHARS,
  error,
  type InboundItem,
  type JobSummary,
  LIST_LIMITS,
  type LoginSummary,
  type MemoryFact,
  type Params,
  type Result,
  type SessionDetail,
  type SessionSummary,
  TRANSCRIPT_LIMIT,
} from "../../../protocol/v1.ts";
import type { AuditLog } from "../audit/index.ts";
import type { KillSwitch } from "../killswitch/index.ts";
import { type Db, expireArrivedList, listInbound, type QueuedInbound } from "../registry/index.ts";
import { SecretsError } from "../secrets/file.ts";
import { capText, fitTranscript, type Keyed, page } from "./page.ts";
import { type HandlerContext, HandlerError, type Handlers } from "./server.ts";

/** Sessions (T7). Errors are HandlerErrors: `not_found`, `conflict` with `reason: closed`. */
export interface SessionControl {
  /** Up to `limit` sessions after the key `after`, newest `updatedAt` first. */
  list(
    filter: Pick<Params<"sessions.list">, "chatId" | "profile" | "status">,
    after: string | undefined,
    limit: number,
  ): Promise<Keyed<SessionSummary>[]>;
  /** The session with its `transcriptLimit` most recent entries and `transcriptOmitted`. */
  show(sessionId: string, transcriptLimit: number): Promise<SessionDetail>;
  /** The per-session full stop; signals what it stops and returns without waiting for exits. */
  stop(sessionId: string, ctx: HandlerContext): Promise<Result<"sessions.stop">>;
  start(sessionId: string, ctx: HandlerContext): Promise<SessionSummary>;
  kill(
    sessionId: string,
    ctx: HandlerContext,
  ): Promise<{
    session: SessionSummary;
    effects: { queuedDropped: number; sendsBlocked: number; approvalsDenied: number };
  }>;
}

/** Timed jobs and follow-ups (T13). */
export interface JobControl {
  list(
    filter: { kind?: "timed" | "followup"; sessionId?: string },
    after: string | undefined,
    limit: number,
  ): Promise<Keyed<JobSummary>[]>;
  pause(jobId: string, ctx: HandlerContext): Promise<JobSummary>;
  resume(jobId: string, ctx: HandlerContext): Promise<JobSummary>;
  delete(jobId: string, ctx: HandlerContext): Promise<void>;
  /** `jobs.run`: a manual slot now. */
  run(jobId: string, ctx: HandlerContext): Promise<JobSummary>;
}

/** The internal-tool logins and their reminders (T13). */
export interface LoginControl {
  list(): Promise<LoginSummary[]>;
  record(loginId: string, ctx: HandlerContext): Promise<LoginSummary>;
}

/** Approvals (T10): `decide` records the decision and returns; the run is reported by `approval.ran`. */
export interface ApprovalControl {
  list(
    filter: Pick<Params<"approvals.list">, "status" | "approvalId" | "kind">,
    after: string | undefined,
    limit: number,
  ): Promise<Keyed<Approval>[]>;
  decide(params: Params<"approvals.decide">, ctx: HandlerContext): Promise<Approval>;
}

/** Persona and repo memory (T7). */
export interface MemoryControl {
  list(scope: string | undefined, after: string | undefined, limit: number): Promise<Keyed<MemoryFact>[]>;
  show(scope: string, factId: string): Promise<MemoryFact & { text: string }>;
  forget(scope: string, factId: string, ctx: HandlerContext): Promise<{ forgottenAt: string }>;
}

/** T17's eval store and save cards (src/core/evals). Errors are HandlerErrors (`not_found`, `bad_request`). */
export interface EvalControl {
  list(): Result<"evals.list">;
  show(caseId: string): Result<"evals.show">;
  cause(caseId: string, line: string, ctx: HandlerContext): Promise<Result<"evals.cause">>;
  delete(p: Params<"evals.delete">, ctx: HandlerContext): Result<"evals.delete">;
  forget(p: Params<"evals.forget">, ctx: HandlerContext): Result<"evals.forget">;
  // Phase B: runs, spot checks, lint and fill.
  estimate(p: Params<"evals.estimate">): Result<"evals.estimate">;
  run(p: Params<"evals.run">, ctx: HandlerContext): Result<"evals.run">;
  lint(p: Params<"evals.lint">): Result<"evals.lint">;
  check(p: Params<"evals.check">, ctx: HandlerContext): Result<"evals.check">;
  fill(p: Params<"evals.fill">, ctx: HandlerContext): Promise<Result<"evals.fill">>;
}

/** The chats FUSHI works in (T15 `chats.list`): the ACL's groups with their names, then the owner's DM. */
export interface ChatDirectory {
  list(): Chat[];
}

export interface SecretsControl {
  /** Writes the secret file atomically; returns when it is stored. */
  store(name: string, value: string): void;
  /** Starts what the new secret allows; not awaited by `secrets.set` (adapters report by `daemon.status`). */
  changed(): Promise<void>;
}

/** A clean shutdown (T16): `request` answers the deadline and begins it once the answer is out. */
export interface ShutdownControl {
  active(): boolean;
  /** `restart`: exit 75, so launchd starts fushid again (upgrade walkthrough §2.7). */
  request(by: string, options?: { restart?: boolean }): { deadline: string };
}

export interface ConsoleServices {
  db: Db;
  killSwitch: KillSwitch;
  status: () => DaemonStatus;
  secrets: SecretsControl;
  audit?: AuditLog;
  now?: () => Date;
  /** Logs a failure the client doesn't wait for (never with secret values). */
  log?: (message: string) => void;
  // The ports fushid wires (T7 sessions and memory, T10 approvals, T13 jobs and logins); unwired, `unavailable`.
  sessions?: SessionControl;
  jobs?: JobControl;
  logins?: LoginControl;
  approvals?: ApprovalControl;
  memory?: MemoryControl;
  chats?: ChatDirectory;
  /** T16: `daemon.shutdown`; while one runs, every method but `daemon.status` answers `unavailable`. */
  shutdown?: ShutdownControl;
  /** T16: `daemon.env`, names only. */
  env?: () => Result<"daemon.env">;
  /** `daemon.hostCheck`: whether the loaded pack tools' hosts answer from this machine now. */
  hostCheck?: () => Promise<Result<"daemon.hostCheck">>;
  /** `daemon.programCheck`: the programs the loaded pack tools run, checked now (CLI version drift). */
  programCheck?: () => Promise<Result<"daemon.programCheck">>;
  /** Skills and packs: `daemon.skills`. */
  skills?: () => Result<"daemon.skills"> | Promise<Result<"daemon.skills">>;
  /** Skills management: `skills.available`, `skills.show`, `skills.enable`, `skills.disable`. */
  skillsManage?: {
    available(source: string | undefined): Promise<Result<"skills.available">>;
    show(skill: string): Promise<Result<"skills.show">>;
    enable(kind: string, skill: string, by: string): Promise<Result<"skills.enable">>;
    disable(kind: string, skill: string, by: string): Promise<Result<"skills.disable">>;
  };
  /** T19: `stats.report`. */
  stats?: (p: { last?: boolean | undefined }) => Result<"stats.report">;
  /** Repo clones: `repos.list`, `repos.fetch`. */
  repos?: {
    list(): Promise<Result<"repos.list">>;
    fetch(repoId: string, by: string): Promise<Result<"repos.fetch"> | undefined>;
  };
  /** T17: `evals.*` (list, show, cause, delete, forget; phase B: estimate, run, lint, check, fill). */
  evals?: EvalControl;
  /** Upgrades: `releases.fetch`. */
  releases?: { fetch(by: string): Promise<Result<"releases.fetch">> };
}

export function inboundItem(m: QueuedInbound): InboundItem {
  const text = capText(m.text, ENTRY_MAX_CHARS);
  const item: InboundItem = {
    queueId: m.queueId,
    chatId: m.chatId,
    from: m.sender,
    receivedAt: m.receivedAt,
    // A message a running turn holds (follow-ups §2.7) reads as busy: it is its session's until the turn ends.
    reason: m.reason === "taken" ? "busy" : m.reason,
    text: text.text,
  };
  if (m.episodeId !== undefined) item.episodeId = m.episodeId;
  if (m.sessionId !== undefined) item.sessionId = m.sessionId;
  if (m.listNumber !== undefined) item.number = m.listNumber;
  if (m.alert) item.alert = true;
  if (text.truncated) item.truncated = true;
  return item;
}

type Named = { chatId: string; chatName?: string };

/** Adds `chatName` to what a result names a chat in: `session`, `sessions`, `approval`, `approvals`, `arrived`. */
export function nameChats(value: unknown, name: (chatId: string) => string | undefined): void {
  if (typeof value !== "object" || value === null) return;
  const v = value as Record<string, unknown>;
  const one = (x: unknown) => {
    if (typeof x !== "object" || x === null) return;
    const n = x as Named;
    if (typeof n.chatId !== "string" || n.chatName !== undefined) return;
    const found = name(n.chatId);
    if (found) n.chatName = found;
  };
  one(v.session);
  one(v.approval);
  for (const key of ["sessions", "approvals", "arrived"])
    if (Array.isArray(v[key])) for (const x of v[key] as unknown[]) one(x);
}

export function buildHandlers(s: ConsoleServices): Handlers {
  const now = s.now ?? (() => new Date());
  const chats = s.chats;
  /** One lookup per request: the ACL and the group names as they are now. */
  const namer = (): ((chatId: string) => string | undefined) => {
    if (!chats) return () => undefined;
    let byId: Map<string, string> | undefined;
    return (chatId) => {
      byId ??= new Map(chats.list().flatMap((c) => (c.name ? [[c.chatId, c.name] as const] : [])));
      return byId.get(chatId);
    };
  };
  const named = <T>(value: T): T => {
    nameChats(value, namer());
    return value;
  };
  /** The context a state-changing port gets: what it commits names its chats before it is stored. */
  const naming = (ctx: HandlerContext): HandlerContext =>
    chats ? { actor: ctx.actor, commit: (fn) => ctx.commit((emit) => named(fn(emit))) } : ctx;
  const h: Handlers = {
    "daemon.status": async () => s.status(),
    "daemon.stop": async (_p, ctx) => s.killSwitch.stop(ctx.actor, (fn) => ctx.commit(fn)),
    "daemon.start": async (_p, ctx) => s.killSwitch.start(ctx.actor, (fn) => naming(ctx).commit(fn)),
    "daemon.shutdown": async (p, ctx) => {
      const control = s.shutdown;
      if (!control) throw new HandlerError(error("unavailable", "daemon.shutdown is not available"));
      // Stored with the key first: a retry after the restart gets this answer and shuts nothing down.
      return ctx.commit(() => control.request(ctx.actor, p.restart === true ? { restart: true } : {}));
    },
    "inbound.list": async (p) => {
      // The owner commands' hourly sweep (T18) closes stale lists; a read does too.
      expireArrivedList(s.db, now());
      const filter = p.reason === undefined ? {} : { reason: p.reason };
      const { items, nextCursor } = await page(
        "inbound.list",
        p,
        LIST_LIMITS["inbound.list"].default,
        (after, n) =>
          listInbound(s.db, filter, after === undefined ? 0 : Number(after), n).map((m) => ({
            item: inboundItem(m),
            key: String(m.queueId),
          })),
      );
      return nextCursor ? { items, nextCursor } : { items };
    },
    "secrets.set": async (p) => {
      try {
        s.secrets.store(p.name, p.value);
      } catch (err) {
        if (!(err instanceof SecretsError)) throw err;
        s.audit?.write({
          actor: "console",
          kind: "secrets.set",
          decision: "refused",
          reason: err.message,
          refs: { name: p.name },
        });
        // A loose secrets folder or file: fixable, then retry. The message never holds the value.
        throw new HandlerError(error("unavailable", err.message));
      }
      const updatedAt = now().toISOString();
      s.audit?.write({ actor: "console", kind: "secrets.set", decision: "stored", refs: { name: p.name } });
      s.secrets
        .changed()
        .catch((err: unknown) => s.log?.(`secrets reload failed: ${(err as Error).message}`));
      return { name: p.name, updatedAt };
    },
  };
  const sessions = s.sessions;
  if (sessions) {
    h["sessions.list"] = async (p) => {
      const { chatId, profile, status } = p;
      const filter = {
        ...(chatId === undefined ? {} : { chatId }),
        ...(profile === undefined ? {} : { profile }),
        ...(status === undefined ? {} : { status }),
      };
      const r = await page("sessions.list", p, LIST_LIMITS["sessions.list"].default, (after, n) =>
        sessions.list(filter, after, n),
      );
      return named(r.nextCursor ? { sessions: r.items, nextCursor: r.nextCursor } : { sessions: r.items });
    };
    h["sessions.show"] = async (p) =>
      named({
        session: fitTranscript(
          await sessions.show(p.sessionId, p.transcriptLimit ?? TRANSCRIPT_LIMIT.default),
        ),
      });
    h["sessions.stop"] = async (p, ctx) => sessions.stop(p.sessionId, naming(ctx));
    h["sessions.start"] = async (p, ctx) =>
      named({ session: await sessions.start(p.sessionId, naming(ctx)) });
    h["sessions.kill"] = async (p, ctx) => sessions.kill(p.sessionId, naming(ctx));
  }
  const jobs = s.jobs;
  if (jobs) {
    h["jobs.list"] = async (p) => {
      const filter = {
        ...(p.kind === undefined ? {} : { kind: p.kind }),
        ...(p.sessionId === undefined ? {} : { sessionId: p.sessionId }),
      };
      const r = await page("jobs.list", p, LIST_LIMITS["jobs.list"].default, (after, n) =>
        jobs.list(filter, after, n),
      );
      return r.nextCursor ? { jobs: r.items, nextCursor: r.nextCursor } : { jobs: r.items };
    };
    h["jobs.pause"] = async (p, ctx) => ({ job: await jobs.pause(p.jobId, ctx) });
    h["jobs.resume"] = async (p, ctx) => ({ job: await jobs.resume(p.jobId, ctx) });
    h["jobs.run"] = async (p, ctx) => ({ job: await jobs.run(p.jobId, ctx) });
    h["jobs.delete"] = async (p, ctx) => {
      await jobs.delete(p.jobId, ctx);
      return { jobId: p.jobId, deleted: true as const };
    };
  }
  const logins = s.logins;
  if (logins) {
    h["logins.list"] = async () => ({ logins: await logins.list() });
    h["logins.record"] = async (p, ctx) => ({ login: await logins.record(p.loginId, ctx) });
  }
  const approvals = s.approvals;
  if (approvals) {
    h["approvals.list"] = async (p) => {
      const { status, approvalId, kind } = p;
      const filter = {
        ...(status === undefined ? {} : { status }),
        ...(approvalId === undefined ? {} : { approvalId }),
        ...(kind === undefined ? {} : { kind }),
      };
      const r = await page("approvals.list", p, LIST_LIMITS["approvals.list"].default, (after, n) =>
        approvals.list(filter, after, n),
      );
      return named(r.nextCursor ? { approvals: r.items, nextCursor: r.nextCursor } : { approvals: r.items });
    };
    h["approvals.decide"] = async (p, ctx) => named({ approval: await approvals.decide(p, naming(ctx)) });
  }
  const memory = s.memory;
  if (memory) {
    h["memory.list"] = async (p) => {
      const r = await page("memory.list", p, LIST_LIMITS["memory.list"].default, (after, n) =>
        memory.list(p.scope, after, n),
      );
      return r.nextCursor ? { facts: r.items, nextCursor: r.nextCursor } : { facts: r.items };
    };
    h["memory.show"] = async (p) => ({ fact: await memory.show(p.scope ?? "persona", p.factId) });
    h["memory.forget"] = async (p, ctx) => ({
      scope: p.scope,
      factId: p.factId,
      ...(await memory.forget(p.scope, p.factId, ctx)),
    });
  }
  if (chats) h["chats.list"] = async () => ({ chats: chats.list() });
  const env = s.env;
  if (env) h["daemon.env"] = async () => env();
  const hostCheck = s.hostCheck;
  if (hostCheck) h["daemon.hostCheck"] = async () => hostCheck();
  const programCheck = s.programCheck;
  if (programCheck) h["daemon.programCheck"] = async () => programCheck();
  const skills = s.skills;
  if (skills) h["daemon.skills"] = async () => skills();
  const manage = s.skillsManage;
  if (manage) {
    h["skills.available"] = async (p) => manage.available(p.source);
    h["skills.show"] = async (p) => manage.show(p.skill);
    h["skills.enable"] = async (p, ctx) => manage.enable(p.kind, p.skill, ctx.actor);
    h["skills.disable"] = async (p, ctx) => manage.disable(p.kind, p.skill, ctx.actor);
  }
  const stats = s.stats;
  if (stats) h["stats.report"] = async (p) => stats(p);
  const repos = s.repos;
  if (repos) {
    h["repos.list"] = async () => repos.list();
    h["repos.fetch"] = async (p, ctx) => {
      const r = await repos.fetch(p.repo, ctx.actor);
      if (!r) throw new HandlerError(error("not_found", `no registered repo ${p.repo}`));
      return r;
    };
  }
  const releases = s.releases;
  if (releases) h["releases.fetch"] = async (_p, ctx) => releases.fetch(ctx.actor);
  const evals = s.evals;
  if (evals) {
    h["evals.list"] = async () => evals.list();
    h["evals.show"] = async (p) => evals.show(p.caseId);
    h["evals.cause"] = async (p, ctx) => evals.cause(p.caseId, p.line, ctx);
    h["evals.delete"] = async (p, ctx) => {
      if ((p.caseId === undefined) === (p.run === undefined))
        throw new HandlerError(error("bad_request", "give exactly one of caseId and run"));
      return evals.delete(p, ctx);
    };
    h["evals.forget"] = async (p, ctx) => evals.forget(p, ctx);
    h["evals.estimate"] = async (p) => evals.estimate(p);
    h["evals.run"] = async (p, ctx) => evals.run(p, ctx);
    h["evals.lint"] = async (p) => evals.lint(p);
    h["evals.check"] = async (p, ctx) => evals.check(p, ctx);
    h["evals.fill"] = async (p, ctx) => evals.fill(p, ctx);
  }
  const shutdown = s.shutdown;
  if (!shutdown) return h;
  // While a clean shutdown runs (T16), every method but `daemon.status` is refused: no new work.
  const gated: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(h) as Array<
    [string, (p: unknown, c: HandlerContext) => Promise<unknown>]
  >) {
    gated[name] =
      name === "daemon.status"
        ? fn
        : async (p: unknown, c: HandlerContext) => {
            if (shutdown.active()) throw new HandlerError(error("unavailable", "fushid is shutting down"));
            return fn(p, c);
          };
  }
  return gated as Handlers;
}
