// The reply path (T9, walkthrough replies.md §2): every message that leaves a session goes through one
// `TurnOut`, made per turn. In order: the turn's state, the form (stickers only where the dial allows,
// approvals never from a session), the per-turn limit by chat style (`conversational` in the owner's DM,
// `compact` in groups), edits as the only way to change what was sent, then the reply checks for anything
// going to a group (code block, overlap with what the session read, person-identifying data, known
// secrets). A blocked reply goes back to the session with a reason it can act on, at most `maxRewrites`
// times; then fushid sends a fallback note to the asker. Everything sent goes through the chat port (the
// outbox in fushid), which keeps the gap between messages and the stop flag.
import type { ChatAdapter, HistoryRead, OutboundMessage, ReactEmoji } from "../adapter/contract.ts";
import type { AuditLog } from "../audit/index.ts";
import type { PersonaConfig } from "../config/schema.ts";
import {
  type Db,
  type Dial,
  getSession,
  isStopped,
  lastSentOfEpisode,
  latestChatMessageId,
  outboxSentMessage,
  type SessionProfile,
} from "../registry/index.ts";
import { type GroupEntry, notAllowedReason } from "../sessions/groups.ts";
import { chatStyle, offers, profileDef } from "../sessions/profile-registry.ts";
import { outflowLine, outflowRefusal } from "../sessions/ruleoftwo.ts";
import {
  alertPersonCheck,
  type CheckResult,
  checkGroupText,
  type IdentifierPattern,
  secretCheck,
} from "./checks.ts";
import {
  joinedText,
  mapText,
  type PostRequest,
  postMessage,
  type SentText,
  type SessionText,
  textFields,
} from "./fields.ts";
import { FIXED_LINES, type FixedText, fixedText } from "./fixed.ts";
import {
  groupLinks,
  linksInHistory,
  SAID_LINKS_LOOKBACK_MS,
  SAID_LINKS_READ,
  SAID_LINKS_READ_MS,
} from "./known.ts";
import { HELD_NOTE, heldLinks, STRIPPED_NOTE, stripLinkQueries } from "./links.ts";
import { normaliseForward } from "./normalise.ts";
import type { ChatPort } from "./port.ts";
import type { SessionReads } from "./reads.ts";

export type ChatStyle = "conversational" | "compact";
export type RepliesConfig = PersonaConfig["replies"];

/** New messages a turn may post, by chat style (reactions, edits and fushid's own lines don't count). */
export const MESSAGES_PER_TURN: Record<ChatStyle, number> = { conversational: 3, compact: 2 };
/** One more per follow-up the session read, up to this (follow-ups Q5). */
export const MESSAGES_PER_TURN_MAX: Record<ChatStyle, number> = { conversational: 5, compact: 3 };
/**
 * A coding session's turn is its whole task: the plan, questions, pushes, the end. A backstop, not a budget:
 * what it is doing now goes in `session_note`'s `now` (the progress card), which notifies nobody.
 */
export const CODING_MESSAGES_PER_TURN = 8;
/** How long after sending an edit is still noticed when other messages came after it. */
export const EDIT_NOTICED_MS = 5 * 60_000;
/** People a group reply mentions at most: the turn's askers. */
export const ASKERS_MAX = 3;
/** Reactions a turn may add, by chat style. */
export const REACTIONS_PER_TURN: Record<ChatStyle, number> = { conversational: 2, compact: 1 };
export const STICKERS_PER_TURN = 1;
/** The only expressive reactions a serious dial lets out (with fushid's own `ack`). */
export const SERIOUS_REACTIONS: ReadonlySet<ReactEmoji> = new Set(["agree", "thanks"]);
const REACTIONS: ReadonlySet<string> = new Set([
  "laugh",
  "thanks",
  "agree",
  "love",
  "clap",
  "party",
  "fire",
  "thinking",
]);

export const APPROVAL_REFUSAL =
  "approvals are cards only fushid makes: describe the action in text and it asks the owner (a risky tool call asks by itself)";
export const FALLBACK_NOTE = FIXED_LINES.replyFallback;

/** `held`: past the turn's limit, the message waits for the turn's end (`TurnOut.end`). */
export type ReplyOutcome =
  | { ok: true; note: string; messageId?: string; held?: true }
  | { ok: false; reason: string };

/** What the `reply` tool takes (all optional at the schema; the path checks what each form needs). */
export interface ReplyRequest {
  form?: string | undefined;
  /** `"last"` or a message ID: edit that message instead of sending a new one. */
  edit?: string | undefined;
  text?: string | undefined;
  title?: string | undefined;
  sections?: { title: string; body: string }[] | undefined;
  emoji?: string | undefined;
  /** The message a reaction goes on; the turn's message by default. */
  on?: string | undefined;
  sticker?: string | undefined;
}

export interface TurnInfo {
  sessionId: string;
  episodeId: string;
  chatId: string;
  profile: SessionProfile;
  dial: Dial;
  voiceOff: boolean;
  /** The turn's last message: quote-replied in groups, the default target of a reaction. */
  replyTo?: string;
  /**
   * The turn's sends go in a thread of the owner's DM (owner decision 2026-12-13): a thread conversation's
   * (to the turn's latest message, `toLatest`), or a coding session's or a job run's own thread (to its root,
   * its first message). `root` is read at each send: a job run's first message becomes its root, and goes
   * into the chat itself while there is none.
   */
  thread?: { root: () => string | undefined; toLatest?: boolean; threadless?: () => boolean };
  /** Mentioned in a group reply (never an alert source). */
  asker?: string;
  /**
   * Follow-ups: every person whose message the turn took (at most ASKERS_MAX, in order), mentioned in a
   * group reply in place of `asker`.
   */
  askers?: string[];
  /** The turn's last message is the owner's own, not an alert or someone else's text (DM→group release). */
  ownerInstruction: boolean;
  /** The turn's last message asks something (a sticker is never the only answer to it). */
  question: boolean;
  /**
   * The session's outside-content mark now (read at each send): a DM reply from a marked session has its
   * links' queries removed, as a group reply always does (safeguards §3, ./links.ts), and a marked owner
   * session posts to no group (the Rule of Two, safeguards §2.5).
   */
  outside?: () => boolean;
  /** The first thing that marked the session (`outside`), for the refusal's words. */
  outsideSource?: () => string | undefined;
  /**
   * Every post goes to the owner on a card first (the owner's `sessions.ownerDm.whenMarked: keep`, owner
   * decision 2026-12-14): the turn's line about a refused outflow says so.
   */
  postsOnCard?: boolean;
  /**
   * The URLs the session read (safeguards §2.5): the owner's own typed ones and the pages it fetched, as
   * `linkKey` gives them. A marked session's DM reply keeps only links to these; any other is defanged.
   */
  readUrls?: () => ReadonlySet<string>;
  /**
   * A turn the scheduler started (T13): a job run (`hold`: its replies are checked when sent, then held
   * until the run ends; the scheduler posts or drops them) or a follow-up. `ownerSetUp`: the owner set the
   * job or follow-up up, so its sends count as the owner's explicit instruction (a `post_only` group takes
   * them); never the turn's `ownerInstruction`, which other tools check.
   */
  scheduled?: { kind: "job" | "followup" | "brief"; ownerSetUp: boolean; hold: boolean };
}

/** An allowlisted group a post may name. */
export interface PostGroup {
  chatId: string;
  name?: string;
  handle?: string;
  kind?: string;
}

/**
 * The allowlisted group `want` names: by ID, handle or exact name; else a unique part of a name. `label` names
 * a group in the refusal (by default its name and short name, for the owner; a session's refusal names it by
 * its ID, owner decision 2026-12-15).
 */
export function findGroup(
  groups: readonly PostGroup[],
  want0: string,
  label: (g: PostGroup) => string = (g) =>
    `${g.name ? `"${g.name}"` : g.chatId}${g.handle ? ` (${g.handle})` : ""}`,
): { ok: true; group: PostGroup } | { ok: false; reason: string } {
  const want = want0.trim().replace(/^["'“”]|["'“”]$/g, "");
  const lower = want.toLowerCase();
  const exact = groups.filter(
    (g) => g.chatId === want || g.handle?.toLowerCase() === lower || g.name?.toLowerCase() === lower,
  );
  const partial = lower === "" ? [] : groups.filter((g) => g.name?.toLowerCase().includes(lower));
  const found = exact.length > 0 ? exact : partial;
  const listOf = (gs: readonly PostGroup[]) => gs.map(label).join(", ");
  if (found.length > 1)
    return { ok: false, reason: `"${want}" matches more than one group: ${listOf(found)}; name one` };
  const group = found[0];
  if (!group)
    return { ok: false, reason: `not an allowlisted group; allowlisted: ${listOf(groups) || "none"}` };
  return { ok: true, group };
}

/** A job run's reply, checked and held until the run ends. */
export type HeldReply = SentText;

/**
 * Told around each message that answers in the turn's chat (a reply, or fushid's line standing in for one),
 * so the progress card is split there: `before` collapses the current segment's card (the caller bounds
 * it) before the message goes out, `after` runs once the send settled (sent or not).
 */
export interface ReplySegments {
  before(): Promise<void>;
  after(): void;
}

/**
 * What the reply path asks the running chat adapter, beside sending (genericity §4.1.1): whether the
 * platform takes a message (`fits`), and the code lines and links its renderer adds to the core's own
 * detectors (`extraCodeLines`, `extraLinks`, a union: they only add).
 */
export type PlatformChecks = Pick<ChatAdapter, "fits" | "extraCodeLines" | "extraLinks">;

export interface ReplyPathOptions {
  db: Db;
  chat: () => ChatPort | undefined;
  /** The running adapter's checks; absent (or no adapter running): the core's detectors alone, no `fits`. */
  platform?: () => PlatformChecks | undefined;
  reads: SessionReads;
  config: () => RepliesConfig;
  secrets: () => Iterable<string>;
  identifiers: () => readonly IdentifierPattern[];
  audit: Pick<AuditLog, "write">;
  /** Allowlisted groups an owner session may post to, with their names where known. */
  groups?: () => ReadonlyArray<{ chatId: string; name?: string; handle?: string; kind?: string }>;
  /** Every group FUSHI knows of, with its status: why a post to one that isn't allowed is refused. */
  groupList?: () => readonly GroupEntry[];
  /**
   * A group's recent messages, read through the chat adapter's history read (capability `historyRead`) with
   * FUSHI's own included; throws when it can't read them. Read when a marked session's post to the group
   * holds a link nothing else confirmed (owner decision 2026-12-15, `groupLinks`), used for that check only,
   * never stored or shown to the session.
   */
  groupHistory?: (chatId: string, o: { since: Date; until: Date; limit: number }) => Promise<HistoryRead>;
  stickerKnown?: (ref: string) => boolean;
  /** `/fushi stickers off` (T18). */
  stickersOff?: () => boolean;
  /**
   * The sticker send rule (src/core/stickers/rule.ts): why this sticker can't go into this chat, or
   * undefined. Checked when the session asks and again before it goes out.
   */
  stickerRefusal?: (ref: string, chatId: string) => Promise<string | undefined>;
  /** People named in alert cards' person fields (T14, Q8): never repeated in any reply, in any chat. */
  alertPersons?: () => Iterable<string>;
  /**
   * Skills and packs: the group chat allows user-level data now (identifiers and raw log lines pass its
   * checks; contact details and secrets don't). Each reply checked that way is audited.
   */
  userLevel?: (chatId: string) => boolean;
  /** The clock for `shownAt` (T19); defaults to the wall clock. */
  now?: () => Date;
  log?: (message: string) => void;
}

/** What a ReplyPath's turns share: the reasons a group's history read failed, each logged once. */
interface PathShared {
  historyFailures: Set<string>;
}

export class ReplyPath {
  readonly #o: ReplyPathOptions;
  readonly #shared: PathShared = { historyFailures: new Set() };

  constructor(options: ReplyPathOptions) {
    this.#o = options;
  }

  turn(info: TurnInfo): TurnOut {
    return new TurnOut(this.#o, info, this.#shared);
  }
}

/** `send_image` calls a turn may have refused before the tool refuses every further one (safeguards §2.8). */
export const IMAGE_REFUSALS_PER_TURN = 5;

/** One `send_image`'s reserved message (`TurnOut.reserveImage`). */
export interface ImageSlot {
  /** Sends the uploaded image into the turn's chat, once; `facts` go on its outbox row (`/fushi send` reads them). */
  send(handle: string, facts: { sha256: string; outside: boolean }): Promise<ReplyOutcome>;
  /** Always called when the call ends: unsent, the message is given back and a refusal counted. */
  release(): void;
}

/** At most this many message IDs a turn remembers for ratings (T19). */
const SENT_IDS_MAX = 10;

interface SentMessage {
  form: "text" | "details";
  edits: number;
  /** When it was sent (an edit long after, under newer messages, goes unseen). */
  at?: Date;
}

export class TurnOut {
  readonly #o: ReplyPathOptions;
  readonly #shared: PathShared;
  /** Each group's recent messages' links, read at most once a turn (`#readGroupLinks`). */
  readonly #groupReads = new Map<string, Promise<ReadonlySet<string>>>();
  readonly info: TurnInfo;
  readonly style: ChatStyle;
  #messages = 0;
  #reactions = 0;
  #stickers: string[] = [];
  #blocks = 0;
  #postBlocks = 0;
  #outflowRefused = false;
  /** The turn's replies were replaced by a fallback note. */
  #done = false;
  #ended = false;
  #interrupted = false;
  readonly #sent = new Map<string, SentMessage>();
  #last: string | undefined;
  /** The text of the turn's last text message, for the episode summary. */
  lastText = "";
  /**
   * T19: when something of this turn first showed in its chat (a reply, an edit, a reaction, a sticker or
   * fushid's own line), and the messages it sent or edited there (for ratings, at most SENT_IDS_MAX).
   */
  shownAt: Date | undefined;
  readonly sentIds: string[] = [];
  /**
   * Past the turn's limit (the owner's DM and coding sessions; never a group or a job run): the newest new
   * message, checked and held instead of refused, sent once when the turn ends (`end`); a newer one
   * replaces it (live 2026-11-17: a coding session spent its messages on status and its result was
   * refused).
   */
  #overCap: NewMessage | undefined;
  /** A job run's replies, checked and held (`info.scheduled.hold`), in order. */
  readonly held: HeldReply[] = [];
  /** A job run's reply was blocked past its rewrites: nothing of the run may go out. */
  heldBlocked = false;
  /** The session manager's progress-card split (T9): set once per turn. */
  segments: ReplySegments | undefined;

  constructor(o: ReplyPathOptions, info: TurnInfo, shared: PathShared = { historyFailures: new Set() }) {
    this.#o = o;
    this.#shared = shared;
    this.info = info;
    this.style = chatStyle(profileDef(info.profile));
  }

  get messages(): number {
    return this.#messages;
  }

  get limit(): number {
    if (profileDef(this.info.profile).replies === "progress") return CODING_MESSAGES_PER_TURN;
    return Math.min(MESSAGES_PER_TURN[this.style] + this.#extra, MESSAGES_PER_TURN_MAX[this.style]);
  }

  /** Follow-ups the session read this turn: each allows one more new message (Q5). */
  #extra = 0;
  /** When each thing of this turn showed in its chat (follow-ups: how soon after each one). */
  readonly shows: Date[] = [];

  /**
   * A follow-up joined the turn (§2.5): it is the turn's last message now, so replies quote it, its sender
   * is mentioned among the askers, and the owner-instruction and question rules read it.
   */
  takeFollowup(m: { replyTo?: string; asker?: string; ownerInstruction: boolean; question: boolean }): void {
    const info = this.info;
    if (m.replyTo) info.replyTo = m.replyTo;
    if (m.asker) {
      const askers = info.askers ?? (info.asker ? [info.asker] : []);
      if (!askers.includes(m.asker) && askers.length < ASKERS_MAX) askers.push(m.asker);
      info.askers = askers;
      info.asker = m.asker;
    }
    info.ownerInstruction = m.ownerInstruction;
    info.question = m.question;
  }

  /** The session read a follow-up: one more new message, up to the cap. */
  followupSeen(): void {
    this.#extra++;
  }

  #shown(messageId?: string): void {
    const at = this.#o.now?.() ?? new Date();
    this.shownAt ??= at;
    if (this.shows.length < 50) this.shows.push(at);
    if (messageId && !this.sentIds.includes(messageId) && this.sentIds.length < SENT_IDS_MAX)
      this.sentIds.push(messageId);
  }

  /** The `reply` tool. */
  async reply(req: ReplyRequest): Promise<ReplyOutcome> {
    const refused = this.#refusedNow();
    if (refused) return { ok: false, reason: refused };
    return this.#reply(req);
  }

  /**
   * Whether this turn's links lose their queries (safeguards §3): every reply in a group, and a DM reply
   * from a session that read outside content. Owner DM replies from a clean session keep them.
   */
  get stripsLinks(): boolean {
    return this.style === "compact" || this.info.outside?.() === true;
  }

  /**
   * The message with every text field's links stripped of queries and fragments, where this turn strips
   * them; and, in a DM reply from a session that read outside content (safeguards §2.5), its links held to
   * the URLs it read: any other defanged, a markdown link shown as `text (URL)`. Inside code they stay as
   * written where the adapter says its client neither links nor previews code (`linksInCode: false`); then
   * the message carries `strict`, every field held with code treated as prose, which the adapter shows
   * wherever code doesn't render.
   */
  #noPreviews(m: NewMessage): { m: NewMessage; stripped: number; held: number } {
    if (!this.stripsLinks) return { m, stripped: 0, held: 0 };
    const hold = this.style !== "compact" && this.info.outside?.() === true;
    const read = hold ? (this.info.readUrls?.() ?? new Set<string>()) : undefined;
    const links = this.#extraLinks();
    // No adapter, or one that doesn't say: links inside code are held like any other. Nor where a `details`
    // reply goes without cards: its fields are joined into one text (`planForm`), and a fence one field opens
    // could close in the next, so code each field showed on its own might not be code there.
    const caps = this.#o.chat()?.capabilities();
    const linksInCode = caps?.linksInCode !== false || (m.form === "details" && caps.cards !== true);
    let stripped = 0;
    let held = 0;
    const out = mapText(m, (t) => {
      const r = stripLinkQueries(t, links);
      stripped += r.stripped;
      if (!read) return r.text;
      const h = heldLinks(r.text, read, links, { linksInCode });
      held += h.changed;
      return h.text;
    });
    if (!read || linksInCode) return { m: out, stripped, held };
    // Code was left alone: the same fields held with code treated as prose, for where code doesn't render.
    const strict = mapText(m, (t) => heldLinks(stripLinkQueries(t, links).text, read, links).text);
    const shown = textFields(out);
    if (textFields(strict).every((t, i) => t === shown[i])) return { m: out, stripped, held };
    const sent: NewMessage =
      out.form === "text" && strict.form === "text"
        ? { ...out, strict: strict.text }
        : out.form === "details" && strict.form === "details"
          ? { ...out, strict: { title: strict.title, summary: strict.summary, sections: strict.sections } }
          : out;
    return { m: sent, stripped, held };
  }

  /** A new message or an edit, its links stripped first; the note says when they were. */
  async #send(edit: string | undefined, m0: NewMessage): Promise<ReplyOutcome> {
    const { m, stripped, held } = this.#noPreviews(m0);
    const r = edit ? await this.#edit(edit, m) : await this.#new(m);
    if (!r.ok) return r;
    const notes = [...(stripped > 0 ? [STRIPPED_NOTE] : []), ...(held > 0 ? [HELD_NOTE] : [])];
    return notes.length > 0 ? { ...r, note: [r.note, ...notes].join("; ") } : r;
  }

  async #reply(req: ReplyRequest): Promise<ReplyOutcome> {
    const form = req.form ?? "text";
    switch (form) {
      case "text": {
        const text = (req.text ?? "").trim();
        if (text === "") return { ok: false, reason: "a text reply needs `text`" };
        return this.#send(req.edit, { form: "text", text });
      }
      case "details": {
        if (!req.title || !req.text || !req.sections || req.sections.length === 0)
          return { ok: false, reason: "a details reply needs `title`, `text` (the summary) and `sections`" };
        const m = { form: "details" as const, title: req.title, summary: req.text, sections: req.sections };
        return this.#send(req.edit, m);
      }
      case "react":
        if (this.#holding()) return { ok: false, reason: "no reactions in a scheduled run: reply with text" };
        return this.#react(req);
      case "sticker":
        if (this.#holding()) return { ok: false, reason: "no stickers in a scheduled run: reply with text" };
        return this.#sticker(req);
      case "approval":
        return { ok: false, reason: APPROVAL_REFUSAL };
      case "image":
        // Safeguards §2.8: an image goes out only through `send_image`, into the owner's DM.
        return {
          ok: false,
          reason: offers(this.info.profile, "send_image")
            ? "an image goes out with `send_image` (a file in your scratch folder), not `reply`"
            : "images aren't sent from here",
        };
      case "ack":
      case "status":
      case "controls":
      case "setup":
      case "setup_list":
      case "check":
        return {
          ok: false,
          reason: `the ${form} form is fushid's own (acks, the status card and its other cards); use text, details, react or sticker`,
        };
      default:
        return { ok: false, reason: `unknown form ${form}: use text, details, react or sticker` };
    }
  }

  /**
   * `post_to_group`: an owner session posting to an allowlisted group on the owner's own instruction in
   * this turn, with no card (the Rule of Two, safeguards §2.4), after the group reply checks over every text
   * field; its links lose their query strings. The post is a text, or a `details` card (`postMessage`: never
   * both, never over POST_CARD_MAX_CHARS, and never one the platform wouldn't take: the adapter's `fits`,
   * refused before sending, never cut). A session that read outside content posts to no group (§2.5):
   * the refusal tells it to write the text as a reply, and the turn ends with fushid's line about `/fushi
   * send`. A blocked post counts toward the turn's rewrites; past them the owner is told it wasn't posted.
   * Posted, the owner's DM gets fushid's line, and for a card the same card after it, so the owner sees
   * exactly what went out. Under the owner's `sessions.ownerDm.whenMarked: keep` a post goes through
   * `preparePost` and the owner's card instead, then `postApproved` (owner decision 2026-12-14).
   */
  async post(req: PostRequest): Promise<ReplyOutcome> {
    const refused = this.#refusedNow();
    if (refused) return { ok: false, reason: refused };
    if (!offers(this.info.profile, "post_to_group"))
      return { ok: false, reason: "only the owner's sessions post to groups" };
    if (!this.info.ownerInstruction)
      return { ok: false, reason: "post to a group only on the owner's own instruction in this turn" };
    if (this.info.outside?.() === true) {
      this.refusedOutflow();
      return { ok: false, reason: outflowRefusal(this.info.outsideSource?.()) };
    }
    const checked = await this.#checkedPost(req, false);
    if (!checked.ok) return checked;
    return this.#sendPost(checked.group, checked.message, this.#origin());
  }

  /**
   * A post to a group checked and built exactly as it would go out, nothing sent: what the owner's card
   * shows under `sessions.ownerDm.whenMarked: keep`, where every group post, marked or clean, goes to the
   * owner on a card first (owner decision 2026-12-14). The same checks as `post`, in the same order (the
   * owner's own instruction in this turn, an allowlisted group, the form, the platform's limit, the group
   * reply checks over every field, each block counted toward the turn's rewrites), and the link rules of the
   * session's DM replies: queries and fragments stripped, and once the session read outside content the
   * text normalised as `/fushi send` normalises a forward (nothing the owner can't see on the card) and its
   * links held to the ones the conversation knows or that group already saw (safeguards §2.5), code included.
   * A post that holding would change is refused, naming the links (owner decision 2026-12-15): a defanged
   * link never reaches a card or a group. Not refused for the mark: the owner's tap is the boundary.
   */
  async preparePost(
    req: PostRequest,
  ): Promise<{ ok: true; group: PostGroup; message: SessionText } | { ok: false; reason: string }> {
    const refused = this.#refusedNow();
    if (refused) return { ok: false, reason: refused };
    if (!offers(this.info.profile, "post_to_group"))
      return { ok: false, reason: "only the owner's sessions post to groups" };
    if (!this.info.ownerInstruction)
      return { ok: false, reason: "post to a group only on the owner's own instruction in this turn" };
    return this.#checkedPost(req, this.info.outside?.() === true);
  }

  /**
   * The post the owner tapped on its card (`preparePost`'s, owner decision 2026-12-14): sent exactly as the
   * card showed it, nothing checked or rewritten again, to the group the card named by its ID, while that
   * group is still allowlisted. Its origin is the turn's, as for `post` (`preparePost` asked for the owner's
   * own instruction, so a `post_only` group takes it); the outbox's membership check still runs. The owner's
   * DM gets fushid's line, as for `post`.
   */
  async postApproved(req: PostRequest): Promise<ReplyOutcome> {
    const refused = this.#refusedNow();
    if (refused) return { ok: false, reason: refused };
    if (!offers(this.info.profile, "post_to_group"))
      return { ok: false, reason: "only the owner's sessions post to groups" };
    const group = (this.#o.groups?.() ?? []).find((g) => g.chatId === req.group);
    if (!group) {
      await this.#answer(() => this.line("Not posted: that group is no longer allowed."));
      return { ok: false, reason: "not posted: that group is no longer allowed" };
    }
    const built = postMessage(req);
    if (!built.ok) return built;
    const fit = this.#o.platform?.()?.fits(built.message) ?? { ok: true };
    if (!fit.ok) return { ok: false, reason: `this post doesn't fit the chat platform (${fit.reason})` };
    return this.#sendPost(group, built.message, this.#origin());
  }

  /**
   * The group a post names, by `findGroup`; a group FUSHI knows that isn't allowed is named as such. A
   * refusal names groups by their IDs: a group's name and short name are its members' words (owner decision
   * 2026-12-15), never handed to a session as fushid's own.
   */
  #postGroup(want: string): { ok: true; group: PostGroup } | { ok: false; reason: string } {
    const found = findGroup(this.#o.groups?.() ?? [], want, (g) => g.chatId);
    if (found.ok) return found;
    const why = notAllowedReason(this.#o.groupList?.() ?? [], want);
    return why ? { ok: false, reason: why } : found;
  }

  /**
   * A post's group, its message as it would go out, and the checks over it (`post`, `preparePost`). `hold`:
   * the session read outside content, so its links are held to the ones the conversation knows and the ones
   * already said in that group (`#postKnown`), and a post with any other link is refused.
   */
  async #checkedPost(
    req: PostRequest,
    hold: boolean,
  ): Promise<{ ok: true; group: PostGroup; message: SessionText } | { ok: false; reason: string }> {
    const found = this.#postGroup(req.group);
    if (!found.ok) return found;
    const group = found.group;
    const name = group.name ? `"${group.name}"` : group.chatId;
    if (this.#postBlocks > this.#maxRewrites())
      return { ok: false, reason: "this post was blocked too often this turn; the owner was told" };
    const built = postMessage(req);
    if (!built.ok) return built;
    const links = this.#extraLinks();
    // A marked session's post is normalised as `/fushi send` normalises a forward (characters the owner
    // can't see on the card removed, Unicode spaces made plain, a markdown link shown as `text (URL)`);
    // every post's links lose their queries.
    const stripped = mapText(built.message, (t) =>
      hold ? normaliseForward(t, links) : stripLinkQueries(t, links).text,
    );
    // Safeguards §2.5: a marked session's links, held as its DM replies' are, code included (a group's
    // client may show code as prose), to the ones the conversation knows and the ones already said in that
    // group (owner decision 2026-12-15).
    const read = hold ? await this.#postKnown(group.chatId, stripped, links) : undefined;
    const m = read ? mapText(stripped, (t) => heldLinks(t, read, links).text) : stripped;
    // The platform's own limit (genericity §4.1.1, L8): a post it wouldn't take is refused, never cut.
    const fit = this.#o.platform?.()?.fits(m) ?? { ok: true };
    if (!fit.ok)
      return {
        ok: false,
        reason: `this post doesn't fit the chat platform (${fit.reason}). Shorten it, or post it as more than one`,
      };
    // The checks read the text before its links were held too: a defanged host (`bob@example[.]com`)
    // mustn't hide what they look for.
    const texts = read ? [joinedText(stripped), joinedText(m)] : [joinedText(m)];
    let person: CheckResult = { ok: true };
    for (const all of texts) {
      const check = this.#check(all, group.chatId);
      person = check.ok ? this.#personCheck(all) : check;
      if (!person.ok) break;
    }
    if (!person.ok) {
      const check = person;
      this.#postBlocks++;
      this.#audit(check, "post", this.#postBlocks, group.chatId);
      if (this.#postBlocks <= this.#maxRewrites())
        return {
          ok: false,
          reason: `blocked (${check.check}): ${check.reason}, then call post_to_group again (rewrite ${this.#postBlocks} of ${this.#maxRewrites()})`,
        };
      await this.#answer(() => this.line(`Not posted to ${name}: ${plainReason(check)}`));
      return { ok: false, reason: `blocked ${this.#postBlocks} times; the owner was told it wasn't posted` };
    }
    // Owner decision 2026-12-15: a defanged link never reaches a card or a group. Live on 2026-12-14 the
    // owner tapped a post whose doc link was defanged (pasted before the conversation's links were kept),
    // and the group got it so. The post is refused before the card, naming each link.
    if (read) {
      const before = joinedText(stripped);
      const after = joinedText(m);
      if (before !== after) {
        const words = heldWords(before, after);
        this.#o.audit.write({
          actor: this.info.sessionId,
          kind: "post.blocked",
          decision: "blocked",
          reason: "unknown_link",
          refs: { chatId: group.chatId, links: words.length },
        });
        return { ok: false, reason: unknownLinksReason(words) };
      }
    }
    return { ok: true, group, message: m };
  }

  /**
   * The links a marked session's post `m` to `chatId` keeps clickable: the ones the conversation knows, and
   * (owner decision 2026-12-15) the ones already said in that group, for this post only, when FUSHI reads
   * the group (allowed, not `post_only`): its members have seen them, so repeating one there carries
   * nothing new. Said there means in the group's messages FUSHI stored (`groupLinks`), or, when the post
   * still holds a link neither confirms, in its recent messages read now through the adapter
   * (`#readGroupLinks`). A link found nowhere stays unknown.
   */
  async #postKnown(
    chatId: string,
    m: SessionText,
    links: ((text: string) => readonly string[]) | undefined,
  ): Promise<ReadonlySet<string>> {
    const known = new Set(this.info.readUrls?.() ?? []);
    const g = this.#o.groupList?.().find((x) => x.chatId === chatId);
    if (g?.status !== "allowed" || g.mode === "post_only") return known;
    const now = this.#o.now?.() ?? new Date();
    for (const k of groupLinks(this.#o.db, chatId, now)) known.add(k);
    const fields = textFields(m);
    const held = textFields(mapText(m, (t) => heldLinks(t, known, links).text));
    if (held.every((t, i) => t === fields[i])) return known;
    let read = this.#groupReads.get(chatId);
    if (!read) {
      read = this.#readGroupLinks(chatId, now);
      this.#groupReads.set(chatId, read);
    }
    for (const k of await read) known.add(k);
    return known;
  }

  /**
   * The links in the group's recent messages, read through the adapter (`groupHistory`), at most once a
   * turn, and kept for this turn's post checks only. A read that fails or takes past SAID_LINKS_READ_MS gives
   * none (the stored messages still count), its reason logged once a run.
   */
  async #readGroupLinks(chatId: string, now: Date): Promise<ReadonlySet<string>> {
    const read = this.#o.groupHistory;
    if (!read) return new Set();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const r = await Promise.race([
        read(chatId, {
          since: new Date(now.getTime() - SAID_LINKS_LOOKBACK_MS),
          until: now,
          limit: SAID_LINKS_READ,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out")), SAID_LINKS_READ_MS);
        }),
      ]);
      return linksInHistory(r);
    } catch (err) {
      const why = (err as Error).message.slice(0, 200);
      if (!this.#shared.historyFailures.has(why)) {
        this.#shared.historyFailures.add(why);
        this.#o.log?.(
          `a group post's link check couldn't read the group's recent messages (${why}); only the messages FUSHI stored count`,
        );
      }
      return new Set();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** A checked post into its group, and fushid's line about it in the session's chat. */
  async #sendPost(
    group: PostGroup,
    m: SessionText,
    origin: { ownerInstructed?: boolean },
  ): Promise<ReplyOutcome> {
    const name = group.name ? `"${group.name}"` : group.chatId;
    const chat = this.#o.chat();
    if (!chat) return { ok: false, reason: "no chat adapter is connected" };
    const r = await chat.send(group.chatId, m, {
      sessionId: this.info.sessionId,
      episodeId: this.info.episodeId,
      origin: "session",
      ...origin,
    });
    if (!r.ok) {
      await this.#answer(() => this.line(`Not posted to ${name}: ${r.reason}.`));
      return { ok: false, reason: `not posted: ${r.reason}` };
    }
    if (m.form === "text")
      await this.#answer(() => this.line(`Posted to ${name}: "${oneLine(m.text, 300)}"`));
    else await this.#answer(() => this.#echo(`Posted to ${name}:`, m));
    // The session's answer names the group by its ID (owner decision 2026-12-15); the owner's line, its name.
    return {
      ok: true,
      note: `posted to the group ${group.chatId}; the owner was shown what was posted`,
      messageId: r.messageId,
    };
  }

  /**
   * `send_image`'s slot in this turn (safeguards §2.8), taken before the file is read: an image goes only
   * into the owner's DM a profile offering `send_image` serves (never a group, never a job run), one at a
   * time per session, as one of the turn's messages (reserved now; past the limit refused, not held), and
   * only while the turn's refusals stay under IMAGE_REFUSALS_PER_TURN. The slot sends the uploaded handle
   * once; released unsent, it gives the message back and counts a refusal.
   */
  reserveImage(): { ok: true; slot: ImageSlot } | { ok: false; reason: string } {
    const refused = this.#imageRefusal();
    if (refused) {
      this.#imageRefusals++;
      return { ok: false, reason: refused };
    }
    this.#imageInFlight = true;
    this.#messages++;
    let sent = false;
    let released = false;
    const slot: ImageSlot = {
      send: async (handle, facts) => {
        if (released || sent) return { ok: false, reason: "this image's slot was used" };
        const chat = this.#o.chat();
        if (!chat) return { ok: false, reason: "no chat adapter is connected" };
        const stopped = this.#refusedNow();
        if (stopped) return { ok: false, reason: stopped };
        const r = await this.#answer(() =>
          chat.send(
            this.info.chatId,
            { form: "image", image: handle, sha256: facts.sha256, outside: facts.outside },
            {
              sessionId: this.info.sessionId,
              episodeId: this.info.episodeId,
              origin: "session",
              gapMs: this.#o.config().minGapMs,
              ...this.#target(false),
              ...this.#origin(),
            },
          ),
        );
        if (!r.ok) return { ok: false, reason: r.reason };
        sent = true;
        this.#shown(r.messageId);
        return { ok: true, note: `sent (message ${r.messageId})`, messageId: r.messageId };
      },
      release: () => {
        if (released) return;
        released = true;
        this.#imageInFlight = false;
        if (sent) return;
        this.#messages--;
        this.#imageRefusals++;
      },
    };
    return { ok: true, slot };
  }

  #imageInFlight = false;
  #imageRefusals = 0;

  #imageRefusal(): string | undefined {
    const refused = this.#refusedNow();
    if (refused) return refused;
    if (this.#done) return "this turn's answer was replaced by a fallback note; don't send more this turn";
    if (this.style === "compact" || !offers(this.info.profile, "send_image"))
      return "images go only into the owner's DM";
    if (this.#holding()) return "no images in a scheduled run";
    if (this.#imageInFlight) return "another image is still being sent: wait for its answer";
    if (this.#imageRefusals >= IMAGE_REFUSALS_PER_TURN)
      return `send_image was refused ${this.#imageRefusals} times this turn: no more tries this turn`;
    if (this.#messages >= this.limit) return `at most ${this.limit} messages a turn here, images included`;
    return undefined;
  }

  /** fushid's line in the owner's DM, then the card that was posted, as it went out (origin fushid). */
  async #echo(line: string, card: SessionText): Promise<void> {
    await this.line(line);
    const chat = this.#o.chat();
    if (!chat) return;
    const r = await chat.send(this.info.chatId, card, {
      sessionId: this.info.sessionId,
      episodeId: this.info.episodeId,
      origin: "fushid",
      ...this.#target(false),
    });
    if (!r.ok) this.#o.log?.(`session ${this.info.sessionId}: the posted card's copy not sent: ${r.reason}`);
    else this.#shown();
  }

  /**
   * An outflow was refused this turn because the session read outside content (safeguards §2.5): the turn
   * ends with fushid's line telling the owner about `/fushi send` (`outflowLine`), once.
   */
  refusedOutflow(): void {
    this.#outflowRefused = true;
  }

  /** fushid's line for the turn's end when an outflow was refused, or undefined. */
  get outflowLine(): string | undefined {
    return this.#outflowRefused
      ? outflowLine(this.info.outsideSource?.(), this.info.postsOnCard === true)
      : undefined;
  }

  /** Whether the turn may still show something in its chat (the progress card asks before it opens). */
  canSend(): boolean {
    return this.#refusedNow() === undefined;
  }

  /**
   * fushid's own line in the session's chat (an error, a time limit, a post's outcome, a busy ack): never
   * consumes the session's reply-limit slots (`#messages`), and applies `minGapMs` when `gap` is set.
   * A closed template (`fixedText`) keeps its mark for the outbox row, so it reads back clean; with a
   * mention it is no longer one (a person's name shows in it).
   */
  async line(
    text: string | FixedText,
    o: { replyTo?: string; inThread?: true; mention?: string; gap?: true; asNonOwner?: true } = {},
  ): Promise<"sent" | "held" | "failed"> {
    // A job run posts nothing but its held replies, and those only when the run ends well.
    if (this.#holding()) {
      this.#o.log?.(
        `session ${this.info.sessionId}: line held back in a scheduled run: ${oneLine(typeof text === "string" ? text : text.text, 120)}`,
      );
      return "held";
    }
    const chat = this.#o.chat();
    if (!chat) return "failed";
    const caps = chat.capabilities();
    const fixed = typeof text === "string" ? undefined : text.fixed;
    const mention = o.mention && caps?.mentions ? { mention: [o.mention] } : undefined;
    let r: Awaited<ReturnType<ChatPort["send"]>>;
    try {
      r = await chat.send(
        this.info.chatId,
        {
          form: "text",
          text: typeof text === "string" ? text : text.text,
          ...(mention ?? (fixed !== undefined ? { fixed } : {})),
        },
        {
          sessionId: this.info.sessionId,
          episodeId: this.info.episodeId,
          origin: "fushid",
          ...(o.gap ? { gapMs: this.#o.config().minGapMs } : {}),
          // In a thread of the owner's DM, its lines go in the thread too.
          ...(this.info.thread
            ? this.#target(false)
            : o.replyTo
              ? { replyTo: o.replyTo, ...(o.inThread ? { inThread: true as const } : {}) }
              : {}),
          ...(o.asNonOwner ? {} : this.#origin()),
        },
      );
    } catch (err) {
      this.#o.log?.(
        `session ${this.info.sessionId}: line send threw: ${err instanceof Error ? err.message : String(err)}`,
      );
      return "failed";
    }
    if (!r.ok) {
      this.#o.log?.(`session ${this.info.sessionId}: line not sent: ${r.reason}`);
      return "failed";
    }
    this.#shown();
    return "sent";
  }

  /**
   * The turn was interrupted (a stop, a kill, a time limit): nothing more is sent for it, except, on the
   * time limit (`keepHeld`), the message held past the limit, which `end` still sends (owner decision
   * 2026-11-17: at the time limit the last word matters most).
   */
  interrupt(o: { keepHeld?: boolean } = {}): void {
    this.#interrupted = true;
    this.#keepHeld = o.keepHeld === true;
    this.#stickers = [];
  }

  /** The time limit's interrupt: `end` still sends the message held past the limit. */
  #keepHeld = false;

  /**
   * The turn ended. `ok`: the held stickers go out, unless a sticker would be the only answer to a question.
   * An error or an interrupt drops them. The session's own final text is never posted: only `reply` calls
   * (and fushid's own lines) reach the chat, so a turn that sent nothing stays silent (live bug: a turn whose
   * only reply was an edit posted its private end-of-turn note as a new message).
   */
  async end(outcome: "ok" | "error" | "interrupted"): Promise<void> {
    if (this.#ended) return;
    const stickers = this.#stickers;
    this.#stickers = [];
    const held = this.#overCap;
    this.#overCap = undefined;
    this.#ended = true;
    if (held) await this.#sendOverCap(held, outcome);
    if (outcome !== "ok" || this.#interrupted) return;
    const answered = this.#messages - stickers.length > 0;
    if (stickers.length > 0 && !answered && this.info.question) return;
    const chat = this.#o.chat();
    if (!chat || isStopped(this.#o.db)) return;
    for (const sticker of stickers) {
      const refused = await this.#stickerRefused(sticker);
      if (refused) {
        this.#o.log?.(`session ${this.info.sessionId}: sticker not sent: ${refused}`);
        continue;
      }
      const r = await chat.send(
        this.info.chatId,
        { form: "sticker", sticker },
        {
          sessionId: this.info.sessionId,
          episodeId: this.info.episodeId,
          origin: "session",
          gapMs: this.#o.config().minGapMs,
          ...this.#target(false),
        },
      );
      if (!r.ok) this.#o.log?.(`session ${this.info.sessionId}: sticker not sent: ${r.reason}`);
      else this.#shown();
    }
  }

  // ---- internals ----

  /**
   * The message held past the limit goes out at the turn's end, once: after a turn that ended well, with an
   * error or on the time limit (it passed its checks; the result shouldn't be lost), never after the
   * owner's stop, a kill or close, or FUSHI's stop or shutdown (owner decision 2026-11-17). Audited
   * `reply.held`.
   */
  async #sendOverCap(m: NewMessage, outcome: "ok" | "error" | "interrupted"): Promise<void> {
    const row = getSession(this.#o.db, this.info.sessionId);
    const dropped =
      (outcome === "interrupted" || this.#interrupted) && !this.#keepHeld
        ? "interrupted"
        : isStopped(this.#o.db)
          ? "FUSHI stopped"
          : row && (row.status === "stopped" || row.status === "closed")
            ? `session ${row.status}`
            : undefined;
    const chat = this.#o.chat();
    const audit = (decision: string, reason?: string, messageId?: string) =>
      this.#o.audit.write({
        actor: this.info.sessionId,
        kind: "reply.held",
        decision,
        ...(reason ? { reason } : {}),
        refs: { chatId: this.info.chatId, limit: this.limit, ...(messageId ? { messageId } : {}) },
      });
    if (dropped || !chat) {
      audit("dropped", dropped ?? "no chat adapter");
      return;
    }
    const group = this.style === "compact";
    const askers = this.info.askers ?? (this.info.asker ? [this.info.asker] : []);
    const mention = group && m.form === "text" && askers.length > 0 && chat.capabilities()?.mentions;
    const r = await chat.send(this.info.chatId, mention ? { ...m, mention: askers } : m, {
      sessionId: this.info.sessionId,
      episodeId: this.info.episodeId,
      origin: "session",
      gapMs: this.#o.config().minGapMs,
      ...this.#target(group),
      ...this.#origin(),
    });
    if (!r.ok) {
      audit("failed", r.reason);
      this.#o.log?.(`session ${this.info.sessionId}: held reply not sent: ${r.reason}`);
      return;
    }
    audit("sent", undefined, r.messageId);
    this.#sent.set(r.messageId, { form: m.form, edits: 0, at: this.#now() });
    this.#last = r.messageId;
    this.#shown(r.messageId);
    if (m.form === "text") this.lastText = m.text;
  }

  /** Holds `m` past the limit (checked already), replacing any message held before. */
  #holdOverCap(m: NewMessage): ReplyOutcome {
    this.#overCap = m;
    return {
      ok: true,
      held: true,
      note: `held: you've used this turn's ${this.limit} messages; your latest message goes out when the turn ends`,
    };
  }

  #refusedNow(): string | undefined {
    if (this.#ended) return "no turn is running";
    if (this.#interrupted) return "the turn was stopped";
    if (isStopped(this.#o.db)) return "FUSHI is stopped";
    const row = getSession(this.#o.db, this.info.sessionId);
    if (row && (row.status === "stopped" || row.status === "closed")) return "this session was stopped";
    return undefined;
  }

  /**
   * Whether this turn's sends answer the owner's explicit instruction: its last message is the verified
   * owner's own (`ownerInstruction`, set by the session manager from the ACL decision, never an alert). The
   * only sends a `post_only` group takes (the owner's `post_to_group`, replies to the owner's @mention there).
   */
  /**
   * Where a send in the turn's chat goes: a quote-reply of the turn's last message in a group, a reply in
   * the thread of a thread conversation of the owner's DM, else just into the chat.
   */
  #target(group: boolean): { replyTo?: string; inThread?: true } {
    const th = this.info.thread;
    if (th) {
      const to = (th.toLatest ? this.info.replyTo : undefined) ?? th.root();
      if (to) return { replyTo: to, inThread: true };
      return {};
    }
    const to = this.info.replyTo;
    return group && to ? { replyTo: to } : {};
  }

  /**
   * Where the turn's progress card goes: its thread, if the turn's sends go in one the platform hasn't
   * refused, else the chat itself (sends are sent for the thread anyway: the outbox labels them in the chat).
   */
  threadTarget(): { replyTo?: string; inThread?: true } {
    return this.info.thread && this.info.thread.threadless?.() !== true ? this.#target(false) : {};
  }

  #origin(): { ownerInstructed?: boolean } {
    if (this.info.ownerInstruction === true) return { ownerInstructed: this.info.ownerInstruction };
    // T13: a job or follow-up the owner set up counts as the owner's instruction for its own chat.
    if (this.info.scheduled?.ownerSetUp === true) return { ownerInstructed: this.info.scheduled.ownerSetUp };
    return {};
  }

  #holding(): boolean {
    return this.info.scheduled?.hold === true;
  }

  /**
   * How a job run's held reply goes out once the run ended well (the scheduler calls it): the same chat,
   * origin and gap as a reply, the membership check again at the send.
   */
  async release(m: HeldReply): Promise<{ ok: true; messageId: string } | { ok: false; reason: string }> {
    const chat = this.#o.chat();
    if (!chat) return { ok: false, reason: "no chat adapter is connected" };
    const r = await chat.send(this.info.chatId, m, {
      sessionId: this.info.sessionId,
      episodeId: this.info.episodeId,
      origin: "session",
      gapMs: this.#o.config().minGapMs,
      ...this.#target(false),
      ...this.#origin(),
    });
    if (r.ok && m.form === "text") this.lastText = m.text;
    return r;
  }

  /** Sends a message that answers in the turn's chat, inside the progress card's split (`segments`). */
  async #answer<T>(send: () => Promise<T>): Promise<T> {
    const s = this.segments;
    if (!s) return send();
    try {
      await s.before();
    } catch (err) {
      this.#o.log?.(`session ${this.info.sessionId}: progress card not split: ${(err as Error).message}`);
    }
    try {
      return await send();
    } finally {
      try {
        s.after();
      } catch {}
    }
  }

  #maxRewrites(): number {
    return this.#o.config().maxRewrites;
  }

  /** The group reply checks (the DM→group checks in an owner session) on any text: T11's group-safe entries. */
  checkGroupSafe(text: string): CheckResult {
    return this.#check(text);
  }

  /** The running adapter's extra links (`extraLinks`), bound to it; the core's finder works without them. */
  #extraLinks(): ((text: string) => readonly string[]) | undefined {
    const p = this.#o.platform?.();
    return p?.extraLinks ? (t) => p.extraLinks?.(t) ?? [] : undefined;
  }

  /** The group checks for a text going to `chatId` (relaxed where the chat allows user-level data). */
  #check(text: string, chatId?: string): CheckResult {
    const c = this.#o.config();
    const p = this.#o.platform?.();
    const ctx = {
      read: this.#o.reads.has(this.info.sessionId),
      overlapLines: c.overlapLines,
      overlapMinChars: c.overlapMinChars,
      identifiers: this.#o.identifiers(),
      secrets: this.#o.secrets(),
      ...(p?.extraCodeLines ? { extraCodeLines: (t: string) => p.extraCodeLines?.(t) ?? [] } : {}),
    };
    if (chatId === undefined || this.#o.userLevel?.(chatId) !== true) return checkGroupText(text, ctx);
    const r = checkGroupText(text, { ...ctx, userLevel: true });
    if (r.ok) {
      const strict = checkGroupText(text, ctx);
      this.#o.audit.write({
        actor: this.info.sessionId,
        kind: "reply.user_level",
        decision: "allowed",
        refs: {
          chatId,
          ...(strict.ok ? {} : { wouldBlock: strict.check, ...(strict.line ? { line: strict.line } : {}) }),
        },
      });
    }
    return r;
  }

  /**
   * `session_note`'s `now`, the one line of the model's own text a progress card shows (in the owner's DM
   * only): the checks a DM reply gets (alert cards' persons) and known secret values. A blocked line is
   * audited `note.blocked` (the check and line, never the text).
   */
  checkNow(text: string): CheckResult {
    const person = this.#personCheck(text);
    const r = person.ok ? secretCheck(text, this.#o.secrets()) : person;
    if (!r.ok)
      this.#o.audit.write({
        actor: this.info.sessionId,
        kind: "note.blocked",
        decision: "blocked",
        reason: r.check,
        refs: { chatId: this.info.chatId, ...(r.line !== undefined ? { line: r.line } : {}) },
      });
    return r;
  }

  /** T14 Q8: alert cards' person-field values, in every reply and post. */
  #personCheck(text: string): CheckResult {
    const persons = this.#o.alertPersons?.();
    return persons ? alertPersonCheck(text, persons) : { ok: true };
  }

  #textOf(m: NewMessage): string {
    return joinedText(m);
  }

  async #new(m: NewMessage): Promise<ReplyOutcome> {
    if (this.#done)
      return {
        ok: false,
        reason: "this turn's answer was replaced by a fallback note; don't reply again this turn",
      };
    const over = this.#messages >= this.limit;
    // Past the limit: held in the owner's DM and coding sessions; refused as before in a group (owner
    // decision 2026-11-17) and in a job run (its replies are held for the scheduler anyway).
    if (over && (this.#holding() || this.style === "compact")) {
      const last = this.#editTarget("last");
      const hint =
        last && this.#noticeable(last.messageId, last.at)
          ? '; edit your last message instead (edit: "last")'
          : "";
      return { ok: false, reason: `at most ${this.limit} messages a turn here${hint}` };
    }
    const group = this.style === "compact";
    if (group) {
      const check = this.#check(this.#textOf(m), this.info.chatId);
      if (!check.ok) return this.#blocked(check);
    }
    {
      const check = this.#personCheck(this.#textOf(m));
      if (!check.ok) return this.#blocked(check);
    }
    if (over) return this.#holdOverCap(m);
    if (this.#holding()) {
      this.#messages++;
      this.held.push(m);
      if (m.form === "text") this.lastText = m.text;
      return {
        ok: true,
        note: `held (held-${this.held.length}): it is posted when the run ends, if the run's result changed or the job posts every run`,
        messageId: `held-${this.held.length}`,
      };
    }
    const chat = this.#o.chat();
    if (!chat) return { ok: false, reason: "no chat adapter is connected" };
    const caps = chat.capabilities();
    const askers = this.info.askers ?? (this.info.asker ? [this.info.asker] : []);
    const mention = group && m.form === "text" && askers.length > 0 && caps?.mentions ? askers : undefined;
    this.#messages++;
    const message: OutboundMessage = m.form === "text" && mention ? { ...m, mention } : m;
    const r = await this.#answer(() =>
      chat.send(this.info.chatId, message, {
        sessionId: this.info.sessionId,
        episodeId: this.info.episodeId,
        origin: "session",
        gapMs: this.#o.config().minGapMs,
        ...this.#target(group),
        ...this.#origin(),
      }),
    );
    if (!r.ok) {
      this.#messages--;
      return { ok: false, reason: r.reason };
    }
    this.#sent.set(r.messageId, { form: m.form, edits: 0, at: this.#now() });
    this.#last = r.messageId;
    this.#shown(r.messageId);
    if (m.form === "text") this.lastText = m.text;
    return { ok: true, note: `sent (message ${r.messageId})`, messageId: r.messageId };
  }

  async #edit(target: string, m: NewMessage): Promise<ReplyOutcome> {
    if (this.#done)
      return {
        ok: false,
        reason: "this turn's answer was replaced by a fallback note; don't reply again this turn",
      };
    if (this.#holding()) return this.#editHeld(target, m);
    // The message held past the limit is the session's last one: an edit of "last" replaces it.
    if (this.#overCap && target === "last") return this.#new(m);
    const chat = this.#o.chat();
    if (!chat) return { ok: false, reason: "no chat adapter is connected" };
    const caps = chat.capabilities();
    if (!caps || caps.editInPlace === false)
      return { ok: false, reason: "messages can't be edited in this chat" };
    const found = this.#editTarget(target);
    if (!found) return { ok: false, reason: 'edit only a message this thread sent in this chat (or "last")' };
    // An edit is seen only on the chat's newest message or one just sent; others change unnoticed (live: a
    // coding plan rewritten three times, 20 minutes up the chat), so that goes out as a new message.
    if (!this.#noticeable(found.messageId, found.at)) {
      const r = await this.#new(m);
      // Past the limit it is held like any new message (the edit would have gone out as one).
      return r.ok && !r.held
        ? {
            ...r,
            note: `${r.note}; sent as a new message: the one you meant to edit is no longer the newest in the chat, so an edit wouldn't be seen`,
          }
        : r;
    }
    if (found.form !== m.form)
      return { ok: false, reason: `that message is ${found.form}: edit it as ${found.form}` };
    const cap = caps.editInPlace.maxEdits;
    if (cap !== null && found.edits >= cap)
      return {
        ok: false,
        reason: `that message was edited ${found.edits} times, the platform's limit; send a new one`,
      };
    if (this.style === "compact") {
      const check = this.#check(this.#textOf(m), this.info.chatId);
      if (!check.ok) return this.#blocked(check);
    }
    {
      const check = this.#personCheck(this.#textOf(m));
      if (!check.ok) return this.#blocked(check);
    }
    const ok = await chat.edit(this.info.chatId, found.messageId, m, this.#origin());
    if (!ok) return { ok: false, reason: "the chat refused the edit" };
    this.#shown(found.messageId);
    const mine = this.#sent.get(found.messageId);
    if (mine) mine.edits++;
    else
      this.#sent.set(found.messageId, {
        form: m.form,
        edits: found.edits + 1,
        ...(found.at ? { at: found.at } : {}),
      });
    if (m.form === "text") this.lastText = m.text;
    return { ok: true, note: `edited (message ${found.messageId})`, messageId: found.messageId };
  }

  /** A job run edits one of its held replies (`last`, or `held-<n>`), checked again. */
  #editHeld(target: string, m: NewMessage): ReplyOutcome | Promise<ReplyOutcome> {
    const n = target === "last" ? this.held.length : Number(/^held-(\d+)$/.exec(target)?.[1] ?? Number.NaN);
    const at = n - 1;
    const old = this.held[at];
    if (!old) return { ok: false, reason: 'edit one of this run\'s held replies: "last" or held-<n>' };
    if (old.form !== m.form)
      return { ok: false, reason: `that reply is ${old.form}: edit it as ${old.form}` };
    if (this.style === "compact") {
      const check = this.#check(this.#textOf(m), this.info.chatId);
      if (!check.ok) return this.#blocked(check);
    }
    this.held[at] = m;
    if (m.form === "text") this.lastText = m.text;
    return { ok: true, note: `edited the held reply held-${n}`, messageId: `held-${n}` };
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  /** Whether people would notice an edit of this message: it's the chat's newest, or sent minutes ago. */
  #noticeable(messageId: string, at: Date | undefined): boolean {
    const newest = latestChatMessageId(this.#o.db, this.info.chatId);
    if (newest === undefined || newest === messageId || at === undefined) return true;
    return this.#now().getTime() - at.getTime() <= EDIT_NOTICED_MS;
  }

  /** A message this thread may edit, with when it was sent (this turn's own record, else the outbox's). */
  #editTarget(target: string): { messageId: string; form: string; edits: number; at?: Date } | undefined {
    const db = this.#o.db;
    if (target === "last") {
      if (this.#last) {
        const m = this.#sent.get(this.#last);
        if (m) return { messageId: this.#last, form: m.form, edits: m.edits, ...(m.at ? { at: m.at } : {}) };
      }
      const row = lastSentOfEpisode(db, this.info.episodeId, this.info.chatId);
      return row?.sentRef
        ? { messageId: row.sentRef, form: row.kind, edits: row.edits, at: new Date(row.createdAt) }
        : undefined;
    }
    const mine = this.#sent.get(target);
    if (mine)
      return { messageId: target, form: mine.form, edits: mine.edits, ...(mine.at ? { at: mine.at } : {}) };
    const row = outboxSentMessage(db, this.info.chatId, target);
    if (row?.origin !== "session" || row.episodeId !== this.info.episodeId) return undefined;
    if (row.kind !== "text" && row.kind !== "details") return undefined;
    return { messageId: target, form: row.kind, edits: row.edits, at: new Date(row.createdAt) };
  }

  async #react(req: ReplyRequest): Promise<ReplyOutcome> {
    if (this.info.voiceOff) return { ok: false, reason: "the owner turned the voice off: no reactions" };
    const emoji = req.emoji ?? "";
    if (!REACTIONS.has(emoji))
      return { ok: false, reason: `unknown reaction; use one of ${[...REACTIONS].join(", ")}` };
    if (this.info.dial === "serious" && !SERIOUS_REACTIONS.has(emoji as ReactEmoji))
      return { ok: false, reason: "a serious context: only agree (👍) and thanks (🙏)" };
    if (this.#reactions >= REACTIONS_PER_TURN[this.style])
      return { ok: false, reason: `at most ${REACTIONS_PER_TURN[this.style]} reactions a turn here` };
    const on = req.on ?? this.info.replyTo;
    if (!on) return { ok: false, reason: "no message to react to" };
    const chat = this.#o.chat();
    if (!chat) return { ok: false, reason: "no chat adapter is connected" };
    this.#reactions++;
    const r = await chat.send(
      this.info.chatId,
      { form: "react", on, emoji: emoji as ReactEmoji },
      {
        sessionId: this.info.sessionId,
        episodeId: this.info.episodeId,
        origin: "session",
        ...this.#origin(),
      },
    );
    if (!r.ok) {
      this.#reactions--;
      return { ok: false, reason: r.reason };
    }
    this.#shown();
    return { ok: true, note: "reacted" };
  }

  /** The send rule's answer for one sticker into this turn's chat; a failing check refuses. */
  async #stickerRefused(ref: string): Promise<string | undefined> {
    const rule = this.#o.stickerRefusal;
    if (!rule) return undefined;
    try {
      return await rule(ref, this.info.chatId);
    } catch {
      return "the sticker rule couldn't be checked";
    }
  }

  async #sticker(req: ReplyRequest): Promise<ReplyOutcome> {
    if (this.style === "compact") return { ok: false, reason: "stickers aren't sent in groups" };
    if (this.info.dial === "serious") return { ok: false, reason: "a serious context: no stickers" };
    if (this.info.voiceOff) return { ok: false, reason: "the owner turned the voice off: no stickers" };
    if (this.#o.stickersOff?.()) return { ok: false, reason: "the owner turned stickers off" };
    const ref = req.sticker ?? "";
    if (ref === "" || (this.#o.stickerKnown && !this.#o.stickerKnown(ref)))
      return { ok: false, reason: "that sticker isn't in the sticker library" };
    if (this.#stickers.length >= STICKERS_PER_TURN) return { ok: false, reason: "one sticker a turn" };
    if (this.#messages >= this.limit)
      return { ok: false, reason: `at most ${this.limit} messages a turn here` };
    const refused = await this.#stickerRefused(ref);
    if (refused) return { ok: false, reason: refused };
    // The turn may have ended or the limits filled while the rule was checked.
    const again = this.#refusedNow();
    if (again) return { ok: false, reason: again };
    if (this.#stickers.length >= STICKERS_PER_TURN) return { ok: false, reason: "one sticker a turn" };
    if (this.#messages >= this.limit)
      return { ok: false, reason: `at most ${this.limit} messages a turn here` };
    this.#messages++;
    this.#stickers.push(ref);
    return { ok: true, note: "sticker held: it goes out when the turn ends well" };
  }

  async #blocked(check: Extract<CheckResult, { ok: false }>): Promise<ReplyOutcome> {
    this.#blocks++;
    this.#audit(check, "reply", this.#blocks, this.info.chatId);
    const max = this.#maxRewrites();
    if (this.#blocks <= max)
      return {
        ok: false,
        reason: `blocked (${check.check}): ${check.reason}, then call \`mcp__fushi__reply\` again (rewrite ${this.#blocks} of ${max})`,
      };
    this.#done = true;
    // The fallback note is the turn's last word: a message held past the limit doesn't follow it.
    this.#overCap = undefined;
    if (this.#holding()) {
      // A job run: nothing of it goes out; the scheduler records the run failed and tells the owner.
      this.heldBlocked = true;
      this.held.length = 0;
      return {
        ok: false,
        reason: `blocked ${this.#blocks} times: nothing of this run will be posted; don't reply again`,
      };
    }
    await this.#answer(() =>
      this.line(fixedText("replyFallback"), {
        ...(this.info.replyTo ? { replyTo: this.info.replyTo } : {}),
        ...(this.info.asker ? { mention: this.info.asker } : {}),
      }),
    );
    return {
      ok: false,
      reason: `blocked ${this.#blocks} times: fushid sent a fallback note to the asker; don't reply again this turn`,
    };
  }

  #audit(
    check: Extract<CheckResult, { ok: false }>,
    what: "reply" | "post",
    n: number,
    chatId: string,
  ): void {
    this.#o.audit.write({
      actor: this.info.sessionId,
      kind: `${what}.blocked`,
      decision: "blocked",
      reason: check.check,
      refs: { chatId, ...(check.line !== undefined ? { line: check.line } : {}), attempt: n },
    });
  }
}

type NewMessage = SentText;

function plainReason(c: Extract<CheckResult, { ok: false }>): string {
  switch (c.check) {
    case "code_block":
      return "it kept holding a code block.";
    case "overlap":
      return "it kept quoting code the session read.";
    case "identifier":
      return "it kept holding a person-identifying value.";
    case "secret":
      return "it kept holding a known secret value.";
    case "alert_person":
      return "it kept naming a person from an alert card.";
  }
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** A refusal names at most this many links, each cut to HELD_WORD_MAX characters. */
const HELD_WORDS_SHOWN = 5;
const HELD_WORD_MAX = 200;

/**
 * The words of `before` that holding its links changed (`after`): the links a post would carry defanged, as
 * the session wrote them, for its refusal. Each once, without the punctuation around it.
 */
function heldWords(before: string, after: string): string[] {
  const kept = new Set(after.split(/\s+/));
  const out = new Set<string>();
  for (const w of before.split(/\s+/)) {
    if (w === "" || kept.has(w)) continue;
    const t = w.replace(/^[(<"'`[]+|[)>"'`\].,;:!?]+$/g, "");
    if (t !== "") out.add(t.length > HELD_WORD_MAX ? `${t.slice(0, HELD_WORD_MAX - 1)}…` : t);
  }
  return [...out];
}

/**
 * Why a post with a link FUSHI would defang is refused before its card (owner decision 2026-12-15), in
 * FUSHI's words, naming the links (`heldWords`).
 */
export function unknownLinksReason(words: readonly string[]): string {
  const one = words.length <= 1;
  const shown = words
    .slice(0, HELD_WORDS_SHOWN)
    .map((w) => `"${w}"`)
    .join(", ");
  const more = words.length > HELD_WORDS_SHOWN ? ` and ${words.length - HELD_WORDS_SHOWN} more` : "";
  const what = words.length === 0 ? "a link or host name in it" : `${shown}${more}`;
  return `not posted, and nothing went to the owner's card: ${what} ${one ? "is not a link" : "are not links"} you or a tool confirmed in this conversation, nor already said in that group, and a group post never carries a defanged link. Ask the owner to paste ${one ? "it" : "them"} here, then post again`;
}
