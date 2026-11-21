// Topic rows (T11, walkthrough §2.6): topics with their kind and lifecycle, the keys that link chats, the
// chats they are linked to (an owner's unlink sticks), relations, merges (with the moves an unmerge
// reverses), the append-only log and its read filter, notices, cards and pending shares. Only the Linker
// (./linker.ts) and the session tools call these. The log is append-only in the schema; a topic's rows go
// only through `deleteTopic`, which marks it `deleting` first (the owner's confirmed delete).
import { type Anchor, anchorExpiry, type Db, sessionMarkNow } from "../registry/index.ts";

export type TopicKind = "incident" | "project";
/** A project's `done` is stored as `resolved` (the shipped CHECK); readers see `done`. */
export type TopicStatus = "open" | "mitigated" | "resolved" | "done";
export type CreatedVia = "key" | "share" | "owner" | "owner_link" | "suggestion";
export type EntryKind = "fact" | "decision" | "status" | "note" | "merge";
export type EntryClass = "group_safe" | "owner_only";
export type Relation = "related" | "caused_by" | "follow_up_of" | "part_of";
export type TopicEvent =
  | "created"
  | "linked"
  | "unlinked"
  | "merged"
  | "unmerged"
  | "related"
  | "unrelated"
  | "reopened"
  | "renamed"
  | "archived"
  | "resolved";

export interface TopicRow {
  topicId: string;
  kind: TopicKind;
  title: string;
  anchorId: string | undefined;
  status: TopicStatus;
  mergedInto: string | undefined;
  summary: string;
  createdAt: string;
  lastActiveAt: string;
  createdVia: CreatedVia | undefined;
  labels: string[];
  resolvedAt: string | undefined;
  archivedAt: string | undefined;
  nudgedAt: string | undefined;
}

interface TopicDbRow {
  topic_id: string;
  kind: TopicKind;
  title: string;
  anchor_id: string | null;
  status: "open" | "mitigated" | "resolved";
  merged_into: string | null;
  summary: string;
  created_at: string;
  updated_at: string;
  last_active_at: string | null;
  created_via: CreatedVia | null;
  labels: string;
  resolved_at: string | null;
  archived_at: string | null;
  nudged_at: string | null;
}

const topicOf = (r: TopicDbRow): TopicRow => ({
  topicId: r.topic_id,
  kind: r.kind,
  title: r.title,
  anchorId: r.anchor_id ?? undefined,
  status: r.kind === "project" && r.status === "resolved" ? "done" : r.status,
  mergedInto: r.merged_into ?? undefined,
  summary: r.summary,
  createdAt: r.created_at,
  lastActiveAt: r.last_active_at ?? r.updated_at,
  createdVia: r.created_via ?? undefined,
  labels: JSON.parse(r.labels) as string[],
  resolvedAt: r.resolved_at ?? undefined,
  archivedAt: r.archived_at ?? undefined,
  nudgedAt: r.nudged_at ?? undefined,
});

export function getTopic(db: Db, topicId: string): TopicRow | undefined {
  const r = db.prepare("SELECT * FROM topics WHERE topic_id = ?").get(topicId) as TopicDbRow | undefined;
  return r ? topicOf(r) : undefined;
}

/** The topic a (possibly merged) topic redirects to. */
export function finalTopic(db: Db, topicId: string): TopicRow | undefined {
  let t = getTopic(db, topicId);
  for (let i = 0; t?.mergedInto && i < 20; i++) t = getTopic(db, t.mergedInto);
  return t;
}

/** Not merged, not archived. */
export const isLive = (t: TopicRow | undefined): t is TopicRow =>
  t !== undefined && t.mergedInto === undefined && t.archivedAt === undefined;

/** `T<n>` for incidents, `P<n>` for projects, each its own sequence. */
export function nextTopicId(db: Db, kind: TopicKind): string {
  const prefix = kind === "incident" ? "T" : "P";
  const r = db
    .prepare(
      `SELECT max(CAST(substr(topic_id, 2) AS INTEGER)) AS n FROM topics
       WHERE substr(topic_id, 1, 1) = ? AND substr(topic_id, 2) GLOB '[0-9]*'`,
    )
    .get(prefix) as { n: number | null };
  return `${prefix}${(r.n ?? 0) + 1}`;
}

export function insertTopic(
  db: Db,
  t: { topicId: string; kind: TopicKind; title: string; anchorId?: string; via: CreatedVia; at: Date },
): void {
  const at = t.at.toISOString();
  db.prepare(
    `INSERT INTO topics (topic_id, title, anchor_id, summary, long_running, created_at, updated_at, last_active_at,
       kind, created_via)
     VALUES (?, ?, ?, '', 1, ?, ?, ?, ?, ?)`,
  ).run(t.topicId, t.title.slice(0, 80), t.anchorId ?? null, at, at, at, t.kind, t.via);
}

export function touchTopicRow(db: Db, topicId: string, at: Date): void {
  db.prepare(
    "UPDATE topics SET last_active_at = max(coalesce(last_active_at, ''), ?), updated_at = ? WHERE topic_id = ?",
  ).run(at.toISOString(), at.toISOString(), topicId);
}

export function renameTopic(db: Db, topicId: string, title: string, at: Date): void {
  db.prepare("UPDATE topics SET title = ?, updated_at = ? WHERE topic_id = ?").run(
    title.slice(0, 80),
    at.toISOString(),
    topicId,
  );
}

/** Sets the stored status (`done` as `resolved`), with when it ended. */
export function setTopicStatus(db: Db, topicId: string, status: TopicStatus, at: Date): void {
  const stored = status === "done" ? "resolved" : status;
  const ended = stored === "resolved";
  db.prepare(
    "UPDATE topics SET status = ?, resolved_at = ?, nudged_at = NULL, updated_at = ? WHERE topic_id = ?",
  ).run(stored, ended ? at.toISOString() : null, at.toISOString(), topicId);
}

export function setArchived(db: Db, topicId: string, at: Date | undefined): void {
  db.prepare("UPDATE topics SET archived_at = ?, nudged_at = NULL WHERE topic_id = ?").run(
    at ? at.toISOString() : null,
    topicId,
  );
}

export function setNudged(db: Db, topicId: string, at: Date): void {
  db.prepare("UPDATE topics SET nudged_at = ? WHERE topic_id = ?").run(at.toISOString(), topicId);
}

export function addLabel(db: Db, topicId: string, label: string): void {
  const t = getTopic(db, topicId);
  if (!t || t.labels.includes(label)) return;
  db.prepare("UPDATE topics SET labels = ? WHERE topic_id = ?").run(
    JSON.stringify([...t.labels, label]),
    topicId,
  );
}

export function removeLabel(db: Db, topicId: string, label: string): void {
  const t = getTopic(db, topicId);
  if (!t) return;
  db.prepare("UPDATE topics SET labels = ? WHERE topic_id = ?").run(
    JSON.stringify(t.labels.filter((l) => l !== label)),
    topicId,
  );
}

/** Every topic, newest activity first (`archived`: only archived ones, else only the rest; merged left out). */
export function listTopics(db: Db, o: { archived: boolean }): TopicRow[] {
  return (
    db
      .prepare(
        `SELECT * FROM topics WHERE merged_into IS NULL AND deleting = 0 AND archived_at IS ${o.archived ? "NOT NULL" : "NULL"}
         ORDER BY coalesce(last_active_at, updated_at) DESC, topic_id DESC`,
      )
      .all() as unknown as TopicDbRow[]
  ).map(topicOf);
}

// ---- Keys ----

export function addTopicKey(db: Db, topicId: string, a: Anchor, at: Date): void {
  const iso = at.toISOString();
  db.prepare(
    `INSERT INTO topic_anchors (topic_id, anchor, kind, added_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (topic_id, anchor) DO UPDATE SET last_seen_at = excluded.last_seen_at,
       expires_at = excluded.expires_at`,
  ).run(topicId, a.anchor, a.kind, iso, iso, anchorExpiry(a, at) ?? null);
}

/** Live topics holding this key (their primary one, or a key in `topic_anchors` within its window). */
export function topicsHoldingKey(db: Db, anchor: string, now: Date): TopicRow[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT t.* FROM topics t LEFT JOIN topic_anchors k ON k.topic_id = t.topic_id AND k.anchor = ?
         WHERE t.merged_into IS NULL AND t.archived_at IS NULL AND t.deleting = 0
           AND (t.anchor_id = ? OR (k.anchor IS NOT NULL AND (k.expires_at IS NULL OR k.expires_at >= ?)))
         ORDER BY t.created_at, t.topic_id`,
      )
      .all(anchor, anchor, now.toISOString()) as unknown as TopicDbRow[]
  ).map(topicOf);
}

export function topicKeys(db: Db, topicId: string): Anchor[] {
  return (
    db
      .prepare("SELECT anchor, kind FROM topic_anchors WHERE topic_id = ? ORDER BY added_at, anchor")
      .all(topicId) as Array<{ anchor: string; kind: string }>
  ).map((r) => ({ anchor: r.anchor, kind: r.kind }));
}

/** Episodes in other chats than `chatId` holding this key: open, or closed since `closedSince`, in window. */
export function otherEpisodesWithKey(
  db: Db,
  anchor: string,
  chatId: string,
  now: Date,
  closedSince: Date,
): Array<{ episodeId: string; chatId: string; topicId: string | undefined }> {
  return (
    db
      .prepare(
        `SELECT e.episode_id, e.chat_id, e.topic_id FROM episode_anchors a JOIN episodes e ON e.episode_id = a.episode_id
         WHERE a.anchor = ? AND a.chat_id <> ? AND (a.expires_at IS NULL OR a.expires_at >= ?)
           AND (e.status = 'open' OR e.closed_at >= ?)
         ORDER BY e.last_activity_at DESC`,
      )
      .all(anchor, chatId, now.toISOString(), closedSince.toISOString()) as Array<{
      episode_id: string;
      chat_id: string;
      topic_id: string | null;
    }>
  ).map((r) => ({ episodeId: r.episode_id, chatId: r.chat_id, topicId: r.topic_id ?? undefined }));
}

/** Open episodes of this chat holding the key (in window). */
export function chatEpisodesWithKey(db: Db, chatId: string, anchor: string, now: Date): string[] {
  return (
    db
      .prepare(
        `SELECT e.episode_id FROM episode_anchors a JOIN episodes e ON e.episode_id = a.episode_id
         WHERE a.chat_id = ? AND a.anchor = ? AND e.status = 'open' AND (a.expires_at IS NULL OR a.expires_at >= ?)`,
      )
      .all(chatId, anchor, now.toISOString()) as Array<{ episode_id: string }>
  ).map((r) => r.episode_id);
}

// ---- Chats ----

export interface TopicChatRow {
  topicId: string;
  chatId: string;
  linkedAt: string;
  via: string | undefined;
  unlinkedAt: string | undefined;
  unlinkedBy: string | undefined;
}

const chatOf = (r: {
  topic_id: string;
  chat_id: string;
  linked_at: string;
  via: string | null;
  unlinked_at: string | null;
  unlinked_by: string | null;
}): TopicChatRow => ({
  topicId: r.topic_id,
  chatId: r.chat_id,
  linkedAt: r.linked_at,
  via: r.via ?? undefined,
  unlinkedAt: r.unlinked_at ?? undefined,
  unlinkedBy: r.unlinked_by ?? undefined,
});

export function topicChat(db: Db, topicId: string, chatId: string): TopicChatRow | undefined {
  const r = db.prepare("SELECT * FROM topic_chats WHERE topic_id = ? AND chat_id = ?").get(topicId, chatId) as
    | Parameters<typeof chatOf>[0]
    | undefined;
  return r ? chatOf(r) : undefined;
}

/** The chats a topic is linked to now. */
export function topicChats(db: Db, topicId: string): TopicChatRow[] {
  return (
    db
      .prepare(
        "SELECT * FROM topic_chats WHERE topic_id = ? AND unlinked_at IS NULL ORDER BY linked_at, chat_id",
      )
      .all(topicId) as Array<Parameters<typeof chatOf>[0]>
  ).map(chatOf);
}

/** Links a chat; `owner_unlinked` when the owner unlinked it from this topic (that sticks). */
export function linkChat(
  db: Db,
  topicId: string,
  chatId: string,
  via: string,
  at: Date,
  o: { force?: boolean } = {},
): "linked" | "already" | "owner_unlinked" {
  const cur = topicChat(db, topicId, chatId);
  if (cur && cur.unlinkedAt === undefined) return "already";
  if (cur && cur.unlinkedBy === "owner" && !o.force) return "owner_unlinked";
  if (cur)
    db.prepare(
      "UPDATE topic_chats SET unlinked_at = NULL, unlinked_by = NULL, via = ?, linked_at = ? WHERE topic_id = ? AND chat_id = ?",
    ).run(via, at.toISOString(), topicId, chatId);
  else
    db.prepare("INSERT INTO topic_chats (topic_id, chat_id, linked_at, via) VALUES (?, ?, ?, ?)").run(
      topicId,
      chatId,
      at.toISOString(),
      via,
    );
  return "linked";
}

export function unlinkChat(
  db: Db,
  topicId: string,
  chatId: string,
  by: "owner" | "archive",
  at: Date,
): boolean {
  const r = db
    .prepare(
      "UPDATE topic_chats SET unlinked_at = ?, unlinked_by = ? WHERE topic_id = ? AND chat_id = ? AND unlinked_at IS NULL",
    )
    .run(at.toISOString(), by, topicId, chatId);
  return Number(r.changes) > 0;
}

/** The archive's unlinks undone (a reopen); the owner's stay. */
export function relinkArchived(db: Db, topicId: string): void {
  db.prepare(
    "UPDATE topic_chats SET unlinked_at = NULL, unlinked_by = NULL WHERE topic_id = ? AND unlinked_by = 'archive'",
  ).run(topicId);
}

/** Live topics linked to this chat. */
export function chatTopics(db: Db, chatId: string): TopicRow[] {
  return (
    db
      .prepare(
        `SELECT t.* FROM topics t JOIN topic_chats c ON c.topic_id = t.topic_id
         WHERE c.chat_id = ? AND c.unlinked_at IS NULL AND t.merged_into IS NULL AND t.archived_at IS NULL
           AND t.deleting = 0
         ORDER BY coalesce(t.last_active_at, t.updated_at) DESC`,
      )
      .all(chatId) as unknown as TopicDbRow[]
  ).map(topicOf);
}

/** The live topic this chat is the room of (linked by a shared incident room). */
export function roomTopic(db: Db, chatId: string): TopicRow | undefined {
  const r = db
    .prepare(
      `SELECT t.* FROM topics t JOIN topic_chats c ON c.topic_id = t.topic_id
       WHERE c.chat_id = ? AND c.via = 'share' AND c.unlinked_at IS NULL AND t.merged_into IS NULL
         AND t.archived_at IS NULL AND t.deleting = 0
       ORDER BY c.linked_at DESC LIMIT 1`,
    )
    .get(chatId) as TopicDbRow | undefined;
  return r ? topicOf(r) : undefined;
}

/** Sets an episode's topic and its open sessions' (or clears both). */
export function setEpisodeTopic(db: Db, episodeId: string, topicId: string | undefined): string[] {
  db.prepare("UPDATE episodes SET topic_id = ? WHERE episode_id = ?").run(topicId ?? null, episodeId);
  const sessions = (
    db
      .prepare("SELECT session_id FROM sessions WHERE episode_id = ? AND status <> 'closed'")
      .all(episodeId) as Array<{ session_id: string }>
  ).map((r) => r.session_id);
  db.prepare("UPDATE sessions SET topic_id = ? WHERE episode_id = ? AND status <> 'closed'").run(
    topicId ?? null,
    episodeId,
  );
  return sessions;
}

export function episodeTopic(db: Db, episodeId: string): string | undefined {
  const r = db.prepare("SELECT topic_id FROM episodes WHERE episode_id = ?").get(episodeId) as
    | { topic_id: string | null }
    | undefined;
  return r?.topic_id ?? undefined;
}

/** A chat's episodes in a topic (for an unlink). */
export function chatEpisodesOfTopic(db: Db, topicId: string, chatId: string): string[] {
  return (
    db
      .prepare("SELECT episode_id FROM episodes WHERE topic_id = ? AND chat_id = ?")
      .all(topicId, chatId) as Array<{
      episode_id: string;
    }>
  ).map((r) => r.episode_id);
}

// ---- The log ----

export interface EntryRow {
  entryId: number;
  topicId: string;
  at: string;
  kind: EntryKind;
  class: EntryClass;
  text: string;
  links: string[];
  author: string;
  sessionId: string | undefined;
  chatId: string | undefined;
  messageId: string | undefined;
  status: TopicStatus | undefined;
  event: TopicEvent | undefined;
  /** The author session's mark at the write: its first source, "" clean, undefined not recorded. */
  authorMark: string | undefined;
}

interface EntryDbRow {
  entry_id: number;
  topic_id: string;
  at: string;
  kind: EntryKind;
  class: EntryClass;
  text: string;
  links: string;
  author: string;
  session_id: string | null;
  chat_id: string | null;
  message_id: string | null;
  status: TopicStatus | null;
  event: TopicEvent | null;
  author_mark?: string | null;
}

const entryOf = (r: EntryDbRow): EntryRow => ({
  entryId: r.entry_id,
  topicId: r.topic_id,
  at: r.at,
  kind: r.kind,
  class: r.class,
  text: r.text,
  links: JSON.parse(r.links) as string[],
  author: r.author,
  sessionId: r.session_id ?? undefined,
  chatId: r.chat_id ?? undefined,
  messageId: r.message_id ?? undefined,
  status: r.status ?? undefined,
  event: r.event ?? undefined,
  authorMark: r.author_mark ?? undefined,
});

export interface NewEntry {
  topicId: string;
  kind: EntryKind;
  class: EntryClass;
  text: string;
  links?: readonly string[];
  author: string;
  sessionId?: string;
  chatId?: string;
  messageId?: string;
  status?: TopicStatus;
  event?: TopicEvent;
  at: Date;
  /**
   * The author session's mark at the write (migration 23): its first source when marked, "" when clean.
   * Undefined: no session wrote it (fushid, the owner's command).
   */
  authorMark?: string;
}

export function appendEntry(db: Db, e: NewEntry): number {
  const r = db
    .prepare(
      `INSERT INTO topic_log (topic_id, at, kind, class, text, links, author, session_id, chat_id, message_id, status, event,
         author_mark)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      e.topicId,
      e.at.toISOString(),
      e.kind,
      e.class,
      e.text.slice(0, 1000),
      JSON.stringify(e.links ?? []),
      e.author,
      e.sessionId ?? null,
      e.chatId ?? null,
      e.messageId ?? null,
      e.status ?? null,
      e.event ?? null,
      e.authorMark ?? null,
    );
  touchTopicRow(db, e.topicId, e.at);
  refreshSummary(db, e.topicId);
  return Number(r.lastInsertRowid);
}

/** A topic and every topic merged into it (recursively), whose logs read as one. */
export function mergedFamily(db: Db, topicId: string): string[] {
  const out = [topicId];
  for (let i = 0; i < out.length && out.length < 200; i++) {
    const rows = db
      .prepare("SELECT topic_id FROM topics WHERE merged_into = ?")
      .all(out[i] as string) as Array<{ topic_id: string }>;
    for (const r of rows) if (!out.includes(r.topic_id)) out.push(r.topic_id);
  }
  return out;
}

/** What decides whether a topic entry or title is outside content (safeguards §4). */
export interface TopicMarkContext {
  ownerId: string;
  /** Whether a chat is a group (an allowlisted one): what was written there is outside content. */
  isGroup(chatId: string): boolean;
}

/**
 * Why a topic entry is outside content, or undefined when FUSHI can vouch for it (safeguards §4, taint
 * inheritance): an entry written in a group; one a marked session wrote (its `authorMark`, or for an older
 * row the author session's mark now); anyone's but the owner's and fushid's own; a merge note, which names
 * the merged topic's title. fushid's other notes are its fixed text.
 */
export function entryMark(db: Db, e: EntryRow, c: TopicMarkContext): string | undefined {
  if (e.chatId !== undefined && c.isGroup(e.chatId)) return "linked topic entry from a group";
  if (e.authorMark !== undefined && e.authorMark !== "")
    return `topic entry a marked session wrote (${e.authorMark})`;
  if (e.sessionId !== undefined) {
    if (e.authorMark === "") return undefined;
    const now = sessionMarkNow(db, e.sessionId);
    return now === undefined ? undefined : `topic entry a marked session wrote (${now})`;
  }
  if (e.kind === "merge") return "a merged topic's title";
  if (e.author === c.ownerId || e.author === "fushid") return undefined;
  return "topic entry from an alert or a person";
}

/** Why a topic's title is outside content: only a topic the owner created has the owner's words for one. */
export function titleMark(t: Pick<TopicRow, "createdVia">): string | undefined {
  return t.createdVia === "owner" ? undefined : `topic title from ${t.createdVia ?? "an alert key"}`;
}

/**
 * Why a topic is outside content as a whole (a session seeded from it, or reading it): its title, then
 * every entry of it and of the topics merged into it (the summary is built from them). Undefined: clean.
 */
export function topicMark(db: Db, topicId: string, c: TopicMarkContext): string | undefined {
  const t = getTopic(db, topicId);
  if (!t) return "a topic FUSHI no longer knows";
  const title = titleMark(t);
  if (title) return title;
  const ids = mergedFamily(db, topicId);
  for (const id of ids.slice(1)) {
    const m = getTopic(db, id);
    if (m) {
      const why = titleMark(m);
      if (why) return why;
    }
  }
  const marks = ids.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT * FROM topic_log WHERE topic_id IN (${marks}) ORDER BY entry_id`)
    .all(...ids) as unknown as EntryDbRow[];
  for (const r of rows) {
    const why = entryMark(db, entryOf(r), c);
    if (why) return why;
  }
  return undefined;
}

/** Entries of a topic and those merged into it, newest first; `groupSafe` leaves owner-only ones out. */
export function readEntries(
  db: Db,
  topicId: string,
  o: { groupSafe: boolean; before?: number; limit: number },
): EntryRow[] {
  const ids = mergedFamily(db, topicId);
  const marks = ids.map(() => "?").join(", ");
  return (
    db
      .prepare(
        `SELECT * FROM topic_log WHERE topic_id IN (${marks})
           ${o.groupSafe ? "AND class = 'group_safe'" : ""} ${o.before !== undefined ? "AND entry_id < ?" : ""}
         ORDER BY at DESC, entry_id DESC LIMIT ?`,
      )
      .all(...ids, ...(o.before !== undefined ? [o.before] : []), o.limit) as unknown as EntryDbRow[]
  ).map(entryOf);
}

export function countEntries(
  db: Db,
  topicId: string,
  o: { groupSafe: boolean; after?: string } = { groupSafe: false },
): number {
  const ids = mergedFamily(db, topicId);
  const marks = ids.map(() => "?").join(", ");
  return (
    db
      .prepare(
        `SELECT count(*) AS n FROM topic_log WHERE topic_id IN (${marks})
         ${o.groupSafe ? "AND class = 'group_safe'" : ""} ${o.after ? "AND at > ?" : ""}`,
      )
      .get(...ids, ...(o.after ? [o.after] : [])) as { n: number }
  ).n;
}

/** The summary, built in code from group-safe entries only: status, the latest decision, the latest 3 facts. */
export function refreshSummary(db: Db, topicId: string): void {
  const t = getTopic(db, topicId);
  if (!t) return;
  const safe = readEntries(db, topicId, { groupSafe: true, limit: 200 });
  const decision = safe.find((e) => e.kind === "decision");
  const facts = safe.filter((e) => e.kind === "fact").slice(0, 3);
  const parts = [`status ${t.status}`];
  if (decision) parts.push(`decided: ${decision.text}`);
  for (const f of facts) parts.push(f.text);
  const summary = parts.join(" · ").replace(/\s+/g, " ").slice(0, 400);
  db.prepare("UPDATE topics SET summary = ? WHERE topic_id = ?").run(summary, topicId);
}

// ---- Relations ----

export interface RelationRow {
  relationId: number;
  from: string;
  to: string;
  relation: Relation;
  via: string;
  createdAt: string;
}

export function addRelation(
  db: Db,
  from: string,
  to: string,
  relation: Relation,
  via: string,
  at: Date,
): boolean {
  if (from === to) return false;
  const exists = db
    .prepare(
      `SELECT 1 FROM topic_relations WHERE removed_at IS NULL AND relation = ?
       AND ((from_topic = ? AND to_topic = ?) OR (? = 'related' AND from_topic = ? AND to_topic = ?))`,
    )
    .get(relation, from, to, relation, to, from);
  if (exists) return false;
  db.prepare(
    "INSERT INTO topic_relations (from_topic, to_topic, relation, via, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(from, to, relation, via, at.toISOString());
  return true;
}

/** Removes every live relation between the two (either way). */
export function removeRelations(db: Db, a: string, b: string, at: Date): number {
  const r = db
    .prepare(
      `UPDATE topic_relations SET removed_at = ? WHERE removed_at IS NULL
       AND ((from_topic = ? AND to_topic = ?) OR (from_topic = ? AND to_topic = ?))`,
    )
    .run(at.toISOString(), a, b, b, a);
  return Number(r.changes);
}

export function relationsOf(db: Db, topicId: string): RelationRow[] {
  return (
    db
      .prepare(
        `SELECT * FROM topic_relations WHERE removed_at IS NULL AND (from_topic = ? OR to_topic = ?)
         ORDER BY created_at, relation_id`,
      )
      .all(topicId, topicId) as Array<{
      relation_id: number;
      from_topic: string;
      to_topic: string;
      relation: Relation;
      via: string;
      created_at: string;
    }>
  ).map((r) => ({
    relationId: r.relation_id,
    from: r.from_topic,
    to: r.to_topic,
    relation: r.relation,
    via: r.via,
    createdAt: r.created_at,
  }));
}

/** How a relation reads from `topicId`'s side: "caused by T5", "caused T3", "a follow-up of T3", … */
export function relationText(r: RelationRow, topicId: string): { other: string; text: string } {
  const out = r.from === topicId;
  const other = out ? r.to : r.from;
  const text =
    r.relation === "related"
      ? "related to"
      : r.relation === "caused_by"
        ? out
          ? "caused by"
          : "caused"
        : r.relation === "follow_up_of"
          ? out
            ? "a follow-up of"
            : "followed up by"
          : out
            ? "part of"
            : "includes";
  return { other, text };
}

// ---- Merges ----

export interface MergeMoves {
  chats: string[];
  episodes: string[];
  sessions: string[];
  keys: string[];
}

export interface MergeRow {
  mergeId: number;
  from: string;
  into: string;
  via: string;
  at: string;
  moves: MergeMoves;
  undoneAt: string | undefined;
}

/** Redirects `from` into `into`: chats, keys, episodes and sessions re-pointed (each move recorded). */
export function mergeTopics(db: Db, from: string, into: string, via: string, at: Date): number {
  const iso = at.toISOString();
  const moves: MergeMoves = { chats: [], episodes: [], sessions: [], keys: [] };
  for (const c of topicChats(db, from)) {
    if (linkChat(db, into, c.chatId, "merge", at, { force: true }) === "linked") moves.chats.push(c.chatId);
  }
  for (const k of db
    .prepare("SELECT anchor, kind, expires_at FROM topic_anchors WHERE topic_id = ?")
    .all(from) as Array<{ anchor: string; kind: string; expires_at: string | null }>) {
    const has = db
      .prepare("SELECT 1 FROM topic_anchors WHERE topic_id = ? AND anchor = ?")
      .get(into, k.anchor);
    if (has) continue;
    db.prepare(
      "INSERT INTO topic_anchors (topic_id, anchor, kind, added_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(into, k.anchor, k.kind, iso, iso, k.expires_at);
    moves.keys.push(k.anchor);
  }
  moves.episodes = (
    db.prepare("SELECT episode_id FROM episodes WHERE topic_id = ?").all(from) as Array<{
      episode_id: string;
    }>
  ).map((r) => r.episode_id);
  moves.sessions = (
    db.prepare("SELECT session_id FROM sessions WHERE topic_id = ?").all(from) as Array<{
      session_id: string;
    }>
  ).map((r) => r.session_id);
  db.prepare("UPDATE episodes SET topic_id = ? WHERE topic_id = ?").run(into, from);
  db.prepare("UPDATE sessions SET topic_id = ? WHERE topic_id = ?").run(into, from);
  db.prepare("UPDATE topics SET merged_into = ?, updated_at = ? WHERE topic_id = ?").run(into, iso, from);
  const r = db
    .prepare("INSERT INTO topic_merges (from_topic, into_topic, via, at, moves) VALUES (?, ?, ?, ?, ?)")
    .run(from, into, via, iso, JSON.stringify(moves));
  return Number(r.lastInsertRowid);
}

export function getMerge(db: Db, mergeId: number): MergeRow | undefined {
  const r = db.prepare("SELECT * FROM topic_merges WHERE merge_id = ?").get(mergeId) as
    | {
        merge_id: number;
        from_topic: string;
        into_topic: string;
        via: string;
        at: string;
        moves: string;
        undone_at: string | null;
      }
    | undefined;
  return r
    ? {
        mergeId: r.merge_id,
        from: r.from_topic,
        into: r.into_topic,
        via: r.via,
        at: r.at,
        moves: JSON.parse(r.moves) as MergeMoves,
        undoneAt: r.undone_at ?? undefined,
      }
    : undefined;
}

/** The merge that redirected `from`, not undone. */
export function activeMergeOf(db: Db, from: string): MergeRow | undefined {
  const r = db
    .prepare(
      "SELECT merge_id FROM topic_merges WHERE from_topic = ? AND undone_at IS NULL ORDER BY merge_id DESC",
    )
    .get(from) as { merge_id: number } | undefined;
  return r ? getMerge(db, r.merge_id) : undefined;
}

/** Reverses a merge's recorded moves. */
export function unmergeTopics(db: Db, m: MergeRow, at: Date): void {
  for (const e of m.moves.episodes)
    db.prepare("UPDATE episodes SET topic_id = ? WHERE episode_id = ? AND topic_id = ?").run(
      m.from,
      e,
      m.into,
    );
  for (const s of m.moves.sessions)
    db.prepare("UPDATE sessions SET topic_id = ? WHERE session_id = ? AND topic_id = ?").run(
      m.from,
      s,
      m.into,
    );
  for (const c of m.moves.chats)
    db.prepare("DELETE FROM topic_chats WHERE topic_id = ? AND chat_id = ?").run(m.into, c);
  for (const k of m.moves.keys)
    db.prepare("DELETE FROM topic_anchors WHERE topic_id = ? AND anchor = ?").run(m.into, k);
  db.prepare("UPDATE topics SET merged_into = NULL, updated_at = ? WHERE topic_id = ?").run(
    at.toISOString(),
    m.from,
  );
  db.prepare("UPDATE topic_merges SET undone_at = ? WHERE merge_id = ?").run(at.toISOString(), m.mergeId);
}

// ---- Notices ----

export function recordNotice(
  db: Db,
  n: { chatId: string; messageId: string; topicId: string; kind: "link" | "merge"; ref: string; at: Date },
): void {
  db.prepare(
    "INSERT OR REPLACE INTO topic_notices (message_id, chat_id, topic_id, kind, ref, at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(n.messageId, n.chatId, n.topicId, n.kind, n.ref, n.at.toISOString());
}

export function noticeOf(
  db: Db,
  chatId: string,
  messageId: string,
): { topicId: string; kind: "link" | "merge"; ref: string } | undefined {
  const r = db
    .prepare("SELECT topic_id, kind, ref FROM topic_notices WHERE chat_id = ? AND message_id = ?")
    .get(chatId, messageId) as { topic_id: string; kind: "link" | "merge"; ref: string } | undefined;
  return r ? { topicId: r.topic_id, kind: r.kind, ref: r.ref } : undefined;
}

// ---- Cards ----

export type CardKind = "suggest_topic" | "suggest_link" | "merge_relate" | "nudge" | "delete";

export interface TopicCardRow {
  cardId: string;
  kind: CardKind;
  payload: Record<string, unknown>;
  episodeId: string | undefined;
  status: "pending" | "decided" | "expired";
  choice: string | undefined;
  chatId: string | undefined;
  messageId: string | undefined;
  createdAt: string;
  expiresAt: string;
}

export function insertCard(
  db: Db,
  c: {
    cardId: string;
    kind: CardKind;
    payload: Record<string, unknown>;
    episodeId?: string;
    at: Date;
    ttlMs: number;
  },
): void {
  db.prepare(
    "INSERT INTO topic_cards (card_id, kind, payload, episode_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    c.cardId,
    c.kind,
    JSON.stringify(c.payload),
    c.episodeId ?? null,
    c.at.toISOString(),
    new Date(c.at.getTime() + c.ttlMs).toISOString(),
  );
}

const cardOf = (r: {
  card_id: string;
  kind: CardKind;
  payload: string;
  episode_id: string | null;
  status: "pending" | "decided" | "expired";
  choice: string | null;
  chat_id: string | null;
  message_id: string | null;
  created_at: string;
  expires_at: string;
}): TopicCardRow => ({
  cardId: r.card_id,
  kind: r.kind,
  payload: JSON.parse(r.payload) as Record<string, unknown>,
  episodeId: r.episode_id ?? undefined,
  status: r.status,
  choice: r.choice ?? undefined,
  chatId: r.chat_id ?? undefined,
  messageId: r.message_id ?? undefined,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

export function getCard(db: Db, cardId: string): TopicCardRow | undefined {
  const r = db.prepare("SELECT * FROM topic_cards WHERE card_id = ?").get(cardId) as
    | Parameters<typeof cardOf>[0]
    | undefined;
  return r ? cardOf(r) : undefined;
}

export function setCardMessage(db: Db, cardId: string, chatId: string, messageId: string): void {
  db.prepare("UPDATE topic_cards SET chat_id = ?, message_id = ? WHERE card_id = ?").run(
    chatId,
    messageId,
    cardId,
  );
}

export function decideCard(db: Db, cardId: string, choice: string, at: Date): boolean {
  const r = db
    .prepare(
      "UPDATE topic_cards SET status = 'decided', choice = ?, decided_at = ? WHERE card_id = ? AND status = 'pending'",
    )
    .run(choice, at.toISOString(), cardId);
  return Number(r.changes) > 0;
}

export function expiredCards(db: Db, now: Date): TopicCardRow[] {
  return (
    db
      .prepare("SELECT * FROM topic_cards WHERE status = 'pending' AND expires_at < ?")
      .all(now.toISOString()) as Array<Parameters<typeof cardOf>[0]>
  ).map(cardOf);
}

export function expireCard(db: Db, cardId: string, at: Date): void {
  db.prepare(
    "UPDATE topic_cards SET status = 'expired', decided_at = ? WHERE card_id = ? AND status = 'pending'",
  ).run(at.toISOString(), cardId);
}

/** Cards of a kind created since `since` (rate limits). */
export function cardsSince(db: Db, kinds: readonly CardKind[], since: Date): number {
  const marks = kinds.map(() => "?").join(", ");
  return (
    db
      .prepare(`SELECT count(*) AS n FROM topic_cards WHERE kind IN (${marks}) AND created_at >= ?`)
      .get(...kinds, since.toISOString()) as { n: number }
  ).n;
}

export function cardsOfEpisode(db: Db, episodeId: string, kind: CardKind): TopicCardRow[] {
  return (
    db
      .prepare("SELECT * FROM topic_cards WHERE episode_id = ? AND kind = ? ORDER BY created_at")
      .all(episodeId, kind) as Array<Parameters<typeof cardOf>[0]>
  ).map(cardOf);
}

export function pendingCards(db: Db, kind: CardKind): TopicCardRow[] {
  return (
    db
      .prepare("SELECT * FROM topic_cards WHERE kind = ? AND status = 'pending' ORDER BY created_at")
      .all(kind) as Array<Parameters<typeof cardOf>[0]>
  ).map(cardOf);
}

// ---- Pending shares ----

export interface PendingShare {
  shareId: number;
  sourceChatId: string;
  episodeId: string | undefined;
  sharedChatId: string;
  sharedName: string;
  at: string;
  until: string;
}

export function addPendingShare(
  db: Db,
  p: {
    sourceChatId: string;
    episodeId?: string;
    sharedChatId: string;
    sharedName: string;
    at: Date;
    until: Date;
  },
): void {
  db.prepare(
    "INSERT INTO pending_shares (source_chat_id, episode_id, shared_chat_id, shared_name, at, until) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    p.sourceChatId,
    p.episodeId ?? null,
    p.sharedChatId,
    p.sharedName,
    p.at.toISOString(),
    p.until.toISOString(),
  );
}

/** Pending shares of this group still inside their window; taken (removed) when `take`. */
export function pendingSharesOf(db: Db, sharedChatId: string, now: Date): PendingShare[] {
  return (
    db
      .prepare("SELECT * FROM pending_shares WHERE shared_chat_id = ? AND until >= ? ORDER BY at")
      .all(sharedChatId, now.toISOString()) as Array<{
      share_id: number;
      source_chat_id: string;
      episode_id: string | null;
      shared_chat_id: string;
      shared_name: string;
      at: string;
      until: string;
    }>
  ).map((r) => ({
    shareId: r.share_id,
    sourceChatId: r.source_chat_id,
    episodeId: r.episode_id ?? undefined,
    sharedChatId: r.shared_chat_id,
    sharedName: r.shared_name,
    at: r.at,
    until: r.until,
  }));
}

export function dropPendingShare(db: Db, shareId: number): void {
  db.prepare("DELETE FROM pending_shares WHERE share_id = ?").run(shareId);
}

export function prunePendingShares(db: Db, now: Date): number {
  return Number(db.prepare("DELETE FROM pending_shares WHERE until < ?").run(now.toISOString()).changes);
}

// ---- Deletion (the owner's confirmed delete only) ----

/** Briefs name these topics (a brief's content is fixed, so a topic a brief names is never deleted). */
export function topicsNamedByBriefs(db: Db, topicIds: readonly string[]): number {
  const marks = topicIds.map(() => "?").join(", ");
  return (
    db.prepare(`SELECT count(*) AS n FROM briefs WHERE topic_id IN (${marks})`).get(...topicIds) as {
      n: number;
    }
  ).n;
}

/**
 * Removes a topic, the topics merged into it, and everything of them; references from episodes and
 * sessions are cleared. The caller checks it is archived and that no brief names it.
 */
export function deleteTopic(db: Db, topicId: string): { entries: number; chats: number; topics: string[] } {
  const family = mergedFamily(db, topicId);
  const entries = countEntries(db, topicId, { groupSafe: false });
  const marks = family.map(() => "?").join(", ");
  const chats = (
    db
      .prepare(`SELECT count(DISTINCT chat_id) AS n FROM topic_chats WHERE topic_id IN (${marks})`)
      .get(...family) as { n: number }
  ).n;
  db.exec("SAVEPOINT topic_delete");
  try {
    for (const id of [...family].reverse()) {
      db.prepare("UPDATE topics SET deleting = 1, merged_into = NULL WHERE topic_id = ?").run(id);
      db.prepare("DELETE FROM topic_log WHERE topic_id = ?").run(id);
      db.prepare("DELETE FROM topic_anchors WHERE topic_id = ?").run(id);
      db.prepare("DELETE FROM topic_chats WHERE topic_id = ?").run(id);
      db.prepare("DELETE FROM topic_relations WHERE from_topic = ? OR to_topic = ?").run(id, id);
      db.prepare("DELETE FROM topic_merges WHERE from_topic = ? OR into_topic = ?").run(id, id);
      db.prepare("DELETE FROM topic_notices WHERE topic_id = ?").run(id);
      db.prepare("UPDATE episodes SET topic_id = NULL WHERE topic_id = ?").run(id);
      db.prepare("UPDATE sessions SET topic_id = NULL WHERE topic_id = ?").run(id);
    }
    for (const id of family) db.prepare("DELETE FROM topics WHERE topic_id = ?").run(id);
    db.exec("RELEASE topic_delete");
  } catch (err) {
    db.exec("ROLLBACK TO topic_delete");
    db.exec("RELEASE topic_delete");
    throw err;
  }
  return { entries, chats, topics: family };
}
