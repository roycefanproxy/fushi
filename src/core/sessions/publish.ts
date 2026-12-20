// Publishing cards (safeguards §2.3): under the Rule of Two no outflow gets a card, except from a coding
// session whose reads aren't restricted to its own places (a checkout-layout tree, or a repo marked
// `readsHome` because its toolchain needs the owner's home), and (clean writers step 4, owner decision
// 2026-12-19) from a marked coding session: one that read outside content, or started from a brief a marked
// session suggested. The first holds private data; the second may have been steered. What either sends out
// needs the owner's tap, on a card that for a marked session also names its brief (its ID, goal and scope)
// and, for an MR, the branch and what it carries; the mark is read at each call, never once:
//   push_branch    the card shows the branch's commits, diffstat, new and binary files and large literal
//                  additions; the commit shown is pinned, and only that commit is pushed;
//   draft_mr       the title, the description, and whether it opens as a draft or ready for review;
//   update_mr      what it changes on the session's open MR: the title, the description, draft or ready.
// A push's card pins its commit; an MR card pins the branch's commit it was made at (`tip`) with its text, so
// a new commit or other text needs a new card. A push that also changes a sensitive file or widens the scope
// gets one card for all of it (the starter's `pushCard`).
// `post_to_group` and `topic_add` never get one: a group holds no private data, a clean owner session no
// untrusted content, and a tainted owner session has them refused (./ruleoftwo.ts). The guard (./guard.ts
// `publish`) holds each card call and, once approved, runs exactly the recorded input; the tool handlers then
// take only a call the owner approved (`approvedPublish`, each used once), so a call that bypassed the guard
// publishes nothing.
import { actionHash } from "../approvals/hash.ts";
import { APPROVAL_DETAIL_MAX } from "../approvals/store.ts";
import { DISCARDED_PUSH_TEXT, DISCARDED_TEXT } from "../workspace/review.ts";
import type { MrReview, PushPlan } from "../workspace/starter.ts";
import { PUBLISH_REASON, type PublishHold } from "./guard.ts";
import { mcpName } from "./profiles.ts";

export const PUBLISH_TOOLS = ["push_branch", "draft_mr", "update_mr"] as const;
export type PublishTool = (typeof PUBLISH_TOOLS)[number];

/** The input fields each publish tool's identity covers. */
const FIELDS: Record<PublishTool, readonly string[]> = {
  push_branch: ["tip", "widen", "why"],
  draft_mr: ["title", "description", "draft", "tip"],
  update_mr: ["title", "description", "draft", "tip"],
};

const BY_MCP = new Map(PUBLISH_TOOLS.map((t) => [mcpName(t), t]));

/** The publish tool a call names (`mcp__fushi__push_branch`), or undefined. */
export function publishTool(tool: string): PublishTool | undefined {
  return BY_MCP.get(tool);
}

/** A publish call's identity: the tool and its fields (absent ones left out), as the approval recorded it. */
export function publishKey(tool: PublishTool, input: Record<string, unknown>): string {
  const fields: Record<string, unknown> = {};
  for (const f of FIELDS[tool]) if (input[f] !== undefined) fields[f] = input[f];
  return actionHash({ tool, fields });
}

/** The approved publish calls of one session, each taken once, with their approvals. */
export interface ApprovedPublish {
  approvedPublish?: Map<string, string>;
}

/** Records a call the owner approved (`approvalId`: that approval). */
export function approvePublish(
  l: ApprovedPublish,
  tool: PublishTool,
  input: Record<string, unknown>,
  approvalId = "",
): void {
  l.approvedPublish ??= new Map();
  l.approvedPublish.set(publishKey(tool, input), approvalId);
}

/** Takes an approved call, once per approval: its approval's ID (`""` when not known), or undefined. */
export function takeApproved(
  l: ApprovedPublish,
  tool: PublishTool,
  input: Record<string, unknown>,
): string | undefined {
  const key = publishKey(tool, input);
  const id = l.approvedPublish?.get(key);
  if (id === undefined) return undefined;
  l.approvedPublish?.delete(key);
  return id;
}

/** What a publish tool says when it is called without the owner's approval. */
export const NOT_APPROVED = "this runs only from the owner's card: call the tool again and wait for the tap";

/**
 * What an MR card shows of the branch (clean writers step 4): the branch's commit it is made at, which it
 * pins, and lines naming the branch, what it carries since its base and the brief it came from.
 */
export interface MrContext {
  tip: string;
  lines: string[];
}

/** An MR step's review (clean writers step 5), as its card shows it: fushid's decision on the findings. */
export type ReviewShown = Extract<MrReview, { ok: true }>;

/** A blocked PR step's reason on its card (clean writers step 5): why it blocks, and what each button does. */
export function reviewReason(r: ReviewShown, tool: "draft_mr" | "update_mr" | "push_branch"): string {
  const why =
    r.failed !== undefined
      ? "it couldn't review this change"
      : r.marked !== undefined
        ? "this session read outside content"
        : "a finding is in a sensitive file";
  const open =
    tool === "draft_mr"
      ? "Open anyway opens the PR, with the findings as review notes in its description"
      : tool === "update_mr"
        ? "Change anyway changes the PR, with the findings as review notes in its description"
        : "Push anyway pushes it to the open PR";
  return `FUSHI's independent reviewer blocks this ${tool === "push_branch" ? "push to the open PR" : "PR step"}: ${why}. ${open}; ${r.sendBack !== undefined ? "Send back gives the session the findings to fix, and it tries again; " : `Send back isn't offered: the session was sent back ${r.sendBacksLeft === 0 ? "as often as it may be" : "already"}; `}Discard drops this PR step.`;
}

/** A PR card's review lines (clean writers step 5): its findings first, or, last, that there are none. */
function reviewLines(r: ReviewShown | undefined, where: "first" | "last"): string[] {
  if (!r) return [];
  if (r.card !== undefined) return where === "first" ? [r.card] : [];
  return where === "last" ? [REVIEW_CLEAN_LINE] : [];
}

/** A card's first reason for a marked coding session (clean writers step 4); `source`: what marked it. */
export function markedReason(source: string): string {
  return `This coding session read outside content (${source}), so what it pushes or opens needs your tap: check it against its brief.`;
}

/** The leading reasons of a publish card: the `readsHome` one, the mark's, or both. */
export function publishLead(o: { readsHome: boolean; marked?: string | undefined }): string[] {
  return [
    ...(o.readsHome ? [PUBLISH_REASON] : []),
    ...(o.marked !== undefined ? [markedReason(o.marked)] : []),
  ];
}

/**
 * `draft_mr`'s card: a draft unless the call gives `draft: false`. With its review (clean writers step 5), the
 * card shows the description as fushid sends it (the review notes and the provenance line added), and a step
 * the review blocked gets Open anyway, Send back and Discard.
 */
export function draftMrHold(
  input: Record<string, unknown>,
  ctx?: MrContext,
  review?: ReviewShown,
): PublishHold {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const description = typeof input.description === "string" ? input.description : "";
  if (title === "" || description.trim() === "")
    return { refused: "draft_mr needs a title and a description" };
  if (input.draft !== undefined && typeof input.draft !== "boolean")
    return { refused: "draft_mr's draft is true or false" };
  const ready = input.draft === false;
  const blocked = review?.decision === "blocking";
  return whole(
    {
      input: {
        title: input.title,
        description: input.description,
        ...(input.draft !== undefined ? { draft: input.draft } : {}),
        ...(ctx ? { tip: ctx.tip } : {}),
      },
      shown: {
        title: blocked
          ? `Open this ${ready ? "PR, ready for review" : "draft PR"}? FUSHI's reviewer flagged it`
          : ready
            ? "Open this PR, ready for review?"
            : "Open this draft PR?",
        summary: `${ready ? "PR (ready for review)" : "Draft PR"}: ${oneLine(title, 200)}${blocked ? ` (${findingCount(review)})` : ""}`,
        detail: [
          ...reviewLines(review, "first"),
          `Title: ${title}`,
          `Opens as: ${ready ? "ready for review" : "a draft"}`,
          review
            ? `Description, as it is sent (FUSHI adds ${review.decision === "clean" ? "" : "the review notes and "}the provenance line):\n\n${review.describe(description)}`
            : `Description:\n\n${description}`,
          ...(ctx ? [ctx.lines.join("\n")] : []),
          ...reviewLines(review, "last"),
        ].join("\n\n"),
        run: blocked ? "Open anyway" : "Open",
        ...(blocked ? { review: { sendBack: review.sendBack !== undefined } } : {}),
        ...(review ? { verdict: review.verdict } : {}),
      },
      reasons: [
        ...(blocked ? [reviewReason(review, "draft_mr")] : []),
        "The code host shows the title and the description to everyone who can read the repo.",
        ...(ready ? ["Ready for review: the code host may ask its reviewers for a review now."] : []),
      ],
      ...(blocked ? { answers: reviewAnswers(review) } : {}),
    },
    "draft_mr",
  );
}

/** What a blocked step's session reads on Send back and on Discard. */
function reviewAnswers(r: ReviewShown, push = false): { sendBack?: string; denied: string } {
  return {
    ...(r.sendBack !== undefined ? { sendBack: r.sendBack } : {}),
    denied: push ? DISCARDED_PUSH_TEXT : DISCARDED_TEXT,
  };
}

/** The clean review's line on a card that is there for another reason (the mark, a sensitive file). */
export const REVIEW_CLEAN_LINE =
  "**FUSHI's independent reviewer**, a fresh session that read only the brief and this diff, found nothing the brief doesn't explain.";

/** A blocked step's summary tail: what the reviewer found. */
function findingCount(r: ReviewShown): string {
  return r.failed !== undefined
    ? "the review failed"
    : `${r.findings.length} finding${r.findings.length === 1 ? "" : "s"}`;
}

/** `update_mr`'s card: what it changes on the session's open MR (with its review: as `draftMrHold`). */
export function updateMrHold(
  input: Record<string, unknown>,
  ctx?: MrContext,
  review?: ReviewShown,
): PublishHold {
  const title = typeof input.title === "string" ? input.title.trim() : undefined;
  const description = typeof input.description === "string" ? input.description : undefined;
  if (input.draft !== undefined && typeof input.draft !== "boolean")
    return { refused: "update_mr's draft is true or false" };
  if (title === "" || (description !== undefined && description.trim() === ""))
    return { refused: "update_mr's title and description aren't empty" };
  if (title === undefined && description === undefined && input.draft === undefined)
    return { refused: "update_mr needs at least one of a title, a description or draft" };
  const state =
    input.draft === undefined
      ? undefined
      : input.draft
        ? "Mark it a draft again"
        : "Mark it ready for review";
  const what = [
    ...(title !== undefined ? ["title"] : []),
    ...(description !== undefined ? ["description"] : []),
    ...(state !== undefined ? [input.draft ? "draft" : "ready"] : []),
  ];
  const blocked = review?.decision === "blocking";
  return whole(
    {
      input: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.draft !== undefined ? { draft: input.draft } : {}),
        ...(ctx ? { tip: ctx.tip } : {}),
      },
      shown: {
        title: blocked
          ? "Change this session's PR? FUSHI's reviewer flagged it"
          : "Change this session's PR?",
        summary: `PR change (${what.join(", ")})${title !== undefined ? `: ${oneLine(title, 200)}` : ""}${blocked ? ` (${findingCount(review)})` : ""}`,
        detail: [
          ...reviewLines(review, "first"),
          ...(title !== undefined ? [`Title: ${title}`] : []),
          ...(state !== undefined ? [`${state}.`] : []),
          ...(description !== undefined
            ? [
                review
                  ? `Description, as it is sent (FUSHI adds ${review.decision === "clean" ? "" : "the review notes and "}the provenance line):\n\n${review.describe(description)}`
                  : `Description:\n\n${description}`,
              ]
            : []),
          ...(ctx ? [ctx.lines.join("\n")] : []),
          ...reviewLines(review, "last"),
        ].join("\n\n"),
        run: blocked ? "Change anyway" : "Change",
        ...(blocked ? { review: { sendBack: review.sendBack !== undefined } } : {}),
        ...(review ? { verdict: review.verdict } : {}),
      },
      reasons: [
        ...(blocked ? [reviewReason(review, "update_mr")] : []),
        "The code host shows the title and the description to everyone who can read the repo.",
        ...(input.draft === false
          ? ["Ready for review: the code host may ask its reviewers for a review now."]
          : []),
      ],
      ...(blocked ? { answers: reviewAnswers(review) } : {}),
    },
    "update_mr",
  );
}

/**
 * `push_branch`'s card from the starter's review of the branch (its pinned commit, what it carries, and what
 * it asks), none when the push needs none, or why it is refused.
 */
export function pushHold(p: PushPlan, review?: ReviewShown): PublishHold | undefined {
  if (!p.ok) return { refused: p.text };
  if (!p.card) return undefined;
  // Clean writers step 5: a push to an open PR carries its review (its part is in the plan's detail already).
  const blocked = review?.decision === "blocking";
  return {
    input: { tip: p.tip, ...(p.widen.length > 0 ? { widen: p.widen, why: p.why } : {}) },
    shown: {
      title: p.title,
      summary: `${p.summary}${blocked ? ` (${findingCount(review)})` : ""}`,
      detail: p.detail,
      run: blocked ? "Push anyway" : "Push",
      ...(blocked ? { review: { sendBack: review.sendBack !== undefined } } : {}),
      ...(review ? { verdict: review.verdict } : {}),
    },
    reasons: [
      ...(blocked ? [reviewReason(review, "push_branch")] : []),
      `Only the commit shown (${p.tip.slice(0, 7)}) is pushed: if the branch moves first, the session asks again.`,
      ...p.reasons,
    ],
    ...(blocked ? { answers: reviewAnswers(review, true) } : {}),
    // The `readsHome` reason, and the mark's, lead only a card that is there for them: one card for all.
    lead: publishLead({ readsHome: p.readsHome, marked: p.marked }),
  };
}

/**
 * An MR card's text, at most (clean writers step 4): what the owner approves is shown whole, so a title,
 * description and branch summary past it are refused, never cut on the card.
 */
export const MR_CARD_MAX = APPROVAL_DETAIL_MAX - 200;

/** The hold, or a refusal when its card's text wouldn't show whole. */
function whole(h: Extract<PublishHold, { input: Record<string, unknown> }>, tool: string): PublishHold {
  const n = h.shown.detail.length;
  return n <= MR_CARD_MAX
    ? h
    : {
        refused: `${tool}'s title, description and the branch's summary come to ${n} characters, more than the owner's card shows whole (${MR_CARD_MAX}): shorten the description`,
      };
}

function oneLine(s: string, max: number): string {
  const l = s.replace(/\s+/g, " ").trim();
  return l.length <= max ? l : `${l.slice(0, max - 1)}…`;
}

/**
 * Whether a coding session's `push_branch`, `draft_mr` and `update_mr` need the owner's card: its reads aren't restricted
 * to its own places (safeguards §2.3), because its tree is a checkout-layout worktree or its repo is marked
 * `readsHome`. A clone-layout tree of any other repo reads only its own places, so it holds no private data.
 */
export function publishNeedsCard(
  coding: { layout: "clone" | "checkout"; readsHome?: boolean } | undefined,
): boolean {
  return coding === undefined || coding.layout !== "clone" || coding.readsHome === true;
}

/**
 * Whether a coding session's `push_branch`, `draft_mr` and `update_mr` run only from the owner's card now:
 * its reads aren't restricted (`publishNeedsCard`), or (clean writers step 4) it is marked, by its mark now.
 */
export function publishCardNeeded(
  coding: { layout: "clone" | "checkout"; readsHome?: boolean } | undefined,
  marked: boolean,
): boolean {
  return marked || publishNeedsCard(coding);
}
