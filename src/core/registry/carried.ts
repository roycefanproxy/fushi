// What a session wrote carries its mark (safeguards §4, taint inheritance): the reads that tell whether
// something a session reads, or starts from, was written by a marked session. Each answers the source the
// reader is marked with, or undefined when FUSHI can vouch for it. Rows from before the marks were recorded
// go by the author session's mark now (for those sessions the mark only goes up: the owner's Trust this
// needs what marked a session by kind, which no session from before migration 35 has, so that errs only
// towards marking).

import { isClosedTemplate } from "../replychecks/fixed.ts";
import {
  inheritedSource,
  type MarkKinds,
  OWNER_UPLOAD,
  type OwnerUpload,
  trustable,
} from "../risk/outside.ts";
import type { Db } from "./db.ts";
import { outboxSentMessage } from "./outbox.ts";
import { getSession, kindsOf, MARKED_NOW_SQL, sessionMarkNow, trustedInEpisode } from "./sessions.ts";

/**
 * Why a memory fact is outside content (safeguards §4; migration 21's `author_outside`): a write since the
 * fact was last forgotten by a session marked at the time, or, for a write from before the column, by a
 * session marked now. The owner's tap on a marked session's persona fact doesn't clean it: the text is still
 * the marked session's. A write no session made (the owner at the terminal) is clean. Repo memory the owner
 * approved from a marked coding session's held copy (clean writers step 4) is different: the card showed the
 * file's whole text, and the owner's tap vouched for it, so it starts the file afresh, as a forget does.
 */
export function factMark(db: Db, scope: string, factId: string): string | undefined {
  // `# held: approved`: src/core/sessions/memory.ts `HELD_APPROVED_HEADER`, the first line of such a write.
  const rows = db
    .prepare(
      `SELECT session_id, author_outside FROM memory_writes WHERE scope = ? AND fact_id = ? AND write_id > coalesce(
         (SELECT max(write_id) FROM memory_writes WHERE scope = ? AND fact_id = ? AND (op = 'forget' OR (
           scope LIKE 'repo:%' AND owner_confirmed = 1 AND author_outside = 0 AND diff LIKE '# held: approved%'))), 0)
       ORDER BY write_id`,
    )
    .all(scope, factId, scope, factId) as Array<{ session_id: string | null; author_outside: number | null }>;
  const why =
    scope === "persona" ? "a memory fact a marked session wrote" : "repo memory a marked session wrote";
  for (const r of rows) {
    if (r.author_outside === 1) return why;
    if (r.author_outside === null && r.session_id !== null && sessionMarkNow(db, r.session_id) !== undefined)
      return why;
  }
  return undefined;
}

/** Why some persona fact is outside content (`tidy`, `undo`: they show any of them), or undefined. */
export function anyFactMark(db: Db): string | undefined {
  const ids = db
    .prepare("SELECT DISTINCT fact_id FROM memory_writes WHERE scope = 'persona'")
    .all() as Array<{
    fact_id: string;
  }>;
  for (const r of ids) {
    const m = factMark(db, "persona", r.fact_id);
    if (m) return m;
  }
  return undefined;
}

/** Why the repo's memory is outside content for a coding session that starts with it, or undefined. */
export function repoMemoryMark(db: Db, repoId: string, files: readonly string[]): string | undefined {
  for (const f of files) {
    const m = factMark(db, `repo:${repoId}`, f.replace(/\.md$/, ""));
    if (m) return m;
  }
  return undefined;
}

/** Why a person's notes are outside content: a write by a marked session (migration 23's `author_mark`). */
export function personMark(db: Db, personId: string): string | undefined {
  const rows = db
    .prepare("SELECT session_id, author_mark FROM people_writes WHERE person_id = ? ORDER BY write_id")
    .all(personId) as Array<{ session_id: string | null; author_mark: string | null }>;
  for (const r of rows) {
    if (r.author_mark !== null && r.author_mark !== "") return "people notes a marked session wrote";
    if (r.author_mark === null && r.session_id !== null && sessionMarkNow(db, r.session_id) !== undefined)
      return "people notes a marked session wrote";
  }
  return undefined;
}

/**
 * Why a new session of an episode starts marked: an earlier session of the episode was marked (its rolling
 * summary seeds the new one, and the episode's label and chat came from it). Undefined: none was.
 */
export function episodeMark(db: Db, episodeId: string, sessionId: string): string | undefined {
  return episodeInherited(db, episodeId, sessionId)?.source;
}

/**
 * What a new session of an episode inherits from its earlier sessions' marks (safeguards §4): the source it
 * starts marked with, named by the first such session's first source, and by kind (Trust this, owner decision
 * 2026-12-12) the owner's uploads those sessions were marked by, or `other` when any was marked by anything
 * else or by what isn't known. An earlier session marked only by uploads the owner has since trusted, in any
 * session of the episode, hands on nothing. Undefined: none hands on a mark.
 */
export function episodeInherited(
  db: Db,
  episodeId: string,
  sessionId: string,
): { source: string; kinds: MarkKinds } | undefined {
  const rows = db
    .prepare(
      `SELECT outside_sources, outside_kinds FROM sessions WHERE episode_id = ? AND session_id <> ? AND ${MARKED_NOW_SQL} ORDER BY created_at`,
    )
    .all(episodeId, sessionId) as Array<{ outside_sources: string; outside_kinds: string | null }>;
  if (rows.length === 0) return undefined;
  const trusted = trustedInEpisode(db, episodeId);
  let first: string | undefined;
  const uploads: OwnerUpload[] = [];
  let other = false;
  for (const r of rows) {
    const sources = JSON.parse(r.outside_sources) as string[];
    const kinds = kindsOf(r.outside_kinds);
    const own = kinds ? trustable({ outside: true, sources, kinds }) : undefined;
    const untrusted = own ? own.filter((u) => !trusted.has(u.messageId)) : undefined;
    if (untrusted && untrusted.length === 0) continue;
    first ??= sources[0] ?? "outside content";
    if (untrusted) {
      for (const u of untrusted) if (!uploads.some((x) => x.messageId === u.messageId)) uploads.push(u);
    } else other = true;
  }
  if (first === undefined) return undefined;
  return { source: inheritedSource(first), kinds: { uploads, other } };
}

/**
 * The private read a new session of an episode starts with (safeguards §5): an earlier session of the
 * episode read internal docs through a pack's tool (its rolling summary seeds the new one).
 * Undefined: none did.
 */
export function episodePrivateRead(db: Db, episodeId: string, sessionId: string): string | undefined {
  const r = db
    .prepare(
      "SELECT private_read FROM sessions WHERE episode_id = ? AND session_id <> ? AND private_read IS NOT NULL ORDER BY created_at LIMIT 1",
    )
    .get(episodeId, sessionId) as { private_read: string } | undefined;
  // As it was: the conversation read it ("this conversation read internal docs (…)" on the card).
  return r?.private_read;
}

/**
 * Why a brief starts its coding session marked: the session that drafted it had read outside content when
 * it did (the brief's approval records that), or the session is one FUSHI no longer knows.
 */
export function briefMark(db: Db, approvalId: string): string | undefined {
  const r = db
    .prepare("SELECT outside_content, session_id FROM approvals WHERE approval_id = ?")
    .get(approvalId) as { outside_content: number; session_id: string } | undefined;
  if (!r) return "a brief FUSHI can't trace";
  if (r.outside_content !== 1) return undefined;
  const first = getSession(db, r.session_id)?.outsideSources[0] ?? "outside content";
  return `a brief drafted after reading outside content (${first})`;
}

/**
 * Why one of FUSHI's own messages in a chat is outside content when read back (`chat_history`, a quote):
 * a session may have written it, so it is clean only when the outbox row that sent it names a session that
 * is clean now, or names one of fushid's closed templates (owner decision 2026-12-11: nothing filled in, so
 * nothing anyone else wrote; recorded when the row was written, from the template). fushid's other lines and
 * cards quote session text (a post's DM line, an approval's command) or name a source, a path or a count,
 * and a message the outbox no longer keeps can't be traced: all of them mark, as does a template this
 * release doesn't know (fail closed).
 */
export function fushiLineMark(db: Db, chatId: string, messageId: string): string | undefined {
  const row = outboxSentMessage(db, chatId, messageId);
  if (!row) return "a FUSHI message FUSHI can't trace to its session";
  if (row.fixedLine !== undefined && isClosedTemplate(row.fixedLine)) return undefined;
  if (row.sessionId === undefined) return "a FUSHI message that may quote other text";
  const now = sessionMarkNow(db, row.sessionId);
  return now === undefined ? undefined : `a FUSHI message a marked session wrote (${now})`;
}

/** A placeholder of content the owner sent but didn't type (an image, a file, a card, a forward, a sticker). */
const NOT_TYPED =
  /\[(image ref=|image\b|file\b|audio\b|video\b|sticker\b|card\b|shared group|forwarded history|card or other content|attachment or other content)/;

/**
 * Why a message the owner sent is outside content: a forward, an attachment, a card, a sticker or anything
 * but text they typed (safeguards §4). Undefined: the owner's own typed words (pasted text counts as typed,
 * §8). `contentType`: the platform's, when it is known.
 */
export function ownerContentMark(m: {
  text: string;
  contentType?: string | undefined;
  attachments?: readonly unknown[] | undefined;
  sticker?: unknown;
}): string | undefined {
  if (m.contentType === "forward" || m.text.startsWith("[forwarded history")) return "forwarded messages";
  if (m.contentType !== undefined && m.contentType !== "text" && m.contentType !== "post")
    return ["image", "file", "audio", "video", "media"].includes(m.contentType)
      ? OWNER_UPLOAD
      : `a ${m.contentType === "shared_chat" ? "shared group" : m.contentType} the owner sent`;
  if (m.attachments && m.attachments.length > 0) return OWNER_UPLOAD;
  if (m.sticker !== undefined) return "a sticker the owner sent";
  if (NOT_TYPED.test(m.text)) return "an image, file or card the owner sent";
  return undefined;
}
