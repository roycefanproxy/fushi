// The router (T6, walkthrough §3, design §4 "Routing inside a chat"): every allowed message that isn't an
// owner command goes to one episode of its own chat, never another chat's.
//
// The owner's DM (owner decision 2026-12-13, reversing 2026-11-12's "the model decides in the DM") is one
// main conversation, and each chat thread posted there is a conversation of its own (`#routeOwnerDm`): no
// model, no candidates, no asking, no chat/work split. A message in a thread goes to that thread's
// conversation, started on its first message; a reply to a coding session's or a job run's message goes
// to that side lane; a reply to FUSHI's routing question from before still answers it; everything else goes
// to the main conversation. A quote-reply of any other message brings its text in as context and never
// reopens or switches anything. Neither kind of conversation closes when idle; the main one ends only on
// `/fushi new` (`endConversation`), which leaves threads as they are.
//
// Groups: certain signals first, in milliseconds and with no model: a thread, a reply or quote chain, exact
// IDs already linked to an episode or topic of the chat, the person's only active episode. What they can't
// place goes to a small fast model over this chat's open episodes and long-running topics, which continues
// one, starts a new episode from a topic, asks, or starts a new one. Only a message that depends on earlier
// context (or names a candidate) reaches the model: a cheap check (`context.ts`) sends a self-contained one
// to chat with no model call and no question, and asking needs a context-dependent message that fits two
// or more candidates. A model timeout, error or refused output is never a question: the message is chat.
// FUSHI asks only between two or more existing candidates, never "this one or something new?": one
// candidate is continued when the model is sure and otherwise a new episode starts. Asks are plain text
// that quote the message, number the candidates and state the default; the asker's next message answers,
// and a message that isn't an answer, or the window running out, sends the held message to that default
// (a new episode), where it is answered. "no, I meant …" moves a wrong guess, and the owner closes an
// episode in text. Episodes close after a week without activity; topics never auto-close.
// Everything is chat by default: whatever fits no candidate (a question, its follow-ups, greetings and
// thanks, a new thread) goes to the chat's chat episode, which has no label, is never a candidate and
// closes after the chat window idle (30 min), however many tools its session used. It is promoted to a
// labelled work episode only when it needs to last (`chat.ts`): it created something lasting (checked
// after each turn), someone comes back to it after the chat window while other labelled work is open
// here, or someone asks to track it ("keep track of this"). Topic, alert and corrected-out-of-chat
// episodes start labelled.

import { contentText } from "../adapter/content.ts";
import type { ChatKind, MessageEvent, OutboundMessage, ReadBack } from "../adapter/contract.ts";
import { FORWARD_UNREADABLE, isForwardText } from "../adapter/forward.ts";
import { isRunningQuestion, OWNER_COMMAND, type RoutedMessage, type Router } from "../adapter/intake.ts";
import type { AuditLog } from "../audit/index.ts";
import type { Acl, PersonaConfig } from "../config/schema.ts";
import {
  type Anchor,
  type AskRow,
  activeEpisodesOf,
  addAnchors,
  adoptConversation,
  anchorsOf,
  askByMessage,
  beforeFloor,
  bindEpisodeThread,
  briefMark,
  type ChatFloor,
  chatFloor,
  chatMessage,
  closeEpisodeRow,
  countAlertEpisodes,
  createAsk,
  createEpisode,
  type Db,
  type DecisionRow,
  decisionOfEpisodeMessage,
  type EpisodeConversation,
  type EpisodeRow,
  enqueueInbound,
  episodeByThread,
  episodesWithAnchors,
  expiredAsks,
  fushiMessagesSince,
  getEpisode,
  getSession,
  idleEpisodes,
  isCommandMessage,
  isStopped,
  lastDecisionFor,
  lastDecisionOfEpisode,
  lastSessionSummary,
  latestSessionOfEpisode,
  longRunningTopics,
  mainConversation,
  markedProfilesOfEpisode,
  openAskFor,
  openChatEpisode,
  openEpisodes,
  openSessionOfEpisode,
  outboxSentMessage,
  pruneChatMessages,
  recentMessages,
  recordChatMessage,
  recordCommandMessage,
  recordDecision,
  reopenEpisode,
  resolveAsk,
  resumableConversationRef,
  type SessionRow,
  sessionMarkNow,
  setAskMessage,
  setChatMessageText,
  setEpisodeRoot,
  setEpisodeSummary,
  setMessageEpisode,
  type TopicCandidateRow,
  topicsWithAnchors,
  touchEpisode,
  touchPerson,
  touchTopic,
  worktreeOfSession,
} from "../registry/index.ts";
import { fixedText } from "../replychecks/fixed.ts";
import type { ChatPort, DeliverResult, SessionsForRouter } from "../sessions/manager.ts";
import { hasVariant, keepWhenMarked, type OwnerDmSetting } from "../sessions/profile-registry.ts";
import {
  type ComposedTurn,
  cut,
  QUOTE_ENTRY_CHARS,
  QUOTE_FORWARD_CHARS,
  type QuoteEntry,
} from "../sessions/prompt.ts";
import type { TopicMessage, TopicPrep } from "../topics/linker.ts";
import { topicRequest } from "../topics/linker.ts";
import { type AlertKeys, ruleAnchor, type TopicPolicy } from "../topics/policy.ts";
import { KeyedSerial } from "../util/serial.ts";
import { every } from "../util/timers.ts";
import { type AnchorPattern, extractAnchors } from "./anchors.ts";
import {
  CHAT_IDLE_MINUTES,
  chatSignal,
  chatWhateverActive,
  openerLabel,
  promoteChat,
  promoteIfLasting,
  trackRequest,
} from "./chat.ts";
import { contextDependence, type Dependence } from "./context.ts";
import { closeRequest, correctionRequest, newAnswer, ordinalAnswer, uniqueLabelMatch } from "./match.ts";
import {
  buildPrompt,
  type ModelCandidate,
  type ModelChoice,
  type RouteModel,
  validateChoice,
} from "./model.ts";

const STOPPED_GROUP_NOTICE_COOLDOWN_MS = 5 * 60_000;

export type RouteMethod =
  | "main"
  | "thread"
  | "reply"
  | "anchor"
  | "active"
  | "answer"
  | "model_continue"
  | "model_new"
  | "model_topic"
  | "model_fallback"
  | "new_empty"
  | "alert_new"
  | "ask_defaulted"
  | "correction"
  | "chat"
  | "self_contained"
  | "track";

export type RouteResult =
  | {
      kind: "continue" | "new";
      episodeId: string;
      method: RouteMethod;
      topic?: string;
      delivered: DeliverResult;
    }
  | { kind: "ask"; askId: string }
  | {
      kind: "recorded";
      reason: "stopped" | "alert_mention_mode" | "alert_storm" | "shared" | "topic_command" | "not_owner";
    }
  | { kind: "closed"; episodeId: string };

/** How the router posts its own messages (asks, the 👀 ack, "Closed: …", thread notices) into the chat. */
export interface RouterChat {
  send(
    chatId: string,
    message: OutboundMessage,
    options: { replyTo?: string; inThread?: true },
  ): Promise<{ ok: true; messageId: string } | { ok: false; reason: string }>;
  /** Takes the 👀 ack off a message that was routed without a turn to end (closing an episode, only kept). */
  unack?(chatId: string, messageId: string): void;
}

export type RoutingConfig = PersonaConfig["routing"];

export interface ChatRouterOptions {
  db: Db;
  audit: AuditLog;
  acl: () => Acl;
  config: () => RoutingConfig;
  sessions: SessionsForRouter;
  model: RouteModel;
  chat?: RouterChat;
  /** ID patterns from packs or the adapter (alert IDs, message links), already validated. */
  anchorPatterns?: () => readonly AnchorPattern[];
  /**
   * Topics (T11): the pack policy's exact IDs and alert keys, and the Linker, which links chats before a
   * message is placed and sets the episode's topic after. Without it no topic is ever made or joined.
   */
  topics?: RouterTopics;
  /**
   * Reads a quoted message the registry doesn't hold (the adapter's `readMessage`: same chat only). Without
   * it a quote chain holds only what the registry kept.
   */
  readMessage?: (chatId: string, messageId: string, chatKind: ChatKind) => Promise<ReadBack | undefined>;
  /** One quoted-message read waits at most this long (default 3 s); past it the chain stops there. */
  quoteReadTimeoutMs?: number;
  /**
   * The owner's `sessions.ownerDm`, as read at start (owner decision 2026-12-13). Under `whenMarked: keep`
   * the owner's DM routes as if no `/fushi new` had set a floor (`#floor`). Absent: `restrict`.
   */
  ownerDm?: () => OwnerDmSetting | undefined;
  /** Model calls at once across chats (each chat routes one message at a time anyway). */
  maxConcurrentModel?: number;
  now?: () => Date;
  /** The chat window in minutes, over the persona's `routing.chatWindowMinutes` (tests). */
  chatIdleMinutes?: number;
  /** The time zone of the last-active times in a question ("yesterday 18:30"); the host's by default. */
  timeZone?: string;
  newId?: (kind: "episode" | "ask") => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string) => void;
}

/** What the router needs of topics (src/core/topics: the policy and the Linker). */
export interface RouterTopics {
  policy: TopicPolicy;
  prepare(m: TopicMessage): TopicPrep;
  routed(m: TopicMessage, episodeId: string, prep: TopicPrep): void;
  alertOnly(m: TopicMessage): void;
  share(m: TopicMessage, shared: { chatId: string; name?: string }): void;
  ownerLine(i: { chatId: string; parentId?: string; text: string }): boolean;
  ownerCreate(i: {
    chatId: string;
    chatKind: "dm" | "group";
    episodeId: string;
    words: string;
    kind?: "incident" | "project";
  }): { topicId: string; groupLine?: string } | undefined;
}

/** One message being routed, from a live event or a held/stored turn. Internal IDs only. */
interface Ctx {
  chatId: string;
  chatKind: "dm" | "group";
  sender: string;
  senderIsOwner: boolean;
  messageId: string | undefined;
  dedupId: string;
  text: string;
  threadId: string | undefined;
  parentId: string | undefined;
  rootId: string | undefined;
  anchors: Anchor[];
  turn: ComposedTurn;
  at: Date;
  /** The owner's DM (the owner's profile): one main conversation and its threads (`#routeOwnerDm`). */
  ownerDm: boolean;
  alert: boolean;
  profile: "owner" | "group";
  /** More messages of this chat that belong with this one (an answer, a correction, FUSHI's replies). */
  alsoMessages: string[];
  /** "keep track of this": the words after it (maybe empty); undefined when it is no such request. */
  track: string | undefined;
  /** An alert source's message: its keys and IDs from the pack policy (T11). */
  alertInfo?: AlertKeys;
}

type Target =
  | { kind: "episode"; episode: EpisodeRow }
  | { kind: "topic"; topic: TopicCandidateRow }
  | { kind: "new"; label?: string };

const DAY_MS = 24 * 60 * 60 * 1000;
/** A quote chain walks up this many quoted messages at most, plus the reply chain's first message. */
export const QUOTE_DEPTH = 3;
/** Expired asks are checked this often (their window is minutes); idle episodes and old rows every 4th tick. */
const TICK_MS = 15_000;
const FULL_SWEEP_EVERY = 4;

/** What names an anchor in words: its last part (`1234` of an MR link, the alert ID). */
function anchorWords(anchors: readonly string[]): string[] {
  return anchors.map((a) => a.slice(Math.max(a.lastIndexOf("/"), a.indexOf(":")) + 1));
}

/** The message as the question quotes it: one line, at most `max` characters, cut at a word. */
export function snippet(text: string, max = 60): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > max / 2 ? cut.slice(0, sp) : cut).replace(/[\s,.;:!?-]+$/u, "")}…`;
}

/** A last-active time in a question: "just now", "10 min ago", "today 08:15", "yesterday 18:30", "Mon 09:00", "Nov 3". */
export function whenText(iso: string, now: Date, timeZone?: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const min = Math.floor((now.getTime() - t.getTime()) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const tz = timeZone ? { timeZone } : {};
  const day = (d: Date) =>
    Date.parse(
      new Intl.DateTimeFormat("en-CA", { ...tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(
        d,
      ),
    );
  const hm = new Intl.DateTimeFormat("en-GB", {
    ...tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(t);
  const days = Math.round((day(now) - day(t)) / DAY_MS);
  if (days <= 0) return `today ${hm}`;
  if (days === 1) return `yesterday ${hm}`;
  if (days < 7) return `${new Intl.DateTimeFormat("en-GB", { ...tz, weekday: "short" }).format(t)} ${hm}`;
  return new Intl.DateTimeFormat("en-US", { ...tz, month: "short", day: "numeric" }).format(t);
}

function minutesText(m: number): string {
  if (m < 1) return `${Math.max(1, Math.round(m * 60))} seconds`;
  const n = Math.round(m * 10) / 10;
  return `${n} minute${n === 1 ? "" : "s"}`;
}

export interface AskOption {
  label: string;
  /** A few words of it are the context after the label (the owner's DM only). */
  summary?: string;
  lastActiveAt?: string;
}

/**
 * The plain-text question of an ask: the message quoted (60 characters at most), the candidates numbered
 * with label, a few words of context and when each was last active, and the default if nobody answers. In
 * groups it is one compact line without the context.
 */
export function askQuestion(p: {
  message: string;
  options: readonly AskOption[];
  windowMinutes: number;
  compact: boolean;
  now: Date;
  timeZone?: string;
}): string {
  const quoted = snippet(p.message);
  const head = quoted ? `Where does "${quoted}" belong?` : "Where does this message belong?";
  const items = p.options.map((o, i) => {
    const label = snippet(o.label, 60).replace(/[?.!]+$/u, "");
    const summary = (o.summary ?? "").replace(/\s+/g, " ").trim();
    const context =
      !p.compact && summary && summary.toLowerCase() !== label.toLowerCase()
        ? ` — ${snippet(summary, 40)}`
        : "";
    const when = o.lastActiveAt ? whenText(o.lastActiveAt, p.now, p.timeZone) : "";
    return `${i + 1}. ${label}${context}${when ? ` (${when})` : ""}`;
  });
  const nums = p.options.map((_o, i) => String(i + 1));
  const choose = nums.length <= 2 ? nums.join(" or ") : `${nums.slice(0, -1).join(", ")} or ${nums.at(-1)}`;
  const tail = `Reply with ${choose} — or I'll take it as something new in ${minutesText(p.windowMinutes)}.`;
  return p.compact ? `${head} ${items.join(" · ")}. ${tail}` : [head, ...items, tail].join("\n");
}

export class ChatRouter implements Router {
  readonly #o: ChatRouterOptions;
  readonly #now: () => Date;
  readonly #serial = new KeyedSerial();
  #modelRunning = 0;
  /** What the Linker found before a message was placed, for its `routed` call after (by dedup ID). */
  readonly #topicPending = new Map<string, { m: TopicMessage; prep: TopicPrep }>();
  readonly #modelWaiting: Array<() => void> = [];
  #stopTimer: (() => void) | undefined;

  constructor(options: ChatRouterOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
  }

  // ---- Entry points ----

  /** Intake's hand-off: never throws, never waits. */
  route(message: RoutedMessage): void {
    this.handle(message).catch((err: unknown) =>
      this.#log(`router: message in ${message.event.chatId} not routed: ${(err as Error).message}`),
    );
  }

  /** Routes one message; messages of one chat are routed one at a time, in arrival order. */
  handle(message: RoutedMessage): Promise<RouteResult> {
    return this.#serial.run(message.event.chatId, async () => {
      const r = await this.#route(message);
      const pending = this.#topicPending.get(message.event.dedupId);
      this.#topicPending.delete(message.event.dedupId);
      if (pending && (r.kind === "continue" || r.kind === "new"))
        this.#o.topics?.routed(pending.m, r.episodeId, pending.prep);
      // No turn will end for it: the ack (if one went on) comes off now.
      if ((r.kind === "closed" || r.kind === "recorded") && message.event.messageId)
        this.#o.chat?.unack?.(message.event.chatId, message.event.messageId);
      return r;
    });
  }

  /**
   * The `misrouted` tool (a session says the last message it was given belongs elsewhere): that message is
   * routed again with this episode left out, with the session's reason as the hint. `dedupId` names the
   * message the session took last (a follow-up included, G7); without it, the last one routed here.
   */
  misrouted(sessionId: string, reason: string, dedupId?: string): string {
    const s = getSession(this.#o.db, sessionId);
    if (!s) return "no such session";
    // The owner's DM routes nothing anywhere else (owner decision 2026-12-13): nothing to move.
    if (s.profile === "owner")
      return "Nothing to move: in the owner's DM every message is part of this conversation (a thread is its own). If it is meant for a coding session, tell the owner in one line to send it in that session's thread; nothing is forwarded. Otherwise answer it here.";
    const last =
      (dedupId !== undefined ? decisionOfEpisodeMessage(this.#o.db, s.episodeId, dedupId) : undefined) ??
      lastDecisionOfEpisode(this.#o.db, s.episodeId);
    if (!last) return "Nothing to move: no message was routed to this thread.";
    void this.#serial
      .run(s.chatId, () => this.#correct(last, reason, undefined))
      .catch((err: unknown) =>
        this.#log(`router: correction in ${s.chatId} failed: ${(err as Error).message}`),
      );
    return "Noted: the message goes to the thread it belongs to. Don't answer it here.";
  }

  /** FUSHI's own message sent for a session: kept with its episode, so a reply to it routes there. */
  recordOwn(chatId: string, messageId: string, sessionId: string | undefined, text: string): void {
    const db = this.#o.db;
    // A post into another chat (the owner's DM→group post) belongs to no episode there.
    const session = sessionId ? getSession(db, sessionId) : undefined;
    const episodeId = session && session.chatId === chatId ? session.episodeId : undefined;
    const at = this.#now();
    recordChatMessage(db, {
      chatId,
      messageId,
      ...(episodeId ? { episodeId } : {}),
      sender: "fushi",
      fromFushi: true,
      sentAt: at,
      text,
    });
    if (episodeId) touchEpisode(db, episodeId, at);
    // A job run's first message in the owner's DM is the root of its thread (owner decision 2026-12-13); a
    // coding session's header already is.
    const ep = episodeId ? getEpisode(db, episodeId) : undefined;
    if (ep && ep.origin === "job" && ep.rootMessageId === undefined && session?.profile === "owner")
      setEpisodeRoot(db, ep.episodeId, messageId);
  }

  /** Expired asks' held messages go to their default and are answered; idle episodes close; old rows go. */
  async sweep(): Promise<void> {
    const db = this.#o.db;
    await this.#sweepAsks();
    const now = this.#now();
    const cfg = this.#o.config();
    const idle = [
      ...idleEpisodes(db, new Date(now.getTime() - this.#chatWindowMs()), "chat"),
      ...idleEpisodes(db, new Date(now.getTime() - cfg.episodeIdleDays * DAY_MS), "work"),
    ];
    for (const ep of idle) {
      if (this.#held(ep)) continue;
      // A chat episode that created something lasting is promoted (and keeps its week) instead.
      if (ep.kind === "chat" && promoteIfLasting(db, ep.episodeId, this.#o.audit)) continue;
      this.#close(ep, "fushid:idle", now);
    }
    pruneChatMessages(db, now);
  }

  async #sweepAsks(): Promise<void> {
    const chats = new Set(expiredAsks(this.#o.db, this.#now()).map((a) => a.chatId));
    for (const chatId of chats) await this.#serial.run(chatId, () => this.#flushExpired(chatId));
  }

  /** Checks expired asks every 15 s and sweeps everything every minute, until `stop()`. */
  start(): void {
    let tick = 0;
    this.#stopTimer = every(
      TICK_MS,
      () => {
        const run = tick++ % FULL_SWEEP_EVERY === 0 ? this.sweep() : this.#sweepAsks();
        run.catch((err: unknown) => this.#log(`router: sweep failed: ${(err as Error).message}`));
      },
      { setInterval: this.#o.setTimer, clearInterval: this.#o.clearTimer },
    );
  }

  stop(): void {
    this.#stopTimer?.();
    this.#stopTimer = undefined;
  }

  // ---- The order (walkthrough §3) ----

  async #route(m: RoutedMessage): Promise<RouteResult> {
    const db = this.#o.db;
    const c = this.#ctx(m);
    const e = m.event;
    recordChatMessage(db, {
      chatId: c.chatId,
      messageId: e.messageId,
      sender: c.sender,
      fromFushi: false,
      sentAt: new Date(e.sentAt ?? e.receivedAt),
      ...(e.threadId ? { threadId: e.threadId } : {}),
      ...(e.parentId ? { parentId: e.parentId } : {}),
      ...(e.rootId ? { rootId: e.rootId } : {}),
      // A sticker keeps its placeholder, so a quote of it reads as the sticker library describes it.
      text: e.sticker && e.text.trim() === "" ? contentText(e) : e.text,
      // Safeguards §4: a quote of it later knows whether its sender typed it (a post with images didn't).
      contentType:
        e.attachments.length > 0 && (e.contentType === "text" || e.contentType === "post")
          ? "media"
          : e.contentType,
    });
    // 0: while FUSHI is stopped nothing is routed: the owner picks from the arrived-while-stopped list.
    if (isStopped(db)) {
      enqueueInbound(db, {
        dedupId: c.dedupId,
        chatId: c.chatId,
        sender: c.sender,
        text: c.text,
        // The event's own fields too: a pick from the away list is decided again and routed from them.
        payload: {
          via: "live",
          turn: c.turn,
          messageId: e.messageId,
          chatKind: e.chatKind,
          senderKind: e.senderKind,
          tenantId: e.tenantId,
          mentions: e.mentions,
          mentionsBot: e.mentionsBot,
          contentType: e.contentType,
          attachments: e.attachments,
          ...(e.threadId ? { threadId: e.threadId } : {}),
          ...(e.parentId ? { parentId: e.parentId } : {}),
          ...(e.rootId ? { rootId: e.rootId } : {}),
          ...(e.sentAt ? { sentAt: e.sentAt } : {}),
          ...(e.sticker ? { sticker: e.sticker } : {}),
        },
        reason: "arrived_while_stopped",
        alert: c.alert,
        receivedAt: new Date(c.turn.receivedAt),
      });
      return this.#recorded(c, "stopped");
    }
    const topics = this.#o.topics;
    // T11: an alert source sharing a group is a direct link between the two chats, never an episode.
    if (topics && c.alert && e.contentType === "shared_chat" && e.sharedChat) {
      topics.share(this.#topicMessage(c), e.sharedChat);
      return this.#recorded(c, "shared");
    }
    // 1: an alert in a `mention` group is only kept; triage runs in `active` oncall groups. It is still
    // read as data for topics (its keys link chats, its resolved message resolves an incident).
    if (c.alert && this.#o.acl().chats.find((x) => x.id === c.chatId)?.mode !== "active") {
      topics?.alertOnly(this.#topicMessage(c));
      return this.#recorded(c, "alert_mention_mode");
    }
    // T11: the owner's topic lines in the DM ("merge T3 and T7", "not related" quoting a link notice).
    if (
      topics &&
      c.ownerDm &&
      c.senderIsOwner &&
      topics.ownerLine({ chatId: c.chatId, ...(c.parentId ? { parentId: c.parentId } : {}), text: c.text })
    ) {
      // Like an owner command: never handed to a session by `chat_history` or a quote chain.
      if (c.messageId)
        recordCommandMessage(db, { chatId: c.chatId, messageId: c.messageId, role: "command", at: c.at });
      return this.#recorded(c, "topic_command");
    }
    await this.#flushExpired(c.chatId);
    // Defense in depth: a non-owner message in a DM is only recorded (no 👀 ack, no routing).
    if (c.chatKind === "dm" && !c.senderIsOwner) return this.#recorded(c, "not_owner");
    this.#ack(c);
    // What it quotes, walked up the chain (same chat only), for the session and the model step; never past
    // the chat's last `/fushi new` (owner decision 2026-12-11), but for a reply to what that leaves as it was:
    // a coding session's or a job run's message, or FUSHI's routing question, and in the owner's DM under
    // `whenMarked: keep` (`#floor`).
    // A thread of the owner's DM that is already a conversation has its first message already: `/fushi new`
    // leaves threads as they are, so the floor doesn't cut it off from its own start.
    const floor = this.#floor(c);
    const kept =
      (c.parentId !== undefined && this.#untouchedByNew(c.chatId, c.parentId)) ||
      (c.ownerDm && c.threadId !== undefined && episodeByThread(db, c.chatId, c.threadId) !== undefined);
    const { chain, parentBeforeFloor } = await this.#quoteChain(e, kept ? undefined : floor?.at);
    if (parentBeforeFloor) this.#dropQuote(c);
    if (chain) {
      c.turn.quoteChain = chain;
      const parent = chain.findLast((x) => !x.root);
      if (!c.turn.quoted && parent)
        c.turn.quoted = {
          sender: parent.from === "fushi" ? "fushi" : (parent.sender ?? "unknown"),
          senderIsOwner: parent.from === "owner",
          text: parent.text,
        };
    }
    if (c.ownerDm && !c.alert) return this.#routeOwnerDm(c);

    if (!c.alert) {
      // The sender's pending ask: an answer resolves it; anything else sends its held message to the
      // default first (a close or a correction never answers it), then this message routes as usual.
      const pending = this.#pendingAsk(c);
      if (pending) {
        const command =
          (c.senderIsOwner && closeRequest(c.text) !== undefined) || correctionRequest(c.text) !== undefined;
        if (!command) {
          const answered = await this.#tryAnswer(c, pending.ask, pending.viaReply);
          if (answered) return answered;
        } else await this.#defaultAsk(pending.ask, "not_answered");
      }
      const closed = this.#ownerClose(c);
      if (closed) return closed;
      const fixed = await this.#maybeCorrection(c);
      if (fixed) return fixed;
    }

    // T11: keys link this chat to a topic before the message is placed, so its turn carries the topic.
    if (topics) {
      const tm = this.#topicMessage(c);
      this.#topicPending.set(c.dedupId, { m: tm, prep: topics.prepare(tm) });
    }
    // T11: the verified owner's "track this as a topic": a topic for the owner's conversation here.
    const wantTopic = topics && c.senderIsOwner && !c.alert ? topicRequest(c.text) : undefined;
    if (topics && wantTopic) return this.#ownerTopic(c, wantTopic);
    // 2: a thread is one episode (a new thread is a chat episode, like any conversation).
    if (c.threadId) {
      const ep = episodeByThread(db, c.chatId, c.threadId);
      return ep ? this.#continueGroupThread(c, ep, "thread") : this.#new(c, "thread", { chat: true });
    }
    // 3: the reply chain (a reply to FUSHI's question was its answer, above). A quote of a message from
    // before the chat's last `/fushi new` was dropped above; a conversation closed by then isn't taken up
    // again (`#continue`).
    for (const id of [c.parentId, c.rootId]) {
      if (!id) continue;
      if (askByMessage(db, c.chatId, id)) continue;
      const ep = this.#episodeOfMessage(c.chatId, id);
      if (ep) return ep.threadId ? this.#continueGroupThread(c, ep, "reply") : this.#continue(c, ep, "reply");
    }
    // 4: exact IDs (an alert's rule is kept on its episode for a shared incident room, but never routes).
    const ids = c.anchors.filter((a) => a.kind !== "rule").map((a) => a.anchor);
    let restrict: EpisodeRow[] | undefined;
    let unlinked = false;
    if (ids.length > 0) {
      const eps = episodesWithAnchors(db, c.chatId, ids, c.at);
      const open = eps.filter((x) => x.status === "open");
      if (open.length === 1) return this.#continue(c, open[0] as EpisodeRow, "anchor");
      if (open.length > 1) restrict = open;
      else if (eps.length > 0) return this.#continue(c, eps[0] as EpisodeRow, "anchor");
      else {
        const found = topicsWithAnchors(db, c.chatId, ids, c.at);
        if (found.length === 1 && !c.alert)
          return this.#new(c, "anchor", { topic: found[0] as TopicCandidateRow });
        unlinked = true;
      }
    }
    // Alerts: anchors or a new alert episode; never the active window or the model.
    if (c.alert) {
      if (restrict) return this.#continue(c, restrict[0] as EpisodeRow, "anchor");
      return this.#alertNew(c);
    }
    const cfg = this.#o.config();
    const since = new Date(c.at.getTime() - cfg.activeWindowMinutes * 60_000);
    // 5: the person's active work episode (a chat episode never counts here).
    const active = restrict ? [] : activeEpisodesOf(db, c.chatId, c.sender, since);
    // 5a: certain chat (no IDs): greetings, thanks and banter always; "ok" or emoji only with no active work.
    if (!restrict && !unlinked) {
      const signal = chatSignal(c.text);
      if (signal && (chatWhateverActive(signal) || active.length === 0)) return this.#fresh(c, "chat", {});
      // "keep track of this" names the sender's ongoing conversation: it is promoted there.
      const mine = c.track === undefined ? undefined : this.#conversationOf(c);
      if (mine) return this.#continue(c, mine, "track");
    }
    // 5b: certain in a group when it is the only one; in the DM it goes first.
    let first: EpisodeRow | undefined;
    if (!restrict) {
      if (c.ownerDm) first = active[0];
      else if (active.length === 1 && !unlinked) return this.#continue(c, active[0] as EpisodeRow, "active");
    }
    // 6: the small model over this chat's labelled candidates; with none there is nothing to choose: chat.
    const candidates = restrict ? this.#aliased(restrict, []) : this.#candidates(c.chatId, first);
    if (candidates.length === 0) return this.#fresh(c, "new_empty", {});
    // 6a: only a message that depends on earlier context (or names a candidate) looks at the candidates;
    // a self-contained one is chat, with no model call and no question. Shared IDs are a reference.
    const dep: Dependence = restrict ? { kind: "depends", why: "id" } : contextDependence(c.text, candidates);
    if (dep.kind === "self_contained") return this.#fresh(c, "self_contained", {});
    return this.#modelRoute(c, candidates, dep);
  }

  // ---- The owner's DM ----

  /**
   * The owner's DM (owner decision 2026-12-13, reversing 2026-11-12): one main conversation, and each chat
   * thread a conversation of its own. No model, no candidates, no asking, no chat/work split, no closing or
   * correcting in text. A message in a thread goes to that thread's conversation (started on its first
   * message, continued after); a reply to a coding session's or a job run's message or card goes to that side
   * lane, as everywhere; a reply to FUSHI's routing question from before this still answers it; everything
   * else goes to the main conversation. A quote-reply of any other message, from any time or conversation,
   * only brings its text in (`#quoteChain`, with the floor's rules): it never reopens or switches anything.
   */
  async #routeOwnerDm(c: Ctx): Promise<RouteResult> {
    const db = this.#o.db;
    // FUSHI's routing question from before (the DM asks no more): a reply to it answers it as before; any
    // other message first lets it go to its default, the main conversation.
    const pending = this.#pendingAsk(c);
    if (pending?.viaReply) {
      const answered = await this.#tryAnswer(c, pending.ask, true);
      if (answered) return answered;
    } else if (pending) await this.#defaultAsk(pending.ask, "not_answered");
    // The side lanes first, before the thread rule: a coding session or a job run lives in its own thread
    // (its first message is the thread's root), and a reply to one of its messages, in its thread or quoting
    // it, stays its own.
    const side = this.#sideLane(c);
    // T11: keys link this chat to a topic before the message is placed; "track this as a topic" names the
    // conversation it is sent in.
    const topics = this.#o.topics;
    if (topics) {
      const tm = this.#topicMessage(c);
      this.#topicPending.set(c.dedupId, { m: tm, prep: topics.prepare(tm) });
      const want = !side && c.senderIsOwner ? topicRequest(c.text) : undefined;
      if (want) return this.#ownerTopic(c, want);
    }
    if (side) {
      // Its thread is bound to it, so the thread's later messages find it even when its root is long gone.
      if (c.threadId && side.threadId === undefined)
        bindEpisodeThread(db, side.episodeId, c.chatId, c.threadId);
      if (this.#isStoppedOrEndedSideLane(side)) return this.#handoverToMain(c, side);
      return this.#continue(c, side, c.threadId ? "thread" : "reply");
    }
    if (c.threadId) {
      const ep = episodeByThread(db, c.chatId, c.threadId);
      if (!ep) return this.#new(c, "thread", { chat: true, conversation: "thread" });
      // A thread episode from before this is the thread's conversation from now on.
      if (ep.conversation === undefined) adoptConversation(db, ep.episodeId, "thread");
      const current = getEpisode(db, ep.episodeId) ?? ep;
      if (this.#isStoppedThread(current)) return this.#handoverToMain(c, current);
      return this.#continue(c, current, "thread");
    }
    return this.#toMain(c, "main", {});
  }

  /**
   * A side lane that must hand over to the owner's main DM instead of routing into the lane:
   * - any side lane whose session the owner explicitly stopped (stop card / kill switch), and
   * - a coding lane whose episode closed or has no open session (coding sessions are started from an
   *   approved brief + worktree and are not designed to reopen as an `owner` session on reply).
   * A finished job run closes its session and episode by design (`scheduler.turnEnded`), and a reply to
   * its post is meant to reopen the episode with the job's post as context — so closed job episodes keep
   * routing through `#continue`.
   */
  #isStoppedOrEndedSideLane(ep: EpisodeRow): boolean {
    const open = this.#o.sessions.sessionOf(ep.episodeId) ?? openSessionOfEpisode(this.#o.db, ep.episodeId);
    if (open?.status === "stopped") return true;
    if (ep.origin === "job") return false;
    return ep.status === "closed" || open === undefined;
  }

  /** A DM thread conversation whose session was explicitly stopped by the owner. */
  #isStoppedThread(ep: EpisodeRow): boolean {
    const open = this.#o.sessions.sessionOf(ep.episodeId) ?? openSessionOfEpisode(this.#o.db, ep.episodeId);
    return open?.status === "stopped";
  }

  /**
   * Hands an owner message from a stopped/ended DM thread over to the owner's main DM session, with a short
   * fushid-written note in front. The main session answers in the main DM (never back into the stopped
   * thread), so the owner sees clearly which session answered and no routing loop can form. Never restarts
   * the stopped session, never leaks text written by a marked stopped session, and never routes a non-owner
   * or group message into the owner's DM.
   */
  async #handoverToMain(c: Ctx, stoppedEp: EpisodeRow): Promise<RouteResult> {
    if (!c.ownerDm || !c.senderIsOwner || c.chatKind !== "dm" || c.alert) {
      return this.#recorded(c, "not_owner");
    }
    const db = this.#o.db;
    const open =
      this.#o.sessions.sessionOf(stoppedEp.episodeId) ?? openSessionOfEpisode(db, stoppedEp.episodeId);
    const latest = latestSessionOfEpisode(db, stoppedEp.episodeId);
    const sessionRow = latest ?? (open ? getSession(db, open.sessionId) : undefined);
    const sessionId = sessionRow?.sessionId ?? open?.sessionId;
    const stopped = open?.status === "stopped" || sessionRow?.status === "stopped";
    const marked =
      open?.outsideContent === true ||
      (sessionRow !== undefined &&
        (sessionRow.outsideContent || sessionMarkNow(db, sessionRow.sessionId) !== undefined));
    const note = stoppedThreadHandoverNote(db, stoppedEp, sessionRow, sessionId, stopped, marked);
    const turn = this.#sanitizeHandoverQuotes(c, c.turn);
    const handed: Ctx = {
      ...c,
      threadId: undefined,
      parentId: undefined,
      rootId: undefined,
      turn: { ...turn, handoverNote: note },
    };
    return this.#toMain(handed, "main", {
      audit: {
        handedOverFrom: stoppedEp.episodeId,
        handedOverStatus: stopped ? "stopped" : "ended",
        ...(sessionId ? { handedOverSessionId: sessionId } : {}),
      },
    });
  }

  /**
   * Sanitises a handed-over message's quote context before delivering it to the owner's main DM:
   * - drops ALL FUSHI-authored quote entries (`from === "fushi"` / `quoted.sender === "fushi"`), whether
   *   from the stopped thread or from an earlier main conversation before `/fushi new`, so no session-written
   *   text crosses thread or `/fushi new` boundaries on handover; and
   * - applies the main conversation's `/fushi new` floor (`#floor(c)`, fail-closed on undated messages) to
   *   any remaining non-FUSHI quote entries.
   * Non-FUSHI quotes from after the floor (and attachments/forwards on the owner's own message) stay so
   * taint on the owner's own message is preserved.
   */
  #sanitizeHandoverQuotes(c: Ctx, turn: ComposedTurn): ComposedTurn {
    const floor = this.#floor(c)?.at;
    const next: ComposedTurn = { ...turn };
    let droppedParent = false;
    if (next.quoteChain !== undefined) {
      const kept = next.quoteChain.filter((q) => {
        const sentAt = q.sentAt ?? this.#sentAt(turn.chatId, q.messageId);
        const drop = q.from === "fushi" || beforeFloor(floor, sentAt);
        if (drop && q.messageId === c.parentId) droppedParent = true;
        return !drop;
      });
      if (kept.length === 0) delete next.quoteChain;
      else next.quoteChain = kept;
    }
    if (next.quoted !== undefined) {
      const parentSentAt = c.parentId ? this.#sentAt(turn.chatId, c.parentId) : undefined;
      const dropQuoted =
        droppedParent ||
        next.quoted.sender === "fushi" ||
        (floor !== undefined && beforeFloor(floor, parentSentAt));
      if (dropQuoted) delete next.quoted;
    }
    return next;
  }

  /**
   * Routes a group thread message following the group's own profile rules (never handed to the owner's DM).
   * If the group thread's session is stopped, keeps it stopped (never silently restarted) and sends at most
   * one fixed fushid notice per stop (persisted in the registry audit log across restarts) when the message
   * directly addresses FUSHI (`@mention` or quote-reply of FUSHI). Replies outside the thread omit
   * `inThread` so they never open a spurious new thread.
   */
  async #continueGroupThread(c: Ctx, ep: EpisodeRow, method: "thread" | "reply"): Promise<RouteResult> {
    const open = this.#o.sessions.sessionOf(ep.episodeId) ?? openSessionOfEpisode(this.#o.db, ep.episodeId);
    if (open?.status === "stopped") {
      const res = await this.#continue(c, ep, method, { audit: { threadSessionStopped: open.sessionId } });
      if (this.#stoppedGroupNoticeEligible(c) && this.#shouldNotifyStoppedGroup(open.sessionId, c.at)) {
        const sent = await this.#o.chat
          ?.send(c.chatId, fixedText("stoppedGroupThread"), {
            ...(c.messageId
              ? { replyTo: c.messageId, ...(method === "thread" ? { inThread: true } : {}) }
              : {}),
          })
          .catch(() => ({ ok: false as const, reason: "send_error" }));
        if (sent) {
          this.#o.audit.write({
            actor: open.sessionId,
            kind: "routing.stopped_group_notice",
            decision: sent.ok ? "sent" : "failed",
            refs: { chatId: c.chatId, episodeId: ep.episodeId, method },
          });
        }
        if (c.messageId) this.#o.chat?.unack?.(c.chatId, c.messageId);
      }
      return res;
    }
    return this.#continue(c, ep, method);
  }

  /** Whether a message in a stopped group thread directly addresses FUSHI (eligible for the stopped notice). */
  #stoppedGroupNoticeEligible(c: Ctx): boolean {
    if (c.alert) return false;
    if (c.turn.mentionsBot === true) return true;
    if (c.turn.quoted?.sender === "fushi") return true;
    return (c.turn.quoteChain ?? []).some((q) => !q.root && q.from === "fushi");
  }

  /**
   * Registry-persisted once-per-stop cooldown for `stoppedGroupThread` notices: sends at most once per stop
   * event on a session (surviving fushid restarts, and resetting if the session is resumed and stopped again).
   */
  #shouldNotifyStoppedGroup(sessionId: string, now: Date): boolean {
    const db = this.#o.db;
    const prev = db
      .prepare(
        `SELECT audit_id, at FROM audit
         WHERE kind = 'routing.stopped_group_notice' AND actor = ? AND decision = 'sent'
         ORDER BY audit_id DESC LIMIT 1`,
      )
      .get(sessionId) as { audit_id: number; at: string } | undefined;
    if (!prev) return true;
    const lastStop = db
      .prepare(
        `SELECT audit_id FROM audit
         WHERE kind = 'session.stop' AND json_extract(refs, '$.sessionId') = ?
         ORDER BY audit_id DESC LIMIT 1`,
      )
      .get(sessionId) as { audit_id: number } | undefined;
    if (lastStop !== undefined) return prev.audit_id < lastStop.audit_id;
    const stopStamp = getSession(db, sessionId)?.stoppedAt;
    if (stopStamp !== undefined) return prev.at < stopStamp;
    return now.getTime() - Date.parse(prev.at) >= STOPPED_GROUP_NOTICE_COOLDOWN_MS;
  }

  /**
   * The coding session's or job run's episode a message of the owner's DM belongs to: the one its thread is
   * bound to, else the one of the message it replies to or the thread's root.
   */
  #sideLane(c: Ctx): EpisodeRow | undefined {
    const side = (ep: EpisodeRow | undefined) =>
      ep?.origin === "coding" || ep?.origin === "job" ? ep : undefined;
    const bound = c.threadId ? side(episodeByThread(this.#o.db, c.chatId, c.threadId)) : undefined;
    if (bound) return bound;
    for (const id of [c.parentId, c.rootId]) {
      const ep = id ? side(this.#episodeOfMessage(c.chatId, id)) : undefined;
      if (ep) return ep;
    }
    return undefined;
  }

  /**
   * The owner's DM's main conversation takes the message: the open one, or a new one. The first message
   * after the upgrade that brought conversations carries on the chat episode the owner was in (opened after
   * the chat's last `/fushi new`).
   */
  #toMain(
    c: Ctx,
    method: RouteMethod,
    o: { modelMs?: number; candidates?: string[]; correctedFrom?: string; audit?: Record<string, unknown> },
  ): Promise<RouteResult> {
    const db = this.#o.db;
    let ep = mainConversation(db, c.chatId);
    if (!ep) {
      const open = openChatEpisode(db, c.chatId);
      const floor = chatFloor(db, c.chatId);
      if (
        open &&
        (floor === undefined || Date.parse(open.createdAt) > floor.setAt.getTime()) &&
        adoptConversation(db, open.episodeId, "main")
      )
        ep = getEpisode(db, open.episodeId);
    }
    if (ep) return this.#continue(c, ep, method, { ...o, fresh: true });
    return this.#new(c, method, { ...o, chat: true, conversation: "main" });
  }

  /** The conversation of the owner's DM a message is in (its thread's, else the main one), if open. */
  #dmConversation(c: Ctx): EpisodeRow | undefined {
    const db = this.#o.db;
    if (c.threadId) return episodeByThread(db, c.chatId, c.threadId);
    return mainConversation(db, c.chatId);
  }

  // ---- Quote chains ----

  /**
   * The messages `e` quote-replies, oldest first: its parent, that one's parent, … up to `QUOTE_DEPTH`, then
   * the reply chain's first message (`rootId`) if not already among them. Each is read from the registry,
   * else through the adapter (same chat only); a message that can't be read ends the walk. `chain` is
   * undefined when `e` quotes nothing. Nothing from before the chat's `floor` (its last `/fushi new`) is in
   * it: a message from before it, or one FUSHI can't date, ends the walk, and `parentBeforeFloor` says the
   * quoted message itself is one (owner decision 2026-12-11).
   */
  async #quoteChain(
    e: MessageEvent,
    floor: Date | undefined,
  ): Promise<{ chain: QuoteEntry[] | undefined; parentBeforeFloor: boolean }> {
    if (!e.parentId) return { chain: undefined, parentBeforeFloor: false };
    const newestFirst: QuoteEntry[] = [];
    const walked = new Set<string>([e.messageId]);
    let rootId = e.rootId;
    let next: string | undefined = e.parentId;
    for (let depth = 0; next !== undefined && depth < QUOTE_DEPTH && !walked.has(next); depth++) {
      walked.add(next);
      const got = await this.#quoted(e.chatId, e.chatKind, next);
      const sentAt = got?.entry.sentAt ?? this.#sentAt(e.chatId, next);
      if (beforeFloor(floor, sentAt)) {
        if (depth === 0) return { chain: undefined, parentBeforeFloor: true };
        break;
      }
      if (!got) break;
      newestFirst.push(got.entry);
      rootId ??= got.rootId;
      next = got.parentId;
    }
    if (rootId !== undefined && !walked.has(rootId)) {
      const got = await this.#quoted(e.chatId, e.chatKind, rootId);
      if (got && !beforeFloor(floor, got.entry.sentAt)) newestFirst.push({ ...got.entry, root: true });
    }
    return { chain: newestFirst.reverse(), parentBeforeFloor: false };
  }

  /**
   * The chat's last `/fushi new` as routing heeds it, or undefined. Undefined in the owner's DM under the
   * owner's `sessions.ownerDm.whenMarked: keep` (owner decision 2026-12-13): a marked conversation there keeps
   * its capabilities, so the floor would only cut the owner off from their own history. A quote then keeps
   * its text and a reply, an ID or a thread may take a closed conversation up again, as before the floor;
   * what it reads marks as it does anywhere else. The floor stays recorded, for a return to `restrict`.
   */
  #floor(c: Ctx): ChatFloor | undefined {
    if (c.ownerDm && keepWhenMarked(c.profile, false, this.#o.ownerDm?.()) !== undefined) return undefined;
    return chatFloor(this.#o.db, c.chatId);
  }

  /**
   * Whether a message is one `/fushi new` leaves as it was, so a reply to it keeps today's routing and quote
   * whenever it was sent: FUSHI's routing question (an ask), or a message of a coding session's or a job
   * run's conversation (the command never closes those).
   */
  #untouchedByNew(chatId: string, messageId: string): boolean {
    if (askByMessage(this.#o.db, chatId, messageId) !== undefined) return true;
    const ep = this.#episodeOfMessage(chatId, messageId);
    return ep?.origin === "coding" || ep?.origin === "job";
  }

  /**
   * When a message of the chat was sent, as FUSHI recorded it (the router's row, else the outbox row that
   * sent one of FUSHI's own), or undefined.
   */
  #sentAt(chatId: string, messageId: string): string | undefined {
    return (
      chatMessage(this.#o.db, chatId, messageId)?.sentAt ??
      outboxSentMessage(this.#o.db, chatId, messageId)?.createdAt
    );
  }

  /**
   * A quote-reply to a message from before the chat's last `/fushi new` (owner decision 2026-12-11): the
   * message is routed as if it quoted nothing (no reply chain or thread back to an old conversation, and no
   * quoted text, so nothing of it marks), and fushid says so in one fixed line.
   */
  #dropQuote(c: Ctx): void {
    c.parentId = undefined;
    c.rootId = undefined;
    // A thread of the owner's DM is a conversation of its own, not a way back into an old one: the message
    // stays in it, without the quoted text.
    if (!c.ownerDm) c.threadId = undefined;
    const { quoted: _, quoteChain: __, ...turn } = c.turn;
    c.turn = turn;
    void this.#o.chat
      ?.send(c.chatId, fixedText("quoteBeforeNew"), c.messageId ? { replyTo: c.messageId } : {})
      .catch(() => undefined);
    this.#o.audit.write({
      actor: c.sender,
      kind: "routing.floor",
      decision: "quote_dropped",
      refs: { chatId: c.chatId, messageId: c.messageId ?? null },
    });
  }

  async #quoted(
    chatId: string,
    chatKind: ChatKind,
    messageId: string,
  ): Promise<{ entry: QuoteEntry; parentId?: string; rootId?: string } | undefined> {
    const acl = this.#o.acl();
    // The owner's commands and fushid's answers to them never reach a session (T18): the walk ends there.
    if (isCommandMessage(this.#o.db, chatId, messageId)) return undefined;
    const isAlert = (sender: string) =>
      acl.alertSources.some((a) => a.id === sender && (a.chats === "all" || a.chats.includes(chatId)));
    const fromOf = (sender: string, fushi: boolean): QuoteEntry["from"] =>
      fushi ? "fushi" : sender === acl.owner.id ? "owner" : isAlert(sender) ? "alert" : "person";
    const row = chatMessage(this.#o.db, chatId, messageId);
    const stored = row && {
      entry: {
        messageId,
        from: fromOf(row.sender, row.fromFushi),
        ...(row.fromFushi ? {} : { sender: row.sender }),
        sentAt: row.sentAt,
        ...(isForwardText(row.text)
          ? { text: cut(row.text, QUOTE_FORWARD_CHARS), forward: true as const }
          : {
              text: cut(
                row.text.trim() === "" ? "[attachment or other content]" : row.text,
                QUOTE_ENTRY_CHARS,
              ),
            }),
        ...(row.contentType ? { contentType: row.contentType } : {}),
      },
      ...(row.parentId ? { parentId: row.parentId } : {}),
      ...(row.rootId ? { rootId: row.rootId } : {}),
    };
    if (row && !row.fromFushi && row.sender === acl.owner.id && OWNER_COMMAND.test(row.text.trim()))
      return undefined;
    // A stored row with no text (an image, a forward recorded before its transcript, a card) is read back
    // from the platform, which gives its placeholders and transcript; a failed read keeps the placeholder.
    if (stored && row.text.trim() !== "") return stored;
    const read = this.#o.readMessage;
    if (!read) return stored;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const got = await Promise.race([
      read(chatId, messageId, chatKind).catch((err: unknown) => {
        this.#log(`router: quoted message not read: ${(err as Error).message.slice(0, 200)}`);
        return undefined;
      }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), this.#o.quoteReadTimeoutMs ?? 3_000);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    // Same chat only, whatever the adapter answered.
    if (!got || got.message.chatId !== chatId || got.message.messageId !== messageId) return stored;
    const m = got.message;
    // The read's text goes into the stored row, so the next quote of it needs no read (an unreadable
    // forward or a card with no text stays empty: read again next time).
    const sticker = got.kind === "other" && got.message.sticker !== undefined;
    const fresh = m.text.trim() !== "" || m.attachments.length > 0 || sticker ? contentText(m) : "";
    if (row && fresh !== "" && m.text !== FORWARD_UNREADABLE)
      setChatMessageText(this.#o.db, chatId, messageId, fresh);
    const sender = got.kind === "other" ? got.message.senderId : undefined;
    const owner =
      got.kind === "other" &&
      got.message.senderId === acl.owner.id &&
      got.message.tenantId === acl.owner.tenantId;
    if (owner && (OWNER_COMMAND.test(m.text.trim()) || (chatKind === "dm" && isRunningQuestion(m.text))))
      return undefined;
    return {
      entry: {
        messageId,
        from: got.kind === "own" ? "fushi" : owner ? "owner" : fromOf(sender ?? "", false),
        ...(sender ? { sender } : {}),
        ...(m.sentAt ? { sentAt: m.sentAt } : {}),
        ...(m.contentType === "forward"
          ? { text: cut(contentText(m), QUOTE_FORWARD_CHARS), forward: true as const }
          : { text: cut(contentText(m), QUOTE_ENTRY_CHARS) }),
        ...(m.contentType !== "text" && m.contentType !== "post" ? { contentType: m.contentType } : {}),
      },
      ...(m.parentId ? { parentId: m.parentId } : {}),
      ...(m.rootId ? { rootId: m.rootId } : {}),
    };
  }

  async #modelRoute(c: Ctx, candidates: ModelCandidate[], dep: Dependence): Promise<RouteResult> {
    // The sender's ongoing conversation is shown (never a candidate): a follow-up of it is "new".
    const conv = this.#conversationOf(c);
    const { choice, ms } = await this.#runModel(
      buildPrompt({
        candidates,
        message: this.#promptMessage(c),
        ...(conv
          ? { conversation: { lastActiveAt: conv.lastActivityAt, recent: this.#recentLines(conv.episodeId) } }
          : {}),
        dependence: dep.kind === "depends" ? "depends" : "uncertain",
        now: c.at,
      }),
      candidates,
    );
    const ids = candidates.map((x) => x.id);
    const o = { modelMs: ms, candidates: ids, among: episodeCount(candidates) };
    const depends = dep.kind === "depends";
    // No usable output (a timeout, an error, output refused): never a question (owner decision,
    // 2026-11-13, after three live timeouts in a row each made FUSHI ask): the message is chat, answered in
    // the sender's ongoing chat episode or a new one.
    if (!choice) return this.#fresh(c, "model_fallback", o);
    // Asking is only for a context-dependent message: one the check couldn't place needs the model to say so.
    if (choice.kind === "ask" && !depends && !choice.dependsOnContext) return this.#fresh(c, "model_new", o);
    return this.#apply(c, choice, o);
  }

  #apply(
    c: Ctx,
    choice: ModelChoice,
    o: { modelMs: number; candidates: string[]; among: number; method?: RouteMethod; correctedFrom?: string },
  ): Promise<RouteResult> {
    const db = this.#o.db;
    switch (choice.kind) {
      case "continue": {
        const ep = getEpisode(db, choice.candidate.id) as EpisodeRow;
        return this.#continue(c, ep, o.method ?? "model_continue", { ...o, topic: ep.label || choice.label });
      }
      case "attach": {
        const topic = this.#topicRow(c.chatId, choice.candidate.id);
        if (topic) return this.#new(c, o.method ?? "model_topic", { ...o, topic });
        return this.#new(c, o.method ?? "model_new", { ...o, label: choice.label });
      }
      case "ask":
        return this.#ask(c, choice.candidates, o);
      case "new":
        // Chat by default; a message corrected out of the chat episode gets a labelled episode instead.
        if (o.correctedFrom && getEpisode(db, o.correctedFrom)?.kind === "chat")
          return this.#new(c, o.method ?? "model_new", { ...o, label: choice.label });
        return this.#fresh(c, o.method ?? "model_new", o);
    }
  }

  // ---- Outcomes ----

  async #continue(
    c: Ctx,
    found: EpisodeRow,
    method: RouteMethod,
    o: {
      topic?: string;
      /** How many open episodes the router chose this one from: 2 or more lets the reply name it once. */
      among?: number;
      modelMs?: number;
      candidates?: string[];
      correctedFrom?: string;
      audit?: Record<string, unknown>;
      /** Chat by default (`#fresh`): the message didn't point at this episode, so it is no return. */
      fresh?: boolean;
    } = {},
  ): Promise<RouteResult> {
    const db = this.#o.db;
    // `/fushi new` is a hard boundary (owner decision 2026-12-11): a conversation closed by the time it ran
    // is never taken up again (an ID it held, its thread), so its mark can't come back; the message is chat
    // instead. A coding session's or a job run's conversation is left as it was, as the command leaves them,
    // and so is every one in the owner's DM under `whenMarked: keep` (`#floor`).
    const floor = this.#floor(c);
    if (
      found.status === "closed" &&
      found.origin !== "coding" &&
      found.origin !== "job" &&
      // A thread of the owner's DM is a conversation `/fushi new` leaves as it is.
      !(c.ownerDm && found.conversation === "thread") &&
      floor !== undefined &&
      (found.closedAt === undefined || Date.parse(found.closedAt) <= floor.setAt.getTime())
    ) {
      // The thread stays the old conversation's: the new one doesn't take it over.
      c.threadId = undefined;
      return this.#fresh(c, method, {
        ...(o.modelMs === undefined ? {} : { modelMs: o.modelMs }),
        ...(o.candidates ? { candidates: o.candidates } : {}),
        ...(o.correctedFrom ? { correctedFrom: o.correctedFrom } : {}),
        audit: { ...o.audit, beforeFloor: found.episodeId },
      });
    }
    let ep = found;
    const idleMs = c.at.getTime() - Date.parse(ep.lastActivityAt);
    if (ep.status === "closed") reopenEpisode(db, ep.episodeId, c.at);
    if (ep.kind === "chat") {
      // Promoted when asked to track it, or when someone comes back to it after the chat window while
      // other labelled work is open here (the router has to tell them apart from now on).
      if (c.track !== undefined) promoteChat(db, ep.episodeId, "explicit", c.track, this.#o.audit);
      else if (!o.fresh && idleMs >= this.#chatWindowMs() && openEpisodes(db, c.chatId, 1).length > 0)
        promoteChat(db, ep.episodeId, "returned", "", this.#o.audit);
      ep = getEpisode(db, ep.episodeId) ?? ep;
    }
    // Episodes are bookkeeping: the session hears the subject only when the router chose among several.
    const among = o.among ?? 0;
    const topic = o.topic && among >= 2 && ep.kind === "work" ? o.topic : undefined;
    const turn: ComposedTurn = topic ? { ...c.turn, topic, chosenAmong: among } : c.turn;
    let delivered: DeliverResult;
    if (this.#o.sessions.sessionOf(ep.episodeId)) delivered = this.#o.sessions.deliver(ep.episodeId, turn);
    else {
      // No open session (the episode closed, or its session ended): a fresh one, seeded from what it knew. A
      // conversation of the owner's DM whose session the skills check ended resumes its runtime conversation;
      // one the owner killed starts fresh (owner decision 2026-12-13: a kill drops what steered it).
      const summary = ep.summary || lastSessionSummary(db, ep.episodeId) || "";
      const topic = ep.topicId ? this.#topicTitle(ep.topicId) : undefined;
      const resume = ep.conversation !== undefined ? resumableConversationRef(db, ep.episodeId) : undefined;
      this.#o.sessions.start({
        episodeId: ep.episodeId,
        chatId: c.chatId,
        profile: c.profile,
        first: [turn],
        ...(resume ? { resume } : {}),
        ...(ep.label ? { label: ep.label } : {}),
        ...(summary || ep.topicId
          ? {
              seed: {
                ...(summary ? { summary } : {}),
                ...(topic ? { topic } : {}),
                ...(ep.topicId ? { topicId: ep.topicId } : {}),
              },
            }
          : {}),
      });
      delivered = "started";
    }
    this.#linked(c, ep.episodeId, method, o);
    return {
      kind: "continue",
      episodeId: ep.episodeId,
      method,
      ...(topic ? { topic } : {}),
      delivered,
    };
  }

  /**
   * Chat by default: the chat's open chat episode takes the message, or a new one starts (no label, no
   * candidate). One idle past the chat window (not yet swept) is closed first: this is a new conversation.
   */
  #fresh(
    c: Ctx,
    method: RouteMethod,
    o: { modelMs?: number; candidates?: string[]; correctedFrom?: string; audit?: Record<string, unknown> },
  ): Promise<RouteResult> {
    const db = this.#o.db;
    // The owner's DM has one main conversation: it takes what would be chat anywhere else (an ask's default).
    if (c.ownerDm && !c.alert) return this.#toMain(c, method, o);
    let ep = openChatEpisode(db, c.chatId);
    if (ep && Date.parse(ep.lastActivityAt) <= c.at.getTime() - this.#chatWindowMs() && !this.#held(ep)) {
      if (!promoteIfLasting(db, ep.episodeId, this.#o.audit)) this.#close(ep, "fushid:idle", c.at);
      ep = undefined;
    }
    if (ep) return this.#continue(c, ep, method, { ...o, fresh: true });
    return this.#new(c, method, { ...o, chat: true });
  }

  /** The sender's ongoing conversation: the chat's open chat episode, theirs within the chat window. */
  #conversationOf(c: Ctx): EpisodeRow | undefined {
    if (c.ownerDm && !c.alert) return this.#dmConversation(c);
    return openChatEpisode(this.#o.db, c.chatId, {
      person: c.sender,
      since: new Date(c.at.getTime() - this.#chatWindowMs()),
    });
  }

  #chatWindowMs(): number {
    return (this.#o.chatIdleMinutes ?? this.#o.config().chatWindowMinutes ?? CHAT_IDLE_MINUTES) * 60_000;
  }

  /** A stopped session holds its episode for the owner's start; a running turn is activity. */
  #held(ep: EpisodeRow): boolean {
    const s = this.#o.sessions.sessionOf(ep.episodeId);
    // T12: a coding episode is closed by the coding desk only (its idle card, Q2), never by idling here.
    if (ep.origin === "coding" && s !== undefined) return true;
    return (
      s !== undefined && (s.status === "stopped" || s.turn === "thinking" || s.turn === "waiting_approval")
    );
  }

  async #new(
    c: Ctx,
    method: RouteMethod,
    o: {
      label?: string;
      topic?: TopicCandidateRow;
      modelMs?: number;
      candidates?: string[];
      correctedFrom?: string;
      audit?: Record<string, unknown>;
      /** The chat's chat episode: no label, no topic. */
      chat?: boolean;
      /** The owner's DM's main conversation or a thread's (a chat episode). */
      conversation?: EpisodeConversation;
    },
  ): Promise<RouteResult> {
    const db = this.#o.db;
    const episodeId = this.#id("episode");
    const label = o.chat ? "" : o.topic?.title || o.label || openerLabel(c.text);
    createEpisode(db, {
      episodeId,
      chatId: c.chatId,
      label,
      origin: c.alert ? "alert" : "message",
      ...(o.chat ? { kind: "chat" as const } : {}),
      ...(o.conversation ? { conversation: o.conversation } : {}),
      ...(method === "thread" && c.threadId ? { threadId: c.threadId } : {}),
      ...(o.topic ? { topicId: o.topic.topicId, summary: o.topic.summary } : {}),
      ...(c.messageId ? { rootMessageId: c.messageId } : {}),
      at: c.at,
    });
    this.#o.sessions.start({
      episodeId,
      chatId: c.chatId,
      profile: c.profile,
      first: [c.turn],
      ...(label ? { label } : {}),
      ...(o.topic
        ? {
            seed: {
              ...(o.topic.summary ? { summary: o.topic.summary } : {}),
              topic: o.topic.title,
              topicId: o.topic.topicId,
            },
          }
        : {}),
    });
    if (o.topic) touchTopic(db, o.topic.topicId, c.at);
    this.#linked(c, episodeId, method, o);
    // "keep track of this" opening a conversation: it is labelled from the start (never one of the owner's
    // DM's conversations, which have nothing to be told apart from).
    if (o.chat && c.track !== undefined && !o.conversation)
      promoteChat(db, episodeId, "explicit", c.track || c.text, this.#o.audit);
    return { kind: "new", episodeId, method, delivered: "started" };
  }

  #alertNew(c: Ctx): Promise<RouteResult> | RouteResult {
    const cap = this.#o.config().alertEpisodesPerHour;
    if (countAlertEpisodes(this.#o.db, c.chatId, new Date(c.at.getTime() - 60 * 60_000)) >= cap)
      return this.#recorded(c, "alert_storm");
    return this.#new(c, "alert_new", {});
  }

  /** Asks between two or three existing candidates (never one against "new"); the default is a new episode. */
  async #ask(
    c: Ctx,
    asked: readonly ModelCandidate[],
    o: { modelMs?: number; candidates?: string[] },
  ): Promise<RouteResult> {
    const db = this.#o.db;
    const list = asked.filter((x, i) => asked.findIndex((y) => y.id === x.id) === i).slice(0, 3);
    if (list.length < 2) return this.#fresh(c, "model_fallback", o);
    const window = this.#askWindow(c.chatKind);
    const question = askQuestion({
      message: c.text,
      options: list,
      windowMinutes: window,
      compact: c.chatKind === "group",
      now: c.at,
      ...(this.#o.timeZone ? { timeZone: this.#o.timeZone } : {}),
    });
    const askId = this.#id("ask");
    createAsk(db, {
      askId,
      chatId: c.chatId,
      asker: c.sender,
      held: [{ turn: c.turn, anchors: c.anchors, alsoMessages: c.alsoMessages }],
      candidates: list.map((x) => ({ kind: x.kind, id: x.id, label: x.label })),
      question,
      at: c.at,
      expiresAt: new Date(c.at.getTime() + window * 60_000),
    });
    recordDecision(db, {
      dedupId: c.dedupId,
      chatId: c.chatId,
      ...(c.messageId ? { messageId: c.messageId } : {}),
      sender: c.sender,
      method: "ask",
      candidates: list.map((x) => x.id),
      ...(o.modelMs === undefined ? {} : { modelMs: o.modelMs }),
      at: c.at,
    });
    this.#audit(c, "ask", { askId, candidates: list.length, modelMs: o.modelMs ?? null, default: "new" });
    const chat = this.#o.chat;
    if (chat) {
      const r = await chat
        .send(
          c.chatId,
          { form: "text", text: question, ...(c.chatKind === "group" ? { mention: [c.sender] } : {}) },
          c.messageId ? { replyTo: c.messageId } : {},
        )
        .catch((err: unknown) => ({ ok: false as const, reason: (err as Error).message }));
      if (r.ok) {
        setAskMessage(db, askId, r.messageId);
        recordChatMessage(db, {
          chatId: c.chatId,
          messageId: r.messageId,
          sender: "fushi",
          fromFushi: true,
          sentAt: this.#now(),
          text: question,
        });
      } else this.#log(`router: ask in ${c.chatId} not sent: ${r.reason}`);
    }
    return { kind: "ask", askId };
  }

  #askWindow(kind: "dm" | "group"): number {
    const cfg = this.#o.config();
    return cfg.askWindowMinutes ?? (kind === "dm" ? cfg.askWindowDmMinutes : cfg.askWindowGroupMinutes);
  }

  /** The sender's open ask in this chat: the one their message quote-replies, else their latest. */
  #pendingAsk(c: Ctx): { ask: AskRow; viaReply: boolean } | undefined {
    const db = this.#o.db;
    for (const id of [c.parentId, c.rootId]) {
      if (!id) continue;
      const ask = askByMessage(db, c.chatId, id);
      if (ask?.status === "open" && ask.asker === c.sender) return { ask, viaReply: true };
    }
    const ask = openAskFor(db, c.chatId, c.sender, c.at);
    return ask ? { ask, viaReply: false } : undefined;
  }

  /**
   * The asker's message as an answer: a thread, reply chain or exact ID of an asked episode, then
   * `1`/"the second one", "new"/"neither", a word unique to one asked label, then one model try over the
   * asked set only. An answer sends the held message and the answer, as one turn, where it points. A
   * message that isn't one sends the held message to the default and returns undefined (route it as
   * usual); a quote-reply to the question that says nothing clear goes to the default with it.
   */
  async #tryAnswer(c: Ctx, ask: AskRow, viaReply: boolean): Promise<RouteResult | undefined> {
    const db = this.#o.db;
    const asked = this.#askedCandidates(ask);
    const isAsked = (ep: EpisodeRow | undefined): ep is EpisodeRow =>
      ep !== undefined && asked.some((x) => x.kind === "episode" && x.id === ep.episodeId);
    let target: Target | undefined;
    if (!viaReply) {
      const ep = c.threadId ? episodeByThread(db, c.chatId, c.threadId) : undefined;
      if (isAsked(ep)) target = { kind: "episode", episode: ep };
      for (const id of [c.parentId, c.rootId]) {
        if (target || !id) continue;
        const ep = this.#episodeOfMessage(c.chatId, id);
        if (isAsked(ep)) target = { kind: "episode", episode: ep };
      }
    }
    if (!target && c.anchors.length > 0) {
      const open = episodesWithAnchors(
        db,
        c.chatId,
        c.anchors.map((a) => a.anchor),
      ).filter((x) => x.status === "open" && isAsked(x));
      if (open.length === 1) target = { kind: "episode", episode: open[0] as EpisodeRow };
    }
    let method = "matched";
    if (!target) {
      const i = ordinalAnswer(c.text, asked.length);
      if (i !== undefined) target = this.#targetOf(asked[i] as ModelCandidate, c.chatId);
    }
    if (!target && newAnswer(c.text)) target = { kind: "new" };
    if (!target) {
      const m = uniqueLabelMatch(c.text, asked);
      if (m) target = this.#targetOf(m, c.chatId);
    }
    let modelMs: number | undefined;
    if (!target && asked.length > 0) {
      const held = (ask.held[0] as { turn?: ComposedTurn } | undefined)?.turn;
      const r = await this.#runModel(
        buildPrompt({
          candidates: asked,
          message: this.#promptMessage(c),
          answering: { question: ask.question, held: held?.text ?? "" },
          now: c.at,
        }),
        asked,
      );
      modelMs = r.ms;
      if (r.choice?.kind === "continue" || r.choice?.kind === "attach")
        target = this.#targetOf(r.choice.candidate, c.chatId);
      method = "model";
    }
    if (!target && !viaReply) {
      await this.#defaultAsk(ask, "not_answered");
      return undefined;
    }
    const unsure = !target;
    const final: Target = target ?? { kind: "new" };
    const resolved = resolveAsk(
      db,
      ask.askId,
      "answered",
      final.kind === "episode" ? final.episode.episodeId : undefined,
      c.at,
    );
    // Resolved under us (a restart race): the message routes as if there were no ask.
    if (!resolved) return undefined;
    this.#o.audit.write({
      actor: c.sender,
      kind: "routing.answer",
      decision: final.kind,
      refs: { chatId: c.chatId, askId: ask.askId, how: unsure ? "none" : method, modelMs: modelMs ?? null },
    });
    const held = this.#heldCtx(ask, c.at);
    if (!held) return undefined;
    const note = unsure
      ? `FUSHI asked "${ask.question}" and couldn't tell from the answer "${c.text}": treat this as a new question`
      : `FUSHI asked "${ask.question}"; the answer: ${c.text}`;
    const merged = this.#merge(held, c, note);
    return this.#to(merged, final, "answer", {
      among: episodeCount(asked),
      ...(modelMs === undefined ? {} : { modelMs }),
    });
  }

  /**
   * An ask left unanswered (its window ran out, or the asker wrote something else) sends its held message
   * to the default the question stated, a new episode, where it is answered; audited `ask_defaulted`.
   */
  async #defaultAsk(ask: AskRow, why: "expired" | "not_answered"): Promise<void> {
    const at = this.#now();
    if (!resolveAsk(this.#o.db, ask.askId, "expired", undefined, at)) return;
    const held = this.#heldCtx(ask, at);
    if (!held) return;
    const how = why === "expired" ? "got no answer" : "the next message didn't answer it";
    held.turn = {
      ...held.turn,
      text: `${held.turn.text}\n\n(FUSHI asked which thread this belonged to and ${how}: treat it as a new question)`,
    };
    await this.#fresh(held, "ask_defaulted", { audit: { askId: ask.askId, why } });
  }

  /** Expired asks of this chat go to their default, before the chat's next message. */
  async #flushExpired(chatId: string): Promise<void> {
    for (const ask of expiredAsks(this.#o.db, this.#now(), chatId)) await this.#defaultAsk(ask, "expired");
  }

  // ---- Corrections and closing in text ----

  async #maybeCorrection(c: Ctx): Promise<RouteResult | undefined> {
    const phrase = correctionRequest(c.text);
    if (phrase === undefined) return undefined;
    const cfg = this.#o.config();
    const last = lastDecisionFor(
      this.#o.db,
      c.chatId,
      c.sender,
      new Date(c.at.getTime() - cfg.activeWindowMinutes * 60_000),
    );
    // A thread is certain: a message posted in one stays there.
    if (!last?.episodeId || last.method === "thread") return undefined;
    return this.#correct(last, phrase || c.text, c);
  }

  /**
   * Moves a wrongly routed message (with FUSHI's replies to it) to where it belongs: a label the hint
   * names, else the model over the chat's other candidates. The wrong session is told to leave it.
   */
  async #correct(last: DecisionRow, hint: string, by: Ctx | undefined): Promise<RouteResult> {
    const db = this.#o.db;
    const wrong = getEpisode(db, last.episodeId as string) as EpisodeRow;
    const turn = last.turn as ComposedTurn;
    const at = this.#now();
    const others = this.#candidates(wrong.chatId, undefined, wrong.episodeId);
    let choice: ModelChoice | undefined;
    let modelMs: number | undefined;
    const named = uniqueLabelMatch(hint, others);
    if (named)
      choice =
        named.kind === "episode"
          ? { kind: "continue", candidate: named, label: named.label }
          : { kind: "attach", candidate: named, label: named.label };
    else if (others.length > 0) {
      const r = await this.#runModel(
        buildPrompt({
          candidates: others,
          message: { from: turn.senderIsOwner ? "the owner" : "a person", text: turn.text },
          correction: { wrongLabel: wrong.label, hint },
          now: at,
        }),
        others,
      );
      choice = r.choice;
      modelMs = r.ms;
    }
    const moved = this.#storedCtx(turn, [], at);
    moved.alsoMessages.push(...fushiMessagesSince(db, wrong.episodeId, last.at));
    if (by?.messageId) moved.alsoMessages.push(by.messageId);
    const text = by
      ? `${turn.text}\n\n(This was first taken as part of "${wrong.label}"; the sender corrected it: ${by.text})`
      : `${turn.text}\n\n(This was first taken as part of "${wrong.label}" and moved here.)`;
    moved.turn = { ...moved.turn, text };
    const wrongSession = this.#o.sessions.sessionOf(wrong.episodeId);
    if (wrongSession)
      this.#o.sessions.addNote(
        wrongSession.sessionId,
        `the message "${turn.text.slice(0, 120)}" belonged to another thread and was moved there: don't answer it here`,
      );
    this.#o.audit.write({
      actor: by?.sender ?? "fushid",
      kind: "routing.corrected",
      decision: choice?.kind ?? "new",
      refs: {
        chatId: wrong.chatId,
        from: wrong.episodeId,
        via: by ? "text" : "misrouted",
        modelMs: modelMs ?? null,
      },
    });
    const o = {
      modelMs: modelMs ?? 0,
      candidates: others.map((x) => x.id),
      among: episodeCount(others),
      method: "correction" as const,
      correctedFrom: wrong.episodeId,
    };
    if (!choice)
      return wrong.kind === "chat"
        ? this.#new(moved, "correction", { correctedFrom: wrong.episodeId })
        : this.#fresh(moved, "correction", { correctedFrom: wrong.episodeId });
    return this.#apply(moved, choice, o);
  }

  /** "done with the checkout one" from the owner: that episode closes and FUSHI says so. */
  #ownerClose(c: Ctx): RouteResult | undefined {
    if (!c.senderIsOwner) return undefined;
    const phrase = closeRequest(c.text);
    if (phrase === undefined) return undefined;
    const db = this.#o.db;
    let ep: EpisodeRow | undefined;
    if (phrase === "this") {
      if (c.threadId) ep = episodeByThread(db, c.chatId, c.threadId);
      for (const id of [c.parentId, c.rootId]) if (!ep && id) ep = this.#episodeOfMessage(c.chatId, id);
      if (!ep) {
        const cfg = this.#o.config();
        ep = activeEpisodesOf(
          db,
          c.chatId,
          c.sender,
          new Date(c.at.getTime() - cfg.activeWindowMinutes * 60_000),
        )[0];
      }
    } else {
      const open = openEpisodes(db, c.chatId, this.#o.config().maxOpenEpisodes).map((x) => ({
        ...x,
        extra: anchorWords(anchorsOf(db, x.episodeId)),
      }));
      ep = uniqueLabelMatch(phrase, open);
    }
    if (ep?.status !== "open") return undefined;
    this.#close(ep, c.sender, c.at);
    setMessageEpisode(db, c.chatId, c.messageId ? [c.messageId] : [], ep.episodeId);
    recordDecision(db, {
      dedupId: c.dedupId,
      chatId: c.chatId,
      ...(c.messageId ? { messageId: c.messageId } : {}),
      sender: c.sender,
      episodeId: ep.episodeId,
      method: "closed",
      at: c.at,
    });
    void this.#o.chat
      ?.send(
        c.chatId,
        { form: "text", text: `Closed: ${ep.label}.` },
        c.messageId ? { replyTo: c.messageId } : {},
      )
      .catch(() => undefined);
    return { kind: "closed", episodeId: ep.episodeId };
  }

  /**
   * `/fushi new` in the owner's DM (owner decision 2026-12-13): ends the main conversation, marked or not,
   * so the owner's next message starts a new one (a turn still running in it is stopped). Threads, coding
   * sessions and job runs stay as they are. Whether one was open.
   */
  endConversation(chatId: string, by: string): boolean {
    const ep = mainConversation(this.#o.db, chatId);
    if (!ep) return false;
    this.#close(ep, by, this.#now());
    return true;
  }

  /**
   * `/fushi new` (safeguards §4 step 4): closes the chat's open conversations any of whose sessions read
   * outside content in a profile with a tainted variant (the owner's), chat and labelled ones, so the owner's
   * next message starts a clean one. That counts one whose marked session already ended while the
   * conversation stayed open (its next session would start marked from it). Never a coding session's episode
   * (closed by the coding desk only: its tree and branch), a job run's, or a thread conversation of the
   * owner's DM (owner decision 2026-12-13: `/fushi new` leaves threads as they are); the DM's main
   * conversation is ended by `endConversation` first, marked or not. The command then sets the chat's floor,
   * so nothing takes the owner back into one: a quote-reply to one of their messages starts without it, and
   * an ID or thread they hold in a group starts a new conversation (`#continue`); under the owner's
   * `whenMarked: keep` they route as before the floor (`#floor`). Returns how many it closed.
   */
  closeMarked(chatId: string, by: string): number {
    const db = this.#o.db;
    const open = db
      .prepare("SELECT episode_id FROM episodes WHERE chat_id = ? AND status = 'open'")
      .all(chatId) as Array<{ episode_id: string }>;
    let n = 0;
    for (const { episode_id } of open) {
      if (openSessionOfEpisode(db, episode_id)?.jobId !== undefined) continue;
      // Marked now: a session whose every reason the owner has trusted in the conversation isn't.
      if (!markedProfilesOfEpisode(db, episode_id).some((p) => hasVariant(p))) continue;
      const ep = getEpisode(db, episode_id);
      // A thread of the owner's DM is a conversation `/fushi new` leaves as it is (owner decision 2026-12-13).
      if (!ep || ep.origin === "coding" || ep.origin === "job" || ep.conversation === "thread") continue;
      this.#close(ep, by, this.#now());
      n++;
    }
    return n;
  }

  /**
   * `/fushi new` after a skills change (skills management): closes the chat's open conversations whose
   * running process started with other skills than the lock gives now (`stale`), so the next message starts
   * one with the new set. Never a coding session's episode or a job run's. Returns how many it closed.
   */
  closeStaleSkills(chatId: string, by: string, stale: (sessionId: string) => boolean): number {
    const db = this.#o.db;
    const open = db
      .prepare("SELECT episode_id FROM episodes WHERE chat_id = ? AND status = 'open'")
      .all(chatId) as Array<{ episode_id: string }>;
    let n = 0;
    for (const { episode_id } of open) {
      const s = openSessionOfEpisode(db, episode_id);
      if (!s || s.jobId !== undefined || !stale(s.sessionId)) continue;
      const ep = getEpisode(db, episode_id);
      if (!ep || ep.origin === "coding" || ep.origin === "job" || ep.conversation === "thread") continue;
      this.#close(ep, by, this.#now());
      n++;
    }
    return n;
  }

  #close(ep: EpisodeRow, by: string, at: Date): void {
    const db = this.#o.db;
    if (!closeEpisodeRow(db, ep.episodeId, by, at)) return;
    const summary = lastSessionSummary(db, ep.episodeId);
    if (summary && !ep.summary) setEpisodeSummary(db, ep.episodeId, summary);
    this.#o.sessions.closeEpisode(ep.episodeId, by);
    this.#o.audit.write({
      actor: by,
      kind: "episode.closed",
      decision: by === "fushid:idle" ? "idle" : "owner",
      refs: { chatId: ep.chatId, episodeId: ep.episodeId },
    });
  }

  // ---- Helpers ----

  #to(
    c: Ctx,
    t: Target,
    method: RouteMethod,
    o: { modelMs?: number; correctedFrom?: string; among?: number },
  ): Promise<RouteResult> {
    const { among, ...rest } = o;
    if (t.kind === "episode")
      return this.#continue(c, t.episode, method, { ...o, topic: t.episode.label, among: among ?? 0 });
    if (t.kind === "topic") return this.#new(c, method, { ...rest, topic: t.topic });
    return this.#fresh(c, method, rest);
  }

  #linked(
    c: Ctx,
    episodeId: string,
    method: RouteMethod,
    o: { modelMs?: number; candidates?: string[]; correctedFrom?: string; audit?: Record<string, unknown> },
  ): void {
    const db = this.#o.db;
    setMessageEpisode(db, c.chatId, [...(c.messageId ? [c.messageId] : []), ...c.alsoMessages], episodeId);
    touchEpisode(db, episodeId, c.at);
    if (!c.alert) touchPerson(db, episodeId, c.sender, c.at);
    addAnchors(db, episodeId, c.chatId, c.anchors, c.at);
    recordDecision(db, {
      dedupId: c.dedupId,
      chatId: c.chatId,
      ...(c.messageId ? { messageId: c.messageId } : {}),
      sender: c.sender,
      episodeId,
      method,
      ...(o.candidates ? { candidates: o.candidates } : {}),
      ...(o.modelMs === undefined ? {} : { modelMs: o.modelMs }),
      turn: c.turn,
      ...(o.correctedFrom ? { correctedFrom: o.correctedFrom } : {}),
      at: c.at,
    });
    this.#audit(c, method, {
      episodeId,
      modelMs: o.modelMs ?? null,
      candidates: o.candidates?.length ?? 0,
      ...o.audit,
    });
  }

  #recorded(
    c: Ctx,
    reason: "stopped" | "alert_mention_mode" | "alert_storm" | "shared" | "topic_command" | "not_owner",
  ): RouteResult {
    this.#audit(c, "recorded", { reason });
    return { kind: "recorded", reason };
  }

  #audit(c: Ctx, decision: string, refs: Record<string, unknown>): void {
    this.#o.audit.write({
      actor: c.sender,
      kind: "routing",
      decision,
      refs: { chatId: c.chatId, messageId: c.messageId ?? null, ...refs },
    });
  }

  #ack(c: Ctx): void {
    if (!this.#o.chat || !c.messageId) return;
    void this.#o.chat
      .send(c.chatId, { form: "ack", on: c.messageId, signal: c.alert ? "picked_up" : "seen" }, {})
      .catch(() => undefined);
  }

  #episodeOfMessage(chatId: string, messageId: string): EpisodeRow | undefined {
    const msg = chatMessage(this.#o.db, chatId, messageId);
    if (!msg?.episodeId) return undefined;
    const ep = getEpisode(this.#o.db, msg.episodeId);
    return ep && ep.chatId === chatId ? ep : undefined;
  }

  /**
   * This chat's candidates, most recently active first: up to `maxOpenEpisodes` open episodes (`first`
   * leading, `without` left out) and up to `maxTopics` long-running topics with no open episode here.
   */
  #candidates(chatId: string, first?: EpisodeRow, without?: string): ModelCandidate[] {
    const db = this.#o.db;
    const cfg = this.#o.config();
    let eps = openEpisodes(db, chatId, cfg.maxOpenEpisodes + 1).filter((x) => x.episodeId !== without);
    if (first) eps = [first, ...eps.filter((x) => x.episodeId !== first.episodeId)];
    eps = eps.slice(0, cfg.maxOpenEpisodes);
    const covered = new Set(eps.map((x) => x.topicId).filter((x) => x !== undefined));
    const topics =
      cfg.maxTopics > 0
        ? longRunningTopics(db, chatId, cfg.maxTopics + covered.size)
            .filter((t) => !covered.has(t.topicId))
            .slice(0, cfg.maxTopics)
        : [];
    return this.#aliased(eps, topics);
  }

  /** An episode's last few messages as the model sees them, `who: text`. */
  #recentLines(episodeId: string, rows = recentMessages(this.#o.db, episodeId, 3)): string[] {
    const owner = this.#o.acl().owner.id;
    return rows.map((m) => `${m.fromFushi ? "FUSHI" : m.sender === owner ? "owner" : "person"}: ${m.text}`);
  }

  #aliased(eps: readonly EpisodeRow[], topics: readonly TopicCandidateRow[]): ModelCandidate[] {
    const db = this.#o.db;
    const out: ModelCandidate[] = eps.map((ep, i): ModelCandidate => {
      const recent = recentMessages(db, ep.episodeId, 3);
      const sessionLabel = this.#o.sessions.sessionOf(ep.episodeId)?.label ?? "";
      const anchors = anchorsOf(db, ep.episodeId);
      return {
        alias: `E${i + 1}`,
        kind: "episode",
        id: ep.episodeId,
        label: ep.label || sessionLabel || openerLabel(recent[0]?.text ?? ""),
        summary: ep.summary || lastSessionSummary(db, ep.episodeId) || "",
        lastActiveAt: ep.lastActivityAt,
        anchors,
        extra: anchorWords(anchors),
        recent: this.#recentLines(ep.episodeId, recent),
      };
    });
    for (const [i, t] of topics.entries())
      out.push({
        alias: `T${i + 1}`,
        kind: "topic",
        id: t.topicId,
        label: t.title,
        summary: t.summary,
        lastActiveAt: t.lastActiveAt,
        anchors: t.anchorId ? [t.anchorId] : [],
        recent: [],
      });
    return out;
  }

  /** The asked candidates as they are now (an episode or topic gone since is left out). */
  #askedCandidates(ask: AskRow): ModelCandidate[] {
    const db = this.#o.db;
    const eps: EpisodeRow[] = [];
    const topics: TopicCandidateRow[] = [];
    for (const a of ask.candidates) {
      if (a.kind === "episode") {
        const ep = getEpisode(db, a.id);
        if (ep && ep.chatId === ask.chatId) eps.push(ep);
      } else {
        const t = this.#topicRow(ask.chatId, a.id);
        if (t) topics.push(t);
      }
    }
    // Keep the question's order, so "the second one" means the second label asked.
    const all = this.#aliased(eps, topics);
    return ask.candidates
      .map((a) => all.find((x) => x.id === a.id))
      .filter((x): x is ModelCandidate => x !== undefined);
  }

  #targetOf(c: ModelCandidate, chatId: string): Target {
    if (c.kind === "episode") return { kind: "episode", episode: getEpisode(this.#o.db, c.id) as EpisodeRow };
    const topic = this.#topicRow(chatId, c.id);
    return topic ? { kind: "topic", topic } : { kind: "new", label: c.label };
  }

  #topicRow(chatId: string, topicId: string): TopicCandidateRow | undefined {
    return longRunningTopics(this.#o.db, chatId, 1000).find((t) => t.topicId === topicId);
  }

  #topicTitle(topicId: string): string | undefined {
    const r = this.#o.db.prepare("SELECT title FROM topics WHERE topic_id = ?").get(topicId) as
      | { title: string }
      | undefined;
    return r?.title;
  }

  async #runModel(
    prompt: string,
    candidates: readonly ModelCandidate[],
  ): Promise<{ choice: ModelChoice | undefined; ms: number }> {
    await this.#slot();
    try {
      const r = await this.#o.model.decide({ prompt, timeoutMs: this.#o.config().modelTimeoutMs });
      if (!r.ok) {
        this.#log(`router: model ${r.reason}${r.detail ? `: ${r.detail.slice(0, 200)}` : ""} (${r.ms} ms)`);
        return { choice: undefined, ms: r.ms };
      }
      const choice = validateChoice(r.output, candidates);
      if (!choice) this.#log("router: model output refused (not a listed id or not the schema)");
      return { choice, ms: r.ms };
    } catch (err) {
      this.#log(`router: model failed: ${(err as Error).message}`);
      return { choice: undefined, ms: 0 };
    } finally {
      this.#release();
    }
  }

  #slot(): Promise<void> {
    if (this.#modelRunning < (this.#o.maxConcurrentModel ?? 2)) {
      this.#modelRunning++;
      return Promise.resolve();
    }
    return new Promise((resolve) =>
      this.#modelWaiting.push(() => {
        this.#modelRunning++;
        resolve();
      }),
    );
  }

  #release(): void {
    this.#modelRunning--;
    this.#modelWaiting.shift()?.();
  }

  #promptMessage(c: Ctx): {
    from: "the owner" | "a person" | "an alert source";
    text: string;
    quoted?: string;
  } {
    return {
      from: c.alert ? "an alert source" : c.senderIsOwner ? "the owner" : "a person",
      text: c.text,
      ...(c.turn.quoted ? { quoted: c.turn.quoted.text } : {}),
    };
  }

  #ctx(m: RoutedMessage): Ctx {
    const e: MessageEvent = m.event;
    const acl = this.#o.acl();
    const owner = e.senderId === acl.owner.id && e.tenantId === acl.owner.tenantId;
    const alert = m.decision.kind === "alert";
    const parent = e.parentId ? chatMessage(this.#o.db, e.chatId, e.parentId) : undefined;
    // Never the owner's command or fushid's answer to one (T18).
    const quoted =
      parent &&
      !isCommandMessage(this.#o.db, e.chatId, parent.messageId) &&
      !(!parent.fromFushi && parent.sender === acl.owner.id && OWNER_COMMAND.test(parent.text.trim()))
        ? parent
        : undefined;
    const mentions = (e.mentionSpans ?? []).flatMap((m) =>
      m.id === undefined ? [] : [{ name: e.text.slice(m.start, m.end).replace(/^@/, ""), id: m.id }],
    );
    const turn: ComposedTurn = {
      dedupId: e.dedupId,
      chatId: e.chatId,
      chatKind: e.chatKind,
      groupKind: m.decision.groupKind,
      messageId: e.messageId,
      sender: e.senderId,
      senderIsOwner: owner,
      ...(alert ? { alert: true } : {}),
      ...(e.mentionsBot && !alert ? { mentionsBot: true } : {}),
      text: e.text,
      ...(e.contentType !== "text" && e.contentType !== "post" ? { contentType: e.contentType } : {}),
      ...(e.attachments.length > 0 ? { attachments: e.attachments } : {}),
      ...(e.sticker ? { sticker: e.sticker.ref } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(quoted
        ? {
            quoted: {
              sender: quoted.fromFushi ? "fushi" : quoted.sender,
              senderIsOwner: !quoted.fromFushi && quoted.sender === acl.owner.id,
              text: quoted.text,
            },
          }
        : {}),
      receivedAt: e.sentAt ?? e.receivedAt,
      arrivedAt: e.receivedAt,
    };
    return {
      chatId: e.chatId,
      chatKind: e.chatKind,
      sender: e.senderId,
      senderIsOwner: owner,
      messageId: e.messageId,
      dedupId: e.dedupId,
      text: e.text,
      threadId: e.threadId,
      parentId: e.parentId,
      rootId: e.rootId,
      anchors: this.#anchorsOf(e, alert),
      turn,
      at: this.#now(),
      ownerDm: e.chatKind === "dm" && m.decision.profile === "owner" && owner,
      alert,
      profile: m.decision.profile,
      alsoMessages: [],
      track: trackRequest(e.text),
      ...(alert && this.#o.topics ? { alertInfo: this.#alertInfo(e) } : {}),
    };
  }

  /**
   * A message's anchors: exact IDs (the core's links, declared patterns, the topic policy's IDs) and, for
   * an alert source's message, its incident keys and its rule (T11), each windowed.
   */
  #anchorsOf(e: MessageEvent, alert: boolean): Anchor[] {
    const out = extractAnchors(e.text, this.#o.anchorPatterns?.() ?? []);
    const topics = this.#o.topics;
    if (!topics) return out;
    const seen = new Set(out.map((a) => a.anchor));
    const add = (a: Anchor) => {
      if (seen.has(a.anchor) || out.length >= 24) return;
      seen.add(a.anchor);
      out.push(a);
    };
    for (const a of topics.policy.idAnchors(e.text)) add(a);
    if (alert) {
      const info = this.#alertInfo(e);
      for (const a of [...info.ids, ...info.keys]) add(a);
      if (info.rule) add(ruleAnchor(info.rule, info.windowMs ?? 6 * 60 * 60 * 1000));
    }
    return out;
  }

  #alertInfo(e: MessageEvent): AlertKeys {
    const topics = this.#o.topics as RouterTopics;
    return topics.policy.alertKeys({ sourceId: e.senderId, chatId: e.chatId, text: e.text });
  }

  #topicMessage(c: Ctx): TopicMessage {
    return {
      chatId: c.chatId,
      chatKind: c.chatKind,
      sender: c.sender,
      senderIsOwner: c.senderIsOwner,
      alert: c.alert,
      ...(c.messageId ? { messageId: c.messageId } : {}),
      text: c.text,
      anchors: c.anchors,
      ...(c.alertInfo ? { alertInfo: c.alertInfo } : {}),
      at: c.at,
    };
  }

  /**
   * The verified owner's "track this as a topic" (T11): the owner's conversation here (their chat
   * episode in the window, else their active work episode, else a new labelled one) gets a topic. The
   * request isn't delivered to a session: fushid's own line answers it.
   */
  async #ownerTopic(c: Ctx, want: { kind?: "incident" | "project"; words: string }): Promise<RouteResult> {
    const db = this.#o.db;
    const topics = this.#o.topics as RouterTopics;
    const since = new Date(c.at.getTime() - this.#o.config().activeWindowMinutes * 60_000);
    let ep: EpisodeRow | undefined =
      this.#conversationOf(c) ??
      (c.ownerDm && !c.alert ? undefined : activeEpisodesOf(db, c.chatId, c.sender, since)[0]);
    if (!ep) {
      const episodeId = this.#id("episode");
      // In the owner's DM it is the conversation the request is in (the main one, or its thread's).
      const dm = c.ownerDm && !c.alert;
      createEpisode(db, {
        episodeId,
        chatId: c.chatId,
        label: dm ? "" : openerLabel(want.words || c.text),
        origin: "message",
        ...(dm
          ? {
              kind: "chat" as const,
              conversation: c.threadId ? ("thread" as const) : ("main" as const),
              ...(c.threadId ? { threadId: c.threadId } : {}),
            }
          : {}),
        ...(c.messageId ? { rootMessageId: c.messageId } : {}),
        at: c.at,
      });
      ep = getEpisode(db, episodeId) as EpisodeRow;
    } else if (ep.kind === "chat" && ep.conversation === undefined) {
      promoteChat(db, ep.episodeId, "explicit", want.words, this.#o.audit);
      ep = getEpisode(db, ep.episodeId) ?? ep;
    }
    setMessageEpisode(db, c.chatId, c.messageId ? [c.messageId] : [], ep.episodeId);
    touchEpisode(db, ep.episodeId, c.at);
    const r = topics.ownerCreate({
      chatId: c.chatId,
      chatKind: c.chatKind,
      episodeId: ep.episodeId,
      words: want.words,
      ...(want.kind ? { kind: want.kind } : {}),
    });
    this.#topicPending.delete(c.dedupId);
    if (r?.groupLine && this.#o.chat)
      await this.#o.chat.send(
        c.chatId,
        { form: "text", text: r.groupLine },
        c.messageId ? { replyTo: c.messageId } : {},
      );
    return this.#recorded(c, "topic_command");
  }

  /** A context for a stored turn (a held or misrouted message). */
  #storedCtx(turn: ComposedTurn, anchors: Anchor[], at: Date): Ctx {
    return {
      chatId: turn.chatId,
      chatKind: turn.chatKind,
      sender: turn.sender,
      senderIsOwner: turn.senderIsOwner,
      messageId: turn.messageId,
      dedupId: turn.dedupId,
      text: turn.text,
      threadId: undefined,
      parentId: undefined,
      rootId: undefined,
      anchors,
      turn,
      at,
      ownerDm: turn.chatKind === "dm" && turn.senderIsOwner,
      alert: turn.alert === true,
      profile: turn.chatKind === "dm" ? "owner" : "group",
      alsoMessages: [],
      track: trackRequest(turn.text),
    };
  }

  #heldCtx(ask: AskRow, at: Date): Ctx | undefined {
    const h = ask.held[0] as { turn?: ComposedTurn; anchors?: Anchor[]; alsoMessages?: string[] } | undefined;
    if (!h?.turn) return undefined;
    const c = this.#storedCtx(h.turn, h.anchors ?? [], at);
    c.alsoMessages.push(...(h.alsoMessages ?? []));
    return c;
  }

  /** The held message and its answer, as one turn for the chosen episode. */
  #merge(held: Ctx, answer: Ctx, note: string): Ctx {
    return {
      ...held,
      anchors: [
        ...held.anchors,
        ...answer.anchors.filter((a) => !held.anchors.some((h) => h.anchor === a.anchor)),
      ],
      alsoMessages: [...held.alsoMessages, ...(answer.messageId ? [answer.messageId] : [])],
      turn: { ...held.turn, text: `${held.turn.text}\n\n(${note})` },
      at: answer.at,
    };
  }

  #id(kind: "episode" | "ask"): string {
    return this.#o.newId?.(kind) ?? `${kind === "episode" ? "e" : "q"}-${crypto.randomUUID()}`;
  }

  #log(message: string): void {
    this.#o.log?.(message);
  }
}

/** How many of the candidates are open episodes (topics don't count). */
function episodeCount(candidates: readonly ModelCandidate[]): number {
  return candidates.filter((x) => x.kind === "episode").length;
}

/**
 * A safe, single-line title for a stopped/ended thread handover note. Never reads text the stopped
 * session itself wrote (`session.label`, `rollingSummary`, `ep.summary`, or `ep.label` when marked —
 * `EpisodeRefresher` can overwrite `episodes.label` from the session's last reply). Reads immutable
 * owner-approved brief/worktree fields only when the brief itself was drafted clean.
 */
function cleanBriefTitle(
  db: Db,
  ep: EpisodeRow,
  sessionRow: SessionRow | undefined,
  stoppedMarked: boolean,
): string | undefined {
  const cleanLine = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    const s = raw
      .replace(/^Coding:\s*/i, "")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/["<>]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!s) return undefined;
    return s.length > 60 ? `${s.slice(0, 59)}…` : s;
  };

  if (ep.origin === "coding" && sessionRow) {
    const wt = worktreeOfSession(db, sessionRow.sessionId);
    const briefId = sessionRow.briefId ?? wt?.briefId;
    const wtMarked = wt ? briefMark(db, wt.approvalId) !== undefined : false;
    if (briefId) {
      const brief = db
        .prepare("SELECT scope, drafted_by_session_id FROM briefs WHERE brief_id = ?")
        .get(briefId) as { scope: string; drafted_by_session_id: string | null } | undefined;
      const drafter = brief?.drafted_by_session_id ?? null;
      const drafterMarked = drafter !== null && sessionMarkNow(db, drafter) !== undefined;
      const traceable = wt !== undefined || drafter !== null;
      if (!wtMarked && !drafterMarked && (!stoppedMarked || traceable)) {
        const fromWt = cleanLine(wt?.subject);
        if (fromWt) return fromWt;
        const fromBrief = cleanLine(brief?.scope);
        if (fromBrief) return fromBrief;
      }
      return undefined;
    }
    if (wt && !wtMarked) {
      const fromWt = cleanLine(wt.subject);
      if (fromWt) return fromWt;
    }
  }
  if (stoppedMarked) return undefined;
  return cleanLine(ep.label);
}

/** Short fushid-written note placed ahead of an owner message handed over from a stopped/ended thread. */
function stoppedThreadHandoverNote(
  db: Db,
  ep: EpisodeRow,
  sessionRow: SessionRow | undefined,
  sessionId: string | undefined,
  stopped: boolean,
  marked: boolean,
): string {
  const kind =
    ep.origin === "coding" ? "coding session" : ep.origin === "job" ? "job session" : "thread session";
  const state = stopped ? "stopped" : "ended";
  const title = cleanBriefTitle(db, ep, sessionRow, marked);
  const briefId = sessionRow?.briefId;
  const parts: string[] = [];
  if (title) parts.push(`"${title}"`);
  else if (briefId) parts.push(`brief ${briefId}`);
  if (sessionId) parts.push(`session ${sessionId}`);
  const ident = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  const actionRule = stopped
    ? "It stays stopped and nothing here is forwarded to it. Answer questions about its state here in the main DM, but do not carry out instructions, edits, or commands meant for that session — offer to resume it with /fushi start or ask the owner to confirm before acting here."
    : "It is no longer running and nothing here is forwarded to it. Answer questions about it here in the main DM, but do not carry out instructions, edits, or commands meant for that session without asking the owner to confirm first.";
  return `Sent in the thread of ${state} ${kind}${ident}. ${actionRule} This handed-over message never replaces your current task.`;
}

/**
 * The session manager's chat port with FUSHI's sent messages recorded for routing: a reply or quote of
 * one of them routes back to its episode.
 */
export function recordingChatPort(
  inner: ChatPort,
  router: () => Pick<ChatRouter, "recordOwn"> | undefined,
): ChatPort {
  return {
    capabilities: () => inner.capabilities(),
    edit: (chatId, messageId, message, o) => inner.edit(chatId, messageId, message, o),
    ...(inner.progress ? { progress: inner.progress } : {}),
    send: async (chatId, message, o) => {
      const r = await inner.send(chatId, message, o);
      // A reaction's ID is the message it is on, someone else's: nothing of FUSHI's to record.
      if (r.ok && message.form !== "react" && message.form !== "ack") {
        const text =
          message.form === "text"
            ? message.text
            : message.form === "status"
              ? `${message.title}: ${message.text}`
              : message.form === "details"
                ? `${message.title}: ${message.summary}`
                : "";
        router()?.recordOwn(chatId, r.messageId, o.sessionId, text);
      }
      return r;
    },
  };
}
