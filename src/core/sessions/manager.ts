// The session manager (T7, walkthrough §4): one runtime session (T20's port, src/core/runtime; on Claude, an
// Agent SDK `query()`) per live session process, streaming input, one composed user message per turn. It
// starts, resumes, stops and kills sessions; queues what arrives for a busy or stopped session in fushid's
// durable inbound queue (never the runtime's); keeps the caps on running turns and warm processes; maps the
// runtime's normalised events to `session.message` / `session.delta` and to chat beats; persists the
// runtime's session ID so a session resumes after a restart with its card. When a turn ends (finished,
// failed, interrupted) the `ack` reactions on its messages come off; a session stop or kill takes off its
// episode's, the kill switch every one. A turn waiting on an approval hasn't ended, nor one whose background
// work (subagents, Bash) still runs; a reply after a turn ended goes out as `reply.late`. A message for a
// running turn may join it at its next tool call (follow-ups, docs/m0/walkthroughs/followups.md): the Gate
// in `deliver` decides, a main-thread tool hook releases it into the input, and every message a turn takes
// keeps its inbound row until the turn ends (Q2).
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import {
  ENTRY_MAX_CHARS,
  error,
  type Result,
  type SessionDetail,
  type SessionSummary,
  type TranscriptEntry,
} from "../../../protocol/v1.ts";
import { formatDuration } from "../adapter/stream.ts";
import { clearMarkNotice, MARK_NOTICE_KIND, markNoticeTold } from "../audit/once.ts";
import { compareLoaded, type SkillSet } from "../packs/skillsets.ts";
import { killProcessGroup } from "../process/spawn.ts";
import {
  bootTimeMs,
  CRASH_WINDOW_MS,
  endStragglers,
  killListed,
  killTree,
  newRunTag,
  notThatCli,
  processInfo,
  type RecordedGroup,
  RunProcesses,
  runScope,
  signal,
  sparingApproved,
  sweep,
  under,
} from "../process/tree.ts";
import { DeltaCoalescer } from "../protocol/delta.ts";
import type { Emit } from "../protocol/hub.ts";
import { capText, type Keyed } from "../protocol/page.ts";
import { HandlerError } from "../protocol/server.ts";
import {
  type AckScope,
  appendTranscript,
  chatFloor,
  cleanBriefTitle,
  dropForSession,
  dropWaitingOutbox,
  enqueueInbound,
  episodeInherited,
  episodePrivateRead,
  finishTaken,
  getEpisode,
  getSession,
  holdTakenAtShutdown,
  insertEpisode,
  insertSession,
  isStopped,
  listSessions,
  liveSessionRows,
  mainConversation,
  nextTranscriptSeq,
  nextTurnId,
  openEpisodes,
  openSessionOfEpisode,
  pendingGrantRequests,
  type QueuedInbound,
  queuedForSession,
  recentTranscript,
  releaseTakenAtStart,
  repoMemoryMark,
  requeueBusyAsStopped,
  requeueForSession,
  type SessionListFilter,
  type SessionProfile,
  type SessionRow,
  sessionHasLinks,
  sessionMarkNow,
  sessionsWithGroups,
  sessionsWithQueued,
  sessionVersion,
  setSessionVersion,
  takeFollowup,
  trustedInEpisode,
  updateSession,
} from "../registry/index.ts";
import { builtinIdentifiers, compileIdentifiers } from "../replychecks/checks.ts";
import { fixedText } from "../replychecks/fixed.ts";
import { KnownLinks, ownerTypedLinks } from "../replychecks/known.ts";
import { type ReplyOutcome, ReplyPath, type ReplyRequest, type TurnOut } from "../replychecks/path.ts";
import { SessionReads } from "../replychecks/reads.ts";
import { CLEAN, type MarkKinds, NO_KINDS, type OwnerUpload, trustable } from "../risk/outside.ts";
import { runtimeRefusal } from "../runtime/gate.ts";
import type {
  AgentRuntime,
  InterruptReceipt,
  RuntimeEvent,
  RuntimeHooks,
  RuntimeSession,
  TurnContent,
  TurnInput,
} from "../runtime/port.ts";
import { readHead } from "../workspace/head.ts";
import { describeToolCall, isBookkeeping } from "./activity.ts";
import { cardFromRegistry } from "./card.ts";
import { sessionFacts } from "./detail.ts";
import { postsOnCardFor } from "./group-post.ts";
import { Guard } from "./guard.ts";
import type { LeftoverGroup } from "./leftovers.ts";
import { auditFollowup, auditTurn, turnCost } from "./manager-audit.ts";
import { see, unseen } from "./manager-chat.ts";
import {
  bashLimit,
  codingPlace,
  markNow,
  processEnv,
  sandboxHosts,
  sessionDirs,
  sessionTmpdir,
  shellTmp,
  trustedOf,
  writeGrantsOf,
} from "./manager-env.ts";
import { endFollowups, followUp, seenFollowup } from "./manager-followups.ts";
import {
  arrivedAt,
  backgroundCount,
  closedError,
  groupEligible,
  sessionPlace,
  summaryOf,
  toEntry,
  turnImages,
  turnOf,
  turnStickers,
} from "./manager-helpers.ts";
import { queuedRow, readTurnImages, restartNote, takeIn, takeRows } from "./manager-intake.ts";
import {
  fushiToolsFor,
  guardFor,
  type LiveBuild,
  type ManagerCalls,
  newLive,
  repoChecksFor,
} from "./manager-live.ts";
import { type Clock, cardWait, onStreamEvent, progressFor, turnLine } from "./manager-stream.ts";
import { builtinsFor } from "./manager-tools.ts";
import type { RunningTurn } from "./manager-types.ts";
import {
  BUSY_ACK_COOLDOWN_MS,
  BUSY_ACK_MIN_ELAPSED_MS,
  type DeliverResult,
  FOLLOWUP_PULL_WAIT_MS,
  FOLLOWUP_TIME_LEFT_MS,
  GROUP_BUSY_ACK_COOLDOWN_MS,
  GROUP_BUSY_ACK_MAX_PER_TURN,
  GROUP_BUSY_ACK_PER_PERIOD,
  HELD_QUIET_MS,
  INTERRUPT_GRACE_MS,
  type InterruptKind,
  type JobRunSpec,
  type Live,
  type LiveTask,
  OTHER_THREADS_MAX,
  OTHER_THREADS_WINDOW_MS,
  RESTARTED_NOTE,
  type ScheduleContext,
  type SessionManagerOptions,
  type SessionsForRouter,
  type StartSpec,
  TURN_BATCH,
  type Turn,
  type TurnEnded,
  type TurnOutcome,
  UNSENT_NUDGE,
  upgradeNote,
} from "./manager-types.ts";
import { heldSnapshot, type PersonaMemory, seedHeld, snapshotDir } from "./memory.ts";
import {
  announcesMark,
  hasVariant,
  inGroup,
  offers,
  othersAsk,
  profileDef,
  variantKey,
} from "./profile-registry.ts";
import {
  bashTmpdir,
  type CodingPlace,
  mcpName,
  profileAgents,
  profileCwd,
  profileModel,
} from "./profiles.ts";
import {
  type ComposedTurn,
  clientComposed,
  dialFor,
  readVoiceSeed,
  renderTurn,
  shortTime,
  systemPrompt,
  turnContent,
} from "./prompt.ts";
import { InputQueue } from "./queue.ts";
import {
  codingRestartedInput,
  keptMarkLine,
  keptRestartedInput,
  markLine,
  restartedInput,
  restartRefusal,
  trustedInput,
  trustedNote,
} from "./ruleoftwo.ts";
import { activityLine, inputSummary, progressStep, resultText } from "./stream.ts";
import { linkBgBashTask, markCarried } from "./taint.ts";
import { buildFushiServer } from "./tools.ts";
import type { TrustApplied, TrustTap } from "./trust-this.ts";

export { otherWorktreeAdmins, sessionPlace, summaryOf } from "./manager-helpers.ts";
export type {
  ChatPort,
  CodingHooks,
  DeliverResult,
  JobRunSpec,
  RunningTurn,
  ScheduleContext,
  ScheduleToolResult,
  SchedulingTools,
  SessionManagerOptions,
  SessionSkills,
  SessionsForRouter,
  StartSpec,
  TurnDone,
  TurnEnded,
} from "./manager-types.ts";
// Every name manager.ts exported before its types moved out (router.ts, evals/replay.ts, the tests and
// sessions/index.ts's `export *` import them from here).
export {
  BACKGROUND_NOTICE,
  CARD_WAIT_MS,
  CHAT_HISTORY_TURN_MAX,
  FOLLOWUP_PULL_WAIT_MS,
  FOLLOWUP_TIME_LEFT_MS,
  HELD_QUIET_MS,
  INTERRUPT_GRACE_MS,
  OTHER_THREADS_MAX,
  OTHER_THREADS_WINDOW_MS,
  REPLY_LIMIT,
  RESTARTED_NOTE,
  TURN_BATCH,
  UNSENT_NUDGE,
  VIEW_IMAGE_TURN_MAX,
} from "./manager-types.ts";

/** Tools whose arguments never hint (§2.8): the lookup itself, and FUSHI's own sends. */
const HINTLESS_TOOLS: ReadonlySet<string> = new Set(
  ["service_lookup", "reply", "post_to_group", "session_note"].map((t) => `mcp__fushi__${t}`),
);

/** Notes at most that wait for the owner DM's main conversation's next turn (`noteMain`). */
export const MAIN_NOTES_MAX = 10;

/** How long the restart at the mark waits for the runtime to stop the session's tasks before the kill. */
const TASK_STOP_WAIT_MS = 3_000;

export class SessionManager implements SessionsForRouter {
  readonly #o: SessionManagerOptions;
  readonly #now: () => Date;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #clock: Clock;
  readonly #rt: AgentRuntime;
  readonly #home: string;
  /** This persona's part of every run tag (src/core/process/tree.ts `runScope`). */
  readonly #scope: string;
  readonly #live = new Map<string, Live>();
  /** Notes waiting for the owner DM's main conversation's next turn (`noteMain`). */
  readonly #mainNotes: string[] = [];
  /** Sweeps of what sessions' processes left whose SIGKILL pass is still due (`#track`). */
  readonly #sweeps = new Set<Promise<unknown>>();
  /** Runs whose whole sweep finished: nothing of theirs is left to sweep again. */
  readonly #swept = new WeakSet<RunProcesses>();
  /** What the last fushid's sessions left recorded, by session, until a start's sweep finishes. */
  readonly #leftovers = new Map<string, RecordedGroup[]>();
  /** What the start's sweep couldn't judge, by session: the owner's to decide (the leftover card). */
  readonly #carded = new Map<string, RecordedGroup[]>();
  /** A sweep couldn't list everything since the last one that could: the owner was told. */
  #sweepTrouble = false;
  /** The run tags this fushid gave its processes: the start's sweep of the last fushid's never takes them. */
  readonly #issued = new Set<string>();
  readonly #deltas: DeltaCoalescer;
  readonly #reads: SessionReads;
  /** The links each conversation knows (safeguards §2.5): what a marked session's DM reply may link to. */
  readonly #links: KnownLinks;
  readonly #replies: ReplyPath;
  /** Told when a turn or a process starts, ends or changes (the controls card's counts). */
  readonly #liveListeners = new Set<() => void>();
  /** Account-trouble kinds the owner was already told about; cleared by the next turn that succeeds. */
  readonly #failureNotices = new Set<string>();
  /** What a session's tools and guard call back into the manager for (manager-live.ts). */
  readonly #calls: ManagerCalls = {
    reply: (live, args) => this.#reply(live, args),
    scheduleCtx: (live, row) => this.#scheduleCtx(live, row),
    setTurn: (live, turn) => this.#setTurn(live, turn),
    card: (sessionId) => this.#card(sessionId),
    applyWriteScope: (live) => this.#applyWriteScope(live),
    inWindow: (live) => this.#inWindow(live),
    restartAtMark: (live) => this.#restartDue(live),
    afterCall: (live) => this.#narrowDue(live),
  };

  constructor(options: SessionManagerOptions) {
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
    this.#clock = { now: this.#now, setTimer: this.#setTimer, clearTimer: this.#clearTimer };
    this.#rt = options.runtime;
    this.#home = options.home ?? homedir();
    this.#scope = runScope(options.paths.home, options.paths.persona);
    this.#reads = new SessionReads({
      db: options.db,
      minChars: () => options.persona.replies.overlapMinChars,
    });
    this.#links = new KnownLinks({ db: options.db, now: this.#now });
    this.#replies = new ReplyPath({
      db: options.db,
      chat: () => options.chat,
      ...(options.platform ? { platform: options.platform } : {}),
      reads: this.#reads,
      config: () => options.persona.replies,
      secrets: () => options.secrets().values(),
      identifiers: () => [
        ...builtinIdentifiers(options.adapters),
        ...compileIdentifiers(options.persona.replies.identifierPatterns),
        ...(options.policyIdentifiers?.() ?? []),
      ],
      ...(options.alertPersons ? { alertPersons: options.alertPersons } : {}),
      ...(options.userLevel ? { userLevel: options.userLevel } : {}),
      audit: options.audit,
      ...(options.groups ? { groups: options.groups } : {}),
      ...(options.groupList ? { groupList: options.groupList } : {}),
      ...(options.groupHistory ? { groupHistory: options.groupHistory } : {}),
      ...(options.stickerKnown ? { stickerKnown: options.stickerKnown } : {}),
      ...(options.stickersOff ? { stickersOff: options.stickersOff } : {}),
      ...(options.stickers
        ? {
            stickerRefusal: (ref: string, chatId: string) =>
              (options.stickers as NonNullable<typeof options.stickers>).sendRefusal(ref, chatId),
          }
        : {}),
      ...(options.log ? { log: options.log } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    this.#deltas = new DeltaCoalescer({
      emit: (d) => options.hub.live("session.delta", d),
      wants: (id) => options.hub.wants(`session:${id}`),
      setTimer: this.#setTimer,
      clearTimer: this.#clearTimer,
    });
  }

  // ---- Router side ----

  deliver(episodeId: string, turn: ComposedTurn): DeliverResult {
    const db = this.#o.db;
    if (isStopped(db)) {
      enqueueInbound(db, queuedRow(this.#o, turn, "arrived_while_stopped", episodeId, undefined));
      return "queued";
    }
    const row = openSessionOfEpisode(db, episodeId);
    if (!row) {
      this.start({
        episodeId,
        chatId: turn.chatId,
        profile: turn.chatKind === "dm" ? "owner" : "group",
        first: [turn],
      });
      const started = openSessionOfEpisode(db, episodeId);
      return started && queuedForSession(db, started.sessionId, ["busy"]).length > 0 ? "queued" : "started";
    }
    if (row.status === "stopped") {
      enqueueInbound(db, queuedRow(this.#o, turn, "session_stopped", episodeId, row.sessionId));
      return "queued";
    }
    const live = this.#live.get(row.sessionId);
    if (live?.turn) {
      // Kept as a busy row first (Q2); the Gate may let it join the running turn at its next tool call.
      const queueId = enqueueInbound(db, queuedRow(this.#o, turn, "busy", episodeId, row.sessionId));
      const joined = followUp(this.#o, live, row, live.turn, turn, queueId);
      const heldCard = this.#heldForCard(live.turn, row.profile, turn);
      if (!heldCard) this.#busyAck(live, row, live.turn, turn, joined);
      return joined ? "followup" : "queued";
    }
    // A scheduled follow-up resumes its session: the upgrade's start hold never holds it (§2.6).
    const firedFollowUp = turn.scheduled?.kind === "followup";
    if (
      queuedForSession(db, row.sessionId, ["busy"]).length > 0 ||
      !this.#canRun(row.profile, live, { startHold: !firedFollowUp })
    ) {
      enqueueInbound(db, queuedRow(this.#o, turn, "busy", episodeId, row.sessionId));
      if (
        profileDef(row.profile).codingTurns &&
        this.#startHold !== undefined &&
        !firedFollowUp &&
        !this.#heldTold.has(row.sessionId)
      ) {
        this.#heldTold.add(row.sessionId);
        this.#o.startHeld?.(row.sessionId, this.#startHold);
      }
      // Messages left queued while no turn runs (after a restart): deliver them now, in order.
      if (!live?.turn) this.#drain(row.sessionId, ["busy"]);
      return "queued";
    }
    const warm = live?.agent !== undefined;
    this.#beginTurn(row, [turn]);
    return warm ? "pushed" : row.sdkSessionId ? "resumed" : "started";
  }

  /**
   * The owner's message waits behind a card (owner decision 2026-12-13): fushid says so once per held burst,
   * so it doesn't sit silently until the tap (up to the card's expiry). Never in a group, never for a
   * scheduled turn. Returns true while the turn is waiting on an approval card in the owner's DM.
   */
  #heldForCard(t: Turn, profile: SessionProfile, m: ComposedTurn): boolean {
    if (t.approvals.size === 0 || inGroup(profileDef(profile))) return false;
    if (!m.senderIsOwner || m.alert === true || m.scheduled !== undefined) return false;
    if (!t.heldTold) {
      t.heldTold = true;
      void t.out.line(fixedText("heldForCard"));
    }
    return true;
  }

  /**
   * Immediate deterministic acknowledgement when a message arrives in a running thread while its session is
   * busy (long tool call, background task, or working). Owner DM threads say what the session is waiting on
   * (with duration) and point out that the main DM can answer meanwhile; group threads follow group rules
   * (`groupEligible`, no internal tool/command details, never mention the owner's main DM).
   */
  #busyAck(live: Live, row: SessionRow, t: Turn, m: ComposedTurn, joined: boolean): void {
    if (m.alert === true || m.scheduled !== undefined || m.sender === "fushid") return;
    if (t.interrupted !== undefined || !t.out.canSend()) return;
    const group = inGroup(profileDef(row.profile));
    const ep = getEpisode(this.#o.db, row.episodeId);
    if (group) {
      if (ep?.threadId === undefined && t.out.info.thread === undefined) return;
      if (!groupEligible(t, m)) return;
    } else {
      if (!m.senderIsOwner) return;
      const isThread =
        t.out.info.thread !== undefined ||
        ep?.threadId !== undefined ||
        ep?.conversation === "thread" ||
        ep?.origin === "coding" ||
        ep?.origin === "job" ||
        row.profile === "coding" ||
        row.jobId !== undefined;
      if (!isThread) return;
    }

    const nowMs = this.#now().getTime();
    const status = describeBusyStatus(live, t, nowMs, group);
    // Avoid chatter on quick foreground turns/tool calls: fire immediately when a background task is
    // running, or once the active foreground tool/turn has run for at least BUSY_ACK_MIN_ELAPSED_MS.
    if (!status.background && status.elapsedMs < BUSY_ACK_MIN_ELAPSED_MS) return;

    const prevDmAck = t.lastBusyAck;
    const prevGroupAt = t.lastGroupBusyAckAt;
    let periodState: { period: number; sent: number; limitedAudited: boolean } | undefined;
    if (group) {
      if (t.groupBusyAckedSenders?.has(m.sender)) return;
      if (prevGroupAt !== undefined && nowMs - prevGroupAt < GROUP_BUSY_ACK_COOLDOWN_MS) return;
      const period = t.out.messages;
      if (t.groupBusyAckPeriod?.period !== period) {
        t.groupBusyAckPeriod = { period, sent: 0, limitedAudited: false };
      }
      periodState = t.groupBusyAckPeriod;
      if (
        periodState.sent >= GROUP_BUSY_ACK_PER_PERIOD ||
        (t.groupBusyAckTotal ?? 0) >= GROUP_BUSY_ACK_MAX_PER_TURN
      ) {
        if (!periodState.limitedAudited) {
          periodState.limitedAudited = true;
          this.#o.audit.write({
            actor: row.sessionId,
            kind: "session.busy_ack",
            decision: "limited",
            refs: {
              chatId: row.chatId,
              episodeId: row.episodeId,
              phase: status.phase,
              joined,
              group,
            },
          });
        }
        return;
      }
      if (!t.groupBusyAckedSenders) t.groupBusyAckedSenders = new Set();
      t.groupBusyAckedSenders.add(m.sender);
      t.lastGroupBusyAckAt = nowMs;
      periodState.sent++;
      t.groupBusyAckTotal = (t.groupBusyAckTotal ?? 0) + 1;
    } else {
      if (
        prevDmAck !== undefined &&
        prevDmAck.phase === status.phase &&
        nowMs - prevDmAck.at < BUSY_ACK_COOLDOWN_MS
      ) {
        return;
      }
      t.lastBusyAck = { at: nowMs, phase: status.phase };
    }

    const line = group
      ? `Still busy — ${status.what}. Your message is queued.`
      : `This session is busy — ${status.what}. Your message is queued for ${joined ? "its next step" : "when this finishes"}; send it in the main DM if you want an answer right away.`;

    const sendOpts = group
      ? {
          ...(m.messageId ? { replyTo: m.messageId, inThread: true as const } : {}),
          ...(m.sender ? { mention: m.sender } : {}),
          gap: true as const,
          ...(!m.senderIsOwner ? { asNonOwner: true as const } : {}),
        }
      : m.messageId
        ? { replyTo: m.messageId, inThread: true as const }
        : {};

    const finish = (decision: "sent" | "held" | "failed") => {
      if (decision !== "sent") {
        if (group) {
          if (t.lastGroupBusyAckAt === nowMs) {
            if (prevGroupAt === undefined) delete t.lastGroupBusyAckAt;
            else t.lastGroupBusyAckAt = prevGroupAt;
          }
          t.groupBusyAckedSenders?.delete(m.sender);
          if (periodState) periodState.sent = Math.max(0, periodState.sent - 1);
          t.groupBusyAckTotal = Math.max(0, (t.groupBusyAckTotal ?? 1) - 1);
        } else if (t.lastBusyAck?.at === nowMs) {
          if (prevDmAck === undefined) delete t.lastBusyAck;
          else t.lastBusyAck = prevDmAck;
        }
      }
      this.#o.audit.write({
        actor: row.sessionId,
        kind: "session.busy_ack",
        decision,
        refs: {
          chatId: row.chatId,
          episodeId: row.episodeId,
          phase: status.phase,
          joined,
          group,
        },
      });
    };

    void t.out.line(line, sendOpts).then(finish, () => finish("failed"));
  }

  start(spec: StartSpec): string {
    const db = this.#o.db;
    const def = profileDef(spec.profile);
    if (def.sandbox.cwd === "tree" && !spec.coding)
      throw new Error("a coding session needs its brief, repo and worktree");
    // T20: a runtime that can't hold a call for the owner's approval runs coding sessions only.
    const refused = runtimeRefusal(this.#rt, spec.profile);
    if (refused) throw new Error(refused);
    const sessionId = this.#o.newId?.() ?? `s-${crypto.randomUUID()}`;
    const dirs = sessionDirs(this.#o, sessionId);
    mkdirSync(dirs.scratch, { recursive: true, mode: 0o700 });
    if (def.sandbox.cwd === "empty") mkdirSync(dirs.emptyCwd, { recursive: true, mode: 0o700 });
    const coding = spec.coding
      ? codingPlace(this.#o, this.#home, spec.coding.repoId, spec.coding.worktree, sessionId)
      : undefined;
    const first = spec.first[0];
    const dial = dialFor(
      spec.profile,
      first?.groupKind,
      spec.first.some((m) => m.alert === true),
    );
    const cwd = profileCwd({
      profile: spec.profile,
      paths: this.#o.paths,
      emptyCwd: dirs.emptyCwd,
      ...(coding ? { coding } : {}),
    });
    const row = this.#o.hub.transaction((emit) => {
      if (!db.prepare("SELECT 1 FROM episodes WHERE episode_id = ?").get(spec.episodeId)) {
        insertEpisode(db, { episodeId: spec.episodeId, chatId: spec.chatId, at: this.#now() });
      }
      const r = insertSession(db, {
        sessionId,
        chatId: spec.chatId,
        episodeId: spec.episodeId,
        profile: spec.profile,
        model: profileModel(spec.profile).model,
        cwd,
        dial,
        at: this.#now(),
        ...(spec.label
          ? { label: spec.label }
          : spec.first[0]?.topic
            ? { label: spec.first[0].topic.slice(0, 60) }
            : {}),
        ...(spec.seed?.summary ? { rollingSummary: spec.seed.summary.slice(0, 4000) } : {}),
        ...(spec.seed?.topicId ? { topicId: spec.seed.topicId } : {}),
        ...(spec.coding
          ? {
              briefId: spec.coding.briefId,
              repoId: spec.coding.repoId,
              worktreePath: spec.coding.worktree,
              branch: spec.coding.branch,
            }
          : {}),
        ...(spec.job ? { jobId: spec.job.jobId } : {}),
      });
      // Owner decision 2026-12-13: a conversation of the owner's DM whose session ended while it went on
      // resumes its runtime conversation in this one (the card and the marks follow as for any resume).
      if (spec.resume) updateSession(db, sessionId, { sdkSessionId: spec.resume });
      // Safeguards §4: a session starts with the marks of what it starts from.
      const inherited = this.#startMarks(sessionId, spec, coding);
      // Safeguards §5: and the private read of an earlier session of its episode.
      const priv = episodePrivateRead(db, spec.episodeId, sessionId);
      const marked =
        inherited.sources.length > 0 || priv !== undefined
          ? updateSession(db, sessionId, {
              ...(inherited.sources.length > 0
                ? { outsideContent: true, outsideSources: inherited.sources, outsideKinds: inherited.kinds }
                : {}),
              ...(priv !== undefined ? { privateRead: priv } : {}),
            })
          : (getSession(db, sessionId) ?? r);
      emit("session.updated", { session: summaryOf(marked) });
      return marked;
    });
    // A session started for an episode inherits what its earlier sessions read (T14 marks).
    this.#o.knowledge?.inheritEpisode(sessionId, spec.episodeId);
    const live = this.#makeLive(row, spec.job);
    // Safeguards §4 step 4: a session started marked (what it starts from was) runs in the tainted variant
    // from its first process; its first turn says so.
    if (row.outsideContent && hasVariant(row.profile) && announcesMark(row.profile)) live.markLineDue = true;
    // A resumed conversation has what it knew; its summary stays on the row for a resume that fails.
    if (spec.seed?.summary && !spec.resume)
      live.notes.push(`what an earlier thread knew: ${spec.seed.summary.slice(0, 2000)}`);
    if (spec.seed?.topic) live.notes.push(`this starts from the topic "${spec.seed.topic}"`);
    // Other threads open in the same group chat lately, by label only (eval, 2026-11-16: a drill notice in
    // one thread never reached the session answering the next alert's question). No conclusions are copied.
    if (inGroup(def)) {
      const since = this.#now().getTime() - OTHER_THREADS_WINDOW_MS;
      const others = openEpisodes(db, spec.chatId, OTHER_THREADS_MAX + 1)
        .filter(
          (e) =>
            e.episodeId !== spec.episodeId && e.label.trim() !== "" && Date.parse(e.lastActivityAt) >= since,
        )
        .slice(0, OTHER_THREADS_MAX);
      if (others.length > 0)
        live.notes.push(
          `also open in this chat (other threads, labels only; read chat_history if one may bear on this): ${others.map((e) => `"${e.label.slice(0, 80)}" (last active ${shortTime(e.lastActivityAt)})`).join("; ")}`,
        );
    }
    if (spec.first.length > 0) {
      if (isStopped(db) || !this.#canRun(spec.profile, live)) {
        for (const m of spec.first)
          enqueueInbound(db, queuedRow(this.#o, m, "busy", spec.episodeId, sessionId));
      } else this.#beginTurn(row, spec.first);
    }
    return sessionId;
  }

  /**
   * What a new session inherits (safeguards §4): an earlier session of its episode was marked (its summary
   * seeds this one); the topic it is seeded from carries titles or entries FUSHI can't vouch for; a coding
   * session's repo memory, which its process loads, holds a change a marked session made. A brief's mark
   * comes with its first turn (src/core/workspace/starter.ts); a job's with its run's.
   */
  #startMarks(
    sessionId: string,
    spec: StartSpec,
    coding: CodingPlace | undefined,
  ): { sources: string[]; kinds: MarkKinds } {
    const db = this.#o.db;
    const out: string[] = [];
    // By kind too (Trust this, owner decision 2026-12-12): an earlier session's own uploads are this one's;
    // anything else it starts from is something else.
    let kinds: MarkKinds = NO_KINDS;
    const ep = episodeInherited(db, spec.episodeId, sessionId);
    if (ep) {
      out.push(ep.source);
      kinds = ep.kinds;
    }
    const other = (why: string) => {
      out.push(why);
      kinds = { uploads: kinds.uploads, other: true };
    };
    if (spec.seed?.topicId && (spec.seed.summary || spec.seed.topic)) {
      const t = this.#o.topics?.seedMark?.(spec.seed.topicId);
      if (t) other(`the topic this starts from: ${t}`);
    }
    if (coding) {
      let files: string[] = [];
      try {
        files = readdirSync(coding.memoryDir).filter((f) => f.endsWith(".md"));
      } catch {}
      const m = repoMemoryMark(db, coding.repoId, files);
      if (m) other(m);
    }
    return { sources: out.slice(0, 10), kinds };
  }

  sessionOf(episodeId: string): SessionSummary | undefined {
    const row = openSessionOfEpisode(this.#o.db, episodeId);
    return row ? summaryOf(row) : undefined;
  }

  /**
   * A follow-up fires (T13): its session takes the scheduler's turn like a message (pushed into a warm
   * turn, resumed, or queued behind a running one). `gone`: the session was stopped or closed meanwhile.
   */
  resumeFor(sessionId: string, turn: ComposedTurn): DeliverResult | "gone" {
    const db = this.#o.db;
    const row = getSession(db, sessionId);
    if (!row || row.status === "closed" || row.status === "stopped") return "gone";
    // A follow-up a conversation of the owner's DM set before it was one conversation (owner decision
    // 2026-12-13): its answer would land among the main timeline's messages, where the owner's reply goes to
    // the main conversation, so it fires there, saying where it was set. (Before the owner's first message
    // since the upgrade there is no main conversation yet: it fires in its own session, as before.)
    const ep = getEpisode(db, row.episodeId);
    const main =
      turn.scheduled?.kind === "followup" &&
      row.profile === "owner" &&
      row.jobId === undefined &&
      ep?.origin === "message" &&
      ep.conversation === undefined &&
      ep.threadId === undefined
        ? mainConversation(db, row.chatId)
        : undefined;
    if (main && main.episodeId !== row.episodeId) {
      return this.deliver(main.episodeId, {
        ...turn,
        text: `${turn.text}\n\n(This follow-up was set in an earlier conversation of this chat, before it was one conversation.)`,
      });
    }
    return this.deliver(row.episodeId, turn);
  }

  closeEpisode(episodeId: string, by: string): void {
    const row = openSessionOfEpisode(this.#o.db, episodeId);
    if (!row) return;
    this.#o.hub.transaction((emit) => this.kill(row.sessionId, by, emit));
  }

  /** Busy messages left in the queue with no turn running (after a restart): delivered in arrival order. */
  deliverQueued(): void {
    this.#pumpWaiting();
  }

  // ---- Console side (SessionControl) and stop paths ----

  async list(
    filter: SessionListFilter,
    after: string | undefined,
    limit: number,
  ): Promise<Keyed<SessionSummary>[]> {
    let key: { at: string; id: string } | undefined;
    if (after !== undefined) {
      const i = after.indexOf("|");
      key = { at: after.slice(0, i), id: after.slice(i + 1) };
    }
    return listSessions(this.#o.db, filter, key, limit).map((r) => ({
      item: { ...summaryOf(r), warm: this.liveState(r.sessionId) === "warm" },
      key: `${r.lastActivityAt}|${r.sessionId}`,
    }));
  }

  async show(sessionId: string, transcriptLimit: number): Promise<SessionDetail> {
    const row = this.#row(sessionId);
    const { entries, omitted } = recentTranscript(this.#o.db, sessionId, transcriptLimit);
    // T15: warm, turns, the goal line, the last reply and what it waits on (`fushi sessions show`).
    const detail: SessionDetail = {
      ...summaryOf(row),
      warm: this.liveState(sessionId) === "warm",
      createdAt: row.createdAt,
      outsideSources: row.outsideSources,
      transcript: entries.map(toEntry),
      transcriptOmitted: omitted,
      ...sessionFacts(this.#o.db, row, this.#o.approvals.pending()),
    };
    if (row.topicId) detail.topicId = row.topicId;
    const t = this.#live.get(sessionId)?.turn;
    const reply = t?.replies_.find((r) => !r.done);
    if (reply) detail.inProgress = { entryId: reply.entryId, text: reply.stream.text };
    else if (t?.assistant) detail.inProgress = { entryId: t.assistant.entryId, text: t.assistant.text };
    return detail;
  }

  /**
   * The per-session full stop, inside the caller's transaction: status `stopped`, its waiting messages held
   * for `/fushi start`, its approvals denied (`stopped`); after the commit the turn is interrupted, its
   * manifest calls killed, and the process closed (SIGKILL to the process group after the grace).
   */
  stop(sessionId: string, by: string, emit: Emit): Result<"sessions.stop"> {
    const row = this.#row(sessionId);
    if (row.status === "closed") throw closedError(sessionId);
    const live = this.#live.get(sessionId);
    const zero = {
      turnsInterrupted: 0,
      toolsKilled: 0,
      sendsDropped: 0,
      approvalsCancelled: 0,
      followupsCancelled: 0,
    };
    if (row.status === "stopped") return { session: summaryOf(row), effects: zero };
    const at = this.#now().toISOString();
    const after = updateSession(this.#o.db, sessionId, {
      status: "stopped",
      turn: "idle",
      stoppedAt: at,
      stoppedBy: by,
      lastActivityAt: at,
    });
    requeueForSession(this.#o.db, sessionId, "busy", "session_stopped");
    const sendsDropped = dropWaitingOutbox(this.#o.db, "session stopped", this.#now(), { sessionId });
    const approvalsCancelled = this.#o.approvals.cancelSession(
      sessionId,
      "stopped",
      by === "console" ? "console" : "chat",
      emit,
      by,
    );
    const followupsCancelled = this.#o.followUps?.cancelForSession(sessionId, "stopped", emit) ?? 0;
    this.#o.audit.write({ actor: by, kind: "session.stop", decision: "stopped", refs: { sessionId } });
    emit("session.updated", { session: summaryOf(after) });
    const effects = {
      ...zero,
      turnsInterrupted: live?.turn ? 1 : 0,
      toolsKilled: live ? this.#toolsRunning(live) : 0,
      sendsDropped,
      approvalsCancelled,
      followupsCancelled,
    };
    if (live) this.#o.hub.afterCommit(() => this.#interrupt(live, "stopped by owner", true, "stop"));
    this.#o.hub.afterCommit(() =>
      this.#clearAcks({ kind: "episode", episodeId: row.episodeId }, "session stopped"),
    );
    return { session: summaryOf(after), effects };
  }

  /** `/fushi start` and `sessions.start`: the stopped session runs again; what waited is delivered in order. */
  resumeStopped(sessionId: string, by: string, emit: Emit): SessionSummary {
    const row = this.#row(sessionId);
    if (row.status === "closed") throw closedError(sessionId);
    if (row.status !== "stopped") return summaryOf(row);
    const after = updateSession(this.#o.db, sessionId, {
      status: "idle",
      turn: "idle",
      stoppedAt: null,
      stoppedBy: null,
    });
    this.#o.audit.write({ actor: by, kind: "session.start", decision: "started", refs: { sessionId } });
    emit("session.updated", { session: summaryOf(after) });
    this.#o.hub.afterCommit(() => this.#drain(sessionId, ["session_stopped", "busy"]));
    return summaryOf(after);
  }

  /** Ends a session for good: queued messages dropped, approvals denied, the turn aborted, scratch removed. */
  kill(sessionId: string, by: string, emit: Emit): Result<"sessions.kill"> {
    const row = this.#row(sessionId);
    const zero = { queuedDropped: 0, sendsBlocked: 0, approvalsDenied: 0 };
    if (row.status === "closed") return { session: summaryOf(row), effects: zero };
    const at = this.#now();
    const after = updateSession(this.#o.db, sessionId, {
      status: "closed",
      turn: "idle",
      closedAt: at.toISOString(),
      lastActivityAt: at.toISOString(),
    });
    const queuedDropped = dropForSession(this.#o.db, sessionId, at);
    const sendsBlocked = dropWaitingOutbox(this.#o.db, "session killed", at, { sessionId });
    const approvalsDenied = this.#o.approvals.cancelSession(
      sessionId,
      "session killed",
      by === "console" ? "console" : "chat",
      emit,
      by,
    );
    this.#o.followUps?.cancelForSession(sessionId, "killed", emit);
    this.#o.audit.write({
      actor: by,
      kind: "session.kill",
      decision: "closed",
      refs: { sessionId, queuedDropped },
    });
    emit("session.updated", { session: summaryOf(after) });
    const live = this.#live.get(sessionId);
    this.#o.hub.afterCommit(() => {
      if (live) this.#interrupt(live, "the session was ended", true, "kill");
      this.#clearAcks({ kind: "episode", episodeId: row.episodeId }, "session killed");
      // Scratch goes at every close (T12 G14): kill is the one path every close takes; so does its shell $TMPDIR.
      rmSync(dirname(sessionDirs(this.#o, sessionId).scratch), { recursive: true, force: true });
      rmSync(bashTmpdir(this.#o.paths, sessionDirs(this.#o, sessionId).scratch), {
        recursive: true,
        force: true,
      });
      if (profileDef(row.profile).kind === "coding") {
        try {
          this.#o.coding?.closed(sessionId, by);
        } catch (err) {
          this.#o.log?.(`session ${sessionId}: coding close hook failed: ${(err as Error).message}`);
        }
      }
    });
    return { session: summaryOf(after), effects: { ...zero, queuedDropped, sendsBlocked, approvalsDenied } };
  }

  /** The kill switch's `StopHooks.interruptTurns`: every running turn interrupted, busy messages listed for the owner. */
  interruptAll(by: string, _emit: Emit): { turnsInterrupted: number; toolsKilled: number } {
    requeueBusyAsStopped(this.#o.db, this.#now());
    let turnsInterrupted = 0;
    let toolsKilled = 0;
    for (const live of this.#live.values()) {
      // Background work with no turn (the turn ended another way) is stopped too.
      if (!live.turn && backgroundCount(live) === 0) continue;
      if (live.turn) turnsInterrupted++;
      toolsKilled += this.#toolsRunning(live);
      this.#o.hub.afterCommit(() => this.#interrupt(live, `FUSHI was stopped (${by})`, false, "all"));
    }
    // What every session's commands left outside its process tree (h1), idle sessions' too: the warm
    // processes themselves stay (../process/tree.ts `RunProcesses.sweep`, sparing the CLI).
    this.#o.hub.afterCommit(() =>
      sweep(() => {
        for (const live of this.#live.values()) if (live.run) this.#switchSweep(live, live.run);
      }),
    );
    this.#o.hub.afterCommit(() => this.#clearAcks({ kind: "all" }, "FUSHI stopped"));
    return { turnsInterrupted, toolsKilled };
  }

  /** The kill switch's `StopHooks.dropSends`: every waiting send but fushid's owner notices is dropped. */
  dropSends(_by: string, _emit: Emit): number {
    return dropWaitingOutbox(this.#o.db, "stopped", this.#now());
  }

  /** The kill switch's `StopHooks.cancelApprovals`. */
  cancelApprovals(by: string, emit: Emit): number {
    return this.#o.approvals.cancelAll("stopped", by === "console" ? "console" : "chat", emit, by);
  }

  /** At start (journey j): rows that say something ran are idle again; leftover process groups SIGKILLed. */
  reconcileAtStart(): void {
    const kill = this.#o.killGroup ?? killProcessGroup;
    this.#startedAt = this.#now();
    this.#o.hub.transaction((emit) => {
      // Q2: the messages of a turn the last fushid never ended come back once, as their session's next turn.
      const { back, backShutdown, dropped, crashedTwice } = releaseTakenAtStart(this.#o.db, this.#now());
      if (back + dropped > 0)
        this.#o.audit.write({
          actor: "fushid",
          kind: "session.restart_messages",
          decision: "requeued",
          refs: { back, dropped, ...(backShutdown > 0 ? { shutdown: backShutdown } : {}) },
        });
      if (backShutdown > 0)
        this.#o.audit.write({
          actor: "fushid",
          kind: "inbound.requeued_shutdown",
          decision: "requeued",
          refs: { count: backShutdown },
        });
      for (const q of crashedTwice) {
        this.#o.audit.write({
          actor: "fushid",
          kind: "inbound.dropped",
          decision: "dropped",
          refs: {
            queueId: q.queueId,
            ...(q.sessionId ? { sessionId: q.sessionId } : {}),
            reason: "crash_twice",
          },
        });
        const brief = q.dedupId.startsWith("brief:");
        if ((q.sender === "fushid" && !brief) || !q.sessionId) continue;
        const row = getSession(this.#o.db, q.sessionId);
        const where = row ? sessionPlace(row) : "a session";
        this.#o.ownerLine?.(
          brief
            ? `I couldn't finish the brief of ${where}: FUSHI crashed twice while working on it. Tell it to carry on, or close it, if it still matters.`
            : `I couldn't finish your ${shortTime(q.receivedAt)} message to ${where}: FUSHI crashed twice while working on it. Resend it if it still matters.`,
        );
      }
      for (const row of liveSessionRows(this.#o.db)) {
        if (row.cliPgid !== undefined) {
          // A CLI the last fushid left: the commands still under it go with it, once it is checked to be
          // that CLI (the pid may have been reused by now). Never with a test's own `killGroup`.
          if (this.#o.killGroup !== undefined) kill(row.cliPgid);
          else {
            const why = notThatCli(row.cliPgid, row.cliStartedAt, processInfo(row.cliPgid));
            if (why === undefined) {
              killListed(under(row.cliPgid, this.#o.log));
              kill(row.cliPgid);
            } else this.#o.log?.(`session ${row.sessionId}: left process ${row.cliPgid} alone: ${why}`);
          }
        }
        const after = updateSession(this.#o.db, row.sessionId, {
          ...(row.status === "active" ? { status: "idle" as const } : {}),
          turn: "idle",
          cliPgid: null,
          cliStartedAt: null,
        });
        emit("session.updated", { session: summaryOf(after) });
      }
      // What the last fushid's sessions left outside their trees (h1): the process groups their commands
      // made, still recorded (a sweep never finished), and anything carrying this persona's run tags. A
      // record from before this machine's last boot is no process's now. Never with a test's own
      // `killGroup`.
      if (this.#o.killGroup === undefined) {
        const boot = bootTimeMs();
        for (const r of sessionsWithGroups(this.#o.db)) {
          const kept = r.cliGroups.filter((g) => boot === undefined || (g.seen ?? g.at) >= boot);
          if (kept.length > 0) this.#leftovers.set(r.sessionId, kept);
          else updateSession(this.#o.db, r.sessionId, { cliGroups: null });
        }
        this.#sweepLeftovers();
      }
    });
    this.#o.approvals.denyLeftovers();
  }

  /** Clean shutdown (T16): interrupt and close every process; the runtime's session ID and the card stay in the registry. */
  async shutdown(deadline: Date): Promise<void> {
    const waits: Promise<void>[] = [];
    // One process table for every close of the sweep: `ps` runs once, within the deadline.
    sweep(() => {
      for (const live of [...this.#live.values()]) {
        if (live.pump) waits.push(live.pump);
        if (live.turn) this.#interrupt(live, "fushid shut down", true, "shutdown");
        else this.#close(live);
      }
    });
    const left = deadline.getTime() - this.#now().getTime();
    await Promise.race([
      // The sweeps' SIGKILL passes too: what the commands left is gone before fushid exits.
      Promise.all([...waits, ...this.#sweeps]),
      new Promise<void>((r) => this.#setTimer(() => r(), Math.max(0, left))),
    ]);
    this.#o.hub.transaction((emit) => {
      // A clean shutdown's interrupted turns resume after the next start (upgrade walkthrough §2.9), also one
      // whose result didn't come in time; a job run's isn't redone.
      for (const live of this.#live.values()) {
        if (!live.turn) continue;
        if (live.turn.interruptKind === "shutdown")
          holdTakenAtShutdown(this.#o.db, live.turn.id, this.#now(), live.job !== undefined);
        else finishTaken(this.#o.db, live.turn.id, "handled", this.#now());
      }
      for (const row of liveSessionRows(this.#o.db)) {
        const after = updateSession(this.#o.db, row.sessionId, {
          ...(row.status === "active" ? { status: "idle" as const } : {}),
          turn: "idle",
          cliPgid: null,
        });
        emit("session.updated", { session: summaryOf(after) });
      }
    });
  }

  /**
   * Skills management: whether this session's running process started with other skills than the lock
   * gives its kind now (an owner's `/fushi skills enable|disable` since). False without a running process:
   * the next one opens with the lock's set anyway. Only sessions whose skills come from the packs.
   */
  skillsChanged(sessionId: string): boolean {
    const live = this.#live.get(sessionId);
    if (!live?.agent || !live.skillSet || !this.#o.skills) return false;
    if (profileDef(live.profile).skills !== "packs") return false;
    const now = this.#o.skills.forSession({ profile: live.profile });
    const a = [...live.skillSet.skills].sort();
    const b = [...now.skills].sort();
    return a.length !== b.length || a.some((x, i) => x !== b[i]);
  }

  /**
   * The owner widened this session's network allowlist (a blocked-host card): its Claude Code process is
   * closed now if warm with no turn, or after the running turn, so the next turn starts with the new list.
   */
  widenNetwork(sessionId: string): void {
    const live = this.#live.get(sessionId);
    if (!live) return;
    if (live.turn) live.closeAfterTurn = true;
    else if (live.agent) this.#close(live);
  }

  /**
   * An owner session's write grants changed (a grant card's tap, a revoke): one session's, or (undefined)
   * every owner session's. Each live one's sandbox takes its new folders now where the runtime can widen
   * or narrow a running process; otherwise its process is closed (after the running turn) and the next
   * one starts with them.
   */
  writeScopeChanged(sessionId?: string): void {
    for (const live of this.#live.values()) {
      // A session whose mark pauses its grants (the tainted owner) takes no change: its sandbox has none.
      if (
        !profileDef(live.profile, markNow(live)).sandbox.grants ||
        (sessionId !== undefined && live.sessionId !== sessionId)
      )
        continue;
      void this.#applyWriteScope(live);
    }
  }

  async #applyWriteScope(live: Live): Promise<boolean> {
    const agent = live.agent;
    if (!agent) return true;
    // None while the session's mark pauses them (safeguards §4: the grant apply is one of the four places).
    const folders = writeGrantsOf(this.#o, live.profile, markNow(live), live.sessionId).grants ?? [];
    if (agent.setWriteGrants) {
      try {
        await agent.setWriteGrants(folders);
        return true;
      } catch (err) {
        this.#o.log?.(`session ${live.sessionId}: write grants not applied live: ${(err as Error).message}`);
      }
    }
    if (live.turn) live.closeAfterTurn = true;
    else if (live.agent === agent) this.#close(live);
    return false;
  }

  /**
   * The disk guard's hold (T12 Q3): while held no coding turn runs, running ones are interrupted (their
   * tools killed) and new ones queue; released, what waited is delivered in order.
   */
  setCodingHold(held: boolean, reason: string): number {
    if (this.#codingHeld === held) return 0;
    this.#codingHeld = held;
    let interrupted = 0;
    if (held) {
      for (const live of this.#live.values()) {
        if (!profileDef(live.profile).codingTurns || !live.turn) continue;
        interrupted++;
        live.notes.push(`your last turn was interrupted: ${reason}. Carry on from where you were.`);
        // Like the time limit: the reply it held still goes out, then fushid's line.
        live.turn.stopLine = `Stopped: ${reason}.`;
        this.#interrupt(live, reason, false);
      }
    } else this.#pumpWaiting();
    return interrupted;
  }

  #codingHeld = false;
  /** The upgrade's start hold (why), and the sessions told their turn waits for it. */
  #startHold: string | undefined;
  readonly #heldTold = new Set<string>();
  /** When `reconcileAtStart` ran: the restart note tells sends from before it from those resent after. */
  #startedAt: Date | undefined;

  /**
   * The upgrade's start hold (upgrade walkthrough §2.6, G7): while set, new turns of coding sessions wait
   * (their messages stay `busy`); running turns go on, and conversation is never held. Unlike the disk
   * guard's hold it never interrupts anything. Released, what waited is delivered in order.
   */
  setStartHold(reason: string | undefined): void {
    if (this.#startHold === reason) return;
    this.#startHold = reason;
    if (reason === undefined) {
      this.#heldTold.clear();
      this.#pumpWaiting();
    }
  }

  /** What runs now, for the upgrade's card and idle test: turns (waiting ones too) and background work. */
  running(): RunningTurn[] {
    const out: RunningTurn[] = [];
    for (const l of this.#live.values()) {
      const bg = backgroundCount(l);
      if (!l.turn && bg === 0) continue;
      const row = getSession(this.#o.db, l.sessionId);
      out.push({
        sessionId: l.sessionId,
        profile: l.profile,
        chatId: row?.chatId ?? "",
        ...(row?.label ? { label: row.label } : {}),
        ...(l.job ? { job: true } : {}),
        turn: l.turn !== undefined,
        ...(l.turn ? { since: l.turn.began } : {}),
        ...(l.turn?.lastStep ? { step: l.turn.lastStep } : {}),
        waiting: l.turn?.waiting === true,
        background: bg,
      });
    }
    return out;
  }

  /** A note for the session's next turn header (an approval's outcome, a routing correction). */
  addNote(sessionId: string, note: string): void {
    const live = this.#live.get(sessionId);
    if (live) live.notes.push(note);
  }

  /**
   * A note for the owner DM's main conversation (owner decision 2026-12-14): fushid's fixed line about a group
   * FUSHI was added to, or the owner allowed, ignored or left (./groups.ts `groupNote`), which the main
   * conversation's next turn carries in its header, never as a chat message. Whichever session takes that
   * turn gets every note waiting (a conversation `/fushi new` started included); at most MAIN_NOTES_MAX
   * wait (the oldest dropped), and a restart of fushid forgets them: `groups_list` still answers.
   */
  noteMain(note: string): void {
    this.#mainNotes.push(note);
    if (this.#mainNotes.length > MAIN_NOTES_MAX)
      this.#mainNotes.splice(0, this.#mainNotes.length - MAIN_NOTES_MAX);
  }

  /**
   * What the sessions are doing, for the controls card: `working` (a turn in progress, not waiting; a turn
   * whose background work still runs is in progress),
   * `waiting` (a turn waiting on an approval), `warm` (no turn, its Claude process still alive). A session
   * with neither a turn nor a process isn't counted.
   */
  activity(): { working: number; waiting: number; warm: number } {
    let working = 0;
    let waiting = 0;
    let warm = 0;
    for (const l of this.#live.values()) {
      if (l.turn) {
        if (l.turn.waiting) waiting++;
        else working++;
      } else if (l.agent) warm++;
    }
    return { working, waiting, warm };
  }

  /** One session's part of `activity()`: working, waiting for the owner, warm, or neither (undefined). */
  liveState(sessionId: string): "working" | "waiting" | "warm" | undefined {
    const l = this.#live.get(sessionId);
    if (!l) return undefined;
    if (l.turn) return l.turn.waiting ? "waiting" : "working";
    return l.agent ? "warm" : undefined;
  }

  /** Calls `fn` after a change `activity()` may show; returns the unsubscribe. */
  onActivity(fn: () => void): () => void {
    this.#liveListeners.add(fn);
    return () => this.#liveListeners.delete(fn);
  }

  #activityChanged(): void {
    for (const fn of this.#liveListeners) {
      try {
        fn();
      } catch {}
    }
  }

  /** Running turns and warm processes, for tests and the status line. */
  counts(): { running: number; coding: number; warm: number } {
    let running = 0;
    let coding = 0;
    let warm = 0;
    for (const l of this.#live.values()) {
      if (l.turn) running++;
      if (l.turn && profileDef(l.profile).codingTurns) coding++;
      if (l.agent) warm++;
    }
    return { running, coding, warm };
  }

  // ---- Internals ----

  #row(sessionId: string): SessionRow {
    const row = getSession(this.#o.db, sessionId);
    if (!row) throw new HandlerError(error("not_found", `no session ${sessionId}`));
    return row;
  }

  /** `startHold: false`: a turn the upgrade's start hold doesn't hold (a scheduled follow-up, §2.6). */
  #canRun(profile: SessionProfile, live: Live | undefined, o: { startHold?: boolean } = {}): boolean {
    const c = this.counts();
    const cfg = this.#o.persona.sessions;
    if (c.running >= cfg.maxRunningTurns) return false;
    const held = this.#startHold !== undefined && o.startHold !== false;
    if (profileDef(profile).codingTurns && (this.#codingHeld || held || c.coding >= cfg.maxCodingTurns))
      return false;
    if (live?.agent) return true;
    if (c.warm < cfg.maxWarmProcesses) return true;
    // Close the least recently used warm process with no running turn.
    const lru = [...this.#live.values()]
      .filter((l) => l.agent && !l.turn)
      .sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!lru) return false;
    this.#close(lru);
    return true;
  }

  #makeLive(row: SessionRow, job?: JobRunSpec): Live {
    const existing = this.#live.get(row.sessionId);
    if (existing) return existing;
    const coding =
      profileDef(row.profile).kind === "coding" && row.repoId && row.worktreePath
        ? codingPlace(this.#o, this.#home, row.repoId, row.worktreePath, row.sessionId)
        : undefined;
    const build: LiveBuild = { o: this.#o, home: this.#home, lives: this.#live, reads: this.#reads };
    let live: Live;
    const server = buildFushiServer(fushiToolsFor(build, this.#calls, () => live, row, coding, job));
    const guard = new Guard(guardFor(build, this.#calls, () => live, row, coding, job, server));
    live = newLive(this.#o, row, server, guard, coding, job);
    live.marked = () => this.#marked(live);
    live.know = (urls, source) => {
      this.#links.add(row.sessionId, urls, source);
    };
    this.#ownerLinksBefore(live, row);
    this.#live.set(row.sessionId, live);
    return live;
  }

  /**
   * Owner decision 2026-12-15: an owner session (not a job run's) that starts or resumes knowing none of the
   * owner's links takes them from the owner's typed messages already stored for its chat, as the live
   * record would have taken them (src/core/replychecks/known.ts `ownerTypedLinks`): live on 2026-12-14 a doc
   * link the owner pasted the day before the conversation's links were kept was defanged in a group post.
   * From the chat's last `/fushi new` on, unless the session reads past it (`Live.keep`, as `chat_history`
   * does). Once a process: a session that knows one of the owner's links already has what this gives.
   */
  #ownerLinksBefore(live: Live, row: SessionRow): void {
    const owner = this.#o.ownerId?.();
    if (owner === undefined || row.profile !== "owner" || row.jobId !== undefined || live.job) return;
    if (sessionHasLinks(this.#o.db, row.sessionId, "owner")) return;
    const floor = live.keep !== undefined ? undefined : chatFloor(this.#o.db, row.chatId)?.at;
    const urls = ownerTypedLinks(this.#o.db, row.chatId, owner, floor);
    if (urls.length > 0) this.#links.add(row.sessionId, urls, "owner");
  }

  // ---- What taint changes (safeguards §4 step 4) ----

  /**
   * Whether the session is between its mark and its process's restart: marked, its process opened clean,
   * its profile has a tainted variant (the owner), and the variant its mark picks now isn't the one its
   * process opened in (a kept owner with its credentials open runs as it opened: owner decision 2026-12-13).
   * The guard denies every call then, from every agent.
   */
  #inWindow(live: Live): boolean {
    return (
      hasVariant(live.profile) &&
      live.integrity.outside &&
      live.agent !== undefined &&
      live.openedOutside === false &&
      live.openedVariant !== variantKey(profileDef(live.profile, markNow(live)))
    );
  }

  /**
   * The session was first marked (`markLive`, or a message its turn took). For a profile with a tainted
   * variant: the turn ends with fushid's line saying what changed. If its process was opened clean, from
   * now on the guard denies every call (`#inWindow`); its background tasks are stopped; the running
   * process's sandbox is narrowed live (no network, no granted folders, credentials locked) once the call
   * that marked it is done (`#narrowDue`: that call was judged clean, and its own command keeps the sandbox
   * it was allowed with); and the process is restarted into the variant at the next call (`#restartDue`), or closed after
   * the turn when the turn makes no other call. A call held on a card is cut at once: it can't run in this
   * process.
   */
  #marked(live: Live): void {
    // Safeguards §5: a clean-question record from before the mark is stale; the call that marks it keeps
    // its own (the guard's mark hook adds it after the mark).
    live.cleanQuestions = undefined;
    if (!hasVariant(live.profile)) return;
    const t = live.turn;
    // A coding session's mark shows on its cards (its push, its PR, its held repo memory), not as a line.
    if (announcesMark(live.profile)) {
      if (t) live.markLineDue = true;
      else if (this.#claimMarkNotice(live)) this.#o.ownerLine?.(this.#markLine(live));
    }
    this.#o.audit.write({
      actor: live.sessionId,
      kind: "session.tainted",
      decision: this.#inWindow(live) ? "restart" : this.#keptAsIs(live) ? "kept" : "next_process",
      refs: { sessionId: live.sessionId, ...(live.keep ? { whenMarked: "keep" } : {}) },
      ...(live.integrity.sources[0] ? { reason: live.integrity.sources[0].slice(0, 200) } : {}),
    });
    if (!this.#inWindow(live)) return;
    live.narrowDue = true;
    this.#stopTasks(live);
    if (!t) {
      this.#killProcess(live).catch((err: unknown) => {
        this.#o.log?.(`session ${live.sessionId}: the kill at the mark failed: ${(err as Error).message}`);
        if (live.agent) this.#close(live, true);
      });
      return;
    }
    live.closeAfterTurn = true;
    // A call still waiting on a card (not an approved one, which may be what marked it) can't run here.
    if (this.#cardsWaiting(live)) this.#restartDue(live);
  }

  /**
   * fushid's line at the session's mark: the restricted one, or the kept one under the owner's
   * `sessions.ownerDm.whenMarked: keep` (owner decision 2026-12-13). Both closed templates.
   */
  #markLine(live: Live): ReturnType<typeof markLine> {
    return live.keep ? keptMarkLine() : markLine();
  }

  /**
   * Whether the mark line may go out now: once per conversation (owner decision 2026-12-13), however many
   * of its sessions or processes are marked; the audit row it writes is the record, across restarts.
   */
  #claimMarkNotice(live: Live): boolean {
    const row = getSession(this.#o.db, live.sessionId);
    if (!row) return true;
    if (markNoticeTold(this.#o.db, row.episodeId)) return false;
    this.#o.audit.write({
      actor: live.sessionId,
      kind: MARK_NOTICE_KIND,
      decision: "told",
      refs: { sessionId: live.sessionId, episodeId: row.episodeId },
    });
    return true;
  }

  /**
   * A kept owner session whose process already runs in the variant its mark picks (credentials open, owner
   * decision 2026-12-13): the mark needs no restart.
   */
  #keptAsIs(live: Live): boolean {
    return (
      live.keep !== undefined &&
      live.openedVariant !== undefined &&
      live.openedVariant === variantKey(profileDef(live.profile, markNow(live)))
    );
  }

  /**
   * After a call ran (its `PostToolUse`), between the mark and the restart: the running process's sandbox
   * narrows to the tainted variant's for any command it still starts (safeguards §4 step 4, "narrowed
   * live"). Once per process.
   */
  #narrowDue(live: Live): void {
    if (!live.narrowDue || !this.#inWindow(live)) return;
    delete live.narrowDue;
    void live.agent?.narrowToTainted?.().catch((err: unknown) => {
      this.#o.log?.(`session ${live.sessionId}: sandbox not narrowed live: ${(err as Error).message}`);
    });
  }

  /**
   * A restart into the tainted variant is due: on the next tick, so the denied call's answer goes first.
   * A restart that throws fails closed: the process stays closed and the turn ends with the error.
   */
  #restartDue(live: Live): void {
    if (live.restartDue || !this.#inWindow(live)) return;
    live.restartDue = true;
    setImmediate(() => {
      delete live.restartDue;
      this.#restartTainted(live).catch((err: unknown) => {
        const why = `the restart at the session's mark failed: ${(err as Error).message.slice(0, 200)}`;
        this.#o.log?.(`session ${live.sessionId}: ${why}`);
        try {
          if (live.agent) this.#close(live, true);
          if (live.turn) this.#endTurn(live, { ok: false, error: why });
        } catch (inner) {
          this.#o.log?.(`session ${live.sessionId}: ending the turn failed: ${(inner as Error).message}`);
        }
      });
    });
  }

  /**
   * The session's process killed with everything it started (safeguards §4 step 4): its tasks asked to
   * stop (a few seconds at most), then the whole process tree SIGKILLed, the groups its Bash commands made
   * for themselves included (../process/tree.ts), then the process closed. Listed before anything is killed:
   * once the CLI is gone its commands are init's.
   */
  async #killProcess(live: Live): Promise<boolean> {
    // This process, as it is now: a new one may replace it while its tasks are asked to stop (a turn that
    // begins meanwhile), and that one must be left alone. False when it was replaced.
    const agent = live.agent;
    const child = live.child;
    await this.#stopTasksWait(live, TASK_STOP_WAIT_MS);
    if (live.agent !== agent) return false;
    if (child) killTree(child, this.#o.log, live.run?.approvedGroups() ?? []);
    this.#close(live, true);
    return true;
  }

  /** `#stopTasks`, waiting for the runtime's answers up to `ms`. */
  async #stopTasksWait(live: Live, ms: number): Promise<void> {
    const ids = [...live.tasks.keys()];
    live.tasks.clear();
    const agent = live.agent;
    if (!agent || ids.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(ids.map((id) => agent.stopTask(id))),
      new Promise<void>((r) => {
        timer = setTimeout(r, ms);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /**
   * Kill and restart (safeguards §4 step 4): the session's tasks stopped, its pending cards superseded, its
   * process group killed, and a new process resumed from the conversation in the tainted variant (its
   * options for the session's mark: no web, no network, no grants, fushid's basic environment). The running
   * turn carries on in it, told what changed; the turn's end still sends its replies and lines.
   */
  async #restartTainted(live: Live): Promise<void> {
    if (!this.#inWindow(live)) return;
    // Safeguards §5: the new process is tainted: no question it wrote goes out.
    live.cleanQuestions = undefined;
    live.pendingQuestion = undefined;
    const source = live.integrity.sources[0];
    this.#supersedeCards(live, "the session read outside content and restarted");
    if (!(await this.#killProcess(live))) return;
    const row = getSession(this.#o.db, live.sessionId);
    if (!row) return;
    const t = live.turn;
    // Its subagents died with the process.
    live.subagents = 0;
    const audit = (decision: string) =>
      this.#o.audit.write({
        actor: live.sessionId,
        kind: "session.restart_tainted",
        decision,
        refs: { sessionId: live.sessionId },
      });
    if (!t || t.interrupted || row.status === "stopped" || row.status === "closed") {
      audit("closed");
      return;
    }
    live.closeAfterTurn = false;
    // A process that never named its conversation can't be resumed: the turn starts over in the variant,
    // its messages already held (as a resume that failed does).
    if (!row.sdkSessionId) {
      this.#clearTimer(t.timer);
      void t.progress?.close("stopped");
      delete live.turn;
      live.fresh = true;
      this.#beginTurn(row, t.messages, { again: t.id });
      audit("started_over");
      return;
    }
    this.#open(live, row, row.sdkSessionId);
    live.input?.push({
      content: live.coding
        ? codingRestartedInput(source)
        : live.keep
          ? keptRestartedInput(source)
          : restartedInput(source),
    });
    audit("resumed");
    this.#o.hub.transaction((emit) => {
      const now = getSession(this.#o.db, live.sessionId);
      if (now?.status !== "idle") return;
      const after = updateSession(this.#o.db, live.sessionId, { status: "active" });
      emit("session.updated", { session: summaryOf(after) });
    });
  }

  // ---- The owner's Trust this (owner decision 2026-12-12) ----

  /**
   * Offers the owner's Trust this card when every reason the session is marked is an image or file the
   * owner uploaded in the conversation (`trustable`): an owner session, never a job run's (the card checks
   * the owner's DM and the kill switch). The card isn't sent twice for the same uploads.
   */
  #offerTrust(live: Live): void {
    const trust = this.#o.trust;
    if (!trust || live.profile !== "owner" || live.job) return;
    const uploads = trustable(live.integrity);
    if (!uploads) return;
    try {
      trust.offer({ sessionId: live.sessionId, uploads });
    } catch (err) {
      this.#o.log?.(`session ${live.sessionId}: Trust this not offered: ${(err as Error).message}`);
    }
  }

  /**
   * The owner tapped Trust this (the card checked the tap): re-checked against the session now, and applied
   * at once. The session must be an owner session still open, not a job run's, still marked only by the
   * owner's uploads, and the card's uploads among them; otherwise nothing changes. Then the trust is
   * recorded on its row (message IDs, who, when) and those uploads leave its mark. When none is left (every
   * remaining reason trusted, here or elsewhere in the conversation), the mark goes back to clean and the
   * session restarts in its clean owner profile, resuming the same conversation (`#restartClean`); until
   * then it stays restricted by the rest. What it wrote while marked keeps its own marks.
   */
  trustUploads(t: TrustTap): TrustApplied {
    const db = this.#o.db;
    const row = getSession(db, t.sessionId);
    if (!row || row.status === "closed" || row.status === "stopped") return { ok: false, why: "gone" };
    if (row.profile !== "owner" || row.jobId !== undefined) return { ok: false, why: "gone" };
    const live = this.#live.get(t.sessionId);
    const integrity = live?.integrity ?? {
      outside: row.outsideContent,
      sources: row.outsideSources,
      ...(row.outsideKinds ? { kinds: row.outsideKinds } : {}),
    };
    const now = trustable(integrity);
    const pinned = new Set(t.uploads.map((u) => u.messageId));
    if (!now || pinned.size === 0 || ![...pinned].every((id) => now.some((u) => u.messageId === id)))
      return { ok: false, why: "stale" };
    const at = this.#now().toISOString();
    const trusted = [
      ...row.outsideTrusted,
      ...t.uploads.map((u: OwnerUpload) => ({
        messageId: u.messageId,
        at: u.at,
        what: u.what,
        by: t.by,
        trustedAt: at,
        cardId: t.cardId,
      })),
    ];
    const already = trustedInEpisode(db, row.episodeId);
    const remaining = now.filter((u) => !pinned.has(u.messageId) && !already.has(u.messageId));
    const clean = remaining.length === 0;
    const kinds: MarkKinds = clean ? NO_KINDS : { uploads: remaining, other: false };
    this.#o.hub.transaction((emit) => {
      // The trust beside what is left of the mark. The row's `outside_content` only rises (it says the
      // session ever read outside content); a session is marked now only while it holds a source, so a
      // clean one's sources are emptied (registry migration 35).
      const after = updateSession(db, t.sessionId, {
        ...(clean ? { outsideSources: [] } : {}),
        outsideKinds: kinds,
        outsideTrusted: trusted,
      });
      emit("session.updated", { session: summaryOf(after) });
    });
    this.#o.audit.write({
      actor: t.by,
      kind: "session.trusted",
      decision: clean ? "clean" : "partial",
      refs: { sessionId: t.sessionId, cardId: t.cardId, messageIds: t.uploads.map((u) => u.messageId) },
    });
    if (live && !clean) live.integrity = { ...integrity, kinds };
    // Clean again: a later mark restricts it again, so the owner hears the notice again (owner decision
    // 2026-12-13: once per conversation means once per time it is marked from clean).
    if (clean) clearMarkNotice(this.#o.audit, row.episodeId, t.sessionId);
    if (live && clean) {
      live.integrity = CLEAN;
      delete live.markLineDue;
      delete live.narrowDue;
      delete live.restartDue;
      void this.#restartClean(live).catch((err: unknown) => {
        const why = `the clean restart after Trust this failed: ${(err as Error).message.slice(0, 200)}`;
        this.#o.log?.(`session ${live.sessionId}: ${why}`);
        try {
          if (live.agent) this.#close(live, true);
          if (live.turn) this.#endTurn(live, { ok: false, error: why });
        } catch (inner) {
          this.#o.log?.(`session ${live.sessionId}: ending the turn failed: ${(inner as Error).message}`);
        }
      });
    }
    return { ok: true, clean, remaining };
  }

  /**
   * Kill and restart clean, a taint restart in reverse (owner decision 2026-12-12): the process opened in
   * the tainted variant has its held cards superseded, its tasks stopped and its process tree killed; a
   * running turn carries on in a new process resumed from the conversation in the clean owner profile (web,
   * network, grants), told what changed. With no turn running, the next turn opens clean and resumes, and its
   * note says so. A process already opened clean, or a mark that rose again before the restart, is left as it
   * is; one that rose while the process was killed reopens it tainted.
   */
  async #restartClean(live: Live): Promise<void> {
    const audit = (decision: string) =>
      this.#o.audit.write({
        actor: live.sessionId,
        kind: "session.restart_clean",
        decision,
        refs: { sessionId: live.sessionId },
      });
    if (live.integrity.outside) return;
    const kept = live.keep !== undefined;
    // A kept owner's process that opened with its credentials open already has the clean shape.
    if (
      !live.agent ||
      live.openedOutside !== true ||
      live.openedVariant === variantKey(profileDef(live.profile, markNow(live)))
    ) {
      if (!live.turn) live.notes.push(trustedNote(kept));
      audit(live.agent ? "already_clean" : "next_turn");
      return;
    }
    this.#supersedeCards(live, "the owner trusted what marked the session, and it restarted clean");
    if (!(await this.#killProcess(live))) return;
    const row = getSession(this.#o.db, live.sessionId);
    if (!row) return;
    const t = live.turn;
    live.subagents = 0;
    if (!t || t.interrupted || row.status === "stopped" || row.status === "closed") {
      if (!t && !live.integrity.outside) live.notes.push(trustedNote(kept));
      audit("closed");
      return;
    }
    live.closeAfterTurn = false;
    if (!row.sdkSessionId) {
      this.#clearTimer(t.timer);
      void t.progress?.close("stopped");
      delete live.turn;
      live.fresh = true;
      this.#beginTurn(row, t.messages, { again: t.id });
      audit("started_over");
      return;
    }
    // The new process opens for the mark as it is now: a call of the old one that marked the session again
    // while it was killed puts it back in the tainted variant, and the turn hears that instead.
    this.#open(live, row, row.sdkSessionId);
    live.input?.push({
      content: !live.integrity.outside
        ? trustedInput(kept)
        : kept
          ? keptRestartedInput(live.integrity.sources[0])
          : restartedInput(live.integrity.sources[0]),
    });
    audit(live.integrity.outside ? "resumed_marked" : "resumed");
    this.#o.hub.transaction((emit) => {
      const now = getSession(this.#o.db, live.sessionId);
      if (now?.status !== "idle") return;
      const after = updateSession(this.#o.db, live.sessionId, { status: "active" });
      emit("session.updated", { session: summaryOf(after) });
    });
  }

  /**
   * The session's cards a call of its waits on: risky actions and memory writes (a brief, a job or a
   * group's request waits on no call, and stays), and folder grants.
   */
  #heldCards(live: Live): { approvals: string[]; grants: string[] } {
    return {
      approvals: this.#o.approvals
        .pending()
        .filter(
          (a) => a.sessionId === live.sessionId && (a.kind === "risky_action" || a.kind === "memory_write"),
        )
        .map((a) => a.approvalId),
      grants: pendingGrantRequests(this.#o.db, live.sessionId).map((r) => r.requestId),
    };
  }

  /** Whether one of the session's calls waits on a card. */
  #cardsWaiting(live: Live): boolean {
    const c = this.#heldCards(live);
    return c.approvals.length > 0 || c.grants.length > 0;
  }

  /** The session's cards its calls wait on, resolved: those calls die with the process. */
  #supersedeCards(live: Live, reason: string): void {
    const c = this.#heldCards(live);
    for (const id of c.grants) this.#o.writeGrants?.supersede(id, reason);
    for (const id of c.approvals) this.#o.approvals.supersede(id, reason, "fushid");
  }

  #open(live: Live, row: SessionRow, resume: string | undefined): void {
    // The session's definition for its mark now (safeguards §4 step 4): a marked owner session's process
    // opens in the tainted variant, or the kept one under the owner's `sessions.ownerDm.whenMarked: keep`.
    // The mark only rises, so a later process never widens again.
    const mark = markNow(live);
    const def = profileDef(row.profile, mark);
    const base = processEnv(this.#o, row.profile, mark);
    // Skills and packs: the explicit skills from the lock (never "all"); the input waits until the started
    // process is checked to have loaded exactly them.
    const skillSet = this.#o.skills?.forSession({
      profile: row.profile,
      ...(row.repoId ? { repoId: row.repoId } : {}),
      ...(() => {
        const b = def.skills === "repo" ? this.#o.coding?.baseCommit?.(row.sessionId) : undefined;
        return b ? { base: b } : {};
      })(),
    });
    const input = new InputQueue<TurnInput>(skillSet ? { held: true } : {});
    const dirs = sessionDirs(this.#o, row.sessionId);
    // The session's own $TMPDIR for shell commands (guard.ts `withTmpdir`), there before its first one.
    shellTmp(this.#o, dirs.scratch);
    // Clean writers step 4: a marked coding session's process works in its held memory copy, seeded once
    // from the approved memory and kept across its processes; what it holds by then is the base its changes
    // are measured from (for a turn already running, the copy as this process opens).
    const held = live.coding?.heldMemoryDir;
    if (live.coding && held !== undefined && def.sandbox.repoShared === "read") {
      try {
        seedHeld(held, live.coding.memoryDir);
        if (live.turn) live.heldSnap ??= heldSnapshot(held);
      } catch (err) {
        this.#o.log?.(`session ${row.sessionId}: held memory not seeded: ${(err as Error).message}`);
      }
    }
    const hooks = this.#hooks(live);
    live.input = input;
    live.initSeen = false;
    // Background tasks and the session state are the process's: a new process starts with none.
    live.tasks.clear();
    delete live.bgBash;
    delete live.state;
    if (resume) live.usedResume = resume;
    else delete live.usedResume;
    const net = sandboxHosts(this.#o, this.#home, this.#live, row.sessionId);
    live.openedHosts = openedKey(net);
    live.openedOutside = mark.outside;
    live.openedVariant = variantKey(def);
    delete live.narrowDue;
    // Safeguards §4 step 4: this process's run (../process/tree.ts): its tag in the environment everything
    // it starts inherits, the process groups its commands make (each recorded at its gate, before the
    // command runs), and the sweep that ends what they leave when the process ends.
    const run = new RunProcesses(newRunTag(this.#scope), {
      onGroups: () => this.#keepGroups(live),
      log: (m) => this.#o.log?.(`session ${row.sessionId}: ${m}`),
      ...(this.#o.sweepReads ? { reads: this.#o.sweepReads } : {}),
      ...(this.#o.processClock ? { now: this.#o.processClock } : {}),
    });
    live.run = run;
    this.#issued.add(run.tag);
    const agent = this.#rt.start({
      sessionId: row.sessionId,
      profile: row.profile,
      outside: mark.outside,
      ...(mark.keep ? { keep: mark.keep } : {}),
      paths: this.#o.paths,
      home: this.#home,
      scratch: dirs.scratch,
      emptyCwd: dirs.emptyCwd,
      ...(this.#o.packDirs ? { packDirs: this.#o.packDirs() } : {}),
      ...(live.coding ? { coding: live.coding } : {}),
      ...trustedOf(this.#o, this.#home),
      ...writeGrantsOf(this.#o, row.profile, mark, row.sessionId),
      ...(this.#o.builtinTools ? { builtinTools: builtinsFor(this.#o, row.profile, mark) } : {}),
      tools: { defs: live.server.tools, names: live.server.names, codeTools: live.server.codeTools },
      systemPrompt: systemPrompt(row.profile, {
        voiceSeed: def.instructions === "voiceSeed" ? readVoiceSeed(this.#o.paths.claudeMd) : "",
        styleEntries: def.memory === "persona" ? this.#o.memory.styleEntries() : [],
        ...(skillSet?.instructions ? { repoInstructions: skillSet.instructions } : {}),
        // Owner decision 2026-12-20: a clone-layout coding session is told its repo's declared checks (`run_checks`).
        ...(live.coding?.layout === "clone" ? repoChecksOf(this.#o, live.coding.repoId) : {}),
        // Owner decision 2026-12-13: a session under `sessions.ownerDm.whenMarked: keep` is told what a mark
        // changes for it.
        ...(live.keep ? { keepWhenMarked: true } : {}),
      }),
      ...(skillSet ? { skillSet } : {}),
      env: {
        secrets: this.#o.secrets(),
        never: this.#o.neverPassed,
        ...bashLimit(this.#o, row.profile),
        ...(def.sandbox.tmpdir === "scratch" ? { tmpdir: dirs.scratch } : {}),
        ...base,
        ...(this.#o.persona.sessions.env.pass.length > 0 ? { pass: this.#o.persona.sessions.env.pass } : {}),
        ...(this.#o.persona.process.env.include.length > 0
          ? { include: this.#o.persona.process.env.include }
          : {}),
        run: run.tag,
      },
      ...(resume ? { resume } : {}),
      // The network floor (safeguards §3): the sandbox reaches the session's private hosts only.
      internalHosts: net.allowed,
      ...(net.denied.length > 0 ? { deniedHosts: net.denied } : {}),
      ...(def.sandbox.tmpdir === "scratch" ? { tmpdir: dirs.scratch } : sessionTmpdir(this.#o)),
      ...(live.job
        ? { maxCostUsd: live.job.usd }
        : (() => {
            const cap = this.#o.maxCostUsd?.(row.profile);
            return cap === undefined ? {} : { maxCostUsd: cap };
          })()),
      input,
      hooks,
      onSpawn: (child) => {
        live.child = child;
        if (child.pid !== undefined) {
          run.attach(child.pid);
          updateSession(this.#o.db, row.sessionId, {
            cliPgid: child.pid,
            cliStartedAt: this.#now().toISOString(),
          });
        }
      },
      stderr: (d) => this.#o.log?.(`session ${row.sessionId}: ${d.slice(0, 500)}`),
    });
    live.agent = agent;
    if (skillSet) {
      live.skillSet = skillSet;
      void this.#checkSkills(live, agent, input, skillSet);
    } else delete live.skillSet;
    live.pump = this.#consume(live, agent);
  }

  /**
   * Skills and packs: after the process starts, what it loaded against the session's skill set: the skills
   * the model is offered, the commands and the subagents (the runtime's `loaded`). A match releases the
   * input; a mismatch ends the session (audited, the owner told). A runtime that can't say (a test fake)
   * passes.
   */
  async #checkSkills(
    live: Live,
    agent: RuntimeSession,
    input: InputQueue<TurnInput>,
    set: SkillSet,
  ): Promise<void> {
    if (!agent.loaded) {
      input.release();
      return;
    }
    let problems: string[];
    try {
      const loaded = await agent.loaded();
      problems = compareLoaded(
        set,
        { visible: loaded.visible, commands: loaded.commands, agents: loaded.agents },
        Object.keys(profileAgents(live.profile, live.server.codeTools)),
      );
    } catch (err) {
      if (live.agent !== agent) return;
      problems = [`the session's skills could not be checked: ${(err as Error).message.slice(0, 200)}`];
    }
    if (live.agent !== agent) return;
    this.#o.audit.write({
      actor: live.sessionId,
      kind: "skills.check",
      decision: problems.length === 0 ? "ok" : "mismatch",
      refs: {
        kind: set.kind,
        skills: set.skills,
        sources: set.sources.map((x) => `${x.id}@${x.commit}`),
        ...(set.base ? { base: set.base } : {}),
        ...(problems.length > 0 ? { problems } : {}),
      },
    });
    if (problems.length === 0) {
      input.release();
      return;
    }
    this.#o.skills?.mismatch?.({ sessionId: live.sessionId, profile: live.profile, problems });
    this.#o.hub.transaction((emit) => this.kill(live.sessionId, "skills-check", emit));
  }

  /** The runtime's hooks for one process: the guard on every tool call, then the session's own. */
  #hooks(live: Live): RuntimeHooks {
    // Safeguards §4 step 4: this process's own mark at its open, and its identity. A process opened clean
    // can't run a call once the session is marked: while it is the session's current one, the guard refuses
    // the call and restarts it (`#inWindow`); once it was replaced or closed, a late call of its (a soft
    // close's grace) is refused here.
    const opened = live.integrity.outside;
    const openedVariant = variantKey(profileDef(live.profile, markNow(live)));
    const proc = Symbol("process");
    live.proc = proc;
    return {
      // Follow-ups are released only inside a main-thread tool hook (§2.2): the CLI is inside a tool call
      // then, and hands them to the model with that call's result (probe 2). A held approval releases them
      // when it is answered, before the hook answers.
      beforeTool: async (call) => {
        if (
          hasVariant(live.profile) &&
          live.integrity.outside &&
          !opened &&
          live.proc !== proc &&
          variantKey(profileDef(live.profile, markNow(live))) !== openedVariant
        ) {
          const reason = restartRefusal(live.integrity.sources[0], live.keep !== undefined);
          this.#o.audit.write({
            actor: live.sessionId,
            kind: "session.restarting",
            decision: "deny",
            reason: "a call from a replaced process opened clean",
            refs: { tool: call.name.slice(0, 80) },
          });
          return { decision: "deny" as const, reason };
        }
        const d = await live.guard.beforeTool(call);
        if (call.agentId !== undefined || call.agentType !== undefined) return d;
        if (d.decision !== "wait") {
          await this.#hookPause(live);
          return d;
        }
        const t = live.turn;
        t?.approvals.add(d.approvalId);
        // The owner's message may have come just before the call started waiting (G16): it waits too.
        const held = t?.followups.find((f) => f.state === "waiting");
        if (t && held) this.#heldForCard(t, live.profile, held.message);
        const wrapped = {
          ...d,
          outcome: d.outcome.then(async (r) => {
            t?.approvals.delete(d.approvalId);
            // The card was decided: a message held behind the next card is said again.
            if (t && t.approvals.size === 0) delete t.heldTold;
            await this.#hookPause(live);
            return r;
          }),
        };
        return wrapped;
      },
      afterTool: async (ran) => {
        live.run?.done(ran.id);
        const r = await live.guard.afterTool(ran);
        if (ran.agentType === undefined) await this.#hookPause(live);
        const hints = this.#toolHints(live, ran);
        if (hints.length === 0) return r;
        const note = hints.map((h) => `[fushid] ${h}`).join("\n");
        return { context: r.context ? `${r.context}\n${note}` : note };
      },
      backstop: live.guard.backstop,
      sessionStarted: (source) => {
        if (source === "compact") live.restored = Math.max(live.restored + 1, live.boundaries);
        return `Session card:\n${this.#card(live.sessionId)}`;
      },
      compacting: (trigger) => {
        this.#o.audit.write({
          actor: live.sessionId,
          kind: "session.compact",
          decision: "started",
          refs: { trigger },
        });
      },
      compacted: (summary) => {
        updateSession(this.#o.db, live.sessionId, { rollingSummary: summary.slice(0, 4000) });
      },
      subagentStarted: () => {
        live.subagents++;
      },
      subagentStopped: () => {
        live.subagents = Math.max(0, live.subagents - 1);
      },
    };
  }

  /**
   * §2.8: a tool call whose arguments name a known service gets the hint with its result, once per service
   * per session; never for the lookup itself or FUSHI's own sends.
   */
  #toolHints(live: Live, ran: { name: string; input: unknown }): string[] {
    const services = this.#o.services;
    // §2.8: the hints come with the service index, for the profiles offered `service_lookup`.
    if (!services || !offers(live.profile, "service_lookup") || HINTLESS_TOOLS.has(ran.name)) return [];
    try {
      const row = this.#row(live.sessionId);
      const text = typeof ran.input === "string" ? ran.input : (JSON.stringify(ran.input ?? null) ?? "");
      return services.hints(live.sessionId, live.profile, row.chatId, text.slice(0, 64 * 1024));
    } catch {
      return [];
    }
  }

  #card(sessionId: string): string {
    const row = this.#row(sessionId);
    const info = this.#o.chatInfo?.(row.chatId) ?? {};
    const audience = othersAsk(profileDef(row.profile))
      ? `everyone in ${info.name ? `"${info.name}"` : row.chatId}${info.members === undefined ? "" : `, ${info.members} members`}`
      : "the owner only";
    const knowledge = this.#o.knowledge?.cardLine(sessionId);
    // Safeguards §5: the questions it asked the researcher, against the caps.
    const research = offers(row.profile, "research") ? this.#o.research?.cardLine?.(sessionId) : undefined;
    const extra = [
      ...(knowledge ? [knowledge] : []),
      ...(research ? [research] : []),
      ...(profileDef(row.profile).kind === "coding" ? (this.#o.coding?.cardLines(sessionId) ?? []) : []),
    ];
    return cardFromRegistry(this.#o.db, row, {
      audience,
      ...(info.name ? { chatName: info.name } : {}),
      ...(extra.length > 0 ? { extraLines: extra } : {}),
    });
  }

  /** The running turn as the scheduler's tools see it (T13). */
  #scheduleCtx(live: Live, row: SessionRow): ScheduleContext {
    const last = live.turn?.messages.at(-1);
    return {
      sessionId: row.sessionId,
      episodeId: row.episodeId,
      chatId: row.chatId,
      profile: row.profile,
      chatKind: last?.chatKind ?? (inGroup(profileDef(row.profile)) ? "group" : "dm"),
      ownerInstruction: live.turn?.out.info.ownerInstruction === true,
      ...(last?.messageId ? { messageId: last.messageId } : {}),
      ...(last && last.scheduled === undefined && !last.alert ? { sender: last.sender } : {}),
      outside: live.integrity.outside,
      ...(live.integrity.sources[0] ? { outsideSource: live.integrity.sources[0] } : {}),
      ...(live.job ? { job: live.job } : {}),
    };
  }

  /**
   * A turn begins with `incoming`. Each message a person (or an alert) sent keeps a durable row held by the
   * turn until it ends (Q2): its queued row (`queueIds`, from `#drain`) or a new one with the reason `taken`.
   * A scheduled turn's text (T13) gets none: the scheduler fails a run a dead fushid left, never redoes it.
   * `again`: the same turn starting over (a resume that failed), its rows already held. `adopt` (G4): the
   * CLI is already working on these messages (follow-ups it took after fushid's turn ended), so nothing is
   * pushed.
   */
  #beginTurn(
    row: SessionRow,
    incoming: ComposedTurn[],
    o: {
      queueIds?: ReadonlyArray<number | undefined>;
      notes?: readonly string[];
      again?: string;
      adopt?: boolean;
    } = {},
  ): void {
    const live = this.#makeLive(row);
    this.#readyForTurn(live, row, o.notes);
    // Quote chains: what the session already has (and everything older) is left out.
    const messages = incoming.map((m) =>
      m.quoteChain ? { ...m, quoteChain: unseen(this.#o, live, row, m.quoteChain) } : m,
    );
    const wasOutside = live.integrity.outside;
    for (const m of messages) takeIn(this.#o, live, m);
    const { notes, card } = this.#turnNotes(live, row, messages);
    const render = (media?: ReadonlyMap<string, string>) =>
      renderTurn(messages, {
        dial: row.dial ?? "relaxed",
        ...(this.#o.voiceOff?.() ? { voiceOff: true } : {}),
        notes,
        ...(card ? { card } : {}),
        ...(media ? { media } : {}),
      });
    const images = this.#o.images ? turnImages(messages) : [];
    const stickers = this.#o.stickers ? turnStickers(messages) : [];
    const out = this.#turnOut(row, messages);
    const turnId = o.again ?? nextTurnId(this.#o.db, row.sessionId);
    const turn = this.#newTurn(live, row, turnId, messages, out, images.length > 0 || stickers.length > 0);
    // Safeguards §4 step 4: the turn's own messages marked the session (its process opens in the variant).
    if (!wasOutside && live.integrity.outside) this.#marked(live);
    const at = this.#now().toISOString();
    // Without images or stickers the turn's text goes in at once; with them it goes in once they are read
    // (bounded).
    const text = o.adopt || images.length > 0 || stickers.length > 0 ? undefined : render();
    this.#o.hub.transaction((emit) => {
      if (o.again === undefined) takeRows(this.#o, this.#clock, row, turnId, incoming, o.queueIds ?? []);
      const after = updateSession(this.#o.db, row.sessionId, {
        status: "active",
        turn: "thinking",
        lastActivityAt: at,
        outsideContent: live.integrity.outside,
        outsideSources: live.integrity.sources,
        ...(live.integrity.kinds ? { outsideKinds: live.integrity.kinds } : {}),
      });
      if (text !== undefined) this.#entry(emit, live, "user", text);
      emit("session.updated", { session: summaryOf(after) });
    });
    if (o.adopt) {
      // The CLI is already on it: nothing goes in; the turn ends at its idle like any other.
      delete turn.pending;
      return;
    }
    this.#feedTurn(live, row, turn, messages, images, stickers, render, text);
  }

  /** A live session about to take a turn: its notes, timers and coding checks, its last turn settled. */
  #readyForTurn(live: Live, row: SessionRow, notes: readonly string[] | undefined): void {
    if (notes) live.notes.push(...notes);
    delete live.adoptable;
    if (live.idleTimer !== undefined) this.#clearTimer(live.idleTimer);
    delete live.idleTimer;
    if (live.coding) {
      // T12 G6: the repo-memory folder as the turn starts; the turn's end diffs it, however it was written.
      // Clean writers step 4: only while the session is clean. A marked one's process writes its held copy,
      // never this folder (its sandbox denies it), and that copy's changes go to the owner's card.
      const held = live.coding.heldMemoryDir;
      if (!live.integrity.outside) {
        live.memSnap = snapshotDir(live.coding.memoryDir);
        delete live.heldSnap;
      } else {
        delete live.memSnap;
        delete live.heldSnap;
        // Its held copy as the turn starts, read where the session can't reach it (a missing or replaced one
        // is made fresh first): what the turn changes there goes to the owner's card.
        if (held !== undefined)
          try {
            seedHeld(held, live.coding.memoryDir);
            live.heldSnap = heldSnapshot(held);
          } catch (err) {
            this.#o.log?.(`session ${row.sessionId}: held memory not read: ${(err as Error).message}`);
          }
      }
      // Q6: docHosts changed since this process started: the next process gets the new network list.
      if (
        live.agent &&
        live.openedHosts !== undefined &&
        live.openedHosts !== openedKey(sandboxHosts(this.#o, this.#home, this.#live, row.sessionId))
      )
        this.#close(live);
      this.#o.coding?.touched?.(row.sessionId);
    }
    void live.lastTurn?.late?.end("ok");
    delete live.lastTurn;
    live.lastUsed = Date.now();
  }

  /** The notes the turn's header carries, and the session card when a compaction left it owed. */
  #turnNotes(
    live: Live,
    row: SessionRow,
    messages: readonly ComposedTurn[],
  ): { notes: string[]; card: string | undefined } {
    // A tidy batch waiting for the owner: this, the owner's next message, applies it ("yes"/"apply") or drops it.
    if (offers(row.profile, "tidy")) {
      const note = this.#o.memory.decideTidy(row.sessionId, {
        fromOwner: messages.every((m) => m.senderIsOwner && m.alert !== true && m.chatKind === "dm"),
        text: messages[0]?.text ?? "",
      });
      if (note) live.notes.push(note);
    }
    // The owner's DM's main conversation (owner decision 2026-12-13): the coding sessions open here, each in
    // its own thread, by label only, told again when the set changes. A message here isn't forwarded to one.
    const coding = this.#codingThreadsNote(live, row);
    if (coding) live.notes.push(coding);
    // Owner decision 2026-12-14: what changed for the groups FUSHI is in since the main conversation's last
    // turn (`noteMain`), fushid's own lines: they don't mark it.
    if (this.#mainNotes.length > 0 && this.#isMainConversation(row))
      live.notes.push(...this.#mainNotes.splice(0));
    const topicNote = this.#o.topics?.turnNote(row.sessionId, row.episodeId, row.profile);
    if (topicNote) {
      live.notes.push(topicNote);
      // Safeguards §4: the note names the topic by its title, which the owner may not have written.
      markCarried(this.#o, live, [this.#o.topics?.noteMark?.(row.episodeId)]);
    }
    // §2.8: where a known service the turn's messages name lives, once per service per session.
    if (this.#o.services && offers(row.profile, "service_lookup"))
      live.notes.push(
        ...this.#o.services.hints(
          row.sessionId,
          row.profile,
          row.chatId,
          messages.map((m) => m.text).join("\n"),
        ),
      );
    this.#upgradeNote(live, row);
    const notes = live.notes.splice(0);
    const card = live.boundaries > live.restored ? this.#card(row.sessionId) : undefined;
    if (card !== undefined) live.restored = live.boundaries;
    return { notes, card };
  }

  /**
   * Owner decision 2026-12-15: a conversation whose turn runs on another release than its last turn did is
   * told so (`upgradeNote`, in place of the plain restart note), once; the release is recorded either way.
   * A new conversation, or one starting over without its context, has nothing from before to doubt.
   */
  #upgradeNote(live: Live, row: SessionRow): void {
    const now = this.#o.version;
    if (now === undefined || live.versionChecked) return;
    live.versionChecked = true;
    const was = sessionVersion(this.#o.db, row.sessionId);
    if (was === now) return;
    setSessionVersion(this.#o.db, row.sessionId, now);
    if (row.sdkSessionId === undefined || live.fresh) return;
    const restart = live.notes.indexOf(RESTARTED_NOTE);
    if (restart >= 0) live.notes.splice(restart, 1);
    live.notes.push(upgradeNote(was, now));
  }

  /** An owner session of the DM's main conversation, not a job run's (owner decision 2026-12-13). */
  #isMainConversation(row: SessionRow): boolean {
    if (row.profile !== "owner" || row.jobId !== undefined) return false;
    return getEpisode(this.#o.db, row.episodeId)?.conversation === "main";
  }

  /**
   * The note naming the coding sessions open in the owner's DM, for its main conversation's turn: when the
   * set changed since the session was last told. Uses only clean, owner-approved brief/worktree titles
   * (`cleanBriefTitle`) — never refreshed `episodes.label` from a marked session.
   */
  #codingThreadsNote(live: Live, row: SessionRow): string | undefined {
    if (!this.#isMainConversation(row)) return undefined;
    const db = this.#o.db;
    const open = db
      .prepare(
        `SELECT e.episode_id, e.label, s.session_id, s.brief_id, s.outside_content
         FROM episodes e
         JOIN sessions s ON s.episode_id = e.episode_id
         WHERE e.chat_id = ? AND e.origin = 'coding' AND e.status = 'open'
           AND s.status IN ('active', 'idle')
         ORDER BY e.created_at`,
      )
      .all(row.chatId) as Array<{
      episode_id: string;
      label: string;
      session_id: string;
      brief_id: string | null;
      outside_content: number;
    }>;
    const key = open.map((e) => e.episode_id).join(",");
    if (key === (live.codingThreads ?? "")) return undefined;
    live.codingThreads = key;
    if (open.length === 0) return undefined;
    const labels = open
      .map((e) => {
        const marked =
          e.outside_content === 1 ||
          sessionMarkNow(db, e.session_id) !== undefined ||
          db
            .prepare("SELECT 1 FROM sessions WHERE episode_id = ? AND outside_content = 1 LIMIT 1")
            .get(e.episode_id) !== undefined;
        const clean = cleanBriefTitle(
          db,
          { origin: "coding", label: e.label },
          { sessionId: e.session_id, briefId: e.brief_id ?? undefined },
          marked,
        );
        if (clean) return `"${clean}"`;
        return e.brief_id ? `brief ${e.brief_id}` : `coding session ${e.session_id}`;
      })
      .join("; ");
    return `coding sessions open in this chat, each in its own thread (labels only): ${labels}. The owner talks to one in its thread; nothing said here is forwarded to it. If a message here is meant for one (an answer to its question, an instruction for it), say in one line that it belongs in that session's thread, and don't act on it for them.`;
  }

  /** The turn's reply path (T9): its target and asker, and whether its last message is the owner's own. */
  #turnOut(row: SessionRow, messages: readonly ComposedTurn[]): TurnOut {
    const last = messages.at(-1);
    // Threads of the owner's DM (owner decision 2026-12-13): a thread conversation's sends go in its thread,
    // to the turn's message, or (a follow-up firing, which has none) to the thread's first message; a coding
    // session's or a job run's go in its own thread, to its root (its first message).
    const ep = getEpisode(this.#o.db, row.episodeId);
    const dm = !inGroup(profileDef(row.profile));
    const conversationThread = dm && ep?.conversation === "thread";
    const sideThread =
      dm &&
      (row.profile === "coding" ||
        row.jobId !== undefined ||
        ep?.origin === "coding" ||
        ep?.origin === "job");
    const rootOf = () => getEpisode(this.#o.db, row.episodeId)?.rootMessageId;
    const threadless = () => getEpisode(this.#o.db, row.episodeId)?.threadlessAt !== undefined;
    const thread =
      conversationThread || sideThread
        ? { root: rootOf, threadless, ...(conversationThread ? { toLatest: true } : {}) }
        : undefined;
    const replyTo = last?.messageId ?? (conversationThread ? ep?.rootMessageId : undefined);
    return this.#replies.turn({
      sessionId: row.sessionId,
      episodeId: row.episodeId,
      chatId: row.chatId,
      profile: row.profile,
      dial: row.dial ?? "relaxed",
      voiceOff: this.#o.voiceOff?.() === true,
      ...(replyTo ? { replyTo } : {}),
      ...(thread ? { thread } : {}),
      // The asker: the sender, where anyone in the chat may ask (in the owner's sessions it is the owner).
      ...(othersAsk(profileDef(row.profile)) && last && !last.alert && last.sender !== "fushid"
        ? { asker: last.sender }
        : {}),
      ownerInstruction: last?.senderIsOwner === true && last.alert !== true && last.scheduled === undefined,
      question: last !== undefined && /[?？]\s*$/.test(last.text),
      // Read at each send: the mark can rise during the turn (safeguards §3, link previews).
      outside: () =>
        this.#live.get(row.sessionId)?.integrity.outside ??
        getSession(this.#o.db, row.sessionId)?.outsideContent ??
        true,
      outsideSource: () =>
        this.#live.get(row.sessionId)?.integrity.sources[0] ??
        getSession(this.#o.db, row.sessionId)?.outsideSources[0],
      // Safeguards §2.5: the links a marked session's DM reply may keep (what the conversation knows).
      readUrls: () => this.#links.keys(row.sessionId),
      // Owner decision 2026-12-14: under keep a post goes on the owner's card, never refused for the mark.
      ...(postsOnCardFor(this.#o, row, this.#live.get(row.sessionId)?.job) ? { postsOnCard: true } : {}),
      ...(last?.scheduled
        ? {
            scheduled: {
              kind: last.scheduled.kind,
              ownerSetUp: last.scheduled.ownerSetUp,
              hold: last.scheduled.kind === "job",
            },
          }
        : {}),
    });
  }

  /** The turn itself: its time limit, the follow-ups' deadline (Q3), its reply segments and progress card. */
  #newTurn(
    live: Live,
    row: SessionRow,
    turnId: string,
    messages: ComposedTurn[],
    out: TurnOut,
    pending: boolean,
  ): Turn {
    const limit = this.#turnLimit(live);
    live.turn = {
      id: turnId,
      messages,
      followups: [],
      next: 0,
      approvals: new Set(),
      began: Date.now(),
      timer: this.#setTimer(() => this.#timeLimit(live), this.#turnLimit(live)),
      out,
      blocks: new Map(),
      replies_: [],
      toolUses: new Map(),
      workTools: 0,
      tools: new AbortController(),
      sending: 0,
      historyRead: 0,
      imagesViewed: 0,
      since: Math.min(arrivedAt(messages) ?? Number.POSITIVE_INFINITY, this.#now().getTime()),
      ...(pending ? { pending: true } : {}),
    };
    const turn = live.turn;
    // A coding turn's summary counts the commits made since its tree's HEAD now.
    const head = live.coding ? readHead(live.coding.worktree) : undefined;
    if (head) turn.headAt = head;
    // Q3: follow-ups join only while enough of the turn's time limit is left (the limit isn't extended).
    const margin = inGroup(profileDef(row.profile))
      ? FOLLOWUP_TIME_LEFT_MS.group
      : FOLLOWUP_TIME_LEFT_MS.other;
    turn.lateTimer = this.#setTimer(
      () => {
        turn.late = true;
      },
      Math.max(0, limit - margin),
    );
    out.segments = {
      before: () => this.#segmentEnds(live, turn),
      after: () => this.#segmentStarts(live, turn),
    };
    const progress = progressFor(this.#o, this.#clock, out, messages, arrivedAt(messages));
    if (progress) {
      turn.progress = progress;
      turn.firstCard = progress;
    }
    this.#activityChanged();
    return turn;
  }

  /**
   * The turn's input: its process opened if none is warm, then its text pushed at once, or once its images
   * and stickers are read.
   */
  #feedTurn(
    live: Live,
    row: SessionRow,
    turn: Turn,
    messages: readonly ComposedTurn[],
    images: ReadonlyArray<{ ref: string; message: ComposedTurn }>,
    stickers: readonly string[],
    render: (media?: ReadonlyMap<string, string>) => string,
    text: string | undefined,
  ): void {
    // Safeguards §4 step 4: the turn's messages marked the session while its warm process was opened clean;
    // nothing of the turn is in it yet, so it closes, and the turn resumes in the tainted variant.
    if (this.#inWindow(live)) {
      this.#close(live, true);
      // The new process has the session's state now: nothing more to close after the turn.
      live.closeAfterTurn = false;
    }
    if (!live.agent) {
      this.#open(live, row, live.fresh ? undefined : row.sdkSessionId);
      live.fresh = false;
    }
    const push = (content: TurnContent) => {
      live.input?.push({
        content,
        ...(clientComposed(row.profile, messages) ? { clientComposed: true as const } : {}),
      });
    };
    if (text !== undefined) {
      push(text);
      return;
    }
    void Promise.all([
      readTurnImages(this.#o, row, images),
      stickers.length > 0 && this.#o.stickers
        ? this.#o.stickers.render(stickers, row.chatId).catch(() => new Map<string, string>())
        : Promise.resolve(new Map<string, string>()),
    ]).then(([{ media, attached }, shown]) => {
      for (const [ref, line] of shown) media.set(ref, line);
      // A stop, a kill or the time limit ended the turn while its images were read: nothing goes in.
      if (live.turn !== turn || turn.interrupted || !live.input || live.input.closed) return;
      delete turn.pending;
      const full = render(media);
      this.#o.hub.transaction((emit) => this.#entry(emit, live, "user", full));
      push(turnContent(full, attached));
    });
  }

  // ---- Follow-ups (docs/m0/walkthroughs/followups.md) ----

  /** A main-thread tool hook: the eval replay's delivery point (G9), then the release. Never throws. */
  async #hookPause(live: Live): Promise<void> {
    try {
      await this.#o.toolHook?.(live.sessionId);
    } catch (err) {
      this.#o.log?.(`session ${live.sessionId}: tool hook: ${(err as Error).message}`);
    }
    try {
      await this.#release(live);
    } catch (err) {
      this.#o.log?.(`session ${live.sessionId}: follow-ups not released: ${(err as Error).message}`);
    }
  }

  /**
   * Releases the turn's waiting follow-ups whose input is ready (§2.2): each row taken by the turn with its
   * uuid, marked (G11), shown in the transcript, pushed into the input (`priority: "next"`), and the turn's
   * reply path grown (§2.5). Waits for the runtime to take them, at most FOLLOWUP_PULL_WAIT_MS.
   */
  async #release(live: Live): Promise<void> {
    const t = live.turn;
    const input = live.input;
    if (!t || t.interrupted || !input || input.closed) return;
    // A call waiting on the owner's card (owner decision 2026-12-13): the card stays until the owner taps it
    // or it expires, and a message for the turn waits until then; the hook that answers the call releases it.
    if (t.approvals.size > 0) return;
    const ready = t.followups.filter((f) => f.state === "waiting" && f.content !== undefined);
    if (ready.length === 0) return;
    const row = getSession(this.#o.db, live.sessionId);
    if (!row) return;
    const pulls: Array<Promise<void>> = [];
    for (const f of ready) {
      const m = f.message;
      if (!takeFollowup(this.#o.db, f.queueId, t.id, f.uuid, this.#now())) {
        // A stop or a kill moved its row meanwhile: it isn't this turn's anymore.
        t.followups.splice(t.followups.indexOf(f), 1);
        continue;
      }
      const wasOutside = live.integrity.outside;
      takeIn(this.#o, live, m);
      if (!wasOutside && live.integrity.outside) this.#marked(live);
      f.state = "taken";
      f.takenAt = Date.now();
      t.messages.push(m);
      t.out.takeFollowup({
        ...(m.messageId ? { replyTo: m.messageId } : {}),
        ...(othersAsk(profileDef(row.profile)) && !m.alert && m.sender !== "fushid"
          ? { asker: m.sender }
          : {}),
        ownerInstruction: m.senderIsOwner === true && m.alert !== true && m.scheduled === undefined,
        question: /[?？]\s*$/.test(m.text),
      });
      this.#o.hub.transaction((emit) => {
        const after = updateSession(this.#o.db, live.sessionId, {
          outsideContent: live.integrity.outside,
          outsideSources: live.integrity.sources,
          ...(live.integrity.kinds ? { outsideKinds: live.integrity.kinds } : {}),
        });
        this.#entry(emit, live, "user", f.text ?? "");
        if (after.outsideContent !== row.outsideContent)
          emit("session.updated", { session: summaryOf(after) });
      });
      pulls.push(
        new Promise<void>((resolve) => {
          input.push(
            {
              content: f.content as TurnContent,
              uuid: f.uuid,
              priority: "next",
              ...(clientComposed(row.profile, [m]) ? { clientComposed: true as const } : {}),
            },
            () => {
              f.pulled = true;
              resolve();
            },
          );
        }),
      );
    }
    if (pulls.length === 0) return;
    let timer: unknown;
    await Promise.race([
      Promise.all(pulls),
      new Promise<void>((resolve) => {
        timer = this.#setTimer(resolve, FOLLOWUP_PULL_WAIT_MS);
      }),
    ]);
    this.#clearTimer(timer);
  }

  /** G4: the CLI works with no fushid turn while the last turn's follow-ups were never confirmed read. */
  #adopt(live: Live): boolean {
    const fs = live.adoptable;
    if (!fs || fs.length === 0 || live.turn) return false;
    const row = getSession(this.#o.db, live.sessionId);
    if (!row || row.status === "stopped" || row.status === "closed" || isStopped(this.#o.db)) return false;
    delete live.adoptable;
    this.#beginTurn(
      row,
      fs.map((f) => f.message),
      { adopt: true },
    );
    const t = live.turn as Turn | undefined;
    if (t)
      for (const f of fs) {
        t.followups.push({ ...f, state: "seen" });
        auditFollowup(this.#o, live, t, f, "adopted");
      }
    return t !== undefined;
  }

  async #consume(live: Live, agent: RuntimeSession): Promise<void> {
    let failure: string | undefined;
    try {
      for await (const ev of agent) {
        // A process replaced by a new one (the restart at the mark): what it still says is no turn's.
        if (live.agent !== undefined && live.agent !== agent) break;
        this.#onEvent(live, ev);
      }
    } catch (err) {
      failure = (err as Error).message;
    }
    if (live.agent !== agent) return;
    delete live.agent;
    live.input?.close();
    delete live.input;
    delete live.child;
    live.tasks.clear();
    delete live.bgBash;
    // The process ended on its own (it exited or crashed): what its commands left goes with it (h1).
    const run = live.run;
    delete live.run;
    run?.end();
    if (run) this.#endRun(live, run);
    try {
      updateSession(this.#o.db, live.sessionId, { cliPgid: null });
    } catch {}
    // A resume that never started (its transcript is gone): once, fresh from the summary and the card.
    if (live.usedResume && !live.initSeen && !live.resumeRetried && live.turn && !live.turn.interrupted) {
      live.resumeRetried = true;
      this.#o.audit.write({
        actor: live.sessionId,
        kind: "session.resume_failed",
        decision: "fresh",
        ...(failure ? { reason: failure.slice(0, 300) } : {}),
      });
      const row = this.#row(live.sessionId);
      const turn = live.turn;
      this.#clearTimer(turn.timer);
      void turn.progress?.close("stopped");
      delete live.turn;
      this.#o.log?.(
        `session ${live.sessionId}: its conversation ${live.usedResume} couldn't be resumed${failure ? ` (${failure.slice(0, 200)})` : ""}: started fresh, the turn's messages given again`,
      );
      // The model is told, so it doesn't act as if it remembered (nothing is lost silently).
      live.notes.push(
        "this conversation's earlier context couldn't be restored (its runtime transcript is gone), so this is a fresh start: say so if the owner refers to something you can't see, and ask",
      );
      if (row.rollingSummary)
        live.notes.push(`what this thread knew before (summary): ${row.rollingSummary.slice(0, 2000)}`);
      live.boundaries = live.restored + 1; // the card goes into the first turn as well
      live.fresh = true;
      this.#beginTurn(row, turn.messages, { again: turn.id });
      return;
    }
    if (live.turn)
      this.#endTurn(live, {
        ok: false,
        error: live.turn.interrupted ?? failure ?? "the session process ended",
      });
  }

  #onEvent(live: Live, ev: RuntimeEvent): void {
    // G4: the CLI works on follow-ups the last turn released after fushid ended it: a turn for them.
    if (!live.turn && (ev.kind === "message_start" || ev.kind === "assistant") && this.#adopt(live)) {
      this.#onEvent(live, ev);
      return;
    }
    const t = live.turn;
    // A held turn hears from the CLI: not quiet (its continuation runs).
    if (t?.quietTimer !== undefined) this.#armQuiet(live, t);
    switch (ev.kind) {
      case "task_started":
      case "task_updated":
      case "task_ended":
      case "background_tasks":
      case "state":
        this.#onTask(live, ev);
        return;
      case "started": {
        live.initSeen = true;
        const row = getSession(this.#o.db, live.sessionId);
        if (row && row.sdkSessionId !== ev.ref)
          updateSession(this.#o.db, live.sessionId, { sdkSessionId: ev.ref });
        return;
      }
      case "compaction":
        live.boundaries++;
        this.#o.hub.transaction((emit) =>
          this.#entry(
            emit,
            live,
            "tool",
            `context compacted (${ev.tokensBefore} tokens before)`,
            "compaction",
          ),
        );
        return;
      case "message_start":
      case "tool_call_start":
      case "text_delta":
      case "tool_input_delta":
        if (t) {
          if (ev.kind === "message_start") this.#modelTurn(live, t);
          onStreamEvent(this.#deltas, live, t, ev);
        }
        return;
      case "assistant": {
        if (!t) return;
        this.#modelTurn(live, t);
        // An API error the CLI answered with (`authentication_failed`, `billing_error`, …): the turn's result
        // is then an error, and fushid says which in the chat (live bug: "Not logged in" went unseen).
        if (ev.apiError) t.apiError = ev.apiError;
        for (const part of ev.parts) {
          if (part.kind === "text") {
            const entryId = t.assistant?.entryId;
            this.#o.hub.transaction((emit) =>
              this.#entry(emit, live, "assistant", part.text, undefined, entryId),
            );
            if (entryId) this.#deltas.end(live.sessionId, entryId);
            delete t.assistant;
          } else {
            t.toolUses.set(part.id, { name: part.name, input: part.input, startedAt: this.#now().getTime() });
            const label =
              part.name !== mcpName("reply") && !isBookkeeping(part.name)
                ? describeToolCall(part.name, part.input)?.label
                : undefined;
            if (label) t.lastStep = label;
            // FUSHI's bookkeeping never counts as work for a card (it stays in the transcript and audit log).
            if (part.name !== mcpName("reply") && !isBookkeeping(part.name) && t.progress) {
              const step = progressStep(part.name, part.input);
              if (step) t.progress.step(step.step, step.tally);
              else t.progress.activity(activityLine(part.name, part.input));
            }
          }
        }
        return;
      }
      case "tool_results": {
        if (!t) return;
        for (const result of ev.results) {
          if (!t.results) t.results = new Set();
          t.results.add(result.toolCallId);
          const use = t.toolUses.get(result.toolCallId);
          const name = use?.name ?? "tool";
          if (use && (!name.startsWith("mcp__") || live.server.manifestTools.has(name))) t.workTools++;
          const reply =
            name === mcpName("reply")
              ? t.replies_.find((r) => r.entryId === `${live.sessionId}:tool:${result.toolCallId}`)
              : undefined;
          const text = `${inputSummary(use?.input)}\n${resultText(result.content)}`.trim();
          // The sanitised step, as a card would name it: the console's step log (`TranscriptEntry.step`).
          const step = use ? describeToolCall(name, use.input)?.label : undefined;
          this.#o.hub.transaction((emit) =>
            this.#entry(emit, live, "tool", text, name, reply?.entryId, step),
          );
        }
        // A follow-up the runtime took goes to the model with the next tool result (probe 2).
        for (const f of t.followups) if (f.state === "taken" && f.pulled) f.afterResult = true;
        return;
      }
      case "turn_end": {
        if (!t) return;
        if (ev.costUsd !== undefined) t.costUsd = ev.costUsd;
        // The result lists every message its turn folded in: a follow-up named there was read.
        if (ev.consumed) {
          t.consumed = new Set(ev.consumed);
          for (const f of t.followups)
            if (t.consumed.has(f.uuid)) seenFollowup(this.#o, this.#clock, live, t, f);
        }
        const outcome: TurnOutcome =
          ev.outcome === "ok"
            ? { ok: true }
            : {
                ok: false,
                error:
                  ev.outcome === "api_error" ? (ev.text ?? t.apiError ?? "API error") : (ev.text ?? "error"),
              };
        // An interrupted turn ends on its result, whatever still runs (the stop stopped it).
        if (t.interrupted) this.#endTurn(live, outcome);
        else if (outcome.ok && this.#unsentAnswer(live, t, ev.text ?? "")) return;
        else {
          t.held = outcome;
          this.#settle(live, t, "result");
        }
        return;
      }
      case "other":
        return;
    }
  }

  /** The model starts a message: follow-ups it was handed with the last tool result are read now (§2.2). */
  #modelTurn(live: Live, t: Turn): void {
    for (const f of t.followups)
      if (f.state === "taken" && f.afterResult) seenFollowup(this.#o, this.#clock, live, t, f);
  }

  /**
   * A turn that ended with text but sent nothing to the chat: fushid never posts that text (it may be a
   * private note), so once per turn it tells the session nobody saw it and the turn goes on; the session
   * decides whether to `reply`. Not for job runs (their replies are held by design) or a turn that may no
   * longer send. True when the session was told.
   */
  #unsentAnswer(live: Live, t: Turn, finalText: string): boolean {
    const text = finalText.trim();
    // A reply sent or edited this turn (`lastText` is per turn) counts as an answer.
    const answered = t.out.messages > 0 || t.out.lastText !== "";
    if (t.nudged || text === "" || answered || t.out.info.scheduled) return false;
    if (!t.out.canSend() || !live.input || live.input.closed) return false;
    t.nudged = true;
    this.#o.audit.write({ actor: live.sessionId, kind: "session.unsent", decision: "nudged" });
    live.input.push({ content: UNSENT_NUDGE });
    return true;
  }

  /**
   * The CLI's task bookkeeping: background subagents, background Bash and other tasks that keep running
   * after the turn's `result`, and its session state.
   */
  #onTask(
    live: Live,
    ev: Extract<
      RuntimeEvent,
      { kind: "task_started" | "task_updated" | "task_ended" | "background_tasks" | "state" }
    >,
  ): void {
    const t = live.turn;
    const nowMs = this.#now().getTime();
    const stepOf = (toolUseId: string | undefined): string | undefined => {
      if (!toolUseId || !t) return undefined;
      const use = t.toolUses.get(toolUseId);
      return use ? describeToolCall(use.name, use.input)?.label : undefined;
    };
    switch (ev.kind) {
      case "task_started":
        if (!ev.ambient) {
          const step = stepOf(ev.toolUseId);
          live.tasks.set(ev.taskId, {
            description: ev.description,
            background: ev.background,
            startedAt: nowMs,
            ...(step ? { step } : {}),
          });
        }
        linkBgBashTask(live, ev.taskId, ev.toolUseId, ev.taskType);
        break;
      case "task_updated": {
        if (ev.ended) {
          live.tasks.delete(ev.taskId);
          break;
        }
        const task = live.tasks.get(ev.taskId);
        if (ev.background === true) {
          if (task) task.background = true;
          else {
            live.tasks.set(ev.taskId, {
              description: ev.description ?? "",
              background: true,
              startedAt: nowMs,
            });
          }
        }
        break;
      }
      case "task_ended": {
        linkBgBashTask(live, ev.taskId, ev.toolUseId, undefined, ev.outputFile);
        const task = live.tasks.get(ev.taskId);
        live.tasks.delete(ev.taskId);
        if (task && !ev.ambient)
          this.#o.hub.transaction((emit) =>
            this.#entry(emit, live, "tool", `background task ${ev.status}: ${task.description}`, "fushid"),
          );
        break;
      }
      case "background_tasks": {
        // The level signal: the background set is exactly this (foreground tasks stay as they are).
        const now = new Map(ev.tasks.map((x) => [x.taskId, x]));
        for (const [id, task] of live.tasks) if (task.background && !now.has(id)) live.tasks.delete(id);
        for (const [id, x] of now) {
          const task = live.tasks.get(id);
          if (task) task.background = true;
          else live.tasks.set(id, { description: x.description, background: true, startedAt: nowMs });
        }
        break;
      }
      case "state":
        live.state = ev.state;
        break;
    }
    if (t?.held) this.#settle(live, t, ev.kind === "state" ? "state" : "task");
  }

  /**
   * A turn whose result came in: it ends on a result, or the CLI's `idle`, with no background work left
   * (with session state reported, a result while the CLI is still running waits for its `idle`). Until
   * then it stays working, its progress card and the controls card with it. The last background task
   * settling doesn't end it: the CLI wakes the session with the task's notification and that
   * continuation (which may reply) ends with a result of its own; HELD_QUIET_MS without a word ends it.
   */
  #settle(live: Live, t: Turn, via: "result" | "state" | "task"): void {
    if (live.turn !== t || !t.held || t.interrupted) return;
    const running = backgroundCount(live);
    const cliDone =
      via === "result"
        ? live.state === undefined || live.state === "idle"
        : via === "state" && live.state === "idle";
    if (running === 0 && cliDone) {
      this.#endTurn(live, t.held);
      return;
    }
    if (running > 0 && t.heldAt === undefined) {
      // The background phase: the turn's own time limit gives way to the background limit's notice.
      t.heldAt = this.#now().getTime();
      this.#clearTimer(t.timer);
      t.bgTimer = this.#setTimer(
        () => this.#backgroundLimit(live, t),
        this.#o.persona.sessions.backgroundLimitMinutes * 60_000,
      );
      this.#o.audit.write({
        actor: live.sessionId,
        kind: "session.background",
        decision: "held",
        refs: { tasks: running },
      });
      t.progress?.activity("working in the background…");
      this.#activityChanged();
    }
    if (running === 0) this.#armQuiet(live, t);
    else if (t.quietTimer !== undefined) {
      this.#clearTimer(t.quietTimer);
      delete t.quietTimer;
    }
  }

  /** Nothing runs and the CLI hasn't ended the turn: after HELD_QUIET_MS with no word from it, it ends. */
  #armQuiet(live: Live, t: Turn): void {
    if (t.quietTimer !== undefined) this.#clearTimer(t.quietTimer);
    t.quietTimer = this.#setTimer(() => {
      delete t.quietTimer;
      if (live.turn !== t || !t.held || t.interrupted || backgroundCount(live) > 0) return;
      this.#o.log?.(`session ${live.sessionId}: no word from the CLI after its background work; turn ended`);
      this.#endTurn(live, t.held);
    }, HELD_QUIET_MS);
  }

  /**
   * Background work outlived `sessions.backgroundLimitMinutes`: the asker is told once, the turn stays
   * working (the controls card shows it), and the turn's own time limit runs again from now as the ceiling.
   */
  #backgroundLimit(live: Live, t: Turn): void {
    delete t.bgTimer;
    if (live.turn !== t || t.interrupted || t.bgNoticeSent) return;
    t.bgNoticeSent = true;
    const info = t.out.info;
    void t.out.line(fixedText("background"), {
      ...(info.replyTo ? { replyTo: info.replyTo } : {}),
      ...(info.asker ? { mention: info.asker } : {}),
    });
    this.#o.audit.write({
      actor: live.sessionId,
      kind: "session.background",
      decision: "limit",
      refs: { tasks: backgroundCount(live), minutes: this.#o.persona.sessions.backgroundLimitMinutes },
    });
    t.timer = this.#setTimer(() => this.#timeLimit(live), this.#turnLimit(live));
    this.#activityChanged();
  }

  /** Manifest calls and subagents running, and background tasks besides (a stop's `toolsKilled`). */
  #toolsRunning(live: Live): number {
    return live.runningTools + Math.max(live.subagents, backgroundCount(live));
  }

  /** Stops the CLI's tasks (background subagents, Bash…); how many there were. */
  #stopTasks(live: Live): number {
    const ids = [...live.tasks.keys()];
    live.tasks.clear();
    const agent = live.agent;
    for (const id of ids) {
      try {
        agent?.stopTask(id).catch(() => {});
      } catch {}
    }
    return ids.length;
  }

  /**
   * The `reply` tool: every reply goes through the reply path as a fresh message (checks, outbox,
   * idempotency). A reply that goes out splits the progress card (`#segmentEnds`, `#segmentStarts`).
   */
  async #reply(live: Live, args: ReplyRequest): Promise<ReplyOutcome> {
    const t = live.turn;
    if (!t) return this.#lateReply(live, args);
    const text = args.text ?? "";
    for (const r of t.replies_)
      if (!r.done && r.stream.text !== "" && text.startsWith(r.stream.text)) r.done = true;
    const r = await t.out.reply(args);
    if (r.ok && r.messageId) see(live, [r.messageId]);
    return r;
  }

  /**
   * A `reply` after fushid ended the session's turn (the session went on: a continuation the CLI ran
   * after background work). From the same live session to the same chat it goes out through the normal
   * reply path and its checks, with the ended turn's info; audited `reply.late`. One that can't go out is
   * audited with the reason and the owner is told in a short note: it is never dropped silently.
   */
  async #lateReply(live: Live, args: ReplyRequest): Promise<ReplyOutcome> {
    const last = live.lastTurn;
    const row = getSession(this.#o.db, live.sessionId);
    const why =
      this.#live.get(live.sessionId) !== live || live.agent === undefined
        ? "the session's process ended"
        : !last || !row
          ? "no turn to answer"
          : isStopped(this.#o.db)
            ? "FUSHI is stopped"
            : row.status === "stopped" || row.status === "closed"
              ? `the session was ${row.status}`
              : last.interrupted
                ? "its turn was stopped"
                : row.chatId !== last.info.chatId
                  ? "the session's chat changed"
                  : undefined;
    const refs = { sessionId: live.sessionId, ...(row ? { chatId: row.chatId } : {}) };
    if (why !== undefined || !last) {
      const reason = why ?? "no turn to answer";
      this.#o.audit.write({ actor: live.sessionId, kind: "reply.late", decision: "dropped", reason, refs });
      this.#o.log?.(`session ${live.sessionId}: late reply not delivered: ${reason}`);
      this.#o.notifyOwner?.(
        `A late answer from a session (${row?.label ?? live.sessionId}) couldn't be delivered: ${reason}.`,
      );
      return { ok: false, reason: `not delivered: ${reason}` };
    }
    if (!last.late) last.late = this.#replies.turn(last.info);
    const r = await last.late.reply(args);
    if (r.ok && r.messageId) see(live, [r.messageId]);
    this.#o.audit.write({
      actor: live.sessionId,
      kind: "reply.late",
      decision: r.ok ? "delivered" : "refused",
      ...(r.ok ? {} : { reason: r.reason }),
      refs: { ...refs, ...(r.ok && r.messageId ? { messageId: r.messageId } : {}) },
    });
    return r;
  }

  /**
   * A message answering in the chat is about to go out (it passed the checks): the segment's card is
   * switched off and collapsed first, over its own steps, so the chat reads card → reply. Bounded: past
   * CARD_WAIT_MS, or on a failure, it is logged once and the reply goes out anyway. Work done while the reply
   * is going out shows on no card (it is still in the transcript and the audit log).
   */
  #segmentEnds(live: Live, t: Turn): Promise<void> {
    if (live.turn !== t || t.interrupted) return Promise.resolve();
    t.sending++;
    const card = t.progress;
    delete t.progress;
    return card ? cardWait(this.#o, this.#clock, card.close("done"), "not collapsed") : Promise.resolve();
  }

  /**
   * The reply went out (or failed): what the session does next is a new segment with a card of its own,
   * below the reply, which opens only if that work outlasts the threshold. Not after the turn ended.
   */
  #segmentStarts(live: Live, t: Turn): void {
    if (live.turn !== t) return;
    t.sending = Math.max(0, t.sending - 1);
    if (t.sending > 0 || t.interrupted || t.progress) return;
    const card = progressFor(this.#o, this.#clock, t.out, t.messages);
    if (!card) return;
    if (t.now) card.headline(t.now);
    t.progress = card;
  }

  #setTurn(live: Live, turn: "thinking" | "waiting_approval"): void {
    if (live.turn && live.turn.waiting !== (turn === "waiting_approval")) {
      live.turn.waiting = turn === "waiting_approval";
      this.#activityChanged();
    }
    this.#o.hub.transaction((emit) => {
      const row = getSession(this.#o.db, live.sessionId);
      if (!row || row.turn === turn || row.status === "stopped" || row.status === "closed") return;
      const after = updateSession(this.#o.db, live.sessionId, { turn });
      emit("session.updated", { session: summaryOf(after) });
    });
  }

  /** A turn's wall-clock limit: the profile's, or a job run's own budget (T13). */
  #turnLimit(live: Live): number {
    return live.job ? live.job.minutes * 60_000 : profileDef(live.profile).model.turnLimitMs;
  }

  /**
   * The turn's time limit: an interrupt that keeps the reply held past the limit (owner decision
   * 2026-11-17). At the turn's end the card collapses, the held reply goes out, then fushid's line
   * (`#lastBeat`), in that order and once.
   */
  #timeLimit(live: Live): void {
    if (!live.turn) return;
    live.turn.stopLine = fixedText("timeLimit");
    this.#interrupt(live, "stopped: time limit", false);
  }

  /**
   * Interrupts the running turn; after the grace without a `result`, closes the process and SIGKILLs the
   * group. A turn with follow-ups the session hasn't read is closed after it too (G5): the CLI would run one
   * it still holds as soon as the interrupt lands (probe 2).
   */
  #interrupt(live: Live, why: string, close: boolean, kind: InterruptKind = "other"): void {
    const t = live.turn;
    // Its background work stops with it, and the process goes after the turn: nothing outlives a stop.
    const tasks = this.#stopTasks(live);
    if (close || tasks > 0) live.closeAfterTurn = true;
    if (!t) {
      if (close || tasks > 0) this.#close(live);
      return;
    }
    if (t.interrupted) return;
    t.interrupted = why;
    t.interruptKind = kind;
    // A clean shutdown's turn keeps its rows from the moment it is cut (§2.9): even if the shutdown then
    // misses its deadline, they come back uncounted.
    if (kind === "shutdown") holdTakenAtShutdown(this.#o.db, t.id, this.#now(), live.job !== undefined);
    if (t.followups.some((f) => f.state === "taken")) live.closeAfterTurn = true;
    t.out.interrupt({ keepHeld: t.stopLine !== undefined });
    t.tools.abort();
    for (const r of t.replies_) r.done = true;
    // Stopped: the progress card is switched off and collapsed at once (`✗ Stopped`) with the turn's line;
    // nothing more is shown.
    const card = t.progress;
    void card?.close("stopped", turnLine(this.#o, this.#clock, live, t, card));
    this.#o.hub.transaction((emit) => {
      // A call with no result when the interrupt lands is recorded as cut (G10): the resume note lists it.
      for (const [id, use] of t.toolUses) {
        if (t.results?.has(id) || use.name === mcpName("reply") || isBookkeeping(use.name)) continue;
        const step = describeToolCall(use.name, use.input)?.label ?? use.name;
        this.#entry(emit, live, "tool", `cut: ${step} (no result: ${why})`, use.name, undefined, step);
      }
      this.#entry(emit, live, "tool", `interrupted: ${why}`, "fushid");
    });
    // Its images are still being read, so the CLI has nothing to interrupt: the turn ends here.
    if (t.pending) {
      this.#endTurn(live, { ok: false, error: why });
      return;
    }
    const receipt = live.agent?.interrupt();
    if (receipt)
      receipt.then(
        (r: InterruptReceipt | undefined) => {
          if (live.turn === t) t.receipt = r ? r.stillQueued : null;
        },
        () => {},
      );
    t.graceTimer = this.#setTimer(() => {
      if (live.turn !== t) return;
      this.#endTurn(live, { ok: false, error: why });
      this.#close(live, true);
    }, this.#o.interruptGraceMs ?? INTERRUPT_GRACE_MS);
  }

  #close(live: Live, hard = false): void {
    if (live.idleTimer !== undefined) this.#clearTimer(live.idleTimer);
    delete live.idleTimer;
    void live.lastTurn?.late?.end("ok");
    const agent = live.agent;
    const child = live.child;
    // Every path that ends a session's process comes here (a stop, the kill switch, a kill, an episode's
    // close, the time limit's grace, a shutdown, the restart at the mark). The CLI starts each Bash command
    // in a process group of its own, so the commands under it are listed now, while they are still its
    // descendants, and killed with it: none outlives its session (../process/tree.ts).
    // Paused while it is listed, so it starts nothing new meanwhile; a soft close resumes it to finish.
    const paused = signal(child?.pid, "SIGSTOP");
    // An approved command that outlives the session (decision 10), still running under it, stays.
    const approved = live.run?.approvedGroups() ?? [];
    const found = sparingApproved(under(child?.pid, this.#o.log), approved, this.#o.log);
    // What its commands left outside the tree goes too (h1): what carries the run's tag, and the groups
    // recorded at each command's gate, with those just listed (../process/tree.ts `RunProcesses`).
    const run = live.run;
    delete live.run;
    run?.record(found.groups);
    run?.end();
    delete live.agent;
    delete live.proc;
    live.input?.close();
    delete live.input;
    if (hard) {
      agent?.close();
      child?.kill("SIGKILL");
      killListed(found);
      if (run) this.#endRun(live, run);
    } else {
      // A soft close lets the CLI finish its transcript: its commands' own groups go now, and what they
      // left, the CLI's group after the grace, with whatever it started since (listed again then).
      killListed({ groups: found.groups, pids: [] });
      if (run) this.#endRun(live, run, true);
      if (paused) signal(child?.pid, "SIGCONT");
      agent?.close();
      if (child)
        this.#setTimer(() => {
          if (child.exitCode === null && child.signalCode === null) {
            signal(child.pid, "SIGSTOP");
            const late = sparingApproved(under(child.pid, this.#o.log), approved, this.#o.log);
            child.kill("SIGKILL");
            killListed(late);
          }
          if (run) this.#endRun(live, run);
        }, this.#o.interruptGraceMs ?? INTERRUPT_GRACE_MS);
    }
    delete live.child;
    if (agent) this.#activityChanged();
    try {
      this.#o.hub.transaction((emit) => {
        const row = getSession(this.#o.db, live.sessionId);
        if (!row) return;
        const after = updateSession(this.#o.db, live.sessionId, {
          cliPgid: null,
          ...(row.status === "active" ? { status: "idle" as const } : {}),
        });
        if (row.status === "active") emit("session.updated", { session: summaryOf(after) });
      });
    } catch {}
  }

  /**
   * Ends what a closed process's run left (../process/tree.ts `RunProcesses.sweep`): `spareCli` while its
   * CLI finishes its transcript (a soft close; the whole sweep follows at its grace). Its groups stay on the
   * session's row until a whole sweep that could list everything has ended them, for a start after a crash;
   * one that couldn't is tried again (`#sweepAgain`). A run whose CLI never started left nothing.
   */
  #endRun(live: Live, run: RunProcesses, spareCli = false, attempt = 0): void {
    if (this.#swept.has(run) || (run.cli === undefined && run.groups.length === 0)) return;
    live.ending ??= new Set();
    live.ending.add(run);
    this.#keepGroups(live);
    this.#track(
      run.sweep({ spareCli }).done.then((r) => {
        if (!r.complete) {
          this.#sweepAgain(`session ${live.sessionId}: the sweep`, attempt, () =>
            this.#endRun(live, run, spareCli, attempt + 1),
          );
          return;
        }
        this.#sweptOk();
        if (spareCli) return;
        this.#swept.add(run);
        live.ending?.delete(run);
        this.#keepGroups(live);
      }),
    );
  }

  /** The kill switch's sweep of a live session's run: the CLI and its group spared, its process kept warm. */
  #switchSweep(live: Live, run: RunProcesses, attempt = 0): void {
    if (run.cli === undefined && run.groups.length === 0) return;
    this.#track(
      run.sweep({ spareCli: true }).done.then((r) => {
        if (r.complete) this.#sweptOk();
        else if (live.run === run)
          this.#sweepAgain(`session ${live.sessionId}: the kill switch's sweep`, attempt, () =>
            this.#switchSweep(live, run, attempt + 1),
          );
      }),
    );
  }

  /**
   * fushid's start: what the last fushid's sessions left (`#leftovers`), and this persona's tags. `at`:
   * fushid's start, which the crash window is judged against on every retry alike, so a group judged to be
   * ended stays so however late the first listing that works comes.
   */
  #sweepLeftovers(attempt = 0, at: number = (this.#o.processClock ?? Date.now)()): void {
    const groups = [...this.#leftovers.values()].flat();
    // Its SIGKILL pass lists again: by then this fushid's own sessions may run, with tags of its own.
    // A leaderless group nobody saw alive within the crash window may have emptied while fushid was down:
    // the owner decides (`#askOwner`).
    const swept = endStragglers(
      {
        tagged: (t) => t.startsWith(`${this.#scope}.`) && !this.#issued.has(t),
        groups: () => groups,
        crashWindow: { ms: CRASH_WINDOW_MS, at },
      },
      this.#o.log,
      undefined,
      this.#o.sweepReads,
    );
    this.#track(
      swept.done.then((r) => {
        const { groups: g, pids } = r.ended;
        if (g.length + pids.length > 0)
          this.#o.log?.(
            `ended what the last fushid's sessions left: groups ${g.join(", ") || "none"}; processes ${pids.join(", ") || "none"}`,
          );
        // Judged once: off the list a retry sweeps, onto the owner's card. One the tags showed is ended.
        if (r.ambiguous) this.#askOwner(r.ambiguous.filter((x) => !g.includes(x)));
        if (!r.complete) {
          this.#sweepAgain("the sweep of what the last fushid's sessions left", attempt, () =>
            this.#sweepLeftovers(attempt + 1, at),
          );
          return;
        }
        this.#sweptOk();
        const sessions = [...this.#leftovers.keys()];
        this.#leftovers.clear();
        for (const sid of sessions) this.#writeGroups(sid);
      }),
    );
  }

  /**
   * Leaderless groups the start's sweep couldn't judge (safeguards §7 step 4): neither ended nor forgotten.
   * Their records move from `#leftovers` to `#carded`, stay on their sessions' rows with when the owner was
   * first asked, and go on one card (./leftovers.ts), which ends one only on the owner's click.
   */
  #askOwner(pgids: readonly number[]): void {
    if (pgids.length === 0) return;
    const now = (this.#o.processClock ?? Date.now)();
    const asked = new Map<number, LeftoverGroup>();
    for (const [sid, recs] of [...this.#leftovers]) {
      const rest = recs.filter((g) => !pgids.includes(g.pgid));
      if (rest.length === recs.length) continue;
      for (const g of recs.filter((x) => pgids.includes(x.pgid))) {
        const when = g.asked ?? now;
        this.#carded.set(sid, [...(this.#carded.get(sid) ?? []), { ...g, asked: when }]);
        // One card row per group, however many sessions recorded its number.
        const had = asked.get(g.pgid);
        if (had) {
          had.sessionIds.push(sid);
          had.asked = Math.min(had.asked, when);
          continue;
        }
        const row = getSession(this.#o.db, sid);
        asked.set(g.pgid, {
          pgid: g.pgid,
          sessionIds: [sid],
          place: row ? sessionPlace(row) : "a session",
          at: g.at,
          ...(g.seen !== undefined ? { seen: g.seen } : {}),
          asked: when,
        });
      }
      if (rest.length > 0) this.#leftovers.set(sid, rest);
      else this.#leftovers.delete(sid);
      this.#writeGroups(sid);
    }
    this.#o.log?.(`left the last fushid's groups ${pgids.join(", ")} running: too long unwatched to judge`);
    if (this.#o.leftovers) {
      this.#o.leftovers.offer([...asked.values()]);
      return;
    }
    for (const pgid of pgids) this.leftoverDecided(pgid);
  }

  /** The leftover card is done with a group (ended, left, gone or expired): its records go from the rows. */
  leftoverDecided(pgid: number): void {
    for (const [sid, recs] of [...this.#carded]) {
      const rest = recs.filter((g) => g.pgid !== pgid);
      if (rest.length === recs.length) continue;
      if (rest.length > 0) this.#carded.set(sid, rest);
      else this.#carded.delete(sid);
      this.#writeGroups(sid);
    }
  }

  /** A session's groups not yet swept or decided, on its row (a live session's with its runs'). */
  #writeGroups(sessionId: string): void {
    const live = this.#live.get(sessionId);
    if (live) {
      this.#keepGroups(live);
      return;
    }
    const groups = [...(this.#leftovers.get(sessionId) ?? []), ...(this.#carded.get(sessionId) ?? [])];
    try {
      updateSession(this.#o.db, sessionId, { cliGroups: groups.length > 0 ? groups : null });
    } catch {}
  }

  /**
   * A sweep that couldn't list everything (fail closed): what it was for stays recorded, the owner hears it
   * once until a sweep works again, and it is tried again after 2 s, 10 s, 1 min, then every 5 min.
   */
  #sweepAgain(what: string, attempt: number, again: () => void): void {
    const ms = [2_000, 10_000, 60_000][attempt] ?? 300_000;
    this.#o.log?.(`${what} couldn't list every process, so something may still run: again in ${ms / 1000} s`);
    if (!this.#sweepTrouble) {
      this.#sweepTrouble = true;
      this.#o.ownerLine?.(
        "I couldn't list this Mac's processes (`ps` failed or took too long), so something a session started may still be running. I'll keep trying.",
      );
    }
    const t = setTimeout(again, ms);
    t.unref?.();
  }

  #sweptOk(): void {
    if (!this.#sweepTrouble) return;
    this.#sweepTrouble = false;
    this.#o.log?.("process listings work again: the sweeps finished");
  }

  /** The groups not yet swept (the session's runs', and what the last fushid left), on its row. */
  #keepGroups(live: Live): void {
    const groups = [
      ...(this.#leftovers.get(live.sessionId) ?? []),
      ...(this.#carded.get(live.sessionId) ?? []),
      ...[...(live.ending ?? []), ...(live.run ? [live.run] : [])].flatMap((r) => r.groups),
    ];
    try {
      updateSession(this.#o.db, live.sessionId, { cliGroups: groups.length > 0 ? groups : null });
    } catch (err) {
      this.#o.log?.(`session ${live.sessionId}: its process groups weren't kept: ${(err as Error).message}`);
    }
  }

  /** A sweep whose SIGKILL pass is still due: a shutdown waits for it. */
  #track(done: Promise<unknown>): void {
    this.#sweeps.add(done);
    void done.finally(() => this.#sweeps.delete(done));
  }

  /**
   * T12 G6, Q7: the turn's repo-memory changes; the owner's line for an unmarked session's, if any. Clean
   * writers step 4: a marked session's changes to its held copy go to the owner's card instead.
   */
  #repoMemoryTurn(live: Live): string | undefined {
    const c = live.coding;
    const snap = live.memSnap;
    delete live.memSnap;
    const heldSnap = live.heldSnap;
    delete live.heldSnap;
    if (!c) return undefined;
    const row = getSession(this.#o.db, live.sessionId);
    if (heldSnap && c.heldMemoryDir !== undefined) {
      try {
        const h = this.#o.memory.holdRepoChanges(c.repoId, c.memoryDir, c.heldMemoryDir, heldSnap, {
          sessionId: live.sessionId,
          chatId: row?.chatId ?? "",
          outside: true,
          source: live.integrity.sources[0],
        });
        if (h.dropped !== undefined)
          live.notes.push(
            `your repo-memory changes (${h.held.join(", ")}) weren't kept: ${h.dropped}. Later sessions won't read them.`,
          );
        else if (h.approvalId !== undefined)
          live.notes.push(
            `your repo-memory changes (${h.held.join(", ")}) wait for the owner's card (${h.approvalId}): later sessions read them only once the owner approves`,
          );
      } catch (err) {
        this.#o.log?.(`session ${live.sessionId}: held memory not checked: ${(err as Error).message}`);
        live.notes.push(
          "your repo-memory changes this turn couldn't be checked, so none was kept: later sessions won't read them",
        );
      }
    }
    if (!snap) return undefined;
    let r: ReturnType<PersonaMemory["repoTurnChanges"]>;
    try {
      r = this.#o.memory.repoTurnChanges(c.repoId, c.memoryDir, snap, {
        sessionId: live.sessionId,
        chatId: row?.chatId ?? "",
        outside: live.integrity.outside,
      });
    } catch (err) {
      this.#o.log?.(`session ${live.sessionId}: repo memory not diffed: ${(err as Error).message}`);
      return undefined;
    }
    if (r.asked.length > 0)
      live.notes.push(
        `your repo-memory changes wait for the owner's approval (${r.asked.join(", ")}); the files were put back until then`,
      );
    if (r.changed.length === 0) return undefined;
    const what = r.changed
      .map((x) => `${x.name} (+${x.added}${x.removed ? ` −${x.removed}` : ""})`)
      .join(", ");
    return `I changed my ${c.repoId} memory: ${what} · \`/fushi memory list repo:${c.repoId}\` to see, \`/fushi memory forget\` to undo.`;
  }

  #endTurn(live: Live, outcome: TurnOutcome): void {
    // Safeguards §5: a clean-question record lives for its own turn only.
    live.cleanQuestions = undefined;
    live.pendingQuestion = undefined;
    const t = live.turn;
    if (!t) return;
    this.#detachTurn(live, t);
    const cardDone = this.#collapseCard(live, t, outcome);
    const { lastBeat, failureKind } = this.#lastBeat(live, t, outcome, cardDone);
    // The turn's acks come off after its last beat, chosen now: what is still queued keeps its ack.
    const ended = getSession(this.#o.db, live.sessionId);
    if (ended)
      this.#clearAcks(
        {
          kind: "turn",
          chatId: ended.chatId,
          episodeId: ended.episodeId,
          messageIds: t.messages.flatMap((m) => (m.messageId ? [m.messageId] : [])),
        },
        t.interrupted ? `interrupted: ${t.interrupted}` : outcome.ok ? "finished" : "failed",
        lastBeat,
      );
    this.#finishTurnRows(live, t, outcome);
    this.#afterTurnProcess(live);
    if (!t.interrupted) this.#drain(live.sessionId, ["busy"]);
    this.#pumpWaiting();
    if (live.coding) this.#o.coding?.touched?.(live.sessionId);
    this.#reportTurn(live, t, ended, outcome, failureKind, lastBeat);
  }

  /** The ended turn comes off its session: its timers cleared, its replies and streamed text closed. */
  #detachTurn(live: Live, t: Turn): void {
    this.#clearTimer(t.timer);
    if (t.graceTimer !== undefined) this.#clearTimer(t.graceTimer);
    if (t.bgTimer !== undefined) this.#clearTimer(t.bgTimer);
    if (t.quietTimer !== undefined) this.#clearTimer(t.quietTimer);
    if (t.lateTimer !== undefined) this.#clearTimer(t.lateTimer);
    delete live.turn;
    live.lastTurn = { info: t.out.info, interrupted: t.interrupted !== undefined };
    live.lastUsed = Date.now();
    this.#activityChanged();
    for (const r of t.replies_) r.done = true;
    if (t.assistant) this.#deltas.end(live.sessionId, t.assistant.entryId);
  }

  /** The turn's last progress card collapsed (bounded), then its repo-memory line: the last beat waits on it. */
  #collapseCard(live: Live, t: Turn, outcome: TurnOutcome): Promise<void> {
    // The last segment's progress card is switched off and collapsed first (bounded), then the turn's last
    // message goes out, so the card never still streams under the answer; a failed or slow collapse doesn't
    // hold the message. A card from before a reply was collapsed then and stays above it.
    const progress = t.progress;
    const collapsed = progress
      ? cardWait(
          this.#o,
          this.#clock,
          progress.close(
            t.interrupted ? "stopped" : outcome.ok ? "done" : "failed",
            turnLine(this.#o, this.#clock, live, t, progress),
          ),
          "not collapsed",
        )
      : Promise.resolve();
    const memLine = this.#repoMemoryTurn(live);
    const cardDone = memLine
      ? collapsed
          .then(() => t.out.line(memLine))
          .then(
            () => undefined,
            () => undefined,
          )
      : collapsed;
    return cardDone;
  }

  /**
   * The turn's last beat in the chat (its end, or the failure line) and the failure's kind; the owner hears
   * of account trouble once.
   */
  #lastBeat(
    live: Live,
    t: Turn,
    outcome: TurnOutcome,
    cardDone: Promise<void>,
  ): { lastBeat: Promise<unknown>; failureKind: string | undefined } {
    let lastBeat: Promise<unknown>;
    let failureKind: string | undefined;
    // Safeguards §4 step 4: the turn in which the session was first marked says what changed, once. A job
    // run's lines are held back, so its goes to the owner's DM.
    // Then, when only the owner's own uploads marked it, the owner's Trust this card (owner decision
    // 2026-12-12): after the mark line, once per set of uploads.
    const marked = (): Promise<unknown> => {
      if (!live.markLineDue) {
        this.#offerTrust(live);
        return Promise.resolve();
      }
      delete live.markLineDue;
      // Once per conversation: a conversation that heard it doesn't again.
      if (!this.#claimMarkNotice(live)) {
        this.#offerTrust(live);
        return Promise.resolve();
      }
      const line = this.#markLine(live);
      if (!live.job) return t.out.line(line).then(() => this.#offerTrust(live));
      this.#o.ownerLine?.(line);
      return Promise.resolve();
    };
    if (t.interrupted)
      lastBeat = cardDone
        .then(() => t.out.end("interrupted"))
        .then(() => (t.stopLine ? t.out.line(t.stopLine) : undefined))
        .then(marked);
    else if (!outcome.ok) {
      // No stickers after an error; one fushid line says which, and the owner hears about account trouble.
      const failure = this.#rt.failure(t.apiError, outcome.error);
      // A reply held past the limit goes out first (`end`), then fushid's line about the failure.
      lastBeat = cardDone
        .then(() => t.out.end("error"))
        .then(() =>
          t.out.line(inGroup(profileDef(t.out.info.profile)) ? failure.groupLine : failure.ownerLine),
        )
        .then(marked);
      const usage = failure.usageLimit;
      const notice = usage ? `FUSHI hit a usage limit: ${outcome.error.slice(0, 300)}` : failure.ownerNotice;
      const kind = usage ? "usage" : failure.kind;
      failureKind = kind;
      if (notice && !this.#failureNotices.has(kind)) {
        this.#failureNotices.add(kind);
        this.#o.notifyOwner?.(notice);
      }
    } else {
      this.#failureNotices.clear();
      // The held stickers go out; the session's final text never does (only `reply` calls reach the chat).
      const row = getSession(this.#o.db, live.sessionId);
      lastBeat = cardDone
        .then(() => t.out.end("ok"))
        .then(marked)
        // The Rule of Two (safeguards §2.5): a refused outflow ends the turn with fushid's line, once.
        .then(() => (t.out.outflowLine ? t.out.line(t.out.outflowLine) : undefined))
        .then(() => {
          if (!row || !this.#o.turnDone) return;
          try {
            this.#o.turnDone({
              sessionId: row.sessionId,
              episodeId: row.episodeId,
              chatId: row.chatId,
              profile: row.profile,
              lastReply: t.out.lastText,
            });
          } catch (err) {
            this.#o.log?.(`session ${row.sessionId}: turn-done hook failed: ${(err as Error).message}`);
          }
        });
    }
    return { lastBeat, failureKind };
  }

  /** The turn's follow-ups' outcomes and its taken rows, and the session's row, in one transaction. */
  #finishTurnRows(live: Live, t: Turn, outcome: TurnOutcome): void {
    const at = this.#now().toISOString();
    this.#o.hub.transaction((emit) => {
      // Its follow-ups' outcomes first (one an interrupt left unread waits again, §2.8); then the messages it
      // took are done with, whatever the outcome (an interrupted turn isn't redone, Q2).
      endFollowups(this.#o, this.#clock, live, t);
      // A clean shutdown's turn keeps its rows (upgrade walkthrough §2.9): they come back after the start.
      // One whose result came in during the shutdown's grace finished: nothing is redone, its rows resolve.
      if (t.interruptKind === "shutdown" && !outcome.ok)
        holdTakenAtShutdown(this.#o.db, t.id, this.#now(), live.job !== undefined);
      else finishTaken(this.#o.db, t.id, "handled", this.#now());
      const row = getSession(this.#o.db, live.sessionId);
      if (!row || row.status === "closed") return;
      const after = updateSession(this.#o.db, live.sessionId, {
        turn: t.interrupted ? "idle" : "finished",
        lastActivityAt: at,
      });
      emit("session.updated", { session: summaryOf(after) });
    });
  }

  /** The process after a turn: closed if the turn asked for it, else kept warm until the idle window passes. */
  #afterTurnProcess(live: Live): void {
    if (live.closeAfterTurn) {
      live.closeAfterTurn = false;
      this.#close(live);
    } else if (live.agent) {
      live.idleTimer = this.#setTimer(
        () => {
          if (!live.turn) this.#close(live);
        },
        this.#o.idleCloseMs ?? this.#o.persona.sessions.warmMinutes * 60_000,
      );
    }
  }

  /** After the turn's last beat: its record (T19) and the `turnEnded` hook (T13). */
  #reportTurn(
    live: Live,
    t: Turn,
    ended: SessionRow | undefined,
    outcome: TurnOutcome,
    failureKind: string | undefined,
    lastBeat: Promise<unknown>,
  ): void {
    if (ended) {
      const outcomeKind = t.interrupted ? "interrupted" : outcome.ok ? "ok" : "error";
      const ms = Date.now() - t.began;
      const cost = turnCost(live, t.costUsd);
      const settled = () => auditTurn(this.#o, ended, t, { outcome: outcomeKind, failureKind, ms, cost });
      void lastBeat.then(settled, settled);
    }
    if (this.#o.turnEnded && ended) {
      const e: TurnEnded = {
        sessionId: ended.sessionId,
        episodeId: ended.episodeId,
        chatId: ended.chatId,
        outcome: t.interrupted ? "interrupted" : outcome.ok ? "ok" : "error",
        ms: Date.now() - t.began,
        out: t.out,
      };
      if (t.interrupted) e.error = t.interrupted;
      else if (!outcome.ok) e.error = outcome.error;
      if (t.costUsd !== undefined) e.costUsd = t.costUsd;
      // After the turn's last beat: a job run's held replies go out after anything the turn itself sent.
      void lastBeat.then(
        () => this.#o.turnEnded?.(e),
        () => this.#o.turnEnded?.(e),
      );
    }
  }

  #clearAcks(scope: AckScope, reason: string, after?: Promise<unknown>): void {
    try {
      this.#o.clearAcks?.(scope, reason, after);
    } catch (err) {
      this.#o.log?.(`acks not cleared (${reason}): ${(err as Error).message}`);
    }
  }

  /** Delivers a session's queued messages (up to the batch) as one turn, if it can run now. */
  #drain(sessionId: string, reasons: Array<"busy" | "session_stopped">): void {
    const db = this.#o.db;
    if (isStopped(db)) return;
    const row = getSession(db, sessionId);
    if (!row || row.status === "stopped" || row.status === "closed") return;
    const live = this.#live.get(sessionId);
    if (live?.turn) return;
    let queued = queuedForSession(db, sessionId, reasons);
    if (queued.length === 0) return;
    if (!this.#canRun(row.profile, live)) {
      // Under the upgrade's start hold a coding session's scheduled follow-ups still run (§2.6); what the
      // owner sent waits for after the upgrade.
      if (!profileDef(row.profile).codingTurns || this.#startHold === undefined) return;
      queued = queued.filter(isFollowUpRow);
      if (queued.length === 0 || !this.#canRun(row.profile, live, { startHold: false })) return;
    }
    const batch: QueuedInbound[] = [];
    let chars = 0;
    for (const q of queued) {
      if (
        batch.length >= TURN_BATCH.messages ||
        (batch.length > 0 && chars + q.text.length > TURN_BATCH.chars)
      )
        break;
      batch.push(q);
      chars += q.text.length;
    }
    // The rows stay queued, held by the turn, until it ends (Q2); a dead turn's come with what it sent.
    const notes: string[] = [];
    const note = restartNote(this.#o, this.#clock, this.#startedAt, sessionId, batch);
    if (note) notes.push(note);
    // Follow-ups that missed the last turn (its cap, its time, or no tool call before it ended).
    const went = live ? batch.filter((q) => live.wentNext.delete(q.dedupId)) : [];
    if (went.length > 0)
      notes.push(
        `${went.length === 1 ? "the message" : "the messages"} sent ${went.map((q) => shortTime(q.receivedAt)).join(", ")} arrived while your last turn ran: it may add to or change what you just answered.`,
      );
    this.#beginTurn(row, batch.map(turnOf), {
      queueIds: batch.map((q) => q.queueId),
      ...(notes.length > 0 ? { notes } : {}),
    });
  }

  /** Sessions waiting for a cap: the one waiting longest first. */
  #pumpWaiting(): void {
    for (const id of sessionsWithQueued(this.#o.db, "busy")) {
      if (this.#live.get(id)?.turn) continue;
      this.#drain(id, ["busy"]);
    }
  }

  #entry(
    emit: Emit,
    live: Live,
    role: TranscriptEntry["role"],
    text: string,
    name?: string,
    entryId?: string,
    step?: string,
  ): void {
    const seq = Math.max(live.seq, nextTranscriptSeq(this.#o.db, live.sessionId));
    live.seq = seq + 1;
    const capped = capText(text, ENTRY_MAX_CHARS);
    const at = this.#now().toISOString();
    const id = entryId ?? `${live.sessionId}:${seq}`;
    appendTranscript(this.#o.db, {
      entryId: id,
      sessionId: live.sessionId,
      seq,
      role,
      name,
      text: capped.text,
      truncated: capped.truncated === true,
      at,
      step,
    });
    const entry: TranscriptEntry = { entryId: id, at, role, text: capped.text };
    if (name !== undefined) entry.name = name;
    if (step !== undefined) entry.step = step;
    if (capped.truncated) entry.truncated = true;
    emit("session.message", { sessionId: live.sessionId, entry });
  }
}

/** A follow-up the scheduler fired (`followup:<jobId>`): it resumes its session (§2.6). */
function isFollowUpRow(q: QueuedInbound): boolean {
  return q.dedupId.startsWith("followup:");
}

/** A process's sandbox network, compared at each coding turn: a change starts the next process with it. */
function openedKey(net: { allowed: readonly string[]; denied: readonly string[] }): string {
  return `${net.allowed.join(",")}|${net.denied.join(",")}`;
}

/** A coding session's repo's declared checks for its prompt (owner decision 2026-12-20), or nothing. */
function repoChecksOf(o: Pick<SessionManagerOptions, "repos" | "reposInvalid">, repoId: string | undefined) {
  const checks = repoId === undefined ? undefined : repoChecksFor(o, repoId);
  return checks !== undefined ? { checks } : {};
}

/**
 * Sanitises a background task's description for the owner's DM busy acknowledgement only when the session
 * is clean and `TurnOut.checkNow` passes (no secrets or alert-card persons).
 */
function cleanTaskDetail(live: Live, t: Turn, task: LiveTask): string | undefined {
  if (task.step) return task.step;
  if (live.integrity.outside) return undefined;
  const raw = task.description
    .replace(/[\r\n\t]+/g, " ")
    .replace(/["<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return undefined;
  const cut = raw.length > 50 ? `${raw.slice(0, 49)}…` : raw;
  return t.out.checkNow(cut).ok ? cut : undefined;
}

/** Deterministic summary of what a busy turn is currently waiting on, plus a wait-kind phase key for cooldown. */
function describeBusyStatus(
  live: Live,
  t: Turn,
  nowMs: number,
  group: boolean,
): { phase: "bg" | "tool" | "work"; what: string; elapsedMs: number; background: boolean } {
  const bg = [...live.tasks.values()].filter((x) => x.background);
  if (bg.length > 0 || t.held !== undefined) {
    const started = bg.length > 0 ? Math.min(...bg.map((x) => x.startedAt)) : (t.heldAt ?? t.since);
    const elapsedMs = Math.max(0, nowMs - started);
    const elapsed = formatDuration(elapsedMs);
    if (bg.length > 1) {
      return {
        phase: "bg",
        elapsedMs,
        background: true,
        what: group
          ? `waiting on ${bg.length} background tasks (running for ${elapsed})`
          : `waiting on ${bg.length} background tasks (longest running for ${elapsed})`,
      };
    }
    const only = bg.length === 1 ? bg[0] : undefined;
    const detail = !group && only ? cleanTaskDetail(live, t, only) : undefined;
    return {
      phase: "bg",
      elapsedMs,
      background: true,
      what: detail
        ? `waiting on a background task (${detail}, running for ${elapsed})`
        : `waiting on a background task (running for ${elapsed})`,
    };
  }

  let activeTool: { name: string; input: unknown; startedAt?: number } | undefined;
  for (const [id, use] of t.toolUses) {
    if (t.results?.has(id)) continue;
    if (use.name === mcpName("reply") || isBookkeeping(use.name)) continue;
    activeTool = use;
  }
  if (activeTool) {
    const elapsedMs = Math.max(0, nowMs - (activeTool.startedAt ?? t.since));
    const elapsed = formatDuration(elapsedMs);
    if (group) {
      return {
        phase: "tool",
        elapsedMs,
        background: false,
        what: `working on the current step (${elapsed} so far)`,
      };
    }
    const label = describeToolCall(activeTool.name, activeTool.input)?.label;
    return {
      phase: "tool",
      elapsedMs,
      background: false,
      what: label ? `running ${label} (${elapsed} so far)` : `running a tool call (${elapsed} so far)`,
    };
  }

  const elapsedMs = Math.max(0, nowMs - t.since);
  const elapsed = formatDuration(elapsedMs);
  if (group) {
    return {
      phase: "work",
      elapsedMs,
      background: false,
      what: `working on the previous request (${elapsed} so far)`,
    };
  }
  return {
    phase: "work",
    elapsedMs,
    background: false,
    what: t.lastStep
      ? `still working (${t.lastStep}, ${elapsed} into this turn)`
      : `still working (${elapsed} into this turn)`,
  };
}
