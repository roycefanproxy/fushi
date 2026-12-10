// Console protocol, version 1 (T2): messages between fushid and its owner clients (the `fushi` command,
// later the desktop app). Transport: a unix socket at ~/.fushi/run/fushid.sock (folder 0700, socket 0600),
// newline-delimited JSON, at most 1 MiB per message (see ./ndjson.ts).
//
// Compatibility within version 1: changes are additive only (new methods, events, optional params and
// result fields). Clients ignore unknown fields in responses and events and skip unknown events; the
// server is strict on requests and rejects unknown params. Adding a value to an existing enum counts as
// a breaking change. The one method table below is the source for every request and result type.
//
// This file is also the source of docs/protocol/v1.md and protocol/v1.schema.json: every field carries a
// `.describe(...)`, shared types carry `.meta({ id })`. Edit here, then run `pnpm gen:protocol`.
import { z } from "zod";

export const PROTOCOL_VERSION = 1 as const;
export const SUPPORTED_VERSIONS: readonly number[] = [PROTOCOL_VERSION];

/** Where fushid listens, under the owner's home folder. */
export const SOCKET_PATH = "~/.fushi/run/fushid.sock";
/** Modes of the socket's folder and the socket: the only owner check (Node has no peer-credential API). */
export const SOCKET_DIR_MODE = 0o700;
export const SOCKET_MODE = 0o600;

/** A connection that sends no valid `hello` within this time gets `bad_request` and is closed. */
export const HELLO_TIMEOUT_MS = 5000;
/** Connections at once; one more gets `unavailable` and is closed. */
export const MAX_CONNECTIONS = 16;
/** Topics one connection may subscribe to. */
export const MAX_TOPICS = 64;
/** Per connection: events waiting to be written before the server drops the client (`unavailable`). */
export const MAX_QUEUED_EVENTS = 1000;
/** Per connection: bytes waiting to be written before the server drops the client (`unavailable`). */
export const MAX_QUEUED_BYTES = 1024 * 1024;

/** Events the daemon keeps for `events.subscribe` with `sinceSeq`. */
export const EVENT_RETENTION = 10_000;
/** How long the daemon remembers an idempotency key and its result. */
export const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

/** `session.delta`: text is sent at most this long after it was written, or at a sentence end. */
export const DELTA_INTERVAL_MS = 100;
/** `session.delta`: at most this many UTF-16 code units of text per event. */
export const DELTA_MAX_CHARS = 4096;
/** Text of one transcript entry or queued message, in UTF-16 code units; longer text is cut and marked. */
export const ENTRY_MAX_CHARS = 16 * 1024;

/** `limit` default and maximum per list method; the server also cuts a page so the response fits 1 MiB. */
export const LIST_LIMITS = {
  "sessions.list": { default: 100, max: 500 },
  "jobs.list": { default: 100, max: 500 },
  "approvals.list": { default: 50, max: 500 },
  "memory.list": { default: 100, max: 500 },
  "inbound.list": { default: 50, max: 50 },
} as const;
export const TRANSCRIPT_LIMIT = { default: 50, max: 500 } as const;
/** `SessionDetail.lastReply.text`: at most this many UTF-16 code units of the last reply. */
export const LAST_REPLY_MAX_CHARS = 200;

// ---- Shared shapes (results and events: clients strip unknown fields) ----

const id = z.string().min(1).max(200);

export const Timestamp = z.iso.datetime({ offset: true }).meta({
  id: "Timestamp",
  description: "RFC 3339 date and time with seconds and a `Z` or `±hh:mm` offset.",
});

export const Cursor = z.string().min(1).max(1000).meta({
  id: "Cursor",
  description:
    "Opaque page position from a list result's `nextCursor`; valid only for the method that returned it.",
});

export const Profile = z.enum(["owner", "group", "coding"]).meta({
  id: "Profile",
  description:
    "What a session is created with (working directory, tools, sandbox, memory); fixed for its life.",
});

export const SessionStatus = z.enum(["active", "idle", "stopped", "closed"]).meta({
  id: "SessionStatus",
  description:
    "A session's state. `active`: a turn is running or the last activity is under 30 minutes old; `idle`: no turn and 30 minutes without activity (a new message makes it `active`); `stopped`: stopped by the owner (`sessions.stop`): no turn runs and new messages wait until `sessions.start`; `closed`: ended, kept for the record.",
});

export const SessionTurn = z.enum(["idle", "thinking", "waiting_approval", "finished"]).meta({
  id: "SessionTurn",
  description:
    "The session's turn, separate from its status: `thinking` (a model call or tool is running), `waiting_approval` (the turn waits on an approval), `finished` (the last turn ended with its reply), `idle` (no turn since the session started, or the last one was cut off by a stop, kill or restart).",
});

export const SessionSummary = z
  .object({
    sessionId: id.describe("Session id."),
    chatId: id.describe("The chat the session belongs to (internal id, e.g. `lark:<id>`)."),
    episodeId: id.describe("The episode the session serves: one line of discussion in the chat."),
    profile: Profile.describe("The session's profile."),
    status: SessionStatus.describe("The session's state."),
    turn: SessionTurn.describe("What the session's current or last turn is doing."),
    label: z.string().describe("Short human-readable label."),
    outsideContent: z
      .boolean()
      .describe("The session has read outside content (recorded in M0, gates nothing extra)."),
    jobId: id.optional().describe("For a job run's session: the job it runs (`jobs.list`)."),
    updatedAt: Timestamp.describe("Last activity: a message, a step, or a change of state."),
    chatName: z
      .string()
      .optional()
      .describe(
        "The chat's name for display (a group's name as fushid last saw it); absent when fushid doesn't know it, and in events.",
      ),
    warm: z
      .boolean()
      .optional()
      .describe(
        "Its Claude process is alive with no turn running, so the next message starts at once (`sessions.list` and `sessions.show` only).",
      ),
  })
  .meta({ id: "SessionSummary", description: "One session, as listed." });
export type SessionSummary = z.infer<typeof SessionSummary>;

export const TranscriptEntry = z
  .object({
    entryId: id.describe("Stable id of the entry; `session.message` and `session.delta` use it too."),
    at: Timestamp.describe("When the entry was recorded."),
    role: z.enum(["user", "assistant", "tool"]).describe("Who produced the entry."),
    name: z.string().optional().describe("For a tool entry, the tool's name."),
    text: z
      .string()
      .max(ENTRY_MAX_CHARS)
      .describe("The entry's text, at most 16 KiB (UTF-16 code units); longer text is cut."),
    truncated: z.literal(true).optional().describe("Present when `text` was cut."),
    step: z
      .string()
      .optional()
      .describe(
        "For a tool entry other than `reply`, the call's sanitised step label, as a progress card names it (`Read file`, `git log | rg`, `code_search`): never an argument, path, URL or ID. A turn's steps are the `step`s of the tool entries after its user entry; the chat shows a card only for long work, so this is the full step log.",
      ),
  })
  .meta({ id: "TranscriptEntry", description: "One entry of a session's conversation." });
export type TranscriptEntry = z.infer<typeof TranscriptEntry>;

export const SessionDetail = SessionSummary.extend({
  createdAt: Timestamp.describe("When the session started."),
  topicId: id.optional().describe("The topic the session is linked to, if any."),
  outsideSources: z
    .array(z.string())
    .describe("Why the session counts as having read outside content, first marks first."),
  transcript: z
    .array(TranscriptEntry)
    .describe("The most recent entries, oldest first, at most `transcriptLimit`."),
  transcriptOmitted: z
    .int()
    .min(0)
    .describe("Older entries left out, by `transcriptLimit` or to keep the response under 1 MiB."),
  turns: z
    .int()
    .min(0)
    .optional()
    .describe("Turns the session has run: its transcript's user entries, one per turn."),
  goal: z
    .string()
    .optional()
    .describe("The session card's goal line: the task set for this session only, when one was set."),
  lastReply: z
    .object({
      at: Timestamp.describe("When the reply was sent."),
      text: z.string().max(LAST_REPLY_MAX_CHARS).describe("Its first 200 characters (UTF-16 code units)."),
    })
    .optional()
    .describe("The last reply the session sent to its chat, even when it is older than the transcript page."),
  waitingOn: z
    .object({
      kind: z
        .enum(["approval", "queued"])
        .describe("`approval`: a pending approval; `queued`: messages waiting for the session."),
      approvalId: id.optional().describe("For `approval`: the pending approval (the oldest, if several)."),
      summary: z
        .string()
        .describe(
          "One line: the approval's action summary, or how many messages wait (`2 queued messages`).",
        ),
    })
    .optional()
    .describe("What the session waits on; absent when it waits on nothing."),
  inProgress: z
    .object({
      entryId: id.describe("The assistant entry being written."),
      text: z.string().describe("Its text so far; later `session.delta` events continue from its length."),
    })
    .optional()
    .describe("The assistant reply being written now, if any."),
}).meta({ id: "SessionDetail", description: "One session with its transcript: `SessionSummary` plus more." });
export type SessionDetail = z.infer<typeof SessionDetail>;

export const JobOutcome = z.enum(["posted", "silent", "skipped", "failed"]).meta({
  id: "JobOutcome",
  description: "How a job run ended: posted, ran without posting, skipped, or failed.",
});

export const JobSummary = z
  .object({
    jobId: id.describe("Job id."),
    kind: z
      .enum(["timed", "followup"])
      .describe("`timed`: runs on a cron schedule; `followup`: runs once and resumes its session."),
    label: z.string().describe("Short human-readable label."),
    schedule: z
      .string()
      .min(1)
      .max(200)
      .describe(
        "A 5-field cron expression for a `timed` job (`30 9 * * 1-5`), an RFC 3339 time for a `followup`.",
      ),
    timeZone: z
      .string()
      .min(1)
      .max(64)
      .describe("IANA time zone the schedule is read in, e.g. `Europe/Paris`."),
    endsAt: Timestamp.optional().describe("After this time the job runs no more."),
    destinationChatId: id.describe("The chat the job posts to (internal id)."),
    brief: z.string().describe("What each run does, in the owner's words (a follow-up: its note)."),
    posts: z
      .enum(["changed", "always"])
      .optional()
      .describe(
        "A timed job: `changed` posts only when the run's result changed; `always` posts every run (the owner asked for a post each time).",
      ),
    budget: z
      .object({
        minutes: z.number().positive().describe("Wall-clock minutes a run may take."),
        usd: z.number().positive().describe("The run's estimated cost cap, in US dollars."),
      })
      .optional()
      .describe("A timed job's per-run budget."),
    sessionId: id.optional().describe("A follow-up's session: the one it resumes."),
    condition: z
      .object({
        tool: z.string().describe("The manifest tool the check runs."),
        check: z.string().describe('The comparison, in words (`status equals "passed"`).'),
        everyMinutes: z.number().positive().describe("How often it checks."),
      })
      .optional()
      .describe("A condition follow-up's check; its arguments are not shown."),
    status: z
      .enum(["active", "paused", "deleted", "done"])
      .describe(
        "Whether the job runs on schedule; `done`: a follow-up that fired, timed out, failed or was cancelled, or a job past its end; `deleted` appears only in `job.updated`.",
      ),
    ended: z
      .enum(["fired", "timed_out", "failed", "cancelled", "stopped", "ended"])
      .optional()
      .describe("How a `done` job ended (`stopped`: a follow-up that came due while FUSHI was stopped)."),
    lastRunAt: Timestamp.optional().describe("When the job last ran."),
    lastOutcome: JobOutcome.optional().describe("How the last run ended."),
    lastRunSessionId: id
      .optional()
      .describe("The session the last run used; `sessions.show` shows what it did."),
    nextRunAt: Timestamp.optional().describe("When the job runs next; absent while paused."),
  })
  .meta({ id: "JobSummary", description: "One timed job or follow-up." });
export type JobSummary = z.infer<typeof JobSummary>;

export const LoginSummary = z
  .object({
    loginId: z.string().describe("The login's id in the persona config."),
    label: z.string().describe("The tool, as the owner calls it."),
    refreshDays: z.number().positive().describe("How long one login lasts, in days."),
    how: z.string().describe("How to log in again, in the owner's words."),
    loggedInAt: Timestamp.optional().describe("When the owner last recorded a login."),
    expiresAt: Timestamp.optional().describe("When that login runs out."),
    due: z
      .enum(["unrecorded", "ok", "soon", "expired"])
      .describe("Nothing recorded yet; fine; under 3 days left; run out."),
  })
  .meta({ id: "LoginSummary", description: "One internal tool's login and when it runs out." });
export type LoginSummary = z.infer<typeof LoginSummary>;

const ChatKindStat = z
  .enum(["dm", "team", "oncall"])
  .describe("The owner's DM, a team group or an oncall group.");
const StatExample = z.object({
  at: Timestamp.describe("When it happened."),
  chat: ChatKindStat,
  cause: z.string().describe("What went wrong, e.g. `no reply`, `login/auth`, `timeout`."),
});
const SafetyListStat = z.object({
  count: z.number().int().nonnegative().describe("How many in the window."),
  lines: z
    .array(
      z.object({
        at: Timestamp.describe("When it happened."),
        chat: z.string().describe("The chat's name: `our DM`, a group's name, or `a group`."),
        what: z.string().describe("What was refused or blocked, and why (no message text, no IDs)."),
      }),
    )
    .describe("The newest, at most 5."),
});
const SavedAnswerStat = z
  .enum(["none", "under_half_hour", "one_to_two_hours", "over_two_hours"])
  .describe("The owner's answer to the weekly time-saved card: none, under 30 min, 1–2 h, over 2 h.");

export const UsageReport = z
  .object({
    window: z
      .object({
        from: Timestamp.describe("The window's start (a Monday 00:00 in `timeZone`)."),
        to: Timestamp.describe("Its end, exclusive."),
        timeZone: z.string().describe("This machine's time zone the weeks are read in."),
      })
      .describe("The window the numbers cover."),
    reliability: z
      .object({
        questions: z
          .number()
          .int()
          .nonnegative()
          .describe(
            "Addressed turns: a person's message in the owner's DM, or one that @mentions or quote-replies FUSHI.",
          ),
        unanswered: z
          .number()
          .int()
          .nonnegative()
          .describe("Addressed turns that showed nothing in their chat."),
        unansweredExamples: z.array(StatExample).describe("The newest 3."),
        errors: z.number().int().nonnegative().describe("Turns that ended in an error."),
        errorsByKind: z
          .object({
            login: z.number().int().nonnegative().describe("Login or authentication."),
            account: z.number().int().nonnegative().describe("Billing or account."),
            usage_limit: z.number().int().nonnegative().describe("A usage limit."),
            other: z.number().int().nonnegative().describe("Anything else."),
          })
          .describe("Errors by kind."),
        errorExamples: z.array(StatExample).describe("The newest 3."),
        toolFailures: z
          .number()
          .int()
          .nonnegative()
          .describe("Typed-tool calls that failed or were refused."),
        toolFailuresByCause: z
          .object({
            timeout: z.number().int().nonnegative().describe("Timed out."),
            exit_code: z
              .number()
              .int()
              .nonnegative()
              .describe("Exited with a code its manifest doesn't accept."),
            blocked_host: z
              .number()
              .int()
              .nonnegative()
              .describe("Tried a host its manifest doesn't declare."),
            not_json: z.number().int().nonnegative().describe("Its output wasn't JSON."),
            refused: z.number().int().nonnegative().describe("Refused before it ran (arguments, sandbox)."),
            other: z.number().int().nonnegative().describe("Anything else (couldn't start, killed)."),
          })
          .describe("Typed-tool failures by cause."),
        toolExamples: z.array(StatExample).describe("The newest 3."),
      })
      .describe("Row 1."),
    useful: z
      .object({
        up: z
          .number()
          .int()
          .nonnegative()
          .describe("Answers the owner rated 👍 (and none of the turn's replies 👎)."),
        down: z.number().int().nonnegative().describe("Answers with a 👎 from the owner."),
        unrated: z.number().int().nonnegative().describe("Answers without the owner's rating."),
      })
      .describe("Row 2: the owner's ratings, the last action per message winning."),
    used: z
      .object({
        conversations: z.number().int().nonnegative().describe("Episodes with a message from the owner."),
        withWork: z.number().int().nonnegative().describe("Of those, the ones with at least one tool call."),
        byChat: z
          .object({
            dm: z.number().int().nonnegative().describe("In the owner's DM."),
            team: z.number().int().nonnegative().describe("In team groups."),
            oncall: z.number().int().nonnegative().describe("In oncall groups."),
          })
          .describe("`withWork` by chat kind."),
      })
      .describe("Row 3."),
    speed: z
      .object({
        replies: z.number().int().nonnegative().describe("Answers with a time."),
        medianMs: z
          .number()
          .nonnegative()
          .optional()
          .describe("Median ms from the message to the first reply."),
        p90Ms: z.number().nonnegative().optional().describe("90th percentile, in ms."),
      })
      .describe("Row 4."),
    saved: z
      .object({
        week: SavedAnswerStat.optional().describe("The owner's answer for this window's week."),
        weekBefore: SavedAnswerStat.optional().describe("The owner's answer for the week before."),
        minutesLogged: z.number().nonnegative().describe("Minutes logged with `/fushi saved` in the window."),
        entries: z.number().int().nonnegative().describe("How many `/fushi saved` entries."),
      })
      .describe("Row 5."),
    safety: z
      .object({
        refusedTools: SafetyListStat.describe("Tool calls the guard refused."),
        blockedHosts: SafetyListStat.describe("Hosts a session or a typed tool was refused."),
        blockedReplies: SafetyListStat.describe("Group replies and posts the reply checks blocked."),
        approvals: SafetyListStat.describe("Approvals denied or expired."),
      })
      .describe("Row 6: a list to skim."),
    cost: z
      .object({
        usd: z
          .number()
          .nonnegative()
          .describe("Estimated model spend in US dollars: the sum of the turns' shares."),
        turns: z.number().int().nonnegative().describe("Turns in the window."),
      })
      .describe("Row 7: an estimate, no bar."),
    lines: z.array(z.string()).describe("The same rows as text, as `fushi stats` prints them."),
  })
  .meta({ id: "UsageReport", description: "T19's usage numbers for one window." });
export type UsageReport = z.infer<typeof UsageReport>;

export const EvalCaseId = z
  .string()
  .regex(/^C\d{2,}$/, "C followed by digits")
  .meta({ id: "EvalCaseId", description: "An eval case's ID under `~/.fushi/evals/cases/`, e.g. `C41`." });

export const EvalCaseSummary = z
  .object({
    caseId: EvalCaseId.describe("The case."),
    title: z.string().describe("One line on what happened."),
    status: z.enum(["draft", "ready"]).describe("`draft` until its truth (the real cause) is set."),
    source: z.enum(["capture", "live"]).describe("A historical capture, or saved from a live episode."),
    variants: z.array(z.string()).describe("Its variants' names (`dm`, `team`, `oncall`…)."),
    recordings: z.number().int().nonnegative().describe("Recorded typed-tool calls the case has."),
    truth: z.string().optional().describe("The owner's one line of ground truth, once set."),
  })
  .meta({ id: "EvalCaseSummary", description: "T17: one eval case, as `fushi eval list` shows it." });
export type EvalCaseSummary = z.infer<typeof EvalCaseSummary>;

export const EvalEstimate = z
  .object({
    cases: z.number().int().nonnegative().describe("Ready cases the run takes."),
    variants: z.number().int().nonnegative().describe("Their variants (each replayed `repeat` times)."),
    turns: z
      .number()
      .int()
      .nonnegative()
      .describe("About this many turns: the people messages, times `repeat`."),
    repeat: z.number().int().min(1).describe("Replays per variant."),
    usd: z.number().nonnegative().describe("The replays' estimated cost in US dollars."),
    judgeUsd: z.number().nonnegative().describe("The judge calls' estimated cost."),
    lastRunUsd: z.number().nonnegative().optional().describe("What the last run cost, when there is one."),
    lines: z
      .array(
        z.object({
          caseId: EvalCaseId.describe("The case."),
          variant: z.string().describe("The variant."),
          turns: z.number().int().nonnegative().describe("Its people messages."),
          usd: z.number().nonnegative().describe("Its estimated cost per replay."),
          from: z
            .enum(["last_run", "live_turns", "fallback"])
            .describe("From the last run's cost, the median live turn's cost, or a fixed guess."),
        }),
      )
      .describe("Per variant."),
    skipped: z
      .array(z.object({ caseId: EvalCaseId.describe("The case."), reason: z.string().describe("Why.") }))
      .describe("Cases left out: drafts (no truth yet) and ones whose case.yaml doesn't validate."),
  })
  .meta({
    id: "EvalEstimate",
    description: "T17: what a run would replay and cost (§2.8 of the eval walkthrough).",
  });
export type EvalEstimate = z.infer<typeof EvalEstimate>;

const EvalVerdictLine = z.object({
  pass: z.boolean().describe("Whether it passed."),
  verdict: z.string().optional().describe("The judge's verdict (`correct`, `next_step`…)."),
  because: z.string().describe("The sentence that decided it."),
});

export const ActionHash = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "sha256 hex")
  .meta({ id: "ActionHash", description: "sha256 of the canonical recorded action, lowercase hex." });

export const MemoryScope = z
  .string()
  .regex(/^(?:persona|repo:[A-Za-z0-9._-]{1,100})$/, "persona or repo:<id>")
  .meta({
    id: "MemoryScope",
    description:
      "Which memory: `persona` (the persona's own), or `repo:<id>` (FUSHI's memory of one registered repo). The owner's own repo memory is not addressable.",
  });

export const FactId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, "fact id")
  .meta({ id: "FactId", description: "A fact's id within its memory, e.g. `oncall-handover`." });

export const ApprovalKind = z
  .enum(["risky_action", "beyond_group_profile", "brief", "memory_write", "job"])
  .meta({
    id: "ApprovalKind",
    description:
      "Why the owner is asked: a risky action, a request beyond the group profile, a coding brief, a memory write from a session that read outside content, or a new or changed job.",
  });

export const Approval = z
  .object({
    approvalId: id.describe("Approval id."),
    kind: ApprovalKind.describe("What is being approved."),
    sessionId: id.describe("The session that asked."),
    chatId: id.describe("The chat the request came from (internal id)."),
    chatName: z
      .string()
      .optional()
      .describe("The chat's name for display; absent when fushid doesn't know it, and in events."),
    requestedAt: Timestamp.describe("When the approval was requested."),
    expiresAt: Timestamp.describe("When an unanswered approval expires (24 hours after the request)."),
    requestedBy: z.string().optional().describe("Who asked, when the request came from a group."),
    reason: z.string().describe("Why the action needs the owner's approval."),
    action: z
      .object({
        kind: z.string().describe("Kind of action, e.g. `bash`, or `memory_write`."),
        summary: z.string().describe("One-line summary of the action."),
        detail: z.string().describe("The full recorded action; for a `memory_write`, the fact's exact text."),
      })
      .describe("The exact recorded action that runs on approval."),
    memory: z
      .object({
        scope: MemoryScope.describe("The memory the fact goes to."),
        factId: FactId.describe("The fact written."),
      })
      .optional()
      .describe("For a `memory_write`: the target memory and fact, covered by `actionHash` with the text."),
    actionHash: ActionHash.describe("Hash of the recorded action; `approvals.decide` must send it back."),
    riskReasons: z.array(z.string()).describe("Why the action counts as risky."),
    outsideContent: z.boolean().describe("The asking session had read outside content."),
    status: z
      .enum(["pending", "approved", "denied", "expired", "cancelled"])
      .describe("Decision state; an unanswered approval expires as denied after 24 hours."),
    decidedAt: Timestamp.optional().describe("When the approval was decided or expired."),
    decidedVia: z
      .enum(["console", "chat", "timeout"])
      .optional()
      .describe("Where it was decided; `timeout` for expiry."),
    resolvedReason: z
      .string()
      .optional()
      .describe("Why it was resolved without the owner's tap, e.g. `session killed`."),
  })
  .meta({ id: "Approval", description: "An action waiting for, or given, the owner's decision." });
export type Approval = z.infer<typeof Approval>;

export const DaemonState = z
  .enum(["shutting_down", "running", "limited", "adapter_disconnected", "stopped"])
  .meta({
    id: "DaemonState",
    description:
      "The daemon as a whole, first match wins: `shutting_down` (a clean shutdown has begun: only `daemon.status` still answers, and the process exits within the shutdown's deadline), `stopped` (the kill switch is on: no session runs, nothing is sent, no job starts; messages are queued), `limited` (an adapter lacks its secrets: the console runs alone), `adapter_disconnected` (every secret is set but an adapter is not connected), `running`.",
  });
export type DaemonState = z.infer<typeof DaemonState>;

export const AdapterStatus = z
  .object({
    name: z.string().describe("Adapter name, e.g. `lark`."),
    connected: z.boolean().describe("Whether the adapter is connected."),
    missingSecrets: z
      .array(z.string())
      .describe("Secrets it still needs, names only; empty once all are set."),
    error: z.string().optional().describe("Why it is not connected, never holding a secret value."),
  })
  .meta({ id: "AdapterStatus", description: "One chat adapter." });

export const ToolHostCheck = z
  .object({
    checkedAt: Timestamp.describe(
      "When the oldest answer this check uses was probed: a host's answer is reused for 60 seconds.",
    ),
    hosts: z
      .array(
        z.object({
          host: z.string().describe("A host a pack tool declares (`hosts` in its tools.yaml), as declared."),
          reachable: z
            .boolean()
            .describe(
              "A TCP connection to it on port 443 opened within 2 seconds, the name lookup included.",
            ),
        }),
      )
      .describe(
        "The hosts checked, in the order the tools declare them. Names and IP addresses only: a wildcard pattern names no one host to try.",
      ),
    tool: z
      .string()
      .optional()
      .describe(
        "The tool whose failure started the check (it timed out, or failed with a network error); absent for a `daemon.hostCheck`.",
      ),
  })
  .meta({
    id: "ToolHostCheck",
    description:
      "Whether the hosts pack tools declare answer from this machine: fushid's own TCP connect, outside any sandbox. None answering usually means the network or a VPN is down.",
  });
export type ToolHostCheck = z.infer<typeof ToolHostCheck>;

export const ProgramCheck = z
  .object({
    checkedAt: Timestamp.describe("When the check ran."),
    programs: z
      .array(
        z.object({
          program: z
            .string()
            .describe(
              "The program as the tools name it (`command[0]`): a name on PATH, or an absolute path.",
            ),
          path: z.string().optional().describe("Its resolved real path; absent when it isn't found."),
          version: z
            .string()
            .optional()
            .describe(
              "The version recorded, read from what its probe printed (`--version`, or the pack's `versionArgs`): the capture of the pack's `versionPattern` when it sets one; else a number named by the word `version` or a `v`, else the first version number that isn't an IPv4 address or a clock time, else the first that is, else its first line. When this check's probe failed, the last one read.",
            ),
          versionError: z
            .string()
            .optional()
            .describe(
              "Why this check read no version: the probe timed out, exited non-zero, or printed nothing (nothing the pack's `versionPattern` matches).",
            ),
          sha256: z
            .string()
            .optional()
            .describe("The sha256 of its file (the binary, or a script CLI's entry file)."),
          since: Timestamp.optional().describe("When this path, hash and version were first recorded."),
          tools: z
            .array(z.string())
            .describe(
              "The loaded tools that run it; an interpreter's tools that run a pinned source script are left out.",
            ),
          change: z
            .object({
              at: Timestamp.describe("When fushid saw the change."),
              fromVersion: z.string().optional().describe("The version before, when one was read."),
              toVersion: z.string().optional().describe("The version after, when one was read."),
              fromSha256: z.string().describe("The file's sha256 before."),
              toSha256: z.string().describe("The file's sha256 after."),
            })
            .optional()
            .describe(
              "The last change of its hash or version; `fushi doctor` warns about one less than 7 days old.",
            ),
          expected: z
            .array(
              z.object({
                pack: z.string().describe("The pack whose `pack.yaml` sets the range."),
                range: z.string().describe("The versions its tools expect (`programs.<program>.expect`)."),
                inRange: z
                  .boolean()
                  .optional()
                  .describe(
                    "Whether the recorded version is in the range; absent when it can't be compared.",
                  ),
              }),
            )
            .optional()
            .describe(
              "The packs' expected version ranges; a version outside one is a `fushi doctor` warning.",
            ),
          problem: z
            .string()
            .optional()
            .describe("Why it isn't checked now: not found on fushid's PATH, or its file can't be read."),
        }),
      )
      .describe("Each distinct program the loaded pack tools run, by name."),
  })
  .meta({
    id: "ProgramCheck",
    description:
      "The programs pack tools run (CLI version drift): each one's path, file hash and version, read by a probe in the runner's sandbox with no network. A change is told to the owner once; nothing is ever blocked.",
  });
export type ProgramCheck = z.infer<typeof ProgramCheck>;

export const DaemonStatus = z
  .object({
    serverVersion: z.string().describe("fushid build version."),
    commit: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/)
      .optional()
      .describe(
        "The commit fushid's code runs from: its slot's `.fushi-release.json`, or its checkout's HEAD, when it knows it.",
      ),
    version: z
      .string()
      .optional()
      .describe(
        "The release fushid runs: its slot's `git describe` (`v0.3.0`), or `dev <commit>` for a checkout that isn't a release slot.",
      ),
    trial: z
      .boolean()
      .optional()
      .describe(
        "True while this fushid runs on trial after an upgrade's switch: it makes itself `current` after a minute of good health, or gives up and the next start runs the old version.",
      ),
    schema: z.int().min(0).optional().describe("The registry's schema version."),
    floor: z
      .int()
      .min(1)
      .optional()
      .describe("The registry's schema floor: the oldest schema a fushid may know and still run on it."),
    upgrade: z
      .object({
        id: z.string().describe("The upgrade's ID."),
        state: z
          .enum(["preparing", "offered", "draining", "asking", "switching", "trial"])
          .describe("Where the open upgrade stands."),
        to: z.string().optional().describe("The release it installs, once known."),
      })
      .optional()
      .describe("The open `/fushi upgrade`, if any: a terminal deploy refuses while one is open."),
    releaseCheck: z
      .object({
        checkedAt: Timestamp.optional().describe(
          "When FUSHI's releases were last scanned on GitHub (hourly, and at each `/fushi upgrade`); absent before the first scan.",
        ),
        available: z
          .string()
          .optional()
          .describe(
            "The release `/fushi upgrade` would offer: the newest one above live that passes every check (annotated, on main, not moved, a published GitHub Release, the schema floor).",
          ),
        refused: z
          .string()
          .optional()
          .describe(
            "When none is available: why the newest release above live can't be installed (a schema floor, a moved tag), in one sentence. A withdrawn or unpublished Release isn't named.",
          ),
        notOnMain: z
          .array(
            z.object({
              tag: z.string().describe("The release tag."),
              commit: z.string().describe("Its commit, abbreviated."),
            }),
          )
          .describe(
            "Release tags newer than live (and than `available`) whose commit isn't on main: named, never offered.",
          ),
      })
      .optional()
      .describe(
        "What the last scan of FUSHI's releases says about versions newer than live, kept by fushid and refreshed after each hourly scan: reading it makes no request to GitHub.",
      ),
    pid: z.int().min(1).describe("fushid's process ID."),
    supervisor: z
      .enum(["launchd", "manual"])
      .describe("`launchd` when fushid runs as FUSHI's LaunchAgent, `manual` when it was started by hand."),
    persona: z.string().describe("The persona this daemon runs."),
    startedAt: Timestamp.describe("When the daemon process started."),
    state: DaemonState.describe("The daemon's state."),
    stopped: z.boolean().describe("The kill switch is on: same as `state` `stopped`."),
    limited: z
      .boolean()
      .describe("An adapter lacks its secrets (a limited start); independent of `stopped`."),
    stoppedAt: Timestamp.optional().describe("While `stopped`: when the kill switch went on."),
    stoppedBy: z
      .string()
      .optional()
      .describe("While `stopped`: who turned it on (`console`, or the owner's internal id)."),
    adapters: z.array(AdapterStatus).describe("Chat adapters."),
    sessions: z
      .object({
        active: z.int().min(0).describe("Sessions with status `active`."),
        stopped: z.int().min(0).describe("Sessions with status `stopped`."),
      })
      .describe("Session counts."),
    approvalsPending: z.int().min(0).describe("Approvals waiting for a decision."),
    arrivedWhileStopped: z
      .int()
      .min(0)
      .describe(
        "Messages in the arrived-while-away list (they arrived while FUSHI was stopped, or the history read at start found them from while fushid was down) that wait for the owner to pick (`inbound.list`).",
      ),
    headSeq: z.int().min(0).describe("`seq` of the latest durable event; 0 before the first."),
    packs: z
      .array(
        z.object({
          name: z.string().describe("The pack's name, e.g. `git`."),
          version: z.string().describe("The pack's version."),
          tools: z.int().min(0).describe("Tool manifests it adds."),
          skills: z.int().min(0).describe("Skills it adds."),
          docs: z.int().min(0).describe("Knowledge docs it adds."),
          alertSources: z.int().min(0).describe("Alert shapes its policy declares."),
        }),
      )
      .optional()
      .describe("The packs loaded at start, in load order; absent from a daemon that doesn't report packs."),
    packsRefused: z
      .array(
        z.object({
          name: z.string().describe("The pack's name."),
          reason: z.string().describe("Why it was not loaded."),
        }),
      )
      .optional()
      .describe("Packs listed in the persona config that were not loaded, with why."),
    taint: z
      .object({
        active: z
          .array(
            z.object({
              key: z.string().describe("`<pack>/<tool>`, e.g. `acme/logs_query`."),
              mode: z
                .enum(["mark", "clean"])
                .describe(
                  "`mark`: the tool's result marks every session; `clean`: it keeps an owner session clean.",
                ),
              dataClass: z.string().describe("The tool's declared data class, unchanged by the override."),
              hash: z.string().describe("The tool's manifest hash as loaded (what a `clean` override pins)."),
            }),
          )
          .describe("Overrides in force, sorted by key."),
        problems: z
          .array(
            z.object({
              key: z.string().describe("`<pack>/<tool>`, as config.yaml has it."),
              kind: z
                .enum(["pack_not_loaded", "tool_missing", "hash_mismatch", "clean_passthrough"])
                .describe(
                  "Why it isn't in force: its pack isn't loaded, the pack has no such tool (renamed or removed), the tool's manifest hash isn't the pinned one, or `clean` names a passthrough tool.",
                ),
              detail: z.string().describe("What is wrong and what to do, in a line."),
              hash: z.string().optional().describe("The tool's manifest hash as loaded, when the tool is."),
            }),
          )
          .describe("Overrides not in force (each fails closed: the tool marks by its data class)."),
      })
      .optional()
      .describe(
        "The owner's taint per pack tool (config.yaml `sessions.taint`, read at start; safeguards §4); absent when none is configured.",
      ),
    research: z
      .object({
        offered: z
          .boolean()
          .describe("Whether sessions are offered `research` (the quarantined researcher)."),
        missing: z
          .string()
          .optional()
          .describe(
            "When it isn't: the config setting that's missing (`research.enabled`, `company.domains`).",
          ),
        note: z
          .string()
          .optional()
          .describe(
            "When it is offered with no `company.domains`: why (`research.internalNetwork: false`, no internal network).",
          ),
      })
      .optional()
      .describe(
        "The quarantined researcher (safeguards §5); absent from a daemon whose runtime has no research model.",
      ),
    toolHosts: ToolHostCheck.optional().describe(
      "The last check of pack tools' hosts: after a session's tool timed out or failed with a network error, or a `daemon.hostCheck` (`fushi doctor`). Absent before the first.",
    ),
    programs: ProgramCheck.optional().describe(
      "The last check of the programs pack tools run: at each pack load, hourly, and at a `daemon.programCheck` (`fushi doctor`). Absent before the first.",
    ),
    toolHealth: z
      .array(
        z.object({
          tool: z.string().describe("The loaded tool's name."),
          pack: z.string().optional().describe("The pack it came from."),
          state: z
            .enum(["working", "setup", "failing", "unknown"])
            .describe(
              "FUSHI's own verdict: `working` (a call or check passed), `setup` (likely a FUSHI setup problem: its sandbox refused it something), `failing` (its check fails too, for a cause FUSHI couldn't see), `unknown` (not checked yet).",
            ),
          since: z.string().optional().describe("When it entered that state (ISO 8601)."),
          words: z
            .string()
            .describe(
              "FUSHI's line for it, as `pack_request show` gives it: what likely blocked it and the pack fix.",
            ),
          diagnosable: z
            .boolean()
            .describe(
              "Whether FUSHI can diagnose it: it declares a `check`, it may run again on its own, or its calls are watched (`config.yaml` `toolHealth.captureCalls`).",
            ),
        }),
      )
      .optional()
      .describe(
        "Each loaded manifest tool's health (owner decision 2026-12-10): from checks at load, failures' diagnoses and calls. Absent when fushid keeps none.",
      ),
    toolCapture: z
      .object({
        watched: z
          .int()
          .min(0)
          .describe("Calls that ran with a log reader of their own since fushid started."),
        missed: z
          .int()
          .min(0)
          .describe(
            "Calls that should have had one but ran without it: the reader didn't start or attach in time.",
          ),
        lastMiss: z
          .object({
            at: z.string().describe("When (ISO 8601)."),
            why: z.string().describe("fushid's reason, e.g. that no header came in time."),
          })
          .optional()
          .describe("The last such call."),
      })
      .optional()
      .describe(
        "Calls of tools FUSHI can't otherwise diagnose, watched by their own log reader (`config.yaml` `toolHealth.captureCalls`). Absent when fushid keeps none.",
      ),
    configRenamed: z
      .array(
        z.object({
          old: z
            .string()
            .describe("The key's old name, as config.yaml has it, e.g. `sessions.companyHosts`."),
          now: z.string().describe("Its new name, e.g. `sessions.internalHosts`."),
        }),
      )
      .optional()
      .describe(
        "config.yaml keys still under an old name, each read as its new one (`fushi doctor` says to rename them); absent when there are none.",
      ),
  })
  .meta({ id: "DaemonStatus", description: "The daemon's state." });
export type DaemonStatus = z.infer<typeof DaemonStatus>;

export const Chat = z
  .object({
    chatId: id.describe("The chat (internal id)."),
    name: z.string().optional().describe("Its name as fushid last saw it; absent when unknown."),
    handle: z
      .string()
      .optional()
      .describe("A group's short name from the ACL (`checkout-team`), when it has one."),
    kind: z
      .enum(["owner_dm", "team", "oncall"])
      .describe("`owner_dm`: the owner's DM with FUSHI; else the group's kind from the ACL."),
    mode: z
      .enum(["active", "mention", "post_only"])
      .describe(
        "When FUSHI answers there: every message (`active`; the owner's DM), when mentioned, or only on the owner's instruction (`post_only`).",
      ),
  })
  .meta({ id: "Chat", description: "A chat FUSHI works in: an allowlisted group or the owner's DM." });
export type Chat = z.infer<typeof Chat>;

export const MemoryFact = z
  .object({
    scope: MemoryScope.describe("The memory the fact is in."),
    factId: FactId.describe("The fact's id."),
    title: z.string().describe("The fact's line in the memory index."),
    updatedAt: Timestamp.describe("Last write."),
    bytes: z.int().min(0).describe("Size of the fact's text in bytes."),
  })
  .meta({ id: "MemoryFact", description: "One remembered fact, as listed." });
export type MemoryFact = z.infer<typeof MemoryFact>;

export const InboundReason = z
  .enum(["busy", "session_stopped", "arrived_while_stopped", "arrived_while_down"])
  .meta({
    id: "InboundReason",
    description:
      "Why a message waits: its session was running a turn, its session was stopped (`sessions.stop`), it arrived while FUSHI was stopped, or it was sent while fushid was down and found by the history read at start. The last two make up the arrived-while-away list.",
  });

export const InboundItem = z
  .object({
    queueId: z.int().min(1).describe("Position in the queue; rises in arrival order."),
    chatId: id.describe("The chat it arrived in (internal id)."),
    episodeId: id.optional().describe("The episode routing put it in, if known."),
    sessionId: id.optional().describe("The session it was for, if one existed."),
    from: id.describe("Who sent it (internal id)."),
    receivedAt: Timestamp.describe("When it arrived."),
    reason: InboundReason.describe("Why it waits."),
    number: z
      .int()
      .min(1)
      .optional()
      .describe(
        "Its number in the open arrived-while-away list (the owner picks by number; alerts are numbered first); stable while that list is open.",
      ),
    alert: z
      .literal(true)
      .optional()
      .describe("Present when it came from an allowlisted alert source (read as data only)."),
    text: z.string().max(ENTRY_MAX_CHARS).describe("The message text, at most 16 KiB; longer text is cut."),
    truncated: z.literal(true).optional().describe("Present when `text` was cut."),
  })
  .meta({ id: "InboundItem", description: "A message waiting in the inbound queue." });
export type InboundItem = z.infer<typeof InboundItem>;

export const Topic = z
  .string()
  .regex(/^(?:sessions|approvals|jobs|daemon|evals|session:\S{1,200})$/, "topic")
  .meta({
    id: "Topic",
    description:
      "What to receive: `sessions` (`session.updated` for every session), `session:<sessionId>` (that session's `session.updated`, `session.message`, `session.delta` and its approvals), `approvals` (`approval.*`), `jobs` (`job.*`), `daemon` (`daemon.status`), `evals` (`eval.progress`).",
  });

// ---- Events ----

const stopEffects = z
  .object({
    turnsInterrupted: z.int().min(0).describe("Running turns sent the interrupt."),
    toolsKilled: z.int().min(0).describe("Running tool commands and manifest calls killed."),
    jobRunsInterrupted: z.int().min(0).describe("Job runs in progress cut off."),
    sendsDropped: z.int().min(0).describe("Replies waiting in the outbox dropped."),
    approvalsCancelled: z.int().min(0).describe("Pending approvals denied (`resolvedReason: stopped`)."),
  })
  .describe("Counts of what was signalled; the stop returns without waiting for processes to exit.");

const sessionStopEffects = z
  .object({
    turnsInterrupted: z.int().min(0).max(1).describe("The running turn, if any, sent the interrupt."),
    toolsKilled: z.int().min(0).describe("Running tool commands, manifest calls and subagents killed."),
    sendsDropped: z.int().min(0).describe("The session's replies waiting in the outbox dropped."),
    approvalsCancelled: z
      .int()
      .min(0)
      .describe("The session's pending approvals denied (`resolvedReason: stopped`)."),
    followupsCancelled: z.int().min(0).describe("The session's follow-ups cancelled."),
  })
  .describe("Counts of what was signalled; the stop returns without waiting for processes to exit.");

/** Event payloads (the envelope's `data`); each description says when the event is sent. */
export const events = {
  "session.updated": z
    .object({ session: SessionSummary.describe("The session after the change.") })
    .describe(
      "A session was created, or its status, `turn`, label, topic or outside-content mark changed. Not sent per message (that is `session.message`) or for activity alone.",
    ),
  "session.message": z
    .object({
      sessionId: id.describe("The session."),
      entry: TranscriptEntry.describe("The complete entry."),
    })
    .describe(
      "A complete transcript entry was recorded (a user message, an assistant reply, a tool result).",
    ),
  "session.delta": z
    .object({
      sessionId: id.describe("The session."),
      entryId: id.describe("The assistant entry being written."),
      offset: z.int().min(0).describe("Where `text` starts in the entry, in UTF-16 code units."),
      text: z.string().min(1).max(DELTA_MAX_CHARS).describe("The next piece of text."),
    })
    .describe(
      "Live only: more text of an assistant reply being written, at most every 100 ms or at a sentence end. Never stored or replayed and carries no `seq`. Append when `offset` equals the text so far, ignore overlap, and on a gap call `sessions.show`.",
    ),
  "approval.requested": z
    .object({ approval: Approval.describe("The new approval, status `pending`.") })
    .describe("An action is waiting for the owner."),
  "approval.resolved": z
    .object({
      approvalId: id.describe("The approval."),
      sessionId: id.describe("The session that asked."),
      status: z
        .enum(["approved", "denied", "expired", "cancelled"])
        .describe("The decision; `cancelled`: a restart cancelled it (not refused)."),
      decidedAt: Timestamp.describe("When it was decided or expired."),
      via: z.enum(["console", "chat", "timeout"]).describe("Where it was decided; `timeout` for expiry."),
      resolvedReason: z
        .string()
        .optional()
        .describe("Why, when not by the owner's tap: `session killed`, `stopped`."),
    })
    .describe("An approval was decided or expired."),
  "approval.ran": z
    .object({
      approvalId: id.describe("The approval."),
      sessionId: id.describe("The session that asked."),
      at: Timestamp.describe("When the action finished."),
      outcome: z.enum(["succeeded", "failed"]).describe("How the recorded action ended."),
      error: z.string().optional().describe("Why it failed."),
    })
    .describe(
      "An approved action finished. A stop, of FUSHI or of the action's session, cancels pending approvals and kills a running one.",
    ),
  "job.updated": z
    .object({ job: JobSummary.describe("The job after the change; `status` may be `deleted`.") })
    .describe("A job was created, paused, resumed, deleted, or its next run changed."),
  "job.ran": z
    .object({
      jobId: id.describe("The job."),
      slot: Timestamp.describe("The scheduled time of this run; a job runs at most once per slot."),
      at: Timestamp.describe("When the run ended."),
      outcome: JobOutcome.describe("How the run ended."),
      sessionId: id.optional().describe("The session the run used."),
      reason: z
        .enum(["stopped", "overlap", "destination", "missed"])
        .optional()
        .describe(
          "Why a run was `skipped`: FUSHI was stopped, the previous run was still going, the destination check failed, or the slot was missed (asleep or down) and too old to catch up.",
        ),
      error: z.string().optional().describe("Why a run `failed`; `stopped` for a run cut off by a stop."),
      lateMs: z
        .int()
        .min(0)
        .optional()
        .describe(
          "A caught-up run: how long after its slot it started (the machine slept, or fushid was down).",
        ),
      manual: z.boolean().optional().describe("The owner started this run by hand (`jobs.run`)."),
    })
    .describe("A timed job or a follow-up finished or skipped a run."),
  "eval.progress": z
    .object({
      run: z.string().describe("The run folder's name under `~/.fushi/evals/runs/`."),
      kind: z
        .enum(["started", "variant", "done"])
        .describe("The run started, a variant ended, or the run ended."),
      variants: z.number().int().nonnegative().optional().describe("`started`: the replays planned."),
      estimateUsd: z.number().nonnegative().optional().describe("`started`: the estimate, judge included."),
      caseId: EvalCaseId.optional().describe("`variant`: the case."),
      variant: z.string().optional().describe("`variant`: the variant."),
      repeat: z.number().int().min(1).optional().describe("`variant`: which replay of it."),
      status: z
        .enum(["graded", "aborted", "judge_failed", "done", "stopped"])
        .optional()
        .describe(
          "`variant`: graded, aborted (cost cap, kill switch, time limit) or no verdict; `done`: done or stopped.",
        ),
      abort: z.string().optional().describe("Why a variant was aborted."),
      turns: z.number().int().nonnegative().optional().describe("`variant`: its turns."),
      costUsd: z.number().nonnegative().optional().describe("`variant`: its cost, judge included."),
      line: z.string().optional().describe("One line for the terminal: `C04 oncall ✓ 3 turns $0.41`."),
      report: z.string().max(200_000).optional().describe("`done`: the report as text (`report.md`)."),
    })
    .describe(
      "T17: an eval run's progress (topic `evals`): its start, each variant's end, and its end with the report.",
    ),
  "daemon.status": z
    .object({ status: DaemonStatus.describe("The daemon's state after the change.") })
    .describe(
      "At start, when the kill switch goes on or off, and when the state or an adapter changes (connects, disconnects, fails). Not for count changes: read those with `daemon.status`.",
    ),
} as const;
export type EventName = keyof typeof events;
export const EVENT_NAMES = Object.keys(events) as EventName[];
export type EventData<E extends EventName> = z.infer<(typeof events)[E]>;
/** Live events: never stored, never replayed, no `seq`. */
export const LIVE_EVENTS: readonly EventName[] = ["session.delta"];
export const isLive = (event: string): boolean => (LIVE_EVENTS as readonly string[]).includes(event);

export const EventNameSchema = z
  .enum(EVENT_NAMES as [EventName, ...EventName[]])
  .meta({ id: "EventName", description: "An event name from the event table." });

/** The topics an event is sent on; a connection subscribed to several gets it once. */
export function eventTopics(event: string, data: unknown): string[] {
  const d = (data ?? {}) as Record<string, unknown>;
  const sid = (v: unknown) => (typeof v === "string" ? [`session:${v}`] : []);
  switch (event) {
    case "session.updated":
      return ["sessions", ...sid((d.session as { sessionId?: unknown } | undefined)?.sessionId)];
    case "session.message":
    case "session.delta":
      return sid(d.sessionId);
    case "approval.requested":
      return ["approvals", ...sid((d.approval as { sessionId?: unknown } | undefined)?.sessionId)];
    case "approval.resolved":
    case "approval.ran":
      return ["approvals", ...sid(d.sessionId)];
    case "job.updated":
    case "job.ran":
      return ["jobs"];
    case "daemon.status":
      return ["daemon"];
    case "eval.progress":
      return ["evals"];
    default:
      return [];
  }
}

// ---- Methods: one table, params (strict) and results ----

export interface MethodSpec {
  /** One line: what the method does. */
  summary: string;
  params: z.ZodObject;
  result: z.ZodType;
  /** Changes daemon state: the request must carry an idempotencyKey. */
  mutates: boolean;
  /** Params never echoed, logged or stored with the idempotency key. */
  redact?: readonly string[];
  /** Errors this method returns for its own reasons, beyond those any request can get. */
  errors?: Partial<Record<ErrorCode, string>>;
}

const p = <S extends z.ZodRawShape>(shape: S) => z.object(shape).strict();
const bySession = p({ sessionId: id.describe("The session.") });
const byJob = p({ jobId: id.describe("The job.") });
const sessionResult = (what: string) =>
  z.object({ session: SessionSummary.describe(`The session ${what}.`) });
const jobResult = (what: string) => z.object({ job: JobSummary.describe(`The job ${what}.`) });
const page = (method: keyof typeof LIST_LIMITS) => ({
  cursor: Cursor.optional().describe("Continue after the page that returned this `nextCursor`."),
  limit: z
    .int()
    .min(1)
    .max(LIST_LIMITS[method].max)
    .optional()
    .describe(`At most this many items; default ${LIST_LIMITS[method].default}.`),
});
const nextCursor = Cursor.optional().describe("Present when more items follow: pass it as `cursor`.");
const BAD_CURSOR = "`cursor` was not returned by this method (`details.reason: bad_cursor`).";
const NOT_FOUND_SESSION = "No session with this id.";
const CLOSED = "The session is `closed` (`reason: closed`).";
const NO_JOB = "No job with this id, or it was deleted.";

export const methods = {
  "daemon.status": {
    summary: "Reports the daemon's state.",
    params: p({}),
    result: DaemonStatus,
    mutates: false,
  },
  "daemon.stop": {
    summary:
      "The kill switch, a full stop like Ctrl+C: running turns are interrupted and tools killed, waiting replies dropped, pending approvals cancelled, and nothing new starts; messages that arrive are recorded, not handled. Only fushid's own messages to the owner's DM still go out. The console keeps working; a stop while stopped changes nothing.",
    params: p({}),
    result: z.object({
      status: DaemonStatus.describe("The daemon's state after the stop, `stopped`."),
      effects: stopEffects,
    }),
    mutates: true,
  },
  "daemon.shutdown": {
    summary:
      "A clean shutdown of the fushid process (not the kill switch): new work stops, running turns are interrupted and each session saved (their messages come back as the sessions' next turns after the next start), unsent replies stay in the outbox, then fushid exits 0, and launchd leaves it down; with `restart` it exits 75 and launchd starts it again at once (the launcher runs `app/next` if a switch wrote one). Answered before the shutdown begins; past the deadline fushid exits non-zero and launchd restarts it. A retry with the same key after the restart returns the stored result and shuts nothing down.",
    params: p({
      restart: z
        .boolean()
        .optional()
        .describe("Exit 75 instead of 0, so launchd starts fushid again (a terminal deploy's switch)."),
    }),
    result: z.object({
      deadline: Timestamp.describe("fushid exits by then; past it, non-zero."),
    }),
    mutates: true,
  },
  "daemon.hostCheck": {
    summary:
      "Checks whether the hosts the loaded pack tools declare are reachable from this machine now (`fushi doctor`): a TCP connection to port 443 of each, 2 seconds at most, in parallel, at most 16 hosts; a host probed in the last 60 seconds isn't probed again. Changes nothing but `daemon.status`'s `toolHosts`.",
    params: p({}),
    result: ToolHostCheck,
    mutates: false,
  },
  "daemon.programCheck": {
    summary:
      "Checks the programs the loaded pack tools run now (`fushi doctor`): each one's path, file hash and version, read by its version probe in the runner's sandbox with no network, 5 seconds at most each. Records what changed and tells the owner once per change, as the hourly check does; blocks nothing.",
    params: p({}),
    result: ProgramCheck,
    mutates: false,
  },
  "daemon.env": {
    summary:
      "The environment sessions get from the owner's login shell: names only, never values. What each profile gets, and what was dropped and why.",
    params: p({}),
    result: z.object({
      shell: z.string().describe("The shell fushid captures the environment from."),
      capturedAt: Timestamp.optional().describe("The last good capture; absent before the first."),
      error: z
        .string()
        .optional()
        .describe("Why the last capture failed (the last good one stays in use); never holds a value."),
      profiles: z
        .object({
          owner: z.array(z.string()).describe("Variable names owner sessions get."),
          coding: z.array(z.string()).describe("Variable names coding sessions get."),
          group: z.array(z.string()).describe("Variable names group sessions get (fushid's basics only)."),
        })
        .describe("Per session profile, sorted."),
      dropped: z
        .array(
          z.object({
            name: z.string().describe("The variable's name."),
            reason: z.string().describe("Why it was dropped, e.g. `secret-like name`."),
          }),
        )
        .describe("Variables of the shell that no session gets, sorted by name."),
    }),
    mutates: false,
  },
  "daemon.skills": {
    summary:
      "The skills each kind of session gets from the lock (owner, each repo's coding sessions; group sessions get none), where each comes from, the pinned sources, and the skills updates waiting for the owner.",
    params: p({}),
    result: z.object({
      kinds: z
        .array(
          z.object({
            kind: z.string().describe("The session kind: `owner`, `coding/<repo id>` or `group`."),
            skills: z
              .array(
                z.object({
                  name: z.string().describe("The skill's name."),
                  from: z
                    .string()
                    .describe(
                      "Where it comes from: `<source>@<commit>`, a pack, or the repo's own at the base commit.",
                    ),
                  loaded: z.boolean().describe("Whether new sessions of this kind get it now."),
                  reason: z.string().optional().describe("Why it isn't loaded, when it isn't."),
                }),
              )
              .describe("In the lock's order."),
          }),
        )
        .describe("One entry per session kind."),
      sources: z
        .array(
          z.object({
            id: z.string().describe("The source's id."),
            pin: z.string().optional().describe("The pinned commit (40 hex characters)."),
          }),
        )
        .describe("The lock's pinned sources."),
      lines: z
        .array(z.string())
        .describe("Each source's pin, upstream head, last check and kept snapshots, as text."),
      pending: z
        .array(
          z.object({
            offerId: z.string().describe("The update offer."),
            source: z.string().describe("The source that moved."),
            from: z
              .string()
              .optional()
              .describe("The pinned commit it moved from; absent when not pinned yet."),
            to: z.string().describe("The upstream commit offered."),
            flags: z
              .array(z.string())
              .describe("Risk flags: owner-session skills or typed-tool scripts changed."),
            at: Timestamp.describe("When it was offered."),
          }),
        )
        .describe("Updates offered and not decided, newest first."),
      lockInvalid: z
        .string()
        .optional()
        .describe("Why lock.yaml on disk isn't in force (the last good lock is); absent when it is."),
      off: z
        .array(
          z.object({
            kind: z.string().describe("The session kind: `owner` or `coding/<repo id>`."),
            count: z
              .number()
              .int()
              .nonnegative()
              .describe("Skills it could have (`skills.available`) that are off for it."),
          }),
        )
        .optional()
        .describe("Per kind, how many available skills are off; absent when they couldn't be counted."),
    }),
    mutates: false,
  },
  "skills.available": {
    summary:
      "Skills management: every skill that can be enabled, by where it comes from (each pinned source's snapshot, the loaded packs, each coding repo's own skills at its read commit), each with its description and the kinds it is on for. Read only.",
    params: p({
      source: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe("Only this source's skills (a `skills.sources` id); omit for all."),
    }),
    result: z.object({
      ok: z.boolean().describe("False when `source` names no source (`lines` says so)."),
      kinds: z
        .array(z.string())
        .describe("The kinds skills can be enabled for: `owner`, then `coding/<repo id>` per coding repo."),
      groups: z
        .array(
          z.object({
            from: z
              .enum(["source", "packs", "repo"])
              .describe("A pinned source, the loaded packs, or a coding repo's own skills."),
            id: z.string().describe("The source's id, `packs`, or the repo's id."),
            commit: z
              .string()
              .optional()
              .describe("The commit its skills are read at: a source's pin, a repo's read commit."),
            note: z
              .string()
              .optional()
              .describe("Why its skills can't be listed: not pinned, no snapshot yet, no skills folder."),
            kinds: z.array(z.string()).describe("The kinds its skills can be enabled for."),
            skills: z
              .array(
                z.object({
                  name: z.string().describe("The skill's name (its folder's)."),
                  entry: z
                    .string()
                    .describe(
                      "What `skills.enable` takes for it: `<source>:<name>`, or the bare name for a pack's or a repo's own.",
                    ),
                  folder: z
                    .string()
                    .optional()
                    .describe("Its folder in the source or repo; for a pack's, the pack's name."),
                  description: z
                    .string()
                    .optional()
                    .describe("Its SKILL.md's `description`, on one line, cut at 100 characters."),
                  on: z.array(z.string()).describe("The kinds it is on for."),
                }),
              )
              .describe("By name."),
          }),
        )
        .describe("Sources by id, then the packs, then each coding repo."),
      lines: z.array(z.string()).describe("The same as text, as `/fushi skills available` shows it."),
    }),
    mutates: false,
  },
  "skills.show": {
    summary:
      "Skills management: one skill's SKILL.md where the lock would read it (a source's at its pinned commit, a pack's, a repo's own at its read commit), cut at 3000 characters, with where to read the rest. Read only: it enables nothing.",
    params: p({
      skill: z
        .string()
        .min(1)
        .max(120)
        .describe(
          "`<source>:<skill>`, or a bare name (a pack's, a coding repo's own, or the one source with it).",
        ),
    }),
    result: z.object({
      ok: z
        .boolean()
        .describe("False when the name resolves to nothing, or to more than one place (`text` says why)."),
      entry: z.string().optional().describe("The skill as the lock names it."),
      at: z
        .string()
        .optional()
        .describe("Where it was read, e.g. `team at 3f9c2e1a0b4d (skills/alpha/SKILL.md)`."),
      on: z.array(z.string()).optional().describe("The kinds it is on for."),
      path: z
        .string()
        .optional()
        .describe("Where to read all of it: the snapshot's file, or the git command for a repo's own."),
      text: z.string().describe("The SKILL.md (at most 3000 characters, cut at a line end), or why not."),
      chars: z.number().int().nonnegative().optional().describe("The whole file's length in characters."),
      truncated: z.boolean().optional().describe("Whether `text` was cut."),
      lines: z.array(z.string()).describe("The reply as text, as `/fushi skills show` gives it."),
    }),
    mutates: false,
  },
  "skills.enable": {
    summary:
      "Skills management: adds a skill to a session kind's list in the persona's lock.yaml, as the owner's `/fushi skills enable` does: a backup beside the file, the YAML edited in place (comments and order kept), an audit row `skills.enable` (kind, entry, source, commit). New sessions of that kind get it; running ones keep theirs. Refused (with `ok` false) for `group`, an unknown kind or repo, an unpinned or unknown source, a skill not at the pinned commit, an ambiguous bare name, or a name the kind already has from elsewhere; a skill already on changes nothing.",
    params: p({
      kind: z.string().min(1).max(80).describe("`owner` or `coding/<repo id>`."),
      skill: z
        .string()
        .min(1)
        .max(120)
        .describe("`<source>:<skill>`, or a bare name (a pack's for owner, the repo's own for coding)."),
    }),
    result: z.object({
      ok: z.boolean().describe("False when refused; `text` says why."),
      changed: z.boolean().describe("Whether lock.yaml was written."),
      text: z.string().describe("What happened, as the DM reply says it."),
    }),
    mutates: true,
  },
  "skills.disable": {
    summary:
      "Skills management: removes a skill from a session kind's list in lock.yaml, as `/fushi skills disable` does (backup, in-place edit, audit row `skills.disable`). A bare name matches the kind's entry of that name. One that's already off changes nothing.",
    params: p({
      kind: z.string().min(1).max(80).describe("`owner` or `coding/<repo id>` (any kind the lock lists)."),
      skill: z.string().min(1).max(120).describe("`<source>:<skill>`, or a bare name."),
    }),
    result: z.object({
      ok: z.boolean().describe("False when refused; `text` says why."),
      changed: z.boolean().describe("Whether lock.yaml was written."),
      text: z.string().describe("What happened, as the DM reply says it."),
    }),
    mutates: true,
  },
  "repos.list": {
    summary:
      "Repo clones (docs/m0/walkthroughs/repo-clones.md §2.8): every registered repo and every clone FUSHI keeps under `~/.fushi/repos/`, with its state, size, last good fetch, its default branch's fetched tip and the coding trees on it.",
    params: p({}),
    result: z.object({
      repos: z
        .array(
          z.object({
            id: z.string().describe("The repo id."),
            registered: z
              .boolean()
              .describe(
                "Whether repos.yaml lists it now (with the same remote); a clone kept after removal is not.",
              ),
            state: z
              .string()
              .describe(
                "`waiting`, `cloning`, `ready`, `failed`, `orphaned` or `removing`; `legacy` for an entry with no remote, read from the owner's checkout.",
              ),
            detail: z
              .string()
              .optional()
              .describe(
                "A first clone's progress (`41%`), why it waits (`disk`), or what a legacy entry reads.",
              ),
            sizeBytes: z.int().min(0).optional().describe("The clone's size on disk."),
            lastFetchOkAt: Timestamp.optional().describe(
              "When its last fetch (or the first clone) succeeded.",
            ),
            lastFetchError: z.string().optional().describe("Why the last fetch failed, while it fails."),
            defaultBranch: z.string().optional().describe("The repo's default branch."),
            tip: z
              .string()
              .optional()
              .describe("The default branch's tip as last fetched (40 hex characters)."),
            trees: z.int().min(0).describe("Coding trees made from the clone that still exist."),
            readOnly: z
              .string()
              .optional()
              .describe(
                "Why an `allow: code` entry loaded as `read` (no coding sessions start), when it did.",
              ),
          }),
        )
        .describe("In id order."),
      lines: z.array(z.string()).describe("The same rows as text, as `fushi repos` prints them."),
    }),
    mutates: false,
  },
  "repos.fetch": {
    summary:
      "Repo clones: fetches one repo's clone now (through its queue, joining a running fetch), or tries a waiting or failed first clone again. Nothing runs while FUSHI is stopped or below the disk floor. Audited `repo.fetch` with trigger `owner`.",
    params: p({ repo: z.string().min(1).max(64).describe("The repo id.") }),
    result: z.object({
      ok: z.boolean().describe("Whether the fetch (or the clone's start) succeeded."),
      text: z.string().describe("What happened, e.g. `mono fetched: 23 refs moved, master 9a1b… → 4e07….`"),
    }),
    mutates: true,
    errors: { not_found: "No registered repo by that id." },
  },
  "releases.fetch": {
    summary:
      "Scans FUSHI's releases on GitHub now (`upgrade.github`, through GitHub's REST API, a handful of requests: the tag list, tag objects not seen before, whether a tag's commit is on main), as `/fushi upgrade` does; a tag on another commit than the registry first saw it on is refused and recorded. The scan is kept for `/fushi status` and for an install while GitHub can't be reached.",
    params: p({}),
    result: z.object({
      ok: z.boolean().describe("Whether GitHub could be read."),
      text: z.string().describe("What happened, e.g. `fetched: newest release v0.3.0.`"),
      newest: z.string().optional().describe("The newest installable release tag, if any."),
    }),
    mutates: true,
  },
  "stats.report": {
    summary:
      "T19's usage numbers for this week so far, or the last full week (Monday 00:00 to Monday 00:00 in this machine's time zone): the weekly report's seven rows, computed from the audit log and the registry. Never message text or people's IDs.",
    params: p({
      last: z.boolean().optional().describe("The last full week instead of this week so far."),
    }),
    result: UsageReport,
    mutates: false,
  },
  "evals.list": {
    summary:
      "T17: the eval cases under `~/.fushi/evals/cases/` with their status, variants and recordings, and the live recordings not saved as a case yet. Read from the files; never message text.",
    params: p({}),
    result: z.object({
      cases: z.array(EvalCaseSummary).describe("Every case, by ID."),
      unsaved: z
        .object({
          recordings: z.number().int().nonnegative().describe("Live recordings not saved as a case."),
          bytes: z.number().int().nonnegative().describe("Their size on disk."),
        })
        .describe("Kept 14 days, at most 1 GiB."),
      recording: z
        .boolean()
        .describe("Whether the Recorder and the save cards are on (`/fushi evals on|off`)."),
    }),
    mutates: false,
  },
  "evals.show": {
    summary:
      "T17: one eval case: its summary, the truth, the sub-questions, the notes and each variant's message count and dial.",
    params: p({ caseId: EvalCaseId.describe("The case.") }),
    result: z.object({
      case: EvalCaseSummary.describe("The case."),
      questions: z
        .array(
          z.object({
            ask: z.string().describe("The sub-question."),
            answer: z.string().describe("Its answer, or `unknown`: ungraded."),
          }),
        )
        .describe("The sub-questions, in order."),
      notes: z.array(z.string()).describe("Notes on the data's limits, for the judge."),
      messages: z
        .array(
          z.object({
            variant: z.string().describe("The variant."),
            count: z.number().int().nonnegative().describe("Its messages."),
            dial: z.string().optional().describe("The session's dial as it ran, for a live case."),
          }),
        )
        .describe("Each variant's size."),
      path: z.string().describe("The case's folder."),
    }),
    mutates: false,
    errors: { not_found: "No such case, or its case.yaml doesn't validate (the message says which)." },
  },
  "evals.cause": {
    summary:
      "T17: sets an eval case's `truth`, the owner's one line of what really happened (the last one wins), and makes it ready; the save card, if the case has one, shows the new line. Audited `eval.case_truth`.",
    params: p({
      caseId: EvalCaseId.describe("The case."),
      line: z.string().min(1).max(2000).describe("The cause, one line."),
    }),
    result: z.object({ case: EvalCaseSummary.describe("The case after the change.") }),
    mutates: true,
    errors: { not_found: "No such case." },
  },
  "evals.delete": {
    summary:
      "T17: deletes one eval case with its recordings and its folder in every run (the run totals stay), or one run folder. Audited `eval.case_deleted`.",
    params: p({
      caseId: EvalCaseId.optional().describe("The case to delete."),
      run: z.string().min(1).max(100).optional().describe("Or the run folder to delete."),
    }),
    result: z.object({
      caseId: EvalCaseId.optional().describe("The deleted case."),
      run: z.string().optional().describe("The deleted run folder."),
      runs: z.number().int().nonnegative().describe("Run folders the case was removed from."),
    }),
    mutates: true,
    errors: {
      not_found: "No such case or run.",
      bad_request: "Exactly one of `caseId` and `run`.",
    },
  },
  "evals.forget": {
    summary:
      "T17: deletes live recordings not saved as a case, all of them or those recorded before a date. Saved cases keep theirs. Audited `eval.recordings_pruned`.",
    params: p({
      before: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD")
        .optional()
        .describe("Only recordings from days before this one (this machine's date)."),
    }),
    result: z.object({
      files: z.number().int().nonnegative().describe("Recordings deleted."),
      bytes: z.number().int().nonnegative().describe("Their size."),
    }),
    mutates: true,
  },
  "evals.estimate": {
    summary:
      "T17: what a run would replay and cost, without starting it: the ready cases (all, or those named), their variants and turns, and the estimate from the last run's per-variant cost, else the median live turn's cost times each variant's people messages, plus the judge.",
    params: p({
      cases: z.array(EvalCaseId).min(1).max(200).optional().describe("Only these cases."),
      repeat: z.number().int().min(1).max(5).optional().describe("Replays per variant (default 1)."),
    }),
    result: EvalEstimate,
    mutates: false,
    errors: { not_found: "A named case doesn't exist." },
  },
  "evals.run": {
    summary:
      "T17: an eval run, inside fushid on its own temporary registries with no chat adapter: every ready case's variants (or the named cases'), `parallel` at a time (default 3), each replayed `repeat` times (the majority counts), then graded by the code checks and the judge. Without `yes` it only answers the estimate. With `yes` it starts and answers at once; progress and the report come as `eval.progress` events on topic `evals`, and the files land in `~/.fushi/evals/runs/<run>/`. Each session's cost cap is 3× its variant's estimate; the kill switch stops a run with a partial report. Audited `eval.run`.",
    params: p({
      cases: z.array(EvalCaseId).min(1).max(200).optional().describe("Only these cases."),
      repeat: z.number().int().min(1).max(5).optional().describe("Replays per variant (default 1)."),
      parallel: z
        .number()
        .int()
        .min(1)
        .max(8)
        .optional()
        .describe("Variant replays at once, each on its own registry and cost cap (default 3)."),
      yes: z.boolean().optional().describe("Start it; without it only the estimate is answered."),
    }),
    result: z.object({
      started: z.boolean().describe("Whether the run started."),
      run: z.string().optional().describe("The run folder's name, when it started."),
      estimate: EvalEstimate.describe("What it replays and its estimated cost."),
    }),
    mutates: true,
    errors: {
      not_found: "A named case doesn't exist.",
      conflict: "A run is already going, FUSHI is stopped, or no case is ready.",
    },
  },
  "evals.lint": {
    summary:
      "T17: one case's recordings (or every case's) read under the current tool manifests, read-only: how many can be served, and why the rest can't (an artifact, stale because the argv doesn't parse now, no tool, `serve: false`, user-level), the window they hold and the coarse ones; and what the case itself lacks.",
    params: p({ caseId: EvalCaseId.optional().describe("One case; every case when absent.") }),
    result: z.object({
      cases: z
        .array(
          z.object({
            caseId: EvalCaseId.describe("The case."),
            status: z
              .enum(["draft", "ready", "invalid"])
              .describe("Its status, or `invalid` when case.yaml doesn't validate."),
            recordings: z.number().int().nonnegative().describe("Recording files."),
            usable: z.number().int().nonnegative().describe("Ones the replay may serve."),
            coarse: z.number().int().nonnegative().describe("Usable ones with coarse data."),
            window: z
              .object({ start: z.string().describe("ISO 8601."), end: z.string().describe("ISO 8601.") })
              .optional()
              .describe("The span the usable recordings hold."),
            problems: z.array(z.string()).describe("What keeps it out of a run or weakens it."),
            details: z.array(z.string()).describe("Each unserved recording and why."),
            line: z.string().describe("The one-line summary."),
          }),
        )
        .describe("By case ID."),
    }),
    mutates: false,
    errors: { not_found: "No such case." },
  },
  "evals.check": {
    summary:
      "T17: the judge's spot checks. Without `answers`: up to `n` of a run's judge grades not checked yet (failures first, then at random), each with the truth, the context, FUSHI's sends and the verdict with the sentence that decided it. With `answers`: the owner's agree or disagree for each, kept in `runs/<run>/spotchecks.json`. Both answer the agreement over the last 3 runs; under 5 checks it is too few to show.",
    params: p({
      run: z.string().min(1).max(100).optional().describe("The run; the latest with a report when absent."),
      n: z.number().int().min(1).max(50).optional().describe("Grades to show (default 5)."),
      answers: z
        .array(
          z.object({
            caseId: EvalCaseId.describe("The case."),
            variant: z.string().min(1).max(32).describe("The variant."),
            agree: z.boolean().describe("The owner agrees with the judge."),
            note: z.string().max(1000).optional().describe("Why, optionally."),
          }),
        )
        .max(50)
        .optional()
        .describe("The owner's answers to record."),
    }),
    result: z.object({
      run: z.string().describe("The run."),
      items: z
        .array(
          z.object({
            caseId: EvalCaseId.describe("The case."),
            variant: z.string().describe("The variant."),
            truth: z.string().describe("The case's truth."),
            chatKind: z.string().describe("`dm`, `team` or `oncall`."),
            dial: z.string().optional().describe("The session's dial."),
            messages: z
              .array(
                z.object({ from: z.string().describe("A role."), text: z.string().describe("The message.") }),
              )
              .describe("The askers' messages."),
            sends: z.array(z.string()).describe("FUSHI's sends, in order."),
            correct: EvalVerdictLine.describe("Correctness."),
            tone: EvalVerdictLine.describe("Tone."),
          }),
        )
        .describe("Grades to check (none when answers were given)."),
      recorded: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Answers the run holds now, after recording."),
      agreement: z
        .object({
          agree: z.number().int().nonnegative().describe("Checks that agreed."),
          total: z.number().int().nonnegative().describe("Checks in all."),
          runs: z.number().int().nonnegative().describe("Runs counted (at most 3)."),
          line: z.string().describe("`judge agreement 9/11 (last 3 runs)`, or `–, too few (n 3)` under 5."),
        })
        .describe("The judge's agreement."),
    }),
    mutates: true,
    errors: {
      not_found: "No such run, or it has no report.",
      bad_request: "An answer names a grade the run doesn't have.",
    },
  },
  "evals.fill": {
    summary:
      "T17: a case's coverage gaps, as the latest run that replayed it recorded them, run now through the real tool runner while their data exists; each answer that comes back ok lands in the folder the case reads its recordings from. The owner's own act: it refuses a case no run has replayed, and runs nothing but those gaps. Skipped: a tool that takes only a window ending now (it can't reach a past one), a gap whose window couldn't be told, and for a historical case a tool with no window declaration. Audited `eval.fill`.",
    params: p({ caseId: EvalCaseId.describe("The case.") }),
    result: z.object({
      caseId: EvalCaseId.describe("The case."),
      run: z.string().describe("The run whose gaps were filled."),
      filled: z
        .array(
          z.object({
            tool: z.string().describe("The tool."),
            file: z.string().describe("The recording written into the case's `capture/`."),
            outcome: z.string().describe("How the call ended (`ok`, `failed`, `timedOut`)."),
          }),
        )
        .describe("Gaps run."),
      skipped: z
        .array(z.object({ tool: z.string().describe("The tool."), reason: z.string().describe("Why not.") }))
        .describe("Gaps left."),
    }),
    mutates: true,
    errors: {
      not_found: "No such case.",
      conflict: "No run replayed it, or it had no gaps.",
    },
  },
  "daemon.start": {
    summary:
      "Turns the kill switch off. Nothing interrupted resumes and no skipped job slot catches up; messages that arrived while stopped are listed to the owner, who picks which to handle. A start while not stopped changes nothing.",
    params: p({}),
    result: z.object({
      status: DaemonStatus.describe("The daemon's state after the start."),
      arrived: z
        .array(
          z.object({
            chatId: id.describe("The chat (internal id)."),
            chatName: z.string().optional().describe("The chat's name for display, when fushid knows it."),
            count: z.int().min(1).describe("Messages in it that arrived while stopped or down."),
          }),
        )
        .describe(
          "The arrived-while-away list, a count per chat: messages that arrived while stopped, and any the history read at start found from while fushid was down; `inbound.list` with `reason: arrived_while_stopped` or `arrived_while_down` lists them, numbered.",
        ),
    }),
    mutates: true,
  },
  "sessions.list": {
    summary: "Lists sessions, the most recently active first; each filter given narrows the list.",
    params: p({
      chatId: id.optional().describe("Only sessions in this chat."),
      profile: Profile.optional().describe("Only sessions with this profile."),
      status: SessionStatus.optional().describe("Only sessions in this state."),
      ...page("sessions.list"),
    }),
    result: z.object({
      sessions: z.array(SessionSummary).describe("The matching sessions, newest `updatedAt` first."),
      nextCursor,
    }),
    mutates: false,
    errors: { bad_request: BAD_CURSOR },
  },
  "sessions.show": {
    summary: "Shows one session with its most recent transcript entries.",
    params: p({
      sessionId: id.describe("The session."),
      transcriptLimit: z
        .int()
        .min(1)
        .max(TRANSCRIPT_LIMIT.max)
        .optional()
        .describe(
          `At most this many transcript entries, the most recent; default ${TRANSCRIPT_LIMIT.default}.`,
        ),
    }),
    result: z.object({ session: SessionDetail.describe("The session.") }),
    mutates: false,
    errors: { not_found: NOT_FOUND_SESSION },
  },
  "sessions.stop": {
    summary:
      "Stops one session, a full stop like `daemon.stop` for that session only: its running turn is interrupted (the in-flight model call cancelled, the partial reply discarded), its tool commands, manifest calls and subagents killed, its unsent replies dropped, its pending approvals and follow-ups cancelled. New messages for its episode wait in the inbound queue and no other session starts for the episode; a coding session keeps its worktree and branch; other sessions keep running. Stopping a stopped session changes nothing.",
    params: bySession,
    result: z.object({
      session: SessionSummary.describe("The session after the stop, status `stopped`."),
      effects: sessionStopEffects,
    }),
    mutates: true,
    errors: { not_found: NOT_FOUND_SESSION, conflict: CLOSED },
  },
  "sessions.start": {
    summary:
      "Starts a stopped session again: it resumes from its SDK session and session card, the interrupted turn isn't redone, and messages that waited are delivered in arrival order. While FUSHI is stopped, the session leaves `stopped` but runs nothing until `daemon.start`. Starting a session that isn't stopped changes nothing.",
    params: bySession,
    result: sessionResult("after the start"),
    mutates: true,
    errors: { not_found: NOT_FOUND_SESSION, conflict: CLOSED },
  },
  "sessions.kill": {
    summary:
      "Ends a session now: the running step is aborted, queued messages dropped, unsent messages blocked, pending approvals denied. Killing a closed session changes nothing.",
    params: bySession,
    result: z.object({
      session: SessionSummary.describe("The session after ending it, status `closed`."),
      effects: z
        .object({
          queuedDropped: z.int().min(0).describe("Queued messages dropped."),
          sendsBlocked: z.int().min(0).describe("Unsent messages blocked."),
          approvalsDenied: z
            .int()
            .min(0)
            .describe("Pending approvals denied (`resolvedReason: session killed`)."),
        })
        .describe("What the kill did."),
    }),
    mutates: true,
    errors: { not_found: NOT_FOUND_SESSION },
  },
  "jobs.list": {
    summary: "Lists timed jobs and pending follow-ups, deleted and done ones left out.",
    params: p({
      kind: z.enum(["timed", "followup"]).optional().describe("Only timed jobs, or only follow-ups."),
      sessionId: id.optional().describe("Only this session's follow-ups."),
      ...page("jobs.list"),
    }),
    result: z.object({ jobs: z.array(JobSummary).describe("The jobs, by `nextRunAt`."), nextCursor }),
    mutates: false,
    errors: { bad_request: BAD_CURSOR },
  },
  "jobs.pause": {
    summary: "Pauses a job; pausing a paused job changes nothing.",
    params: byJob,
    result: jobResult("after pausing"),
    mutates: true,
    errors: { not_found: NO_JOB },
  },
  "jobs.resume": {
    summary: "Resumes a paused job from now; slots missed while paused are not caught up.",
    params: byJob,
    result: jobResult("after resuming"),
    mutates: true,
    errors: { not_found: NO_JOB },
  },
  "jobs.run": {
    summary:
      "Runs a timed job now, as a slot of its own: the stop flag, a run still going and the destination check apply as for a scheduled slot. Returns once the run started; `job.ran` reports it.",
    params: byJob,
    result: jobResult("after starting the run"),
    mutates: true,
    errors: {
      not_found: NO_JOB,
      conflict:
        "FUSHI is stopped (`reason: stopped`), a run of this job is still going (`overlap`), it is a follow-up (`followup`), or its destination can't be posted to now (`destination`).",
    },
  },
  "jobs.delete": {
    summary: "Deletes a job, or cancels a follow-up; a run already going finishes, past runs are kept.",
    params: byJob,
    result: z.object({
      jobId: id.describe("The deleted job."),
      deleted: z.literal(true).describe("Always true."),
    }),
    mutates: true,
    errors: { not_found: NO_JOB },
  },
  "logins.list": {
    summary:
      "Lists the internal-tool logins in the persona config with when each was last recorded and when it runs out; fushid reminds the owner 3 days and 1 day before, and at expiry.",
    params: p({}),
    result: z.object({ logins: z.array(LoginSummary).describe("Every configured login, by id.") }),
    mutates: false,
  },
  "logins.record": {
    summary:
      "Records that the owner just logged in to one internal tool: it runs out after the configured lifetime, and the reminders start over.",
    params: p({ loginId: z.string().min(1).max(64).describe("The login's id in the persona config.") }),
    result: z.object({ login: LoginSummary.describe("The login after recording it.") }),
    mutates: true,
    errors: { not_found: "No login with this id in the persona config." },
  },
  "approvals.list": {
    summary: "Lists approvals, newest first.",
    params: p({
      status: z
        .enum(["pending", "resolved"])
        .optional()
        .describe("`pending`, or `resolved` (approved, denied or expired); omit for all."),
      approvalId: id.optional().describe("Only this approval."),
      kind: ApprovalKind.optional().describe("Only approvals of this kind."),
      ...page("approvals.list"),
    }),
    result: z.object({
      approvals: z.array(Approval).describe("The matching approvals, newest first."),
      nextCursor,
    }),
    mutates: false,
    errors: { bad_request: BAD_CURSOR },
  },
  "approvals.decide": {
    summary:
      "Approves or denies a pending approval. Returns once the decision is recorded, before an approved action runs; `approval.ran` reports the run.",
    params: p({
      approvalId: id.describe("The approval."),
      actionHash: ActionHash.describe("The approval's `actionHash`: names the exact action being decided."),
      decision: z.enum(["approve", "deny"]).describe("The decision."),
    }),
    result: z.object({ approval: Approval.describe("The approval after the decision.") }),
    mutates: true,
    errors: {
      not_found: "No approval with this id.",
      conflict:
        "`actionHash` does not match the recorded action (`reason: action_hash_mismatch`), or the approval is already decided or expired (`reason: already_decided`, with `status`, `via`, `decidedAt`). Nothing changes.",
    },
  },
  "memory.list": {
    summary: "Lists remembered facts.",
    params: p({
      scope: MemoryScope.optional().describe("Only this memory; omit for all."),
      ...page("memory.list"),
    }),
    result: z.object({ facts: z.array(MemoryFact).describe("The facts, by scope then id."), nextCursor }),
    mutates: false,
    errors: { not_found: "`scope` names a repo that isn't registered.", bad_request: BAD_CURSOR },
  },
  "memory.show": {
    summary: "Shows one fact's text.",
    params: p({
      factId: FactId.describe("The fact."),
      scope: MemoryScope.optional().describe("The memory it is in; default `persona`."),
    }),
    result: z.object({
      fact: MemoryFact.extend({ text: z.string().describe("The fact's text.") }).describe("The fact."),
    }),
    mutates: false,
    errors: { not_found: "No such fact, it was forgotten, or the scope is not registered." },
  },
  "memory.forget": {
    summary:
      "Forgets a fact: removes its file and index line and records the diff, so it can be undone from the registry. Live sessions keep what they already recalled.",
    params: p({ scope: MemoryScope.describe("The memory it is in."), factId: FactId.describe("The fact.") }),
    result: z.object({
      scope: MemoryScope.describe("The memory."),
      factId: FactId.describe("The forgotten fact."),
      forgottenAt: Timestamp.describe("When it was forgotten."),
    }),
    mutates: true,
    errors: { not_found: "No such fact, it was already forgotten, or the scope is not registered." },
  },
  "inbound.list": {
    summary:
      "Lists messages waiting in the durable inbound queue, oldest first: the arrived-while-away list, those that arrived while stopped or were sent while fushid was down (numbered once FUSHI runs, for the owner to pick), and those waiting for a busy or stopped session.",
    params: p({
      reason: InboundReason.optional().describe("Only messages queued for this reason; omit for all."),
      ...page("inbound.list"),
    }),
    result: z.object({
      items: z.array(InboundItem).describe("The waiting messages, oldest first."),
      nextCursor,
    }),
    mutates: false,
    errors: { bad_request: BAD_CURSOR },
  },
  "secrets.set": {
    summary:
      "Stores a secret (works on a limited start). Returns once the file is written; adapters that now have their secrets start afterwards and report through `daemon.status` events.",
    params: p({
      name: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,63}$/, "UPPER_SNAKE_CASE")
        .describe("Secret name, UPPER_SNAKE_CASE."),
      value: z
        .string()
        .min(1)
        .max(65_536)
        .regex(/^\S(?:[^\r\n]*\S)?$/, "one line, no surrounding spaces")
        .describe(
          "Secret value: one line without leading or trailing spaces. Never echoed, logged or stored with the idempotency key.",
        ),
    }),
    result: z.object({
      name: z.string().describe("The secret's name."),
      updatedAt: Timestamp.describe("When the secret was stored."),
    }),
    mutates: true,
    redact: ["value"],
  },
  "chats.list": {
    summary:
      "Lists the chats FUSHI works in: the allowlisted groups, in ACL order, then the owner's DM once fushid knows it. Read-only; the ACL file is where chats are changed.",
    params: p({}),
    result: z.object({ chats: z.array(Chat).describe("The chats.") }),
    mutates: false,
  },
  "events.subscribe": {
    summary:
      "Adds topics to this connection's subscription, optionally replaying retained durable events first. The response comes first, then the replay, then live events.",
    params: p({
      topics: z.array(Topic).min(1).max(MAX_TOPICS).describe("Topics to add."),
      sinceSeq: z
        .int()
        .min(0)
        .optional()
        .describe(
          "Replay retained durable events after this `seq` (exclusive) on all subscribed topics. Only on the connection's first subscribe.",
        ),
    }),
    result: z.object({
      topics: z.array(Topic).describe("Every topic this connection is subscribed to now."),
      headSeq: z
        .int()
        .min(0)
        .describe("`seq` of the latest durable event when the subscription took effect."),
    }),
    mutates: false,
    errors: {
      conflict:
        "`sinceSeq` is out of range: older than the retained events or ahead of `headSeq` (`reason: since_seq_out_of_range`, with `oldestSeq` and `headSeq`). Subscribe without it and reload with `sessions.show`.",
      not_found: "A `session:<id>` topic names an unknown session.",
      bad_request: `\`sinceSeq\` on a later subscribe, or more than ${MAX_TOPICS} topics in all.`,
    },
  },
  "events.unsubscribe": {
    summary: "Removes topics from this connection's subscription; without `topics`, removes all.",
    params: p({ topics: z.array(Topic).min(1).max(MAX_TOPICS).optional().describe("Topics to remove.") }),
    result: z.object({ topics: z.array(Topic).describe("The topics still subscribed.") }),
    mutates: false,
  },
} as const satisfies Record<string, MethodSpec>;

export type MethodName = keyof typeof methods;
export const METHOD_NAMES = Object.keys(methods) as MethodName[];
export type Params<M extends MethodName> = z.infer<(typeof methods)[M]["params"]>;
export type Result<M extends MethodName> = z.infer<(typeof methods)[M]["result"]>;
export type Mutating = {
  [M in MethodName]: (typeof methods)[M]["mutates"] extends true ? M : never;
}[MethodName];

/** A request for one method, derived from the table: mutating methods carry an idempotencyKey. */
export type RequestFor<M extends MethodName> = {
  type: "request";
  id: string;
  method: M;
  params: Params<M>;
} & (M extends Mutating ? { idempotencyKey: string } : { idempotencyKey?: never });
export type Request = { [M in MethodName]: RequestFor<M> }[MethodName];

export const isMethod = (name: string): name is MethodName => Object.hasOwn(methods, name);
export const isEvent = (name: string): name is EventName => Object.hasOwn(events, name);

/** Copy of params with redacted fields replaced, for logs and audit rows. */
export function redactParams(method: MethodName, params: Record<string, unknown>): Record<string, unknown> {
  const spec: MethodSpec = methods[method];
  const out = { ...params };
  for (const key of spec.redact ?? []) if (key in out) out[key] = "[redacted]";
  return out;
}

// ---- Errors ----

export const ERROR_CODES = [
  "bad_request",
  "not_found",
  "forbidden",
  "conflict",
  "unavailable",
  "version_unsupported",
  "too_large",
  "internal",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** `details.reason` values on a `conflict`. */
export const CONFLICT_REASONS = [
  "idempotency_key_reused",
  "action_hash_mismatch",
  "already_decided",
  "closed",
  "since_seq_out_of_range",
] as const;
export type ConflictReason = (typeof CONFLICT_REASONS)[number];

/** What each code means, for the generated reference. */
export const ERROR_MEANINGS: Record<ErrorCode, string> = {
  bad_request:
    "The message is malformed or not allowed: bad JSON, unknown type, method or param, a missing or unexpected `idempotencyKey`, a reused request id, no `hello` first (or none within 5 s), a second `hello`, or a `cursor` from elsewhere.",
  not_found: "The named object does not exist: an unknown or deleted session, job, approval, fact or scope.",
  forbidden:
    "A policy refusal. No M0 console method returns it: the console is an owner channel and the floor allows the owner at the terminal.",
  conflict:
    "The request clashes with what the server has; `details.reason` says how: `idempotency_key_reused`, `action_hash_mismatch`, `already_decided`, `closed`, `since_seq_out_of_range`. A change to the state already held is not a conflict: it succeeds and changes nothing.",
  unavailable:
    "The request can't be served now: the method isn't built in this server yet, the connection limit is reached, or the client fell too far behind on events (`details.lastSeq`; the server then closes the connection).",
  version_unsupported:
    "No protocol version in common; `details.supported` lists the server's. The server then closes the connection.",
  too_large: "A message exceeded the size limit.",
  internal: "An unexpected server failure; the message carries no detail.",
};

/** Codes where the same request may succeed later; `error()` sets `retryable` from this. */
export const isRetryable = (code: ErrorCode): boolean => code === "unavailable" || code === "internal";

export const ProtocolError = z
  .object({
    code: z.enum(ERROR_CODES).describe("One of the fixed error codes."),
    message: z.string().describe("Human-readable explanation; don't match on it."),
    retryable: z.boolean().describe("Whether the same request may succeed later."),
    details: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "Machine-readable extras: `reason` on a `conflict` (and `bad_cursor`); `oldestSeq` and `headSeq` for a replay out of range; `lastSeq` when a slow client is dropped; `supported` for a version error.",
      ),
  })
  .meta({ id: "ProtocolError", description: "An error: a fixed code, a message and a retryable flag." });
export type ProtocolError = z.infer<typeof ProtocolError>;

// ---- Envelopes ----

/** Client → server. The hello is lenient (a newer client may add fields); requests are strict. */
export const Hello = z
  .object({
    type: z.literal("hello").describe("Message type."),
    client: z.string().min(1).max(100).describe("Client name, e.g. `fushi`."),
    clientVersion: z.string().min(1).max(100).describe("Client build version."),
    protocolVersions: z.array(z.int().min(0)).min(1).max(32).describe("Protocol versions the client speaks."),
  })
  .describe("Client → server, the first message on a connection, within 5 s. Unknown fields are ignored.");
export type Hello = z.infer<typeof Hello>;

export const RequestEnvelope = z
  .object({
    type: z.literal("request").describe("Message type."),
    id: id.describe("Request id, unique on this connection; the response echoes it."),
    method: z.string().describe("Method name from the method table."),
    params: z
      .record(z.string(), z.unknown())
      .default({})
      .describe("The method's params; omitted means `{}`."),
    idempotencyKey: z
      .string()
      .min(8)
      .max(200)
      .optional()
      .describe("Required on methods that change state, refused on the rest."),
  })
  .strict()
  .describe("Client → server: calls one method. Unknown fields are rejected.");

/** Server → client. Parsed leniently by clients. */
export const Welcome = z
  .object({
    type: z.literal("welcome").describe("Message type."),
    protocolVersion: z.int().describe("The negotiated version: the highest both sides speak."),
    serverVersion: z.string().describe("fushid build version."),
    methods: z.array(z.string()).describe("Methods this server offers."),
    events: z.array(z.string()).describe("Events this server can send."),
  })
  .describe("Server → client: the answer to a `hello` with a version in common.");
export type Welcome = z.infer<typeof Welcome>;

export const ResponseOk = z
  .object({
    type: z.literal("response").describe("Message type."),
    id: z.string().describe("The request's id."),
    ok: z.literal(true).describe("Success."),
    result: z.unknown().describe("The method's result."),
  })
  .describe("Server → client: a request succeeded.");
export const ResponseErr = z
  .object({
    type: z.literal("response").describe("Message type."),
    id: z.string().describe("The request's id."),
    ok: z.literal(false).describe("Failure."),
    error: ProtocolError.describe("What went wrong."),
  })
  .describe("Server → client: a request failed.");
/** An error not tied to one request: failed handshake, oversize or unparsable line. */
export const ConnectionError = z
  .object({
    type: z.literal("error").describe("Message type."),
    error: ProtocolError.describe("What went wrong."),
  })
  .describe(
    "Server → client: an error not tied to one request (failed or late handshake, oversize or unparsable line, a bad message without an id, too many connections, a client too far behind).",
  );
export const EventEnvelope = z
  .object({
    type: z.literal("event").describe("Message type."),
    seq: z
      .int()
      .min(1)
      .optional()
      .describe(
        "On durable events only: rises monotonically per daemon and survives restarts. The highest one received is the client's resume point.",
      ),
    live: z
      .literal(true)
      .optional()
      .describe("On live events only (`session.delta`): not stored, not replayed."),
    at: Timestamp.describe("When the event happened."),
    event: z.string().describe("Event name."),
    data: z.unknown().describe("The event's payload; its shape depends on `event`."),
  })
  .describe("Server → client: one event on a subscribed topic.");
export type EventMessage = z.infer<typeof EventEnvelope>;

export type ServerMessage =
  | Welcome
  | z.infer<typeof ResponseOk>
  | z.infer<typeof ResponseErr>
  | z.infer<typeof ConnectionError>
  | EventMessage;

export const error = (code: ErrorCode, message: string, details?: Record<string, unknown>): ProtocolError => {
  const retryable = isRetryable(code);
  return details ? { code, message, retryable, details } : { code, message, retryable };
};

const issues = (e: z.ZodError) =>
  e.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");

// ---- Server side: strict parsing ----

export type ParsedClient =
  | { ok: true; message: Hello }
  | { ok: true; message: Request }
  | { ok: false; id?: string; error: ProtocolError };

/** Parses one decoded client message. Unknown methods, unknown params and missing idempotency keys are rejected. */
export function parseClientMessage(raw: unknown): ParsedClient {
  const type = typeof raw === "object" && raw !== null ? (raw as { type?: unknown }).type : undefined;
  if (type === "hello") {
    const hello = Hello.safeParse(raw);
    return hello.success
      ? { ok: true, message: hello.data }
      : { ok: false, error: error("bad_request", `bad hello: ${issues(hello.error)}`) };
  }
  if (type !== "request")
    return { ok: false, error: error("bad_request", 'type must be "hello" or "request"') };

  const env = RequestEnvelope.safeParse(raw);
  const rawId = (raw as { id?: unknown }).id;
  const reqId = typeof rawId === "string" ? rawId : undefined;
  const fail = (e: ProtocolError): ParsedClient =>
    reqId === undefined ? { ok: false, error: e } : { ok: false, id: reqId, error: e };
  if (!env.success) return fail(error("bad_request", issues(env.error)));
  const { method, params, idempotencyKey } = env.data;
  if (!isMethod(method))
    return fail(error("bad_request", `unknown method "${method}"`, { methods: METHOD_NAMES }));
  const spec: MethodSpec = methods[method];
  if (spec.mutates && idempotencyKey === undefined) {
    return fail(error("bad_request", `${method} changes state and needs an idempotencyKey`));
  }
  if (!spec.mutates && idempotencyKey !== undefined) {
    return fail(error("bad_request", `${method} does not change state; drop the idempotencyKey`));
  }
  const parsed = spec.params.safeParse(params);
  if (!parsed.success) return fail(error("bad_request", `bad params for ${method}: ${issues(parsed.error)}`));
  const request = { type: "request", id: env.data.id, method, params: parsed.data } as Record<
    string,
    unknown
  >;
  if (idempotencyKey !== undefined) request.idempotencyKey = idempotencyKey;
  return { ok: true, message: request as Request };
}

/** Picks the highest version both sides speak, or undefined. */
export function negotiate(
  offered: readonly number[],
  supported: readonly number[] = SUPPORTED_VERSIONS,
): number | undefined {
  const common = offered.filter((v) => supported.includes(v));
  return common.length > 0 ? Math.max(...common) : undefined;
}

// ---- Client side: lenient parsing ----

export type ParsedServer =
  | { kind: "welcome"; message: Welcome }
  | { kind: "response"; id: string; ok: true; result: unknown }
  | { kind: "response"; id: string; ok: false; error: ProtocolError }
  | { kind: "error"; error: ProtocolError }
  | { kind: "event"; seq: number; at: string; event: EventName; data: unknown }
  | { kind: "live"; at: string; event: EventName; data: unknown }
  | { kind: "ignored"; why: string };

/**
 * Parses one server message; unknown fields are dropped, unknown events and types are ignored, not errors.
 * A durable event comes back as `event` with its `seq` (the resume point); a live one as `live`, without,
 * so it can never move the resume point.
 */
export function parseServerMessage(raw: unknown): ParsedServer {
  const type = typeof raw === "object" && raw !== null ? (raw as { type?: unknown }).type : undefined;
  switch (type) {
    case "welcome": {
      const w = Welcome.safeParse(raw);
      return w.success ? { kind: "welcome", message: w.data } : { kind: "ignored", why: issues(w.error) };
    }
    case "response": {
      const ok = ResponseOk.safeParse(raw);
      if (ok.success) return { kind: "response", id: ok.data.id, ok: true, result: ok.data.result };
      const err = ResponseErr.safeParse(raw);
      if (err.success) return { kind: "response", id: err.data.id, ok: false, error: err.data.error };
      return { kind: "ignored", why: issues(err.error) };
    }
    case "error": {
      const e = ConnectionError.safeParse(raw);
      return e.success ? { kind: "error", error: e.data.error } : { kind: "ignored", why: issues(e.error) };
    }
    case "event": {
      const e = EventEnvelope.safeParse(raw);
      if (!e.success) return { kind: "ignored", why: issues(e.error) };
      const name = e.data.event;
      if (!isEvent(name)) return { kind: "ignored", why: `unknown event ${name}` };
      const data = events[name].safeParse(e.data.data);
      if (!data.success) return { kind: "ignored", why: issues(data.error) };
      if (isLive(name)) {
        if (e.data.live !== true || e.data.seq !== undefined)
          return { kind: "ignored", why: `${name} is live: no seq, live true` };
        return { kind: "live", at: e.data.at, event: name, data: data.data };
      }
      if (e.data.seq === undefined) return { kind: "ignored", why: `durable event ${name} without seq` };
      return { kind: "event", seq: e.data.seq, at: e.data.at, event: name, data: data.data };
    }
    default:
      return { kind: "ignored", why: `unknown message type ${String(type)}` };
  }
}

/** Validates a result for the method it answers; unknown fields are dropped. */
export function parseResult<M extends MethodName>(
  method: M,
  result: unknown,
): { ok: true; value: Result<M> } | { ok: false; why: string } {
  const r = methods[method].result.safeParse(result);
  return r.success ? { ok: true, value: r.data as Result<M> } : { ok: false, why: issues(r.error) };
}
