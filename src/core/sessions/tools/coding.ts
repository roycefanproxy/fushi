// Coding sessions' tools (T12): fushid pushes the session's branch, opens its MR (a draft or ready for
// review), changes that MR's title, description or draft state, and asks the owner to run the repo's setup
// again; the sandbox reaches none of it.
import { z } from "zod";
import { defineTool } from "./define.ts";
import { text } from "./shared.ts";

const TITLE = z.string().min(1).max(120);
const DESCRIPTION = z.string().min(1).max(8000);
/** The branch's commit an MR card was made at (clean writers step 4): fushid's to fill in, never the session's. */
const TIP = z
  .string()
  .regex(/^[0-9a-f]{40}$/)
  .optional()
  .describe("Leave out: fushid fills it in when the call needs the owner's card.");

export const draftMr = defineTool({
  name: "draft_mr",
  uses: (o) => o.draftMr,
  description:
    "Open the merge request for your branch once it is pushed: fushid fills the repo, your branch and the target branch, and opens it through the code host's tool, as a draft unless you give `draft: false` (ready for review). Give the title and the description. Change it later with update_mr.",
  shape: {
    title: TITLE.describe("The MR title, e.g. `fix: retry once on timeout`."),
    description: DESCRIPTION.describe("What changed, why, and the tests that pass."),
    draft: z
      .boolean()
      .optional()
      .describe("false opens it ready for review; true or left out opens a draft."),
    tip: TIP,
  },
  handler: async (args, draftMr) => {
    const r = await draftMr(args as { title: string; description: string; draft?: boolean; tip?: string });
    return text(r.text, !r.ok);
  },
});

export const updateMr = defineTool({
  name: "update_mr",
  uses: (o) => o.updateMr,
  description:
    "Change your open merge request (the one draft_mr opened for your branch; fushid fills it in, you can't name another): its title, its description, or draft ↔ ready for review. Give at least one; the rest stays as it is. New commits reach it with push_branch, not this.",
  shape: {
    title: TITLE.optional().describe("The new title."),
    description: DESCRIPTION.optional().describe("The new description, in full (it replaces the old one)."),
    draft: z.boolean().optional().describe("false marks it ready for review; true marks it a draft again."),
    tip: TIP,
  },
  handler: async (args, updateMr) => {
    if (args.title === undefined && args.description === undefined && args.draft === undefined)
      return text("update_mr needs at least one of a title, a description or draft.", true);
    // Only these fields: the MR is the one fushid recorded, so nothing else the call carries goes on.
    const r = await updateMr({
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.draft !== undefined ? { draft: args.draft } : {}),
      ...(args.tip !== undefined ? { tip: args.tip } : {}),
    });
    return text(r.text, !r.ok);
  },
});

export const pushBranch = defineTool({
  name: "push_branch",
  uses: (o) => o.pushBranch,
  description:
    "Push your branch to the code host: your sandbox can't reach it, so fushid pushes it from your worktree. Commit first. Only your own branch, never a force-push or a delete, and only within your brief's scope: a push changing a path outside it is refused, naming the paths. To need one, ask the owner to widen the scope: `widen` (the globs to add) and `why`; their tap on that card adds them and pushes. A push changing a sensitive file (dependency manifests and lock files, CI and build config, auth and secrets code, agent instruction files) waits for the owner's card with its full diff.",
  shape: {
    tip: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .optional()
      .describe("Leave out: fushid fills it in when the push needs the owner's card."),
    widen: z
      .array(z.string().min(1).max(200))
      .min(1)
      .max(20)
      .optional()
      .describe(
        "Path globs to add to your brief's scope, on the owner's tap (`docs/retry.md`, `test/pay/**`).",
      ),
    why: z.string().min(1).max(500).optional().describe("With `widen`: why the change needs those paths."),
  },
  handler: async (args, pushBranch) => {
    const r = await pushBranch(args);
    return text(r.text, !r.ok);
  },
});

export const requestSetup = defineTool({
  name: "request_setup",
  uses: (o) => o.requestSetup,
  description:
    "Ask the owner to run the repo's setup steps again, after you changed dependency files (manifests, lockfiles). fushid posts a card naming the changed files; it runs only on the owner's tap and tells you when it ran.",
  shape: {},
  handler: async (_args, requestSetup) => {
    const r = await requestSetup();
    return text(r.text, !r.ok);
  },
});
