// Group sessions' requests to the owner (T10, T12 G1): `ask_owner`, a request beyond the group profile, and
// `brief`, a coding brief; each becomes an approval card in the owner's DM and returns at once.
import { z } from "zod";
import { defineTool } from "./define.ts";
import { ok, refused, text } from "./shared.ts";

export const askOwner = defineTool({
  name: "ask_owner",
  uses: (o) => o.askOwner,
  description:
    "Ask the owner for something the group profile doesn't allow (user-level data, an action, an owner-only tool). It becomes an approval card in the owner's DM naming who asked and why; you are not paused. Tell the asker only that you asked the owner: fushid tells them the outcome, and anything beyond the group profile stays with the owner.",
  shape: {
    request: z.string().min(1).max(1000).describe("Exactly what is asked for."),
    why: z.string().min(1).max(500).describe("Why it is needed."),
    tool: z.string().max(64).optional().describe("An owner-only tool that would do it, by name."),
    input: z.record(z.string(), z.unknown()).optional().describe("That tool's exact arguments."),
  },
  handler: async (args, ask) => {
    const r = ask(args);
    return r.ok
      ? ok(
          `asked the owner (${r.approvalId}). Tell the asker only that you asked the owner; fushid tells them the outcome.`,
        )
      : refused("asked", r.reason);
  },
});

export const brief = defineTool({
  name: "brief",
  uses: (o) => o.brief,
  description:
    "Hand a fix or a reproduction to a coding session. What you send is only a suggestion: FUSHI's brief writer, a fresh session, writes the brief from the owner's own words in this turn (in the owner's DM) and the repo, and the owner approves it on a card; from a group, or a turn the owner typed nothing in, the owner gets your suggestion on a card and their reply has it written. Only `repo` is needed. Tell the asker only that you asked the owner.",
  shape: {
    repo: z.string().max(64).describe("A repo registry id that allows coding."),
    goal: z.enum(["fix", "reproduce"]).optional().describe("`fix` or `reproduce`."),
    base: z
      .string()
      .max(200)
      .optional()
      .describe("A deployed commit hash, if a pack provides one, else the repo's default branch."),
    evidence: z.array(z.string().max(500)).max(10).optional().describe("The findings, each with its link."),
    suspectedLocation: z.string().max(300).optional().describe("`file:line@commit`."),
    task: z.string().max(2000).optional().describe("What to change, in a few sentences."),
    scope: z
      .array(z.string().max(200))
      .max(20)
      .optional()
      .describe(
        "The path globs you think the change needs (`src/pay/**`): the coding session can push changes only inside the brief's scope.",
      ),
    acceptanceTests: z
      .string()
      .max(2000)
      .optional()
      .describe("The commands that show it is done; they run once, before the push."),
    topic: z.string().max(100).optional().describe("The topic id the coding session reports to."),
  },
  handler: async (args, brief) => {
    const r = await brief(args);
    return r.ok
      ? ok(
          r.suggested
            ? `the owner has your suggestion on a card (${r.approvalId}); their reply has FUSHI's brief writer write the brief. Tell the asker only that you asked the owner.`
            : `FUSHI's brief writer wrote the brief; the owner approves it on its card (${r.approvalId}). Tell the asker only that you asked the owner.`,
        )
      : text(`brief not sent: ${r.reason}`, true);
  },
});
