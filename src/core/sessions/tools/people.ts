// The owner's people notes (T18): all of them in owner sessions (`person_info`), a group member's name, role
// and team in group sessions (`who_is`).
import { z } from "zod";
import { defineTool } from "./define.ts";
import { ok } from "./shared.ts";

export const personInfo = defineTool({
  name: "person_info",
  uses: (o) => o.personInfo,
  description:
    "Read the owner's people notes: name, role, team and notes of the people whose name holds `query` (everyone without one). Private to the owner: never post the notes to a group.",
  shape: { query: z.string().max(120).optional().describe("Part of a person's name.") },
  handler: async (args, info) => ok(info(args.query)),
});

export const whoIs = defineTool({
  name: "who_is",
  uses: (o) => o.whoIs,
  description:
    "Who a member of this group is, from the owner's notes: their name, role and team (only for members of this group).",
  shape: { name: z.string().min(1).max(120).describe("The person's name as the chat shows it.") },
  handler: async (args, whoIs) => ok(await whoIs(args.name)),
});
