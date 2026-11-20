# Coordinator walkthrough

Status: **Decided (owner, 2026-11-17): the three open questions of §6, after the first draft's Q1–Q5 (2026-11-16).** Coding trees are FUSHI's own clones (repo clones, built), so no tree sits in a checkout. Setup runs dependency install scripts off by default; when a step needs them, fushid posts a card for one run with them on, and the permanent per-repo switch is `scripts: on` in `repos.yaml`, changed only at the terminal. A message for a worker stuck in a long step goes to a coordinator, which decides whether to interrupt. Built (branch `workspace-up`): the setup step (§2.9, §1i), as `src/core/workspace/setup.ts` and the coding desk's setup cards, with `push_branch` and `request_setup` for coding sessions; one difference from §1i: a refused host gets the line to add in its failure card, not an [Allow once and retry] button. Everything else here is design only, not built. This design answers the live incident of 2026-11-16 in the owner's DM. The owner wrote "wait don't run baseline test first" (22:37:42). It never reached the coding session it was meant for, yet it was marked `handled`, so the stop and start at 22:49 could not bring it back, and nothing told the owner. Root cause (§1a, G1): the router's correction re-delivered the message with `enqueueInbound`, whose `ON CONFLICT (dedup_id) DO NOTHING` left the row with the misrouted DM session's turn, and the end of that turn resolved it. Since commit 0616197 (deployed), each session's Bash `$TMPDIR` is its own scratch folder (`CLAUDE_CODE_TMPDIR`, `profiles.ts:bashTmpdir`) and the risk check resolves it. So the incident's three `$TMPDIR` approval taps (22:36:35, 22:37:00, 22:49:34) no longer happen, and nothing below depends on them.

**What makes the DM one assistant.** The DM does not get one model. Its sessions remain separate model conversations, one per DM episode. What holds them together is code in fushid:

| Guarantee | What enforces it |
|---|---|
| **G-ack**: every owner message, and every addressed group message, shows 👀 within seconds, plus a line naming where it went | Intake, right after the ACL allows the message; Placement, once a holder is chosen |
| **One holder**: a message belongs to exactly one session at a time and changes hands only by an atomic move | `moveInbound`, with a property test |
| **G-deliver**: the holder's model reads the message. A coordinator reads it within seconds. A worker reads it at its next safe point, or at once on a cut. It is `handled` only once it has been read, and it survives stops and restarts (delivery is at least once, with an honest note) | the Gate, the cut, read tracking (§2.6) |
| **G-visible**: any DM session can list, inspect and stop all running work; FUSHI's own cards are readable as text | `supervise()`, the `work` tool, cards in `chat_messages` |
| **Setup**: fushid, not the sandboxed session, prepares a coding tree; the session never touches the owner's checkout | Setup (§2.9), the coding sandbox |

Sources:
- Walkthroughs:
  - [follow-ups](followups.md): the Gate, §2.7, §2.8, Q2, Q4, G4, G17. Also [probe 2](../../notes/followups-probe.md).
  - [sessions](sessions.md), [coding](coding.md) (§1b, §2.1–2.3), [repo clones](repo-clones.md) (§2.4, §2.5), [replies](replies.md), [console](console.md), [owner commands](owner-commands.md) (b, c), [metrics](metrics.md), [evals](evals.md) (§2.4).
- Code:
  - `src/core/sessions/manager.ts`: `deliver`, `#beginTurn`, `#takeRows`, `#gate`, `#followUp`, `#hooks`, `#release`, `#endFollowups`, `#interrupt`, `#endTurn`, `#unsentAnswer`, `#drain`, `stop`, `interruptAll`, `reconcileAtStart`, `shutdown`, `misrouted` in `#makeLive`.
  - `src/core/registry/inbound.ts`: `enqueueInbound`, `enqueueTaken`, `takeInbound`, `takeFollowup`, `finishTaken`, `queuedForSession`, `releaseTakenAtStart`.
  - `src/core/routing/router.ts`: `handle`, `#serial`, `#route`, `#ack`, `misrouted`, `#correct`.
  - `src/core/adapter/intake.ts`: `handle`, the catch-up hold.
  - `src/core/sessions/`: `tools.ts`, `profiles.ts` (`FUSHI_TOOLS`, `sandboxFilesystem`, `bashTmpdir`), `detail.ts` (`sessionFacts`), `prompt.ts` (`ComposedTurn.scheduled`).
  - `src/core/replychecks/path.ts` (`TurnOut.takeFollowup`), `src/core/sessions/memory.ts` (`decideTidy`), `src/core/scheduler/scheduler.ts` (`turnEnded`).
  - `src/core/adapter/`: `chatlog.ts`, `content.ts`.
  - `src/core/workspace/`: `starter.ts`, `worktrees.ts`, `repos.ts`.
  - `src/core/manifests/sandbox.ts`: `seatbeltProfile`, `linuxSandbox`.
  - `src/runtimes/claude/`: `options.ts` (`perTaskStopAffordance: false`), `events.ts`, `session.ts`. Also `sdk.d.ts` 0.3.318: `perTaskStopAffordance`, `user_message_uuid(s)` on results, `cancel_queued`.
- The live registry, opened read-only (2026-11-16T14:34–14:50Z).

| Component | Meaning |
|---|---|
| Coordinator | the owner profile in the owner's DM. Every DM owner session is one (each episode has its own), with the same tool and the same view, because the view comes from fushid's state |
| Worker | a coding session started from the DM, including one a group session drafted; a job run; a background task (a subagent or a background Bash). What `work` may do to each differs by kind (§2.7) |
| Holder | the one session an inbound row belongs to (`session_id`). Only `moveInbound` changes it |
| Intake | `src/core/adapter/intake.ts`: now posts the 👀 right after the ACL allows a message, ahead of the router's per-chat queue |
| Route | the router: sees workers' recent cards and replies. Messages anchored to a worker or clearly matched to it go straight there; ambiguous ones go to a coordinator; `ask` is off in the DM while workers run |
| Gate | the follow-ups Gate (`#gate`), with two new safe points: brief turns and held turns |
| Cut | new: fushid interrupts a worker's step so it reads a message now (the coordinator's choice or the owner's [Interrupt now]), then pushes the message into the warm process |
| Placement | new: the line on the holder's card ("for this session · read when `runtests.sh` ends · [Interrupt now]") |
| Work | new tool `work` (owner profile, DM only), backed by `SessionManager.supervise()`; the console gets the same facts |
| Setup | new `src/core/workspace/setup.ts`: a repo's declared steps, run by fushid in a new tree before its session starts, with isolated caches, limited network, limited writes and denied secrets |

**Notation.** `D1`, `D2` are DM owner (coordinator) sessions; `C1`, `C2` coding sessions; `S7` a group session; `J1` a job run; `q20` inbound row 20 and `u20` its uuid in the session's input. Times are the Mac's local time (UTC+8); the registry stores UTC.

---

## 1. Journeys

### a. The incident, as recorded, and replayed

What the registry shows (D2 is `s-0ce3…`, the session the router created for the message; C1 is `s-40a7…`):

| Time | What happened | Recorded in |
|---|---|---|
| 22:35:37 | Brief approved; tree created at `77cac3f`. C1's first turn is the brief, a `scheduled: {kind: "brief"}` message (`starter.ts:#begin`) | audit 2330–2332 |
| 22:35:56 | The sandbox refuses `pnpm install` ("allowed_domains cannot widen network access"). The owner's Allow tap (22:35:59) adds the host to `companyHosts`, which a process that is already running can't pick up | transcript seq 6, audit 2336 |
| 22:36:31 | C1 copies the owner's checkout's `node_modules` (512 MB, `cp -R`): a coding session is allowed to read the checkout | transcript seq 11 |
| 22:37:13 | A single foreground Bash runs the whole test suite. It ends only at its 600 s limit (22:47:14), when it is moved to the background | transcript seq 17 |
| 22:37:44 | 👀 (ack row 428). Routing chooses `model_new`: a new episode and session D2. D2's turn takes the message: `#takeRows` → `enqueueTaken` creates q20 with `taken_by = D2:1` | audit 2348–2349, q20 |
| 22:37:57 | D2 calls `misrouted`. The router's `#correct` (run unawaited, `router.ts:385`) routes it to C1's episode and calls `deliver`. `enqueueInbound` does nothing, so q20 keeps D2's `session_id` and `taken_by`. `#gate` returns `ineligible` (the turn holds a `scheduled` message), so `deliver` returns `queued`. No `session.followup` row is written. Even an eligible follow-up would have failed in `takeFollowup` (`taken_by IS NULL`), and an idle C1 would have failed in `enqueueTaken` | audit 2352–2354. The `chat_messages` row moved; q20 did not |
| 22:38:01 | D2's turn ends: `finishTaken(D2:1)` marks q20 `handled`, and `#clearAcks` removes the 👀 at 22:38:02 | q20, outbox 428 |
| 22:41 | "why u stop responding?" goes to D2. D2 answers "I sent your … message to the coding session", which is false reassurance: it can see neither C1's state nor its cards (`[card]`) | outbox 430, 432 |
| 22:47:46 | C1, unaware: "The baseline test run is still going." | outbox 433 |
| 22:49:59 | Console stop, then start at 22:50:12. `queuedForSession(C1)` finds nothing | audit 2369–2372 |

The same under this design (no `$TMPDIR` taps since 0616197):

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | 22:34 "refactor the biggest file …": D1 drafts a brief; the owner taps Approve | the brief's `drafted_by` is D1 | the brief card |
| 2 | Setup | The tree is created at `~/.fushi/worktrees/fushi/…`. `pnpm install --frozen-lockfile` runs with install scripts off, the store in `~/.fushi/caches/fushi/`, and network to `registry.example.com` only | worktree `preparing` → `active`; audit `worktree.setup ok` | header "setup: pnpm install ✓ (21 s)" |
| 3 | C1 | 22:36 posts its plan (recorded with C1's episode and text); 22:37:13 starts the test suite as one foreground Bash | progress card "Running `runtests.sh`", also recorded in `chat_messages` | the card |
| 4 | owner | 22:37:42 "wait don't run baseline test first" (not a reply) | Intake: 👀 right after the ACL, at 22:37:43 | 👀 |
| 5 | Route | the small model sees C1's candidate with its last card ("Running `runtests.sh`") and its plan ("…baseline tests…"), and continues C1's episode: clearly matched | q20's holder is C1; it is `waiting` in C1's Gate (a brief turn is eligible, G2) | — |
| 6 | Placement | C1 is inside one step and no safe point is near | — | C1's card: "↳ your 22:37 message: for this session · read when `runtests.sh` ends (running 0:30) · [Interrupt now]" |
| 7 | owner | taps [Interrupt now] | Cut (§2.5): interrupt, await the aborted result, rebuild `t.tools`, push u20 with the cut note | card "↳ stopped `runtests.sh` (0:41) to give it your 22:37 message" |
| 8 | CLI | a new CLI turn on u20: `message_start`; `result` lists `u20` | q20 read | card "↳ took in your 22:37 message" |
| 9 | C1 | `reply`: "Stopped the baseline run. Starting the split; I'll run tests after step 1." | — | the reply |
| 10 | — | C1's turn ends | q20 `handled`; the 👀 comes off now | — |
| 7′ | alt | no tap | the test step ends at its 600 s limit, when the CLI backgrounds it (the bound of §2.5); `PostToolUse` releases q20 | the card line, then "took in" at 22:47 |
| 5′ | alt | the router answers `new` (ambiguous) | a coordinator D2 is started in the reserved slot (§2.2). Its header lists `workers: 1. C1 "refactor manager.ts" · Bash runtests.sh 0:31` | 👀 |
| 5″ | alt | D2 reads it as a stop or a correction: `work {action: send, session: 1, message_id, interrupt: true}` | `moveInbound(q20 → C1)`, then the cut as in 7. D2's turn holds nothing more, so its `reply` is refused and it gets no nudge | as 7 |
| 5‴ | alt | the owner quote-replies C1's plan or card | anchored: straight to C1 | as 6 |
| 7″ | alt | the console stop (22:49) comes first | q20 is unread → `session_stopped`, and it is delivered first at the start | the answer after Start |

### b. A correction while a worker runs a tool

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | C1 | `Read`, `Edit` and `Grep` calls, a few seconds each | — | progress card |
| 2 | owner | quote-replies C1's plan: "two new modules, not five" | anchored → C1; q31 `waiting` | 👀; card "↳ your 22:52 message: read at the next step" |
| 3 | Hook | `PostToolUse` of the running `Edit` | released into the input; its `tool_use_id` recorded as the release point | — |
| 4 | CLI | the model gets the message along with the next result for a call started after the pull, then a `message_start` (§2.6) | read | card "↳ took in your 22:52 message" |
| 5 | C1 | "Switching to two modules." | — | the reply |
| 3′ | alt | C1 is in a foreground subagent (its hooks don't release messages) | waits until the subagent ends, which is bounded only by the turn limit; [Interrupt now] is offered | the card line with the button |

### c. A message while a worker waits on a background command

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | C1 | `pnpm test` with `run_in_background`; its CLI turn ends with a `result` | fushid's turn is `held` | card "Waiting on 1 background task · pnpm test · 2 min" |
| 2 | owner | quote-replies C1: "also run lint after" | q40 `waiting` | 👀; card "↳ your 23:05 message: read now" |
| 3 | Gate | a held turn is a safe point because the model is generating nothing (today it is `ineligible`, followups G17) | u40 pushed at once (probe 0.2) | — |
| 4 | CLI | runs a CLI turn on u40; its `result` lists u40; the background task keeps running | read; the turn stays held | card "↳ took in your 23:05 message" |
| 5 | C1 | "Will do: lint after the tests." | — | the reply |
| 3′ | alt | the owner instead taps [Interrupt now] (or the coordinator cuts) | with `perTaskStopAffordance: true` the interrupt spares background tasks (probe 0.1); the task keeps running | as 4 |
| 1′ | alt | the model waits with a foreground `sleep 300` | an ordinary step: the next safe point comes when the sleep ends, or the owner taps [Interrupt now] | the card line with the button |

### d. A message while a worker waits for an approval tap

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | C1 | `Bash: rm -rf ../shared-build` (a path outside its places) → risky → held for the owner | turn `waiting_approval` | approval card, recorded in `chat_messages` with C1's episode |
| 2 | owner | quote-replies the approval card: "no, keep that folder" | anchored → C1 (the card is C1's) | 👀 |
| 3 | Gate | follow-ups Q4: the owner's own message denies the held call (`owner_message`) and is released before the hook answers | approval `denied` | approval card "Not run: you sent a new message"; card "↳ took in your 23:12 message" |
| 4 | C1 | doesn't remove it; answers | — | the reply |
| 2′ | alt | the message came through a coordinator's `work send` | moved with `senderIsOwner` kept: it denies the same way; a coordinator's note never denies or approves anything | as 3 |
| 2″ | alt | in a group, a teammate's message while S7's call waits for the owner | never denies; waits for the tap or the 5 min turn limit | — |

### e. "status?" asked of the coordinator

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | "how's the refactor going?" | the router sees it as ambiguous between D1's episode and C1 → D1 (the episode that started C1) | 👀 |
| 2 | D1 | `work {action: show, session: 1}` | a fushid-local read with no model; C1 isn't outside-marked, so the result includes the current command line and the last error line (§2.7) | — |
| 3 | D1 | answers from the facts: "C1 is 14 min in, moving the follow-up code into its own module (step 2 of 6). It hasn't run tests since you stopped them, and nothing waits on you." | — | the reply |
| 1′ | alt | "what's running?" or `/fushi running` | the deterministic numbered list, now with each entry's step and queued count | the list |
| 1″ | alt | "can you see the card it sent?" | `chat_history` returns fushid's cards as text (§2.8) | "Yes: at 23:12 it asked to remove `../shared-build`; you said no." |

### f. "stop it" / "kill it"

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | "stop it" (one worker running), not a reply | ambiguous → a coordinator, in the reserved slot even at `maxRunningTurns` | 👀 |
| 2 | D1 | `work {action: stop, session: 1}`: the turn's last held message is the owner's own (`ownerInstruction`) | `Sess.stop(C1)` as `/fushi stop`; unread rows → `session_stopped` | ✅; "Stopped: refactor manager.ts. Reply `/fushi start` to this to resume it." |
| 3 | owner | "kill it" | D1 stops it if it is running, then gives the command; it never closes on words | "Stopped. To end it and remove its tree (the branch stays): `/fushi coding close 1`." |
| 1′ | alt | `/fushi stop` as a reply to a C1 message or card | deterministic, as today | as 2 |
| 1″ | alt | two workers running | D1 asks "Which one: 1. refactor manager.ts, 2. fix flaky test?" | the question |
| 2′ | alt | the target is a job run J1 | `stop` cuts the run (the scheduler records `stopped by owner`); `start` is refused for a job run ("a job run doesn't restart: `/fushi jobs run <n>`") | the stop line |

### g. Two workers at once

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | — | C1 (refactor) and C2 (fix a flaky test) run; J1 (the morning digest) runs too | `work list`: three entries, numbered as `/fushi running` | controls card "3 working" |
| 2 | owner | "pause the refactor, keep the fix going" | ambiguous → D1 → `work stop 1` | C1's stop line |
| 3 | owner | quote-replies C2's card: "skip the linter" | anchored → C2 | 👀; C2's card line |
| 4 | owner | "skip the slow test" (no reply; both workers have run tests) | the router's model picks C2 (a guess, Gaps R1) → C2 | C2's card: "↳ your 09:14 message: for this session …" |
| 5 | C2 | it was meant for C1: C2 calls `misrouted` | detached at once (`moving`), sent to a DM coordinator, never to another worker or chat | 👀 stays; D1 then forwards it to C1. That is the one allowed bounce |
| 6 | D1 | `work send` to J1? | refused: a job run takes no messages ("job runs can be shown and stopped") | — |

### h. Restarts: a crash, a clean shutdown, a second crash

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | — | 23:10:02 C1's `PreToolUse` releases q50; the SDK pulls it; a long build runs | q50 `taken_by` C1:4, unread | card "↳ your 23:09 message: read at the next step" |
| 2 | — | 23:10:20 fushid crashes | — | — |
| 3 | launchd | `reconcileAtStart` → `releaseTakenAtStart` | q50 back `busy`, `restarted` (a crash restart, counted) | — |
| 4 | Sess | `#drain(C1)` runs one turn through `resume`, with `RESTARTED_NOTE`, q50 first, and the note "this message reached your last turn just before FUSHI restarted; it may already be in your conversation: answer it only if you haven't" | taken by C1:5 | — |
| 5 | C1 | answers | q50 `handled` | the answer |
| 2′ | alt | a clean shutdown (a deploy, T16) instead | every row a running turn holds, read or not, goes back to `busy` with the Q2 note ("you sent … before the restart"). A clean shutdown isn't counted toward the drop limit | after the restart, the answer, or nothing if it was already answered |
| 3′ | alt | a second crash while q50 is being redelivered | dropped, never silently: DM "I couldn't deliver your 23:09 message to "refactor manager.ts": FUSHI crashed twice while delivering it. Resend it if it still matters." | the line |

Delivery after a restart is **at least once**. fushid doesn't read the runtime's session files to check (they belong to the runtime, behind T20's port, and are written in batches), so the note tells the model the truth: the message may already be in its conversation.

### i. Provisioning a coding tree

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | Starter | the tree exists under `~/.fushi/worktrees/<repo>/` (never inside a checkout, §2.9); the repo declares `setup` | worktree `preparing` | — |
| 2 | Setup | step 1, `install`: `[pnpm, install, --frozen-lockfile]` with `npm_config_ignore_scripts=true` and the store and cache pointed at `~/.fushi/caches/fushi/`. Network goes only to `registry.example.com` through the proxy. Writes are limited to the tree and its cache. `~/.ssh`, `~/.fushi` (except the tree, its cache and its scratch) and the other secret paths are unreadable | log in `~/.fushi/logs/setup/` | — |
| 3 | Setup | step 2, `build`: `[pnpm, gen:protocol]`: repo code, so no network at all | — | — |
| 4 | Starter | both exit 0 | `active`; audit `worktree.setup ok {steps: 2, ms}` | header "setup: install ✓ · gen:protocol ✓ (34 s)" |
| 4′ | alt: failure | step 1 exits 1 (the lockfile is out of date) | `failed`; the tree kept until the owner chooses | card **Setup failed for "refactor manager.ts"** · the last 20 log lines · [Retry] [Start without setup] [Discard] |
| 4″ | alt | [Start without setup] | `active`; the first turn says "the repo's setup failed (…); dependencies may be missing. Don't install or copy them: tell the owner what you need." | header "setup: failed, started anyway" |
| 2′ | alt: an undeclared host | the proxy refuses `cdn.example.net` (`finish().denied`); the step fails | `failed`, `deniedHosts` | card **Setup needs a host** · "`pnpm install` tried `cdn.example.net`, which fushi's `setup` doesn't list." · [Allow once and retry] [Start without setup] [Discard] · "To allow it from now on, add it to fushi's `setup.hosts` in `~/.fushi/repos.yaml` at the terminal." |
| 2″ | alt | [Allow once and retry] | that one run gets the host; nothing is written to `repos.yaml` (the floor changes only from the terminal) | the card edited "✓ allowed `cdn.example.net` for this run · retrying" |
| 2‴ | alt | a dependency needs its install script (a native build) | with scripts off it fails, or works but is broken. The owner may set `scripts: on` for that step at the terminal (open Q2) | the failure card names the step |
| 1′ | alt | no `setup` declared | `active` at once | header "no setup step declared" |
| 1″ | alt | fushid on Linux | setup is refused there in M0 (the runner sandbox has no host proxy or write limit on Linux) | the failure card, with [Start without setup] |
| 5′ | alt | the session later tries to read the owner's checkout | refused by the sandbox (`denyRead`, §2.9) | — |

### j. A group war room: who acknowledges

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | alert source | in oncall group O (`active`): "[P2] checkout 5xx > 2% region A (ALR-88123)" | S7 triage turn (5 min limit) | O: 👀 from Intake |
| 2 | Alice | "@FUSHI is region B affected?" | addressed: 👀 from Intake; a follow-up (follow-ups Q1), read at S7's next safe point | O: 👀, kept until read |
| 3 | Bob | chatter, not addressed | no ack; waits for the next turn | — |
| 4 | owner | in O: "@FUSHI focus on region B" | the next safe point, or the turn's end (5 min at most); no card or button in a group | O: 👀 |
| 5 | S7 | one `reply` covering both | — | O: the update |
| 6 | owner | in the DM: "how's the oncall triage?" | a coordinator: `work show` covers S7 (list, show and stop cover every open session; `send` covers DM coding sessions only) | the state, in the DM |
| 1′ | alt | S7 drafted a coding brief that runs as C3 in the DM | S7's turn header: "linked work: coding session "fix refund window" · running tests · last update 10:42". A DM coordinator can `work send` to C3 | O: S7 can answer "is the fix ready?" |

---

## 2. Contract

### 2.1 Roles

| Role | Who | Gets |
|---|---|---|
| Coordinator | every owner session in the owner's DM | the `work` tool; a header line on running workers (only while some run); `chat_history` with cards as text; one turn slot reserved above `maxRunningTurns` (§2.2) |
| Coding worker | a coding session in the DM, whether a DM session or a group session drafted it | `misrouted` (new for coding), which goes back to a DM coordinator |
| Job run, background task | as today | none: they take no messages |
| Group session | as today | no `work`; a header line on work its own episode started |

The DM is not collapsed into one long-lived coordinator session. Its episodes keep separate contexts for separate threads, and the guarantees above do not need a single model: a wrong choice between two DM sessions costs some context, never a message.

### 2.2 Routing in the owner's DM: who acknowledges, who answers

| Message | Goes to | Acknowledges | Answers |
|---|---|---|---|
| a quote-reply to a worker's header, reply or card (progress, approval, host, setup; all now in `chat_messages` with the worker's episode) | that worker (anchored) | Intake 👀; Placement line on the worker's card | the worker |
| not a reply, and the router's model continues a worker's episode (the candidate shows its label, its last reply and its last card, ≤ 200 characters each) | that worker (clearly matched; a guess, Gaps R1) | as above | the worker |
| not a reply, and the model continues a DM owner episode or answers `new` | a coordinator (ambiguous) | Intake 👀 | the coordinator, which either answers or passes the message on with `work send` |
| `ask` | off in the DM while any worker runs: the message goes to a coordinator instead of `route_asks` | — | — |
| `/fushi …`, "what's running?" | commands (code) | ✅ / the list | fushid |
| a worker's `misrouted` | a DM coordinator (its parent episode if that is still open, else a new chat episode) | the 👀 stays | the coordinator |

| Rule | Detail |
|---|---|
| Reserved slot | one DM coordinator turn may run above `maxRunningTurns` (at most one at a time), so "stop it" and `work send` never wait behind six busy turns |
| No double answers | once every message a coordinator turn held has moved away, the turn's `reply` is refused ("it went to C1; nothing to answer here") and `#unsentAnswer` doesn't nudge |
| Ordering | a message routed straight to a worker may be answered before an earlier ambiguous one that went through a coordinator (Gaps R2) |

### 2.3 One holder per message

| Rule | Detail |
|---|---|
| Holder | an inbound row's `session_id`: exactly one, from intake to `handled`, `skipped` or `dropped`, except while `moving` |
| Detach | `misrouted` sets the row to `moving` synchronously, in the tool call, before routing starts. It clears `taken_by`, `taken_at` and `seen_at`, and the old turn drops the message from its messages, its reply path and its turn row. The tool's answer says "moving: fushid shows the owner where it lands". The asynchronous `#correct` then sets the holder. If routing fails, the row goes to a DM coordinator. A row still `moving` at a restart is routed again at the start |
| Move | `moveInbound(queueId, to, by)`: one transaction; a new uuid; audit `inbound.moved {from, to, by: misrouted \| forward \| correction}`. `deliver(episodeId, turn, {queueId})` takes the moved row; `enqueueInbound` returns `{queueId, created}`, and a dedup ID held by another session is an error, never a silent no-op |
| Bounces | a row may move at most twice: its first holder's `misrouted` or forward, then one bounce. After that, `misrouted` answers "already moved twice: answer it, or tell the owner it isn't yours" |
| Copy | `work send` of a message the caller's turn doesn't hold (an older one): a new row, dedup `fwd:<dedup>:<session>` (one per target) |
| Leaving a batched turn | the old turn's `TurnOut` info is recomputed from the messages it still holds: `replyTo`, `askers`, `question`, and `ownerInstruction` (false when none remain, so that turn can no longer stop, link or post on the owner's say-so). A tidy decision taken from a message that later moves is reverted: the batch goes back to pending (`memory.reopenTidy`, audit `memory.tidy_reverted`) and waits for the owner's next message |
| Resolve | `handled` only when the holder's turn has read the message (§2.6) and ended. A turn's end resolves and un-acks only the rows that turn itself holds |

### 2.4 G-ack

| Point | Rule |
|---|---|
| Who | Intake and Placement; never a model |
| When | Intake posts the 👀 (`ack`, origin fushid) right after the ACL allows the message, before `ChatRouter.handle`'s per-chat queue; a check at 5 s audits `ack.late`. A catch-up hold after a reconnect (≤ 10 s, `MAX_HOLD_MS`) comes before the ACL, so the ack waits for it (G19) |
| Which | every owner message in the DM; every addressed message in a group. A message the router closes or records loses its ack, as today |
| Lifetime | until the final holder resolves the row, or the row is skipped or dropped. Moves keep it |
| Placement | DM only, once a holder is chosen (about 1–5 s after arrival): |

| Holder's state | Line |
|---|---|
| a worker mid-step | on its progress card (opened at once if it isn't open yet): "↳ your 22:37 message: for this session · read when `<step>` ends (running 0:30) · [Interrupt now]", then "↳ took in …" or "↳ stopped `<step>` (0:41) to give it your 22:37 message" |
| a worker at a safe point, or idle | "↳ took in …" a few seconds later; no button |
| a stopped worker | a fushid line quoting the message: "Waiting for "refactor manager.ts", which is stopped: reply `/fushi start` to its stop line to deliver it." |
| waiting for the running-turns cap | "↳ queued: 6 sessions are working; it goes in when one ends" |
| FUSHI stopped | the controls card: "1 message waits" |
| a coordinator | none: it answers |

### 2.5 G-deliver

| Point | Rule |
|---|---|
| Safe points | a main-thread `beforeTool`/`afterTool` (today); an approval being answered (today); a turn held past its result with only background work left (new, probe 0.2); the start of the next turn |
| Brief turns | a turn holding a `scheduled` brief message takes follow-ups (G2). Job runs and scheduled turns still take none: their messages wait for the next turn, which starts when the run ends |
| Who decides a cut | the coordinator, per message: `work send {…, interrupt: true}` for a stop or a correction, otherwise delivery at the next safe point. The owner can always tap [Interrupt now] on the worker's card. There is no fixed timer, and fushid never cuts on its own |
| The cut, in order | (1) `interrupt()` (kind `deliver`: no `#stopTasks`, no close); with `perTaskStopAffordance: true`, background tasks survive. (2) Await the aborted `result`; until then, fushid's turn ignores a `state: idle`, and the progress card and `TurnOut` stay open. (3) Replace `t.tools` with a fresh `AbortController`. (4) Push the message with its uuid and the cut note into the warm process. The CLI starts a new CLI turn on it, and fushid's turn ends at `idle` as always. No aborted `result` within `INTERRUPT_GRACE_MS`, or a closed process: close it, put the row back `busy`, and start the next turn at once through `resume` with the message first |
| Cut note | "[fushid] The owner wrote while your `<step>` ran (`<elapsed>`); fushid stopped that step so you read this now. Its output so far is lost: run it again only if still needed." |
| The bound | **A coordinator reads it within seconds** (reserved slot; a coordinator that is itself mid-step reads it at its next safe point, at most an owner Bash's 120 s, or at once on [Interrupt now]). **A worker reads it at its next safe point, or at once on a cut.** For an additive message during a long foreground step, the next safe point is bounded by that step: a Bash command's own limit (`bashTimeoutSeconds`: 600 s coding, 120 s owner; at the limit the CLI moves it to the background and its hook fires); a foreground subagent only by the turn limit (60 min coding, 20 min owner); model generation by its output limit. With under 2 min of the turn left (`FOLLOWUP_TIME_LEFT_MS`), the message waits for the next turn, which starts when this one ends |
| Groups | teammates' messages: the next safe point or the turn's end (≤ 5 min); never a cut, no button |

What happens to a row by event (replaces followups §2.8; "read" is defined in §2.6):

| Event | Read | Taken, unread | Waiting |
|---|---|---|---|
| the turn ends | `handled` | taken while the CLI may still confirm it (G4 adoption); after `HELD_QUIET_MS` with nothing, `busy` for the next turn with the "may already be" note. Never `handled` | the next turn, at once |
| a cut | `handled` at the turn's end | pushed after the aborted result | pushed after the aborted result |
| `/fushi stop`, `work stop` | `handled` | `session_stopped`, delivered first at Start | `session_stopped` |
| kill switch | `handled` | `arrived_while_stopped` | `arrived_while_stopped` |
| time limit | `handled` | `busy`, next turn | `busy` |
| kill, close | dropped (the owner's line counts them) | dropped | dropped |
| crash restart | back once with the Q2 sent-after note (counted) | back once with the "may already be" note (counted) | `busy` |
| clean shutdown (T16) | `busy` with the Q2 note, not counted (today: `handled`) | `busy`, not counted | `busy` |
| second counted restart | dropped, with the owner's DM line | dropped, with the line | — |

### 2.6 Read tracking

| Point | Rule |
|---|---|
| A turn's first messages | `#beginTurn` merges a turn's rows into one input (up to `TURN_BATCH`), whose uuid stands for all of them. They count as read at that input's first `message_start`, or when its uuid appears on a stream or assistant frame (`user_message_uuid`) |
| A follow-up | read at the first `message_start` after (a) its pull and (b) the result of a tool call whose hook released it or that started after the pull, matched by `tool_use_id` (not just any parallel result; today `afterResult` is set by any result). Or when its uuid appears in a frame's `user_message_uuids`, or in `user_message_uuid` when the list is missing (older producers) |
| Results | `success` and `error_during_execution` results list `user_message_uuids` when the turn ran (probe 2 saw it on an interrupted result). An `api_error` success, delivery-failure results and zeroed results list nothing: rows already read by `message_start` stay read, and the rest are unread |
| A cut's own message | read by its own CLI turn's `message_start` or `result` |

### 2.7 The supervision interface

```
work {action: "list" | "show" | "send" | "stop" | "start", session?: "<n> | <label words> | <session id>",
      message_id?: string, note?: string ≤ 300, interrupt?: boolean}
```

Description (all the text this adds, under 360 characters): "See and steer work started from this DM. `list`; `show` one (step, background work, approvals, queued messages, last reply); `send` passes the owner's message (by ID) to a coding session, `interrupt: true` for a stop or a correction; `stop`, `start` when the owner asks. After `send`, say nothing more."

| Target | `list` / `show` | `send` | `stop` | `start` |
|---|---|---|---|---|
| a DM coding session (DM- or group-drafted) | yes | yes | yes | yes (a stopped one) |
| a job run | yes | no: it takes no messages | yes: the run is cut, the scheduler records `stopped by owner` | no: `/fushi jobs run <n>` |
| a background task (any session's) | yes | no | yes: `stopTask` | no |
| a group or another DM session | yes | no | yes | yes |

| Field | Rule |
|---|---|
| `show` | status and turn state (`thinking`, `waiting_approval`, `held`, `idle`); the current step, its elapsed time and, for a worker not outside-marked, its command line (secrets masked, ≤ 200 characters) and the last error line (≤ 300); for a marked worker, sanitised labels only, so the coordinator isn't marked; background tasks; pending approvals; queued messages with their state; the last 10 step labels; the last reply; for coding, the branch, base, setup outcome and MR. ≤ 2 KB in all |
| `send` | `message_id` must be an owner message of this DM from the last 24 h. A note reaches the worker as "[fushid] note from FUSHI's DM session (not the owner's words): …"; it is never treated as the owner's instruction, and it marks the worker if the coordinator is marked |
| `stop`, `start` | only when the turn's last held message is the owner's own (`ownerInstruction`); never kill or close |
| Console | `sessions.show` gains `SessionDetail.live` (the same facts); new `sessions.send {sessionId, text}` (the owner's words from the terminal, under the same holder rules) |

### 2.8 FUSHI's own posts as text

Every card fushid posts for a session (approval, host, progress at each collapse, setup, the coding header) gets a `chat_messages` row with the session's episode and a text rendering (≤ 1 KB). The text is updated when the card is edited (a tap's outcome, for example). Controls cards and other owner notices go to `own_messages.text` with no episode. The router's candidates and `chat_history` read these rows: `[om_… · 23:12 · FUSHI] [card: Approve this action? · removes ../shared-build · denied 23:12]` instead of `[card]`.

### 2.9 Provisioning outside the sandbox

```yaml
repos:
  - id: fushi
    gitDir: ~/github/fushi/.git          # M0; `remote` once repo clones land
    worktreeDir: ~/.fushi/worktrees/fushi
    allow: code
    setup:                               # new, optional, ≤ 5 steps, in order
      - kind: install                    # may reach `hosts`; dependency install scripts off by default
        command: [pnpm, install, --frozen-lockfile]
        hosts: [registry.example.com]
        cacheEnv: [npm_config_store_dir, npm_config_cache]   # pointed at ~/.fushi/caches/fushi/<var>
        timeoutMinutes: 15
      - kind: build                      # repo code: never any network
        command: [pnpm, gen:protocol]
```

| Rule | Detail |
|---|---|
| Trees | always outside the owner's checkout: `~/.fushi/worktrees/<id>/`, as repo clones decided. An `allow: code` entry whose `worktreeDir` is inside its checkout loads as `read`, with the reason given. The T12 check that `worktreeDir` is ignored in the checkout goes. `fushi` is already there. The monorepo (`allow: read` today) gets `worktreeDir: ~/.fushi/worktrees/<id>` before it is switched to `code` (open Q1). Trees inside a checkout that are still open run until they close; no live tree is ever moved |
| Network XOR repo code | `install` steps reach only their `hosts` (the runner sandbox's proxy), with install scripts off: `npm_config_ignore_scripts=true` for JS package managers, or for other toolchains the step's `ignoreScriptsArgs`. A step with no way to turn scripts off must say `scripts: on` (open Q2). `build` steps run repo code at the base commit and get no network |
| Caches | isolated per repo: `~/.fushi/caches/<id>/`, through the step's `cacheEnv`. Never the owner's caches. On the same volume as the trees, so a package store can hard-link. The session can read them but not write them |
| Files | a new write-limited Seatbelt profile: `(deny file-write*)`, then allow writes to the tree, its cache folder, the step's temp folder and `/dev/null`, then deny writes again to the git write-deny list a coding session's sandbox gets too (`gitWriteDenies`: `<gitDir>/config`, `hooks/`, `info/`, `modules/`, alternates, `commondir`, `gitdir`, `config.worktree`, a worktree's `.git` file and admin folders, existing or not) and the folders inside the tree on the way to them, placed after the tree's allow so they win. Reads denied: `~/.ssh`, `~/.gnupg`, `~/.netrc`, `~/.npmrc`, `~/.aws`, `~/.config/gh`, `~/Library/Keychains`, and all of `~/.fushi` except the tree, its cache and its scratch |
| Environment | the spawn helper's allowlist plus toolchain variables; no secrets; no `SSH_AUTH_SOCK` |
| Linux | refused in M0: `linuxSandbox` refuses hosts and has no write limit (i.1″) |
| `repos.yaml` | changed only at the terminal. A refused host gets [Allow once and retry] for one run, and the card names the line to add (i.2′) |
| The owner's checkout | never a setup working folder. A coding session's `denyRead` covers the checkout's top-level entries except `.git` (M0 worktrees need `<checkout>/.git`; this works now that trees are outside the checkout), and the whole checkout with repo clones. `coding.md` §2.2's "setup is the session's first job" goes |
| Re-runs | only on the owner's tap: the session asks, and the card lists the dependency manifests and scripts that changed since the base, with a hash of their contents. [Run setup] runs only if the files still match that hash |
| Repo clones | the same step runs after the clone tree's `switch` (repo clones §2.4); it fits that design's decided "setup step" addition |

### 2.10 How it meets the rest

| Part | Effect |
|---|---|
| T19 metrics | `session.turn` counts only the messages a turn held at its end, so a coordinator's forward isn't a "no reply". New fields `moved`, `cuts`, `readMs` (arrival → read). Reliability in `/fushi stats` and the weekly report gains two counts, acks later than 5 s and messages dropped after crashes; the seven rows stay |
| T17 evals | the Replay's coordinators get `work` on the temporary registry. A case may carry `workers` fixtures (label, kind, state, step, last card) that `supervise()` and the router's candidates read; the Replay never runs a worker. `send` (with `interrupt`) and `stop` are captured and graded under routing. Cuts are covered by unit tests, not replays |
| Kill switch | as today, plus setup processes killed (the start re-queued) and unread rows sent to the away list. While stopped, no coordinator runs; the controls card counts waiting messages |
| Cost caps | `work`, Placement and setup run no model. A cut adds a model call on a warm, cached context. An ambiguous message costs one short coordinator turn (opus, about 5–15 s and an estimated $0.10–0.30; open Q3). Job runs keep `maxCostUsd` |
| Prompt size | owner profile: one tool, under 360 characters of description and six parameters, plus a header line (≤ 3 workers, ≤ 240 characters) only while workers run. Coding: `misrouted` (one line). Groups: a header line only when linked work exists. No new core-rule text |

### 2.11 Audit

| Row | Fields (IDs and numbers only) |
|---|---|
| `inbound.moved`, `inbound.copied`, `inbound.moving` | `queueId`, `from`, `to`, `by`, `bounce` |
| `session.cut` | `turn`, `queueIds`, `by` (`coordinator`, `owner_tap`), `step`, `stepMs`, `abortedResultMs` |
| `ack.late` | `queueId`, `ms` |
| `session.followup` | decisions gain `cut`, `moved`, `requeued_shutdown`, `redelivered_crash`, `dropped_crash` |
| `worktree.setup` | `worktreeId`, `step`, `kind`, `ok`, `exit`, `ms`, `deniedHosts`, `allowedOnce` |
| `work.call` | `action`, `session`, `queueId`, `interrupt` |
| `memory.tidy_reverted` | `sessionId`, `batch` |

## 3. Defaults

| # | Point | Default |
|---|---|---|
| 1 | Cut | only on `work send {interrupt: true}` or [Interrupt now]; never on a timer |
| 2 | Ack | 👀 from Intake right after the ACL; `ack.late` past 5 s; kept until the final holder resolves the row |
| 3 | Placement line | DM only, about 1–5 s after arrival; [Interrupt now] while the holder is mid-step |
| 4 | Reserved slot | one DM coordinator turn above `maxRunningTurns` |
| 5 | Bounces | at most one after the first move; a worker's `misrouted` goes to a DM coordinator only |
| 6 | `work send` | DM coding sessions only; owner messages of this DM from the last 24 h; note ≤ 300 characters |
| 7 | `work show` | ≤ 2 KB; the command line and last error only for workers that aren't marked |
| 8 | Restarts | at least once; two counted (crash) restarts drop the message with the owner's line; clean shutdowns don't count |
| 9 | Setup | ≤ 5 steps; 15 min each by default (at most 60); install scripts off; caches in `~/.fushi/caches/<id>/`; macOS only in M0 |

## 4. Build list

- [ ] **Step 0, before any code:**
  - **Probe 3** (SDK 0.3.318, `perTaskStopAffordance: true`):
    - (1) interrupt first, then push. Does the foreground Bash's process group die? Do background Bash and subagents survive? Does a `state: idle` arrive before or after the aborted `result`? Does the pushed message run on the warm process, and do `still_queued` and `cancel_queued` stay empty?
    - (2) a push while fushid's turn is held with a background task running: is it pulled and run at once, does the task survive, and is its uuid listed?
    - (3) `user_message_uuid` and `user_message_uuids` on `success`, `error_during_execution` (aborted), `api_error` and max-turns results, for a batched first input and for a folded follow-up.
  - **Probe 4:** the write-limited Seatbelt profile with the host proxy: `(deny file-write*)` plus the allows, `/dev/null`, the read denies for `~/.ssh` and `~/.fushi`, the `.git` re-denies after the tree's allow, and `pnpm install --frozen-lockfile` with `npm_config_ignore_scripts=true` and the store in `~/.fushi/caches/`.
  - **A property test** on `inbound_queue`: random interleavings of intake, `misrouted` (detach and asynchronous `#correct`), `moveInbound`, a follow-up's release, `#endTurn`, `stop`, a crash and a clean restart. It checks that every row has exactly one holder (or is `moving`), that acks come off only at resolution, that nothing is resolved unread, and that nothing is dropped without the owner's line.
- [ ] Registry migration (the next free number; repo clones reserved 17): inbound `status` gains `moving`, plus `moves` and `restarts_crash`; `chat_messages` rows for fushid's cards (episode, text); `own_messages.text`; worktree state `preparing` and `setup_status`
- [ ] Registry and router: `moveInbound`, `copyInbound`, the synchronous detach in `misrouted`, `enqueueInbound` returning `{queueId, created}`, `deliver(…, {queueId})`, the bounce cap
- [ ] Sess:
  - the brief-turn rule in `#gate`; held turns as safe points;
  - the cut in its four steps; `perTaskStopAffordance: true` (`options.ts`);
  - read tracking (§2.6), with `afterResult` matched by `tool_use_id`;
  - turn end resolving only the rows it holds and has read; `#clearAcks` limited to those rows;
  - the `TurnOut` recompute and the tidy revert;
  - refusing replies after every message moved; the reserved slot;
  - the clean-shutdown requeue and the crash count.
- [ ] Intake: the ack right after the ACL; the router's `#ack` goes away
- [ ] Router: workers as candidates with their last card and reply; `ask` off in the DM while workers run; ambiguous messages to a coordinator; cards recorded with their session's episode
- [ ] Tools: `work`; `misrouted` for coding sessions; the header lines; `chat_history` with card text. Placement and [Interrupt now] on the progress card (a card token of purpose `progress`)
- [ ] `SessionManager.supervise()`; protocol `SessionDetail.live` and `sessions.send` (`pnpm gen:protocol`); `fushi sessions show` and `/fushi running` show steps and queued counts
- [ ] Setup: `src/core/workspace/setup.ts`, the profile next to `seatbeltProfile`, the `repos.yaml` schema (`setup`, `kind`, `cacheEnv`, `ignoreScriptsArgs`, `scripts`), the loader rule for in-checkout `worktreeDir`, `starter.ts` `preparing` and its cards, the coding `denyRead` of the checkout
- [ ] Docs: followups.md (§2.1, §2.8, G17), coding.md (§1b, §2.1, §2.2, the coding rules), repo-clones.md (§2.4), sessions.md (routing), `docs/m0/tasks.md`
- [ ] Tests: `test/sessions.test.ts` "coordinator", one block per journey on the fake SDK (a.7, a.5″, c.3′, h.2′, h.3′ included); `test/setup.test.ts` with a fake runner
- [ ] Live: a, c, d, e, f, i (all outcomes) in the owner's DM; j in a test group

## 5. Gaps and risks

| # | Found | Resolution |
|---|---|---|
| G1 | **The lost message.** In `manager.ts:deliver`, `enqueueInbound` (`inbound.ts`: `INSERT … ON CONFLICT (dedup_id) DO NOTHING`) runs for a message the router's `#correct` re-delivers. q20 was the misrouted session's row (`#takeRows` → `enqueueTaken`, `taken_by = D2:1`), and the end of D2's turn (`#endTurn` → `finishTaken`) resolved it. Fixing `#gate` alone wouldn't have saved it: `takeFollowup` and `enqueueTaken` refuse a row another turn holds, and `#release` drops the follow-up silently | detach, then move (§2.3); `deliver` takes the row's ID |
| G2 | `manager.ts:#gate`: `t.messages.some((x) => x.scheduled)` makes every brief turn `ineligible`, which contradicts followups §2.1 | exclude only `job` and `followup` |
| G3 | `manager.ts:#endTurn`: `finishTaken(t.id)` and `#clearAcks({kind: "turn"})` cover every message the turn ever took | only the rows it still holds |
| G4 | `manager.ts:#release` drops a follow-up silently when `takeFollowup` fails | the holder rules make that case a move, which is audited |
| G5 | `manager.ts:#gate` is `ineligible` for `t.held` | a safe point |
| G6 | `routing/router.ts:misrouted` runs `#correct` unawaited (line 385); the session's turn can end before the row has a new holder, and its tool answer promised a delivery nobody checked (D2's "I sent your message", outbox 430) | the synchronous detach; the tool's answer says it is moving; Placement shows where it lands |
| G7 | `runtimes/claude/options.ts:109` sets `perTaskStopAffordance: false`, so every interrupt kills background tasks, whatever `#interrupt` skips | `true`, with probe 3 (1) |
| G8 | `manager.ts:#endFollowups` resolves an unconfirmed follow-up `handled` at a good end | §2.5 |
| G9 | `runtimes/claude/events.ts` reads only `user_message_uuids`; `manager.ts` sets `afterResult` on any tool result | the `user_message_uuid` fallback; matching by `tool_use_id` |
| G10 | `manager.ts:shutdown` interrupts and `#endTurn` resolves the taken rows `handled`: a deploy loses read-but-unanswered messages; `inbound.ts:releaseTakenAtStart` counts every restart | requeue at shutdown; only crashes count |
| G11 | `replychecks/path.ts:TurnOut.takeFollowup` only grows `info`; `memory.ts:decideTidy` runs at `#beginTurn` | the recompute; the tidy revert |
| G12 | `manager.ts:#unsentAnswer` nudges a turn whose messages all moved | no nudge, and `reply` refused |
| G13 | The router asks (`route_asks`) in the DM even while workers run; a coordinator at `maxRunningTurns` waits `busy` | `ask` off; the reserved slot |
| G14 | The ack sits inside `ChatRouter.handle`'s `#serial` (`#route` → `#ack`), behind other messages of the chat | Intake |
| G15 | Approval and host cards are owner notices with no episode (outbox 426, 427, 434); `chatlog.ts:#entries` shows cards as `[card]`; progress cards leave no `own_messages` row | §2.8 |
| G16 | `detail.ts:sessionFacts` and `SessionDetail` have no step, tasks, held state or follow-ups | `supervise()` |
| G17 | `profiles.ts:sandboxFilesystem` lets a coding session read the owner's checkout; coding.md §1b's default `worktreeDir` sits inside the checkout, and so does the live monorepo entry's (`~/.fushi/repos.yaml`), so denying the checkout there would hide the session's own tree | trees outside checkouts (§2.9) |
| G18 | `manifests/sandbox.ts:seatbeltProfile` is `(allow default)` apart from networking: a setup step could read `~/.ssh` or `~/.fushi`, and write to the owner's caches | the write-limited profile; isolated caches; install scripts off |
| G19 | `intake.ts` holds live messages during a catch-up (`MAX_HOLD_MS`, 10 s) before the ACL runs | kept: the ack can't come before the ACL decides; `ack.late` counts it |
| G20 | `scheduler.ts:turnEnded` closes a job run's session at its turn's end and drops what is queued for it | `work send` never targets a job run |
| G21 | A private registry that needs credentials isn't covered: setup gets no secrets | later: a named secret mapped to one variable for one step; out of M0 |
| R1 | **The router's guess remains.** A plain DM message can still go straight to the wrong worker when the small model picks it (as it picked `new` at 22:37). Recording cards makes the guess better informed, not certain | the worker's `misrouted` (one bounce, to a coordinator); Placement shows where it went; open Q3 |
| R2 | Ordering: a direct message can be answered before an earlier one that went through a coordinator | accepted; both show their placement |
| R3 | A cut loses the step's work; a coordinator that misreads an additive message as a correction cuts a long build | the coordinator decides per message; the card says what was cut |
| R4 | Setup still runs repo code (`build` steps) outside the session sandbox, though without network or secrets | the owner declares the steps; re-runs need a tap bound to a hash |

## 6. Questions for the owner

### Decided (2026-11-16, after the review)

- **Q1 (first draft).** Plain DM messages: anchored or clearly matched ones go straight to the worker, ambiguous ones go to a coordinator. FUSHI's cards are recorded in `chat_messages` with their episode and text. The router doesn't ask in the DM while workers run, and one coordinator turn is reserved above `maxRunningTurns`. The 👀 comes from Intake.
- **Q2.** The coordinator decides per message: it cuts for a stop or a correction and otherwise delivers at the next safe point. [Interrupt now] is on the worker's card. There is no fixed timer. A cut interrupts first, then pushes (`perTaskStopAffordance: true`).
- **Q3.** No coordinator per group: 👀 until a session has read the message, and DM `work` list, show and stop cover group sessions. A group session gets only a linked-work line. Guard from the review: `work send` reaches DM coding sessions that a group session drafted.
- **Q4.** Setup re-runs happen only on the owner's tap, and the tap is bound to a hash of the changed dependency manifests and scripts.
- **Q5.** The coordinator may stop and start on the owner's own words, never kill or close. Guards from the review: no `start` for job runs (the scheduler's `run` instead), and the coordinator's turn has its reserved slot.

### Decided (2026-11-17)

- **Q1 (open until 2026-11-17). Coding trees out of the checkout.** Coding trees are FUSHI's own clones: a `git clone --shared` of FUSHI's clone in `~/.fushi/worktrees/<id>/<name>` with its own `.git` (the [repo clones](repo-clones.md) walkthrough, Q1, built). No tree sits inside a checkout, so a coding session on a clone-layout tree is denied reading the owner's checkout. A `worktreeDir` inside a checkout no longer arises: entries with a `remote` ignore it, and legacy entries without one never start coding. Where this walkthrough says a tree under the checkout, `worktreeDir` or `gitDir` (§1i, §2.9, G17), read the clone layout.
- **Q2. Install scripts in setup.** Off by default: an `install` step runs with `npm_config_ignore_scripts=true` (or its toolchain's flag). When the output names skipped build scripts, or a step fails in a way that points to them, fushid posts a card in the owner's DM naming the packages and the step's hosts, with [Run once with scripts] and [Keep off]. A tap reruns that one step once with scripts on, and the card shows the exact `repos.yaml` line that would make it permanent. The permanent switch is `scripts: on` on that step in `repos.yaml`, written only at the terminal, never from chat.
- **Q3. A message for a busy worker.** A plain DM message for a worker stuck in a long step goes to a coordinator, which decides per message whether to interrupt (`work send {interrupt: true}`) or to deliver at the next safe point. The router never cuts a step on its own guess; the owner's [Interrupt now] tap stays.

### Open

None.

## 7. Design changes (next docs pass on `design.html`)

1. §4 Routing and sessions:
   - The owner's DM sessions are coordinators, and coding sessions, job runs and background tasks are their workers.
   - A message has one holder and moves only through fushid.
   - Anchored or clearly matched messages go to the worker, ambiguous ones to a coordinator.
2. §4, follow-ups:
   - Brief and held turns take follow-ups.
   - A cut is made by the coordinator's choice or the owner's tap, never by a timer.
   - A message is resolved only once read, and delivery is at least once across restarts.
3. §9 enforcement table: G-ack, the single holder and G-deliver as code rules.
4. §10 Workspace: trees never inside a checkout; setup outside the session sandbox, with isolated caches, install scripts off, limited writes and secrets denied; coding sessions can't read the owner's checkout.
5. §16: `SessionDetail.live`, `sessions.send`, `/fushi running` with steps, [Interrupt now].
6. Decision log: the coordinator and workers, Q1–Q5 (owner, 2026-11-16).
