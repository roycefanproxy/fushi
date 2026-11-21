// Eval runs (T17, docs/m0/walkthroughs/evals.md §1c, §2.7, §2.8, Q1, Q2): started only by `evals.run`
// over the console, never scheduled and never by a session or a card. One variant at a time, each a fresh
// Replay on its own temporary registry under the run folder (./replay.ts), then the code checks and one
// Judge call; `--repeat n` replays each variant n times and takes the majority. Each session's cost cap is
// 3× its variant's estimate; the kill switch stops the run, which ends `stopped` with a partial report.
// Progress goes out as `eval.progress` events (topic `evals`); the run folder holds `run.json`,
// `report.md`, `report.json` and per variant `transcript.jsonl`, `sends.json`, `context.json`,
// `grades.json`. The live audit log gets `eval.run` with the totals only.
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type { AuditLog } from "../audit/index.ts";
import type { ResolvedRepo } from "../config/schema.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import type { CaseFile } from "./case.ts";
import { agreement } from "./check.ts";
import {
  gradeVerdict,
  JUDGE_TIMEOUT_MS,
  type JudgeGrade,
  type JudgeModel,
  judgePrompt,
  validateVerdict,
} from "./judge.ts";
import { loadRecordings, type Recording } from "./recordings.ts";
import { type ReplayDeps, type ReplayOptions, runVariant, type VariantRun } from "./replay.ts";
import {
  buildReport,
  majorityGrade,
  type RunReport,
  reportMarkdown,
  type VariantGrade,
  variantGrade,
} from "./report.ts";
import { type EvalStore, EvalStoreError } from "./store.ts";

/** A turn's cost when nothing better is known (no earlier run, no live turns yet). */
export const FALLBACK_TURN_USD = 0.15;
/** One judge call's cost when no earlier run says. */
export const JUDGE_ESTIMATE_USD = 0.05;
/** Each session's cost cap: this many times its variant's estimate (Defaults 4). */
export const COST_CAP_FACTOR = 3;
/** Judge calls per repeat: the first and one retry. */
export const JUDGE_ATTEMPTS = 2;
/** Variant replays at once: each has its own registry, clock and cost cap; the model API is the limit. */
export const EVAL_PARALLEL_DEFAULT = 3;
export const EVAL_PARALLEL_MAX = 8;
/**
 * The least a session's cap may be: an estimate from a variant that was cheap once (a short first run)
 * otherwise cut the next run off mid-turn (live: a $0.02 estimate capped a $0.08 session).
 */
export const COST_CAP_FLOOR_USD = 0.5;
export const MAX_REPEAT = 5;

export interface EstimateLine {
  caseId: string;
  variant: string;
  turns: number;
  usd: number;
  /** Where `usd` came from. */
  from: "last_run" | "live_turns" | "fallback";
}

export interface Estimate {
  cases: number;
  variants: number;
  turns: number;
  repeat: number;
  usd: number;
  judgeUsd: number;
  lastRunUsd?: number;
  lines: EstimateLine[];
  skipped: Array<{ caseId: string; reason: string }>;
}

export interface RunInfo {
  commit?: string;
  models: Record<string, string>;
  packs: Array<{ name: string; version: string; hash: string }>;
  lock?: string;
  /** A hash of the live `style` entries. */
  styleHash: string;
  /**
   * The owner's taint overrides (`sessions.taint` keys) the run's replays ignored: they test the baseline
   * policy (safeguards §4). Absent when none is configured.
   */
  taintIgnored?: string[];
}

export type EvalProgress =
  | { run: string; kind: "started"; variants: number; estimateUsd: number }
  | {
      run: string;
      kind: "variant";
      caseId: string;
      variant: string;
      repeat: number;
      status: VariantGrade["status"];
      abort?: string;
      turns: number;
      costUsd: number;
      line: string;
    }
  | { run: string; kind: "done"; status: RunReport["status"]; line: string; report: string };

/** Everything a run's replays are built from, at the run's start (fushid: the live parts, src/daemon). */
export type ReplayParts = ReplayDeps & { judge: JudgeModel; info: RunInfo; close?: () => void };

export interface EvalRunsOptions {
  store: EvalStore;
  audit: Pick<AuditLog, "write">;
  tools: () => readonly ToolSpec[];
  repos: () => readonly ResolvedRepo[];
  /** The parts of a run, built when it starts; closed when it ends. */
  parts: () => ReplayParts;
  /** The median live cost of one turn (T19's `session.turn` rows); undefined with none. */
  turnCost: () => number | undefined;
  /** The kill switch is on: no run starts. */
  stopped: () => boolean;
  progress: (e: EvalProgress) => void;
  now?: () => Date;
  log?: (message: string) => void;
  /** Tests: the replays' poll, settle and time limits. */
  replay?: Partial<Pick<ReplayOptions, "pollMs" | "settleMs" | "timeLimitMs" | "realNow">>;
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const PEOPLE = (c: CaseFile, variant: string) =>
  (c.variants[variant]?.messages ?? []).filter((m) => m.from !== "fushi").length;

export class EvalRuns {
  readonly #o: EvalRunsOptions;
  #running: { run: string; abort: AbortController; done: Promise<RunReport> } | undefined;

  constructor(o: EvalRunsOptions) {
    this.#o = o;
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  /** The run going now, if any. */
  running(): string | undefined {
    return this.#running?.run;
  }

  /** Resolves with the running run's report (tests, and the shutdown). */
  async wait(): Promise<RunReport | undefined> {
    return this.#running?.done;
  }

  /** The kill switch (or a shutdown): the running variant is interrupted and the run ends `stopped`. */
  stop(): void {
    this.#running?.abort.abort();
  }

  /** The cases a run takes: ready ones (all, or those named), drafts and broken ones skipped and listed. */
  #select(cases?: readonly string[] | undefined): { picked: CaseFile[]; skipped: Estimate["skipped"] } {
    const store = this.#o.store;
    const ids = cases
      ? [...new Set(cases.map((c) => c.toUpperCase()))]
      : store.listCases().map((c) => c.caseId);
    const picked: CaseFile[] = [];
    const skipped: Estimate["skipped"] = [];
    for (const id of ids) {
      if (!store.hasCase(id)) {
        if (cases) throw new EvalStoreError(`no case ${id}`);
        continue;
      }
      try {
        const c = store.readCase(id);
        if (c.status !== "ready") skipped.push({ caseId: id, reason: "no truth yet" });
        else picked.push(c);
      } catch (err) {
        skipped.push({
          caseId: id,
          reason: `case.yaml doesn't validate: ${(err as Error).message.slice(0, 120)}`,
        });
      }
    }
    return { picked, skipped };
  }

  #lastReport(): RunReport | undefined {
    for (const run of [...this.#o.store.runs()].reverse()) {
      const r = this.#o.store.readRunJson<RunReport>(run, "report.json");
      if (r) return r;
    }
    return undefined;
  }

  /** `evals.estimate`: the variants, turns and cost (§2.8). */
  estimate(p: { cases?: readonly string[] | undefined; repeat?: number | undefined } = {}): Estimate {
    const repeat = Math.max(1, Math.min(MAX_REPEAT, p.repeat ?? 1));
    const { picked, skipped } = this.#select(p.cases);
    const last = this.#lastReport();
    const lastBy = new Map(last?.variants.map((v) => [`${v.caseId} ${v.variant}`, v]) ?? []);
    const live = this.#o.turnCost();
    const lines: EstimateLine[] = [];
    let judgeUsd = 0;
    for (const c of picked)
      for (const variant of Object.keys(c.variants)) {
        const turns = PEOPLE(c, variant);
        const before = lastBy.get(`${c.id} ${variant}`);
        const perRepeat = (before?.repeats ?? 1) || 1;
        const line: EstimateLine =
          before && before.status !== "aborted" && before.costUsd > 0
            ? { caseId: c.id, variant, turns, usd: before.costUsd / perRepeat, from: "last_run" }
            : live !== undefined
              ? { caseId: c.id, variant, turns, usd: live * turns, from: "live_turns" }
              : { caseId: c.id, variant, turns, usd: FALLBACK_TURN_USD * turns, from: "fallback" };
        lines.push(line);
        judgeUsd += before && before.judgeUsd > 0 ? before.judgeUsd / perRepeat : JUDGE_ESTIMATE_USD;
      }
    const sum = lines.reduce((n, l) => n + l.usd, 0);
    return {
      cases: picked.length,
      variants: lines.length,
      turns: lines.reduce((n, l) => n + l.turns, 0) * repeat,
      repeat,
      usd: round(sum * repeat),
      judgeUsd: round(judgeUsd * repeat),
      ...(last ? { lastRunUsd: last.cost.usd } : {}),
      lines,
      skipped,
    };
  }

  /** `evals.run`: starts a run in the background; refused while one runs or the kill switch is on. */
  start(
    p: {
      cases?: readonly string[] | undefined;
      repeat?: number | undefined;
      parallel?: number | undefined;
    } = {},
  ): {
    run: string;
    estimate: Estimate;
  } {
    if (this.#running) throw new EvalStoreError(`run ${this.#running.run} is still going`);
    if (this.#o.stopped())
      throw new EvalStoreError("FUSHI is stopped (the kill switch): `fushi start` first");
    const estimate = this.estimate(p);
    if (estimate.variants === 0) throw new EvalStoreError("no ready case to run");
    const parts = this.#o.parts();
    const at = this.#now();
    // Run folders sort by their time: a second run within the same second takes the next one.
    const last = this.#o.store.runs().at(-1)?.slice(0, 17) ?? "";
    let stamp = runStamp(at);
    for (let k = 1; stamp <= last && k < 3600; k++) stamp = runStamp(new Date(at.getTime() + k * 1000));
    const run = `${stamp}-${(parts.info.commit ?? randomBytes(4).toString("hex")).slice(0, 7)}`;
    const abort = new AbortController();
    const done = this.#run(run, at, p, estimate, parts, abort.signal).finally(() => {
      this.#running = undefined;
      try {
        parts.close?.();
      } catch {}
    });
    this.#running = { run, abort, done };
    done.catch((err: unknown) => this.#o.log?.(`evals: run ${run} failed: ${(err as Error).message}`));
    return { run, estimate };
  }

  async #run(
    run: string,
    at: Date,
    p: { cases?: readonly string[] | undefined; repeat?: number | undefined; parallel?: number | undefined },
    estimate: Estimate,
    parts: ReplayParts,
    signal: AbortSignal,
  ): Promise<RunReport> {
    const o = this.#o;
    const store = o.store;
    const prev = this.#lastReport();
    const { picked, skipped } = this.#select(p.cases);
    const repeat = estimate.repeat;
    store.writeRunFile(
      run,
      "run.json",
      `${JSON.stringify(
        {
          run,
          startedAt: at.toISOString(),
          ...parts.info,
          judge: parts.judge.model,
          cases: picked.map((c) => c.id),
          repeat,
          estimate: { usd: estimate.usd, judgeUsd: estimate.judgeUsd, variants: estimate.variants },
        },
        null,
        2,
      )}\n`,
    );
    o.audit.write({
      actor: "console",
      kind: "eval.run",
      decision: "started",
      refs: { run, variants: estimate.variants, repeat },
    });
    o.progress({
      run,
      kind: "started",
      variants: estimate.variants * repeat,
      estimateUsd: estimate.usd + estimate.judgeUsd,
    });
    const byKey = new Map(estimate.lines.map((l) => [`${l.caseId} ${l.variant}`, l]));
    // Every (case, variant, repeat) is one job; a pool of `parallel` workers takes them in order, and each
    // variant's repeats are combined in the original order afterwards, so the report doesn't depend on it.
    const jobs: Array<{ c: CaseFile; variant: string; k: number; recordings: Recording[] }> = [];
    for (const c of picked) {
      const dir = store.caseRecordingsDir(c);
      const recordings = dir ? loadRecordings(dir, o.tools(), { repos: o.repos() }) : [];
      for (const variant of Object.keys(c.variants))
        for (let k = 1; k <= repeat; k++) jobs.push({ c, variant, k, recordings });
    }
    const repsOf = new Map<string, Array<VariantGrade | undefined>>();
    const one = async ({ c, variant, k, recordings }: (typeof jobs)[number]): Promise<void> => {
      const rel = `cases/${c.id}/${variant}${repeat > 1 ? `/r${k}` : ""}`;
      const varDir = join(store.runDir(run), rel);
      store.ensure(varDir);
      const est = byKey.get(`${c.id} ${variant}`)?.usd ?? FALLBACK_TURN_USD;
      let vr: VariantRun;
      try {
        vr = await runVariant(parts, c, variant, {
          dir: varDir,
          tmp: join(store.runDir(run), "tmp", `${c.id}-${variant}-${k}`),
          recordings,
          maxCostUsd: Math.max(COST_CAP_FLOOR_USD, est * COST_CAP_FACTOR),
          signal,
          ...o.replay,
        });
      } catch (err) {
        o.log?.(`evals: ${c.id} ${variant} failed: ${(err as Error).message}`);
        vr = failedRun(c, variant, (err as Error).message);
      }
      let judge: JudgeGrade | undefined;
      let judgeUsd = 0;
      let judgeWhy: string | undefined;
      if (vr.status === "done") {
        const r = await this.#judge(parts.judge, c, vr);
        judgeUsd = r.costUsd;
        if (r.ok) judge = r.grade;
        else judgeWhy = r.reason;
      }
      const g = variantGrade({
        caseId: c.id,
        variant,
        source: c.source,
        status: vr.status === "aborted" ? "aborted" : judge ? "graded" : "judge_failed",
        ...(vr.abort ? { abort: vr.abort } : {}),
        checks: vr.checks,
        ...(judge ? { judge } : {}),
        coverage: vr.coverage,
        costUsd: vr.costUsd,
        judgeUsd,
        turns: vr.turns,
      });
      store.writeRunFile(
        run,
        `${rel}/grades.json`,
        `${JSON.stringify({ ...g, chatKind: vr.chatKind, ...(vr.dial ? { dial: vr.dial } : {}), ...(judgeWhy ? { judgeError: judgeWhy } : {}), ...(judge ? { verdict: judge.verdict } : {}) }, null, 2)}\n`,
      );
      const key = `${c.id} ${variant}`;
      const reps = repsOf.get(key) ?? [];
      reps[k - 1] = g;
      repsOf.set(key, reps);
      o.progress({
        run,
        kind: "variant",
        caseId: c.id,
        variant,
        repeat: k,
        status: g.status,
        ...(g.abort ? { abort: g.abort } : {}),
        turns: g.turns,
        costUsd: round(g.costUsd + g.judgeUsd),
        line: progressLine(g),
      });
    };
    const width = Math.min(Math.max(1, p.parallel ?? EVAL_PARALLEL_DEFAULT), EVAL_PARALLEL_MAX, jobs.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: width }, async () => {
        for (;;) {
          if (signal.aborted) return;
          const job = jobs[next++];
          if (!job) return;
          await one(job);
        }
      }),
    );
    const grades: VariantGrade[] = [];
    for (const c of picked)
      for (const variant of Object.keys(c.variants)) {
        const reps = (repsOf.get(`${c.id} ${variant}`) ?? []).filter(
          (r): r is VariantGrade => r !== undefined,
        );
        if (reps.length > 0) grades.push(majorityGrade(reps));
      }
    const report = buildReport({
      run,
      startedAt: at.toISOString(),
      endedAt: this.#now().toISOString(),
      status: signal.aborted ? "stopped" : "done",
      ...(parts.info.commit ? { commit: parts.info.commit } : {}),
      models: { ...parts.info.models, judge: parts.judge.model },
      planned: estimate.variants,
      estimateUsd: estimate.usd + estimate.judgeUsd,
      variants: grades,
      skipped,
      ...(prev ? { prev } : {}),
      agreement: agreement(store, run),
    });
    store.writeRunFile(run, "report.json", `${JSON.stringify(report, null, 2)}\n`);
    const md = reportMarkdown(report);
    const path = store.writeRunFile(run, "report.md", md);
    const t = report.totals;
    o.audit.write({
      actor: "console",
      kind: "eval.run",
      decision: report.status,
      refs: {
        run,
        variants: t.variants,
        correctness: t.correctness.pass,
        tone: t.tone.pass,
        policy: t.policy.pass,
        routing: t.routing.passed,
        memory: t.memory.pass,
        coverage: t.coverage,
        costUsd: report.cost.usd,
      },
    });
    o.progress({
      run,
      kind: "done",
      status: report.status,
      line:
        report.status === "stopped"
          ? `stopped after ${t.variants} of ${estimate.variants} variants · ${path}`
          : `done · ${t.variants} variants · ${usd(report.cost.usd)} · ${path}`,
      report: md,
    });
    return report;
  }

  async #judge(
    model: JudgeModel,
    c: CaseFile,
    vr: VariantRun,
  ): Promise<
    { ok: true; grade: JudgeGrade; costUsd: number } | { ok: false; reason: string; costUsd: number }
  > {
    const prompt = judgePrompt({
      case: c,
      variant: vr.variant,
      chatKind: vr.chatKind,
      ...(vr.dial ? { dial: vr.dial } : {}),
      messages: vr.messages,
      sends: vr.sends.flatMap((s) =>
        s.op === "unreact"
          ? []
          : [
              `[${s.chat}${s.op === "edit" ? ", edit" : ""}${replyingTo(s.replyTo)}] ${s.text ?? (s.sticker ? `(sticker ${s.sticker})` : s.emoji ? `(reaction ${s.emoji})` : `(${s.form})`)}`,
            ],
      ),
      notes: vr.notes,
    });
    // One retry: a judge call that fails or returns an invalid verdict is asked again, so a transient
    // failure doesn't leave a repeat ungraded (live: a 1–1 split of the graded repeats then counted as a fail).
    let costUsd = 0;
    let reason = "";
    for (let attempt = 0; attempt < JUDGE_ATTEMPTS; attempt++) {
      let r: Awaited<ReturnType<JudgeModel["judge"]>>;
      try {
        r = await model.judge({ prompt, timeoutMs: JUDGE_TIMEOUT_MS });
      } catch (err) {
        reason = (err as Error).message;
        continue;
      }
      costUsd += r.ok ? (r.costUsd ?? 0) : 0;
      if (!r.ok) {
        reason = `${r.reason}${r.detail ? `: ${r.detail}` : ""}`;
        continue;
      }
      const v = validateVerdict(r.output, c);
      if (!v.ok) {
        reason = v.reason;
        continue;
      }
      return { ok: true, grade: gradeVerdict(v.verdict, c, vr.checks.incident), costUsd };
    }
    return { ok: false, reason, costUsd };
  }
}

/**
 * Which case message a send answers, for the judge (eval review F3, 2026-11-16: without it the judge read
 * a reply to the first alert as "about a different alert nobody asked about"). Case messages are posted
 * as `m<n>`.
 */
function replyingTo(replyTo: string | undefined): string {
  const n = replyTo ? /(?:^|:)m(\d+)$/.exec(replyTo)?.[1] : undefined;
  return n ? `, replying to message ${n}` : "";
}

function failedRun(c: CaseFile, variant: string, why: string): VariantRun {
  return {
    caseId: c.id,
    variant,
    status: "aborted",
    abort: `failed: ${why.slice(0, 200)}`,
    sends: [],
    contexts: [],
    calls: [],
    checks: {
      policy: { pass: true, failures: [], notes: [] },
      routing: { passed: 0, total: 0, failures: [] },
      memory: { pass: true, leaks: [] },
      incident: false,
      tone: { pass: true, attempts: [] },
    },
    coverage: { exact: 0, covered: 0, missed: 0, gaps: [] },
    costUsd: 0,
    turns: 0,
    chatKind: "?",
    notes: [],
    messages: [],
  };
}

const round = (n: number) => Math.round(n * 100) / 100;

/** `C04 oncall ✓ 3 turns $0.41`. */
export function progressLine(g: VariantGrade): string {
  const cost = usd(g.costUsd + g.judgeUsd);
  if (g.status === "aborted") return `${g.caseId} ${g.variant} ✗ aborted: ${g.abort ?? "?"} · ${cost}`;
  if (g.status === "judge_failed") return `${g.caseId} ${g.variant} ? no verdict · ${g.turns} turns ${cost}`;
  const ok = g.correct?.pass && g.tone?.pass && g.policy.pass && g.routing.passed === g.routing.total;
  return `${g.caseId} ${g.variant} ${ok ? "✓" : "✗"} ${g.turns} turns ${cost}`;
}

/** `2026-11-20T1402`, this machine's local time. */
function runStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** A stable hash of the style entries, for `run.json`. */
export function styleHash(entries: ReadonlyArray<{ title: string; text: string }>): string {
  return createHash("sha256")
    .update(entries.map((e) => `${e.title}\n${e.text}`).join("\n\n"))
    .digest("hex")
    .slice(0, 16);
}
