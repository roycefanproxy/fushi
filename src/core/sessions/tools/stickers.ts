// `sticker_update` (owner sessions): a change to a sticker of this chat on the owner's own instruction
// (stickers/update.ts checks the turn and the ref); `undo` (./memory.ts) reverts one by its change id.
import { z } from "zod";
import { defineTool } from "./define.ts";
import { ok, ownerOnly, refused } from "./shared.ts";

export const stickerUpdate = defineTool({
  name: "sticker_update",
  uses: (o) => o.stickerUpdate,
  description: [
    `Change what FUSHI knows about one sticker: its description, the owner's note, whether it shows a real person, who it shows, where else it may be sent. ${ownerOnly}`,
    '`ref`: the sticker\'s reference from a `[sticker: … · ref=…]` line of this chat (the message you are answering, a quote, or `chat_history`); when the owner names it loosely ("the corn sticker"), find it there and ask when unsure. Give any of:',
    "`description` (replaces the line), `note` (the owner's explanation, \"\" clears it), `real_person` (true/false; false clears who it shows and where else it may go), `person` (who it shows: an @mention from the owner's message as `@name`, or their name), `audience` (groups FUSHI is in by name, and people, added to where else it may go), `redescribe: true` (one fresh description from the describing model).",
    "`person` and `audience` only on a sticker that shows a real person. A name that matches nobody or several people comes back: ask the owner. Returns the change id (s5) and its diff; `undo` with that id reverts it.",
  ].join(" "),
  shape: {
    ref: z
      .string()
      .min(1)
      .max(300)
      .describe("The sticker's reference, from its `[sticker: … · ref=…]` line."),
    description: z.string().max(400).optional().describe("The new description line."),
    note: z.string().max(1000).optional().describe('The owner\'s explanation of the sticker; "" clears it.'),
    real_person: z.boolean().optional().describe("Whether it shows a real person."),
    person: z
      .string()
      .max(120)
      .optional()
      .describe("Who it shows: `@name` (mentioned by the owner) or a name."),
    audience: z
      .array(z.string().max(200))
      .max(20)
      .optional()
      .describe(
        "Groups (by name) and people (`@name`, a name, `Name (group)`) to add to where else it may go.",
      ),
    redescribe: z.boolean().optional().describe("true: describe it again with the describing model."),
  },
  handler: async (args, update) => {
    const r = await update({
      ref: args.ref,
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.note !== undefined ? { note: args.note } : {}),
      ...(args.real_person !== undefined ? { real_person: args.real_person } : {}),
      ...(args.person !== undefined ? { person: args.person } : {}),
      ...(args.audience !== undefined ? { audience: args.audience } : {}),
      ...(args.redescribe !== undefined ? { redescribe: args.redescribe } : {}),
    });
    if (!r.ok)
      return refused(
        "changed",
        `${r.reason}${r.candidates ? `\ncandidates: ${r.candidates.join("; ")}` : ""}`,
      );
    return ok(`sticker updated (${r.changeId}): ${r.lines.join("; ")}\n${r.diff}`);
  },
});
