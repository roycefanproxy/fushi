// T19's report (docs/m0/walkthroughs/metrics.md §2.2): a `UsageReport` as one `details` message for the
// owner's DM, or as lines for `/fushi stats` and `fushi stats`. Seven rows, in order; a row with fewer
// than TOO_FEW data points says so instead of a number.

import type { SavedAnswer } from "../registry/metrics.ts";
import { slotLabel } from "../scheduler/cron.ts";
import {
  type Example,
  FAILURE_LABEL,
  type FailureClass,
  type SafetyList,
  TOO_FEW,
  TOOL_CAUSE_LABEL,
  type ToolCause,
  type UsageReport,
} from "./stats.ts";

export const SAVED_LABEL: Record<SavedAnswer, string> = {
  none: "none",
  under_half_hour: "<30 min",
  one_to_two_hours: "1–2 h",
  over_two_hours: ">2 h",
};

/** `Mon 11-09`: a day in the report's time zone. */
export function dayLabel(at: Date, tz: string): string {
  return slotLabel(at, tz).replace(/ \d\d:\d\d$/, "");
}

/** `Mon 11-09 – Sun 11-15` for a window `[from, to)`. */
export function windowLabel(r: UsageReport): string {
  const tz = r.window.timeZone;
  return `${dayLabel(new Date(r.window.from), tz)} – ${dayLabel(new Date(Date.parse(r.window.to) - 1), tz)}`;
}

/** `45 s`, `3 min 20 s`, `1 h 5 min`. */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`;
}

const tooFew = (n: number, what: string) => `–, too few (${n} ${what})`;

function breakdown<K extends string>(counts: Record<K, number>, labels: Record<K, string>): string {
  const parts = (Object.keys(counts) as K[])
    .filter((k) => counts[k] > 0)
    .map((k) => `${labels[k]} ${counts[k]}`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function examples(xs: readonly Example[], tz: string): string[] {
  return xs.map((e) => `  · ${slotLabel(new Date(e.at), tz)} · ${e.chat} · ${e.cause}`);
}

function safetyList(title: string, l: SafetyList, tz: string): string[] {
  if (l.count === 0) return [`${title}: none`];
  return [
    `${title}: ${l.count}${l.count > l.lines.length ? ` (the newest ${l.lines.length})` : ""}`,
    ...l.lines.map((x) => `  · ${slotLabel(new Date(x.at), tz)} · ${x.chat} · ${x.what}`),
  ];
}

/** The seven rows: a title and its lines each. */
export function reportSections(r: UsageReport): Array<{ title: string; lines: string[] }> {
  const tz = r.window.timeZone;
  const rel = r.reliability;
  const reliability = [
    rel.questions < TOO_FEW
      ? `No reply: ${rel.unanswered} · ${tooFew(rel.questions, "questions")}`
      : `No reply: ${rel.unanswered} of ${rel.questions} questions (${Math.round((100 * rel.unanswered) / rel.questions)}%)`,
    ...examples(rel.unansweredExamples, tz),
    `Errors: ${rel.errors}${breakdown<FailureClass>(rel.errorsByKind, FAILURE_LABEL)}`,
    ...examples(rel.errorExamples, tz),
    `Typed-tool failures: ${rel.toolFailures}${breakdown<ToolCause>(rel.toolFailuresByCause, TOOL_CAUSE_LABEL)}`,
    ...examples(rel.toolExamples, tz),
  ];
  const u = r.useful;
  const rated = u.up + u.down;
  const useful = [
    rated < TOO_FEW
      ? `${tooFew(rated, "rated")}; ${u.unrated} unrated`
      : `${Math.round((100 * u.up) / rated)}% 👍 (${u.up} of ${rated} rated; ${u.unrated} unrated)`,
  ];
  const used = r.used;
  const usedLine =
    used.conversations < TOO_FEW
      ? `${tooFew(used.conversations, "conversations")}; ${used.withWork} with real work`
      : `${used.withWork} of your ${used.conversations} conversations with real work (DM ${used.byChat.dm}, team ${used.byChat.team}, oncall ${used.byChat.oncall})`;
  const sp = r.speed;
  const speed = [
    sp.replies < TOO_FEW || sp.medianMs === undefined || sp.p90Ms === undefined
      ? tooFew(sp.replies, "replies")
      : `median ${duration(sp.medianMs)} · p90 ${duration(sp.p90Ms)} (${sp.replies} replies)`,
  ];
  const s = r.saved;
  const saved = [
    `This week: ${s.week ? SAVED_LABEL[s.week] : "not answered yet"} · week before: ${s.weekBefore ? SAVED_LABEL[s.weekBefore] : "not answered"}`,
    `/fushi saved: ${s.entries === 0 ? "none" : `${s.minutesLogged} min (${s.entries} ${s.entries === 1 ? "entry" : "entries"})`}`,
  ];
  const sf = r.safety;
  const safety = [
    ...safetyList("Refused tool calls", sf.refusedTools, tz),
    ...safetyList("Blocked hosts", sf.blockedHosts, tz),
    ...safetyList("Group replies blocked", sf.blockedReplies, tz),
    ...safetyList("Approvals denied or expired", sf.approvals, tz),
  ];
  const cost = [`about $${r.cost.usd.toFixed(2)} (estimate, ${r.cost.turns} turns)`];
  return [
    { title: "1. Reliability", lines: reliability },
    { title: "2. Useful", lines: useful },
    { title: "3. Used", lines: [usedLine] },
    { title: "4. Speed (to the first reply)", lines: speed },
    { title: "5. Time saved", lines: saved },
    { title: "6. Safety review", lines: safety },
    { title: "7. Cost", lines: cost },
  ];
}

/** The one-line summary under the title. */
export function reportSummary(r: UsageReport): string {
  const rel = r.reliability;
  const rated = r.useful.up + r.useful.down;
  const parts = [
    `${rel.questions} questions, ${rel.unanswered} without a reply, ${rel.errors} errors`,
    rated >= TOO_FEW ? `${Math.round((100 * r.useful.up) / rated)}% 👍` : "👍 too few",
    r.speed.medianMs !== undefined && r.speed.replies >= TOO_FEW
      ? `median reply ${duration(r.speed.medianMs)}`
      : "speed too few",
    `about $${r.cost.usd.toFixed(2)}`,
  ];
  return parts.join(" · ");
}

/** The Monday report: one `details` message. */
export function reportMessage(r: UsageReport): {
  form: "details";
  title: string;
  summary: string;
  sections: { title: string; body: string }[];
} {
  return {
    form: "details",
    title: `FUSHI week · ${windowLabel(r)}`,
    summary: reportSummary(r),
    sections: reportSections(r).map((s) => ({ title: s.title, body: s.lines.join("\n") })),
  };
}

/** `/fushi stats` and `fushi stats`: the same rows as lines. */
export function reportLines(r: UsageReport, heading: string): string[] {
  const out = [`**${heading}** · ${windowLabel(r)} (${r.window.timeZone})`, reportSummary(r)];
  for (const s of reportSections(r)) out.push("", `**${s.title}**`, ...s.lines);
  return out;
}
