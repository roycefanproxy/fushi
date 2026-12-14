// The links a conversation knows (safeguards §2.5, owner decision 2026-12-14): once it read outside content,
// a link in its DM replies stays clickable only if it is one of these, written exactly as `linkKey` gives it
// (./links.ts `keeps`). Each comes from something the session couldn't choose the bytes of: the owner's own
// typed messages, a page `WebFetch` fetched or a research result's source, a link fushid's own tools answered
// with, a URL a pack tool's successful call opened and a link one made (src/core/manifests/links.ts). Kept
// per session in the registry, so a restart of fushid keeps them; at most SESSION_LINKS_MAX a session.
import {
  addSessionLinks,
  type Db,
  SESSION_LINKS_MAX,
  type SessionLinkSource,
  sessionLinks,
} from "../registry/index.ts";
import { linkKey } from "./links.ts";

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
