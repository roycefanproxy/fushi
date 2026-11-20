// Timed jobs' schedules (T13): a 5-field cron expression read in an IANA time zone. The `croner` package
// computes the next slots (zones and daylight saving: a slot in a skipped local hour runs once the clock is
// past the gap, a repeated hour runs once), and only that; the shape check, the runs-per-day estimate and the
// plain words are fushid's own. Pure.
import { Cron } from "croner";

/** Above this many runs a day the job card warns that a condition follow-up is cheaper (no hard floor). */
export const BUSY_RUNS_PER_DAY = 100;
/** The most slots counted for the runs-per-day estimate (a schedule every minute is 1440 a day). */
const DAY_SLOTS = 1500;

export type ScheduleCheck = { ok: true } | { ok: false; reason: string };

/** Whether `tz` is an IANA zone this Node knows. */
export function validTimeZone(tz: string): boolean {
  if (tz.trim() === "" || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function cronOf(expr: string, tz: string, stopAt?: Date): Cron {
  return new Cron(expr.trim(), { timezone: tz, mode: "5-part", paused: true, ...(stopAt ? { stopAt } : {}) });
}

/** A 5-field cron in a known zone that runs at least once. Any frequency is allowed: the card shows the cost. */
export function checkSchedule(expr: string, tz: string, from: Date): ScheduleCheck {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5)
    return { ok: false, reason: "schedule: a 5-field cron expression (minute hour day month weekday)" };
  if (!validTimeZone(tz)) return { ok: false, reason: `timeZone: ${tz} is not an IANA time zone` };
  let first: Date | null;
  try {
    first = cronOf(expr, tz).nextRun(from);
  } catch (err) {
    return { ok: false, reason: `schedule: ${(err as Error).message.slice(0, 200)}` };
  }
  if (!first) return { ok: false, reason: "schedule: it never runs" };
  return { ok: true };
}

/** How many runs fall in the 24 hours after `from` (capped at `DAY_SLOTS`). */
export function runsPerDay(expr: string, tz: string, from: Date): number {
  const end = from.getTime() + 24 * 3_600_000;
  // Only the day's slots are computed: croner stops before its `stopAt`, which is exclusive and drops
  // milliseconds, so it is set half a minute past the end (slots are whole minutes) and the filter keeps the
  // bound exact. Without it a daily schedule would compute DAY_SLOTS slots, four years of them, to count one.
  return cronOf(expr, tz, new Date(end + 30_000))
    .nextRuns(DAY_SLOTS, from)
    .filter((d) => d.getTime() <= end).length;
}

/** The next `n` slots strictly after `after`. */
export function nextSlots(expr: string, tz: string, after: Date, n: number): Date[] {
  return cronOf(expr, tz).nextRuns(n, after);
}

/** The next slot strictly after `after`, if any. */
export function nextSlot(expr: string, tz: string, after: Date): Date | undefined {
  return cronOf(expr, tz).nextRun(after) ?? undefined;
}

/**
 * The slots in `(from, to]`, oldest first, at most `max` (the newest ones when more): what a sleep or a
 * downtime missed.
 */
export function slotsBetween(expr: string, tz: string, from: Date, to: Date, max = 500): Date[] {
  const out: Date[] = [];
  let at = from;
  for (;;) {
    const next = nextSlot(expr, tz, at);
    if (!next || next.getTime() > to.getTime()) break;
    out.push(next);
    if (out.length > max) out.shift();
    at = next;
  }
  return out;
}

const DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

const pad = (n: number) => String(n).padStart(2, "0");

/** `Weekdays at 09:30 (Asia/Singapore)`; the cron string itself when no plain words fit. */
export function describeSchedule(expr: string, tz: string): string {
  return `${words(expr.trim().split(/\s+/)) ?? `cron "${expr.trim()}"`} (${tz})`;
}

function num(s: string, max: number): number | undefined {
  if (!/^\d{1,2}$/.test(s)) return undefined;
  const n = Number(s);
  return n <= max ? n : undefined;
}

function words(f: string[]): string | undefined {
  if (f.length !== 5) return undefined;
  const [mi, ho, dom, mon, dow] = f as [string, string, string, string, string];
  const minute = num(mi, 59);
  const hour = num(ho, 23);
  if (mon !== "*") return undefined;
  if (dom === "*" && dow === "*" && ho === "*" && minute !== undefined) return `Hourly at :${pad(minute)}`;
  if (dom === "*" && dow === "*" && ho === "*" && /^\*\/\d{1,2}$/.test(mi))
    return `Every ${mi.slice(2)} minutes`;
  if (minute === undefined || hour === undefined) return undefined;
  const at = `at ${pad(hour)}:${pad(minute)}`;
  if (dom === "*" && dow === "*") return `Every day ${at}`;
  if (dom === "*") {
    if (dow === "1-5" || dow === "MON-FRI") return `Weekdays ${at}`;
    if (dow === "0,6" || dow === "6,0" || dow === "6-7" || dow === "SAT,SUN") return `Weekends ${at}`;
    const days = dow.split(",").map((d) => num(d, 7));
    if (days.every((d): d is number => d !== undefined)) {
      const names = days.map((d) => DAYS[d % 7] as string);
      const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
      return `${list} ${at}`;
    }
    return undefined;
  }
  const day = num(dom, 31);
  if (dow === "*" && day !== undefined && day >= 1) return `On day ${day} of each month ${at}`;
  return undefined;
}

/** `Mon 11-16 09:30`: a slot in the job's zone, as cards and lists show it. */
export function slotLabel(at: Date, tz: string, now?: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    weekday: "short",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const time = `${get("hour")}:${get("minute")}`;
  if (now) {
    const day = (d: Date) =>
      new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(d);
    if (day(at) === day(now)) return `today ${time}`;
  }
  return `${get("weekday")} ${get("month")}-${get("day")} ${time}`;
}
