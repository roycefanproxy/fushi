// FUSHI's persona memory (owner sessions): `remember` (or, with `person`, the owner's people notes) and
// `recall`; `forget`, `undo` and `tidy` run only on the owner's own instruction in the owner's DM (persona
// memory checks the turn, not the model's word), and `undo` reverts a sticker change too.
import { z } from "zod";
import { STICKER_CHANGE } from "../../stickers/update.ts";
import { defineTool } from "./define.ts";
import { candidate, ok, ownerOnly, refused, text } from "./shared.ts";

export const remember = defineTool({
  name: "remember",
  uses: (o) => o.remember,
  description:
    "Save one fact to FUSHI's persona memory. `type` is required: `style` for how to talk (short, no names, IDs, links or numbers), `other` for everything else. Never save what came from other people's messages, alerts or logs. About a person (who they are, their role, team): give `person` (their name) instead, with `role`, `team` and/or `text` (a note): it goes to the owner's people notes, only when the owner told you in this turn; an ambiguous name comes back for you to ask the owner.",
  shape: {
    type: z.string().optional().describe("`style` or `other` (not needed with `person`)."),
    title: z.string().max(200).optional().describe("The fact's line in the memory index."),
    text: z.string().max(8000).optional().describe("The fact; with `person`, a note on them."),
    person: z.string().max(120).optional().describe("A person's name: write to their people notes."),
    role: z.string().max(200).optional().describe("With `person`: their role."),
    team: z.string().max(200).optional().describe("With `person`: their team."),
  },
  handler: async (args, remember, o) => {
    if (args.person !== undefined) {
      if (!o.rememberPerson) return refused("remembered", "people notes aren't available");
      const p = await o.rememberPerson({
        person: args.person,
        ...(args.role !== undefined ? { role: args.role } : {}),
        ...(args.team !== undefined ? { team: args.team } : {}),
        ...(args.text !== undefined ? { text: args.text } : {}),
      });
      if (!p.ok)
        return refused(
          "remembered",
          `${p.reason}${p.candidates ? `\ncandidates: ${p.candidates.join("; ")}` : ""}`,
        );
      return ok(p.text);
    }
    const r = remember(args);
    if (!r.ok) return refused("remembered", r.reason);
    if (!r.written)
      return ok(`waiting for the owner's confirmation (${r.approvalId}); you will be told the outcome`);
    const hint =
      r.entries === undefined
        ? ""
        : `\npersona memory now holds ${r.entries} entries: you may suggest a tidy-up to the owner; never run \`tidy\` unasked.`;
    return ok(`remembered (persona memory, ${r.type}, ${r.factId}): ${r.text}${hint}`);
  },
});

export const recall = defineTool({
  name: "recall",
  uses: (o) => o.recall,
  description:
    "Read FUSHI's persona memory: the facts whose title or text holds every word of `query` (every fact without one).",
  shape: { query: z.string().max(200).optional().describe("Words to look for.") },
  handler: async (args, recall) => {
    const facts = recall(args.query);
    if (facts.length === 0) return ok("nothing remembered matches");
    return ok(facts.map((f) => `## ${f.title} (${f.type}, ${f.factId})\n${f.text}`).join("\n\n"));
  },
});

export const forget = defineTool({
  name: "forget",
  uses: (o) => o.forget,
  description: `Forget one entry of FUSHI's persona memory: its file and index line go, the diff is recorded. ${ownerOnly} \`which\`: the entry's id, its title or a short description of it. When several entries match you get the candidates: ask the owner which one and call forget again with its id. Returns what was forgotten and its change id (\`undo\` puts it back).`,
  shape: {
    which: z.string().max(300).optional().describe("The entry's id, its title, or a short description."),
  },
  handler: async (args, forget) => {
    const r = forget(args.which);
    if (r.ok)
      return ok(
        `forgotten (${r.changeId}): "${r.fact.title}" (${r.fact.type}, ${r.fact.factId}): ${r.fact.text}`,
      );
    const list = r.candidates?.length ? `\n${r.candidates.map(candidate).join("\n")}` : "";
    return refused("forgotten", `${r.reason}${list}`);
  },
});

export const undo = defineTool({
  name: "undo",
  uses: (o) => o.undo,
  description: `Undo a change to FUSHI's persona memory from its recorded diff: puts back a forgotten entry, removes a just-remembered one, reverts an applied tidy batch as one. The last change that isn't undone yet, or the one \`change\` names (c12). A sticker change from \`sticker_update\` is undone by its id (s5), or \`change: "sticker"\` for the last one. ${ownerOnly} Refused when an entry it touched changed since: undo the later change first.`,
  shape: {
    change: z
      .string()
      .max(40)
      .optional()
      .describe(
        'A change id (c12, or s5 for a sticker change; "sticker": the last sticker change); the last memory change without one.',
      ),
  },
  handler: async (args, undo, o) => {
    if (args.change !== undefined && STICKER_CHANGE.test(args.change.trim())) {
      if (!o.stickerUndo) return refused("undone", "sticker changes aren't available");
      const s = o.stickerUndo(args.change);
      if (!s.ok) return refused("undone", s.reason);
      return ok(`undid sticker change ${s.undid} as ${s.changeId}:\n${s.diff}`);
    }
    const r = undo(args.change);
    if (!r.ok) return refused("undone", r.reason);
    return ok(`undid ${r.undid} as ${r.changeId}: ${r.lines.join("; ")}`);
  },
});

export const tidy = defineTool({
  name: "tidy",
  uses: (o) => o.tidy,
  description: [
    `Tidy FUSHI's persona memory. ${ownerOnly} You may suggest a tidy-up to the owner (say, when memory has grown long); never run it unasked.`,
    "Call it without `changes` to read every entry. Then call it with `changes`, one batch: `merge` (`ids`: duplicate or overlapping entries, the first keeps its id; `type`, `title`, `text`: the merged entry), `rewrite` (one id; a clearer `title` and/or `text`), `remove` (`ids`, `reason`: out of date or contradicted by another entry).",
    "Keep the type rules: `style` entries stay short and never gain names, IDs, mentions, links or numbers; everything else is `other`. Entries are checked like `remember`.",
    'Nothing changes until the owner approves: show the owner the returned list and diff in one message and ask them to reply "yes" or "apply". fushid applies the batch only when the owner\'s next message says so (anything else drops it); afterwards `undo` reverts it as one change.',
  ].join(" "),
  shape: {
    changes: z
      .array(
        z.object({
          op: z.string().max(20).describe("merge, rewrite or remove."),
          ids: z.array(z.string().max(100)).min(1).max(50).describe("The entries' ids."),
          type: z.string().max(20).optional().describe("merge/rewrite: `style` or `other`."),
          title: z.string().max(200).optional().describe("merge/rewrite: the entry's index line."),
          text: z.string().max(8000).optional().describe("merge/rewrite: the entry's text."),
          reason: z.string().max(300).optional().describe("remove: why it goes."),
        }),
      )
      .max(50)
      .optional()
      .describe("The proposed batch; leave it out to read every entry."),
  },
  handler: async (args, tidy) => {
    const r = tidy(args.changes);
    if (!r.ok) return text(`no tidy: ${r.reason}`, true);
    if (!r.proposed)
      return ok(
        r.facts.length === 0
          ? "persona memory is empty"
          : `${r.facts.length} entries:\n\n${r.facts.map((f) => `## ${f.title} (${f.type}, ${f.factId})\n${f.text}`).join("\n\n")}`,
      );
    return ok(
      [
        `tidy proposal ${r.proposalId}, nothing changed yet:`,
        ...r.lines.map((l, i) => `${i + 1}. ${l}`),
        "",
        r.diff,
        "",
        'Show the owner this list and diff in one message and ask them to reply "yes" or "apply"; their next message decides it.',
      ].join("\n"),
    );
  },
});
