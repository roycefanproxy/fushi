// The coding desk (T12, walkthrough coding.md): T10's `CodingStarter` and the owner's `/fushi coding`. It
//   - starts a coding session only from an approved `brief` approval (the desk calls `start`), after checking
//     again that the repo allows coding, the registry parses, the disk is above the floor, the open cap
//     (Q1) has room and FUSHI isn't stopped; otherwise the brief waits (`queued`) and starts when it can;
//   - fetches the repo's clone first (repo-clones.md journey c: up to 5 min, else its last fetched state at
//     most 4 h old), resolves the base there, pins it with a keep ref and makes the session's tree, a
//     per-session clone borrowing from FUSHI's clone (Trees, Q1); posts the header in the owner's DM, opens episode `origin: coding`
//     rooted at it (linked to the brief's topic when it names one) and starts the session with exactly
//     the rendered brief as its first turn;
//   - runs `draft_mr` through the code-host pack's `change_open_draft` tool (a draft, or ready for review when
//     the session asks: owner decision 2026-12-19), `update_mr` through its `change_update` tool (the title,
//     the description, draft or ready, of the session's own recorded MR only), and watches the MR with
//     `change_status` (Q10); a merged or closed MR writes the topic's group-safe note, closes the session
//     and removes the worktree when it is clean and pushed (else a card);
//   - pauses coding work below the disk floor and resumes it above the resume mark (Q3);
//   - closes quiet sessions after a card (Q2), and sessions whose worktree folder is gone;
//   - reconciles its rows at start: only recorded rows are ever touched.
//   - runs the repo's `setup:` steps in the new tree before the session starts (coordinator walkthrough §2.9,
//     owner decisions 2026-11-17; ./setup.ts runs one step): the row stays `creating` until they succeed or
//     the owner starts it anyway; a failure, or install scripts the output says were skipped, is a card;
//     re-runs only on the owner's tap of a [Run setup] card the session asked for, bound to a hash of the
//     dependency files it changed;
//   - pushes a session's own branch for it (`push_branch`), and only within its brief's scope (clean writers
//     step 3, ./scope.ts): fushid reviews what the push carries, from objects it checked itself
//     (Trees.reviewPush); a path outside the scope refuses it, naming the paths, and a sensitive file holds it
//     for the owner's card with its full diff (./push-card.ts), from any coding session, in scope or not. The
//     owner's tap on a push card that asks to widen the scope records the globs with the brief (`brief_scope`).
//   - a marked coding session (clean writers step 4: it read outside content, or its brief came from a marked
//     session's suggestion) pushes, opens and changes its MR only on the owner's card: `pushCard` makes one
//     card with everything a push needs the owner for (the mark, a sensitive file, a widening), naming the
//     brief, its goal and scope, and `mrCard` gives an MR card the branch, what it carries and the brief. Each
//     card pins the branch's commit; the push, the MR's opening or its change refuses another, and a marked
//     session's call without a pinned commit, whatever the session manager let through (the session's row
//     holds its mark).
// Rows from before the move (`layout: checkout`, Q5) keep T12's commands on the owner's `.git` until they close.
// Nothing here imports an agent SDK: the session manager starts and ends sessions.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import type { CardButton, CardToken, OutboundMessage } from "../adapter/contract.ts";
import type { ChatOut, SendOutcome } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import { checkOwnerTap, sendOwnerCard, sentCard } from "../adapter/owner-card.ts";
import { type Brief, renderBrief } from "../approvals/brief.ts";
import type { CodingStarter } from "../approvals/desk.ts";
import { DISCARD_REASON, SEND_BACK_REASON } from "../approvals/store.ts";
import type { AuditLog } from "../audit/index.ts";
import { isLocalRemote, type PersonaConfig, type ResolvedRepo, type SetupStep } from "../config/schema.ts";
import type { Emit, EventHub } from "../protocol/hub.ts";
import {
  briefMark,
  closeEpisodeRow,
  closeReasonOf,
  createEpisode,
  type Db,
  getEpisode,
  getSession,
  getWorktree,
  insertWorktree,
  isStopped,
  OPEN,
  recordChatMessage,
  sessionMarkNow,
  sessionThread,
  setCloseReason,
  updateWorktree,
  type WorktreeRow,
  worktreeOfSession,
  worktreesIn,
  worktreeTaken,
} from "../registry/index.ts";
import { cardInThreadLine } from "../replychecks/fixed.ts";
import type { ComposedTurn } from "../sessions/prompt.ts";
import { appendEntry, finalTopic } from "../topics/store.ts";
import { Serial } from "../util/serial.ts";
import { type Clones, keepRef, ago as since } from "./clones.ts";
import { type CodeHost, remotePathOf } from "./codehost.ts";
import { type DiskGuard, gib } from "./disk.ts";
import { sensitivePart } from "./push-card.ts";
import { within } from "./repos.ts";
import {
  advisoryLine,
  type Finding,
  finalDescription,
  MAX_SEND_BACKS,
  type MrReviewer,
  type ReviewDecision,
  type ReviewDiff,
  reviewCardPart,
  reviewDecision,
  reviewDiff,
  sendBackText,
} from "./review.ts";
import {
  GITLINK_MODE,
  globProblem,
  listPaths,
  type PathChange,
  type PushReview,
  reviewPush,
  SCOPE_LIMITS,
  sensitiveGlobs,
  wildcardOnly,
} from "./scope.ts";
import {
  dependencyChanges,
  pointsToScripts,
  type SetupPlaces,
  type SetupRunner,
  type StepRun,
  setupTmp,
  skippedScripts,
} from "./setup.ts";
import { type GitExec, samePath, subjectOf, type Trees, worktreeFolder } from "./worktrees.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const CARD_TTL_MS = 7 * DAY_MS;
const URL_RE = /^https?:\/\/\S{1,490}$/;

/** What the coding desk asks of the session manager. */
export interface CodingSessions {
  start(spec: {
    episodeId: string;
    chatId: string;
    profile: "coding";
    first: ComposedTurn[];
    coding: { briefId: string; repoId: string; worktree: string; branch: string };
    label: string;
    seed?: { topicId?: string };
  }): string;
  kill(sessionId: string, by: string, emit: Emit): unknown;
  setCodingHold(held: boolean, reason: string): number;
  addNote(sessionId: string, note: string): void;
}

export interface CodingDeskOptions {
  db: Db;
  hub: Pick<EventHub, "transaction">;
  audit: Pick<AuditLog, "write">;
  repos: { get(id: string): ResolvedRepo | undefined; invalid(): string | undefined };
  trees: Trees;
  host: CodeHost;
  disk: DiskGuard;
  sessions: CodingSessions;
  owner: Pick<OwnerDm, "sendCard" | "chatId"> & Partial<Pick<OwnerDm, "send">>;
  /**
   * The upgrade's start hold (upgrade walkthrough §2.6): while it returns a reason ("after the upgrade to
   * v0.3.0"), an approved brief is queued and starts after; nothing running is touched.
   */
  upgradeHold?: () => string | undefined;
  /** A brief queued behind the upgrade's hold: its card with [Upgrade now] [Cancel upgrade]. */
  upgradeHeldBrief?: (briefId: string) => void;
  /** A line in the owner's DM, quote-replying `replyTo` (a coding episode's message) where given. */
  dmLine: (text: string, replyTo?: string) => Promise<SendOutcome>;
  out: Pick<ChatOut, "edit">;
  ownerId: () => string;
  config: () => { maxCodingSessions: number; coding: PersonaConfig["coding"] };
  /**
   * Skills and packs: writes the repo's snapshot at the base commit (its `skillsDir` and root CLAUDE.md /
   * AGENTS.md, from git objects) before the session starts. A failure starts the session without them.
   */
  repoSnapshot?: (repo: ResolvedRepo, base: string) => Promise<void>;
  /** FUSHI's repo clones (repo-clones.md): the fetch before a start, the base, keep refs; new trees need them. */
  clones?: Pick<
    Clones,
    "beforeStart" | "withKeep" | "dropKeep" | "path" | "remoteTip" | "resolve" | "fetchSha" | "fetch"
  >;
  /** The persona's branch prefix (`fushi/`): `push_branch` pushes only branches under it. */
  personaPrefix?: string;
  /** How a card masks secrets (the approval store's redactor): a push card's sensitive part is sized by it. */
  redact?: (text: string) => string;
  /**
   * Where a sensitive diff too long for its card is written for the owner (`~/.fushi/reviews/`, a place no
   * session writes). Without it such a push is refused.
   */
  reviewsDir?: string;
  /**
   * FUSHI's reviewer (clean writers step 5, ./review.ts): a fresh session that reads only the brief and the
   * branch's diff before `draft_mr` or `update_mr` sends anything. Without it every review fails, so every PR
   * step waits for the owner's card.
   */
  reviewer?: Pick<MrReviewer, "review">;
  /**
   * Setup (./setup.ts): the step runner, fushid's git (the dependency files a re-run is bound to), and the
   * places a step works with. Without it a repo's `setup:` steps are refused (the start waits on a card).
   */
  setup?: { runner: SetupRunner; git: GitExec; cachesDir: string; home: string; fushiHome: string };
  now?: () => Date;
  newId?: (prefix: string) => string;
  log?: (message: string) => void;
}

type CardKind = "cleanup" | "idle" | "failed" | "setup" | "scripts" | "rerun";
const CARD_BUTTONS: Record<CardKind, CardButton[]> = {
  setup: [
    { label: "Retry", choice: "retry_setup", style: "primary" },
    { label: "Start anyway", choice: "start" },
    { label: "Discard", choice: "discard", style: "danger" },
  ],
  scripts: [
    { label: "Run once with scripts", choice: "scripts_once", style: "primary" },
    { label: "Keep off", choice: "keep_off" },
  ],
  rerun: [
    { label: "Run setup", choice: "run_setup", style: "primary" },
    { label: "Not now", choice: "no" },
  ],
  cleanup: [
    { label: "Remove anyway", choice: "remove", style: "danger" },
    { label: "Keep", choice: "keep" },
  ],
  idle: [
    { label: "Close", choice: "close", style: "danger" },
    { label: "Keep 7 more days", choice: "keep" },
  ],
  failed: [
    { label: "Retry", choice: "retry", style: "primary" },
    { label: "Discard", choice: "discard" },
  ],
};

/** One coding tree, as the `workspace` tool shows it. */
export interface TreeFact {
  worktreeId: string;
  repoId: string;
  branch: string;
  path: string;
  state: string;
  sessionId?: string;
  /** `git status` shows changes; undefined when it couldn't be read. */
  dirty?: boolean;
  /** Why it is kept (a dirty or unpushed tree after its session closed). */
  kept?: string;
  keepUntil?: string;
  setup?: string;
  label: string;
}

export class CodingDesk implements CodingStarter {
  readonly #o: CodingDeskOptions;
  readonly #now: () => Date;
  /** Runs one change at a time (starts, closes, cleanups, the watch), in order. */
  readonly #serial = new Serial();
  #seq = 0;
  #lastTick: number | undefined;
  #wasStopped = false;
  /** Rows whose MR is checked at the next tick (a start, a wake, the kill switch off). */
  #checkAll = true;
  /** Running setups, by worktree: the kill switch aborts them. */
  readonly #setupRuns = new Map<string, AbortController>();

  constructor(o: CodingDeskOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  /** Waits for what's queued so far (tests). */
  idle(): Promise<unknown> {
    return this.#serial.idle();
  }

  #id(prefix: string): string {
    return this.#o.newId?.(prefix) ?? `${prefix}-${Date.now().toString(36)}-${++this.#seq}`;
  }

  #audit(kind: string, decision: string, refs: Record<string, unknown>, reason?: string, actor = "fushid") {
    this.#o.audit.write({ actor, kind, decision, refs, ...(reason ? { reason } : {}) });
  }

  // ---- Starting ----

  /** T10's hook: an approved brief. Returns the owner's line. */
  start(b: { briefId: string; brief: Brief; approvalId: string; sessionId: string }): Promise<string> {
    return this.#serial.run(() => this.#start(b));
  }

  async #start(b: { briefId: string; brief: Brief; approvalId: string; sessionId: string }): Promise<string> {
    const repo = this.#o.repos.get(b.brief.repoId);
    if (repo?.allow !== "code") {
      this.#audit("coding.start_failed", "refused", { briefId: b.briefId, repoId: b.brief.repoId }, "repo");
      throw new Error(`${b.brief.repoId} no longer allows coding, so nothing started`);
    }
    const hash = this.#briefHash(b.briefId);
    const place = await this.#place(repo, subjectOf(b.brief.scope, hash));
    const row = insertWorktree(this.#o.db, {
      worktreeId: this.#id("w"),
      repoId: repo.id,
      briefId: b.briefId,
      approvalId: b.approvalId,
      draftedBy: b.sessionId,
      subject: place.subject,
      path: place.path,
      branch: place.branch,
      base: b.brief.base,
      state: "queued",
      at: this.#now(),
    });
    const wait = this.#waitReason(repo);
    if (wait !== undefined) {
      this.#audit(
        "coding.queued",
        "queued",
        { briefId: b.briefId, approvalId: b.approvalId, repoId: repo.id },
        wait,
      );
      if (wait === this.#o.upgradeHold?.()) this.#o.upgradeHeldBrief?.(b.briefId);
      return `It starts ${wait}.`;
    }
    return this.#launch(row, b.brief, repo);
  }

  /** Why a start waits now, as "it starts …" words; undefined when it can start. */
  #waitReason(repo: ResolvedRepo): string | undefined {
    const open = worktreesIn(this.#o.db, ["creating", "active", "paused"]).length;
    const cap = this.#o.config().maxCodingSessions;
    if (open >= cap) return `when one of the ${cap} open coding sessions closes (\`/fushi coding\`)`;
    if (isStopped(this.#o.db)) return "when FUSHI is started again (`/fushi start all`)";
    const held = this.#o.upgradeHold?.();
    if (held !== undefined) return held;
    if (this.#o.repos.invalid() !== undefined) return "once `repos.yaml` parses again";
    const d = this.#o.disk.check([
      repo.worktreeDir,
      ...(repo.clone ? [repo.clone.path] : []),
      ...this.#openDirs(),
    ]);
    if (d.paused) {
      if (d.changed) this.#diskChanged(d);
      return `once the disk is back above ${this.#o.config().coding.diskResumeGiB} GiB free`;
    }
    return undefined;
  }

  /** The subject, branch and folder of a new worktree: `-2`, `-3`, … when an earlier one holds them. */
  async #place(repo: ResolvedRepo, base: string): Promise<{ subject: string; branch: string; path: string }> {
    for (let i = 1; i < 50; i++) {
      const subject = i === 1 ? base : `${base}-${i}`;
      const branch = `${repo.branchPrefix}${subject}`;
      const path = join(repo.worktreeDir, worktreeFolder(repo, subject));
      if (!within(path, repo.worktreeDir) || path === repo.worktreeDir)
        throw new Error(`the worktree folder must stay inside ${repo.worktreeDir}`);
      const queued = worktreesIn(this.#o.db, ["queued"]).some(
        (w) => (w.repoId === repo.id && w.branch === branch) || w.path === path,
      );
      if (
        queued ||
        worktreeTaken(this.#o.db, repo.id, branch, path) ||
        existsSync(path) ||
        (await this.#o.clones?.remoteTip(repo.id, branch)) !== undefined
      )
        continue;
      return { subject, branch, path };
    }
    throw new Error("no free branch name for this brief");
  }

  #briefHash(briefId: string): string {
    const r = this.#o.db.prepare("SELECT hash FROM briefs WHERE brief_id = ?").get(briefId) as
      | { hash: string }
      | undefined;
    return r?.hash ?? "0000";
  }

  #brief(briefId: string): Brief | undefined {
    const r = this.#o.db.prepare("SELECT * FROM briefs WHERE brief_id = ?").get(briefId) as
      | {
          goal: "fix" | "reproduce";
          repo_id: string;
          base: string;
          evidence: string;
          suspected_location: string | null;
          scope: string;
          paths: string | null;
          acceptance_tests: string;
          topic_id: string | null;
        }
      | undefined;
    if (!r) return undefined;
    return {
      goal: r.goal,
      repoId: r.repo_id,
      base: r.base,
      evidence: JSON.parse(r.evidence) as string[],
      ...(r.suspected_location ? { suspectedLocation: r.suspected_location } : {}),
      scope: r.scope,
      ...(r.paths !== null && r.paths !== undefined ? { paths: JSON.parse(r.paths) as string[] } : {}),
      acceptanceTests: r.acceptance_tests,
      ...(r.topic_id ? { topicId: r.topic_id } : {}),
    };
  }

  /**
   * Fetches the clone, resolves the base there, pins it, makes the tree, posts the header, opens the episode
   * and starts the session.
   */
  async #launch(row0: WorktreeRow, brief: Brief, repo: ResolvedRepo): Promise<string> {
    const db = this.#o.db;
    let row = updateWorktree(db, row0.worktreeId, {
      state: "creating",
      lastActivityAt: this.#now().toISOString(),
    });
    this.#audit("coding.starting", "starting", {
      briefId: row.briefId,
      approvalId: row.approvalId,
      repoId: row.repoId,
      worktreeId: row.worktreeId,
    });
    const clones = this.#o.clones;
    const clonePath = clones?.path(repo.id);
    if (!clones || !clonePath || repo.remote === undefined)
      return this.#failed(row, `${repo.id}'s clone isn't ready, so nothing started`);
    const fetched = await clones.beforeStart(repo.id);
    if (!fetched.ok) return this.#failed(row, fetched.reason);
    const base = await this.#base(repo, brief.base);
    if (!base.ok) return this.#failed(row, base.reason);
    const keep = keepRef(row.worktreeId);
    row = updateWorktree(db, row.worktreeId, { baseCommit: base.commit, keepRef: keep });
    // Its commits carry the repo's declared identity (fushid never runs git in the owner's checkout to ask).
    const identity = repo.commitAs ?? {};
    const made = await clones.withKeep(repo.id, row.worktreeId, base.commit, () =>
      this.#o.trees.createTree({
        clone: clonePath,
        tree: row.path,
        root: repo.worktreeDir,
        remote: repo.remote as string,
        branch: row.branch,
        commit: base.commit,
        identity,
      }),
    );
    if (!made.ok) return this.#failed(row, made.reason);
    if (this.#o.repoSnapshot) {
      try {
        await this.#o.repoSnapshot(repo, base.commit);
      } catch (err) {
        const reason = (err as Error).message.slice(0, 300);
        this.#audit("skills.repo_snapshot", "failed", { repoId: repo.id, base: base.commit, reason });
        this.#o.log?.(`coding: repo snapshot of ${repo.id}@${base.commit.slice(0, 12)} failed: ${reason}`);
      }
    }
    this.#audit("worktree.created", "created", {
      worktreeId: row.worktreeId,
      repoId: row.repoId,
      branch: row.branch,
      baseCommit: base.commit,
      layout: "clone",
    });
    const from =
      brief.base === repo.defaultBranch
        ? fetched.fetchedNow
          ? ` (${repo.defaultBranch}, fetched just now)`
          : ` (${repo.defaultBranch} as fetched ${since(fetched.agoMs)} ago${fetched.error ? `; the fetch failed: ${fetched.error}` : ""})`
        : "";
    const steps = repo.setup ?? [];
    if (steps.length === 0) {
      updateWorktree(db, row.worktreeId, { setupStatus: "none" });
      return this.#begin(row, brief, from);
    }
    // Setup first (coordinator §2.9): the row stays `creating`; the session starts when the steps succeed.
    const note: SetupNote = { from, next: 0, done: [] };
    updateWorktree(db, row.worktreeId, { setupStatus: "running", setupNote: JSON.stringify(note) });
    this.#audit("worktree.setup", "started", { worktreeId: row.worktreeId, steps: steps.length });
    this.#startSetup(row.worktreeId);
    return `Preparing its tree first: setup (${steps.map((x) => x.name).join(", ")}). The session starts when it's done.`;
  }

  /**
   * The brief's base as a full hash, in FUSHI's clone: the default branch's `origin/<branch>` tip, or a
   * commit (a short one resolved; a full one missing there fetched once with `fetch origin <sha>`).
   */
  async #base(
    repo: ResolvedRepo,
    base: string,
  ): Promise<{ ok: true; commit: string } | { ok: false; reason: string }> {
    const clones = this.#o.clones;
    if (!clones) return { ok: false, reason: "no clones" };
    if (base === repo.defaultBranch) {
      const tip = await clones.remoteTip(repo.id, base);
      return tip ? { ok: true, commit: tip } : { ok: false, reason: `${base} isn't in ${repo.id}'s clone` };
    }
    if (!/^[0-9a-f]{7,40}$/.test(base))
      return { ok: false, reason: `base ${base} is neither a commit nor ${repo.defaultBranch}` };
    let have = await clones.resolve(repo.id, base);
    if (!have && base.length === 40 && (await clones.fetchSha(repo.id, base)))
      have = await clones.resolve(repo.id, base);
    return have
      ? { ok: true, commit: have }
      : {
          ok: false,
          reason:
            base.length === 40
              ? `base ${base} isn't on ${repo.id}'s remote (fetched just now)`
              : `base ${base} isn't in ${repo.id}'s clone: give the full hash, so FUSHI can fetch it`,
        };
  }

  /** The worktree exists (and its setup ran, if any): the header, the episode, the session. */
  async #begin(row0: WorktreeRow, brief: Brief, from = "", setupLine?: string): Promise<string> {
    const db = this.#o.db;
    const row = updateWorktree(db, row0.worktreeId, {
      state: "active",
      lastActivityAt: this.#now().toISOString(),
    });
    const label = labelOf(brief);
    const topic = brief.topicId ? finalTopic(db, brief.topicId) : undefined;
    const header = [
      `**Coding: ${label}** (brief ${row.briefId}, ${row.approvalId})`,
      `repo ${row.repoId} · base ${(row.baseCommit ?? "").slice(0, 7)}${from} · branch \`${row.branch}\`${topic ? ` · topic ${topic.topicId}` : ""}`,
      ...(setupLine ? [setupLine] : []),
      "Reply in this message's thread to talk to it.",
    ].join("\n");
    const sent = await this.#o.dmLine(header);
    if (!sent.ok) return this.#failed(row, `the owner's DM isn't reachable (${sent.reason})`);
    const chatId = sent.sent.chatId;
    const episodeId = this.#id("e");
    const at = this.#now();
    createEpisode(db, {
      episodeId,
      chatId,
      label: `Coding: ${label}`,
      origin: "coding",
      rootMessageId: sent.sent.messageId,
      ...(topic ? { topicId: topic.topicId } : {}),
      at,
    });
    recordChatMessage(db, {
      chatId,
      messageId: sent.sent.messageId,
      episodeId,
      sender: "fushi",
      fromFushi: true,
      sentAt: at,
      text: header,
    });
    const first: ComposedTurn = {
      dedupId: `brief:${row.briefId}:${row.worktreeId}`,
      chatId,
      chatKind: "dm",
      messageId: sent.sent.messageId,
      sender: "fushid",
      senderIsOwner: false,
      text: briefTurn(row, brief),
      receivedAt: at.toISOString(),
      scheduled: {
        kind: "brief",
        jobId: row.briefId,
        ownerSetUp: true,
        // Safeguards §4: a brief drafted after its session read outside content starts this one marked.
        ...((): { outside?: string } => {
          const m = briefMark(this.#o.db, row.approvalId);
          return m ? { outside: m } : {};
        })(),
      },
    };
    let sessionId: string;
    try {
      sessionId = this.#o.sessions.start({
        episodeId,
        chatId,
        profile: "coding",
        first: [first],
        coding: { briefId: row.briefId, repoId: row.repoId, worktree: row.path, branch: row.branch },
        label: `Coding: ${label}`.slice(0, 60),
        ...(topic ? { seed: { topicId: topic.topicId } } : {}),
      });
    } catch (err) {
      return this.#failed(row, (err as Error).message);
    }
    updateWorktree(db, row.worktreeId, { sessionId });
    this.#audit("coding.started", "started", {
      briefId: row.briefId,
      approvalId: row.approvalId,
      repoId: row.repoId,
      sessionId,
      worktreeId: row.worktreeId,
    });
    return `Coding session started: see "Coding: ${label}".`;
  }

  // ---- Setup (coordinator §2.9) ----

  /** The places a repo's setup step works with in `tree`. */
  #places(repo: ResolvedRepo, tree: string): SetupPlaces | undefined {
    const o = this.#o.setup;
    if (!o) return undefined;
    const clone = this.#o.clones?.path(repo.id);
    return {
      tree,
      cache: join(o.cachesDir, repo.id),
      ...(clone ? { clone } : {}),
      home: o.home,
      fushiHome: o.fushiHome,
      ...(repo.checkout ? { checkout: repo.checkout } : {}),
    };
  }

  /** Starts (or restarts) a row's setup run; a run already going for the row is cancelled first. */
  #startSetup(worktreeId: string): void {
    this.#cancelSetup(worktreeId);
    const ac = new AbortController();
    this.#setupRuns.set(worktreeId, ac);
    void this.#runSetup(worktreeId, ac);
  }

  /** Cancels a row's setup run: its step is killed and nothing it reports afterwards is acted on. */
  #cancelSetup(worktreeId: string): void {
    const ac = this.#setupRuns.get(worktreeId);
    this.#setupRuns.delete(worktreeId);
    ac?.abort();
  }

  /**
   * Runs a row's setup steps from `note.next`. Only the steps themselves run outside the desk's queue (one may
   * take up to an hour); reading the row before a step and everything after it (the note, a card, the
   * session's start, a re-run's note) go through the queue, and only while this run is still the row's
   * current one (`#setupRuns`) and the row is `running`. So a card tap, a close or a second run can't
   * interleave with a run's bookkeeping, and a run a newer one replaced (or a close cancelled) stops silently.
   * The kill switch aborts a step but keeps the run current, so its failure card says it was stopped.
   */
  async #runSetup(worktreeId: string, ac: AbortController): Promise<void> {
    const current = () => this.#setupRuns.get(worktreeId) === ac;
    try {
      for (;;) {
        const next = await this.#serial.run(async () => {
          const row = getWorktree(this.#o.db, worktreeId);
          const repo = row ? this.#o.repos.get(row.repoId) : undefined;
          if (!current() || !row || !repo || row.setupStatus !== "running") return undefined;
          const note = setupNoteOf(row);
          const steps = repo.setup ?? [];
          if (note.next >= steps.length) {
            await this.#setupDone(worktreeId);
            return undefined;
          }
          return { row, repo, note, steps };
        });
        if (!next) return;
        const { row, repo, note, steps } = next;
        const i = note.next;
        const step = steps[i] as SetupStep;
        const scriptsOn = step.kind === "install" && (step.scripts === "on" || note.scriptsOnce === i);
        const r = await this.#runStep(repo, row, step, scriptsOn, ac.signal);
        const go = await this.#serial.run(async () => {
          const now = getWorktree(this.#o.db, worktreeId);
          if (!current() || now?.setupStatus !== "running") return false;
          this.#audit("worktree.setup", r.ok ? "ok" : "failed", {
            worktreeId,
            step: step.name,
            kind: step.kind,
            ok: r.ok,
            exit: r.exitCode,
            ms: r.ms,
            scripts: scriptsOn ? "on" : "off",
            ...(note.scriptsOnce === i ? { allowedOnce: true } : {}),
            ...(r.deniedHosts.length > 0 ? { deniedHosts: r.deniedHosts } : {}),
            ...(r.timedOut ? { timedOut: true } : {}),
            ...(note.rerun ? { rerun: true } : {}),
          });
          const offInstall = step.kind === "install" && !scriptsOn;
          if (!r.ok) {
            // A failure that points to skipped install scripts: the install step that ran with them off.
            const scriptsStep =
              !r.refused && !r.aborted && pointsToScripts(r.tail)
                ? offInstall
                  ? i
                  : lastIndexWhere(steps.slice(0, i), (x) => x.kind === "install" && x.scripts !== "on")
                : undefined;
            await this.#setupStopped(worktreeId, {
              step: i,
              run: r,
              ...(scriptsStep !== undefined && scriptsStep >= 0 ? { scriptsStep } : {}),
            });
            return false;
          }
          note.done = [
            ...note.done.slice(0, i),
            { name: step.name, ms: r.ms, ...(scriptsOn ? { scripts: true } : {}) },
          ];
          note.next = i + 1;
          if (note.scriptsOnce === i) delete note.scriptsOnce;
          updateWorktree(this.#o.db, worktreeId, { setupNote: JSON.stringify(note) });
          const skipped = offInstall ? skippedScripts(r.tail) : [];
          if (skipped.length > 0 && !note.rerun) {
            await this.#setupStopped(worktreeId, {
              step: i,
              run: r,
              scriptsStep: i,
              packages: skipped,
              stepOk: true,
            });
            return false;
          }
          return true;
        });
        if (!go) return;
      }
    } catch (err) {
      this.#log(`coding: setup of ${worktreeId}: ${(err as Error).message}`);
      await this.#serial.run(async () => {
        const row = getWorktree(this.#o.db, worktreeId);
        if (current() && row?.setupStatus === "running")
          await this.#setupStopped(worktreeId, {
            step: setupNoteOf(row).next,
            run: { ...REFUSED_RUN, refused: (err as Error).message.slice(0, 200) },
          });
      });
    } finally {
      if (current()) this.#setupRuns.delete(worktreeId);
    }
  }

  async #runStep(
    repo: ResolvedRepo,
    row: WorktreeRow,
    step: SetupStep,
    scriptsOn: boolean,
    signal: AbortSignal,
  ): Promise<StepRun> {
    const o = this.#o.setup;
    const places = this.#places(repo, row.path);
    if (!o || !places) return { ...REFUSED_RUN, refused: "this fushid has no setup runner" };
    if (isStopped(this.#o.db)) return { ...REFUSED_RUN, refused: "FUSHI is stopped" };
    const tmp = setupTmp(places.cache);
    try {
      mkdirSync(places.cache, { recursive: true, mode: 0o700 });
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(tmp, { recursive: true, mode: 0o700 });
    } catch (err) {
      return { ...REFUSED_RUN, refused: `the cache folder: ${(err as Error).message.slice(0, 200)}` };
    }
    return o.runner.run(step, places, { scriptsOn, signal });
  }

  /** Every step succeeded: a new tree's session starts; a re-run tells the session and the owner. */
  async #setupDone(worktreeId: string): Promise<void> {
    const row = getWorktree(this.#o.db, worktreeId);
    if (!row || row.setupStatus !== "running") return;
    const note = setupNoteOf(row);
    const line = `setup: ${note.done.map((d) => `${d.name} ✓${d.scripts ? " (scripts on)" : ""}`).join(" · ")} (${secs(note.done.reduce((a, d) => a + d.ms, 0))})`;
    updateWorktree(this.#o.db, worktreeId, {
      setupStatus: "ok",
      setupNote: JSON.stringify({ ...note, wait: undefined }),
    });
    if (note.rerun) {
      if (row.sessionId) {
        this.#o.sessions.addNote(row.sessionId, `fushid ran the repo's setup again: ${line.slice(7)}.`);
        await this.#o.dmLine(
          `Setup ran again for "${this.#label(row)}": ${line.slice(7)}.`,
          this.#root(row.sessionId),
        );
      }
      return;
    }
    const brief = this.#brief(row.briefId);
    if (row.state !== "creating" || !brief) return;
    try {
      await this.#begin(row, brief, note.from, line);
    } catch {}
  }

  /**
   * A step failed, or an install ran with scripts off and its output names skipped build scripts: the row
   * waits for the owner (`waiting`) and a card says what happened. A re-run's failure is a line and a note.
   */
  async #setupStopped(
    worktreeId: string,
    w: { step: number; run: StepRun; scriptsStep?: number; packages?: string[]; stepOk?: boolean },
  ): Promise<void> {
    const row = getWorktree(this.#o.db, worktreeId);
    const repo = row ? this.#o.repos.get(row.repoId) : undefined;
    if (!row || !repo || row.setupStatus !== "running") return;
    const steps = repo.setup ?? [];
    const step = steps[w.step];
    const note = setupNoteOf(row);
    const what = !step ? "setup" : `\`${step.name}\` (${step.command.join(" ").slice(0, 120)})`;
    const outcome = w.run.refused
      ? `was refused: ${w.run.refused}`
      : w.run.aborted
        ? "was stopped with FUSHI"
        : w.run.timedOut
          ? `ran past its ${step?.timeoutMinutes ?? 15} min limit and was killed`
          : `failed (exit ${w.run.exitCode ?? "none"})`;
    const last = w.run.tail.filter((l) => l.trim() !== "").slice(-12);
    const lastLines =
      last.length > 0 ? [`Last lines of ${step?.name ?? "the step"}:`, ...last.map(codeLine)] : [];
    if (note.rerun) {
      updateWorktree(this.#o.db, worktreeId, {
        setupStatus: "ok",
        setupNote: JSON.stringify({ ...note, failed: w.step }),
      });
      if (row.sessionId) {
        this.#o.sessions.addNote(
          row.sessionId,
          `fushid's re-run of the repo's setup stopped: ${step?.name ?? "a step"} ${outcome}. ${last.at(-1) ?? ""}`.trim(),
        );
        await this.#o.dmLine(
          [
            `Setup's re-run for "${this.#label(row)}" stopped: ${what} ${outcome}.`,
            ...last.slice(-5).map(codeLine),
          ].join("\n"),
          this.#root(row.sessionId),
        );
      }
      return;
    }
    const scriptsStep = w.scriptsStep !== undefined ? steps[w.scriptsStep] : undefined;
    const kind: CardKind = scriptsStep ? "scripts" : "setup";
    const { ms: _ms, ...run } = w.run;
    updateWorktree(this.#o.db, worktreeId, {
      setupStatus: "waiting",
      setupNote: JSON.stringify({
        ...note,
        wait: {
          kind,
          step: w.step,
          ...(w.scriptsStep !== undefined ? { scriptsStep: w.scriptsStep } : {}),
          ...(w.stepOk ? { stepOk: true } : {}),
          reason: `${step?.name ?? "setup"} ${outcome}`.slice(0, 300),
          run: { ...run, tail: last },
        },
      }),
    });
    this.#audit("worktree.setup", "waiting", { worktreeId, step: step?.name, card: kind });
    const label = this.#label(row);
    if (scriptsStep) {
      const hosts = scriptsStep.hosts.length > 0 ? scriptsStep.hosts.join(", ") : "no hosts";
      await this.#card(
        "scripts",
        row,
        w.stepOk
          ? `Setup skipped install scripts for "${label}"`
          : `Setup failed for "${label}": it may need install scripts`,
        [
          w.stepOk
            ? `\`${scriptsStep.name}\` ran with dependency install scripts off; it skipped the build scripts of: ${(w.packages ?? []).join(", ")}.`
            : `${what} ${outcome}; \`${scriptsStep.name}\` ran with dependency install scripts off${w.packages && w.packages.length > 0 ? ` (skipped: ${w.packages.join(", ")})` : ""}.`,
          `Run once with scripts: \`${scriptsStep.name}\` runs again, this once, with the packages' own install scripts, outside the session's sandbox, with network to ${hosts}; the steps after it run again too.`,
          `To keep them on for ${repo.id}, add this line to its \`${scriptsStep.name}\` step under \`setup:\` in ~/.fushi/repos.yaml, at the terminal: \`scripts: on\``,
          ...(w.stepOk ? [] : lastLines),
        ],
      );
      return;
    }
    const denied =
      w.run.deniedHosts.length > 0 && step
        ? [
            `It tried ${w.run.deniedHosts.join(", ")}, which \`${step.name}\` doesn't list. To allow ${w.run.deniedHosts.length === 1 ? "it" : "them"}, add ${w.run.deniedHosts.length === 1 ? "it" : "them"} to that step's \`hosts:\` in ~/.fushi/repos.yaml, at the terminal.`,
          ]
        : [];
    await this.#card("setup", row, `Setup failed for "${label}"`, [
      `${what} ${outcome}. The session hasn't started.`,
      ...denied,
      ...lastLines,
    ]);
  }

  /** A tap on a setup, scripts or re-run card. Returns the card's resolved line. */
  async #setupClick(
    kind: CardKind,
    row: WorktreeRow,
    choice: string,
    extra: string | undefined,
  ): Promise<string> {
    const db = this.#o.db;
    const note = setupNoteOf(row);
    const restart = (patch: Partial<SetupNote>) => {
      const next: SetupNote = { ...note, ...patch };
      delete next.wait;
      updateWorktree(db, row.worktreeId, { setupStatus: "running", setupNote: JSON.stringify(next) });
      this.#startSetup(row.worktreeId);
    };
    if (kind === "rerun") {
      if (choice !== "run_setup") return "Not run.";
      if (!(row.state === "active" || row.state === "paused") || !row.baseCommit)
        return "✗ The session isn't open.";
      if (row.setupStatus === "running") return "✗ Setup is already running.";
      const changes = this.#o.setup
        ? await dependencyChanges(this.#o.setup.git, row.path, row.baseCommit, this.#o.trees.refused)
        : undefined;
      if (!changes || "error" in changes || changes.hash !== extra) {
        this.#audit("worktree.setup", "stale", { worktreeId: row.worktreeId });
        return "✗ The dependency files changed since this card, so setup didn't run: the session can ask again.";
      }
      this.#audit("worktree.setup", "rerun", { worktreeId: row.worktreeId, files: changes.files.length });
      updateWorktree(db, row.worktreeId, {
        setupStatus: "running",
        setupNote: JSON.stringify({ from: "", next: 0, done: [], rerun: true } satisfies SetupNote),
      });
      this.#startSetup(row.worktreeId);
      return "✓ Running setup again.";
    }
    if (row.state !== "creating" || row.setupStatus !== "waiting" || note.wait?.kind !== kind)
      return "Nothing changed.";
    const repo = this.#o.repos.get(row.repoId);
    const steps = repo?.setup ?? [];
    if (kind === "scripts") {
      const at = note.wait.scriptsStep ?? note.wait.step;
      const name = steps[at]?.name ?? "the install step";
      if (choice === "scripts_once") {
        this.#audit("worktree.setup", "scripts_once", { worktreeId: row.worktreeId, step: name });
        restart({ next: at, scriptsOnce: at, done: note.done.slice(0, at) });
        return `✓ Running \`${name}\` once with install scripts on.`;
      }
      if (note.wait.stepOk) {
        restart({});
        return "Kept off; setup goes on.";
      }
      // Kept off after a failure: the failure stands, with its own card.
      updateWorktree(db, row.worktreeId, { setupStatus: "running" });
      await this.#setupStopped(row.worktreeId, {
        step: note.wait.step,
        run: { ...REFUSED_RUN, ...note.wait.run },
      });
      return "Kept off.";
    }
    // kind === "setup"
    if (choice === "retry_setup") {
      restart({ next: note.wait.step, done: note.done.slice(0, note.wait.step) });
      return `✓ Running setup again from \`${steps[note.wait.step]?.name ?? "the failed step"}\`.`;
    }
    if (choice === "start") {
      const brief = this.#brief(row.briefId);
      if (!brief) return "✗ The brief is gone.";
      const why = note.wait.reason;
      updateWorktree(db, row.worktreeId, { setupStatus: "skipped" });
      this.#audit("worktree.setup", "skipped", { worktreeId: row.worktreeId });
      try {
        await this.#begin(row, brief, note.from, `setup: ${why}; started anyway`);
      } catch (err) {
        return `✗ ${(err as Error).message}`;
      }
      const sid = getWorktree(db, row.worktreeId)?.sessionId;
      if (sid)
        this.#o.sessions.addNote(
          sid,
          `The repo's setup didn't finish (${why}), so dependencies or generated files may be missing. Don't install or copy them yourself: tell the owner what you need.`,
        );
      return "✓ Started without setup.";
    }
    // Discard: the tree and its keep ref go; the brief can be approved again.
    this.#cancelSetup(row.worktreeId);
    if (repo && existsSync(row.path)) this.#o.trees.dropTree(row.path, repo.worktreeDir);
    await this.#o.clones?.dropKeep(row.repoId, row.worktreeId).catch(() => undefined);
    updateWorktree(db, row.worktreeId, { state: "failed", reason: "setup failed; discarded by the owner" });
    this.#audit("coding.start_failed", "discarded", { worktreeId: row.worktreeId }, "setup");
    return "Discarded.";
  }

  /**
   * `request_setup` of a coding session: the dependency files it changed since its base, on a [Run setup]
   * card bound to their hash. Never runs anything by itself.
   */
  requestSetup(sessionId: string): Promise<{ ok: boolean; text: string }> {
    return this.#serial.run(() => this.#requestSetup(sessionId));
  }

  async #requestSetup(sessionId: string): Promise<{ ok: boolean; text: string }> {
    const row = worktreeOfSession(this.#o.db, sessionId);
    const repo = row ? this.#o.repos.get(row.repoId) : undefined;
    if (!row || !repo || !row.baseCommit) return { ok: false, text: "this session has no recorded worktree" };
    const steps = repo.setup ?? [];
    if (steps.length === 0) return { ok: false, text: `${repo.id} declares no setup steps.` };
    if (row.layout !== "clone" || !this.#o.setup)
      return { ok: false, text: "Setup doesn't run for this tree." };
    if (row.setupStatus === "running") return { ok: false, text: "Setup is running now; wait for its note." };
    const changes = await dependencyChanges(
      this.#o.setup.git,
      row.path,
      row.baseCommit,
      this.#o.trees.refused,
    );
    if ("error" in changes)
      return { ok: false, text: `The changed files couldn't be read: ${changes.error}` };
    if (changes.files.length === 0)
      return {
        ok: false,
        text: "No dependency manifest, lockfile or package-manager setting changed since your base, so setup isn't needed again.",
      };
    const shown = changes.files.slice(0, 12);
    // Clean writers step 4: setup writes the repo's caches, which later sessions read; a marked session's
    // dependency changes may have been steered, so its card says so first.
    const marked = sessionMarkNow(this.#o.db, sessionId);
    await this.#card(
      "rerun",
      row,
      `Run setup again for "${this.#label(row)}"?`,
      [
        ...(marked !== undefined
          ? [
              `⚠ This session read outside content (${marked}): its dependency changes may have been steered. Setup writes the repo's shared caches, which later sessions read: tap only if you expect exactly these files to change.`,
            ]
          : []),
        `The session changed these dependency files since its base: ${shown.join(", ")}${changes.files.length > shown.length ? `, and ${changes.files.length - shown.length} more` : ""}.`,
        `Setup runs ${steps.map((x) => `\`${x.name}\``).join(", ")} on the tree as it is now, outside the session's sandbox: install steps reach only their hosts, with install scripts off unless repos.yaml says \`scripts: on\`.`,
        `The tap runs it only while those files are unchanged (sha256 ${changes.hash.slice(0, 12)}…).`,
      ],
      changes.hash,
    );
    this.#audit("worktree.setup", "requested", {
      worktreeId: row.worktreeId,
      sessionId,
      files: changes.files.length,
    });
    return {
      ok: true,
      text: "Asked the owner to run setup again (a card in their DM). Don't change those files meanwhile: the tap runs only while they hash the same. A note tells you when it ran.",
    };
  }

  /** The kill switch: a running setup step is killed; its card says it was stopped with FUSHI. */
  killSwitch(stopped: boolean): void {
    if (!stopped) return;
    for (const ac of this.#setupRuns.values()) ac.abort();
  }

  /** A start that failed: the row `failed`, a card with Retry and Discard. Throws the reason for the desk. */
  async #failed(row: WorktreeRow, reason: string): Promise<never> {
    updateWorktree(this.#o.db, row.worktreeId, { state: "failed", reason: reason.slice(0, 300) });
    this.#audit(
      "coding.start_failed",
      "failed",
      { worktreeId: row.worktreeId, briefId: row.briefId },
      reason,
    );
    const repo = this.#o.repos.get(row.repoId);
    if (row.layout === "clone") {
      // A tree this attempt made goes (Retry makes a new row); so does its keep ref.
      if (repo && row.baseCommit && existsSync(row.path)) this.#o.trees.dropTree(row.path, repo.worktreeDir);
      await this.#o.clones?.dropKeep(row.repoId, row.worktreeId).catch(() => undefined);
    } else if (repo) await this.#o.trees.prune(legacy(repo)).catch(() => undefined);
    await this.#card("failed", row, `Coding session for brief ${row.briefId} didn't start`, [reason]);
    throw new Error(reason);
  }

  /** The upgrade's hold is off: queued briefs start now, if there's room. */
  holdReleased(): void {
    void this.#serial.run(() => this.#next());
  }

  /** A coding tree's setup steps run now (the upgrade's idle test waits for them). */
  setupRunning(): boolean {
    return worktreesIn(this.#o.db, ["creating", "active", "paused"]).some((r) => r.setupStatus === "running");
  }

  /** Starts queued briefs while there's room, oldest first. */
  async #next(): Promise<void> {
    for (const q of worktreesIn(this.#o.db, ["queued"])) {
      const repo = this.#o.repos.get(q.repoId);
      const brief = this.#brief(q.briefId);
      if (repo?.allow !== "code" || !brief) {
        updateWorktree(this.#o.db, q.worktreeId, {
          state: "failed",
          reason: "the repo no longer allows coding",
        });
        void this.#o.dmLine(
          `${q.repoId} no longer allows coding, so the queued brief ${q.briefId} didn't start.`,
        );
        continue;
      }
      if (this.#waitReason(repo) !== undefined) return;
      try {
        const line = await this.#launch(q, brief, repo);
        await this.#o.dmLine(`Brief ${q.briefId} (${q.approvalId}) was waiting. ${line}`);
      } catch {}
    }
  }

  // ---- The session's tools and hooks ----

  /**
   * `draft_mr` of a coding session: the pack's `change_open_draft`, a draft unless the session asks for a
   * ready PR (owner decision 2026-12-19), recorded only when the answer says the state it asked for.
   */
  async draftMr(
    sessionId: string,
    a: { title: string; description: string; draft?: boolean; tip?: string },
    signal: AbortSignal,
    approvalId?: string,
  ): Promise<{ ok: boolean; text: string; outside?: string }> {
    // Clean writers step 5: the independent review first, outside the queue (it takes minutes); the guard's
    // card made it already when there is one (one run). The send checks for its verdict itself.
    await this.mrReview(sessionId, "draft_mr").catch(() => undefined);
    return this.#serial.run(() => this.#draftMr(sessionId, a, signal, approvalId));
  }

  /**
   * Before `draft_mr`'s card (safeguards §2.3, a repo marked `readsHome`): what the call says when it would open no MR (no worktree, the
   * MR already open, a reproduce brief, no MR tool: the owner is told to open it; a ready PR from a tool
   * that opens drafts only), so no card asks for nothing; undefined when it would open one.
   */
  draftCheck(sessionId: string, a?: { draft?: boolean }): Promise<string | undefined> {
    return this.#serial.run(async () => {
      const row = worktreeOfSession(this.#o.db, sessionId);
      if (!row || !this.#o.repos.get(row.repoId)) return "this session has no recorded worktree";
      if (row.mrState === "opened" && row.mrUrl) return alreadyOpen(row.mrUrl);
      const tool = this.#o.host.tool("change_open_draft");
      if (a?.draft === false && tool && !Object.hasOwn(tool.args, "draft")) return draftsOnly();
      if (this.#brief(row.briefId)?.goal === "reproduce" || !tool)
        return (await this.#draftMr(sessionId, { title: "", description: "" }, new AbortController().signal))
          .text;
      // Clean writers step 3: no card for an MR the scope refuses anyway.
      const repo = this.#o.repos.get(row.repoId);
      return repo ? this.#outOfScope(row, repo) : undefined;
    });
  }

  async #draftMr(
    sessionId: string,
    a: { title: string; description: string; draft?: boolean; tip?: string },
    signal: AbortSignal,
    approvalId?: string,
  ): Promise<{ ok: boolean; text: string; outside?: string }> {
    const row = worktreeOfSession(this.#o.db, sessionId);
    const repo = row ? this.#o.repos.get(row.repoId) : undefined;
    if (!row || !repo) return { ok: false, text: "this session has no recorded worktree" };
    if (row.mrState === "opened" && row.mrUrl) return { ok: true, text: alreadyOpen(row.mrUrl) };
    const refs = { worktreeId: row.worktreeId, sessionId };
    const draft = a.draft ?? true;
    // Reproducing a bug changes no code: a `reproduce` brief ends with a report, never an MR.
    if (this.#brief(row.briefId)?.goal === "reproduce") {
      this.#audit("mr.refused", "reproduce", refs);
      return {
        ok: false,
        text: "This is a reproduce brief: it ends with a report (how to trigger the bug, what you observed, the evidence), never a PR.",
      };
    }
    // Clean writers step 3: an MR only for a branch within its brief's scope.
    const out = await this.#outOfScope(row, repo);
    if (out) {
      this.#audit("mr.refused", "scope", refs);
      return { ok: false, text: out };
    }
    const root = this.#root(sessionId);
    if (!this.#o.host.tool("change_open_draft")) {
      this.#audit("mr.no_tool", "none", refs);
      const n = this.#number(row.worktreeId);
      await this.#o.dmLine(
        `This session pushed \`${row.branch}\`; no PR tool is installed, so open the ${draft ? "draft " : ""}PR yourself and send me its link with \`/fushi coding mr ${n} <url>\`.`,
        root,
      );
      return { ok: false, text: "No PR tool is installed: the branch is pushed; tell the owner." };
    }
    // A card's commit that the branch moved past: said first, as the card's (clean writers step 4).
    const moved = await this.#moved(row, repo, a.tip);
    if (moved) {
      this.#audit("mr.refused", "pin", refs);
      return { ok: false, text: moved };
    }
    // Clean writers step 5: only a branch FUSHI's reviewer reviewed at this very commit, as the code host has it.
    const rv = await this.#reviewed(sessionId, row, repo, "draft_mr");
    if (!rv.ok) {
      this.#audit("mr.refused", "review", refs);
      return { ok: false, text: rv.text };
    }
    // Clean writers step 4: from a marked session, only at the commit the owner's card was made at (after the
    // answers that open nothing, which need no card: `draftCheck` gives them before one); step 5: so for a
    // step the review blocked.
    const pin = await this.#pinRefusal(sessionId, row, repo, "draft_mr", a, approvalId, {
      decision: rv.decision,
      verdict: rv.verdict.id,
    });
    if (pin) {
      this.#audit("mr.refused", "pin", refs);
      return { ok: false, text: pin };
    }
    const tip = rv.tip;
    const notes = rv.decision === "clean" ? [] : rv.verdict.findings;
    const r = await this.#o.host.open(
      {
        repo: repo.id,
        remotePath: remotePathOf(repo.remote),
        branch: row.branch,
        target: repo.defaultBranch,
        title: a.title,
        // The provenance line, and the review notes for findings, end every description fushid sends.
        description: finalDescription(a.description, { briefId: row.briefId, marked: rv.marked, notes }),
        draft,
      },
      { sessionId, signal },
    );
    if (!r.ok) {
      this.#audit("mr.refused", r.kind, { ...refs, ...(r.url ? { url: r.url } : {}) }, r.reason);
      if (r.kind === "unsupported")
        return {
          ok: false,
          text: draft ? `The PR wasn't opened: ${r.reason}; tell the owner.` : draftsOnly(),
        };
      if (r.kind === "refused")
        await this.#o.dmLine(
          `The PR tool's answer isn't the ${draft ? "draft" : "ready"} PR asked for (${r.reason}), so I didn't record it${r.url ? `: check ${r.url} on the code host` : ""}.`,
          root,
        );
      // A failed tool's own words (its `error` text) are the code host's: they mark the session that reads
      // them (clean writers step 4: fushid's own words and the checked URL and commit don't).
      return {
        ok: false,
        text: `The PR wasn't recorded: ${r.reason}.`,
        ...(r.kind === "failed" ? { outside: HOST_ANSWER } : {}),
      };
    }
    if (!tip || !(r.value.sha === tip || tip.startsWith(r.value.sha))) {
      this.#audit("mr.refused", "tip", { ...refs, url: r.value.url }, "the PR's tip isn't the branch's");
      return {
        ok: false,
        text: `The PR (${r.value.url}) doesn't have your branch's last commit: push \`${row.branch}\` first, then call draft_mr again.`,
      };
    }
    const now = this.#now().toISOString();
    updateWorktree(this.#o.db, row.worktreeId, {
      mrUrl: r.value.url,
      mrId: r.value.id ?? null,
      mrState: "opened",
      mrSha: r.value.sha,
      mrDraft: r.value.draft,
      mrCheckedAt: now,
      lastActivityAt: now,
    });
    this.#audit("mr.opened", r.value.draft ? "draft" : "ready", {
      ...refs,
      url: r.value.url,
      review: rv.decision,
      ...(approvalId ? { approvalId } : {}),
    });
    const opened = `PR opened (${r.value.draft ? "draft" : "ready for review"})`;
    await this.#o.dmLine(`${opened}: ${r.value.url} (${row.branch} → ${repo.defaultBranch}).`, root);
    if (rv.decision === "advisory") await this.#tellAdvisory(sessionId, row, rv.verdict, r.value.url, true);
    this.#topicNote(sessionId, `Fix PR opened: ${r.value.url}`, r.value.url);
    return {
      ok: true,
      text: `${opened}: ${r.value.url}. fushid watches it; tell the owner in your reply.`,
    };
  }

  /**
   * `update_mr` of a coding session: the pack's `change_update` on the MR recorded for its own worktree
   * (never one the session names), changing only the fields given: the title, the description, draft or
   * ready (owner decision 2026-12-19). New commits reach the MR with `push_branch`.
   */
  async updateMr(
    sessionId: string,
    a: { title?: string; description?: string; draft?: boolean; tip?: string },
    signal: AbortSignal,
    approvalId?: string,
  ): Promise<{ ok: boolean; text: string; outside?: string }> {
    // Clean writers step 5: as `draftMr`.
    if (this.#updateRefusal(sessionId, a) === undefined)
      await this.mrReview(sessionId, "update_mr").catch(() => undefined);
    return this.#serial.run(() => this.#updateMr(sessionId, a, signal, approvalId));
  }

  /**
   * Before `update_mr`'s card (safeguards §2.3): what the call says when it would change nothing (no
   * worktree, no open MR, nothing to change, no update tool), so no card asks for nothing; undefined when it
   * would run.
   */
  updateCheck(
    sessionId: string,
    a: { title?: string; description?: string; draft?: boolean },
  ): Promise<string | undefined> {
    return this.#serial.run(async () => this.#updateRefusal(sessionId, a)?.text);
  }

  #updateRefusal(
    sessionId: string,
    a: { title?: string; description?: string; draft?: boolean },
  ): { text: string; audit?: string } | undefined {
    const row = worktreeOfSession(this.#o.db, sessionId);
    if (!row || !this.#o.repos.get(row.repoId)) return { text: "this session has no recorded worktree" };
    if (!row.mrUrl) return { text: "This session has no PR yet: open it with draft_mr first." };
    if (row.mrState !== "opened")
      return { text: `This session's PR (${row.mrUrl}) is ${row.mrState}: it can't be changed.` };
    if (changed(a).length === 0)
      return { text: "update_mr needs at least one of a title, a description or draft." };
    if (!this.#o.host.tool("change_update"))
      return {
        text: `No PR update tool is installed, so fushid can't change ${row.mrUrl}: tell the owner in your reply what to change (they change it on the code host).`,
        audit: "none",
      };
    return undefined;
  }

  async #updateMr(
    sessionId: string,
    a: { title?: string; description?: string; draft?: boolean; tip?: string },
    signal: AbortSignal,
    approvalId?: string,
  ): Promise<{ ok: boolean; text: string; outside?: string }> {
    const no = this.#updateRefusal(sessionId, a);
    const row = worktreeOfSession(this.#o.db, sessionId);
    const repo = row ? this.#o.repos.get(row.repoId) : undefined;
    if (no || !row?.mrUrl || !repo) {
      if (no?.audit && row) this.#audit("mr.no_tool", "update", { worktreeId: row.worktreeId, sessionId });
      return { ok: false, text: no?.text ?? "this session has no recorded worktree" };
    }
    const url = row.mrUrl;
    const refs = { worktreeId: row.worktreeId, sessionId, url };
    const out = await this.#outOfScope(row, repo);
    if (out) {
      this.#audit("mr.update_refused", "scope", refs);
      return { ok: false, text: out };
    }
    // A card's commit that the branch moved past: said first, as the card's (clean writers step 4).
    const moved = await this.#moved(row, repo, a.tip);
    if (moved) {
      this.#audit("mr.update_refused", "pin", refs);
      return { ok: false, text: moved };
    }
    // Clean writers step 5: only a branch FUSHI's reviewer reviewed at this very commit, as the code host has it.
    const rv = await this.#reviewed(sessionId, row, repo, "update_mr");
    if (!rv.ok) {
      this.#audit("mr.update_refused", "review", refs);
      return { ok: false, text: rv.text };
    }
    // Clean writers step 4: from a marked session, only at the commit the owner's card was made at; step 5: so
    // for a step the review blocked.
    const pin = await this.#pinRefusal(sessionId, row, repo, "update_mr", a, approvalId, {
      decision: rv.decision,
      verdict: rv.verdict.id,
    });
    if (pin) {
      this.#audit("mr.update_refused", "pin", refs);
      return { ok: false, text: pin };
    }
    const what = changed(a).join(", ");
    const root = this.#root(sessionId);
    const notes = rv.decision === "clean" ? [] : rv.verdict.findings;
    const r = await this.#o.host.update(
      {
        repo: repo.id,
        remotePath: remotePathOf(repo.remote),
        url,
        ...(row.mrId !== undefined ? { id: row.mrId } : {}),
        ...(a.title !== undefined ? { title: a.title } : {}),
        // A new description replaces the provenance line and the review notes, never adds another.
        ...(a.description !== undefined
          ? {
              description: finalDescription(a.description, {
                briefId: row.briefId,
                marked: rv.marked,
                notes,
              }),
            }
          : {}),
        ...(a.draft !== undefined ? { draft: a.draft } : {}),
      },
      { sessionId, signal },
    );
    if (!r.ok) {
      this.#audit("mr.update_refused", r.kind, refs, r.reason);
      if (r.kind === "refused")
        await this.#o.dmLine(
          `The PR tool's answer to this session's change of ${url} (${what}) isn't what was asked (${r.reason}), so I didn't record it: check it on the code host.`,
          root,
        );
      return {
        ok: false,
        text: `The PR ${r.kind === "refused" ? "change wasn't recorded" : "wasn't changed"}: ${r.reason}.`,
        ...(r.kind === "failed" ? { outside: HOST_ANSWER } : {}),
      };
    }
    updateWorktree(this.#o.db, row.worktreeId, {
      ...(r.value.draft !== undefined ? { mrDraft: r.value.draft } : {}),
      ...(r.value.sha !== undefined ? { mrSha: r.value.sha } : {}),
      lastActivityAt: this.#now().toISOString(),
    });
    this.#audit("mr.updated", what, { ...refs, review: rv.decision, ...(approvalId ? { approvalId } : {}) });
    const now =
      r.value.draft === undefined ? "" : `; it is ${r.value.draft ? "a draft" : "ready for review"}`;
    await this.#o.dmLine(`PR updated (${what}): ${url}${now}.`, root);
    if (rv.decision === "advisory")
      await this.#tellAdvisory(sessionId, row, rv.verdict, url, a.description !== undefined);
    return { ok: true, text: `PR updated (${what}): ${url}${now}. Tell the owner in your reply.` };
  }

  /**
   * `push_branch` of a coding session: its sandbox can't reach the code host, so fushid pushes the session's
   * own branch from its tree, outside the sandbox, with the owner's SSH agent, then fetches FUSHI's clone.
   * Only the row's branch, under the repo's branch prefix; only clone-layout trees of repos with a `remote`.
   * No tap (owner decision 2026-11-17, and the Rule of Two, safeguards §2.3: the session reads only its own
   * places), except: a repo marked `readsHome` pushes only on the owner's card (`pushCard`); and (clean
   * writers step 3) a push is reviewed first, at the commit it sends: a path outside the brief's scope refuses
   * it, and a sensitive file needs the owner's card with its full diff. `approved`: what the owner's card
   * pinned (its commit, and the globs its tap adds to the scope), with its approval.
   */
  async pushBranch(
    sessionId: string,
    signal: AbortSignal,
    approved?: {
      tip?: string | undefined;
      widen?: readonly string[] | undefined;
      approvalId?: string | undefined;
    },
  ): Promise<{ ok: boolean; text: string; outside?: string }> {
    // Clean writers step 5: while the PR is open, a push is reviewed first, outside the queue (as `draftMr`).
    await this.pushReview(sessionId, approved?.tip ? { tip: approved.tip } : {}).catch(() => undefined);
    return this.#serial.run(() => this.#pushBranch(sessionId, signal, approved));
  }

  /**
   * `push_branch`'s card, or none: what the guard shows the owner before the push runs. A card when the
   * repo is marked `readsHome` (`card`: the branch, its tip and what it carries since the base), when the
   * push changes a sensitive file (its full diff), or when it asks to widen the scope (`widen`, `why`);
   * otherwise none, and the push goes on by itself. Or why fushid won't push it: the same refusals as the
   * push, a path outside the scope (naming the paths) among them.
   */
  pushCard(
    sessionId: string,
    o: { widen?: unknown; why?: unknown; card?: boolean; marked?: string; review?: PushReviewPart },
  ): Promise<PushPlan> {
    return this.#serial.run(() => this.#pushCard(sessionId, o));
  }

  async #pushCard(
    sessionId: string,
    o: { widen?: unknown; why?: unknown; card?: boolean; marked?: string; review?: PushReviewPart },
  ): Promise<PushPlan> {
    const p = await this.#pushable(sessionId, false);
    if (!p.ok) return p;
    const { row, repo } = p;
    const w = widenOf(o.widen, o.why);
    if (!w.ok) return w;
    const tip = await this.#o.trees.treeTip(row.path, row.branch);
    if (tip === undefined)
      return { ok: false, text: `fushid couldn't read ${row.branch}: the tree has no such branch.` };
    const r = await this.#review(row, repo, tip, w.widen);
    if (!r.ok) return r;
    const refused = this.#scopeRefusal(row, r.review, r.scope, w.widen.length > 0);
    if (refused) return { ok: false, text: refused };
    const added = w.widen.filter((g) => !r.scope.globs.includes(g));
    if (w.widen.length > 0 && added.length === 0)
      return {
        ok: false,
        text: "Those globs are in the brief's scope already: call push_branch without `widen`.",
      };
    const sensitive = r.review.sensitive;
    // Clean writers step 4: a marked session's push always has a card; the starter checks the mark itself too.
    const marked = o.marked ?? sessionMarkNow(this.#o.db, sessionId);
    // Clean writers step 5: a push to an open PR that its review blocks has a card, with the review's part.
    const blocked = o.review?.blocking === true;
    const whole = o.card === true || marked !== undefined || blocked;
    if (!whole && added.length === 0 && sensitive.length === 0) return { ok: true, card: false };
    const redact = this.#o.redact ?? ((t: string) => t);
    const parts: string[] = [];
    if (o.review?.part !== undefined) parts.push(o.review.part);
    // A marked session's card names the brief it works from: its ID, its goal and its scope.
    if (marked !== undefined) parts.push(this.#briefLines(row, r.scope).join("\n"));
    if (added.length > 0) {
      const now = await this.#review(row, repo, tip);
      const newly = now.ok ? now.review.outside : [];
      parts.push(
        [
          `**Widen the scope** of brief ${row.briefId} for this session with:`,
          ...added.map((g) => `  \`${g}\``),
          ...(added.some(wildcardOnly)
            ? ["⚠ A glob of wildcards only covers (nearly) the whole repo: the scope would mean nothing."]
            : []),
          `Why, in the session's words: ${w.why}`,
          `Its scope now: ${r.scope.legacy ? "the whole repo" : r.scope.globs.map((g) => `\`${g}\``).join(", ")}`,
          ...(newly.length > 0 ? ["This push changes, outside that scope:", listPaths(newly)] : []),
        ].join("\n"),
      );
    }
    // A `readsHome` repo's card, and a marked session's, also shows what the branch carries (its commits,
    // diffstat, new files...).
    let preview: string | undefined;
    if (whole) {
      const pv = await this.#o.trees.pushPreview({
        tree: row.path,
        branch: row.branch,
        base: row.baseCommit ?? row.base,
      });
      if (!pv.ok) return { ok: false, text: `fushid couldn't read ${row.branch}: ${pv.reason}.` };
      preview = pv.detail;
    }
    let file: string | undefined;
    if (sensitive.length > 0) {
      // The objects of each side that is a file (never a submodule's commit, which isn't in this repo).
      const ids = new Set<string>();
      for (const c of sensitive) {
        if (!/^0+$/.test(c.oldSha) && c.oldMode !== GITLINK_MODE) ids.add(c.oldSha);
        if (!/^0+$/.test(c.newSha) && c.newMode !== GITLINK_MODE) ids.add(c.newSha);
      }
      const blobs = await r.blobs([...ids]);
      if (!blobs)
        return {
          ok: false,
          text: "fushid couldn't read the sensitive files' contents, so nothing was pushed.",
        };
      // The sensitive part gets the room the widening leaves; the branch's summary yields to it. The card
      // masks what looks like a credential (`redact`): a diff it would mask goes whole to the file instead,
      // and the card says so, so no masked line passes for the whole diff.
      const room = SENSITIVE_BUDGET - redact(parts.join("\n\n")).length - 2;
      const at = { reviewsDir: this.#o.reviewsDir, fileName: `${row.worktreeId}-${tip.slice(0, 12)}` };
      let sp = sensitivePart(sensitive, blobs, { ...at, budget: room });
      if (sp.ok && !sp.file && redact(sp.text) !== sp.text)
        sp = sensitivePart(sensitive, blobs, { ...at, budget: 0, masked: true });
      if (!sp.ok) return { ok: false, text: `Nothing was pushed: ${sp.reason}.` };
      file = sp.file;
      parts.push(sp.text);
    }
    // Never a silent cut: the card's detail is cut past APPROVAL_DETAIL_MAX, so what must show whole (the
    // widening, the sensitive part) is checked to fit as the card will show it, and only the branch's summary
    // is shortened, saying so.
    const must = redact(parts.join("\n\n"));
    if (must.length > SENSITIVE_BUDGET)
      return {
        ok: false,
        text: "Nothing was pushed: what the owner's card must show whole doesn't fit on it; push fewer sensitive files at a time.",
      };
    if (preview !== undefined) {
      const room = SENSITIVE_BUDGET - must.length - 2;
      const shown = redact(preview);
      parts.push(
        shown.length <= room
          ? preview
          : `${preview.slice(0, Math.max(0, room - 80 - (shown.length - preview.length)))}\n… (the branch's summary is cut here to fit the card)`,
      );
    }
    const title = blocked
      ? `Push \`${row.branch}\` to its open PR? FUSHI's reviewer flagged it`
      : added.length > 0
        ? `Widen this session's scope and push \`${row.branch}\`?`
        : sensitive.length > 0
          ? `Push \`${row.branch}\`, which changes sensitive files?`
          : marked !== undefined
            ? `Push \`${row.branch}\` from a session that read outside content?`
            : `Push \`${row.branch}\` to the code host?`;
    return {
      ok: true,
      card: true,
      branch: row.branch,
      tip,
      title,
      summary: `Push ${row.branch} at ${tip.slice(0, 7)}${sensitive.length > 0 ? ` (${sensitive.length} sensitive file${sensitive.length === 1 ? "" : "s"})` : ""}${added.length > 0 ? `, widening its scope with ${added.join(", ")}` : ""}`,
      detail: parts.join("\n\n"),
      widen: added,
      ...(added.length > 0 ? { why: w.why } : {}),
      readsHome: o.card === true,
      ...(marked !== undefined ? { marked } : {}),
      reasons: [
        ...(sensitive.length > 0 ? [SENSITIVE_REASON] : []),
        ...(added.length > 0 ? [WIDEN_REASON] : []),
        ...(file ? [`The whole sensitive diff is in ${file}.`] : []),
      ],
    };
  }

  /** A card's lines naming the brief a session works from (clean writers step 4): its ID, goal and scope. */
  #briefLines(row: WorktreeRow, scope: BriefScope | undefined): string[] {
    const b = this.#brief(row.briefId);
    const task = (b?.scope ?? "").replace(/\s+/g, " ").trim();
    return [
      `**Brief** ${row.briefId}${b ? ` (${b.goal})` : ", which FUSHI can't read"}${task ? `: ${task.length > 300 ? `${task.slice(0, 299)}…` : task}` : ""}`,
      `**Its scope:** ${!scope ? "unknown" : scope.legacy ? "the whole repo (a brief from before scopes)" : scope.globs.map((g) => `\`${g}\``).join(", ")}`,
    ];
  }

  /**
   * What an MR card shows of the branch (clean writers step 4): the commit it pins (the tree's tip of the
   * session's branch), the branch and what it carries since its base, and the brief it came from; or why
   * there is no card (the branch can't be read). The MR's opening or change refuses another commit.
   */
  mrCard(
    sessionId: string,
  ): Promise<{ ok: true; tip: string; lines: string[] } | { ok: false; text: string }> {
    return this.#serial.run(async () => {
      const row = worktreeOfSession(this.#o.db, sessionId);
      const repo = row ? this.#o.repos.get(row.repoId) : undefined;
      if (!row || !repo) return { ok: false, text: "this session has no recorded worktree" };
      const tip = await this.#tip(row, repo);
      if (tip === undefined)
        return { ok: false, text: `fushid couldn't read ${row.branch}: the tree has no such branch.` };
      const lines = this.#briefLines(row, this.#scope(row));
      if (row.layout === "clone") {
        const pv = await this.#o.trees.pushPreview({
          tree: row.path,
          branch: row.branch,
          base: row.baseCommit ?? row.base,
        });
        if (!pv.ok) return { ok: false, text: `fushid couldn't read ${row.branch}: ${pv.reason}.` };
        if (pv.tip !== tip)
          return { ok: false, text: `${row.branch} moved while fushid read it: call the tool again.` };
        lines.push(
          pv.detail.length <= MR_PREVIEW_MAX
            ? pv.detail
            : `${pv.detail.slice(0, MR_PREVIEW_MAX - 60)}\n… (the branch's summary is cut here to fit the card)`,
        );
      } else
        lines.push(
          `\`${row.branch}\` at ${tip.slice(0, 7)} (a tree in your checkout: fushid shows no summary of it)`,
        );
      lines.push(
        `The PR shows \`${row.branch}\` as pushed; this card holds for ${tip.slice(0, 7)} only: a new commit needs a new card.`,
      );
      return { ok: true, tip, lines };
    });
  }

  /**
   * Why an MR call is refused for its card (clean writers step 4), or undefined. A session that needs one (it
   * is marked, by its row; its repo reads the owner's home; its tree is a checkout) runs it only with the
   * owner's approval of exactly this call, checked here in the approvals' own record (`#approvedCall`), not
   * taken from the session manager or the call; and any call that names a commit runs only at that commit.
   */
  async #pinRefusal(
    sessionId: string,
    row: WorktreeRow,
    repo: ResolvedRepo,
    tool: "draft_mr" | "update_mr",
    a: { title?: string; description?: string; draft?: boolean; tip?: string },
    approvalId: string | undefined,
    review: { decision: ReviewDecision; verdict: string },
  ): Promise<string | undefined> {
    const needs =
      sessionMarkNow(this.#o.db, sessionId) !== undefined ||
      repo.readsHome === true ||
      row.layout !== "clone" ||
      // Clean writers step 5: a step FUSHI's reviewer blocked goes only on the owner's Open anyway.
      review.decision === "blocking";
    if (
      needs &&
      !this.#approvedCall(
        sessionId,
        tool,
        { title: a.title, description: a.description, draft: a.draft, tip: a.tip },
        approvalId,
        // The card's approval holds for the verdict it showed: a review run again since, or a new one, isn't it.
        review.verdict,
      )
    )
      return "This runs only from the owner's card: call the tool again and wait for the tap.";
    return this.#moved(row, repo, a.tip);
  }

  /** Why a call that names a commit (`tip`, a card's) doesn't run: the branch moved past it; or undefined. */
  async #moved(
    row: WorktreeRow,
    repo: ResolvedRepo,
    pinned: string | undefined,
  ): Promise<string | undefined> {
    if (pinned === undefined) return undefined;
    const tip = await this.#tip(row, repo);
    return tip === pinned
      ? undefined
      : `\`${row.branch}\` moved since the owner's card (${pinned.slice(0, 7)} → ${tip?.slice(0, 7) ?? "none"}): call the tool again for a card of what it holds now.`;
  }

  /**
   * Whether `approvalId` is the owner's approval of exactly this call (clean writers step 4): an approved card
   * of this session's for this tool, whose recorded input has these fields (absent ones absent), never used
   * here before. The starter's own check, from the approvals' record: it trusts neither the session manager
   * nor what the call carries.
   */
  #approvedCall(
    sessionId: string,
    tool: "push_branch" | "draft_mr" | "update_mr",
    fields: Record<string, unknown>,
    approvalId: string | undefined,
    verdict?: string,
  ): boolean {
    if (!approvalId || this.#usedApprovals.has(approvalId)) return false;
    const r = this.#o.db
      .prepare("SELECT session_id, kind, status, action FROM approvals WHERE approval_id = ?")
      .get(approvalId) as { session_id: string; kind: string; status: string; action: string } | undefined;
    if (!r || r.session_id !== sessionId || r.kind !== "risky_action" || r.status !== "approved")
      return false;
    let act: {
      kind?: unknown;
      tool?: unknown;
      input?: Record<string, unknown>;
      publish?: { verdict?: unknown };
    };
    try {
      act = JSON.parse(r.action) as typeof act;
    } catch {
      return false;
    }
    if (act.kind !== "tool_call" || act.tool !== `mcp__fushi__${tool}`) return false;
    if (verdict !== undefined && act.publish?.verdict !== verdict) return false;
    const input = act.input ?? {};
    for (const [k, v] of Object.entries(fields))
      if (JSON.stringify(input[k] ?? null) !== JSON.stringify(v ?? null)) return false;
    this.#usedApprovals.add(approvalId);
    return true;
  }

  /** The approvals `#approvedCall` took, each once. */
  readonly #usedApprovals = new Set<string>();

  // ---- The independent review before a PR (clean writers step 5) ----

  /** FUSHI's reviewer's verdicts, by tip, base, brief and scope: one run per PR step (the cost guard). */
  readonly #verdicts = new Map<string, Verdict>();
  /** Reviews running, by the same key: a second ask for one waits for it. */
  readonly #reviewing = new Map<string, Promise<Verdict>>();

  /**
   * The independent review of a session's branch before `draft_mr` or `update_mr` sends anything (clean writers
   * step 5): FUSHI's reviewer, a fresh session, reads only the brief and the branch's diff against its base,
   * computed from the objects fushid checked (as the push card's), and fushid decides what its findings mean
   * (./review.ts `reviewDecision`). Cached by the tip, base, brief and scope, so the guard's card and the call
   * share one run; `again` runs a failed review again (a new PR step, after a send-back). Or why there is
   * nothing to review: the call would open or change nothing, the branch strays from its scope, or the code
   * host doesn't have it as it is (the PR shows what was pushed: that is what is reviewed). The run itself is
   * outside the desk's queue: it takes minutes.
   */
  async mrReview(
    sessionId: string,
    tool: "draft_mr" | "update_mr",
    o: { again?: boolean } = {},
  ): Promise<MrReview> {
    const r = await this.#reviewOf(sessionId, tool, o);
    return r ?? { ok: false, text: "This session has no open PR fushid can change." };
  }

  /**
   * A push's review while the session's PR is open (clean writers step 5, independent review): its commits
   * change what the PR shows, so they are reviewed as a PR step is, before they go (`tip`: the commit the
   * push's card pins; else the tree's). Undefined when no PR is open: a push before the PR needs none.
   */
  pushReview(sessionId: string, o: { again?: boolean; tip?: string } = {}): Promise<MrReview | undefined> {
    return this.#reviewOf(sessionId, "push_branch", o);
  }

  async #reviewOf(
    sessionId: string,
    tool: ReviewTool,
    o: { again?: boolean; tip?: string },
  ): Promise<MrReview | undefined> {
    const p = await this.#serial.run(() => this.#reviewPrep(sessionId, tool, o.tip));
    if (p === undefined || !p.ok) return p;
    const hit = this.#verdicts.get(p.key);
    let v: Verdict;
    if (hit && !(hit.failed !== undefined && o.again === true)) v = hit;
    else {
      let run = this.#reviewing.get(p.key);
      if (!run) {
        run = this.#runReview(p)
          .then((x) => {
            this.#verdicts.delete(x.key);
            this.#verdicts.set(x.key, x);
            // Bounded: the oldest verdicts go first (a restart forgets them all; the next PR step reviews again).
            for (const k of this.#verdicts.keys()) {
              if (this.#verdicts.size <= VERDICTS_KEPT) break;
              this.#verdicts.delete(k);
            }
            return x;
          })
          .finally(() => this.#reviewing.delete(p.key));
        this.#reviewing.set(p.key, run);
      }
      v = await run;
    }
    return this.#reviewPlan(p, v, tool);
  }

  /**
   * What a review needs, read in the desk's queue; or why there is nothing to review (undefined: a push with
   * no PR open).
   */
  async #reviewPrep(
    sessionId: string,
    tool: ReviewTool,
    pinned?: string,
  ): Promise<ReviewPrep | { ok: false; text: string } | undefined> {
    const row = worktreeOfSession(this.#o.db, sessionId);
    const repo = row ? this.#o.repos.get(row.repoId) : undefined;
    if (!row || !repo)
      return tool === "push_branch"
        ? undefined
        : { ok: false, text: "this session has no recorded worktree" };
    if (tool === "push_branch") {
      if (row.mrState !== "opened" || !row.mrUrl) return undefined;
    } else if (tool === "draft_mr") {
      if (row.mrState === "opened" && row.mrUrl) return { ok: false, text: alreadyOpen(row.mrUrl) };
      if (this.#brief(row.briefId)?.goal === "reproduce")
        return { ok: false, text: "This is a reproduce brief: it ends with a report, never a PR." };
      if (!this.#o.host.tool("change_open_draft"))
        return { ok: false, text: "No PR tool is installed: nothing to review." };
    } else if (!row.mrUrl || row.mrState !== "opened" || !this.#o.host.tool("change_update"))
      return { ok: false, text: "This session has no open PR fushid can change." };
    const brief = this.#brief(row.briefId);
    const tip = pinned ?? (await this.#tip(row, repo));
    if (!brief || tip === undefined)
      return {
        ok: false,
        text: !brief
          ? "fushid can't read this session's brief, so it can't review its branch"
          : `fushid couldn't read ${row.branch}: the tree has no such branch.`,
      };
    // The owner discarded a PR step at this very commit: it isn't asked for again (independent review).
    if (this.#discardedAt(sessionId, tip))
      return {
        ok: false,
        text: `The owner discarded a PR step of \`${row.branch}\` at ${tip.slice(0, 7)}: don't ask again for this commit. Change the branch only if the owner asks for it; otherwise say so in your reply and stop.`,
      };
    const marked = sessionMarkNow(this.#o.db, sessionId);
    const common = { ok: true as const, sessionId, row, repo, tip, ...(marked ? { marked } : {}) };
    if (row.layout !== "clone") {
      const scope = this.#scope(row);
      return {
        ...common,
        key: this.#reviewKey(row, repo, tip, scope?.globs ?? []),
        brief,
        cannot:
          "this tree is in your own checkout, so fushid can't compute its diff from objects it checks itself",
      };
    }
    const r = await this.#review(row, repo, tip);
    const push = tool === "push_branch";
    if (!r.ok)
      return {
        ok: false,
        text: push ? r.text : r.text.replace("nothing was pushed", "no PR was opened or changed"),
      };
    // A push's own checks keep it in its scope, a widening on the owner's card included: its review doesn't
    // refuse what that card may widen (the reviewer reports it as outside the scope).
    const refused = push ? undefined : this.#scopeRefusal(row, r.review, r.scope, false);
    if (refused)
      return { ok: false, text: refused.replace("Nothing was pushed", "No PR was opened or changed") };
    // A PR step reviews what the code host has; a push reviews what it is about to send.
    if (!push) {
      const away = await this.#notPushed(row, repo, tip, tool, true);
      if (away) return { ok: false, text: away };
    }
    const { paths: _old, ...rest } = brief;
    return {
      ...common,
      key: this.#reviewKey(row, repo, tip, r.scope.globs),
      // The reviewer measures against the scope the session has now: the brief's globs and the owner's widenings.
      brief: r.scope.legacy ? rest : { ...rest, paths: r.scope.globs },
      changes: r.changes,
      blobs: r.blobs,
    };
  }

  /**
   * A verdict's key: the repo, the tip, the base, the brief (its hash), the scope with its widenings and the
   * repo's sensitive paths (they decide what blocks).
   */
  #reviewKey(row: WorktreeRow, repo: ResolvedRepo, tip: string, scope: readonly string[]): string {
    return createHash("sha256")
      .update(
        JSON.stringify({
          repo: repo.id,
          tip,
          base: row.baseCommit ?? row.base,
          brief: this.#briefHash(row.briefId),
          scope,
          sensitive: sensitiveGlobs(repo).map((g) => g.glob),
        }),
      )
      .digest("hex");
  }

  /** Whether the owner discarded a PR step (or a push to the open PR) of this session at `tip`. */
  #discardedAt(sessionId: string, tip: string): boolean {
    const rows = this.#o.db
      .prepare(
        "SELECT action FROM approvals WHERE session_id = ? AND status = 'denied' AND resolved_reason = ?",
      )
      .all(sessionId, DISCARD_REASON) as Array<{ action: string }>;
    return rows.some((r) => {
      try {
        return (JSON.parse(r.action) as { input?: { tip?: unknown } }).input?.tip === tip;
      } catch {
        return false;
      }
    });
  }

  /** The commits fushid itself pushed, by worktree (clean writers step 5: what the code host has, by fushid's own push). */
  readonly #pushedTips = new Map<string, string>();

  /**
   * Why the code host doesn't have the branch as the tree has it (the PR shows what was pushed, and that is
   * what fushid reviews), or undefined. `fetch`: fetch FUSHI's clone once before saying so.
   */
  async #notPushed(
    row: WorktreeRow,
    repo: ResolvedRepo,
    tip: string,
    tool: "draft_mr" | "update_mr",
    fetch: boolean,
  ): Promise<string | undefined> {
    const branch = row.branch;
    // fushid's own last push of the branch is what the code host has (independent review: FUSHI's clone can
    // lag a push, its fetch joined to one already running). Without one since fushid started (a restart, a
    // push by hand), the clone's view, fetched first.
    let at = this.#pushedTips.get(row.worktreeId);
    if (at === undefined) {
      const clones = this.#o.clones;
      if (!clones) return "fushid has no clone of this repo to check the branch on the code host";
      if (fetch) await clones.fetch(repo.id, "coding").catch(() => undefined);
      at = await clones.remoteTip(repo.id, branch);
    }
    return at === tip
      ? undefined
      : `\`${branch}\` on the code host ${at ? `is at ${at.slice(0, 7)}` : "isn't there yet"}, not at your branch's last commit ${tip.slice(0, 7)}: push \`${branch}\` first (push_branch), then call ${tool} again. FUSHI's reviewer reviews what the PR shows.`;
  }

  /** One review: FUSHI's reviewer on the diff fushid computed, or a failed verdict (never clean) without one. */
  async #runReview(p: ReviewPrep): Promise<Verdict> {
    const verdictOf = (why: string): Verdict =>
      withId({
        key: p.key,
        tip: p.tip,
        findings: [{ file: "", line: 0, category: "failed", note: why }],
        failed: why,
      });
    // A review that never reached the reviewer: audited here (the reviewer audits its own runs).
    const failed = (why: string): Verdict => {
      this.#audit(
        "mr.review",
        "failed",
        { sessionId: p.sessionId, worktreeId: p.row.worktreeId, briefId: p.row.briefId, tip: p.tip },
        why,
      );
      return verdictOf(why);
    };
    if (p.cannot !== undefined || !p.changes || !p.blobs) return failed(p.cannot ?? "nothing to review");
    if (!this.#o.reviewer) return failed("FUSHI has no reviewer here");
    const ids = new Set<string>();
    for (const c of p.changes) {
      if (!/^0+$/.test(c.oldSha) && c.oldMode !== GITLINK_MODE) ids.add(c.oldSha);
      if (!/^0+$/.test(c.newSha) && c.newMode !== GITLINK_MODE) ids.add(c.newSha);
    }
    const blobs = await p.blobs([...ids]);
    if (!blobs) return failed("fushid couldn't read the change's files");
    const diff = reviewDiff(p.changes, blobs, sensitiveGlobs(p.repo));
    if ("tooLarge" in diff) return failed(`${diff.tooLarge}: split the change`);
    let out: Awaited<ReturnType<MrReviewer["review"]>>;
    try {
      out = await this.#o.reviewer.review({
        sessionId: p.sessionId,
        worktreeId: p.row.worktreeId,
        repoId: p.repo.id,
        briefId: p.row.briefId,
        brief: p.brief,
        base: p.row.baseCommit ?? p.row.base,
        tip: p.tip,
        diff,
      });
    } catch (err) {
      return failed(`FUSHI's reviewer failed: ${(err as Error).message.slice(0, 200)}`);
    }
    // The reviewer's findings, each in its file as fushid's diff has it (a sensitive file blocks).
    if (out.failed !== undefined || out.findings.some((f) => f.category === "failed"))
      return { ...verdictOf(out.failed ?? "FUSHI's reviewer failed"), diff };
    return { ...withId({ key: p.key, tip: p.tip, findings: out.findings }), diff };
  }

  /** What a verdict means for this PR step now: fushid's decision, the card's part, the session's words. */
  #reviewPlan(p: ReviewPrep, v: Verdict, tool: ReviewTool): MrReview {
    const marked = p.marked !== undefined;
    const decision = reviewDecision(v, marked);
    const left = Math.max(0, MAX_SEND_BACKS - this.#sendBacks(p.sessionId));
    const card =
      decision === "clean"
        ? undefined
        : reviewCardPart(v.findings, v.diff, {
            budget: REVIEW_CARD_MAX,
            reviewsDir: this.#o.reviewsDir,
            fileName: `${p.row.worktreeId}-${p.tip.slice(0, 12)}`,
            ...(this.#o.redact ? { redact: this.#o.redact } : {}),
          }).text;
    const briefId = p.row.briefId;
    const notes = decision === "clean" ? [] : v.findings;
    return {
      ok: true,
      tip: p.tip,
      verdict: v.id,
      decision,
      findings: v.findings,
      ...(v.failed !== undefined ? { failed: v.failed } : {}),
      ...(p.marked !== undefined ? { marked: p.marked } : {}),
      briefId,
      ...(card !== undefined ? { card } : {}),
      sendBacksLeft: left,
      ...(decision === "blocking" && left > 0 ? { sendBack: sendBackText(v.findings, tool, left - 1) } : {}),
      describe: (d: string) => finalDescription(d, { briefId, marked, notes }),
    };
  }

  /** The session's PR steps the owner sent back (the approvals' record: it outlives a restart). */
  #sendBacks(sessionId: string): number {
    const r = this.#o.db
      .prepare(
        "SELECT count(*) AS n FROM approvals WHERE session_id = ? AND status = 'denied' AND resolved_reason = ?",
      )
      .get(sessionId, SEND_BACK_REASON) as { n: number };
    return r.n;
  }

  /**
   * The verdict a PR step sends with, at the send (clean writers step 5): the reviewer's for the branch's tip
   * now, its base, brief and scope, with the code host having that tip; or why nothing is sent. fushid never
   * sends a PR step its reviewer didn't review at exactly this commit: a call that reached it any other way
   * finds no verdict and is refused.
   */
  async #reviewed(
    sessionId: string,
    row: WorktreeRow,
    repo: ResolvedRepo,
    tool: ReviewTool,
    pinned?: string,
  ): Promise<Reviewed> {
    const tip = pinned ?? (await this.#tip(row, repo));
    if (tip === undefined)
      return { ok: false, text: `fushid couldn't read ${row.branch}: the tree has no such branch.` };
    if (row.layout === "clone" && tool !== "push_branch") {
      const away = await this.#notPushed(row, repo, tip, tool, false);
      if (away) return { ok: false, text: away };
    }
    const key = this.#reviewKey(row, repo, tip, this.#scope(row)?.globs ?? []);
    const verdict = this.#verdicts.get(key);
    if (!verdict)
      return {
        ok: false,
        text: `FUSHI's reviewer hasn't reviewed \`${row.branch}\` at ${tip.slice(0, 7)} against its brief: call ${tool} again.`,
      };
    const marked = sessionMarkNow(this.#o.db, sessionId) !== undefined;
    return { ok: true, tip, verdict, decision: reviewDecision(verdict, marked), marked };
  }

  /** The owner's DM line for advisory findings, once per verdict, in the session's thread. */
  async #tellAdvisory(
    sessionId: string,
    row: WorktreeRow,
    verdict: Verdict,
    url: string,
    noted: boolean,
  ): Promise<void> {
    if (verdict.told) return;
    verdict.told = true;
    await this.#o
      .dmLine(
        advisoryLine(verdict.findings, {
          branch: row.branch,
          tip: verdict.tip,
          briefId: row.briefId,
          url,
          noted,
        }),
        this.#root(sessionId),
      )
      .catch(() => undefined);
  }

  /**
   * The session's scope: its brief's globs and the ones the owner's taps added for this worktree; a brief
   * from before scopes: `**`. Undefined when the brief's row is missing or unreadable: no push then.
   */
  #scope(row: WorktreeRow): BriefScope | undefined {
    const db = this.#o.db;
    const r = db.prepare("SELECT paths FROM briefs WHERE brief_id = ?").get(row.briefId) as
      | { paths: string | null }
      | undefined;
    if (!r) return undefined;
    const added = (
      db
        .prepare("SELECT glob FROM brief_scope WHERE worktree_id = ? ORDER BY added_at, glob")
        .all(row.worktreeId) as Array<{ glob: string }>
    ).map((x) => x.glob);
    if (r.paths === null || r.paths === undefined) return { globs: ["**", ...added], legacy: true };
    try {
      const v = JSON.parse(r.paths) as unknown;
      if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "string" || globProblem(x)))
        return undefined;
      return { globs: [...(v as string[]), ...added], legacy: false };
    } catch {
      return undefined;
    }
  }

  /** What a push of `tip` carries against the scope (plus `extra` globs) and the repo's sensitive paths. */
  async #review(
    row: WorktreeRow,
    repo: ResolvedRepo,
    tip: string,
    extra: readonly string[] = [],
  ): Promise<
    | {
        ok: true;
        review: PushReview;
        scope: BriefScope;
        /** The net changes, base → tip (clean writers step 5: the reviewer's diff is made from them). */
        changes: PathChange[];
        blobs: (ids: readonly string[]) => Promise<Map<string, Buffer> | undefined>;
      }
    | { ok: false; text: string }
  > {
    const clone = this.#o.clones?.path(repo.id);
    const base = row.baseCommit;
    if (!clone || !base || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(base))
      return {
        ok: false,
        text: "fushid can't review this push (no base commit or no clone of the repo), so nothing was pushed.",
      };
    const scope = this.#scope(row);
    if (!scope)
      return {
        ok: false,
        text: "fushid can't read this session's brief, so it can't check its scope: nothing was pushed.",
      };
    // The base must be on the default branch: the code host's PR shows what's past it there.
    const onDefault = await this.#o.clones?.remoteTip(repo.id, repo.defaultBranch);
    if (!onDefault)
      return {
        ok: false,
        text: `fushid can't read ${repo.defaultBranch} in its clone, so nothing was pushed.`,
      };
    const r = await this.#o.trees.reviewPush({
      gitDir: clone,
      treeObjects: join(row.path, ".git", "objects"),
      base,
      tip,
      onDefault,
    });
    if (!r.ok) {
      this.#audit(
        "branch.review",
        "failed",
        { worktreeId: row.worktreeId, repoId: row.repoId, tip },
        r.reason,
      );
      return {
        ok: false,
        text: `fushid couldn't review what this push carries, so nothing was pushed: ${r.reason}.`,
      };
    }
    const { net: changes, history, blobs } = r;
    const review = reviewPush(changes, history, [...scope.globs, ...extra], sensitiveGlobs(repo));
    return { ok: true, review, scope, changes, blobs };
  }

  /** Why a reviewed push is refused for its scope or its history, in words for the session; undefined: it isn't. */
  #scopeRefusal(row: WorktreeRow, r: PushReview, scope: BriefScope, widening: boolean): string | undefined {
    if (r.outside.length > 0)
      return [
        `Nothing was pushed: ${r.outside.length === 1 ? "this path is" : `these ${r.outside.length} paths are`} outside brief ${row.briefId}'s scope${widening ? ", even with the globs you asked for" : ""} (${scope.globs.map((g) => `\`${g}\``).join(", ")}), in the branch's changes since its base or in one of its commits:`,
        listPaths(r.outside),
        "Undo those changes (for a commit that changed one and a later one that changed it back, rewrite the branch so no commit touches it), or ask the owner to widen the scope: call push_branch with `widen` (the globs to add) and `why`; their tap on that card adds them, and the push goes on.",
      ].join("\n");
    if (r.historyOnly.length > 0)
      return [
        "Nothing was pushed: a commit on the branch holds a version of a sensitive file other than the one the owner's card would show (the base's, then the tip's), and a merge keeps that commit:",
        listPaths(r.historyOnly),
        "Rewrite the branch so each sensitive file goes straight from its base version to its final one (squash those commits), then push again.",
      ].join("\n");
    return undefined;
  }

  /** The session's row and repo when fushid pushes its branch; else why not (audited, the owner told). */
  async #pushable(
    sessionId: string,
    audit: boolean,
  ): Promise<
    | {
        ok: true;
        row: NonNullable<ReturnType<typeof worktreeOfSession>>;
        repo: ResolvedRepo & { remote: string };
      }
    | { ok: false; text: string }
  > {
    const row = worktreeOfSession(this.#o.db, sessionId);
    const repo = row ? this.#o.repos.get(row.repoId) : undefined;
    if (!row || !repo) return { ok: false, text: "this session has no recorded worktree" };
    const refs = { worktreeId: row.worktreeId, sessionId, repoId: row.repoId, branch: row.branch };
    const refuse = (why: string, text: string) => {
      if (audit) this.#audit("branch.push", "refused", refs, why);
      return { ok: false as const, text };
    };
    if (!(row.state === "active" || row.state === "paused"))
      return refuse("not open", "This session's worktree isn't open, so nothing was pushed.");
    if (row.layout !== "clone" || repo.remote === undefined)
      return refuse(
        "no remote",
        `${repo.id} has no remote of FUSHI's own (its tree is in the owner's checkout), so fushid doesn't push it: push with \`git push origin HEAD:refs/heads/${row.branch}\`.`,
      );
    if (isLocalRemote(repo.remote)) {
      // A tree from before the registry kept such repos `read`: its origin is a folder on this machine, and a
      // push there runs that repo's receiving side outside the sandbox (pushTree refuses it too).
      if (audit)
        await this.#o.dmLine(
          `I didn't push \`${row.branch}\` of ${repo.id}: its remote is a folder on this machine, and I push only to a code host. Set \`remote:\` to its code host to code there.`,
          this.#root(sessionId),
        );
      return refuse(
        "local remote",
        `${repo.id}'s remote is a folder on this machine, so fushid doesn't push it; the owner was told.`,
      );
    }
    const prefix = this.#o.personaPrefix ?? repo.branchPrefix;
    if (!row.branch.startsWith(prefix) || !row.branch.startsWith(repo.branchPrefix) || row.branch === prefix)
      return refuse("prefix", `${row.branch} isn't under ${prefix}, so fushid doesn't push it.`);
    return { ok: true, row, repo: repo as ResolvedRepo & { remote: string } };
  }

  async #pushBranch(
    sessionId: string,
    signal: AbortSignal,
    approved:
      | { tip?: string | undefined; widen?: readonly string[] | undefined; approvalId?: string | undefined }
      | undefined,
  ): Promise<{ ok: boolean; text: string; outside?: string }> {
    const p = await this.#pushable(sessionId, true);
    if (!p.ok) return p;
    const { row, repo } = p;
    const refs = { worktreeId: row.worktreeId, sessionId, repoId: row.repoId, branch: row.branch };
    // Clean writers step 5: while the PR is open, a push changes what it shows, so it goes only as reviewed:
    // a verdict for the commit it sends, and a blocking one only on the owner's tap.
    let rv: Reviewed | undefined;
    if (row.mrState === "opened" && row.mrUrl) {
      const at = approved?.tip ?? (await this.#o.trees.treeTip(row.path, row.branch));
      rv = at === undefined ? undefined : await this.#reviewed(sessionId, row, repo, "push_branch", at);
      if (!rv?.ok) {
        this.#audit("branch.push", "refused", refs, "review");
        return {
          ok: false,
          text: rv?.text ?? `The push of ${row.branch} failed: the tree has no such branch.`,
        };
      }
    }
    // Safeguards §2.3: a repo whose sessions read the owner's home pushes only the commit a card pinned; so
    // does a marked session (clean writers step 4), whatever the session manager let through. A card's commit
    // and globs count only as the approvals' own record has them (`#approvedCall`).
    const needs =
      repo.readsHome === true ||
      sessionMarkNow(this.#o.db, sessionId) !== undefined ||
      (rv?.ok === true && rv.decision === "blocking");
    if (
      (needs || approved !== undefined) &&
      !this.#approvedCall(
        sessionId,
        "push_branch",
        { tip: approved?.tip, ...(approved?.widen ? { widen: [...approved.widen] } : {}) },
        approved?.approvalId,
        rv?.ok ? rv.verdict.id : undefined,
      )
    ) {
      this.#audit("branch.push", "refused", refs, "no approved commit");
      return { ok: false, text: "push_branch runs only from the owner's card: call it again." };
    }
    // Clean writers step 3: the owner's tap on a card that asked to widen the scope adds its globs, recorded
    // with the brief (and that approval), before the push is reviewed against it.
    if (approved?.widen && approved.widen.length > 0 && approved.approvalId) {
      const at = this.#now().toISOString();
      for (const g of approved.widen)
        if (globProblem(g) === undefined)
          this.#o.db
            .prepare(
              `INSERT OR IGNORE INTO brief_scope (brief_id, worktree_id, glob, approval_id, session_id, added_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(row.briefId, row.worktreeId, g, approved.approvalId, sessionId, at);
      this.#audit("brief.scope_widened", "widened", {
        ...refs,
        briefId: row.briefId,
        approvalId: approved.approvalId,
        globs: [...approved.widen],
      });
      await this.#o.dmLine(
        `Brief ${row.briefId}'s scope widened, on your tap: ${approved.widen.map((g) => `\`${g}\``).join(", ")}.`,
        this.#root(sessionId),
      );
    }
    const tip = approved?.tip ?? (await this.#o.trees.treeTip(row.path, row.branch));
    if (tip === undefined) {
      this.#audit("branch.push", "failed", refs, "no branch");
      return { ok: false, text: `The push of ${row.branch} failed: the tree has no such branch.` };
    }
    const r = await this.#review(row, repo, tip);
    if (!r.ok) {
      this.#audit("branch.push", "refused", refs, "review");
      return r;
    }
    const refused = this.#scopeRefusal(row, r.review, r.scope, false);
    if (refused) {
      this.#audit(
        "branch.push",
        "refused",
        {
          ...refs,
          tip,
          outside: r.review.outside.slice(0, 50),
          historyOnly: r.review.historyOnly.slice(0, 50),
        },
        r.review.outside.length > 0 ? "scope" : "history",
      );
      return { ok: false, text: refused };
    }
    // A sensitive file goes only with the owner's card for exactly this commit (the guard shows it).
    if (r.review.sensitive.length > 0 && approved?.tip !== tip) {
      this.#audit(
        "branch.push",
        "refused",
        { ...refs, tip, sensitive: r.review.sensitive.map((c) => c.path).slice(0, 50) },
        "sensitive",
      );
      return {
        ok: false,
        text: [
          "Nothing was pushed: this push changes sensitive files, which go only with the owner's card showing their full diff:",
          listPaths(r.review.sensitive.map((c) => c.path)),
          "Call push_branch again (with no `tip`): fushid shows the owner that card.",
        ].join("\n"),
      };
    }
    const legacy = r.scope.legacy ? await this.#legacyNotice(row, sessionId) : undefined;
    const pushed = await this.#o.trees.pushTree({
      tree: row.path,
      root: repo.worktreeDir,
      remote: repo.remote,
      branch: row.branch,
      tip,
      signal,
    });
    if (!pushed.ok) {
      this.#audit("branch.push", "failed", refs, pushed.reason);
      return {
        ok: false,
        text: `The push of ${row.branch} failed: ${pushed.reason}.${/non-fast-forward/.test(pushed.reason) ? " Someone else pushed to it: tell the owner; don't force anything." : ""}`,
        // git's words, which may quote the code host's (`remote:` lines), mark the session; fushid's don't.
        ...(pushed.fromGit ? { outside: PUSH_ANSWER } : {}),
      };
    }
    updateWorktree(this.#o.db, row.worktreeId, { lastActivityAt: this.#now().toISOString() });
    // What the code host has now, by fushid's own push (clean writers step 5: a PR step checks against it).
    this.#pushedTips.set(row.worktreeId, pushed.tip);
    this.#audit("branch.push", pushed.upToDate ? "up_to_date" : "pushed", {
      ...refs,
      tip: pushed.tip,
      ...(r.review.sensitive.length > 0
        ? { sensitive: r.review.sensitive.map((c) => c.path).slice(0, 50) }
        : {}),
      ...(approved?.approvalId ? { approvalId: approved.approvalId } : {}),
    });
    if (rv?.ok && rv.decision === "advisory" && row.mrUrl)
      await this.#tellAdvisory(sessionId, row, rv.verdict, row.mrUrl, false);
    // FUSHI's clone learns the branch now, not at the next scheduled fetch.
    const fetched = await this.#o.clones?.fetch(repo.id, "coding").catch(() => undefined);
    const short = pushed.tip.slice(0, 7);
    await this.#o.dmLine(
      pushed.upToDate
        ? `\`${row.branch}\` is already on the code host at ${short}.`
        : `Pushed \`${row.branch}\` (${short}) to the code host.`,
      this.#root(sessionId),
    );
    return {
      ok: true,
      text: `${pushed.upToDate ? "Already pushed" : "Pushed"}: ${row.branch} at ${pushed.tip} is on the code host${fetched && !fetched.ok ? " (FUSHI's clone fetches it at its next fetch)" : ""}. If its PR isn't open yet, open it with draft_mr.${legacy ? ` ${legacy}` : ""}`,
    };
  }

  /**
   * A session from before scopes (its brief names none: the whole repo is its scope), told once, at its
   * first push since (clean writers step 3, migration): the owner in its thread, the session in the answer.
   */
  async #legacyNotice(row: WorktreeRow, sessionId: string): Promise<string | undefined> {
    const r = this.#o.db
      .prepare("SELECT scope_notice_at FROM worktrees WHERE worktree_id = ?")
      .get(row.worktreeId) as { scope_notice_at: string | null } | undefined;
    if (!r || r.scope_notice_at !== null) return undefined;
    this.#o.db
      .prepare("UPDATE worktrees SET scope_notice_at = ? WHERE worktree_id = ?")
      .run(this.#now().toISOString(), row.worktreeId);
    this.#audit("brief.scope_legacy", "noticed", {
      worktreeId: row.worktreeId,
      sessionId,
      briefId: row.briefId,
    });
    await this.#o.dmLine(LEGACY_SCOPE_LINE(row.briefId), this.#root(sessionId));
    return "Your brief is from before briefs named a scope, so your scope is the whole repo; sensitive files still go only with the owner's card.";
  }

  /**
   * Why `draft_mr` or `update_mr` is refused for the branch's scope (clean writers step 3: what its push may
   * carry, its MR may too), or undefined. Only clone-layout trees: a checkout-layout one fushid never pushes.
   */
  async #outOfScope(row: WorktreeRow, repo: ResolvedRepo): Promise<string | undefined> {
    if (row.layout !== "clone") return undefined;
    const tip = await this.#o.trees.treeTip(row.path, row.branch);
    if (tip === undefined) return undefined;
    const r = await this.#review(row, repo, tip);
    if (!r.ok) return r.text.replace("nothing was pushed", "no PR was opened or changed");
    const refused = this.#scopeRefusal(row, r.review, r.scope, false);
    return refused?.replace("Nothing was pushed", "No PR was opened or changed");
  }

  /** The session manager's close hook: any close of a coding session cleans its worktree up. */
  closed(sessionId: string, by: string): void {
    void this.#serial
      .run(async () => {
        const row = worktreeOfSession(this.#o.db, sessionId);
        if (!row || !(row.state === "active" || row.state === "paused")) return;
        const reason = closeReasonOf(this.#o.db, sessionId) ?? "abandoned";
        setCloseReason(this.#o.db, sessionId, reason);
        const s = getSession(this.#o.db, sessionId);
        if (s) closeEpisodeRow(this.#o.db, s.episodeId, by, this.#now());
        this.#audit("coding.closed", "closed", { sessionId, reason, via: by });
        await this.#cleanup(row, reason, by);
        await this.#next();
      })
      .catch((err: unknown) => this.#log(`coding: close of ${sessionId}: ${(err as Error).message}`));
  }

  /** The worktree's activity (a turn started or ended): the idle sweep counts from here. */
  touched(sessionId: string): void {
    const row = worktreeOfSession(this.#o.db, sessionId);
    if (row && (row.state === "active" || row.state === "paused"))
      updateWorktree(this.#o.db, row.worktreeId, {
        lastActivityAt: this.#now().toISOString(),
        idleCardAt: null,
      });
  }

  /** The commits made in the session's tree since `from` (its HEAD when a turn began): the turn's summary. */
  async commitsSince(sessionId: string, from: string): Promise<number | undefined> {
    const row = worktreeOfSession(this.#o.db, sessionId);
    if (!row || !(row.state === "active" || row.state === "paused")) return undefined;
    // A checkout-layout tree's git is pinned to its folder in the owner's .git, so it needs the repo.
    const repo = this.#o.repos.get(row.repoId);
    if (row.layout === "clone") return this.#o.trees.treeCommitsSince(row.path, from).catch(() => undefined);
    if (!repo) return undefined;
    return this.#o.trees.treeCommitsSince(row.path, from, legacy(repo).gitDir).catch(() => undefined);
  }

  /** A coding session's base commit (skills and packs: its repo skills and instructions are read at it). */
  baseCommit(sessionId: string): string | undefined {
    return worktreeOfSession(this.#o.db, sessionId)?.baseCommit ?? undefined;
  }

  /** The session card's extra lines: the base commit, the MR. */
  cardLines(sessionId: string): string[] {
    const row = worktreeOfSession(this.#o.db, sessionId);
    if (!row) return [];
    const lines = [`Base commit: ${row.baseCommit ?? row.base}`];
    lines.push(
      row.mrUrl
        ? `PR: ${row.mrUrl} (${row.mrState ?? "opened"}${(row.mrState ?? "opened") === "opened" && row.mrDraft !== undefined ? (row.mrDraft ? ", draft" : ", ready for review") : ""})`
        : "PR: none yet (open it with draft_mr)",
    );
    return lines;
  }

  /** Closes a session for `reason`, through the session manager (its close hook does the cleanup). */
  #closeSession(row: WorktreeRow, reason: string, by: string): void {
    if (!row.sessionId) return;
    const s = getSession(this.#o.db, row.sessionId);
    if (!s || s.status === "closed") return;
    setCloseReason(this.#o.db, row.sessionId, reason);
    const id = row.sessionId;
    this.#o.hub.transaction((emit) => this.#o.sessions.kill(id, by, emit));
  }

  /**
   * After a close: the worktree and its local branch go when the worktree is clean and everything on the
   * branch is in the MR (or the branch has no commits); otherwise a card. Never the remote branch or the MR.
   */
  async #cleanup(row: WorktreeRow, reason: string, by: string): Promise<void> {
    const db = this.#o.db;
    // A setup re-run in this tree stops: nothing it reports afterwards counts.
    this.#cancelSetup(row.worktreeId);
    const repo = this.#o.repos.get(row.repoId);
    if (!existsSync(row.path)) {
      if (row.layout === "clone") await this.#o.clones?.dropKeep(row.repoId, row.worktreeId);
      else if (repo) await this.#o.trees.prune(legacy(repo));
      updateWorktree(db, row.worktreeId, {
        state: "removed",
        reason: "missing",
        removedAt: this.#now().toISOString(),
      });
      this.#audit(
        "worktree.removed",
        "removed",
        { worktreeId: row.worktreeId, repoId: row.repoId, branch: row.branch },
        "missing",
      );
      return;
    }
    if (!repo) {
      updateWorktree(db, row.worktreeId, { state: "kept", reason: "the repo isn't registered any more" });
      this.#audit("worktree.kept", "kept", { worktreeId: row.worktreeId }, "repo gone");
      return;
    }
    const changes = await this.#o.trees.changes(
      row.path,
      row.layout === "clone" ? undefined : legacy(repo).gitDir,
    );
    const tip = await this.#tip(row, repo);
    const pushed =
      tip !== undefined &&
      (tip === row.baseCommit ||
        (row.mrSha !== undefined && (await this.#contained(row, repo, tip, row.mrSha))));
    if (changes === 0 && pushed) {
      await this.#remove(row, repo, reason, false);
      return;
    }
    const why: string[] = [];
    if (changes === undefined) why.push("its status couldn't be read");
    else if (changes > 0) why.push(`${changes} file${changes === 1 ? "" : "s"} changed and not committed`);
    if (!pushed) why.push(row.mrSha ? "commits the PR doesn't have" : "commits not in any PR");
    updateWorktree(db, row.worktreeId, { state: "kept", reason });
    this.#audit(
      "worktree.kept",
      "kept",
      { worktreeId: row.worktreeId, repoId: row.repoId, branch: row.branch },
      why.join("; "),
    );
    await this.#card("cleanup", row, `Remove the worktree of "${this.#label(row)}"?`, [
      ...why,
      `Worktree: ${row.path} (branch ${row.branch}); it was closed: ${reason} (by ${by}).`,
    ]);
  }

  /** The session's branch tip: from its tree's own `.git` (clone layout) or the owner's (checkout). */
  #tip(row: WorktreeRow, repo: ResolvedRepo): Promise<string | undefined> {
    return row.layout === "clone"
      ? this.#o.trees.treeTip(row.path, row.branch)
      : this.#o.trees.tip(legacy(repo), row.branch);
  }

  #contained(row: WorktreeRow, repo: ResolvedRepo, tip: string, sha: string): Promise<boolean> {
    return row.layout === "clone"
      ? this.#o.trees.treeContained(row.path, tip, sha)
      : this.#o.trees.contained(legacy(repo), tip, sha);
  }

  async #remove(row: WorktreeRow, repo: ResolvedRepo, reason: string, force: boolean): Promise<boolean> {
    let r: { ok: true } | { ok: false; reason: string };
    if (row.layout === "clone") {
      const clone = this.#o.clones?.path(repo.id);
      r = this.#o.trees.removeTree({ tree: row.path, root: repo.worktreeDir, ...(clone ? { clone } : {}) });
      if (r.ok) await this.#o.clones?.dropKeep(repo.id, row.worktreeId);
    } else r = await this.#o.trees.remove(legacy(repo), row.path, row.branch, force);
    if (!r.ok) {
      updateWorktree(this.#o.db, row.worktreeId, { state: "kept", reason });
      this.#audit("worktree.kept", "kept", { worktreeId: row.worktreeId }, r.reason);
      await this.#o.dmLine(`I couldn't remove the worktree ${row.path}: ${r.reason}. It's kept.`);
      return false;
    }
    updateWorktree(this.#o.db, row.worktreeId, {
      state: "removed",
      reason,
      removedAt: this.#now().toISOString(),
    });
    this.#audit(
      "worktree.removed",
      "removed",
      {
        worktreeId: row.worktreeId,
        repoId: row.repoId,
        branch: row.branch,
        baseCommit: row.baseCommit,
      },
      reason,
    );
    return true;
  }

  // ---- The MR watch, the disk guard, the idle sweep (fushid's minute tick) ----

  /** Every minute: the disk guard, and the MR watch for MRs due a check. */
  tick(): Promise<void> {
    return this.#serial.run(() => this.#tick());
  }

  async #tick(): Promise<void> {
    const now = this.#now().getTime();
    // A wake (the machine slept): one check of each MR at once.
    if (this.#lastTick !== undefined && now - this.#lastTick > 3 * 60_000) this.#checkAll = true;
    this.#lastTick = now;
    const stopped = isStopped(this.#o.db);
    if (stopped) {
      this.#wasStopped = true;
      return;
    }
    if (this.#wasStopped) {
      this.#wasStopped = false;
      this.#checkAll = true;
      await this.#next();
    }
    this.#diskTick();
    const every = this.#o.config().coding.mrCheckMinutes * 60_000;
    const all = this.#checkAll;
    this.#checkAll = false;
    for (const row of worktreesIn(this.#o.db, ["active", "paused"])) {
      if (row.mrState !== "opened" || !row.mrUrl) continue;
      if (!all && row.mrCheckedAt && now - Date.parse(row.mrCheckedAt) < every) continue;
      await this.#checkMr(row);
    }
  }

  async #checkMr(row: WorktreeRow): Promise<void> {
    const repo = this.#o.repos.get(row.repoId);
    if (!repo || !row.mrUrl || !row.sessionId) return;
    const r = await this.#o.host.status(
      { repo: repo.id, remotePath: remotePathOf(repo.remote), url: row.mrUrl },
      { sessionId: row.sessionId, signal: new AbortController().signal },
    );
    const at = this.#now().toISOString();
    if (!r.ok) {
      updateWorktree(this.#o.db, row.worktreeId, { mrCheckedAt: at });
      if (r.kind !== "no_tool") this.#log(`coding: PR check of ${row.mrUrl}: ${r.reason}`);
      return;
    }
    const after = updateWorktree(this.#o.db, row.worktreeId, {
      mrCheckedAt: at,
      ...(r.value.sha ? { mrSha: r.value.sha } : {}),
      ...(r.value.draft !== undefined ? { mrDraft: r.value.draft } : {}),
      ...(r.value.state !== "opened" ? { mrState: r.value.state } : {}),
    });
    if (r.value.state === "opened") return;
    this.#audit("mr.state", r.value.state, {
      worktreeId: row.worktreeId,
      url: row.mrUrl,
      state: r.value.state,
    });
    await this.#mrEnded(after, r.value.state, "fushid");
  }

  /** A merged or closed MR (or the owner's `done`): the notes, then the session closes and cleans up. */
  async #mrEnded(row: WorktreeRow, state: "merged" | "closed" | "done", by: string): Promise<void> {
    const url = row.mrUrl ?? "";
    const what =
      state === "merged"
        ? "merged"
        : state === "closed"
          ? "closed without merging"
          : "done (the owner said so)";
    if (row.sessionId) this.#topicNote(row.sessionId, `Fix PR ${what}: ${url}`.trim(), url);
    if (row.draftedBy && row.draftedBy !== row.sessionId)
      this.#o.sessions.addNote(row.draftedBy, `The coding session's PR was ${what}: ${url}.`);
    const mr = row.mrId ? `PR ${row.mrId}` : "The PR";
    const line =
      state === "merged"
        ? `${mr} merged. I closed this coding session; the branch stays on the code host.`
        : state === "closed"
          ? `${mr} was closed without merging. I closed this coding session; the branch stays on the code host.`
          : "Marked done. I closed this coding session.";
    await this.#o.dmLine(line, row.sessionId ? this.#root(row.sessionId) : undefined);
    // The close hook (`closed`) cleans the worktree up next, in order.
    this.#closeSession(row, state, by);
  }

  #diskTick(): void {
    const dirs = this.#openDirs();
    if (dirs.length === 0 && !this.#o.disk.paused) return;
    const d = this.#o.disk.check(dirs);
    if (d.changed) this.#diskChanged(d);
  }

  #diskChanged(d: { paused: boolean; freeBytes: number | undefined; where: string | undefined }): void {
    const rows = worktreesIn(this.#o.db, d.paused ? ["active"] : ["paused"]);
    for (const r of rows) updateWorktree(this.#o.db, r.worktreeId, { state: d.paused ? "paused" : "active" });
    const names = rows.map((r) => `"${this.#label(r)}"`).join(", ");
    const limits = this.#o.config().coding;
    if (d.paused) {
      this.#o.sessions.setCodingHold(true, `low disk (${gib(d.freeBytes)} free)`);
      this.#audit("coding.paused", "paused", { freeBytes: d.freeBytes, sessions: rows.length });
      void this.#o.dmLine(
        `Low disk: ${gib(d.freeBytes)} free${d.where ? ` at ${d.where}` : ""}. I paused ${rows.length === 0 ? "new coding work" : `${rows.length} coding session${rows.length === 1 ? "" : "s"} (${names})`}. They resume at ${limits.diskResumeGiB} GiB free.${this.#o.clones ? " Fetching and cloning are paused too; code reads use the clones as they are." : ""}`,
      );
    } else {
      this.#o.sessions.setCodingHold(false, "disk ok");
      this.#audit("coding.resumed", "resumed", { freeBytes: d.freeBytes, sessions: rows.length });
      void this.#o.dmLine(
        `Disk OK (${gib(d.freeBytes)} free)${rows.length > 0 ? `: ${names} resumed` : ""}.`,
      );
      void this.#serial.run(() => this.#next());
    }
  }

  #openDirs(): string[] {
    const out: string[] = [];
    for (const r of worktreesIn(this.#o.db, ["creating", "active", "paused"])) {
      const repo = this.#o.repos.get(r.repoId);
      if (repo) out.push(repo.worktreeDir);
    }
    return out;
  }

  /** Hourly: idle cards and closes (Q2), and sessions whose worktree folder is gone. */
  sweep(): Promise<void> {
    return this.#serial.run(() => this.#sweep());
  }

  async #sweep(): Promise<void> {
    if (isStopped(this.#o.db)) return;
    const now = this.#now().getTime();
    const cfg = this.#o.config().coding;
    for (const row of worktreesIn(this.#o.db, ["active", "paused"])) {
      if (!row.sessionId) continue;
      if (!existsSync(row.path)) {
        await this.#o.dmLine(
          `The worktree of "${this.#label(row)}" is gone, so I closed it.`,
          this.#root(row.sessionId),
        );
        this.#closeSession(row, "missing", "fushid");
        continue;
      }
      const s = getSession(this.#o.db, row.sessionId);
      const last = Math.max(Date.parse(row.lastActivityAt), s ? Date.parse(s.lastActivityAt) : 0);
      if (row.keepUntil && Date.parse(row.keepUntil) > now) continue;
      if (row.idleCardAt) {
        if (now - Date.parse(row.idleCardAt) >= cfg.idleCloseDays * DAY_MS) {
          const days = Math.round((now - last) / DAY_MS);
          await this.#o.dmLine(
            `"${this.#label(row)}" closed after ${days} quiet days.`,
            this.#root(row.sessionId),
          );
          this.#closeSession(row, "idle", "fushid");
        }
        continue;
      }
      if (now - last >= cfg.idleCardDays * DAY_MS) {
        updateWorktree(this.#o.db, row.worktreeId, { idleCardAt: new Date(now).toISOString() });
        await this.#card("idle", row, `"${this.#label(row)}" has been quiet for ${cfg.idleCardDays} days`, [
          `No turn, no message and no PR change since ${new Date(last).toISOString().slice(0, 16).replace("T", " ")}.`,
          `Unanswered, it closes in ${cfg.idleCloseDays} days (its worktree removed if clean).`,
        ]);
      }
    }
  }

  // ---- Start of fushid ----

  /**
   * Reconciles at start: a `creating` row whose path `git worktree list` shows goes on to its session, one it
   * doesn't show is `failed` (and `git worktree prune` runs); an open row whose folder is gone closes; queued
   * briefs start while there's room. Nothing it didn't record is touched.
   */
  reconcile(): Promise<void> {
    return this.#serial.run(async () => {
      for (const row of worktreesIn(this.#o.db, ["creating"])) {
        const repo = this.#o.repos.get(row.repoId);
        const brief = this.#brief(row.briefId);
        const listed = !repo
          ? false
          : row.layout === "clone"
            ? this.#o.trees.treeOn(row.path, row.branch)
            : (await this.#o.trees.list(legacy(repo))).some((e) => samePath(e.path, row.path));
        // Setup waiting on the owner's card: the card still stands. Setup cut by the restart: its card now.
        if (repo && brief && listed && row.baseCommit && !row.sessionId && row.setupStatus === "waiting")
          continue;
        if (repo && brief && listed && row.baseCommit && !row.sessionId && row.setupStatus === "running") {
          await this.#setupStopped(row.worktreeId, {
            step: setupNoteOf(row).next,
            run: { ...REFUSED_RUN, refused: "fushid stopped while it ran" },
          });
          continue;
        }
        if (repo && brief && listed && row.baseCommit && !row.sessionId) {
          try {
            await this.#begin(row, brief, setupNoteOf(row).from);
          } catch {}
          continue;
        }
        updateWorktree(this.#o.db, row.worktreeId, {
          state: "failed",
          reason: "fushid stopped while creating it",
        });
        if (row.layout === "clone") {
          if (repo) this.#o.trees.dropTree(row.path, repo.worktreeDir);
          await this.#o.clones?.dropKeep(row.repoId, row.worktreeId);
        } else if (repo) await this.#o.trees.prune(legacy(repo));
        this.#audit("coding.start_failed", "failed", { worktreeId: row.worktreeId }, "restart");
      }
      for (const row of worktreesIn(this.#o.db, ["active", "paused"])) {
        if (row.setupStatus === "running") {
          // A re-run the restart cut: the session is told; it may ask again.
          updateWorktree(this.#o.db, row.worktreeId, { setupStatus: "ok" });
          if (row.sessionId)
            this.#o.sessions.addNote(
              row.sessionId,
              "fushid restarted while the repo's setup ran again: ask again if you still need it.",
            );
        }
        const s = row.sessionId ? getSession(this.#o.db, row.sessionId) : undefined;
        if (!s || s.status === "closed") {
          await this.#cleanup(row, closeReasonOf(this.#o.db, row.sessionId ?? "") ?? "abandoned", "fushid");
          continue;
        }
        if (!existsSync(row.path)) {
          await this.#o.dmLine(
            `The worktree of "${this.#label(row)}" is gone, so I closed it.`,
            this.#root(s.sessionId),
          );
          this.#closeSession(row, "missing", "fushid");
        }
      }
      this.#checkAll = true;
      this.#diskTick();
      await this.#next();
    });
  }

  // ---- The owner's `/fushi coding` (T18) ----

  /** Open, queued and kept rows, numbered as `/fushi coding` shows them. */
  #listed(): WorktreeRow[] {
    return worktreesIn(this.#o.db, [...OPEN, "kept"]);
  }

  #number(worktreeId: string): number {
    return this.#listed().findIndex((r) => r.worktreeId === worktreeId) + 1;
  }

  /**
   * The coding trees as the `workspace` tool shows them (workspace.md §2): repo, branch, path, state, clean
   * or dirty (`git status` in the tree; undefined when it can't be read), kept until when, setup status.
   */
  async treeFacts(): Promise<TreeFact[]> {
    const out: TreeFact[] = [];
    for (const r of this.#listed()) {
      const repo = this.#o.repos.get(r.repoId);
      const changes =
        r.state === "queued" || !existsSync(r.path)
          ? undefined
          : await this.#o.trees
              .changes(r.path, r.layout === "clone" || !repo ? undefined : legacy(repo).gitDir)
              .catch(() => undefined);
      out.push({
        worktreeId: r.worktreeId,
        repoId: r.repoId,
        branch: r.branch,
        path: r.path,
        state: r.state,
        ...(r.sessionId ? { sessionId: r.sessionId } : {}),
        ...(changes !== undefined ? { dirty: changes > 0 } : {}),
        ...(r.state === "kept" ? { kept: r.reason ?? "kept" } : {}),
        ...(r.keepUntil ? { keepUntil: r.keepUntil } : {}),
        ...(r.setupStatus ? { setup: r.setupStatus } : {}),
        label: this.#label(r),
      });
    }
    return out;
  }

  /** Closes one tree as `/fushi coding close <n>` does (a dirty tree gets its keep card). */
  closeTree(worktreeId: string, by: string): Promise<string> {
    return this.#serial.run(async () => {
      const r = this.#listed().find((x) => x.worktreeId === worktreeId);
      return r ? this.#ownerClose(r, by) : `No open coding tree ${worktreeId}.`;
    });
  }

  /** `/fushi coding [<n>] | close <n> | keep <n> [days] | mr <n> <url> | done <n>`. */
  command(args: readonly string[], by: string): Promise<string> {
    return this.#serial.run(() => this.#command(args, by));
  }

  async #command(args: readonly string[], by: string): Promise<string> {
    const rows = this.#listed();
    const [verb, a1, a2] = args;
    const pick = (s: string | undefined) => {
      const n = Number(s);
      return Number.isInteger(n) && n >= 1 && n <= rows.length ? rows[n - 1] : undefined;
    };
    if (verb === undefined) return this.#listText(rows);
    if (/^\d+$/.test(verb)) {
      const r = pick(verb);
      return r ? this.#detail(r) : `No coding session ${verb}. ${this.#listText(rows)}`;
    }
    const r = pick(a1);
    const usage = "`/fushi coding [<n>]` · `close <n>` · `keep <n> [days]` · `mr <n> <url>` · `done <n>`";
    if (!["close", "keep", "mr", "done"].includes(verb)) return `Usage: ${usage}`;
    if (!r) return `No coding session ${a1 ?? ""} (see \`/fushi coding\`).`.replace("  ", " ");
    switch (verb) {
      case "close":
        return this.#ownerClose(r, by);
      case "keep": {
        const days = a2 === undefined ? this.#o.config().coding.idleCardDays : Number(a2);
        if (!Number.isFinite(days) || days <= 0 || days > 90) return "keep: 1 to 90 days.";
        updateWorktree(this.#o.db, r.worktreeId, {
          keepUntil: new Date(this.#now().getTime() + days * DAY_MS).toISOString(),
          idleCardAt: null,
        });
        return `Keeping "${this.#label(r)}" for ${days} more days.`;
      }
      case "mr":
        return this.#recordMr(r, a2);
      case "done": {
        if (!(r.state === "active" || r.state === "paused")) return `"${this.#label(r)}" isn't running.`;
        this.#audit("coding.closed", "done", { worktreeId: r.worktreeId, via: "owner" }, undefined, by);
        await this.#mrEnded(r, "done", by);
        return `Done: "${this.#label(r)}" closed.`;
      }
    }
    return `Usage: ${usage}`;
  }

  async #ownerClose(r: WorktreeRow, by: string): Promise<string> {
    if (r.state === "queued") {
      updateWorktree(this.#o.db, r.worktreeId, {
        state: "removed",
        reason: "abandoned",
        removedAt: this.#now().toISOString(),
      });
      return `Discarded the waiting brief ${r.briefId}.`;
    }
    if (r.state === "kept") {
      const repo = this.#o.repos.get(r.repoId);
      if (!repo) return "Its repo isn't registered any more; remove the worktree by hand.";
      return (await this.#remove(r, repo, r.reason ?? "abandoned", true))
        ? `Removed the kept worktree ${r.path}.`
        : `The worktree ${r.path} couldn't be removed.`;
    }
    this.#closeSession(r, "abandoned", by);
    return `Closed "${this.#label(r)}".${r.mrState === "opened" && r.mrUrl ? ` Its draft PR ${r.mrUrl} is still open: close it on the code host if you don't need it.` : ""}`;
  }

  /** `/fushi coding mr <n> <url>`: only when no `change_open_draft` tool is installed. */
  async #recordMr(r: WorktreeRow, url: string | undefined): Promise<string> {
    if (this.#o.host.tool("change_open_draft"))
      return "The PR tool is installed: the session opens its PR with draft_mr.";
    if (!url || !URL_RE.test(url)) return "mr: give the PR's link, e.g. `/fushi coding mr 1 https://…`.";
    if (!(r.state === "active" || r.state === "paused") || !r.sessionId)
      return `"${this.#label(r)}" isn't running.`;
    const repo = this.#o.repos.get(r.repoId);
    const tip = repo ? await this.#tip(r, repo) : undefined;
    updateWorktree(this.#o.db, r.worktreeId, {
      mrUrl: url,
      mrState: "opened",
      mrSha: tip ?? null,
      mrCheckedAt: this.#now().toISOString(),
    });
    this.#audit("mr.opened", "opened", { worktreeId: r.worktreeId, url, via: "owner" });
    this.#topicNote(r.sessionId, `Fix PR opened: ${url}`, url);
    this.#o.sessions.addNote(r.sessionId, `The owner recorded your PR: ${url}.`);
    return `Recorded the PR of "${this.#label(r)}": ${url}.`;
  }

  #listText(rows: readonly WorktreeRow[]): string {
    if (rows.length === 0) return "No coding sessions.";
    const now = this.#now().getTime();
    return [
      "Coding sessions:",
      ...rows.map((r, i) => {
        const mr = r.mrUrl ? `PR ${r.mrId ?? r.mrUrl} ${r.mrState ?? "opened"}` : "no PR";
        const state =
          r.state === "queued"
            ? "waiting to start"
            : r.state === "creating" && r.setupStatus === "running"
              ? "running setup"
              : r.state === "creating" && r.setupStatus === "waiting"
                ? "setup waits for your card"
                : r.state === "kept"
                  ? "closed, worktree kept"
                  : r.state === "paused"
                    ? "paused (disk)"
                    : `idle ${ago(now - Date.parse(r.lastActivityAt))}`;
        return `${i + 1}. ${this.#label(r)} · ${r.repoId} · ${r.branch} · ${mr} · ${state}`;
      }),
      "`/fushi coding <n>` for one; `close <n>`, `keep <n> [days]`, `done <n>`.",
    ].join("\n");
  }

  #detail(r: WorktreeRow): string {
    const brief = this.#brief(r.briefId);
    return [
      `**${this.#label(r)}** (${r.state}${r.reason ? `: ${r.reason}` : ""})`,
      `brief ${r.briefId} (${r.approvalId}) · base ${r.baseCommit ?? r.base}`,
      `worktree ${r.path} · branch ${r.branch}`,
      r.mrUrl ? `PR ${r.mrUrl} (${r.mrState ?? "opened"})` : "no PR yet",
      ...(brief ? ["", renderBrief(brief)] : []),
    ].join("\n");
  }

  #label(r: WorktreeRow): string {
    const b = this.#brief(r.briefId);
    return b ? labelOf(b) : r.subject;
  }

  // ---- Cards ----

  async #card(
    kind: CardKind,
    row: WorktreeRow,
    title: string,
    reasons: string[],
    extra?: string,
  ): Promise<void> {
    const cardId = `${kind}:${row.worktreeId}${extra ? `:${extra}` : ""}`;
    const buttons = CARD_BUTTONS[kind];
    const thread = row.sessionId ? sessionThread(this.#o.db, row.sessionId) : undefined;
    const r = await sendOwnerCard({
      db: this.#o.db,
      owner: this.#o.owner,
      purpose: "coding",
      refId: cardId,
      choices: buttons.map((b) => b.choice),
      ttlMs: CARD_TTL_MS,
      now: () => this.#now(),
      render: (token) => this.#cardMessage(title, row, reasons, token, buttons),
      catchThrows: true,
      // In the coding session's thread (owner decision 2026-12-13), once it has one the platform takes.
      ...(thread && !thread.threadless ? { replyTo: thread.root, inThread: true } : {}),
    });
    if (!r.ok) {
      this.#log(`coding: ${kind} card not sent: ${r.reason ?? "no token"}`);
      return;
    }
    // In its thread: one fixed line in the chat itself, so a card waiting for a tap isn't missed.
    const now = row.sessionId ? sessionThread(this.#o.db, row.sessionId) : undefined;
    if (thread && !thread.threadless && now && !now.threadless)
      await this.#o.owner.send?.(cardInThreadLine(now.kind)).catch(() => undefined);
  }

  #cardMessage(
    title: string,
    row: WorktreeRow,
    reasons: string[],
    token: CardToken,
    buttons: CardButton[],
  ): Extract<OutboundMessage, { form: "approval" }> {
    return {
      form: "approval",
      title,
      summary: `repo ${row.repoId} · branch ${row.branch} · brief ${row.briefId}`,
      action: row.path,
      reasons,
      token,
      buttons,
    };
  }

  /** A coding card's tap (the intake checked the owner and redeemed the token). */
  click(i: { cardId: string; choice: string; by: string }): void {
    void this.#serial
      .run(() => this.#click(i))
      .catch((err: unknown) => this.#log(`coding: card ${i.cardId}: ${(err as Error).message}`));
  }

  async #click(i: { cardId: string; choice: string; by: string }): Promise<void> {
    const [kindText = "", worktreeId = "", extra] = i.cardId.split(":");
    const kind = kindText as CardKind;
    // The card must still wait for its answer: a second tap on it, or a stale one, changes nothing.
    const card = sentCard(this.#o.db, "coding", i.cardId);
    const tree = getWorktree(this.#o.db, worktreeId);
    const row = checkOwnerTap({
      row: tree && card ? { tree, card } : undefined,
      pending: (r) => r.card.waiting,
      choice: i.choice,
      choices: card?.choices ?? [],
      audit: { log: this.#o.audit, kind: "coding.card", by: i.by, refs: () => ({ worktreeId, kind }) },
    })?.tree;
    if (!row) return;
    this.#audit("coding.card", i.choice, { worktreeId: row.worktreeId, kind }, undefined, i.by);
    let resolved = "Nothing changed.";
    if (kind === "setup" || kind === "scripts" || kind === "rerun") {
      resolved = await this.#setupClick(kind, row, i.choice, extra);
    } else if (kind === "cleanup" && row.state === "kept") {
      if (i.choice === "remove") {
        const repo = this.#o.repos.get(row.repoId);
        resolved =
          repo && (await this.#remove(row, repo, row.reason ?? "abandoned", true))
            ? "✓ Removed the worktree and its local branch."
            : "✗ It couldn't be removed.";
      } else resolved = "Kept. `/fushi coding close <n>` removes it later.";
    } else if (kind === "idle" && (row.state === "active" || row.state === "paused")) {
      if (i.choice === "close") {
        this.#closeSession(row, "idle", i.by);
        resolved = "✓ Closed.";
      } else {
        updateWorktree(this.#o.db, row.worktreeId, {
          keepUntil: new Date(this.#now().getTime() + 7 * DAY_MS).toISOString(),
          idleCardAt: null,
        });
        resolved = "Kept for 7 more days.";
      }
    } else if (kind === "failed" && row.state === "failed") {
      if (i.choice === "retry") {
        const brief = this.#brief(row.briefId);
        resolved = "✗ The brief is gone.";
        if (brief) {
          try {
            resolved = `✓ ${await this.#start({ briefId: row.briefId, brief, approvalId: row.approvalId, sessionId: row.draftedBy ?? "" })}`;
          } catch (err) {
            resolved = `✗ ${(err as Error).message}`;
          }
        }
      } else resolved = "Discarded.";
    }
    await this.#resolveCard(i.cardId, row, resolved);
  }

  async #resolveCard(cardId: string, row: WorktreeRow, resolved: string): Promise<void> {
    const t = this.#o.db
      .prepare(
        `SELECT chat_id, message_id FROM card_tokens WHERE purpose = 'coding' AND ref_id = ? AND message_id IS NOT NULL
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(cardId) as { chat_id: string; message_id: string } | undefined;
    if (!t) return;
    const dead = issueCardToken(this.#o.db, {
      purpose: "coding",
      refId: cardId,
      chatId: t.chat_id,
      choices: [],
      ttlMs: 0,
      now: this.#now(),
    });
    const r = await this.#o.out.edit(
      t.chat_id,
      t.message_id,
      {
        ...this.#cardMessage("Coding", row, [], dead, []),
        resolved,
        outcome: resolved.startsWith("✓") ? "approved" : resolved.startsWith("✗") ? "denied" : "cancelled",
      },
      { dmWith: this.#o.ownerId() },
    );
    if (r.ok) bindCardToken(this.#o.db, dead, t.message_id);
  }

  // ---- Helpers ----

  /**
   * The coding episode's header, the root of its thread (owner decision 2026-12-13): fushid's lines and cards
   * go in that thread, so replies there route to the session.
   */
  #root(sessionId: string): string | undefined {
    const s = getSession(this.#o.db, sessionId);
    return s ? getEpisode(this.#o.db, s.episodeId)?.rootMessageId : undefined;
  }

  /** fushid's group-safe note in the session's topic (topics journey l): the MR's link and state only. */
  #topicNote(sessionId: string, text: string, link: string): void {
    const s = getSession(this.#o.db, sessionId);
    const t = s?.topicId ? finalTopic(this.#o.db, s.topicId) : undefined;
    if (!t) return;
    appendEntry(this.#o.db, {
      topicId: t.topicId,
      kind: "note",
      class: "group_safe",
      text,
      ...(link ? { links: [link] } : {}),
      author: "fushid",
      sessionId,
      at: this.#now(),
    });
    this.#audit("topic.entry", "added", { topicId: t.topicId, sessionId, class: "group_safe" });
  }

  #log(m: string): void {
    this.#o.log?.(m);
  }
}

/** A legacy row's repo as T12's commands name it: the owner's `.git` (Q5), never FUSHI's clone. */
function legacy(repo: ResolvedRepo): ResolvedRepo {
  return { ...repo, gitDir: repo.ownerGitDir ?? repo.gitDir };
}

/** A brief's label: the scope's first words, at most 50 characters. */
export function labelOf(b: Pick<Brief, "scope">): string {
  const words = b.scope.replace(/\s+/g, " ").trim().split(" ");
  let out = "";
  for (const w of words) {
    if (`${out} ${w}`.trim().length > 50) break;
    out = `${out} ${w}`.trim();
  }
  return out || b.scope.slice(0, 50);
}

/** A coding session's first turn: fushid's own lines, then exactly the rendered brief (the owner approved it). */
export function briefTurn(
  row: Pick<WorktreeRow, "briefId" | "approvalId" | "repoId" | "path" | "branch" | "baseCommit">,
  brief: Brief,
): string {
  return [
    `[coding brief] Brief ${row.briefId}, approved by the owner (${row.approvalId}). Repo ${row.repoId}; your worktree ${row.path} on branch ${row.branch}, from ${row.baseCommit ?? brief.base}.`,
    "",
    renderBrief(brief),
  ].join("\n");
}

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/** fushid's note of a row's setup run (`worktrees.setup_note`). */
interface SetupNote {
  /** The header's base words (`#begin`'s `from`). */
  from: string;
  /** The next step to run. */
  next: number;
  done: Array<{ name: string; ms: number; scripts?: boolean }>;
  /** The step to run once with install scripts on (the owner's tap). */
  scriptsOnce?: number;
  /** A re-run in an open session (the owner's [Run setup] tap). */
  rerun?: boolean;
  /** The step a re-run stopped at. */
  failed?: number;
  /** What the owner's card waits on. */
  wait?: {
    kind: CardKind;
    step: number;
    scriptsStep?: number;
    stepOk?: boolean;
    reason: string;
    /** The stopped step's outcome, for the failure card a [Keep off] tap posts. */
    run: Omit<StepRun, "ms">;
  };
}

function setupNoteOf(row: Pick<WorktreeRow, "setupNote">): SetupNote {
  try {
    const n = JSON.parse(row.setupNote ?? "{}") as Partial<SetupNote>;
    return { from: n.from ?? "", next: n.next ?? 0, done: n.done ?? [], ...n } as SetupNote;
  } catch {
    return { from: "", next: 0, done: [] };
  }
}

const REFUSED_RUN: StepRun = {
  ok: false,
  exitCode: null,
  timedOut: false,
  aborted: false,
  tail: [],
  deniedHosts: [],
  ms: 0,
};

function lastIndexWhere<T>(list: readonly T[], f: (x: T) => boolean): number {
  for (let i = list.length - 1; i >= 0; i--) if (f(list[i] as T)) return i;
  return -1;
}

/** One output line as inline code on a card. */
const codeLine = (l: string): string => `\`${l.replace(/`/g, "'").slice(0, 200)}\``;

const secs = (ms: number): string =>
  ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`;

/** What `draft_mr` says when the session's PR is already open. */
const alreadyOpen = (url: string): string =>
  `The PR is already open: ${url}. Change its title, description or draft state with update_mr; new commits reach it with push_branch.`;

/** What `draft_mr` says for a ready PR when the installed PR tool opens drafts only. */
const draftsOnly = (): string =>
  "The PR wasn't opened: the installed PR tool opens drafts only. Call draft_mr again without `draft: false` to open a draft, and tell the owner.";

/** The fields an `update_mr` call changes, in words. */
function changed(a: { title?: string; description?: string; draft?: boolean }): string[] {
  return [
    ...(a.title !== undefined ? ["title"] : []),
    ...(a.description !== undefined ? ["description"] : []),
    ...(a.draft !== undefined ? [a.draft ? "back to draft" : "ready for review"] : []),
  ];
}

/** A brief's scope as fushid checks a push against it (clean writers step 3). */
interface BriefScope {
  /** Its globs and the ones the owner's taps added; `**` for a brief from before scopes. */
  globs: string[];
  /** A brief from before scopes. */
  legacy: boolean;
}

/** `push_branch`'s card (clean writers step 3; safeguards §2.3), none needed, or why fushid refuses the push. */
export type PushPlan =
  | { ok: false; text: string }
  | { ok: true; card: false }
  | {
      ok: true;
      card: true;
      branch: string;
      /** The commit the card shows: only it is pushed. */
      tip: string;
      title: string;
      summary: string;
      detail: string;
      /** The globs the owner's tap adds to the scope (none: no widening). */
      widen: string[];
      /** The session's reason for widening. */
      why?: string;
      /** The card is there because the repo is marked `readsHome` (its lead reason says so). */
      readsHome: boolean;
      /** The card is there because the session is marked (clean writers step 4): what marked it. */
      marked?: string;
      reasons: string[];
    };

/** The sensitive and widening parts of a push card, and a `readsHome` preview, at most (the card's detail). */
const SENSITIVE_BUDGET = 7_600;
/**
 * What marks a coding session that reads a publish tool's answer (clean writers step 4): only the code
 * host's or git's own words in it. fushid's words, the paths it names and the URL and commit it checked don't
 * (src/core/risk/outside.ts `FUSHI_RESULTS`: `self`).
 */
export const HOST_ANSWER = "the code host's answer to a PR call";
export const PUSH_ANSWER = "git's answer to a push";

/** An MR card's summary of the branch, at most: the title and description get the rest of the card. */
const MR_PREVIEW_MAX = 2_000;
/** A verdict with its ID: its key and what it says, hashed. */
function withId(v: Omit<Verdict, "id">): Verdict {
  const id = createHash("sha256")
    .update(JSON.stringify({ key: v.key, findings: v.findings, failed: v.failed ?? null }))
    .digest("hex")
    .slice(0, 32);
  return { ...v, id };
}

/** A PR card's review part, at most (clean writers step 5): past it the findings go whole to a file. */
const REVIEW_CARD_MAX = 2_800;
/** Verdicts kept (clean writers step 5), the newest. */
const VERDICTS_KEPT = 200;

/** The verdict a PR step or a push sends with (clean writers step 5), or why it doesn't go. */
type Reviewed =
  | { ok: true; tip: string; verdict: Verdict; decision: ReviewDecision; marked: boolean }
  | { ok: false; text: string };

/** A push card's review part (clean writers step 5): the findings to show, and whether they block. */
export interface PushReviewPart {
  part: string;
  blocking: boolean;
}

/** What is reviewed (clean writers step 5): a PR step, or a push while the PR is open. */
type ReviewTool = "draft_mr" | "update_mr" | "push_branch";

/** A verdict of FUSHI's reviewer (clean writers step 5): for one key (tip, base, brief, scope). */
interface Verdict {
  key: string;
  /** The key and what the verdict says, hashed: a card pins it, so its approval holds for that verdict only. */
  id: string;
  tip: string;
  /** The findings; a failed review is one `failed` finding, and `failed` says why. */
  findings: Finding[];
  failed?: string;
  /** The diff it reviewed (the card's diff lines come from it). */
  diff?: ReviewDiff;
  /** The owner's DM has its advisory findings already. */
  told?: boolean;
}

/** What a review needs, read in the desk's queue (clean writers step 5). */
interface ReviewPrep {
  ok: true;
  sessionId: string;
  row: WorktreeRow;
  repo: ResolvedRepo;
  tip: string;
  key: string;
  /** The brief as the reviewer measures against it: its `paths` the scope now. */
  brief: Brief;
  marked?: string;
  /** Why fushid can't compute the diff (a tree in the owner's checkout): the review fails without a run. */
  cannot?: string;
  changes?: PathChange[];
  blobs?: (ids: readonly string[]) => Promise<Map<string, Buffer> | undefined>;
}

/**
 * The independent review of a PR step (clean writers step 5): fushid's decision on the reviewer's findings, and
 * what the owner's card and the session read of them; or why there is nothing to review.
 */
export type MrReview =
  | { ok: false; text: string }
  | {
      ok: true;
      /** The commit reviewed: the branch's tip, as the code host has it (a push's: the commit it sends). */
      tip: string;
      /** The verdict's ID: a card pins it (`PublishShown.verdict`). */
      verdict: string;
      decision: ReviewDecision;
      findings: Finding[];
      /** The review failed: why (one `failed` finding). */
      failed?: string;
      /** What marked the session (it blocks any finding). */
      marked?: string;
      briefId: string;
      /** The card's review part, for a decision that isn't clean. */
      card?: string;
      /** What the session reads on Send back; undefined when blocking has no send-back left (or isn't blocking). */
      sendBack?: string;
      sendBacksLeft: number;
      /** The description fushid sends for the session's: the review notes and the provenance line added. */
      describe: (description: string) => string;
    };

/** A push card's reason when it changes a sensitive file. */
export const SENSITIVE_REASON =
  "Sensitive files (dependency manifests and lock files, CI and build config, auth and secrets code, agent instruction files, FUSHI's files, symlinks and submodules, and the repo's own `sensitive` list) go only on your tap, with their full diff, from every coding session, in scope or not.";
/** A push card's reason when it asks to widen the scope. */
export const WIDEN_REASON =
  "Push widens the brief's scope with these globs for this session, recorded with the brief; No leaves the scope as it is and pushes nothing.";

/** The one-time line for a session whose brief is from before scopes. */
export const LEGACY_SCOPE_LINE = (briefId: string): string =>
  `Brief ${briefId} was approved before briefs named a scope, so this session's scope is the whole repo. Sensitive files still get your card with their full diff; new briefs, written by FUSHI's brief writer, name their scope.`;

/** A `push_branch` call's `widen` and `why`, checked; none: an empty list. */
function widenOf(
  widen: unknown,
  why: unknown,
): { ok: true; widen: string[]; why: string } | { ok: false; text: string } {
  if (widen === undefined) return { ok: true, widen: [], why: "" };
  if (
    !Array.isArray(widen) ||
    widen.length === 0 ||
    widen.length > SCOPE_LIMITS.globs ||
    widen.some((g) => typeof g !== "string")
  )
    return { ok: false, text: `\`widen\` is 1 to ${SCOPE_LIMITS.globs} path globs.` };
  for (const g of widen as string[]) {
    const p = globProblem(g);
    if (p) return { ok: false, text: `\`widen\` ${JSON.stringify(g.slice(0, 80))}: ${p}.` };
  }
  const reason = typeof why === "string" ? why.trim() : "";
  if (reason === "" || reason.length > 500)
    return { ok: false, text: "`why` says, in up to 500 characters, why the change needs those paths." };
  return { ok: true, widen: [...new Set(widen as string[])], why: reason };
}
