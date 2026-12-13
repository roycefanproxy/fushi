// The Linker (T11, walkthrough docs/m0/walkthroughs/topics.md): the only code that creates a topic, links a
// chat to one, merges or relates topics. No model decides any of it, and no session tool does it on its own:
// a topic starts from a key two allowlisted groups share (never from the owner's DM alone), an incident room
// an alert source shares, the verified owner's words, or the owner's tap on a card a session suggested.
// Everything in one chat stays chat, however long. Groups are never told about links, merges or relations; only the
// owner's DM is. Statuses never cascade, nothing is ever deleted automatically, and an owner's unlink sticks.
//
// The router calls `prepare` before it places a message (so the turn that causes a link already carries the
// topic), `routed` after, `alertOnly` for alerts it only records, `share` for an alert source's shared group
// and `ownerLine` for the owner's topic lines in the DM. Sessions reach it through the topic tools; the
// owner's commands (`/fushi topics`), card clicks and the setup card's Allow (pending shares) too.
import { randomBytes } from "node:crypto";
import { issueCardToken } from "../adapter/cards.ts";
import type { CardButton, OutboundMessage } from "../adapter/contract.ts";
import type { ChatOut, SendOutcome } from "../adapter/membership.ts";
import { sendOwnerCard, sentCard } from "../adapter/owner-card.ts";
import type { AuditLog } from "../audit/index.ts";
import type { Acl, PersonaConfig } from "../config/schema.ts";
import {
  type Anchor,
  chatMessage,
  type Db,
  episodesWithAnchors,
  getEpisode,
  getGroup,
  openSessionOfEpisode,
} from "../registry/index.ts";
import { offers, othersAsk, profileDef, type SessionProfile } from "../sessions/profile-registry.ts";
import { Serial } from "../util/serial.ts";
import {
  type AlertKeys,
  DEFAULT_WINDOW_MS,
  NON_LINKING_KINDS,
  PROJECT_KINDS,
  ruleAnchor,
  type TopicPolicy,
} from "./policy.ts";
import {
  activeMergeOf,
  addLabel,
  addPendingShare,
  addRelation,
  addTopicKey,
  appendEntry,
  type CreatedVia,
  cardsOfEpisode,
  cardsSince,
  chatEpisodesOfTopic,
  chatEpisodesWithKey,
  countEntries,
  decideCard,
  deleteTopic,
  dropPendingShare,
  type EntryClass,
  type EntryRow,
  entryMark,
  episodeTopic,
  expireCard,
  expiredCards,
  finalTopic,
  getCard,
  getTopic,
  insertCard,
  insertTopic,
  isLive,
  linkChat,
  listTopics,
  mergedFamily,
  mergeTopics,
  nextTopicId,
  noticeOf,
  otherEpisodesWithKey,
  pendingSharesOf,
  prunePendingShares,
  type Relation,
  readEntries,
  recordNotice,
  relationsOf,
  relationText,
  relinkArchived,
  removeLabel,
  removeRelations,
  renameTopic,
  roomTopic,
  setArchived,
  setCardMessage,
  setEpisodeTopic,
  setNudged,
  setTopicStatus,
  type TopicCardRow,
  type TopicKind,
  type TopicMarkContext,
  type TopicRow,
  type TopicStatus,
  titleMark,
  topicChat,
  topicChats,
  topicKeys,
  topicMark,
  topicsHoldingKey,
  topicsNamedByBriefs,
  touchTopicRow,
  unlinkChat,
  unmergeTopics,
} from "./store.ts";

export type TopicsConfig = PersonaConfig["topics"];

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Suggestion and Merge-or-Relate cards stop working after this long. */
export const SUGGESTION_TTL_MS = 3 * DAY_MS;
export const NUDGE_TTL_MS = 7 * DAY_MS;
export const DELETE_TTL_MS = 10 * 60 * 1000;
/** Entries one session may add in one turn. */
export const ENTRIES_PER_TURN = 10;
/** At most this many link candidates on a card. */
export const LINK_CANDIDATES = 3;
/** An incident room's cut rule matches an alert's rule it begins only when at least this long (its anchor). */
const MIN_RULE_PREFIX = "rule:".length + 8;

/** One message as the Linker sees it. Internal IDs only. */
export interface TopicMessage {
  chatId: string;
  chatKind: "dm" | "group";
  sender: string;
  senderIsOwner: boolean;
  alert: boolean;
  messageId?: string;
  text: string;
  /** Its exact IDs and, for an alert, its incident keys and rule anchor. */
  anchors: readonly Anchor[];
  alertInfo?: AlertKeys;
  at: Date;
}

/** What `prepare` found, for `routed`. */
export interface TopicPrep {
  topicId?: string;
  /** The keys that matched the topic. */
  keys: Anchor[];
  /** A note for the DM session: a key one group has, which the DM never turns into a topic. */
  dmNote?: string;
}

/** What a topic tool knows of the session calling it. */
export interface TopicToolCtx {
  sessionId: string;
  chatId: string;
  episodeId: string;
  profile: SessionProfile;
  /** The running turn's last message is the verified owner's own, in the owner's DM. */
  ownerInDm: boolean;
  /** That message's text (the intent checks read it). */
  text: string;
  /** The group reply checks (group sessions) or the DM→group checks (owner sessions) on a text. */
  checkGroupSafe?: (text: string) => { ok: true } | { ok: false; reason: string };
  /** The running turn, for the per-turn entry cap. */
  turn?: object;
  /**
   * The session read outside content (the Rule of Two, safeguards §2.5): an owner session's group-safe entry
   * is a channel out, refused with `outsideRefusal`.
   */
  outside?: boolean;
  /** The refusal's words for a marked owner session's group-safe entry. */
  outsideRefusal?: string;
  /**
   * The session's mark now, kept with what it writes (safeguards §4): its first source, or "" when clean.
   * Undefined: not known (the entry's reader then goes by the session's mark at the read).
   */
  mark?: string;
}

export type ToolAnswer =
  /** `marks`: why what the answer shows is outside content (safeguards §4); the session takes them. */
  { ok: true; text: string; marks?: string[] } | { ok: false; reason: string };

export interface TopicLinkerOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  acl: () => Acl;
  config: () => TopicsConfig;
  /** Days an episode of another chat may have been closed and still share a key (routing.episodeIdleDays). */
  episodeIdleDays?: () => number;
  policy: TopicPolicy;
  /** The owner's DM: notices and cards (OwnerDm). */
  owner?: {
    send(message: OutboundMessage): Promise<SendOutcome>;
    sendCard(build: (chatId: string) => OutboundMessage): Promise<SendOutcome>;
  };
  /** Edits a decided card. */
  out?: Pick<ChatOut, "edit">;
  sessions?: { addNote(sessionId: string, note: string): void };
  chatName?: (chatId: string) => string | undefined;
  now?: () => Date;
  newId?: () => string;
  log?: (message: string) => void;
}

const LINK_INTENT =
  /\b(?:same\s+(?:issue|incident|problem|thing|bug|outage|one)\s+as|link\s+(?:this|it|them|these|that)(?:\s+up)?\s+(?:to|with)|(?:this|it)\s+is\s+part\s+of|is\s+the\s+same\s+as)\b|同一个问题|关联到/iu;
const UNLINK_INTENT = /\b(?:not\s+related|unlink)\b|不相关|取消关联/iu;
const RELATE_INTENT =
  /\b(?:caused\s+by|caused|follow-?up\s+(?:of|to)|part\s+of|related\s+to|relate)\b|导致|相关/iu;
const TOPIC_REQUEST =
  /^(?:(?:please|pls|can\s+you|could\s+you|let'?s)\s+)?(?:track|keep\s+track\s+of|make|start|open)\s+(?:this|it)?\s*(?:a\s+)?(?:topic|as\s+an?\s+(topic|incident|project))(?:\s+for\s+(?:this|it))?(?:\s*[:,.!;-]+\s*|\s+|$)(.*)$/isu;
const TOPIC_REQUEST_ALT =
  /^(?:(?:please|pls)\s+)?(?:make|start|open)\s+(?:this\s+)?(?:a\s+)?(topic|incident|project)(?:\s+for\s+(?:this|it))?(?:\s*[:,.!;-]+\s*|\s+|$)(.*)$/isu;
const TOPIC_REQUEST_ZH =
  /^(?:请|帮我)?把?(?:这个|这件事)?(?:记成|作为|建|开)(?:一个)?(话题|事故|项目)[\s:：,，。]*(.*)$/su;

/**
 * The verified owner's request for a topic ("track this as a topic: …", "make this a topic", "track this as
 * an incident"): the kind asked for (or undefined) and the words after it; undefined when it is none.
 */
export function topicRequest(text: string): { kind?: TopicKind; words: string } | undefined {
  const t = text.trim();
  const m = TOPIC_REQUEST.exec(t);
  const word = (w: string | undefined): TopicKind | undefined =>
    w === "incident" || w === "事故" ? "incident" : w === "project" || w === "项目" ? "project" : undefined;
  const words = (w: string | undefined) => (w ?? "").replace(/[\s.!?。！？]+$/u, "").trim();
  if (m) {
    const k = word(m[1]?.toLowerCase());
    return { ...(k ? { kind: k } : {}), words: words(m[2]) };
  }
  const a = TOPIC_REQUEST_ALT.exec(t);
  if (a) {
    const k = word(a[1]?.toLowerCase());
    return { ...(k ? { kind: k } : {}), words: words(a[2]) };
  }
  const z = TOPIC_REQUEST_ZH.exec(t);
  if (z) {
    const k = word(z[1]);
    return { ...(k ? { kind: k } : {}), words: words(z[2]) };
  }
  return undefined;
}

export const linkIntent = (text: string) => LINK_INTENT.test(text);
export const unlinkIntent = (text: string) => UNLINK_INTENT.test(text);
export const relateIntent = (text: string) => RELATE_INTENT.test(text);

const ID = "([TP]\\d{1,6})";
const LINES: Array<{ re: RegExp; run: (m: RegExpExecArray) => OwnerLine }> = [
  {
    re: new RegExp(`^merge\\s+${ID}\\s+(?:and|&|with|into)\\s+${ID}$`, "i"),
    run: (m) => ({ op: "merge", a: m[1], b: m[2] }),
  },
  { re: new RegExp(`^unmerge\\s+${ID}$`, "i"), run: (m) => ({ op: "unmerge", a: m[1] }) },
  {
    re: new RegExp(`^${ID}\\s+(?:was\\s+|is\\s+)?caused\\s+by\\s+${ID}$`, "i"),
    run: (m) => ({ op: "relate", a: m[1], b: m[2], relation: "caused_by" }),
  },
  {
    re: new RegExp(`^${ID}\\s+caused\\s+${ID}$`, "i"),
    run: (m) => ({ op: "relate", a: m[2], b: m[1], relation: "caused_by" }),
  },
  {
    re: new RegExp(`^${ID}\\s+is\\s+a\\s+follow-?up\\s+(?:of|to)\\s+${ID}$`, "i"),
    run: (m) => ({ op: "relate", a: m[1], b: m[2], relation: "follow_up_of" }),
  },
  {
    re: new RegExp(`^${ID}\\s+is\\s+part\\s+of\\s+${ID}$`, "i"),
    run: (m) => ({ op: "relate", a: m[1], b: m[2], relation: "part_of" }),
  },
  {
    re: new RegExp(`^relate\\s+${ID}\\s+(?:and|to|with)\\s+${ID}$`, "i"),
    run: (m) => ({ op: "relate", a: m[1], b: m[2], relation: "related" }),
  },
  {
    re: new RegExp(`^unrelate\\s+${ID}\\s+(?:and|from|with)\\s+${ID}$`, "i"),
    run: (m) => ({ op: "unrelate", a: m[1], b: m[2] }),
  },
  { re: new RegExp(`^archive\\s+${ID}$`, "i"), run: (m) => ({ op: "archive", a: m[1] }) },
  { re: new RegExp(`^reopen\\s+${ID}$`, "i"), run: (m) => ({ op: "reopen", a: m[1] }) },
  { re: new RegExp(`^delete\\s+${ID}$`, "i"), run: (m) => ({ op: "delete", a: m[1] }) },
  {
    re: new RegExp(`^rename\\s+${ID}\\s*[:\\s]\\s*(.+)$`, "i"),
    run: (m) => ({ op: "rename", a: m[1], title: m[2] }),
  },
];

type OwnerLine =
  | { op: "merge" | "unrelate"; a: string | undefined; b: string | undefined }
  | { op: "relate"; a: string | undefined; b: string | undefined; relation: Relation }
  | { op: "unmerge" | "archive" | "reopen" | "delete"; a: string | undefined }
  | { op: "rename"; a: string | undefined; title: string | undefined };

/** The owner's topic line in the DM ("merge T3 and T7", "archive T3"), or undefined. Exact forms only. */
export function parseOwnerLine(text: string): OwnerLine | undefined {
  const t = text.trim().replace(/[.!。]+$/u, "");
  for (const l of LINES) {
    const m = l.re.exec(t);
    if (m) return l.run(m);
  }
  return undefined;
}

const upper = (id: string | undefined) => (id ?? "").toUpperCase();
const kindName = (k: TopicKind) => (k === "incident" ? "Incident" : "Project");
const STOP = new Set(
  "the a an and or of in on at to is it this that we was were be for with about from issue thing yesterday today other another group chat discussed same".split(
    " ",
  ),
);

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3 && !STOP.has(w)),
  );
}

export class TopicLinker {
  readonly #o: TopicLinkerOptions;
  readonly #now: () => Date;
  readonly #serial = new Serial();
  #capNoticeAt = 0;
  /** `/fushi topics` numbering: the last list's topic IDs. */
  #list: string[] = [];
  /** `topics_list` aliases per session. */
  readonly #aliases = new Map<string, Map<string, { kind: "topic" | "episode"; id: string }>>();
  /** When each session last read its topic (the turn note's new-entry count). */
  readonly #lastRead = new Map<string, string>();
  readonly #perTurn = new WeakMap<object, number>();

  constructor(o: TopicLinkerOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  /** Waits until the owner's notices and cards queued so far are out (tests). */
  async idle(): Promise<void> {
    let c: Promise<void>;
    do {
      c = this.#serial.idle();
      await c;
    } while (c !== this.#serial.idle());
  }

  // ─── messages ──────────────────────────────────────────────────────────────

  /**
   * Before routing: a key this message carries links its chat to the live topic holding it, or (in a group,
   * never the owner's DM) makes a topic when another allowlisted group's episode holds it. This chat's open
   * episodes holding the key join the topic, so the turn the message starts already carries it.
   */
  prepare(m: TopicMessage): TopicPrep {
    const db = this.#o.db;
    const now = m.at;
    const keys = m.anchors.filter((a) => !NON_LINKING_KINDS.has(a.kind));
    const rules = m.anchors.filter((a) => a.kind === "rule");
    let topic: TopicRow | undefined;
    let matched: Anchor[] = [];
    for (const k of keys) {
      const held = topicsHoldingKey(db, k.anchor, now);
      for (const t of held) {
        if (this.#join(t, m, k)) {
          topic = t;
          break;
        }
      }
      if (topic) {
        matched = [k];
        break;
      }
    }
    // A rule matches only inside a chat the topic is already linked to (the alert group that shared the room),
    // and only for a topic with no incident key of its own (a share that matched no alert, Q8): otherwise
    // the incident key decides (the same rule in another region is another incident).
    if (!topic)
      for (const r of rules) {
        const t = topicsHoldingKey(db, r.anchor, now).find((x) => {
          const link = topicChat(db, x.topicId, m.chatId);
          return (
            link !== undefined &&
            link.unlinkedAt === undefined &&
            topicKeys(db, x.topicId).every((k) => k.kind !== "incident")
          );
        });
        if (t) {
          topic = t;
          matched = [r];
          break;
        }
      }
    let dmNote: string | undefined;
    if (!topic && keys.length > 0) {
      const closedSince = new Date(now.getTime() - (this.#o.episodeIdleDays?.() ?? 7) * DAY_MS);
      for (const k of keys) {
        const others = otherEpisodesWithKey(db, k.anchor, m.chatId, now, closedSince).filter((o) =>
          this.#isGroup(o.chatId),
        );
        if (others.length === 0) continue;
        if (m.chatKind === "dm" || !this.#isGroup(m.chatId)) {
          // The DM never makes a topic (Q1): its session hears where else the key is discussed.
          const names = [...new Set(others.map((o) => this.#name(o.chatId)))].slice(0, 3);
          dmNote = `${keyWords(k)} is also being discussed in ${names.join(", ")}. The owner can say "track this as a topic" or link the chats to share what that chat found; you may offer it once.`;
          this.#audit("topic.not_created", "owner_dm", { chatId: m.chatId, anchor: k.anchor });
          break;
        }
        const madeLastHour = (
          db
            .prepare(
              "SELECT count(*) AS n FROM topics WHERE created_via IN ('key', 'share') AND created_at >= ?",
            )
            .get(new Date(now.getTime() - HOUR_MS).toISOString()) as { n: number }
        ).n;
        if (madeLastHour >= this.#o.config().autoPerHour) {
          this.#audit("topic.refused", "cap", { chatId: m.chatId, anchor: k.anchor });
          if (now.getTime() - this.#capNoticeAt >= HOUR_MS) {
            this.#capNoticeAt = now.getTime();
            const chats = [...new Set([others[0]?.chatId as string, m.chatId])].map(
              (c) => `"${this.#name(c)}"`,
            );
            this.#say(
              `${keyWords(k)} came up in ${chats.join(" and ")}, but ${madeLastHour} topics were made from shared IDs this hour, so I didn't make another. Say "track this as a topic" there if it needs one.`,
            );
          }
          break;
        }
        const kind: TopicKind = PROJECT_KINDS.has(k.kind) ? "project" : "incident";
        topic = this.#create({
          kind,
          title: k.kind === "incident" ? (m.alertInfo?.rule ?? keyWords(k)) : keyWords(k),
          anchorId: k.anchor,
          via: "key",
          at: now,
        });
        addTopicKey(db, topic.topicId, k, now);
        const linked = new Set<string>();
        for (const o of others) {
          if (!linked.has(o.chatId)) {
            linkChat(db, topic.topicId, o.chatId, "key", now);
            linked.add(o.chatId);
          }
          if (!o.topicId) this.#setEpisode(o.episodeId, topic.topicId);
        }
        linkChat(db, topic.topicId, m.chatId, "key", now);
        const chats = [...linked, m.chatId];
        this.#audit("topic.created", "key", { topicId: topic.topicId, kind, chatIds: chats });
        for (const c of chats) this.#audit("topic.linked", "key", { topicId: topic.topicId, chatId: c });
        const names = [...linked].map((c) => `"${this.#name(c)}"`).join(", ");
        this.#say(
          `New ${kind} ${topic.topicId} ${topic.title}: the same ID came up in ${names} and "${this.#name(m.chatId)}". Reply "not related" to this to unlink "${this.#name(m.chatId)}".`,
          { topicId: topic.topicId, kind: "link", ref: m.chatId },
        );
        matched = [k];
        break;
      }
    }
    if (topic) {
      for (const k of matched) {
        addTopicKey(db, topic.topicId, k, now);
        for (const e of chatEpisodesWithKey(db, m.chatId, k.anchor, now))
          if (!getEpisode(db, e)?.topicId) this.#setEpisode(e, topic.topicId);
      }
      touchTopicRow(db, topic.topicId, now);
    }
    return { ...(topic ? { topicId: topic.topicId } : {}), keys: matched, ...(dmNote ? { dmNote } : {}) };
  }

  /** After routing: the episode's topic (the one found, the chat's room, a key it holds), merges, statuses. */
  routed(m: TopicMessage, episodeId: string, prep: TopicPrep): void {
    const db = this.#o.db;
    const ep = getEpisode(db, episodeId);
    if (!ep) return;
    const current = ep.topicId ? finalTopic(db, ep.topicId) : undefined;
    let tid = isLive(current) ? current.topicId : undefined;
    // A conversation of the owner's DM (owner decision 2026-12-13) takes every message of its timeline: a key
    // appearing in one says nothing about what the conversation is about, so it joins no topic by a key (the
    // owner's "track this as a topic" still names it). Its session is told which topic the key belongs to.
    const conversation = ep.conversation !== undefined;
    if (!tid && conversation) {
      const s = prep.topicId ? openSessionOfEpisode(db, episodeId) : undefined;
      if (s && prep.topicId)
        this.#o.sessions?.addNote(
          s.sessionId,
          `this message names a key of topic ${prep.topicId}; this conversation isn't linked to it: read it with topic_read if it bears on this`,
        );
    } else if (!tid) {
      const want = prep.topicId ?? roomTopic(db, m.chatId)?.topicId;
      if (want) {
        this.#setEpisode(episodeId, want);
        tid = want;
      }
    } else if (prep.topicId && prep.topicId !== tid && !conversation)
      // A conversation of the owner's DM (owner decision 2026-12-13) takes every message of its timeline, so
      // a key of another topic in it says nothing about the two being one incident: no merge, no card.
      this.#sameIncident(tid, prep.topicId, prep.keys, m);
    if (prep.dmNote) {
      const s = openSessionOfEpisode(db, episodeId);
      if (s) this.#o.sessions?.addNote(s.sessionId, prep.dmNote);
    }
    const t = tid ? finalTopic(db, tid) : undefined;
    if (m.alert && t) this.#alertStatus(t, m, prep);
  }

  /** An alert in a group that doesn't triage it (a `mention` group): read as data for links and statuses. */
  alertOnly(m: TopicMessage): void {
    const prep = this.prepare(m);
    const t = prep.topicId ? finalTopic(this.#o.db, prep.topicId) : undefined;
    if (t) this.#alertStatus(t, m, prep);
  }

  #alertStatus(t: TopicRow, m: TopicMessage, prep: TopicPrep): void {
    if (m.alertInfo?.resolved) {
      if (t.status === "resolved" || t.status === "done") return;
      this.#status(t, "resolved", {
        author: m.sender,
        text: "resolved (the alert source's resolved message)",
        chatId: m.chatId,
        ...(m.messageId ? { messageId: m.messageId } : {}),
        via: "alert",
      });
      this.#say(`${t.topicId} resolved (the alert source's resolved message).`);
      return;
    }
    if (t.kind === "incident" && t.status === "resolved" && prep.keys.length > 0) {
      this.#status(t, "open", {
        author: "fushid",
        text: `reopened: ${keyWords(prep.keys[0] as Anchor)} fired again`,
        chatId: m.chatId,
        ...(m.messageId ? { messageId: m.messageId } : {}),
        via: "alert",
        event: "reopened",
      });
      this.#say(`Reopened ${t.topicId} ${t.title}: it fired again.`);
    }
  }

  /**
   * An allowlisted alert source shared a group into `m.chatId`: the two chats are linked at once (the shared
   * group as the topic's room) when that group is allowlisted; otherwise the owner hears of it and the share
   * waits for the owner's Allow until the key's window ends.
   */
  share(m: TopicMessage, shared: { chatId: string; name?: string }): void {
    const db = this.#o.db;
    if (!m.alert) return;
    const now = m.at;
    const name = (shared.name ?? this.#o.chatName?.(shared.chatId) ?? "").trim();
    const windowMs = m.alertInfo?.windowMs ?? DEFAULT_WINDOW_MS;
    const episodeId = name ? this.#roomEpisode(m.chatId, shared.chatId, name, windowMs, now) : undefined;
    if (!this.#o.acl().chats.some((c) => c.id === shared.chatId)) {
      addPendingShare(db, {
        sourceChatId: m.chatId,
        ...(episodeId ? { episodeId } : {}),
        sharedChatId: shared.chatId,
        sharedName: name,
        at: now,
        until: new Date(now.getTime() + windowMs),
      });
      this.#audit("topic.share_pending", "pending", { chatId: m.chatId, sharedChatId: shared.chatId });
      const hours = Math.max(1, Math.round(windowMs / HOUR_MS));
      this.#say(
        `The alert source shared an incident room${name ? `, "${name}",` : ""} into "${this.#name(m.chatId)}". I'm not allowed there, so nothing is linked. If you add FUSHI there and allow it within ${hours} h, I'll link it to this alert.`,
      );
      return;
    }
    this.#linkShare(m.chatId, episodeId, shared.chatId, name, windowMs, now);
  }

  /**
   * The open alert episode of `chatId` a shared room named `name` is about. With an incident-room pattern in the
   * policy, by the rule it extracts, matched against the rules of the chat's recent alerts: the same rule,
   * else the one it begins (room names are cut short); the most recently active wins. Without one (or when
   * that finds none), by the whole name as the rule.
   */
  #roomEpisode(chatId: string, room: string, name: string, windowMs: number, now: Date): string | undefined {
    const db = this.#o.db;
    const rule = this.#roomRule(room, name);
    if (rule !== undefined) {
      const want = ruleAnchor(rule, windowMs).anchor;
      const rows = db
        .prepare(
          `SELECT a.anchor AS anchor, e.episode_id AS episodeId FROM episode_anchors a
             JOIN episodes e ON e.episode_id = a.episode_id
           WHERE a.chat_id = ? AND e.chat_id = ? AND a.kind = 'rule' AND e.status = 'open'
             AND (a.expires_at IS NULL OR a.expires_at >= ?)
           ORDER BY e.last_activity_at DESC, e.episode_id DESC`,
        )
        .all(chatId, chatId, now.toISOString()) as Array<{ anchor: string; episodeId: string }>;
      const found =
        rows.find((r) => r.anchor === want) ??
        (want.length >= MIN_RULE_PREFIX ? rows.find((r) => r.anchor.startsWith(want)) : undefined);
      if (found) return found.episodeId;
    }
    return episodesWithAnchors(db, chatId, [ruleAnchor(name, windowMs).anchor], now).find(
      (e) => e.status === "open",
    )?.episodeId;
  }

  /** The rule a shared room's name carries, by the policy's incident-room patterns (a cut name's `...` dropped). */
  #roomRule(room: string, name: string): string | undefined {
    const rule = this.#o.policy.incidentRoom?.({ chatId: room, name })?.rule?.replace(/\s*(?:\.{3}|…)$/u, "");
    return rule !== undefined && rule.trim() !== "" ? rule : undefined;
  }

  /** The owner allowed a group: shares of it waiting inside their window are linked now. */
  groupAllowed(chatId: string): void {
    const now = this.#now();
    for (const p of pendingSharesOf(this.#o.db, chatId, now)) {
      dropPendingShare(this.#o.db, p.shareId);
      this.#linkShare(
        p.sourceChatId,
        p.episodeId,
        chatId,
        p.sharedName,
        Date.parse(p.until) - now.getTime(),
        now,
        p.at,
      );
    }
  }

  #linkShare(
    sourceChat: string,
    episodeId: string | undefined,
    room: string,
    name: string,
    windowMs: number,
    now: Date,
    sharedAt?: string,
  ): void {
    const db = this.#o.db;
    const existing = episodeId ? episodeTopic(db, episodeId) : undefined;
    let t = existing ? finalTopic(db, existing) : undefined;
    let created = false;
    if (!isLive(t)) {
      t = this.#create({ kind: "incident", title: name || "a shared incident room", via: "share", at: now });
      created = true;
      // The rule it is matched by later: the alert's own (whole) rule when the room matched one, else the
      // rule the room's name carries (the incident-room pattern's, or the whole name).
      const ruleKeys = episodeId
        ? (db
            .prepare("SELECT anchor, kind FROM episode_anchors WHERE episode_id = ? AND kind = 'rule'")
            .all(episodeId) as Array<{ anchor: string; kind: string }>)
        : [];
      if (ruleKeys.length > 0)
        for (const a of ruleKeys)
          addTopicKey(db, t.topicId, { anchor: a.anchor, kind: a.kind, windowMs }, now);
      else if (name)
        addTopicKey(db, t.topicId, ruleAnchor(this.#roomRule(room, name) ?? name, windowMs), now);
      if (episodeId) {
        for (const a of db
          .prepare(
            "SELECT anchor, kind, expires_at FROM episode_anchors WHERE episode_id = ? AND kind = 'incident'",
          )
          .all(episodeId) as Array<{ anchor: string; kind: string; expires_at: string | null }>)
          addTopicKey(db, t.topicId, { anchor: a.anchor, kind: a.kind, windowMs }, now);
        this.#setEpisode(episodeId, t.topicId);
      }
      linkChat(db, t.topicId, sourceChat, "key", now);
      this.#audit("topic.created", "share", {
        topicId: t.topicId,
        kind: "incident",
        chatIds: [sourceChat, room],
      });
    }
    const r = linkChat(db, t.topicId, room, "share", now);
    if (r === "owner_unlinked") return;
    this.#audit("topic.linked", "share", { topicId: t.topicId, chatId: room });
    const at = sharedAt ? ` at ${hhmm(new Date(sharedAt))}` : "";
    this.#say(
      created && !sharedAt
        ? `New incident ${t.topicId} ${t.title}: the alert source shared its incident room into "${this.#name(sourceChat)}". Reply "not related" to unlink.`
        : `Linked "${name || this.#name(room)}" to ${t.topicId} (the incident room the alert source shared${at}).`,
      { topicId: t.topicId, kind: "link", ref: room },
    );
    this.#userLevelNote(t, room, true);
  }

  /**
   * The owner's "track this as a topic" (DM, or the owner's @mention in a group): a topic for the owner's
   * conversation there. Returns the group line, when it was in a group.
   */
  ownerCreate(i: {
    chatId: string;
    chatKind: "dm" | "group";
    episodeId: string;
    words: string;
    kind?: TopicKind;
    via?: CreatedVia;
  }): { topicId: string; groupLine?: string } | undefined {
    const db = this.#o.db;
    const ep = getEpisode(db, i.episodeId);
    if (!ep) return undefined;
    const cur = ep.topicId ? finalTopic(db, ep.topicId) : undefined;
    if (isLive(cur)) {
      this.#say(`This is already ${cur.topicId} ${cur.title}.`);
      return { topicId: cur.topicId };
    }
    const oncall = this.#o.acl().chats.find((c) => c.id === i.chatId)?.kind === "oncall";
    const kind: TopicKind = i.kind ?? (ep.origin === "alert" || oncall ? "incident" : "project");
    const title = i.words.trim() || ep.label || "untitled";
    const now = this.#now();
    const t = this.#create({ kind, title, via: i.via ?? "owner", at: now });
    linkChat(db, t.topicId, i.chatId, "owner", now);
    this.#setEpisode(i.episodeId, t.topicId);
    this.#audit("topic.created", i.via ?? "owner", { topicId: t.topicId, kind, chatIds: [i.chatId] });
    if (i.chatKind === "dm") this.#say(`${kindName(kind)} ${t.topicId}: ${t.title}.`);
    else this.#say(`${kindName(kind)} ${t.topicId} in "${this.#name(i.chatId)}": ${t.title}.`);
    return {
      topicId: t.topicId,
      ...(i.chatKind === "group"
        ? { groupLine: `Tracking this as ${kind === "incident" ? "an incident" : "a project"}.` }
        : {}),
    };
  }

  // ─── the owner's lines and commands ─────────────────────────────────────────

  /**
   * The owner's topic line in the DM (exact forms with topic IDs, or "not related" quoting a link or merge
   * notice): done here, no model. False when the message is none of them.
   */
  ownerLine(i: { chatId: string; parentId?: string; text: string }): boolean {
    const db = this.#o.db;
    if (i.parentId && /^\s*not\s+related[.!]?\s*$/i.test(i.text)) {
      const n = noticeOf(db, i.chatId, i.parentId);
      if (!n) return false;
      if (n.kind === "link") this.#unlinkChat(n.topicId, n.ref, "notice");
      else {
        const m = activeMergeOf(db, n.ref);
        if (m) this.#unmerge(m.from, "notice");
        else this.#say("That merge was undone already.");
      }
      return true;
    }
    const line = parseOwnerLine(i.text);
    if (!line) return false;
    const a = upper(line.a);
    switch (line.op) {
      case "merge":
        this.#mergeCommand(a, upper(line.b));
        break;
      case "unmerge":
        this.#unmerge(a, "owner");
        break;
      case "relate":
        this.#relate(a, upper(line.b), line.relation, "owner");
        break;
      case "unrelate": {
        const n = removeRelations(db, a, upper(line.b), this.#now());
        if (n > 0) {
          this.#note(a, "unrelated", `unrelated from ${upper(line.b)}`);
          this.#audit("topic.unrelated", "owner", { from: a, to: upper(line.b) });
        }
        this.#say(
          n > 0 ? `Unrelated ${a} and ${upper(line.b)}.` : `${a} and ${upper(line.b)} aren't related.`,
        );
        break;
      }
      case "archive":
        this.#archiveCommand(a);
        break;
      case "reopen":
        this.#reopen(a);
        break;
      case "delete":
        this.#deleteCommand(a);
        break;
      case "rename": {
        const t = getTopic(db, a);
        if (!t) this.#say(`There's no ${a}.`);
        else {
          renameTopic(db, a, (line.title ?? "").trim(), this.#now());
          this.#note(a, "renamed", `renamed from "${t.title}"`);
          this.#say(`Renamed ${a}: ${(line.title ?? "").trim().slice(0, 80)}.`);
        }
        break;
      }
    }
    return true;
  }

  /** `/fushi topics [archived | <n|ID> [all]]`: the text of the answer. */
  command(args: readonly string[]): string {
    const db = this.#o.db;
    const first = (args[0] ?? "").toLowerCase();
    if (first === "" || first === "archived") {
      const archived = first === "archived";
      const rows = listTopics(db, { archived });
      this.#list = rows.map((t) => t.topicId);
      if (rows.length === 0)
        return archived
          ? "No archived topics."
          : 'No topics. Topics start only from IDs two groups share, an incident room the alert source shares, or your "track this as a topic".';
      const lines: string[] = [];
      rows.forEach((t, n) => {
        const chats = topicChats(db, t.topicId).map((c) => this.#where(c.chatId));
        lines.push(
          `${n + 1}. ${t.topicId} ${t.title} · ${t.kind} · ${t.status}${chats.length ? ` · ${chats.join(", ")}` : ""} · ${countEntries(db, t.topicId)} entries · ${hhmm(new Date(t.lastActiveAt))}`,
        );
        for (const r of relationsOf(db, t.topicId)) {
          const { other, text } = relationText(r, t.topicId);
          lines.push(`   ↳ ${text} ${other} ${getTopic(db, other)?.title ?? ""}`.trimEnd());
        }
      });
      lines.push(
        archived
          ? "`reopen T3` brings one back; `delete T3` removes one for good."
          : "`/fushi topics <n>` shows one; `/fushi topics archived` the archive.",
      );
      return lines.join("\n");
    }
    const id = /^\d+$/.test(first) ? this.#list[Number(first) - 1] : upper(first);
    const t = id ? getTopic(db, id) : undefined;
    if (!t) return `There's no ${first}: \`/fushi topics\` lists them.`;
    const all = (args[1] ?? "").toLowerCase() === "all";
    const entries = readEntries(db, t.topicId, { groupSafe: false, limit: all ? 1000 : 30 });
    const total = countEntries(db, t.topicId);
    const lines = [
      `${t.topicId} ${t.title} · ${t.kind} · ${t.status}${t.archivedAt ? " · archived" : ""}${t.labels.length ? ` · also: ${t.labels.join(", ")}` : ""}`,
      `Chats: ${
        topicChats(db, t.topicId)
          .map((c) => this.#where(c.chatId))
          .join(", ") || "none"
      }`,
      ...relationsOf(db, t.topicId).map((r) => {
        const { other, text } = relationText(r, t.topicId);
        return `↳ ${text} ${other} ${getTopic(db, other)?.title ?? ""}`.trimEnd();
      }),
      ...entries.map((e) => this.#entryLine(e, { owner: true })),
    ];
    if (!all && total > entries.length)
      lines.push(`+${total - entries.length} older: \`/fushi topics ${first} all\``);
    return lines.join("\n");
  }

  // ─── session tools ─────────────────────────────────────────────────────────

  /** The topic of the calling session's episode (live), or undefined. */
  topicOf(ctx: Pick<TopicToolCtx, "episodeId">): TopicRow | undefined {
    const id = episodeTopic(this.#o.db, ctx.episodeId);
    const t = id ? finalTopic(this.#o.db, id) : undefined;
    return isLive(t) ? t : undefined;
  }

  read(
    ctx: TopicToolCtx,
    a: { topicId?: string | undefined; before?: number | undefined; limit?: number | undefined },
  ): ToolAnswer {
    const db = this.#o.db;
    // What the profile reads of topics (./profile-registry.ts `topics.read`).
    const reads = profileDef(ctx.profile).topics.read;
    if (reads === "none") return { ok: false, reason: "coding sessions work from their brief only" };
    const own = this.topicOf(ctx);
    let t: TopicRow | undefined;
    if (a.topicId && reads === "any") t = finalTopic(db, upper(a.topicId));
    else if (a.topicId && own && upper(a.topicId) !== own.topicId)
      return { ok: false, reason: "only this conversation's own topic can be read here" };
    else t = own;
    if (!t)
      return { ok: false, reason: "This conversation has no topic. That is normal; don't mention topics." };
    // Group-safe entries only, unless it reads any topic (the owner's).
    const group = reads !== "any";
    const limit = Math.max(1, Math.min(30, Math.floor(a.limit ?? 30)));
    const entries = readEntries(db, t.topicId, {
      groupSafe: group,
      ...(a.before ? { before: a.before } : {}),
      limit,
    });
    this.#lastRead.set(ctx.sessionId, this.#now().toISOString());
    const linkedHere = new Set(group ? [] : listTopics(db, { archived: false }).map((x) => x.topicId));
    if (group)
      for (const x of db
        .prepare("SELECT topic_id FROM topic_chats WHERE chat_id = ? AND unlinked_at IS NULL")
        .all(ctx.chatId) as Array<{ topic_id: string }>)
        linkedHere.add(x.topic_id);
    const rels = relationsOf(db, t.topicId)
      .map((r) => relationText(r, t.topicId))
      .filter((r) => !group || linkedHere.has(r.other))
      .map((r) => `${r.text} ${r.other} "${getTopic(db, r.other)?.title ?? ""}"`);
    const head = [
      `${kindName(t.kind)} ${t.topicId} "${t.title}" · ${t.status}`,
      `Summary: ${t.summary || "(nothing recorded yet)"}`,
      ...(rels.length ? [`Related: ${rels.join("; ")}`] : []),
      entries.length ? "Entries, newest first:" : "No entries yet.",
      ...entries.map((e) =>
        this.#entryLine(e, group ? { owner: false, chatId: ctx.chatId } : { owner: true }),
      ),
    ];
    // Safeguards §4: what the session read that FUSHI can't vouch for marks it: the title, the related
    // topics' titles, each entry shown (its author's mark), and the summary, built from all the entries.
    const mc = this.#markContext();
    const marks = [
      ...new Set(
        [
          titleMark(t),
          ...relationsOf(db, t.topicId)
            .filter((r) => !group || linkedHere.has(relationText(r, t.topicId).other))
            .map((r) => {
              const o = getTopic(db, relationText(r, t.topicId).other);
              return o ? titleMark(o) : undefined;
            }),
          ...entries.map((e) => entryMark(db, e, mc)),
          t.summary ? topicMark(db, t.topicId, mc) : undefined,
        ].filter((m): m is string => m !== undefined),
      ),
    ];
    this.#audit("topic.read", group ? "group_safe" : "all", {
      topicId: t.topicId,
      sessionId: ctx.sessionId,
      entries: entries.length,
    });
    const more = entries.length === limit ? `\n(more: before ${entries.at(-1)?.entryId})` : "";
    return { ok: true, text: head.join("\n") + more, marks };
  }

  add(
    ctx: TopicToolCtx,
    a: {
      kind: string;
      text?: string | undefined;
      links?: string[] | undefined;
      by?: string | undefined;
      status?: string | undefined;
      class?: string | undefined;
    },
  ): ToolAnswer {
    const db = this.#o.db;
    const t = this.topicOf(ctx);
    if (!t)
      return { ok: false, reason: "This conversation has no topic. That is normal; don't mention topics." };
    if (ctx.turn) {
      const n = this.#perTurn.get(ctx.turn) ?? 0;
      if (n >= ENTRIES_PER_TURN) return { ok: false, reason: `at most ${ENTRIES_PER_TURN} entries per turn` };
    }
    const kind = a.kind;
    if (!["fact", "decision", "status", "note"].includes(kind))
      return { ok: false, reason: "kind: fact, decision, status or note" };
    const def = profileDef(ctx.profile).topics;
    if (def.kinds !== "all" && kind !== "fact" && kind !== "note")
      return { ok: false, reason: "coding sessions add facts and notes only" };
    const links = (a.links ?? []).slice(0, 10).map((l) => l.trim());
    if (links.some((l) => !/^https?:\/\/\S+$/i.test(l) || l.length > 500))
      return { ok: false, reason: "links must be http(s) URLs of at most 500 characters" };
    let text = (a.text ?? "").trim();
    let cls: EntryClass = def.writes === "groupSafe" ? "group_safe" : "owner_only";
    if (def.promote && a.class === "group_safe") {
      if (!ctx.ownerInDm)
        return {
          ok: false,
          reason: "a group-safe entry from here needs the owner's own message asking for it",
        };
      // The Rule of Two (safeguards §2.5): the topic's groups read it, so a marked session has none.
      if (ctx.outside)
        return { ok: false, reason: ctx.outsideRefusal ?? "this session read outside content" };
      cls = "group_safe";
    }
    let author = "fushi";
    let messageId: string | undefined;
    let status: TopicStatus | undefined;
    if (kind === "decision" || kind === "status") {
      if (!a.by)
        return {
          ok: false,
          reason:
            kind === "decision"
              ? "decisions come only from people: cite their message (`by`)"
              : "a status cites the message that says so (`by`)",
        };
      const msg = chatMessage(db, ctx.chatId, a.by);
      if (!msg || msg.fromFushi)
        return { ok: false, reason: "`by` must be a message of this chat that isn't FUSHI's" };
      const alertSource = this.#o.acl().alertSources.some((s) => s.id === msg.sender);
      const fromOwner = msg.sender === this.#o.acl().owner.id;
      if (kind === "decision") {
        if (alertSource) return { ok: false, reason: "decisions come only from people: cite their message" };
        author = msg.sender;
      } else {
        const want = a.status as TopicStatus | undefined;
        const allowed: TopicStatus[] =
          t.kind === "incident" ? ["open", "mitigated", "resolved"] : ["open", "done"];
        if (!want || !allowed.includes(want)) return { ok: false, reason: `status: ${allowed.join(", ")}` };
        if (want === "resolved") {
          const resolvedAlert =
            alertSource &&
            this.#o.policy.alertKeys({ sourceId: msg.sender, chatId: ctx.chatId, text: msg.text }).resolved;
          if (!fromOwner && !resolvedAlert)
            return {
              ok: false,
              reason: "only the owner or the alert source's resolved message resolves an incident",
            };
        }
        if ((want === "done" || want === "open") && !fromOwner)
          return { ok: false, reason: `only the owner's message makes it ${want}` };
        status = want;
        author = msg.sender;
        if (text === "") text = want;
      }
      messageId = a.by;
    }
    if (text === "") return { ok: false, reason: "text is required" };
    if (cls === "group_safe" && ctx.checkGroupSafe) {
      const c = ctx.checkGroupSafe([text, ...links].join("\n"));
      if (!c.ok) return { ok: false, reason: `not added: ${c.reason}` };
    }
    const at = this.#now();
    const entryId = appendEntry(db, {
      topicId: t.topicId,
      kind: kind as "fact" | "decision" | "status" | "note",
      class: cls,
      text,
      links,
      author,
      sessionId: ctx.sessionId,
      chatId: ctx.chatId,
      ...(messageId ? { messageId } : {}),
      ...(status ? { status } : {}),
      ...(ctx.mark !== undefined ? { authorMark: ctx.mark } : {}),
      at,
    });
    if (ctx.turn) this.#perTurn.set(ctx.turn, (this.#perTurn.get(ctx.turn) ?? 0) + 1);
    this.#audit("topic.entry", kind, {
      topicId: t.topicId,
      entryId,
      kind,
      class: cls,
      sessionId: ctx.sessionId,
    });
    if (status) {
      setTopicStatus(db, t.topicId, status, at);
      this.#audit("topic.status", status, { topicId: t.topicId, via: "session" });
      if (status === "resolved" || status === "done") {
        this.#say(`${t.topicId} ${status}.`);
        this.#cascadeHint(t.topicId, status);
      }
    }
    return { ok: true, text: `added e${entryId}` };
  }

  /** `suggest_topic`: a card in the owner's DM; nothing is created until the owner's Create. */
  async suggestTopic(
    ctx: TopicToolCtx,
    a: { title: string; kind?: string | undefined; reason: string },
  ): Promise<ToolAnswer> {
    const db = this.#o.db;
    if (!offers(ctx.profile, "suggest_topic"))
      return { ok: false, reason: "coding sessions don't suggest topics" };
    if (this.topicOf(ctx)) return { ok: false, reason: "this conversation is part of a topic already" };
    if (cardsOfEpisode(db, ctx.episodeId, "suggest_topic").length > 0)
      return { ok: false, reason: "already suggested once for this conversation" };
    const now = this.#now();
    if (cardsSince(db, ["suggest_topic"], new Date(now.getTime() - DAY_MS)) >= this.#o.config().suggestPerDay)
      return { ok: false, reason: "no more suggestions today" };
    const kind: TopicKind = a.kind === "project" ? "project" : "incident";
    const cardId = this.#id();
    insertCard(db, {
      cardId,
      kind: "suggest_topic",
      payload: {
        chatId: ctx.chatId,
        title: a.title.slice(0, 80),
        topicKind: kind,
        reason: a.reason.slice(0, 500),
      },
      episodeId: ctx.episodeId,
      at: now,
      ttlMs: SUGGESTION_TTL_MS,
    });
    this.#audit("topic.suggested", "card", { cardId, chatId: ctx.chatId, sessionId: ctx.sessionId });
    await this.#card(cardId, {
      title: "Make this a topic?",
      summary: `From ${this.#where(ctx.chatId)} · ${kind} · "${a.title.slice(0, 80)}"`,
      action: a.reason.slice(0, 500),
      reasons: [
        "Create: a topic for that conversation, linked to that chat only.",
        "No: nothing changes; it isn't suggested again.",
      ],
      buttons: [
        { label: "Create", choice: "create", style: "primary" },
        { label: "No", choice: "no" },
      ],
    });
    return { ok: true, text: "Suggested to the owner; say nothing about it to anyone." };
  }

  /** `suggest_topic_link` (group sessions): candidates found on the owner's side only; a DM card. */
  async suggestLink(ctx: TopicToolCtx, a: { reason: string }): Promise<ToolAnswer> {
    const db = this.#o.db;
    const answer: ToolAnswer = {
      ok: true,
      text: "Asked the owner; say only that you can't see other chats from here.",
    };
    if (!offers(ctx.profile, "suggest_topic_link"))
      return { ok: false, reason: "only group sessions ask to link" };
    if (this.topicOf(ctx)) return { ok: false, reason: "this conversation is part of a topic already" };
    const earlier = cardsOfEpisode(db, ctx.episodeId, "suggest_link");
    if (earlier.some((c) => c.status === "pending")) return answer;
    if (earlier.some((c) => c.choice === "ignore" || c.status === "expired")) return answer;
    const now = this.#now();
    if (cardsSince(db, ["suggest_link"], new Date(now.getTime() - DAY_MS)) >= this.#o.config().suggestPerDay)
      return answer;
    const refused = new Set(
      earlier.flatMap(
        (c) => (c.payload.candidates as Array<{ id: string }> | undefined)?.map((x) => x.id) ?? [],
      ),
    );
    const want = words(a.reason);
    const scored: Array<{
      kind: "topic" | "episode";
      id: string;
      label: string;
      where: string;
      at: string;
      score: number;
    }> = [];
    for (const t of listTopics(db, { archived: false })) {
      if (
        topicChat(db, t.topicId, ctx.chatId)?.unlinkedAt === undefined &&
        topicChat(db, t.topicId, ctx.chatId)
      )
        continue;
      const have = words(`${t.title} ${t.labels.join(" ")} ${t.summary}`);
      const score = [...want].filter((w) => have.has(w)).length;
      if (score > 0 && !refused.has(t.topicId))
        scored.push({
          kind: "topic",
          id: t.topicId,
          label: `${t.topicId} ${t.title}`,
          where: topicChats(db, t.topicId)
            .map((c) => this.#where(c.chatId))
            .join(", "),
          at: t.lastActiveAt,
          score,
        });
    }
    for (const e of db
      .prepare(
        "SELECT episode_id, chat_id, label, summary, last_activity_at FROM episodes WHERE status = 'open' AND kind = 'work' AND chat_id <> ? AND topic_id IS NULL",
      )
      .all(ctx.chatId) as Array<{
      episode_id: string;
      chat_id: string;
      label: string;
      summary: string;
      last_activity_at: string;
    }>) {
      if (!this.#isGroup(e.chat_id) && e.chat_id !== this.#ownerDm()) continue;
      const have = words(`${e.label} ${e.summary}`);
      const score = [...want].filter((w) => have.has(w)).length;
      if (score > 0 && !refused.has(e.episode_id))
        scored.push({
          kind: "episode",
          id: e.episode_id,
          label: e.label || "a conversation",
          where: this.#where(e.chat_id),
          at: e.last_activity_at,
          score,
        });
    }
    scored.sort((x, y) => y.score - x.score || y.at.localeCompare(x.at));
    const candidates = scored.slice(0, LINK_CANDIDATES);
    if (candidates.length === 0) {
      this.#audit("topic.link_suggested", "none", { chatId: ctx.chatId, candidates: 0 });
      return answer;
    }
    const cardId = this.#id();
    insertCard(db, {
      cardId,
      kind: "suggest_link",
      payload: {
        chatId: ctx.chatId,
        reason: a.reason.slice(0, 500),
        candidates: candidates.map(({ kind, id, label, where }) => ({ kind, id, label, where })),
      },
      episodeId: ctx.episodeId,
      at: now,
      ttlMs: SUGGESTION_TTL_MS,
    });
    this.#audit("topic.link_suggested", "card", {
      cardId,
      chatId: ctx.chatId,
      candidates: candidates.length,
    });
    await this.#card(cardId, {
      title: `Link "${this.#name(ctx.chatId)}" to another chat?`,
      summary: a.reason.slice(0, 500),
      action: candidates
        .map((c, i) => `${i + 1}. ${c.label} (${c.where}, ${hhmm(new Date(c.at))})`)
        .join("\n"),
      reasons: ["Nothing changes until you tap; the group learns nothing either way."],
      buttons: [
        ...candidates.map((_, i) => ({
          label: `Link ${i + 1}`,
          choice: `link_${i + 1}`,
          style: "primary" as const,
        })),
        { label: "Not this", choice: "not_this" },
        { label: "Ignore", choice: "ignore" },
      ],
    });
    return answer;
  }

  /** `topics_list` (owner sessions): topics and other chats' open work episodes, as aliases. */
  list(ctx: TopicToolCtx, a: { query?: string | undefined }): ToolAnswer {
    if (!offers(ctx.profile, "topics_list")) return { ok: false, reason: "owner sessions only" };
    const db = this.#o.db;
    const want = a.query ? words(a.query) : undefined;
    const fits = (text: string) => !want || want.size === 0 || [...want].some((w) => words(text).has(w));
    const aliases = new Map<string, { kind: "topic" | "episode"; id: string }>();
    const lines: string[] = [];
    // Safeguards §4: the titles and labels it shows that the owner didn't write.
    const listed: string[] = [];
    for (const t of listTopics(db, { archived: false })) {
      if (!fits(`${t.title} ${t.labels.join(" ")} ${t.summary}`)) continue;
      aliases.set(t.topicId, { kind: "topic", id: t.topicId });
      const why = titleMark(t);
      if (why) listed.push(why);
      lines.push(
        `${t.topicId} · ${t.kind} · ${t.status} · "${t.title}" · ${topicChats(db, t.topicId)
          .map((c) => this.#where(c.chatId))
          .join(", ")}`,
      );
    }
    let n = 0;
    for (const e of db
      .prepare(
        "SELECT episode_id, chat_id, label, last_activity_at, topic_id FROM episodes WHERE status = 'open' AND kind = 'work' AND chat_id <> ? ORDER BY last_activity_at DESC LIMIT 100",
      )
      .all(ctx.chatId) as Array<{
      episode_id: string;
      chat_id: string;
      label: string;
      last_activity_at: string;
      topic_id: string | null;
    }>) {
      if (!fits(e.label)) continue;
      const alias = `L${++n}`;
      aliases.set(alias, { kind: "episode", id: e.episode_id });
      if (e.label) listed.push("a conversation's label from another chat");
      lines.push(
        `${alias} · "${e.label || "a conversation"}" · ${this.#where(e.chat_id)} · ${hhmm(new Date(e.last_activity_at))}${e.topic_id ? ` · in ${e.topic_id}` : ""}`,
      );
      if (n >= 20) break;
    }
    this.#aliases.set(ctx.sessionId, aliases);
    return {
      ok: true,
      text: lines.length ? lines.join("\n") : "nothing matches",
      ...(listed.length > 0 ? { marks: [...new Set(listed)] } : {}),
    };
  }

  /** `topic_link`: only on the owner's own request in the DM (`linkIntent`). */
  link(ctx: TopicToolCtx, a: { target: string }): ToolAnswer {
    const db = this.#o.db;
    if (!offers(ctx.profile, "topic_link") || !ctx.ownerInDm || !linkIntent(ctx.text)) {
      this.#audit("topic.refused", "no_intent", { sessionId: ctx.sessionId, tool: "topic_link" });
      return { ok: false, reason: "linking needs the owner's own request in this turn" };
    }
    const target =
      this.#aliases.get(ctx.sessionId)?.get(a.target) ??
      (/^[TP]\d+$/i.test(a.target) ? { kind: "topic" as const, id: upper(a.target) } : undefined);
    if (!target) return { ok: false, reason: "unknown target: use an alias from topics_list" };
    const now = this.#now();
    let t: TopicRow | undefined;
    if (target.kind === "topic") t = finalTopic(db, target.id);
    else {
      const ep = getEpisode(db, target.id);
      if (!ep) return { ok: false, reason: "unknown target" };
      const cur = ep.topicId ? finalTopic(db, ep.topicId) : undefined;
      if (isLive(cur)) t = cur;
      else {
        const oncall = this.#o.acl().chats.find((c) => c.id === ep.chatId)?.kind === "oncall";
        const kind: TopicKind = ep.origin === "alert" || oncall ? "incident" : "project";
        t = this.#create({ kind, title: ep.label || "linked conversation", via: "owner_link", at: now });
        linkChat(db, t.topicId, ep.chatId, "owner", now, { force: true });
        this.#setEpisode(ep.episodeId, t.topicId);
        this.#audit("topic.created", "owner_link", {
          topicId: t.topicId,
          kind,
          chatIds: [ep.chatId, ctx.chatId],
        });
      }
    }
    if (!isLive(t)) return { ok: false, reason: "that topic is archived or gone: `reopen` it first" };
    linkChat(db, t.topicId, ctx.chatId, "owner", now, { force: true });
    this.#setEpisode(ctx.episodeId, t.topicId);
    this.#note(t.topicId, "linked", `the owner linked ${this.#where(ctx.chatId)}`);
    this.#audit("topic.linked", "owner", {
      topicId: t.topicId,
      chatId: ctx.chatId,
      episodeId: ctx.episodeId,
    });
    const why = titleMark(t);
    return { ok: true, text: `linked to ${t.topicId} "${t.title}"`, ...(why ? { marks: [why] } : {}) };
  }

  /** `topic_unlink`: this conversation leaves its topic, on the owner's own request. */
  unlink(ctx: TopicToolCtx, a: { target?: string | undefined }): ToolAnswer {
    if (!offers(ctx.profile, "topic_unlink") || !ctx.ownerInDm || !unlinkIntent(ctx.text)) {
      this.#audit("topic.refused", "no_intent", { sessionId: ctx.sessionId, tool: "topic_unlink" });
      return { ok: false, reason: "unlinking needs the owner's own request in this turn" };
    }
    const t = a.target ? finalTopic(this.#o.db, upper(a.target)) : this.topicOf(ctx);
    if (!t) return { ok: false, reason: "no topic to unlink" };
    this.#unlinkChat(t.topicId, ctx.chatId, "owner", false);
    return { ok: true, text: "Unlinked." };
  }

  /** `topic_relate`: a relation (or `remove`), only on the owner's own words (`relateIntent`). */
  relate(ctx: TopicToolCtx, a: { a: string; b: string; relation: string }): ToolAnswer {
    if (
      !offers(ctx.profile, "topic_relate") ||
      !ctx.ownerInDm ||
      !(relateIntent(ctx.text) || unlinkIntent(ctx.text))
    ) {
      this.#audit("topic.refused", "no_intent", { sessionId: ctx.sessionId, tool: "topic_relate" });
      return { ok: false, reason: "relating topics needs the owner's own words in this turn" };
    }
    const x = upper(a.a);
    const y = upper(a.b);
    if (!getTopic(this.#o.db, x) || !getTopic(this.#o.db, y)) return { ok: false, reason: "unknown topic" };
    if (a.relation === "remove") {
      removeRelations(this.#o.db, x, y, this.#now());
      return { ok: true, text: `unrelated ${x} and ${y}` };
    }
    if (!["related", "caused_by", "follow_up_of", "part_of"].includes(a.relation))
      return { ok: false, reason: "relation: related, caused_by, follow_up_of, part_of or remove" };
    this.#relate(x, y, a.relation as Relation, "owner_session");
    return { ok: true, text: `${x} ${a.relation.replace(/_/g, " ")} ${y}` };
  }

  /** The turn note for a session whose conversation has a topic (undefined: none, say nothing). */
  turnNote(sessionId: string, episodeId: string, profile: SessionProfile): string | undefined {
    const reads = profileDef(profile).topics.read;
    if (reads === "none") return undefined;
    const t = this.topicOf({ episodeId });
    if (!t) return undefined;
    const since = this.#lastRead.get(sessionId);
    const n = countEntries(this.#o.db, t.topicId, {
      groupSafe: reads !== "any",
      ...(since ? { after: since } : {}),
    });
    const fresh = since
      ? `${n} new ${n === 1 ? "entry" : "entries"} since you last read it`
      : `${n} ${n === 1 ? "entry" : "entries"}`;
    return `This conversation is part of ${t.kind} ${t.topicId} "${t.title}" (${t.status}, ${fresh}). \`topic_read\` gives what this chat may see; \`topic_add\` records findings, decisions (citing the person's message) and status.${othersAsk(profileDef(profile)) ? ' Never name other chats or topics to people; if asked where something came from, say "a linked chat".' : ""}`;
  }

  /** The session card's topic line. */
  cardLine(episodeId: string): string | undefined {
    const t = this.topicOf({ episodeId });
    return t ? `Topic: ${t.topicId} ${t.title} (${t.kind}, ${t.status})` : undefined;
  }

  // ─── cards ─────────────────────────────────────────────────────────────────

  /** The owner's click on a topic card (the intake checked the owner and the token). */
  click(i: { cardId: string; choice: string; by: string }): void {
    const db = this.#o.db;
    const c = getCard(db, i.cardId);
    if (c?.status !== "pending") {
      this.#audit("topic.card", "ignored", { cardId: i.cardId, choice: i.choice });
      return;
    }
    // A choice its buttons don't carry (the intake refuses one from the chat) decides nothing.
    if (!sentCard(db, "topic", c.cardId)?.choices.includes(i.choice)) {
      this.#o.audit.write({
        actor: i.by,
        kind: "topic.card",
        decision: "ignored",
        refs: { cardId: c.cardId, choice: i.choice },
        reason: "unknown choice",
        at: this.#now(),
      });
      return;
    }
    const now = this.#now();
    if (Date.parse(c.expiresAt) < now.getTime()) {
      expireCard(db, c.cardId, now);
      void this.#resolveCard(c, "✗ Expired.");
      return;
    }
    if (!decideCard(db, c.cardId, i.choice, now)) return;
    this.#audit("topic.card", i.choice, { cardId: c.cardId, kind: c.kind });
    void this.#resolveCard(c, this.#act(c, i.choice));
  }

  #act(c: TopicCardRow, choice: string): string {
    const db = this.#o.db;
    const p = c.payload;
    switch (c.kind) {
      case "suggest_topic": {
        if (choice !== "create" || !c.episodeId) return "No topic.";
        const chatId = p.chatId as string;
        const r = this.ownerCreate({
          chatId,
          chatKind: this.#isGroup(chatId) ? "group" : "dm",
          episodeId: c.episodeId,
          words: (p.title as string) ?? "",
          kind: p.topicKind as TopicKind,
          via: "suggestion",
        });
        return r ? `✓ Created ${r.topicId}` : "Nothing to create: the conversation is gone.";
      }
      case "suggest_link": {
        const m = /^link_(\d+)$/.exec(choice);
        if (!m || !c.episodeId) return choice === "ignore" ? "Ignored." : "Not linked.";
        const cand = (p.candidates as Array<{ kind: "topic" | "episode"; id: string }>)[Number(m[1]) - 1];
        if (!cand) return "Not linked.";
        const chatId = p.chatId as string;
        const now = this.#now();
        let t: TopicRow | undefined;
        if (cand.kind === "topic") t = finalTopic(db, cand.id);
        else {
          const ep = getEpisode(db, cand.id);
          const cur = ep?.topicId ? finalTopic(db, ep.topicId) : undefined;
          if (isLive(cur)) t = cur;
          else if (ep) {
            const oncall = this.#o.acl().chats.find((x) => x.id === ep.chatId)?.kind === "oncall";
            t = this.#create({
              kind: ep.origin === "alert" || oncall ? "incident" : "project",
              title: ep.label || "linked conversation",
              via: "suggestion",
              at: now,
            });
            linkChat(db, t.topicId, ep.chatId, "owner", now, { force: true });
            this.#setEpisode(ep.episodeId, t.topicId);
          }
        }
        if (!isLive(t)) return "Not linked: that topic is archived or gone.";
        linkChat(db, t.topicId, chatId, "owner", now, { force: true });
        this.#setEpisode(c.episodeId, t.topicId);
        this.#audit("topic.linked", "suggestion", { topicId: t.topicId, chatId, episodeId: c.episodeId });
        return `✓ Linked "${this.#name(chatId)}" to ${t.topicId}`;
      }
      case "merge_relate": {
        const a = p.a as string;
        const b = p.b as string;
        if (choice === "merge") return this.#merge(a, b, "card") ?? "Not merged.";
        if (choice === "relate") {
          this.#relate(a, b, "related", "card", false);
          return `✓ Related ${a} and ${b}`;
        }
        return "Neither.";
      }
      case "nudge": {
        const id = p.topicId as string;
        const t = getTopic(db, id);
        if (!t) return "Gone.";
        const now = this.#now();
        if (choice === "resolve" || choice === "done") {
          this.#status(t, t.kind === "project" ? "done" : "resolved", {
            author: this.#o.acl().owner.id,
            text: "the owner, from the nudge",
            via: "owner",
          });
          return `✓ ${t.kind === "project" ? "Done" : "Resolved"}`;
        }
        if (choice === "archive") {
          this.#archive(t, "owner");
          return "✓ Archived";
        }
        setNudged(db, id, now);
        touchTopicRow(db, id, now);
        return "Kept open.";
      }
      case "delete": {
        if (choice !== "delete") return "Not deleted.";
        const id = p.topicId as string;
        const t = getTopic(db, id);
        if (!t?.archivedAt) return "Not deleted: it isn't archived.";
        const r = deleteTopic(db, id);
        this.#audit("topic.deleted", "owner", {
          topicId: id,
          kind: t.kind,
          entries: r.entries,
          chats: r.chats,
        });
        return `✓ Deleted ${id}.`;
      }
    }
  }

  // ─── the lifecycle ─────────────────────────────────────────────────────────

  /** Archive, nudge, card and share expiry; never a deletion. */
  sweep(now: Date = this.#now()): void {
    const db = this.#o.db;
    const cfg = this.#o.config();
    for (const c of expiredCards(db, now)) {
      expireCard(db, c.cardId, now);
      void this.#resolveCard(c, "✗ Expired.");
    }
    prunePendingShares(db, now);
    const archiveBefore = new Date(now.getTime() - cfg.archiveAfterDays * DAY_MS).toISOString();
    for (const t of listTopics(db, { archived: false })) {
      if (
        (t.status === "resolved" || t.status === "done") &&
        t.resolvedAt &&
        t.resolvedAt <= archiveBefore &&
        t.lastActiveAt <= archiveBefore
      ) {
        this.#archive(t, "sweep");
        continue;
      }
      const quietBefore = new Date(now.getTime() - cfg.nudgeAfterDays * DAY_MS).toISOString();
      if (
        (t.status === "open" || t.status === "mitigated") &&
        t.lastActiveAt <= quietBefore &&
        (!t.nudgedAt || t.nudgedAt <= quietBefore)
      ) {
        setNudged(db, t.topicId, now);
        const cardId = this.#id();
        insertCard(db, {
          cardId,
          kind: "nudge",
          payload: { topicId: t.topicId },
          at: now,
          ttlMs: NUDGE_TTL_MS,
        });
        this.#audit("topic.nudged", "card", { topicId: t.topicId, cardId });
        void this.#card(cardId, {
          title: `${t.topicId} ${t.title} has been quiet for ${cfg.nudgeAfterDays} days`,
          summary: `${t.kind} · ${t.status} · ${countEntries(db, t.topicId)} entries`,
          action: "Nothing closes by itself.",
          reasons: [],
          buttons: [
            t.kind === "project"
              ? { label: "Done", choice: "done", style: "primary" }
              : { label: "Resolve", choice: "resolve", style: "primary" },
            { label: "Keep open", choice: "keep" },
            { label: "Archive", choice: "archive" },
          ],
        });
      }
    }
  }

  #archiveCommand(id: string): void {
    const t = getTopic(this.#o.db, id);
    if (!t) {
      this.#say(`There's no ${id}.`);
      return;
    }
    if (t.archivedAt) {
      this.#say(`${id} is archived already.`);
      return;
    }
    this.#archive(t, "owner");
  }

  #archive(t: TopicRow, via: "owner" | "sweep"): void {
    const db = this.#o.db;
    const now = this.#now();
    if (t.kind === "incident" && (t.status === "open" || t.status === "mitigated"))
      for (const c of topicChats(db, t.topicId))
        if (c.via === "share") this.#userLevelNote(t, c.chatId, false);
    for (const c of topicChats(db, t.topicId)) unlinkChat(db, t.topicId, c.chatId, "archive", now);
    setArchived(db, t.topicId, now);
    appendEntry(db, {
      topicId: t.topicId,
      kind: "note",
      class: "owner_only",
      text: "archived",
      author: "fushid",
      event: "archived",
      at: now,
    });
    this.#audit("topic.archived", via, { topicId: t.topicId });
    this.#say(
      via === "sweep"
        ? `Archived ${t.topicId} ${t.title} (${t.status} ${this.#o.config().archiveAfterDays} days ago).`
        : `Archived ${t.topicId}.`,
    );
  }

  #reopen(id: string): void {
    const db = this.#o.db;
    const t = getTopic(db, id);
    if (!t) {
      this.#say(`There's no ${id}.`);
      return;
    }
    const now = this.#now();
    if (t.archivedAt) {
      setArchived(db, id, undefined);
      relinkArchived(db, id);
    }
    if (t.status !== "open") setTopicStatus(db, id, "open", now);
    appendEntry(db, {
      topicId: id,
      kind: "status",
      class: "group_safe",
      text: "reopened by the owner",
      author: this.#o.acl().owner.id,
      status: "open",
      event: "reopened",
      at: now,
    });
    this.#audit("topic.reopened", "owner", { topicId: id });
    this.#say(`Reopened ${id}.`);
  }

  #deleteCommand(id: string): void {
    const db = this.#o.db;
    const t = getTopic(db, id);
    if (!t) {
      this.#say(`There's no ${id}.`);
      return;
    }
    if (!t.archivedAt) {
      this.#say(`Archive ${id} first: \`archive ${id}\`.`);
      return;
    }
    if (topicsNamedByBriefs(db, mergedFamily(db, id)) > 0) {
      this.#say(`${id} is named by a coding brief, so it stays.`);
      return;
    }
    const cardId = this.#id();
    const now = this.#now();
    insertCard(db, { cardId, kind: "delete", payload: { topicId: id }, at: now, ttlMs: DELETE_TTL_MS });
    void this.#card(cardId, {
      title: `Delete ${id} ${t.title} for good?`,
      summary: `${countEntries(db, id)} entries, ${(db.prepare("SELECT count(*) AS n FROM topic_chats WHERE topic_id = ?").get(id) as { n: number }).n} chats. One audit row stays.`,
      action: "This can't be undone.",
      reasons: [],
      buttons: [
        { label: "Delete", choice: "delete", style: "danger" },
        { label: "Cancel", choice: "cancel" },
      ],
    });
  }

  // ─── merges and relations ──────────────────────────────────────────────────

  /** The message's key ties its episode's topic `a` to topic `b`: a merge on a primary key, else a card. */
  #sameIncident(a: string, b: string, keys: readonly Anchor[], m: TopicMessage): void {
    const db = this.#o.db;
    const ta = finalTopic(db, a);
    const tb = finalTopic(db, b);
    if (!isLive(ta) || !isLive(tb) || ta.topicId === tb.topicId) return;
    const primary = keys.some(
      (k) => k.anchor === ta.anchorId || k.anchor === tb.anchorId || k.kind === "incident",
    );
    if (primary) {
      this.#merge(ta.topicId, tb.topicId, "key", keys[0]);
      return;
    }
    const pair = [ta.topicId, tb.topicId].sort();
    const open = db
      .prepare("SELECT 1 FROM topic_cards WHERE kind = 'merge_relate' AND payload = ?")
      .get(JSON.stringify({ a: pair[0], b: pair[1] }));
    if (open) return;
    const cardId = this.#id();
    insertCard(db, {
      cardId,
      kind: "merge_relate",
      payload: { a: pair[0], b: pair[1] },
      at: m.at,
      ttlMs: SUGGESTION_TTL_MS,
    });
    this.#audit("topic.merge_suggested", "card", { from: pair[1], into: pair[0], cardId });
    void this.#card(cardId, {
      title: "Same incident?",
      summary: `${ta.topicId} ${ta.title} and ${tb.topicId} ${tb.title} both mention ${keys[0] ? keyWords(keys[0]) : "the same ID"}.`,
      action: "Merge: one topic (the older kept). Relate: two topics, marked related.",
      reasons: [],
      buttons: [
        { label: "Merge", choice: "merge", style: "primary" },
        { label: "Relate", choice: "relate" },
        { label: "Neither", choice: "neither" },
      ],
    });
  }

  #mergeCommand(a: string, b: string): void {
    const r = this.#merge(a, b, "owner");
    if (!r) return;
  }

  /** Merges the newer of two topics into the older; returns the card's outcome line, or undefined. */
  #merge(a: string, b: string, via: string, key?: Anchor): string | undefined {
    const db = this.#o.db;
    const ta = finalTopic(db, a);
    const tb = finalTopic(db, b);
    if (!ta || !tb) {
      this.#say(`There's no ${!ta ? a : b}.`);
      return undefined;
    }
    if (ta.topicId === tb.topicId) {
      this.#say(`${a} and ${b} are one topic already.`);
      return undefined;
    }
    if (ta.archivedAt || tb.archivedAt) {
      this.#say(`${ta.archivedAt ? ta.topicId : tb.topicId} is archived: \`reopen\` it first.`);
      return undefined;
    }
    const [into, from] =
      ta.createdAt < tb.createdAt || (ta.createdAt === tb.createdAt && ta.topicId < tb.topicId)
        ? [ta, tb]
        : [tb, ta];
    const now = this.#now();
    mergeTopics(db, from.topicId, into.topicId, via, now);
    addLabel(db, into.topicId, from.title);
    appendEntry(db, {
      topicId: into.topicId,
      kind: "merge",
      class: "owner_only",
      text: `merged ${from.topicId} ${from.title} into this topic`,
      author: "fushid",
      event: "merged",
      at: now,
    });
    this.#audit("topic.merged", via, { from: from.topicId, into: into.topicId });
    const why = via === "key" ? ` (the same ${key?.kind === "incident" ? "incident key" : "alert ID"})` : "";
    this.#say(
      `Merged ${from.topicId} ${from.title} into ${into.topicId} ${into.title}${why}. Reply "not related" to undo.`,
      {
        topicId: into.topicId,
        kind: "merge",
        ref: from.topicId,
      },
    );
    return `✓ Merged ${from.topicId} into ${into.topicId}`;
  }

  #unmerge(from: string, via: string): void {
    const db = this.#o.db;
    const m = activeMergeOf(db, from);
    if (!m) {
      this.#say(`${from} isn't merged into anything.`);
      return;
    }
    const into = getTopic(db, m.into);
    if (into?.archivedAt) {
      this.#say(`${m.into} is archived: reopen it first (\`reopen ${m.into}\`).`);
      return;
    }
    const fromRow = getTopic(db, from);
    unmergeTopics(db, m, this.#now());
    if (fromRow) removeLabel(db, m.into, fromRow.title);
    this.#note(m.into, "unmerged", `${from} unmerged`);
    this.#note(from, "unmerged", `unmerged from ${m.into}`);
    this.#audit("topic.unmerged", via, { from, into: m.into });
    this.#say(`Unmerged ${from} from ${m.into}.`);
  }

  #relate(a: string, b: string, relation: Relation, via: string, say = true): void {
    const db = this.#o.db;
    if (!getTopic(db, a) || !getTopic(db, b)) {
      this.#say(`There's no ${!getTopic(db, a) ? a : b}.`);
      return;
    }
    if (a === b) {
      this.#say("A topic can't relate to itself.");
      return;
    }
    const added = addRelation(db, a, b, relation, via, this.#now());
    if (added) {
      this.#note(a, "related", `${relation.replace(/_/g, " ")} ${b}`);
      this.#audit("topic.related", via, { from: a, to: b, relation });
    }
    if (!say) return;
    const words: Record<Relation, string> = {
      related: "related to",
      caused_by: "caused by",
      follow_up_of: "a follow-up of",
      part_of: "part of",
    };
    this.#say(added ? `${a} ${words[relation]} ${b}.` : `${a} is ${words[relation]} ${b} already.`);
  }

  /** Status never cascades: open related topics get a DM hint. */
  #cascadeHint(topicId: string, status: TopicStatus): void {
    const db = this.#o.db;
    for (const r of relationsOf(db, topicId)) {
      const { other, text } = relationText(r, topicId);
      const o = getTopic(db, other);
      if (!o || o.archivedAt || o.status === "resolved" || o.status === "done") continue;
      const back = relationText(r, other).text;
      this.#say(`${topicId} is ${status}; ${other} (${back} ${topicId}) is still ${o.status}.`);
      void text;
    }
  }

  // ─── helpers ───────────────────────────────────────────────────────────────

  #create(t: { kind: TopicKind; title: string; anchorId?: string; via: CreatedVia; at: Date }): TopicRow {
    const db = this.#o.db;
    const topicId = nextTopicId(db, t.kind);
    insertTopic(db, {
      topicId,
      kind: t.kind,
      title: t.title,
      ...(t.anchorId ? { anchorId: t.anchorId } : {}),
      via: t.via,
      at: t.at,
    });
    appendEntry(db, {
      topicId,
      kind: "note",
      class: "owner_only",
      text: `created (${t.via})`,
      author: "fushid",
      event: "created",
      at: t.at,
    });
    return getTopic(db, topicId) as TopicRow;
  }

  /** Links a chat to a live topic by a key; false when the owner unlinked it from that topic. */
  #join(t: TopicRow, m: TopicMessage, k: Anchor): boolean {
    const db = this.#o.db;
    const r = linkChat(db, t.topicId, m.chatId, "key", m.at);
    if (r === "owner_unlinked") return false;
    if (r === "linked") {
      this.#audit("topic.linked", "key", { topicId: t.topicId, chatId: m.chatId, anchor: k.anchor });
      this.#note(t.topicId, "linked", `${this.#where(m.chatId)} linked by ${keyWords(k)}`);
      if (m.chatKind === "group")
        this.#say(`Linked "${this.#name(m.chatId)}" to ${t.topicId} ${t.title}.`, {
          topicId: t.topicId,
          kind: "link",
          ref: m.chatId,
        });
    }
    return true;
  }

  #unlinkChat(topicId: string, chatId: string, via: string, say = true): void {
    const db = this.#o.db;
    const now = this.#now();
    const done = unlinkChat(db, topicId, chatId, "owner", now);
    for (const e of chatEpisodesOfTopic(db, topicId, chatId)) this.#setEpisode(e, undefined);
    if (done) {
      this.#note(topicId, "unlinked", `${this.#where(chatId)} unlinked by the owner`);
      this.#audit("topic.unlinked", via, { topicId, chatId });
    }
    if (say)
      this.#say(
        done
          ? `Unlinked "${this.#name(chatId)}" from ${topicId}.`
          : `"${this.#name(chatId)}" isn't linked to ${topicId}.`,
      );
  }

  #status(
    t: TopicRow,
    status: TopicStatus,
    o: {
      author: string;
      text: string;
      chatId?: string;
      messageId?: string;
      via: string;
      event?: "reopened" | "resolved";
    },
  ): void {
    const db = this.#o.db;
    const now = this.#now();
    appendEntry(db, {
      topicId: t.topicId,
      kind: "status",
      class: "group_safe",
      text: o.text,
      author: o.author,
      ...(o.chatId ? { chatId: o.chatId } : {}),
      ...(o.messageId ? { messageId: o.messageId } : {}),
      status,
      ...(o.event ? { event: o.event } : {}),
      at: now,
    });
    const wasOpen = t.status === "open" || t.status === "mitigated";
    setTopicStatus(db, t.topicId, status, now);
    this.#audit("topic.status", status, { topicId: t.topicId, via: o.via });
    if (t.kind === "incident" && wasOpen !== (status === "open" || status === "mitigated"))
      for (const c of topicChats(db, t.topicId))
        if (c.via === "share") this.#userLevelNote(t, c.chatId, !wasOpen);
    if (status === "resolved" || status === "done") this.#cascadeHint(t.topicId, status);
  }

  #note(topicId: string, event: Parameters<typeof appendEntry>[1]["event"], text: string): void {
    if (!getTopic(this.#o.db, topicId)) return;
    appendEntry(this.#o.db, {
      topicId,
      kind: "note",
      class: "owner_only",
      text,
      author: "fushid",
      ...(event ? { event } : {}),
      at: this.#now(),
    });
  }

  #setEpisode(episodeId: string, topicId: string | undefined): void {
    const sessions = setEpisodeTopic(this.#o.db, episodeId, topicId);
    if (topicId) for (const s of sessions) this.#lastRead.delete(s);
  }

  #entryLine(e: EntryRow, o: { owner: boolean; chatId?: string }): string {
    const where = !e.chatId
      ? ""
      : o.owner
        ? ` in ${this.#where(e.chatId)}`
        : e.chatId === o.chatId
          ? " in this chat"
          : " in a linked chat";
    const owner = this.#o.acl().owner.id;
    const who =
      e.author === "fushi" || e.author === "fushid"
        ? "FUSHI"
        : e.author === owner
          ? "the owner"
          : this.#o.acl().alertSources.some((s) => s.id === e.author)
            ? "an alert"
            : "a person";
    const cls = o.owner ? ` · ${e.class === "group_safe" ? "group-safe" : "owner-only"}` : "";
    const links = e.links.length ? ` [${e.links.join(" ")}]` : "";
    return `e${e.entryId} · ${hhmm(new Date(e.at))} · ${e.kind}${e.status ? ` ${e.status}` : ""}${cls} · ${who}${where}: ${e.text}${links}`;
  }

  /** What a topic's marks are judged by (safeguards §4). */
  #markContext(): TopicMarkContext {
    return { ownerId: this.#o.acl().owner.id, isGroup: (chatId) => this.#isGroup(chatId) };
  }

  /** Why the topic of this episode is outside content for a session seeded from it, or undefined. */
  seedMark(topicId: string): string | undefined {
    return topicMark(this.#o.db, topicId, this.#markContext());
  }

  /** Why the topic's turn note (its title) is outside content, or undefined. */
  noteMark(episodeId: string): string | undefined {
    const t = this.topicOf({ episodeId });
    return t ? titleMark(t) : undefined;
  }

  #isGroup(chatId: string): boolean {
    return this.#o.acl().chats.some((c) => c.id === chatId);
  }

  #ownerDm(): string | undefined {
    const r = this.#o.db.prepare("SELECT chat_id FROM chat_cursors WHERE chat_kind = 'dm' LIMIT 1").get() as
      | { chat_id: string }
      | undefined;
    return r?.chat_id;
  }

  #name(chatId: string): string {
    return this.#o.chatName?.(chatId) ?? (this.#isGroup(chatId) ? "a group" : "our DM");
  }

  #where(chatId: string): string {
    return this.#isGroup(chatId) ? `"${this.#name(chatId)}"` : "our DM";
  }

  #id(): string {
    return this.#o.newId?.() ?? `tc_${randomBytes(8).toString("hex")}`;
  }

  #audit(kind: string, decision: string, refs: Record<string, unknown>): void {
    this.#o.audit.write({ actor: "fushid", kind, decision, refs, at: this.#now() });
  }

  /** An owner notice (a DM line); with `notice`, recorded so a "not related" reply targets it. */
  /**
   * Skills and packs: an incident room gets user-level data while its incident is open
   * (src/core/acl/userlevel.ts decides it on every use); the owner hears in a DM (never the room) when that
   * starts and ends. Not when the owner's own setting covers the room anyway, and never for a group with
   * outside members.
   */
  #userLevelNote(t: TopicRow, chatId: string, on: boolean): void {
    if (t.kind !== "incident") return;
    const chat = this.#o.acl().chats.find((c) => c.id === chatId);
    if (!chat || chat.userLevel === "allowed") return;
    if (chat.allowExternalMembers || (getGroup(this.#o.db, chatId)?.outsideMembers ?? 0) > 0) return;
    if (on && t.status !== "open" && t.status !== "mitigated") return;
    this.#audit("chat.user_level", on ? "on" : "off", { chatId, topicId: t.topicId, via: "incident" });
    this.#say(
      on
        ? `User-level data is allowed in "${this.#name(chatId)}" while ${t.topicId} is open (its incident room): replies there may carry IDs and raw log lines; phone numbers, emails and secrets stay blocked.`
        : `User-level data is off again in "${this.#name(chatId)}": ${t.topicId} is no longer open.`,
    );
  }

  #say(text: string, notice?: { topicId: string; kind: "link" | "merge"; ref: string }): void {
    const owner = this.#o.owner;
    if (!owner) return;
    void this.#serial.run(
      async () => {
        const r = await owner.send({ form: "text", text });
        if (r.ok && notice)
          recordNotice(this.#o.db, {
            chatId: r.sent.chatId,
            messageId: r.sent.messageId,
            ...notice,
            at: this.#now(),
          });
        if (!r.ok) this.#o.log?.(`topics: notice not sent: ${r.reason}`);
      },
      (err) => this.#o.log?.(`topics: notice failed: ${(err as Error).message}`),
    );
  }

  async #card(
    cardId: string,
    c: { title: string; summary: string; action: string; reasons: string[]; buttons: CardButton[] },
  ): Promise<void> {
    const owner = this.#o.owner;
    if (!owner) return;
    const run = async () => {
      const r = await sendOwnerCard({
        db: this.#o.db,
        owner,
        purpose: "topic",
        refId: cardId,
        choices: c.buttons.map((b) => b.choice),
        ttlMs: () =>
          Math.max(0, Date.parse(getCard(this.#o.db, cardId)?.expiresAt ?? "") - this.#now().getTime()),
        now: () => this.#now(),
        render: (token) => ({ form: "approval", ...c, token }),
        onSent: (sent) => setCardMessage(this.#o.db, cardId, sent.chatId, sent.messageId),
      });
      if (!r.ok) this.#o.log?.(`topics: card not sent: ${r.reason ?? "no token"}`);
    };
    await this.#serial.run(run, (err) => this.#o.log?.(`topics: card failed: ${(err as Error).message}`));
  }

  async #resolveCard(c: TopicCardRow, resolved: string): Promise<void> {
    const fresh = getCard(this.#o.db, c.cardId);
    const out = this.#o.out;
    if (!out || !fresh?.chatId || !fresh.messageId) return;
    const token = issueCardToken(this.#o.db, {
      purpose: "topic",
      refId: c.cardId,
      chatId: fresh.chatId,
      choices: [],
      ttlMs: 0,
      now: this.#now(),
    });
    const r = await out.edit(
      fresh.chatId,
      fresh.messageId,
      {
        form: "approval",
        title: "Topic",
        summary: resolved,
        action: "",
        reasons: [],
        token,
        buttons: [],
        resolved,
        outcome: resolved.startsWith("✓") ? "approved" : resolved.startsWith("✗") ? "cancelled" : "denied",
      },
      { dmWith: this.#o.acl().owner.id },
    );
    if (!r.ok) this.#o.log?.(`topics: card ${fresh.messageId} not resolved: ${r.reason}`);
  }
}

/** How a key reads in a line: the ID itself (`ALR-88123`), an MR's number, an incident key's rule. */
export function keyWords(k: Anchor): string {
  const v = k.anchor.slice(k.anchor.indexOf(":") + 1);
  if (k.kind === "mr") return `PR ${v.slice(v.lastIndexOf("/") + 1)}`;
  if (k.kind === "issue") return `issue ${v.slice(v.lastIndexOf("/") + 1)}`;
  if (k.kind === "incident") return v.split("|")[0] ?? v;
  return v;
}

function hhmm(d: Date): string {
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export { topicKeys };
