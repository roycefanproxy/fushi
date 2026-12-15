// The leftover card (safeguards §7 step 4, §8): at fushid's start, the sweep of what the last fushid's
// sessions left can't judge a recorded process group that lost its leader and wasn't seen alive within the
// crash window. Nobody watched it while fushid was down, so it may be a session's command still running (a
// relay that restarts itself) or another program that got the same group number since (perhaps one of the
// owner's own helpers). It is neither ended nor forgotten: fushid (never the model) sends the owner one card
// in the owner's DM listing each such group, its number and its processes' commands (shortened: long
// arguments cut, known secrets and credential-looking values masked):
//
//   Processes a session may have left · Group 41234 · 41240 sleep 600 … · [End 41234] [Leave them]
//
// The buttons carry a `leftovers` card token (owner-only click, single use, bound to the card's message,
// checked against the registry by the intake). Each answer edits the card, with a fresh token for what is
// still open; a group keeps its button's choice for the card's life. Their effects:
//   end_<x>  the group is listed again. If it still has exactly the processes the card showed (by pid and
//            start time), they get SIGTERM (and SIGCONT), then SIGKILL after the grace, audited. If they
//            changed, nothing is ended: the owner gets a line saying so, and the card shows them as they
//            are now. A group with nothing left in it, or now led by a process with its number (another
//            program's group: a pid isn't reused while its group lives), is dropped;
//   leave    nothing is ended; every open group's record is dropped, audited.
// With no answer within 24 hours of the first card that listed a group (`RecordedGroup.asked`, kept on the
// session's row across restarts), its record is dropped, as an approval expires. Nothing is ever killed
// without the click. The card itself lives in this process only: a click on one from before a restart
// edits it as out of date, and the start's sweep sends a new card for what is still recorded.
import { randomBytes } from "node:crypto";
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import type { ApprovalOutcome, CardButton, CardToken, OutboundMessage } from "../adapter/contract.ts";
import type { ChatOut } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import type { AuditLog } from "../audit/index.ts";
import {
  commandLines,
  groupAlive,
  type MemberRow,
  memberTable,
  STRAGGLER_GRACE_MS,
} from "../process/tree.ts";
import type { Db } from "../registry/index.ts";
import { Serial } from "../util/serial.ts";

export const LEFTOVER_AUDIT = "process.leftover";
/** A group's record is dropped this long after the first card that listed it (as an approval expires). */
export const LEFTOVER_TTL_MS = 24 * 60 * 60_000;
/** At most this many groups have an End button at once; the others get theirs as these are answered. */
export const MAX_END_BUTTONS = 8;
/** At most this many of a group's processes are listed on the card. */
const MAX_SHOWN = 5;
/** A shown command's longest word and longest line. */
const WORD_MAX = 40;
const LINE_MAX = 120;
/** `ps` gives start times to the second, and `etime` rounds. */
const START_SLACK_MS = 2_000;
/** A card that couldn't list the processes to show tries again this often. */
const RETRY_MS = 60_000;
/** Re-reads of `ps` when `groupAlive` still sees a group absent from a non-atomic listing. */
const MISSED_GROUP_REREADS = 2;
/** The expiry is checked at least this often (a sleeping Mac delays timers). */
const EXPIRY_CHECK_MS = 60_000;

const TITLE = "Processes a session may have left";

/** One group the start's sweep couldn't judge, as the session manager hands it over. */
export interface LeftoverGroup {
  pgid: number;
  /** The sessions whose records name it. */
  sessionIds: string[];
  /** How the card names where it came from ("your DM", a group thread). */
  place: string;
  /** When it was recorded and last seen alive (ms). */
  at: number;
  seen?: number;
  /** When the owner was first asked about it (ms): its 24 hours count from then. */
  asked: number;
}

/** What the card reads of the process table and how it ends a group; tests pass their own. */
export interface LeftoverProbe {
  members(): MemberRow[] | undefined;
  commands(pids: readonly number[]): Promise<Map<number, { line: string; cut: boolean }> | undefined>;
  signal(pgid: number, sig: NodeJS.Signals): void;
  /** Atomic kernel check (`kill(-pgid, 0)`) used to confirm a group really emptied before marking it gone. */
  groupAlive?(pgid: number): boolean;
}

const PS_PROBE: LeftoverProbe = {
  members: () => memberTable(),
  commands: (pids) => commandLines(pids),
  signal: (pgid, sig) => {
    if (pgid <= 1 || pgid === process.pid) return;
    try {
      process.kill(-pgid, sig);
    } catch {
      // Gone already.
    }
  },
  groupAlive,
};

export interface LeftoverCardsOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  owner: Pick<OwnerDm, "sendCard" | "send">;
  /** Edits the card (fushid's owner notices). */
  out: Pick<ChatOut, "edit">;
  ownerId: () => string;
  /** Whether the chat adapter is connected now: a card waits for it (`connected`). */
  connected: () => boolean;
  /** The group is done with (ended, left, gone, expired): its records go from the sessions' rows. */
  drop: (pgid: number) => void;
  /** Masks known secret values and credential-looking ones (../approvals/redact.ts). */
  redact?: (text: string) => string;
  probe?: LeftoverProbe;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** How long a group gets after SIGTERM before SIGKILL. */
  graceMs?: number;
  newId?: () => string;
  log?: (message: string) => void;
}

/** One process as the card showed it. */
export interface Shown {
  pid: number;
  startMs: number;
  command: string;
}

export type LeftoverOutcome = "ended" | "left" | "gone" | "expired";

/** One group on a card. */
export interface LeftoverEntry extends LeftoverGroup {
  /** Its button's choice is `end_<key>`, for the card's life. */
  key: string;
  /** What the card shows of it, and an End compares against. */
  shown?: Shown[] | undefined;
  outcome?: LeftoverOutcome;
  /** Its line once decided. */
  line?: string;
}

interface Card {
  cardId: string;
  entries: LeftoverEntry[];
  sent?: { chatId: string; messageId: string };
}

export class LeftoverCards {
  readonly #o: LeftoverCardsOptions;
  readonly #probe: LeftoverProbe;
  readonly #now: () => Date;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #cards = new Map<string, Card>();
  readonly #serial = new Serial({ onError: (err) => this.#log((err as Error).message) });
  #timer: unknown;
  #retry: unknown;

  constructor(options: LeftoverCardsOptions) {
    this.#o = options;
    this.#probe = options.probe ?? PS_PROBE;
    this.#now = options.now ?? (() => new Date());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.#clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** The groups the start's sweep couldn't judge: one card for them, sent once the chat is connected. */
  offer(groups: readonly LeftoverGroup[]): Promise<void> {
    if (groups.length === 0) return Promise.resolve();
    const card: Card = {
      cardId: this.#o.newId?.() ?? `leftovers_${randomBytes(8).toString("hex")}`,
      entries: groups.map((g, i) => ({ ...g, sessionIds: [...g.sessionIds], key: keyOf(i) })),
    };
    this.#cards.set(card.cardId, card);
    return this.#serial.run(async () => {
      this.#expire(card);
      await this.#send(card);
    });
  }

  /** The chat adapter (re)connected: a card not sent yet goes now. */
  connected(): Promise<void> {
    return this.#serial.run(async () => {
      for (const card of this.#cards.values()) if (!card.sent) await this.#send(card);
    });
  }

  /** The owner's click on a leftover card (the intake checked the owner and the token). */
  click(i: { cardId: string; choice: string; by: string; chatId: string; messageId: string }): Promise<void> {
    return this.#serial.run(async () => {
      const card = this.#cards.get(i.cardId);
      if (!card) {
        await this.#outOfDate(i);
        return;
      }
      if (!card.sent || open(card).length === 0) return this.#log(`card ${card.cardId}: ${i.choice} ignored`);
      this.#expire(card);
      if (i.choice === "leave") {
        const left = open(card);
        for (const e of left) this.#finish(e, "left", "left alone");
        if (left.length > 0)
          this.#audit("left", { cardId: card.cardId, groups: left.map((e) => e.pgid) }, i.by);
      } else {
        const e = card.entries.find((x) => `end_${x.key}` === i.choice);
        if (e && !e.outcome) await this.#end(card, e, i.by);
        else this.#log(`card ${card.cardId}: ${i.choice} ignored, decided already`);
      }
      await this.#render(card);
    });
  }

  // ---- Answers ----

  async #end(card: Card, e: LeftoverEntry, by: string): Promise<void> {
    const refs = { cardId: card.cardId, pgid: e.pgid, sessionIds: e.sessionIds };
    const list = () => this.#probe.members()?.filter((r) => r.pgid === e.pgid && r.pid !== process.pid);
    let now = list();
    for (
      let i = 0;
      i < MISSED_GROUP_REREADS && now !== undefined && now.length === 0 && this.#probe.groupAlive?.(e.pgid);
      i++
    ) {
      now = list();
    }
    if (!now || (now.length === 0 && this.#probe.groupAlive?.(e.pgid))) {
      this.#audit(
        "refused",
        refs,
        by,
        now ? "group alive but missing from ps" : "the processes couldn't be listed",
      );
      await this.#line(
        `I couldn't list this Mac's processes, so nothing in group ${e.pgid} was ended. Tap End again in a moment.`,
      );
      return;
    }
    if (now.length === 0) {
      this.#finish(e, "gone", "had ended by itself: nothing to end");
      this.#audit("gone", refs, by);
      return;
    }
    // A process with the group's number leads it: the group the card showed emptied, and this is another.
    if (now.some((r) => r.pid === e.pgid)) {
      this.#finish(e, "gone", "its number is now another program's: nothing was ended");
      this.#audit("gone", { ...refs, reused: true }, by);
      return;
    }
    const before = e.shown ?? [];
    if (!sameMembers(before, now)) {
      this.#audit(
        "refused",
        { ...refs, before: before.length, now: now.length },
        by,
        "its processes changed",
      );
      e.shown = await this.#show(now);
      await this.#line(
        `Group ${e.pgid} changed since the card showed it (${count(before.length)} then, ${count(now.length)} now), so nothing was ended. The card now shows what is in it: tap End again if it is still a session's.`,
      );
      return;
    }
    this.#probe.signal(e.pgid, "SIGTERM");
    this.#probe.signal(e.pgid, "SIGCONT");
    await later(this.#o.graceMs ?? STRAGGLER_GRACE_MS);
    this.#probe.signal(e.pgid, "SIGKILL");
    this.#finish(e, "ended", `ended (${count(now.length)})`);
    this.#audit("ended", { ...refs, pids: now.map((r) => r.pid) }, by);
  }

  /** Groups past their 24 hours: dropped. True when any was. */
  #expire(card: Card): boolean {
    const now = this.#now().getTime();
    const due = open(card).filter((e) => now >= e.asked + LEFTOVER_TTL_MS);
    for (const e of due) this.#finish(e, "expired", "no answer in 24 h: left alone");
    if (due.length > 0) this.#audit("expired", { cardId: card.cardId, groups: due.map((e) => e.pgid) });
    return due.length > 0;
  }

  #finish(e: LeftoverEntry, outcome: LeftoverOutcome, line: string): void {
    e.outcome = outcome;
    e.line = line;
    delete e.shown;
    try {
      this.#o.drop(e.pgid);
    } catch (err) {
      this.#log(`group ${e.pgid}: its record wasn't dropped: ${(err as Error).message}`);
    }
  }

  // ---- The card ----

  async #send(card: Card): Promise<void> {
    if (card.sent) return;
    this.#expire(card);
    if (open(card).length === 0) return;
    if (!this.#o.connected()) return this.#log(`card ${card.cardId} waits for the chat`);
    let rows = this.#probe.members();
    if (!rows) {
      this.#log(`card ${card.cardId}: the processes couldn't be listed: again in ${RETRY_MS / 1000} s`);
      this.#retryLater();
      return;
    }
    const membersOf = (list: readonly MemberRow[], pgid: number) =>
      list.filter((r) => r.pgid === pgid && r.pid !== process.pid);
    const byGroup = new Map<number, MemberRow[]>();
    const missed: LeftoverEntry[] = [];
    for (const e of open(card)) {
      const inIt = membersOf(rows, e.pgid);
      if (inIt.length === 0 && this.#probe.groupAlive?.(e.pgid)) {
        missed.push(e);
        continue;
      }
      byGroup.set(e.pgid, inIt);
    }
    for (let i = 0; i < MISSED_GROUP_REREADS && missed.length > 0; i++) {
      rows = this.#probe.members();
      if (!rows) {
        this.#log(`card ${card.cardId}: the processes couldn't be listed: again in ${RETRY_MS / 1000} s`);
        this.#retryLater();
        return;
      }
      for (let j = missed.length - 1; j >= 0; j--) {
        const e = missed[j] as LeftoverEntry;
        const inIt = membersOf(rows, e.pgid);
        if (inIt.length > 0 || !this.#probe.groupAlive?.(e.pgid)) {
          byGroup.set(e.pgid, inIt);
          missed.splice(j, 1);
        }
      }
    }
    if (missed.length > 0) {
      this.#log(
        `card ${card.cardId}: groups ${missed.map((e) => e.pgid).join(", ")} were alive but missing from ps: again in ${RETRY_MS / 1000} s`,
      );
      this.#retryLater();
      return;
    }
    const inGroup = (e: LeftoverEntry) => byGroup.get(e.pgid) ?? [];
    for (const e of open(card)) {
      const inIt = inGroup(e);
      const reused = inIt.some((r) => r.pid === e.pgid);
      if (inIt.length > 0 && !reused) continue;
      this.#finish(e, "gone", reused ? "its number is now another program's" : "had ended by itself");
      this.#audit("gone", { cardId: card.cardId, pgid: e.pgid, sessionIds: e.sessionIds, reused });
    }
    const left = open(card);
    if (left.length === 0) return;
    const shown = await this.#show(left.flatMap(inGroup));
    for (const e of left) {
      const pids = new Set(inGroup(e).map((r) => r.pid));
      e.shown = shown.filter((x) => pids.has(x.pid));
    }
    const last: { token?: CardToken } = {};
    let r: Awaited<ReturnType<OwnerDm["sendCard"]>>;
    try {
      r = await this.#o.owner.sendCard((chatId) => {
        last.token = this.#token(card, chatId);
        return leftoverCard(card.entries, last.token, this.#now().getTime());
      });
    } catch (err) {
      r = { ok: false, reason: (err as Error).message };
    }
    if (!r.ok || !last.token) {
      const why = r.ok ? "no token" : r.reason;
      this.#audit("card_failed", { cardId: card.cardId }, "fushid", why.slice(0, 300));
      this.#log(`card ${card.cardId} not sent: ${why}`);
      return;
    }
    bindCardToken(this.#o.db, last.token, r.sent.messageId);
    card.sent = { chatId: r.sent.chatId, messageId: r.sent.messageId };
    this.#audit("card_sent", {
      cardId: card.cardId,
      messageId: r.sent.messageId,
      groups: left.map((e) => ({ pgid: e.pgid, sessionIds: e.sessionIds, processes: e.shown?.length ?? 0 })),
    });
    this.#arm();
  }

  /** The card as it stands: open groups with their buttons and a fresh token, or its outcome. */
  async #render(card: Card): Promise<void> {
    const sent = card.sent;
    if (!sent) return;
    const done = open(card).length === 0;
    const token = done
      ? issueCardToken(this.#o.db, {
          purpose: "leftovers",
          refId: card.cardId,
          chatId: sent.chatId,
          choices: [],
          ttlMs: 0,
          now: this.#now(),
        })
      : this.#token(card, sent.chatId);
    const message = leftoverCard(card.entries, token, this.#now().getTime());
    try {
      const r = await this.#o.out.edit(
        sent.chatId,
        sent.messageId,
        done ? { ...message, buttons: [], ...resolvedOf(card.entries) } : message,
        { dmWith: this.#o.ownerId() },
      );
      if (!r.ok) return this.#log(`card ${sent.messageId} not edited: ${r.reason}`);
      if (!done) bindCardToken(this.#o.db, token, sent.messageId);
    } catch (err) {
      this.#log(`card ${sent.messageId} not edited: ${(err as Error).message}`);
    }
  }

  /** A token for the open groups' buttons (as many as the card shows) and Leave them, until the last expiry. */
  #token(card: Card, chatId: string): CardToken {
    const left = open(card);
    const until = Math.max(...left.map((e) => e.asked + LEFTOVER_TTL_MS));
    return issueCardToken(this.#o.db, {
      purpose: "leftovers",
      refId: card.cardId,
      chatId,
      choices: [...left.slice(0, MAX_END_BUTTONS).map((e) => `end_${e.key}`), "leave"],
      ttlMs: Math.max(0, until - this.#now().getTime()),
      now: this.#now(),
    });
  }

  /** What the card shows of these processes: their commands, shortened and masked. */
  async #show(rows: readonly MemberRow[]): Promise<Shown[]> {
    let lines: Map<number, { line: string; cut: boolean }> | undefined;
    try {
      lines = await this.#probe.commands(rows.map((r) => r.pid));
    } catch {
      lines = undefined;
    }
    return rows.map((r) => ({
      pid: r.pid,
      startMs: r.startMs,
      command: shortCommand(lines?.get(r.pid), this.#o.redact),
    }));
  }

  /** A click on a card from before a restart: edited as out of date; a newer card has what is left. */
  async #outOfDate(i: { cardId: string; chatId: string; messageId: string; by: string }): Promise<void> {
    this.#audit("stale_click", { cardId: i.cardId, messageId: i.messageId }, i.by);
    const token = issueCardToken(this.#o.db, {
      purpose: "leftovers",
      refId: i.cardId,
      chatId: i.chatId,
      choices: [],
      ttlMs: 0,
      now: this.#now(),
    });
    try {
      await this.#o.out.edit(
        i.chatId,
        i.messageId,
        {
          form: "approval",
          title: TITLE,
          summary: "This card is from before FUSHI restarted.",
          action: "(out of date)",
          reasons: [],
          token,
          buttons: [],
          resolved: "Out of date: nothing was ended. A newer card lists what is still left.",
          outcome: "cancelled",
        },
        { dmWith: this.#o.ownerId() },
      );
    } catch (err) {
      this.#log(`card ${i.messageId} not edited: ${(err as Error).message}`);
    }
  }

  // ---- Timers ----

  /** The expiry check: at the earliest open group's 24 hours, and at least every minute. */
  #arm(): void {
    if (this.#timer !== undefined) this.#clearTimer(this.#timer);
    this.#timer = undefined;
    const due = [...this.#cards.values()].flatMap((c) =>
      c.sent ? open(c).map((e) => e.asked + LEFTOVER_TTL_MS) : [],
    );
    if (due.length === 0) return;
    const ms = Math.max(0, Math.min(EXPIRY_CHECK_MS, Math.min(...due) - this.#now().getTime()));
    this.#timer = this.#setTimer(() => {
      this.#timer = undefined;
      void this.#serial.run(async () => {
        for (const card of this.#cards.values())
          if (card.sent && this.#expire(card)) await this.#render(card);
        this.#arm();
      });
    }, ms);
  }

  #retryLater(): void {
    if (this.#retry !== undefined) return;
    this.#retry = this.#setTimer(() => {
      this.#retry = undefined;
      void this.connected();
    }, RETRY_MS);
  }

  // ---- Plumbing ----

  async #line(text: string): Promise<void> {
    try {
      await this.#o.owner.send({ form: "text", text });
    } catch (err) {
      this.#log(`owner line not sent: ${(err as Error).message}`);
    }
  }

  #audit(decision: string, refs: Record<string, unknown>, actor = "fushid", reason?: string): void {
    this.#o.audit.write({
      actor,
      kind: LEFTOVER_AUDIT,
      decision,
      refs,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  #log(message: string): void {
    this.#o.log?.(`leftover card: ${message}`);
  }
}

const open = (card: Card): LeftoverEntry[] => card.entries.filter((e) => e.outcome === undefined);

/** A group's key: a, b, … z, then aa, ab, … (letters only: a button's choice takes no digits). */
function keyOf(i: number): string {
  let n = i;
  let s = "";
  do {
    s = String.fromCharCode(97 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

/** The grace is real time: what it waits for is processes exiting. */
const later = (ms: number) =>
  new Promise<void>((r) => {
    setTimeout(r, ms).unref?.();
  });

const count = (n: number) => `${n} process${n === 1 ? "" : "es"}`;

/** Whether the processes now are the ones shown: the same pids, each started at the same time. */
export function sameMembers(
  shown: readonly { pid: number; startMs: number }[],
  now: readonly MemberRow[],
): boolean {
  if (shown.length !== now.length) return false;
  return now.every((r) =>
    shown.some((s) => s.pid === r.pid && Math.abs(s.startMs - r.startMs) <= START_SLACK_MS),
  );
}

/**
 * A command as the card shows it: known secrets and credential-looking values masked first, control
 * characters as spaces, each word cut to WORD_MAX and the line to LINE_MAX. A listing cut short loses its
 * last word, which may hold only part of a value the mask would have caught whole.
 */
export function shortCommand(
  read: { line: string; cut: boolean } | undefined,
  redact: (text: string) => string = (t) => t,
): string {
  if (read === undefined) return "(its command couldn't be read)";
  const words = redact(read.line.replace(/[\p{Cc}\p{Cf}]/gu, " "))
    .split(/\s+/)
    .filter((w) => w !== "");
  if (read.cut) words.pop();
  const line = words.map((w) => (w.length > WORD_MAX ? `${w.slice(0, WORD_MAX - 1)}…` : w)).join(" ");
  const shown = read.cut ? `${line} …`.trim() : line;
  if (shown === "") return "(no command line)";
  return shown.length > LINE_MAX ? `${shown.slice(0, LINE_MAX - 1)}…` : shown;
}

/** How long ago, in words. */
function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  if (s < 90 * 60) return `${Math.round(s / 60)} min`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} days`;
}

/** One group's block on the card. */
function groupBlock(e: LeftoverEntry, now: number): string {
  if (e.outcome) return `Group ${e.pgid}: ${e.line ?? e.outcome}`;
  const shown = e.shown ?? [];
  const head = `Group ${e.pgid} · ${count(shown.length)} · last seen alive ${ago(now - (e.seen ?? e.at))} ago · ${e.place}`;
  const lines = shown.slice(0, MAX_SHOWN).map((s) => `  ${s.pid}  ${s.command}`);
  if (shown.length > MAX_SHOWN) lines.push(`  … and ${count(shown.length - MAX_SHOWN)} more`);
  return [head, ...lines].join("\n");
}

/** The leftover card: every group's block, and the open ones' buttons. */
export function leftoverCard(
  all: readonly LeftoverEntry[],
  token: CardToken,
  now: number,
): OutboundMessage & { form: "approval" } {
  const left = all.filter((e) => e.outcome === undefined);
  const n = all.length;
  const buttons: CardButton[] = [
    ...left.slice(0, MAX_END_BUTTONS).map((e) => ({
      label: `End ${e.pgid}`,
      choice: `end_${e.key}`,
      style: "danger" as const,
    })),
    { label: "Leave them", choice: "leave" },
  ];
  const reasons = [
    "End: if the group still has exactly the processes listed (the same pids, started at the same times), they get SIGTERM, then SIGKILL. If anything changed, nothing is ended and the card shows what is there now.",
    "Leave them: nothing is ended, and FUSHI stops tracking these groups. No answer in 24 h does the same.",
    "To look yourself: ps -o pid,lstart,command -g <group>",
  ];
  if (left.length > MAX_END_BUTTONS)
    reasons.push(
      `End buttons for the first ${MAX_END_BUTTONS} groups; the others get theirs as these are answered.`,
    );
  return {
    form: "approval",
    title: TITLE,
    summary:
      n === 1
        ? "A session's command made this process group while FUSHI last ran. FUSHI was down too long to tell whether it is still that command or another program that got the same group number since (perhaps one of yours), so it left it running for you to decide."
        : `Sessions' commands made these ${n} process groups while FUSHI last ran. FUSHI was down too long to tell whether they are still those commands or other programs that got the same group numbers since (perhaps yours), so it left them running for you to decide.`,
    action: all.map((e) => groupBlock(e, now)).join("\n"),
    reasons,
    token,
    buttons,
  };
}

/** A card with nothing open: its line and colour. */
function resolvedOf(entries: readonly LeftoverEntry[]): { resolved: string; outcome: ApprovalOutcome } {
  const by = (o: LeftoverOutcome) => entries.filter((e) => e.outcome === o).length;
  const parts = [
    by("ended") > 0 ? `ended ${by("ended")}` : "",
    by("left") > 0 ? `left ${by("left")} alone` : "",
    by("gone") > 0 ? `${by("gone")} gone` : "",
    by("expired") > 0 ? `${by("expired")} unanswered in 24 h, left alone` : "",
  ].filter((p) => p !== "");
  const text = parts.join(" · ");
  const outcome: ApprovalOutcome =
    by("ended") > 0
      ? "approved"
      : by("left") > 0
        ? "denied"
        : by("expired") === entries.length
          ? "expired"
          : "cancelled";
  return { resolved: `Done: ${text}.`, outcome };
}
