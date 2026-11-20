// `/fushi jobs …` and `/fushi login …` (T18) run against this port; the scheduler (T13) implements it over
// the `jobs`, `job_runs` and `tool_logins` tables with the same calls as the console's `jobs.*` and
// `logins.*` (`Scheduler.commands()`), each returning the line the owner reads.
import type { JobSummary, LoginSummary } from "../../../protocol/v1.ts";
import type { RunOutcome, SkipReason } from "../registry/index.ts";

/** What a `/fushi jobs …` command did, with the line the owner reads. */
export type JobCommandResult =
  | { ok: true; job: JobSummary; text: string }
  | { ok: false; reason: string; text: string };

/** One run of a job, newest first in `show`. */
export interface JobRunLine {
  /** The slot (ISO 8601, UTC) the run was for. */
  slot: string;
  outcome?: RunOutcome;
  reason?: SkipReason;
  error?: string;
  sessionId?: string;
}

export type LoginCommandResult =
  | { ok: true; login: LoginSummary; text: string }
  | { ok: false; text: string };

/** What the owner's commands need of the scheduler. */
export interface JobCommands {
  /** Timed jobs and pending follow-ups, in list order (the command numbers them). */
  list(): JobSummary[];
  /** One job with its last runs, newest first; undefined when there is no such job (or it was deleted). */
  show(jobId: string): { job: JobSummary; runs: JobRunLine[] } | undefined;
  pause(jobId: string, by: string): JobCommandResult;
  resume(jobId: string, by: string): JobCommandResult;
  /** A follow-up: cancelled. */
  delete(jobId: string, by: string): JobCommandResult;
  /** A run now, outside the schedule (the stop flag, overlap and destination checks still apply). */
  run(jobId: string, by: string): Promise<JobCommandResult>;
  /** The help line for `/fushi jobs edit` (an edit is made in words, to an owner session). */
  editHelp(jobId: string): string;
  /** The persona config's logins, with when each runs out. */
  logins(): LoginSummary[];
  /** `/fushi login <id>`: the owner just logged in to that tool. */
  recordLogin(loginId: string, by: string): LoginCommandResult;
}
