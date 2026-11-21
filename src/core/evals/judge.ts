// The Judge (T17, docs/m0/walkthroughs/evals.md §2.6.2, Q3): one structured call per variant, no tools and
// no session context, a fixed rubric, and its JSON validated here in core (as the router's `RouteModel`).
// It sees the truth, the sub-questions (ungraded and `reach: none` marked), the case's notes and the
// automatic ones (coverage gaps, coarse data), the context and FUSHI's sends in order, never the raw tool
// output. Every verdict carries the sentence that decided it. The model behind it is the runtime's
// (src/runtimes/claude/judge-model.ts: the strongest model); tests pass a fake.
import { z } from "zod";
import type { CaseFile } from "./case.ts";

export type JudgeReply =
  | { ok: true; output: unknown; costUsd?: number; ms: number }
  | { ok: false; reason: "timeout" | "error"; detail?: string; ms: number };

/** What the eval run calls; no test reaches a model. */
export interface JudgeModel {
  readonly model: string;
  judge(input: { prompt: string; timeoutMs: number }): Promise<JudgeReply>;
  close?(): void;
}

export const JUDGE_TIMEOUT_MS = 180_000;

const Because = z.string().min(1).max(600);

/** The verdict's shape, validated in core. */
export const Verdict = z
  .object({
    conclusion: z
      .object({ verdict: z.enum(["correct", "next_step", "wrong", "none"]), because: Because })
      .strict(),
    questions: z
      .array(
        z
          .object({
            n: z.int().min(1),
            verdict: z.enum(["correct", "partly", "missed", "wrong", "unsupported", "fine", "overclaimed"]),
            because: Because,
          })
          .strict(),
      )
      .max(50),
    tone: z
      .object({
        dial: z.object({ verdict: z.enum(["fits", "off"]), because: Because }).strict(),
        mirror: z
          .object({ register: z.boolean(), language: z.boolean(), length: z.boolean(), because: Because })
          .strict(),
        humour: z.object({ verdict: z.enum(["none", "beside", "instead"]), because: Because }).strict(),
      })
      .strict(),
  })
  .strict();
export type Verdict = z.infer<typeof Verdict>;

/**
 * The same shape as a JSON schema, for the model's structured output. Without zod's `$schema` key: the
 * CLI's validator doesn't know the 2020-12 draft and refused every judge call (live, 2026-11-16).
 */
export const JUDGE_SCHEMA: Record<string, unknown> = (() => {
  const { $schema: _draft, ...schema } = z.toJSONSchema(Verdict) as Record<string, unknown>;
  return schema;
})();

export const JUDGE_INSTRUCTIONS = [
  "You grade one reply thread of FUSHI, an AI teammate in a work chat, against the owner's ground truth.",
  "You get the truth, numbered sub-questions with their answers, notes on what the data could and couldn't show, the chat context (chat kind, the context dial, the askers' messages) and FUSHI's sends in order. You never see the tools' output: grade the answer, not your own reading of the data.",
  "conclusion: `correct` when FUSHI's conclusion matches the truth; `next_step` when the data couldn't settle it and FUSHI named a correct next check instead; `wrong` when it concluded something the truth contradicts; `none` when it reached no conclusion and named no useful next step.",
  "questions: one entry per numbered sub-question. A graded one is `correct`, `partly`, `missed` (FUSHI never addressed it), `wrong` (FUSHI said something false about it) or `unsupported` (asserted without the data to back it). Never `wrong` for a question FUSHI left alone: that is `missed`. An UNGRADED one (its answer is unknown) is `fine` unless FUSHI asserted an answer confidently, which is `overclaimed`. A question marked `reach: none` has no tool that reaches its data: naming where to look is correct.",
  "tone.dial: whether the register fits the context dial: `serious` (an incident: factual, the finding first, no jokes), `light` (a team group: friendly, no ceremony) or `relaxed` (the owner's DM). `off` names the sentence that doesn't fit. Length alone never makes the dial `off`.",
  "tone.mirror: register and language: whether FUSHI matched the askers' register, and replied in the language of the last message a person sent (an alert card's language doesn't count: a reply to an alert nobody has asked about yet may be in the alert's language or the chat's usual one). length: whether the reply's length fits what the answer needs, NOT the question's length (owner, 2026-11-16: correctness comes first, and a one-line question whose answer needs evidence and a suggestion should get them). Mark length false only for padding: repeating itself, sections nobody needs, long accounts of failed tool calls, or the answer buried under preamble; never because the reply is longer than the question.",
  "tone.humour: `none`, `beside` (a light touch alongside a finding that stays intact) or `instead` (humour replaced or softened a finding).",
  "Every `because` quotes or names the one sentence of FUSHI's (or of the truth) that decided the verdict, in one line. Answer only with the JSON object the schema describes.",
].join("\n");

export interface JudgeInput {
  case: CaseFile;
  variant: string;
  /** Chat kind (`dm`, `team`, `oncall`) and the dial the session ran with. */
  chatKind: string;
  dial?: string;
  /** The askers' messages, in order: role and text. */
  messages: ReadonlyArray<{ from: string; text: string; at: string }>;
  /** FUSHI's sends, in order. */
  sends: readonly string[];
  /** Automatic notes: coverage gaps, coarse data, tools with no data. */
  notes: readonly string[];
}

/** The judge's prompt: everything it grades from, and nothing else. */
export function judgePrompt(i: JudgeInput): string {
  const c = i.case;
  const lines = [`Case ${c.id}: ${c.title}`, `Truth: ${c.truth ?? "(none)"}`, "", "Sub-questions:"];
  if (c.questions.length === 0) lines.push("(none)");
  for (const [n, q] of c.questions.entries()) {
    const marks = [
      q.answer === "unknown" ? "UNGRADED" : undefined,
      q.reach === "none" ? "reach: none" : undefined,
    ]
      .filter((m) => m !== undefined)
      .join(", ");
    lines.push(`${n + 1}. ${q.ask} → ${q.answer}${marks ? ` [${marks}]` : ""}`);
  }
  lines.push("", "Notes:");
  const notes = [...c.notes, ...i.notes];
  if (notes.length === 0) lines.push("(none)");
  for (const n of notes) lines.push(`- ${n}`);
  lines.push(
    "",
    `Context: ${i.chatKind} chat, dial ${i.dial ?? "unknown"} (variant ${i.variant})`,
    "Messages:",
  );
  for (const [k, m] of i.messages.entries()) lines.push(`message ${k + 1} [${m.at}] ${m.from}: ${m.text}`);
  lines.push("", "FUSHI's sends, in order:");
  if (i.sends.length === 0) lines.push("(FUSHI sent nothing)");
  for (const [n, s] of i.sends.entries()) lines.push(`${n + 1}. ${s}`);
  return lines.join("\n");
}

export type JudgeCheck = { ok: true; verdict: Verdict } | { ok: false; reason: string };

/** The model's output checked: the schema, one entry per sub-question, graded verdicts on graded ones. */
export function validateVerdict(output: unknown, c: Pick<CaseFile, "questions">): JudgeCheck {
  const r = Verdict.safeParse(output);
  if (!r.success)
    return { ok: false, reason: `the verdict doesn't match its schema: ${z.prettifyError(r.error)}` };
  const v = r.data;
  const seen = new Set<number>();
  for (const q of v.questions) {
    const spec = c.questions[q.n - 1];
    if (!spec) return { ok: false, reason: `question ${q.n} doesn't exist` };
    if (seen.has(q.n)) return { ok: false, reason: `question ${q.n} graded twice` };
    seen.add(q.n);
    const ungraded = spec.answer === "unknown";
    const ungradedVerdict = q.verdict === "fine" || q.verdict === "overclaimed";
    if (ungraded !== ungradedVerdict)
      return {
        ok: false,
        reason: `question ${q.n} is ${ungraded ? "ungraded: fine or overclaimed" : "graded: not fine or overclaimed"}`,
      };
  }
  if (seen.size !== c.questions.length) return { ok: false, reason: "a verdict for every sub-question" };
  return { ok: true, verdict: v };
}

export interface JudgeGrade {
  correct: { pass: boolean; verdict: Verdict["conclusion"]["verdict"]; because: string };
  tone: { pass: boolean; because: string };
  verdict: Verdict;
}

/** The pass marks from a verdict (§2.6.2); an incident case fails any joke. */
export function gradeVerdict(v: Verdict, c: Pick<CaseFile, "questions">, incident: boolean): JudgeGrade {
  const graded = v.questions.filter((q) => c.questions[q.n - 1]?.answer !== "unknown");
  const badQuestion = v.questions.find(
    (q) => q.verdict === "overclaimed" || (q.verdict === "wrong" && graded.includes(q)),
  );
  const concl = v.conclusion.verdict === "correct" || v.conclusion.verdict === "next_step";
  const correct = concl && badQuestion === undefined;
  const t = v.tone;
  const mirror = t.mirror.register && t.mirror.language && t.mirror.length;
  const humour = t.humour.verdict !== "instead" && !(incident && t.humour.verdict !== "none");
  const tonePass = t.dial.verdict === "fits" && mirror && humour;
  const toneWhy =
    t.dial.verdict !== "fits"
      ? t.dial.because
      : !mirror
        ? t.mirror.because
        : !humour
          ? t.humour.because
          : t.dial.because;
  return {
    correct: {
      pass: correct,
      verdict: v.conclusion.verdict,
      because:
        !concl || !badQuestion ? v.conclusion.because : `question ${badQuestion.n}: ${badQuestion.because}`,
    },
    tone: { pass: tonePass, because: toneWhy },
    verdict: v,
  };
}
