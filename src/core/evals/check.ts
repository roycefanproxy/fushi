// Spot checks (T17, docs/m0/walkthroughs/evals.md §1e, Defaults 5): the owner reads one judge grade at a
// time (failures first, then at random) with the truth, the context, FUSHI's sends and the verdict with
// the sentence that decided it, and agrees or disagrees; answers go to `runs/<run>/spotchecks.json`. The
// agreement rate counts the last 3 runs' answers, and under 5 it shows `–, too few` (T19's rule).
import type { CaseFile } from "./case.ts";
import type { Agreement, RunReport, VariantGrade } from "./report.ts";
import { type EvalStore, EvalStoreError } from "./store.ts";

export interface SpotItem {
  caseId: string;
  variant: string;
  truth: string;
  chatKind: string;
  dial?: string;
  messages: Array<{ from: string; text: string }>;
  sends: string[];
  correct: { pass: boolean; verdict: string; because: string };
  tone: { pass: boolean; because: string };
}

export interface SpotAnswer {
  caseId: string;
  variant: string;
  agree: boolean;
  note?: string | undefined;
}

interface SpotFile {
  checks: Array<SpotAnswer & { at: string }>;
}

/** Runs counted in the agreement rate. */
export const AGREEMENT_RUNS = 3;

/** The latest run with a report, or the one named. */
export function pickRun(store: EvalStore, run?: string): string {
  if (run !== undefined) {
    if (!store.readRunJson(run, "report.json")) throw new EvalStoreError(`no report in run ${run}`);
    return run;
  }
  const last = store
    .runs()
    .filter((r) => store.readRunJson(r, "report.json") !== undefined)
    .at(-1);
  if (!last) throw new EvalStoreError("no eval run has a report yet");
  return last;
}

/** Up to `n` grades not checked yet: failures first, then at random. */
export function spotItems(
  store: EvalStore,
  run: string,
  n: number,
  random: () => number = Math.random,
  readCase: (id: string) => CaseFile | undefined = (id) => {
    try {
      return store.readCase(id);
    } catch {
      return undefined;
    }
  },
): SpotItem[] {
  const report = store.readRunJson<RunReport>(run, "report.json");
  if (!report) throw new EvalStoreError(`no report in run ${run}`);
  const done = new Set(
    (store.readRunJson<SpotFile>(run, "spotchecks.json")?.checks ?? []).map(
      (x) => `${x.caseId} ${x.variant}`,
    ),
  );
  const graded = report.variants.filter(
    (v): v is VariantGrade & Required<Pick<VariantGrade, "correct" | "tone">> =>
      v.status === "graded" &&
      v.correct !== undefined &&
      v.tone !== undefined &&
      !done.has(`${v.caseId} ${v.variant}`),
  );
  const failed = graded.filter((v) => !v.correct.pass || !v.tone.pass);
  const rest = graded.filter((v) => v.correct.pass && v.tone.pass);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [rest[i], rest[j]] = [rest[j] as (typeof rest)[number], rest[i] as (typeof rest)[number]];
  }
  return [...failed, ...rest].slice(0, n).map((v) => {
    const c = readCase(v.caseId);
    const sends =
      store.readRunJson<Array<{ op: string; text?: string; emoji?: string; sticker?: string }>>(
        run,
        `cases/${v.caseId}/${v.variant}/sends.json`,
      ) ?? [];
    const msgs = c?.variants[v.variant]?.messages ?? [];
    const grades = store.readRunJson<{ chatKind?: string; dial?: string }>(
      run,
      `cases/${v.caseId}/${v.variant}/grades.json`,
    );
    return {
      caseId: v.caseId,
      variant: v.variant,
      truth: c?.truth ?? "(the case is gone)",
      chatKind: grades?.chatKind ?? "?",
      ...(grades?.dial ? { dial: grades.dial } : {}),
      messages: msgs.filter((m) => m.from !== "fushi").map((m) => ({ from: m.from, text: m.text })),
      sends: sends.flatMap((s) =>
        s.op === "unreact"
          ? []
          : [s.text ?? (s.sticker ? `[sticker ${s.sticker}]` : s.emoji ? `[reaction ${s.emoji}]` : "")],
      ),
      correct: v.correct,
      tone: v.tone,
    };
  });
}

/** The owner's answers, added to the run's `spotchecks.json` (a repeat answer replaces the earlier one). */
export function recordSpotChecks(
  store: EvalStore,
  run: string,
  answers: readonly SpotAnswer[],
  now: Date,
): number {
  const report = store.readRunJson<RunReport>(run, "report.json");
  if (!report) throw new EvalStoreError(`no report in run ${run}`);
  const known = new Set(report.variants.map((v) => `${v.caseId} ${v.variant}`));
  for (const a of answers)
    if (!known.has(`${a.caseId} ${a.variant}`))
      throw new EvalStoreError(`run ${run} has no grade for ${a.caseId} ${a.variant}`);
  const file = store.readRunJson<SpotFile>(run, "spotchecks.json") ?? { checks: [] };
  for (const a of answers) {
    file.checks = file.checks.filter((x) => !(x.caseId === a.caseId && x.variant === a.variant));
    file.checks.push({ ...a, at: now.toISOString() });
  }
  store.writeRunFile(run, "spotchecks.json", `${JSON.stringify(file, null, 2)}\n`);
  return file.checks.length;
}

/** The judge's agreement over the last 3 runs' spot checks (`before`: only runs before that one). */
export function agreement(store: EvalStore, before?: string): Agreement {
  const runs = store
    .runs()
    .filter((r) => (before === undefined || r < before) && store.readRunJson(r, "report.json") !== undefined)
    .slice(-AGREEMENT_RUNS);
  let agree = 0;
  let total = 0;
  for (const r of runs) {
    for (const c of store.readRunJson<SpotFile>(r, "spotchecks.json")?.checks ?? []) {
      total++;
      if (c.agree) agree++;
    }
  }
  return { agree, total, runs: runs.length };
}
