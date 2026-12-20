// Approvals in the registry (T7, T10, T13), of five kinds: `risky_action` (a tool call the guard holds),
// `memory_write` (a `remember` after outside content), `beyond_group_profile` (a group's request the group
// profile doesn't allow), `brief` (a coding brief drafted in a group) and `job` (a new or changed job). Each stores the exact recorded
// action and its hash; a decision names one action by that hash. A waiter (the guard holding a tool call,
// `remember`'s memory write, the approval desk for a group's request or brief) learns the outcome through
// `outcome`; listeners (the desk: cards, follow-ups) hear every request and resolution after its commit.
// Expiry after 24 hours denies (a timer per approval, and `sweep()` on the wall clock, which catches a
// timer a sleeping machine delayed); a stop, a kill or a restart denies with its reason. Nothing is ever
// approved automatically. What the console and the cards show passes `redact` (known secret values).
import { randomUUID } from "node:crypto";
import { type Approval, error, type Params } from "../../../protocol/v1.ts";
import type { AuditLog } from "../audit/index.ts";
import { cutAt, visible } from "../packs/visible.ts";
import type { Emit, EventHub } from "../protocol/hub.ts";
import type { Keyed } from "../protocol/page.ts";
import { HandlerError } from "../protocol/server.ts";
import type { Db } from "../registry/index.ts";
import { postMessage, postPreview } from "../replychecks/fields.ts";
import type { BriefAction } from "./brief.ts";
import { renderBrief } from "./brief.ts";
import { actionHash, type MemoryWriteAction } from "./hash.ts";

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
/** An approval's action shows at most this many characters (a card that must show it whole checks first). */
export const APPROVAL_DETAIL_MAX = 8000;
const DETAIL_MAX = APPROVAL_DETAIL_MAX;
/** How much of the owner's words, and of a suggestion, a brief's card shows (as the pack editor's). */
export const WRITER_WORDS_SHOWN = { owner: 600, suggestion: 4000 } as const;

/**
 * A brief's card text: the brief, then what FUSHI's brief writer worked from (clean writers step 3): the
 * owner's words (cut, saying so, past `WRITER_WORDS_SHOWN.owner`) and the suggestion it was given, whole (a
 * suggestion is at most 4,000 characters). The brief writer's check keeps the whole within the card.
 */
export function briefDetail(action: BriefAction): string {
  const w = action.writer;
  const cut = (t: string, max: number) =>
    t.length <= max ? t : `${cutAt(t, max)}\n… (cut here: ${t.length - max} more characters)`;
  const from = w
    ? [
        "",
        "Your words it worked from:",
        fence(cut(w.owner.join("\n"), WRITER_WORDS_SHOWN.owner)),
        ...(w.suggestion !== undefined
          ? [
              w.untrusted
                ? "The suggestion it was given, from a session that read outside content:"
                : "FUSHI's suggestion it was given:",
              fence(cut(w.suggestion, WRITER_WORDS_SHOWN.suggestion)),
            ]
          : []),
      ]
    : [];
  return [renderBrief(action.brief), ...from].join("\n");
}

/** `text` at most `max` characters; a longer one is cut with a line saying so, within `max`. */
function cutMarked(text: string, max: number): string {
  if (text.length <= max) return text;
  const keep = cutAt(text, max - 80);
  return `${keep}\n… (cut here: ${text.length - keep.length} more characters didn't fit on the card)`;
}

/** Text in a code block, as a card shows it: invisible characters written out, a fence of its own broken. */
function fence(text: string): string {
  return ["```", ...text.split("\n").map((l) => visible(l).replaceAll("```", "'''")), "```"].join("\n");
}

/** A risky tool call exactly as the session proposed it: the hash covers the tool and its whole input. */
export interface ToolCallAction {
  kind: "tool_call";
  tool: string;
  input: unknown;
  /**
   * A `publish` call (safeguards §2.3: an unrestricted coding session's `push_branch` or `draft_mr`): what its card
   * shows, as fushid built it when the guard held the call. The hash covers it with the input.
   */
  publish?: PublishShown;
}

/** A publish card's text: its title, what is published, and the Approve button's word. */
/**
 * The kind of a group post's card (owner decision 2026-12-14, src/core/sessions/group-post.ts): a post of a DM
 * session under the owner's `sessions.ownerDm.whenMarked: keep`, the group and the exact text.
 */
export const GROUP_POST_KIND = "group_post";

export interface PublishShown {
  /** The approval's kind where it is listed (default `publish`), e.g. `skills_request` for a skills change. */
  kind?: string;
  title: string;
  /** One line: what goes where. */
  summary: string;
  /** Everything the card shows of what is published (the exact text, the diffstat, ...). */
  detail: string;
  /** The Approve button's word, e.g. `Push`. */
  run: string;
  /**
   * A PR step FUSHI's reviewer blocked (clean writers step 5): the card's buttons are the approve word (Open
   * anyway), Send back when `sendBack` (the session gets the findings and tries again) and Discard.
   */
  review?: { sendBack: boolean };
  /**
   * The review verdict the card showed (clean writers step 5): its approval holds for that verdict only (a
   * review run again since, or a new one, isn't it).
   */
  verdict?: string;
}

/**
 * Why a reviewed PR step's card was denied (clean writers step 5): the owner sent it back to the session with
 * the findings, or discarded the step. Recorded as the approval's resolved reason.
 */
export const SEND_BACK_REASON = "sent back";
export const DISCARD_REASON = "discarded";

/**
 * A group's request beyond the group profile: what was asked and why, and, when it names one, the owner
 * profile's manifest tool and its exact input, which fushid runs on approval.
 */
export interface GroupRequestAction {
  kind: "group_request";
  request: string;
  why: string;
  tool?: string;
  input?: unknown;
}

/**
 * A new or changed job (T13): the whole job as the owner's tap creates it. `jobId` names the job a change
 * replaces; without it the tap creates a new one. `destinationChatId` is the chat each run posts to.
 */
export interface JobAction {
  kind: "job";
  jobId?: string;
  label: string;
  schedule: string;
  timeZone: string;
  endsAt?: string;
  brief: string;
  destinationChatId: string;
  posts: "changed" | "always";
  budget: { minutes: number; usd: number };
}

export type RecordedAction =
  | ToolCallAction
  | MemoryWriteAction
  | GroupRequestAction
  | BriefAction
  | JobAction;

export type Via = "console" | "chat" | "timeout";

export type ApprovalOutcome =
  | { status: "approved"; via: Via }
  | { status: "denied" | "expired" | "cancelled"; via: Via; reason?: string };

export interface ApprovalRequest {
  kind: Approval["kind"];
  sessionId: string;
  chatId: string;
  /** Who asked, when the request came from a group. */
  requestedBy?: string;
  reason: string;
  action: RecordedAction;
  riskReasons?: readonly string[];
  outsideContent: boolean;
  /** A `brief`: its row in `briefs`. */
  briefId?: string;
}

/** Told after the commit: a new approval, a resolved one (with how), and the approval's waiter outcome. */
export interface ApprovalListener {
  requested?(a: Approval): void;
  resolved?(a: Approval): void;
  /** A stop or a kill cancelled one session's approvals (`sessionId`), or the kill switch every one. */
  cancelled?(scope: { sessionId?: string; reason: string }): void;
}

export interface ApprovalsOptions {
  db: Db;
  hub: EventHub;
  audit?: Pick<AuditLog, "write">;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  newId?: () => string;
  /** Applied to what the console and the cards show (never to the recorded action or its hash). */
  redact?: (text: string) => string;
}

interface Row {
  approval_id: string;
  kind: Approval["kind"];
  session_id: string;
  chat_id: string;
  requested_by: string | null;
  reason: string;
  action: string;
  action_hash: string;
  risk_reasons: string;
  outside_content: number;
  status: Approval["status"];
  requested_at: string;
  expires_at: string;
  decided_at: string | null;
  decided_via: Via | null;
  resolved_reason: string | null;
}

interface Waiter {
  resolve: (o: ApprovalOutcome) => void;
  promise: Promise<ApprovalOutcome>;
  timer: unknown;
}

export class Approvals {
  readonly #o: ApprovalsOptions;
  readonly #now: () => Date;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #waiters = new Map<string, Waiter>();
  readonly #listeners = new Set<ApprovalListener>();

  constructor(options: ApprovalsOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.#clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** Hears every request and resolution, after its commit. */
  listen(l: ApprovalListener): () => void {
    this.#listeners.add(l);
    return () => this.#listeners.delete(l);
  }

  /** Stores a pending approval and emits `approval.requested`; `outcome` settles once it is decided. */
  request(req: ApprovalRequest): { approval: Approval; outcome: Promise<ApprovalOutcome> } {
    const id = this.#o.newId?.() ?? `a-${randomUUID()}`;
    const at = this.#now();
    const expires = new Date(at.getTime() + APPROVAL_TTL_MS);
    const hash = actionHash(req.action);
    let resolve: (o: ApprovalOutcome) => void = () => {};
    const promise = new Promise<ApprovalOutcome>((r) => {
      resolve = r;
    });
    const approval = this.#o.hub.transaction((emit) => {
      this.#o.db
        .prepare(
          `INSERT INTO approvals (approval_id, kind, session_id, chat_id, requested_by, reason, action, action_hash,
             risk_reasons, outside_content, brief_id, status, requested_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          id,
          req.kind,
          req.sessionId,
          req.chatId,
          req.requestedBy ?? null,
          req.reason,
          JSON.stringify(req.action),
          hash,
          JSON.stringify(req.riskReasons ?? []),
          req.outsideContent ? 1 : 0,
          req.briefId ?? null,
          at.toISOString(),
          expires.toISOString(),
        );
      this.#o.audit?.write({
        actor: req.sessionId,
        kind: "approval.requested",
        decision: "pending",
        reason: req.reason,
        refs: { approvalId: id, kind: req.kind, actionHash: hash, outsideContent: req.outsideContent },
        at,
      });
      const a = this.get(id) as Approval;
      emit("approval.requested", { approval: a });
      this.#o.hub.afterCommit(() => this.#tell("requested", a));
      return a;
    });
    const timer = this.#setTimer(() => this.#expire(id), APPROVAL_TTL_MS);
    this.#waiters.set(id, { resolve, promise, timer });
    return { approval, outcome: promise };
  }

  get(approvalId: string): Approval | undefined {
    const r = this.#o.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId) as
      | Row
      | undefined;
    return r ? toApproval(r, this.#o.redact) : undefined;
  }

  /** Pending approvals, oldest first (the cards owed after the chat platform comes back). */
  pending(): Approval[] {
    const rows = this.#o.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY requested_at, approval_id")
      .all() as unknown as Row[];
    return rows.map((r) => toApproval(r, this.#o.redact));
  }

  /** Whether a waiter in this process holds the approval (its session's turn, or the desk). */
  waited(approvalId: string): boolean {
    return this.#waiters.has(approvalId);
  }

  /**
   * Expires every pending approval past its `expiresAt` on the wall clock (the sweeper, each minute): a
   * timer can fire late after the machine slept. Returns how many expired.
   */
  sweep(): number {
    const now = this.#now().toISOString();
    try {
      return this.#o.hub.transaction((emit) => {
        const ids = this.#o.db
          .prepare("SELECT approval_id FROM approvals WHERE status = 'pending' AND expires_at <= ?")
          .all(now) as Array<{ approval_id: string }>;
        for (const { approval_id } of ids)
          this.#resolve(emit, approval_id, "expired", "timeout", "no decision in 24 hours", "fushid");
        return ids.length;
      });
    } catch {
      return 0;
    }
  }

  /** A pending approval denied by fushid itself (the owner replied with changes: a new approval replaces it). */
  supersede(approvalId: string, reason: string, by: string): boolean {
    return this.#o.hub.transaction((emit) => {
      if (this.get(approvalId)?.status !== "pending") return false;
      this.#resolve(emit, approvalId, "denied", "chat", reason, by);
      return true;
    });
  }

  /** The recorded action of an approval, as stored. */
  action(approvalId: string): RecordedAction | undefined {
    const r = this.#o.db.prepare("SELECT action FROM approvals WHERE approval_id = ?").get(approvalId) as
      | { action: string }
      | undefined;
    return r ? (JSON.parse(r.action) as RecordedAction) : undefined;
  }

  /** The owner's decision, quoting the hash. `not_found`, or `conflict` on a wrong hash or a decided one. */
  decide(
    approvalId: string,
    hash: string,
    decision: "approve" | "deny",
    via: "console" | "chat",
    by: string,
    commit: (fn: (emit: Emit) => Approval) => Approval = (fn) => this.#o.hub.transaction(fn),
  ): Approval {
    const before = this.get(approvalId);
    if (!before) throw new HandlerError(error("not_found", `no approval ${approvalId}`));
    if (before.actionHash !== hash) {
      throw new HandlerError(
        error("conflict", "actionHash does not match the recorded action", {
          reason: "action_hash_mismatch",
        }),
      );
    }
    if (before.status !== "pending") {
      throw new HandlerError(
        error("conflict", `approval ${approvalId} is already ${before.status}`, {
          reason: "already_decided",
          status: before.status,
          ...(before.decidedVia ? { via: before.decidedVia } : {}),
          ...(before.decidedAt ? { decidedAt: before.decidedAt } : {}),
        }),
      );
    }
    const status = decision === "approve" ? "approved" : "denied";
    return commit((emit) => {
      this.#resolve(emit, approvalId, status, via, undefined, by);
      return this.get(approvalId) as Approval;
    });
  }

  /**
   * The owner's tap on a reviewed PR step's Send back or Discard (clean writers step 5): a denial with that
   * reason, quoting the hash as `decide` does.
   */
  denyWith(
    approvalId: string,
    hash: string,
    reason: typeof SEND_BACK_REASON | typeof DISCARD_REASON,
    by: string,
  ): Approval {
    const before = this.get(approvalId);
    if (!before) throw new HandlerError(error("not_found", `no approval ${approvalId}`));
    if (before.actionHash !== hash)
      throw new HandlerError(
        error("conflict", "actionHash does not match the recorded action", {
          reason: "action_hash_mismatch",
        }),
      );
    if (before.status !== "pending")
      throw new HandlerError(
        error("conflict", `approval ${approvalId} is already ${before.status}`, {
          reason: "already_decided",
          status: before.status,
        }),
      );
    return this.#o.hub.transaction((emit) => {
      this.#resolve(emit, approvalId, "denied", "chat", reason, by);
      return this.get(approvalId) as Approval;
    });
  }

  /** Denies a session's pending approvals (a stop or a kill), inside the caller's transaction. */
  cancelSession(sessionId: string, reason: string, via: Via, emit: Emit, by = "fushid"): number {
    const ids = this.#o.db
      .prepare("SELECT approval_id FROM approvals WHERE session_id = ? AND status = 'pending'")
      .all(sessionId) as Array<{ approval_id: string }>;
    for (const { approval_id } of ids) this.#resolve(emit, approval_id, "denied", via, reason, by);
    this.#o.hub.afterCommit(() => this.#tell("cancelled", { sessionId, reason }));
    return ids.length;
  }

  /** Denies every pending approval (the kill switch's stop), inside the caller's transaction. */
  cancelAll(reason: string, via: Via, emit: Emit, by = "fushid"): number {
    const ids = this.#o.db
      .prepare("SELECT approval_id FROM approvals WHERE status = 'pending'")
      .all() as Array<{
      approval_id: string;
    }>;
    for (const { approval_id } of ids) this.#resolve(emit, approval_id, "denied", via, reason, by);
    this.#o.hub.afterCommit(() => this.#tell("cancelled", { reason }));
    return ids.length;
  }

  /**
   * At start: a pending approval whose waiter died with the last fushid can't run anymore (the turn that
   * held it, or `remember`'s write, is gone), so it is cancelled with reason `restart` (not refused: the
   * resumed turn asks again, upgrade walkthrough §2.9). A group's request and
   * a brief wait on no turn: they stay pending, and the approval desk acts on their decision.
   */
  denyLeftovers(): number {
    return this.#o.hub.transaction((emit) => {
      const ids = this.#o.db
        .prepare(
          "SELECT approval_id FROM approvals WHERE status = 'pending' AND kind IN ('risky_action', 'memory_write')",
        )
        .all() as Array<{ approval_id: string }>;
      let n = 0;
      for (const { approval_id } of ids) {
        if (this.#waiters.has(approval_id)) continue;
        // Cancelled, not refused (upgrade walkthrough §2.9, G9): the resumed turn asks again.
        this.#resolve(emit, approval_id, "cancelled", "timeout", "restart", "fushid");
        n++;
      }
      return n;
    });
  }

  /** An approved action finished: `approval.ran`. */
  ran(approvalId: string, sessionId: string, outcome: "succeeded" | "failed", err?: string): void {
    this.#o.hub.publish("approval.ran", {
      approvalId,
      sessionId,
      at: this.#now().toISOString(),
      outcome,
      ...(err === undefined ? {} : { error: err.slice(0, 1000) }),
    });
  }

  list(
    filter: Pick<Params<"approvals.list">, "status" | "approvalId" | "kind">,
    after: string | undefined,
    limit: number,
  ): Keyed<Approval>[] {
    const where: string[] = [];
    const values: string[] = [];
    if (filter.status === "pending") where.push("status = 'pending'");
    if (filter.status === "resolved") where.push("status <> 'pending'");
    if (filter.approvalId !== undefined) {
      where.push("approval_id = ?");
      values.push(filter.approvalId);
    }
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      values.push(filter.kind);
    }
    if (after !== undefined) {
      const [at, id] = splitKey(after);
      where.push("(requested_at < ? OR (requested_at = ? AND approval_id < ?))");
      values.push(at, at, id);
    }
    const rows = this.#o.db
      .prepare(
        `SELECT * FROM approvals ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY requested_at DESC, approval_id DESC LIMIT ?`,
      )
      .all(...values, limit) as unknown as Row[];
    return rows.map((r) => ({
      item: toApproval(r, this.#o.redact),
      key: `${r.requested_at}|${r.approval_id}`,
    }));
  }

  #expire(approvalId: string): void {
    try {
      this.#o.hub.transaction((emit) => {
        const a = this.get(approvalId);
        if (a?.status === "pending")
          this.#resolve(emit, approvalId, "expired", "timeout", "no decision in 24 hours", "fushid");
      });
    } catch {
      // The registry is closing; the next start denies it as a leftover.
    }
  }

  #resolve(
    emit: Emit,
    approvalId: string,
    status: "approved" | "denied" | "expired" | "cancelled",
    via: Via,
    reason: string | undefined,
    by: string,
  ): void {
    const at = this.#now().toISOString();
    const changed = this.#o.db
      .prepare(
        `UPDATE approvals SET status = ?, decided_at = ?, decided_via = ?, resolved_reason = ?
         WHERE approval_id = ? AND status = 'pending'`,
      )
      .run(status, at, via, reason ?? null, approvalId);
    if (Number(changed.changes) !== 1) return;
    const a = this.get(approvalId) as Approval;
    this.#o.audit?.write({
      actor: by,
      kind: "approval.resolved",
      decision: status,
      ...(reason === undefined ? {} : { reason }),
      refs: { approvalId, via, sessionId: a.sessionId },
    });
    emit("approval.resolved", {
      approvalId,
      sessionId: a.sessionId,
      status,
      decidedAt: at,
      via,
      ...(reason === undefined ? {} : { resolvedReason: reason }),
    });
    this.#o.hub.afterCommit(() => this.#tell("resolved", a));
    const w = this.#waiters.get(approvalId);
    if (!w) return;
    this.#waiters.delete(approvalId);
    this.#clearTimer(w.timer);
    const outcome: ApprovalOutcome =
      status === "approved"
        ? { status, via }
        : reason === undefined
          ? { status, via }
          : { status, via, reason };
    this.#o.hub.afterCommit(() => w.resolve(outcome));
  }

  #tell(what: "requested" | "resolved", a: Approval): void;
  #tell(what: "cancelled", scope: { sessionId?: string; reason: string }): void;
  #tell(what: keyof ApprovalListener, arg: Approval | { sessionId?: string; reason: string }): void {
    for (const l of this.#listeners) {
      try {
        (l[what] as ((x: typeof arg) => void) | undefined)?.call(l, arg);
      } catch {
        // A listener's failure (a card that couldn't be built) never undoes the approval.
      }
    }
  }
}

function splitKey(key: string): [string, string] {
  const i = key.indexOf("|");
  return i < 0 ? [key, ""] : [key.slice(0, i), key.slice(i + 1)];
}

function toApproval(r: Row, redact: (text: string) => string = (t) => t): Approval {
  const action = JSON.parse(r.action) as RecordedAction;
  const a: Approval = {
    approvalId: r.approval_id,
    kind: r.kind,
    sessionId: r.session_id,
    chatId: r.chat_id,
    requestedAt: r.requested_at,
    expiresAt: r.expires_at,
    reason: redact(r.reason),
    action: describe(action, redact),
    actionHash: r.action_hash,
    riskReasons: JSON.parse(r.risk_reasons) as string[],
    outsideContent: r.outside_content === 1,
    status: r.status,
  };
  if (action.kind === "memory_write") a.memory = { scope: action.scope, factId: action.factId };
  if (r.requested_by !== null) a.requestedBy = r.requested_by;
  if (r.decided_at !== null) a.decidedAt = r.decided_at;
  if (r.decided_via !== null) a.decidedVia = r.decided_via;
  if (r.resolved_reason !== null) a.resolvedReason = r.resolved_reason;
  return a;
}

/**
 * How the card and the console show the recorded action: kind, one line, and the whole of it, through
 * `redact` (known secret values never shown).
 */
export function describe(
  action: RecordedAction,
  redact: (text: string) => string = (t) => t,
): Approval["action"] {
  const shown = (a: Approval["action"]): Approval["action"] => ({
    kind: a.kind,
    summary: redact(a.summary).slice(0, 300),
    // Never a silent cut (clean writers step 3, independent review): a cut says so.
    detail: cutMarked(redact(a.detail), DETAIL_MAX),
  });
  if (action.kind === "memory_write") {
    const title = action.title ?? action.factId;
    return shown({
      kind: "memory_write",
      summary: action.held
        ? `Let later sessions read ${action.scope.slice(5)} repo memory: ${action.held.map((f) => f.file).join(", ")}`
        : action.scope.startsWith("repo:")
          ? `Change ${action.scope.slice(5)} repo memory: ${action.factId}.md`
          : `Remember (${action.type ?? "other"}, ${action.scope}): ${title}`,
      detail: action.diff ?? action.text,
    });
  }
  if (action.kind === "group_request") {
    const lines = [`request: ${action.request}`, `why: ${action.why}`];
    if (action.tool) lines.push(`runs: ${action.tool} ${JSON.stringify(action.input ?? {}, null, 2)}`);
    return shown({
      kind: "group_request",
      summary: (action.request.split("\n")[0] ?? "").trim(),
      detail: lines.join("\n"),
    });
  }
  if (action.kind === "job") {
    const lines = [
      `label: ${action.label}`,
      `schedule: ${action.schedule} (${action.timeZone})${action.endsAt ? ` until ${action.endsAt}` : ""}`,
      `posts to: ${action.destinationChatId}`,
      `posts: ${action.posts === "always" ? "every run" : "only when the result changed"}`,
      `budget: ${action.budget.minutes} min, about US$${action.budget.usd} a run`,
      `brief: ${action.brief}`,
    ];
    return shown({
      kind: "job",
      summary: `${action.jobId ? `Change job ${action.jobId}` : "New job"}: ${action.label}`,
      detail: lines.join("\n"),
    });
  }
  if (action.kind === "brief") {
    const b = action.brief;
    return shown({
      kind: "brief",
      summary: `${b.goal === "fix" ? "Fix" : "Reproduce"} in ${b.repoId}: ${(b.scope.split("\n")[0] ?? "").trim()}`,
      detail: briefDetail(action),
    });
  }
  if (action.publish)
    return shown({
      kind: action.publish.kind ?? "publish",
      summary: action.publish.summary,
      detail: action.publish.detail,
    });
  const input = (typeof action.input === "object" && action.input !== null ? action.input : {}) as Record<
    string,
    unknown
  >;
  // `post_to_group` (the knowledge hold): the whole post as it would go out, text or card, field by field.
  if (action.tool.endsWith("__post_to_group")) {
    const built = postMessage(input);
    const group = String(input.group ?? "");
    if (built.ok)
      return shown({
        kind: action.tool.toLowerCase(),
        summary: `Post ${built.message.form === "details" ? "a card " : ""}to ${group}`,
        detail: `To: ${group}\n\n${postPreview(built.message)}`,
      });
  }
  const first =
    typeof input.command === "string"
      ? input.command
      : typeof input.file_path === "string"
        ? `${action.tool} ${input.file_path}`
        : action.tool;
  return shown({
    kind: action.tool.toLowerCase(),
    summary: first.split("\n")[0] ?? "",
    detail: JSON.stringify(action.input, null, 2),
  });
}
