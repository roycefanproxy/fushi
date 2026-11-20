# Scheduler walkthrough

Status: **T13 built offline (2026-11-13), per this walkthrough; the owner answered Q1–Q6 (§4), and the journeys, defaults and contract below follow those answers.** The tests are `test/scheduler.test.ts` (one block per journey) and `test/scheduler-cron.test.ts`; the owner's live checks are the last item of §5. It makes T13 (scheduler) complete before code: journeys first, then the contract (job model, triggers, how a run becomes a session turn, follow-ups, missed slots, limits, audit, registry and console protocol), the defaults, the gaps and open questions, the build list mapped to T13's acceptance, and the design changes. Parts owned by other tasks are marked with their task (T18 `/fushi jobs …` and the stop and start messages, T15 `fushi jobs`, T19 the weekly report, T8 packs).

Sources: design §14 (What starts a session, Jobs, Follow-ups, Stopping, Kill switch), §15 (Clean shutdown, Restart behaviour, Sleep), Part A (Before code: refresh lifetimes; Success checks); tasks T13, T18; the [sessions](sessions.md) (journeys b, i, j; §4 contract; §9 items 22, 28, 34, 35), [owner commands](owner-commands.md) (journeys b, c, g; §2.1 grammar; G10), [approvals](approvals.md) (journeys g, f) and [console](console.md) (journeys c, d) walkthroughs; code `src/core/registry/migrations.ts` (`jobs`, `job_runs`, `sessions`, `approvals`, `card_tokens`), `src/core/killswitch/index.ts` (`StopHooks.interruptJobRuns`, `onChange`), `src/core/sessions/{manager,profiles,tools,prompt}.ts` (`StartSpec`, `stop`, `turnDone`, `FUSHI_TOOLS`, `ComposedTurn`), `src/core/adapter/{owner,membership}.ts` (`OwnerDm`, the `post-only` refusal), `src/core/replychecks/path.ts` (`ownerInstruction`), `src/core/protocol/handlers.ts` (`JobControl`), `src/adapters/lark/adapter.ts` (the 5 s wake watch), `src/daemon/compose.ts`, `protocol/v1.ts` (`JobSummary`, `job.updated`, `job.ran`, `jobs.*`).

**Notation.** `DM` the owner's DM, `G1`… allowlisted groups, `S7` a session, `E7` its episode, `j1` a timed job, `f1` a follow-up (both are `jobs` rows), `a7` an approval, `#` a durable protocol event. Times are the Mac's local time (Asia/Singapore in the examples); slots are stored in UTC.

| Component | Meaning |
|---|---|
| Sched | the scheduler (new, `src/core/scheduler/`): the 5 s wall-clock tick, slots, job runs, follow-ups and their checks, login reminders; implements `JobControl` |
| Cron | `src/core/scheduler/cron.ts` (new): 5-field cron in an IANA zone; the next slots come from the `croner` package (owner decision), the checks and the plain-words description are fushid's own |
| Sess | the session manager: `start` (with a `job`), resume for a follow-up, `stop`, `kill`, the turn-end hook |
| Desk | the approval desk: the job card (approval kind `job`), posted in the chat the job will post to (Q6) |
| Path | the reply path (T9): group checks, the membership check, the outbox; holds a job run's replies |
| Runner | the manifest runner (T8): a condition follow-up's checks, without the model |
| KS | the kill switch: the persisted flag, `StopHooks.interruptJobRuns`, `onChange` |
| OwnerDm | fushid's own `owner_notice` sends to the owner (a stop doesn't drop them) |
| Cmd | T18's owner-command handler: `/fushi jobs …`, `/fushi login …` |

---

## 1. Journeys

### a. The owner sets up a daily oncall handover

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM: "every weekday at 9:30 post the oncall handover in Payments oncall: open alerts, incidents in the last 24 h, who's on call" | Intake → Route → Sess (owner S2) | — | — | 👀 |
| 2 | model (S2) | `job_draft {label: "Oncall handover", schedule: "30 9 * * 1-5", timeZone: "Asia/Singapore", destination: "Payments oncall", brief: "…", posts: "always"}` (the request asks for a post each time, Q2) | Sched.draft: the turn's last message is the owner's own (in the DM, or an @mention in the destination group itself); Cron parses, runs ≥ 15 min apart; destination resolved among allowlisted chats → G1 (oncall, active); membership check now; limits (§2.6) | `a12` kind `job`: the exact spec, hashed; S2's outside mark | `#approval.requested` | — |
| 3 | model | `reply "Drafted: tap Create on the card in Payments oncall."` | Path | — | — | one line |
| 4 | fushid | card | Desk: the card's text passes the group reply checks, then it goes **into G1** (Q6) with an approval token for G1, choices `approve`/`deny`/`switch` | — | G1 (everyone sees it; only the owner's tap counts): **Create this job?** · Oncall handover · Weekdays at 09:30 (Asia/Singapore) · Next: Mon 11-16 09:30 · Tue 11-17 09:30 · Wed 11-18 09:30 · Posts here ("Payments oncall": group profile, conclusions and aggregates only) · Posts every run, also when nothing changed · Budget 10 min · Brief: … · Expires 2026-11-14 01:31 UTC · [Create] [Discard] [Post only when changed] |
| 5 | owner | Create (in G1) | Intake (owner and tenant, token for G1 and this message) → Desk.click → `Sched.create(spec)` | `j1` `active`, `owner_set_up = 1`, `approval_id = a12`, `next_run_at` Mon 09:30 | `#approval.resolved`, `#approval.ran`, `#job.updated` | card "✓ Created j1 · next run Mon 11-16 09:30" |
| 5′ | alt | Discard, or no tap in 24 h | Desk | nothing | `#approval.resolved` | "✗ Discarded" / "✗ Expired" |
| 5″ | alt | Post only when changed | Desk: a new `job` approval with `posts: changed` supersedes `a12` | `a13`; `a12` denied `changed by owner` | `#approval.resolved`, `#approval.requested` | old card "↻ Changed: the new card has it"; a new card |
| 5‴ | alt | Alice taps Create in G1 | Intake: not the owner | nothing | audit `chat.card_click ignored not-owner` | — (the third from her tells the owner once, T18) |
| 4′ | alt | the brief holds owner-only context (a code block, a person ID, a secret) | Desk: group checks fail | the card goes to the DM instead | — | DM: the card, with "Not shown in "Payments oncall": the brief holds a person-identifying value (line 2)." |
| 4″ | alt | a job for the owner's DM | Desk | the card in the DM | — | the card, "Posts here (our DM)" |
| 2′ | alt | a destination not allowlisted, or two groups match the name | Sched.draft | refused, the reason in the tool result; the session asks | — | the session's question |
| 2″ | alt | "every minute" | Cron | refused: "runs must be at least 15 minutes apart" | — | — |
| 2‴ | alt | S2 carries the outside-content mark | Desk | as 2 | — | the card adds "Drafted in a session that read outside content." |
| 2⁗ | alt | "every morning, check the canary and tell me if anything is off" | the draft: `posts: changed` (no post asked for each time) | — | — | the card says "Posts only when the result changed" and offers [Post every run] |

### b. A run: posted, silent, or not at all

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | Sched | tick Mon 09:30:02 | Sched, one transaction: flag off (read in the transaction); `j1` due; no unfinished run of `j1`; destination check (allowlisted, membership) | `job_runs (j1, 2026-11-16T01:30Z)` started; `next_run_at` Tue 09:30; E9 `origin: job`, label "Oncall handover 11-16" | `#job.updated` | — |
| 2 | fushid | — | `Sess.start({episodeId: E9, chatId: G1, profile: group, job: {jobId: j1, slot}, first: [job turn]})` | S9, `sessions.job_id = j1`; no progress card, no ack; replies held | `#session.updated` | — |
| 3 | model (S9) | `acme_stats`, `acme_logs_signatures`, … | Guard → Runner | `outside_content = 1` as usual | `#session.message` | — |
| 4 | model | `job_result {state: {openAlerts: 3, incidents: ["ALR-88123"], oncall: "Alice"}}` | Sched: canonical JSON ≤ 2 KiB, kept on the run | — | — | — |
| 5 | model | `reply {text: "Oncall handover, Mon 11-16: 3 open alerts …"}` | Path: group checks and the membership check now → **held** (passed, not sent) | — | `#session.message` | — |
| 6 | CLI | `result` success | Sess turn-end hook → Sched: `posts: always` → the held replies go to the outbox in order (the membership check again at send) | run `posted`, cost; `jobs.state` = the new state; E9 and S9 closed | `#job.ran {outcome: posted, sessionId: S9}`, `#job.updated` | G1: the handover, a new message (no quote) |
| 7 | Alice | G1: quote-replies the handover "@FUSHI what is ALR-88123?" | Route rule 2 → E9 reopened, a fresh S10 from E9's summary (sessions journey b, 7) | — | — | an ordinary group answer |
| 6′ | alt | `posts: changed`, state equal to the last run's | Sched | held replies dropped; run `silent` | `#job.ran {outcome: silent}` | nothing anywhere |
| 6″ | alt | no `job_result` call | Sched | changed = the held text differs from the last posted text (normalised hash); audit `job.no_state` | as 6 or 6′ | — |
| 6‴ | alt | over budget (10 min, or the cost cap) | Sess interrupt | held dropped; run `failed`, `error: budget` | `#job.ran {outcome: failed}` | DM: "Job "Oncall handover" (09:30) stopped at its 10-minute budget; nothing was posted." |
| 6⁗ | alt | a reply blocked twice by the group checks | Path | no fallback note (no asker); run `failed`, `error: reply_blocked` | `#job.ran` | DM: "Job "Oncall handover" (09:30) wasn't posted: its reply failed the group checks. `fushi sessions show S9`" |
| 1′ | alt | the previous run is still going | Sched | `skipped`, reason `overlap` | `#job.ran` | — |
| 1″ | alt | a member from outside the company joined G1 | Sched | `skipped`, reason `destination`; no session, no model | `#job.ran` | DM: "Job "Oncall handover" skipped 09:30: "Payments oncall" has a member from outside the company." (third in a row: "… paused it. `/fushi jobs resume 1`") |

The job turn (a fushid-composed turn; the brief is the owner's approved text, the state record is data):

```
[scheduled run] Job j1 "Oncall handover", the run for Mon 11-16 09:30 (Asia/Singapore), started 09:30.
Where it posts: "Payments oncall", an oncall group; you have the group profile.
Your replies are held until the run ends. This job posts every run.
Brief (from the owner): Post the oncall handover: open alerts, incidents in the last 24 h, who's on call.
Last run: Fri 11-13 09:30, posted. Its state (data): {"openAlerts":2,"incidents":[],"oncall":"Bob"}
Call job_result with this run's state, then reply with the post. You can't ask the owner for approvals here.
```

### c. "Remind me at 5", "check back on this MR tomorrow"

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM 14:02: "remind me at 5 to check the canary" (E4, S4) | Route → Sess | — | — | 👀 |
| 2 | model (S4) | `follow_up {at: "2026-11-13T17:00:00+08:00", note: "remind the owner to check the canary"}` | Sched: in the future; origin message = the 14:02 one | `f1` `followup`, `session_id` S4, `next_run_at` 17:00; E4 promoted to a work episode (sessions §9 item 23) | `#job.updated` | — |
| 3 | fushid | tool result "Set for today 17:00 (f1)." | Sched | — | — | — |
| 4 | model | `reply "Will do, at 17:00."` | Path | — | — | "Will do, at 17:00." |
| 5 | Sched | tick 17:00:01 | flag off → `Sess.resumeFor(S4, follow-up turn)`: S4 idle → `resume: X` | `f1` `done` | `#job.ran {jobId: f1, outcome: posted, sessionId: S4}`, `#job.updated {status: done}` | — |
| 6 | model | `reply` (a new message; in a group it quote-replies the message it follows up and mentions the asker) | Path | — | — | "Time to check the canary. Want me to pull its error rate?" |
| 1′ | alt | "check back on this MR tomorrow" | model: `follow_up {at: <tomorrow 10:00>, note}` (the session picks the time and says it) | `f2` | `#job.updated` | "I'll look again tomorrow at 10:00." |
| 5′ | alt | S4 has a turn running at 17:00 | Sess | the follow-up turn queued `busy` (`followup:f1`), delivered after it | — | a little later |
| 5″ | alt | owner said "never mind the reminder" before | model `follow_up_cancel {id: f1}` | `f1` `done`, `cancelled` | `#job.updated` | "Dropped the 17:00 reminder." |

The follow-up turn: `[follow-up] You set this at 14:02 for 17:00; it is 17:00. Note: remind the owner to check the canary.` with the origin message quoted. Late ones say so: `… for 17:00; it is 19:04 (the Mac was asleep).`

### d. A condition follow-up in a group

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | Bob | G2 "Checkout team": "@FUSHI tell us when CI on MR 1234 passes" | Route → S5 (group) | — | — | 👀 |
| 2 | model (S5) | `follow_up {condition: {tool: "ci_status", input: {mr: 1234}, check: {path: "status", equals: "passed"}}, everyMinutes: 5, until: <tomorrow 15:00>, note}` | Sched: `ci_status` is a manifest tool of the group profile (a pack's), `classify()` not risky, input valid; one check now → `running` | `f3`, `next_run_at` 15:17 (no limit on how many a group has, Q3) | `#job.updated` | — |
| 3 | model | `reply "I'll post here when CI passes (checking every 5 min until tomorrow 15:00)."` | Path | — | — | G2: quote-reply to Bob |
| 4 | Sched | each 5 min | Runner `runTool(ci_status, {mr: 1234})` under S5's profile; result compared in code; **no model call** | `jobs.state` = last check | audit `followup.check {matched: false}` | — |
| 5 | Sched | 16:02: `status: passed` | `Sess.resumeFor(S5, turn: "condition held at 16:02 …", output as data)` | `f3` `done` | `#job.ran {outcome: posted}` | G2, quote-replying Bob: "CI on MR 1234 passed at 16:02." |
| 5′ | alt | still `failed` at tomorrow 15:00 | Sched → resume: "timed out: last result status = failed" | `f3` `done`, `timed_out` | `#job.ran` | "CI on MR 1234 still wasn't green by 15:00: the last run failed." |
| 5″ | alt | 3 failed checks in a row | Sched → resume with the error | `f3` `done`, `failed` | `#job.ran {outcome: failed}` | "I couldn't read CI status for MR 1234 (3 tries): …" |
| 2′ | alt | it holds already at the first check | Sched | no follow-up; the tool result says so | — | "CI on MR 1234 has already passed." |
| 2″ | alt | a risky tool, one outside the profile, or bad input | Sched | refused, reason in the tool result | — | — |

### e. The Mac sleeps, fushid restarts

| Case | What the scheduler does | Owner sees |
|---|---|---|
| Lid closed 07:00–10:15; `j1` at 09:30 | the tick that comes ≥ 20 s late means a wake (audit `scheduler.wake {asleepMs}`, within ~5 s of waking); catch up once: the 09:30 slot runs once the chat adapter reconnects (at most 2 min, then anyway), and its turn says "late by 45 min: the Mac was asleep" | the handover at ~10:16 |
| an hourly job, 08:00, 09:00, 10:00 missed | only the newest missed slot runs; the older ones `skipped`, reason `missed` | — |
| asleep until 16:00 | the 09:30 slot is over 6 h old: `skipped`, reason `missed` (Q1) | DM: "Job "Oncall handover" missed 09:30 while the Mac was asleep (6 h ago), so it didn't run. Next: Tue 09:30." |
| `f1` due 17:00, asleep until 19:00 | fires at the wake, its turn saying it is 2 h late (a late reminder beats none) | the reminder at ~19:01 |
| a condition follow-up while asleep | one check at the wake; past its timeout, one last check, then the timeout | — |
| fushid down 09:00–10:00 (crash, reboot, `fushi shutdown`) | at start, the same as a wake | — |
| fushid restarts during a run | the run `failed`, `error: restart`; never redone (at most once per slot); the session cut off as in sessions journey j | DM: "Job "Oncall handover" (09:30) was cut off by a restart; nothing was posted." |
| a run in progress when the lid closes | continues at the wake; its budget timer doesn't count the sleep | — |

### f. The kill switch

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | 09:31 `/fushi stop all` while `j1`'s run S9 works | KS.stop → `interruptJobRuns` in the stop's transaction; `interruptTurns` interrupts S9 | run `failed`, `error: stopped`; held replies dropped | `#job.ran`, `#daemon.status` | T18's stop card: "… cut off 1 job run …" |
| 2 | Sched | ticks while stopped | no run, check or follow-up starts; login reminders still go out | — | — | — |
| 3 | Sched | 10:00 hourly slot | Sched | `skipped`, reason `stopped`; `next_run_at` advanced | `#job.ran {outcome: skipped, reason: stopped}` | — |
| 4 | Sched | `f1` due 17:00 | skipped for good (Q4) | `f1` `done`, `stopped` | `#job.updated` | DM at 17:00: "While FUSHI is stopped, a follow-up came due and was skipped: remind you to check the canary (S4, set 14:02)." |
| 5 | Sched | `f3`'s checks | not run while stopped; its timeout still counts | — | — | — |
| 6 | owner | 17:30 `/fushi start all` | KS.start → `onChange` → Sched | nothing caught up; jobs go on from their next slot; `f3`'s checks resume | `#daemon.status` | T18's start line adds "Skipped while stopped: 9 job runs (SLO check ×8, Oncall handover 1 cut off)." |
| 7 | — | fushid restarts while stopped | the flag is read from the registry: slots missed while down are `skipped`, reason `stopped` | — | — | — |

### g. Stopping a run, and a session with follow-ups

| # | Message | Component | Outcome | Owner sees |
|---|---|---|---|---|
| 1 | "what's running?" → "2. Oncall handover 11-16 · "Payments oncall" · job j1 · working"; `/fushi stop 2` | Cmd → `Sess.stop(S9)` → Sched (session stopped) | run `failed`, `error: stopped by owner`; held replies dropped; `j1` stays active | "Stopped: Oncall handover 11-16 in "Payments oncall". Job j1 still runs on schedule: `/fushi jobs pause 1` stops that." |
| 2 | `/fushi stop` replying to S4's message, `f1` pending | `Sess.stop(S4)` → `Sched.cancelFor(S4)` in the same transaction | `f1` `done`, `cancelled`; `followupsCancelled: 1` | "Stopped: canary check in our DM, and cancelled 1 follow-up (17:00). …" |
| 3 | `/fushi start` replying to that line | `Sess.resumeStopped(S4)` | `f1` stays cancelled | "Started: canary check. Its follow-up was cancelled by the stop: ask again if you still want it." |
| 4 | `fushi sessions kill S5` | Sess.kill → Sched.cancelFor | `f3` cancelled | — |
| 5 | E4 idle 7 days with a follow-up pending | Route idle close | not closed while a follow-up is pending | — |

### h. Managing jobs (T18 and T15 call the same `JobControl`)

| # | Message | Component | Owner sees |
|---|---|---|---|
| 1 | `/fushi jobs` | Sched list → Cmd (numbers kept until the next list) | the list below |
| 2 | `/fushi jobs pause 1` | `jobs.pause` | "Paused: Oncall handover. `/fushi jobs resume 1` restarts it from the next slot." |
| 3 | `/fushi jobs resume 1` | `jobs.resume`: next slot from now; slots missed while paused are not caught up | "Resumed: Oncall handover, next Mon 11-16 09:30." |
| 4 | `/fushi jobs run 2` | `jobs.run` (new): a manual slot now; the stop flag, overlap and destination checks still apply | "Running SLO check now." |
| 5 | `/fushi jobs delete 1` | `jobs.delete`: a run already going finishes; past runs kept | "Deleted: Oncall handover (j1). Its 12 past runs stay in `fushi jobs`." |
| 6 | `/fushi jobs delete 4` | a follow-up: cancelled | "Cancelled the follow-up: remind you to check the canary." |
| 6′ | `/fushi jobs pause 4` | — | "Follow-ups can't be paused: `/fushi jobs delete 4` cancels it." |
| 7 | `/fushi jobs edit 1` | Cmd, fixed text | "Tell me in words what to change, for example "move job 1 to 10:00"." |
| 8 | "move the handover to 10:00" | owner session → `job_draft {jobId: j1, schedule: "0 10 * * 1-5"}` → Desk | **Change this job?** with the changed lines only (`Schedule: weekdays 09:30 → 10:00`) and the next three runs; on Create `j1` updated, `next_run_at` recomputed |
| 9 | `fushi jobs list`, `pause`, `resume`, `delete`, `run` | T15 → the same methods | as console journey c |

```
Jobs (3):
1. Oncall handover · weekdays 09:30 · "Payments oncall" · every run · next Mon 09:30 · last: posted Fri 09:31
2. SLO check · hourly at :00 · our DM · when changed · next 15:00 · last: silent 14:00
3. Release digest · Mondays 10:00 · "Release notes" (post_only) · paused
Follow-ups (2):
4. remind you to check the canary · today 17:00 · our DM · S4
5. CI on MR 1234 passed? · every 5 min until 11-14 15:00 · "Checkout team" · S5
/fushi jobs pause|resume|delete|run <n> · to change one, tell me in words
```

### i. Requests that don't make a job

| Input | Outcome | Audit |
|---|---|---|
| Bob in G2: "@FUSHI post the build status here every morning" | group sessions have no `job_draft`; the session says only the owner sets up group jobs, and may `ask_owner` (free text, approvals journey b 5″) | — |
| a turn started by an alert or by anyone but the owner; a group session's draft for another chat | `job_draft` refused: "only on the owner's own message, in the DM or in the group the job posts to" | `job.draft refused` |
| `job_draft` to a `post_only` group ("Release notes") | allowed (the owner asked for it explicitly); the card goes into that group and says "post_only group: FUSHI posts here only because you set this job up"; runs post with `owner_set_up` | — |
| Bob asks a group session for a follow-up ("tell us when CI passes") | allowed (Q3): a time or condition follow-up, never a recurring job | `followup.created` |
| a job run trying `job_draft`, `follow_up`, `post_to_group` or `ask_owner` | not in a run's tools | — |
| a risky call inside a run | denied by the guard, no card: "job runs don't take risky actions" | `guard.risky denied job_run` |
| the destination later left the allowlist, or FUSHI left it | each slot `skipped` `destination`; three in a row pause the job | `job.skipped` |
| a `/fushi jobs …` from anyone else, or in a group | ordinary input (T18 §2.3) | `acl.decision` |

### j. Login reminders

| # | Actor | Message | Component | Owner sees |
|---|---|---|---|---|
| 1 | — | persona config `logins: [{id: telemetry, label: "telemetry CLI", refreshDays: 30, how: "run its login command in a terminal"}]` (the real entries live in `docs/internal/`) | Sched reads it at start and on reload | — |
| 2 | fushid | first start, nothing recorded | Sched | "No login recorded for: telemetry CLI. After you log in, send `/fushi login telemetry`." (once) |
| 3 | owner | `/fushi login telemetry` | Cmd → Sched: `logged_in_at` now, `expires_at` +30 days | "Recorded: telemetry CLI login, due 12-13 10:12. I'll remind you 3 days and 1 day before." |
| 4 | Sched | 12-10, the first tick at or after 09:00 | OwnerDm, an `owner_notice` (goes out while stopped) | "The telemetry CLI login runs out in 3 days (12-13 10:12). To log in: run its login command in a terminal. Then `/fushi login telemetry`." |
| 5 | Sched | 12-12 09:00; 12-13 10:12 | as 4 | "… in 1 day …"; "The telemetry CLI login has run out: tools that use it will fail until you log in." |
| 4′ | alt | the adapter is down | the notice waits in the outbox and goes on reconnect (fresh) | — |

---

## 2. Contract

### 2.1 Job model

One `jobs` row per timed job or follow-up; one `job_runs` row per slot.

| Field | Timed job | Follow-up |
|---|---|---|
| `kind` | `timed` | `followup` |
| `label` | ≤ 60, from the draft | from the note |
| `schedule`, `timezone` | 5-field cron, IANA zone (default the Mac's) | an RFC 3339 time (at a time), or the timeout (on a condition) |
| `ends_at` | optional | — |
| `task` | the brief, ≤ 2000 characters, the owner's approved text | the note, ≤ 500 |
| `destination_chat_id` | the owner's DM or an allowlisted group | the session's chat |
| `session_id` | — | the session it resumes |
| `posts` (new) | `changed` by default; `always` only when the owner's request asks for a post each time ("post the handover summary to the oncall group"); the card shows it and switches it (Q2) | — |
| `condition` (new) | — | `{tool, input, check, everyMinutes}` |
| `owner_set_up` (new) | 1: the owner approved it | 1 when the turn that set it was started by the owner's own message |
| `origin_message_id` (new) | — | the message the follow-up quote-replies |
| `budget` | `{minutes, usd}` | — |
| `state` | the last posted or silent run's `job_result` | the last check's result |
| `status` | `active`, `paused`, `deleted`, `done` (new: past `ends_at`) | `active`, `done` (new) |
| `ended` (new) | — | `fired`, `timed_out`, `failed`, `cancelled`, `stopped` |
| `approval_id`, `created_by` (new) | the `job` approval; `lark:<owner>` | —; the session |

### 2.2 Triggers and the tick

| Rule | |
|---|---|
| Tick | every 5 s on the wall clock (`setInterval`, unref'd); one indexed query on `jobs_due`; a tick ≥ 20 s later than due is a wake (the Lark adapter's thresholds) |
| Due | `status = active` and `next_run_at ≤ now` |
| Before every start | in one transaction: the persisted stop flag (`killSwitchState`), the job still active, no unfinished run of it, then the `job_runs` insert and the `next_run_at` advance; the `(job_id, slot)` key makes a second start of a slot impossible |
| Destination check | before the session starts (no model spend on an unreachable chat): allowlisted, the membership check, `post_only` only with `owner_set_up`; again at every send (the existing pre-send check) |
| Adapter | a limited start or a disconnected adapter: a due run waits up to 2 min for the connection, then `skipped` `destination` with an owner notice |
| Condition checks | the follow-up's `next_run_at` is its next check; each check is a Runner call, never the model |
| Login reminders | checked each minute; run while stopped |

### 2.3 How a run becomes a session turn

| Step | Rule |
|---|---|
| Episode | a new one per run: `origin: job`, kind `work`, label "<job label> MM-DD" |
| Session | `Sess.start({…, job: {jobId, slot}})`: the destination's profile (DM → owner, group → group); `sessions.job_id` set; listed with the chat's sessions and in "what's running?" as `job j1` |
| First turn | fushid-composed (journey b): who and where, the owner's brief (not outside content), the last run's state as a data block, lateness when caught up; `senderIsOwner: false`, `ownerInstruction: false` |
| Tools | the profile's tools plus `job_result`, less `job_draft`, `follow_up`, `follow_up_cancel`, `post_to_group`, `ask_owner`, `brief`, `forget`, `undo`, `tidy`, `misrouted` |
| Replies | checked when called (so the session can rewrite), held in memory, ≤ 3 beats; no progress card, no ack, no stickers |
| End | the turn-end hook (every outcome, with the SDK's `total_cost_usd` and usage): changed = state differs from `jobs.state` (canonical JSON), or with no state the held text differs from the last posted; `always` or changed → held replies to the outbox (`TurnInfo.scheduled` lets a `post_only` destination pass when `owner_set_up`); else dropped |
| Outcome | `posted`, `silent`, `skipped` (`stopped`, `overlap`, `destination`, `missed`), `failed` (`stopped`, `stopped by owner`, `budget`, `reply_blocked`, `restart`, `shutdown`, `busy`, an SDK error) |
| After | E9 and S9 closed (transcript kept for `sessions.show`); a quote-reply to the post reopens the episode with a fresh session |
| Approvals | none: a risky call in a run is denied with no card |

### 2.4 Follow-ups

| Rule | |
|---|---|
| Tools | `follow_up {at \| condition, note}` and `follow_up_cancel {id}` in owner sessions and group sessions, for anyone a group session answers (Q3: no count or horizon limit); not in coding sessions or job runs; never recurring |
| At a time | resumes the same session (`Sess.resumeFor`: warm → pushed; idle → `resume: X`; busy → queued `busy` with dedup `followup:<id>`) with a fushid turn naming the note and quoting the origin message; the reply quote-replies it |
| On a condition | `tool`: a manifest tool of the session's profile, not risky by `classify()`, input checked against its manifest; `check`: `{path, equals \| notEquals \| in \| contains \| exists \| gte \| lte}` over the JSON output (`textContains` when it isn't JSON); one check at creation; the session resumes with the matching output (≤ 4 KiB, as data, marked like any tool output) |
| Ends | fired, timed out (resumes with the last result), 3 failed checks in a row (resumes with the error), cancelled (`follow_up_cancel`, `/fushi jobs delete`, a session stop, kill or close), stopped (due while the kill switch is on, Q4) |
| Episode | a pending follow-up keeps its episode open and promotes a chat episode to work |

### 2.5 Missed slots

| Missed because | Timed job | Follow-up at a time | Condition follow-up |
|---|---|---|---|
| the kill switch (also across a restart) | `skipped` `stopped`, never caught up | skipped for good, owner told at the due time | no checks; resumes after the start if not timed out |
| the Mac asleep, or fushid down | the newest missed slot runs once if under 6 h old (Q1); the rest `skipped` `missed` | fires once at the wake, saying how late | one check at the wake |
| paused | not caught up (`jobs.resume` goes from now) | — | — |
| a run in progress at a stop | `failed` `stopped` | — | — |
| a run in progress at a restart or shutdown | `failed` `restart` / `shutdown`, not redone | resumed turn cut like any turn | the check is redone at start |

Daylight saving: a slot in a skipped local hour runs at the first minute after it; a repeated hour runs once.

### 2.6 Limits

| Limit | Value |
|---|---|
| Timed jobs | ≤ 30 active; runs ≥ 15 min apart (checked over the next 50 slots); label ≤ 60, brief ≤ 2000 |
| Run budget | default 10 min and an estimated US$2 (SDK `maxBudgetUsd`), at most 20 min and US$10; the run's own limit replaces the profile's turn limit; timers don't count sleep |
| Concurrency | at most 2 job runs at once, inside the session caps; a run that can't start within 5 min `failed` `busy` |
| State | ≤ 2 KiB canonical JSON |
| Follow-ups | no count or horizon limit (Q3); a time follow-up must be in the future |
| Condition checks | every 1–60 min (default 5); a timeout is required so a check always ends (default 24 h, at most 7 days); 3 failures in a row end it |
| Failures | 3 runs in a row `failed` or `skipped` `destination` pause the job, the owner told once |
| Owner notices | per failed or skipped run as in journeys b and e, at most one per job per hour |

### 2.7 Audit

| Row | When | Refs |
|---|---|---|
| `job.draft` | drafted, refused | `jobId?`, `approvalId`, `reason` |
| `job.created` · `job.changed` · `job.paused` · `job.resumed` · `job.deleted` | each change | `jobId`, `via` (`card`, `console`, `command`, `auto` for the failure pause), `before`/`after` for a change |
| `job.run` | started, ended | `jobId`, `slot`, `sessionId`, `outcome`, `reason`/`error`, `lateMs`, `cost`, `posted` message IDs |
| `job.no_state` | a run without `job_result` | `jobId`, `slot` |
| `followup.created` · `followup.check` · `followup.ended` | each | `jobId`, `sessionId`, `matched`, `ended` |
| `scheduler.wake` | a late tick | `asleepMs`, slots caught up and missed |
| `login.recorded` · `login.reminded` | each | `loginId`, `expiresAt`, `stage` (`3d`, `1d`, `expired`, `none_recorded`) |

### 2.8 Registry (migration 6, after T18's migration 5)

| Change | Why |
|---|---|
| `jobs` rebuilt (SQLite can't widen a CHECK): `status` + `done`; + `posts`, `condition`, `owner_set_up`, `origin_message_id`, `ended`, `approval_id`, `created_by` | §2.1 |
| `job_runs` + `session_id`, `reason`, `late_ms`, `manual`; `outcome` CHECK unchanged | the run's session; skip reasons; lateness |
| `sessions` + `job_id` | a run is a session linked to its job |
| `approvals` rebuilt: `kind` + `job` | the job card reuses approvals: hash, card, expiry, console decide, stop cancels |
| `tool_logins (login_id PK, logged_in_at, expires_at, reminded_3d_at, reminded_1d_at, expired_at)` | login reminders; labels and lifetimes stay in persona config |

### 2.9 Console protocol (`protocol/v1.ts`, then `pnpm gen:protocol`)

| Item | Change |
|---|---|
| `JobSummary` | + `brief`, `posts?`, `budget?`, `sessionId?` (a follow-up's), `condition?` (tool and check, no input values), `ended?`; `status` + `done` |
| `jobs.list` | + `kind?`, `sessionId?` filters ("listed with the session") |
| `jobs.run` (new) | `{jobId}` → `{job}`; a manual slot now, the same checks; `conflict` while stopped (`reason: stopped`) or a run going (`overlap`); timed jobs only |
| `jobs.delete` | on a follow-up: cancels it |
| `job.ran` | follow-ups too; `reason` + `missed`; + `lateMs?`, `manual?` |
| `ApprovalKind` | + `job` |
| `SessionSummary` | + `jobId?` |
| `logins.list` · `logins.record` (new) | `{logins: [{loginId, label, expiresAt?, due}]}`; `{loginId}` → the login |

No job creation over the console: jobs are drafted in an owner session and created by the owner's tap (or `fushi approvals decide`).

### 2.10 T18's commands (`JobCommands`, `Scheduler.commands()`)

| Call | Does | The owner's line |
|---|---|---|
| `list()` | timed jobs and pending follow-ups in list order (T18 numbers them) | — |
| `show(id)` | one job and its last 10 runs | — |
| `pause` · `resume` · `delete` · `run` `(id, by)` | the console's calls, with the refusals as text | "Paused: Oncall handover. …", "Follow-ups can't be paused: `/fushi jobs delete` cancels one.", "Deleted: … Its 12 past runs stay in `fushi jobs`.", "Running SLO check now." |
| `recordLogin(id, by)` | `/fushi login <id>` | "Recorded: telemetry CLI login, due Wed 12-16 09:30. I'll remind you 3 days and 1 day before." |
| `editHelp(id)` | `/fushi jobs edit` | "Tell me in words what to change, for example "move job 2 to 10:00"." |

T18 parses `/fushi jobs …` and `/fushi login …` and calls these: one `JobCommands` port in `src/core/commands/jobs.ts`, which `Scheduler.commands()` implements (plus `logins()` for a bare `/fushi login`); `compose.ts` wires it.

## 3. Resolved defaults

| # | Point | Default | Reason |
|---|---|---|---|
| 1 | Who creates jobs | `job_draft` runs only on the owner's own message: in an owner session (any destination), or in a group session for that group itself; every job needs the owner's tap on a `job` approval card | owner decision: only the owner makes jobs that post to groups; a session marked by outside content can't create one alone |
| 1b | Where the card goes | into the chat the job will post to (the group; the DM for DM jobs), after the group reply checks on its text; a failed check sends it to the DM with the reason; only the verified owner's tap counts, anyone else's is audited and changes nothing | owner decision (Q6) |
| 1c | Posts every run or only on change | `changed` unless the owner's request asks for a post each time; the card's third button switches it (a new approval, the old one `changed by owner`) | owner decision (Q2) |
| 2 | `post_only` destinations | allowed only with `owner_set_up`; the card says so | owner decision; sessions §9 item 22 refused every job |
| 3 | Group posts | the existing reply path: group checks, the membership check at the run's start and at every send, the outbox | owner decision; no second outbound path |
| 4 | Kill switch | the tick reads the persisted flag inside each start's transaction; `interruptJobRuns` fails running runs; nothing caught up after the start | owner decision: like Ctrl+C |
| 5 | Wake | the scheduler's own 5 s tick detects it (≥ 20 s late); catch-up runs wait up to 2 min for the adapter | fushid detects wake within ~5 s; tools and posts need the network back |
| 6 | Silent unless changed | the session's `job_result` state compared in code; without it, the held text's hash | deterministic; a model can't decide "posted" alone |
| 7 | Held replies | in memory until the run ends; a restart loses them with the run | a run cut off is `failed` anyway, and nothing half-done posts |
| 8 | Run sessions | closed when the run ends; a quote-reply reopens the episode | "runs never grow one long context" |
| 9 | Risky calls in a run | denied, no card | a 09:30 approval card that blocks a run for up to 24 h helps nobody |
| 10 | Budget | minutes and an estimated cost (SDK `maxBudgetUsd`) | the SDK has no token cap |
| 11 | Stops | a session stop, kill or close cancels its follow-ups for good; `/fushi start` doesn't bring them back | like approvals (approvals journey g) |
| 12 | Edit | in words to an owner session, a new card showing the change; `/fushi jobs edit` answers with how | no grammar to learn; the owner still taps (owner-commands G10) |
| 13 | Run now | `jobs.run` on the console too | the console is an owner channel; T18 calls the same |
| 14 | Logins | persona config `logins` (id, label, `refreshDays`, how); `/fushi login <id>` and `logins.record`; reminders 3 days and 1 day before, and at expiry, from 09:00 | owner notices go out while stopped; no deployment names in tracked files |
| 15 | Cron | the `croner` package (an exact, pinned version) computes the next slots in the job's zone, and only that; fushid's own code parses the 5 fields' shape, checks the 15-minute gap and writes the plain words (the cron string when no plain words fit) | owner decision: a tested library for zones and daylight saving |

## 4. Gaps and open questions

| # | Found | Where | Resolution |
|---|---|---|---|
| G1 | §14 "Not sessions": "remind me at 10:00" becomes a Lark task; the owner wants reminders as follow-ups | design §14, §20 "Where personal todos go" | follow-ups (journey c); design change 1 |
| G2 | The `post-only` pre-send check refuses every job and follow-up | `membership.ts`, sessions §9 item 22 | `TurnInfo.scheduled` with `owner_set_up` (default 2) |
| G3 | `turnDone` fires only on success and carries no cost | `manager.ts` | a turn-end hook for every outcome with `total_cost_usd` and usage |
| G4 | `StartSpec` has no job link, tool set or held-reply mode; no `resumeFor` | `manager.ts` | add `job`, tool overrides, `holdReplies`, `noProgress`; `resumeFor(sessionId, turn)` |
| G5 | `sessions.stop` reports `followupsCancelled: 0` always | `manager.ts` | `Sched.cancelFor` in the stop's transaction |
| G6 | `jobs`/`job_runs` lack the run's session, skip reasons, `done`, the follow-up fields | migrations v1 | §2.8 |
| G7 | No `jobs.run` though §16 and T18 list "run now" | `protocol/v1.ts` | §2.9 |
| G8 | Design budget is "tokens"; the SDK caps cost (`maxBudgetUsd`) and turns | §14 Jobs | default 10 |
| G9 | No manifest tool for CI or MR status yet (only the git pack) | T8 packs | condition follow-ups tested with a fake manifest tool; live use waits for a pack |
| G10 | No place for login lifetimes or a way to record a login | Part A, §15 | default 14; T18 gains `/fushi login <id>` |
| G11 | T19's weekly report ("a job posts the numbers") needs fushid code, not a session | Part A Success checks | T19: an ordinary job whose brief calls a usage tool, or a fixed fushid notice; not T13 |
| G12 | T18's away-list expiry sweep was placed in Cmd because "T13's sweep doesn't exist yet" | owner-commands default 6 | can move onto the scheduler tick; not required |
| G13 | A run whose session can't start at once (the session caps are full) waits in the inbound queue as `busy`; if the kill switch comes first, the stop fails the run but its queued turn joins the arrived-while-away list as a line from fushid | session manager caps | rare (at most 2 job runs, 6 turns in all); found in the build; resolved at the merge: the stop drops such a waiting turn, and the away list and its counts leave fushid's `job:` entries out (`src/core/registry/inbound.ts`) |
| G14 | A follow-up in the owner's DM answers as a new message, not a quote-reply: the reply path quote-replies only in groups | `replychecks/path.ts` | as built; journey c row 6 |

Open questions for the owner (each has a default):

- **Q1. Decided (owner, 2026-11-13):** after sleep or downtime the newest missed slot runs once if it is under 6 hours late; older, it is skipped (`missed`) and the owner told in the DM.
- **Q2. Decided (owner, 2026-11-13), changed from the proposal:** a run posts only when the result changed, unless the job's own request includes a posting instruction ("post the handover summary to the oncall group"); then it posts every run. The draft sets `posts: always` only when the owner's request asks for a post each time, otherwise `changed`; the card shows it and lets the owner switch it.
- **Q3. Decided (owner, 2026-11-13), changed from the proposal:** teammates may create follow-ups in groups (at a time or on a condition; never recurring jobs) with no per-group count or horizon limit. Only what correctness needs stays: a time in the future, a condition's interval and its timeout.
- **Q4. Decided (owner, 2026-11-13):** a follow-up that comes due while FUSHI is stopped is skipped for good, with a DM note at the due time.
- **Q5. Decided (owner, 2026-11-13):** `/fushi login <id>` in the DM (and `logins.record` on the console), lifetimes in persona config; reminders 3 days and 1 day before, and at expiry. T13 builds the scheduler side and the console `logins.*` methods; the DM command's parsing is T18's, through the scheduler's `recordLogin` hook.
- **Q6. Decided (owner, 2026-11-13), changed from the proposal:** the Create / Discard card is posted in the chat the job will post to (the destination group; the owner's DM only for DM jobs). Only the verified owner's tap counts; anyone else's changes nothing and is audited. The card's text passes the group profile's reply checks before it is posted; if a check fails (the brief may hold owner-only context) it goes to the DM instead, saying why. A `post_only` destination is allowed because the owner asked for the job explicitly.

## 5. Build list (T13)

Each item names the acceptance clause of T13's row it meets.

- [x] Migration (§2.8): `jobs` and `approvals` rebuilt, `job_runs`, `sessions.job_id`, `tool_logins`; registry helpers → *a job run appears as a session linked to its job*
- [x] Cron (`src/core/scheduler/cron.ts`): next slots in a zone through `croner`, ≥ 15 min check, plain words; fast-check properties (slots strictly increase, match the fields, survive DST) → *a job runs at most once per slot*
- [x] Sched tick (5 s): due query, the stop flag and the `job_runs` insert with the `next_run_at` advance in one transaction, overlap and destination checks, skip rows → *at most once per slot; no job or follow-up starts while stopped; a slot due while stopped is skipped (reason `stopped`) and not caught up*
- [x] Start, wake and catch-up: reconcile unfinished runs (`failed` `restart`), catch up the newest missed slot once within the window, the rest `missed`, wait for the adapter; `scheduler.wake` → *a missed slot after sleep runs once; no job starts while stopped, including after a restart*
- [x] Kill switch: `interruptJobRuns` wired in `compose.ts` (held replies dropped, `job.ran`), `onChange` on start; clean shutdown stops the tick first (`failed` `shutdown`) → *a run in progress at the stop is interrupted and recorded as failed*
- [x] Runs as sessions: `StartSpec.job`, tool overrides, held replies, no progress card, the job turn, the turn-end hook with cost, `job_result`, changed/silent, close after the run, budget (`maxBudgetUsd`, minutes), risky calls denied → *a job run appears as a session linked to its job*; fixed defaults (skip if running, silent unless changed, destination checked)
- [x] Path: `TurnInfo.scheduled`; `post_only` passes only with `owner_set_up` and the job's own destination (G2)
- [x] `job_draft` (owner tool) → approval kind `job` → Desk card (next three runs, destination and its kind, posts, budget, brief, outside mark; change cards show the diff) → `Sched.create`/`update`
- [x] Follow-ups: `follow_up`, `follow_up_cancel`; `Sess.resumeFor`; at-a-time firing, late wording; condition checks through the Runner with the comparison in code; timeout and failure resumes; `Sched.cancelFor` in session stop, kill and close; pending follow-ups keep their episode open → *a condition follow-up resumes its session once the tool's result matches, and reports a timeout otherwise, with no model call while it waits; a stopped session's follow-ups never fire*
- [x] Logins: persona config `logins`, `tool_logins`, reminders through OwnerDm while stopped, `logins.list`/`logins.record` → *login reminders still reach the owner's DM while stopped; the owner is reminded before a tracked login expires*
- [x] `JobControl` (`list` with filters, `pause`, `resume`, `delete`, `run`) for the console and T18's `/fushi jobs …`; protocol changes (§2.9) and `pnpm gen:protocol`
- [x] Owner notices (journeys b, e, f, j) with their rate limit; the 3-failures pause
- [x] Tests per journey with a fake chat port and the fake SDK port (the real registry, session manager, reply path, approvals, desk, kill switch and intake), including a sleep (a clock jump) and a stop during a run
- [ ] Owner, live: a real handover job in a test group (posted, then silent), a reminder across a real lid-closed sleep, `/fushi login` for each internal tool (lifetimes into `docs/internal/` and persona config), Q1–Q6

## 6. Design changes to apply

For the next docs pass on `docs/design/design.html` and `docs/m0/tasks.md` (not edited here):

1. **§14 What starts a session, "Not sessions"; §20; glossary Follow-up (owner decision, 2026-11-13):** a reminder for the owner ("remind me at 5", "check back on this MR tomorrow") is a follow-up of the session it was asked in, not a Lark task; "Where personal todos go" is settled for M0.
2. **§14 Jobs, "Fixed defaults"; §15 Clean shutdown step 4:** "after downtime, catch up once" becomes: after sleep or downtime the newest missed slot runs once if under 6 hours old (Q1), saying it is late, the rest are skipped; slots due while stopped are skipped and never caught up; a run cut off by a stop, restart or shutdown is failed, never redone.
3. **§14 Jobs, "Created by the owner":** "fushid confirms the schedule in plain words with the next three run times" becomes an approval card (kind `job`) the owner taps, drafted only on the owner's own message (in the DM, or in the destination group), posted in the chat the job will post to after the group reply checks (else the DM, saying why), only the owner's tap counting (Q6); an edit is a new card showing the change. §7 Approvals gains the kind; approval cards are no longer always in the DM.
4. **§14 Jobs, Budget:** "tokens and time per run" becomes minutes and an estimated cost (SDK `maxBudgetUsd`); a run takes no risky actions (denied, no card).
5. **§14 Jobs, "post only if something changed":** the run's replies are held until it ends; changed means the run's `job_result` state differs from the last run's, in code; `posts: always` only when the owner's request asks for a post each time, switchable on the card (Q2).
6. **§14 Follow-ups:** the condition grammar (a non-risky manifest tool of the session's profile, a JSON path check), a required timeout, one check at creation; group follow-ups from teammates with no count or horizon limit (Q3); a follow-up due while stopped is skipped and the owner told (Q4); a pending follow-up keeps its episode open.
7. **§6 Inbound checks / §4 Talking privately (`post_only`, sessions §9 item 22):** "no job, watch, follow-up … can reach the chat" gains: except a job or follow-up the owner set up for that chat.
8. **§16 Owner commands, §16 Console protocol:** `/fushi jobs` lists follow-ups too; `run` is for timed jobs and on the console as `jobs.run`; `edit` is in words; add `/fushi login <id>` and `logins.list`/`logins.record`.
9. **Part A "Before code" (refresh lifetimes), §15 Sleep:** lifetimes live in persona config `logins`; reminders 3 days and 1 day before and at expiry, sent while stopped; the scheduler detects a wake by its own late tick.
10. **§14 Kill switch, "On a stop":** "Job runs in progress are cut off" adds: recorded as failed, their held replies dropped; the start message lists the job runs skipped while stopped.
11. **tasks.md T13 row:** add `jobs.run`, the job card, held replies and logins in persona config; the Owner row for T13 becomes "log in to each internal tool once, then `/fushi login <id>`, and record its lifetime in persona config". T18's row gains `/fushi login <id>`.
