// The session's own facts: `session_note` (its session card, and `now` on its progress card) and
// `misrouted` (the last message belongs to another thread of the chat).
import { z } from "zod";
import { inGroup, profileDef } from "../profile-registry.ts";
import { defineTool } from "./define.ts";
import { ok, refused } from "./shared.ts";
import type { FushiToolsOptions } from "./types.ts";

/** `now` shows on the progress card, which is never in a group: groups don't get it. */
const hasNow = (o: FushiToolsOptions): boolean => !inGroup(profileDef(o.profile));

export const sessionNote = defineTool({
  name: "session_note",
  uses: (o) => ({ withNow: hasNow(o) }),
  description: (o) =>
    [
      "Record facts of this session for its session card (kept across compaction): the task for this session only, the commit you read code at (a deployed one, if a pack provides it), a short label.",
      ...(hasNow(o)
        ? [
            "`now`: one line on what you are doing right now; it shows at the top of your progress card, replaced each time, and notifies nobody (not kept).",
          ]
        : []),
    ].join(" "),
  shape: (o) => ({
    task: z.string().max(500).optional().describe("The task, for this session only."),
    deployedCommit: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/)
      .optional()
      .describe("The commit hash you read code at (a deployed one, if a pack provides it)."),
    label: z.string().max(60).optional().describe("A short label for this thread."),
    ...(hasNow(o)
      ? {
          now: z
            .string()
            .max(120)
            .optional()
            .describe('What you are doing right now, one line; "" clears it.'),
        }
      : {}),
  }),
  handler: async (args, { withNow }, o) => {
    const clean: { task?: string; deployedCommit?: string; label?: string; now?: string } = {};
    if (args.task !== undefined) clean.task = args.task;
    if (args.deployedCommit !== undefined) clean.deployedCommit = args.deployedCommit;
    if (args.label !== undefined) clean.label = args.label;
    const now = (args as { now?: unknown }).now;
    if (withNow && typeof now === "string") clean.now = now;
    const r = o.sessionNote(clean);
    if (!r.ok) return refused("noted", r.reason);
    return ok(r.note ?? "noted on the session card");
  },
});

export const misrouted = defineTool({
  name: "misrouted",
  description: "Say that the last message routed to this session belongs to another thread of the chat.",
  shape: { reason: z.string().min(1).max(300).describe("Why it belongs elsewhere.") },
  handler: async (args, _, o) => ok(o.misrouted(args.reason)),
});
