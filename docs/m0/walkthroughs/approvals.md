# Approvals walkthrough

Status: **T10 built offline (2026-11-13)**, per this walkthrough. It made T10 (approvals) complete before code: journeys first, then the card and decision contract, the defaults, the gaps and the build list. Parts owned by other tasks are marked with their task (T12 coding sessions, T15 `fushi approvals`, T18 owner commands, T8 packs).

Sources: design §7 (owner powers, risky actions, approvals), §10 (handoff to coding), §13 (memory), §14 (stopping, kill switch); tasks T7, T9, T10, T12, T18; the [sessions](sessions.md) (journeys f, g, i, k), [console](console.md) (journey b) and [replies](replies.md) walkthroughs; code `src/core/sessions/guard.ts`, `src/core/approvals/{store,hash}.ts`, `src/core/risk/classify.ts`, `src/core/adapter/{cards,contract,controls,owner,intake}.ts`, `src/adapters/lark/cards.ts`, `src/core/protocol/handlers.ts`, `src/core/killswitch/index.ts`, `src/daemon/compose.ts`.

**Notation.** As in the sessions walkthrough: `S1` a session, `a7` an approval, `B3` a brief, `#` a durable protocol event.

| Component | Meaning |
|---|---|
| Guard | the session's `PreToolUse` hook (`src/core/sessions/guard.ts`): classifies, holds a risky call, releases exactly the recorded input |
| Appr | the approvals store (`src/core/approvals/store.ts`): rows, hash, decided once, expiry timer and sweep, listeners |
| Desk | the approval desk (`src/core/approvals/desk.ts`): cards, edits, the OS notification, group asks and briefs, follow-ups |
| Intake | `src/core/adapter/intake.ts`: owner-only click, token redeemed against the registry, then `Desk.click` |
| OwnerDm | `src/core/adapter/owner.ts`: fushid's `owner_notice` sends (a stop doesn't drop them) |

---

## 1. Journeys

### a. A risky action in the owner's DM

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | model (S1) | `Bash {command: "rm -rf ~/old-build"}` | Guard: `timeout` capped to 60 s; `classify()` → risky (`files: delete outside the workspace`) | — | audit `guard.risky` | — |
| 2 | fushid | — | Guard → Appr | `a7` `risky_action`: the exact tool and capped input, `actionHash`, outside mark; the hook waits; `turn: waiting_approval` | `#approval.requested`, `#session.updated` | controls card `1 waiting for you` |
| 3 | fushid | card | Desk → OwnerDm | token `{purpose: approval, refId: a7, hash: actionHash, nonce}`, choices `approve`/`deny`, expiring with `a7`; bound to the card's message | audit `approval.card sent` | **Approve this action?** · Asked by session S1 (old build) in the owner's DM · Why it needs you · Expires 2026-11-14 09:00 UTC · the command (secrets masked) · risk reasons · [Approve] [Deny] |
| 4 | owner | taps Approve | Intake: owner and tenant checked, token redeemed (unused, unexpired, same chat and message, approval pending, same hash) → `Desk.click` → `Appr.decide(…, "chat")` | `a7` approved | `#approval.resolved {via: chat}` | — |
| 5 | fushid | — | Guard | `permissionDecision: allow`, `updatedInput` = the input read back from `a7` (hash checked); `turn: thinking` | `#session.updated` | — |
| 6 | CLI | tool result | `PostToolUse` → Appr | ran | `#approval.ran {succeeded}` | the session's answer |
| 7 | fushid | card edit | Desk | a dead token (no choices) bound to the message | — | `✓ Approved`, no buttons |
| 4′ | alt | Deny | Guard | `deny` "The owner denied this." | `#approval.resolved` | `✗ Denied` |

### b. A group request beyond the group profile

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | Alice | "@FUSHI which user's refunds failed?" in team group G | S5 (group) | — | — | 👀 |
| 2 | model (S5) | `ask_owner {request, why, tool: "user_logs", input: {user: …}}` | Desk.askOwner | the tool must be an owner-only manifest tool; `a8` `beyond_group_profile` (request, why, tool, exact input), `requestedBy` Alice, outside mark; S5 isn't paused | `#approval.requested` | — |
| 3 | model | `reply "I've asked the owner."` | T9 | — | — | G: one line |
| 4 | fushid | card | Desk | as in a | — | owner: **A group asks for more than the group profile allows** · in a team group (G), for Alice · request, why, `runs: user_logs {…}` |
| 5 | owner | Approve | Desk | fushid runs the recorded tool with the recorded input through the manifest runner (its own sandbox), as S5 | `#approval.ran` | owner's DM: a details card with the result (secrets masked) |
| 6 | fushid | group line | Outbox (origin fushid, membership check) | quote-replies Alice's message | — | G: "Done: the owner approved it and has the details." |
| 7 | fushid | note | S5's next turn | "a8 was approved; its result went to the owner's DM only…" | — | — |
| 5′ | alt | Deny / expiry | Desk | nothing runs | — | G: "The owner declined this one." / "No answer from the owner within 24 hours, so it wasn't done." |
| 5″ | alt | no `tool` (free text) | Desk | nothing runs | — | owner: "It names no tool, so nothing runs by itself: tell me here what to do."; G: "The owner approved it and will follow up." |

### c. A coding-handoff brief from a group

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | model (S5) | `brief {goal, repo, base, evidence, suspectedLocation, scope, acceptanceTests, topic}` | Desk.brief | fields outside the brief dropped; over a limit, a read-only repo, a base that is neither a commit nor the default branch, a bad `file:line@commit`, an unknown topic → refused, the session drafts again; else `B3` (`briefs`, its hash) and `a9` `brief` | `#approval.requested` | — |
| 2 | fushid | card | Desk | — | — | **Approve this coding brief?** · every field, one per line · "Reply to this card with `field: value` lines…" |
| 3 | owner | quote-replies the card: `base: main` / `tests: go test ./pay/...` | Intake (owner, owner's DM, `parentId` = the card) → Desk.ownerReply | parsed by fushid, no model; `B4` (supersedes `B3`, new hash), `a10`; `a9` denied `changed by owner`; `B3` superseded | `#approval.resolved`, `#approval.requested` | old card `↻ Changed: the new card has the changed brief`; a new card |
| 4 | owner | Approve on the new card | Desk | `B4` approved; T12's `CodingStarter.start` (stub: "Coding sessions arrive with T12") | `#approval.ran` | owner's DM: "Brief B4 approved (a10). …" |
| 3′ | alt | a reply that isn't a change | Desk | nothing | — | "… is not a change. Reply … with one `field: value` line per change …" |
| 3″ | alt | Deny | Desk | `B3` denied; S5 told | — | `✗ Denied` |

The group hears only that the owner was asked (the session's own line); after an approval the coding session reports in the owner's DM (T12).

### d. A `memory_write` approval

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | model (S1, marked by outside content) | `remember {type: other, title, text}` | memory.ts | `a11` `memory_write` (scope, fact, exact text, hashed together); `remember` answers "waiting for the owner's confirmation" at once | `#approval.requested` | — |
| 2 | fushid | card | Desk | — | — | **Remember this?** · Memory: persona, fact `oncall-handover` · the exact text |
| 3 | owner | Approve | memory.ts | fushid writes exactly the recorded fact, with its diff | `#approval.ran` | `✓ Approved` |

### e. The chat platform down

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | — | Lark disconnected | — | — | `daemon.status` | — |
| 2 | fushid | an approval is requested | Desk | no card (adapter not connected, or the send failed): audit `approval.card owed` | — | macOS notification "FUSHI — An approval is waiting for you. Run: fushi approvals" (fixed text; at most one a minute; `osascript` through the spawn helper) |
| 3 | owner | `fushi approvals` (T15) → `approvals.list {status: pending}` → `approvals.decide {approvalId, actionHash, decision}` | Appr | decided, `via: console` | `#approval.resolved` | — |
| 4 | — | Lark back | Desk.connected | cards for approvals still pending go out; card edits that failed are made | — | the current state only |

### f. 24 h expiry

The store's timer per approval, and the desk's sweep each minute on the wall clock (a timer a sleeping Mac delayed): `expired`, `via: timeout`. A held call gets "No decision in 24 hours."; a group ask's group gets its line; a brief's and a memory write's session gets a note; the card says `✗ Expired: no decision in 24 hours, so denied`. A later click is `approval-not-pending`; a later decide is `already_decided`.

### g. Kill switch or session stop while pending

| Event | Approvals | Cards | Running |
|---|---|---|---|
| kill switch (`fushi stop`, `/fushi stop all`, Stop on the controls card) | every pending one denied `stopped` in the stop's transaction | edited `✗ Cancelled: stopped` (owner notices still go out while stopped) | the held calls' turns are interrupted; an approved group request's running tool is aborted |
| session stop / kill | that session's only (`stopped` / `session killed`) | those cards | that session's |
| restart | held calls and memory writes denied `restart` (their waiter died); group asks and briefs stay pending | edited on reconnect | — |

A start never brings a cancelled approval back.

### h. Clicks that don't count

| Click | Outcome | Audit |
|---|---|---|
| anyone but the owner (or the owner's ID from another tenant) | ignored; the third from one person tells the owner once (T18) | `chat.card_click ignored not-owner` |
| the same click again, or the card's other button after a decision | rejected | `already-used` |
| a value with another hash, nonce, ref or choice; from another chat or message | rejected | `hash-mismatch`, `unknown-nonce`, … |
| an old card whose approval was decided elsewhere or expired | rejected | `approval-not-pending` |
| console `approvals.decide` with another hash | `conflict {reason: action_hash_mismatch}` | the console's own audit |

### i. A floor action

`Edit ~/.fushi/personas/fushi/acl.yaml`: the guard refuses it ("Changing FUSHI itself is possible only at the terminal, not from chat."), audit `guard.floor`; no approval, no card, no notification.

---

## 2. Card and decision contract

| Part | Rule |
|---|---|
| Where | the owner's DM, whichever chat asked (OwnerDm: by the owner's ID while the DM is unknown, then edited with a token for the chat it landed in) |
| Shows | title per kind; which session (ID and label) and chat asked, for whom; why; expiry (UTC) and the approval ID; the exact action (`Approval.action.detail`); the risk reasons and the outside-content mark; for a brief, how to change it |
| Never shows | a known secret value (FUSHI's loaded secrets) or a credential-looking value (`--password=…`, `token: …`, `Bearer …`, `user:pass@`): masked `[redacted]` on the card and in `approvals.list`; the recorded action and its hash stay exact |
| Token | purpose `approval`, `refId` = approvalId, `hash` = actionHash, a random nonce, choices `approve`/`deny`, expiring with the approval, bound to the card's message; redeemed once, owner only |
| Decided | once (registry trigger): card click (`via: chat`) or console (`via: console`); the guard, memory.ts or the desk acts on it |
| Edited | to its outcome with a dead token (no choices); a failed edit is retried after a reconnect (within 48 h) |
| Controls card | `N waiting for you` = pending approvals of every kind |

## 3. Resolved defaults

| # | Point | Default | Reason |
|---|---|---|---|
| 1 | Who runs a risky call | the guard releases the held call with its recorded input inside the session's own sandbox (T7 Q1 = A) | as built in T7; design change item 1 |
| 2 | Group asks pause? | no: `ask_owner` and `brief` answer at once, like `memory_write`; the outcome comes as a fixed group line (asks) or a note | a group turn held for up to 24 h would block the group's episode |
| 3 | What a group ask runs | only a named owner-only manifest tool with its exact input; a free-text ask runs nothing (the owner acts in the DM) | "fushid runs the stored action" needs an action fushid can run without a model |
| 4 | What the group hears | one fixed line, quote-replying the asker: done / declined / no answer; nothing on a stop | §7 "group-profile reply (done, or a conclusion)" |
| 5 | Pending asks per group session | at most 3 (asks and briefs) | no card storms |
| 6 | Brief changes | the owner's quote-reply as `field: value` lines, parsed by fushid; a new brief and card; another tap needed | no model between the owner and the brief; nothing approved automatically |
| 7 | Brief checks | goal `fix`/`reproduce`; repo with `allow: code`; base a 7–40 hex commit or the default branch; ≤ 10 evidence lines of ≤ 500; location `file:line@commit`; scope and tests ≤ 2000; topic must exist | §10's fields and limits |
| 8 | OS notification | fixed text, `osascript` via the spawn helper, at most one a minute; other platforms log only | no content on the lock screen |
| 9 | Expiry | per-approval timer plus a 1-minute wall-clock sweep | timers are monotonic; a Mac asleep delays them |
| 10 | Restart | held calls and memory writes denied `restart`; asks and briefs stay pending, their cards sent or edited on reconnect | only those two need the dead turn |
| 11 | Bash time limit | `sessions.bashTimeoutSeconds` per profile (`{ owner: 120, coding: 600 }`, 5–3600 each; defaults pending the owner's decision): `BASH_DEFAULT_TIMEOUT_MS` = `BASH_MAX_TIMEOUT_MS` per profile for owner and coding sessions, and the guard caps each call's `timeout` (background ones too; a call without one gets the limit) | the SDK has no option, Claude Code reads both variables; the background `timeout` is otherwise 30 min |
| 12 | Home-wide searches | risky, row `search`: `find`, `rg`, `ag`, `fd`, `grep -r`, `du`, `ls -R`, `tree` and the `Grep`/`Glob` tools over `/`, `~`, `/Users` or another user's home (the working folder counts when no path is given); `-maxdepth`/`--max-depth`/`-L` ≤ 1 is not | slow, walks private folders, triggers macOS privacy prompts |
| 13 | Tidy batch approval | stays the owner's "yes"/"apply" in the DM (memory.ts), not a card | a batch of several facts doesn't fit `memory_write`'s recorded action; see G4 |

## 4. Gaps

| # | Found | Where | Resolution |
|---|---|---|---|
| G1 | "fushid runs the recorded action … never an owner session" vs T7's guard releasing the call in the session | §7 Approvals | T7 Q1 = A stands (sessions walkthrough §9 item 1) |
| G2 | "The session that asked pauses on it" for every kind | §7 Approvals | only `risky_action` pauses; default 2 |
| G3 | A free-text group request has nothing fushid can run | §7 | default 3 |
| G4 | The tidy batch (memory.ts) has a TODO(T10) for a card | §13 | left as the DM "yes"; a card needs its own recorded action (a batch with diffs) and a kind or a schema change: later |
| G5 | The asking message of a group ask is kept in memory only | Desk | after a restart the outcome line goes without the quote |
| G6 | Coding sessions | §10 | T12; the desk calls `CodingStarter.start`, stubbed |
| G7 | Owner-only manifest tools | T8 packs | none load yet, so `ask_owner` with a tool is refused until packs load |
| G8 | Card text in English with UTC times | — | the owner's locale arrives with T18 |

No owner question: every point above has a default.

## 5. Checklist (T10)

- [x] Approvals of four kinds, `briefs` rows with supersedes; restart keeps asks and briefs
- [x] Cards in the owner's DM per kind; tokens bound to approvalId, actionHash and nonce; owner-only, single use
- [x] Decisions from the card or the console; cards edited to their outcome; failed edits retried
- [x] `ask_owner` and `brief` group tools; the follow-ups (tool run, DM result, group line, notes, T12 stub)
- [x] Brief changes by quote-reply
- [x] OS notification when the adapter is down; owed cards on reconnect
- [x] Wall-clock expiry sweep; kill switch and stops cancel and edit; a running approved tool is aborted
- [x] Secret masking on cards and in `approvals.list`
- [x] Bash time limit (config, env, guard); `search` risk row
- [ ] Verify live: an approval card in Lark (render, Approve, Deny, the edit), a quote-reply to a brief card arriving with `parentId`, the macOS notification from the LaunchAgent, Claude Code honouring `BASH_MAX_TIMEOUT_MS` and a capped background `timeout`
