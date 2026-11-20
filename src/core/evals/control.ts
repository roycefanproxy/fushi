// T17's console port (docs/m0/walkthroughs/evals.md §1f, §2.8): `evals.list`, `evals.show`, `evals.cause`,
// `evals.delete` and `evals.forget` over the eval store, and phase B's `evals.estimate`, `evals.run`,
// `evals.lint`, `evals.check` and `evals.fill`, for `fushi eval …`.
import { join } from "node:path";
import { error } from "../../../protocol/v1.ts";
import type { AuditLog } from "../audit/index.ts";
import type { ResolvedRepo } from "../config/schema.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import type { EvalControl } from "../protocol/handlers.ts";
import { HandlerError } from "../protocol/server.ts";
import type { EvalCards } from "./cards.ts";
import { CASE_ID } from "./case.ts";
import { agreement, pickRun, recordSpotChecks, spotItems } from "./check.ts";
import { type FillOptions, fillCase } from "./fill.ts";
import { lintCase } from "./lint.ts";
import { agreementLine } from "./report.ts";
import type { EvalRuns } from "./runs.ts";
import { type EvalStore, EvalStoreError } from "./store.ts";

export function evalControl(o: {
  store: EvalStore;
  cards: Pick<EvalCards, "setCause">;
  audit: Pick<AuditLog, "write">;
  recording: () => boolean;
  /** Phase B: runs (fushid wires them; unwired, `evals.run` and `evals.estimate` are unavailable). */
  runs?: EvalRuns;
  tools?: () => readonly ToolSpec[];
  repos?: () => readonly ResolvedRepo[];
  fill?: FillOptions;
  now?: () => Date;
}): EvalControl {
  const { store } = o;
  const notFound = (err: unknown): never => {
    if (err instanceof HandlerError) throw err;
    throw new HandlerError(error("not_found", (err as Error).message.slice(0, 500)));
  };
  const existing = (caseId: string) => {
    if (!CASE_ID.test(caseId) || !store.hasCase(caseId))
      throw new HandlerError(error("not_found", `no case ${caseId}`));
  };
  const runs = (): EvalRuns => {
    if (!o.runs) throw new HandlerError(error("unavailable", "eval runs aren't wired in this fushid"));
    return o.runs;
  };
  /** Store errors as protocol errors: a missing case is `not_found`, the rest `conflict`. */
  const asError = (err: unknown, code: "conflict" | "bad_request" = "conflict"): never => {
    if (err instanceof HandlerError) throw err;
    const m = (err as Error).message.slice(0, 500);
    throw new HandlerError(error(/^no (case|run|report)\b|^no report/.test(m) ? "not_found" : code, m));
  };
  const agreed = (run?: string) => {
    const a = agreement(store, run);
    return { ...a, line: agreementLine(a) };
  };
  return {
    estimate: (p) => {
      try {
        return runs().estimate(p);
      } catch (err) {
        return asError(err);
      }
    },
    run: (p) => {
      try {
        if (!p.yes) return { started: false, estimate: runs().estimate(p) };
        const r = runs().start(p);
        return { started: true, run: r.run, estimate: r.estimate };
      } catch (err) {
        return asError(err);
      }
    },
    lint: (p) => {
      const tools = o.tools?.() ?? [];
      const repos = o.repos?.() ?? [];
      if (p.caseId !== undefined) existing(p.caseId);
      const ids = p.caseId !== undefined ? [p.caseId] : store.listCases().map((c) => c.caseId);
      return { cases: ids.map((id) => lintCase(store, id, tools, repos)) };
    },
    check: (p) => {
      try {
        const run = pickRun(store, p.run);
        if (p.answers && p.answers.length > 0) {
          const recorded = recordSpotChecks(store, run, p.answers, o.now?.() ?? new Date());
          return { run, items: [], recorded, agreement: agreed() };
        }
        return { run, items: spotItems(store, run, p.n ?? 5), agreement: agreed() };
      } catch (err) {
        return asError(err, "bad_request");
      }
    },
    fill: async (p) => {
      existing(p.caseId);
      if (!o.fill) throw new HandlerError(error("unavailable", "fill isn't wired in this fushid"));
      try {
        return await fillCase(o.fill, p.caseId);
      } catch (err) {
        return asError(err);
      }
    },
    list: () => {
      const rec = store.recordings();
      return {
        cases: store.listCases(),
        unsaved: { recordings: rec.length, bytes: rec.reduce((n, f) => n + f.bytes, 0) },
        recording: o.recording(),
      };
    },
    show: (caseId) => {
      existing(caseId);
      try {
        const c = store.readCase(caseId);
        return {
          case: store.summary(caseId),
          questions: c.questions.map((q) => ({ ask: q.ask, answer: q.answer })),
          notes: c.notes,
          messages: Object.entries(c.variants).map(([variant, v]) => ({
            variant,
            count: v.messages.length,
            ...(v.dial ? { dial: v.dial } : {}),
          })),
          path: join(store.casesDir, caseId),
        };
      } catch (err) {
        return notFound(err);
      }
    },
    cause: async (caseId, line) => {
      existing(caseId);
      try {
        await o.cards.setCause(caseId, line, "console");
      } catch (err) {
        if (err instanceof EvalStoreError) notFound(err);
        throw new HandlerError(error("bad_request", (err as Error).message.slice(0, 500)));
      }
      return { case: store.summary(caseId) };
    },
    delete: (p) => {
      try {
        if (p.run !== undefined) {
          store.deleteRun(p.run);
          o.audit.write({
            actor: "console",
            kind: "eval.run_deleted",
            decision: "deleted",
            refs: { run: p.run },
          });
          return { run: p.run, runs: 1 };
        }
        const caseId = p.caseId as string;
        existing(caseId);
        const r = store.deleteCase(caseId);
        o.audit.write({
          actor: "console",
          kind: "eval.case_deleted",
          decision: "deleted",
          refs: { caseId, runs: r.runs },
        });
        return { caseId, runs: r.runs };
      } catch (err) {
        return notFound(err);
      }
    },
    forget: (p) => {
      const before = p.before === undefined ? undefined : new Date(`${p.before}T00:00:00`);
      const r = store.forget(before);
      o.audit.write({
        actor: "console",
        kind: "eval.recordings_pruned",
        decision: "forgotten",
        refs: { files: r.files, bytes: r.bytes, ...(p.before ? { before: p.before } : {}) },
      });
      return r;
    },
  };
}
