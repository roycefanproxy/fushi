# Replies walkthrough

Status: **T9 built offline (2026-11-12)**, per this walkthrough. It made T9 (reply checks and outbox) complete before code: journeys first, then the contract of the reply path, the outbox, the defaults, the gaps and the build list. Parts owned by other tasks are marked with their task (T10 approval cards, T13 scheduler, T16 clean shutdown, T18 owner commands, T19 metrics).

Sources: design Part A "The fixed group profile", §4 (message composition, forms, streaming, voice, talking privately about another chat), §8 (controls, code access and disclosure), §9 (deterministic enforcement), §14 (stopping, kill switch), §15 (clean shutdown, restart); tasks T6, T7, T9, T10, T13, T19; [the sessions walkthrough](sessions.md) §1 journeys a, d, i, j and §4; code `src/core/adapter/{contract,forms,stream,membership,owner}.ts`, `src/core/sessions/{manager,tools,guard,console}.ts`, `src/core/routing/{router,model}.ts`, `src/core/killswitch/index.ts`, `src/core/registry/migrations.ts` (the v1 `outbox` table), `src/daemon/compose.ts`, `src/adapters/lark/adapter.ts` (`uuid` from the idempotency key).

**Notation.** As in the sessions walkthrough: `E1` an episode, `S1` a session, `o12` an outbox row, `K` its idempotency key. `#` a durable protocol event.

| Component | Meaning |
|---|---|
| Tool | fushid's `reply` and `post_to_group` tools (`mcp__fushi__…`), `src/core/sessions/tools.ts` |
| Path | the reply path, one `TurnOut` per turn (`src/core/replychecks/path.ts`): composition limits, forms, the reply checks, rewrites |
| Checks | `src/core/replychecks/checks.ts`: code block, overlap, person-identifying patterns, known secret values |
| Reads | `src/core/replychecks/reads.ts`: hashes of the lines the session read, from `PostToolUse` (subagents included), in `session_reads` |
| Outbox | `src/core/replychecks/outbox.ts`: one row per send, idempotency key, at-most-once claim, the stop flag, drops, the restart resend |
| ChatOut | `src/core/adapter/membership.ts`: the form fallback and the membership check before every send and edit |
| Refresh | `src/core/routing/refresh.ts`: the episode label and summary after each completed turn |

Outbox `status`: `pending` (waiting: the gap, an adapter call not started), `sending` (claimed; the adapter call started), `sent`, `blocked` (the membership check refused), `failed` (the adapter refused or errored), `dropped` (a stop, a kill, staleness). Origin: `session`, `fushid` (the router's asks and acks, a session's error line, fallback notes), `owner_notice` (fushid's own owner-DM messages: confirmations, the controls card, approval cards, alerts, the arrived-while-away list).

---

## 1. Journeys

### a. An owner-DM answer streamed as beats

| # | Actor | Message | Component | State change | Events | User sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM: "why are checkout errors up in region A?" | Route → Sess | S1 owner, `TurnOut` style `conversational` (limit 3), dial relaxed | `#session.message` user | 👀 |
| 2 | model | `reply {text: "Checking region A's error rate and top log patterns."}` | Tool → Path | slot 1 of 3; no content checks in the owner's DM | — | — |
| 3 | fushid | — | Outbox | `o1` `pending` (origin session, S1, E1, K1 random); claim: stop flag off, S1 not stopped → `sending`; ChatOut: DM peer is the owner → adapter `send(…, {idempotencyKey: K1})` (Lark `uuid`) → `sent`, `sent_ref` | `#session.message` tool | beat 1 |
| 4 | model | `reply` streams: `content_block_start` → `input_json_delta` of `text` | Sess → Path | `liveStart()` reserves slot 2 (none left → no live text, the final text goes out at the call's end) | `live session.delta` | — |
| 5 | fushid | first delta | LiveText → Outbox | `o2` sent at once (1.5 s after `o1`: the gap); later deltas are edits every 1.5 s, each counted on `o2` (`edits`, cap from the adapter: 20 on Lark) | — | the answer forms in place |
| 6 | model | `reply` call ends with the full text | Path | the streamed slot finishes: last edit = the final text; no second message | — | final answer |
| 7 | model | `reply {text: "Want me to draft a fix brief?"}` | Path, Outbox | slot 3, `o3` waits for the gap (`pending`), then sent | — | beat 3 |
| 8 | model | `reply {text: "One more thing…"}` | Path | past the limit: checked, then held (not refused, owner decision 2026-11-17): "held: you've used this turn's 3 messages; your latest message goes out when the turn ends"; a newer one replaces it | — | — |
| 9 | model | `reply {edit: "last", text: "Want me to draft a fix brief? It would add a retry on 503."}` | Path | a message is held past the limit, so `last` is that one: it replaces the held message (with none held, `o3`'s message is edited in place, not counted) | — | — |
| 10 | model | `reply {form: "sticker", sticker: "lark:st_thumbs"}` | Path | allowed (owner's DM, dial relaxed, voice on, sticker known); held until the turn ends | — | — |
| 11 | CLI | `result` `success` | Sess → Path `end("ok")` | the message held past the limit goes out once (audit `reply.held` `sent`), then the held sticker (not the turn's only message, so allowed); `turn: finished`; Refresh scheduled for E1 | `#session.updated` | the held message, 🙂 sticker |
| 12 | fushid | 20 s later | Refresh | haiku through the router's mechanism (no parked spare) → `{label, summary}` → `episodes.label`, `episodes.summary` | — | — |
| 11′ | alt | `result` error | Path `end("error")` | the held message still goes out (it passed its checks; the result isn't lost to a later failure); the held sticker is dropped; one fushid line "I hit an error and stopped here." (origin fushid) | — | the held message, the line, no sticker |
| 11″ | alt | the time limit | Path `interrupt({keepHeld})`, `end("interrupted")` | the card collapses, the held message goes out once, then fushid's "Stopped: time limit."; the sticker is dropped | — | the held message, the line |
| 11‴ | alt | the owner's stop (Stop, `/fushi stop`), a kill or close, FUSHI's stop or shutdown | Path `interrupt()`, `end("interrupted")` | nothing more is sent: the held message and sticker are dropped (audit `reply.held` `dropped`) | — | — |

### b. A group reply with a code block → blocked → rewrite

| # | Actor | Message | Component | State change | Events | User sees |
|---|---|---|---|---|---|---|
| 1 | teammate | "@FUSHI why does checkout retry twice?" in team group G (`mention`) | Route → Sess | S5 group profile, style `compact` (limit 2), dial light, no live text | — | 👀 |
| 2 | model | `mcp__fushi__code_read {repo, path: "pay/retry.go", ref: a1b2c3}` | Guard → Runner; `PostToolUse` → Reads | every output line of ≥ 8 chars (trimmed, whitespace collapsed) hashed into `session_reads` (S5) | — | — |
| 3 | model | `reply {text: "It retries in `doPay`:\n```go\nfor i := 0; i < 2; i++ {…}\n```"}` | Path → Checks | `code_block`: blocked, rewrite 1 of 2; nothing sent, no outbox row; audit `reply.blocked` (check, line, no text) | — | — |
| 4 | Tool | result `isError`: "not sent: blocked (code block at line 2): group replies carry no code. Rewrite it as prose with file:line links or generalized pseudo-code, then call reply again (rewrite 1 of 2)." | — | — | — | — |
| 5 | model | `reply {text: "It retries twice because…\nfor i := 0; i < maxRetry; i++ {\nif err := pay(ctx, req); err == nil {\nreturn nil"}` | Checks | `overlap`: 3 consecutive lines (each ≥ 8 chars) match lines S5 read → blocked, rewrite 2 of 2 | — | — |
| 6 | model | `reply {text: "It retries up to twice on a 503 (pay/retry.go:41, at a1b2c3): each attempt waits 200 ms more than the last."}` | Checks → Outbox | passes; `o7` quote-replies the asker and mentions them; membership check (5 s cache) → sent | `#session.message` tool | one answer |
| 5′ | alt | a third blocked attempt | Path | no more rewrites: fushid sends the fallback note "I can't post my answer here as written (it kept quoting code). Ask the owner if you need the details." to the asker (origin fushid, doesn't count); the tool says "blocked 3 times; a fallback note went to the asker; don't reply again this turn"; any later `reply` in the turn is refused | — | the note |
| 7 | model | later in the turn `reply {edit: "last", text: "…```sql …```"}` | Checks | an edit of a group message is checked like a new one → blocked (counts as a rewrite) | — | the old text stays |

### c. A group reply with a user-level identifier → blocked

| # | Actor | Message | Component | State change | Events | User sees |
|---|---|---|---|---|---|---|
| 1 | model (S5) | `reply {text: "The failures are for user 7301234567890123 and bob@corp.example"}` | Checks | `identifier`: "a long numeric ID (user, account or conversation ID) at line 1" (first hit only; never echoed to the audit) → blocked, rewrite 1 of 2 | — | — |
| 2 | model | `reply {text: "The failures cluster on one account; the owner can look it up."}` | Checks → Outbox | passes; sent | — | the answer |
| 1′ | alt | the text holds a known secret value (any loaded secret of ≥ 6 chars) | Checks | `secret`: "it holds a known secret value: remove it" (the value never in the reason or the audit) | — | — |

Patterns: built in (emails, international phone numbers, runs of 11+ digits, internal IDs with an adapter prefix such as `lark:ou_…`), plus the persona config's `replies.identifierPatterns` (named regexes; the place packs' policy patterns load into, T8 packs). The same set guards DM→group posts.

### d. The membership check fails before a send

| # | Actor | Message | Component | State change | Events | User sees |
|---|---|---|---|---|---|---|
| 1 | — | someone from another company joins G | Adapter | `members_added` → owner-DM notice (T5); membership cache cleared | — | owner: notice |
| 2 | model (S5) | `reply {text: "…"}` | Checks pass → Outbox → ChatOut | `o8` claimed `sending`; `checkBeforeSend`: `outside-members` → `o8` `blocked`, reason recorded; audit `chat.send refused` | — | nothing in G |
| 3 | Tool | "not sent: outside-members (the chat's audience changed; nothing was posted)" | — | not a rewrite: the content was fine | — | — |
| 2′ | alt | the member lookup times out | ChatOut | `membership-check-failed: …` → `blocked`; nothing sent | — | — |
| 2″ | alt | G left the allowlist / the bot was removed | ChatOut | `chat-not-allowlisted` / `bot-not-member` → `blocked` | — | — |

### e. DM→group post on the owner's instruction

| # | Actor | Message | Component | State change | Events | User sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM, in S1 (owner session that read code and logs): "post the conclusion in the oncall group" | Route → S1 | the turn's sender is the owner (the release) | — | — |
| 2 | model | `post_to_group {group: "Payments oncall", text: "Checkout 5xx in region A came from the 10:02 deploy; rolled back at 10:40. Details: <dashboard link>"}` | Tool → Path | owner session, the turn's last message is the owner's (not an alert, not outside text); `group` resolved by internal ID, or exact display name where fushid knows one (G10), among allowlisted groups | — | — |
| 3 | fushid | — | Checks | code block, overlap against S1's reads, person-identifying patterns, known secrets: pass | — | — |
| 4 | fushid | — | Outbox → ChatOut | `o9` (origin session, S1, chat = the group); membership check → sent | — | the post in the group |
| 5 | fushid | — | Path | owner-DM line (origin fushid, doesn't count): `Posted to "Payments oncall": "Checkout 5xx in region A came from…"` | — | the line |
| 2‴ | alt | a card: `post_to_group {group, title, summary, sections: [{title, body}…]}` (no `text`) | Tool → Path | `postMessage`: a `details` card, at most 10 sections and 3,000 characters in all, refused (never cut) past that; every field goes through the checks and link stripping (`textFields`); sent as `details`; the DM gets `Posted to "Payments oncall":` and then the same card (origin fushid), so the owner sees exactly what went out. No buttons, images or card JSON | — | the card in the group; the line and the card in the DM |
| 3′ | alt | the text holds `user 7301234567890123` | Checks | blocked; the tool returns the reason (rewrite 1 of 2); after 2 rewrites the owner gets `Not posted to "Payments oncall": it kept holding a person-identifying value.` | — | the line |
| 2′ | alt | the turn came from an alert or forwarded outside text only, or the session isn't an owner session | Path | refused: "post to a group only on the owner's own instruction" | — | — |
| 2″ | alt | the group isn't allowlisted or unknown | Path | refused with the allowlisted groups' names | — | — |

### f. The kill switch during a send

| # | Actor | Message | Component | State change | Events | User sees |
|---|---|---|---|---|---|---|
| 1 | S5 | `o10` `pending`, waiting out the 1.5 s gap | Outbox | — | — | — |
| 2 | owner | `/fushi stop all` | KillSwitch, one transaction | flag on; `StopHooks.dropSends`: every `pending` row not `owner_notice` → `dropped` (`stopped`), counted in `sendsDropped`; approvals cancelled; turns interrupted | `#daemon.status` | — |
| 3 | fushid | the gap timer fires | Outbox claim | `o10` is `dropped` → not sent; the tool returns "not sent: FUSHI is stopped" (the turn is being interrupted anyway) | — | nothing in G |
| 4 | fushid | the owner's DM live answer | LiveText | its last edit "Stopped." is fushid's own (exempt); other edits while stopped are refused | — | "Stopped." |
| 5 | fushid | confirmation, controls card edit | Outbox (`owner_notice`) | the claim skips the stop flag for owner notices → sent | — | the card |
| 6 | — | a `sending` row (adapter call in flight) at the stop | Outbox | can't be recalled; it finishes `sent` or `failed` | — | — |
| 2′ | alt | a per-session stop of S5 | Sess `stop` transaction | S5's `pending` rows → `dropped` (`session stopped`, `sendsDropped`); the claim also refuses any row of a stopped or closed session | — | — |

### g. Restart with unsent outbox rows

| # | Actor | Message | Component | State change | Events | User sees |
|---|---|---|---|---|---|---|
| 1 | — | clean shutdown (T16) with `o11` `pending` (09:59:58) | Outbox `close()` | deliveries after `close()` leave rows `pending`; nothing marked failed because the adapter went away | — | — |
| 2 | — | crash with `o12` `sending` (Lark may or may not have it) | — | — | — | — |
| 3 | launchd | start at 10:20; the adapter connects | Outbox `resumeAtStart()` (once per process) | `o11`, `o12` under 1 h old → claimed again and sent with the **same key**: Lark's `uuid` dedup returns the first post for `o12` if it landed, so nothing posts twice | — | the late replies, once |
| 4 | — | a row from 08:50 | Outbox | `dropped` (`stale`), audit `outbox.dropped`; one owner-DM line "1 reply older than an hour wasn't sent after the restart." | — | owner: the line |
| 3′ | alt | FUSHI was stopped at the restart | Outbox | every waiting row not `owner_notice` → `dropped` (`stopped`); fresh owner notices are still sent | — | — |
| 5 | — | `sent`, `blocked`, `failed`, `dropped` rows | — | never resent | — | — |
| 6 | — | fushid's own line at start, before the adapter's first connection (an upgrade's report) | Outbox → ChatOut | the adapter isn't running yet: the row stays `pending` and goes out at 3; audit `chat.send` **held** (reason `adapter-not-running: waits for the chat connection`), not `refused`, since it isn't lost | — | the line, once connected |

---

## 2. Reply path contract

```ts
// src/core/replychecks/path.ts
type ChatStyle = "conversational" | "compact";              // the owner's DM (and coding) | groups
interface TurnInfo { sessionId; episodeId; chatId; profile; chatKind: "dm" | "group"; dial: Dial;
  voiceOff: boolean; replyTo?: string; asker?: string; askerIsOwner: boolean; alert: boolean; question: boolean }
class ReplyPath { turn(info: TurnInfo): TurnOut }
class TurnOut {
  reply(req: ReplyRequest): Promise<ReplyOutcome>;          // the `reply` tool
  post(req: PostRequest): Promise<ReplyOutcome>;  // `post_to_group`, owner sessions: `text`, or a card (`title`, `summary`, `sections`)
  liveStart(): boolean;                                       // a slot for DM live text, or no live text
  liveTarget(): LiveTextTarget;                               // LiveText's send/edit through the outbox
  line(text: string): Promise<void>;                          // fushid's own line in the session's chat
  end(outcome: "ok" | "error" | "interrupted", finalText?): Promise<void>; // held stickers; the no-reply fallback
}
type ReplyRequest = { form?: string; text?: string; edit?: string; title?: string;
  sections?: { title: string; body: string }[]; emoji?: string; on?: string; sticker?: string };
```

| Step | Rule |
|---|---|
| 1. Turn state | refused when the turn is over, interrupted, the session stopped or FUSHI stopped (the outbox checks again at its claim) |
| 2. Form | `text` (default), `details`, `react`, `sticker`; `edit` with `text`/`details`. A session's `approval`, `controls`, `status`, `setup`, `check` or `ack` is refused: "approvals are cards only fushid makes" / "acks and the status card are fushid's" |
| 3. Dial | `react`: voice off → refused; serious → `agree`, `thanks` only; at most 2 a turn in the DM, 1 in a group. `sticker`: owner's DM only (never a group, team or oncall), never serious or voice off, at most 1 a turn, held until the turn ends `ok`; dropped on an error or interrupt, and when it would be the turn's only message in answer to a question |
| 4. Limit | new `text`/`details`/`sticker` messages: 3 a turn in the DM, 2 in a group, one more per follow-up read (at most 5 and 3), 8 in a coding turn; past it, in the owner's DM and coding sessions, a `text`/`details` message is checked and held, the newest replacing an earlier one, and sent once when the turn ends (ok, an error or the time limit; dropped on the owner's stop, a kill or close, FUSHI's stop or shutdown), as is an edit that would go out as a new message; a group is still refused with "edit your last message instead"; a job run is still refused (its replies are held for the scheduler anyway); a sticker is refused; edits, reactions, fushid's lines and fallback notes don't count |
| 5. Edit | the target (`"last"` or a message ID) must be a `sent` outbox row of this session's episode, same form; at most the adapter's `maxEdits` per message (live edits included) |
| 6. Checks | groups (new message and every edit) and DM→group posts: code block, overlap, identifiers, secrets, over every text field (`textFields` in `src/core/replychecks/fields.ts`: a `details` card's title, summary and sections too); the owner's DM: none (the owner is entitled to all of it) |
| 6′. Markup | everywhere: the adapter escapes the session's text where it puts it into a message, never strips it (`src/adapters/lark/escape.ts`). No tag opens (`<at id=all>`, `<a href>`, `<link>`, `<number_tag>`, `<local_datetime>`, `<font>`, `<person>`), no image renders from a key (`![x](key)`), and a markdown link whose target isn't http(s) (`tel://`) shows as text; `[text](https://…)` stays a link. Only fushid's own `mention` list becomes mentions, and never `all` |
| 7. Blocked | the reason names the check and the line and says what to do; rewrites 1 and 2 go back to the session; the third block sends the fallback note (group: to the asker; post: an owner-DM line) and ends replying for the turn |
| 8. Send | through the outbox: groups quote-reply the turn's message and mention the asker (not an alert source); the DM plain; the gap before each new session message |

## 3. Outbox contract

| Call | Does |
|---|---|
| `send(target, message, {origin, sessionId?, episodeId?, gapMs?})` | inserts a `pending` row with a fresh key; waits the gap (session messages, per chat); claims it (`UPDATE … SET status='sending' WHERE status='pending'` plus the stop flag unless `owner_notice`, and the session's status); `ChatOut.send` with `idempotencyKey`; records `sent` (`sent_ref`, `sent_chat`), `blocked` (a membership refusal) or `failed`. Before the adapter's first connection the row stays `pending` instead: ChatOut is told the outbox holds it (`holdWhenDown`) and audits `chat.send` `held`, not `refused` |
| `edit(chatId, messageId, message, {origin, dmWith?})` | refused while stopped unless `owner_notice` or fushid's own "Stopped."; counts the edit on the row that sent the message; `ChatOut.edit` |
| `dropPending(reason, filter?)` | `pending` rows → `dropped`; the kill switch (all but `owner_notice`) and the session stop and kill (that session's) |
| `resumeAtStart()` | once, at the adapter's first connection: `pending`/`sending` rows: stopped → `dropped` unless `owner_notice`; 1 h or older → `dropped` `stale` (audit; one owner-DM line); else sent again with the same key |
| `close()` | clean shutdown: later deliveries leave their rows `pending` |

Registry migration 9: the unused v1 `outbox` is recreated with `origin`, `episode_id`, `target`, `sent_chat`, `edits`, statuses `pending`, `sending`, `sent`, `blocked`, `failed`, `dropped`; `session_reads (session_id, line_hash)`.

---

## 4. Resolved defaults

| # | Point | Default | Reason |
|---|---|---|---|
| 1 | Overlap rule | block any code block Lark would show: a fence (``` or ~~~) at a line's start or after quote and list markers (`> ```, `- ````), or a line indented by four spaces or a tab that isn't a nested list item; or N = 3 consecutive reply lines, each ≥ 8 chars after trimming and collapsing whitespace (quote and list markers and wrapping backticks stripped), whose hashes are among the lines the session read; shorter and blank lines neither count nor break a run | the owner's brief; braces and blank lines can't split a quote |
| 2 | What counts as read | output lines (≥ 8 chars) of `Read`, `Grep`, `Bash`, `Agent` and manifest tools of data class `code`, from `PostToolUse` (subagents too); 50,000 hashes per session, persisted (`session_reads`) | code is what must not leak; metric and log aggregates are what group replies are for |
| 3 | Person-identifying patterns | emails; international phone numbers (`+` and 8–15 digits); runs of 11+ digits (user, account, conversation IDs, bare mobile numbers); internal IDs with an adapter prefix; plus `replies.identifierPatterns` | the design's list (§4 Talking privately, §8); dates and times don't match |
| 4 | Known secrets | every loaded secret value of 6+ characters, exact substring | the same rule `remember` uses |
| 5 | Where content checks run | group replies and every edit of one; DM→group posts; never the owner's DM | §8; the owner's DM is the most privileged audience |
| 6 | Messages per turn | 3 in the owner's DM (`conversational`), 2 in groups (`compact`); stickers count, reactions and edits don't | design §4 Message composition |
| 7 | Minimum gap | 1.5 s between a session's messages in one chat (`replies.minGapMs`), in the outbox | "a second or two" |
| 8 | Corrections | only as edits (`reply {edit}`), of a message this session's episode sent; past the limit `edit: "last"` replaces the held message | design §4; content detection of "corrections" would be guesswork |
| 9 | Stickers | owner's DM only, never serious, voice off or after an error; ≤ 1 a turn; held to the turn's end; not as the only reply to a question | the owner's brief ("blocked in groups and oncall") |
| 10 | Reactions | DM ≤ 2, group ≤ 1 a turn; serious: `agree` (👍) and `thanks` (🙏) only; voice off: none (fushid's `ack` only) | design §4 Voice |
| 11 | Approvals | always cards, made only by fushid (T10); a session's `reply` can't carry one | design §4 Message forms |
| 12 | Rewrites | at most 2 per turn (and per post), then a fallback note: in a group to the asker, for a post to the owner | the owner's brief; a loop must end |
| 13 | Idempotency key | a random UUID per row, the adapter's `uuid` (Lark: ≤ 50 chars, hashed if longer) | at-most-once on the platform across a resend |
| 14 | At-most-once | the claim (`pending` → `sending`) runs once per row; no automatic retry after `failed`; only a restart resends a `sending` row, with the same key | a duplicate post is worse than a missing one |
| 15 | Restart window | under 1 h: resent; 1 h or older: dropped `stale`, audited, one owner-DM line with the count | design §15 Clean shutdown; Lark's `uuid` dedup window is an hour |
| 16 | While stopped | the outbox sends only `owner_notice` rows; waiting rows of every other origin are dropped in the stop's transaction | design §14 Kill switch |
| 17 | Owner notices | OwnerDm (confirmations, approval cards, alerts, the arrived-while-away list) and the controls card's edits | design §14 "Still goes out" |
| 18 | Label and summary | after each completed turn, 20 s debounce per episode (coalesced), one call at a time, haiku through the router's `SdkRouteModel` without a parked spare, 10 s timeout, JSON `{label ≤ 60, summary ≤ 400}`; on any failure the summary becomes the turn's last reply (≤ 400 chars) and the label stays | the router reads both; it must never slow a reply |
| 19 | Router messages | asks, "Closed: …" and the 👀 acks go through the outbox (origin `fushid`) and the membership check, not the content checks | their text comes from the same chat's own words |
| 20 | Blocked replies | audited (`reply.blocked`: check, line, rewrite number; never the text); no owner notice per block (T19's weekly report counts them) | the success check's "blocked replies listed" |

## 5. Gaps

| # | Found | Where | Resolution |
|---|---|---|---|
| G1 | The design's `light` dial lets stickers into team groups at a lower rate; the owner's brief blocks stickers in all groups | §4 Message forms, Voice | groups never get stickers; design change (sessions walkthrough §9 item 14) |
| G2 | A message streamed live in the DM can't be taken back when it turns out to be over the limit | §4 Streaming | live text starts only when a slot is free (`liveStart`); otherwise the final text goes out at the call's end |
| G3 | Live text starts from `reply`'s `text` key; if the model writes `edit` or a non-text `form` after `text`, the streamed message stands as a new beat | SDK | the tool schema lists `form` and `edit` first; verify the key order live |
| G4 | A `sending` row resent after a crash is at-most-once only through Lark's `uuid` dedup (documented: one hour) | §15 | the 1 h window matches; verify live |
| G5 | Router asks and "Closed: …" in groups skip the content checks | §4 Routing | default 19 |
| G6 | Text-edit cap on Lark | adapter declares 20 | counted per message on the row; verify live |
| G7 | "Never as the only reply to a real question" for stickers | §4 Message forms | a question is a turn message ending in `?`; best effort |
| G8 | `post_to_group` doesn't exist yet in the owner profile | §4 Talking privately | added to the owner's fushid tools |
| G9 | The design's "showing what was posted" | §4 Talking privately | fushid's own owner-DM line after every post or final block |
| G10 | fushid knows allowlisted groups by internal ID and kind only (the ACL has no names; adapter metadata isn't cached) | §4 Talking privately | `post_to_group` takes the ID, or an exact name where one is known; a refusal lists the allowlisted IDs with their kind. Names come with topics (T11) or a metadata cache |

No owner question: every point above has a default.

## 6. Checklist (T9)

- [x] Registry migration 9: `outbox` recreated, `session_reads`
- [x] Checks: code block, overlap, identifiers, secrets; reasons a session can act on
- [x] Reads from `PostToolUse`, persisted and capped
- [x] Reply path: limits per style, gap, edits, forms by dial and voice, held stickers, approvals refused, rewrites and the fallback note, the no-reply fallback beat and error lines through it, DM live text through it
- [x] `post_to_group` with the DM→group checks and the owner-DM line
- [x] `post_to_group` cards (`title`, `summary`, `sections`): checks over every field, the 3,000-character cap, the card's copy in the DM, the knowledge hold over every field
- [x] Outbox: rows, keys to the adapter, claim with the stop flag, drops on stop and kill, `owner_notice` exempt, restart resend under 1 h, close at shutdown; the fake adapter dedups by key like Lark
- [x] Episode label and summary refresh, coalesced, never blocking
- [x] Wired in `src/daemon/compose.ts`; `StopHooks.dropSends` filled
- [ ] Verify live: Lark's text-edit cap (20 declared), the `uuid` dedup window, `reply`'s partial-JSON key order, FUSHI's reaction names (T6), haiku's `structured_output` for the summary schema
