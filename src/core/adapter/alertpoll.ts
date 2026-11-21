// The alert poll (T5). Where the platform doesn't push other bots' and apps' messages to FUSHI
// (`capabilities.botMessagesPushed: false`: a platform's long connection may never do it), alert sources would only
// be heard by the history read at start and after a drop. So fushid reads the history of every served
// group with an alert source listed for it (`acl.alertSources[].chats`: `all`, or naming the group; never
// a post_only group) every `alerts.pollSeconds` (config.yaml, read live; 0 turns it off), from the group's
// poll cursor (registry migration 11) up to now, oldest first, and hands each bot's message to the intake
// (`polled`): the same dedup by message ID and audited ACL decision as a live one, marked `via: "poll"`.
// An alert source's message goes on to the router (triage, topics, keys, incident-room shares); any other
// bot's is dropped with its reason. People's messages in the read are left alone: they arrive live.
//
// The cursor moves past every message read, after the bots' ones were handed over, and never moves back;
// it survives restarts. Each read starts a little before it (`POLL_OVERLAP_MS`, for a message the
// platform lists late) and the dedup drops what was taken already, from a live event, the history read or
// an earlier poll. A group starts being polled from "now": when fushid starts (the start's history read
// covers what came before), or when the owner's command or setup card makes it polled; a group no longer
// polled loses its cursor, so polling it again never replays the gap.
//
// No poll while the adapter is disconnected or a history read runs (the read after a reconnect reads the
// same history), nor while the kill switch is on: nothing is read and no cursor moves. After the start the
// poll catches up by each message's age, like the history read: one sent within the live window is
// handled now, an older one goes to the away list as an alert. A group whose read fails is tried again
// later, the wait doubling up to POLL_BACKOFF_MAX_MS; the owner is told once when it couldn't be read for
// POLL_NOTICE_AFTER_MS, and again once it can.
import type { Acl } from "../config/schema.ts";
import {
  advanceAlertPoll,
  alertPollCursors,
  type Db,
  isStopped,
  startAlertPoll,
  stopAlertPoll,
} from "../registry/index.ts";
import { BACKFILL_DEFAULTS, DEFAULT_LIVE_WINDOW_MS } from "./backfill.ts";
import type { ChatAdapter, MessageEvent } from "./contract.ts";

/** The poll interval when config.yaml doesn't set one (owner decision). */
export const DEFAULT_POLL_SECONDS = 60;
/** Messages per history read; a busier group is read page after page, up to POLL_PAGES_MAX a poll. */
export const POLL_PAGE = 50;
export const POLL_PAGES_MAX = 4;
/** Each read starts this long before the cursor: a message the platform lists late is still read. */
export const POLL_OVERLAP_MS = 10_000;
/** A group whose read keeps failing waits at most this long between tries. */
export const POLL_BACKOFF_MAX_MS = 5 * 60_000;
/** A group that couldn't be read this long is told to the owner (once a failing stretch). */
export const POLL_NOTICE_AFTER_MS = 30 * 60_000;
/** With the poll off (`pollSeconds` 0), how often the setting is looked at again. */
export const POLL_OFF_RECHECK_MS = 30_000;

/** The served groups with an alert source listed for them: the ones polled. */
export function polledChats(acl: Acl): string[] {
  return acl.chats
    .filter(
      (c) =>
        c.mode !== "post_only" && acl.alertSources.some((s) => s.chats === "all" || s.chats.includes(c.id)),
    )
    .map((c) => c.id);
}

export interface AlertPollOptions {
  db: Db;
  acl: () => Acl;
  adapter: () => ChatAdapter | undefined;
  /** The intake (./intake.ts): `polled` per bot message, `flushAway` after each poll. */
  intake: {
    polled(event: MessageEvent, live: boolean): Promise<string>;
    flushAway(): void;
  };
  /** config.yaml's `alerts.pollSeconds`, read at each poll; 0: off. */
  pollSeconds: () => number;
  /** The live window (persona `routing.chatWindowMinutes`): older messages go to the away list. */
  liveWindowMs?: () => number;
  /** How far back a read goes at most, whatever the cursor says (persona `backfill.lookBackHours`). */
  lookBackMs?: () => number;
  /** The history read at start and after each drop: the poll waits for the first, and skips while one runs. */
  history?: { done: Promise<void>; reading(): boolean };
  /** When fushid started: the groups polled then start from here (the start's history read covers before). */
  startedAt?: Date;
  /** The owner's DM notice: a group that can't be read, and when it can again. */
  notify: (text: string) => void;
  now?: () => Date;
  log?: (message: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** What one poll did (tests and the log). */
export interface PollResult {
  /** Why nothing was read. */
  skipped?: "off" | "pushed" | "no-adapter" | "disconnected" | "history" | "stopped" | "busy";
  /** Groups read, and those waiting for their next try after a failure. */
  read: string[];
  waiting: string[];
  failed: string[];
  /** Bot messages handed to the intake, by outcome. */
  outcomes: Record<string, number>;
}

interface Failing {
  failures: number;
  nextAt: number;
  since: number;
  noticed: boolean;
}

export class AlertPoll {
  readonly #o: AlertPollOptions;
  readonly #now: () => Date;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #failing = new Map<string, Failing>();
  #ready: boolean;
  #timer: unknown;
  #running = false;
  #busy = false;

  constructor(options: AlertPollOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.#clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.#ready = options.history === undefined;
    void options.history?.done.then(() => {
      this.#ready = true;
    });
  }

  /** Records the groups polled now (from `startedAt`), then polls every `pollSeconds`. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#sync(this.#o.startedAt ?? this.#now());
    this.#schedule();
  }

  stop(): void {
    this.#running = false;
    if (this.#timer !== undefined) this.#clearTimer(this.#timer);
    this.#timer = undefined;
  }

  /** The ACL changed (the owner's command or setup card): a group polled now starts from now. */
  aclChanged(): void {
    try {
      this.#sync(this.#now());
    } catch (err) {
      this.#log(`alert poll: ${(err as Error).message}`);
    }
  }

  #pollMs(): number {
    const s = this.#o.pollSeconds();
    return Number.isFinite(s) && s > 0 ? s * 1000 : 0;
  }

  #schedule(): void {
    if (!this.#running) return;
    const ms = this.#pollMs() || POLL_OFF_RECHECK_MS;
    this.#timer = this.#setTimer(() => {
      this.#timer = undefined;
      void this.poll()
        .catch((err: unknown) => this.#log(`alert poll failed: ${(err as Error).message}`))
        .finally(() => this.#schedule());
    }, ms);
  }

  /** Groups that became polled get a cursor at `from`; those no longer polled lose theirs. */
  #sync(from: Date): void {
    const want = new Set(polledChats(this.#o.acl()));
    const have = new Set(alertPollCursors(this.#o.db).map((c) => c.chatId));
    for (const id of want) {
      if (!have.has(id) && startAlertPoll(this.#o.db, id, from))
        this.#log(`alert poll: polling ${id} from ${from.toISOString()}`);
    }
    for (const id of have) {
      if (want.has(id)) continue;
      stopAlertPoll(this.#o.db, id);
      this.#failing.delete(id);
      this.#log(`alert poll: no longer polling ${id}`);
    }
  }

  /** One poll of every polled group that isn't waiting after a failure. */
  async poll(): Promise<PollResult> {
    const result: PollResult = { read: [], waiting: [], failed: [], outcomes: {} };
    if (this.#busy) return { ...result, skipped: "busy" };
    this.#busy = true;
    try {
      return await this.#poll(result);
    } finally {
      this.#busy = false;
    }
  }

  async #poll(result: PollResult): Promise<PollResult> {
    const pollMs = this.#pollMs();
    if (pollMs === 0) return { ...result, skipped: "off" };
    const adapter = this.#o.adapter();
    if (!adapter) return { ...result, skipped: "no-adapter" };
    if (adapter.capabilities.botMessagesPushed !== false || !adapter.capabilities.historyRead)
      return { ...result, skipped: "pushed" };
    const now = this.#now();
    // A group added by hand in the ACL file starts from the first poll that sees it.
    this.#sync(now);
    if (!adapter.connection().connected) return { ...result, skipped: "disconnected" };
    if (!this.#ready || this.#o.history?.reading()) return { ...result, skipped: "history" };
    // Nothing is read and no cursor moves while stopped: after the start the poll catches up by age.
    if (isStopped(this.#o.db)) return { ...result, skipped: "stopped" };
    for (const cursor of alertPollCursors(this.#o.db)) {
      const failing = this.#failing.get(cursor.chatId);
      if (failing && failing.nextAt > now.getTime()) {
        result.waiting.push(cursor.chatId);
        continue;
      }
      if (!adapter.connection().connected) break;
      try {
        await this.#read(adapter, cursor.chatId, new Date(cursor.lastMessageAt).getTime(), now, result);
        result.read.push(cursor.chatId);
        this.#recovered(adapter, cursor.chatId);
      } catch (err) {
        result.failed.push(cursor.chatId);
        this.#failed(adapter, cursor.chatId, (err as Error).message.slice(0, 200), now, pollMs);
      }
    }
    this.#o.intake.flushAway();
    const taken = Object.entries(result.outcomes).filter(([k]) => k !== "duplicate");
    if (taken.length > 0)
      this.#log(`alert poll: bot messages ${taken.map(([k, n]) => `${n} ${k}`).join(", ")}`);
    return result;
  }

  /** Reads one group from its cursor up to `now`, oldest first, page after page; throws when a read fails. */
  async #read(adapter: ChatAdapter, chatId: string, cursorAt: number, now: Date, result: PollResult) {
    const lookBack = this.#o.lookBackMs?.() ?? BACKFILL_DEFAULTS.lookBackMs;
    const liveSince = now.getTime() - (this.#o.liveWindowMs?.() ?? DEFAULT_LIVE_WINDOW_MS);
    let at = cursorAt;
    let since = Math.max(now.getTime() - lookBack, cursorAt - POLL_OVERLAP_MS);
    for (let page = 0; page < POLL_PAGES_MAX && since <= now.getTime(); page++) {
      const read = await adapter.readHistory(chatId, {
        chatKind: "group",
        since: new Date(since),
        until: now,
        limit: POLL_PAGE,
        order: "oldest",
      });
      const before = at;
      for (const m of read.messages) {
        const sent = new Date(m.sentAt ?? m.receivedAt).getTime();
        if (m.senderKind === "bot") {
          try {
            const outcome = await this.#o.intake.polled(m, Number.isFinite(sent) && sent >= liveSince);
            result.outcomes[outcome] = (result.outcomes[outcome] ?? 0) + 1;
          } catch (err) {
            this.#log(`alert poll: a message in ${chatId} was dropped: ${(err as Error).message}`);
          }
        }
        if (Number.isFinite(sent) && sent > at) {
          advanceAlertPoll(this.#o.db, { chatId, messageId: m.messageId, at: new Date(sent) }, now);
          at = sent;
        }
      }
      // More than a page: the next page starts at the newest read (one that brought nothing new ends it).
      if (!read.more || at === before) break;
      since = at;
    }
  }

  #failed(adapter: ChatAdapter, chatId: string, error: string, now: Date, pollMs: number): void {
    const f = this.#failing.get(chatId) ?? { failures: 0, nextAt: 0, since: now.getTime(), noticed: false };
    f.failures++;
    const wait = Math.min(POLL_BACKOFF_MAX_MS, pollMs * 2 ** f.failures);
    f.nextAt = now.getTime() + wait;
    this.#failing.set(chatId, f);
    this.#log(`alert poll: ${chatId} can't be read (${error}); next try in ${Math.round(wait / 1000)} s`);
    if (f.noticed || now.getTime() - f.since < POLL_NOTICE_AFTER_MS) return;
    f.noticed = true;
    const minutes = Math.round((now.getTime() - f.since) / 60_000);
    void this.#name(adapter, chatId).then((name) =>
      this.#o.notify(
        `Alerts in ${name} haven't been read for ${minutes} min: its history can't be read (${error}). FUSHI keeps trying, every ${Math.round(POLL_BACKOFF_MAX_MS / 60_000)} min at most; what the alert bots post meanwhile is read once it can.`,
      ),
    );
  }

  #recovered(adapter: ChatAdapter, chatId: string): void {
    const f = this.#failing.get(chatId);
    if (!f) return;
    this.#failing.delete(chatId);
    this.#log(`alert poll: ${chatId} read again after ${f.failures} failed reads`);
    if (f.noticed)
      void this.#name(adapter, chatId).then((name) =>
        this.#o.notify(`Alerts in ${name} are read again; what was posted meanwhile was caught up.`),
      );
  }

  /** The group's name for the owner's notice (its ID when the lookup fails). */
  async #name(adapter: ChatAdapter, chatId: string): Promise<string> {
    try {
      const m = await adapter.groupMetadata(chatId, this.#o.acl().owner.tenantId);
      return m.name ? `"${m.name}"` : chatId;
    } catch {
      return chatId;
    }
  }

  #log(message: string): void {
    this.#o.log?.(message);
  }
}
