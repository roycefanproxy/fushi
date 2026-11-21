// T19's weekly report (docs/m0/walkthroughs/metrics.md §1b, §1c): the one-time offer card for the report
// job (the owner taps Create; nothing runs before), the job's built-in run (last week's numbers as one
// `details` message, then the time-saved question), the owner's taps on both cards, `/fushi stats [last]`
// and the console's `stats.report`.
import { randomBytes } from "node:crypto";
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import type { CardButton, OutboundMessage } from "../adapter/contract.ts";
import type { ChatOut } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import type { AuditLog } from "../audit/index.ts";
import type { Acl } from "../config/schema.ts";
import {
  type Db,
  decideMetricsCard,
  getMetricsCard,
  insertMetricsCard,
  type MetricsCard,
  offerCard,
  type SavedAnswer,
  savedCard,
  setMetricsCardMessage,
} from "../registry/index.ts";
import { describeSchedule } from "../scheduler/cron.ts";
import { reportLines, reportMessage, SAVED_LABEL, windowLabel } from "./report.ts";
import { type ChatKind, type UsageReport, usageReport, weekBefore, weekStart } from "./stats.ts";

/** The report job: Mondays 09:00 in this machine's time zone. */
export const REPORT_SCHEDULE = "0 9 * * 1";
export const REPORT_LABEL = "Weekly usage report";
export const REPORT_TASK = "Built in: last week's usage numbers (T19), computed by fushid; no model.";
const OFFER_CHOICES = ["create", "not_now"] as const;
const SAVED_CHOICES = ["none", "under_half_hour", "one_to_two_hours", "over_two_hours"] as const;
/** The time-saved question stays open this long (until the next report). */
const SAVED_TTL_MS = 7 * 24 * 3600_000;
const OFFER_TTL_MS = 30 * 24 * 3600_000;

export interface UsageReportsOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  acl: () => Acl;
  owner: Pick<OwnerDm, "send" | "sendCard" | "chatId">;
  out?: Pick<ChatOut, "edit">;
  /** The scheduler's built-in job creation. */
  createJob: (j: {
    action: "usage_report";
    label: string;
    schedule: string;
    timeZone: string;
    destinationChatId: string;
    task: string;
    by: string;
  }) => string;
  /** Whether a usage-report job exists already (not deleted). */
  hasJob: () => boolean;
  /** This machine's time zone. */
  timeZone: () => string;
  now?: () => Date;
  newId?: () => string;
  log?: (message: string) => void;
}

export class UsageReports {
  readonly #o: UsageReportsOptions;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(o: UsageReportsOptions) {
    this.#o = o;
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  #id(): string {
    return this.#o.newId?.() ?? `mc_${randomBytes(6).toString("hex")}`;
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(fn, fn);
    this.#chain = run.catch(() => undefined);
    return run;
  }

  #log(m: string): void {
    this.#o.log?.(`metrics: ${m}`);
  }

  #chatKind(chatId: string): ChatKind {
    const c = this.#o.acl().chats.find((x) => x.id === chatId);
    return c ? (c.kind ?? "team") : "dm";
  }

  #chatName(chatId: string): string {
    if (chatId === this.#o.owner.chatId()) return "our DM";
    const g = this.#o.db.prepare("SELECT name FROM groups WHERE chat_id = ?").get(chatId) as
      | { name: string }
      | undefined;
    if (g?.name) return g.name.slice(0, 60);
    const c = this.#o.acl().chats.find((x) => x.id === chatId);
    if (c?.handle) return c.handle;
    return c ? "a group" : "a chat";
  }

  /** The numbers for `[from, to)`. */
  report(from: Date, to: Date): UsageReport {
    return usageReport(this.#o.db, {
      from,
      to,
      timeZone: this.#o.timeZone(),
      chatKind: (id) => this.#chatKind(id),
      chatName: (id) => this.#chatName(id),
    });
  }

  /** This week so far, or (`last`) the last full week. */
  current(last: boolean): UsageReport {
    const tz = this.#o.timeZone();
    const now = this.#now();
    const start = weekStart(now, tz);
    return last ? this.report(weekBefore(start, tz), start) : this.report(start, now);
  }

  /** `/fushi stats [last]`: the owner's answer. */
  command(args: readonly string[]): string {
    const [a, ...extra] = args;
    if (extra.length > 0 || (a !== undefined && a.toLowerCase() !== "last"))
      return "Usage: `/fushi stats` (this week so far) or `/fushi stats last` (last full week).";
    const last = a !== undefined;
    return reportLines(this.current(last), last ? "Last week" : "This week so far").join("\n");
  }

  // ---- The offer ----

  /**
   * Offers the report job once, ever, when the owner's DM is known and no such job exists. Called at the
   * adapter's connection; a card that couldn't be sent is sent at the next one.
   */
  offer(): Promise<void> {
    return this.#serial(async () => {
      const dm = this.#o.owner.chatId();
      if (dm === undefined) return;
      let card = offerCard(this.#o.db);
      if (card && (card.status !== "pending" || card.messageId !== undefined)) return;
      if (!card) {
        if (this.#o.hasJob()) return;
        insertMetricsCard(this.#o.db, { cardId: this.#id(), kind: "offer", at: this.#now() });
        card = offerCard(this.#o.db);
        if (!card) return;
      }
      await this.#sendCard(card, (token) => this.#offerMessage(token));
    });
  }

  #offerMessage(token: ReturnType<typeof issueCardToken>, resolved?: string): OutboundMessage {
    const tz = this.#o.timeZone();
    const buttons: CardButton[] = [
      { label: "Create", choice: "create", style: "primary" },
      { label: "Not now", choice: "not_now" },
    ];
    return {
      form: "approval",
      title: "Weekly usage report?",
      summary:
        "Every Monday, last week's numbers for the trial in this DM: reliability, useful (your 👍/👎), used, speed, time saved, a safety review and the estimated cost. fushid computes them from its own records; no model runs. Nothing runs until you tap Create.",
      action: `${REPORT_LABEL}: ${describeSchedule(REPORT_SCHEDULE, tz)} · our DM`,
      reasons: [
        "`/fushi stats` shows this week so far at any time; `/fushi jobs` pauses or deletes the job.",
      ],
      token,
      buttons: resolved === undefined ? buttons : [],
      ...(resolved !== undefined
        ? { resolved, outcome: resolved.startsWith("✓") ? "approved" : "denied" }
        : {}),
    };
  }

  // ---- The run ----

  /**
   * The job's built-in run for `slot`: the week before the slot's week, as one message, then the
   * time-saved question for that week (once per week).
   */
  run(slot: Date): Promise<{ ok: true } | { ok: false; error: string }> {
    return this.#serial(async () => {
      const tz = this.#o.timeZone();
      const to = weekStart(slot, tz);
      const from = weekBefore(to, tz);
      const r = this.report(from, to);
      const sent = await this.#o.owner.send(reportMessage(r));
      if (!sent.ok) return { ok: false as const, error: `the report wasn't sent: ${sent.reason}` };
      this.#o.audit.write({
        actor: "fushid",
        kind: "metrics.report",
        decision: "sent",
        refs: {
          from: r.window.from,
          to: r.window.to,
          questions: r.reliability.questions,
          unanswered: r.reliability.unanswered,
          errors: r.reliability.errors,
          toolFailures: r.reliability.toolFailures,
          up: r.useful.up,
          down: r.useful.down,
          unrated: r.useful.unrated,
          withWork: r.used.withWork,
          replies: r.speed.replies,
          ...(r.speed.medianMs !== undefined ? { medianMs: r.speed.medianMs } : {}),
          ...(r.speed.p90Ms !== undefined ? { p90Ms: r.speed.p90Ms } : {}),
          costUsd: r.cost.usd,
        },
      });
      const week = from.toISOString();
      if (!savedCard(this.#o.db, week)) {
        insertMetricsCard(this.#o.db, { cardId: this.#id(), kind: "saved", week, at: this.#now() });
        const card = savedCard(this.#o.db, week);
        if (card) await this.#sendCard(card, (token) => this.#savedMessage(card, token));
      }
      return { ok: true as const };
    });
  }

  #savedMessage(
    card: MetricsCard,
    token: ReturnType<typeof issueCardToken>,
    resolved?: string,
  ): OutboundMessage {
    const tz = this.#o.timeZone();
    const from = new Date(card.week as string);
    const to = new Date(weekStart(new Date(from.getTime() + 8 * 24 * 3600_000), tz));
    const label = windowLabel({
      window: { from: from.toISOString(), to: to.toISOString(), timeZone: tz },
    } as UsageReport);
    return {
      form: "approval",
      title: "Time saved",
      summary: "Roughly how much time did FUSHI save you this week?",
      action: `Week ${label}`,
      reasons: [],
      token,
      buttons:
        resolved === undefined
          ? [
              { label: "none", choice: "none" },
              { label: "<30 min", choice: "under_half_hour" },
              { label: "1–2 h", choice: "one_to_two_hours" },
              { label: ">2 h", choice: "over_two_hours" },
            ]
          : [],
      ...(resolved !== undefined ? { resolved, outcome: "approved" as const } : {}),
    };
  }

  async #sendCard(
    card: MetricsCard,
    build: (token: ReturnType<typeof issueCardToken>) => OutboundMessage,
  ): Promise<void> {
    const choices = card.kind === "offer" ? OFFER_CHOICES : SAVED_CHOICES;
    const box: { token?: ReturnType<typeof issueCardToken> } = {};
    const r = await this.#o.owner.sendCard((chatId) => {
      box.token = issueCardToken(this.#o.db, {
        purpose: "metrics",
        refId: card.cardId,
        chatId,
        choices,
        ttlMs: card.kind === "offer" ? OFFER_TTL_MS : SAVED_TTL_MS,
        now: this.#now(),
      });
      return build(box.token);
    });
    if (!r.ok || !box.token) {
      this.#log(`${card.kind} card not sent: ${r.ok ? "no token" : r.reason}`);
      return;
    }
    bindCardToken(this.#o.db, box.token, r.sent.messageId);
    setMetricsCardMessage(this.#o.db, card.cardId, r.sent.chatId, r.sent.messageId);
    this.#o.audit.write({
      actor: "fushid",
      kind: card.kind === "offer" ? "metrics.offer" : "metrics.saved",
      decision: "card_sent",
      refs: { cardId: card.cardId, ...(card.week ? { week: card.week } : {}) },
    });
  }

  async #resolve(card: MetricsCard, resolved: string): Promise<void> {
    const cur = getMetricsCard(this.#o.db, card.cardId) ?? card;
    const out = this.#o.out;
    if (!out || cur.chatId === undefined || cur.messageId === undefined) return;
    const token = issueCardToken(this.#o.db, {
      purpose: "metrics",
      refId: cur.cardId,
      chatId: cur.chatId,
      choices: [],
      ttlMs: 0,
      now: this.#now(),
    });
    const message =
      cur.kind === "offer" ? this.#offerMessage(token, resolved) : this.#savedMessage(cur, token, resolved);
    try {
      await out.edit(cur.chatId, cur.messageId, message, { dmWith: this.#o.acl().owner.id });
    } catch (err) {
      this.#log(`card ${cur.messageId} not resolved: ${(err as Error).message}`);
    }
  }

  // ---- The owner's taps (the intake checked the owner and the token) ----

  click(i: { cardId: string; choice: string; by: string }): Promise<void> {
    return this.#serial(async () => {
      const card = getMetricsCard(this.#o.db, i.cardId);
      if (card?.status !== "pending") return;
      const at = this.#now();
      if (card.kind === "offer") {
        if (i.choice === "not_now") {
          decideMetricsCard(this.#o.db, card.cardId, { status: "declined", by: i.by, at });
          this.#o.audit.write({
            actor: i.by,
            kind: "metrics.offer",
            decision: "declined",
            refs: { cardId: card.cardId },
          });
          await this.#resolve(card, "Not now: no weekly report. `/fushi stats` still works.");
          return;
        }
        if (i.choice !== "create") return;
        const dm = this.#o.owner.chatId();
        let line: string;
        if (dm === undefined) line = "Not created: the owner's DM isn't known yet.";
        else if (this.#o.hasJob()) line = "✓ The weekly report job exists already.";
        else
          line = this.#o.createJob({
            action: "usage_report",
            label: REPORT_LABEL,
            schedule: REPORT_SCHEDULE,
            timeZone: this.#o.timeZone(),
            destinationChatId: dm,
            task: REPORT_TASK,
            by: i.by,
          });
        if (!line.startsWith("✓")) {
          await this.#resolve(card, line);
          return;
        }
        decideMetricsCard(this.#o.db, card.cardId, { status: "answered", by: i.by, at });
        this.#o.audit.write({
          actor: i.by,
          kind: "metrics.offer",
          decision: "created",
          refs: { cardId: card.cardId },
        });
        await this.#resolve(card, line);
        return;
      }
      const answer = (SAVED_CHOICES as readonly string[]).includes(i.choice)
        ? (i.choice as SavedAnswer)
        : undefined;
      if (!answer) return;
      decideMetricsCard(this.#o.db, card.cardId, { status: "answered", answer, by: i.by, at });
      this.#o.audit.write({
        actor: i.by,
        kind: "metrics.saved",
        decision: "answered",
        refs: { cardId: card.cardId, week: card.week ?? null, answer },
      });
      await this.#resolve(card, `✓ ${SAVED_LABEL[answer]}, thanks`);
    });
  }
}
