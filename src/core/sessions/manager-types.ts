// The session manager's types and constants (manager.ts): its options and hooks, what the router and the
// scheduler see, and the live state it keeps per session (`Live`, `Turn`, `FollowUp`). manager.ts re-exports
// the public names; the live-state types are for the manager's own modules only.

import type { SessionSummary } from "../../../protocol/v1.ts";
import type { ChatLog } from "../adapter/chatlog.ts";
import type { HistoryRead } from "../adapter/contract.ts";
import type { ImageReader } from "../adapter/images.ts";
import type { ImageSender } from "../adapter/imagesend.ts";
import type { ProgressCard } from "../adapter/stream.ts";
import type { ApprovalDesk } from "../approvals/desk.ts";
import type { Approvals } from "../approvals/store.ts";
import type { AuditLog } from "../audit/index.ts";
import type { Paths } from "../config/load.ts";
import type { ConfigRequests } from "../config/requests.ts";
import type { PersonaConfig, ResolvedRepo } from "../config/schema.ts";
import type { RecordContext } from "../evals/recorder.ts";
import type { WriteGrants } from "../grants/index.ts";
import type { KnowledgeAccess } from "../knowledge/access.ts";
import type { ServiceHints } from "../knowledge/services.ts";
import type { ArgAliases } from "../manifests/aliases.ts";
import type { RunRecord, runTool } from "../manifests/run.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import type { HostReachability } from "../network/reachability.ts";
import type { PackEditor } from "../packs/editor.ts";
import type { ToolHealth } from "../packs/health.ts";
import type { PackRequests } from "../packs/install.ts";
import type { SkillRequests } from "../packs/requests.ts";
import type { SkillSet } from "../packs/skillsets.ts";
import type { PeopleAccess } from "../people/index.ts";
import type { StreamingChild } from "../process/spawn.ts";
import type { RunProcesses, SweepReads } from "../process/tree.ts";
import type { Emit, EventHub } from "../protocol/hub.ts";
import type { AckScope, Db, SessionLinkSource, SessionProfile } from "../registry/index.ts";
import type { IdentifierPattern } from "../replychecks/checks.ts";
import { FIXED_LINES, type FixedText } from "../replychecks/fixed.ts";
import { MESSAGES_PER_TURN, type PlatformChecks, type TurnInfo, type TurnOut } from "../replychecks/path.ts";
import type { ChatPort } from "../replychecks/port.ts";
import type { ResearchCardAsk, ResearchCardResult } from "../research/card.ts";
import type { ResearchAnswer, ResearchAsk } from "../research/researcher.ts";
import type { OwnerUpload, RanTool, SessionIntegrity } from "../risk/outside.ts";
import type { FileStamp, ReadTrust } from "../risk/trust.ts";
import type { AgentRuntime, RuntimeSession, TurnContent, TurnInput } from "../runtime/port.ts";
import type { Secrets } from "../secrets/file.ts";
import type { StickerUpdates } from "../stickers/update.ts";
import type { TopicLinker } from "../topics/linker.ts";
import type { CheckRunner } from "../workspace/checks.ts";
import type { GitToolRunner } from "../workspace/repo-tools.ts";
import type { MrReview, PushPlan, PushReviewPart } from "../workspace/starter.ts";
import type { Workspace } from "../workspace/workspace.ts";
import type { GroupEntry } from "./groups.ts";
import type { Guard } from "./guard.ts";
import type { LeftoverGroup } from "./leftovers.ts";
import type { PersonaMemory } from "./memory.ts";
import type { KeepSpec, ProfileMark } from "./profile-registry.ts";
import type { CodingPlace } from "./profiles.ts";
import type { ComposedTurn } from "./prompt.ts";
import type { InputQueue } from "./queue.ts";
import type { ReplyTextStream } from "./stream.ts";
import type { FushiServer } from "./tools.ts";

/**
 * A turn whose result came in while background work ran, now with none left: this long with nothing from
 * the CLI (no continuation, no `idle`) and it ends on that result.
 */
export const HELD_QUIET_MS = 60_000;

/** The first turn after fushid restarted, for a session that has an earlier conversation to resume. */
export const RESTARTED_NOTE =
  "FUSHI restarted since your last turn and may have been updated: tool rules and limits can have changed. If a tool refused something earlier, call it again rather than relying on that refusal.";

/**
 * fushid's note to a conversation whose turn runs on another release than its last one did (owner decision
 * 2026-12-15: live on 2026-12-14, a session repeated its own pre-upgrade "posting is still blocked" after the
 * upgrade that allowed it). A closed template: only FUSHI's own versions are filled in; `from` is undefined for
 * a session from before FUSHI recorded them.
 */
export function upgradeNote(from: string | undefined, to: string): string {
  const v = (s: string) => s.replace(/[^\w.+ -]/g, "").slice(0, 40);
  return `FUSHI was upgraded (${from === undefined ? "an earlier release" : v(from)} → ${v(to)}): your tools and rules may have changed since earlier in this conversation. Check them; don't rely on what you said before the upgrade.`;
}

/** fushid's note to a session whose turn ended with text but sent nothing (once per turn). */
export const UNSENT_NUDGE =
  "[fushid] Your turn ended without calling `mcp__fushi__reply`, so nobody in the chat saw what you wrote. If it was meant for them, send it now with `mcp__fushi__reply`. If it was a private note, do nothing.";
/** What the asker reads once when background work outlives `sessions.backgroundLimitMinutes`. */
export const BACKGROUND_NOTICE = FIXED_LINES.background;
/** After an interrupt, this long without a `result`: `close()` and SIGKILL to the process group. */
export const INTERRUPT_GRACE_MS = 5_000;
/** How long a reply, or the turn's last message, waits for the progress card to collapse before going out. */
export const CARD_WAIT_MS = 3_000;
/** A new group session hears of other threads open in its chat that were active this recently, at most this many. */
export const OTHER_THREADS_WINDOW_MS = 60 * 60_000;
export const OTHER_THREADS_MAX = 5;
/** One turn takes at most this many queued messages, in arrival order. */
export const TURN_BATCH = { messages: 10, chars: 16 * 1024 };
/** `chat_history`: messages one turn may read in all (each call at most 50). */
export const CHAT_HISTORY_TURN_MAX = 150;
/** `view_image`: images one turn may open. */
export const VIEW_IMAGE_TURN_MAX = 10;
/** Message IDs a session remembers having in its context (quotes it already saw are left out). */
export const SEEN_MAX = 2_000;
/** Follow-ups (§3): one may join a turn only while this much of its time limit is left (groups, others). */
export const FOLLOWUP_TIME_LEFT_MS = { group: 60_000, other: 120_000 };
/** A follow-up released in a tool hook: the hook answers once the runtime took it, or after this long. */
export const FOLLOWUP_PULL_WAIT_MS = 1_000;
/** Minimum interval between identical-phase busy acknowledgements on one owner DM turn. */
export const BUSY_ACK_COOLDOWN_MS = 30_000;
/** Minimum turn-wide interval between busy acknowledgements in a group thread, regardless of phase. */
export const GROUP_BUSY_ACK_COOLDOWN_MS = 3 * 60_000;
/** Maximum group busy acknowledgements per busy period (separate from the turn's reply slots). */
export const GROUP_BUSY_ACK_PER_PERIOD = 1;
/** Maximum group busy acknowledgements across one whole group turn (separate from reply slots). */
export const GROUP_BUSY_ACK_MAX_PER_TURN = 2;
/** Minimum wait before a foreground tool/work busy acknowledgement fires (background tasks fire at once). */
export const BUSY_ACK_MIN_ELAPSED_MS = 20_000;
/** Messages a turn may post: the owner's DM (`conversational`) and groups (`compact`), kept by T9's reply path. */
export const REPLY_LIMIT = { dm: MESSAGES_PER_TURN.conversational, group: MESSAGES_PER_TURN.compact };

/** `followup`: the message joins the running turn at its next tool call (docs/m0/walkthroughs/followups.md). */
export type DeliverResult = "pushed" | "started" | "resumed" | "queued" | "followup";

/** How a session's messages reach the chat: in fushid, T9's outbox (`outboxChatPort`). */
export type { ChatPort } from "../replychecks/port.ts";

/** A completed turn (T9): the episode's label and summary are refreshed from it, never blocking a reply. */
export interface TurnDone {
  sessionId: string;
  episodeId: string;
  chatId: string;
  profile: SessionProfile;
  /** The turn's last text message; empty when it sent none (its private final text is never a reply). */
  lastReply: string;
}

/** A job run's session (T13): its job and slot, and its budget (minutes and an estimated cost cap). */
export interface JobRunSpec {
  jobId: string;
  slot: string;
  minutes: number;
  usd: number;
}

/** What the scheduler's tools know of the turn that calls them (T13). */
export interface ScheduleContext {
  sessionId: string;
  episodeId: string;
  chatId: string;
  profile: SessionProfile;
  chatKind: "dm" | "group";
  /** The turn's last message is the verified owner's own (not an alert, not someone else's). */
  ownerInstruction: boolean;
  /** The turn's last message: the one a follow-up quote-replies. */
  messageId?: string;
  /** Who sent it (internal ID): a follow-up's answer mentions them in a group. */
  sender?: string;
  /** The session read outside content. */
  outside: boolean;
  /** The first thing that marked it, for a refusal's words. */
  outsideSource?: string;
  /** A job run's session. */
  job?: JobRunSpec;
}

/**
 * A scheduler tool's answer. `read`: it carries a manifest tool's output (`follow_up`'s check, run now: its
 * output, or its failure's start of stderr), by the spec that ran (taken before the check, from the same pack
 * load); the session is marked for it as for calling that tool itself (safeguards §4, §5), before the model
 * reads the answer.
 */
export type ScheduleToolResult = ({ ok: true; text: string } | { ok: false; reason: string }) & {
  read?: RanTool;
};

/** The scheduler's session tools (T13): `job_draft`, `follow_up`, `follow_up_cancel`, `job_result`. */
export interface SchedulingTools {
  jobDraft(ctx: ScheduleContext, args: unknown): ScheduleToolResult | Promise<ScheduleToolResult>;
  followUp(ctx: ScheduleContext, args: unknown): ScheduleToolResult | Promise<ScheduleToolResult>;
  followUpCancel(ctx: ScheduleContext, args: { id: string }): ScheduleToolResult;
  jobResult(ctx: ScheduleContext, args: { state: unknown }): ScheduleToolResult;
}

/** Every turn's end, whatever the outcome (T13: a job run ends with its turn). */
export interface TurnEnded {
  sessionId: string;
  episodeId: string;
  chatId: string;
  outcome: "ok" | "error" | "interrupted";
  error?: string;
  /** The runtime's estimated cost of the session's process so far (a job run's session: the run). */
  costUsd?: number;
  /** How long the turn ran. */
  ms: number;
  /** The turn's reply path: a job run's held replies and how to post them. */
  out: TurnOut;
}

/** A running turn or background work, as the upgrade's card lists it (`SessionManager.running`). */
export interface RunningTurn {
  sessionId: string;
  profile: SessionProfile;
  chatId: string;
  label?: string;
  /** A job run's session. */
  job?: boolean;
  /** A turn runs (otherwise only background work). */
  turn: boolean;
  /** When the turn began (ms). */
  since?: number;
  step?: string;
  /** Waiting on the owner's approval. */
  waiting: boolean;
  background: number;
}

export interface SessionManagerOptions {
  db: Db;
  hub: EventHub;
  audit: AuditLog;
  approvals: Approvals;
  memory: PersonaMemory;
  paths: Paths;
  persona: PersonaConfig;
  repos: () => readonly ResolvedRepo[];
  /**
   * Why repos.yaml doesn't parse now (the registry keeps its last good version), or undefined. A coding
   * session's declared checks (`run_checks`) run only while it parses (owner decision 2026-12-20).
   */
  reposInvalid?: () => string | undefined;
  /** Runs `run_checks` calls (defaults to macOS Seatbelt `platformCheckRunner()`; tests may inject a runner). */
  checkRunner?: CheckRunner;
  /** Optional runner for locked `commit` and `repo_status` git calls (defaults to `platformGitToolRunner()`). */
  gitToolRunner?: GitToolRunner;
  secrets: () => Secrets;
  /** Adapter prefixes of internal IDs (a reply's user identifiers): the names in fushid's module map. */
  adapters: readonly string[];
  /**
   * Variables never passed to a session's process, listed or not: FUSHI's own and every adapter module's
   * secret names and patterns (src/core/process/envshape.ts `neverPassedFor`).
   */
  neverPassed: readonly RegExp[];
  manifest?: () => readonly ToolSpec[];
  /**
   * The pack each manifest tool came from, by the tool's name (tool names are unique across the loaded
   * packs): what `sessions.taint`'s `<pack>/<tool>` keys match (src/core/packs/taint.ts). Without it no
   * override applies.
   */
  packOf?: (tool: string) => string | undefined;
  /**
   * Runs a session's typed-tool call (T17 G1); defaults to the manifest runner. The eval replay passes its
   * own runner, answering from recordings; live leaves it out.
   */
  runTool?: typeof runTool;
  /**
   * The alias tables of enum arguments that declare `aliases` (skills walkthrough §4c), given to the
   * manifest runner: an alias runs as its canonical value. Without them those arguments take values only.
   */
  aliases?: ArgAliases;
  /**
   * Repo clones (repo-clones.md §2.3): the Gate, run before a typed tool with a `repo` argument. A refusal
   * is served as the runner's; its note goes ahead of the runner's. An eval replay passes none.
   */
  gate?: (
    spec: ToolSpec,
    args: unknown,
  ) => Promise<{ ok: true; note?: string } | { ok: false; reason: string }>;
  /**
   * fushid's check of a failed typed tool's declared hosts (src/core/network/reachability.ts): after a
   * timeout or a network-like failure, the result says when none answers. An eval replay passes none.
   */
  reachability?: Pick<HostReachability, "check">;
  /**
   * Tool health (src/core/packs/health.ts, owner decision 2026-12-10): after each typed-tool call, fushid's
   * own look at a failure; an out-of-service tool's session gets FUSHI's words in place of the tool's. A
   * tool it can't otherwise diagnose gets a log reader of its own around each call (`watchCall`).
   */
  toolHealth?: Pick<ToolHealth, "afterCall" | "watchCall">;
  /**
   * T17's Recorder (src/core/evals/recorder.ts): the runner's `record` hook for one session call, or
   * undefined when nothing is recorded. Only session turns come here, never the scheduler or the desk.
   */
  recorder?: { tap(spec: ToolSpec, ctx: RecordContext): ((r: RunRecord) => void) | undefined };
  /**
   * T17 G6: the built-in tools a profile's sessions are offered, narrower than its own (`profileDef(profile, mark).tools.builtin`):
   * both the runtime's tool list and the guard's `allowed` follow it. The eval replay passes its narrowed
   * list; live leaves it out.
   */
  builtinTools?: (profile: SessionProfile) => readonly string[];
  /** T17: a session's cost cap (the runtime ends it past it), for a session that isn't a job run's. */
  maxCostUsd?: (profile: SessionProfile) => number | undefined;
  /** T17 G8: a note for a new session's first turn (the eval replay's time note for owner sessions). */
  startNote?: (profile: SessionProfile) => string | undefined;
  /**
   * The release fushid runs (`v0.3.45`, or `dev <commit>`): a conversation resuming on another release than
   * its last turn ran on is told FUSHI was upgraded (`upgradeNote`, owner decision 2026-12-15). Absent: none.
   */
  version?: string;
  /**
   * The owner's person ID (the ACL's): an owner session that starts or resumes knowing none of the owner's
   * links takes them from the owner's typed messages stored for its chat (owner decision 2026-12-15,
   * src/core/replychecks/known.ts `ownerTypedLinks`). Absent: no such look.
   */
  ownerId?: () => string;
  chat?: ChatPort;
  /**
   * The running chat adapter's checks (genericity §4.1.1): `fits` before a post, and its extra code lines
   * and links, added to the reply checks' own. Absent: the core's detectors alone.
   */
  platform?: () => PlatformChecks | undefined;
  /** The agent runtime sessions run on (T20; fushid: the Claude Agent SDK, src/runtimes/claude). */
  runtime: AgentRuntime;
  /** The owner's home folder; defaults to the OS user's. */
  home?: string;
  baseEnv?: NodeJS.ProcessEnv;
  /**
   * T16: what a session's Claude Code process starts from (the owner's filtered shell environment, and a
   * coding session's allowlist names); undefined falls back to `baseEnv`. Read at each process start.
   */
  sessionEnv?: (
    profile: SessionProfile,
    mark: ProfileMark,
  ) => { env: Record<string, string>; names?: string[] } | undefined;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** SIGKILLs a process group left by the last fushid (tests replace it). */
  killGroup?: (pgid: number) => boolean;
  /** What the sweeps read of the process table (src/core/process/tree.ts `SweepReads`; tests pass their own). */
  sweepReads?: SweepReads;
  /**
   * The leftover card (./leftovers.ts): at fushid's start, the recorded groups its sweep couldn't judge, for
   * the owner to end or leave; it calls `leftoverDecided` as each is done with. Without it they are left
   * running and their records dropped, as before the card.
   */
  leftovers?: { offer(groups: readonly LeftoverGroup[]): unknown };
  /** The clock the runs' records keep (ms; tests back-date them). */
  processClock?: () => number;
  newId?: () => string;
  /** `/fushi voice off` (T18): plain replies only. */
  voiceOff?: () => boolean;
  /** The chat's display name and member count, for the header and the card. */
  chatInfo?: (chatId: string) => { name?: string; members?: number };
  /**
   * The hosts a session's sandbox and risk checks allow (the internal hosts, plus any the owner allowed for
   * it from a blocked-host card); defaults to persona `sessions.internalHosts`. Read at each process start.
   */
  networkHosts?: (sessionId: string) => readonly string[];
  /**
   * The network floor (safeguards §3): of a session's hosts, those its sandbox may reach (`allowed`, the
   * private ones) and the multi-tenant ones it denies. Defaults to persona `sessions.hostKinds`, with no
   * per-session hosts. Read at each process start.
   */
  networkFloor?: (sessionId: string, hosts: readonly string[]) => { allowed: string[]; denied: string[] };
  /** A session's sandboxed command was refused hosts: the owner's card (src/core/network/access.ts). */
  hostBlocked?: (b: { sessionId: string; hosts: string[]; source: string }) => void;
  /**
   * Owner sessions' write grants (src/core/grants): the folders each may write beyond its own places, and
   * the owner's card when one writes outside them. Without it an owner session writes its own places only
   * and a write elsewhere is refused.
   */
  writeGrants?: Pick<WriteGrants, "folders" | "ask" | "supersede"> &
    Partial<Pick<WriteGrants, "trustedFolders">>;
  /**
   * The workspace tools (src/core/workspace/workspace.ts): `workspace`, `workspace_fetch`, and the
   * `workspace_request` actions besides `install`. Without it those tools aren't offered.
   */
  workspace?: Pick<Workspace, "view" | "fetch" | "plan" | "planClose" | "card" | "run">;
  /**
   * Skills, through FUSHI (src/core/packs/requests.ts): an owner DM session's `skills_list`, and its
   * `skills_request` (a change on the owner's own message and tap; `check` for a source's update card).
   * Without it those tools aren't offered.
   */
  skillRequests?: Pick<SkillRequests, "list" | "plan" | "run">;
  /**
   * FUSHI's own config, through FUSHI (src/core/config/requests.ts): an owner DM session's `config_request`
   * (`show`; a change of config.yaml or repos.yaml on the owner's own message and tap). Without it the tool
   * isn't offered.
   */
  configRequests?: Pick<ConfigRequests, "show" | "plan" | "run">;
  /**
   * Packs, through FUSHI (src/core/packs/install.ts): an owner DM session's `pack_request` (`show`; an
   * install or update from a registered source on the owner's own message and tap). Without it the tool
   * isn't offered.
   */
  packRequests?: Pick<PackRequests, "show" | "definition" | "plan" | "run" | "diagnose" | "schema" | "help">;
  /**
   * FUSHI's pack editor (owner decision 2026-12-19, src/core/packs/editor.ts): an owner DM session's
   * `pack_request change`, written by a fresh writer session from the owner's own words. Without it a
   * session's `change` is refused.
   */
  packEditor?: Pick<PackEditor, "edit">;
  /** Homebrew's absolute path for the install action (tests); found in its usual places by default. */
  brew?: () => string | undefined;
  /** npm's or pnpm's absolute path for the install action (tests); found on the owner's PATH by default. */
  packageTool?: (name: "npm" | "pnpm") => string | undefined;
  /**
   * Topics (T11, src/core/topics): the topic tools, the turn note when the session's conversation is part
   * of a topic, and the card's topic line. Without it the tools aren't offered.
   */
  topics?: Pick<
    TopicLinker,
    | "read"
    | "add"
    | "topicOf"
    | "suggestTopic"
    | "suggestLink"
    | "list"
    | "link"
    | "unlink"
    | "relate"
    | "turnNote"
    | "cardLine"
  > &
    Partial<Pick<TopicLinker, "seedMark" | "noteMark">>;
  /**
   * Group sessions' `ask_owner` and `brief` (T10's approval desk), and owner sessions' `brief` (T12 G1,
   * `ownerBrief`); without it the tools aren't offered.
   */
  groupAsks?: Pick<ApprovalDesk, "askOwner" | "brief"> & Partial<Pick<ApprovalDesk, "ownerBrief">>;
  /** Coding sessions (T12, src/core/workspace): `draft_mr`, the close hook, the card, the web, the disk hold. */
  coding?: CodingHooks;
  /** The owner's notices (a usage limit): T18 sends them to the DM. */
  notifyOwner?: (text: string) => void;
  /**
   * `misrouted` (T6 re-routes a message the session was given): the session's last taken message, by its
   * dedup ID (G7: with a follow-up waiting, the last one routed to the episode isn't the one it read).
   */
  onMisrouted?: (sessionId: string, reason: string, dedupId?: string) => string;
  /**
   * Follow-ups G9: a main-thread tool hook is about to release follow-ups (the eval replay delivers a case's
   * mid-turn message here, its typed tools answering at once). Never blocks the hook on a failure.
   */
  toolHook?: (sessionId: string) => Promise<void> | void;
  /**
   * `chat_history` (owner and group sessions): reads the session's own chat through the adapter's history
   * read. Without it the tool isn't offered.
   */
  chatLog?: Pick<ChatLog, "read" | "mode">;
  /**
   * Images (src/core/adapter/images.ts): those of the messages a turn answers are attached to it, and
   * `view_image` (owner and group sessions) opens others of the session's own chat. Without it images stay
   * placeholders and the tool isn't offered.
   */
  images?: Pick<ImageReader, "read">;
  /**
   * `send_image` (owner sessions, safeguards §2.8): an image the session made in its scratch folder, read,
   * re-encoded and uploaded by fushid, into the owner's DM. Offered only while it is `available` (the
   * adapter has the `images` facet and the system an image tool) when the session's tools are built.
   */
  imageSend?: Pick<ImageSender, "send" | "available">;
  /**
   * The sticker library (src/core/stickers): a turn's stickers (its messages and quotes) read as one line
   * each, the turn waiting for a first description; `chat_history` the same; and the send rule a held
   * sticker passes before it goes out. Without it stickers read as their placeholder.
   */
  stickers?: {
    render(refs: readonly string[], chatId: string): Promise<Map<string, string>>;
    expand(text: string, chatId: string): Promise<string>;
    sendRefusal(ref: string, chatId: string): Promise<string | undefined>;
  };
  /**
   * Display names by internal ID of people seen in `chatId` (the session's own chat): the adapter's member
   * lists, then its directory lookup, cached there; for `chat_history` labels. Without it people are
   * `person A`, `person B`, ….
   */
  personNames?: (ids: readonly string[], chatId: string) => Promise<ReadonlyMap<string, string>>;
  /**
   * The quarantined researcher (safeguards §5, src/core/research): `research` for the profiles that offer
   * it, and the session card's line once a session asked. `from` says who sent a message the registry
   * stored in a chat (the owner, an allowlisted alert source, or a person). Without it the tool isn't
   * offered.
   */
  research?: {
    ask(a: ResearchAsk): Promise<ResearchAnswer>;
    cardLine?(sessionId: string): string | undefined;
    from(chatId: string, sender: string): "owner" | "alert" | "person";
    /**
     * A tainted owner session's own questions, on one approval card in the owner's DM (safeguards §5,
     * src/core/research/card.ts). Without it, such questions are refused.
     */
    card?(a: ResearchCardAsk): ResearchCardResult;
  };
  /** Allowlisted groups an owner session may post to (`post_to_group`), with their names where known. */
  groups?: () => ReadonlyArray<{ chatId: string; name?: string; handle?: string; kind?: string }>;
  /**
   * Every group FUSHI knows of, from its own records, with its status (owner decision 2026-12-14,
   * ./groups.ts): `groups_list`'s answer, and the reason a post to one that isn't allowed is refused.
   */
  groupList?: () => readonly GroupEntry[];
  /**
   * A group's recent messages through the running chat adapter's history read (owner decision 2026-12-15):
   * what a marked session's post to it checks its links against, then drops (src/core/replychecks/path.ts
   * `groupHistory`). Throws when the adapter can't read them. Absent: only the stored messages count.
   */
  groupHistory?: (chatId: string, o: { since: Date; until: Date; limit: number }) => Promise<HistoryRead>;
  /** Whether a sticker reference is in the sticker library. */
  stickerKnown?: (ref: string) => boolean;
  /** `/fushi stickers off` (T18). */
  stickersOff?: () => boolean;
  /**
   * The owner's people notes (T18): owner sessions read everything and write through `remember`'s
   * `person` target on the owner's own instruction; group sessions read name, role and team of their own
   * group's members (`who_is`); coding sessions nothing.
   */
  people?: Pick<PeopleAccess, "ownerInfo" | "whoIs" | "rememberPerson">;
  /**
   * `sticker_update` (owner sessions): a sticker of the session's chat changed on the owner's own
   * instruction, and `undo` of such a change (stickers/update.ts checks the turn and the ref).
   */
  stickerUpdates?: Pick<StickerUpdates, "update" | "undo">;
  /**
   * Takes the `ack` reactions in `scope` off (T9's outbox), after `after` settles where given: at each
   * turn's end, a session stop or kill, and the kill switch.
   */
  clearAcks?: (scope: AckScope, reason: string, after?: Promise<unknown>) => void;
  /**
   * A line in the owner's DM from fushid (a message dropped after a second crash, §2.9; the mark notice of a
   * job run): text, or a closed template, which reads back clean.
   */
  ownerLine?: (line: string | FixedText) => void;
  /**
   * The owner's Trust this cards (owner decision 2026-12-12, ./trust-this.ts): offered at a turn's end when
   * the only things that marked an owner session are images or files the owner uploaded in it.
   */
  trust?: { offer(i: { sessionId: string; uploads: readonly OwnerUpload[] }): void };
  /**
   * Why the last fushid shut down cleanly, for the resume note ("an upgrade of FUSHI (v0.2.0 → v0.3.0)");
   * undefined: "a restart".
   */
  shutdownWhy?: () => string | undefined;
  /** The upgrade's start hold kept a coding session's new turn waiting: once per session per hold. */
  startHeld?: (sessionId: string, reason: string) => void;
  /** After each turn that ended well (T9: the episode label and summary refresh). */
  turnDone?: (t: TurnDone) => void;
  /**
   * The knowledge library (T14): `knowledge_search` and `knowledge_read` for owner and group sessions that
   * may see a doc, the privileged-read marks, and the approval a marked session's `post_to_group` needs.
   */
  knowledge?: KnowledgeAccess;
  /**
   * The service index (knowledge.md §2.8): a note when a turn's message or a tool call's arguments name a
   * known service (once per service per session), and `service_lookup`.
   */
  services?: Pick<ServiceHints, "offered" | "hints" | "lookup" | "refresh">;
  /** The packs' folders (T14): the bundled one on the floor, every `knowledge/` denied to sessions. */
  packDirs?: () => { bundled?: string; knowledge: readonly string[] };
  /** Skills and packs: each session's explicit skills from the lock, checked after start. */
  skills?: SessionSkills;
  /**
   * Skills and packs: user-level data allowed in this group chat now (the ACL's `userLevel`, or an open
   * incident's room; never with outside members). Its group session gets the `user-level` group tools.
   */
  userLevel?: (chatId: string) => boolean;
  /**
   * The packs' `user-level` tools in this group chat now (owner decision 2026-12-18): any allowed group without
   * outside members (`userLevelToolsAllowed`). Separate from `userLevel`, which decides what its replies may
   * carry. Without it, the tools follow `userLevel`, as before.
   */
  userLevelTools?: (chatId: string) => boolean;
  /** Person-identifying patterns from the loaded packs' policies (T14), for the reply checks. */
  policyIdentifiers?: () => readonly IdentifierPattern[];
  /** People named in alert cards' person fields (T14, Q8): never repeated in any reply. */
  alertPersons?: () => Iterable<string>;
  /** After every turn, whatever the outcome (T13's job runs). */
  turnEnded?: (t: TurnEnded) => void;
  /** T13's session tools; without it they aren't offered. */
  scheduling?: SchedulingTools;
  /** T13: a session stop, kill or close cancels its follow-ups (inside the caller's transaction). */
  followUps?: { cancelForSession(sessionId: string, reason: "stopped" | "killed", emit: Emit): number };
  interruptGraceMs?: number;
  /**
   * The process warm window: `close()` after this long with no turn; the next turn resumes. Defaults to
   * persona `sessions.warmMinutes`.
   */
  idleCloseMs?: number;
  log?: (message: string) => void;
}

export interface LiveReply {
  stream: ReplyTextStream;
  entryId: string;
  done: boolean;
}

/** How a turn was interrupted: what happens to its follow-ups the session never read (§2.8). */
export type InterruptKind = "stop" | "all" | "kill" | "shutdown" | "other";

/** A message for a running turn the Gate let join it (docs/m0/walkthroughs/followups.md). */
export interface FollowUp {
  queueId: number;
  message: ComposedTurn;
  /** Its ID in the session's input (`TurnInput.uuid`), kept on its row. */
  uuid: string;
  /** When fushid got it (Date.now). */
  arrived: number;
  /** `waiting` for a hook, `taken` (in the input), `seen` (the model read it). */
  state: "waiting" | "taken" | "seen";
  /** Its input, once its images and stickers were read. */
  content?: TurnContent;
  text?: string;
  takenAt?: number;
  /** The runtime took it from the input; a tool result came after that. */
  pulled?: boolean;
  afterResult?: boolean;
  seenAt?: number;
}

export interface Turn {
  /** `<session>:<n>` (G13): on its inbound rows (`taken_by`) and its audit. */
  id: string;
  /** Every message the turn took, in order: its first ones, then each follow-up as it was released. */
  messages: ComposedTurn[];
  /** Follow-ups that joined it (any state). */
  followups: FollowUp[];
  /** Messages for this turn the Gate sent to the next one (cap, time, batch) or a hook never released. */
  next: number;
  /** Under FOLLOWUP_TIME_LEFT_MS of its limit left: no more follow-ups. */
  late?: boolean;
  lateTimer?: unknown;
  /**
   * Main-thread calls waiting on an approval: a message for the turn waits until they are decided (owner
   * decision 2026-12-13).
   */
  approvals: Set<string>;
  /** The owner heard that their message waits behind the card (`heldForCard`), for this wait. */
  heldTold?: true;

  /** The interrupt's receipt (`null`: the runtime gave none), and what kind of interrupt it was. */
  receipt?: string[] | null;
  interruptKind?: InterruptKind;
  /** The uuids the runtime's last result said the turn consumed. */
  consumed?: ReadonlySet<string>;
  timer: unknown;
  /** When it began (Date.now), for a job run's cost record. */
  began: number;
  /** The runtime's estimated cost on the turn's latest end. */
  costUsd?: number;
  /** T19: tool calls that did work (built-ins and typed tools; never FUSHI's own). */
  workTools: number;
  /** T9's reply path for this turn: limits, forms, checks, rewrites. */
  out: TurnOut;
  /** Assistant text being streamed (`text_delta`), and its entry. */
  assistant?: { entryId: string; text: string };
  /** `mcp__fushi__reply` calls being streamed, by content-block index in the current message. */
  blocks: Map<number, LiveReply>;
  replies_: LiveReply[];
  toolUses: Map<string, { name: string; input: unknown; startedAt?: number }>;
  /** The tool calls whose result came in: a call missing here when the turn is cut had none (§2.9). */
  results?: Set<string>;
  /** The turn's latest step, as a card names it (the upgrade's card lists it). */
  lastStep?: string;
  /** The last deterministic busy acknowledgement posted in this owner DM turn's thread (cooldown + kind). */
  lastBusyAck?: { at: number; phase: string };
  /** Turn-wide timestamp of the last group busy acknowledgement (phase-independent cooldown). */
  lastGroupBusyAckAt?: number;
  /** Group senders already acknowledged once during this turn (at most one busy ack per sender per turn). */
  groupBusyAckedSenders?: Set<string>;
  /** Current busy period's group ack budget (keyed by `out.messages` so acks never consume reply slots). */
  groupBusyAckPeriod?: { period: number; sent: number; limitedAudited: boolean };
  /** Total group busy acknowledgements reserved/sent across this turn (separate from reply slots). */
  groupBusyAckTotal?: number;
  interrupted?: string;
  /**
   * Interrupted by its time limit or the disk guard: the held reply still goes out, then this line of
   * fushid's ("Stopped: time limit.", a closed template; "Stopped: low disk (14 GiB free).").
   */
  stopLine?: string | FixedText;
  graceTimer?: unknown;
  /** Aborts this turn's manifest calls. */
  tools: AbortController;
  /**
   * The current segment's progress card (T5, T9; never in a group): made at the turn's start and after each
   * reply, opened once the segment did real work and `replies.progressAfterMs` (20 s) passed since the
   * triggering message arrived (after a reply: since that reply), collapsed before the next reply or at the
   * turn's end.
   */
  progress?: ProgressCard;
  /** The session's latest checked status line (`session_note`'s `now`): each segment's card shows it. */
  now?: string;
  /** When the turn's clock started (the manager's clock, ms): its triggering message's arrival, else its start. */
  since: number;
  /** The turn's first segment's card: a turn summary there would repeat its time (not for coding). */
  firstCard?: ProgressCard;
  /** A coding turn: its tree's HEAD when it began (the summary counts the commits since). */
  headAt?: string;
  /** A coding turn's last `push_branch` outcome, for its summary. */
  push?: "pushed" | "failed";
  /** Replies going out now: a new segment's card starts once none is. */
  sending: number;
  /** The turn waits on an approval (`waiting_approval`). */
  waiting?: boolean;
  /** Messages `chat_history` returned in this turn (capped at `CHAT_HISTORY_TURN_MAX`). */
  historyRead: number;
  /** Images `view_image` opened in this turn (capped at `VIEW_IMAGE_TURN_MAX`). */
  imagesViewed: number;
  /** The turn's images are being read: its message isn't in the session's input yet. */
  pending?: boolean;
  /**
   * The CLI's latest result for this turn, held while background work (or the continuation it wakes) still
   * runs: the turn ends on it once nothing is left (`#settle`).
   */
  held?: TurnOutcome;
  /** The API error kind a model message carried this turn (Claude: `SDKAssistantMessageError`). */
  apiError?: string;
  /** The session was already told this turn that its final text reached nobody (once per turn). */
  nudged?: boolean;
  /** When the turn first held its result: the background phase's start. */
  heldAt?: number;
  /** The background limit's timer (the asker's notice), and the quiet timer once nothing runs. */
  bgTimer?: unknown;
  quietTimer?: unknown;
  /** The asker was told it's still working in the background. */
  bgNoticeSent?: boolean;
}

/** How the CLI ended a turn. A success's `result` text is the session's private note: never posted. */
export type TurnOutcome = { ok: true } | { ok: false; error: string };

/** A task the CLI runs for the session (a subagent, a Bash command, a monitor…), by task ID. */
export interface LiveTask {
  description: string;
  /** Running in the background (the turn's result can come while it runs). */
  background: boolean;
  /** When fushid saw this task start (manager clock, ms), for busy acknowledgements. */
  startedAt: number;
  /** Sanitised tool label (`describeToolCall`), when the task began from a known tool call. */
  step?: string;
}

/**
 * Trust record for a Bash call in this process (owner chose B, 2026-12-21): background output read later
 * through `BashOutput`/`TaskOutput` or `Read` on the task's `output_file` is judged identically to
 * foreground output of that command. Reset when a new CLI process starts.
 */
export interface BgBashRecord {
  readonly input: unknown;
  readonly cwd: string;
  trust: ReadTrust;
}

export interface BgBashState {
  readonly byCall: Map<string, BgBashRecord>;
  readonly byTask: Map<string, BgBashRecord>;
  readonly byFile: Map<string, BgBashRecord>;
}

export interface Live {
  sessionId: string;
  profile: SessionProfile;
  /**
   * The current process's run (src/core/process/tree.ts `RunProcesses`): its tag, the process groups its
   * commands made, the gate that records them.
   */
  run?: RunProcesses;
  /** Runs of closed processes whose sweep hasn't ended: their groups stay on the session's row until then. */
  ending?: Set<RunProcesses>;
  /** A job run's session (T13): its budget replaces the profile's turn limit; it takes no approvals. */
  job?: JobRunSpec;
  server: FushiServer;
  guard: Guard;
  /**
   * The URLs in the owner's own typed messages to this session in this process (safeguards §2.4: a clean
   * owner session's `WebFetch` of one needs no card), as `urlKey` gives them.
   */
  ownerUrls?: Set<string>;
  /**
   * Records links the conversation knows (safeguards §2.5, src/core/replychecks/known.ts): a marked
   * session's DM reply may link to them. Kept with the session in the registry, across a restart of fushid.
   */
  know?: (urls: readonly string[], source: SessionLinkSource) => void;
  /** This process looked whether the session's last turn ran on another release (`upgradeNote`). */
  versionChecked?: boolean;
  /**
   * Safeguards §5: `research` questions the session wrote that the guard allowed while it was clean
   * (`questionKey`: one question, or a batch), each taken once by the tool. The guard marks the session as it allows the call, before
   * the tool runs, so the tool can't tell from the mark alone.
   */
  cleanQuestions?: Set<string> | undefined;
  /**
   * The question the guard's taint hook just found allowed while clean; its mark hook moves it into
   * `cleanQuestions` only once the call is allowed and its mark is in, so a call a later check denies leaves
   * no record.
   */
  pendingQuestion?: string | undefined;
  /**
   * Files the session wrote with a file tool while it was clean, by real path, with their size and mtime
   * then (safeguards §4): its later reads of them, unchanged, keep it clean. In this process only.
   */
  cleanWrites?: Map<string, FileStamp>;
  /**
   * Files written by this session's file tools or modified by its `run_checks` (clean or marked), by real
   * path (Y3). Never used for trust: used only so `commit` always restages the session's own writes even if
   * `.git/index`'s stat cache was forged. In this process only.
   */
  sessionWrites?: Set<string>;
  /**
   * Commits this session created through `commit` while clean (S1/N3): `repo_status` (`diff --against base`
   * and `log`) trusts `HEAD` when it matches `base` or one of these SHAs. In this process only.
   */
  cleanCommits?: Set<string>;
  /** `post_to_group` calls the owner approved (T14 marks), by `postKey`, each used once. */
  approvedPosts?: Set<string>;
  /**
   * A coding session's publish calls the owner approved on their cards (safeguards §2.3: its reads aren't
   * restricted), by `publishKey`, each used once.
   */
  approvedPublish?: Map<string, string>;
  /**
   * `workspace_request`, `skills_request` and `config_request` calls the owner approved (their input's key,
   * by tool → the approval), each run once.
   */
  approvedRequests?: Map<string, string>;
  /** The running process (the runtime's session). */
  agent?: RuntimeSession;
  input?: InputQueue<TurnInput>;
  /** The process's skill set (skills and packs), checked once its process started. */
  skillSet?: SkillSet;
  child?: StreamingChild;
  turn?: Turn;
  integrity: SessionIntegrity;
  /**
   * Safeguards §5: the first internal docs it read through a pack's manifest tool
   * (src/core/risk/outside.ts `privateSource`), kept in its row too; undefined for none. It never goes back.
   * Its own web questions then go on the research card, though it stays clean.
   */
  privateRead?: string | undefined;
  /**
   * The owner's `sessions.ownerDm.whenMarked: keep` for this session (owner decision 2026-12-13,
   * ./profile-registry.ts `keepWhenMarked`): an owner DM session, never a job run's, under that setting as
   * fushid read it at start. Once marked it is the kept owner, not the tainted one. Undefined: `restrict`.
   */
  keep?: KeepSpec;
  /**
   * The mark the running process was opened with (safeguards §4 step 4): its profile's variant. While the
   * session is marked, this is false and the variant now differs from the one it opened in
   * (`openedVariant`), the session is between its mark and the restart.
   */
  openedOutside?: boolean;
  /** The variant the running process opened in (./profile-registry.ts `variantKey`). */
  openedVariant?: string;
  /** The current process's identity (manager.ts `#hooks`): a replaced process's late calls are told apart. */
  proc?: symbol;
  /** Called once the session is first marked (./taint.ts `markLive`): the manager narrows it. */
  marked?: () => void;
  /**
   * fushid's line saying what changed at the mark (safeguards §4 step 4, `markLine`) is owed: sent once, at
   * the end of the turn in which the session was marked (or of its first turn, for one started marked),
   * whether that turn ends, fails or is redone; a job run's goes to the owner's DM.
   */
  markLineDue?: true;
  /**
   * The owner's DM's main conversation (owner decision 2026-12-13): the open coding sessions it was last told
   * of (their episode IDs), so it is told again only when the set changes.
   */
  codingThreads?: string;
  /** A restart into the tainted variant is due (a call was denied between the mark and the restart). */
  restartDue?: true;
  /** The running process's sandbox narrows live after the call that marked the session is done. */
  narrowDue?: true;
  notes: string[];
  boundaries: number;
  restored: number;
  initSeen: boolean;
  usedResume?: string;
  resumeRetried: boolean;
  /** The next process starts fresh (a resume failed): no `resume`. */
  fresh: boolean;
  closeAfterTurn: boolean;
  idleTimer?: unknown;
  /** The loop reading the current process's stream. */
  pump?: Promise<void>;
  lastUsed: number;
  runningTools: number;
  subagents: number;
  coding?: CodingPlace;
  /** A coding turn's repo-memory snapshot at its start (T12 G6), diffed at its end. */
  memSnap?: Map<string, string>;
  /**
   * A marked coding session's held memory copy as its turn (or, opened mid-turn, its process) began (clean
   * writers step 4): its changes since go to the owner's card at the turn's end.
   */
  heldSnap?: Map<string, string>;
  /** The network list the current process was started with (a coding session's docHosts are live). */
  openedHosts?: string;
  seq: number;
  /** The runtime's running cost for this process at the last turn's end (T19: each turn's share). */
  costSeen?: number;
  /**
   * Message IDs in this session's context in this process: its turns' messages and quotes, its replies,
   * what `chat_history` returned. With the registry's record of the episode's messages since the session
   * started, it tells which quoted messages the session already has.
   */
  seen: Set<string>;
  /**
   * The CLI's tasks in this process (`task_started`, `task_updated`, `task_notification`, and the level
   * signal `background_tasks_changed`); ambient ones are left out. Reset when a process starts.
   */
  tasks: Map<string, LiveTask>;
  /**
   * Background Bash calls' trust state in this process (owner chose B, 2026-12-21), keyed by `tool_use_id`,
   * `task_id` and `output_file`. Reset whenever a new CLI process starts.
   */
  bgBash?: BgBashState;
  /** The CLI's last `session_state_changed` in this process, when it sends them (its `idle` ends a turn). */
  state?: "idle" | "running" | "requires_action";
  /**
   * The last turn that ended: a `reply` that comes after it (the session went on) goes out through a fresh
   * reply path with the same turn info, audited `reply.late`.
   */
  lastTurn?: { info: TurnInfo; interrupted: boolean; late?: TurnOut };
  /** Messages that arrived for a turn and went to the next one, by dedup ID: that turn says so. */
  wentNext: Set<string>;
  /**
   * G4: follow-ups the last turn released that the session never confirmed reading: CLI activity with no
   * turn then is theirs, and fushid begins a turn for them without pushing anything.
   */
  adoptable?: FollowUp[];
}

/** What the session manager asks of the coding side (T12, src/core/workspace/starter.ts). */
export interface CodingHooks {
  /**
   * `draft_mr`: the code-host pack's `change_open_draft` for this session's own branch, a draft unless
   * `draft` is false.
   */
  draftMr(
    sessionId: string,
    a: { title: string; description: string; draft?: boolean; tip?: string },
    signal: AbortSignal,
    /** The owner's approval of this call, when a card released it (the starter checks it in the record). */
    approvalId?: string,
  ): Promise<PublishResult>;
  /**
   * `update_mr`: the code-host pack's `change_update` on the MR recorded for this session's own worktree,
   * changing only the fields given. Optional: without it the tool isn't offered.
   */
  updateMr?(
    sessionId: string,
    a: { title?: string; description?: string; draft?: boolean; tip?: string },
    signal: AbortSignal,
    /** The owner's approval of this call, when a card released it (the starter checks it in the record). */
    approvalId?: string,
  ): Promise<PublishResult>;
  /**
   * `push_branch`: fushid pushes the session's own branch from its tree (its sandbox can't reach the code
   * host), only within its brief's scope (clean writers step 3). `approved`: what the owner's card pinned (the
   * commit, the globs its tap adds to the scope) and its approval. Optional: without it the tool isn't offered.
   */
  pushBranch?(
    sessionId: string,
    signal: AbortSignal,
    approved?: {
      tip?: string | undefined;
      widen?: readonly string[] | undefined;
      approvalId?: string | undefined;
    },
  ): Promise<PublishResult>;
  /**
   * `push_branch`'s card, or none (clean writers step 3; safeguards §2.3): a card for a session whose reads
   * aren't restricted (`card`), a push changing a sensitive file, or one asking to widen the scope (`widen`,
   * `why`), pinned to the commit it sends; or why fushid won't push it (a path outside the scope among
   * them). Optional: without it `push_branch` is refused.
   */
  pushCard?(
    sessionId: string,
    o: { widen?: unknown; why?: unknown; card?: boolean; marked?: string; review?: PushReviewPart },
  ): Promise<PushPlan>;
  /**
   * An MR card's view of the branch (clean writers step 4): the commit it pins, and lines naming the branch,
   * what it carries and the brief it came from; or why there is no card. Optional: without it a card-needing
   * `draft_mr` or `update_mr` is refused.
   */
  mrCard?(
    sessionId: string,
  ): Promise<{ ok: true; tip: string; lines: string[] } | { ok: false; text: string }>;
  /**
   * The independent review before a PR step (clean writers step 5): FUSHI's reviewer on the brief and the
   * branch's diff, and fushid's decision on its findings (clean, advisory or blocking, with the card's part);
   * or why there is nothing to review. `again`: a failed review runs again. Optional: without it every
   * `draft_mr` and `update_mr` is refused before a card (the starter refuses one its reviewer didn't review).
   */
  mrReview?(sessionId: string, tool: "draft_mr" | "update_mr", o?: { again?: boolean }): Promise<MrReview>;
  /**
   * A push's review while the session's PR is open (clean writers step 5): as `mrReview`, of the commit the push
   * sends; undefined when no PR is open. Optional: without it a push to an open PR is refused by the starter.
   */
  pushReview?(sessionId: string, o?: { again?: boolean; tip?: string }): Promise<MrReview | undefined>;
  /**
   * Before `draft_mr`'s card (safeguards §2.3): what the call says when it would open no MR, so no card is
   * made; undefined when it would. Optional: without it every call gets its card.
   */
  draftCheck?(sessionId: string, a?: { draft?: boolean }): Promise<string | undefined>;
  /**
   * Before `update_mr`'s card (safeguards §2.3): what the call says when it would change nothing (no open
   * MR, nothing to change, no update tool), so no card is made; undefined when it would run.
   */
  updateCheck?(
    sessionId: string,
    a: { title?: string; description?: string; draft?: boolean },
  ): Promise<string | undefined>;
  /** `request_setup`: a [Run setup] card for the owner. Optional: without it the tool isn't offered. */
  requestSetup?(sessionId: string): Promise<{ ok: boolean; text: string }>;
  /** A coding session closed, by any path (`/fushi coding close`, Kill, an episode close): its cleanup. */
  closed(sessionId: string, by: string): void;
  /** Extra session-card lines: the base commit, the MR. */
  cardLines(sessionId: string): string[];
  /** `sessions.docHosts` now (the persona config, reloaded live, Q6). */
  docHosts(): readonly string[];
  /** The repo's own extra hosts (its registry entry's `hosts`). */
  repoHosts(repoId: string): readonly string[];
  /** The repo's `writable` paths (toolchain caches, G7). */
  repoWritable(repoId: string): readonly string[];
  /** A coding turn started or ended: the worktree's activity (the idle sweep). */
  touched?(sessionId: string): void;
  /** The coding session's base commit (its repo skills and instructions are read at it). */
  baseCommit?(sessionId: string): string | undefined;
  /**
   * Commits in the session's tree since `from` (its HEAD when the turn began), for the turn's summary on
   * its progress card; undefined when unknown. Optional: without it the summary names no commits.
   */
  commitsSince?(sessionId: string, from: string): Promise<number | undefined>;
}

/**
 * A publish tool's answer (`push_branch`, `draft_mr`, `update_mr`): its text, and what in it marks the session
 * that reads it (clean writers step 4: the code host's or git's own words; fushid's never).
 */
export interface PublishResult {
  ok: boolean;
  text: string;
  outside?: string;
}

/** Skills and packs: what the session manager asks of the skill sets (src/core/packs/skillsets.ts). */
export interface SessionSkills {
  forSession(i: { profile: SessionProfile; repoId?: string; base?: string }): SkillSet;
  /** A started session loaded something else than its set: it was ended (fushid audits it; the owner is told). */
  mismatch?(i: { sessionId: string; profile: SessionProfile; problems: readonly string[] }): void;
}

export interface StartSpec {
  episodeId: string;
  chatId: string;
  profile: SessionProfile;
  first: ComposedTurn[];
  /**
   * A fresh session seeded from what an earlier one knew (T6, Q3): an episode's rolling summary, or a
   * long-running topic's summary. It goes into the first turn's notes; the card follows by hook.
   */
  seed?: { summary?: string; topic?: string; topicId?: string };
  coding?: { briefId: string; repoId: string; worktree: string; branch: string };
  /**
   * The runtime conversation to resume (its SDK session ID): a conversation of the owner's DM whose session
   * ended while the conversation went on (owner decision 2026-12-13). Its first turn resumes it; a resume
   * that fails starts fresh from `seed.summary`, kept on the row.
   */
  resume?: string;
  label?: string;
  /** A job run (T13): the session is linked to its job, runs with the run's tools and budget. */
  job?: JobRunSpec;
}

/** The session-side API the router (T6) calls. */
export interface SessionsForRouter {
  /** The episode's session takes the message: pushed into a warm turn, resumed, started, or queued. */
  deliver(episodeId: string, turn: ComposedTurn): DeliverResult;
  /** A new session for an episode, optionally seeded from a summary (a topic, a closed episode). */
  start(spec: StartSpec): string;
  /** The session serving an episode, if one is open. */
  sessionOf(episodeId: string): SessionSummary | undefined;
  /** The episode closed (idle, or the owner said so): its session closes for good. */
  closeEpisode(episodeId: string, by: string): void;
  /** A note for the session's next turn header (a message moved to another thread). */
  addNote(sessionId: string, note: string): void;
}
