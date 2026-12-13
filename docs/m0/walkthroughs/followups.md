# Follow-ups walkthrough

Status: **Decided (owner, 2026-11-16): Q1–Q5 of §6 as recommended. Built offline (2026-11-16): probe 2 ([notes](../../notes/followups-probe.md)), the crash fix (a turn's messages stay queued until it ends), then follow-ups; not live yet.** Where the build differs from the text below, §5 says how (G15–G22). Today a message for a session whose turn is running waits in fushid's durable inbound queue (`busy`) and goes in as the next turn, up to `TURN_BATCH` (10 messages, 16 KB). With follow-ups, a person's extra question or correction ("no wait, I meant region B") is handed to the **running** turn, so the model reads it at its next pause and can change course. A live probe (2026-11-16, Agent SDK 0.3.318) showed the CLI handing a second user message to the model inside the same turn, right after the running tool call's result: the model dropped its plan, and there was one `result` (`num_turns: 2`). The SDK did not echo the message back, so fushid knows only that the SDK pulled it from the input, not that the model read it. A message sent while the model writes its final text was not probed. This design is safe whichever way that case behaves. It reverses one rule in the sessions walkthrough §4: "one `SDKUserMessage` per turn, so an `interrupt()` never leaves a queued message". **Q4 reversed (owner decision 2026-12-13): a message sent while a call waits on the owner's card denies nothing; the card stays until the owner taps it or it expires, and the message waits until then, then goes in (Q4's alternative, below).**

Sources: the [sessions](sessions.md) walkthrough (journeys a, b, c, f, i, j; §4 the session manager contract, the turn states, the stream table), the [replies](replies.md) walkthrough (§2 the reply path, §3 the outbox, journey g), the [metrics](metrics.md) walkthrough (`session.turn`), the [evals](evals.md) walkthrough (§1b, §2.3, §2.4); code `src/core/sessions/manager.ts` (`deliver`, `start`, `#beginTurn`, `#onEvent`, `#settle`, `#unsentAnswer`, `#interrupt`, `#endTurn`, `#auditTurn`, `#drain`, `#pumpWaiting`, `stop`, `interruptAll`, `reconcileAtStart`, `#progressFor`, `#lateReply`, `TURN_BATCH`), `src/core/sessions/queue.ts` (`InputQueue`), `src/core/sessions/prompt.ts` (`renderTurn`, `clientComposed`), `src/core/sessions/profile-registry.ts` (`model.turnLimitMs`), `src/core/registry/inbound.ts` (`enqueueInbound`, `resolveInbound`, `queuedForSession`, `requeueForSession`, `requeueBusyAsStopped`, `dropForSession`), `src/core/registry/migrations.ts` (`inbound_queue`), `src/core/routing/router.ts` (`#route`, `#continue`, `misrouted`), `src/core/replychecks/path.ts` (`TurnInfo`, `TurnOut`, `MESSAGES_PER_TURN`), `src/core/adapter/stream.ts` (`ProgressCard`), `src/core/runtime/port.ts` (`TurnInput`, `RuntimeEvent`, `afterTool`), `src/runtimes/claude/{session,hooks,events,env}.ts` (`sdkUserMessage`, `sdkInput`, `interrupt`, the session-state events), `src/core/evals/{recorder,cards,replay}.ts`; the installed SDK's `sdk.d.ts` (`SDKUserMessage.uuid`, `priority`, `SDKAssistantMessage.user_message_uuids`, `SDKControlInterruptResponse.still_queued`), which the probe did not exercise.

| Component | Meaning |
|---|---|
| Sess | the session manager (`src/core/sessions/manager.ts`); a turn `T` is fushid's own `Turn`, which ends only at the CLI's `idle` (`#settle`), whatever number of CLI `result`s it spans |
| Gate | new, in Sess: decides whether a message for a running turn may join it and when it goes into the session's input |
| Input | `InputQueue` (`src/core/sessions/queue.ts`), the session's streaming input that the SDK pulls from (`sdkInput`) |
| Queue | `inbound_queue` (`src/core/registry/inbound.ts`): every message a turn takes stays `queued` there until that turn ends |
| Hook | fushid's own tool hooks on the main thread (`beforeTool` = `PreToolUse`, `afterTool` = `PostToolUse`): the CLI waits for fushid's answer, so fushid knows a tool call is in progress |
| Route | the router (`src/core/routing/router.ts`): picks the episode before anything reaches a session |
| Out | the turn's reply path (`TurnOut`, `src/core/replychecks/path.ts`) and the outbox |
| Card | the progress card (`ProgressCard`, `src/core/adapter/stream.ts`): owner's DM only, never any message text |
| Turn row | the `session.turn` audit row (T19); `session.followup` is new |

**A follow-up's states.** `waiting` (queued for the running turn, not in its input yet) → `taken` (released into the input and pulled by the SDK) → `seen` (the model has read it) → `done` (the turn ended; its row `handled`). Or `waiting` → `next` (the turn ended first, so it goes in with the next turn, as today). Or `taken` → `survived` (an interrupt found it still in the CLI's queue).

---

## 1. Journeys

### a. A follow-up question in the owner's DM

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | 10:00 "why are checkout errors up in region A since 09:30?" | E1, S1, turn T1 (as sessions a); row q1 `taken` by T1 | 👀 |
| 2 | S1 | `acme_stats`, then `code_search` | progress card opens at 10:00:20 | card "Querying metrics · Searching code" |
| 3 | owner | 10:01 "and are refunds affected too?" | Route: rule 5b puts E1 first, the text depends on context, so the small model picks `continue` E1 | 👀 on it |
| 4 | fushid | `deliver(E1)` while T1 runs: owner profile on, 0 of 5 taken, 18 min of the turn left | q2 `waiting` for T1 (`busy` row); `deliver` → `followup` | card line "↳ your 10:01 message: read at the next step" |
| 5 | Hook | `code_search`'s `PostToolUse` | the Gate releases q2 into Input and answers the hook once the SDK pulled it (≤ 1 s); q2 `taken`; T1's messages, its ack scope and its `TurnInfo` grow (§2.5) | — |
| 6 | CLI | hands the model q2 with `code_search`'s result; the next `message_start` (or q2's uuid in `user_message_uuids`) | q2 `seen` | card line "↳ took in your 10:01 message" |
| 7 | S1 | `refunds_query`; one `reply` "Checkout errors in region A: … Refunds: not affected, …" | — | the answer, covering both |
| 8 | CLI | `result`, then `idle` | T1 ends: q1, q2 `handled`; acks off both; `session.turn {messages: 2, followups: 1, followupsSeen: 1, …}` | card "✓ done · 4 steps · 1 follow-up" |
| 7′ | alt | the model answers refunds separately | a second `reply`; the limit is 3 + 1 for the follow-up (Q5) | two answers |
| 4′ | alt | 5 already taken, under 2 min left, or the profile off | q2 stays `busy` and goes in with T2 right after T1 ends (today's path), with the note "it arrived while your last turn ran" | card line "↳ your 10:01 message: answered next" |

### b. A correction mid-investigation

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | 10:00 "why is checkout p99 up in region A?" | T1 as in a | 👀 |
| 2 | S1 | `reply` "Checking region A's latency and recent deploys." then `acme_stats {region: A, window: 2h}` (40 s) | beat 1 | beat 1 |
| 3 | owner | 10:00:30 "no wait, I meant region B" | Route → E1 (`model_continue`); q2 `waiting` | card line "↳ your 10:00 message: read at the next step" |
| 4 | Hook | `acme_stats`'s `PostToolUse` | q2 released and `taken` | — |
| 5 | CLI | the model gets region A's numbers and q2 together | q2 `seen` | card line "↳ took in your 10:00 message" |
| 6 | S1 | `reply {edit: last, text: "Checking region B's latency and recent deploys."}`, then `acme_stats {region: B}` | the edit counts against `maxEdits`, not the limit | beat 1 edited in place |
| 7 | S1 | `reply` "Checkout p99 in region B: up 40% since 09:50, … (Region A is normal.)" | — | the answer to the correction only |
| 8 | — | T1 ends | as a.8, `followups: 1` | card "✓ done" |
| 6′ | alt | the correction came after the region A answer was already sent | see c: the model reads it after that `reply` and sends the region B answer as its next message | two answers |

### c. A follow-up while the model writes its final reply

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | S1 | streams a `reply` (the tool call's input is still forming) | no tool call in progress: no hook fires | the answer forming in place (`LiveText`) |
| 2 | owner | 10:03:10 "also include last week's numbers" | q3 `waiting`: the Gate releases nothing while the model writes | card line "↳ your 10:03 message: read at the next step" |
| 3 | Hook | the `reply` call is complete: its `PreToolUse` | q3 released and `taken` before the hook answers; the reply is sent as usual | the answer, complete |
| 4 | CLI | after the `reply`'s result the model gets q3 | q3 `seen` | — |
| 5 | S1 | `acme_stats {window: last week}`; a second `reply` "Last week, for comparison: …" | message 2 of 4 | the addition |
| 3′ | alt | the model ends with closing text and no further tool call | q3 is never released; T1 ends; q3 goes in at once as T2 (today's path) | a second answer seconds later |
| 3″ | alt, not probed | q3 was released at a hook, but the CLI got it only once the model had begun its last message | the CLI hands it over at a later pause, or runs it after its `result` as a CLI turn of its own. T1 waits for the CLI's `idle` (`#settle`), so both stay inside T1. If the CLI goes `idle` first and then starts on q3, fushid adopts that activity as turn T2 for q3 and pushes nothing (G4) | the same answer |

### d. A follow-up the router puts in a new episode

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | S1 | T1 runs on the checkout errors (E1) | — | card |
| 2 | owner | 10:02 "what's on my calendar tomorrow?" | Route 6a: self-contained → chat episode E2 (`self_contained`), new S2, its own turn (up to the 6 running turns) | 👀 |
| 3 | — | — | S1 never sees it: `deliver` is keyed by episode, so nothing routed to E2 can reach T1 | two independent answers |
| 2′ | alt | "same in region B?" and the small model answers `new` (wrong) | S2 starts; it calls `misrouted`; Route sends the message again with E2 excluded → E1 → `deliver` → a follow-up of T1 if T1 still runs, else T2 | S2 sends nothing; S1 answers it |
| 2″ | alt | two active episodes make it ambiguous: Route asks "Do you mean …?" | held in `route_asks`; the answer delivers it to E1, as a follow-up if T1 still runs | the question, then the answer |
| 2‴ | alt | S1 finds a taken follow-up belongs elsewhere | `misrouted` moves the message S1 last **took**, not the last one routed to E1 (G7); its row is `handled` when T1 ends | — |

### e. Group sessions (team group, mention mode)

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | Alice | in G: "@FUSHI what's checkout p99 in region A today?" | E5, S5 (group), T5, 5 min limit | G: 👀 |
| 2 | S5 | `acme_stats` | — | nothing (no cards in groups) |
| 3 | Alice | "@FUSHI and region B?" | Route rule 5b (Alice's only active episode) → E5; eligible: the turn's asker (Q1); q2 `waiting`, then `taken` at the next hook | G: 👀 |
| 4 | Bob | "@FUSHI error rate too?" | Route: no active episode of Bob's → small model → E5; eligible: it mentions FUSHI; q3 `taken`; 2 of 3 | G: 👀 |
| 5 | S5 | one `reply` | Out: quote-replies q3 (the last taken), mentions Alice and Bob (`askers`), group checks as any group reply; limit 2 + 1 (cap 3) | G: one answer covering region A, region B and the error rate |
| 6 | — | T5 ends | q1–q3 `handled`; `session.turn {messages: 3, followups: 2}` | — |
| 3′ | alt | in an `active` group, Carol writes without a mention, routed to E5 | not eligible (Q1): `busy`, goes in with T6 as today | — |
| 5′ | alt | the reply is blocked (code block) | rewrite as today (replies b); the rewrites count per turn, follow-ups included | — |

### f. A busy war room

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | alert source | in oncall group O (`active`): "[P2] checkout 5xx > 2% region A (ALR-88123)" | E7, S7 (serious), triage turn T7 | O: 👀 |
| 2 | people | 12 messages in 3 min routed to E7: 7 chatter, 3 "@FUSHI …", 1 quote-reply to FUSHI's beat, 1 repeat of the alert | 5 eligible (mentions, the quote-reply, the alert on E7's anchor); the first 3 in arrival order `taken` at S7's next hooks; the other 9 stay `busy` | O: 👀 on each |
| 3 | S7 | one `reply` quote-replying the last taken message, mentioning its askers | limit 3 | O: the triage update |
| 4 | — | T7 ends | 3 `handled`; T8 starts at once with up to `TURN_BATCH` (10 messages, 16 KB) of the 9, as today; T8 may take 3 follow-ups of its own | O: the next update |
| 2′ | alt | under 1 min of T7's 5 min left | nothing more is taken | — |

### g. A message while the turn waits for an approval tap

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | S1 | `Bash {command: "rm -rf ~/old-build"}` → risky → a7 held in the guard's hook (sessions f) | T1 `waiting_approval` | approval card; progress card "waiting for your approval" |
| 2 | owner | 10:06 "keep the logs folder in it" | Route → E1; q4 `waiting` | 👀 |
| 3 | Gate | the owner's own message in the DM while one of S1's calls waits (Q4) | a7 denied, reason `owner_message`; q4 released before the hook answers "The owner sent a new message instead of tapping: read it before trying again." | approval card "Not run: you sent a new message"; card line "↳ took in your 10:06 message" |
| 4 | S1 | `Bash {command: "find ~/old-build -mindepth 1 -not -path '*/logs*' -delete"}` → a8 | new approval | a new approval card |
| 3′ | alt (Q4's other answer) | q4 waits for the tap | Approve or Deny: q4 released first, then the hook answers; on Approve the call runs before the model reads q4 | card line "↳ your 10:06 message waits for your tap" |
| 2′ | alt | a teammate's message to a group session whose call waits for the owner | never denies it: `waiting` until the hook answers, then released | — |

### h. `/fushi stop` or the controls card's Stop during a turn with follow-ups

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | — | T1: q2 `seen`; q3 `taken` while a long `Bash` runs (the CLI holds it); q4 `waiting` | — | card |
| 2 | owner | `/fushi stop` as a reply to the card, or the card's Stop | Sess `stop(S1)`, one transaction: S1 `stopped`; its waiting outbox rows dropped; q4 `busy` → `session_stopped`; taken rows stay as they are (G6) | — |
| 3 | fushid | after the commit: `interrupt()` | the interrupt receipt's `still_queued` names q3's uuid → q3 `survived` → `session_stopped`; a stop closes the process, so q3 never runs | ✅; "Stopped: checkout errors"; card "✗ Stopped" |
| 4 | — | T1 ends interrupted | q1, q2 `handled` (the interrupted turn isn't redone, as today) | — |
| 5 | owner | `/fushi start` as a reply to the stop line | q3, q4 go in as one turn through `resume` | the answer |
| 2′ | owner | the controls card's Stop (the kill switch, `interruptAll`) | the same, except: waiting and survived rows → `arrived_while_stopped` (the away list); a turn with unseen taken rows is closed after the interrupt, though `interruptAll` closes nothing today (G5) | "Stopped." with Start; at Start, the away list |
| 3′ | alt | a CLI without the interrupt receipt | q3 counts as not seen: `session_stopped`, and it comes back with the note "it may already be in your conversation" | — |

### i. fushid crashes after a follow-up was taken

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | — | T1: q1 taken at 10:00; q2 taken and `seen` at 10:04; S1 sent m5 at 10:05 (outbox `sent`); m6 `pending` | q1, q2 `queued`, `taken_by` T1 | m5 |
| 2 | — | 10:05:30 fushid crashes | — | — |
| 3 | launchd | restart; `reconcileAtStart` | S1 `idle`; leftover CLI killed; q1, q2 stay `queued`: `taken_by` cleared, `restarted` set | — |
| 4 | Outbox | `resumeAtStart()` | m6 sent again with the same key (replies g), so it never posts twice | m6, late |
| 5 | Sess | `deliverQueued()` → `#drain(S1)` | one turn through `resume: X`: `RESTARTED_NOTE`, then "These messages reached your last turn before FUSHI restarted. After the 10:04 message you sent a reply at 10:05 and one more went out after the restart. Answer only what is still open; if nothing is, send nothing.", then q1 and q2 | — |
| 6 | S1 | reads its resumed transcript (q2 and its replies are in it) and sends nothing | T2 ends: q1, q2 `handled` | nothing more, or one short addition |
| 1′ | alt | crash while q2 was `taken` but not seen | the same redelivery; the note says nothing was sent after it | its answer |
| 2′ | alt | clean shutdown (T16) | turns interrupted: taken rows `handled` as after a stop; `waiting` rows stay `busy` for after the start (today) | — |

---

## 2. Contract

### 2.1 Which sessions take follow-ups

| Profile | Follow-ups | Why |
|---|---|---|
| owner (DM) | on; up to 5 a turn | the main case: corrections and "and also …" come from the owner, who sees every step |
| group | on, eligible messages only (Q1); up to 3 a turn | chatter must not steer a triage; a 5 min turn and 2 replies leave little room |
| coding | on; up to 5 a turn | 60 min turns: a correction mid-task saves the most work; its follow-ups are the owner's quote-replies in the coding thread |
| job run (T13) | off | its own turn takes no person's messages; its replies are held until the run ends |
| any | a scheduled turn (T13 follow-up), fushid's own text, a message routed to another episode | never a follow-up: they wait as today |

Persona config `sessions.followUps: {owner, group, coding}` (on or off, read live) and `sessions.followUpCap: {dm: 5, group: 3}`.

### 2.2 The Gate

| Rule | Detail |
|---|---|
| Eligible | the session has a running turn that isn't interrupted, isn't a job run's and isn't reading its images (`pending`); the profile is on; for groups, Q1's rule; the turn has taken fewer than its cap; the turn's messages stay within `TURN_BATCH` (10 messages, 16 KB) in all; at least 2 min (groups 1 min) of the turn's time limit remain. Otherwise the message waits `busy`, as today |
| Kept | every follow-up is a `busy` row first (`deliver` returns `followup`); the row stays `queued` until the turn ends |
| Released | only inside one of fushid's main-thread hooks (`beforeTool` or `afterTool`), and when a held approval is answered: the CLI is inside a tool call then, which is the probed case. fushid pushes the follow-up into Input and answers the hook once the SDK has pulled it (at most 1 s). Never while the model writes: it waits for the next hook or the turn's end |
| Images | a follow-up's images are read first (bounded, as a turn's); it can be released only after |
| Marked | `markOutside()` runs at release, before the model can read it (G11) |
| Input | one `TurnInput` per follow-up, with a `uuid` (the queue row's), `priority: "next"`, never `"now"`, and `clientComposed` unless it is the owner's own words |
| Seen | the first `message_start` after both the pull and the next tool result, or the row's uuid in an assistant message's `user_message_uuids` (typings, G8) |
| Not taken | at the turn's end a `waiting` row is an ordinary `busy` row: the next turn takes it, with the note "it arrived while your last turn ran" |
| Adopted | CLI activity with no fushid turn while a row is `taken` and unseen: fushid begins a turn for those rows and pushes nothing (G4) |

### 2.3 What the session reads

```
[fushid] follow-up from the owner at 10:00:31, sent while you were working on this turn. It may add to
or replace what you were asked: if it changes the task, change course; if both still stand, answer both.
no wait, I meant region B
```

A person's text is rendered as in `renderTurn` (sender, quote chain, attachments, outside text in data blocks). The core rules gain one line: "A follow-up can arrive in the middle of a turn. Say in a few words how you took it (`Switching to region B.`), then go on. A correction replaces what it corrects. Answer every question that still stands, in one message or more."

### 2.4 Router

No change in how an episode is chosen. The router doesn't know whether a turn is running, and a message routed to another episode can never reach this turn. `misrouted` moves the message the session took last (G7). `RouteResult.delivered` gains `followup`.

### 2.5 The reply path

| Field or rule | Today (fixed at the turn's start) | With follow-ups (updated at each release) |
|---|---|---|
| `replyTo` | the turn's last message | the last message taken |
| `asker` → `askers` | the last sender (groups) | every person whose message the turn took, at most 3, mentioned in a group reply |
| `ownerInstruction` | the last message is the owner's own | the same rule on the last taken message |
| `question` | the last message asks something | the same rule on the last taken message |
| Message limit | 3 DM, 2 group | +1 per seen follow-up, at most 5 DM and 3 group (Q5) |
| Checks, rewrites, edits, live text | — | unchanged; a reply already streaming goes out complete, and the model may edit it (`edit: last`) |
| Tidy batch (`decideTidy`) | read from the turn's first message | a follow-up never applies or drops it (G10) |

### 2.6 The progress card

The card never takes message text. It shows times and counts only: "↳ your 10:01 message: read at the next step" (`waiting`), "↳ took in your 10:01 message" (`seen`), "↳ your 10:01 message: answered next" (`next`), "↳ your 10:06 message waits for your tap" (an approval wait, Q4's other answer). Its summary counts follow-ups: "✓ done · 4 steps · 1 follow-up". A follow-up doesn't open a card by itself. Groups have no card: there the 👀 ack shows the message was picked up, and it comes off when the turn that took it ends.

### 2.7 The durable queue

| Change | Detail |
|---|---|
| Every message a turn takes has a row | the turn's first messages as well (Q2): a message delivered at once gets a row with the new reason `taken` |
| `#drain` | sets `taken_by` instead of resolving the row `handled` before the turn runs |
| Turn end (any outcome) | rows with `taken_by` = the turn → `handled`; `survived` rows → as the stop decides (§2.8) |
| "Is anything queued?" checks | `deliver`, `start` and `#drain` count only rows no turn has taken |
| Restart | `reconcileAtStart` clears `taken_by` and sets `restarted`; `deliverQueued` gives them to the session's next turn, oldest first, with the restart note listing what the session sent (or what is going out again) after each was taken, from its outbox rows |
| Migration | `inbound_queue` gains `taken_by` (turn ID), `taken_at`, `seen_at`, `restarted`; reason `taken`; turns get an ID (`<session>:<n>`, also on `session.turn`) |

### 2.8 Stops and interrupts

| Path | Waiting rows | Taken, seen | Taken, unseen |
|---|---|---|---|
| `/fushi stop`, progress-card Stop (`stop`) | → `session_stopped` | `handled` (the interrupted turn isn't redone) | `still_queued` in the interrupt receipt → `session_stopped`; otherwise counted as unseen and redelivered with "it may already be in your conversation" |
| Controls-card Stop, `/fushi stop all` (`interruptAll`) | → `arrived_while_stopped` | `handled` | as above, to `arrived_while_stopped`; the process is closed after the interrupt |
| Time limit | stay `busy` | `handled` | → `busy`; the process is closed after the interrupt |
| Kill | dropped | dropped | dropped |
| Clean shutdown (T16) | stay `busy` | `handled` | `handled` |

Any interrupt of a turn with unseen taken rows closes the process after it, so the CLI can never run a message after fushid's turn is over. `requeueForSession` and `requeueBusyAsStopped` leave taken rows alone (G6).

### 2.9 Audit

| Row | Fields |
|---|---|
| `session.turn` (T19) | as today, over every message the turn took (`messages`, `addressed`, `ownerAsked`, `replyMs` from the earliest); new `turn` (ID), `followups` (taken), `followupsSeen`, `followupsNext` (arrived for this turn but went to the next one: cap, time or timing), `followupMs` (for each seen follow-up, its platform send time to the first thing shown after it) |
| `session.followup` (new) | one per follow-up at its outcome: `decision` `seen`, `next`, `survived`, `adopted` or `restarted`; `turn`, `queueId`, `waitedMs`; IDs and numbers only, never text |

The weekly report doesn't change: a question is still a turn with an addressed message, so a turn with a follow-up counts as one (G14).

### 2.10 Evals (T17)

The Recorder's files stay per episode, so one turn's recordings cover both questions, and the 32 MiB turn limit counts them together. The save card's "3 questions" already counts people's messages, not turns. A live case marks each message a turn took mid-turn (`live.followup: true`). The Replay delivers such a message at the first main-thread hook after its time, not on the virtual clock alone: replayed typed tools answer at once, so a tool call is too short to catch it otherwise (G9). The judge grades the turn's answers against all of its questions.

## 3. Defaults

| # | Point | Default |
|---|---|---|
| 1 | Profiles | owner, group and coding on; job runs off (§2.1) |
| 2 | Cap | 5 follow-ups a turn in the DM and coding, 3 in groups; never past `TURN_BATCH` (10 messages, 16 KB) for the whole turn (Q3) |
| 3 | Time left | 2 min of the turn's limit (owner 20 min, coding 60 min), 1 min in groups (5 min); the limit isn't extended |
| 4 | Release point | inside a main-thread `beforeTool` or `afterTool`, or a held approval's answer; wait for the pull up to 1 s, then answer anyway (a late pull lands at a later pause, which is safe) |
| 5 | Group eligibility | the turn's askers, messages that @mention FUSHI or quote-reply FUSHI or a message of this turn, and alerts on the episode's anchor (Q1) |
| 6 | Approval wait | the owner's own DM message denies the held call and goes in with the denial (Q4) |
| 7 | Reply limit | +1 per seen follow-up, up to 5 DM, 3 group (Q5) |
| 8 | SDK fields | `uuid` = a UUID kept on the queue row; `priority: "next"` |
| 9 | Restart | every message of a turn that never ended comes back once, with the sent-after list (Q2) |

## 4. Build list

- [x] Probe 2 on SDK 0.3.318, before any code ([notes](../../notes/followups-probe.md)): uuid-stamped messages and `user_message_uuids` after a hand-over; a message released inside `PreToolUse` and inside `PostToolUse` of an MCP tool; a push while the model writes its final text; the CLI's `idle` ordering when it holds a message past its `result`; the interrupt receipt's `still_queued` with a held message; `priority: "next"` against the default
- [x] `InputQueue`: per-item release and an `onPull` callback (`src/core/sessions/queue.ts`)
- [x] Claude runtime: `TurnInput.uuid` and `priority` into `sdkUserMessage`; `user_message_uuids` on the `assistant` event; `interrupt()` returns the receipt (`src/runtimes/claude/{session,events}.ts`, `src/core/runtime/port.ts`)
- [x] Registry migration: `inbound_queue` `taken_by`, `taken_at`, `seen_at`, `restarted`, reason `taken`; turn IDs; `queuedForSession` and the requeue and drop helpers aware of taken rows
- [x] Sess: the Gate in `deliver`; release from the guard's hooks and from the approval answer; `#drain` and `#endTurn` per §2.7; `reconcileAtStart` and the restart note; the adopted turn; interrupts per §2.8; ack scope and `#see` over follow-ups; `decideTidy` skipped for follow-ups
- [x] Out: `TurnOut` grows at each release (`replyTo`, `askers`, `ownerInstruction`, `question`, the limit)
- [x] Card: the follow-up lines and the summary count (`ProgressCard`)
- [x] Prompt: the follow-up rendering and the core-rules line (`prompt.ts`)
- [x] Router: `misrouted` moves the message the session took last; `delivered: followup`
- [x] Audit: the `session.turn` fields and `session.followup`
- [x] Evals: `live.followup` in the case cut; the Replay's delivery at the next hook
- [x] Persona config `sessions.followUps`, `sessions.followUpCap`; `/fushi` help unchanged
- [x] `test/sessions.test.ts`, "follow-ups": one block per journey on the fake SDK, including the crash in i (a turn dropped without its end, then `reconcileAtStart`) and the kill switch in h.2′
- [ ] Live, after the build: a, b, c (both endings), g, h, i in the owner's DM; e in a test group

## 5. Gaps

| # | Found | Resolution |
|---|---|---|
| G1 | `InputQueue` yields every pushed item when the SDK asks and says nothing when it does: fushid can't hold one item or know when it was pulled | built: `push(message, onPull)`. No per-item release: the Gate holds a follow-up in fushid until a hook and pushes it only then, so the queue never holds one back |
| G2 | `#drain` marks rows `handled` before the turn runs, and `deliver` → `#beginTurn` never writes a row: a crash mid-turn loses the turn's messages today | built (migration 15): every taken message has a row, `handled` at the turn's end. At a start a dead turn's rows come back `busy` and `restarted` with the note; a row that already came back and dies with a second turn is dropped ("once"), so one message can't keep a crash going; a stopped session's are `handled`, a closed one's dropped. The outbox's same-key resend (replies g, its restart test) keeps a resent reply from posting twice. Scheduled turns (T13) write no rows: the scheduler fails a run a dead fushid left |
| G3 | `TurnInfo` (`replyTo`, `asker`, `ownerInstruction`, `question`) and the limit are fixed in `#beginTurn` | built: `TurnOut.takeFollowup` at each release (`askers`, at most 3), `followupSeen` for the limit |
| G4 | `#onEvent` drops CLI events when no fushid turn runs (`if (!t) return`), and `#lateReply` refuses or sends late: a follow-up the CLI runs after fushid ended the turn would be worked on unseen | built: a follow-up still unconfirmed when a turn ends well is `handled` with it (audit `unseen`) and kept as adoptable; the next `message_start` or model message with no turn begins a turn for it (its row reopened, nothing pushed, audit `adopted`). Probe 2 makes this rare: the CLI stays `running` until a held message's own result |
| G5 | `#interrupt` ignores the interrupt's answer (`ClaudeSession.interrupt` returns nothing), and `interruptAll` and the time limit don't close the process: per the typings a message in the CLI's queue survives an interrupt and runs next | built: `interrupt()` returns `{ stillQueued }` or nothing; any interrupt of a turn with a taken, unread follow-up closes the process after it. Unread follow-ups wait again per §2.8 (`survived` when the receipt names them, else `unseen` with the "may already be in your conversation" note) |
| G6 | `requeueForSession` (a stop) and `requeueBusyAsStopped` (the kill switch) move every queued `busy` row, which would put a taken follow-up on the away list | built: they skip taken rows; the turn's end resolves them. `dropForSession` (a kill) drops taken rows too but counts only those that waited |
| G7 | `misrouted` re-routes `lastDecisionOfEpisode`: with a follow-up waiting, that isn't the message the session read | built: the manager passes the last taken message's dedup ID; the router finds its decision in the episode (`decisionOfEpisodeMessage`), else falls back as before |
| G8 | `sdkUserMessage` sets no `uuid`, so the SDK fields that would confirm a hand-over (`user_message_uuids`, `still_queued`) can't name fushid's messages; untested | stamp the row's uuid. Probe 2: in a turn fushid started, assistant frames carry the uuids only at the turn's start, never after a fold, so "seen" stays the first `message_start` after the pull and a tool result; the `result`'s `user_message_uuids` lists every folded uuid and confirms it; the interrupt receipt's `still_queued` names a pulled, unfolded one. Built: the row's uuid (migration 16, with `seen_at`) on the `TurnInput`; `turn_end.consumed` from the result |
| G9 | The Replay's typed tools answer at once, so a message timed live as mid-turn mostly misses the turn in replay | built, as `followup: true` on the case message (not under `live`): the cut marks a message with a `session.followup` row other than `next`; the Replay posts it at the running turn's next main-thread hook (the manager's `toolHook`), the clock jumping to its time, or as usual once nothing runs |
| G10 | `decideTidy` takes the turn's first owner message as "yes"/"apply" | built: follow-ups never pass through `#beginTurn`'s tidy step |
| G11 | `markOutside` runs per message in `#beginTurn` only | built: `#takeIn` runs at a turn's start and at each release, before the push |
| G12 | The turn limit runs from the turn's start: a late follow-up gets little time | built: a timer at the limit less 2 min (groups 1 min) closes the Gate; no extension |
| G13 | Turns have no ID; `session.turn` names none | built: `<session>:<n>` from a `turns` counter on the session row (migration 15), so an ID is never reused across restarts |
| G14 | Metrics: one turn with a follow-up is one question | kept (the report is decided); `followups` recorded for later |
| G15 | Probe 2: a message pushed while the model writes its final text isn't folded; the CLI runs it as a turn of its own after the first `result` and reports `idle` only after the second | release stays at hooks only (a push at `PreToolUse` or `PostToolUse` always folded); fushid's turn ends at `idle`, so it covers such a run; adoption (G4) stays as a guard for a CLI without state events |
| G16 | The Gate and a waiting approval race: the hook's `wait` reaches the session manager a tick after the approval row exists, so an owner's message in between found no held call | Q4 is checked both when a follow-up arrives and when a main-thread call starts waiting |
| G17 | A turn past its result (background work running) or a scheduled turn (a T13 follow-up firing, a job run) has no tool hook of the person's to join | the Gate takes nothing for them: the message waits for the next turn |
| G18 | §1e/f "alerts on the episode's anchor": the composed turn doesn't carry the routing method | any alert routed to a running group episode is eligible: the router sends an alert to an existing episode only on its anchor |
| G19 | `ProgressView` is one activity line, and the card has no time zone | the follow-up line goes in that line before the elapsed time (`… · ↳ took in your 10:01 message · 42 s`), in the Mac's local time; the summary counts `1 follow-up` per segment |
| G20 | The protocol's `InboundItem.reason` has no `taken` | a row a turn holds is listed as `busy`; the protocol is unchanged |
| G21 | `session.followup` decisions | `seen`, `next` (with `cap`, `time`, `batch` or `turn ended`), `survived`, `unseen` (taken, never confirmed; with the interrupt's kind), `adopted`. A restart is audited as one `session.restart_messages` row with counts, not per follow-up |
| G22 | Q4 for coding sessions | the owner's own message in a coding session denies its held call too, as in the owner's DM |

## 6. Questions (decided by the owner, 2026-11-16: all five as recommended)

- **Q1. In a group, which messages may join a running turn?** Recommended: only the turn's asker's own messages, messages that @mention FUSHI or quote-reply FUSHI or a message of the turn, and alerts on the episode's anchor, at most 3 a turn; everything else routed to the episode waits for the next turn, as today. This keeps war-room chatter from steering a triage mid-call. Alternatives: every message routed to the episode, up to the cap (most responsive, but anyone's aside can redirect it); or no follow-ups in groups (owner and coding sessions only; group messages keep today's next-turn behaviour).
- **Q2. After a crash, what comes back?** Recommended: every message of a turn that never ended, its first messages as well as its follow-ups, goes in once as the session's next turn after the restart, with a note listing what FUSHI sent after each one arrived, so the session answers only what is still open. Alternatives: follow-ups only (a follow-up then comes back without the question it followed, whose row was resolved when the turn started); or nothing (today: a crash loses the turn's messages).
- **Q3. How many follow-ups may one turn take?** Recommended: 5 in the DM and in coding sessions, 3 in groups, never past 10 messages or 16 KB for the whole turn, and only while at least 2 minutes (groups 1 minute) of the turn's time limit remain; the rest go in with the next turn. Alternatives: no cap besides the 10 messages and 16 KB (a busy chat can keep one turn going to its time limit); or 1 (only the first follow-up joins, the rest wait).
- **Q4. You write while a call waits for your Approve or Deny tap. What happens?** **Reversed 2026-12-13: the alternative.** Your message waits for your tap and goes in when the hook answers (on Approve the call runs first); the card stays until you tap it or it expires (`#release` releases nothing while `Turn.approvals` holds a call; the card line says "read once the card is decided", and the owner hears once per held burst "Waiting on the card above. I'll get to this after you tap it."). First recommended: your message denies the waiting call ("Not run: you sent a new message") and the session reads it along with the denial, so "keep the logs folder" reaches it before anything is deleted; if the call is still wanted, it asks again with a new card. Words never approve. Alternative: your message waits for your tap and goes in with its answer; on Approve the call runs first, then the session reads your message.
- **Q5. Does a turn that takes follow-ups get more messages?** Recommended: one more new message per follow-up the session read, up to 5 in the DM and 3 in a group (today 3 and 2); edits stay unlimited up to the platform's edit cap. Alternatives: keep 3 and 2 (the session combines answers or edits its last message); or a fresh 3 and 2 after each follow-up (more messages in a busy group).

## 7. Design changes (next docs pass on `design.html`)

1. §4 Routing and sessions: a message for a running turn may join it at its next tool call (follow-ups), per profile; the rest wait for the next turn as before. The sessions walkthrough's rule "one `SDKUserMessage` per turn" becomes "one per turn, plus its follow-ups".
2. §14 Stopping: an interrupt also clears follow-ups the CLI still holds; they wait for Start like any queued message.
3. §15 Restart behaviour: the messages of a turn cut by a crash come back once, with what was already sent.
4. §9 / T10: the owner's own message during an approval wait denies the held call (if Q4 is accepted).
5. Decision log: follow-ups (owner, date of the decision).
