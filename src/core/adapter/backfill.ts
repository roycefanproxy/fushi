// The history read at start and after each reconnect (T5; design §15 "Restart behaviour"). A platform may not
// reliably redeliver what was sent while nobody was connected (some events come back as live ones seconds
// after the connection is back), so whenever the adapter connects, fushid reads each served chat's history
// (the allowlisted groups, plus the owner's DM once a cursor names it) from the last message it handled
// there, capped by the look-back and a per-chat maximum, up to the moment it connected; later messages
// arrive live. Each message goes through the intake's dedup (by message ID) and ACL decision.
//
// Each missed message is judged by its own age (owner decision, 2026-11-13), at start and after every
// reconnect alike, whatever the outage's length: one sent within the live window (persona
// `routing.chatWindowMinutes`, 30 min) before the connection came back is handled live, through the
// intake exactly like a live one (commands, the router, answers), oldest first per chat; live messages
// arriving meanwhile wait until the read is through, so a chat's messages reach the router in the order
// they were sent. An older one waits in the inbound queue as `arrived_while_down`, never answered on its
// own: the arrived-while-away list, alerts first. While FUSHI runs the list opens at once; with the kill
// switch on it opens at the owner's start. A live message redelivered from before the start or from
// during a drop is judged the same way by the intake (dedup by message ID keeps one row whichever arrives
// first); old ones queued while the read runs join its summary. The owner gets a DM saying how many wait
// in which chats, then the numbered list (the owner commands, src/core/commands, T18).
//
// A chat whose read fails has a gap (owner decision, 2026-12-01): the window that read covered, from the
// chat's cursor then. Every later read of the chat starts no later than the gap, so a cursor a live message
// moved meanwhile can't skip it, and the gap's chats are read again on their own 5 s, 15 s, 1 min and
// 3 min after a failure, then every 5 min, and at every reconnect; a read that succeeds hands what it finds
// on as above and closes the gap. Most failures are a read caught by sleep or by a network still coming
// back after a wake, and the next try finds nothing missed, so the owner hears of a gap only once its
// reads have kept failing for 4 min of retry waits the machine spent awake (a timer that fires late slept
// through its wait), never for a gap within 30 s of the chat's last good read, and at most once per gap.
// The line says the network or a VPN may be down when the platform's endpoint doesn't answer then, and a
// gap told is followed by a "caught up" line once it's read. Gaps are kept in the audit log (`history.gap`
// rows: open, told, closed), so a restart reads them and tells nothing twice.
import type { AuditLog } from "../audit/index.ts";
import type { Acl } from "../config/schema.ts";
import { type ChatCursor, type Db, isStopped, listChatCursors, openArrivedList } from "../registry/index.ts";
import { Serial } from "../util/serial.ts";
import type { BackfillOutcome, LateArrival } from "./arrivals.ts";
import type { ChatAdapter, ChatKind, MessageEvent } from "./contract.ts";

export interface BackfillConfig {
  /** How far back the read goes at most, whatever the cursor says. */
  lookBackMs: number;
  /** The newest this many messages per chat; older ones in the window are not read. */
  maxPerChat: number;
}

/**
 * A read from a chat's cursor starts this much before it: a message sent in the cursor's last moments but
 * recorded after it isn't missed now that history reads are exact to the millisecond (the intake dedups
 * the ones already taken).
 */
export const BACKFILL_OVERLAP_MS = 1_000;

export const BACKFILL_DEFAULTS: BackfillConfig = { lookBackMs: 24 * 60 * 60 * 1000, maxPerChat: 200 };

export interface AwayChatSummary {
  chatId: string;
  /** Messages the read returned. */
  read: number;
  /** Handled live: younger than the live window, routed (or run as a command) like a live message. */
  live: number;
  /** Queued for the owner (allowed by the ACL and not handled before). */
  queued: number;
  /** Of those, from alert sources. */
  alerts: number;
  /** More were sent in the window than the per-chat maximum; the oldest were not read. */
  more: boolean;
  /** The read failed; nothing of this chat was queued. Never holds a secret value. */
  error?: string;
  /** Where the read began (ISO 8601); absent for a chat only late redeliveries name. */
  since?: string;
}

/** What the owner's DM summary says, chats with alerts first. */
export interface AwaySummary {
  /** The read covered messages sent up to this time (ISO 8601); later ones arrived live. */
  until: string;
  queued: number;
  alerts: number;
  /** Handled live (younger than the live window). */
  live: number;
  chats: AwayChatSummary[];
  /** The kill switch is on: the list opens when the owner starts FUSHI. */
  stopped: boolean;
  /** The arrived-while-away list was opened (numbered) now. */
  listOpened: boolean;
}

export interface BackfillOptions {
  db: Db;
  acl: () => Acl;
  adapter: ChatAdapter;
  /** The intake's `backfilled`: dedup, the audited ACL decision, the cursor and the queue. */
  intake: {
    backfilled(event: MessageEvent): Promise<BackfillOutcome>;
    /** The live path for a missed message younger than the live window (dedup, ACL, commands, the router). */
    caughtUp?(event: MessageEvent): Promise<string>;
    /** Live messages sent before the start, queued while the read ran: counted in the summary. */
    takeLate?(): LateArrival[];
    /** The read is over: later redeliveries open the list and notify on their own. */
    historyReadDone?(): void;
  };
  config: BackfillConfig;
  /** The end of the window: when the adapter connected. */
  until: Date;
  /** The cursors as they were before any live message moved them; read now if absent. */
  cursors?: readonly ChatCursor[];
  /** Only these served chats (a retry of reads that failed); every served chat when absent. */
  only?: ReadonlySet<string>;
  /**
   * A chat's read starts no later than this: an open gap's start (a read of it failed), which a cursor
   * moved since by a live message would otherwise skip. Still floored by the look-back.
   */
  from?: ReadonlyMap<string, Date>;
  /**
   * A message sent at or after this is handled live (`intake.caughtUp`); an older one (or one without a
   * send time) is queued. Unset: everything read is queued.
   */
  liveSince?: Date;
  audit?: AuditLog;
  now?: () => Date;
  log?: (message: string) => void;
}

/** The served chats a read covers, each with where its read starts. */
function servedChats(acl: Acl, cursors: Map<string, ChatCursor>): Array<{ chatId: string; kind: ChatKind }> {
  // A post_only group is never read back: only the owner's live stop and @mentions are heard there.
  const chats: Array<{ chatId: string; kind: ChatKind }> = acl.chats
    .filter((c) => c.mode !== "post_only")
    .map((c) => ({ chatId: c.id, kind: "group" }));
  // The owner's DM, once recorded: by fushid's first send to the owner by ID, or the owner's first message.
  for (const c of cursors.values()) {
    if (c.chatKind === "dm" && !chats.some((x) => x.chatId === c.chatId))
      chats.push({ chatId: c.chatId, kind: "dm" });
  }
  return chats;
}

/**
 * Reads each served chat's messages since its cursor (floored by the look-back) up to `until`, oldest
 * first, and hands each to `take`, one at a time; counts per chat.
 */
async function readMissed(
  o: Pick<BackfillOptions, "acl" | "adapter" | "config" | "log" | "only" | "from"> & {
    until: Date;
    cursors: readonly ChatCursor[];
  },
  take: (m: MessageEvent, r: AwayChatSummary) => Promise<void>,
): Promise<AwayChatSummary[]> {
  const cursors = new Map(o.cursors.map((c) => [c.chatId, c]));
  const floor = o.until.getTime() - o.config.lookBackMs;
  const results: AwayChatSummary[] = [];
  for (const chat of servedChats(o.acl(), cursors)) {
    if (o.only && !o.only.has(chat.chatId)) continue;
    const cursor = cursors.get(chat.chatId);
    const fromCursor = cursor ? new Date(cursor.lastMessageAt).getTime() - BACKFILL_OVERLAP_MS : floor;
    const gap = o.from?.get(chat.chatId)?.getTime();
    const since = new Date(Math.max(floor, gap === undefined ? fromCursor : Math.min(fromCursor, gap)));
    const r: AwayChatSummary = {
      chatId: chat.chatId,
      read: 0,
      live: 0,
      queued: 0,
      alerts: 0,
      more: false,
      since: since.toISOString(),
    };
    results.push(r);
    if (since.getTime() > o.until.getTime()) continue;
    let read: Awaited<ReturnType<ChatAdapter["readHistory"]>>;
    try {
      read = await o.adapter.readHistory(chat.chatId, {
        chatKind: chat.kind,
        since,
        until: o.until,
        limit: o.config.maxPerChat,
      });
    } catch (err) {
      r.error = (err as Error).message.slice(0, 200);
      o.log?.(`history read of ${chat.chatId} failed: ${r.error}`);
      continue;
    }
    r.read = read.messages.length;
    r.more = read.more;
    for (const m of read.messages.slice(-o.config.maxPerChat)) {
      try {
        await take(m, r);
      } catch (err) {
        o.log?.(`history read: a message in ${chat.chatId} was dropped: ${(err as Error).message}`);
      }
    }
  }
  return results;
}

/** Reads every served chat's missed messages into the arrived-while-away list; undefined without the capability. */
export async function backfill(o: BackfillOptions): Promise<AwaySummary | undefined> {
  const now = o.now ?? (() => new Date());
  if (!o.adapter.capabilities.historyRead) {
    o.log?.(`history read: the ${o.adapter.name} adapter can't read history; missed messages are lost`);
    return undefined;
  }
  const liveSince = o.liveSince?.getTime();
  const caughtUp = o.intake.caughtUp?.bind(o.intake);
  const results = await readMissed({ ...o, cursors: o.cursors ?? listChatCursors(o.db) }, async (m, r) => {
    const sent = m.sentAt === undefined ? Number.NaN : new Date(m.sentAt).getTime();
    if (caughtUp && liveSince !== undefined && Number.isFinite(sent) && sent >= liveSince) {
      // Young enough to answer: as if it had just arrived (duplicates and drops aren't counted).
      const outcome = await caughtUp(m);
      if (outcome === "routed" || outcome === "command") r.live++;
      return;
    }
    const outcome = await o.intake.backfilled(m);
    if (outcome === "queued" || outcome === "alert") r.queued++;
    if (outcome === "alert") r.alerts++;
  });
  for (const m of o.intake.takeLate?.() ?? []) {
    let r = results.find((c) => c.chatId === m.chatId);
    if (!r) {
      r = { chatId: m.chatId, read: 0, live: 0, queued: 0, alerts: 0, more: false };
      results.push(r);
    }
    r.queued++;
    if (m.alert) r.alerts++;
  }
  const stopped = isStopped(o.db);
  const queued = results.reduce((n, c) => n + c.queued, 0);
  const alerts = results.reduce((n, c) => n + c.alerts, 0);
  const live = results.reduce((n, c) => n + c.live, 0);
  const at = now();
  // While stopped the list opens at the owner's start (the kill switch's start numbers it).
  if (!stopped) openArrivedList(o.db, at);
  const listOpened = !stopped && queued > 0;
  const summary: AwaySummary = {
    until: o.until.toISOString(),
    queued,
    alerts,
    live,
    chats: alertsFirst(results),
    stopped,
    listOpened,
  };
  o.audit?.write({
    actor: "fushid",
    kind: "inbound.backfill",
    decision: queued > 0 ? "queued" : live > 0 ? "handled" : "none",
    refs: {
      until: summary.until,
      ...(o.liveSince === undefined ? {} : { liveSince: o.liveSince.toISOString() }),
      queued,
      alerts,
      live,
      stopped,
      chats: summary.chats.map((c) => ({
        chatId: c.chatId,
        read: c.read,
        live: c.live,
        queued: c.queued,
        alerts: c.alerts,
        more: c.more,
        ...(c.since === undefined ? {} : { since: c.since }),
        ...(c.error === undefined ? {} : { error: c.error }),
      })),
    },
    at,
  });
  return summary;
}

/** Chats with alerts first (most first), then the rest in the order they were read. */
function alertsFirst(chats: AwayChatSummary[]): AwayChatSummary[] {
  return chats
    .map((c, i) => ({ c, i }))
    .sort((a, b) => Number(b.c.alerts > 0) - Number(a.c.alerts > 0) || b.c.alerts - a.c.alerts || a.i - b.i)
    .map(({ c }) => c);
}

/** One log line for the summary, counts only (no text, no names). */
export function awayLine(s: AwaySummary): string {
  const per = s.chats
    .filter((c) => c.queued > 0 || c.error !== undefined)
    .map(
      (c) =>
        `${c.chatId}: ${c.error === undefined ? c.queued : "read failed"}${c.alerts > 0 ? ` (${c.alerts} alerts)` : ""}${c.more ? ", more not read" : ""}`,
    );
  return `${s.queued} messages arrived while away (${s.alerts} alerts${s.stopped ? ", listed at start" : ""})${per.length > 0 ? `: ${per.join("; ")}` : ""}`;
}

export interface StartBackfillOptions
  extends Omit<BackfillOptions, "adapter" | "until" | "cursors" | "intake" | "liveSince" | "only" | "from"> {
  adapter: () => ChatAdapter | undefined;
  intake: BackfillOptions["intake"] & {
    caughtUp(event: MessageEvent): Promise<string>;
    /** A read after a drop starts: old redeliveries go to its summary until `historyReadDone`. */
    historyReadStarted?(): void;
    /** A drop, `from` to `to`: a live message sent in it is judged by its age, like one sent before the start. */
    awayWindow?(from: Date, to: Date): void;
    /** Live messages wait (in arrival order) until `release`: the read's live part runs first. */
    hold?(): void;
    release?(): void;
  };
  /**
   * The live window: a missed message younger than this when the adapter connected is handled live; an
   * older one goes to the away list. Read at each connection (persona `routing.chatWindowMinutes`).
   */
  liveWindowMs?: () => number;
  /** The owner's DM notice, called when something was queued. */
  notify: (summary: AwaySummary) => void;
  /** The owner's lines about chats whose reads keep failing. Absent: the gaps are retried, nothing is told. */
  gapNotices?: GapNotices;
  /** After the read (e.g. a `daemon.status` update for the new counts). */
  after?: () => void;
  /** The retries' timers (tests); by default `setTimeout`, unref'd. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/** The owner's lines about gaps: chats whose catch-up reads failed. */
export interface GapNotices {
  /**
   * These chats' reads have kept failing (`GAP_TELL_AFTER_MS`); `unreachable`: the platform's endpoint
   * didn't answer just before. Resolves to whether the line reached the owner: one that didn't is tried
   * again after the next failed read.
   */
  unread(n: { chatIds: string[]; unreachable: boolean }): Promise<boolean>;
  /** The owner was told of these chats, and they were read at last: `read` missed messages were found. */
  caughtUp(n: { chatIds: string[]; read: number }): void;
}

/** The live window by default: the chat window, 30 minutes. */
export const DEFAULT_LIVE_WINDOW_MS = 30 * 60_000;

/** A gap's chats are read again this long after each failure in turn; the last wait repeats. */
export const GAP_RETRY_MS: readonly number[] = [5_000, 15_000, 60_000, 180_000, 300_000];
/** The owner hears of a gap once its reads have kept failing through this much retry wait spent awake. */
export const GAP_TELL_AFTER_MS = 240_000;
/** A retry that fires this much later than due slept through its wait (the machine slept): it doesn't count. */
export const GAP_SLEPT_MS = 20_000;
/**
 * A gap ending within this of the chat's last good read in this process is never told, only retried: the
 * connection was up at that read, so no more than this much of the chat's messages (a sleep included) can
 * be missing, and a platform tends to redeliver those live after a short drop.
 */
export const GAP_SHORT_MS = 30_000;
/** The audit rows that keep the gaps across restarts: `open`, `told`, `closed`. */
export const HISTORY_GAP_KIND = "history.gap";

/** A chat whose last read failed. */
interface Gap {
  chatId: string;
  /** Where the read that opened it began: the chat's cursor then, less the overlap, floored by the look-back. */
  since: Date;
  /** The end of the latest read of it that failed. */
  until: Date;
  /** Failed reads of it in this process, for the log. */
  failures: number;
  /** Retry waits spent awake since it opened (`GAP_TELL_AFTER_MS`). */
  awakeMs: number;
  /** The owner was told: at most once per gap. */
  told: boolean;
}

/** The gaps still open as the audit log's `history.gap` rows leave them (each chat's latest row counts). */
export function openHistoryGaps(db: Db): Array<{ chatId: string; since: Date; told: boolean }> {
  const open = new Map<string, { chatId: string; since: Date; told: boolean }>();
  const rows = db
    .prepare("SELECT decision, refs FROM audit WHERE kind = ? ORDER BY audit_id")
    .all(HISTORY_GAP_KIND) as Array<{ decision: string; refs: string }>;
  for (const r of rows) {
    const refs = JSON.parse(r.refs) as { chatId?: unknown; since?: unknown };
    if (typeof refs.chatId !== "string") continue;
    const chatId = refs.chatId;
    if (r.decision === "open") {
      const since = typeof refs.since === "string" ? new Date(refs.since) : undefined;
      if (since && Number.isFinite(since.getTime())) open.set(chatId, { chatId, since, told: false });
    } else if (r.decision === "told") {
      const g = open.get(chatId);
      if (g) g.told = true;
    } else if (r.decision === "closed") open.delete(chatId);
  }
  return [...open.values()];
}

export interface BackfillTrigger {
  /** The adapter connected: the start read the first time, a read of what the drop missed after each drop. */
  connected(): void;
  /** The adapter's connection dropped (the first report of a drop counts). */
  disconnected(): void;
  /** The start read is over. */
  done: Promise<void>;
  /** Every read started so far is over, and the owner's line about unread chats sent (tests). */
  idle(): Promise<void>;
  /** A read is running or waiting to run (the alert poll waits: the read covers the same history). */
  reading(): boolean;
  /** Chats whose last read failed, with whether the owner was told (tests, the log). */
  gaps(): Array<{ chatId: string; told: boolean }>;
}

/** A drop's length for the log: seconds under two minutes, minutes after. */
function dropLength(ms: number): string {
  return ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
}

/**
 * The trigger for the adapter's connections in this process. The first connection reads what arrived
 * while fushid was down; each later one, after a drop, reads what the drop missed. Either way each message
 * is judged by its age (`liveWindowMs`): handled live when younger, the away list when older. The cursors
 * and the time are snapshotted at once (before any live message moves a cursor); live messages wait while
 * a read runs; reads run in the background, one after another. A chat whose read fails is read again on
 * the retry steps and at each connection until a read succeeds (see the header for when the owner hears).
 */
export function startBackfill(o: StartBackfillOptions): BackfillTrigger {
  const now = o.now ?? (() => new Date());
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const liveWindow = () => o.liveWindowMs?.() ?? DEFAULT_LIVE_WINDOW_MS;
  let resolve: () => void = () => {};
  const done = new Promise<void>((r) => {
    resolve = r;
  });
  let started = false;
  let droppedAt: Date | undefined;
  const serial = new Serial({ onError: (err) => o.log?.(`history read failed: ${(err as Error).message}`) });
  let reads = 0;
  const gaps = new Map<string, Gap>();
  for (const g of openHistoryGaps(o.db))
    gaps.set(g.chatId, { ...g, until: g.since, failures: 0, awakeMs: 0 });
  /** Per chat, the end of its last read that succeeded in this process. */
  const goodUntil = new Map<string, number>();
  /** The armed retry (its generation: a cancelled one that fires anyway does nothing) and the step after it. */
  let retry: { timer: unknown; gen: number } | undefined;
  let generation = 0;
  let step = 0;
  /** The latest unread notice's send (tests wait for it). */
  let notice: Promise<void> = Promise.resolve();

  const run = (fn: () => Promise<void>) => {
    void serial.run(fn);
  };
  const record = (decision: "open" | "told" | "closed", g: Gap, reason?: string) =>
    o.audit?.write({
      actor: "fushid",
      kind: HISTORY_GAP_KIND,
      decision,
      ...(reason === undefined ? {} : { reason }),
      refs: { chatId: g.chatId, since: g.since.toISOString() },
    });
  const reported = (summary: AwaySummary | undefined) => {
    if (summary && summary.queued > 0) o.notify(summary);
    o.after?.();
  };

  /** Opens, extends and closes gaps from a read's results; returns the chats whose told gap it closed. */
  const settle = (s: AwaySummary, until: Date, scope: ReadonlySet<string> | undefined): AwayChatSummary[] => {
    const caught: AwayChatSummary[] = [];
    const read = new Set<string>();
    for (const c of s.chats) {
      if (c.since === undefined) continue; // named only by late redeliveries: not read
      read.add(c.chatId);
      const g = gaps.get(c.chatId);
      if (c.error === undefined) {
        goodUntil.set(c.chatId, until.getTime());
        if (!g) continue;
        gaps.delete(c.chatId);
        record("closed", g);
        o.log?.(`history read of ${c.chatId} caught up${g.told ? " (the owner was told)" : ""}`);
        if (g.told) caught.push(c);
        continue;
      }
      if (g) {
        g.failures++;
        if (until.getTime() > g.until.getTime()) g.until = until;
        continue;
      }
      const opened: Gap = {
        chatId: c.chatId,
        since: new Date(c.since),
        until,
        failures: 1,
        awakeMs: 0,
        told: false,
      };
      gaps.set(c.chatId, opened);
      record("open", opened, c.error);
    }
    // A gap of a chat the read covered but no longer serves (the ACL changed): nothing is left to read.
    for (const g of [...gaps.values()]) {
      if (read.has(g.chatId) || (scope !== undefined && !scope.has(g.chatId))) continue;
      gaps.delete(g.chatId);
      record("closed", g, "no longer served");
    }
    return caught;
  };

  /** A gap within `GAP_SHORT_MS` of the chat's last good read here: never told. */
  const short = (g: Gap) => {
    const good = goodUntil.get(g.chatId);
    return good !== undefined && g.until.getTime() - Math.max(good, g.since.getTime()) <= GAP_SHORT_MS;
  };

  /**
   * Tells the owner of the gaps whose reads have kept failing long enough, once each. The line is queued
   * here, so a "caught up" line for the same gap can only follow it, but its send isn't waited for: the
   * reads never wait on the owner's DM. A send that fails leaves the gap untold, for the next failed read.
   */
  const tellDue = async (adapter: ChatAdapter) => {
    const notices = o.gapNotices;
    if (!notices) return;
    const due = [...gaps.values()].filter((g) => !g.told && g.awakeMs >= GAP_TELL_AFTER_MS && !short(g));
    if (due.length === 0) return;
    let unreachable = false;
    try {
      unreachable = (await adapter.reachable?.()) === false;
    } catch {}
    for (const g of due) g.told = true;
    const sent = notices.unread({ chatIds: due.map((g) => g.chatId), unreachable }).catch((err: unknown) => {
      o.log?.(`history: the unread notice failed: ${(err as Error).message}`);
      return false;
    });
    notice = sent.then((ok) => {
      for (const g of due) {
        if (gaps.get(g.chatId) !== g) continue; // read meanwhile: closed, its caught-up line queued after
        if (ok) record("told", g);
        else g.told = false;
      }
      if (!ok)
        o.log?.(
          "history: the owner wasn't told of the unread chats; trying again after the next failed read",
        );
    });
  };

  const cancelRetry = () => {
    if (retry) clearTimer(retry.timer);
    retry = undefined;
    generation++;
  };

  /** Arms the gaps' next retry: the first step after a connection's read, else the step after the last. */
  const schedule = (fresh: boolean) => {
    cancelRetry();
    if (gaps.size === 0) {
      step = 0;
      return;
    }
    if (fresh) step = 0;
    const delay = GAP_RETRY_MS[Math.min(step, GAP_RETRY_MS.length - 1)] ?? 300_000;
    step++;
    const waiting = [...gaps.values()];
    const dueAt = now().getTime() + delay;
    const gen = generation;
    o.log?.(
      `history: ${waiting.length === 1 ? "1 chat" : `${waiting.length} chats`} unread; reading again in ${dropLength(delay)}`,
    );
    retry = {
      gen,
      timer: setTimer(() => {
        if (retry?.gen !== gen) return;
        retry = undefined;
        // On time: the machine was awake through the wait, which counts toward telling the owner.
        if (now().getTime() - dueAt <= GAP_SLEPT_MS)
          for (const g of waiting) if (gaps.get(g.chatId) === g) g.awakeMs += delay;
        const adapter = o.adapter();
        if (adapter && gaps.size > 0) readGaps(adapter, false);
      }, delay),
    };
  };

  /** One read, then its bookkeeping: the gaps, the caught-up line, the away list's notice. */
  const readOnce = async (
    adapter: ChatAdapter,
    w: { until: Date; cursors: readonly ChatCursor[]; liveSince: Date },
    scope?: ReadonlySet<string>,
  ) => {
    const from = new Map([...gaps.values()].map((g) => [g.chatId, g.since]));
    const s = await backfill({
      ...o,
      adapter,
      until: w.until,
      cursors: w.cursors,
      liveSince: w.liveSince,
      from,
      ...(scope ? { only: scope } : {}),
    });
    if (s && (s.live > 0 || s.queued > 0))
      o.log?.(`missed messages: ${s.live} handled live, ${s.queued} to the away list`);
    if (s) {
      const caught = settle(s, w.until, scope);
      if (caught.length > 0)
        o.gapNotices?.caughtUp({
          chatIds: caught.map((c) => c.chatId),
          read: caught.reduce((n, c) => n + c.live + c.queued, 0),
        });
    }
    reported(s);
  };

  /** After a read, outside the hold: the owner's notice when one is due, then the next retry. */
  const afterRead = async (adapter: ChatAdapter, fresh: boolean) => {
    await tellDue(adapter);
    schedule(fresh);
  };

  /** Every served chat, at a connection: live messages wait while it runs. */
  const readAll = (adapter: ChatAdapter, until: Date, cursors: readonly ChatCursor[], last: () => void) => {
    const liveSince = new Date(until.getTime() - liveWindow());
    o.intake.hold?.();
    reads++;
    cancelRetry();
    run(async () => {
      try {
        await readOnce(adapter, { until, cursors, liveSince });
      } catch (err) {
        o.log?.(`history read failed: ${(err as Error).message}`);
      } finally {
        reads--;
        o.intake.release?.();
        o.intake.historyReadDone?.();
        last();
      }
      await afterRead(adapter, true);
    });
  };

  /**
   * The open gaps' chats again, up to the latest failed read's end (`until`: later), outside any hold: live
   * messages have flowed since. A message is judged by its age now.
   */
  const readGaps = (adapter: ChatAdapter, fresh: boolean, until?: Date) => {
    reads++;
    cancelRetry();
    run(async () => {
      try {
        if (gaps.size === 0) return;
        const end = until ?? new Date(Math.max(...[...gaps.values()].map((g) => g.until.getTime())));
        await readOnce(
          adapter,
          { until: end, cursors: listChatCursors(o.db), liveSince: new Date(now().getTime() - liveWindow()) },
          new Set(gaps.keys()),
        );
      } catch (err) {
        o.log?.(`history read failed: ${(err as Error).message}`);
      } finally {
        reads--;
      }
      await afterRead(adapter, fresh);
    });
  };

  return {
    done,
    idle: () => serial.idle().then(() => notice),
    reading: () => reads > 0,
    gaps: () => [...gaps.values()].map((g) => ({ chatId: g.chatId, told: g.told })),
    disconnected() {
      if (started && droppedAt === undefined) droppedAt = now();
    },
    connected() {
      const adapter = o.adapter();
      if (!adapter) return;
      const until = now();
      const cursors = listChatCursors(o.db);
      if (!started) {
        started = true;
        droppedAt = undefined;
        readAll(adapter, until, cursors, resolve);
        return;
      }
      const from = droppedAt;
      droppedAt = undefined;
      if (from === undefined) {
        // Nothing was missed on this connection, but the chats whose reads failed are tried again now.
        if (gaps.size > 0) readGaps(adapter, true, until);
        return;
      }
      const windowMin = Math.round(liveWindow() / 60_000);
      o.log?.(
        `reconnected after ${dropLength(until.getTime() - from.getTime())}: missed messages under ${windowMin} min old are handled live, older ones go to the away list`,
      );
      o.intake.awayWindow?.(from, until);
      o.intake.historyReadStarted?.();
      readAll(adapter, until, cursors, () => {});
    },
  };
}
