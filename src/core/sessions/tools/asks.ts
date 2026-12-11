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
    "Draft a coding brief for a fix or a reproduction: the owner approves it (or changes it) on a card in the owner's DM, then fushid starts a separate coding session from exactly that brief. Tell the asker only that you asked the owner.",
  shape: {
    goal: z.enum(["fix", "reproduce"]).describe("`fix` or `reproduce`."),
    repo: z.string().max(64).describe("A repo registry id that allows coding."),
    base: z
      .string()
      .max(200)
      .describe("A deployed commit hash, if a pack provides one, else the repo's default branch."),
    evidence: z.array(z.string().max(500)).max(10).optional().describe("Links to the findings."),
    suspectedLocation: z.string().max(300).optional().describe("`file:line@commit`."),
    scope: z.string().max(2000).describe("What to change."),
    acceptanceTests: z
      .string()
      .max(2000)
      .describe(
        "The commands that show it is done; they run once, before the push. Per commit only seconds-long checks (typecheck, lint, the tests that load the change); never the full suite per commit or step.",
      ),
    topic: z.string().max(100).optional().describe("The topic id the coding session reports to."),
  },
  handler: async (args, brief) => {
    const r = brief(args);
    return r.ok
      ? ok(
          `asked the owner to approve the brief (${r.approvalId}). Tell the asker only that you asked the owner.`,
        )
      : text(`brief not sent: ${r.reason}`, true);
  },
});
