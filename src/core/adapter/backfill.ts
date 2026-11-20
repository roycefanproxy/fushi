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
import type { AuditLog } from "../audit/index.ts";
import type { Acl } from "../config/schema.ts";
import { type ChatCursor, type Db, isStopped, listChatCursors, openArrivedList } from "../registry/index.ts";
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
  o: Pick<BackfillOptions, "acl" | "adapter" | "config" | "log"> & {
    until: Date;
    cursors: readonly ChatCursor[];
  },
  take: (m: MessageEvent, r: AwayChatSummary) => Promise<void>,
): Promise<AwayChatSummary[]> {
  const cursors = new Map(o.cursors.map((c) => [c.chatId, c]));
  const floor = o.until.getTime() - o.config.lookBackMs;
  const results: AwayChatSummary[] = [];
  for (const chat of servedChats(o.acl(), cursors)) {
    const cursor = cursors.get(chat.chatId);
    const since = new Date(
      Math.max(floor, cursor ? new Date(cursor.lastMessageAt).getTime() - BACKFILL_OVERLAP_MS : floor),
    );
    const r: AwayChatSummary = { chatId: chat.chatId, read: 0, live: 0, queued: 0, alerts: 0, more: false };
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
  extends Omit<BackfillOptions, "adapter" | "until" | "cursors" | "intake" | "liveSince"> {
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
  /** The owner's DM notice, called when something was queued or a chat couldn't be read. */
  notify: (summary: AwaySummary) => void;
  /** After the read (e.g. a `daemon.status` update for the new counts). */
  after?: () => void;
}

/** The live window by default: the chat window, 30 minutes. */
export const DEFAULT_LIVE_WINDOW_MS = 30 * 60_000;

export interface BackfillTrigger {
  /** The adapter connected: the start read the first time, a read of what the drop missed after each drop. */
  connected(): void;
  /** The adapter's connection dropped (the first report of a drop counts). */
  disconnected(): void;
  /** The start read is over. */
  done: Promise<void>;
  /** Every read started so far is over (tests). */
  idle(): Promise<void>;
  /** A read is running or waiting to run (the alert poll waits: the read covers the same history). */
  reading(): boolean;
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
 * a read runs; reads run in the background, one after another.
 */
export function startBackfill(o: StartBackfillOptions): BackfillTrigger {
  const now = o.now ?? (() => new Date());
  let resolve: () => void = () => {};
  const done = new Promise<void>((r) => {
    resolve = r;
  });
  let started = false;
  let droppedAt: Date | undefined;
  let chain: Promise<void> = Promise.resolve();
  let reads = 0;
  const run = (fn: () => Promise<void>) => {
    chain = chain
      .then(fn, fn)
      .catch((err: unknown) => o.log?.(`history read failed: ${(err as Error).message}`));
  };
  const reported = (summary: AwaySummary | undefined) => {
    if (summary && (summary.queued > 0 || summary.chats.some((c) => c.error !== undefined)))
      o.notify(summary);
    o.after?.();
  };
  const read = (adapter: ChatAdapter, until: Date, cursors: readonly ChatCursor[], last: () => void) => {
    const liveSince = new Date(until.getTime() - (o.liveWindowMs?.() ?? DEFAULT_LIVE_WINDOW_MS));
    o.intake.hold?.();
    reads++;
    run(() =>
      backfill({ ...o, adapter, until, cursors, liveSince })
        .then((s) => {
          if (s && (s.live > 0 || s.queued > 0))
            o.log?.(`missed messages: ${s.live} handled live, ${s.queued} to the away list`);
          reported(s);
        })
        .finally(() => {
          reads--;
          o.intake.release?.();
          o.intake.historyReadDone?.();
          last();
        }),
    );
  };
  return {
    done,
    idle: () => chain,
    reading: () => reads > 0,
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
        read(adapter, until, cursors, resolve);
        return;
      }
      const from = droppedAt;
      droppedAt = undefined;
      if (from === undefined) return;
      const windowMin = Math.round((o.liveWindowMs?.() ?? DEFAULT_LIVE_WINDOW_MS) / 60_000);
      o.log?.(
        `reconnected after ${dropLength(until.getTime() - from.getTime())}: missed messages under ${windowMin} min old are handled live, older ones go to the away list`,
      );
      o.intake.awayWindow?.(from, until);
      o.intake.historyReadStarted?.();
      read(adapter, until, cursors, () => {});
    },
  };
}
