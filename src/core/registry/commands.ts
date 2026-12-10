// Owner commands' registry rows (T18): the `groups` FUSHI was added to (undecided, allowed, ignored, left),
// the stop lines (`/fushi start` replying to one resumes its sessions), the command messages (the owner's
// `/fushi …` and fushid's answers, left out of `chat_history` and quote chains), the floor each chat's last
// `/fushi new` left, the numbered lists the owner's numbers refer to, and the people notes' write log.
import type { Db } from "./db.ts";

export type GroupStatus = "undecided" | "allowed" | "ignored" | "left";

export interface GroupRow {
  chatId: string;
  status: GroupStatus;
  name: string;
  addedBy: string | undefined;
  addedAt: string;
  outsideMembers: number;
  updatedAt: string;
  decidedBy: string | undefined;
}

interface GroupDbRow {
  chat_id: string;
  status: GroupStatus;
  name: string;
  added_by: string | null;
  added_at: string;
  outside_members: number;
  updated_at: string;
  decided_by: string | null;
}

const groupOf = (r: GroupDbRow): GroupRow => ({
  chatId: r.chat_id,
  status: r.status,
  name: r.name,
  addedBy: r.added_by ?? undefined,
  addedAt: r.added_at,
  outsideMembers: r.outside_members,
  updatedAt: r.updated_at,
  decidedBy: r.decided_by ?? undefined,
});

/**
 * Records a group FUSHI is in. A new row starts with `status`; an existing one keeps its status unless
 * `reset` (FUSHI added again after leaving or being removed: undecided again), and takes the new name,
 * adder and outside count where given.
 */
export function upsertGroup(
  db: Db,
  g: {
    chatId: string;
    status: GroupStatus;
    name?: string;
    addedBy?: string;
    outsideMembers?: number;
    at: Date;
    reset?: boolean;
  },
): GroupRow {
  const at = g.at.toISOString();
  db.prepare(
    `INSERT INTO groups (chat_id, status, name, added_by, added_at, outside_members, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (chat_id) DO UPDATE SET
       status = CASE WHEN ? THEN excluded.status ELSE status END,
       name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE name END,
       added_by = coalesce(excluded.added_by, added_by),
       added_at = CASE WHEN ? THEN excluded.added_at ELSE added_at END,
       outside_members = CASE WHEN ? THEN excluded.outside_members ELSE outside_members END,
       updated_at = excluded.updated_at`,
  ).run(
    g.chatId,
    g.status,
    g.name ?? "",
    g.addedBy ?? null,
    at,
    g.outsideMembers ?? 0,
    at,
    g.reset === true ? 1 : 0,
    g.reset === true ? 1 : 0,
    g.outsideMembers === undefined ? 0 : 1,
  );
  return getGroup(db, g.chatId) as GroupRow;
}

export function getGroup(db: Db, chatId: string): GroupRow | undefined {
  const r = db.prepare("SELECT * FROM groups WHERE chat_id = ?").get(chatId) as GroupDbRow | undefined;
  return r ? groupOf(r) : undefined;
}

/** Every recorded group, the oldest addition first. */
export function listGroupRows(db: Db): GroupRow[] {
  return (db.prepare("SELECT * FROM groups ORDER BY added_at, chat_id").all() as unknown as GroupDbRow[]).map(
    groupOf,
  );
}

export function setGroupStatus(db: Db, chatId: string, status: GroupStatus, by: string, at: Date): void {
  db.prepare("UPDATE groups SET status = ?, decided_by = ?, updated_at = ? WHERE chat_id = ?").run(
    status,
    by,
    at.toISOString(),
    chatId,
  );
}

// ─── stop lines ────────────────────────────────────────────────────────────────

/** fushid's DM line naming what a stop stopped: a `/fushi start` replying to it resumes these sessions. */
export function recordStopLine(
  db: Db,
  l: { chatId: string; messageId: string; sessionIds: readonly string[]; at: Date },
): void {
  db.prepare(
    `INSERT INTO stop_lines (chat_id, message_id, session_ids, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (chat_id, message_id) DO UPDATE SET session_ids = excluded.session_ids`,
  ).run(l.chatId, l.messageId, JSON.stringify([...l.sessionIds]), l.at.toISOString());
}

export function stopLine(db: Db, chatId: string, messageId: string): string[] | undefined {
  const r = db
    .prepare("SELECT session_ids FROM stop_lines WHERE chat_id = ? AND message_id = ?")
    .get(chatId, messageId) as { session_ids: string } | undefined;
  return r ? (JSON.parse(r.session_ids) as string[]) : undefined;
}

// ─── command messages ──────────────────────────────────────────────────────────

/** The owner's command (`command`) or fushid's answer to one (`answer`): never shown to a model. */
export function recordCommandMessage(
  db: Db,
  m: { chatId: string; messageId: string; role: "command" | "answer"; at: Date },
): void {
  db.prepare(
    `INSERT INTO command_messages (chat_id, message_id, role, at) VALUES (?, ?, ?, ?)
     ON CONFLICT (chat_id, message_id) DO NOTHING`,
  ).run(m.chatId, m.messageId, m.role, m.at.toISOString());
}

export function isCommandMessage(db: Db, chatId: string, messageId: string): boolean {
  return (
    db
      .prepare("SELECT 1 AS x FROM command_messages WHERE chat_id = ? AND message_id = ?")
      .get(chatId, messageId) !== undefined
  );
}

// ─── /fushi new floors ─────────────────────────────────────────────────────────

/**
 * The owner's last `/fushi new` in a chat (safeguards §4, owner decision 2026-12-11). `at`: the command's own
 * time on the platform; nothing sent there before it is read back into a conversation (`chat_history`, a
 * quote). `setAt`: when fushid ran it, after its closes; no conversation closed by then is taken up again.
 */
export interface ChatFloor {
  at: Date;
  setAt: Date;
}

/** Records the chat's floor (`setAt` defaults to `at`). A later one moves it on; it never moves back. */
export function setChatFloor(db: Db, f: { chatId: string; at: Date; setAt?: Date; by: string }): void {
  db.prepare(
    `INSERT INTO chat_floors (chat_id, floor_at, set_at, set_by) VALUES (?, ?, ?, ?)
     ON CONFLICT (chat_id) DO UPDATE SET floor_at = excluded.floor_at, set_at = excluded.set_at, set_by = excluded.set_by
     WHERE excluded.floor_at > chat_floors.floor_at`,
  ).run(f.chatId, f.at.toISOString(), (f.setAt ?? f.at).toISOString(), f.by);
}

/** The chat's floor, or undefined: no `/fushi new` there. */
export function chatFloor(db: Db, chatId: string): ChatFloor | undefined {
  const r = db.prepare("SELECT floor_at, set_at FROM chat_floors WHERE chat_id = ?").get(chatId) as
    | { floor_at: string; set_at: string }
    | undefined;
  return r ? { at: new Date(r.floor_at), setAt: new Date(r.set_at) } : undefined;
}

/**
 * Whether a message sent at `sentAt` is from before the chat's floor: true when there is a floor and the
 * time is earlier or unknown (fail closed: a message FUSHI can't date is treated as from before it).
 */
export function beforeFloor(floor: Date | undefined, sentAt: string | Date | undefined): boolean {
  if (floor === undefined) return false;
  if (sentAt === undefined) return true;
  const t = typeof sentAt === "string" ? Date.parse(sentAt) : sentAt.getTime();
  return !Number.isFinite(t) || t < floor.getTime();
}

// ─── numbered lists ────────────────────────────────────────────────────────────

export type CommandListKind = "groups" | "running" | "alert_sources" | "jobs" | "people";

/** The last list of a kind: item `n` is `items[n - 1]`. Replaces the one before. */
export function saveCommandList(db: Db, kind: CommandListKind, items: readonly string[], at: Date): void {
  db.prepare(
    `INSERT INTO command_lists (kind, items, at) VALUES (?, ?, ?)
     ON CONFLICT (kind) DO UPDATE SET items = excluded.items, at = excluded.at`,
  ).run(kind, JSON.stringify([...items]), at.toISOString());
}

export function commandList(db: Db, kind: CommandListKind): string[] {
  const r = db.prepare("SELECT items FROM command_lists WHERE kind = ?").get(kind) as
    | { items: string }
    | undefined;
  return r ? (JSON.parse(r.items) as string[]) : [];
}

// ─── the kill switch's confirmation cards ───────────────────────────────────────

/** The cards of one stop confirmation (`stopped:<at>`), used or not: edited "Started" at the start. */
export function stopCards(db: Db, refId: string): Array<{ chatId: string; messageId: string }> {
  return (
    db
      .prepare(
        `SELECT DISTINCT chat_id, message_id FROM card_tokens
         WHERE purpose = 'controls' AND ref_id = ? AND message_id IS NOT NULL`,
      )
      .all(refId) as Array<{ chat_id: string; message_id: string }>
  ).map((r) => ({ chatId: r.chat_id, messageId: r.message_id }));
}

/** Expires every unused token of a stop confirmation (on a start): its Start can't be pressed again. */
export function revokeStopCards(db: Db, at: Date): void {
  db.prepare(
    `UPDATE card_tokens SET expires_at = ?
     WHERE purpose = 'controls' AND ref_id LIKE 'stopped:%' AND used_at IS NULL AND expires_at > ?`,
  ).run(at.toISOString(), at.toISOString());
}

/** Expires the unused tokens of `purpose`/`refId` (a setup card sent again replaces the one before). */
export function revokeTokensOf(db: Db, purpose: string, refId: string, at: Date): void {
  db.prepare(
    `UPDATE card_tokens SET expires_at = ?
     WHERE purpose = ? AND ref_id = ? AND used_at IS NULL AND expires_at > ?`,
  ).run(at.toISOString(), purpose, refId, at.toISOString());
}

/** The session an approval belongs to. */
export function approvalSession(db: Db, approvalId: string): string | undefined {
  const r = db.prepare("SELECT session_id FROM approvals WHERE approval_id = ?").get(approvalId) as
    | { session_id: string }
    | undefined;
  return r?.session_id;
}

/**
 * Bots dropped as `sender-is-bot` in the given chats since `since` (from the audit log): a count and the
 * first time per bot and chat, the most messages first.
 */
export function botsSeen(
  db: Db,
  chatIds: readonly string[],
  since: Date,
): Array<{ botId: string; chatId: string; count: number; firstAt: string }> {
  if (chatIds.length === 0) return [];
  const marks = chatIds.map(() => "?").join(", ");
  return (
    db
      .prepare(
        `SELECT actor, json_extract(refs, '$.chatId') AS chat, count(*) AS n, min(at) AS first FROM audit
         WHERE kind = 'acl.decision' AND reason = 'sender-is-bot' AND at >= ?
           AND json_extract(refs, '$.chatId') IN (${marks})
         GROUP BY actor, chat ORDER BY n DESC, first`,
      )
      .all(since.toISOString(), ...chatIds) as Array<{
      actor: string;
      chat: string;
      n: number;
      first: string;
    }>
  ).map((r) => ({ botId: r.actor, chatId: r.chat, count: r.n, firstAt: r.first }));
}

/** The topic of the newest work episode in a chat, if any. */
export function lastWorkTopic(db: Db, chatId: string): string | undefined {
  const r = db
    .prepare(
      `SELECT topic_id FROM episodes WHERE chat_id = ? AND kind = 'work' AND topic_id IS NOT NULL
       ORDER BY last_activity_at DESC LIMIT 1`,
    )
    .get(chatId) as { topic_id: string } | undefined;
  return r?.topic_id;
}

/** A topic's title. */
export function topicTitle(db: Db, topicId: string): string | undefined {
  const r = db.prepare("SELECT title FROM topics WHERE topic_id = ?").get(topicId) as
    | { title: string }
    | undefined;
  return r?.title;
}

/** The card token on one of FUSHI's messages, for a reply target (`stop`, `approval`). */
export function cardTokenOnMessage(
  db: Db,
  messageId: string,
): { purpose: string; refId: string } | undefined {
  const r = db
    .prepare("SELECT purpose, ref_id FROM card_tokens WHERE message_id = ? ORDER BY created_at DESC LIMIT 1")
    .get(messageId) as { purpose: string; ref_id: string } | undefined;
  return r ? { purpose: r.purpose, refId: r.ref_id } : undefined;
}

/**
 * The setup tokens bound to one card, oldest first (a `setup_list` card has one a row; a row decided or
 * refused and offered again has a newer one).
 */
export function setupTokensOnMessage(
  db: Db,
  messageId: string,
): Array<{ refId: string; nonce: string; hash: string; used: boolean; expiresAt: string }> {
  return (
    db
      .prepare(
        `SELECT ref_id, nonce, hash, used_at, expires_at FROM card_tokens
         WHERE message_id = ? AND purpose = 'setup' ORDER BY created_at, rowid`,
      )
      .all(messageId) as Array<{
      ref_id: string;
      nonce: string;
      hash: string;
      used_at: string | null;
      expires_at: string;
    }>
  ).map((r) => ({
    refId: r.ref_id,
    nonce: r.nonce,
    hash: r.hash,
    used: r.used_at !== null,
    expiresAt: r.expires_at,
  }));
}

// ─── people notes' write log ───────────────────────────────────────────────────

export interface PeopleWrite {
  writeId: number;
  at: string;
  personId: string;
  before: Partial<Record<string, string>> | undefined;
  after: Partial<Record<string, string>> | undefined;
  diff: string;
  actor: string;
  sessionId: string | undefined;
  undoes: number | undefined;
}

interface PeopleWriteRow {
  write_id: number;
  at: string;
  person_id: string;
  before: string | null;
  after: string | null;
  diff: string;
  actor: string;
  session_id: string | null;
  undoes: number | null;
}

const writeOf = (r: PeopleWriteRow): PeopleWrite => ({
  writeId: r.write_id,
  at: r.at,
  personId: r.person_id,
  before: r.before === null ? undefined : (JSON.parse(r.before) as Partial<Record<string, string>>),
  after: r.after === null ? undefined : (JSON.parse(r.after) as Partial<Record<string, string>>),
  diff: r.diff,
  actor: r.actor,
  sessionId: r.session_id ?? undefined,
  undoes: r.undoes ?? undefined,
});

export function recordPeopleWrite(
  db: Db,
  w: {
    at: Date;
    personId: string;
    before: Partial<Record<string, string>> | undefined;
    after: Partial<Record<string, string>> | undefined;
    diff: string;
    actor: string;
    sessionId?: string;
    undoes?: number;
    /**
     * The author session's mark at the write (migration 23): its first source when marked, "" when clean.
     * Undefined: written by no session (the owner at the terminal).
     */
    authorMark?: string;
  },
): number {
  const r = db
    .prepare(
      `INSERT INTO people_writes (at, person_id, before, after, diff, actor, session_id, undoes, author_mark)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      w.at.toISOString(),
      w.personId,
      w.before === undefined ? null : JSON.stringify(w.before),
      w.after === undefined ? null : JSON.stringify(w.after),
      w.diff,
      w.actor,
      w.sessionId ?? null,
      w.undoes ?? null,
      w.authorMark ?? null,
    );
  return Number(r.lastInsertRowid);
}

/** The last write that is neither an undo nor undone yet. */
export function lastUndoablePeopleWrite(db: Db): PeopleWrite | undefined {
  const r = db
    .prepare(
      `SELECT * FROM people_writes w WHERE w.undoes IS NULL
         AND NOT EXISTS (SELECT 1 FROM people_writes u WHERE u.undoes = w.write_id)
       ORDER BY w.write_id DESC LIMIT 1`,
    )
    .get() as PeopleWriteRow | undefined;
  return r ? writeOf(r) : undefined;
}

/** The newest write of one person. */
export function lastPeopleWriteOf(db: Db, personId: string): PeopleWrite | undefined {
  const r = db
    .prepare("SELECT * FROM people_writes WHERE person_id = ? ORDER BY write_id DESC LIMIT 1")
    .get(personId) as PeopleWriteRow | undefined;
  return r ? writeOf(r) : undefined;
}
