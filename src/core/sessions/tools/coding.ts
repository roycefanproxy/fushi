// Coding sessions' tools (T12): fushid pushes the session's branch, opens its draft MR, and asks the owner
// to run the repo's setup again; the sandbox reaches none of it.
import { z } from "zod";
import { defineTool } from "./define.ts";
import { text } from "./shared.ts";

export const draftMr = defineTool({
  name: "draft_mr",
  uses: (o) => o.draftMr,
  description:
    "Open the draft merge request for your branch once it is pushed: fushid fills the repo, your branch and the target branch, and opens it as a draft through the code host's tool. Give only the title and the description.",
  shape: {
    title: z.string().min(1).max(120).describe("The MR title, e.g. `fix: retry once on timeout`."),
    description: z.string().min(1).max(8000).describe("What changed, why, and the tests that pass."),
  },
  handler: async (args, draftMr) => {
    const r = await draftMr(args);
    return text(r.text, !r.ok);
  },
});

export const pushBranch = defineTool({
  name: "push_branch",
  uses: (o) => o.pushBranch,
  description:
    "Push your branch to the code host: your sandbox can't reach it, so fushid pushes it from your worktree. Commit first. Only your own branch, never a force-push or a delete.",
  shape: {
    tip: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .optional()
      .describe("Leave out: fushid fills it in when the push needs the owner's card."),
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
