// The owner commands (T18; design §16 Owner commands, §6 Adding FUSHI to a group, §14 Stopping;
// walkthrough docs/m0/walkthroughs/owner-commands.md). fushid parses them itself, never the model: the
// intake hands over only the verified owner's `/fushi …` (in a group only `/fushi stop …`, `/fushi help …`,
// and `/fushi person …` and `/fushi allow …` for that group; in the owner's DM also "what's running?"), the owner's card clicks that passed the
// registry check, and the adapter's group events. Every command is audited (`owner.command`, refs IDs and
// numbers only, never free text), answered by fixed text in the owner's DM through OwnerDm (an
// `owner_notice`, which a stop doesn't drop), acknowledged ✅ where it was given, and recorded with its
// answers in `command_messages`, so `chat_history` and quote chains never hand either to a session.
//
// What it covers: help; the kill switch (`/fushi stop all`, `/fushi start all`, the controls card's
// buttons; the confirmation card for every stop, whoever made it, with a Start button); one session's stop
// and start (reply target, bare stop per chat, `<n|label>`, stop lines); "what's running?"; the
// arrived-while-away list (`/fushi handle`, follow-ups for late numbers, the hourly 24-hour expiry); groups
// (the setup card on `bot_added` and at first setup, `/fushi groups`, `allow` with its people picker,
// `kind`, `mode`, `ignore`, `alert-source`, all through the ACL writer: validated, atomic, hot-reloaded);
// memory, jobs (T13's port), `saved`, voice and stickers settings, `/fushi sticker`; the owner's people
// notes; and the notices for someone else's clicks and outside members joining.

import { randomBytes } from "node:crypto";
import type { JobSummary } from "../../../protocol/v1.ts";
import type { AwaySummary } from "../adapter/backfill.ts";
import { bindCardToken, issueCardToken, STOP_CARD_REF_PREFIX, tokenHash } from "../adapter/cards.ts";
import {
  ANSWER_FIELD,
  type BotAddedEvent,
  type CardButton,
  type CardToken,
  type ChatAdapter,
  type GroupMetadata,
  type MessageEvent,
  type OutboundMessage,
  type PersonMatch,
  type SetupListRow,
} from "../adapter/contract.ts";
import type { ControlsCard, ControlsHold } from "../adapter/controls.ts";
import {
  type GroupFirstContact,
  isRunningQuestion,
  OWNER_COMMAND,
  type OwnerCommands,
} from "../adapter/intake.ts";
import type { ChatOut, SendOutcome } from "../adapter/membership.ts";
import { outsideMembers } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import { sendOwnerCard } from "../adapter/owner-card.ts";
import type { AuditLog } from "../audit/index.ts";
import type { Acl, AclChat } from "../config/schema.ts";
import { type AclChange, writeAcl } from "../config/write.ts";
import type { KillSwitch, KillSwitchChange, StopEffects } from "../killswitch/index.ts";
import { norm, ownerView, type PeopleNotes, type PersonField, type PersonRecord } from "../people/index.ts";
import { type EnvReport, envReportLines } from "../process/shellenv.ts";
import {
  approvalSession,
  botsSeen,
  type CommandListKind,
  cardTokenOnMessage,
  chatMessage,
  commandList,
  type Db,
  expireArrivedList,
  type GroupStatus,
  getEpisode,
  getGroup,
  lastWorkTopic,
  listGroupRows,
  openArrivedListItems,
  openSessionOfEpisode,
  pickArrived,
  type QueuedInbound,
  recordCommandMessage,
  recordStopLine,
  revokeStopCards,
  revokeTokensOf,
  type SessionRow,
  saveCommandList,
  setChatFloor,
  setGroupStatus,
  setupTokensOnMessage,
  stopCards,
  stopLine,
  topicTitle,
  upsertGroup,
} from "../registry/index.ts";
import { describeSchedule, slotLabel } from "../scheduler/cron.ts";
import { type GroupEvent, shownName } from "../sessions/groups.ts";
import { Serial } from "../util/serial.ts";
import { hhmm } from "../util/time.ts";
import { every } from "../util/timers.ts";
import { type FixCard, type FixOptions, fixListText, prepareFix, stillFixes } from "./fix.ts";
import type { JobCommands } from "./jobs.ts";
import {
  closestCommand,
  commandHelp,
  hasMention,
  helpText,
  KNOWN_VERBS,
  markMentions,
  mentionIndex,
  type ParsedCommand,
  parseCommand,
  parseNumbers,
  showMentions,
  splitMentions,
} from "./parse.ts";
import { type ResearchCommandOptions, researchCommand } from "./research.ts";
import { type ForwardOptions, forwardMessage } from "./send.ts";

/** The away list shows at most this many lines a message; the rest follow in more messages. */
export const AWAY_LIST_LINES = 30;
/** Groups put on setup cards at first setup at most; more are named in one line. */
export const FIRST_SETUP_GROUPS = 50;
/** This many groups needing a decision at once get one summary card (`setup_list`), not a card each. */
export const SETUP_LIST_MIN = 3;
/**
 * Rows on one summary card at most: the core's own cap, so a card stays easy to read and decide. A longer
 * list goes as several cards, and a part the adapter says the platform wouldn't take (`fits`) holds fewer.
 */
export const SETUP_LIST_ROWS = 10;
/** A setup list row's choices, as its token records them. */
const SETUP_CHOICES = ["allow_oncall", "allow_team", "ignore", "leave"] as const;

/**
 * A stand-in for a setup row's token while a part is sized (`fits`): a real token's shape (its hash, a
 * nonce of the same length), recorded nowhere, so no button can carry it.
 */
function probeToken(chatId: string): CardToken {
  return {
    purpose: "setup",
    refId: chatId,
    hash: tokenHash("setup", chatId, SETUP_CHOICES),
    nonce: "0".repeat(32),
  };
}

/** FUSHI added to groups this close together (a burst redelivered after fushid was down) is decided together. */
export const SETUP_BATCH_MS = 3000;
/** `/fushi new`'s word on its floor (owner decision 2026-12-11), in every answer. */
export const FLOOR_LINE =
  "Nothing from before this point is read back into a conversation here: not its history, and a reply to an earlier message starts without it.";
/** The same word under the owner's `sessions.ownerDm.whenMarked: keep` (owner decision 2026-12-13). */
export const HISTORY_KEPT_LINE =
  "Earlier messages here stay readable, as your `sessions.ownerDm.whenMarked: keep` says: a conversation can still read them, and a reply to one keeps its quote.";
/** A setup card's buttons work this long (`/fushi groups <n>` reissues). */
export const SETUP_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The kill switch's confirmation card's Start works this long. */
export const STOP_CARD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Alert-source candidates: bots seen in served groups this recently. */
export const BOTS_SEEN_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Alert-source candidates also come from each served group's recent history: bots posting there are never
 * seen otherwise where the platform doesn't push their messages. This many messages per group (in
 * BOTS_SEEN_MS), read when the owner asks.
 */
export const BOTS_HISTORY_MESSAGES = 50;
/** How often the away list's 24-hour expiry is checked. */
export const AWAY_SWEEP_MS = 60 * 60 * 1000;
/** A disambiguation card's choice is kept this long (in memory). */
const PICK_TTL_MS = 24 * 60 * 60 * 1000;
/** A `/fushi fix` card's Apply works this long (in memory: a restart ends it). */
export const FIX_TTL_MS = 24 * 60 * 60 * 1000;

const SUGGEST_ONCALL = /on-?call|incident|alert|sev\b|p[01]\b/i;

/** What the commands need of the session manager (fushid wires it with its event hub). */
export interface CommandSessions {
  /** Every session not closed. */
  rows(): SessionRow[];
  /** Working, waiting for the owner, warm (a process, no turn), or none of these. */
  liveState(sessionId: string): "working" | "waiting" | "warm" | undefined;
  /** `sessions.stop`: same effects. */
  stop(sessionId: string, by: string): void;
  /** `sessions.start`: the stopped session runs again; returns how many waiting messages it delivers. */
  start(sessionId: string, by: string): number;
}

/** `/fushi voice` and `/fushi stickers`: config.yaml's `voice` keys, kept in memory. */
export interface VoiceSettings {
  get(): { on: boolean; stickers: boolean };
  /** Writes config.yaml (validated, atomic, comments kept); throws when refused. */
  set(key: "on" | "stickers", value: boolean): void;
}

export interface OwnerCommandsOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  acl: () => Acl;
  /** The ACL file the writer edits (the loader's AclSource picks the change up). */
  aclFile: string;
  /** Adapter prefixes an internal ID may carry (the ACL schema's): the names in fushid's module map. */
  adapters: readonly string[];
  adapter: () => ChatAdapter | undefined;
  owner: Pick<OwnerDm, "send" | "sendCard" | "chatId">;
  /** Edits FUSHI's cards (an owner notice: goes out while stopped). */
  out: Pick<ChatOut, "edit">;
  /**
   * The controls card (src/core/adapter/controls.ts). Every kill-switch start holds it as the start commits
   * and posts a fresh one after the started line, as a fushid start does (owner, 2026-12-04); a hold this
   * queue doesn't end in time ends by itself.
   */
  controls?: Pick<ControlsCard, "hold" | "repost">;
  /** The ✅ reaction on a command where it was given (fushid's own: out while stopped, in post_only too). */
  ack?: (chatId: string, messageId: string) => void;
  killSwitch: Pick<KillSwitch, "stop" | "start" | "state" | "onChange">;
  sessions: CommandSessions;
  /** A message picked from the away list: decided again by the ACL, then routed (the intake's `picked`). */
  picked: (event: MessageEvent) => Promise<"routed" | "dropped" | "command">;
  memory?: {
    list(
      scope: string | undefined,
      after: string | undefined,
      limit: number,
    ): Array<{
      item: { scope: string; factId: string; title: string };
    }>;
    show(scope: string, factId: string): { scope: string; factId: string; title: string; text: string };
    forget(scope: string, factId: string, actor: string): { forgottenAt: string };
  };
  jobs?: JobCommands;
  /** `/fushi sticker`: the sticker card for the sticker the command replies to (its answer, if any). */
  stickers?: { ownerCommand(i: { chatId: string; parentId?: string }): Promise<string | undefined> };
  voice?: VoiceSettings;
  people?: PeopleNotes;
  /** T16 `/fushi env`: what sessions get from the owner's shell (names only). */
  env?: () => EnvReport;
  /**
   * Topics (T11): `/fushi topics …` answered from the registry, and an allowed group's pending shares
   * (an incident room an alert source shared before FUSHI was allowed there) linked once the owner allows it.
   */
  topics?: { command(args: readonly string[]): string; groupAllowed(chatId: string): void };
  /** Coding sessions (T12): `/fushi coding [<n>] | close | keep | mr | done`. */
  coding?: { command(args: readonly string[], by: string): Promise<string> };
  /** Repo clones (repo-clones.md §2.8): `/fushi repos [fetch <id>]`. */
  repos?: { command(args: readonly string[], by: string): Promise<string> };
  /** After an ACL change the writer made (the alert poll: a group polled now starts from now). */
  aclChanged?: () => void;
  /**
   * FUSHI was added to a group, or the owner allowed, ignored or left one (owner decision 2026-12-14): the owner
   * DM's main conversation is told in one fixed line (src/core/sessions/groups.ts `groupNote`), after the
   * groups table and the ACL hold the change.
   */
  groupChanged?: (chatId: string, event: GroupEvent) => void;
  /** Skills and packs: `/fushi skills …` (the lock, pins, pending updates). */
  skills?: { command(args: readonly string[], by: string): Promise<string | string[]> };
  /** Write grants: `/fushi grants` lists the folders owner sessions may write, `revoke <n>` takes one back. */
  grants?: { command(args: readonly string[], by: string): Promise<string> };
  /** Knowledge (§2.8): `/fushi knowledge overrides` lists the owner's class overrides, `reset <n|doc>` one. */
  knowledge?: { command(args: readonly string[], by: string): string };
  /** Upgrades: `/fushi upgrade [vX.Y.Z|cancel]` and `/fushi status` (src/core/upgrade). */
  upgrade?: {
    command(args: readonly string[], by: string): Promise<string>;
    status(): Promise<string>;
  };
  /** T19: `/fushi stats [last]`, the usage numbers. */
  stats?: { command(args: readonly string[]): string };
  /**
   * `/fushi research` (safeguards §5): sends the question one of FUSHI's DM messages wrote to the
   * quarantined researcher, verbatim; the answer goes back to the session that wrote it.
   */
  research?: ResearchCommandOptions;
  /** `/fushi send <group>` (safeguards §2.5): forwards one of FUSHI's DM messages to a group, verbatim. */
  send?: ForwardOptions;
  /**
   * `/fushi fix [<tool>]` (owner decision 2026-12-11, ./fix.ts): the pack fix FUSHI's own tool diagnosis
   * named, on `pack_request change`'s one card, applied on the owner's tap.
   */
  fix?: FixOptions;
  /**
   * `/fushi new` (safeguards §4 step 4, owner decision 2026-12-13): ends the DM's main conversation, and
   * closes the chat's earlier conversations that read outside content, so the owner's next message starts
   * a clean one.
   */
  conversations?: {
    /**
     * Ends the DM's main conversation, marked or not (threads, coding sessions and job runs stay): whether
     * one was open.
     */
    endConversation?(chatId: string, by: string): boolean;
    /** Closes the chat's other conversations that read outside content (never a thread's): how many. */
    closeMarked(chatId: string, by: string): number;
    /** Skills management: closes those whose running process has other skills than the lock gives now. */
    closeStale?(chatId: string, by: string): number;
    /**
     * The owner's `sessions.ownerDm.whenMarked: keep`, as read at start (owner decision 2026-12-13): the floor
     * is still recorded, but doesn't limit what the DM's conversations read back. Absent: `restrict`.
     */
    historyKept?(): boolean;
  };
  /** T17: `/fushi evals on|off`, config.yaml's `evals.record` (read live; written by fushid). */
  evals?: { recording(): boolean; setRecording(on: boolean): void };
  /** How long `groupAdded` waits for more before the setup cards go (default SETUP_BATCH_MS). */
  setupBatchMs?: number;
  now?: () => Date;
  log?: (message: string) => void;
}

/** Shown on the setup card when first contact in an unknown group was an @mention of FUSHI. */
export const MENTION_SETUP_WHY = "Someone @mentioned FUSHI in this group, which FUSHI wasn't set up for.";

type GroupAdded = {
  event: BotAddedEvent;
  metadata?: GroupMetadata;
  error?: string;
  firstContact?: GroupFirstContact;
};

/** Optional first-contact fields carried onto the setup card or summary row. */
interface SetupContext {
  why?: string;
  mentionedBy?: string;
  mentionedByName?: string;
}

/** A group waiting for the owner's setup decision, as its card (or summary row) shows it. */
interface SetupItem extends SetupContext {
  chatId: string;
  meta: GroupMetadata;
  addedBy?: string;
}

type Outcome = "done" | "noop" | "refused" | "unknown" | "no-target";

interface Ctx {
  event: MessageEvent;
  inGroup: boolean;
  p: ParsedCommand;
  /**
   * The message's mentions (never FUSHI), by their place in it: in `/fushi person` and `/fushi allow` the
   * args hold each as a stand-in (`markMentions`) that names its entry here; `id` is from the platform.
   */
  mentions: Array<{ id?: string; name: string }>;
}

interface Done {
  outcome: Outcome;
  refs?: Record<string, unknown>;
}

/** A `/fushi fix` card waiting for the owner's tap: the pinned change, as the card showed it. */
interface PendingFix {
  tool: string;
  pack: string;
  input: Parameters<FixOptions["packs"]["run"]>[0];
  /** Key paths only, for the audit. */
  paths: string;
  /** The finding's operations when the card was made (`stillFixes`). */
  ops: string;
  card: FixCard;
  at: number;
  sent?: { chatId: string; messageId: string };
}

type Pending =
  | {
      kind: "allow";
      chatId: string;
      resolved: string[];
      queue: Array<{ name: string; matches: PersonMatch[] }>;
      at: number;
    }
  | {
      kind: "person";
      field?: PersonField;
      value?: string;
      clear?: boolean;
      matches: PersonMatch[];
      at: number;
    };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export class OwnerCommandHandler implements OwnerCommands {
  readonly #o: OwnerCommandsOptions;
  readonly #now: () => Date;
  readonly #serial = new Serial({ onError: (err) => this.#log(`failed: ${(err as Error).message}`) });
  /** How the kill switch's next change was made, for the confirmation card ("`/fushi stop all` in our DM"). */
  #via: string | undefined;
  /** The highest away-list number shown to the owner in this list (0: none shown yet). */
  #shownUpTo = 0;
  readonly #names = new Map<string, string>();
  readonly #pending = new Map<string, Pending>();
  /** `/fushi fix` cards waiting for a tap, by their token's reference (`fix:<random>`). */
  readonly #fixes = new Map<string, PendingFix>();
  #stopSweeper: (() => void) | undefined;
  readonly #offKill: () => void;
  /** Bot-added events waiting to be decided together, and the timer that sends their cards. */
  readonly #added: GroupAdded[] = [];
  #addedTimer: ReturnType<typeof setTimeout> | undefined;
  /** Summary cards' rows by message ID (rebuilt from their tokens after a restart). */
  readonly #lists = new Map<string, { rows: SetupListRow[]; part?: { index: number; of: number } }>();

  constructor(o: OwnerCommandsOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
    this.#offKill = o.killSwitch.onChange((_state, change) => {
      if (change.kind === "stopped") {
        void this.#serial.run(() => this.#stopped(change));
        return;
      }
      // Now, before the card's own listener can queue an edit of the card #started replaces.
      const held = o.controls?.hold();
      void this.#serial.run(() => this.#started(change, held));
    });
  }

  /** Waits until nothing is queued, including what the queued work queued in turn (tests). */
  async idle(): Promise<void> {
    let c: Promise<void>;
    do {
      if (this.#addedTimer) {
        clearTimeout(this.#addedTimer);
        this.#addedTimer = undefined;
        void this.#serial.run(() => this.#flushAdded());
      }
      c = this.#serial.idle();
      await c;
    } while (c !== this.#serial.idle() || this.#addedTimer);
  }

  /** The hourly away-list expiry, until `close()`. */
  startSweeper(ms: number = AWAY_SWEEP_MS): void {
    if (this.#stopSweeper) return;
    this.#stopSweeper = every(ms, () => this.sweep(), { serial: this.#serial });
  }

  close(): void {
    this.#stopSweeper?.();
    this.#stopSweeper = undefined;
    // Groups still waiting are recorded as undecided: `/fushi groups` and the next first setup show them.
    if (this.#addedTimer) clearTimeout(this.#addedTimer);
    this.#addedTimer = undefined;
    this.#offKill();
  }

  // ─── the intake's hand-offs ────────────────────────────────────────────────

  command(i: { event: MessageEvent; text: string; inGroup: boolean }): void {
    void this.#serial.run(() => this.#command(i));
  }

  stopAll(i: { by: string; via: "controls_card" }): void {
    void this.#serial.run(() => {
      if (this.#o.killSwitch.state.stopped) return;
      this.#via = i.via === "controls_card" ? "the controls card" : undefined;
      this.#o.killSwitch.stop(i.by);
    });
  }

  startAll(i: { by: string; via: "controls_card" }): void {
    void this.#serial.run(() => {
      if (!this.#o.killSwitch.state.stopped) return;
      this.#via = "the controls card";
      this.#o.killSwitch.start(i.by);
    });
  }

  nonOwnerClicks(i: { actorId: string; count: number; via: "card" }): void {
    void this.#serial.run(async () => {
      const name = (await this.#personName(i.actorId)) ?? "Someone";
      await this.#say(
        `${name} clicked FUSHI's buttons ${i.count} times; only your clicks count. I won't mention them again.`,
      );
    });
  }

  outsideMemberJoined(i: { chatId: string; count: number }): void {
    void this.#serial.run(async () => {
      const place = await this.#place(i.chatId);
      await this.#say(
        `${plural(i.count, "person", "people")} from outside your organisation joined ${place}. FUSHI won't post there while ${i.count === 1 ? "they're a member" : "they're members"}.`,
      );
    });
  }

  cardClick(i: Parameters<OwnerCommands["cardClick"]>[0]): void {
    void this.#serial.run(() => this.#cardClick(i));
  }

  /** Waits SETUP_BATCH_MS for more: three or more at once get one summary card. */
  groupAdded(i: GroupAdded): void {
    this.#added.push(i);
    if (this.#addedTimer) return;
    this.#addedTimer = setTimeout(() => {
      this.#addedTimer = undefined;
      void this.#serial.run(() => this.#flushAdded());
    }, this.#o.setupBatchMs ?? SETUP_BATCH_MS);
    this.#addedTimer.unref?.();
  }

  arrivedWhileAway(summary: AwaySummary): void {
    void this.#serial.run(() => this.#arrived(summary));
  }

  /**
   * Chats whose catch-up reads have kept failing (src/core/adapter/backfill.ts tells each gap once):
   * whether the line reached the owner.
   */
  historyUnread(n: { chatIds: readonly string[]; unreachable: boolean }): Promise<boolean> {
    let sent = false;
    return this.#serial
      .run(async () => {
        const names = (await Promise.all(n.chatIds.map((c) => this.#place(c)))).join(", ");
        const r = await this.#say(
          n.unreachable
            ? `I can't reach the chat platform from this machine, so I still can't read back what was sent in ${names} while I was away: the network or a VPN may be down. I'll keep trying and tell you when I've caught up.`
            : `I still can't read back what was sent in ${names} while I was away, so anything there may be missed. I'll keep trying and tell you when I've caught up.`,
        );
        sent = r.ok;
      })
      .then(() => sent);
  }

  /** Chats the owner was told couldn't be read back were read at last; `read` missed messages were found. */
  historyCaughtUp(n: { chatIds: readonly string[]; read: number }): void {
    void this.#serial.run(async () => {
      const names = (await Promise.all(n.chatIds.map((c) => this.#place(c)))).join(", ");
      await this.#say(
        n.read === 0
          ? `Caught up on ${names}: nothing was missed.`
          : `Caught up on ${names}: ${plural(n.read, "missed message")} read back.`,
      );
    });
  }

  /** At each connection: groups FUSHI is in that nothing records get a setup card (first setup). */
  connected(): Promise<void> {
    return this.#serial.run(() => this.#discoverGroups());
  }

  /** Skips an away list left unanswered for 24 hours, and tells the owner. */
  async sweep(): Promise<void> {
    const now = this.#now();
    const open = openArrivedListItems(this.#o.db);
    const listedAt = open
      .map((m) => m.listedAt)
      .filter((x): x is string => x !== undefined)
      .sort()[0];
    const n = expireArrivedList(this.#o.db, now);
    if (n === 0) return;
    this.#shownUpTo = 0;
    this.#o.audit.write({
      actor: "fushid",
      kind: "inbound.list_expired",
      decision: "skipped",
      refs: { count: n, ...(listedAt ? { listedAt } : {}) },
      at: now,
    });
    const from = listedAt ? ` from ${this.#when(new Date(listedAt), true)}` : "";
    await this.#say(`The away list${from} was skipped after 24 hours (${plural(n, "message")}).`);
  }

  // ─── commands ──────────────────────────────────────────────────────────────

  async #command(i: { event: MessageEvent; text: string; inGroup: boolean }): Promise<void> {
    const e = i.event;
    const at = this.#now();
    recordCommandMessage(this.#o.db, { chatId: e.chatId, messageId: e.messageId, role: "command", at });
    const inDm = !i.inGroup && e.chatKind === "dm";
    const spans = i.text === e.text ? (e.mentionSpans ?? []) : [];
    let p = parseCommand(i.text, inDm);
    if (!p) return;
    // A person argument may be an @mention: read from the mention list by its place, never by its name.
    if ((p.verb === "person" || p.verb === "allow") && spans.length > 0)
      p = parseCommand(markMentions(i.text, spans), inDm) ?? p;
    const mentions = spans.map((sp) => ({
      ...(sp.id ? { id: sp.id } : {}),
      name: e.text.slice(sp.start + 1, sp.end),
    }));
    const c: Ctx = { event: e, inGroup: i.inGroup, p, mentions };
    let r: Done;
    try {
      r = await this.#dispatch(c);
    } catch (err) {
      this.#log(`${p.verb}: ${(err as Error).message}`);
      await this.#say(`That didn't work: ${(err as Error).message.slice(0, 300)}`);
      r = { outcome: "refused", refs: { error: "exception" } };
    }
    if (r.outcome === "done" || r.outcome === "noop") this.#o.ack?.(e.chatId, e.messageId);
    this.#o.audit.write({
      actor: e.senderId,
      kind: "owner.command",
      decision: r.outcome,
      refs: { chatId: e.chatId, messageId: e.messageId, verb: p.verb, ...(r.refs ?? {}) },
      at,
    });
  }

  async #dispatch(c: Ctx): Promise<Done> {
    const { p } = c;
    if (c.inGroup) {
      if (p.verb === "stop") return this.#stop(c);
      if (p.verb === "help") return this.#groupHelp(c);
      // Answered in the DM, like the help: the owner's people notes, and this group's answer list.
      if (p.verb === "person") return this.#person(c);
      if (p.verb === "allow") return this.#allow(c);
      // decide() lets nothing else through in a group; if it ever did, it is ignored here.
      return { outcome: "refused", refs: { reason: "group" } };
    }
    switch (p.verb) {
      case "help":
        return this.#help(c);
      case "stop":
        return this.#stop(c);
      case "start":
        return this.#start(c);
      case "running":
        return this.#running(c);
      case "groups":
        return this.#groups(c);
      case "kind":
        return this.#kind(c);
      case "name":
        return this.#name(c);
      case "mode":
        return this.#mode(c);
      case "allow":
        return this.#allow(c);
      case "ignore":
        return this.#ignore(c);
      case "alert-source":
      case "alert-sources":
        return this.#alertSource(c);
      case "handle":
        return this.#handle(c);
      case "memory":
        return this.#memory(c);
      case "jobs":
        return this.#jobs(c);
      case "login":
        return this.#login(c);
      case "saved":
        return this.#saved(c);
      case "stats":
        return this.#stats(c);
      case "evals":
        return this.#evals(c);
      case "voice":
      case "stickers":
        return this.#voice(c);
      case "env":
        return this.#env(c);
      case "sticker":
        return this.#sticker(c);
      case "people":
        return this.#people(c);
      case "person":
        return this.#person(c);
      case "topics":
      case "topic":
        return this.#topics(c);
      case "coding":
        return this.#coding(c);
      case "repos":
      case "repo":
        return this.#repos(c);
      case "skills":
      case "skill":
        return this.#skills(c);
      case "grants":
      case "grant":
        return this.#grants(c);
      case "knowledge":
        return this.#knowledge(c);
      case "upgrade":
        return this.#upgrade(c);
      case "status":
        return this.#status(c);
      case "userlevel":
      case "user-level":
        return this.#userLevel(c);
      case "send":
        return this.#send(c);
      case "new":
        return this.#newConversation(c);
      case "research":
        return this.#research(c);
      case "fix":
        return this.#fix(c);
      default: {
        const near = closestCommand(p.verb);
        const tail = p.args.length > 0 ? ` ${p.args.join(" ")}` : "";
        await this.#say(
          `Unknown command \`${p.verb.slice(0, 40)}\`.${near ? ` Did you mean \`/fushi ${near}${tail}\`?` : ""} \`/fushi help\` lists them.`,
        );
        return { outcome: "unknown", refs: near ? { suggested: near } : {} };
      }
    }
  }

  /**
   * `/fushi send <group>` as a reply to one of FUSHI's messages (safeguards §2.5): that message, exactly as
   * the outbox sent it, normalised, to the group. The owner's DM only, parsed here (never by a model).
   */
  async #send(c: Ctx): Promise<Done> {
    if (!this.#o.send) {
      await this.#say("Sending on isn't available.");
      return { outcome: "refused", refs: { reason: "no-send" } };
    }
    const r = await forwardMessage(this.#o.send, {
      dmChatId: c.event.chatId,
      parentId: c.event.parentId,
      group: c.p.rest,
    });
    await this.#say(r.line);
    return r.ok
      ? { outcome: "done", refs: r.refs }
      : { outcome: "refused", refs: { reason: r.reason, ...(r.refs ?? {}) } };
  }

  /**
   * `/fushi new` (owner decision 2026-12-13): the DM's main conversation ends, marked or not, so the next
   * message starts a new, clean one (with the owner's own environment, the web and its grants: safeguards §4
   * step 4); a turn still running in it is stopped. Threads stay as they are, and so do coding sessions and
   * job runs. Earlier conversations that read outside content close too (the DM's from before it was one
   * conversation). It is a hard boundary (owner decision 2026-12-11): the chat's floor moves to now, so
   * nothing from before it is read back into a conversation here (`chat_history`, a quote), whatever it
   * closed. Memory facts and topic entries keep their own marks. Under the owner's `whenMarked: keep` (owner
   * decision 2026-12-13) the floor is still recorded, for a return to `restrict`, but limits nothing, and the
   * answer says earlier messages stay readable.
   */
  async #newConversation(c: Ctx): Promise<Done> {
    if (!this.#o.conversations) {
      await this.#say("Starting a new conversation isn't available.");
      return { outcome: "refused", refs: { reason: "no-conversations" } };
    }
    const ended = this.#o.conversations.endConversation?.(c.event.chatId, c.event.senderId) === true;
    const n = this.#o.conversations.closeMarked(c.event.chatId, c.event.senderId);
    // Skills management: a conversation running with the skills it started with, before a change.
    const m = this.#o.conversations.closeStale?.(c.event.chatId, c.event.senderId) ?? 0;
    // The command's own platform time is the floor for what is read back; the closes come before `setAt`.
    const setAt = this.#now();
    const sent = c.event.sentAt === undefined ? Number.NaN : Date.parse(c.event.sentAt);
    setChatFloor(this.#o.db, {
      chatId: c.event.chatId,
      at: Number.isFinite(sent) ? new Date(sent) : setAt,
      setAt,
      by: c.event.senderId,
    });
    const them = (k: number) => (k === 1 ? "the conversation" : `${k} conversations`);
    const stopped = "A turn still running there was stopped, and its scratch files are gone.";
    const main = ended
      ? `Ended the conversation here: your next message starts a new, clean one. ${stopped}`
      : "";
    const marked =
      n > 0
        ? ended
          ? `Also closed ${n === 1 ? "an earlier conversation" : `${n} earlier conversations`} here that read outside content.`
          : `Closed ${them(n)} here that read outside content: your next message starts a clean one. ${stopped}`
        : "";
    const skills =
      m > 0
        ? ended || n > 0
          ? `Also closed ${them(m)} here that ran with the skills ${m === 1 ? "it" : "they"} started with before your skills change.`
          : `Closed ${them(m)} here that ran with the skills ${m === 1 ? "it" : "they"} started with before your skills change: your next message starts one with the skills the lock gives now.`
        : "";
    const any = ended || n + m > 0;
    const head = any
      ? [main, marked, skills].filter((x) => x !== "").join(" ")
      : "There was no conversation here to end: your next message starts a new one.";
    const floor = this.#o.conversations.historyKept?.() === true ? HISTORY_KEPT_LINE : FLOOR_LINE;
    await this.#say(
      `${head} ${floor}${any ? " Threads, coding sessions and job runs stay as they are." : ""}`,
    );
    return {
      outcome: "done",
      refs: { ...(ended ? { ended: true } : {}), closed: n, ...(m > 0 ? { stale: m } : {}) },
    };
  }

  /**
   * `/fushi research` as a reply to one of FUSHI's messages (safeguards §5): the question it wrote, as the
   * outbox sent it, normalised, to the researcher; the answer goes to the session that wrote it. The owner's
   * DM only, parsed here (never by a model).
   */
  async #research(c: Ctx): Promise<Done> {
    if (!this.#o.research) {
      await this.#say("Research isn't available.");
      return { outcome: "refused", refs: { reason: "no-research" } };
    }
    const r = researchCommand(this.#o.research, {
      dmChatId: c.event.chatId,
      parentId: c.event.parentId,
      commandId: c.event.messageId,
    });
    await this.#say(r.line);
    return r.ok ? { outcome: "done", refs: r.refs } : { outcome: "refused", refs: { reason: r.reason } };
  }

  /**
   * `/fushi fix [<tool>]` (owner decision 2026-12-11; ./fix.ts): the pack fix FUSHI's own diagnosis of the
   * tool named, planned by `pack_request change`'s planner, on its one card; the tap applies it as `change`'s
   * does. The owner's DM only, parsed here (never by a model). No session takes part, so whether a
   * conversation here read outside content doesn't matter. Alone: the tools it can fix, one line each.
   */
  async #fix(c: Ctx): Promise<Done> {
    const o = this.#o.fix;
    if (!o) {
      await this.#say("Pack fixes aren't available.");
      return { outcome: "refused", refs: { reason: "no-fix" } };
    }
    if (c.p.args.length === 0) {
      const l = fixListText(o);
      await this.#say(l.text);
      return { outcome: "done", refs: { listed: l.count } };
    }
    if (c.p.args.length > 1) return this.#usage("fix");
    const tool = c.p.args[0] as string;
    // As an approval card: the kill switch changes nothing until FUSHI is started again.
    if (this.#o.killSwitch.state.stopped) {
      await this.#say(
        `FUSHI is stopped: nothing changes until you start it again (\`/fushi start all\`); then send \`/fushi fix ${tool.slice(0, 64)}\` again.`,
      );
      return { outcome: "refused", refs: { reason: "stopped" } };
    }
    const expires = new Date(this.#now().getTime() + FIX_TTL_MS).toISOString();
    const r = await prepareFix(o, tool, expires);
    const named = (x: { tool?: string; pack?: string }) => ({
      ...(x.tool ? { tool: x.tool } : {}),
      ...(x.pack ? { pack: x.pack } : {}),
    });
    if (!r.ok) {
      await this.#say(r.line);
      return { outcome: "refused", refs: { reason: r.reason, ...named(r) } };
    }
    // Unique across restarts: an old card's token must never name a new pending fix.
    const k = `fix:${randomBytes(6).toString("hex")}`;
    let built: Extract<OutboundMessage, { form: "approval" }> | undefined;
    const sent = await this.#o.owner.sendCard((target) => {
      built = {
        form: "approval",
        title: r.card.title,
        summary: r.card.summary,
        action: r.card.action,
        reasons: r.card.reasons,
        token: issueCardToken(this.#o.db, {
          purpose: "setup",
          refId: k,
          chatId: target,
          choices: ["approve", "deny"],
          ttlMs: FIX_TTL_MS,
          now: this.#now(),
        }),
        buttons: [
          { label: r.card.run, choice: "approve", style: "primary" },
          { label: "No", choice: "deny", style: "danger" },
        ],
      };
      return built;
    });
    if (!sent.ok || !built) {
      this.#log(`fix card not sent: ${sent.ok ? "no token" : sent.reason}`);
      await this.#say(`The card for ${r.tool} couldn't be sent, so nothing changes: send the command again.`);
      return { outcome: "refused", refs: { reason: "card", ...named(r) } };
    }
    bindCardToken(this.#o.db, built.token, sent.sent.messageId);
    this.#answered(sent);
    for (const [key, v] of this.#fixes)
      if (this.#now().getTime() - v.at > FIX_TTL_MS) this.#fixes.delete(key);
    this.#fixes.set(k, {
      tool: r.tool,
      pack: r.pack,
      input: r.input,
      paths: r.paths,
      ops: r.ops,
      card: r.card,
      at: this.#now().getTime(),
      sent: { chatId: sent.sent.chatId, messageId: sent.sent.messageId },
    });
    // Key paths only, as `pack_request change`'s rows: never a value (a host, a folder).
    return { outcome: "done", refs: { tool: r.tool, pack: r.pack, paths: r.paths, plan: r.plan, card: k } };
  }

  /** A `/fushi fix` card's tap: Apply runs the pinned change exactly as `change`'s tap does; No drops it. */
  async #fixClick(i: Parameters<OwnerCommands["cardClick"]>[0]): Promise<void> {
    const p = this.#fixes.get(i.refId);
    const at = { chatId: i.chatId, messageId: i.messageId };
    if (!p) {
      await this.#resolve(at, {
        form: "approval",
        title: "Fix a tool",
        summary: "This card is from before FUSHI restarted.",
        action: "",
        reasons: [],
        token: this.#deadToken(i.refId, i.chatId),
        buttons: [],
        resolved: "Out of date: nothing changed. Send `/fushi fix <tool>` again for a new card.",
        outcome: "cancelled",
      });
      return;
    }
    this.#fixes.delete(i.refId);
    const audit = (decision: string, more: Record<string, unknown> = {}) =>
      this.#o.audit.write({
        actor: i.by,
        kind: "pack.fix",
        decision,
        refs: { tool: p.tool, pack: p.pack, paths: p.paths, card: i.refId, ...more },
      });
    if (i.choice !== "approve") {
      audit("declined");
      await this.#fixResolved(i, p, "Not applied: nothing changed.", "denied");
      return;
    }
    if (this.#o.killSwitch.state.stopped || !this.#o.fix) {
      audit("not_changed", { reason: "stopped" });
      await this.#fixResolved(
        i,
        p,
        `Not applied: FUSHI is stopped. Nothing changed; once it runs, send \`/fushi fix ${p.tool}\` again.`,
        "cancelled",
      );
      return;
    }
    // The record again: a card lasts a day, and a finding since contradicted (the tool works, its diagnosis
    // changed) widens nothing.
    const stale = stillFixes(this.#o.fix, p);
    if (stale) {
      audit("not_changed", { reason: "stale" });
      await this.#fixResolved(i, p, stale, "cancelled");
      return;
    }
    const ran = await this.#o.fix.packs.run(
      p.input,
      { approvalId: i.refId, sessionId: "owner-command" },
      { owner: true },
    );
    audit(ran.changed ? "changed" : "not_changed", { changed: ran.changed });
    await this.#fixResolved(
      i,
      p,
      ran.ok ? ran.text : ran.text.replace("ask again for a new card", `send \`/fushi fix ${p.tool}\` again`),
      ran.ok ? "approved" : "cancelled",
    );
  }

  /** A fix card edited to its outcome: the card as it was, its buttons replaced by what happened. */
  async #fixResolved(
    i: { chatId: string; messageId: string; refId: string },
    p: PendingFix,
    text: string,
    outcome: "approved" | "denied" | "cancelled",
  ): Promise<void> {
    await this.#resolve(i, {
      form: "approval",
      title: p.card.title,
      summary: p.card.summary,
      action: p.card.action,
      reasons: p.card.reasons,
      token: this.#deadToken(i.refId, i.chatId),
      buttons: [],
      resolved: text,
      outcome,
    });
  }

  /** The kill switch: every `/fushi fix` card waiting is cancelled, as an approval card is. */
  async #cancelFixes(): Promise<void> {
    const open = [...this.#fixes.entries()];
    this.#fixes.clear();
    for (const [refId, p] of open) {
      if (!p.sent) continue;
      this.#o.audit.write({
        actor: "fushid",
        kind: "pack.fix",
        decision: "cancelled",
        refs: { tool: p.tool, pack: p.pack, paths: p.paths, card: refId, reason: "stopped" },
      });
      await this.#fixResolved(
        { ...p.sent, refId },
        p,
        `Cancelled: FUSHI was stopped. Nothing changed; once it runs, send \`/fushi fix ${p.tool}\` again.`,
        "cancelled",
      );
    }
  }

  /** `/fushi upgrade`: the owner's DM only, parsed here (never by a model); its lines go out as it goes. */
  async #upgrade(c: Ctx): Promise<Done> {
    if (!this.#o.upgrade) {
      await this.#say("Upgrades aren't available.");
      return { outcome: "refused", refs: { reason: "no-upgrades" } };
    }
    const line = await this.#o.upgrade.command(c.p.args, c.event.senderId);
    if (line) await this.#say(line);
    return { outcome: "done", refs: { args: c.p.args.slice(0, 1) } };
  }

  async #status(_c: Ctx): Promise<Done> {
    if (!this.#o.upgrade) {
      await this.#say("Status isn't available.");
      return { outcome: "refused", refs: { reason: "no-upgrades" } };
    }
    await this.#say(await this.#o.upgrade.status());
    return { outcome: "done" };
  }

  async #skills(c: Ctx): Promise<Done> {
    if (!this.#o.skills) {
      await this.#say("Skills aren't available.");
      return { outcome: "refused", refs: { reason: "no-skills" } };
    }
    // A long answer (`available`) comes as several messages.
    const out = await this.#o.skills.command(c.p.args, c.event.senderId);
    for (const text of typeof out === "string" ? [out] : out) await this.#say(text);
    return { outcome: "done", refs: { args: c.p.args.slice(0, 1) } };
  }

  async #grants(c: Ctx): Promise<Done> {
    if (!this.#o.grants) {
      await this.#say("Write grants aren't available.");
      return { outcome: "refused", refs: { reason: "no-grants" } };
    }
    await this.#say(await this.#o.grants.command(c.p.args, c.event.senderId));
    return { outcome: "done", refs: { args: c.p.args.slice(0, 1) } };
  }

  /** `/fushi knowledge overrides | reset <n|doc>`: the owner's knowledge class overrides. */
  async #knowledge(c: Ctx): Promise<Done> {
    if (!this.#o.knowledge) {
      await this.#say("Knowledge overrides aren't available.");
      return { outcome: "refused", refs: { reason: "no-knowledge" } };
    }
    await this.#say(this.#o.knowledge.command(c.p.args, c.event.senderId));
    return { outcome: "done", refs: { args: c.p.args.slice(0, 1) } };
  }

  /** `/fushi userlevel <chat> on|off` (skills and packs): the ACL's `userLevel` for one group. */
  async #userLevel(c: Ctx): Promise<Done> {
    const [chat, word, ...extra] = c.p.args;
    const on = word?.toLowerCase() === "on" ? true : word?.toLowerCase() === "off" ? false : undefined;
    if (!chat || on === undefined || extra.length > 0) return this.#usage("userlevel");
    const chatId = await this.#chatArg(chat);
    if (!chatId) return { outcome: "refused", refs: { reason: "chat" } };
    return this.#setUserLevel(chatId, on, "command", c.event.senderId);
  }

  async #setUserLevel(chatId: string, on: boolean, via: "command" | "setup_card", by: string): Promise<Done> {
    const outside = getGroup(this.#o.db, chatId)?.outsideMembers ?? 0;
    if (on && outside > 0) {
      await this.#say(
        `Not changed: ${plural(outside, "member is", "members are")} from outside your organisation there, and user-level data never goes to such a group.`,
      );
      return { outcome: "refused", refs: { chatId, reason: "outside-members" } };
    }
    const r = await this.#aclWrite({ op: "user_level", chatId, on }, via, by);
    if (!r.ok) return { outcome: "refused", refs: { chatId } };
    const place = await this.#place(chatId);
    if (!r.changed) {
      await this.#say(`${place}: user-level data is ${on ? "allowed" : "off"} already.`);
      return { outcome: "noop", refs: { chatId } };
    }
    await this.#say(
      on
        ? `${place}: user-level data allowed. Replies there may carry IDs (such as user, account and record IDs) and raw log lines (phone numbers, emails and secrets are still blocked; each such reply is audited), and its sessions get the user-level tools from their next start.`
        : `${place}: user-level data off. Replies there are checked as in any group again, and the user-level tools are refused there.`,
    );
    return { outcome: "done", refs: { chatId, userLevel: on } };
  }

  async #coding(c: Ctx): Promise<Done> {
    if (!this.#o.coding) {
      await this.#say("Coding sessions aren't available.");
      return { outcome: "refused", refs: { reason: "no-coding" } };
    }
    await this.#say(await this.#o.coding.command(c.p.args, c.event.senderId));
    return { outcome: "done" };
  }

  async #repos(c: Ctx): Promise<Done> {
    if (!this.#o.repos) {
      await this.#say("Repo clones aren't available.");
      return { outcome: "refused", refs: { reason: "no-repos" } };
    }
    await this.#say(await this.#o.repos.command(c.p.args, c.event.senderId));
    return { outcome: "done" };
  }

  async #topics(c: Ctx): Promise<Done> {
    if (!this.#o.topics) {
      await this.#say("Topics aren't available.");
      return { outcome: "refused", refs: { reason: "no-topics" } };
    }
    await this.#say(this.#o.topics.command(c.p.args));
    return { outcome: "done" };
  }

  async #usage(verb: string): Promise<Done> {
    await this.#say(commandHelp(verb) ?? helpText());
    return { outcome: "refused", refs: { reason: "usage" } };
  }

  async #help(c: Ctx): Promise<Done> {
    const name = c.p.args[0];
    if (name === undefined) {
      await this.#say(helpText());
      return { outcome: "done" };
    }
    const h = commandHelp(name);
    if (!h) {
      const near = closestCommand(name);
      await this.#say(
        `No command \`${name.slice(0, 40)}\`.${near ? ` Did you mean \`/fushi help ${near}\`?` : ""} \`/fushi help\` lists them.`,
      );
      return { outcome: "unknown" };
    }
    await this.#say(h);
    return { outcome: "done" };
  }

  /** Q1: the owner's help in a group is answered in the DM, ✅ on the command there. */
  async #groupHelp(c: Ctx): Promise<Done> {
    const line =
      "In groups only `/fushi stop` works (as a reply: that session; alone: every session in that chat; or `/fushi stop all`), and `/fushi person @name …` and `/fushi allow @name …` for that group, answered here. Everything else goes here.";
    const name = c.p.args[0];
    const h = name === undefined ? undefined : commandHelp(name);
    await this.#say(h ? `${line}\n\n${h}` : line);
    return { outcome: "done" };
  }

  // ─── stop and start ────────────────────────────────────────────────────────

  async #stop(c: Ctx): Promise<Done> {
    const { args } = c.p;
    const by = c.event.senderId;
    if (args.length === 1 && args[0]?.toLowerCase() === "all") {
      const ks = this.#o.killSwitch.state;
      if (ks.stopped) {
        await this.#say(
          `Already stopped since ${this.#when(ks.changedAt ? new Date(ks.changedAt) : this.#now())}.`,
        );
        return { outcome: "noop", refs: { target: "all" } };
      }
      this.#via = `\`/fushi stop all\` in ${await this.#place(c.event.chatId)}`;
      this.#o.killSwitch.stop(by);
      return { outcome: "done", refs: { target: "all" } };
    }
    // As a reply (and nothing after it): the reply chain's session.
    if (args.length === 0 && (c.event.parentId !== undefined || c.event.rootId !== undefined)) {
      const ids = this.#replyTarget(c.event);
      if (!ids) {
        await this.#say("That message isn't part of any session: nothing stopped.");
        return { outcome: "no-target" };
      }
      return this.#stopSessions(ids, by, undefined);
    }
    // Alone: every session in that chat.
    if (args.length === 0) {
      const ids = this.#o.sessions
        .rows()
        .filter((s) => s.chatId === c.event.chatId && s.status !== "stopped" && s.status !== "closed")
        .map((s) => s.sessionId);
      return this.#stopSessions(ids, by, c.event.chatId);
    }
    const pick = await this.#sessionArg(args, "stop");
    if (!pick) return { outcome: "refused", refs: { reason: "target" } };
    return this.#stopSessions([pick], by, undefined);
  }

  async #stopSessions(ids: readonly string[], by: string, chatId: string | undefined): Promise<Done> {
    const rows = this.#rowsOf(ids);
    if (chatId !== undefined && rows.length === 0) {
      await this.#say(`Nothing to stop in ${await this.#place(chatId)}.`);
      return { outcome: "noop", refs: { chatId } };
    }
    if (rows.length === 0) {
      await this.#say("That session has ended: nothing stopped.");
      return { outcome: "noop", refs: { sessionIds: [...ids] } };
    }
    const already = rows.filter((r) => r.status === "stopped");
    for (const r of rows) if (r.status !== "stopped") this.#o.sessions.stop(r.sessionId, by);
    let text: string;
    if (chatId !== undefined && rows.length > 1) {
      text = `Stopped ${rows.length} sessions in ${await this.#place(chatId)}: ${rows.map(label).join(", ")}. Reply \`/fushi start\` to this to resume them.`;
    } else if (rows.length === 1 && already.length === 1) {
      text = `Already stopped: ${label(rows[0] as SessionRow)}. Reply \`/fushi start\` to this to resume it.`;
    } else {
      const parts = await Promise.all(rows.map(async (r) => `${label(r)} in ${await this.#place(r.chatId)}`));
      text = `Stopped: ${parts.join("; ")}. Reply \`/fushi start\` to this to resume ${rows.length === 1 ? "it" : "them"}.`;
    }
    const sent = await this.#say(text);
    if (sent.ok)
      recordStopLine(this.#o.db, {
        chatId: sent.sent.chatId,
        messageId: sent.sent.messageId,
        sessionIds: rows.map((r) => r.sessionId),
        at: this.#now(),
      });
    return {
      outcome: already.length === rows.length ? "noop" : "done",
      refs: { sessionIds: rows.map((r) => r.sessionId) },
    };
  }

  async #start(c: Ctx): Promise<Done> {
    const { args } = c.p;
    const by = c.event.senderId;
    const ks = this.#o.killSwitch.state;
    if (args.length === 1 && args[0]?.toLowerCase() === "all") {
      if (!ks.stopped) {
        await this.#say("Already running.");
        return { outcome: "noop", refs: { target: "all" } };
      }
      this.#via = `\`/fushi start all\` in our DM`;
      this.#o.killSwitch.start(by);
      return { outcome: "done", refs: { target: "all" } };
    }
    let ids: string[] | undefined;
    if (args.length === 0 && (c.event.parentId !== undefined || c.event.rootId !== undefined)) {
      ids = this.#replyTarget(c.event);
      if (!ids) {
        await this.#say("That message isn't part of any session: nothing started.");
        return { outcome: "no-target" };
      }
    } else if (args.length === 0) {
      return this.#startable();
    } else {
      const pick = await this.#sessionArg(args, "start");
      if (!pick) return { outcome: "refused", refs: { reason: "target" } };
      ids = [pick];
    }
    if (ks.stopped) {
      await this.#say(
        "FUSHI is stopped: `/fushi start all` first. Sessions stopped one by one stay stopped.",
      );
      return { outcome: "refused", refs: { reason: "stopped", sessionIds: ids } };
    }
    const rows = this.#rowsOf(ids);
    const stopped = rows.filter((r) => r.status === "stopped");
    if (stopped.length === 0) {
      await this.#say(`Not stopped: ${rows.map(label).join(", ") || "that session ended"}.`);
      return { outcome: "noop", refs: { sessionIds: ids } };
    }
    let delivered = 0;
    for (const r of stopped) delivered += this.#o.sessions.start(r.sessionId, by);
    const what =
      stopped.length === 1
        ? label(stopped[0] as SessionRow)
        : `${stopped.length} sessions: ${stopped.map(label).join(", ")}`;
    await this.#say(
      `Started: ${what}${delivered > 0 ? `; ${plural(delivered, "waiting message")} delivered` : ""}.`,
    );
    return { outcome: "done", refs: { sessionIds: stopped.map((r) => r.sessionId), delivered } };
  }

  /** Bare `/fushi start` in the DM: what can be started; nothing starts (default 8). */
  async #startable(): Promise<Done> {
    const ks = this.#o.killSwitch.state;
    const lines: string[] = [];
    if (ks.stopped)
      lines.push(
        `FUSHI is stopped since ${this.#when(ks.changedAt ? new Date(ks.changedAt) : this.#now())}: \`/fushi start all\` starts it.`,
      );
    const list = await this.#sessionList();
    const stopped = list.filter((x) => x.row.status === "stopped");
    if (stopped.length > 0) {
      lines.push("Stopped sessions:");
      for (const x of stopped) lines.push(x.line);
      lines.push("`/fushi start <n>` starts one.");
    }
    if (lines.length === 0) lines.push("Nothing is stopped.");
    await this.#say(lines.join("\n"));
    return { outcome: "noop" };
  }

  /** `<n|label>`: a number from the last "what's running?", or a unique part of a session's label. */
  async #sessionArg(args: readonly string[], verb: "stop" | "start"): Promise<string | undefined> {
    const want = args.join(" ").trim();
    const listed = commandList(this.#o.db, "running");
    if (/^\d+$/.test(want)) {
      const n = Number(want);
      const id = listed[n - 1];
      if (!id) {
        await this.#say(
          listed.length === 0
            ? `There's no ${n}: send "what's running?" for the numbered list.`
            : `There's no ${n}: the last list is 1–${listed.length}. Nothing changed.`,
        );
        return undefined;
      }
      return id;
    }
    const key = want.toLowerCase();
    const rows = this.#o.sessions.rows().filter((r) => r.label.toLowerCase().includes(key));
    const fit = rows.filter((r) => (verb === "start" ? r.status === "stopped" : r.status !== "stopped"));
    const matches = fit.length > 0 ? fit : rows;
    if (matches.length === 1) return (matches[0] as SessionRow).sessionId;
    if (matches.length === 0) {
      await this.#say(`No session matches "${want.slice(0, 80)}". Send "what's running?" for the list.`);
      return undefined;
    }
    const named = matches
      .map((r) => ({ n: listed.indexOf(r.sessionId), r }))
      .sort((a, b) => (a.n < 0 ? 1e9 : a.n) - (b.n < 0 ? 1e9 : b.n))
      .map(({ n, r }) => (n >= 0 ? `${n + 1}. ${label(r)}` : label(r)));
    await this.#say(`${matches.length} match: ${named.join(", ")}. Use the number.`);
    return undefined;
  }

  /**
   * The sessions a reply names: `parentId`, then `rootId`; each a stop line, then the message's episode
   * (its session), then a card token's reference (`stop`: the session; `approval`: its session).
   */
  #replyTarget(e: MessageEvent): string[] | undefined {
    for (const id of [e.parentId, e.rootId]) {
      if (id === undefined) continue;
      const line = stopLine(this.#o.db, e.chatId, id);
      if (line && line.length > 0) return line;
      const m = chatMessage(this.#o.db, e.chatId, id);
      if (m?.episodeId) {
        const s = openSessionOfEpisode(this.#o.db, m.episodeId);
        if (s) return [s.sessionId];
      }
      const t = cardTokenOnMessage(this.#o.db, id);
      if (t?.purpose === "stop") return [t.refId];
      if (t?.purpose === "approval") {
        const s = approvalSession(this.#o.db, t.refId);
        if (s) return [s];
      }
    }
    return undefined;
  }

  #rowsOf(ids: readonly string[]): SessionRow[] {
    const all = new Map(this.#o.sessions.rows().map((r) => [r.sessionId, r]));
    return ids.map((id) => all.get(id)).filter((r): r is SessionRow => r !== undefined);
  }

  /** Working, waiting for you, warm and stopped sessions (idle ones without a process left out), newest first. */
  async #sessionList(): Promise<Array<{ row: SessionRow; line: string }>> {
    const rows = this.#o.sessions
      .rows()
      .filter((r) => r.status === "stopped" || this.#o.sessions.liveState(r.sessionId) !== undefined)
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    saveCommandList(
      this.#o.db,
      "running",
      rows.map((r) => r.sessionId),
      this.#now(),
    );
    const out: Array<{ row: SessionRow; line: string }> = [];
    let n = 0;
    for (const r of rows) {
      n++;
      const live = this.#o.sessions.liveState(r.sessionId);
      const state =
        r.status === "stopped"
          ? `stopped${r.stoppedAt ? ` ${this.#when(new Date(r.stoppedAt))}` : ""}`
          : live === "waiting"
            ? "waiting for you"
            : (live ?? "idle");
      const where = await this.#place(r.chatId);
      out.push({
        row: r,
        line: `${n}. ${label(r)} · ${where} · ${r.profile}${r.topicId ? ` · topic ${r.topicId}` : ""} · ${state}`,
      });
    }
    return out;
  }

  async #running(_c: Ctx): Promise<Done> {
    const list = await this.#sessionList();
    if (list.length === 0) {
      await this.#say("Nothing is running: no session is working, waiting, warm or stopped.");
      return { outcome: "done", refs: { count: 0 } };
    }
    await this.#say([...list.map((x) => x.line), "`/fushi stop <n>` · `/fushi start <n>`"].join("\n"));
    return { outcome: "done", refs: { count: list.length } };
  }

  // ─── the kill switch's confirmations ────────────────────────────────────────

  /** Every stop, whoever made it (the console's too): a card naming what stopped, with a Start button. */
  async #stopped(change: Extract<KillSwitchChange, { kind: "stopped" }>): Promise<void> {
    await this.#cancelFixes();
    const via = this.#via;
    this.#via = undefined;
    const at = new Date(change.at);
    const who =
      change.by === "console"
        ? "by the console"
        : change.by === this.#o.acl().owner.id
          ? `by you${via ? ` (${via})` : ""}`
          : `by ${change.by}`;
    const lines = [effectsLine(change.effects), "New messages wait for you; no jobs run."];
    if (change.listSkipped > 0) lines.push(`The open away list (${change.listSkipped}) was skipped.`);
    if (change.listSkipped > 0) this.#shownUpTo = 0;
    const r = await sendOwnerCard({
      db: this.#o.db,
      owner: this.#o.owner,
      purpose: "controls",
      refId: `${STOP_CARD_REF_PREFIX}${change.at}`,
      choices: ["start"],
      ttlMs: STOP_CARD_TTL_MS,
      now: () => this.#now(),
      render: (token) => ({
        form: "controls",
        state: "stopped",
        title: "FUSHI stopped",
        status: `${this.#when(at)} · ${who}`,
        lines,
        token,
        buttons: [{ label: "Start FUSHI", choice: "start", style: "primary" }],
      }),
    });
    if (!r.ok) {
      this.#log(`stop card not sent: ${r.reason ?? "no token"}`);
      return;
    }
    this.#answered(r);
  }

  /**
   * Every start: the stop card(s) edited "Started", the owner's line, a fresh controls card (ending `held`,
   * the hold the start put on it, whatever failed before), then the away list.
   */
  async #started(
    change: Extract<KillSwitchChange, { kind: "started" }>,
    held: ControlsHold | undefined,
  ): Promise<void> {
    try {
      await this.#startedLine(change);
    } finally {
      await this.#o.controls?.repost(held);
    }
    this.#shownUpTo = 0;
    await this.#showAway(false);
  }

  /** The start's confirmations: the stop card(s) edited "Started", then the owner's line. */
  async #startedLine(change: Extract<KillSwitchChange, { kind: "started" }>): Promise<void> {
    const via = this.#via;
    this.#via = undefined;
    const now = new Date(change.at);
    const since = change.stoppedAt ? new Date(change.stoppedAt) : undefined;
    revokeStopCards(this.#o.db, now);
    if (change.stoppedAt) {
      for (const card of stopCards(this.#o.db, `${STOP_CARD_REF_PREFIX}${change.stoppedAt}`)) {
        const token = issueCardToken(this.#o.db, {
          purpose: "controls",
          refId: `${STOP_CARD_REF_PREFIX}${change.stoppedAt}`,
          chatId: card.chatId,
          choices: [],
          ttlMs: 0,
          now,
        });
        const r = await this.#o.out.edit(
          card.chatId,
          card.messageId,
          {
            form: "controls",
            state: "stopped",
            title: "FUSHI stopped",
            status: `Stopped ${since ? this.#when(since) : ""} · ✓ Started at ${this.#when(now)}`,
            token,
            buttons: [],
          },
          { dmWith: this.#o.acl().owner.id },
        );
        if (!r.ok) this.#log(`stop card ${card.messageId} not edited: ${r.reason}`);
      }
    }
    void via;
    const by = change.by === "console" ? " by the console" : "";
    const range = since ? ` (stopped ${this.#when(since)}–${this.#when(now)})` : "";
    await this.#say(`FUSHI started at ${this.#when(now)}${by}${range}. Nothing interrupted was resumed.`);
  }

  // ─── the arrived-while-away list ───────────────────────────────────────────

  async #arrived(s: AwaySummary): Promise<void> {
    if (s.queued === 0) return;
    if (s.stopped) {
      await this.#say(
        `${plural(s.queued, "message")} came while I was away${s.alerts > 0 ? ` (${plural(s.alerts, "alert")})` : ""}. FUSHI is stopped: they're listed when you start it, and nothing is answered on its own.`,
      );
      return;
    }
    await this.#showAway(true);
  }

  /**
   * Sends the open list: all of it when nothing of it was shown yet (`whole`), else only the numbers that
   * arrived since, as a follow-up.
   */
  async #showAway(followUp: boolean): Promise<void> {
    const items = openArrivedListItems(this.#o.db);
    if (items.length === 0) return;
    const max = Math.max(...items.map((m) => m.listNumber ?? 0));
    if (followUp && this.#shownUpTo > 0) {
      const late = items.filter((m) => (m.listNumber ?? 0) > this.#shownUpTo);
      if (late.length === 0) return;
      const lines = await Promise.all(late.map((m) => this.#awayLine(m)));
      await this.#sayChunks(
        [`${late.length} more arrived while away:`, ...lines],
        [`\`/fushi handle\` covers 1–${max}.`],
      );
      this.#shownUpTo = max;
      return;
    }
    await this.#sendList(items);
    this.#shownUpTo = max;
  }

  async #sendList(items: QueuedInbound[]): Promise<void> {
    const stoppedOnly = items.every((m) => m.reason === "arrived_while_stopped");
    const head = stoppedOnly
      ? `While FUSHI was stopped, ${plural(items.length, "message")} came:`
      : `While I was away, ${plural(items.length, "message")} came that ${items.length === 1 ? "is" : "are"} too old to answer on ${items.length === 1 ? "its" : "their"} own:`;
    const per = new Map<string, { n: number; alerts: number }>();
    for (const m of items) {
      const x = per.get(m.chatId) ?? { n: 0, alerts: 0 };
      x.n++;
      if (m.alert) x.alerts++;
      per.set(m.chatId, x);
    }
    const counts: string[] = [];
    for (const [chatId, x] of [...per].sort((a, b) => b[1].alerts - a[1].alerts)) {
      counts.push(
        `${await this.#place(chatId)} ${x.n}${x.alerts > 0 ? ` (${plural(x.alerts, "alert")})` : ""}`,
      );
    }
    const lines = await Promise.all(items.map((m) => this.#awayLine(m)));
    const listedAt = items
      .map((m) => m.listedAt)
      .filter((x): x is string => x !== undefined)
      .sort()[0];
    const expiry = listedAt
      ? `Unanswered, they're skipped at ${this.#when(new Date(Date.parse(listedAt) + 24 * 3600_000), true)}.`
      : "Unanswered, they're skipped after 24 hours.";
    await this.#sayChunks(
      [head, counts.join(" · "), "", ...lines],
      [
        "",
        "Reply /fushi handle 1 3 5 (ranges like 1-3 work), /fushi handle all or /fushi handle none.",
        expiry,
      ],
    );
  }

  async #awayLine(m: QueuedInbound): Promise<string> {
    const acl = this.#o.acl();
    const who = m.alert
      ? "⚠ alert bot"
      : m.sender === acl.owner.id
        ? "you"
        : ((await this.#personName(m.sender)) ?? "someone");
    const text = m.text.replace(/\s+/g, " ").trim();
    const cut = text.length > 80 ? `${text.slice(0, 79)}…` : text || "[attachment or other content]";
    return `${m.listNumber}. ${this.#when(new Date(m.receivedAt))} ${who} · ${await this.#place(m.chatId)}: ${cut}`;
  }

  async #handle(c: Ctx): Promise<Done> {
    const items = openArrivedListItems(this.#o.db);
    const { args } = c.p;
    if (args.length === 0) {
      if (items.length === 0) {
        await this.#say("Nothing is waiting: the away list is empty.");
        return { outcome: "noop" };
      }
      await this.#sendList(items);
      this.#shownUpTo = Math.max(...items.map((m) => m.listNumber ?? 0));
      return { outcome: "done", refs: { shown: items.length } };
    }
    if (items.length === 0) {
      await this.#say("Nothing is waiting: the away list is empty. Nothing changed.");
      return { outcome: "noop" };
    }
    const numbers = items.map((m) => m.listNumber ?? 0);
    const max = Math.max(...numbers);
    const min = Math.min(...numbers);
    const word = args.length === 1 ? args[0]?.toLowerCase() : undefined;
    let wanted: number[];
    if (word === "all") wanted = numbers;
    else if (word === "none") wanted = [];
    else {
      const parsed = parseNumbers(args);
      if (!parsed) return this.#usage("handle");
      const missing = parsed.filter((n) => !numbers.includes(n));
      if (missing.length > 0) {
        await this.#say(
          `There's no ${missing.join(", ")}: the list is ${min === max ? `${min}` : `${min}–${max}`}. Nothing changed.`,
        );
        return { outcome: "refused", refs: { missing } };
      }
      wanted = parsed;
    }
    // Q3: a picked message that is itself a command is skipped, never run.
    const commands = items.filter((m) => wanted.includes(m.listNumber ?? 0) && this.#isOwnCommand(m));
    const pick = wanted.filter((n) => !commands.some((m) => m.listNumber === n));
    const { handled, skipped } = pickArrived(this.#o.db, pick, this.#now());
    this.#shownUpTo = 0;
    let dropped = 0;
    for (const m of handled) {
      const event = queuedEvent(m, this.#o.acl());
      const r = await this.#o.picked(event);
      if (r !== "routed") dropped++;
    }
    const lines: string[] = [];
    if (word === "all" && commands.length === 0) lines.push(`Handling all ${handled.length}.`);
    else if (handled.length === 0) lines.push(`Skipped all ${skipped}.`);
    else
      lines.push(
        `Handling ${handled.length} (${handled.map((m) => m.listNumber).join(", ")}, in the order sent); skipped ${skipped}.`,
      );
    for (const m of commands) lines.push(`${m.listNumber} is a command: send it again to run it.`);
    if (dropped > 0)
      lines.push(
        `${plural(dropped, "of them is", "of them are")} no longer allowed by the ACL: not answered.`,
      );
    await this.#say(lines.join("\n"));
    return {
      outcome: "done",
      refs: {
        picked: handled.map((m) => m.listNumber),
        skipped,
        commands: commands.map((m) => m.listNumber),
        dropped,
      },
    };
  }

  #isOwnCommand(m: QueuedInbound): boolean {
    const acl = this.#o.acl();
    if (m.sender !== acl.owner.id) return false;
    const t = m.text.trim();
    return OWNER_COMMAND.test(t) || (m.payload.chatKind === "dm" && isRunningQuestion(t));
  }

  // ─── groups ────────────────────────────────────────────────────────────────

  async #flushAdded(): Promise<void> {
    // The same group twice in a burst: its last event counts.
    const batch = [...new Map(this.#added.splice(0).map((i) => [i.event.chatId, i])).values()];
    const ready: SetupItem[] = [];
    for (const i of batch) {
      const r = await this.#groupAdded(i);
      if (r) ready.push(r);
    }
    await this.#sendSetups(ready);
  }

  /**
   * Why a brand-new group qualifies to join as `team` without a setup card, or undefined (fail closed).
   * Requires successful metadata read, internal group, zero outside members, and owner matching either the
   * FUSHI owner or FUSHI itself.
   */
  #autoAllowReason(i: GroupAdded): "owned-by-owner" | "owned-by-bot" | undefined {
    if (i.error !== undefined || !i.metadata) return undefined;
    if (i.event.chatIsExternal || i.metadata.external === true) return undefined;
    if (i.metadata.outsideMembers !== 0) return undefined;
    const acl = this.#o.acl();
    if (!i.firstContact && i.event.tenantId !== acl.owner.tenantId) return undefined;
    const ownerId = i.metadata.ownerId;
    if (!ownerId) return undefined;
    if (ownerId === acl.owner.id) return "owned-by-owner";
    const botId = this.#o.adapter()?.botId?.();
    if (botId && ownerId === botId) return "owned-by-bot";
    return undefined;
  }

  /** Records the group; its card's content, or undefined when auto-allowed or details can't be read. */
  async #groupAdded(i: GroupAdded): Promise<SetupItem | undefined> {
    const at = this.#now();
    const chatId = i.event.chatId;
    const existing = getGroup(this.#o.db, chatId);
    const allowed = this.#o.acl().chats.some((c) => c.id === chatId);
    if (i.firstContact) {
      if (allowed || existing !== undefined) return undefined;
    }
    const isNew = !allowed && existing === undefined;
    upsertGroup(this.#o.db, {
      chatId,
      status: allowed ? "allowed" : "undecided",
      reset: !i.firstContact,
      ...(i.metadata ? { name: i.metadata.name, outsideMembers: i.metadata.outsideMembers } : {}),
      ...(i.event.addedBy ? { addedBy: i.event.addedBy } : {}),
      at,
    });
    if (!i.metadata) {
      this.#o.groupChanged?.(chatId, "added");
      const lead = i.firstContact
        ? i.firstContact.mentionsBot
          ? "Someone @mentioned FUSHI in a group it wasn't set up for"
          : "FUSHI saw activity in a group it wasn't set up for"
        : "FUSHI was added to a group";
      await this.#say(
        `${lead}, but its details couldn't be read${i.error ? ` (${i.error.slice(0, 200)})` : ""}. Nothing was posted there. \`/fushi groups\` brings its card once they can be read.`,
      );
      this.#o.audit.write({
        actor: "fushid",
        kind: "group.setup",
        decision: "no-card",
        refs: { chatId },
        at,
      });
      return undefined;
    }
    const autoReason = isNew ? this.#autoAllowReason(i) : undefined;
    if (autoReason) {
      const r = await this.#allowGroup(chatId, "team", "auto_allow", "fushid", i.metadata.name, autoReason);
      this.#o.audit.write({
        actor: "fushid",
        kind: "group.setup",
        decision: r.ok ? "allowed" : "refused",
        reason: autoReason,
        refs: { chatId, choice: "allow_team" },
        at,
      });
      if (r.ok) {
        const clean = shownName(i.metadata.name);
        const label = clean ? `"${clean}"` : chatId;
        const why = autoReason === "owned-by-owner" ? "because you own it" : "because FUSHI owns it";
        await this.#say(
          `FUSHI joined ${label} as team, ${why}. Change it with /fushi groups.${
            r.outside > 0
              ? ` Not served while ${plural(r.outside, "member is", "members are")} from outside your organisation.`
              : ""
          }`,
        );
        return undefined;
      }
    }
    this.#o.groupChanged?.(chatId, "added");
    const why = i.firstContact?.mentionsBot ? MENTION_SETUP_WHY : undefined;
    const mentionedBy = i.firstContact?.mentionsBot ? i.firstContact.senderId : undefined;
    return {
      chatId,
      meta: i.metadata,
      ...(i.event.addedBy ? { addedBy: i.event.addedBy } : {}),
      ...(why ? { why } : {}),
      ...(mentionedBy ? { mentionedBy } : {}),
    };
  }

  /** A card each, or one summary card (split as needed) when SETUP_LIST_MIN or more wait at once. */
  async #sendSetups(items: readonly SetupItem[]): Promise<void> {
    if (items.length < SETUP_LIST_MIN) {
      for (const it of items) await this.#sendSetupCard(it.chatId, it.meta, it.addedBy, this.#setupCtx(it));
      return;
    }
    const filled = await Promise.all(items.map((it) => this.#withNames(it)));
    const parts = this.#setupParts(filled);
    for (const [n, part] of parts.entries()) {
      const at = this.#now();
      for (const it of part) revokeTokensOf(this.#o.db, "setup", it.chatId, at);
      const where = parts.length > 1 ? { index: n + 1, of: parts.length } : undefined;
      let built: Extract<OutboundMessage, { form: "setup_list" }> | undefined;
      const r = await this.#o.owner.sendCard((target) => {
        built = {
          form: "setup_list",
          rows: part.map((it) => this.#setupRow(it.chatId, it.meta, target, this.#setupCtx(it))),
          ...(where ? { part: where } : {}),
        };
        return built;
      });
      if (!r.ok || !built) {
        this.#log(`setup summary card not sent: ${r.ok ? "no card" : r.reason}`);
        continue;
      }
      for (const row of built.rows) bindCardToken(this.#o.db, row.token, r.sent.messageId);
      this.#lists.set(r.sent.messageId, { rows: built.rows, ...(where ? { part: where } : {}) });
      this.#answered(r);
      for (const it of part)
        this.#o.audit.write({
          actor: "fushid",
          kind: "group.setup",
          decision: "card",
          refs: { chatId: it.chatId, messageId: r.sent.messageId, list: built.rows.length },
          at,
        });
    }
  }

  /**
   * The setup list in parts, in order: at most SETUP_LIST_ROWS rows each, and fewer while the running
   * adapter says a part's card wouldn't fit (genericity §4.1.1, L9). A part is sized with stand-in tokens of
   * a real token's shape and its numbering at its widest, so the card sent is no bigger than the one asked
   * about. A single row that doesn't fit goes alone (the send refuses it, and says so).
   */
  #setupParts(filled: readonly SetupItem[]): SetupItem[][] {
    const adapter = this.#o.adapter();
    const widest = { index: filled.length, of: filled.length };
    const fits = (part: readonly SetupItem[]) =>
      adapter === undefined ||
      adapter.fits({
        form: "setup_list",
        rows: part.map((it) => this.#setupRowWith(it.meta, probeToken(it.chatId), this.#setupCtx(it))),
        part: widest,
      }).ok;
    const parts: SetupItem[][] = [];
    for (let k = 0; k < filled.length; ) {
      let n = Math.min(SETUP_LIST_ROWS, filled.length - k);
      while (n > 1 && !fits(filled.slice(k, k + n))) n--;
      parts.push(filled.slice(k, k + n));
      k += n;
    }
    return parts;
  }

  #setupCtx(it: SetupContext): SetupContext | undefined {
    if (!it.why && !it.mentionedBy && !it.mentionedByName) return undefined;
    return {
      ...(it.why ? { why: it.why } : {}),
      ...(it.mentionedBy ? { mentionedBy: it.mentionedBy } : {}),
      ...(it.mentionedByName ? { mentionedByName: it.mentionedByName } : {}),
    };
  }

  async #withNames(it: SetupItem): Promise<SetupItem> {
    let meta = it.meta;
    if (!meta.addedByName && it.addedBy) {
      const n = await this.#personName(it.addedBy, it.chatId);
      if (n) meta = { ...meta, addedByName: n };
    }
    let mentionedByName = it.mentionedByName;
    if (!mentionedByName && it.mentionedBy) {
      mentionedByName = await this.#personName(it.mentionedBy, it.chatId);
    }
    return { ...it, meta, ...(mentionedByName ? { mentionedByName } : {}) };
  }

  #setupButtons(kind: "team" | "oncall", outside: number, short: boolean, chatId?: string): CardButton[] {
    // Skills and packs: the full card's user-level toggle, once the group is allowed (`/fushi groups <n>`
    // sends its card again); never offered with outside members.
    const chat = chatId ? this.#o.acl().chats.find((c) => c.id === chatId) : undefined;
    const userLevel: CardButton[] =
      short || outside > 0 || !chat
        ? []
        : chat?.userLevel === "allowed"
          ? [{ label: "User-level data: off", choice: "userlevel_off" }]
          : [{ label: "Allow user-level data", choice: "userlevel_on" }];
    return [
      {
        label: short ? "Oncall" : "Allow as oncall",
        choice: "allow_oncall",
        style: kind === "oncall" ? "primary" : "default",
      },
      {
        label: short ? "Team" : "Allow as team",
        choice: "allow_team",
        style: kind === "team" ? "primary" : "default",
      },
      { label: "Ignore", choice: "ignore" },
      { label: short ? "Leave" : "Leave group", choice: "leave", style: outside > 0 ? "danger" : "default" },
      ...userLevel,
    ];
  }

  #outsideWarning(meta: GroupMetadata): string | undefined {
    return meta.outsideMembers > 0
      ? `${plural(meta.outsideMembers, "member is", "members are")} from outside your organisation. FUSHI won't serve this group while they are members, even if you allow it. Leave group suggested.`
      : undefined;
  }

  /** One summary row with its own token (a click decides only that group). */
  #setupRow(chatId: string, meta: GroupMetadata, target: string, ctx?: SetupContext): SetupListRow {
    return this.#setupRowWith(
      meta,
      issueCardToken(this.#o.db, {
        purpose: "setup",
        refId: chatId,
        chatId: target,
        choices: SETUP_CHOICES,
        ttlMs: SETUP_TOKEN_TTL_MS,
        now: this.#now(),
      }),
      ctx,
    );
  }

  /** A setup list's row for `meta` with `token` on its buttons. */
  #setupRowWith(meta: GroupMetadata, token: CardToken, ctx?: SetupContext): SetupListRow {
    const s = this.#suggest(meta);
    const warning = this.#outsideWarning(meta);
    return {
      group: meta,
      ...(ctx?.why ? { why: ctx.why } : {}),
      ...(ctx?.mentionedBy ? { mentionedBy: ctx.mentionedBy } : {}),
      ...(ctx?.mentionedByName ? { mentionedByName: ctx.mentionedByName } : {}),
      suggestedKind: s.kind,
      ...(s.why ? { suggestedWhy: s.why } : {}),
      ...(warning ? { warning } : {}),
      token,
      buttons: this.#setupButtons(s.kind, meta.outsideMembers, true),
    };
  }

  /** Suggested kind: oncall when the name says so, or a bot the ACL reads as an alert source is a member. */
  #suggest(meta: GroupMetadata): { kind: "team" | "oncall"; why?: string } {
    const word = meta.name.match(SUGGEST_ONCALL)?.[0];
    if (word) return { kind: "oncall", why: `the name says "${word.toLowerCase()}"` };
    const acl = this.#o.acl();
    if (meta.botMembers.some((b) => acl.alertSources.some((s) => s.id === b)))
      return { kind: "oncall", why: "an alert source is a member" };
    return { kind: "team" };
  }

  #setupMessage(
    chatId: string,
    meta: GroupMetadata,
    addedBy: string | undefined,
    target: string,
    ctx?: SetupContext,
  ): OutboundMessage {
    const s = this.#suggest(meta);
    const token = issueCardToken(this.#o.db, {
      purpose: "setup",
      refId: chatId,
      chatId: target,
      choices: ["allow_oncall", "allow_team", "ignore", "leave", "userlevel_on", "userlevel_off"],
      ttlMs: SETUP_TOKEN_TTL_MS,
      now: this.#now(),
    });
    const warning = this.#outsideWarning(meta);
    return {
      form: "setup",
      group: meta,
      ...(addedBy ? { addedBy } : {}),
      ...(ctx?.why ? { why: ctx.why } : {}),
      ...(ctx?.mentionedBy ? { mentionedBy: ctx.mentionedBy } : {}),
      ...(ctx?.mentionedByName ? { mentionedByName: ctx.mentionedByName } : {}),
      suggestedKind: s.kind,
      ...(s.why ? { suggestedWhy: s.why } : {}),
      ...(warning ? { warning } : {}),
      token,
      buttons: this.#setupButtons(s.kind, meta.outsideMembers, false, chatId),
    };
  }

  async #sendSetupCard(
    chatId: string,
    meta: GroupMetadata,
    addedBy: string | undefined,
    ctx?: SetupContext,
  ): Promise<void> {
    const at = this.#now();
    revokeTokensOf(this.#o.db, "setup", chatId, at);
    if (!meta.addedByName && addedBy) {
      const n = await this.#personName(addedBy, chatId);
      if (n) meta = { ...meta, addedByName: n };
    }
    let resolvedCtx = ctx;
    if (ctx?.mentionedBy && !ctx.mentionedByName) {
      const n = await this.#personName(ctx.mentionedBy, chatId);
      if (n) resolvedCtx = { ...ctx, mentionedByName: n };
    }
    let built: OutboundMessage | undefined;
    const r = await this.#o.owner.sendCard((target) => {
      built = this.#setupMessage(chatId, meta, addedBy, target, resolvedCtx);
      return built;
    });
    if (!r.ok || !built || !("token" in built)) {
      this.#log(`setup card for ${chatId} not sent: ${r.ok ? "no card" : r.reason}`);
      return;
    }
    bindCardToken(this.#o.db, built.token, r.sent.messageId);
    this.#answered(r);
    this.#o.audit.write({
      actor: "fushid",
      kind: "group.setup",
      decision: "card",
      refs: { chatId, messageId: r.sent.messageId },
      at,
    });
  }

  async #discoverGroups(): Promise<void> {
    const adapter = this.#o.adapter();
    if (!adapter?.listGroups) return;
    let listed: Awaited<ReturnType<NonNullable<ChatAdapter["listGroups"]>>>;
    try {
      listed = await adapter.listGroups();
    } catch (err) {
      this.#log(`group list failed: ${(err as Error).message.slice(0, 200)}`);
      return;
    }
    const acl = this.#o.acl();
    const at = this.#now();
    const fresh: string[] = [];
    const ready: SetupItem[] = [];
    const pending = new Set(this.#added.map((i) => i.event.chatId));
    for (const g of listed) {
      if (pending.has(g.chatId) || getGroup(this.#o.db, g.chatId)) continue;
      const allowed = acl.chats.some((c) => c.id === g.chatId);
      upsertGroup(this.#o.db, {
        chatId: g.chatId,
        status: allowed ? "allowed" : "undecided",
        name: g.name,
        at,
      });
      if (!allowed) fresh.push(g.chatId);
    }
    for (const chatId of fresh.slice(0, FIRST_SETUP_GROUPS)) {
      try {
        const meta = await adapter.groupMetadata(chatId, acl.owner.tenantId);
        upsertGroup(this.#o.db, {
          chatId,
          status: "undecided",
          name: meta.name,
          outsideMembers: meta.outsideMembers,
          at,
        });
        ready.push({ chatId, meta });
      } catch (err) {
        this.#log(`setup card for ${chatId}: ${(err as Error).message.slice(0, 200)}`);
      }
    }
    await this.#sendSetups(ready);
    if (fresh.length > FIRST_SETUP_GROUPS)
      await this.#say(
        `… and ${fresh.length - FIRST_SETUP_GROUPS} more groups FUSHI is in wait for a decision: \`/fushi groups\`.`,
      );
  }

  /** Every group: the ACL's, the registry's (undecided, ignored) and the adapter's listing; numbered. */
  async #groupEntries(): Promise<Array<{ chatId: string; line: string }>> {
    const acl = this.#o.acl();
    const at = this.#now();
    const adapter = this.#o.adapter();
    if (adapter?.listGroups) {
      try {
        const listed = await adapter.listGroups();
        const ids = new Set(listed.map((g) => g.chatId));
        for (const g of listed) {
          const row = getGroup(this.#o.db, g.chatId);
          if (!row || row.status === "left")
            upsertGroup(this.#o.db, {
              chatId: g.chatId,
              status: acl.chats.some((c) => c.id === g.chatId) ? "allowed" : "undecided",
              name: g.name,
              at,
              reset: row?.status === "left",
            });
          else if (g.name)
            upsertGroup(this.#o.db, { chatId: g.chatId, status: row.status, name: g.name, at });
        }
        for (const row of listGroupRows(this.#o.db))
          if (!ids.has(row.chatId) && row.status !== "left" && !acl.chats.some((c) => c.id === row.chatId))
            setGroupStatus(this.#o.db, row.chatId, "left", "fushid", at);
      } catch (err) {
        this.#log(`group list failed: ${(err as Error).message.slice(0, 200)}`);
      }
    }
    const rows = new Map(listGroupRows(this.#o.db).map((r) => [r.chatId, r]));
    const out: Array<{ chatId: string; line: string }> = [];
    let n = 0;
    for (const c of acl.chats) {
      n++;
      const row = rows.get(c.id);
      const who =
        c.mode === "post_only"
          ? ""
          : c.answer === "everyone"
            ? " · everyone"
            : ` · ${plural(c.answer.length, "person", "people")}`;
      const warn =
        row && row.outsideMembers > 0 ? ` · ⚠ ${row.outsideMembers} from outside your organisation` : "";
      out.push({
        chatId: c.id,
        line: `${n}. ${await this.#place(c.id)} · ${c.kind} · ${c.mode}${who}${warn}`,
      });
    }
    for (const row of rows.values()) {
      if (acl.chats.some((c) => c.id === row.chatId) || row.status === "left" || row.status === "allowed")
        continue;
      n++;
      const warn = row.outsideMembers > 0 ? ` · ⚠ ${row.outsideMembers} from outside your organisation` : "";
      if (row.status === "undecided") {
        const by = row.addedBy ? `, added by ${(await this.#personName(row.addedBy)) ?? "someone"}` : "";
        out.push({
          chatId: row.chatId,
          line: `${n}. ${await this.#place(row.chatId)} · undecided since ${mmdd(new Date(row.addedAt))}${by}${warn}`,
        });
      } else
        out.push({ chatId: row.chatId, line: `${n}. ${await this.#place(row.chatId)} · ignored${warn}` });
    }
    saveCommandList(
      this.#o.db,
      "groups",
      out.map((x) => x.chatId),
      at,
    );
    return out;
  }

  async #groups(c: Ctx): Promise<Done> {
    const { args } = c.p;
    if (args.length > 1) return this.#usage("groups");
    if (args.length === 0) {
      const list = await this.#groupEntries();
      if (list.length === 0) {
        await this.#say("FUSHI isn't in any group yet. Add it to one: its setup card comes here.");
        return { outcome: "done", refs: { count: 0 } };
      }
      await this.#say(
        [...list.map((x) => x.line), "`/fushi groups <n>` sends a group's card again."].join("\n"),
      );
      return { outcome: "done", refs: { count: list.length } };
    }
    const chatId = await this.#chatArg(args[0] ?? "");
    if (!chatId) return { outcome: "refused", refs: { reason: "chat" } };
    const adapter = this.#o.adapter();
    if (!adapter) {
      await this.#say("The chat platform isn't connected: try again once it is.");
      return { outcome: "refused", refs: { chatId, reason: "adapter" } };
    }
    let meta: GroupMetadata;
    try {
      meta = await adapter.groupMetadata(chatId, this.#o.acl().owner.tenantId);
    } catch (err) {
      await this.#say(`Couldn't read that group's details: ${(err as Error).message.slice(0, 200)}`);
      return { outcome: "refused", refs: { chatId, reason: "metadata" } };
    }
    const row = getGroup(this.#o.db, chatId);
    await this.#sendSetupCard(chatId, meta, row?.addedBy);
    return { outcome: "done", refs: { chatId } };
  }

  /** `<chat>`: a number from the last `/fushi groups`, its internal ID, or a unique part of its name. */
  async #chatArg(arg: string): Promise<string | undefined> {
    const want = arg.trim();
    if (/^\d+$/.test(want)) {
      const list = commandList(this.#o.db, "groups");
      const id = list[Number(want) - 1];
      if (!id) {
        await this.#say(
          list.length === 0
            ? `There's no group ${want}: send \`/fushi groups\` for the numbered list.`
            : `There's no group ${want}: the last list is 1–${list.length}.`,
        );
        return undefined;
      }
      return id;
    }
    const acl = this.#o.acl();
    const known = new Map<string, string>();
    for (const r of listGroupRows(this.#o.db)) if (r.status !== "left") known.set(r.chatId, r.name);
    for (const ch of acl.chats) if (!known.has(ch.id)) known.set(ch.id, this.#names.get(ch.id) ?? "");
    if (known.has(want)) return want;
    const key = want.toLowerCase();
    const hits = [...known].filter(([, name]) => name !== "" && name.toLowerCase().includes(key));
    if (hits.length === 1) return (hits[0] as [string, string])[0];
    if (hits.length === 0) {
      await this.#say(`No group "${want.slice(0, 80)}": \`/fushi groups\` lists them.`);
      return undefined;
    }
    await this.#say(
      `${hits.length} groups match "${want.slice(0, 80)}": ${hits.map(([, n]) => `"${n}"`).join(", ")}. Use the number from \`/fushi groups\`.`,
    );
    return undefined;
  }

  /** One ACL change, audited (`acl.changed`), or the refusal told to the owner. */
  async #aclWrite(
    change: AclChange,
    via: "command" | "setup_card" | "auto_allow",
    actor: string,
    reason?: string,
  ): Promise<{ ok: true; changed: boolean; before?: AclChat; after?: AclChat } | { ok: false }> {
    const key = "chatId" in change ? { chatId: change.chatId } : { botId: change.botId };
    try {
      const r = writeAcl(this.#o.aclFile, change, this.#o.adapters);
      const pick = (a: Acl | undefined) =>
        "chatId" in change
          ? a?.chats.find((x) => x.id === change.chatId)
          : a?.alertSources.find((x) => x.id === change.botId);
      if (r.changed)
        this.#o.audit.write({
          actor,
          kind: "acl.changed",
          decision: "changed",
          ...(reason === undefined ? {} : { reason }),
          refs: { ...key, op: change.op, before: pick(r.before) ?? null, after: pick(r.after) ?? null, via },
        });
      if (r.changed) this.#o.aclChanged?.();
      const before = "chatId" in change ? r.before?.chats.find((x) => x.id === change.chatId) : undefined;
      const after = "chatId" in change ? r.after.chats.find((x) => x.id === change.chatId) : undefined;
      return { ok: true, changed: r.changed, ...(before ? { before } : {}), ...(after ? { after } : {}) };
    } catch (err) {
      const reason = (err as Error).message.slice(0, 300);
      this.#o.audit.write({
        actor,
        kind: "acl.changed",
        decision: "refused",
        reason,
        refs: { ...key, op: change.op, via },
      });
      await this.#say(`Not changed: ${reason}. The last good ACL stays in force.`);
      return { ok: false };
    }
  }

  async #kind(c: Ctx): Promise<Done> {
    const [chat, kind, ...extra] = c.p.args;
    if (!chat || (kind !== "team" && kind !== "oncall") || extra.length > 0) return this.#usage("kind");
    const chatId = await this.#chatArg(chat);
    if (!chatId) return { outcome: "refused", refs: { reason: "chat" } };
    const r = await this.#aclWrite({ op: "kind", chatId, kind }, "command", c.event.senderId);
    if (!r.ok) return { outcome: "refused", refs: { chatId } };
    const place = await this.#place(chatId);
    if (!r.changed) {
      await this.#say(`${place} is ${kind} already.`);
      return { outcome: "noop", refs: { chatId } };
    }
    await this.#say(
      `${place}: kind ${kind} (was ${r.before?.kind}). Its default dial is ${kind === "oncall" ? "serious" : "light"} now.`,
    );
    return { outcome: "done", refs: { chatId, kind } };
  }

  async #mode(c: Ctx): Promise<Done> {
    const [chat, mode, ...extra] = c.p.args;
    if (!chat || (mode !== "mention" && mode !== "active" && mode !== "post_only") || extra.length > 0)
      return this.#usage("mode");
    const chatId = await this.#chatArg(chat);
    if (!chatId) return { outcome: "refused", refs: { reason: "chat" } };
    const r = await this.#aclWrite({ op: "mode", chatId, mode }, "command", c.event.senderId);
    if (!r.ok) return { outcome: "refused", refs: { chatId } };
    const place = await this.#place(chatId);
    if (!r.changed) {
      await this.#say(`${place} is ${mode} already.`);
      return { outcome: "noop", refs: { chatId } };
    }
    const was = r.before?.mode;
    const n = commandList(this.#o.db, "groups").indexOf(chatId) + 1;
    const ref = n > 0 ? String(n) : `"${(this.#names.get(chatId) ?? chatId).replace(/"/g, "")}"`;
    const text =
      mode === "post_only"
        ? `${place}: post_only (was ${was}). Only you are heard there: \`/fushi stop\`, or an @mention to summon FUSHI. FUSHI posts there only when you tell it to.`
        : `${place}: ${mode} (was ${was})${was === "post_only" ? `, answering everyone. \`/fushi allow ${ref} <people>\` narrows it.` : mode === "active" ? ": FUSHI reads every message there; alerts start triage." : ": FUSHI answers @mentions there."}`;
    await this.#say(text);
    return { outcome: "done", refs: { chatId, mode } };
  }

  async #ignore(c: Ctx): Promise<Done> {
    const [chat, ...extra] = c.p.args;
    if (!chat || extra.length > 0) return this.#usage("ignore");
    const chatId = await this.#chatArg(chat);
    if (!chatId) return { outcome: "refused", refs: { reason: "chat" } };
    const r = await this.#aclWrite({ op: "remove", chatId }, "command", c.event.senderId);
    if (!r.ok) return { outcome: "refused", refs: { chatId } };
    upsertGroup(this.#o.db, { chatId, status: "ignored", at: this.#now() });
    setGroupStatus(this.#o.db, chatId, "ignored", c.event.senderId, this.#now());
    this.#o.groupChanged?.(chatId, "ignored");
    const place = await this.#place(chatId);
    const n = commandList(this.#o.db, "groups").indexOf(chatId) + 1;
    await this.#say(
      `${place}: no longer served; everything there is dropped. \`/fushi groups${n > 0 ? ` ${n}` : ""}\` to allow it again.`,
    );
    return { outcome: r.changed ? "done" : "noop", refs: { chatId } };
  }

  /** Allows a group as `kind` (mention, everyone) unless it is already; the outside warning when it applies. */
  async #allowGroup(
    chatId: string,
    kind: "team" | "oncall",
    via: "command" | "setup_card" | "auto_allow",
    actor: string,
    name?: string,
    reason?: string,
  ): Promise<{ ok: boolean; outside: number; handle?: string }> {
    const groupName = name ?? getGroup(this.#o.db, chatId)?.name ?? "";
    const r = await this.#aclWrite(
      { op: "allow", chatId, kind, ...(groupName ? { name: groupName } : {}) },
      via,
      actor,
      reason,
    );
    if (!r.ok) return { ok: false, outside: 0 };
    const handle = r.after?.handle;
    const at = this.#now();
    upsertGroup(this.#o.db, { chatId, status: "allowed", at });
    setGroupStatus(this.#o.db, chatId, "allowed", actor, at);
    this.#o.topics?.groupAllowed(chatId);
    let outside = getGroup(this.#o.db, chatId)?.outsideMembers ?? 0;
    const adapter = this.#o.adapter();
    if (adapter) {
      try {
        const m = await adapter.membership(chatId, { maxAgeMs: 0 });
        if (m.kind === "group") outside = outsideMembers(m, this.#o.acl().owner.tenantId);
        upsertGroup(this.#o.db, { chatId, status: "allowed", outsideMembers: outside, at });
      } catch {}
    }
    this.#o.groupChanged?.(chatId, "allowed");
    return { ok: true, outside, ...(handle ? { handle } : {}) };
  }

  /** The line about a group's short name after Allow (T14, Q5): its handle, or the ask for one. */
  #handleLine(ref: string, handle: string | undefined): string {
    return handle
      ? `short name \`${handle}\` (\`/fushi name ${ref} <name>\` changes it)`
      : `This group needs a short name for restricted docs: \`/fushi name ${ref} <short-name>\` (lowercase letters, digits, hyphens).`;
  }

  async #name(c: Ctx): Promise<Done> {
    const [chat, handle, ...extra] = c.p.args;
    if (!chat || !handle || extra.length > 0) return this.#usage("name");
    const chatId = await this.#chatArg(chat);
    if (!chatId) return { outcome: "refused", refs: { reason: "chat" } };
    const r = await this.#aclWrite({ op: "name", chatId, handle }, "command", c.event.senderId);
    if (!r.ok) return { outcome: "refused", refs: { chatId } };
    const place = await this.#place(chatId);
    if (!r.changed) {
      await this.#say(`${place}'s short name is ${handle} already.`);
      return { outcome: "noop", refs: { chatId } };
    }
    await this.#say(
      `${place}: short name ${handle}${r.before?.handle ? ` (was ${r.before.handle})` : ""}. Restricted docs name their audience by it.`,
    );
    return { outcome: "done", refs: { chatId, handle } };
  }

  async #allow(c: Ctx): Promise<Done> {
    const by = c.event.senderId;
    let chatId: string;
    /** How the owner named the chat, for the short-name line (T14); the ID when it was this group. */
    let ref: string | undefined;
    let rest: string[];
    let restText: string;
    const first = c.p.args[0];
    const afterFirst = () => c.p.rest.slice(c.p.rest.indexOf(first ?? "") + (first ?? "").length).trim();
    if (c.inGroup) {
      // In a group: that group only, `<chat>` omitted (or naming that group itself).
      const here = c.event.chatId;
      const named = first !== undefined ? await this.#namesChat(first) : undefined;
      if (named !== undefined && named !== here) {
        await this.#say(
          `In a group, \`/fushi allow\` changes only that group (${await this.#place(here)}): send it here for another.`,
        );
        return { outcome: "refused", refs: { chatId: here, reason: "other-chat" } };
      }
      chatId = here;
      rest = named === undefined ? c.p.args : c.p.args.slice(1);
      restText = named === undefined ? c.p.rest : afterFirst();
    } else {
      if (!first) return this.#usage("allow");
      const id = await this.#chatArg(first);
      if (!id) return { outcome: "refused", refs: { reason: "chat" } };
      chatId = id;
      ref = first;
      rest = c.p.args.slice(1);
      restText = afterFirst();
    }
    const acl = this.#o.acl();
    const listed = acl.chats.find((x) => x.id === chatId);
    const place = await this.#place(chatId);
    if (!listed) {
      const r = await this.#allowGroup(chatId, "team", "command", by);
      if (!r.ok) return { outcome: "refused", refs: { chatId } };
      if (rest.length === 0) {
        await this.#say(
          `${place}: allowed as team, answering everyone who @mentions FUSHI.${r.outside > 0 ? ` But not served while ${plural(r.outside, "member is", "members are")} from outside your organisation.` : ""} \`/fushi allow\` it again to pick whom it answers. ${this.#handleLine(ref ?? chatId, r.handle)}`,
        );
        return { outcome: "done", refs: { chatId, kind: "team" } };
      }
    }
    if (rest.length === 0) return this.#answerCard(chatId);
    if (rest.length === 1 && rest[0]?.toLowerCase() === "everyone")
      return this.#setAnswer(chatId, "everyone", by);
    // @mentions (each one person, by its ID from the message), names (comma-separated) or internal IDs.
    const ids: string[] = [];
    const queue: Array<{ name: string; matches: PersonMatch[] }> = [];
    const adapter = this.#o.adapter();
    let mentioned = 0;
    for (const piece of splitMentions(restText)) {
      if ("mention" in piece) {
        const m = c.mentions[piece.mention];
        if (!m?.id) {
          await this.#say(this.#noMentionId(m?.name));
          return { outcome: "refused", refs: { chatId, reason: "mention-without-id" } };
        }
        mentioned++;
        if (!ids.includes(m.id)) ids.push(m.id);
        continue;
      }
      for (const part of splitPeople(piece.text)) {
        if (/^[a-z]+:\S+$/.test(part)) {
          if (!ids.includes(part)) ids.push(part);
          continue;
        }
        const matches = (await adapter?.findPeople?.(part, [chatId])) ?? [];
        if (matches.length === 0) {
          await this.#say(
            `No one named "${part.slice(0, 80)}" in ${place}: nothing changed. Use their ID, @mention them in that group, or check the spelling.`,
          );
          return { outcome: "refused", refs: { chatId, reason: "unknown-person" } };
        }
        if (matches.length === 1) {
          const id = (matches[0] as PersonMatch).id;
          if (!ids.includes(id)) ids.push(id);
        } else queue.push({ name: part, matches });
      }
    }
    if (ids.length === 0 && queue.length === 0) return this.#usage("allow");
    if (queue.length > 0) {
      await this.#ask({ kind: "allow", chatId, resolved: ids, queue, at: Date.now() });
      return { outcome: "done", refs: { chatId, pending: queue.length, mentioned } };
    }
    const r = await this.#setAnswer(chatId, ids, by);
    return mentioned > 0 ? { ...r, refs: { ...(r.refs ?? {}), mentioned } } : r;
  }

  /** Whether `arg` names a chat FUSHI knows (a `/fushi groups` number, its ID, or its whole name), silently. */
  async #namesChat(arg: string): Promise<string | undefined> {
    if (mentionIndex(arg) !== undefined || arg.toLowerCase() === "everyone") return undefined;
    if (/^\d+$/.test(arg)) return commandList(this.#o.db, "groups")[Number(arg) - 1] ?? arg;
    const known = new Map<string, string>();
    for (const r of listGroupRows(this.#o.db)) if (r.status !== "left") known.set(r.chatId, r.name);
    for (const ch of this.#o.acl().chats)
      if (!known.has(ch.id)) known.set(ch.id, this.#names.get(ch.id) ?? "");
    if (known.has(arg)) return arg;
    const key = arg.trim().toLowerCase();
    const hit = [...known].find(([, name]) => name !== "" && name.trim().toLowerCase() === key);
    return hit?.[0];
  }

  #noMentionId(name: string | undefined): string {
    return `The chat platform gave no ID for ${name ? `@${name}` : "that mention"}: nothing changed. Use their name or ID instead.`;
  }

  async #setAnswer(
    chatId: string,
    answer: "everyone" | string[],
    by: string,
    via: "command" | "setup_card" = "command",
  ): Promise<Done> {
    const r = await this.#aclWrite({ op: "answer", chatId, answer }, via, by);
    if (!r.ok) return { outcome: "refused", refs: { chatId } };
    const place = await this.#place(chatId);
    await this.#say(`${place}: ${await this.#answerLine(answer)}${r.changed ? "" : " (unchanged)"}.`);
    return {
      outcome: r.changed ? "done" : "noop",
      refs: { chatId, answer: answer === "everyone" ? "everyone" : answer.length },
    };
  }

  async #answerLine(answer: "everyone" | readonly string[]): Promise<string> {
    if (answer === "everyone") return "answers everyone who @mentions FUSHI";
    const names = await Promise.all(answer.map(async (id) => (await this.#personName(id)) ?? id));
    return `answers ${joinNames(names)} only`;
  }

  /** Q2: `/fushi allow <chat>` alone: a card picking from the group's members, Save / Everyone / Cancel. */
  async #answerCard(chatId: string): Promise<Done> {
    const adapter = this.#o.adapter();
    if (!adapter) {
      await this.#say("The chat platform isn't connected: try again once it is.");
      return { outcome: "refused", refs: { chatId, reason: "adapter" } };
    }
    let meta: GroupMetadata;
    let candidates: string[] = [];
    try {
      meta = await adapter.groupMetadata(chatId, this.#o.acl().owner.tenantId);
      const m = await adapter.membership(chatId, { maxAgeMs: 0 });
      if (m.kind === "group") candidates = m.memberIds ?? [];
    } catch (err) {
      await this.#say(`Couldn't read that group's members: ${(err as Error).message.slice(0, 200)}`);
      return { outcome: "refused", refs: { chatId, reason: "members" } };
    }
    const chat = this.#o.acl().chats.find((x) => x.id === chatId);
    const selected = chat && chat.mode !== "post_only" && chat.answer !== "everyone" ? [...chat.answer] : [];
    const refId = `answer:${chatId}`;
    revokeTokensOf(this.#o.db, "setup", refId, this.#now());
    let built: Extract<OutboundMessage, { form: "setup" }> | undefined;
    const r = await this.#o.owner.sendCard((target) => {
      built = {
        form: "setup",
        group: meta,
        suggestedKind: chat?.kind ?? "team",
        answer: { candidates, selected },
        token: issueCardToken(this.#o.db, {
          purpose: "setup",
          refId,
          chatId: target,
          choices: ["save", "everyone", "cancel"],
          now: this.#now(),
        }),
        buttons: [
          { label: "Save", choice: "save", style: "primary" },
          { label: "Everyone in the group", choice: "everyone" },
          { label: "Cancel", choice: "cancel" },
        ],
      };
      return built;
    });
    if (!r.ok || !built) {
      await this.#say(
        `Couldn't send the card: ${r.ok ? "no card" : r.reason}. \`/fushi allow <chat> everyone\` or names work too.`,
      );
      return { outcome: "refused", refs: { chatId, reason: "card" } };
    }
    bindCardToken(this.#o.db, built.token, r.sent.messageId);
    this.#answered(r);
    return { outcome: "done", refs: { chatId, card: true } };
  }

  /** A disambiguation card: the people a name matched, one button each, and Cancel. */
  async #ask(p: Pending): Promise<void> {
    // Unique across restarts: an old card's token must never name a new pending choice.
    const k = `pick:${randomBytes(6).toString("hex")}`;
    this.#pending.set(k, p);
    for (const [key, v] of this.#pending) if (Date.now() - v.at > PICK_TTL_MS) this.#pending.delete(key);
    const matches = p.kind === "allow" ? (p.queue[0] as { matches: PersonMatch[] }).matches : p.matches;
    const name = p.kind === "allow" ? (p.queue[0] as { name: string }).name : (matches[0]?.name ?? "");
    const shown = matches.slice(0, 8);
    const where = async (m: PersonMatch) =>
      m.chatIds.length > 0
        ? ` (${(await Promise.all(m.chatIds.slice(0, 2).map((id) => this.#place(id)))).join(", ")})`
        : "";
    const labels = await Promise.all(shown.map(async (m) => `${m.name}${await where(m)}`));
    let built: Extract<OutboundMessage, { form: "approval" }> | undefined;
    const choices = [...shown.map((_, i) => pickChoice(i)), "cancel"];
    const r = await this.#o.owner.sendCard((target) => {
      built = {
        form: "approval",
        title: `Which "${name}"?`,
        summary: `${shown.length} people are named "${name}". Pick one; nothing changes until you do.`,
        action: labels.map((l, i) => `${i + 1}. ${l}`).join("\n"),
        reasons: [],
        token: issueCardToken(this.#o.db, {
          purpose: "setup",
          refId: k,
          chatId: target,
          choices,
          now: this.#now(),
        }),
        buttons: [
          ...labels.map((l, i) => ({ label: l.slice(0, 40), choice: pickChoice(i) })),
          { label: "Cancel", choice: "cancel" },
        ],
      };
      return built;
    });
    if (!r.ok || !built) {
      this.#pending.delete(k);
      await this.#say(`${shown.length} people are named "${name}": use their ID instead.`);
      return;
    }
    bindCardToken(this.#o.db, built.token, r.sent.messageId);
    this.#answered(r);
  }

  async #alertSource(c: Ctx): Promise<Done> {
    const [op, which, where, ...extra] = c.p.args;
    const acl = this.#o.acl();
    const by = c.event.senderId;
    if (op === undefined) {
      const served = acl.chats.filter((x) => x.mode !== "post_only").map((x) => x.id);
      const since = new Date(this.#now().getTime() - BOTS_SEEN_MS);
      const inHistory = await this.#botsInHistory(served, since);
      const key = (b: { botId: string; chatId: string }) => `${b.botId}|${b.chatId}`;
      const audited = botsSeen(this.#o.db, served, since);
      const named = new Map(inHistory.map((b) => [key(b), b]));
      const seen = [
        ...audited.map((b) => ({ ...b, name: named.get(key(b))?.name })),
        ...inHistory.filter((b) => !audited.some((a) => key(a) === key(b))),
      ].filter(
        (b) =>
          !acl.alertSources.some(
            (s) => s.id === b.botId && (s.chats === "all" || s.chats.includes(b.chatId)),
          ),
      );
      const items: string[] = [];
      const lines: string[] = [];
      for (const s of acl.alertSources) {
        items.push(`${s.id}|${s.chats === "all" ? "all" : (s.chats[0] ?? "")}`);
        const chats =
          s.chats === "all"
            ? "every allowlisted group"
            : (await Promise.all(s.chats.map((x) => this.#place(x)))).join(", ");
        lines.push(`${items.length}. ${s.id} · read as data in ${chats}`);
      }
      for (const b of seen) {
        items.push(`${b.botId}|${b.chatId}`);
        const who = b.name ? `${b.name} (${b.botId})` : b.botId;
        const count =
          "firstAt" in b
            ? `${plural(b.count, "message")} since ${mmdd(new Date(b.firstAt))}`
            : `${b.count} of the last ${b.read} messages`;
        lines.push(`${items.length}. ${who} in ${await this.#place(b.chatId)} (${count})`);
      }
      saveCommandList(this.#o.db, "alert_sources", items, this.#now());
      if (lines.length === 0) {
        await this.#say("No bots seen posting in served groups in the last 7 days, and no alert sources.");
        return { outcome: "done", refs: { count: 0 } };
      }
      await this.#say(
        [
          `Alert sources and bots seen in served groups (last 7 days):`,
          ...lines,
          "`/fushi alert-source add <n>` reads one there as data (`add <n> all`: every group); `remove <n>` stops.",
        ].join("\n"),
      );
      return { outcome: "done", refs: { count: lines.length } };
    }
    const verb = op.toLowerCase();
    if (
      (verb !== "add" && verb !== "remove") ||
      !which ||
      extra.length > 0 ||
      (verb === "remove" && where !== undefined)
    )
      return this.#usage("alert-source");
    let botId = which;
    let chatOf: string | undefined;
    if (/^\d+$/.test(which)) {
      const item = commandList(this.#o.db, "alert_sources")[Number(which) - 1];
      if (!item) {
        await this.#say(`There's no ${which}: send \`/fushi alert-source\` for the numbered list.`);
        return { outcome: "refused", refs: { reason: "number" } };
      }
      [botId, chatOf] = item.split("|") as [string, string];
    }
    if (verb === "remove") {
      const r = await this.#aclWrite({ op: "alert_remove", botId }, "command", by);
      if (!r.ok) return { outcome: "refused", refs: { botId } };
      await this.#say(r.changed ? `Not reading ${botId} anywhere now.` : `${botId} isn't an alert source.`);
      return { outcome: r.changed ? "done" : "noop", refs: { botId } };
    }
    let chats: string[] | "all";
    if (where?.toLowerCase() === "all") chats = "all";
    else if (where !== undefined) {
      const id = await this.#chatArg(where);
      if (!id) return { outcome: "refused", refs: { reason: "chat" } };
      chats = [id];
    } else if (chatOf && chatOf !== "all") chats = [chatOf];
    else {
      await this.#say("Which group? `/fushi alert-source add <n|bot> <chat>` or `… all`.");
      return { outcome: "refused", refs: { reason: "chat" } };
    }
    const r = await this.#aclWrite({ op: "alert_add", botId, chats }, "command", by);
    if (!r.ok) return { outcome: "refused", refs: { botId } };
    const after = this.#o.acl();
    const groups = chats === "all" ? after.chats : after.chats.filter((x) => chats.includes(x.id));
    const where2 =
      chats === "all"
        ? "every allowlisted group"
        : (await Promise.all(groups.map((g) => this.#place(g.id)))).join(", ");
    const active = groups.filter((g) => g.mode === "active").length;
    const note =
      chats !== "all" && groups.length === 1
        ? groups[0]?.mode === "active"
          ? "this one is active"
          : `this one is ${groups[0]?.mode}: \`/fushi mode <chat> active\` to start triage there`
        : `${active} of them active`;
    await this.#say(
      `Reading ${botId} in ${where2} as data. Its alerts start triage only in active groups; ${note}.`,
    );
    return { outcome: r.changed ? "done" : "noop", refs: { botId, chats: chats === "all" ? "all" : chats } };
  }

  /**
   * The bots posting in these groups, from each one's last BOTS_HISTORY_MESSAGES messages since `since`
   * (capability `historyRead`; a group that can't be read is left out): per bot and group, how many of the
   * messages read are its, and its name where the history gives one. The most messages first.
   */
  async #botsInHistory(
    chatIds: readonly string[],
    since: Date,
  ): Promise<Array<{ botId: string; chatId: string; count: number; read: number; name?: string }>> {
    const adapter = this.#o.adapter();
    if (!adapter?.capabilities.historyRead) return [];
    const until = this.#now();
    const per = await Promise.all(
      chatIds.map(async (chatId) => {
        try {
          const r = await adapter.readHistory(chatId, {
            chatKind: "group",
            since,
            until,
            limit: BOTS_HISTORY_MESSAGES,
          });
          const bots = new Map<
            string,
            { botId: string; chatId: string; count: number; read: number; name?: string }
          >();
          for (const m of r.messages) {
            if (m.senderKind !== "bot") continue;
            const b = bots.get(m.senderId) ?? {
              botId: m.senderId,
              chatId,
              count: 0,
              read: r.messages.length,
            };
            b.count++;
            if (m.senderName) b.name = m.senderName;
            bots.set(m.senderId, b);
          }
          return [...bots.values()];
        } catch (err) {
          this.#log(`alert-source: history of ${chatId} not read: ${(err as Error).message}`);
          return [];
        }
      }),
    );
    return per.flat().sort((a, b) => b.count - a.count);
  }

  // ─── card clicks ───────────────────────────────────────────────────────────

  async #cardClick(i: Parameters<OwnerCommands["cardClick"]>[0]): Promise<void> {
    if (i.purpose === "stop") {
      // A progress card's Stop: the per-session stop, and the DM line naming it.
      await this.#stopSessions([i.refId], i.by, undefined);
      return;
    }
    if (i.purpose === "check") {
      this.#log("adapter check card click (nothing to do)");
      return;
    }
    if (i.refId.startsWith("pick:")) return this.#pickClick(i);
    if (i.refId.startsWith("fix:")) return this.#fixClick(i);
    if (i.refId.startsWith("answer:")) return this.#answerClick(i);
    return this.#setupClick(i);
  }

  /** Edits a card to its outcome line (no buttons). */
  async #resolve(i: { chatId: string; messageId: string }, message: OutboundMessage): Promise<void> {
    const r = await this.#o.out.edit(i.chatId, i.messageId, message, { dmWith: this.#o.acl().owner.id });
    if (!r.ok) this.#log(`card ${i.messageId} not resolved: ${r.reason}`);
  }

  #deadToken(refId: string, chatId: string) {
    return issueCardToken(this.#o.db, {
      purpose: "setup",
      refId,
      chatId,
      choices: [],
      ttlMs: 0,
      now: this.#now(),
    });
  }

  /** Bot still a member? `left` (and the card says so), `unknown` (the lookup failed), `member`. */
  async #stillIn(chatId: string): Promise<"member" | "left" | "unknown"> {
    const adapter = this.#o.adapter();
    if (!adapter) return "unknown";
    try {
      const m = await adapter.membership(chatId, { maxAgeMs: 0 });
      return m.kind === "group" && m.botIsMember ? "member" : "left";
    } catch {
      return "unknown";
    }
  }

  async #setupClick(i: Parameters<OwnerCommands["cardClick"]>[0]): Promise<void> {
    const chatId = i.refId;
    const at = this.#now();
    const adapter = this.#o.adapter();
    const meta: GroupMetadata = {
      chatId,
      name: getGroup(this.#o.db, chatId)?.name ?? "",
      memberCount: 0,
      outsideMembers: getGroup(this.#o.db, chatId)?.outsideMembers ?? 0,
      otherBotCount: 0,
      botMembers: [],
    };
    // The clicked card shows the outcome: the whole setup card, or this group's row on a summary card.
    const settle = (text: string) => this.#settle(i, chatId, meta, text);
    const membership = await this.#stillIn(chatId);
    if (membership === "left") {
      upsertGroup(this.#o.db, { chatId, status: "left", at });
      setGroupStatus(this.#o.db, chatId, "left", "fushid", at);
      this.#o.groupChanged?.(chatId, "left");
      this.#o.audit.write({
        actor: i.by,
        kind: "group.setup",
        decision: "rejected",
        reason: "left",
        refs: { chatId, choice: i.choice },
        at,
      });
      await settle("FUSHI is no longer in this group: nothing changed.");
      return;
    }
    if (membership === "unknown" && i.choice !== "ignore") {
      this.#o.audit.write({
        actor: i.by,
        kind: "group.setup",
        decision: "rejected",
        reason: "lookup-failed",
        refs: { chatId, choice: i.choice },
        at,
      });
      await this.#say(
        "Couldn't check that FUSHI is still in that group: nothing changed. `/fushi groups` sends the card again.",
      );
      await settle("Not decided: the membership check failed. `/fushi groups` sends this card again.");
      return;
    }
    if (adapter) {
      try {
        const m = await adapter.groupMetadata(chatId, this.#o.acl().owner.tenantId);
        Object.assign(meta, m);
      } catch {}
    }
    const n = commandList(this.#o.db, "groups").indexOf(chatId) + 1;
    const ref = n > 0 ? String(n) : `"${meta.name.replace(/"/g, "")}"`;
    if (i.choice === "allow_oncall" || i.choice === "allow_team") {
      const kind = i.choice === "allow_oncall" ? "oncall" : "team";
      const r = await this.#allowGroup(chatId, kind, "setup_card", i.by, meta.name);
      this.#o.audit.write({
        actor: i.by,
        kind: "group.setup",
        decision: r.ok ? "allowed" : "refused",
        refs: { chatId, choice: i.choice },
        at,
      });
      if (!r.ok) {
        // The card (or row) stays: offered again with fresh buttons (the refusal went to the DM).
        await this.#reoffer(i, chatId, meta);
        return;
      }
      await settle(
        r.outside > 0
          ? `✓ Allowed as ${kind}, but not served while ${plural(r.outside, "member is", "members are")} from outside your organisation.`
          : `✓ Allowed as ${kind} · answers everyone who @mentions FUSHI · \`/fushi mode ${ref} active\` to read every message · \`/fushi alert-source\` for its alert bots · ${this.#handleLine(ref, r.handle)}`,
      );
      return;
    }
    if (i.choice === "userlevel_on" || i.choice === "userlevel_off") {
      const on = i.choice === "userlevel_on";
      if (!this.#o.acl().chats.some((c) => c.id === chatId)) {
        await this.#say("Allow the group first (Oncall or Team); then the card's user-level button works.");
        await this.#reoffer(i, chatId, meta);
        return;
      }
      const r = await this.#setUserLevel(chatId, on, "setup_card", i.by);
      this.#o.audit.write({
        actor: i.by,
        kind: "group.setup",
        decision: r.outcome,
        refs: { chatId, choice: i.choice },
        at,
      });
      if (r.outcome === "refused") {
        await this.#reoffer(i, chatId, meta);
        return;
      }
      await settle(
        on
          ? "✓ User-level data allowed here (phone numbers, emails and secrets still blocked). `/fushi userlevel <chat> off` turns it off."
          : "✓ User-level data off here.",
      );
      return;
    }
    if (i.choice === "ignore") {
      if (this.#o.acl().chats.some((c) => c.id === chatId)) {
        const r = await this.#aclWrite({ op: "remove", chatId }, "setup_card", i.by);
        if (!r.ok) return;
      }
      upsertGroup(this.#o.db, { chatId, status: "ignored", at });
      setGroupStatus(this.#o.db, chatId, "ignored", i.by, at);
      this.#o.groupChanged?.(chatId, "ignored");
      this.#o.audit.write({
        actor: i.by,
        kind: "group.setup",
        decision: "ignored",
        refs: { chatId, choice: i.choice },
        at,
      });
      await settle("Ignored: FUSHI reads and posts nothing there. `/fushi groups` brings this card back.");
      return;
    }
    if (i.choice === "leave") {
      if (this.#o.acl().chats.some((c) => c.id === chatId)) {
        const r = await this.#aclWrite({ op: "remove", chatId }, "setup_card", i.by);
        if (!r.ok) return;
      }
      try {
        await adapter?.leaveGroup(chatId);
      } catch (err) {
        await this.#say(`Couldn't leave the group: ${(err as Error).message.slice(0, 200)}`);
        return;
      }
      upsertGroup(this.#o.db, { chatId, status: "left", at });
      setGroupStatus(this.#o.db, chatId, "left", i.by, at);
      this.#o.groupChanged?.(chatId, "left");
      this.#o.audit.write({
        actor: i.by,
        kind: "chat.bot_removed",
        decision: "left",
        refs: { chatId, via: "setup_card" },
        at,
      });
      await settle("Left the group.");
    }
  }

  /** A summary card's rows: kept since it was sent, or rebuilt from its tokens (after a restart). */
  #listOf(messageId: string): { rows: SetupListRow[]; part?: { index: number; of: number } } | undefined {
    const kept = this.#lists.get(messageId);
    if (kept) return kept;
    const tokens = setupTokensOnMessage(this.#o.db, messageId);
    const refs = [...new Set(tokens.map((t) => t.refId))];
    if (refs.length < 2) return undefined;
    const now = this.#now().getTime();
    const rows = refs.map((refId): SetupListRow => {
      const t = tokens.filter((x) => x.refId === refId).at(-1) as (typeof tokens)[number];
      const g = getGroup(this.#o.db, refId);
      const meta: GroupMetadata = {
        chatId: refId,
        name: g?.name ?? "",
        memberCount: 0,
        outsideMembers: g?.outsideMembers ?? 0,
        otherBotCount: 0,
        botMembers: [],
      };
      const s = this.#suggest(meta);
      const warning = this.#outsideWarning(meta);
      const open = !t.used && Date.parse(t.expiresAt) > now;
      return {
        group: meta,
        suggestedKind: s.kind,
        ...(s.why ? { suggestedWhy: s.why } : {}),
        ...(warning ? { warning } : {}),
        token: { purpose: "setup", refId, hash: t.hash, nonce: t.nonce },
        buttons: open ? this.#setupButtons(s.kind, meta.outsideMembers, true) : [],
        ...(open ? {} : { resolved: this.#statusLine(refId, g?.status) }),
      };
    });
    const list = { rows };
    this.#lists.set(messageId, list);
    return list;
  }

  #statusLine(chatId: string, status: GroupStatus | undefined): string {
    if (status === "allowed") {
      const kind = this.#o.acl().chats.find((c) => c.id === chatId)?.kind;
      return kind ? `✓ Allowed as ${kind}` : "✓ Allowed";
    }
    if (status === "ignored") return "Ignored: FUSHI reads and posts nothing there.";
    if (status === "left") return "Left the group.";
    return "Not decided here: `/fushi groups` sends its card again.";
  }

  async #settle(
    i: { chatId: string; messageId: string },
    chatId: string,
    meta: GroupMetadata,
    text: string,
  ): Promise<void> {
    const list = this.#listOf(i.messageId);
    if (!list) {
      await this.#resolve(i, {
        form: "setup",
        group: meta,
        suggestedKind: "team",
        token: this.#deadToken(chatId, i.chatId),
        buttons: [],
        resolved: text,
      });
      return;
    }
    const k = list.rows.findIndex((r) => r.token.refId === chatId);
    if (k >= 0) {
      const row = list.rows[k] as SetupListRow;
      list.rows[k] = {
        ...row,
        group: meta.name ? { ...row.group, ...meta } : row.group,
        buttons: [],
        resolved: text,
      };
    }
    await this.#resolve(i, {
      form: "setup_list",
      rows: list.rows,
      ...(list.part ? { part: list.part } : {}),
    });
  }

  /** A refused decision: the card, or the row, offered again with a fresh token on the same message. */
  async #reoffer(
    i: { chatId: string; messageId: string },
    chatId: string,
    meta: GroupMetadata,
  ): Promise<void> {
    const list = this.#listOf(i.messageId);
    if (!list) {
      const card = this.#setupMessage(chatId, meta, getGroup(this.#o.db, chatId)?.addedBy, i.chatId);
      await this.#resolve(i, card);
      if ("token" in card) bindCardToken(this.#o.db, card.token, i.messageId);
      return;
    }
    const k = list.rows.findIndex((r) => r.token.refId === chatId);
    const prev = k >= 0 ? list.rows[k] : undefined;
    const row = this.#setupRow(chatId, meta, i.chatId, prev ? this.#setupCtx(prev) : undefined);
    bindCardToken(this.#o.db, row.token, i.messageId);
    if (k >= 0) list.rows[k] = row;
    await this.#resolve(i, {
      form: "setup_list",
      rows: list.rows,
      ...(list.part ? { part: list.part } : {}),
    });
  }

  async #answerClick(i: Parameters<OwnerCommands["cardClick"]>[0]): Promise<void> {
    const chatId = i.refId.slice("answer:".length);
    const meta: GroupMetadata = {
      chatId,
      name: getGroup(this.#o.db, chatId)?.name ?? "",
      memberCount: 0,
      outsideMembers: 0,
      otherBotCount: 0,
      botMembers: [],
    };
    const adapter = this.#o.adapter();
    if (adapter) {
      try {
        Object.assign(meta, await adapter.groupMetadata(chatId, this.#o.acl().owner.tenantId));
      } catch {}
    }
    const resolved = (text: string): OutboundMessage => ({
      form: "setup",
      group: meta,
      suggestedKind: "team",
      answer: { candidates: [], selected: [] },
      token: this.#deadToken(i.refId, i.chatId),
      buttons: [],
      resolved: text,
    });
    if (i.choice === "cancel") {
      await this.#resolve(i, resolved("Cancelled: nothing changed."));
      return;
    }
    if ((await this.#stillIn(chatId)) === "left") {
      await this.#resolve(i, resolved("FUSHI is no longer in this group: nothing changed."));
      return;
    }
    let answer: "everyone" | string[];
    if (i.choice === "everyone") answer = "everyone";
    else {
      const picks = [...new Set(i.input?.lists?.[ANSWER_FIELD] ?? [])];
      if (picks.length === 0) {
        await this.#resolve(
          i,
          resolved("Nothing picked: nothing changed. `/fushi allow` the group again to pick people."),
        );
        return;
      }
      answer = picks;
    }
    const r = await this.#aclWrite({ op: "answer", chatId, answer }, "setup_card", i.by);
    if (!r.ok) {
      await this.#resolve(i, resolved("Not changed: see the message below."));
      return;
    }
    await this.#resolve(i, resolved(`✓ ${capital(await this.#answerLine(answer))}.`));
  }

  async #pickClick(i: Parameters<OwnerCommands["cardClick"]>[0]): Promise<void> {
    const p = this.#pending.get(i.refId);
    const done = (text: string, outcome: "approved" | "cancelled"): OutboundMessage => ({
      form: "approval",
      title: "Pick a person",
      summary: text,
      action: "",
      reasons: [],
      token: this.#deadToken(i.refId, i.chatId),
      buttons: [],
      resolved: text,
      outcome,
    });
    if (!p) {
      await this.#resolve(i, done("That choice expired: send the command again.", "cancelled"));
      return;
    }
    this.#pending.delete(i.refId);
    if (i.choice === "cancel") {
      await this.#resolve(i, done("Cancelled: nothing changed.", "cancelled"));
      return;
    }
    const idx = i.choice.startsWith("pick_") ? i.choice.charCodeAt(5) - 97 : -1;
    const matches = p.kind === "allow" ? (p.queue[0]?.matches ?? []) : p.matches;
    const m = matches[idx];
    if (!m) {
      await this.#resolve(i, done("That choice is gone: send the command again.", "cancelled"));
      return;
    }
    await this.#resolve(i, done(`✓ ${m.name}`, "approved"));
    if (p.kind === "allow") {
      const next = { ...p, resolved: [...p.resolved, m.id], queue: p.queue.slice(1), at: Date.now() };
      if (next.queue.length > 0) return this.#ask(next);
      await this.#setAnswer(p.chatId, next.resolved, i.by);
      return;
    }
    await this.#personApply(m.id, m.name, p, i.by);
  }

  // ─── memory, jobs, saved, settings, stickers ───────────────────────────────

  async #memory(c: Ctx): Promise<Done> {
    const mem = this.#o.memory;
    if (!mem) {
      await this.#say("Memory isn't available.");
      return { outcome: "refused" };
    }
    const [op, a, b, ...extra] = c.p.args;
    const verb = (op ?? "list").toLowerCase();
    if (verb === "list") {
      if (b !== undefined) return this.#usage("memory");
      const facts = mem.list(a, undefined, 500);
      const by = new Map<string, string[]>();
      for (const f of facts) by.set(f.item.scope, [...(by.get(f.item.scope) ?? []), f.item.factId]);
      if (by.size === 0) {
        await this.#say("Nothing remembered yet.");
        return { outcome: "done", refs: { count: 0 } };
      }
      await this.#say(
        [...by]
          .map(
            ([s, ids]) =>
              `${s} (${ids.length}): ${ids.slice(0, 40).join(" · ")}${ids.length > 40 ? " · …" : ""}`,
          )
          .join("\n"),
      );
      return { outcome: "done", refs: { count: facts.length } };
    }
    if ((verb !== "show" && verb !== "forget") || !a || extra.length > 0) return this.#usage("memory");
    const scope = b ?? mem.list(undefined, undefined, 1000).find((f) => f.item.factId === a)?.item.scope;
    if (!scope) {
      await this.#say(`Nothing remembered as \`${a.slice(0, 80)}\`. \`/fushi memory list\` shows the IDs.`);
      return { outcome: "refused", refs: { factId: a } };
    }
    try {
      if (verb === "show") {
        const f = mem.show(scope, a);
        await this.#say(`**${f.title}** (${f.scope}, ${f.factId})\n${f.text}`);
        return { outcome: "done", refs: { scope, factId: a } };
      }
      const f = mem.show(scope, a);
      mem.forget(scope, a, c.event.senderId);
      const first = f.text.replace(/\s+/g, " ").trim();
      await this.#say(
        `Forgotten: ${a} ("${first.length > 60 ? `${first.slice(0, 59)}…` : first}"). Ask me to undo it if that was wrong.`,
      );
      return { outcome: "done", refs: { scope, factId: a } };
    } catch (err) {
      await this.#say(
        `Not ${verb === "show" ? "shown" : "forgotten"}: ${(err as Error).message.slice(0, 200)}`,
      );
      return { outcome: "refused", refs: { scope, factId: a } };
    }
  }

  async #jobs(c: Ctx): Promise<Done> {
    const jobs = this.#o.jobs;
    if (!jobs) {
      await this.#say("Jobs aren't available.");
      return { outcome: "refused", refs: { reason: "no-scheduler" } };
    }
    const [op, which, ...extra] = c.p.args;
    const verb = (op ?? "list").toLowerCase();
    if (verb === "list") {
      if (which !== undefined) return this.#usage("jobs");
      return this.#jobList(jobs);
    }
    if (!["show", "pause", "resume", "delete", "run", "edit"].includes(verb) || !which || extra.length > 0)
      return this.#usage("jobs");
    const id = this.#numbered("jobs", which) ?? which;
    if (verb === "edit") {
      await this.#say(jobs.editHelp(which));
      return { outcome: "done", refs: { jobId: id } };
    }
    if (verb === "show") {
      const j = jobs.show(id);
      if (!j) {
        await this.#say(`No job ${which}.`);
        return { outcome: "refused", refs: { jobId: id } };
      }
      const runs = j.runs
        .slice(0, 5)
        .map(
          (r) =>
            `- ${slotLabel(new Date(r.slot), j.job.timeZone, this.#now())} ${r.outcome ?? "running"}${r.reason ? ` (${r.reason})` : ""}${r.error ? `: ${r.error}` : ""}`,
        );
      await this.#say(
        [
          `**${j.job.label}** (${j.job.jobId}) · ${await this.#jobLine(j.job)}`,
          j.job.brief,
          ...(runs.length > 0 ? ["Last runs:", ...runs] : []),
        ].join("\n"),
      );
      return { outcome: "done", refs: { jobId: id } };
    }
    const by = c.event.senderId;
    const r = verb === "run" ? await jobs.run(id, by) : jobs[verb as "pause" | "resume" | "delete"](id, by);
    await this.#say(r.text);
    return { outcome: r.ok ? "done" : "refused", refs: { jobId: id } };
  }

  /** The numbered list (walkthrough scheduler.md journey h): timed jobs, then follow-ups, one numbering. */
  async #jobList(jobs: JobCommands): Promise<Done> {
    const all = jobs.list();
    const timed = all.filter((j) => j.kind === "timed");
    const followUps = all.filter((j) => j.kind === "followup");
    const ordered = [...timed, ...followUps];
    saveCommandList(
      this.#o.db,
      "jobs",
      ordered.map((j) => j.jobId),
      this.#now(),
    );
    if (ordered.length === 0) {
      await this.#say("No jobs or follow-ups.");
      return { outcome: "done", refs: { count: 0 } };
    }
    const lines: string[] = [];
    let n = 0;
    if (timed.length > 0) lines.push(`Jobs (${timed.length}):`);
    for (const j of timed) lines.push(`${++n}. ${j.label} · ${await this.#jobLine(j)}`);
    if (followUps.length > 0) lines.push(`Follow-ups (${followUps.length}):`);
    for (const j of followUps) lines.push(`${++n}. ${j.label} · ${await this.#jobLine(j)}`);
    lines.push("`/fushi jobs show|pause|resume|delete|run <n>` · to change one, tell me in words");
    await this.#say(lines.join("\n"));
    return { outcome: "done", refs: { count: ordered.length } };
  }

  /** One job's line: when (in its zone), where, how it posts, its state, next and last runs. */
  async #jobLine(j: JobSummary): Promise<string> {
    const now = this.#now();
    const at = (iso: string) => slotLabel(new Date(iso), j.timeZone, now);
    const parts: string[] = [];
    if (j.kind === "timed") parts.push(describeSchedule(j.schedule, j.timeZone));
    else if (j.condition) parts.push(`every ${j.condition.everyMinutes} min until ${at(j.schedule)}`);
    else parts.push(at(j.schedule));
    parts.push(await this.#place(j.destinationChatId));
    if (j.posts) parts.push(j.posts === "always" ? "every run" : "when changed");
    if (j.status !== "active") parts.push(j.status);
    if (j.kind === "timed" && j.nextRunAt) parts.push(`next ${at(j.nextRunAt)}`);
    if (j.lastOutcome && j.lastRunAt) parts.push(`last: ${j.lastOutcome} ${at(j.lastRunAt)}`);
    if (j.kind === "followup" && j.sessionId) parts.push(j.sessionId);
    return parts.join(" · ");
  }

  /** `/fushi login <id>`: the owner just logged in to that tool; alone, the logins and when each runs out. */
  async #login(c: Ctx): Promise<Done> {
    const jobs = this.#o.jobs;
    if (!jobs) {
      await this.#say("Logins aren't available.");
      return { outcome: "refused", refs: { reason: "no-scheduler" } };
    }
    const [id, ...extra] = c.p.args;
    if (extra.length > 0) return this.#usage("login");
    if (id === undefined) {
      const all = jobs.logins();
      if (all.length === 0) {
        await this.#say("No logins in the persona config (`logins`).");
        return { outcome: "done", refs: { count: 0 } };
      }
      const due = {
        ok: "ok",
        soon: "runs out soon",
        expired: "run out",
        unrecorded: "none recorded",
      } as const;
      await this.#say(
        [
          ...all.map(
            (l) =>
              `- ${l.label} (\`${l.loginId}\`): ${due[l.due]}${l.expiresAt ? `, due ${this.#when(new Date(l.expiresAt), true)}` : ""}`,
          ),
          "After you log in, send `/fushi login <id>`.",
        ].join("\n"),
      );
      return { outcome: "done", refs: { count: all.length } };
    }
    const r = jobs.recordLogin(id, c.event.senderId);
    await this.#say(r.text);
    return { outcome: r.ok ? "done" : "refused", refs: { loginId: id } };
  }

  #numbered(kind: CommandListKind, arg: string): string | undefined {
    if (!/^\d+$/.test(arg)) return undefined;
    return commandList(this.#o.db, kind)[Number(arg) - 1];
  }

  async #saved(c: Ctx): Promise<Done> {
    const [m, ...extra] = c.p.args;
    const minutes = Number(m);
    if (!m || !/^\d{1,4}$/.test(m) || minutes < 1 || minutes > 1440 || extra.length > 0)
      return this.#usage("saved");
    let topicId: string | undefined;
    const parent = c.event.parentId ?? c.event.rootId;
    if (parent) {
      const row = chatMessage(this.#o.db, c.event.chatId, parent);
      const ep = row?.episodeId ? getEpisode(this.#o.db, row.episodeId) : undefined;
      topicId = ep?.topicId;
    }
    topicId ??= lastWorkTopic(this.#o.db, c.event.chatId);
    this.#o.audit.write({
      actor: c.event.senderId,
      kind: "owner.saved",
      decision: "logged",
      refs: { minutes, topicId: topicId ?? null },
    });
    const title = topicId ? topicTitle(this.#o.db, topicId) : undefined;
    await this.#say(
      `Logged ${minutes} min saved${topicId ? ` on ${topicId}${title ? ` ${title}` : ""}` : ""}.`,
    );
    return { outcome: "done", refs: { minutes, ...(topicId ? { topicId } : {}) } };
  }

  /** `/fushi stats [last]` (T19): this week so far, or the last full week. */
  async #stats(c: Ctx): Promise<Done> {
    if (!this.#o.stats) {
      await this.#say("The usage numbers aren't available.");
      return { outcome: "refused", refs: { reason: "no-stats" } };
    }
    await this.#say(this.#o.stats.command(c.p.args));
    return { outcome: "done", refs: { last: c.p.args[0]?.toLowerCase() === "last" } };
  }

  /** `/fushi evals [on|off]` (T17): the live Recorder and the save cards; files already kept stay. */
  async #evals(c: Ctx): Promise<Done> {
    const [v, ...extra] = c.p.args;
    const word = v?.toLowerCase();
    if ((word !== undefined && word !== "on" && word !== "off") || extra.length > 0)
      return this.#usage("evals");
    const evals = this.#o.evals;
    if (!evals) {
      await this.#say("The eval suite isn't available.");
      return { outcome: "refused", refs: { reason: "no-evals" } };
    }
    const before = evals.recording();
    if (word === undefined) {
      await this.#say(
        before
          ? "Eval recording is on: typed-tool calls are recorded, and the save card asks after incidents and your 👎."
          : "Eval recording is off.",
      );
      return { outcome: "done", refs: { key: "evals.record", value: before } };
    }
    const value = word === "on";
    try {
      evals.setRecording(value);
    } catch (err) {
      await this.#say(`Not changed: ${(err as Error).message.slice(0, 200)}`);
      return { outcome: "refused", refs: { key: "evals.record" } };
    }
    this.#o.audit.write({
      actor: c.event.senderId,
      kind: "settings.changed",
      decision: before === value ? "unchanged" : "changed",
      refs: { key: "evals.record", value },
    });
    await this.#say(
      value
        ? "Eval recording on."
        : "Eval recording off: no recordings and no save cards. What's under ~/.fushi/evals/ stays.",
    );
    return { outcome: before === value ? "noop" : "done", refs: { key: "evals.record", value } };
  }

  async #env(c: Ctx): Promise<Done> {
    if (c.p.args.length > 0) return this.#usage("env");
    const env = this.#o.env;
    if (!env) {
      await this.#say("fushid doesn't read your shell's environment here; sessions get fushid's own.");
      return { outcome: "refused" };
    }
    const r = env();
    await this.#say(envReportLines(r, this.#now()).join("\n"));
    return { outcome: "done", refs: { passed: r.profiles.owner.length, dropped: r.dropped.length } };
  }

  async #voice(c: Ctx): Promise<Done> {
    const [v, ...extra] = c.p.args;
    const verb = c.p.verb;
    if ((v !== "on" && v !== "off") || extra.length > 0) return this.#usage(verb);
    const voice = this.#o.voice;
    if (!voice) {
      await this.#say("Voice settings aren't available.");
      return { outcome: "refused" };
    }
    const key = verb === "voice" ? "on" : "stickers";
    const value = v === "on";
    const before = voice.get()[key];
    try {
      voice.set(key, value);
    } catch (err) {
      await this.#say(`Not changed: ${(err as Error).message.slice(0, 200)}`);
      return { outcome: "refused", refs: { key } };
    }
    this.#o.audit.write({
      actor: c.event.senderId,
      kind: "settings.changed",
      decision: before === value ? "unchanged" : "changed",
      refs: { key: `voice.${key}`, value },
    });
    await this.#say(
      key === "on"
        ? value
          ? "Voice on."
          : "Voice off: plain replies, only ✅/👀 reactions."
        : value
          ? "Stickers on."
          : "Stickers off.",
    );
    return { outcome: before === value ? "noop" : "done", refs: { key: `voice.${key}`, value } };
  }

  async #sticker(c: Ctx): Promise<Done> {
    if (c.p.args.length > 0) return this.#usage("sticker");
    if (!this.#o.stickers) {
      await this.#say("Stickers aren't available.");
      return { outcome: "refused" };
    }
    const say = await this.#o.stickers.ownerCommand({
      chatId: c.event.chatId,
      ...(c.event.parentId ? { parentId: c.event.parentId } : {}),
    });
    if (say) await this.#say(say);
    return { outcome: "done" };
  }

  // ─── people notes ──────────────────────────────────────────────────────────

  async #people(c: Ctx): Promise<Done> {
    const people = this.#o.people;
    if (!people) {
      await this.#say("People notes aren't available.");
      return { outcome: "refused" };
    }
    const [op, ...extra] = c.p.args;
    if (op?.toLowerCase() === "undo" && extra.length === 0) {
      const r = people.undo(c.event.senderId);
      if (!r.ok) {
        await this.#say(`Not undone: ${r.reason}.`);
        return { outcome: "refused" };
      }
      const name = r.write.after?.name ?? r.write.before?.name ?? r.write.personId;
      await this.#say(
        `Undone: the last change to ${name}'s notes.${r.after ? `\n${ownerView(r.write.personId, r.after)}` : " (no notes on them now)"}`,
      );
      return { outcome: "done", refs: { personId: r.write.personId, writeId: r.write.writeId } };
    }
    if (op !== undefined) return this.#usage("people");
    const all = [...people.all()].sort((a, b) => (a[1].name ?? a[0]).localeCompare(b[1].name ?? b[0]));
    saveCommandList(
      this.#o.db,
      "people",
      all.map(([id]) => id),
      this.#now(),
    );
    if (all.length === 0) {
      await this.#say("No people notes yet. `/fushi person <name> role <text>` adds one.");
      return { outcome: "done", refs: { count: 0 } };
    }
    await this.#say(
      all
        .map(
          ([id, r], n) =>
            `${n + 1}. ${r.name ?? id}${r.role ? ` · ${r.role}` : ""}${r.team ? ` · ${r.team}` : ""}${r.notes ? " · notes" : ""}`,
        )
        .join("\n"),
    );
    return { outcome: "done", refs: { count: all.length } };
  }

  async #person(c: Ctx): Promise<Done> {
    const people = this.#o.people;
    if (!people) {
      await this.#say("People notes aren't available.");
      return { outcome: "refused" };
    }
    const { args } = c.p;
    const k = args.findIndex(
      (a, i) => i > 0 && ["role", "team", "note", "notes", "clear"].includes(a.toLowerCase()),
    );
    const whoArgs = k < 0 ? args : args.slice(0, k);
    const who = whoArgs.join(" ").trim();
    if (who === "") return this.#usage("person");
    let action: { field?: PersonField; value?: string; clear?: boolean } = {};
    if (k >= 0) {
      const word = (args[k] as string).toLowerCase();
      const rest = showMentions(
        args
          .slice(k + 1)
          .join(" ")
          .trim(),
        c.mentions.map((m) => m.name),
      );
      if (word === "clear") {
        const f = rest.toLowerCase() === "note" ? "notes" : rest.toLowerCase();
        if (f !== "role" && f !== "team" && f !== "notes") return this.#usage("person");
        action = { field: f, clear: true };
      } else {
        if (rest === "") return this.#usage("person");
        action = { field: word === "note" ? "notes" : (word as PersonField), value: rest };
      }
    }
    // An @mention names exactly one person: the ID the platform gave for it, whatever their name.
    if (hasMention(who)) {
      const n = whoArgs.length === 1 ? mentionIndex(whoArgs[0] as string) : undefined;
      if (n === undefined) {
        await this.#say("Mention one person: `/fushi person @name role <text>`.");
        return { outcome: "refused", refs: { reason: "usage" } };
      }
      const m = c.mentions[n];
      if (!m?.id) {
        await this.#say(this.#noMentionId(m?.name));
        return { outcome: "refused", refs: { reason: "mention-without-id" } };
      }
      const r = await this.#personApply(m.id, m.name, action, c.event.senderId);
      return { ...r, refs: { ...(r.refs ?? {}), mentioned: 1 } };
    }
    const matches = await this.#findPerson(who);
    if (matches.length === 0) {
      await this.#say(
        `No one named "${who.slice(0, 80)}" in FUSHI's groups or your people notes. Use their ID (from \`/fushi people\`) or check the spelling.`,
      );
      return { outcome: "refused", refs: { reason: "unknown-person" } };
    }
    if (matches.length > 1) {
      await this.#ask({ kind: "person", ...action, matches, at: Date.now() });
      return { outcome: "done", refs: { pending: matches.length } };
    }
    const m = matches[0] as PersonMatch;
    return this.#personApply(m.id, m.name, action, c.event.senderId);
  }

  /** A person by number (last `/fushi people`), internal ID, recorded name, then the groups' member lists. */
  async #findPerson(who: string): Promise<PersonMatch[]> {
    const people = this.#o.people;
    const n = this.#numbered("people", who);
    if (n) return [{ id: n, name: people?.get(n)?.name ?? n, chatIds: [] }];
    if (/^[a-z]+:\S+$/.test(who))
      return [{ id: who, name: people?.get(who)?.name ?? (await this.#personName(who)) ?? who, chatIds: [] }];
    const found = new Map<string, PersonMatch>();
    for (const r of people?.byName(who) ?? [])
      found.set(r.id, { id: r.id, name: r.record.name ?? who, chatIds: [] });
    const adapter = this.#o.adapter();
    for (const m of (await adapter?.findPeople?.(
      who,
      this.#o.acl().chats.map((x) => x.id),
    )) ?? [])
      if (!found.has(m.id)) found.set(m.id, m);
      else found.set(m.id, { ...(found.get(m.id) as PersonMatch), chatIds: m.chatIds });
    if (found.size === 0) {
      const key = norm(who);
      for (const [id, r] of people?.all() ?? [])
        if (r.name && norm(r.name).includes(key)) found.set(id, { id, name: r.name, chatIds: [] });
    }
    return [...found.values()];
  }

  async #personApply(
    id: string,
    name: string,
    a: { field?: PersonField; value?: string; clear?: boolean },
    by: string,
  ): Promise<Done> {
    const people = this.#o.people as PeopleNotes;
    if (!a.field) {
      const r = people.get(id);
      await this.#say(
        r
          ? ownerView(id, { ...r, name: r.name ?? name })
          : `${name}: no notes yet. \`/fushi person ${name} role <text>\` adds one.`,
      );
      return { outcome: "done", refs: { personId: id } };
    }
    const before: PersonRecord | undefined = people.get(id);
    if (!before?.name && name && name !== id) people.set(id, "name", name, { actor: by });
    const r = people.set(id, a.field, a.clear ? undefined : a.value, { actor: by });
    if (!r.ok) {
      await this.#say(`Not changed: ${r.reason}.`);
      return { outcome: "refused", refs: { personId: id } };
    }
    const was = before?.[a.field];
    await this.#say(
      a.clear
        ? `${name}: ${a.field} cleared${was ? ` (was ${was})` : ""}.`
        : `${name}: ${a.field} ${r.after?.[a.field] ?? ""}${was ? ` (was ${was})` : ""}.`,
    );
    return {
      outcome: r.changed ? "done" : "noop",
      refs: { personId: id, field: a.field, ...(r.writeId ? { writeId: r.writeId } : {}) },
    };
  }

  // ─── helpers ───────────────────────────────────────────────────────────────

  /** One notice to the owner, recorded as a command answer (never shown to a model). */
  async #say(text: string): Promise<SendOutcome> {
    const r = await this.#o.owner.send({ form: "text", text });
    if (r.ok) this.#answered(r);
    else this.#log(`not sent to the owner: ${r.reason}`);
    return r;
  }

  async #sayChunks(lines: string[], tail: string[]): Promise<void> {
    const head = lines.slice(0, AWAY_LIST_LINES + 3);
    let rest = lines.slice(AWAY_LIST_LINES + 3);
    if (rest.length === 0) {
      await this.#say([...head, ...tail].join("\n"));
      return;
    }
    await this.#say([...head, `+${rest.length} more below.`].join("\n"));
    while (rest.length > 0) {
      const part = rest.slice(0, AWAY_LIST_LINES);
      rest = rest.slice(AWAY_LIST_LINES);
      await this.#say([...part, ...(rest.length === 0 ? tail : [`+${rest.length} more below.`])].join("\n"));
    }
  }

  #answered(r: Extract<SendOutcome, { ok: true }>): void {
    recordCommandMessage(this.#o.db, {
      chatId: r.sent.chatId,
      messageId: r.sent.messageId,
      role: "answer",
      at: this.#now(),
    });
  }

  /** "our DM", or a group's name in quotes (metadata only), or its ID. */
  async #place(chatId: string): Promise<string> {
    if (chatId === this.#o.owner.chatId()) return "our DM";
    const known = this.#names.get(chatId) ?? getGroup(this.#o.db, chatId)?.name;
    if (known) {
      this.#names.set(chatId, known);
      return `"${known.slice(0, 80)}"`;
    }
    const adapter = this.#o.adapter();
    if (adapter) {
      try {
        const m = await adapter.membership(chatId, { maxAgeMs: 60_000 });
        if (m.kind === "dm") return m.peerId === this.#o.acl().owner.id ? "our DM" : "a DM";
        const meta = await adapter.groupMetadata(chatId, this.#o.acl().owner.tenantId);
        if (meta.name.trim() !== "") {
          this.#names.set(chatId, meta.name.trim());
          return `"${meta.name.trim().slice(0, 80)}"`;
        }
      } catch {}
    }
    return chatId;
  }

  async #personName(personId: string, chatId?: string): Promise<string | undefined> {
    const noted = this.#o.people?.get(personId)?.name;
    const adapter = this.#o.adapter();
    try {
      const n = await adapter?.personName?.(personId, chatId === undefined ? {} : { chatId });
      if (n) {
        this.#o.people?.refreshName(personId, n);
        return n;
      }
    } catch {}
    return noted;
  }

  /** Local `HH:MM`; `MM-DD HH:MM` when not today (or `yesterday`/`tomorrow` words with `words`). */
  #when(d: Date, words = false): string {
    const now = this.#now();
    const t = hhmm(d);
    const day = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
    if (day(d) === day(now)) return t;
    if (words) {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      if (day(d) === day(y)) return `${t} yesterday`;
      const tm = new Date(now);
      tm.setDate(tm.getDate() + 1);
      if (day(d) === day(tm)) return `${t} tomorrow`;
    }
    return `${mmdd(d)} ${t}`;
  }

  #log(message: string): void {
    this.#o.log?.(`owner commands: ${message}`);
  }
}

export { hhmm };
export const mmdd = (d: Date) =>
  `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const label = (r: SessionRow) => (r.label.trim() === "" ? `untitled ${r.profile} session` : r.label.trim());

/** A button's choice for the i-th match: `pick_a`, `pick_b`, … (card choices are letters and `_` only). */
const pickChoice = (i: number) => `pick_${String.fromCharCode(97 + i)}`;

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** `Alice`, `Alice and Bob`, `Alice, Bob and Carol`. */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** `"Alice Wong", Bob Li slack:U1` → each person: comma-separated names, internal IDs split on spaces. */
export function splitPeople(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[,，;]/)) {
    const part = raw
      .trim()
      .replace(/^["“]|["”]$/g, "")
      .trim();
    if (part === "") continue;
    const words = part.split(/\s+/);
    if (words.every((w) => /^[a-z]+:\S+$/.test(w))) out.push(...words);
    else out.push(part);
  }
  return out;
}

/** `Interrupted 2 turns · killed 1 tool · dropped 3 replies · cancelled 1 approval`, or nothing ran. */
export function effectsLine(e: StopEffects): string {
  const parts: string[] = [];
  if (e.turnsInterrupted) parts.push(`interrupted ${plural(e.turnsInterrupted, "turn")}`);
  if (e.toolsKilled) parts.push(`killed ${plural(e.toolsKilled, "tool")}`);
  if (e.jobRunsInterrupted) parts.push(`cut ${plural(e.jobRunsInterrupted, "job run")}`);
  if (e.sendsDropped) parts.push(`dropped ${plural(e.sendsDropped, "reply", "replies")}`);
  if (e.approvalsCancelled) parts.push(`cancelled ${plural(e.approvalsCancelled, "approval")}`);
  return parts.length === 0 ? "Nothing was running." : capital(parts.join(" · "));
}

/** The message a queued away-list row holds, as the intake saw it (internal IDs only). */
export function queuedEvent(m: QueuedInbound, acl: Acl): MessageEvent {
  const p = m.payload as Record<string, unknown>;
  const turn = (p.turn ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const chatKind = (str(p.chatKind) ?? str(turn.chatKind) ?? "group") as "dm" | "group";
  const e: MessageEvent = {
    type: "message",
    dedupId: m.dedupId,
    receivedAt: m.receivedAt,
    chatId: m.chatId,
    chatKind,
    senderId: m.sender,
    senderKind: (str(p.senderKind) ?? (m.alert ? "bot" : "user")) as "user" | "bot",
    // A row from before the event's own fields were kept: the sender was allowed then, so same organisation.
    tenantId: str(p.tenantId) ?? acl.owner.tenantId,
    messageId: str(p.messageId) ?? str(turn.messageId) ?? m.dedupId,
    mentions: Array.isArray(p.mentions) ? (p.mentions as string[]) : [],
    mentionsBot: p.mentionsBot === true || (p.mentionsBot === undefined && chatKind === "group"),
    text: m.text,
    contentType: (str(p.contentType) ?? "text") as MessageEvent["contentType"],
    attachments: Array.isArray(p.attachments)
      ? (p.attachments as MessageEvent["attachments"])
      : Array.isArray(turn.attachments)
        ? (turn.attachments as MessageEvent["attachments"])
        : [],
    sentAt: str(p.sentAt) ?? m.receivedAt,
  };
  const thread = str(p.threadId);
  const parent = str(p.parentId);
  const root = str(p.rootId);
  if (thread) e.threadId = thread;
  if (parent) e.parentId = parent;
  if (root) e.rootId = root;
  const sticker = p.sticker as { ref?: unknown } | undefined;
  if (sticker && typeof sticker.ref === "string") e.sticker = { ref: sticker.ref };
  return e;
}

export { KNOWN_VERBS };
