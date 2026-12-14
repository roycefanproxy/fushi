// The links a conversation knows (safeguards §2.5, owner decision 2026-12-14): once it read outside content,
// a link in its DM replies stays clickable only if it is one of these, written exactly as `linkKey` gives it
// (./links.ts `keeps`). Each comes from something the session couldn't choose the bytes of: the owner's own
// typed messages, a page `WebFetch` fetched or a research result's source, a link fushid's own tools answered
// with, a URL a pack tool's successful call opened and a link one made (src/core/manifests/links.ts). Kept
// per session in the registry, so a restart of fushid keeps them; at most SESSION_LINKS_MAX a session.
//
// Owner decision 2026-12-15: a session that starts or resumes holding none of the owner's links takes them
// from the owner's typed messages already stored for its chat (`ownerTypedLinks`: a link pasted before the
// table existed, live on 2026-12-14, was defanged in a group post). And a post to a group also keeps the
// links already said in that group: its members have seen them, so repeating one there carries nothing new.
// That holds for that post only, never for a DM reply or another group. Said there means in the group's
// messages FUSHI stored (`groupLinks`: in a `mention` group only what reached it), or in its recent messages
// read through the chat adapter when a post needs it (`linksInHistory`), kept for that check only.

import type { HistoryRead } from "../adapter/contract.ts";
import { FORWARD_HEAD } from "../adapter/forward.ts";
import {
  addSessionLinks,
  CHAT_MESSAGE_TEXT_MAX,
  type Db,
  ownerContentMark,
  SESSION_LINKS_MAX,
  type SessionLinkSource,
  sessionLinks,
  typedChatTexts,
} from "../registry/index.ts";
import { typedUrls } from "../sessions/ruleoftwo.ts";
import { linkKey } from "./links.ts";

/**
 * How many of a chat's stored messages a look for links already said there reads, newest first, and how
 * far back: the stored messages themselves go after 14 days (`CHAT_MESSAGE_RETENTION_MS`).
 */
export const SAID_LINKS_MESSAGES = 500;
export const SAID_LINKS_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * A post's read of the group's recent messages through the adapter: at most this many (one page on a
 * platform that pages by 50), given up after this long.
 */
export const SAID_LINKS_READ = 50;
export const SAID_LINKS_READ_MS = 8000;

/**
 * The http(s) URLs in a stored text, as `typedUrls` finds them. A text stored cut (CHAT_MESSAGE_TEXT_MAX) may
 * end inside a URL: its last word is left out, so a cut URL's head never counts as said.
 */
function urlsIn(text: string): string[] {
  const whole = text.length >= CHAT_MESSAGE_TEXT_MAX ? text.replace(/\S+$/, "") : text;
  return typedUrls(whole);
}

/**
 * The links in the owner's own typed messages stored for the chat `chatId` (`owner` sent them; not FUSHI's,
 * not a `/fushi` command, and, as the live record takes them in src/core/sessions/manager-intake.ts, not a
 * forward, an image, a file, a card or a sticker), sent at or after `since` when given (the chat's last
 * `/fushi new`, where the conversation can't read past it). Newest first, at most SAID_LINKS_MESSAGES
 * messages.
 */
export function ownerTypedLinks(db: Db, chatId: string, owner: string, since?: Date): string[] {
  const rows = typedChatTexts(db, chatId, {
    sender: owner,
    ...(since ? { since } : {}),
    limit: SAID_LINKS_MESSAGES,
  });
  return rows.flatMap((r) => (ownerContentMark({ text: r.text }) === undefined ? urlsIn(r.text) : []));
}

/**
 * The links already said in the group `chatId`: in its typed messages stored from `now` back
 * SAID_LINKS_LOOKBACK_MS, anyone's, FUSHI's own included, at most SAID_LINKS_MESSAGES of them, each as
 * `linkKey` gives it. The caller asks only for a group FUSHI reads (allowed, not `post_only`).
 */
export function groupLinks(db: Db, chatId: string, now: Date): Set<string> {
  const since = new Date(now.getTime() - SAID_LINKS_LOOKBACK_MS);
  const rows = typedChatTexts(db, chatId, { since, limit: SAID_LINKS_MESSAGES });
  return new Set(rows.flatMap((r) => urlsIn(r.text).flatMap((u) => linkKey(u) ?? [])));
}

/**
 * The links in a group's messages read back through the adapter (`ChatAdapter.readHistory`), anyone's and
 * FUSHI's own, typed text only (plain text or a post with no attachment; not a forward, a file, a card or a
 * sticker), each as `linkKey` gives it.
 */
export function linksInHistory(r: HistoryRead): Set<string> {
  const typed = (m: { contentType: string; attachments: readonly unknown[]; text: string }) =>
    (m.contentType === "text" || m.contentType === "post") &&
    m.attachments.length === 0 &&
    !m.text.startsWith(FORWARD_HEAD);
  const texts = [...r.messages, ...(r.own ?? [])].filter(typed).map((m) => m.text);
  return new Set(texts.flatMap((t) => typedUrls(t).flatMap((u) => linkKey(u) ?? [])));
}

export interface KnownLinksOptions {
  db: Db;
  max?: number;
  now?: () => Date;
}

export class KnownLinks {
  readonly #o: KnownLinksOptions;
  readonly #cache = new Map<string, Set<string>>();

  constructor(options: KnownLinksOptions) {
    this.#o = options;
  }

  #set(sessionId: string): Set<string> {
    let s = this.#cache.get(sessionId);
    if (!s) {
      s = new Set(sessionLinks(this.#o.db, sessionId));
      this.#cache.set(sessionId, s);
    }
    return s;
  }

  /** Records `urls` (each as `linkKey` gives it; one it can't read is left out). How many were new. */
  add(sessionId: string, urls: readonly string[], source: SessionLinkSource): number {
    const set = this.#set(sessionId);
    const room = (this.#o.max ?? SESSION_LINKS_MAX) - set.size;
    if (room <= 0) return 0;
    const fresh = [...new Set(urls.flatMap((u) => linkKey(u) ?? []))].filter((k) => !set.has(k));
    const kept = fresh.slice(0, room);
    if (kept.length === 0) return 0;
    addSessionLinks(this.#o.db, sessionId, kept, source, room, this.#o.now?.() ?? new Date());
    for (const k of kept) set.add(k);
    return kept.length;
  }

  /** The links the session knows, as `linkKey` gives them. */
  keys(sessionId: string): ReadonlySet<string> {
    return this.#set(sessionId);
  }
}
