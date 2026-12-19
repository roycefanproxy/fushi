// Publishing cards (safeguards §2.3): under the Rule of Two no outflow gets a card, except from a coding
// session whose reads aren't restricted to its own places (a checkout-layout tree, or a repo marked
// `readsHome` because its toolchain needs the owner's home). Such a session holds private data, so what it
// sends out needs the owner's tap:
//   push_branch    the card shows the branch's commits, diffstat, new and binary files and large literal
//                  additions; the commit shown is pinned, and only that commit is pushed;
//   draft_mr       the title, the description, and whether it opens as a draft or ready for review;
//   update_mr      what it changes on the session's open MR: the title, the description, draft or ready.
// `post_to_group` and `topic_add` never get one: a group holds no private data, a clean owner session no
// untrusted content, and a tainted owner session has them refused (./ruleoftwo.ts). The guard (./guard.ts
// `publish`) holds each card call and, once approved, runs exactly the recorded input; the tool handlers then
// take only a call the owner approved (`approvedPublish`, each used once), so a call that bypassed the guard
// publishes nothing.
import { actionHash } from "../approvals/hash.ts";
import type { PushPlan } from "../workspace/starter.ts";
import { PUBLISH_REASON, type PublishHold } from "./guard.ts";
import { mcpName } from "./profiles.ts";

export const PUBLISH_TOOLS = ["push_branch", "draft_mr", "update_mr"] as const;
export type PublishTool = (typeof PUBLISH_TOOLS)[number];

/** The input fields each publish tool's identity covers. */
const FIELDS: Record<PublishTool, readonly string[]> = {
  push_branch: ["tip", "widen", "why"],
  draft_mr: ["title", "description", "draft"],
  update_mr: ["title", "description", "draft"],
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

/** `draft_mr`'s card: a draft unless the call gives `draft: false`. */
export function draftMrHold(input: Record<string, unknown>): PublishHold {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const description = typeof input.description === "string" ? input.description : "";
  if (title === "" || description.trim() === "")
    return { refused: "draft_mr needs a title and a description" };
  if (input.draft !== undefined && typeof input.draft !== "boolean")
    return { refused: "draft_mr's draft is true or false" };
  const ready = input.draft === false;
  return {
    input: {
      title: input.title,
      description: input.description,
      ...(input.draft !== undefined ? { draft: input.draft } : {}),
    },
    shown: {
      title: ready ? "Open this PR, ready for review?" : "Open this draft PR?",
      summary: `${ready ? "PR (ready for review)" : "Draft PR"}: ${oneLine(title, 200)}`,
      detail: `Title: ${title}\n\n${description}`,
      run: "Open",
    },
    reasons: [
      "The code host shows the title and the description to everyone who can read the repo.",
      ...(ready ? ["Ready for review: the code host may ask its reviewers for a review now."] : []),
    ],
  };
}

/** `update_mr`'s card: what it changes on the session's open MR. */
export function updateMrHold(input: Record<string, unknown>): PublishHold {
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
  return {
    input: {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.draft !== undefined ? { draft: input.draft } : {}),
    },
    shown: {
      title: "Change this session's PR?",
      summary: `PR change (${what.join(", ")})${title !== undefined ? `: ${oneLine(title, 200)}` : ""}`,
      detail: [
        ...(title !== undefined ? [`Title: ${title}`] : []),
        ...(state !== undefined ? [`${state}.`] : []),
        ...(description !== undefined ? [`Description:\n\n${description}`] : []),
      ].join("\n\n"),
      run: "Change",
    },
    reasons: [
      "The code host shows the title and the description to everyone who can read the repo.",
      ...(input.draft === false
        ? ["Ready for review: the code host may ask its reviewers for a review now."]
        : []),
    ],
  };
}

/**
 * `push_branch`'s card from the starter's review of the branch (its pinned commit, what it carries, and what
 * it asks), none when the push needs none, or why it is refused.
 */
export function pushHold(p: PushPlan): PublishHold | undefined {
  if (!p.ok) return { refused: p.text };
  if (!p.card) return undefined;
  return {
    input: { tip: p.tip, ...(p.widen.length > 0 ? { widen: p.widen, why: p.why } : {}) },
    shown: { title: p.title, summary: p.summary, detail: p.detail, run: "Push" },
    reasons: [
      `Only the commit shown (${p.tip.slice(0, 7)}) is pushed: if the branch moves first, the session asks again.`,
      ...p.reasons,
    ],
    // The `readsHome` reason leads only a card that is there for it.
    lead: p.readsHome ? [PUBLISH_REASON] : [],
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
