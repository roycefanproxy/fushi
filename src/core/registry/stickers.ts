// The sticker library's understanding and the owner's notes (registry migrations 3, 4 and 7): one row per
// sticker in `stickers`, shared across chats. The description, caption and real-person flag come from one
// small model call on the sticker's frames; the explanation, person and audience only from the owner's Save
// on a sticker card (`sticker_cards`), or from an owner session's `sticker_update` on the owner's own
// instruction, each such change logged in `sticker_writes`. Who sent a sticker and where stays in
// `sticker_sightings`.
import type { Db } from "./db.ts";

export type StickerPersonState = "unlabelled" | "labelled" | "not_person" | "skipped";

/**
 * Where else the owner allows a labelled sticker, beyond the chats its person is in: groups FUSHI is in,
 * and DMs with these people (internal IDs; a person's name as the owner's card resolved it).
 */
export interface StickerAudience {
  groups: string[];
  people: Array<{ id: string; name?: string }>;
}

export interface StickerNote {
  stickerId: string;
  label: string;
  /** One neutral line; undefined until described. */
  description?: string;
  /** Text visible in the sticker, verbatim ('' when none). */
  caption?: string;
  animated?: boolean;
  /** The description call said it shows a real person's photo. */
  showsPerson?: boolean;
  describedAt?: string;
  describeFailures: number;
  /** The owner's own words on what it means or when it's used. */
  explanation?: string;
  personState: StickerPersonState;
  personId?: string;
  personName?: string;
  /** Where else the owner allows it (a labelled sticker). */
  audience?: StickerAudience;
  notedAt?: string;
  notedBy?: string;
}

interface Row {
  sticker_id: string;
  label: string;
  description: string | null;
  caption: string | null;
  animated: number | null;
  shows_person: number | null;
  described_at: string | null;
  describe_failures: number;
  explanation: string | null;
  person_state: StickerPersonState;
  person_id: string | null;
  person_name: string | null;
  audience: string | null;
  noted_at: string | null;
  noted_by: string | null;
}

const COLUMNS =
  "sticker_id, label, description, caption, animated, shows_person, described_at, describe_failures, explanation, person_state, person_id, person_name, audience, noted_at, noted_by";

function fromRow(r: Row): StickerNote {
  const n: StickerNote = {
    stickerId: r.sticker_id,
    label: r.label,
    describeFailures: r.describe_failures,
    personState: r.person_state,
  };
  if (r.description !== null) n.description = r.description;
  if (r.caption !== null) n.caption = r.caption;
  if (r.animated !== null) n.animated = r.animated === 1;
  if (r.shows_person !== null) n.showsPerson = r.shows_person === 1;
  if (r.described_at !== null) n.describedAt = r.described_at;
  if (r.explanation !== null) n.explanation = r.explanation;
  if (r.person_id !== null) n.personId = r.person_id;
  if (r.person_name !== null) n.personName = r.person_name;
  if (r.audience !== null) {
    const a = parseAudience(r.audience);
    if (a) n.audience = a;
  }
  if (r.noted_at !== null) n.notedAt = r.noted_at;
  if (r.noted_by !== null) n.notedBy = r.noted_by;
  return n;
}

/** The stored audience, only its well-formed parts (an unreadable one allows nothing more). */
function parseAudience(json: string): StickerAudience | undefined {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!v || typeof v !== "object") return undefined;
  const o = v as { groups?: unknown; people?: unknown };
  const groups = Array.isArray(o.groups) ? o.groups.filter((g): g is string => typeof g === "string") : [];
  const people: StickerAudience["people"] = [];
  for (const p of Array.isArray(o.people) ? o.people : []) {
    const x = p as { id?: unknown; name?: unknown } | null;
    if (!x || typeof x.id !== "string") continue;
    people.push({ id: x.id, ...(typeof x.name === "string" && x.name !== "" ? { name: x.name } : {}) });
  }
  return groups.length > 0 || people.length > 0 ? { groups, people } : undefined;
}

export function stickerNote(db: Db, stickerId: string): StickerNote | undefined {
  const r = db.prepare(`SELECT ${COLUMNS} FROM stickers WHERE sticker_id = ?`).get(stickerId) as
    | Row
    | undefined;
  return r ? fromRow(r) : undefined;
}

/** The library's description of a sticker, from its frames. */
export function recordStickerDescription(
  db: Db,
  stickerId: string,
  d: { description: string; caption: string; animated: boolean; showsPerson: boolean; at: Date },
): void {
  db.prepare(
    `UPDATE stickers SET description = ?, caption = ?, animated = ?, shows_person = ?, described_at = ?
     WHERE sticker_id = ?`,
  ).run(d.description, d.caption, d.animated ? 1 : 0, d.showsPerson ? 1 : 0, d.at.toISOString(), stickerId);
}

export function recordStickerDescribeFailure(db: Db, stickerId: string): void {
  db.prepare("UPDATE stickers SET describe_failures = describe_failures + 1 WHERE sticker_id = ?").run(
    stickerId,
  );
}

/**
 * The owner's Save on a sticker card: what it means, who the person in it is (or nobody named), and, when
 * given, where else it may go (replacing what was allowed; an empty one allows nothing more).
 */
export function saveStickerNote(
  db: Db,
  stickerId: string,
  n: {
    explanation?: string;
    person?: { id?: string; name?: string };
    audience?: StickerAudience;
    by: string;
    at: Date;
  },
): void {
  const p = n.person;
  const named = p !== undefined && (p.id !== undefined || (p.name ?? "") !== "");
  const a = n.audience;
  const audience =
    a && (a.groups.length > 0 || a.people.length > 0)
      ? JSON.stringify({ groups: a.groups, people: a.people })
      : null;
  db.prepare(
    `UPDATE stickers SET
       explanation = coalesce(?, explanation),
       person_state = CASE WHEN ? THEN 'labelled' ELSE person_state END,
       person_id = CASE WHEN ? THEN ? ELSE person_id END,
       person_name = CASE WHEN ? THEN ? ELSE person_name END,
       audience = CASE WHEN ? THEN ? ELSE audience END,
       noted_at = ?, noted_by = ?
     WHERE sticker_id = ?`,
  ).run(
    n.explanation ?? null,
    named ? 1 : 0,
    named ? 1 : 0,
    p?.id ?? null,
    named ? 1 : 0,
    p?.name ?? null,
    a ? 1 : 0,
    audience,
    n.at.toISOString(),
    n.by,
    stickerId,
  );
}

/** The owner's "Not a real person" or "Skip": the person and audience are cleared for the first, kept for the second. */
export function setStickerPersonState(
  db: Db,
  stickerId: string,
  state: "not_person" | "skipped",
  by: string,
  at: Date,
): void {
  if (state === "not_person")
    db.prepare(
      `UPDATE stickers SET person_state = 'not_person', person_id = NULL, person_name = NULL,
         audience = NULL, noted_at = ?, noted_by = ? WHERE sticker_id = ?`,
    ).run(at.toISOString(), by, stickerId);
  else
    db.prepare(
      `UPDATE stickers SET person_state = 'skipped', noted_at = ?, noted_by = ?
       WHERE sticker_id = ? AND person_state = 'unlabelled'`,
    ).run(at.toISOString(), by, stickerId);
}

/** Labelled stickers whose stored caption is exactly `caption` (case and spacing aside), other than `except`. */
export function labelledStickersByCaption(db: Db, caption: string, except: string): StickerNote[] {
  const key = caption.replace(/\s+/g, " ").trim().toLowerCase();
  if (key === "") return [];
  const rows = db
    .prepare(
      `SELECT ${COLUMNS} FROM stickers WHERE person_state = 'labelled' AND sticker_id != ? AND caption IS NOT NULL
       ORDER BY noted_at DESC LIMIT 200`,
    )
    .all(except) as unknown as Row[];
  return rows.map(fromRow).filter((n) => (n.caption ?? "").replace(/\s+/g, " ").trim().toLowerCase() === key);
}

/** The sticker one message carries, by the sighting recorded for it. */
export function stickerOfMessage(db: Db, chatId: string, messageId: string): string | undefined {
  const r = db
    .prepare("SELECT sticker_id FROM sticker_sightings WHERE chat_id = ? AND message_id = ?")
    .get(chatId, messageId) as { sticker_id: string } | undefined;
  return r?.sticker_id;
}

/** The newest sighting of a sticker in one chat (what its bytes are read through). */
export function latestStickerSighting(
  db: Db,
  stickerId: string,
  chatId?: string,
): { chatId: string; messageId: string; sender: string; seenAt: string } | undefined {
  const r = (
    chatId === undefined
      ? db
          .prepare(
            "SELECT chat_id, message_id, sender, seen_at FROM sticker_sightings WHERE sticker_id = ? ORDER BY sighting_id DESC LIMIT 1",
          )
          .get(stickerId)
      : db
          .prepare(
            "SELECT chat_id, message_id, sender, seen_at FROM sticker_sightings WHERE sticker_id = ? AND chat_id = ? ORDER BY sighting_id DESC LIMIT 1",
          )
          .get(stickerId, chatId)
  ) as { chat_id: string; message_id: string; sender: string; seen_at: string } | undefined;
  return r && { chatId: r.chat_id, messageId: r.message_id, sender: r.sender, seenAt: r.seen_at };
}

/** The first sighting of a sticker anywhere: who first sent it and where. */
export function firstStickerSighting(
  db: Db,
  stickerId: string,
): { chatId: string; messageId: string; sender: string; seenAt: string } | undefined {
  const r = db
    .prepare(
      "SELECT chat_id, message_id, sender, seen_at FROM sticker_sightings WHERE sticker_id = ? ORDER BY seen_at, sighting_id LIMIT 1",
    )
    .get(stickerId) as { chat_id: string; message_id: string; sender: string; seen_at: string } | undefined;
  return r && { chatId: r.chat_id, messageId: r.message_id, sender: r.sender, seenAt: r.seen_at };
}

export type StickerCardStatus = "pending" | "saved" | "not_person" | "skipped";

export interface StickerCard {
  cardId: string;
  stickerId: string;
  reason: "real_person" | "owner_asked";
  createdAt: string;
  chatId?: string;
  messageId?: string;
  status: StickerCardStatus;
}

export function insertStickerCard(
  db: Db,
  c: { cardId: string; stickerId: string; reason: StickerCard["reason"]; at: Date },
): void {
  db.prepare("INSERT INTO sticker_cards (card_id, sticker_id, reason, created_at) VALUES (?, ?, ?, ?)").run(
    c.cardId,
    c.stickerId,
    c.reason,
    c.at.toISOString(),
  );
}

export function setStickerCardMessage(db: Db, cardId: string, chatId: string, messageId: string): void {
  db.prepare("UPDATE sticker_cards SET chat_id = ?, message_id = ? WHERE card_id = ?").run(
    chatId,
    messageId,
    cardId,
  );
}

export function getStickerCard(db: Db, cardId: string): StickerCard | undefined {
  const r = db.prepare("SELECT * FROM sticker_cards WHERE card_id = ?").get(cardId) as
    | {
        card_id: string;
        sticker_id: string;
        reason: StickerCard["reason"];
        created_at: string;
        chat_id: string | null;
        message_id: string | null;
        status: StickerCardStatus;
      }
    | undefined;
  if (!r) return undefined;
  return {
    cardId: r.card_id,
    stickerId: r.sticker_id,
    reason: r.reason,
    createdAt: r.created_at,
    ...(r.chat_id === null ? {} : { chatId: r.chat_id }),
    ...(r.message_id === null ? {} : { messageId: r.message_id }),
    status: r.status,
  };
}

/** Decides a pending card; false when it was decided already. */
export function decideStickerCard(
  db: Db,
  cardId: string,
  status: Exclude<StickerCardStatus, "pending">,
  by: string,
  at: Date,
): boolean {
  const r = db
    .prepare(
      "UPDATE sticker_cards SET status = ?, decided_at = ?, decided_by = ? WHERE card_id = ? AND status = 'pending'",
    )
    .run(status, at.toISOString(), by, cardId);
  return Number(r.changes) === 1;
}

/** Whether a real-person card already went out for this sticker (one per sticker, ever). */
export function hasStickerCard(db: Db, stickerId: string, reason: StickerCard["reason"]): boolean {
  return (
    db.prepare("SELECT 1 FROM sticker_cards WHERE sticker_id = ? AND reason = ?").get(stickerId, reason) !==
    undefined
  );
}

// ─── owner sessions' sticker changes (`sticker_update`) ─────────────────────────

/** What `sticker_update` may change on a sticker, as one value (its write log's before and after). */
export interface StickerEdit {
  description?: string;
  caption?: string;
  showsPerson?: boolean;
  explanation?: string;
  personState: StickerPersonState;
  personId?: string;
  personName?: string;
  audience?: StickerAudience;
}

/** A note's editable fields, in a fixed key order (two equal edits serialise the same). */
export function stickerEditOf(n: StickerNote | StickerEdit): StickerEdit {
  const e: StickerEdit = { personState: n.personState };
  if (n.description !== undefined) e.description = n.description;
  if (n.caption !== undefined) e.caption = n.caption;
  if (n.showsPerson !== undefined) e.showsPerson = n.showsPerson;
  if (n.explanation !== undefined) e.explanation = n.explanation;
  if (n.personId !== undefined) e.personId = n.personId;
  if (n.personName !== undefined) e.personName = n.personName;
  const a = n.audience;
  if (a && (a.groups.length > 0 || a.people.length > 0))
    e.audience = {
      groups: [...a.groups],
      people: a.people.map((p) => ({ id: p.id, ...(p.name !== undefined ? { name: p.name } : {}) })),
    };
  return e;
}

/** Sets a sticker's editable fields to `e`, as one owner change. */
export function setStickerEdit(db: Db, stickerId: string, e: StickerEdit, by: string, at: Date): void {
  const a = stickerEditOf(e).audience;
  db.prepare(
    `UPDATE stickers SET description = ?, caption = ?, shows_person = ?, explanation = ?, person_state = ?,
       person_id = ?, person_name = ?, audience = ?, noted_at = ?, noted_by = ?
     WHERE sticker_id = ?`,
  ).run(
    e.description ?? null,
    e.caption ?? null,
    e.showsPerson === undefined ? null : e.showsPerson ? 1 : 0,
    e.explanation ?? null,
    e.personState,
    e.personId ?? null,
    e.personName ?? null,
    a ? JSON.stringify(a) : null,
    at.toISOString(),
    by,
    stickerId,
  );
}

export interface StickerWrite {
  writeId: number;
  at: string;
  stickerId: string;
  /** As stored (`stickerEditOf`'s JSON): compared as text with what the sticker holds now. */
  before: string;
  after: string;
  diff: string;
  actor: string;
  sessionId?: string;
  undoes?: number;
}

interface StickerWriteRow {
  write_id: number;
  at: string;
  sticker_id: string;
  before: string;
  after: string;
  diff: string;
  actor: string;
  session_id: string | null;
  undoes: number | null;
}

const stickerWriteOf = (r: StickerWriteRow): StickerWrite => ({
  writeId: r.write_id,
  at: r.at,
  stickerId: r.sticker_id,
  before: r.before,
  after: r.after,
  diff: r.diff,
  actor: r.actor,
  ...(r.session_id === null ? {} : { sessionId: r.session_id }),
  ...(r.undoes === null ? {} : { undoes: r.undoes }),
});

export function recordStickerWrite(
  db: Db,
  w: {
    at: Date;
    stickerId: string;
    before: StickerEdit;
    after: StickerEdit;
    diff: string;
    actor: string;
    sessionId?: string;
    undoes?: number;
  },
): number {
  const r = db
    .prepare(
      `INSERT INTO sticker_writes (at, sticker_id, before, after, diff, actor, session_id, undoes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      w.at.toISOString(),
      w.stickerId,
      JSON.stringify(stickerEditOf(w.before)),
      JSON.stringify(stickerEditOf(w.after)),
      w.diff,
      w.actor,
      w.sessionId ?? null,
      w.undoes ?? null,
    );
  return Number(r.lastInsertRowid);
}

export function stickerWrite(db: Db, writeId: number): StickerWrite | undefined {
  const r = db.prepare("SELECT * FROM sticker_writes WHERE write_id = ?").get(writeId) as
    | StickerWriteRow
    | undefined;
  return r ? stickerWriteOf(r) : undefined;
}

/** The write that undid `writeId`, if any. */
export function stickerWriteUndoneBy(db: Db, writeId: number): number | undefined {
  const r = db.prepare("SELECT write_id FROM sticker_writes WHERE undoes = ?").get(writeId) as
    | { write_id: number }
    | undefined;
  return r?.write_id;
}

/** The last sticker change that is neither an undo nor undone yet. */
export function lastUndoableStickerWrite(db: Db): StickerWrite | undefined {
  const r = db
    .prepare(
      `SELECT * FROM sticker_writes w WHERE w.undoes IS NULL
         AND NOT EXISTS (SELECT 1 FROM sticker_writes u WHERE u.undoes = w.write_id)
       ORDER BY w.write_id DESC LIMIT 1`,
    )
    .get() as StickerWriteRow | undefined;
  return r ? stickerWriteOf(r) : undefined;
}
