// The clean writers' runner (owner decision 2026-12-19, clean writers §1): fushid's side of one writer job,
// the same for every writer profile (./profiles.ts). A job is a profile, the inputs (./inputs.ts), the read
// tools its target needs, and two steps fushid runs on a draft: `check` (fushid's validators, whose answer
// the writer reads and fixes its draft from) and `submit` (the same checks; passed, the draft is the job's
// result). Plus `give_up`, with the writer's reason. Nothing else: no network, no credentials, no way out.
//
// Bounded: `check` and `submit` together run at most `limits.checks` times, so a draft that keeps failing
// ends in a give-up instead of a loop; the run has a wall clock and the runtime caps its turns and spend. The
// job ends on the first accepted submit or give-up (the run is stopped there), and its outcome is fushid's to
// read: the caller decides what the owner and the asking session hear. The writer's own words (a give-up's
// reason) are in `detail`, for the owner only: they may quote the target's source.
import { z } from "zod";
import type { ToolDef, ToolOutput } from "../runtime/port.ts";
import { type WriterInputs, writerPrompt } from "./inputs.ts";
import type { WriterModel, WriterProfile } from "./model.ts";

/** A give-up's reason, at most. */
export const GIVE_UP_MAX_CHARS = 1_500;

/** One of fushid's steps on a draft: its description, its arguments, and its run. */
export interface WriterStep<R> {
  description: string;
  shape: z.ZodRawShape;
  run(args: Record<string, unknown>): Promise<R>;
}

/** What a check answers: whether the draft passed, and fushid's words for the writer. */
export interface CheckResult {
  ok: boolean;
  text: string;
}

/** What a submit answers: passed with the job's result, or the check's words. */
export type SubmitResult<T> = { ok: true; text: string; result: T } | { ok: false; text: string };

export interface WriterJob<T> {
  profile: WriterProfile;
  inputs: WriterInputs;
  /** Read-only tools (the target's source): uncounted. */
  reads: readonly ToolDef[];
  check: WriterStep<CheckResult>;
  submit: WriterStep<SubmitResult<T>>;
}

export type WriterFailure = "gave_up" | "attempts" | "timeout" | "error" | "stopped" | "no_result";

export type WriterOutcome<T> =
  | { ok: true; result: T; checks: number; ms: number; costUsd?: number }
  | {
      ok: false;
      why: WriterFailure;
      /** The writer's own reason (a give-up), or the runtime's error: the owner's only. */
      detail?: string;
      checks: number;
      ms: number;
      costUsd?: number;
    };

/** The step tools' names, the same for every writer. */
export const WRITER_STEPS = { check: "check", submit: "submit", giveUp: "give_up" } as const;

const text = (t: string, isError = false): ToolOutput => ({
  content: [{ type: "text", text: t }],
  ...(isError ? { isError: true } : {}),
});

/**
 * Runs one job on `model`: the prompt from the inputs, the job's tools, the profile's limits. `signal`: the
 * caller's stop (the asking turn stopped).
 */
export async function runWriter<T>(
  model: WriterModel,
  job: WriterJob<T>,
  o: { signal?: AbortSignal; now?: () => number } = {},
): Promise<WriterOutcome<T>> {
  const now = o.now ?? Date.now;
  const started = now();
  const limit = job.profile.limits.checks;
  const ac = new AbortController();
  let checks = 0;
  let result: { value: T } | undefined;
  let gaveUp: string | undefined;
  let timedOut = false;
  const done = () => result !== undefined || gaveUp !== undefined || ac.signal.aborted;
  const over = text("This job is over: stop now, and say nothing more.", true);
  /** Runs a counted step, or says why it doesn't. */
  const counted = async <R extends CheckResult | SubmitResult<T>>(
    step: WriterStep<R>,
    args: Record<string, unknown>,
  ): Promise<{ out: ToolOutput; r?: R }> => {
    if (done()) return { out: over };
    if (checks >= limit)
      return {
        out: text(
          `No checks left: you used all ${limit}. Call \`${WRITER_STEPS.giveUp}\` with what still blocks the draft.`,
          true,
        ),
      };
    checks += 1;
    let r: R;
    try {
      r = await step.run(args);
    } catch {
      return { out: text("FUSHI's check failed on its own side: nothing was checked. Try once more.", true) };
    }
    if (done()) return { out: over };
    const left = limit - checks;
    const tail = r.ok
      ? ""
      : left === 0
        ? `\n\nThat was your last check: call \`${WRITER_STEPS.giveUp}\` with what still blocks the draft.`
        : `\n\n${left} check${left === 1 ? "" : "s"} left.`;
    return { out: text(`${r.text}${tail}`, !r.ok), r };
  };
  const tools: ToolDef[] = [
    ...job.reads,
    {
      name: WRITER_STEPS.check,
      description: job.check.description,
      inputSchema: job.check.shape,
      handler: async (args: Record<string, unknown>) => (await counted(job.check, args)).out,
    },
    {
      name: WRITER_STEPS.submit,
      description: job.submit.description,
      inputSchema: job.submit.shape,
      handler: async (args: Record<string, unknown>) => {
        const { out, r } = await counted(job.submit, args);
        if (r?.ok) {
          result = { value: r.result };
          ac.abort();
          return text("Submitted: FUSHI takes it from here. Stop now, and say nothing more.");
        }
        return out;
      },
    },
    {
      name: WRITER_STEPS.giveUp,
      description:
        "End the job without a result, with the reason in a few plain sentences: what the owner asked that you can't do, or what you'd need from them. FUSHI tells the owner.",
      inputSchema: {
        reason: z.string().min(1).max(GIVE_UP_MAX_CHARS).describe("Why, in a few plain sentences."),
      },
      handler: async (args: Record<string, unknown>) => {
        if (done()) return over;
        gaveUp = String(args.reason ?? "").slice(0, GIVE_UP_MAX_CHARS) || "(no reason given)";
        ac.abort();
        return text("Noted: FUSHI tells the owner. Stop now, and say nothing more.");
      },
    },
  ];
  const stop = () => ac.abort();
  if (o.signal?.aborted) stop();
  else o.signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, job.profile.limits.timeoutMs);
  timer.unref?.();
  let reply: Awaited<ReturnType<WriterModel["write"]>> | undefined;
  try {
    if (!ac.signal.aborted)
      reply = await model.write({
        profile: job.profile,
        prompt: writerPrompt(job.inputs),
        tools,
        signal: ac.signal,
      });
  } catch (err) {
    reply = { ok: false, reason: "error", detail: (err as Error).message, ms: now() - started };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", stop);
    ac.abort();
  }
  const ms = now() - started;
  const cost = reply?.costUsd !== undefined ? { costUsd: reply.costUsd } : {};
  if (result) return { ok: true, result: result.value, checks, ms, ...cost };
  const fail = (why: WriterFailure, detail?: string): WriterOutcome<T> => ({
    ok: false,
    why,
    ...(detail !== undefined ? { detail } : {}),
    checks,
    ms,
    ...cost,
  });
  if (gaveUp !== undefined) return fail("gave_up", gaveUp);
  if (o.signal?.aborted) return fail("stopped");
  if (timedOut) return fail("timeout");
  if (checks >= limit) return fail("attempts");
  if (reply && !reply.ok) return fail(reply.reason === "stopped" ? "stopped" : reply.reason, reply.detail);
  return fail("no_result");
}
