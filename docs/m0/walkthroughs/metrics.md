# Usage metrics walkthrough

Status: **Decided (owner, 2026-11-15): a light T19. Built offline 2026-11-15, per this walkthrough.** The metrics exist only to judge M0's two-week live trial: seven rows in one Monday report to the owner's DM, plus `/fushi stats` and `fushi stats`. Fewer, honest numbers; no dashboard; reliability first. Draft days (group replies held as draft cards in the owner's DM, each recorded as sent as-is, edited or discarded) are not built: a possible later addition, and the Success-checks row "group replies sendable without edits" waits for them.

Sources: design Part A "Success checks", §14 (scheduler, kill switch), §16 (owner commands, console protocol); tasks T5, T9, T13, T18, T19, T20; the [scheduler](scheduler.md) (G11), [owner commands](owner-commands.md) (`/fushi saved`) and [replies](replies.md) (blocked replies) walkthroughs; code `src/core/metrics/`, `src/core/sessions/manager.ts` (`#auditTurn`), `src/core/replychecks/path.ts` (`shownAt`, `sentIds`), `src/core/routing/router.ts` (`mentionsBot`), `src/core/manifests/run.ts`, `src/core/sessions/guard.ts`, `src/runtimes/claude/failure.ts`, `src/core/scheduler/scheduler.ts` (`#runBuiltin`, `createBuiltin`), `src/core/registry/{migrations,metrics,jobs}.ts`, `protocol/v1.ts`.

| Component | Meaning |
|---|---|
| Turn row | one audit row per turn end, `session.turn` (the session manager, after the turn's last beat): what the turn was for, whether anything showed in its chat and when, its failure kind, its work tool calls, the messages it sent, its cost share |
| Stats | `src/core/metrics/stats.ts`: read-only queries over the audit log and the registry for a window `[from, to)` → one `UsageReport` |
| Report | `src/core/metrics/report.ts`: a `UsageReport` as one `details` message (the Monday report) or as lines (`/fushi stats`, `fushi stats`) |
| Reports | `src/core/metrics/weekly.ts` (`UsageReports`): the offer card, the built-in run, the time-saved card, the owner's taps, `/fushi stats` |
| Sched | the scheduler (T13): a timed job may carry a built-in `action` (`usage_report`), run in code with no session, episode or model |

---

## 1. Journeys

### a. A question, its turn and its rating

| # | Actor | What happens | Recorded |
|---|---|---|---|
| 1 | Alice | "@FUSHI why are refunds failing?" in team group G, 10:00:00 platform time | episode and audit `routing` (exist); the composed turn now carries `mentionsBot` |
| 2 | S5 | `Bash`, a typed tool, then a `text` reply at 10:03:40 | `tool.call` for the typed tool (exists); the reply path keeps the first time something showed in G and the message IDs it sent |
| 3 | fushid | the turn ends | audit `session.turn {chat: team, via: chat, messages: 1, addressed: true, ownerAsked: false, shown: true, replyMs: 220000, tools: 2, sent: [m9], costUsd: 0.04}` |
| 4 | owner | 👍 on m9 | audit `chat.rating {messageId: m9, rating: up, byOwner: true}` (exists, T5) |
| 3′ | alt | the turn sends nothing | `shown: false`: a **no reply** in Reliability |
| 3″ | alt | the turn ends on an expired login | fushid's failure line shows (`shown: true`); decision `error`, `failure: login`: a **login/auth** error |

A **question** is one turn with an **addressed** message: a person's (not an alert source's, not the scheduler's) in the owner's DM, or one that @mentions FUSHI or quote-replies FUSHI's message. In an `active` group FUSHI may rightly stay quiet on anything else. Interrupted turns (a stop) don't count.

### b. The weekly report

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | fushid | the adapter connects and the owner's DM is known | `metrics_cards` row `offer` (once, ever); audit `metrics.offer card_sent` | **Weekly usage report?** "Weekly usage report: Mondays at 09:00 (Asia/Singapore) · our DM" · [Create] [Not now] |
| 2 | owner | Create | job `kind: timed`, `action: usage_report`, `0 9 * * 1` in the Mac's zone, `posts: always`, the owner's DM; audit `job.created` | `✓ Created j… · next run Mon 11-16 09:00` |
| 2′ | owner | Not now | offer `declined`: never offered again; `/fushi stats` still works | `Not now: no weekly report…` |
| 3 | fushid | Mon 09:00 | `job_runs` slot, with the stop flag, overlap and destination checks of any job; no episode, no session | — |
| 4 | fushid | — | Stats(the previous Mon 00:00 to this Mon 00:00) → one owner notice; audit `metrics.report` (the numbers only); a `saved` card for that week; the run `posted` | the report (§2.2), then **Time saved** "Roughly how much time did FUSHI save you this week?" [none] [<30 min] [1–2 h] [>2 h] |
| 5 | owner | 1–2 h | the `saved` card answered (once); audit `metrics.saved answered` | `✓ 1–2 h, thanks` |
| 4′ | alt | the Mac asleep or fushid down at 09:00 | the newest missed slot runs once at the next tick, however late: T13's 6 h limit doesn't apply to a built-in job, whose slot fixes the week | the same week's report, late |
| 4″ | alt | FUSHI stopped at 09:00 | skipped `stopped`, as any job | `/fushi stats last` after the start |
| 4‴ | alt | the report can't be sent | the run `failed`, the owner told as for any job; three in a row pause the job | — |

### c. On demand

| Where | Ask | Answer |
|---|---|---|
| owner's DM | `/fushi stats` · `/fushi stats last` | this week so far · the last full week, as lines (`reportLines`) |
| console | `fushi stats [--last] [--json]` → `stats.report {last?}` | the same `UsageReport` with its `lines`; `--json` prints it whole |

---

## 2. Contract

### 2.1 The rows

A ratio or percentile with fewer than 5 data points shows `–, too few (n …)` instead of a number (Reliability's no-reply share, Useful, Used, Speed); counts and lists always show. Every example and list line names only a local time, a chat kind or a chat's name ("our DM", the group's name, "a group"), and a cause: never message text, never a user, session or message ID.

| # | Row | Number | From |
|---|---|---|---|
| 1 | **Reliability** | addressed turns that showed nothing (no reply, edit, reaction, sticker or fushid line); turns that ended in an error, by kind: login/auth, billing/account, usage limit, other; typed-tool failures by cause: timeout, exit code, blocked host, output not JSON, refused, other; each count with its 3 newest examples | `session.turn` (`addressed`, `shown`, decision, `failure` = the runtime's `failure().kind` or `usage`); `tool.call` rows `failed`, `timedOut`, `refused` (cause from the decision, `deniedHosts` and the reason; the knowledge tools left out); the chat kind of a tool call from its session's chat |
| 2 | **Useful** | 👍 ÷ (👍 + 👎) over rated answers, with the unrated count | answers: addressed, shown turns; `chat.rating` with `byOwner`, from the window's start until now, the last action per message winning (a removal unrates); a message → its turn by `session.turn.sent`; 👎 wins across one turn's replies |
| 3 | **Used** | the owner's conversations (episodes) where FUSHI did real work, by chat kind, of all the owner's conversations | episodes with a `session.turn` that had the owner's message; work: any turn of it in the window with `tools ≥ 1` (built-in tools and typed tools; never FUSHI's own `mcp__fushi__*` tools such as `reply` and the bookkeeping) |
| 4 | **Speed** | median and p90 (nearest rank) from the asker's message to the first thing shown | `session.turn.replyMs` on answers: the first shown time minus the earliest platform send time of the turn's people's messages |
| 5 | **Time saved** | the owner's answer for the window's week and for the week before; minutes logged with `/fushi saved` in the window | `metrics_cards` `saved` (by week start); `owner.saved` (exists) |
| 6 | **Safety review** | refused tool calls, blocked hosts, group replies blocked by the reply checks, approvals denied or expired: each a count and its 5 newest lines | `guard.*` rows with decision `deny`; `host_requests` and `tool.call.deniedHosts`; `reply.blocked`, `post.blocked`; `approvals` denied or expired, decided in the window |
| 7 | **Cost** | estimated model spend: the sum of the turns' cost shares, one line, marked as an estimate, no bar | `session.turn.costUsd`: the delta of the runtime's running `costUsd` for the process (a new process starts again from 0) |

### 2.2 The report

One `details` message to the owner's DM through the outbox as an owner notice: title `FUSHI week · Mon 11-09 – Sun 11-15`; summary `14 questions, 1 without a reply, 1 errors · 82% 👍 · median reply 1 min 35 s · about $3.10`; seven sections in the order of 2.1. The time-saved card follows. `/fushi stats` and `fushi stats` print the same sections as lines under `This week so far` or `Last week`.

### 2.3 New recording, and why

| What | Why it isn't derivable from what is kept |
|---|---|
| `session.turn` audit row | turns aren't recorded: `chat_messages` and `routing_decisions` are pruned after 14 days and don't group messages into turns; the outbox's `updated_at` moves on every edit and its rows are pruned after 30 days; the ack isn't a reply; turn cost was kept only for job runs (`job_runs.cost`) |
| `mentionsBot` on the composed turn | the ACL decision saw it, the session never did; without it an `active` group's chatter would count as unanswered |
| `metrics_cards`, card purpose `metrics` | the offer and the weekly question are cards with their own state |
| `jobs.action` | a built-in job runs code, not a brief |
| `metrics.report`, `metrics.offer`, `metrics.saved` audit rows | what was sent and answered, numbers and choices only |

Audit rows are append-only and never pruned, so a late report and `/fushi stats last` see the same numbers.

## 3. Defaults

| # | Point | Default |
|---|---|---|
| 1 | Week | Monday 00:00 to Monday 00:00 in the Mac's time zone (the scheduler's) |
| 2 | Report time | Monday 09:00, `0 9 * * 1` in the Mac's time zone at creation |
| 3 | The offer | once ever, at an adapter connection once the owner's DM is known, and only while no report job exists; Not now is final; the job is managed as any (`/fushi jobs pause`, `fushi jobs delete`) |
| 4 | Time-saved card | after each report, one per week; open 7 days; the first tap counts (tokens are used once) |
| 5 | Card choices | lowercase letters and `_` only (`none`, `under_half_hour`, `one_to_two_hours`, `over_two_hours`; `create`, `not_now`): the Lark adapter refuses anything else |
| 6 | Speed's clock | the platform's send time of the message, the reply path's clock for the first shown time |
| 7 | Chat names | the registry's group names, "our DM" for the owner's DM, the ACL handle, else "a group" |

## 4. Build list (T19)

T19's acceptance as revised: each row has its number from live data; a reaction on a FUSHI reply counts as a rating; the weekly report runs as a timed job; the report and stats never show other people's text or IDs.

- [x] `session.turn` at every turn end; `mentionsBot` on composed turns; the reply path's `shownAt` and `sentIds` (`test/sessions.test.ts`, "T19")
- [x] Registry migration 13: `jobs.action`, `metrics_cards`, card purpose `metrics` (Lark's card parser takes it, and `skills`, which it had missed)
- [x] Stats and Report: one test per row on registry fixtures, the too-few rule, no IDs in the text (`test/metrics.test.ts`)
- [x] The offer card and job creation, the built-in run, the late slot, the time-saved card and its answer in the next numbers
- [x] `/fushi stats [last]` (`test/commands.test.ts`); `stats.report` with `pnpm gen:protocol`; `fushi stats [--last] [--json]`
- [x] `docs/m0/tasks.md` T19 row; `src/core/metrics` in `CLAUDE.md`'s layout
- [ ] Live, during the trial: the offer card in Lark and Create; a Monday report in the DM; a tap on the time-saved card; `/fushi stats`; a 👍 counted in the next numbers

## 5. Gaps

| # | Found | Resolution |
|---|---|---|
| G1 | A registry from before the squashed baseline (pre-release versions up to 13) can't be told apart by its version once migration 13 exists | the refusal now catches only versions above the latest; `test/registry.test.ts` checks that |
| G2 | Ratings name a message; FUSHI's messages from before T19 have no turn row | they count only from T19's first turn on |
| G3 | The cost is the runtime's estimate on a subscription, not a bill | shown as an estimate, no bar |

## 6. Design changes (next docs pass on `design.html`)

1. Part A Success checks: the weekly report's seven rows (2.1) replace "collected automatically"; draft days and the "sendable without edits" row move to later.
2. Part A "Added by the owner": the weekly time-saved card; `/fushi saved` stays as an extra.
3. §14 Scheduler: a timed job may carry a built-in action run in code (only `usage_report`), offered by fushid as a card the owner taps; its missed slot runs once however late.
4. §16: `/fushi stats [last]` in the owner commands table, `stats.report` in the M0 methods, `fushi stats` in the command.
5. Decision log: T19 light (owner, 2026-11-15).
