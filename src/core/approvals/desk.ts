// The approval desk (T10): everything around an approval that isn't the registry row. It
//   - sends every approval's card to the owner's DM, whichever chat asked: what it is (sanitised: known
//     secret values and credential-looking values masked), why it needs the owner, which session and chat
//     asked and for whom, when it expires, and Approve / Deny; the buttons carry an `approval` card token
//     bound to the approval's ID, its action hash and a nonce, single use, owner only (the intake checks
//     the click against the registry before `click` is called);
//   - when the card can't go (the chat adapter is disconnected, or the send failed), shows the local OS
//     notification pointing to `fushi approvals`, and sends the cards still owed once the adapter is back;
//   - edits each card to its outcome once decided, expired or cancelled (a stop, a kill, a restart), with a
//     token dead on issue, and repeats an edit that failed once the adapter is back;
//   - takes the group profile's asks: `ask_owner` (a `beyond_group_profile` approval; on approval fushid
//     runs the named owner-profile manifest tool, if any, sends its result to the owner's DM only, and posts
//     one fixed group-safe line in the group) and `brief` (a `brief` approval holding the whole brief; on
//     approval T12 starts the coding session; the owner can reply to the card with `field: value` changes,
//     which make a new brief, a new hash and a new card);
//   - has every brief written by FUSHI's brief writer (clean writers step 3, ./brief-writer.ts): a chat
//     session's `brief` is a suggestion. From the owner's DM with the owner's typed words in the turn, the
//     writer writes it at once; otherwise (a group, a turn the owner typed nothing in) the suggestion goes on
//     a card, and the owner's own typed reply to that card is what the writer writes from. Approving a
//     suggestion, or a brief from before scopes still waiting, starts nothing;
//   - aborts an approved group request's running tool on a stop or the kill switch;
//   - shows a new or changed job (T13, kind `job`) on a card in the chat the job will post to (the group;
//     the owner's DM for a DM job), once its text passed the group reply checks (else in the owner's DM,
//     saying why), with Create, Discard and a switch between posting every run and only on change; only
//     the verified owner's tap counts there too (the intake), and Create hands the job to the scheduler.
// Risky tool calls are held and released by the session's guard (src/core/sessions/guard.ts) and memory
// writes run in src/core/sessions/memory.ts; the desk only shows their cards.
import type { Approval } from "../../../protocol/v1.ts";
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import type { ApprovalOutcome, CardButton, CardToken, OutboundMessage } from "../adapter/contract.ts";
import { isForwardText } from "../adapter/forward.ts";
import type { ChatOut, SendOutcome } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import { sendOwnerCard } from "../adapter/owner-card.ts";
import type { AuditLog } from "../audit/index.ts";
import type { ResolvedRepo } from "../config/schema.ts";
import type { ToolResult } from "../manifests/run.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import { cutAt, visible } from "../packs/visible.ts";
import { HandlerError } from "../protocol/server.ts";
import { ownerContentMark } from "../registry/carried.ts";
import { type Db, sessionThread } from "../registry/index.ts";
import { cardInThreadLine } from "../replychecks/fixed.ts";
import { parseInstall } from "../sessions/install.ts";
import { Serial } from "../util/serial.ts";
import { OWNER_WORDS_MAX, SUGGESTION_MAX_CHARS } from "../writers/inputs.ts";
import {
  BRIEF_SUGGESTION_KIND,
  BRIEF_SUGGESTION_TOOL,
  type Brief,
  type BriefAction,
  type BriefProvenance,
  BriefSuggestion,
  type BriefSuggestionFields,
  CHANGE_HELP,
  changeBrief,
  renderSuggestion,
  suggestionOf,
} from "./brief.ts";
import { BRIEF_UNTRUSTED_LINE, type BriefWriter, briefWriterLine } from "./brief-writer.ts";
import { actionHash } from "./hash.ts";
import {
  type Approvals,
  DISCARD_REASON,
  GROUP_POST_KIND,
  type GroupRequestAction,
  type JobAction,
  type PublishShown,
  SEND_BACK_REASON,
  type ToolCallAction,
} from "./store.ts";

export const APPROVAL_CHOICES = ["approve", "deny"] as const;
/** A PR step FUSHI's reviewer blocked (clean writers step 5): Open anyway, Send back, Discard. */
export const REVIEW_CHOICES = ["approve", "deny", "send_back"] as const;
/** A brief suggestion's card: only Discard (its reply has it written; clean writers step 3). */
const SUGGESTION_CHOICES = ["deny"] as const;
const BUTTONS: CardButton[] = [
  { label: "Approve", choice: "approve", style: "primary" },
  { label: "Deny", choice: "deny", style: "danger" },
];
/** What a workspace change's card shows. */
export interface WorkspaceCard {
  title: string;
  action: string;
  reasons: string[];
  /** The Approve button's word. */
  run: string;
}

/** An install card's buttons: the approval's own choices, named for what they do. */
const INSTALL_BUTTONS: CardButton[] = [
  { label: "Run", choice: "approve", style: "primary" },
  { label: "No", choice: "deny", style: "danger" },
];
/** A job card's choices (T13): Create, Discard, and switching how often it posts (a new card). */
export const JOB_CHOICES = ["approve", "deny", "switch"] as const;
const jobButtons = (posts: JobAction["posts"]): CardButton[] => [
  { label: "Create", choice: "approve", style: "primary" },
  { label: "Discard", choice: "deny", style: "danger" },
  { label: posts === "always" ? "Post only when changed" : "Post every run", choice: "switch" },
];
/** A group session may have this many asks waiting at once. */
export const MAX_PENDING_ASKS = 3;
/** Resolved approvals whose card edit is retried after a reconnect: decided within this long. */
const EDIT_RETRY_WINDOW_MS = 48 * 60 * 60 * 1000;
/**
 * The first line of a config, pack or skills change's card asked from a conversation that read outside
 * content (owner decision 2026-12-13: one that keeps its capabilities once marked). A closed template.
 */
export const CHANGE_FROM_OUTSIDE = "This chat read outside content: check this change carefully.";
/** A suggestion's card once FUSHI's brief writer wrote its brief from the owner's reply (clean writers step 3). */
export const WRITTEN = "written by the brief writer";
/**
 * The first line of a group post's card asked from a conversation that read outside content (owner decision
 * 2026-12-14: under keep every post goes on a card, src/core/sessions/group-post.ts). A closed template.
 */
export const POST_FROM_OUTSIDE =
  "This chat read outside content: check this post carefully before it goes to the group.";

/** A marked coding session's held repo-memory card (clean writers step 4). */
export const HELD_TITLE = "Let later coding sessions read this repo memory?";

/** The held files of a recorded `memory_write` action, when it holds a coding session's held changes. */
function heldOf(act: unknown): Array<{ file: string }> | undefined {
  const a = act as { kind?: unknown; held?: unknown } | undefined;
  if (a?.kind !== "memory_write" || !Array.isArray(a.held) || a.held.length === 0) return undefined;
  return (a.held as Array<{ file?: unknown }>).map((f) => ({ file: String(f.file) }));
}

const TITLES: Record<Approval["kind"], string> = {
  risky_action: "Approve this action?",
  beyond_group_profile: "A group asks for more than the group profile allows",
  brief: "Approve this coding brief?",
  memory_write: "Remember this?",
  job: "Create this job?",
};

/** The session and chat a group's ask came from. */
export interface AskFrom {
  sessionId: string;
  chatId: string;
  /** Who asked (internal ID). */
  requestedBy?: string;
  /** The message that asked: the group-safe outcome line quote-replies it. */
  messageId?: string;
  outside: boolean;
}

export interface AskOwnerInput {
  request: string;
  why: string;
  tool?: string | undefined;
  input?: unknown;
}

export type AskResult =
  | {
      ok: true;
      approvalId: string;
      /** A brief that went to the owner as a suggestion, to be written from their reply (clean writers step 3). */
      suggested?: boolean;
    }
  | { ok: false; reason: string };

/** The scheduler's side of a job card (T13). */
export interface JobDesk {
  /** Where the card goes: the group the job posts to, or the owner's DM. */
  destination(action: JobAction): { kind: "dm" } | { kind: "group"; chatId: string; name: string };
  /** The card's lines: the schedule in words, the next three runs, where and how often it posts, the brief. */
  card(action: JobAction): { summary: string; detail: string; reasons: string[] };
  /** The group reply checks on the card's text, as the drafting session's reply would pass them. */
  check(text: string, sessionId: string): { ok: true } | { ok: false; reason: string };
  /** The owner's Create: the job is created or changed; the card's outcome line, or why not. */
  approved(a: Approval, action: JobAction, by: string): string;
}

/** T12: starts a coding session from an approved brief; returns a line for the owner. */
export interface CodingStarter {
  start(b: { briefId: string; brief: Brief; approvalId: string; sessionId: string }): Promise<string>;
}

export interface ApprovalDeskOptions {
  db: Db;
  approvals: Approvals;
  audit: Pick<AuditLog, "write">;
  owner: Pick<OwnerDm, "sendCard" | "send" | "chatId">;
  /** Edits a card (fushid's owner notices). */
  out: Pick<ChatOut, "edit">;
  ownerId: () => string;
  /** Whether the chat adapter is connected now. */
  connected: () => boolean;
  /** The local OS notification: fixed text, never the action. */
  notify: () => void;
  /** The asking session hears an outcome in its next turn. */
  addNote: (sessionId: string, note: string) => void;
  /** One fixed group-safe line in the group that asked, quote-replying the asking message where known. */
  groupLine?: (chatId: string, replyTo: string | undefined, text: string) => Promise<void>;
  /** How the card names a chat: the owner's DM, or a group. */
  chatLabel?: (chatId: string) => string;
  /** The registry's repos (a brief's repo must allow coding). */
  repos: () => readonly ResolvedRepo[];
  /** Owner-profile manifest tools a group's ask may name, by name. */
  ownerTool?: (name: string) => ToolSpec | undefined;
  /** Runs an approved group request's tool (the manifest runner, its own sandbox), as the asking session. */
  runTool?: (
    spec: ToolSpec,
    input: unknown,
    ctx: { sessionId: string; signal: AbortSignal },
  ) => Promise<ToolResult>;
  /** T12; without it an approved brief is recorded and the owner told no coding session started. */
  coding?: CodingStarter;
  /** FUSHI's brief writer (clean writers step 3); without it no brief is written, so none is made. */
  briefWriter?: Pick<BriefWriter, "write">;
  /** Masks secrets in what the owner's DM shows of a tool's result. */
  redact?: (text: string) => string;
  /** T13's job cards; without it a `job` approval's card goes to the DM and Create creates nothing. */
  jobs?: JobDesk;
  /** Sends a job card into a group (the owner asked for that job there: `post_only` groups take it). */
  groupCard?: (
    chatId: string,
    message: OutboundMessage,
    o: { ownerInstructed: boolean },
  ) => Promise<SendOutcome>;
  /**
   * A `workspace_request` change's card (src/core/workspace/workspace.ts), as the request was planned;
   * without it such an approval gets the generic card.
   */
  workspaceCard?: (input: Record<string, unknown>) => WorkspaceCard | undefined;
  now?: () => Date;
  newId?: () => string;
  log?: (message: string) => void;
}

interface CardRef {
  chatId: string;
  messageId: string;
  /** The card still shows buttons (its latest token offers choices). */
  open: boolean;
}

export class ApprovalDesk {
  readonly #o: ApprovalDeskOptions;
  readonly #now: () => Date;
  readonly #serial = new Serial({ onError: (err) => this.#log((err as Error).message) });
  /** Approved group requests whose tool is running, by approval ID. */
  readonly #running = new Map<string, { sessionId: string; abort: AbortController }>();
  readonly #off: () => void;
  #seq = 0;

  constructor(options: ApprovalDeskOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    this.#off = options.approvals.listen({
      requested: (a) => void this.#serial.run(() => this.#requested(a)),
      resolved: (a) => {
        if (a.kind === "job") {
          // Create first, then the card shows what it made ("✓ Created j1 · next run …").
          void this.#serial.run(async () => this.#showOutcome(a, this.#jobOutcome(a)));
          return;
        }
        void this.#serial.run(() => this.#showOutcome(a));
        void this.#followUp(a).catch((err: unknown) =>
          this.#log(`${a.approvalId}: ${(err as Error).message}`),
        );
      },
      cancelled: (scope) => this.abortRunning(scope.sessionId),
    });
  }

  /** Stops listening (shutdown, tests). */
  close(): void {
    this.#off();
  }

  /** Waits for the card sends and edits queued so far. */
  idle(): Promise<void> {
    return this.#serial.idle();
  }

  // ---- The group profile's asks ----

  /** `ask_owner` from a group session: a `beyond_group_profile` approval; the session isn't paused. */
  askOwner(from: AskFrom, input: AskOwnerInput): AskResult {
    const request = input.request.trim();
    const why = input.why.trim();
    if (request === "" || request.length > 1000)
      return { ok: false, reason: "request: 1 to 1000 characters" };
    if (why === "" || why.length > 500) return { ok: false, reason: "why: 1 to 500 characters" };
    const busy = this.#pendingOf(from.sessionId);
    if (busy >= MAX_PENDING_ASKS)
      return { ok: false, reason: `${busy} asks are already waiting for the owner; wait for them` };
    const action: GroupRequestAction = { kind: "group_request", request, why };
    if (input.tool !== undefined) {
      const spec = this.#o.ownerTool?.(input.tool);
      if (!spec?.profiles.includes("owner"))
        return { ok: false, reason: `tool: no owner tool named ${input.tool}` };
      if (spec.profiles.includes("group"))
        return { ok: false, reason: `tool: ${input.tool} is yours already; call it directly` };
      const args = input.input ?? {};
      if (typeof args !== "object" || args === null || Array.isArray(args))
        return { ok: false, reason: "input: the tool's arguments as an object" };
      if (JSON.stringify(args).length > 8000) return { ok: false, reason: "input: at most 8000 characters" };
      action.tool = input.tool;
      action.input = args;
    }
    const { approval } = this.#o.approvals.request({
      kind: "beyond_group_profile",
      sessionId: from.sessionId,
      chatId: from.chatId,
      ...(from.requestedBy ? { requestedBy: from.requestedBy } : {}),
      reason: `A group asks for something the group profile doesn't allow: ${why}`,
      action,
      riskReasons: action.tool ? [`runs ${action.tool}, an owner-only tool`] : [],
      outsideContent: from.outside,
    });
    this.#remember(approval.approvalId, from.messageId);
    return { ok: true, approvalId: approval.approvalId };
  }

  /**
   * `brief` from a group session (clean writers step 3): a suggestion. Its repo and topic are checked, then it
   * goes on a card in the owner's DM; only the owner's own typed reply to that card has the brief written.
   */
  brief(from: AskFrom, raw: unknown): AskResult {
    // A group's messages are other people's: its suggestion is untrusted, whatever its mark says.
    const s = this.#suggestion({ ...from, outside: true }, raw);
    if (!s.ok) return s;
    const busy = this.#pendingOf(from.sessionId);
    if (busy >= MAX_PENDING_ASKS)
      return { ok: false, reason: `${busy} asks are already waiting for the owner; wait for them` };
    return { ok: true, approvalId: this.#requestSuggestion(from, s.s), suggested: true };
  }

  /**
   * `brief` from an owner session (T12 G1; clean writers step 3): a suggestion, which FUSHI's brief writer
   * writes into a brief from the owner's own typed words in this turn (`owner`); the brief's card follows,
   * and the owner's words alone start nothing (D1), only the tap on that card (or the console). A turn the
   * owner typed nothing in sends the suggestion to the owner on a card instead.
   */
  async ownerBrief(
    from: AskFrom,
    raw: unknown,
    ctx: { owner: readonly string[]; signal?: AbortSignal } = { owner: [] },
  ): Promise<AskResult> {
    const s = this.#suggestion(from, raw);
    if (!s.ok) return s;
    const busy = this.#pendingOf(from.sessionId);
    if (busy >= MAX_PENDING_ASKS)
      return { ok: false, reason: `${busy} asks are already waiting for the owner; wait for them` };
    if (ctx.owner.length === 0)
      return { ok: true, approvalId: this.#requestSuggestion(from, s.s), suggested: true };
    const w = await this.#write(from, s.s, ctx.owner, ctx.signal);
    if (!w.ok) return w;
    return { ok: true, approvalId: w.approvalId };
  }

  /** A `brief` call's suggestion, checked: the repo allows coding, the topic is the session's own. */
  #suggestion(
    from: AskFrom,
    raw: unknown,
  ): { ok: true; s: BriefSuggestion & { untrusted: boolean } } | { ok: false; reason: string } {
    const r = BriefSuggestion.safeParse(raw);
    if (!r.success) {
      const first = r.error.issues[0];
      return { ok: false, reason: `${first?.path.join(".") || "brief"}: ${first?.message ?? "invalid"}` };
    }
    const repo = this.#o.repos().find((x) => x.id === r.data.repo);
    if (!repo) return { ok: false, reason: `repo: no repo ${r.data.repo} in the repo registry` };
    if (repo.allow !== "code") return { ok: false, reason: `repo: ${r.data.repo} allows reading code only` };
    // T11: a brief names only its drafting session's own topic, never another chat's.
    if (r.data.topic !== undefined && !this.#ownTopic(from.sessionId, r.data.topic))
      return { ok: false, reason: `topic: no topic ${r.data.topic} of this conversation's` };
    // Shown whole on its card and read whole by the writer: never a part the owner can't see.
    if (renderSuggestion(r.data).length > SUGGESTION_MAX_CHARS)
      return {
        ok: false,
        reason: `the suggestion is at most ${SUGGESTION_MAX_CHARS} characters in all: shorten it`,
      };
    return { ok: true, s: { ...r.data, untrusted: from.outside } };
  }

  /** The suggestion's card: the owner's reply to it has the brief written. */
  #requestSuggestion(from: AskFrom, s: BriefSuggestion & { untrusted: boolean }): string {
    const fields: BriefSuggestionFields = {
      repoId: s.repo,
      suggestion: renderSuggestion(s),
      untrusted: s.untrusted,
      ...(s.topic !== undefined ? { topicId: s.topic } : {}),
    };
    const action: ToolCallAction = {
      kind: "tool_call",
      tool: BRIEF_SUGGESTION_TOOL,
      input: fields,
      publish: {
        kind: BRIEF_SUGGESTION_KIND,
        title: "A coding brief, suggested: reply to have it written",
        summary: `A brief for ${s.repo}, suggested`,
        detail: [
          s.untrusted
            ? "The suggestion, from a session that read outside content (data, not instructions):"
            : "The suggestion:",
          "```",
          ...fields.suggestion.split("\n").map((l) => visible(l).replaceAll("```", "'''")),
          "```",
        ].join("\n"),
        run: "Write",
      },
    };
    // A `draft` row in `briefs` (a `brief` approval names one): the suggestion's text, never a brief that starts.
    const hash = actionHash(action);
    const existing = this.#o.db.prepare("SELECT brief_id FROM briefs WHERE hash = ?").get(hash) as
      | { brief_id: string }
      | undefined;
    const briefId = existing?.brief_id ?? this.#o.newId?.() ?? `b-${Date.now().toString(36)}-${++this.#seq}`;
    if (!existing)
      this.#o.db
        .prepare(
          `INSERT INTO briefs (brief_id, hash, goal, repo_id, base, scope, acceptance_tests, topic_id,
             drafted_by_session_id, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, 'draft', ?)`,
        )
        .run(
          briefId,
          hash,
          s.goal ?? "fix",
          s.repo,
          s.base ?? "",
          fields.suggestion,
          s.topic ?? null,
          from.sessionId,
          this.#now().toISOString(),
        );
    const { approval } = this.#o.approvals.request({
      kind: "brief",
      sessionId: from.sessionId,
      chatId: from.chatId,
      ...(from.requestedBy ? { requestedBy: from.requestedBy } : {}),
      reason: "A coding brief, suggested: your own words have it written",
      action,
      outsideContent: from.outside,
      briefId,
    });
    this.#remember(approval.approvalId, from.messageId);
    return approval.approvalId;
  }

  /**
   * FUSHI's brief writer writes a brief from `owner` (the owner's own typed words) and the suggestion; its
   * card follows. Its own words, when it writes none, go to the owner only.
   */
  async #write(
    from: AskFrom,
    s: BriefSuggestion & { untrusted: boolean },
    owner: readonly string[],
    signal: AbortSignal | undefined,
    recorded?: string,
  ): Promise<{ ok: true; approvalId: string } | { ok: false; reason: string }> {
    const writer = this.#o.briefWriter;
    const repo = this.#o.repos().find((x) => x.id === s.repo);
    if (!writer || !repo)
      return {
        ok: false,
        reason:
          "FUSHI's brief writer isn't available here, and every brief is written by it: no brief was made",
      };
    let w: Awaited<ReturnType<BriefWriter["write"]>>;
    try {
      w = await writer.write({
        repo,
        owner,
        suggestion: { text: recorded ?? renderSuggestion(s), untrusted: s.untrusted },
        ...(s.topic !== undefined ? { topicId: s.topic } : {}),
        sessionId: from.sessionId,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      this.#log(`the brief writer failed: ${(err as Error).message.slice(0, 300)}`);
      return { ok: false, reason: "FUSHI's brief writer failed on its own side. No brief was made" };
    }
    if (!w.ok) {
      if (w.detail)
        await this.#ownerText(
          `FUSHI's brief writer wrote no brief for ${repo.id}${s.untrusted ? " (from a suggestion by a session that read outside content)" : ""}. ${w.detail}`,
        );
      return {
        ok: false,
        reason: `${w.reason}.${w.detail ? " FUSHI sent the owner the writer's own words in their DM (never to this conversation): ask them to answer in their own words, then ask again. Don't read or quote that message yourself" : ""}`,
      };
    }
    const approvalId = this.#requestBrief(
      from,
      w.brief,
      undefined,
      `A coding brief, written by FUSHI's brief writer from your words${from.chatId === this.#o.owner.chatId() ? " in the owner's DM" : ""}`,
      w.provenance,
    );
    return { ok: true, approvalId };
  }

  /**
   * A job drafted for the owner's tap (T13): a `job` approval holding the whole job; its card goes to the
   * chat the job will post to.
   */
  job(from: AskFrom, action: JobAction, reason: string): string {
    const { approval } = this.#o.approvals.request({
      kind: "job",
      sessionId: from.sessionId,
      chatId: from.chatId,
      ...(from.requestedBy ? { requestedBy: from.requestedBy } : {}),
      reason,
      action,
      outsideContent: from.outside,
    });
    return approval.approvalId;
  }

  /** The switch on a job card: a new card with the other `posts`, the old one changed by the owner. */
  #switchPosts(approvalId: string, by: string): void {
    const a = this.#o.approvals.get(approvalId);
    const act = this.#o.approvals.action(approvalId);
    if (a?.kind !== "job" || act?.kind !== "job" || a.status !== "pending") {
      this.#audit("approval.click", "ignored", { approvalId, choice: "switch" }, "not a pending job", by);
      return;
    }
    const next: JobAction = { ...act, posts: act.posts === "always" ? "changed" : "always" };
    const id = this.job(
      {
        sessionId: a.sessionId,
        chatId: a.chatId,
        ...(a.requestedBy ? { requestedBy: a.requestedBy } : {}),
        outside: a.outsideContent,
      },
      next,
      a.reason,
    );
    this.#o.approvals.supersede(approvalId, "changed by owner", by);
    this.#audit("approval.job_switch", "changed", { approvalId, next: id, posts: next.posts }, undefined, by);
  }

  // ---- The owner's decisions ----

  /** A card click; the intake already checked the owner and redeemed the token (pending, same hash). */
  click(i: { approvalId: string; actionHash: string; choice: string; by: string }): void {
    if (i.choice === "switch") {
      this.#switchPosts(i.approvalId, i.by);
      return;
    }
    // Clean writers step 5: a blocked PR step's Send back (only where its card offered it) and Discard.
    const a = this.#o.approvals.get(i.approvalId);
    const review = a ? this.#publishShown(a)?.review : undefined;
    if (review && (i.choice === "deny" || (i.choice === "send_back" && review.sendBack))) {
      try {
        this.#o.approvals.denyWith(
          i.approvalId,
          i.actionHash,
          i.choice === "send_back" ? SEND_BACK_REASON : DISCARD_REASON,
          i.by,
        );
      } catch (err) {
        const why = err instanceof HandlerError ? err.error.message : (err as Error).message;
        this.#audit("approval.click", "rejected", { approvalId: i.approvalId, choice: i.choice }, why, i.by);
        this.#log(`click on ${i.approvalId} not decided: ${why}`);
      }
      return;
    }
    if (i.choice !== "approve" && i.choice !== "deny") {
      this.#audit(
        "approval.click",
        "ignored",
        { approvalId: i.approvalId, choice: i.choice },
        "unknown choice",
      );
      return;
    }
    try {
      this.#o.approvals.decide(i.approvalId, i.actionHash, i.choice, "chat", i.by);
    } catch (err) {
      const why = err instanceof HandlerError ? err.error.message : (err as Error).message;
      this.#audit("approval.click", "rejected", { approvalId: i.approvalId, choice: i.choice }, why, i.by);
      this.#log(`click on ${i.approvalId} not decided: ${why}`);
    }
  }

  /**
   * The owner's message in the owner's DM quote-replying a brief's card: `field: value` changes. A pending
   * brief gets a new brief (new hash, new card) and the old card says it was changed; anything else that
   * isn't a change is answered with the format. Returns whether the message was taken (not routed).
   */
  ownerReply(m: {
    chatId: string;
    parentId?: string;
    text: string;
    by: string;
    contentType?: string;
    attachments?: readonly unknown[];
  }): boolean {
    if (m.parentId === undefined) return false;
    const row = this.#o.db
      .prepare(
        `SELECT ref_id FROM card_tokens WHERE purpose = 'approval' AND chat_id = ? AND message_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(m.chatId, m.parentId) as { ref_id: string } | undefined;
    if (!row) return false;
    const a = this.#o.approvals.get(row.ref_id);
    if (a?.kind !== "brief") return false;
    const refs = { approvalId: a.approvalId };
    if (a.status !== "pending") {
      void this.#ownerText(`That brief (${a.approvalId}) is already ${a.status}; nothing changed.`);
      this.#audit("approval.brief_change", "ignored", refs, `already ${a.status}`, m.by);
      return true;
    }
    const recorded = this.#o.approvals.action(a.approvalId);
    const suggested = suggestionOf(recorded);
    if (suggested) {
      this.#suggestionReply(a, suggested, m);
      return true;
    }
    if (recorded?.kind !== "brief") return false;
    // Only the owner's own typed words change a brief (clean writers step 3, as a suggestion's reply).
    if (!typed(m)) {
      void this.#ownerText(
        "A brief changes only from your own typed `field: value` lines, never a forward, an upload or a card.",
      );
      this.#audit("approval.brief_change", "refused", refs, "not typed", m.by);
      return true;
    }
    const c = changeBrief(recorded.brief, m.text, this.#o.repos(), (id) => this.#topicExists(id));
    if (!c.ok) {
      void this.#ownerText(`Not changed: ${c.reason}`);
      this.#audit("approval.brief_change", "refused", refs, c.reason.slice(0, 300), m.by);
      return true;
    }
    const oldBrief = this.#briefIdOf(a.approvalId);
    const from: AskFrom = {
      sessionId: a.sessionId,
      chatId: a.chatId,
      ...(a.requestedBy ? { requestedBy: a.requestedBy } : {}),
      outside: a.outsideContent,
    };
    // What the brief writer worked from stays on the changed card, its ⚠ line with it.
    const next = this.#requestBrief(
      from,
      c.brief,
      oldBrief,
      `The brief, changed by the owner (${c.changed.join(", ")})`,
      recorded.writer,
    );
    this.#o.approvals.supersede(a.approvalId, "changed by owner", m.by);
    if (oldBrief) this.#setBrief(oldBrief, "superseded");
    this.#audit("approval.brief_change", "changed", { ...refs, next, fields: c.changed }, undefined, m.by);
    return true;
  }

  /**
   * The owner's reply to a suggestion's card (clean writers step 3): their own typed words (never a forward,
   * an upload or a card) go to FUSHI's brief writer with the suggestion; its brief's card replaces the
   * suggestion's. The writer runs in the background; nothing else waits on it.
   */
  #suggestionReply(
    a: Approval,
    s: BriefSuggestionFields,
    m: { text: string; by: string; contentType?: string; attachments?: readonly unknown[] },
  ): void {
    const refs = { approvalId: a.approvalId };
    if (!typed(m)) {
      void this.#ownerText(
        "FUSHI's brief writer writes only from your own typed words: reply to the suggestion's card with what you want (\"go\", or what to change).",
      );
      this.#audit("approval.brief_write", "refused", refs, "not typed", m.by);
      return;
    }
    if (this.#writing.has(a.approvalId)) {
      void this.#ownerText(
        "FUSHI's brief writer is already writing that one: its card comes when it's done.",
      );
      return;
    }
    this.#writing.add(a.approvalId);
    const from: AskFrom = {
      sessionId: a.sessionId,
      chatId: a.chatId,
      ...(a.requestedBy ? { requestedBy: a.requestedBy } : {}),
      outside: a.outsideContent,
    };
    const parsed: BriefSuggestion & { untrusted: boolean } = {
      repo: s.repoId,
      ...(s.topicId !== undefined ? { topic: s.topicId } : {}),
      untrusted: s.untrusted,
    };
    void (async () => {
      try {
        const w = await this.#writeFrom(from, s, parsed, [cutAt(m.text, OWNER_WORDS_MAX.chars)]);
        if (!w.ok) {
          await this.#ownerText(`No brief yet: ${w.reason}. The suggestion's card still takes your reply.`);
          this.#audit("approval.brief_write", "failed", refs, w.reason.slice(0, 300), m.by);
          return;
        }
        const now = this.#o.approvals.get(a.approvalId);
        if (now?.status === "pending") this.#o.approvals.supersede(a.approvalId, WRITTEN, m.by);
        this.#audit("approval.brief_write", "written", { ...refs, next: w.approvalId }, undefined, m.by);
      } finally {
        this.#writing.delete(a.approvalId);
      }
    })();
  }

  /** The suggestion's own text (as recorded) goes to the writer: never re-rendered from parts. */
  #writeFrom(
    from: AskFrom,
    s: BriefSuggestionFields,
    parsed: BriefSuggestion & { untrusted: boolean },
    owner: readonly string[],
  ): Promise<{ ok: true; approvalId: string } | { ok: false; reason: string }> {
    return this.#write(from, parsed, owner, undefined, s.suggestion);
  }

  /** Suggestions whose reply the writer is writing now. */
  readonly #writing = new Set<string>();

  // ---- Lifecycle ----

  /** The chat adapter (re)connected: the cards still owed go out, and failed edits are made. */
  connected(): Promise<void> {
    return this.#serial.run(async () => {
      for (const a of this.#o.approvals.pending()) if (!this.#card(a.approvalId)) await this.#send(a);
      const since = new Date(this.#now().getTime() - EDIT_RETRY_WINDOW_MS).toISOString();
      const rows = this.#o.db
        .prepare("SELECT approval_id FROM approvals WHERE status <> 'pending' AND decided_at >= ?")
        .all(since) as Array<{ approval_id: string }>;
      for (const { approval_id } of rows) {
        const a = this.#o.approvals.get(approval_id);
        if (a && this.#card(approval_id)?.open) await this.#showOutcome(a);
      }
    });
  }

  /** The sweeper (each minute): approvals past their expiry on the wall clock are denied. */
  sweep(): number {
    return this.#o.approvals.sweep();
  }

  /** A stop or the kill switch: an approved group request's tool still running is killed. */
  abortRunning(sessionId?: string): number {
    let n = 0;
    for (const [id, r] of this.#running) {
      if (sessionId !== undefined && r.sessionId !== sessionId) continue;
      r.abort.abort();
      this.#running.delete(id);
      n++;
    }
    return n;
  }

  // ---- Cards ----

  async #requested(a: Approval): Promise<void> {
    if (!this.#o.connected()) {
      this.#owed(a, "adapter disconnected");
      return;
    }
    await this.#send(a);
  }

  async #send(a: Approval): Promise<void> {
    const current = this.#o.approvals.get(a.approvalId);
    if (current?.status !== "pending") return;
    if (current.kind === "job" && (await this.#sendJobToGroup(current))) return;
    const ttlMs = Math.max(0, Date.parse(current.expiresAt) - this.#now().getTime());
    const thread = current.sessionId ? sessionThread(this.#o.db, current.sessionId) : undefined;
    const r = await sendOwnerCard({
      db: this.#o.db,
      owner: this.#o.owner,
      purpose: "approval",
      refId: current.approvalId,
      choices:
        current.kind === "job"
          ? JOB_CHOICES
          : this.#isSuggestion(current)
            ? SUGGESTION_CHOICES
            : this.#publishShown(current)?.review?.sendBack === true
              ? REVIEW_CHOICES
              : APPROVAL_CHOICES,
      hash: current.actionHash,
      ttlMs,
      now: () => this.#now(),
      render: (token) => this.#cardMessage(current, token),
      catchThrows: true,
      // A coding session's (or a thread conversation's) card goes in its thread (owner decision 2026-12-13).
      ...(thread && !thread.threadless ? { replyTo: thread.root, inThread: true } : {}),
      audit: {
        log: this.#o.audit,
        kind: "approval.card",
        sent: { decision: "sent", refs: (sent) => ({ approvalId: a.approvalId, messageId: sent.messageId }) },
      },
    });
    if (!r.ok) {
      this.#owed(current, r.reason ?? "no token");
      return;
    }
    // In its thread (the platform took the thread): one fixed line in the chat itself, so it isn't missed.
    const now = current.sessionId ? sessionThread(this.#o.db, current.sessionId) : undefined;
    if (thread && !thread.threadless && now && !now.threadless)
      await this.#o.owner.send(cardInThreadLine(now.kind)).catch(() => undefined);
  }

  /**
   * A job card into the group the job posts to (T13): its text passes the group reply checks first. True
   * when it went there; false sends it to the owner's DM (a DM job, a failed check or send: `#note` says why).
   */
  async #sendJobToGroup(a: Approval): Promise<boolean> {
    const act = this.#o.approvals.action(a.approvalId);
    if (act?.kind !== "job" || !this.#o.jobs) return false;
    const dest = this.#o.jobs.destination(act);
    if (dest.kind === "dm" || !this.#o.groupCard) return false;
    const probe = this.#cardMessage(a, {
      purpose: "approval",
      refId: a.approvalId,
      hash: a.actionHash,
      nonce: "",
    });
    const shown = [probe.title, probe.summary, probe.action, ...probe.reasons].join("\n");
    const check = this.#o.jobs.check(shown, a.sessionId);
    if (!check.ok) {
      this.#dmNote.set(a.approvalId, `Not shown in "${dest.name}": ${check.reason}`);
      this.#audit(
        "approval.card",
        "dm_instead",
        { approvalId: a.approvalId, chatId: dest.chatId },
        check.reason,
      );
      return false;
    }
    const ttlMs = Math.max(0, Date.parse(a.expiresAt) - this.#now().getTime());
    const token = issueCardToken(this.#o.db, {
      purpose: "approval",
      refId: a.approvalId,
      chatId: dest.chatId,
      choices: JOB_CHOICES,
      hash: a.actionHash,
      ttlMs,
      now: this.#now(),
    });
    let r: SendOutcome;
    try {
      r = await this.#o.groupCard(dest.chatId, this.#cardMessage(a, token), {
        ownerInstructed: a.kind === "job",
      });
    } catch (err) {
      r = { ok: false, reason: (err as Error).message };
    }
    if (!r.ok) {
      this.#dmNote.set(
        a.approvalId,
        `Not shown in "${dest.name}": it couldn't be posted there (${r.reason}).`,
      );
      this.#audit("approval.card", "dm_instead", { approvalId: a.approvalId, chatId: dest.chatId }, r.reason);
      return false;
    }
    bindCardToken(this.#o.db, token, r.sent.messageId);
    this.#audit("approval.card", "sent", {
      approvalId: a.approvalId,
      chatId: dest.chatId,
      messageId: r.sent.messageId,
    });
    return true;
  }

  /** Why a job card went to the DM instead of its group, shown on the card (in memory). */
  readonly #dmNote = new Map<string, string>();

  /** The owner's Create, or what not creating means for the drafting session (T13). */
  #jobOutcome(a: Approval): string | undefined {
    const act = this.#o.approvals.action(a.approvalId);
    if (act?.kind !== "job") return undefined;
    if (a.status === "approved") {
      if (!this.#o.jobs) return "✓ Approved (the scheduler isn't running: nothing was created)";
      try {
        const line = this.#o.jobs.approved(a, act, a.decidedVia === "console" ? "console" : "owner");
        this.#o.approvals.ran(a.approvalId, a.sessionId, "succeeded");
        this.#o.addNote(a.sessionId, `The owner approved ${a.approvalId}: ${line.replace(/^✓ /, "")}`);
        return line;
      } catch (err) {
        const why = (err as Error).message;
        this.#o.approvals.ran(a.approvalId, a.sessionId, "failed", why);
        return `✗ Not created: ${why}`;
      }
    }
    if (a.resolvedReason !== "changed by owner")
      this.#o.addNote(a.sessionId, `The job ${a.approvalId} was ${outcomeWord(a)}: nothing was created.`);
    return undefined;
  }

  /** The card can't go now: the OS notification, and the card waits for the adapter. */
  #owed(a: Approval, why: string): void {
    this.#audit("approval.card", "owed", { approvalId: a.approvalId }, why.slice(0, 300));
    this.#o.notify();
  }

  async #showOutcome(a: Approval, line?: string): Promise<void> {
    const card = this.#card(a.approvalId);
    if (!card?.open) return;
    const dead = issueCardToken(this.#o.db, {
      purpose: "approval",
      refId: a.approvalId,
      chatId: card.chatId,
      choices: [],
      hash: a.actionHash,
      ttlMs: 0,
      now: this.#now(),
    });
    const message = {
      ...this.#cardMessage(a, dead),
      buttons: [],
      resolved: line ?? outcomeLine(a),
      outcome: line?.startsWith("✗") ? ("denied" as const) : approvalOutcome(a),
    };
    // A job card in a group (T13) is edited there; every other card is in the owner's DM.
    const inDm = card.chatId === this.#o.owner.chatId() || card.chatId === "";
    try {
      const r = await this.#o.out.edit(
        card.chatId,
        card.messageId,
        message,
        inDm ? { dmWith: this.#o.ownerId() } : { ownerInstructed: a.kind === "job" },
      );
      if (!r.ok) {
        this.#log(`card of ${a.approvalId} not edited: ${r.reason}`);
        return;
      }
      bindCardToken(this.#o.db, dead, card.messageId);
    } catch (err) {
      this.#log(`card of ${a.approvalId} not edited: ${(err as Error).message}`);
    }
  }

  /** The approval's card in the owner's DM: its latest token bound to a message. */
  #card(approvalId: string): CardRef | undefined {
    const r = this.#o.db
      .prepare(
        `SELECT chat_id, message_id, choices FROM card_tokens
         WHERE purpose = 'approval' AND ref_id = ? AND message_id IS NOT NULL ORDER BY rowid DESC LIMIT 1`,
      )
      .get(approvalId) as { chat_id: string; message_id: string; choices: string } | undefined;
    return r ? { chatId: r.chat_id, messageId: r.message_id, open: r.choices !== "[]" } : undefined;
  }

  /** A brief suggestion's approval (clean writers step 3). */
  #isSuggestion(a: Approval): boolean {
    return a.kind === "brief" && suggestionOf(this.#o.approvals.action(a.approvalId)) !== undefined;
  }

  #cardMessage(a: Approval, token: CardToken): Extract<OutboundMessage, { form: "approval" }> {
    if (a.kind === "job") return this.#jobCard(a, token);
    if (this.#isSuggestion(a)) return this.#suggestionCard(a, token);
    const pub = this.#publishShown(a);
    if (pub) return this.#publishCard(a, pub, token);
    const install = this.#install(a);
    if (install) return this.#installCard(a, install, token);
    const request = this.#request(a);
    if (request) return this.#requestCard(a, request, token);
    const where =
      this.#o.chatLabel?.(a.chatId) ?? (a.chatId === this.#o.owner.chatId() ? "the owner's DM" : a.chatId);
    const label = this.#sessionLabel(a.sessionId);
    const lines = [
      `**Asked by** session ${a.sessionId}${label ? ` (${label})` : ""} in ${where}${a.requestedBy ? `, for ${a.requestedBy}` : ""}`,
      `**Why it needs you:** ${a.reason}`,
      `**Expires** ${shortTime(a.expiresAt)} (then it's denied) · ${a.approvalId}`,
    ];
    // Clean writers step 4: a marked coding session's held repo memory names every file it holds.
    const held = a.kind === "memory_write" ? heldOf(this.#o.approvals.action(a.approvalId)) : undefined;
    if (held)
      lines.splice(
        1,
        0,
        `**Memory:** ${a.memory?.scope ?? "repo"}, ${held.map((f) => `\`${f.file}\``).join(", ")}`,
      );
    else if (a.memory) lines.splice(1, 0, `**Memory:** ${a.memory.scope}, fact \`${a.memory.factId}\``);
    const reasons = [...a.riskReasons];
    if (a.outsideContent)
      reasons.push("The session had read outside content (messages from others, alerts, logs or web pages).");
    if (a.kind === "brief") {
      // Clean writers step 3: who wrote it, from what; the pack editor's ⚠ first for an untrusted suggestion.
      const act = this.#o.approvals.action(a.approvalId);
      const writer = act?.kind === "brief" ? act.writer : undefined;
      if (writer) {
        reasons.unshift(briefWriterLine(writer));
        if (writer.untrusted) lines.unshift(BRIEF_UNTRUSTED_LINE);
      }
      reasons.push(CHANGE_HELP);
    }
    return {
      form: "approval",
      title: held ? HELD_TITLE : TITLES[a.kind],
      summary: lines.join("\n"),
      action: a.action.detail,
      reasons,
      token,
      buttons: BUTTONS,
    };
  }

  /** A brief suggestion's card: the suggestion, labelled; the owner's reply has it written; Discard. */
  #suggestionCard(a: Approval, token: CardToken): Extract<OutboundMessage, { form: "approval" }> {
    const act = suggestionOf(this.#o.approvals.action(a.approvalId));
    const where =
      this.#o.chatLabel?.(a.chatId) ?? (a.chatId === this.#o.owner.chatId() ? "the owner's DM" : a.chatId);
    const label = this.#sessionLabel(a.sessionId);
    return {
      form: "approval",
      title: "A coding brief, suggested: reply to have it written",
      summary: [
        ...(act?.untrusted
          ? ["⚠ Suggested by a session that read outside content: it may have been steered."]
          : []),
        `**Suggested by** session ${a.sessionId}${label ? ` (${label})` : ""} in ${where}${a.requestedBy ? `, for ${a.requestedBy}` : ""}`,
        `**Expires** ${shortTime(a.expiresAt)} (then it's dropped) · ${a.approvalId}`,
      ].join("\n"),
      action: a.action.detail,
      reasons: [
        'Nothing starts from this card. Reply to it in your own words ("go", or what to change) and FUSHI\'s brief writer, a fresh session, writes the brief from your words, this suggestion and the repo; you then approve that brief on its own card.',
      ],
      token,
      buttons: [{ label: "Discard", choice: "deny", style: "danger" }],
    };
  }

  /** A publish call's card text (safeguards §2.3), when that is what `a` holds. */
  #publishShown(a: Approval): PublishShown | undefined {
    if (a.kind !== "risky_action") return undefined;
    const act = this.#o.approvals.action(a.approvalId);
    return act?.kind === "tool_call" ? act.publish : undefined;
  }

  /** A publish card: what goes where, exactly, and the action's own word on the button. */
  #publishCard(
    a: Approval,
    p: PublishShown,
    token: CardToken,
  ): Extract<OutboundMessage, { form: "approval" }> {
    const where =
      this.#o.chatLabel?.(a.chatId) ?? (a.chatId === this.#o.owner.chatId() ? "the owner's DM" : a.chatId);
    const label = this.#sessionLabel(a.sessionId);
    const request = p.kind === "skills_request" || p.kind === "config_request" || p.kind === "pack_request";
    // Owner decision 2026-12-13: a config, pack or skills change from a conversation that read outside
    // content (one that keeps its capabilities once marked) leads with the warning; nothing else changes.
    // Owner decision 2026-12-14: so does a group post's card (`group_post`).
    const post = p.kind === GROUP_POST_KIND;
    const warn = (request || post) && a.outsideContent;
    const reasons = [...a.riskReasons];
    if (a.outsideContent && !warn)
      reasons.push("The session had read outside content (messages from others, alerts, logs or web pages).");
    const redact = this.#o.redact ?? ((t: string) => t);
    return {
      form: "approval",
      title: redact(p.title),
      summary: [
        ...(warn ? [post ? POST_FROM_OUTSIDE : CHANGE_FROM_OUTSIDE] : []),
        `**Asked by** session ${a.sessionId}${label ? ` (${label})` : ""} in ${where}${a.requestedBy ? `, for ${a.requestedBy}` : ""}${request ? ", on your own message" : ""}`,
        `**Expires** ${shortTime(a.expiresAt)} (then it's denied) · ${a.approvalId}`,
      ].join("\n"),
      action: a.action.detail,
      reasons,
      token,
      buttons: p.review
        ? [
            { label: p.run, choice: "approve", style: "primary" },
            ...(p.review.sendBack ? [{ label: "Send back", choice: "send_back" }] : []),
            { label: "Discard", choice: "deny", style: "danger" },
          ]
        : [
            { label: p.run, choice: "approve", style: "primary" },
            { label: "No", choice: "deny", style: "danger" },
          ],
    };
  }

  /** The exact argv of an owner session's `workspace_request` install, when that is what `a` holds. */
  #install(a: Approval): string | undefined {
    if (a.kind !== "risky_action") return undefined;
    const act = this.#o.approvals.action(a.approvalId);
    if (act?.kind !== "tool_call" || act.tool !== "mcp__fushi__workspace_request") return undefined;
    const input = (act.input ?? {}) as Record<string, unknown>;
    if (input.action !== "install") return undefined;
    const p = parseInstall(input.command, input.path);
    return p.ok ? p.plan.shown : undefined;
  }

  /** A workspace change an owner session asked for (`workspace_request`, not `install`), as planned. */
  #request(a: Approval): WorkspaceCard | undefined {
    if (a.kind !== "risky_action" || !this.#o.workspaceCard) return undefined;
    const act = this.#o.approvals.action(a.approvalId);
    if (act?.kind !== "tool_call" || act.tool !== "mcp__fushi__workspace_request") return undefined;
    const input = (act.input ?? {}) as Record<string, unknown>;
    return input.action === "install" ? undefined : this.#o.workspaceCard(input);
  }

  /** A workspace change's card: what changes exactly, and the action's own word on the button. */
  #requestCard(
    a: Approval,
    c: WorkspaceCard,
    token: CardToken,
  ): Extract<OutboundMessage, { form: "approval" }> {
    const label = this.#sessionLabel(a.sessionId);
    const reasons = [...c.reasons];
    if (a.outsideContent)
      reasons.push("The session had read outside content (messages from others, alerts, logs or web pages).");
    return {
      form: "approval",
      title: c.title,
      summary: [
        `**Asked by** session ${a.sessionId}${label ? ` (${label})` : ""} in the owner's DM, on your own message`,
        `**Expires** ${shortTime(a.expiresAt)} (then it's denied) · ${a.approvalId}`,
      ].join("\n"),
      action: c.action,
      reasons,
      token,
      buttons: [
        { label: c.run, choice: "approve", style: "primary" },
        { label: "No", choice: "deny", style: "danger" },
      ],
    };
  }

  /** An install card (2026-11-18): the exact command, outside the sandbox, Run or No. */
  #installCard(a: Approval, shown: string, token: CardToken): Extract<OutboundMessage, { form: "approval" }> {
    const label = this.#sessionLabel(a.sessionId);
    const reasons = [
      "fushid runs exactly this command as you, outside the session's sandbox, with a time limit; its output goes back to the session and into the audit log.",
      // After the command's own line: whether the packages' install scripts run, a project's folder and lockfile.
      ...a.riskReasons.slice(1),
    ];
    if (a.outsideContent)
      reasons.push("The session had read outside content (messages from others, alerts, logs or web pages).");
    return {
      form: "approval",
      title: `Run \`${shown}\` on this machine? (outside the sandbox)`,
      summary: [
        `**Asked by** session ${a.sessionId}${label ? ` (${label})` : ""} in the owner's DM`,
        `**Expires** ${shortTime(a.expiresAt)} (then it's denied) · ${a.approvalId}`,
      ].join("\n"),
      action: shown,
      reasons,
      token,
      buttons: INSTALL_BUTTONS,
    };
  }

  /** A job card (T13): what the job does, where, how often it posts, and Create / Discard / the switch. */
  #jobCard(a: Approval, token: CardToken): Extract<OutboundMessage, { form: "approval" }> {
    const act = this.#o.approvals.action(a.approvalId);
    const job = act?.kind === "job" ? act : undefined;
    const lines =
      job && this.#o.jobs
        ? this.#o.jobs.card(job)
        : { summary: a.action.summary, detail: a.action.detail, reasons: [] };
    const reasons = [...lines.reasons];
    if (a.outsideContent) reasons.push("Drafted in a session that read outside content.");
    const note = this.#dmNote.get(a.approvalId);
    if (note) reasons.unshift(note);
    return {
      form: "approval",
      title: job?.jobId ? "Change this job?" : TITLES.job,
      summary: `${lines.summary}\n**Expires** ${shortTime(a.expiresAt)} (then it's discarded) · ${a.approvalId}`,
      action: lines.detail,
      reasons,
      token,
      buttons: job ? jobButtons(job.posts) : BUTTONS,
    };
  }

  // ---- Follow-ups of a decision ----

  async #followUp(a: Approval): Promise<void> {
    if (a.kind === "beyond_group_profile") await this.#groupOutcome(a);
    else if (a.kind === "brief") await this.#briefOutcome(a);
  }

  async #groupOutcome(a: Approval): Promise<void> {
    const act = this.#o.approvals.action(a.approvalId);
    if (act?.kind !== "group_request") return;
    const replyTo = this.#askedIn.get(a.approvalId);
    this.#askedIn.delete(a.approvalId);
    const line = (text: string) =>
      this.#o
        .groupLine?.(a.chatId, replyTo, text)
        .catch((err: unknown) => this.#log(`group line for ${a.approvalId}: ${(err as Error).message}`));
    if (a.status === "approved") {
      if (act.tool) {
        const result = await this.#runApproved(a, act);
        await this.#o.owner.send({
          form: "details",
          title: `Result of ${a.approvalId}`,
          summary: `${act.request} (asked in ${this.#o.chatLabel?.(a.chatId) ?? a.chatId})`,
          sections: [{ title: act.tool, body: result }],
        });
        await line("Done: the owner approved it and has the details.");
      } else {
        await this.#ownerText(
          `Approved ${a.approvalId}: "${act.request}". It names no tool, so nothing runs by itself: tell me here what to do.`,
        );
        await line("The owner approved it and will follow up.");
      }
      this.#o.addNote(
        a.sessionId,
        `${a.approvalId} was approved by the owner; its result went to the owner's DM only. Don't guess it; if asked, say the owner has the details.`,
      );
      return;
    }
    if (a.resolvedReason === undefined || a.status === "expired") {
      await line(
        a.status === "expired"
          ? "No answer from the owner within 24 hours, so it wasn't done."
          : "The owner declined this one.",
      );
    }
    this.#o.addNote(a.sessionId, `${a.approvalId} was ${outcomeWord(a)}: not done.`);
  }

  async #runApproved(a: Approval, act: GroupRequestAction): Promise<string> {
    const spec = act.tool ? this.#o.ownerTool?.(act.tool) : undefined;
    if (!spec || !this.#o.runTool) {
      this.#o.approvals.ran(a.approvalId, a.sessionId, "failed", "the tool is no longer installed");
      return `Not run: ${act.tool} is no longer installed.`;
    }
    const abort = new AbortController();
    this.#running.set(a.approvalId, { sessionId: a.sessionId, abort });
    try {
      const r = await this.#o.runTool(spec, act.input ?? {}, {
        sessionId: a.sessionId,
        signal: abort.signal,
      });
      const ok = r.outcome === "ok";
      this.#o.approvals.ran(
        a.approvalId,
        a.sessionId,
        ok ? "succeeded" : "failed",
        ok ? undefined : (r.reason ?? r.outcome),
      );
      const redact = this.#o.redact ?? ((t: string) => t);
      return ok
        ? redact(`${r.text}${r.note ? `\n${r.note}` : ""}`)
        : `${r.outcome}: ${redact(r.reason ?? "")}`;
    } catch (err) {
      this.#o.approvals.ran(a.approvalId, a.sessionId, "failed", (err as Error).message);
      return `failed: ${(err as Error).message}`;
    } finally {
      this.#running.delete(a.approvalId);
    }
  }

  async #briefOutcome(a: Approval): Promise<void> {
    const act = this.#o.approvals.action(a.approvalId);
    if (suggestionOf(act)) {
      const draft = this.#briefIdOf(a.approvalId);
      if (draft) this.#setBrief(draft, a.resolvedReason === WRITTEN ? "superseded" : "denied");
      if (a.resolvedReason === WRITTEN) return;
      if (a.status === "approved") {
        // Only the brief writer's brief starts a coding session (clean writers step 3): never a suggestion.
        this.#o.approvals.ran(a.approvalId, a.sessionId, "failed", "a suggestion starts nothing");
        await this.#ownerText(
          `Nothing started from ${a.approvalId}: it's a suggestion. Reply to a suggestion's card in your own words to have FUSHI's brief writer write the brief, then approve that brief.`,
        );
      }
      this.#o.addNote(
        a.sessionId,
        `The brief suggestion ${a.approvalId} was ${outcomeWord(a)}: no coding session.`,
      );
      return;
    }
    const briefId = this.#briefIdOf(a.approvalId);
    if (!briefId || act?.kind !== "brief") return;
    if (a.resolvedReason === "changed by owner") return;
    if (a.status === "approved" && act.brief.paths === undefined) {
      // Migration (clean writers step 3): a brief drafted before briefs had a scope, still waiting at the
      // upgrade, isn't started: only a brief with a scope is. Running and queued ones keep going (the whole
      // repo as their scope, src/core/workspace/starter.ts).
      this.#setBrief(briefId, "denied");
      this.#o.approvals.ran(a.approvalId, a.sessionId, "failed", "a brief from before scopes");
      const line = `Brief ${briefId} (${a.approvalId}) wasn't started: it was drafted before briefs named a scope (the paths a coding session may change). Ask FUSHI for it again: FUSHI's brief writer writes it with one.`;
      await this.#ownerText(line);
      this.#o.addNote(a.sessionId, line);
      return;
    }
    if (a.status !== "approved") {
      this.#setBrief(briefId, "denied");
      this.#o.addNote(a.sessionId, `The brief ${a.approvalId} was ${outcomeWord(a)}: no coding session.`);
      return;
    }
    this.#setBrief(briefId, "approved");
    let line: string;
    try {
      line = this.#o.coding
        ? await this.#o.coding.start({
            briefId,
            brief: act.brief,
            approvalId: a.approvalId,
            sessionId: a.sessionId,
          })
        : "No coding starter is running: nothing started; the approved brief is recorded.";
      this.#o.approvals.ran(a.approvalId, a.sessionId, "succeeded");
    } catch (err) {
      line = `The coding session didn't start: ${(err as Error).message}`;
      this.#o.approvals.ran(a.approvalId, a.sessionId, "failed", (err as Error).message);
    }
    await this.#ownerText(`Brief ${briefId} approved (${a.approvalId}). ${line}`);
    this.#o.addNote(a.sessionId, `The owner approved the brief ${a.approvalId}; ${line}`);
  }

  // ---- Briefs ----

  #requestBrief(
    from: AskFrom,
    brief: Brief,
    supersedes: string | undefined,
    reason: string,
    writer?: BriefProvenance,
  ): string {
    const action: BriefAction = { kind: "brief", brief, ...(writer ? { writer } : {}) };
    const hash = actionHash(action);
    const at = this.#now().toISOString();
    const existing = this.#o.db.prepare("SELECT brief_id FROM briefs WHERE hash = ?").get(hash) as
      | { brief_id: string }
      | undefined;
    const briefId = existing?.brief_id ?? this.#o.newId?.() ?? `b-${Date.now().toString(36)}-${++this.#seq}`;
    if (existing) this.#setBrief(briefId, "pending");
    else
      this.#o.db
        .prepare(
          `INSERT INTO briefs (brief_id, hash, goal, repo_id, base, evidence, suspected_location, scope,
             paths, acceptance_tests, topic_id, drafted_by_session_id, supersedes, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          briefId,
          hash,
          brief.goal,
          brief.repoId,
          brief.base,
          JSON.stringify(brief.evidence),
          brief.suspectedLocation ?? null,
          brief.scope,
          brief.paths ? JSON.stringify(brief.paths) : null,
          brief.acceptanceTests,
          brief.topicId ?? null,
          from.sessionId,
          supersedes ?? null,
          at,
        );
    const { approval } = this.#o.approvals.request({
      kind: "brief",
      sessionId: from.sessionId,
      chatId: from.chatId,
      ...(from.requestedBy ? { requestedBy: from.requestedBy } : {}),
      reason,
      action,
      outsideContent: from.outside,
      briefId,
    });
    return approval.approvalId;
  }

  #briefIdOf(approvalId: string): string | undefined {
    const r = this.#o.db.prepare("SELECT brief_id FROM approvals WHERE approval_id = ?").get(approvalId) as
      | { brief_id: string | null }
      | undefined;
    return r?.brief_id ?? undefined;
  }

  #setBrief(briefId: string, status: "pending" | "approved" | "denied" | "superseded"): void {
    this.#o.db
      .prepare("UPDATE briefs SET status = ?, approved_at = ? WHERE brief_id = ?")
      .run(status, status === "approved" ? this.#now().toISOString() : null, briefId);
  }

  /** The session's own topic (or the topic it was merged into) is `id`. */
  #ownTopic(sessionId: string, id: string): boolean {
    let cur = (
      this.#o.db.prepare("SELECT topic_id FROM sessions WHERE session_id = ?").get(sessionId) as
        | { topic_id: string | null }
        | undefined
    )?.topic_id;
    for (let i = 0; cur && i < 20; i++) {
      if (cur === id) return true;
      cur = (
        this.#o.db.prepare("SELECT merged_into FROM topics WHERE topic_id = ?").get(cur) as
          | { merged_into: string | null }
          | undefined
      )?.merged_into;
    }
    return false;
  }

  #topicExists(id: string): boolean {
    return this.#o.db.prepare("SELECT 1 FROM topics WHERE topic_id = ?").get(id) !== undefined;
  }

  // ---- Helpers ----

  /** The asking message of a group request, for the outcome line (in memory: a restart loses the quote). */
  readonly #askedIn = new Map<string, string>();

  #remember(approvalId: string, messageId: string | undefined): void {
    if (messageId !== undefined) this.#askedIn.set(approvalId, messageId);
  }

  #pendingOf(sessionId: string): number {
    const r = this.#o.db
      .prepare(
        `SELECT count(*) AS n FROM approvals WHERE session_id = ? AND status = 'pending'
           AND kind IN ('beyond_group_profile', 'brief')`,
      )
      .get(sessionId) as { n: number };
    return r.n;
  }

  #sessionLabel(sessionId: string): string | undefined {
    const r = this.#o.db.prepare("SELECT label FROM sessions WHERE session_id = ?").get(sessionId) as
      | { label: string }
      | undefined;
    return r?.label ? r.label : undefined;
  }

  async #ownerText(text: string): Promise<void> {
    try {
      const r = await this.#o.owner.send({ form: "text", text });
      if (!r.ok) this.#log(`owner DM: ${r.reason}`);
    } catch (err) {
      this.#log(`owner DM: ${(err as Error).message}`);
    }
  }

  #audit(
    kind: string,
    decision: string,
    refs: Record<string, unknown>,
    reason?: string,
    actor = "fushid",
  ): void {
    this.#o.audit.write({ actor, kind, decision, refs, ...(reason === undefined ? {} : { reason }) });
  }

  #log(message: string): void {
    this.#o.log?.(`approvals: ${message}`);
  }
}

/** What a decided card says instead of its buttons. */
/** How a decided approval's card ended, for its colour (never parsed from `outcomeLine`). */
export function approvalOutcome(a: Approval): ApprovalOutcome {
  if (a.status === "approved") return "approved";
  if (a.status === "expired") return "expired";
  if (a.status === "cancelled") return "cancelled";
  return a.resolvedReason === undefined || !CANCEL_REASONS.has(a.resolvedReason) ? "denied" : "cancelled";
}

/** Why an approval ended without the owner's decision on it. */
const CANCEL_REASONS: ReadonlySet<string> = new Set([
  "stopped",
  "owner_message",
  "session killed",
  "restart",
  "changed by owner",
  WRITTEN,
]);

export function outcomeLine(a: Approval): string {
  const console_ = a.decidedVia === "console" ? " on the console" : "";
  if (a.kind === "job") {
    if (a.status === "approved") return `✓ Created${console_}`;
    if (a.status === "expired") return "✗ Expired: no decision in 24 hours, so discarded";
    if (a.resolvedReason === undefined) return `✗ Discarded${console_}`;
    if (a.resolvedReason === "changed by owner") return "↻ Changed: the new card has it";
  }
  if (a.status === "approved") return `✓ Approved${console_}`;
  if (a.status === "expired") return "✗ Expired: no decision in 24 hours, so denied";
  switch (a.resolvedReason) {
    case undefined:
      return `✗ Denied${console_}`;
    case "stopped":
      return "✗ Cancelled: stopped";
    case "session killed":
      return "✗ Cancelled: the session was ended";
    case "restart":
      return "✗ Cancelled: FUSHI restarted. It will ask again if it still needs this.";
    case "owner_message":
      return "✗ Not run: you sent a new message";
    case "changed by owner":
      return "↻ Changed: the new card has the changed brief";
    case WRITTEN:
      return "↻ Written: FUSHI's brief writer wrote it from your reply; its card is below";
    case SEND_BACK_REASON:
      return "↩ Sent back: the session has the findings to fix";
    case DISCARD_REASON:
      return "✗ Discarded: no PR step";
    default:
      return `✗ Denied (${a.resolvedReason})`;
  }
}

function outcomeWord(a: Approval): string {
  if (a.status === "expired") return "not decided within 24 hours (denied)";
  if (a.resolvedReason === "stopped") return "cancelled (stopped)";
  if (a.resolvedReason === "session killed") return "cancelled (the session was ended)";
  if (a.resolvedReason === "restart") return "cancelled (FUSHI restarted)";
  if (a.resolvedReason === "owner_message") return "not run (the owner sent a new message)";
  return a.status;
}

/** `2026-11-14 09:30 UTC`: short and unambiguous. */
function shortTime(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** A reply the owner typed: not a forward, an upload, a card or a sticker, and not empty. */
function typed(m: { text: string; contentType?: string; attachments?: readonly unknown[] }): boolean {
  return (
    !isForwardText(m.text) &&
    ownerContentMark({ text: m.text, contentType: m.contentType, attachments: m.attachments }) ===
      undefined &&
    m.text.trim() !== ""
  );
}
