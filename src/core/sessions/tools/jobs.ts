// Scheduling (T13): `job_draft` (a job for the owner's tap), `follow_up` and `follow_up_cancel` (this
// session's one-off follow-ups), and in a job run's session only `job_result` (the run's state record).
import { z } from "zod";
import { defineTool } from "./define.ts";
import { ok, text, textOrRefused } from "./shared.ts";

const checkSchema = z
  .object({
    path: z
      .string()
      .max(200)
      .optional()
      .describe(
        "A dot path into the tool's JSON output (`status`, `pipeline.state`); omit for the whole output.",
      ),
    op: z
      .enum(["equals", "notEquals", "in", "contains", "exists", "gte", "lte", "textContains"])
      .describe("The comparison, made in code."),
    value: z.unknown().optional().describe("What to compare with (`in`: a list)."),
  })
  .describe("When the condition holds.");

export const jobDraft = defineTool({
  name: "job_draft",
  uses: (o) => o.jobDraft,
  description:
    "Draft a recurring job: a schedule, a brief and the chat it posts to. Only on the owner's own request (fushid checks the turn). fushid shows the owner a card with the schedule in words and the next three runs, in the chat the job will post to; nothing runs until the owner taps Create. `posts`: `always` only when the owner asked for a post each time (“post the handover summary every morning”); otherwise `changed`, so a run posts only when its result changed. To change a job, pass its `jobId` with the fields that change.",
  shape: {
    jobId: z.string().max(64).optional().describe("An existing job to change."),
    label: z.string().min(1).max(60).optional().describe("A short name (required for a new job)."),
    schedule: z
      .string()
      .max(200)
      .optional()
      .describe("A 5-field cron expression (`30 9 * * 1-5`: weekdays 09:30); required for a new job."),
    timeZone: z.string().max(64).optional().describe("An IANA time zone; default this machine's."),
    destination: z
      .string()
      .max(200)
      .optional()
      .describe("Where it posts: `dm` (the owner's DM), or an allowlisted group by name or id."),
    brief: z
      .string()
      .max(2000)
      .optional()
      .describe("What each run does, in plain words (required for a new job)."),
    posts: z.enum(["changed", "always"]).optional().describe("Default `changed`."),
    endsAt: z.string().max(40).optional().describe("An RFC 3339 time after which it runs no more."),
    budgetMinutes: z.number().min(1).max(20).optional().describe("Minutes a run may take (default 10)."),
  },
  handler: async (args, draft) => textOrRefused(await draft(args), "drafted"),
});

export const followUp = defineTool({
  name: "follow_up",
  uses: (o) => o.followUp,
  description:
    "Come back to this conversation later, once: at a time (`at`), or when a condition holds (`condition`: a manifest tool this session has, its arguments, and a check fushid compares in code on an interval, with no model call, until it holds or `until` passes). This same session resumes with its context and answers by quote-replying the message it follows up. Use it when someone asks you to remind them, check back, or tell them when something happens. Never for something recurring.",
  shape: {
    note: z.string().min(1).max(500).describe("What to do when it fires, for yourself."),
    at: z
      .string()
      .max(40)
      .optional()
      .describe(
        "An RFC 3339 time with its offset (`2026-11-13T17:00:00Z`, or with a local offset such as `-05:00`).",
      ),
    condition: z
      .object({
        tool: z.string().min(1).max(64).describe("A manifest tool this session has, by name."),
        input: z.record(z.string(), z.unknown()).optional().describe("Its exact arguments."),
        check: checkSchema,
        everyMinutes: z.number().min(1).max(60).optional().describe("How often to check (default 5)."),
        until: z
          .string()
          .max(40)
          .optional()
          .describe("RFC 3339: give up then and say so (default 24 hours, at most 7 days)."),
      })
      .optional()
      .describe("Resume when this holds."),
  },
  handler: async (args, follow) => {
    const r = await follow(args);
    return r.ok ? ok(r.text) : text(`no follow-up: ${r.reason}`, true);
  },
});

export const followUpCancel = defineTool({
  name: "follow_up_cancel",
  uses: (o) => o.followUpCancel,
  description: "Cancel one of this session's follow-ups by its id (when someone says never mind).",
  shape: { id: z.string().min(1).max(64).describe("The follow-up's id, from `follow_up`'s answer.") },
  handler: async (args, cancel) => textOrRefused(cancel(args), "cancelled"),
});

export const jobResult = defineTool({
  name: "job_result",
  uses: (o) => o.jobResult,
  description:
    "Record this run's state: a small JSON object of what the run found (counts, IDs, statuses; no prose). fushid compares it with the last run's in code: an unchanged state keeps a `changed` job silent. Call it once, before your reply.",
  shape: {
    state: z.record(z.string(), z.unknown()).describe("This run's state record (at most 2 KiB as JSON)."),
  },
  handler: async (args, result) => textOrRefused(result(args), "recorded"),
});
