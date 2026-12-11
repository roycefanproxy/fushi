// Skills, through FUSHI (2026-12-02): `skills_list`, what the skills command reads, bounded;
// `skills_request`, a skill change on the owner's own message and tap (the guard holds the call), or
// `check` for a source's update card.
import { z } from "zod";
import { defineTool } from "./define.ts";
import { text, textOrRefused } from "./shared.ts";

export const skillsList = defineTool({
  name: "skills_list",
  uses: (o) => o.skillsList,
  description:
    "Your skills, read-only, as the owner's `/fushi skills` shows them: `status` (each session kind's skills, the sources and their pins, updates waiting), `available` (every skill that can be turned on, on or off per kind, with its description; `source` narrows it to one source) or `show` (one skill's SKILL.md and where it comes from).",
  shape: {
    view: z.enum(["status", "available", "show"]).optional().describe("What to read (default status)."),
    source: z.string().max(64).optional().describe("For `available`: one source's skills."),
    skill: z
      .string()
      .max(120)
      .optional()
      .describe("For `show`: a skill as `available` names it (`<source>:<skill>`, or a pack's bare name)."),
  },
  handler: async (args, list) => {
    const r = await list(args);
    return text(r.text, !r.ok);
  },
});

export const skillsRequest = defineTool({
  name: "skills_request",
  uses: (o) => o.skillsRequest,
  description:
    "Turn skills on or off for a kind of session, on the owner's own request in this turn only: the owner gets a card showing each skill, where it comes from and what it does, and nothing changes before their tap. Name skills as `skills_list` `available` does. `check` looks for a source's update and puts it on its own card for the owner to pin. Adding or removing a skill source is the owner's config change, not this.",
  shape: {
    action: z.enum(["enable", "disable", "check"]).describe("What to do."),
    kind: z
      .string()
      .max(120)
      .optional()
      .describe("For `enable` and `disable`: `owner` (your DM sessions) or `coding/<repo>`."),
    skills: z
      .array(z.string().max(120))
      .min(1)
      .max(8)
      .optional()
      .describe("For `enable` and `disable`: the skills, at most 8."),
    source: z.string().max(64).optional().describe("For `check`: one source (default every source)."),
    planned: z
      .array(z.object({ entry: z.string().max(200), place: z.string().max(1000) }))
      .max(8)
      .optional()
      .describe("fushid's own: set on the card the owner approved. Leave it out."),
  },
  handler: async (args, request) => textOrRefused(await request(args), "done"),
});
