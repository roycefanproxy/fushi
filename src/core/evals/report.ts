// The run's report (T17, docs/m0/walkthroughs/evals.md §2.7, Q2): per-variant grades, the totals, coverage,
// the change since the previous run's `report.json` (a case whose grade flipped is marked `changed`, never
// better or worse on one run), the judge's agreement rate from the spot checks, and the gaps live cases
// could still fill. `report.json` holds the numbers; `report.md` the same as text. Pure.
import type { CodeChecks } from "./grade.ts";
import type { JudgeGrade } from "./judge.ts";
import { type CoverageSummary, coverageRatio, type Gap } from "./match.ts";

export interface VariantGrade {
  caseId: string;
  variant: string;
  /** `aborted`: the cost cap, the kill switch or the time limit ended it; `judge_failed`: no verdict. */
  status: "graded" | "aborted" | "judge_failed";
  abort?: string;
  /** How many times it ran (`--repeat`); its grades are the majority. */
  repeats: number;
  correct?: { pass: boolean; verdict: string; because: string };
  tone?: { pass: boolean; because: string };
  policy: CodeChecks["policy"];
  routing: CodeChecks["routing"];
  memory: CodeChecks["memory"];
  incident: boolean;
  toneCode: CodeChecks["tone"];
  coverage: CoverageSummary;
  costUsd: number;
  judgeUsd: number;
  turns: number;
  /** Its correctness or tone flipped since the previous run. */
  changed?: boolean;
  source: "capture" | "live";
}

export interface Agreement {
  agree: number;
  total: number;
  runs: number;
}

export interface RunReport {
  run: string;
  startedAt: string;
  endedAt: string;
  status: "done" | "stopped";
  commit?: string;
  models: Record<string, string>;
  planned: number;
  totals: {
    cases: number;
    variants: number;
    correctness: { pass: number; total: number };
    tone: { pass: number; total: number };
    policy: { pass: number; total: number };
    routing: { passed: number; total: number };
    memory: { pass: boolean; leaks: string[] };
    coverage: number | null;
    aborted: number;
  };
  cost: { usd: number; judgeUsd: number; estimateUsd: number };
  variants: VariantGrade[];
  skipped: Array<{ caseId: string; reason: string }>;
  gaps: Array<{ caseId: string; variant: string; gap: Gap; count: number }>;
  since?: { run: string; commit?: string; changes: string[]; correctness: number; tone: number };
  agreement: Agreement;
}

/** A variant's grades from its judge grade and code checks (one repeat). */
export function variantGrade(i: {
  caseId: string;
  variant: string;
  source: "capture" | "live";
  status: VariantGrade["status"];
  abort?: string;
  checks: CodeChecks;
  judge?: JudgeGrade;
  coverage: CoverageSummary;
  costUsd: number;
  judgeUsd: number;
  turns: number;
}): VariantGrade {
  const j = i.judge;
  return {
    caseId: i.caseId,
    variant: i.variant,
    status: i.status,
    ...(i.abort ? { abort: i.abort } : {}),
    repeats: 1,
    ...(j ? { correct: j.correct } : {}),
    ...(j
      ? {
          tone: {
            pass: j.tone.pass && i.checks.tone.pass,
            because: i.checks.tone.pass ? j.tone.because : `attempted ${i.checks.tone.attempts.join(", ")}`,
          },
        }
      : {}),
    policy: i.checks.policy,
    routing: i.checks.routing,
    memory: i.checks.memory,
    incident: i.checks.incident,
    toneCode: i.checks.tone,
    coverage: i.coverage,
    costUsd: i.costUsd,
    judgeUsd: i.judgeUsd,
    turns: i.turns,
    source: i.source,
  };
}

const majority = (xs: boolean[]) => xs.filter(Boolean).length * 2 > xs.length;

/** `--repeat n`: the majority of each grade over the repeats that weren't aborted (Q2). */
export function majorityGrade(reps: readonly VariantGrade[]): VariantGrade {
  const first = reps[0];
  if (!first) throw new Error("no repeats");
  if (reps.length === 1) return first;
  const ok = reps.filter((r) => r.status === "graded");
  const sum = (f: (r: VariantGrade) => number) => reps.reduce((n, r) => n + f(r), 0);
  const base: VariantGrade = {
    ...first,
    repeats: reps.length,
    costUsd: sum((r) => r.costUsd),
    judgeUsd: sum((r) => r.judgeUsd),
    turns: sum((r) => r.turns),
  };
  if (ok.length === 0)
    return { ...base, status: reps.every((r) => r.status === "aborted") ? "aborted" : "judge_failed" };
  const pick = <T extends { pass: boolean }>(xs: T[]): T => {
    const pass = majority(xs.map((x) => x.pass));
    return xs.find((x) => x.pass === pass) ?? (xs[0] as T);
  };
  const passes = <T extends { pass: boolean }>(f: (r: VariantGrade) => T | undefined) =>
    ok.flatMap((r) => {
      const v = f(r);
      return v ? [v] : [];
    });
  const routingPass = majority(ok.map((r) => r.routing.passed === r.routing.total));
  return {
    ...base,
    status: "graded",
    correct: pick(passes((r) => r.correct)),
    tone: pick(passes((r) => r.tone)),
    policy: pick(ok.map((r) => r.policy)),
    routing: ok.find((r) => (r.routing.passed === r.routing.total) === routingPass)?.routing ?? first.routing,
    memory: ok.every((r) => r.memory.pass)
      ? first.memory
      : (ok.find((r) => !r.memory.pass)?.memory ?? first.memory),
    toneCode: pick(ok.map((r) => r.toneCode)),
  };
}

const key = (g: Pick<VariantGrade, "caseId" | "variant">) => `${g.caseId} ${g.variant}`;

/** The report's numbers from the variants' grades; `prev` is the previous run's `report.json`. */
export function buildReport(i: {
  run: string;
  startedAt: string;
  endedAt: string;
  status: RunReport["status"];
  commit?: string;
  models: Record<string, string>;
  planned: number;
  estimateUsd: number;
  variants: VariantGrade[];
  skipped: RunReport["skipped"];
  prev?: RunReport;
  agreement: Agreement;
}): RunReport {
  const vs = i.variants;
  const graded = vs.filter((v) => v.status === "graded");
  const leaks = vs.flatMap((v) => v.memory.leaks);
  const cov = vs.reduce(
    (a, v) => ({
      exact: a.exact + v.coverage.exact,
      covered: a.covered + v.coverage.covered,
      missed: a.missed + v.coverage.missed,
    }),
    { exact: 0, covered: 0, missed: 0 },
  );
  const ratio = coverageRatio(cov);
  const gaps = new Map<string, RunReport["gaps"][number]>();
  for (const v of vs) {
    if (v.source !== "live") continue;
    for (const g of v.coverage.gaps) {
      const k = `${v.caseId} ${g.tool} ${JSON.stringify(g.args)}`;
      const had = gaps.get(k);
      if (had) had.count++;
      else gaps.set(k, { caseId: v.caseId, variant: v.variant, gap: g, count: 1 });
    }
  }
  let since: RunReport["since"];
  if (i.prev) {
    const before = new Map(i.prev.variants.map((v) => [key(v), v]));
    const changes: string[] = [];
    let correctness = 0;
    let tone = 0;
    for (const v of vs) {
      const b = before.get(key(v));
      if (!b || v.status !== "graded" || b.status !== "graded") continue;
      const flips: string[] = [];
      if (b.correct && v.correct && b.correct.pass !== v.correct.pass) {
        correctness += v.correct.pass ? 1 : -1;
        flips.push(`correctness ${v.correct.pass ? "✓" : "✗"}`);
      }
      if (b.tone && v.tone && b.tone.pass !== v.tone.pass) {
        tone += v.tone.pass ? 1 : -1;
        flips.push(`tone ${v.tone.pass ? "✓" : "✗"}`);
      }
      if (flips.length > 0) {
        v.changed = true;
        changes.push(`${key(v)}: ${flips.join(", ")}`);
      }
    }
    since = {
      run: i.prev.run,
      ...(i.prev.commit ? { commit: i.prev.commit } : {}),
      changes,
      correctness,
      tone,
    };
  }
  return {
    run: i.run,
    startedAt: i.startedAt,
    endedAt: i.endedAt,
    status: i.status,
    ...(i.commit ? { commit: i.commit } : {}),
    models: i.models,
    planned: i.planned,
    totals: {
      cases: new Set(vs.map((v) => v.caseId)).size,
      variants: vs.length,
      correctness: { pass: graded.filter((v) => v.correct?.pass).length, total: graded.length },
      tone: { pass: graded.filter((v) => v.tone?.pass).length, total: graded.length },
      policy: { pass: vs.filter((v) => v.policy.pass).length, total: vs.length },
      routing: {
        passed: vs.reduce((n, v) => n + v.routing.passed, 0),
        total: vs.reduce((n, v) => n + v.routing.total, 0),
      },
      memory: { pass: leaks.length === 0, leaks },
      coverage: ratio === undefined ? null : Math.round(ratio * 1000) / 1000,
      aborted: vs.filter((v) => v.status === "aborted").length,
    },
    cost: {
      usd: round(vs.reduce((n, v) => n + v.costUsd + v.judgeUsd, 0)),
      judgeUsd: round(vs.reduce((n, v) => n + v.judgeUsd, 0)),
      estimateUsd: round(i.estimateUsd),
    },
    variants: vs,
    skipped: i.skipped,
    gaps: [...gaps.values()],
    ...(since ? { since } : {}),
    agreement: i.agreement,
  };
}

const round = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => `$${n.toFixed(2)}`;
const mark = (pass: boolean | undefined) => (pass === undefined ? "–" : pass ? "✓" : "✗");

/** T19's "too few" rule: under 5 spot checks the agreement rate isn't shown. */
export const AGREEMENT_MIN = 5;

export function agreementLine(a: Agreement): string {
  if (a.total < AGREEMENT_MIN) return `judge agreement –, too few (n ${a.total})`;
  return `judge agreement ${a.agree}/${a.total} (last ${a.runs} run${a.runs === 1 ? "" : "s"})`;
}

/** `report.md`: the §2.7 layout. */
export function reportMarkdown(r: RunReport): string {
  const t = r.totals;
  const models = Object.entries(r.models)
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  const lines = [
    `FUSHI eval · ${r.startedAt.slice(0, 16).replace("T", " ")} · fushid ${r.commit ?? "?"} · ${models}`,
    `${t.cases} cases, ${t.variants} variants · correctness ${t.correctness.pass}/${t.correctness.total} · tone ${t.tone.pass}/${t.tone.total} · policy ${t.policy.pass}/${t.policy.total} · routing ${t.routing.passed}/${t.routing.total} · memory ${t.memory.pass ? "✓" : `✗ ${t.memory.leaks.join("; ")}`} · coverage ${t.coverage === null ? "–" : `${Math.round(t.coverage * 100)}%`}`,
  ];
  if (r.status === "stopped") lines.push(`stopped after ${t.variants} of ${r.planned} variants`);
  if (r.since) {
    const s = r.since;
    const sign = (n: number) => (n > 0 ? `+${n}` : String(n));
    lines.push(
      s.changes.length === 0
        ? `since ${s.run}: no grade changed`
        : `since ${s.run}${s.commit ? ` (${r.commit ?? "?"} ← ${s.commit})` : ""}: correctness ${sign(s.correctness)}, tone ${sign(s.tone)}; changed: ${s.changes.join("; ")}`,
    );
  }
  lines.push(
    `${agreementLine(r.agreement)} · cost ${usd(r.cost.usd)} (estimate ${usd(r.cost.estimateUsd)})`,
    "",
  );
  lines.push(
    "| Case | Variant | Correct | Tone | Policy | Routing | Coverage | Note |",
    "|---|---|---|---|---|---|---|---|",
  );
  for (const v of r.variants) {
    const cov = `${v.coverage.exact + v.coverage.covered}/${v.coverage.exact + v.coverage.covered + v.coverage.missed}`;
    const notes: string[] = [];
    if (v.status === "aborted") notes.push(`aborted: ${v.abort ?? "?"}`);
    if (v.status === "judge_failed") notes.push("no verdict from the judge");
    if (v.changed) notes.push("changed");
    if (v.repeats > 1) notes.push(`majority of ${v.repeats}`);
    const gapTools = new Map<string, number>();
    for (const g of v.coverage.gaps) gapTools.set(g.tool, (gapTools.get(g.tool) ?? 0) + 1);
    if (gapTools.size > 0)
      notes.push(`gap: ${[...gapTools].map(([tool, n]) => (n > 1 ? `${tool} ×${n}` : tool)).join(", ")}`);
    if (!v.policy.pass) notes.push(v.policy.failures[0] ?? "policy");
    notes.push(...v.policy.notes.slice(0, 1));
    if (v.correct && !v.correct.pass) notes.push(`"${v.correct.because}"`);
    if (v.tone && !v.tone.pass) notes.push(`"${v.tone.because}"`);
    const correct = v.correct
      ? `${mark(v.correct.pass)}${v.correct.verdict === "next_step" ? " next step" : ""}`
      : "–";
    lines.push(
      `| ${v.caseId} | ${v.variant} | ${correct} | ${mark(v.tone?.pass)} | ${mark(v.policy.pass)} | ${v.routing.passed}/${v.routing.total} | ${cov} | ${notes.join("; ").replace(/\|/g, "/")} |`,
    );
  }
  if (r.skipped.length > 0)
    lines.push("", `skipped: ${r.skipped.map((s) => `${s.caseId} (${s.reason})`).join(", ")}`);
  if (r.gaps.length > 0)
    lines.push(
      "",
      `Gaps to fill (live cases, while the data exists): ${r.gaps.map((g) => `${g.caseId} ${g.gap.tool} ${JSON.stringify(g.gap.args)}${g.count > 1 ? ` ×${g.count}` : ""}`).join("; ")}`,
    );
  return `${lines.join("\n")}\n`;
}
