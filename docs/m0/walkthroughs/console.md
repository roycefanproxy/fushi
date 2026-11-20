# Console protocol walkthrough

Status: **reviewed by the owner; Q1–Q3 resolved (section 5).** Nothing here is built or in the schemas yet. Section 6 is T2's remaining work, the "Unspecified" list in `tools/gen-protocol.ts` is replaced by section 3, and the parts outside the protocol (stop effects, the inbound queue, the `memory_write` approval) are in T6, T7, T9, T10, T13 and T18.

**Superseded in part:** `sessions.pause` and `sessions.resume` were later replaced by `sessions.stop` and `sessions.start`, the full per-session stop (design §14 Stopping and the decision log), and session status `paused` became `stopped`. Journey e, the pause rows elsewhere and the method table below predate that change; `docs/protocol/v1.md` is current.

Sources: [`protocol/v1.ts`](../../../protocol/v1.ts), [`docs/protocol/v1.md`](../../protocol/v1.md), [`src/core/protocol/server.ts`](../../../src/core/protocol/server.ts), registry (`src/core/registry`), lifecycle (`src/daemon/lifecycle.ts`), design §7 Approvals, §13, §14, §15 Secrets, §16, and tasks T2, T3, T6, T7, T9, T10, T13, T15, T18.

**Notation.** `→` client to `fushid`, `←` back. `k=K1` is the request's `idempotencyKey`. `#812` is an event's `seq`; `live` marks an event with no `seq`. Status per item: **exists** (in v1 now; its own params and result unchanged, though shared shapes may gain fields and its errors get documented), **change** (its own params or result change), **new**.

| Component | Meaning |
|---|---|
| CLI | the `fushi` command (T15) |
| Conn | connection handler and fan-out (`src/core/protocol/server.ts`) |
| Reg | registry (`node:sqlite`), incl. `protocol_events`, the stop flag and the inbound queue |
| Sess | session runner (Agent SDK, T7) |
| Appr | approvals (T10) |
| Sched | scheduler (T13) |
| Outbox | outbox and sends (T9) |
| Route | routing and the durable inbound queue (T6) |
| Life | daemon lifecycle: limited start, adapters, stop and start |

`status` and `turn` are separate fields of a session: `status` is `active`, `idle`, `paused` or `closed` (default 5); `turn` is `idle`, `thinking`, `waiting_approval` or `finished`.

---

## 1. Journeys

### a. Watch a session live: `fushi sessions show --follow s1`

| # | Actor | On the wire | Component | State change | Events | Client shows |
|---|---|---|---|---|---|---|
| 1 | CLI | connect socket; `→ hello {client:"fushi", protocolVersions:[1]}` | Conn | connection 3 of 16; 5 s hello timer cleared | — | — |
| 2 | fushid | `← welcome {protocolVersion:1, methods, events}` | Conn | — | — | — |
| 3 | CLI | `→ events.subscribe {topics:["session:s1"]}` | Conn | topics = {`session:s1`}; live events buffered until the response is out | — | — |
| 4 | fushid | `← {topics:["session:s1"], headSeq:812}` | Conn | — | — | resume point = 812 |
| 5 | CLI | `→ sessions.show {sessionId:"s1"}` | Reg, transcript store | — | — | header (chat, profile, status, turn); last 50 entries oldest first; "(31 earlier entries)"; partial text of `inProgress` if any |
| 6 | s1 | model starts reply `e52` | Sess | `turn: thinking` | `#813 session.updated`; `live session.delta {entryId:e52, offset:0, text:"Checking the "}`, more deltas every ~100 ms or sentence | text appears as written |
| 7 | s1 | reply `e52` complete | Sess | transcript +1 | `#814 session.message {entry e52}` | replaces the streamed text with the final text (normally identical) |
| 8 | s1 | tool call and result `e53` | Sess, runner | transcript +1 | `#815 session.message {entry e53, role:tool}` | tool line, output trimmed |
| 9 | s1 | final reply `e54`, turn ends | Sess | `turn: finished`, status stays `active` | deltas; `#816 session.message`; `#817 session.updated {turn:finished}` | "— turn finished 14:03 —"; keeps following |
| 10 | — | connection drops while `e56` streams (sleep, or fushid dropped a slow client); last durable seen `#819` | — | — | deltas for `e56` lost | "(reconnecting…)"; partial `e56` dimmed |
| 11 | CLI | reconnect, backoff 0.2 → 5 s; hello/welcome; `→ events.subscribe {topics:["session:s1"], sinceSeq:819}` | Conn, Reg | — | `← {headSeq:823}`, then replay `#820 session.message e56`, `#821 session.updated`, then live | completes `e56` from the replay |
| 12 | CLI | `→ sessions.show {sessionId:"s1", transcriptLimit:5}` | Reg | — | — | dedupes by `entryId`; picks up `inProgress` (e58 so far) and applies later deltas from its length; "(reconnected, nothing missed)" |
| 12′ | alt | `sinceSeq` older than retained | Conn | — | `← conflict {oldestSeq, headSeq}` | subscribe without `sinceSeq`, `sessions.show` (50); "(gap: earlier entries skipped)" |
| 13 | s1 | session ends (kill, idle cleanup, MR merged) | Sess | `status: closed` | `session.updated {status:closed}` | "session closed"; exit 0 |

### b. An approval while the owner is in the terminal

Terminal A follows `s1` (journey a); terminal B decides.

| # | Actor | On the wire | Component | State change | Events | Client shows |
|---|---|---|---|---|---|---|
| 1 | s1 | tool call `bash rm -rf ~/old-build` | Sess guard → risk classifier | approval `a7` pending, `expiresAt` +24 h; s1 `turn: waiting_approval` | `#901 approval.requested` (topics `approvals`, `session:s1`); `#902 session.updated` | A: "waiting for approval a7: bash rm -rf ~/old-build — `fushi approvals decide a7`" |
| 2 | fushid | card to the owner's DM | Outbox → Lark | outbox row sent | — | Lark card |
| 3 | owner, B | `fushi approvals decide a7`: `→ events.subscribe {topics:["approvals"]}`, `→ approvals.list {approvalId:"a7"}` | Reg | — | — | reason, risk reasons, full action, hash prefix; "approve / deny / cancel?" |
| 4 | owner, B | approve: `→ approvals.decide {approvalId:"a7", actionHash:<from 3>, decision:"approve"} k=K1` | Appr, Reg | `approved`, `decidedVia: console`; audit row (redacted params) | `#903 approval.resolved {status:approved, via:console}` | — |
| 5 | fushid | `← {approval: …status approved}`, before the action runs | Conn | — | — | B: "approved; running…" |
| 6 | fushid | runs the recorded action under s1's sandbox, result to s1 | Appr | s1 `turn: thinking` | `#904 approval.ran {outcome:succeeded}`; `#905 session.message` (tool result); `#906 session.updated` | B: "done" (waits ≤ 30 s for `approval.ran`, else "still running, see `fushi sessions show s1`"); A shows the result |
| 7 | fushid | card edited to "approved on console" | Outbox | — | — | Lark card updated |

| Variant | What happens | Wire | Client shows |
|---|---|---|---|
| **Lark down** | Adapter disconnected (`daemon.status` sent when it dropped). The card send can't go; fushid shows one local OS notification per approval, without the action text: "FUSHI: approval waiting — `fushi approvals`". The card goes out when Lark returns, showing the current state | `fushi approvals` → `approvals.list {status:"pending"}`, then steps 3–6 | the pending list |
| **Wrong `actionHash`** | Hash typed by hand (`--hash`) or from another approval. Nothing changes; audit row with the refusal | `← conflict {reason:"action_hash_mismatch"}` | "the hash doesn't match a7's recorded action; nothing decided" |
| **Already decided** | Tapped in Lark first (`approval.resolved via:chat`), then a console decide with a new key. A retry with the **same** key gets the stored first result instead | `← conflict {reason:"already_decided", status, via, decidedAt}` | "already approved in chat at 14:05" |
| **Both at once** | The registry's decided-once trigger lets one win; the console loser gets `already_decided`, the card shows "already decided" | as above | as above |
| **24 h expiry** | Sched sweep (every minute) finds `expiresAt` passed: `expired`, `via: timeout`; s1 gets the tool result "denied: no decision in 24 hours"; card edited | `approval.resolved {status:expired, via:timeout}`, `session.message`, `session.updated` | A: "a7 expired"; a later decide gets `already_decided` with `status: expired` |
| **Session paused** | Approval stays pending, clock runs. A decision is recorded; an approved action runs when the session resumes | `approval.ran` only after `sessions.resume` | B: "approved; runs when s1 resumes" |
| **FUSHI stopped** | `daemon.stop` cancels every pending approval: `denied`, `resolvedReason: "stopped"`, since the asking session was interrupted and a start doesn't continue it. An approved action that is running is killed with the other tool commands. The card is edited to "cancelled: FUSHI stopped", a fushid message to the owner's DM, so it goes out (Q1) | `approval.resolved {status:denied, resolvedReason:"stopped"}` | "a7 cancelled: FUSHI stopped"; a later decide gets `already_decided` with `status: denied` |

### c. Timed jobs

| # | Actor | On the wire | Component | State change | Events | Client shows |
|---|---|---|---|---|---|---|
| 1 | owner | `fushi jobs list` → `jobs.list {}` | Reg | — | — | table: label, kind, `schedule` + `timeZone` in words, destination, status, next run (local time), last outcome |
| 2 | owner | `fushi jobs pause j1` → `jobs.pause {jobId:"j1"} k=K2` | Sched, Reg | `paused`; `nextRunAt` cleared; audit | `job.updated` | "j1 paused" |
| 3 | owner | same command again (new key) | Sched | none (already paused) | none | "j1 paused" |
| 4 | owner | `fushi jobs resume j1` → `jobs.resume k=K3` | Sched | `active`; `nextRunAt` from now; slots missed while paused are not caught up | `job.updated` | "j1 resumed, next run Mon 09:30 (Asia/Singapore)" |
| 5 | Sched | slot 09:30 starts | Sched, Sess | `job_runs` row; a fresh session in the destination chat | `session.updated` (topic `sessions`) | — |
| 6 | Sched | run ends | Sched, Outbox | outcome `posted` / `silent` / `skipped` / `failed` | `job.ran {jobId, slot, outcome, sessionId, reason?, error?}`; `job.updated` (`lastRunAt`, `nextRunAt`, `lastRunSessionId`) | `jobs list` shows the outcome; `fushi sessions show <sessionId>` shows what the run did |
| 7 | owner | `fushi jobs delete j1` → `jobs.delete k=K4` | Sched, Reg | `deleted` (soft; runs kept); a run already going finishes | `job.updated {status:deleted}` | "j1 deleted" |
| 8 | owner | `jobs.pause j1` after delete | Reg | — | — | `not_found` |
| 9 | owner, DM | `/fushi jobs pause j2` (T18) | T18 parser → same Sched call | as 2, actor `lark:<owner>` | `job.updated` | a console following `jobs` sees it |

Skipped runs carry a `reason`: `stopped` (kill switch), `overlap` (previous run still going), `destination` (allowlist or membership check failed). Slots due while FUSHI is stopped are skipped and not caught up after `daemon.start`; a run going at the stop is interrupted and ends `failed` with `error: "stopped"` (journey d).

### d. Kill switch: a full stop

Stopping FUSHI is like Ctrl+C, not a mute: work in progress is interrupted, nothing new starts, waiting replies are dropped, and a start begins fresh. Only fushid's own messages to the owner's DM still go out (no model is involved in them): the stopped and started confirmations, alerts, approval cards and their edits, and the arrived-while-stopped list.

| # | Actor | On the wire | Component | State change | Events | Client shows |
|---|---|---|---|---|---|---|
| 1 | owner | `fushi stop` → `daemon.stop {} k=K5` | Reg `setStopped(true, "console")`; audit | in one transaction: stop flag on (persisted); waiting outbox rows `dropped` (reason `stopped`) except fushid's own owner-DM messages; pending approvals `denied` (`resolvedReason: "stopped"`) | `#960 daemon.status {stopped:true, stoppedBy:"console"}`; `approval.resolved` per approval | — |
| 2 | fushid | interrupts at once, after the commit | Sess, runner, Sched | every running turn gets the Agent SDK's interrupt (in-flight model calls cancelled); every running tool command and manifest call killed (SIGTERM to its process group, SIGKILL after 5 s); partial replies discarded; job runs in progress cut off | per session `session.message` ("interrupted: FUSHI stopped") and `session.updated {turn:idle}`; `job.ran {outcome:failed, error:"stopped"}` | a follower of the session sees "interrupted: FUSHI stopped" |
| 3 | fushid | `← {status:{stopped:true, stoppedAt, stoppedBy}, effects:{turnsInterrupted:2, toolsKilled:1, jobRunsInterrupted:0, sendsDropped:3, approvalsCancelled:1}}` (counts of what was signalled; returns without waiting for processes to exit) | Conn | — | — | "stopped: 2 turns interrupted, 1 tool killed, 3 replies dropped, 1 approval cancelled. Nothing runs until `fushi start`" |
| 4 | fushid | DM to the owner: the same line, "from the console" | Outbox | owner-DM message, sent while stopped | — | Lark DM |
| 5 | chat | a message FUSHI would handle arrives in an allowlisted group | Lark → inbound checks → Route | checks run as usual (a dropped message stays dropped); the message is recorded in the inbound queue as `arrived_while_stopped`; no session starts, no model call, no reply | none (`arrivedWhileStopped` is a snapshot count, read with `daemon.status`) | `fushi doctor`: "stopped since 14:00 by console; 4 messages arrived" |
| 6 | Sched | a job slot or follow-up is due | Sched | not started; not caught up after the start | `job.ran {outcome:skipped, reason:stopped}` | — |
| 7 | owner | `fushi start` → `daemon.start {} k=K6` | Reg, Life | flag off; nothing interrupted resumes; no skipped slot catches up; jobs continue from their next slot | `daemon.status {stopped:false}` | "started; 4 messages arrived while stopped, in 2 chats: pick them in the DM" |
| 8 | fushid | `← {status, arrived:[{chatId, count}]}`; DM to the owner: the arrived-while-stopped list, a count per chat, then one numbered line per message (time, sender, first 80 characters) | Outbox | list open | — | Lark: "Arrived while stopped. oncall-a (3): 1. 14:02 … 2. … Owner DM (1): 4. … Reply `/fushi handle 1 3`, `/fushi handle all` or `/fushi handle none`" |
| 9 | owner, DM | `/fushi handle 1 3` (T18) | T18 parser → Route | messages 1 and 3 routed in arrival order, as if they had just arrived (normal routing, normal sessions); the rest `skipped`; list closed; audit | `session.updated` for the sessions they reach | DM: "handling 2, skipped 2" |
| 9′ | alt | list left unanswered for 24 h, or a new `daemon.stop` | Route | the open list's messages `skipped`; nothing is answered automatically | — | — |
| 10 | restart while stopped | — | Life | flag read from the registry; nothing starts; the inbound queue and the open list are kept; any outbox row still waiting is dropped as in step 1 | `daemon.status` at start shows `stopped:true` | — |

| Same step | Console | Owner DM (T18) |
|---|---|---|
| Entry | `daemon.stop` / `daemon.start` with an idempotency key, over the socket | `/fushi stop` / `/fushi start`, verified owner in the owner's DM; parsed by fushid, never reaches a session; works while stopped |
| Effect | `setStopped(true, "console")` | `setStopped(true, "lark:<owner>")`: same function, same effects |
| Audit | one row, actor `console` | one row, actor `lark:<owner>` |
| Console sees | the result with `effects`, plus `daemon.status` | `daemon.status` with `stoppedBy:"lark:<owner>"` |
| Confirmation | the CLI prints it; the DM gets the same line | a DM reply: fushid's own owner-DM message, so it goes out while stopped (Q1) |
| Arrived-while-stopped list | counts per chat in the `daemon.start` result; picking happens in the DM | the numbered list; `/fushi handle …` |
| Repeat | same key: stored result; new key: no-op success | no-op, "already stopped" |

While stopped, every console method works (status, lists, `sessions.show`, `sessions.kill`, `jobs.*`, `approvals.list`, `memory.*`, `secrets.set`); `sessions.resume` records `active` but no turn runs until `daemon.start`. A stop and a limited start are independent: `daemon.stop` works on a limited start, and setting the secret while stopped connects the adapter, which then records messages without handling them.

### e. Sessions: pause, resume, kill

| # | Actor | On the wire | Component | State change | Events | Client shows |
|---|---|---|---|---|---|---|
| 1 | owner | `fushi sessions pause s1` → `sessions.pause k=K7` | Sess | `paused` at once: no new step starts; a running model reply or tool call finishes first; new messages for the episode wait in the durable inbound queue; s1's unsent outbox rows held | `session.updated {status:paused}`, then `{turn:idle}` when the step ends | "s1 paused (1 message queued, 1 approval pending)" |
| 2 | — | pending approval `a7` of s1 | Appr | stays pending; expiry clock runs; an approve is recorded but runs on resume | — | — |
| 3 | owner | `fushi sessions resume s1` → `sessions.resume k=K8` | Sess | `active`; held sends released; queued messages delivered in order; an approved `a7` runs | `session.updated`; `approval.ran` | "s1 resumed" |
| 4 | owner | `fushi sessions kill s2` → `sessions.kill k=K9` | Sess | aborted now (SDK abort; a running tool's process killed; partial reply discarded); `closed`; queued inbound dropped; unsent outbox rows `blocked` (reason `killed`); pending approvals `denied`, `via: console`, `resolvedReason: "session killed"` | `approval.resolved`; `session.updated {status:closed}` | "s2 killed: 2 queued messages dropped, 1 send blocked, 1 approval denied" (from `effects`) |
| 5 | — | next message in s2's episode | routing (T6) | a new session, from the session card | `session.updated` (new session) | — |
| 6 | owner | `sessions.resume s2` | Sess | — | — | `conflict {reason:"closed"}` |
| 7 | owner | `sessions.pause s9` (unknown) | — | — | — | `not_found` |

Pausing a session holds its sends; stopping FUSHI drops them (journey d). While FUSHI is stopped, `sessions.pause`, `sessions.kill` and the lists work as usual; a stop has already interrupted every turn, so a pause has no step to wait for, and `sessions.resume` records `active` but nothing runs until `daemon.start` (§14).

### f. Memory

| # | Actor | On the wire | Component | State change | Events | Client shows |
|---|---|---|---|---|---|---|
| 1 | owner | `fushi memory list` → `memory.list {}` | memory store | — | — | per scope (`persona`, `repo:<id>`): fact id, title (from the index line), updated, size |
| 2 | owner | `fushi memory show oncall-handover` → `memory.show {scope:"persona", factId:"oncall-handover"}` | memory store | — | — | the fact's text |
| 3 | owner | `fushi memory forget oncall-handover` → CLI shows the fact, asks to confirm → `memory.forget {scope, factId} k=K10` | memory store, Reg | file and index line removed; `memory_writes` row `op: forget` with the diff; audit | — | "forgotten; undo from the registry diff" |
| 4 | owner | `memory.show` of a forgotten or unknown fact, or an unregistered repo scope | — | — | — | `not_found` |
| 5 | — | a running owner session that already recalled the fact | Sess | nothing: forget doesn't edit live context | — | — |
| 6 | s3 | `remember` from an owner session that has read outside content | Sess → Appr | user identifiers and known secrets rejected first; then approval `a9`, kind `memory_write`: the recorded action is the fact's text and its target (`persona`, fact title); `actionHash` = sha256 of fact plus target (no tool-call hash); the tool returns "waiting for the owner's confirmation" and s3 goes on | `approval.requested {approval:{kind:"memory_write"}}` | card and `fushi approvals decide a9`: the fact and which memory it goes to |
| 7 | owner | approve, as in b.4 | Appr, memory store | fushid writes the fact itself through the `remember` path: file, index line, `memory_writes` diff; s3 told "remembered" (or "denied") | `approval.resolved`; `approval.ran {outcome:succeeded}` | "remembered in persona memory" |

The owner's own repo memory isn't addressable: `scope` is `persona` or `repo:<id>` only.

### g. Limited start and `fushi secret set`

| # | Actor | On the wire | Component | State change | Events | Client shows |
|---|---|---|---|---|---|---|
| 1 | launchd | starts fushid, no secrets file | Life | console socket up, no adapter: `limited` | `#1 daemon.status {limited:true, adapters:[{name:"lark", connected:false, missingSecrets:["LARK_APP_SECRET"]}]}` | — |
| 2 | owner | `fushi doctor` → `daemon.status` | — | — | — | "limited start: missing LARK_APP_SECRET — run `fushi secret set LARK_APP_SECRET`" |
| 3 | owner | `fushi secret set LARK_APP_SECRET`; value read from the terminal without echo; `→ events.subscribe {topics:["daemon"]}` | CLI | — | — | prompt |
| 4 | CLI | `→ secrets.set {name, value} k=K11` | secrets writer | file written (folder 0700, file 0600, atomic rename); the key stored with a keyed hash only; audit without the value | — | — |
| 5 | fushid | `← {name, updatedAt}` — **before** the adapter starts | Conn | — | — | "stored; starting lark…" |
| 6 | Life | `secretsChanged()`, adapter starts (async) | Life, Lark | `running` | `daemon.status {limited:false, adapters:[{connected:true}]}` | "lark connected" (waits ≤ 30 s, else "still starting; see `fushi doctor`") |
| 6′ | alt | wrong secret | Life | not `limited` (the secret exists, default 10); adapter in error | `daemon.status {limited:false, adapters:[{connected:false, error:"auth failed"}]}` (error text never holds the value) | "lark failed: auth failed — set it again"; exit 1 |
| 7 | later | Lark drops | Lark → Life | adapter disconnected; **not** a limited start | `daemon.status {limited:false, adapters:[{connected:false}]}` | approvals fall back to the OS notification (b) |

Two separate states: **limited** (an adapter lacks its secret; only the console runs) and **adapter disconnected** (the secret exists, the connection dropped or failed). Neither is the stop flag (journey d).

### h. fushid crash and restart with two clients

Client A follows `s1`; client B sent `sessions.kill s2 k=K12` and has no response yet.

| # | Actor | On the wire | Component | State change | Events | Client shows |
|---|---|---|---|---|---|---|
| 1 | fushid | crashes | — | — | — | A, B: EOF |
| 2 | — | case 1: kill committed before the crash | Reg | s2 `closed` and the key row `K12` with its result, in one transaction | `#950 session.updated` committed (events are written in the change's transaction, then sent) | — |
| 2′ | — | case 2: crash before commit | Reg | nothing | — | — |
| 3 | launchd | restarts fushid | Life | stale socket removed (after the folder-mode check); stop flag, approvals, jobs, keys, fingerprint key, inbound queue, seq read from the registry; turns that were running are cut off and not restarted | `#951 daemon.status` (new `startedAt`); `session.updated {turn:idle}` per cut-off session | — |
| 4 | A | reconnect; `events.subscribe {topics:["session:s1"], sinceSeq:948}` | Conn | — | replay `#949…` incl. events committed but never sent before the crash; deltas lost | "(fushid restarted 14:10)"; then as a.11–12 |
| 5 | B | reconnect; same request, **same** `K12` | Conn, Reg | case 1: none, stored result returned; case 2: kill runs now | case 2: `session.updated` | "s2 killed" once either way |
| 6 | B | the same `K12` with other params | Reg | — | — | `conflict` |
| 7 | — | pending `a7` | Appr, Sched | expiry from the stored `expiresAt` | — | — |
| 8 | — | case 3: B had sent `daemon.stop k=K13` | Reg, Life | committed: fushid comes back stopped (step 1 of d ran in one transaction; the crash already ended every turn), and B's retry with `K13` gets the stored result; not committed: the retry stops it now | `daemon.status {stopped:true}` | "stopped" once either way |
| 9 | — | messages queued for busy or paused sessions before the crash | Route | still in the durable inbound queue; delivered in order once their session can take them | — | — |

Retries are safe across the restart only if (default 8): keys live in the registry, the fingerprint key is generated once and kept in the registry, and a key is stored in the same transaction as the change.

### i. `fushi doctor` and `daemon.status`

| # | Check | How | Fails (exit 1) | Warns |
|---|---|---|---|---|
| 1 | secrets permissions | local stat of `~/.fushi/secrets/` and the file (exists) | looser than 0700 / 0600 | file missing (limited start) |
| 2 | socket permissions | local stat of `~/.fushi/run/` and the socket | looser than 0700 / 0600, other owner | — |
| 3 | daemon reachable | connect; `ENOENT` → not running; `ECONNREFUSED` → stale socket; hello within 5 s | any of those; `version_unsupported` (prints both sides' versions) | — |
| 4 | daemon state | `daemon.status` | — | `limited` (names the missing secrets), `stopped` (by whom, since when, `arrivedWhileStopped`), an adapter disconnected or in error, `approvalsPending > 0` |

Output: one line per check, then version, persona, `startedAt`, sessions (active / paused), approvals pending, `headSeq`. Doctor never sends an idempotency key: it changes nothing.

---

## 2. Streaming design

| Rule | Detail |
|---|---|
| Events, not streamed responses | Every response is one message. Anything that goes on (a turn, an approved action, an adapter start, a job run) is reported by events. No method waits on more than a registry write and in-process work; a long action returns an id the client already knows or gets (`approvalId`, adapter name, `jobId`) and the client waits for the matching event |
| Durable events | `session.updated`, `session.message`, `approval.requested`, `approval.resolved`, `approval.ran`, `job.updated`, `job.ran`, `daemon.status`. Written to `protocol_events` in the same transaction as the state change, then fanned out; carry `seq`; replayable with `sinceSeq` |
| Live events | `session.delta` only. Never stored, never replayed, no `seq`, envelope `live: true`. Sent only to connections subscribed to `session:<id>`; nothing is computed when nobody is |
| `session.message` | One complete transcript entry (`user`, `assistant` or `tool`), with a stable `entryId`. Tool text capped at 16 KiB (`truncated: true`) |
| `session.delta` | Partial assistant text of `entryId`: `{sessionId, entryId, offset, text}`, `offset` in UTF-16 code units. Coalesced: sent at ~100 ms or at a sentence end (`.` `!` `?` newline), whichever first; at most 4 KiB. The client appends when `offset` equals its length, ignores overlap, and on a gap calls `sessions.show` |
| After a reconnect | Subscribe with `sinceSeq` (replays complete messages), then `sessions.show` for the current `inProgress` text and status; dedupe by `entryId` |
| Ordering | One ordered stream per connection. Durable events arrive in `seq` order; a subscribe's response comes first, then its replay, then live events. Deltas interleave in the order they happened |
| Resume point | The highest durable `seq` received, or the subscribe result's `headSeq` if higher. Live events never move it |
| Slow client | Per connection, at most 1,000 queued events or 1 MiB. Past half, pending deltas are dropped first. At the cap the server writes `error {code:"unavailable", details:{lastSeq}}` and closes; the client reconnects and resubscribes with `sinceSeq` |
| Retention | 10,000 durable events. `session.message` per transcript entry makes this the main consumer: a busy coding session can use the window in hours, so a client away overnight falls back to `sessions.show` (12′) |

---

## 3. Resolved defaults

The 8 points `docs/protocol/v1.md` lists as unspecified, plus connection rules, lists and the inbound queue. **Decided by the owner.** One deviates from the first proposal (marked).

| # | Point | Default |
|---|---|---|
| 1 | `sinceSeq` | Exclusive: replay starts after it. Older than the retained events → `conflict {oldestSeq, headSeq}`. **Ahead of `headSeq` → `conflict {oldestSeq, headSeq}`, not `bad_request`** (journey h: a restored or reset registry makes a client's seq ahead; the right recovery, a full reset, is the same as for too-old, so one code gives one path). `sinceSeq` is accepted only on the connection's first subscribe (`bad_request` otherwise), so per-connection `seq` order holds |
| 2 | subscribe / unsubscribe | Subscribe adds topics; the result lists the connection's full set. Unsubscribe without `topics` removes all; with topics removes those; the result lists what remains. Unknown topic form → `bad_request`; `session:<id>` for an unknown session → `not_found`. At most 64 topics per connection |
| 3 | `sessions.show` | `transcriptLimit` default 50, max 500; the most recent entries, oldest first; `transcriptOmitted` counts the older ones. Each entry's text ≤ 16 KiB, so 50 entries fit in 1 MiB; if a response would still exceed it, the oldest are dropped and counted |
| 4 | Errors | `not_found`: unknown or deleted id (session, job, approval, fact, scope). `forbidden`: policy or floor refusals only — **no M0 console method has one** (the console is an owner channel and the floor is allowed at the terminal). `conflict`: `approvals.decide` with a wrong hash (`reason: action_hash_mismatch`) or on a decided or expired approval (`reason: already_decided`, with `status`, `via`, `decidedAt`); a transition from `closed` (`reason: closed`); idempotency key reuse; `sinceSeq` out of range. A transition to the state already held (pause a paused job or session, `daemon.stop` when stopped, `daemon.start` when running) succeeds and changes nothing |
| 5 | `active` vs `idle` | `active`: a turn is running or the last activity (`updatedAt`) is under 30 min old; `idle`: no turn and 30 min without activity; a new message makes it `active`. Status alone can't show "finished a turn" or "waiting on an approval", so `SessionSummary` gains `turn`: `thinking` (a model call or tool is running), `waiting_approval` (the turn waits on an approval), `finished` (the last turn ended with its reply), `idle` (no turn since the session started, or the last one was cut off by a stop, kill or restart) |
| 6 | Job schedule | `schedule`: a 5-field cron string for a timed job, an RFC 3339 time for a follow-up; `timeZone`: an IANA name (`Asia/Singapore`); optional `endsAt`; `kind: timed \| followup` (the registry already stores both in one table) |
| 7 | When events fire | `session.updated`: created, status, `turn`, label, topic, outside-content mark; not per message (that's `session.message`) and not for an activity-only `updatedAt` change. `daemon.status`: at start, stop and start, `limited` on/off, an adapter connects, disconnects or errors; not for count changes (`sessions`, `approvalsPending`, `arrivedWhileStopped` are a snapshot, read with the method) |
| 8 | Idempotency keys | Kept in the registry for 24 h (not in memory), with the keyed hash of method and params and the outcome; stored in the same transaction as the change. The fingerprint key is generated once and persisted in the registry, never regenerated per start (today it is random per process, so every retry after a restart would be a `conflict`). Failed results are never replayed: `unavailable` and `internal` release the key so a retry runs again (today they would be replayed for 24 h). A repeat while the first is still running waits for it |
| 9 | Connections | `hello` within 5 s or `error bad_request` and close. At most 16 connections; the 17th gets `error {code:"unavailable"}` and is closed. No idle timeout after `hello` (followers stay open) |
| 10 | Limited start | `DaemonStatus.limited` is true only while an adapter lacks its secrets. A disconnected or failed adapter is reported per adapter (today `snapshot().limited` is true whenever any adapter isn't connected, so a Lark outage would read as a limited start) |
| 11 | Paused execution | An approved action runs only when its session isn't paused; until then the decision is recorded and `approval.ran` waits. A stop cancels every pending approval (journey d), so nothing approved waits for `daemon.start` |
| 12 | Lists | `sessions.list`, `jobs.list`, `approvals.list` and `memory.list` take `limit?` and `cursor?` and return `nextCursor?` while more remain; the cursor is opaque. Defaults: sessions 100 (max 500, newest `updatedAt` first), jobs 100 (max 500), approvals 50 (max 500, newest first), memory 100 (max 500) |
| 13 | Inbound queue | A durable queue in the registry for messages to a busy session (a turn running), a paused session, or any session while FUSHI is stopped (`arrived_while_stopped`). Delivered in arrival order; dropped when its session is killed; survives restarts. Built in T6 |

---

## 4. Methods and events

### Topics

| Topic | Carries |
|---|---|
| `sessions` | `session.updated` for every session |
| `session:<sessionId>` | `session.updated`, `session.message`, `session.delta` for that session, and `approval.*` it asked for |
| `approvals` | `approval.requested`, `approval.resolved`, `approval.ran` |
| `jobs` | `job.updated`, `job.ran` |
| `daemon` | `daemon.status` |

An event matching several of a connection's topics is sent once. **change**: today `topics` are event names.

### Methods (20: 7 exist, 8 change, 5 new)

| Method | Params | Result | Errors (own) | Key | Journeys | Status |
|---|---|---|---|---|---|---|
| `daemon.status` | — | `DaemonStatus` with `stopped` (replaces `paused`), + `stoppedAt?`, `stoppedBy?`, `arrivedWhileStopped`, `limited`, `adapters[].missingSecrets`, `adapters[].error?` | — | no | d, g, i | change |
| `daemon.stop` | — | `{status: DaemonStatus, effects {turnsInterrupted, toolsKilled, jobRunsInterrupted, sendsDropped, approvalsCancelled}}` | — | yes | d | new |
| `daemon.start` | — | `{status, arrived: [{chatId, count}]}` (the list itself goes to the owner's DM) | — | yes | d | new |
| `sessions.list` | `chatId?`, `profile?`, `status?`, + `limit?`, `cursor?` (default 12) | `{sessions, nextCursor?}` | — | no | e | change (closed sessions are kept, so an unbounded list would pass 1 MiB) |
| `sessions.show` | `sessionId`, `transcriptLimit?` | `{session: SessionDetail}` + `transcriptOmitted`, `inProgress? {entryId, text}` | `not_found` | no | a, c | change |
| `sessions.pause` | `sessionId` | `{session}` | `not_found`, `conflict` (closed) | yes | e | exists |
| `sessions.resume` | `sessionId` | `{session}` | `not_found`, `conflict` (closed) | yes | e | exists |
| `sessions.kill` | `sessionId` | `{session}` + `effects {queuedDropped, sendsBlocked, approvalsDenied}` | `not_found` | yes | e, h | change |
| `jobs.list` | + `limit?`, `cursor?` | `{jobs, nextCursor?}` (deleted left out) | — | no | c | change |
| `jobs.pause` | `jobId` | `{job}` | `not_found` | yes | c | exists |
| `jobs.resume` | `jobId` | `{job}` | `not_found` | yes | c | exists |
| `jobs.delete` | `jobId` | `{jobId, deleted:true}` | `not_found` | yes | c | exists |
| `approvals.list` | `status?`, + `approvalId?`, `kind?`, `limit?`, `cursor?` | `{approvals, nextCursor?}` | — | no | b, f | change (approvals are never deleted) |
| `approvals.decide` | `approvalId`, `actionHash`, `decision` | `{approval}` (returns before the action runs) | `not_found`, `conflict` (`action_hash_mismatch`, `already_decided`) | yes | b, f | exists |
| `memory.list` | `scope?` (`persona` \| `repo:<id>`; omit for all), `limit?`, `cursor?` | `{facts: [{scope, factId, title, updatedAt, bytes}], nextCursor?}` | `not_found` (scope) | no | f | new |
| `memory.show` | `factId`, `scope?` (default `persona`) | `{fact: {…, text}}` | `not_found` | no | f | new |
| `memory.forget` | `scope`, `factId` | `{scope, factId, forgottenAt}` | `not_found` | yes | f | new |
| `secrets.set` | `name`, `value` (redacted) | `{name, updatedAt}` (returns before any adapter starts) | — | yes | g | exists |
| `events.subscribe` | `topics: Topic[]`, `sinceSeq?` | `{topics, headSeq}` | `conflict` (`sinceSeq` out of range), `not_found` (session topic), `bad_request` (`sinceSeq` not on the first subscribe) | no | a, b, g, h | change |
| `events.unsubscribe` | `topics?: Topic[]` | `{topics}` | — | no | — | change |

### Events (9: 5 exist, 4 new)

| Event | Data | Topics | Durable | Journeys | Status |
|---|---|---|---|---|---|
| `session.updated` | `{session}` (`SessionSummary` + `turn`) | `sessions`, `session:<id>` | yes | a, b, e, h | exists |
| `session.message` | `{sessionId, entry: TranscriptEntry}` | `session:<id>` | yes | a, b, h | new |
| `session.delta` | `{sessionId, entryId, offset, text}` | `session:<id>` | no (`live`) | a | new |
| `approval.requested` | `{approval}` | `approvals`, `session:<id>` | yes | b, f | exists |
| `approval.resolved` | + `resolvedReason?` (`session killed`, `stopped`) | `approvals`, `session:<id>` | yes | b, d, e | exists |
| `approval.ran` | `{approvalId, sessionId, at, outcome: succeeded \| failed, error?}` | `approvals`, `session:<id>` | yes | b, e, f | new |
| `job.updated` | `{job}` (`status` may be `deleted`) | `jobs` | yes | c | new |
| `job.ran` | + `sessionId?`, `reason?` (`stopped`, `overlap`, `destination`), `error?` | `jobs` | yes | c, d | exists |
| `daemon.status` | `{status}` | `daemon` | yes | d, g, h | exists |

### Shape changes

| Shape | Change |
|---|---|
| `EventEnvelope` | `seq` optional, present on durable events only; new `live: true` on live events |
| `Topic` (new) | `sessions` \| `approvals` \| `jobs` \| `daemon` \| `session:<id>` |
| `SessionSummary` | + `turn` (`idle` \| `thinking` \| `waiting_approval` \| `finished`); `updatedAt` documented as last activity |
| `TranscriptEntry` | + `entryId`, `truncated?` |
| `SessionDetail` | + `transcriptOmitted`, `inProgress?` |
| `JobSummary` | + `kind`, `timeZone`, `endsAt?`, `lastRunSessionId?`; `status` + `deleted` (only in `job.updated`) |
| `Approval` | + `kind` (`risky_action` \| `beyond_group_profile` \| `brief` \| `memory_write`), `expiresAt`, `outsideContent`, `decidedVia?`, `resolvedReason?` (all already in the registry except `resolvedReason` and the `memory_write` kind). For `memory_write`, `action` holds the fact's text and its target memory, and `actionHash` is the sha256 of those two |
| `DaemonStatus` | `paused` renamed `stopped`; + `stoppedAt?`, `stoppedBy?`, `arrivedWhileStopped`, `limited`, `adapters[].missingSecrets`, `adapters[].error?` |
| List results | + `nextCursor?` |
| Error `details` | `reason` on `conflict`; `headSeq` next to `oldestSeq`; `lastSeq` on the slow-client close |

No v1 client has shipped, so these land in v1 before T2 is marked done rather than as additive changes.

---

## 5. Resolved questions

| # | Question | Decision (owner) |
|---|---|---|
| Q1 | The kill switch stopped "every send", fushid's own owner-DM messages included. Exempt them? | The kill switch is a **full stop**, like Ctrl+C, not a mute: running sessions are interrupted at once (Agent SDK interrupt, running tool commands killed), no new work starts (messages are recorded but not processed; no job runs; no new sessions), and replies waiting in the outbox are dropped, not held. Only fushid's own messages to the owner's DM still go out: stopped and started confirmations, alerts, approval cards. A start begins fresh. Renamed `fushi stop` / `fushi start`, `/fushi stop` / `/fushi start`, `daemon.stop` / `daemon.start` (journey d) |
| Q2 | On resume, what happens to sends held while paused? | Nothing is held: waiting replies are dropped at the stop. Messages that **arrived** while stopped are listed to the owner on start (a count per chat plus one line per message), and FUSHI handles only the ones the owner picks; nothing is answered automatically (journey d, steps 5–9) |
| Q3 | A `remember` after outside content needs the owner's confirmation, but approvals have no kind for it | A fourth approval kind, `memory_write`, next to `risky_action`, `beyond_group_profile` and `brief`. The card shows the fact and which memory it goes to; the hash covers the fact and target (there is no tool call to hash); fushid writes the memory on approval (journey f, steps 6–7) |

Also decided with this walkthrough: the defaults in section 3; the streaming rules in section 2 (`session.message` durable and replayable, `session.delta` live, coalesced at ~100 ms or a sentence end, never replayed, `sessions.show` after a reconnect; the slow-client cap closes the connection and the client resubscribes with `sinceSeq`); limited and adapter disconnected as separate states, and `secrets.set` returning once the secret is stored, with the adapter reported by events (journey g).

Choices made while applying these (proposed, not yet reviewed): a stop cancels pending approvals rather than keeping them for after the start; an arrived-while-stopped list left unanswered for 24 h is skipped; a `memory_write` doesn't pause the session that asked.

---

## 6. Changes to make in T2

**Schema (`protocol/v1.ts`)**
- [ ] `Topic` type; `events.subscribe` / `unsubscribe` take topics; `sinceSeq` only on the first subscribe
- [ ] `EventEnvelope`: optional `seq`, `live`; parser keeps live events from moving the resume point
- [ ] Events `session.message`, `session.delta`, `approval.ran`, `job.updated`; fields on `approval.resolved`, `job.ran`
- [ ] Shape changes in section 4, incl. `turn`, the `memory_write` approval kind and `DaemonStatus.stopped`; methods `daemon.stop`, `daemon.start` (with `effects` and `arrived`), `memory.list`, `memory.show`, `memory.forget`; `limit` and `cursor` with `nextCursor` on the four list methods (default 12); `approvalId` and `kind` filters; `effects` on `sessions.kill`
- [ ] Each method's `errors` filled from default 4; `conflict` details with `reason`

**Server (`src/core/protocol/server.ts`)**
- [ ] Socket at `~/.fushi/run/fushid.sock`: create folder 0700 and socket 0600, refuse a looser folder, remove a stale socket
- [ ] 5 s hello timeout; 16-connection cap
- [ ] Fan-out by topic, one copy per connection; response → replay → live order; per-connection queue cap (1,000 events / 1 MiB), deltas dropped first, close with `lastSeq`
- [ ] Delta coalescer (100 ms or sentence end, 4 KiB), only for subscribed sessions
- [ ] `IdempotencyStore` backed by the registry; never replay `unavailable` / `internal`; in-flight repeats wait

**Registry (`src/core/registry`)**
- [ ] Migration: `idempotency_keys` (key, fingerprint, outcome, created_at), pruned after 24 h; approvals `resolved_reason` and the `memory_write` kind. (The durable inbound queue is T6.)
- [ ] `eventsSince`: ahead of head → the same `conflict` as too old, with `headSeq`
- [ ] Fingerprint key generated once and persisted in the registry, never regenerated per start
- [ ] Append events in the same transaction as the state change

**Lifecycle and secrets**
- [ ] `limited` = some adapter missing secrets; per-adapter connected and error, with a disconnect callback that emits `daemon.status`
- [ ] `secrets.set` returns after the atomic file write (0700 / 0600); `secretsChanged()` runs after it, not awaited by the handler (today it awaits `adapter.start()`)
- [ ] `daemon.stop` / `daemon.start` handlers: set the stop flag and report it; the effects behind them (interrupts, kills, outbox drops, approval cancels, skipped slots, the arrived-while-stopped list) are wired in T7, T9, T10, T13 and T18

**Docs**
- [ ] Replace "Unspecified" in `tools/gen-protocol.ts` with section 3; update its Status paragraph and the streaming rules in the Events overview
- [ ] `pnpm gen:protocol`; regenerated `docs/protocol/v1.md` and `protocol/v1.schema.json` in the same change
- [x] T2 row in `docs/m0/tasks.md`: method list and acceptance from section 4
