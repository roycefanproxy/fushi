// Coding briefs (§10 Handoff to coding; T10 approves them, T12 starts the coding session). A brief becomes a
// `brief` approval: fushid keeps only the brief's fields, refuses one over a field's length limit, checks
// the repo allows coding, and hashes the whole brief. The owner approves or denies it on the card, or replies
// to the card with changes: `field: value` lines parsed here, never by a model, which make a new brief with a
// new hash and a new card.
//
// Clean writers, step 3 (owner decision 2026-12-19): every brief is written by FUSHI's brief writer
// (./brief-writer.ts), a fresh session that reads only the owner's own typed words, the repo's source and its
// agent docs, and it declares its goal, its scope (`paths`: the path globs its coding session may change,
// src/core/workspace/scope.ts) and its acceptance tests. A chat session's `brief` call is only a suggestion
// (`BriefSuggestion`). A brief from before scopes has no `paths`: its session's scope is the whole repo.
import { z } from "zod";
import type { ResolvedRepo } from "../config/schema.ts";
import { globProblem, SCOPE_LIMITS } from "../workspace/scope.ts";

export interface Brief {
  goal: "fix" | "reproduce";
  repoId: string;
  /** A deployed commit, if a pack provides one, else the repo's default branch. */
  base: string;
  /** Links to findings in the topic log. */
  evidence: string[];
  /** `file:line@commit`. */
  suspectedLocation?: string;
  /** What to change, in words (the card's and the session's `task:`). */
  scope: string;
  /**
   * The brief's scope: the path globs its coding session may change (the card's `scope:`; clean writers
   * step 3). Absent only in a brief from before scopes, whose session's scope is the whole repo.
   */
  paths?: string[];
  acceptanceTests: string;
  topicId?: string;
}

/** What FUSHI's brief writer worked from (clean writers step 3): the card shows it. */
export interface BriefProvenance {
  /** The owner's own typed words it read. */
  owner: string[];
  /** The chat session's suggestion it was given, as text. */
  suggestion?: string;
  /** That session had read outside content. */
  untrusted: boolean;
}

/** The recorded action of a `brief` approval: the hash covers every field. */
export interface BriefAction {
  kind: "brief";
  brief: Brief;
  /** Written by FUSHI's brief writer (every new brief; absent: the owner's own change, or a brief from before). */
  writer?: BriefProvenance;
}

/**
 * A chat session's `brief` that had no owner's words to be written from (a group's, or a DM turn the owner
 * typed nothing in): a card in the owner's DM, and the owner's own typed reply to it sends it through the brief
 * writer (clean writers step 3). Approving it starts nothing. It is recorded as a tool call with its card's
 * text (`publish`), a shape every release reads: a release from before suggestions shows it and, approved,
 * starts nothing either (independent review: an unknown action kind broke the previous release's reads).
 */
export interface BriefSuggestionFields {
  repoId: string;
  /** The session's suggestion, as text (`renderSuggestion`). */
  suggestion: string;
  /** The suggesting session had read outside content (a group's always counts). */
  untrusted: boolean;
  /** The suggesting session's own topic, when it named it. */
  topicId?: string;
}

/** The tool name a suggestion's recorded action carries. */
export const BRIEF_SUGGESTION_TOOL = "mcp__fushi__brief";
/** Its card's kind (`publish.kind`). */
export const BRIEF_SUGGESTION_KIND = "brief_suggestion";

/** A suggestion's fields, when `act` (an approval's recorded action) is one; else undefined. */
export function suggestionOf(act: unknown): BriefSuggestionFields | undefined {
  const a = act as
    | { kind?: unknown; tool?: unknown; input?: unknown; publish?: { kind?: unknown } }
    | undefined;
  if (
    a?.kind !== "tool_call" ||
    a.tool !== BRIEF_SUGGESTION_TOOL ||
    a.publish?.kind !== BRIEF_SUGGESTION_KIND
  )
    return undefined;
  const i = a.input as Partial<BriefSuggestionFields> | undefined;
  if (typeof i?.repoId !== "string" || typeof i.suggestion !== "string" || typeof i.untrusted !== "boolean")
    return undefined;
  return {
    repoId: i.repoId,
    suggestion: i.suggestion,
    untrusted: i.untrusted,
    ...(typeof i.topicId === "string" ? { topicId: i.topicId } : {}),
  };
}

export const BRIEF_LIMITS = {
  base: 200,
  evidence: 10,
  evidenceItem: 500,
  suspectedLocation: 300,
  scope: 2000,
  paths: SCOPE_LIMITS.globs,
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

/** A brief's scope: path globs, each checked, each once. */
export const ScopeGlobs = z
  .array(z.string().trim())
  .min(1)
  .max(BRIEF_LIMITS.paths)
  .superRefine((gs, ctx) => {
    for (const g of gs) {
      const why = globProblem(g);
      if (why) ctx.addIssue({ code: "custom", message: `${JSON.stringify(g.slice(0, 80))}: ${why}` });
    }
    if (new Set(gs).size !== gs.length) ctx.addIssue({ code: "custom", message: "each glob once" });
  });

/** A whole brief, as the brief writer submits it and the owner's changes make it; other fields are dropped. */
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
    .describe("The findings, each with its link."),
  suspectedLocation: oneLine(BRIEF_LIMITS.suspectedLocation)
    .optional()
    .describe("Where the fault probably is: `file:line@commit`."),
  task: z.string().trim().min(1).max(BRIEF_LIMITS.scope).describe("What to change, in a few sentences."),
  scope: ScopeGlobs.describe(
    "The path globs the coding session may change, relative to the repo's root (`src/pay/**`, `test/pay/retry_test.go`): `*` within a name, `**` any folders, a folder named in full covers what's in it. As narrow as the task needs.",
  ),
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

/**
 * What a chat session's `brief` call may send (clean writers step 3): a suggestion for FUSHI's brief writer,
 * never a brief. Only the repo is needed; every other field is the session's idea, data for the writer.
 */
export const BriefSuggestion = z.object({
  repo: z.string().min(1).max(64).describe("A repo registry id that allows coding."),
  goal: z.enum(["fix", "reproduce"]).optional().describe("`fix` or `reproduce`."),
  base: z
    .string()
    .trim()
    .max(BRIEF_LIMITS.base)
    .optional()
    .describe("A deployed commit, or the default branch."),
  evidence: z
    .array(z.string().trim().max(BRIEF_LIMITS.evidenceItem))
    .max(BRIEF_LIMITS.evidence)
    .optional()
    .describe("The findings, each with its link."),
  suspectedLocation: z
    .string()
    .trim()
    .max(BRIEF_LIMITS.suspectedLocation)
    .optional()
    .describe("`file:line@commit`."),
  task: z.string().trim().max(BRIEF_LIMITS.scope).optional().describe("What to change."),
  scope: z
    .array(z.string().trim().max(SCOPE_LIMITS.glob))
    .max(BRIEF_LIMITS.paths)
    .optional()
    .describe("The path globs you think it needs."),
  acceptanceTests: z
    .string()
    .trim()
    .max(BRIEF_LIMITS.acceptanceTests)
    .optional()
    .describe("The commands that show it is done."),
  topic: z
    .string()
    .trim()
    .max(BRIEF_LIMITS.topicId)
    .optional()
    .describe("Your topic's id, for the coding session's notes."),
});
export type BriefSuggestion = z.infer<typeof BriefSuggestion>;

/** A suggestion as the brief writer and the owner's card read it: one `field: value` line each. */
export function renderSuggestion(s: BriefSuggestion): string {
  const lines = [`repo: ${s.repo}`];
  if (s.goal) lines.push(`goal: ${s.goal}`);
  if (s.base) lines.push(`base: ${s.base}`);
  for (const e of s.evidence ?? []) lines.push(`evidence: ${e}`);
  if (s.suspectedLocation) lines.push(`location: ${s.suspectedLocation}`);
  if (s.task) lines.push(`task: ${s.task}`);
  if (s.scope && s.scope.length > 0) lines.push(`scope: ${s.scope.join(", ")}`);
  if (s.acceptanceTests) lines.push(`tests: ${s.acceptanceTests}`);
  if (s.topic) lines.push(`topic: ${s.topic}`);
  return lines.join("\n");
}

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
    scope: b.task,
    paths: b.scope,
    acceptanceTests: b.acceptanceTests,
  };
  if (b.suspectedLocation !== undefined) brief.suspectedLocation = b.suspectedLocation;
  if (b.topic !== undefined) brief.topicId = b.topic;
  return { ok: true, brief };
}

/** What a brief from before scopes shows as its scope. */
export const WHOLE_REPO_SCOPE = "** (the whole repo: this brief is from before briefs named a scope)";

/** The brief as the card, the console and its coding session show it: every field, in a fixed order. */
export function renderBrief(b: Brief): string {
  // The goal, the scope and the tests first (clean writers step 3): what the owner checks before anything else.
  const lines = [
    `goal: ${b.goal}`,
    `repo: ${b.repoId}`,
    `scope: ${b.paths ? b.paths.join(", ") : WHOLE_REPO_SCOPE}`,
    `task: ${b.scope}`,
    `tests: ${b.acceptanceTests}`,
    `base: ${b.base}`,
  ];
  for (const e of b.evidence) lines.push(`evidence: ${e}`);
  if (b.suspectedLocation) lines.push(`location: ${b.suspectedLocation}`);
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
  task: "task",
  scope: "scope",
  tests: "acceptanceTests",
  "acceptance tests": "acceptanceTests",
  topic: "topic",
};

export const CHANGE_HELP =
  "Reply to the brief's card with one `field: value` line per change (goal, repo, base, evidence, location, task, scope, tests, topic); `evidence:` lines replace the whole list, `scope:` is the path globs it may change, separated by commas or spaces (it replaces the list), and a line without a field continues the one before.";

/** Globs as the owner types them on a `scope:` line: separated by commas or spaces. */
const globsOf = (v: string): string[] => v.split(/[\s,]+/).filter((g) => g !== "");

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
    task: b.scope,
    // A brief from before scopes has none: the owner's `scope:` line gives it one.
    scope: b.paths ? [...b.paths] : [],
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
      if (last === "scope") {
        next.scope = [...(next.scope as string[]), ...globsOf(line)];
        continue;
      }
      if (last === "task" || last === "acceptanceTests") {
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
    } else if (field === "scope") next.scope = globsOf(value);
    else next[field] = value;
    changed.add(field === "suspectedLocation" ? "location" : field === "acceptanceTests" ? "tests" : field);
    last = field;
  }
  if (evidence !== undefined) next.evidence = evidence;
  if (changed.size === 0) return { ok: false, reason: CHANGE_HELP };
  const r = parseBrief(next, repos, topicExists);
  return r.ok ? { ok: true, brief: r.brief, changed: [...changed] } : r;
}
