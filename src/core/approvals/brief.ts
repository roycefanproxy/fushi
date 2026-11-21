// Coding briefs (§10 Handoff to coding; T10 approves them, T12 starts the coding session). A brief from a
// group becomes a `brief` approval: fushid keeps only the brief's fields, refuses one over a field's
// length limit (the session drafts it again), checks the repo allows coding, and hashes the whole brief.
// The owner approves or denies it on the card, or replies to the card with changes: `field: value` lines
// parsed here, never by a model, which make a new brief with a new hash and a new card.
import { z } from "zod";
import type { ResolvedRepo } from "../config/schema.ts";

export interface Brief {
  goal: "fix" | "reproduce";
  repoId: string;
  /** A deployed commit, if a pack provides one, else the repo's default branch. */
  base: string;
  /** Links to findings in the topic log. */
  evidence: string[];
  /** `file:line@commit`. */
  suspectedLocation?: string;
  scope: string;
  acceptanceTests: string;
  topicId?: string;
}

/** The recorded action of a `brief` approval: the hash covers every field. */
export interface BriefAction {
  kind: "brief";
  brief: Brief;
}

export const BRIEF_LIMITS = {
  base: 200,
  evidence: 10,
  evidenceItem: 500,
  suspectedLocation: 300,
  scope: 2000,
  acceptanceTests: 2000,
  topicId: 100,
} as const;

const oneLine = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !/[\r\n]/.test(s), "one line");

/** What a session may send; fields outside it are dropped (zod strips unknown keys). */
export const BriefInput = z.object({
  goal: z.enum(["fix", "reproduce"]).describe("`fix` or `reproduce`."),
  repo: z.string().min(1).max(64).describe("A repo registry id that allows coding."),
  base: oneLine(BRIEF_LIMITS.base).describe(
    "A deployed commit hash, if a pack provides one, else the repo's default branch.",
  ),
  evidence: z
    .array(oneLine(BRIEF_LIMITS.evidenceItem))
    .max(BRIEF_LIMITS.evidence)
    .default([])
    .describe("Links to the findings in the topic log."),
  suspectedLocation: oneLine(BRIEF_LIMITS.suspectedLocation)
    .optional()
    .describe("Where the fault probably is: `file:line@commit`."),
  scope: z.string().trim().min(1).max(BRIEF_LIMITS.scope).describe("What to change."),
  acceptanceTests: z
    .string()
    .trim()
    .min(1)
    .max(BRIEF_LIMITS.acceptanceTests)
    .describe(
      "The commands that show it is done; they run once, before the push. Per commit only seconds-long checks (typecheck, lint, the tests that load the change); never the full suite per commit or step.",
    ),
  topic: oneLine(BRIEF_LIMITS.topicId).optional().describe("The topic id the coding session writes back to."),
});
export type BriefInput = z.input<typeof BriefInput>;

const COMMIT = /^[0-9a-f]{7,40}$/;
const LOCATION = /^[^\s:@]+:\d+(?:-\d+)?@[0-9a-f]{7,40}$/;

export type BriefCheck = { ok: true; brief: Brief } | { ok: false; reason: string };

/** Checks a drafted brief: its fields and limits, a repo that allows coding, a base and a location that parse. */
export function parseBrief(
  raw: unknown,
  repos: readonly ResolvedRepo[],
  topicExists: (id: string) => boolean,
): BriefCheck {
  const r = BriefInput.safeParse(raw);
  if (!r.success) {
    const first = r.error.issues[0];
    return { ok: false, reason: `${first?.path.join(".") || "brief"}: ${first?.message ?? "invalid"}` };
  }
  const b = r.data;
  const repo = repos.find((x) => x.id === b.repo);
  if (!repo) return { ok: false, reason: `repo: no repo ${b.repo} in the repo registry` };
  if (repo.allow !== "code") return { ok: false, reason: `repo: ${b.repo} allows reading code only` };
  if (!COMMIT.test(b.base) && b.base !== repo.defaultBranch)
    return {
      ok: false,
      reason: `base: a full commit hash (a deployed one, if a pack provides it) or the repo's default branch (${repo.defaultBranch})`,
    };
  if (b.suspectedLocation !== undefined && !LOCATION.test(b.suspectedLocation))
    return { ok: false, reason: "suspectedLocation: file:line@commit" };
  if (b.topic !== undefined && !topicExists(b.topic))
    return { ok: false, reason: `topic: no topic ${b.topic}` };
  const brief: Brief = {
    goal: b.goal,
    repoId: b.repo,
    base: b.base,
    evidence: b.evidence,
    scope: b.scope,
    acceptanceTests: b.acceptanceTests,
  };
  if (b.suspectedLocation !== undefined) brief.suspectedLocation = b.suspectedLocation;
  if (b.topic !== undefined) brief.topicId = b.topic;
  return { ok: true, brief };
}

/** The brief as the card and the console show it: every field, in a fixed order. */
export function renderBrief(b: Brief): string {
  const lines = [`goal: ${b.goal}`, `repo: ${b.repoId}`, `base: ${b.base}`];
  for (const e of b.evidence) lines.push(`evidence: ${e}`);
  if (b.suspectedLocation) lines.push(`location: ${b.suspectedLocation}`);
  lines.push(`scope: ${b.scope}`, `tests: ${b.acceptanceTests}`);
  if (b.topicId) lines.push(`topic: ${b.topicId}`);
  return lines.join("\n");
}

const FIELDS: Record<string, keyof BriefInput> = {
  goal: "goal",
  repo: "repo",
  base: "base",
  evidence: "evidence",
  location: "suspectedLocation",
  "suspected location": "suspectedLocation",
  scope: "scope",
  tests: "acceptanceTests",
  "acceptance tests": "acceptanceTests",
  topic: "topic",
};

export const CHANGE_HELP =
  "Reply to the brief's card with one `field: value` line per change (goal, repo, base, evidence, location, scope, tests, topic); `evidence:` lines replace the whole list, and a line without a field continues the one before.";

export type BriefChange = { ok: true; brief: Brief; changed: string[] } | { ok: false; reason: string };

/** The owner's reply to a brief's card, as `field: value` lines, applied to `b` and checked again. */
export function changeBrief(
  b: Brief,
  text: string,
  repos: readonly ResolvedRepo[],
  topicExists: (id: string) => boolean,
): BriefChange {
  const next: Record<string, unknown> = {
    goal: b.goal,
    repo: b.repoId,
    base: b.base,
    evidence: [...b.evidence],
    scope: b.scope,
    acceptanceTests: b.acceptanceTests,
    ...(b.suspectedLocation ? { suspectedLocation: b.suspectedLocation } : {}),
    ...(b.topicId ? { topic: b.topicId } : {}),
  };
  const changed = new Set<string>();
  let evidence: string[] | undefined;
  let last: keyof BriefInput | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (line.trim() === "") continue;
    const m = /^\s*([A-Za-z][A-Za-z ]{0,20}?)\s*:\s*(.*)$/.exec(line);
    const field = m ? FIELDS[(m[1] ?? "").toLowerCase()] : undefined;
    if (!m || !field) {
      if (last === "scope" || last === "acceptanceTests") {
        next[last] = `${String(next[last] ?? "")}\n${line}`;
        continue;
      }
      return { ok: false, reason: `"${line.slice(0, 60)}" is not a change. ${CHANGE_HELP}` };
    }
    const value = (m[2] ?? "").trim();
    if (field === "evidence") {
      evidence = [...(evidence ?? []), ...(value ? [value] : [])];
    } else if (value === "" && (field === "suspectedLocation" || field === "topic")) {
      delete next[field];
    } else next[field] = value;
    changed.add(field === "suspectedLocation" ? "location" : field === "acceptanceTests" ? "tests" : field);
    last = field;
  }
  if (evidence !== undefined) next.evidence = evidence;
  if (changed.size === 0) return { ok: false, reason: CHANGE_HELP };
  const r = parseBrief(next, repos, topicExists);
  return r.ok ? { ok: true, brief: r.brief, changed: [...changed] } : r;
}
