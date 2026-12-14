// Routing rows (T6, registry migration 8): episodes with their label, anchors and people; every message in
// a served chat (for reply chains and quoted text); pending asks; routing decisions; and the topic side the
// router reads (long-running topics linked to a chat). Every lookup takes the chat: nothing crosses chats.
import type { Db } from "./db.ts";

export type EpisodeOrigin = "message" | "alert" | "coding" | "job";
/**
 * `work`: a labelled, summarised episode the router offers as a candidate. `chat` (the default for a new
 * conversation, migration 12): no label, no summary refresh, never a candidate, closed after its idle
 * window. A chat episode that needs to last (it created something lasting, someone came back to it later
 * while other labelled work was open, or they asked to track it) is promoted to `work`.
 */
export type EpisodeKind = "work" | "chat";

/**
 * Which conversation of the owner's DM an episode is (migration 36, owner decision 2026-12-13): `main`,
 * the one every message in the DM's main timeline goes to, or `thread`, a chat thread posted there. Both
 * are chat episodes that never close when idle, are never promoted and are never routing candidates; the
 * main one ends only on `/fushi new`. Undefined for every other episode.
 */
export type EpisodeConversation = "main" | "thread";

export interface EpisodeRow {
  episodeId: string;
  chatId: string;
  threadId: string | undefined;
  status: "open" | "closed";
  label: string;
  summary: string;
  origin: EpisodeOrigin;
  kind: EpisodeKind;
  topicId: string | undefined;
  rootMessageId: string | undefined;
  createdAt: string;
  lastActivityAt: string;
  closedAt: string | undefined;
  closedBy: string | undefined;
  conversation: EpisodeConversation | undefined;
  /** When the platform refused to post in its thread: its messages go into the chat itself since. */
  threadlessAt: string | undefined;
}

interface EpisodeDbRow {
  episode_id: string;
  chat_id: string;
  thread_id: string | null;
  status: "open" | "closed";
  label: string;
  summary: string;
  origin: EpisodeOrigin;
  kind: EpisodeKind;
  topic_id: string | null;
  root_message_id: string | null;
  created_at: string;
  last_activity_at: string;
  closed_at: string | null;
  closed_by: string | null;
  conversation?: EpisodeConversation | null;
  threadless_at?: string | null;
}

const episodeOf = (r: EpisodeDbRow): EpisodeRow => ({
  episodeId: r.episode_id,
  chatId: r.chat_id,
  threadId: r.thread_id ?? undefined,
  status: r.status,
  label: r.label,
  summary: r.summary,
  origin: r.origin,
  kind: r.kind,
  topicId: r.topic_id ?? undefined,
  rootMessageId: r.root_message_id ?? undefined,
  createdAt: r.created_at,
  lastActivityAt: r.last_activity_at,
  closedAt: r.closed_at ?? undefined,
  closedBy: r.closed_by ?? undefined,
  conversation: r.conversation ?? undefined,
  threadlessAt: r.threadless_at ?? undefined,
});

export function getEpisode(db: Db, episodeId: string): EpisodeRow | undefined {
  const r = db.prepare("SELECT * FROM episodes WHERE episode_id = ?").get(episodeId) as
    | EpisodeDbRow
    | undefined;
  return r ? episodeOf(r) : undefined;
}

export function createEpisode(
  db: Db,
  e: {
    episodeId: string;
    chatId: string;
    label: string;
    origin: EpisodeOrigin;
    kind?: EpisodeKind;
    threadId?: string;
    topicId?: string;
    rootMessageId?: string;
    summary?: string;
    /** The owner's DM's main conversation or one of its threads (a chat episode). */
    conversation?: EpisodeConversation;
    at: Date;
  },
): EpisodeRow {
  const at = e.at.toISOString();
  db.prepare(
    `INSERT INTO episodes (episode_id, chat_id, thread_id, label, origin, kind, topic_id, root_message_id, summary,
       created_at, last_activity_at, conversation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    e.episodeId,
    e.chatId,
    e.threadId ?? null,
    e.label.slice(0, 60),
    e.origin,
    e.kind ?? "work",
    e.topicId ?? null,
    e.rootMessageId ?? null,
    (e.summary ?? "").slice(0, 2000),
    at,
    at,
    e.conversation ?? null,
  );
  return getEpisode(db, e.episodeId) as EpisodeRow;
}

/**
 * The owner's DM's open main conversation (the most recent, if more than one is somehow open), or
 * undefined: the next message in the main timeline starts one.
 */
export function mainConversation(db: Db, chatId: string): EpisodeRow | undefined {
  const r = db
    .prepare(
      "SELECT * FROM episodes WHERE chat_id = ? AND conversation = 'main' AND status = 'open' ORDER BY last_activity_at DESC, episode_id DESC LIMIT 1",
    )
    .get(chatId) as EpisodeDbRow | undefined;
  return r ? episodeOf(r) : undefined;
}

/**
 * Makes an episode from before conversations one of the owner's DM's (migration 36): `main`, an open chat
 * episode outside threads (the first message after the upgrade carries on the conversation the owner was
 * in); `thread`, the episode bound to a thread. False when it isn't such an episode (or already is one).
 */
export function adoptConversation(db: Db, episodeId: string, which: EpisodeConversation): boolean {
  const r = db
    .prepare(
      which === "main"
        ? "UPDATE episodes SET conversation = 'main' WHERE episode_id = ? AND status = 'open' AND kind = 'chat' AND thread_id IS NULL AND conversation IS NULL"
        : "UPDATE episodes SET conversation = 'thread' WHERE episode_id = ? AND thread_id IS NOT NULL AND conversation IS NULL",
    )
    .run(episodeId);
  return Number(r.changes) === 1;
}

/** The episode bound to a thread of this chat, open or closed. */
export function episodeByThread(db: Db, chatId: string, threadId: string): EpisodeRow | undefined {
  const r = db.prepare("SELECT * FROM episodes WHERE chat_id = ? AND thread_id = ?").get(chatId, threadId) as
    | EpisodeDbRow
    | undefined;
  return r ? episodeOf(r) : undefined;
}

/** Moves the episode's last activity forward (never back). */
export function touchEpisode(db: Db, episodeId: string, at: Date): void {
  db.prepare("UPDATE episodes SET last_activity_at = max(last_activity_at, ?) WHERE episode_id = ?").run(
    at.toISOString(),
    episodeId,
  );
}

export function reopenEpisode(db: Db, episodeId: string, at: Date): void {
  db.prepare(
    "UPDATE episodes SET status = 'open', closed_at = NULL, closed_by = NULL, last_activity_at = max(last_activity_at, ?) WHERE episode_id = ?",
  ).run(at.toISOString(), episodeId);
}

export function closeEpisodeRow(db: Db, episodeId: string, by: string, at: Date): boolean {
  const r = db
    .prepare(
      "UPDATE episodes SET status = 'closed', closed_at = ?, closed_by = ? WHERE episode_id = ? AND status = 'open'",
    )
    .run(at.toISOString(), by, episodeId);
  return Number(r.changes) === 1;
}

export function setEpisodeSummary(db: Db, episodeId: string, summary: string): void {
  db.prepare("UPDATE episodes SET summary = ? WHERE episode_id = ?").run(summary.slice(0, 2000), episodeId);
}

export function setEpisodeLabel(db: Db, episodeId: string, label: string): void {
  db.prepare("UPDATE episodes SET label = ? WHERE episode_id = ?").run(label.slice(0, 60), episodeId);
}

/** This chat's open work episodes, most recently active first (a chat episode is never a candidate). */
export function openEpisodes(db: Db, chatId: string, limit: number): EpisodeRow[] {
  return (
    db
      .prepare(
        "SELECT * FROM episodes WHERE chat_id = ? AND status = 'open' AND kind = 'work' ORDER BY last_activity_at DESC, episode_id DESC LIMIT ?",
      )
      .all(chatId, limit) as unknown as EpisodeDbRow[]
  ).map(episodeOf);
}

/**
 * This chat's open chat episode outside threads (the most recent, if more than one is somehow open); with
 * `person` and `since`, only when that person took part in it since then.
 */
export function openChatEpisode(
  db: Db,
  chatId: string,
  active?: { person: string; since: Date },
): EpisodeRow | undefined {
  const r = (
    active
      ? db
          .prepare(
            `SELECT e.* FROM episodes e JOIN episode_people p ON p.episode_id = e.episode_id
             WHERE e.chat_id = ? AND e.status = 'open' AND e.kind = 'chat' AND e.thread_id IS NULL
               AND p.person_id = ? AND p.last_at >= ?
             ORDER BY e.last_activity_at DESC, e.episode_id DESC LIMIT 1`,
          )
          .get(chatId, active.person, active.since.toISOString())
      : db
          .prepare(
            "SELECT * FROM episodes WHERE chat_id = ? AND status = 'open' AND kind = 'chat' AND thread_id IS NULL ORDER BY last_activity_at DESC, episode_id DESC LIMIT 1",
          )
          .get(chatId)
  ) as EpisodeDbRow | undefined;
  return r ? episodeOf(r) : undefined;
}

/**
 * Open episodes of a kind, any chat, idle since before `before`: the idle sweep's list. A work episode with
 * a follow-up still waiting stays open (T13); a chat episode with one is promoted by the sweep instead. The
 * owner's DM's conversations never idle out (owner decision 2026-12-13).
 */
export function idleEpisodes(db: Db, before: Date, kind?: EpisodeKind): EpisodeRow[] {
  return (
    db
      .prepare(
        `SELECT * FROM episodes WHERE status = 'open' AND conversation IS NULL AND last_activity_at < ?${kind ? " AND kind = ?" : ""}${
          kind === "chat"
            ? ""
            : ` AND NOT EXISTS (SELECT 1 FROM jobs j JOIN sessions s ON s.session_id = j.session_id
                 WHERE s.episode_id = episodes.episode_id AND j.kind = 'followup' AND j.status = 'active')`
        } ORDER BY last_activity_at`,
      )
      .all(before.toISOString(), ...(kind ? [kind] : [])) as unknown as EpisodeDbRow[]
  ).map(episodeOf);
}

/**
 * A chat episode becomes a work episode with this label; false when it isn't (or no longer) a chat one, or
 * it is one of the owner's DM's conversations (never promoted: there is nothing to route among).
 */
export function promoteEpisode(db: Db, episodeId: string, label: string): boolean {
  const r = db
    .prepare(
      "UPDATE episodes SET kind = 'work', label = ? WHERE episode_id = ? AND kind = 'chat' AND conversation IS NULL",
    )
    .run(label.slice(0, 60), episodeId);
  return Number(r.changes) === 1;
}

/** What a chat episode created that has to last, and so promotes it (`undefined`: nothing). */
export type LastingReason = "brief" | "approval" | "followup" | "topic";

/**
 * The first lasting thing this episode's sessions created: a coding-handoff brief, an approval (any kind,
 * pending or decided), a scheduled follow-up or job (not deleted), or a link to a topic (the episode's,
 * a session's, or a topic log entry a session wrote). Tool use alone is never lasting, and neither is being in
 * a topic's room (an incident room linked by a share: every conversation there reads the topic).
 */
export function lastingReason(db: Db, episodeId: string): LastingReason | undefined {
  const r = db
    .prepare(
      `SELECT CASE
         WHEN EXISTS (SELECT 1 FROM briefs b JOIN sessions s ON s.session_id = b.drafted_by_session_id
                      WHERE s.episode_id = :e) THEN 'brief'
         WHEN EXISTS (SELECT 1 FROM approvals a JOIN sessions s ON s.session_id = a.session_id
                      WHERE s.episode_id = :e) THEN 'approval'
         WHEN EXISTS (SELECT 1 FROM jobs j JOIN sessions s ON s.session_id = j.session_id
                      WHERE s.episode_id = :e AND j.status <> 'deleted') THEN 'followup'
         WHEN EXISTS (SELECT 1 FROM episodes x WHERE x.episode_id = :e AND x.topic_id IS NOT NULL
                      AND NOT EXISTS (SELECT 1 FROM topic_chats r WHERE r.topic_id = x.topic_id
                                      AND r.chat_id = x.chat_id AND r.via = 'share'))
           OR EXISTS (SELECT 1 FROM sessions y WHERE y.episode_id = :e AND y.topic_id IS NOT NULL
                      AND NOT EXISTS (SELECT 1 FROM topic_chats r WHERE r.topic_id = y.topic_id
                                      AND r.chat_id = y.chat_id AND r.via = 'share'))
           OR EXISTS (SELECT 1 FROM topic_log t JOIN sessions s ON s.session_id = t.session_id
                      WHERE s.episode_id = :e) THEN 'topic'
       END AS reason`,
    )
    .get({ e: episodeId }) as { reason: LastingReason | null };
  return r.reason ?? undefined;
}

/** Alert episodes this chat opened since `since` (the alert storm cap). */
export function countAlertEpisodes(db: Db, chatId: string, since: Date): number {
  return (
    db
      .prepare(
        "SELECT count(*) AS n FROM episodes WHERE chat_id = ? AND origin = 'alert' AND created_at >= ?",
      )
      .get(chatId, since.toISOString()) as { n: number }
  ).n;
}

// ---- Anchors and people ----

export interface Anchor {
  anchor: string;
  kind: string;
  /**
   * An incident key (T11): it matches only this long after it was last seen (the pack's "same incident"
   * window). Exact IDs have none.
   */
  windowMs?: number;
}

export function addAnchors(
  db: Db,
  episodeId: string,
  chatId: string,
  anchors: readonly Anchor[],
  at: Date,
): void {
  const stmt = db.prepare(
    `INSERT INTO episode_anchors (episode_id, chat_id, anchor, kind, first_seen_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (episode_id, anchor) DO UPDATE SET last_seen_at = excluded.last_seen_at,
       expires_at = excluded.expires_at`,
  );
  const iso = at.toISOString();
  for (const a of anchors)
    stmt.run(episodeId, chatId, a.anchor, a.kind, iso, iso, anchorExpiry(a, at) ?? null);
}

/** When an incident key stops matching (its window from this sighting); undefined for an exact ID. */
export function anchorExpiry(a: Anchor, at: Date): string | undefined {
  return a.windowMs === undefined ? undefined : new Date(at.getTime() + a.windowMs).toISOString();
}

/** Episodes of this chat holding any of the anchors, most recently active first (open and closed). */
export function episodesWithAnchors(
  db: Db,
  chatId: string,
  anchors: readonly string[],
  now: Date = new Date(),
): EpisodeRow[] {
  if (anchors.length === 0) return [];
  const marks = anchors.map(() => "?").join(", ");
  return (
    db
      .prepare(
        `SELECT DISTINCT e.* FROM episodes e JOIN episode_anchors a ON a.episode_id = e.episode_id
         WHERE a.chat_id = ? AND e.chat_id = ? AND a.anchor IN (${marks})
           AND (a.expires_at IS NULL OR a.expires_at >= ?)
         ORDER BY e.last_activity_at DESC, e.episode_id DESC`,
      )
      .all(chatId, chatId, ...anchors, now.toISOString()) as unknown as EpisodeDbRow[]
  ).map(episodeOf);
}

/** Which of the anchors this chat already knows (an episode of it holds them). */
export function knownAnchors(db: Db, chatId: string, anchors: readonly string[]): Set<string> {
  if (anchors.length === 0) return new Set();
  const marks = anchors.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT DISTINCT anchor FROM episode_anchors WHERE chat_id = ? AND anchor IN (${marks})`)
    .all(chatId, ...anchors) as Array<{ anchor: string }>;
  return new Set(rows.map((r) => r.anchor));
}

export function anchorsOf(db: Db, episodeId: string): string[] {
  return (
    db
      .prepare("SELECT anchor FROM episode_anchors WHERE episode_id = ? ORDER BY first_seen_at, anchor")
      .all(episodeId) as Array<{ anchor: string }>
  ).map((r) => r.anchor);
}

export function touchPerson(db: Db, episodeId: string, personId: string, at: Date): void {
  db.prepare(
    `INSERT INTO episode_people (episode_id, person_id, last_at) VALUES (?, ?, ?)
     ON CONFLICT (episode_id, person_id) DO UPDATE SET last_at = max(last_at, excluded.last_at)`,
  ).run(episodeId, personId, at.toISOString());
}

/** This person's open work episodes in this chat with activity of theirs since `since`, most recent first. */
export function activeEpisodesOf(db: Db, chatId: string, personId: string, since: Date): EpisodeRow[] {
  return (
    db
      .prepare(
        `SELECT e.* FROM episodes e JOIN episode_people p ON p.episode_id = e.episode_id
         WHERE e.chat_id = ? AND e.status = 'open' AND e.kind = 'work' AND p.person_id = ? AND p.last_at >= ?
         ORDER BY p.last_at DESC, e.episode_id DESC`,
      )
      .all(chatId, personId, since.toISOString()) as unknown as EpisodeDbRow[]
  ).map(episodeOf);
}

// ---- Chat messages ----

export interface ChatMessageRow {
  chatId: string;
  messageId: string;
  episodeId: string | undefined;
  sender: string;
  fromFushi: boolean;
  sentAt: string;
  threadId: string | undefined;
  parentId: string | undefined;
  rootId: string | undefined;
  text: string;
  /** Its content type when it isn't plain text or a post (migration 23); undefined for older rows. */
  contentType: string | undefined;
}

interface ChatMessageDbRow {
  chat_id: string;
  message_id: string;
  episode_id: string | null;
  sender: string;
  from_fushi: number;
  sent_at: string;
  thread_id: string | null;
  parent_id: string | null;
  root_id: string | null;
  text: string;
  content_type?: string | null;
}

const messageOf = (r: ChatMessageDbRow): ChatMessageRow => ({
  chatId: r.chat_id,
  messageId: r.message_id,
  episodeId: r.episode_id ?? undefined,
  sender: r.sender,
  fromFushi: r.from_fushi === 1,
  sentAt: r.sent_at,
  threadId: r.thread_id ?? undefined,
  parentId: r.parent_id ?? undefined,
  rootId: r.root_id ?? undefined,
  text: r.text,
  contentType: r.content_type ?? undefined,
});

/** A stored message's text is cut to this many characters (the table's CHECK). */
export const CHAT_MESSAGE_TEXT_MAX = 4096;

/** Chat message rows are kept this long (reply chains to older messages start fresh). */
export const CHAT_MESSAGE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** Records a message; a repeat keeps the row and only fills in the episode when the new one names it. */
export function recordChatMessage(
  db: Db,
  m: {
    chatId: string;
    messageId: string;
    episodeId?: string;
    sender: string;
    fromFushi: boolean;
    sentAt: Date;
    threadId?: string;
    parentId?: string;
    rootId?: string;
    text: string;
    /** The content type, when it isn't plain text or a post (a forwarded card, a file, a sticker). */
    contentType?: string;
  },
): void {
  db.prepare(
    `INSERT INTO chat_messages (chat_id, message_id, episode_id, sender, from_fushi, sent_at, thread_id, parent_id,
       root_id, text, content_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (chat_id, message_id) DO UPDATE SET episode_id = coalesce(excluded.episode_id, episode_id)`,
  ).run(
    m.chatId,
    m.messageId,
    m.episodeId ?? null,
    m.sender,
    m.fromFushi ? 1 : 0,
    m.sentAt.toISOString(),
    m.threadId ?? null,
    m.parentId ?? null,
    m.rootId ?? null,
    m.text.slice(0, CHAT_MESSAGE_TEXT_MAX),
    m.contentType === undefined || m.contentType === "text" || m.contentType === "post"
      ? null
      : m.contentType,
  );
}

/** Fills in a stored message's text (one recorded empty, read back later from the platform). */
export function setChatMessageText(db: Db, chatId: string, messageId: string, text: string): void {
  db.prepare("UPDATE chat_messages SET text = ? WHERE chat_id = ? AND message_id = ?").run(
    text.slice(0, CHAT_MESSAGE_TEXT_MAX),
    chatId,
    messageId,
  );
}

export function chatMessage(db: Db, chatId: string, messageId: string): ChatMessageRow | undefined {
  const r = db
    .prepare("SELECT * FROM chat_messages WHERE chat_id = ? AND message_id = ?")
    .get(chatId, messageId) as ChatMessageDbRow | undefined;
  return r ? messageOf(r) : undefined;
}

export function setMessageEpisode(
  db: Db,
  chatId: string,
  messageIds: readonly string[],
  episodeId: string,
): void {
  const stmt = db.prepare("UPDATE chat_messages SET episode_id = ? WHERE chat_id = ? AND message_id = ?");
  for (const id of messageIds) stmt.run(episodeId, chatId, id);
}

/** FUSHI's messages in an episode sent at or after `since`: the replies a correction moves along. */
export function fushiMessagesSince(db: Db, episodeId: string, since: string): string[] {
  return (
    db
      .prepare(
        "SELECT message_id FROM chat_messages WHERE episode_id = ? AND from_fushi = 1 AND sent_at >= ? ORDER BY sent_at",
      )
      .all(episodeId, since) as Array<{ message_id: string }>
  ).map((r) => r.message_id);
}

/** The newest message in a chat (anyone's), or undefined when none is recorded. */
export function latestChatMessageId(db: Db, chatId: string): string | undefined {
  const r = db
    .prepare(
      "SELECT message_id FROM chat_messages WHERE chat_id = ? ORDER BY sent_at DESC, message_id DESC LIMIT 1",
    )
    .get(chatId) as { message_id: string } | undefined;
  return r?.message_id;
}

/** The episode's last `n` messages, oldest first. */
export function recentMessages(db: Db, episodeId: string, n: number): ChatMessageRow[] {
  return (
    db
      .prepare(
        "SELECT * FROM chat_messages WHERE episode_id = ? ORDER BY sent_at DESC, message_id DESC LIMIT ?",
      )
      .all(episodeId, n) as unknown as ChatMessageDbRow[]
  )
    .map(messageOf)
    .reverse();
}

/**
 * A chat's stored messages that are typed text (no content type: plain text or a post, never a forward, a
 * file, an image, a card or a sticker), newest first, at most `limit`: where src/core/replychecks/known.ts
 * finds links already said there. The owner's `/fushi` commands and fushid's answers to them are left out.
 * `sender`: only that person's own (never FUSHI's); `since`: sent at or after it.
 */
export function typedChatTexts(
  db: Db,
  chatId: string,
  o: { sender?: string; since?: Date; limit: number },
): Array<{ sender: string; fromFushi: boolean; text: string }> {
  const since = o.since?.toISOString() ?? null;
  const sender = o.sender ?? null;
  return (
    db
      .prepare(
        `SELECT sender, from_fushi, text FROM chat_messages m
         WHERE chat_id = ? AND content_type IS NULL
           AND (? IS NULL OR sent_at >= ?)
           AND (? IS NULL OR (sender = ? AND from_fushi = 0))
           AND NOT EXISTS (SELECT 1 FROM command_messages c WHERE c.chat_id = m.chat_id AND c.message_id = m.message_id)
         ORDER BY sent_at DESC, message_id DESC LIMIT ?`,
      )
      .all(chatId, since, since, sender, sender, o.limit) as Array<{
      sender: string;
      from_fushi: number;
      text: string;
    }>
  ).map((r) => ({ sender: r.sender, fromFushi: r.from_fushi === 1, text: r.text }));
}

export function pruneChatMessages(db: Db, now: Date): number {
  const before = new Date(now.getTime() - CHAT_MESSAGE_RETENTION_MS).toISOString();
  const a = Number(db.prepare("DELETE FROM chat_messages WHERE sent_at < ?").run(before).changes);
  db.prepare("DELETE FROM routing_decisions WHERE at < ?").run(before);
  return a;
}

// ---- Asks ----

export interface AskCandidate {
  kind: "episode" | "topic";
  id: string;
  label: string;
}

export interface AskRow {
  askId: string;
  chatId: string;
  asker: string;
  held: unknown[];
  candidates: AskCandidate[];
  question: string;
  askMessageId: string | undefined;
  createdAt: string;
  expiresAt: string;
  status: "open" | "answered" | "expired";
  episodeId: string | undefined;
}

interface AskDbRow {
  ask_id: string;
  chat_id: string;
  asker: string;
  held: string;
  candidates: string;
  question: string;
  ask_message_id: string | null;
  created_at: string;
  expires_at: string;
  status: AskRow["status"];
  episode_id: string | null;
}

const askOf = (r: AskDbRow): AskRow => ({
  askId: r.ask_id,
  chatId: r.chat_id,
  asker: r.asker,
  held: JSON.parse(r.held) as unknown[],
  candidates: JSON.parse(r.candidates) as AskCandidate[],
  question: r.question,
  askMessageId: r.ask_message_id ?? undefined,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  status: r.status,
  episodeId: r.episode_id ?? undefined,
});

export function createAsk(
  db: Db,
  a: {
    askId: string;
    chatId: string;
    asker: string;
    held: unknown[];
    candidates: AskCandidate[];
    question: string;
    at: Date;
    expiresAt: Date;
  },
): void {
  db.prepare(
    `INSERT INTO route_asks (ask_id, chat_id, asker, held, candidates, question, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    a.askId,
    a.chatId,
    a.asker,
    JSON.stringify(a.held),
    JSON.stringify(a.candidates),
    a.question,
    a.at.toISOString(),
    a.expiresAt.toISOString(),
  );
}

export function setAskMessage(db: Db, askId: string, messageId: string): void {
  db.prepare("UPDATE route_asks SET ask_message_id = ? WHERE ask_id = ?").run(messageId, askId);
}

export function getAsk(db: Db, askId: string): AskRow | undefined {
  const r = db.prepare("SELECT * FROM route_asks WHERE ask_id = ?").get(askId) as AskDbRow | undefined;
  return r ? askOf(r) : undefined;
}

/** The sender's unexpired open ask in this chat, newest first. */
export function openAskFor(db: Db, chatId: string, asker: string, now: Date): AskRow | undefined {
  const r = db
    .prepare(
      `SELECT * FROM route_asks WHERE chat_id = ? AND asker = ? AND status = 'open' AND expires_at > ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(chatId, asker, now.toISOString()) as AskDbRow | undefined;
  return r ? askOf(r) : undefined;
}

/** The ask posted as this message of this chat. */
export function askByMessage(db: Db, chatId: string, messageId: string): AskRow | undefined {
  const r = db
    .prepare("SELECT * FROM route_asks WHERE chat_id = ? AND ask_message_id = ?")
    .get(chatId, messageId) as AskDbRow | undefined;
  return r ? askOf(r) : undefined;
}

/** Open asks past their expiry (one chat, or every chat), oldest first. */
export function expiredAsks(db: Db, now: Date, chatId?: string): AskRow[] {
  const rows =
    chatId === undefined
      ? db
          .prepare("SELECT * FROM route_asks WHERE status = 'open' AND expires_at <= ? ORDER BY created_at")
          .all(now.toISOString())
      : db
          .prepare(
            "SELECT * FROM route_asks WHERE status = 'open' AND expires_at <= ? AND chat_id = ? ORDER BY created_at",
          )
          .all(now.toISOString(), chatId);
  return (rows as unknown as AskDbRow[]).map(askOf);
}

/** Resolves an open ask; false when it was no longer open. */
export function resolveAsk(
  db: Db,
  askId: string,
  status: "answered" | "expired",
  episodeId: string | undefined,
  at: Date,
): boolean {
  const r = db
    .prepare(
      "UPDATE route_asks SET status = ?, episode_id = ?, resolved_at = ? WHERE ask_id = ? AND status = 'open'",
    )
    .run(status, episodeId ?? null, at.toISOString(), askId);
  return Number(r.changes) === 1;
}

// ---- Decisions ----

export interface DecisionRow {
  decisionId: number;
  dedupId: string;
  chatId: string;
  messageId: string | undefined;
  sender: string;
  episodeId: string | undefined;
  method: string;
  candidates: string[];
  modelMs: number | undefined;
  turn: unknown;
  correctedFrom: string | undefined;
  at: string;
}

interface DecisionDbRow {
  decision_id: number;
  dedup_id: string;
  chat_id: string;
  message_id: string | null;
  sender: string;
  episode_id: string | null;
  method: string;
  candidates: string;
  model_ms: number | null;
  turn: string | null;
  corrected_from: string | null;
  at: string;
}

const decisionOf = (r: DecisionDbRow): DecisionRow => ({
  decisionId: r.decision_id,
  dedupId: r.dedup_id,
  chatId: r.chat_id,
  messageId: r.message_id ?? undefined,
  sender: r.sender,
  episodeId: r.episode_id ?? undefined,
  method: r.method,
  candidates: JSON.parse(r.candidates) as string[],
  modelMs: r.model_ms ?? undefined,
  turn: r.turn === null ? undefined : (JSON.parse(r.turn) as unknown),
  correctedFrom: r.corrected_from ?? undefined,
  at: r.at,
});

export function recordDecision(
  db: Db,
  d: {
    dedupId: string;
    chatId: string;
    messageId?: string;
    sender: string;
    episodeId?: string;
    method: string;
    candidates?: readonly string[];
    modelMs?: number;
    turn?: unknown;
    correctedFrom?: string;
    at: Date;
  },
): number {
  const r = db
    .prepare(
      `INSERT INTO routing_decisions (dedup_id, chat_id, message_id, sender, episode_id, method, candidates, model_ms,
         turn, corrected_from, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      d.dedupId,
      d.chatId,
      d.messageId ?? null,
      d.sender,
      d.episodeId ?? null,
      d.method,
      JSON.stringify(d.candidates ?? []),
      d.modelMs ?? null,
      d.turn === undefined ? null : JSON.stringify(d.turn),
      d.correctedFrom ?? null,
      d.at.toISOString(),
    );
  return Number(r.lastInsertRowid);
}

/** The sender's last decision in this chat that routed a message to an episode, at or after `since`. */
export function lastDecisionFor(
  db: Db,
  chatId: string,
  sender: string,
  since: Date,
): DecisionRow | undefined {
  const r = db
    .prepare(
      `SELECT * FROM routing_decisions WHERE chat_id = ? AND sender = ? AND episode_id IS NOT NULL AND turn IS NOT NULL
         AND at >= ? ORDER BY decision_id DESC LIMIT 1`,
    )
    .get(chatId, sender, since.toISOString()) as DecisionDbRow | undefined;
  return r ? decisionOf(r) : undefined;
}

/** The last message a person had routed to this episode. */
export function lastDecisionOfEpisode(db: Db, episodeId: string): DecisionRow | undefined {
  const r = db
    .prepare(
      "SELECT * FROM routing_decisions WHERE episode_id = ? AND turn IS NOT NULL ORDER BY decision_id DESC LIMIT 1",
    )
    .get(episodeId) as DecisionDbRow | undefined;
  return r ? decisionOf(r) : undefined;
}

/** The decision that routed one message (by dedup ID) to this episode, the latest if it was corrected. */
export function decisionOfEpisodeMessage(
  db: Db,
  episodeId: string,
  dedupId: string,
): DecisionRow | undefined {
  const r = db
    .prepare(
      "SELECT * FROM routing_decisions WHERE episode_id = ? AND dedup_id = ? AND turn IS NOT NULL ORDER BY decision_id DESC LIMIT 1",
    )
    .get(episodeId, dedupId) as DecisionDbRow | undefined;
  return r ? decisionOf(r) : undefined;
}

export function decisionsOf(db: Db, chatId: string): DecisionRow[] {
  return (
    db
      .prepare("SELECT * FROM routing_decisions WHERE chat_id = ? ORDER BY decision_id")
      .all(chatId) as unknown as DecisionDbRow[]
  ).map(decisionOf);
}

// ---- Topics (the router's side; T11 owns the log) ----

export interface TopicCandidateRow {
  topicId: string;
  title: string;
  summary: string;
  anchorId: string | undefined;
  lastActiveAt: string;
}

export function createTopic(
  db: Db,
  t: {
    topicId: string;
    title: string;
    anchorId?: string;
    summary?: string;
    longRunning?: boolean;
    kind?: "incident" | "project";
    createdVia?: "key" | "share" | "owner" | "owner_link" | "suggestion";
    at: Date;
  },
): void {
  const at = t.at.toISOString();
  db.prepare(
    `INSERT INTO topics (topic_id, title, anchor_id, summary, long_running, created_at, updated_at, last_active_at,
       kind, created_via)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    t.topicId,
    t.title,
    t.anchorId ?? null,
    t.summary ?? "",
    t.longRunning ? 1 : 0,
    at,
    at,
    at,
    t.kind ?? "incident",
    t.createdVia ?? null,
  );
}

export function linkTopicToChat(db: Db, topicId: string, chatId: string, at: Date): void {
  db.prepare("INSERT OR IGNORE INTO topic_chats (topic_id, chat_id, linked_at) VALUES (?, ?, ?)").run(
    topicId,
    chatId,
    at.toISOString(),
  );
}

export function setTopicLongRunning(db: Db, topicId: string, longRunning: boolean): void {
  db.prepare("UPDATE topics SET long_running = ? WHERE topic_id = ?").run(longRunning ? 1 : 0, topicId);
}

export function touchTopic(db: Db, topicId: string, at: Date): void {
  db.prepare(
    "UPDATE topics SET last_active_at = max(coalesce(last_active_at, ''), ?) WHERE topic_id = ?",
  ).run(at.toISOString(), topicId);
}

const TOPIC_COLUMNS = `t.topic_id, t.title, t.summary, t.anchor_id,
  coalesce(t.last_active_at, t.updated_at) AS last_active_at`;
const LIVE_TOPIC =
  "t.long_running = 1 AND t.merged_into IS NULL AND t.status <> 'resolved' AND t.archived_at IS NULL AND c.unlinked_at IS NULL";

const topicOf = (r: {
  topic_id: string;
  title: string;
  summary: string;
  anchor_id: string | null;
  last_active_at: string;
}): TopicCandidateRow => ({
  topicId: r.topic_id,
  title: r.title,
  summary: r.summary,
  anchorId: r.anchor_id ?? undefined,
  lastActiveAt: r.last_active_at,
});

/** Long-running topics linked to this chat, most recently active first. They never auto-close. */
export function longRunningTopics(db: Db, chatId: string, limit: number): TopicCandidateRow[] {
  return (
    db
      .prepare(
        `SELECT ${TOPIC_COLUMNS} FROM topics t JOIN topic_chats c ON c.topic_id = t.topic_id
         WHERE c.chat_id = ? AND ${LIVE_TOPIC} ORDER BY last_active_at DESC, t.topic_id DESC LIMIT ?`,
      )
      .all(chatId, limit) as never[]
  ).map(topicOf);
}

/** Live topics linked to this chat holding one of these keys (its primary one, or a key in `topic_anchors`). */
export function topicsWithAnchors(
  db: Db,
  chatId: string,
  anchors: readonly string[],
  now: Date = new Date(),
): TopicCandidateRow[] {
  if (anchors.length === 0) return [];
  const marks = anchors.map(() => "?").join(", ");
  return (
    db
      .prepare(
        `SELECT ${TOPIC_COLUMNS} FROM topics t JOIN topic_chats c ON c.topic_id = t.topic_id
         WHERE c.chat_id = ? AND ${LIVE_TOPIC}
           AND (t.anchor_id IN (${marks}) OR EXISTS (SELECT 1 FROM topic_anchors k WHERE k.topic_id = t.topic_id
                AND k.anchor IN (${marks}) AND (k.expires_at IS NULL OR k.expires_at >= ?)))
         ORDER BY last_active_at DESC, t.topic_id DESC`,
      )
      .all(chatId, ...anchors, ...anchors, now.toISOString()) as never[]
  ).map(topicOf);
}

/** The newest rolling summary of any session of the episode (what a fresh session is seeded from). */
/**
 * The runtime conversation a conversation of the owner's DM resumes in its next session (owner decision
 * 2026-12-13): the latest session's (its SDK session ID), job runs left out, only when the skills check
 * ended that session (fushid's own housekeeping, like a restart). A session the owner killed, or one
 * `/fushi new` closed, is never resumed: that drops what steered it, so the next one starts fresh.
 */
export function resumableConversationRef(db: Db, episodeId: string): string | undefined {
  const r = db
    .prepare(
      "SELECT session_id, sdk_session_id FROM sessions WHERE episode_id = ? AND sdk_session_id IS NOT NULL AND job_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .get(episodeId) as { session_id: string; sdk_session_id: string } | undefined;
  if (!r) return undefined;
  const ended = db
    .prepare(
      "SELECT actor FROM audit WHERE kind = 'session.kill' AND json_extract(refs, '$.sessionId') = ? ORDER BY audit_id DESC LIMIT 1",
    )
    .get(r.session_id) as { actor: string } | undefined;
  return ended?.actor === "skills-check" ? r.sdk_session_id : undefined;
}

/**
 * Binds a thread to an episode that has none (a coding session's or a job run's side lane in the owner's
 * DM, owner decision 2026-12-13), so the thread's later messages find it by the thread alone; false when the
 * episode has a thread or the chat's thread is another episode's.
 */
export function bindEpisodeThread(db: Db, episodeId: string, chatId: string, threadId: string): boolean {
  const r = db
    .prepare(
      `UPDATE episodes SET thread_id = ? WHERE episode_id = ? AND thread_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM episodes WHERE chat_id = ? AND thread_id = ?)`,
    )
    .run(threadId, episodeId, chatId, threadId);
  return Number(r.changes) === 1;
}

/**
 * The platform refused to post in the episode's thread (owner decision 2026-12-13): its messages go into the
 * chat itself from now on, labelled with its lane. True the first time.
 */
export function markThreadless(db: Db, episodeId: string, at: Date): boolean {
  const r = db
    .prepare("UPDATE episodes SET threadless_at = ? WHERE episode_id = ? AND threadless_at IS NULL")
    .run(at.toISOString(), episodeId);
  return Number(r.changes) === 1;
}

/**
 * The label a lane's message carries in the chat itself when it can't have its thread: FUSHI's own words
 * and IDs, never a session's text (`coding <brief>`, `job <job>`, `thread`); undefined for any other episode.
 */
export function laneLabel(db: Db, episodeId: string): string | undefined {
  const ep = getEpisode(db, episodeId);
  if (!ep) return undefined;
  const s = db
    .prepare(
      "SELECT brief_id, job_id FROM sessions WHERE episode_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .get(episodeId) as { brief_id: string | null; job_id: string | null } | undefined;
  if (ep.origin === "coding" || s?.brief_id) return `coding ${s?.brief_id ?? ep.episodeId}`;
  if (ep.origin === "job" || s?.job_id) return `job ${s?.job_id ?? ep.episodeId}`;
  if (ep.conversation === "thread") return "thread";
  return undefined;
}

/**
 * Records an episode's first message (its root) when it has none: a job run's first message in the owner's
 * DM starts its thread, as a coding session's header does (owner decision 2026-12-13).
 */
export function setEpisodeRoot(db: Db, episodeId: string, messageId: string): boolean {
  const r = db
    .prepare("UPDATE episodes SET root_message_id = ? WHERE episode_id = ? AND root_message_id IS NULL")
    .run(messageId, episodeId);
  return Number(r.changes) === 1;
}

/**
 * The thread a session's cards and lines go in, in the owner's DM (owner decision 2026-12-13): the root
 * (first message) of a thread conversation, a coding session's or an owner job run's episode, its episode,
 * what kind of lane it is and whether the platform refused its thread; undefined for the main conversation,
 * a group, or one with no root yet.
 */
export function sessionThread(
  db: Db,
  sessionId: string,
): { root: string; episodeId: string; kind: "coding" | "job" | "thread"; threadless: boolean } | undefined {
  const r = db
    .prepare(
      `SELECT e.episode_id AS episodeId, e.root_message_id AS root, e.conversation AS conversation, e.origin AS origin,
         e.threadless_at AS threadless, s.profile AS profile, s.job_id AS jobId
       FROM sessions s JOIN episodes e ON e.episode_id = s.episode_id
       WHERE s.session_id = ? AND s.profile <> 'group'
         AND (e.conversation = 'thread' OR e.origin IN ('coding', 'job') OR s.profile = 'coding' OR s.job_id IS NOT NULL)`,
    )
    .get(sessionId) as
    | {
        episodeId: string;
        root: string | null;
        conversation: string | null;
        origin: string;
        threadless: string | null;
        profile: string;
        jobId: string | null;
      }
    | undefined;
  if (!r?.root) return undefined;
  const kind =
    r.origin === "coding" || r.profile === "coding"
      ? "coding"
      : r.origin === "job" || r.jobId !== null
        ? "job"
        : "thread";
  return { root: r.root, episodeId: r.episodeId, kind, threadless: r.threadless !== null };
}

/** The root of a session's thread in the owner's DM (`sessionThread`), if it has one. */
export function threadRootOfSession(db: Db, sessionId: string): string | undefined {
  return sessionThread(db, sessionId)?.root;
}

export function lastSessionSummary(db: Db, episodeId: string): string | undefined {
  const r = db
    .prepare(
      "SELECT rolling_summary FROM sessions WHERE episode_id = ? AND rolling_summary <> '' ORDER BY created_at DESC LIMIT 1",
    )
    .get(episodeId) as { rolling_summary: string } | undefined;
  return r?.rolling_summary;
}
