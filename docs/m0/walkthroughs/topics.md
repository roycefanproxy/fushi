# Topics walkthrough

Status: **T11 built offline (2026-11-14)**, per this walkthrough; the owner decided Q1–Q11 on 2026-11-13 (§4). It makes T11 (minimal topics) complete before code: journeys first, then the topic contract (kinds, linking, relations and merges, the lifecycle, the log's data model, the tools, who reads and writes what, the audit), the defaults, the gaps and decisions, the build list mapped to T11's acceptance, and the design changes. Parts owned by other tasks are marked with their task (T12 coding sessions, T13 scheduler, T14 knowledge library and the pack policy, T15 `fushi` console, T18 owner commands).

Sources: design §5 Topics, §4 (Routing inside a chat, Talking privately about another chat, Registry and lifecycle), §10 Handoff to coding, §11 Knowledge, glossary (Topic, Episode, Knowledge, Memory, Outside content); tasks T6, T11, T12, T14 (the pack's `policy.yaml`: per-alert-source extraction and incident keys), T18; the owner's real alert cards (their exact formats stay in `docs/internal/`); the [sessions](sessions.md) (journeys e, k; §9 items 4, 10, 20, 22, 23, 24), [approvals](approvals.md) (journey c) and [owner commands](owner-commands.md) walkthroughs; code `src/core/routing/{router,anchors,chat,context,model}.ts`, `src/core/registry/{migrations,routing}.ts` (tables `topics`, `topic_chats`, `topic_log`, `episodes`, `episode_anchors`), `src/core/sessions/{tools,profiles,prompt,card,manager}.ts`, `src/core/approvals/{brief,desk}.ts`, `src/core/commands/` (T18, built), `src/core/adapter/{intake,cards,chatlog}.ts` (cards read as text; `contentType: "shared_chat"` with `sharedChat {chatId, name?}`), `src/core/acl/decide.ts` (alert sources' messages are data in any mode but `post_only`), `src/core/topics/index.ts` (the stub).

**Notation.** `DM` the owner's DM; `O` "Payments oncall" (oncall, `active`), `W` "Checkout war room" (oncall, `mention`), `G` "Checkout team" (team, `mention`), `R` "Release notes" (`post_only`), `A` "P0 alarms" (oncall, `active`, where the alarm bot posts), `X` an incident war room the alarm bot shares into A, named after the alert rule; `E7` an episode, `S7` its session; topics `T3` (an incident) and `P1` (a project), each kind its own sequence (the incident numbers here skip the task numbers this page mentions); `e12` a topic log entry; `#` a durable protocol event. Times are the Mac's local time.

| Component | Meaning |
|---|---|
| Route | the router (T6, `src/core/routing/router.ts`): one chat at a time, never another chat's episode |
| Linker | new, `src/core/topics/linker.ts`: **the only code that creates a topic, links a chat, merges or relates**; no model decides any of it |
| Store | new, `src/core/topics/store.ts`: topics, their keys, chats, relations, merges and the append-only log, the read filter |
| Policy | the port `TopicPolicy` (`src/core/topics/policy.ts`): `idAnchors(text)` and `alertKeys(event)` from the pack's per-alert-source extraction (T14 `policy.yaml`); a declared-patterns implementation until T14's plugs in |
| Cards | the topic cards in the owner's DM (card purpose `topic`): link and topic suggestions, Merge or Relate, the idle nudge, the delete confirmation |
| Tools | the session tools `topic_read`, `topic_add`, `suggest_topic`, `suggest_topic_link`, and the owner's `topics_list`, `topic_link`, `topic_unlink`, `topic_relate` (`src/core/sessions/tools.ts`) |
| Checks | the reply checks (T9) and the DM→group checks, run on every entry written for groups |
| Cmd | the owner-command handler (T18): `/fushi topics …`; the DM's topic lines ("archive T3", "not related" quoting a notice) are taken by the Linker before routing, no model |
| OwnerDm | `src/core/adapter/owner.ts`: fushid's notices and cards to the owner |

---

## 1. Journeys

### a. A busy conversation in one chat stays chat

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM 10:02 "ping" | Route: `chatSignal` → `chat` | chat episode E1 (no label) | audit `routing chat` | "here 👋" |
| 2 | owner | 10:03 "why are checkout 5xx up in region A?" | Route: no labelled candidate → `new_empty`, E1 continues | S1 runs metrics, logs, `git log` | `#session.message` | the answer; no "topic", no "following up" |
| 3 | owner | 10:09 "is it the 09:50 deploy?" | Route → E1 | — | — | the answer |
| 4 | owner | 10:15 "https://code.example.com/pay/checkout/-/merge_requests/1234 does this touch the retry path?" | Route: anchor `mr:code.example.com/pay/checkout/1234`; Linker: the DM never creates (Q1), no topic holds it → nothing; Route → E1 | anchor on E1 | — | the answer |
| 5 | owner | 10:22 "trace 4bf92f3577b34da6 shows the timeout" | as 4, anchor `trace:…` (a pack pattern) | anchor on E1 | — | the answer |
| 6 | owner | 10:40 "keep track of this" | Route: `track` (T6) → E1 promoted to work, label "why are checkout 5xx up in region A" | episode only; **no topic** (no word "topic") | audit `episode.promoted explicit` | "Will do." |
| 7 | owner | 10:41–11:30: 40 more messages, 25 tool calls, two more MR links, "ok fix it" (a brief, T12) | Route → E1 every time | E1 has 4 anchors, a brief; `topics` still empty | `#approval.requested` | answers, the brief |
| 8 | owner | 11:31 "thanks!" | Route: `chat` | a new chat episode E2 | — | "anytime" |

The same in a group. O, 09:58–11:00: the alert bot posts "[P2] checkout 5xx > 2% region A (ALR-88123)", six people post 30 messages, Carol says "we roll back 1234", someone pastes the MR link. Route keeps all of it in E7. S7 calls `topic_add`; it is refused: "This conversation has no topic. That is normal; don't mention topics." No topic, nothing in the DM. **Nothing in one chat creates a topic: not its length, its IDs, its tools, its labels, its brief, or "keep track of this".**

### b. The same alert ID in a second group

This alert source puts a short ID in its text. The owner's real alarm cards carry none: journey c links them by the pack's incident key and by the war room the alarm bot shares.

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | alert bot | O 09:58 "[P2] checkout 5xx > 2% region A (ALR-88123)" | Route: `alert_new` | E7, anchor `alert:ALR-88123`; one group → no topic | audit | O: 👀 on the alert |
| 2 | Bob | W 10:20 "@FUSHI is ALR-88123 related to the 09:50 deploy?" | Linker, before Route: `alert:ALR-88123` is an anchor of open E7 in O, another allowlisted group; no topic holds it; cap not reached | **T3** "ALR-88123" (incident, `created_via: key`, key `alert:ALR-88123`); O and W linked; E7 and S7 get `topic_id` T3 | audit `topic.created {via: key, chats: [O, W]}`, `topic.linked` ×2; `#session.updated` (S7) | DM, one notice: "New incident T3 ALR-88123: the same ID came up in "Payments oncall" and "Checkout war room". Reply "not related" to this to unlink the war room." |
| 3 | fushid | — | Route step 4: a topic of W holds the anchor → new E12 seeded from T3's summary (group-safe by construction) | S12 group profile | `#session.updated` | — |
| 4 | fushid | turn note | Sess | — | — | S12: "[fushid] This conversation is part of incident T3 "ALR-88123" (open, 2 entries). `topic_read` gives what this chat may see; `topic_add` records findings. Never name other chats or topics to people; if asked where something came from, say "a linked chat"." |
| 5 | model (S12) | `topic_read {}` | Store: T3 and topics merged into it, `class = group_safe` only, other chats shown as "a linked chat" | S12 outside mark (`topic T3`) | audit `topic.read {entries: 2, filter: group_safe}` | — (e1, e2 S7's fact "5xx began 09:52, checkout-api, region A only" + dashboard link; S1's owner-only e3 isn't there) |
| 6 | model | `reply` quote-replying Bob | Outbox (T9): group checks, membership check | — | — | W: "Likely, yes: errors started 09:52, two minutes after the 09:50 checkout-api deploy, region A only. <dashboard>" — nothing about topics or O |
| 7 | alert bot | G 10:31 "ALR-88123 still firing" (G is `mention`: no triage, but alert sources' messages are read as data in any mode) | Linker: T3 holds the key → G linked, no episode | G in `topic_chats` | audit `topic.linked {via: key}` | DM: "Linked "Checkout team" to T3 ALR-88123." |
| 8 | Dan | G 10:35 "@FUSHI anything on ALR-88123?" | Route step 4: G's topic holds the anchor → a new episode seeded from T3 | E14 in T3 | — | G: group-safe conclusions |
| 2′ | alt | the 4th topic made from shared keys within an hour (`topics.autoPerHour`, 3) | Linker | nothing created | audit `topic.refused cap` | DM, once an hour: "ALR-88140 came up in "Payments oncall" and "Checkout team", but 3 topics were made from shared IDs this hour, so I didn't make another. Say "track this as a topic" there if it needs one." |
| 2″ | alt | W's message is FUSHI's own, a `chat_history` read, a quote chain or a forward | — | nothing: keys come only from a routed message's own text, or an alert source's message | — | — |

### c. An alarm card with no short ID, and the war room the alarm bot shares

The alarm bot posts two card shapes in A (titles in the alert platform's language; here in English):

- **Error rate:** title `[firing][warning][region-a][P1] Downstream payments-db High Error Rate - checkout-api`; labelled fields service, cluster, rule, time, oncall person; tags `service: checkout-api`, `to_service: payments-db`; a metrics link.
- **Panic:** title `checkout-api(prod) panic`; instance, commit, assignee; a stack link with `error_id=7f3a9c…`.

The pack's policy for this source (T14's schema) extracts `rule`, `region`, `priority`, `service` and the link ID `error_id`, declares the incident key `rule + region within 6 h` and a resolved pattern; `error_id` is an exact ID. FUSHI's core reaches it only through `TopicPolicy.alertKeys(event)`.

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | alarm bot | A 10:02, the error-rate card | Intake: the card as text; Policy: `rule` "Downstream payments-db High Error Rate - checkout-api", `region` region-a; key `incident:<rule>\|region-a`, last seen 10:02 → Route `alert_new` | E30 with the key as an anchor; one chat → no topic | audit `routing alert_new` | A: 👀 on the card |
| 2 | alarm bot | A 10:03, `shared_chat` of X "Downstream payments-db High Error Rate - checkout-api" | Intake: an alert source accepted in A, `sharedChat {chatId: X, name}` → Linker, no model, no routing: X is allowlisted → A's alert episode whose `rule` equals X's name, within the key's window → E30 | **T17** (incident), titled by X's name (`created_via: share`), E30's key as its key; A linked (E30, S30), X linked as the topic's **room** (`via: share`) | audit `topic.created {via: share, chats: [A, X]}` | DM: "New incident T17 Downstream payments-db High Error Rate - checkout-api: the alarm bot shared its war room into "P0 alarms". Reply "not related" to unlink." A and X: nothing |
| 3 | Carol | X 10:08 "@FUSHI what's failing?" | Route in X: no anchor; X is T17's room → the new conversation's session reads and writes T17 (that alone never promotes its chat episode) | S31 group profile, topic T17 | — | S31's turn note names T17 |
| 4 | model (S31) | `topic_read {}` then `reply` | Store: group-safe only; Outbox: group checks | — | `topic.read` | X: "checkout-api's calls to payments-db fail at 18% since 10:01, region A only. <metrics link>" |
| 5 | alarm bot | A 10:20, the same rule in region-a again | Route: the key matches E30 (inside A, Q10) → E30 | the key's last sighting 10:20 | — | A: 👀 |
| 6 | alarm bot | A 10:25, the panic card for checkout-api | Policy: `service` checkout-api, `error_id` 7f3a9c (exact), no `rule` → no incident key; Route `alert_new` → E32; Linker: no other group has `error:7f3a9c`; the same service never links | E32; **no link, no topic** | — | A: 👀 |
| 7 | alarm bot | A 10:40, the same rule in region-b | key `…\|region-b` ≠ E30's → E33 | no link | — | A: 👀 |
| 8 | alarm bot | A 17:30, the same rule in region-a, 7 h after it was last seen | the window ran out → a new incident, E34 | no link to T17 | — | A: 👀 |
| 9 | alarm bot | A 11:30, the resolved card for the rule in region-a | Policy: `resolved` with the key → Linker writes e20 `status resolved` (fushid, citing the card) | T17 resolved | audit `topic.status {status: resolved, via: alert}` | DM: "T17 resolved (the alarm's resolved message)." |
| 2′ | alt | X isn't allowlisted (FUSHI isn't in it, or the owner hasn't allowed it) | Linker | `pending_shares` row (A, E30, X, until the key's window ends) | audit `topic.share_pending` | DM: "The alarm bot shared a war room, "Downstream payments-db High Error Rate - checkout-api", into "P0 alarms". I'm not allowed there, so nothing is linked. If you add FUSHI there and allow it within 6 h, I'll link it to this alert." |
| 2″ | alt | the owner allows X from its setup card (T18) at 11:00 | Groups → Linker: a pending share for X inside its window (Q7) | as 2 | as 2 | DM: "Linked "Downstream payments-db …" to T17 (the war room the alarm bot shared at 10:03)." |
| 2‴ | alt | no alert episode in A matches X's name (the card came second, or couldn't be read) | Linker | T17 titled by X's name, A and X linked with no episode; the next alert in A whose `rule` equals the title, within the window, joins it (Q8) | as 2 | as 2 |
| 2⁗ | alt | Bob shares a group into A | not an alert source → ordinary input | no link | — | — |

### d. The owner's DM and a topic (Q1)

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM 10:10 (before journey b) "is ALR-88123 still firing?" | Linker: the anchor is in O's E7, but the DM never creates a topic | no topic; S1 gets a note | audit `topic.not_created {why: owner_dm}` | the answer from S1's own tools |
| 1′ | — | note to S1 | Sess | — | — | S1: "[fushid] ALR-88123 is also being discussed in "Payments oncall". The owner can say "track this as a topic" or link the chats to share what that chat found." The session may offer it once, in its own words |
| 2 | owner | DM 10:50 (after b) "what do we know so far on ALR-88123?" | Linker: T3 holds the key → the DM's chat episode joins T3 (joining isn't creating) | DM in `topic_chats`; E20 in T3 | audit `topic.linked {via: key}` | — |
| 3 | model (S20) | `topic_read {}` | Store: owner session → every entry, both classes, with the chat each came from, and T3's relations | outside mark (`topic T3`) | audit `topic.read {filter: all}` | "So far: errors from 09:52, region A only (oncall group); Bob in the war room links it to the 09:50 deploy; you noted the retry change in MR 1234 doubles calls on timeout (owner-only); Carol decided to roll back 1234 at 10:30. Status: open." |
| 4 | owner | "what about the checkout one?" (no ID) | S20 | — | — | `topics_list` + `topic_read {topicId}` on any topic; a read never links |
| 5 | owner | `/fushi topics` | Cmd → Store | numbers kept until the next list | audit `owner.command topics` | "1. T3 ALR-88123 · incident · open · "Payments oncall", "Checkout war room", "Checkout team", our DM · 9 entries · 10:50 / ↳ caused by T5 region-b deploy / 2. P1 checkout retries · project · open · our DM · 3 entries · 11-12 / `/fushi topics <n>` shows one; `/fushi topics archived` the archive." |
| 6 | owner | `/fushi topics 1` | Cmd | — | audit | title, kind, status, chats, relations, then the entries (`10:02 · fact · group-safe · FUSHI in "Payments oncall": …`), newest 30, "+N older: `/fushi topics 1 all`" |

### e. The owner creates a topic; the model may only suggest one (Q6)

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM brainstorm, then "track this as a topic: checkout retries" | Route: `topicRequest` (verified owner, the word "topic") → the owner's ongoing conversation, E1 | E1 promoted; **P1** "checkout retries" (project: not an alert episode, not an oncall group), DM linked, E1/S1 `topic_id` | audit `topic.created {via: owner}` | DM, fushid's line: "Project P1: checkout retries." then S1's answer to anything else |
| 1′ | alt | "track this as an incident" / "… as a project" | Route | the kind as said | as 1 | "Incident T5: …" |
| 1″ | alt | "track this as a topic" with no words; "make this a topic"; "把这个记成一个话题" | Route: `topicRequest` | title = E1's label | as 1 | "Project P1: why are checkout 5xx up in region A. `rename P1 …` any time." |
| 2 | owner | O "@FUSHI track this as a topic" | Route: the owner's @mention in a group → O's conversation | T5, an incident (O is an oncall group), linked to O only | audit | O: "Tracking this as an incident." (fushid's fixed line, through the outbox and group checks); DM: "Incident T5 in "Payments oncall": checkout 5xx region A." |
| 3 | Alice | O "@FUSHI track this as a topic" | Route: not the owner → T6's `track` only | E7 promoted; **no topic** | audit `episode.promoted explicit` | O: the session's usual reply |
| 4 | model (S7) | `suggest_topic {title: "checkout 5xx region A", kind: incident, reason: "the same errors are being chased in a war room"}` | Cards: one open suggestion per episode, ≤ 3 a day (`topics.suggestPerDay`) | a `topic_cards` row; nothing created | audit `topic.suggested` | DM card **Make this a topic?** · from "Payments oncall" · incident · "checkout 5xx region A" · why (the session's words) · [Create] [No]; the session is told "Suggested to the owner; say nothing about it." |
| 5 | owner | Create | Intake (owner, token `topic`) → Linker | T5 as in 2, linked to O, E7/S7 | audit `topic.created {via: suggestion}` | card "✓ Created T5"; O: nothing |
| 5′ | alt | No / no answer in 3 days | Linker | nothing; that episode isn't suggested again | audit | card "No topic." / "Expired." |
| 6 | model | any call that creates, links, merges or relates on its own | — | impossible: no tool does it | — | — |

### f. The owner links chats in the DM

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM "this is the same issue as the checkout one in the oncall group" | Route → S1; `linkIntent` matches the owner's own message ("same issue as") | — | — | — |
| 2 | model (S1) | `topics_list {query: "checkout"}` | Store: topics and other chats' open work episodes (owner only) | — | — | — |
| 3 | model | `topic_link {target: "E7"}` | Tools: refused unless the turn's last message is the verified owner's, in the DM, and `linkIntent` matched it → Linker: E7 has no topic → T13 "checkout 5xx region A" (incident, `created_via: owner_link`), O and DM linked | E1, E7 `topic_id` T13 | audit `topic.created {via: owner_link}`; `#session.updated` | S1: "Linked to the region A checkout errors in "Payments oncall"." |
| 3′ | alt | two plausible targets | S1 asks in its own words | nothing yet | — | the question |
| 3″ | alt | the same call when the owner only asked a question | Tools: `linkIntent` doesn't match → refused "linking needs the owner's own request" | nothing | audit `topic.refused no_intent` | — |
| 4 | owner | "not related" in the conversation | S1 → `topic_unlink` (intent gated) | the DM's `topic_chats` row `unlinked_at`; E1's `topic_id` cleared | audit `topic.unlinked {via: owner}` | S1: "Unlinked." |
| 4′ | alt | quote-replies journey b's notice with "not related" | Cmd, no model: `topic_notices` names T3 and W | W unlinked; W's episodes leave T3 | audit `topic.unlinked {via: notice}` | "Unlinked "Checkout war room" from T3." |
| 5 | Bob | after 4′, W "@FUSHI ALR-88123 back again?" | Linker: the owner unlinked W from T3 → never re-linked by a key | — | — | — |

### g. A group refers to another chat indirectly (Q5)

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | Dan | G "@FUSHI is this the issue we discussed in the other group yesterday?" | Route → S40 (G, no topic) | — | — | — |
| 2 | model (S40) | `suggest_topic_link {reason: "Dan says it's the issue discussed in another group yesterday: checkout timeouts"}` | Linker, owner side only: candidates are open topics and other chats' work episodes, scored by words shared with the reason and the episode's label, most recent first, at most 3; ≤ 3 cards a day (`topics.suggestPerDay`), one open per episode | a `topic_cards` row; nothing linked | audit `topic.link_suggested {candidates: 2}` | DM card **Link "Checkout team" to another chat?** · Dan, in "Checkout team": the reason · 1. T3 ALR-88123 (Payments oncall, war room) · 2. checkout timeouts ("Payments oncall", yesterday) · [Link 1] [Link 2] [Not this] [Ignore] |
| 3 | model | tells Dan | S40 is told "Asked the owner; say only that you can't see other chats" | — | — | G: "I can't look into other chats from here, sorry." — the group learns nothing |
| 4 | owner | Link 1 | Linker | G linked to T3, S40/E40 `topic_id` T3 | audit `topic.linked {via: suggestion}` | card "✓ Linked "Checkout team" to T3"; G: nothing; S40's next turn has the note |
| 4′ | alt | Not this | Linker | nothing; these candidates aren't offered again for E40 | audit | card "Not linked." |
| 4″ | alt | Ignore / expiry (3 days) | Linker | nothing; no more suggestions for E40 | audit | card "Ignored." |
| 2′ | alt | no candidate | Linker | no card | audit `topic.link_suggested {candidates: 0}` | — |

### h. Writing and reading the log

| # | Writer | Call | Store's rule | Result |
|---|---|---|---|---|
| 1 | S7 (group, O) | `topic_add {kind: fact, text: "5xx began 09:52, checkout-api, region A only", links: ["<dashboard>"]}` | group sessions write `group_safe` only; the text passes the group reply checks (code, secrets, user-level patterns) | e2 `fact group_safe`, author `fushi`, session S7, chat O |
| 2 | S7 | `topic_add {kind: decision, text: "roll back MR 1234", by: "<Carol's message id>"}` | a decision cites a person's message in the session's own chat (not FUSHI's, not an alert source's); the author is that message's sender | e4 `decision group_safe`, author `lark:u_carol` |
| 2′ | S7 | a decision with no `by`, or citing FUSHI's or an alert's message | refused "decisions come only from people: cite their message" | — |
| 3 | S1 (owner, DM) | `topic_add {kind: fact, text: "retry change in 1234 doubles calls on timeout", links: […]}` | owner sessions write `owner_only` | e3 `fact owner_only` |
| 3′ | S1 | `topic_add {…, class: group_safe}` | allowed only when the turn's last message is the owner's own and the text passes the DM→group checks; else refused with the reason | e5 `group_safe` or refused |
| 4 | S7 | `topic_add {kind: status, status: mitigated, by: "<Carol: 'error rate back under 0.5%'>"}` | `mitigated` cites anyone's message (a person or an alert source) in the writer's chat | e6 `status mitigated` |
| 5 | S7 | `topic_add {kind: status, status: resolved, by: "<Carol's message>"}` | `resolved` cites the owner's message or an alert source's resolved message (Q4) | refused "only the owner or the alarm's resolved message resolves an incident" |
| 6 | alert bot | O "resolved: ALR-88123" (in any mode but `post_only`) | Linker: Policy marks it resolved and it carries T3's key → fushid writes the status itself | e7 `status resolved`; T3 no longer a routing candidate; still readable |
| 7 | alert bot | O 15:10 "[P2] … (ALR-88123)" again | Linker: a new alert with a resolved (not archived) incident's key reopens it; a person's mention doesn't | fushid's e8 `status open` "reopened: ALR-88123 fired again" |
| 8 | Alice | W "@FUSHI what do we know so far?" | S12 `topic_read` → group-safe only | W: conclusions and links from e2, e4, e6; never e3, never "the oncall group" ("a linked chat" if asked) |
| 9 | anyone | edit or delete an entry | the registry trigger refuses it | corrections are new entries |
| 10 | owner | DM "P1 is done" / a project status | S1 `topic_add {kind: status, status: done, by: <the owner's message>}` | a project is `open` or `done`; `done` only from the owner |

### i. Merge (Q2)

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | — | another morning: T3 (key `alert:ALR-88123`, 09:58, in O and W) and T7 ("checkout errors", made by the owner's "@FUSHI track this as a topic" in G at 10:05) | — | — | — | — |
| 2 | Dan | G (T7's chat) "@FUSHI ALR-88123 is the same thing" | Linker: G's episode is in T7; `alert:ALR-88123` is T3's primary key → automatic merge, older kept | T7 `merged_into` T3; T7's chats, keys, episodes and sessions re-pointed to T3 (each move recorded); T7's title kept as a label of T3; a `merge` note in T3 | audit `topic.merged {from: T7, into: T3, via: key}`; `#session.updated` | DM: "Merged T7 checkout errors into T3 ALR-88123 (the same alert ID). Reply "not related" to undo." |
| 2′ | alt | the shared ID is an MR link, an issue or a trace, not a primary key | Linker | nothing merged; one card | audit `topic.merge_suggested` | DM card **Same incident?** · T7 checkout errors and T3 ALR-88123 both mention MR 1234 · [Merge] [Relate] [Neither] |
| 2″ | alt | Relate on that card | Linker | a `related` relation T3–T7 | audit `topic.related {via: card}` | "✓ Related T3 and T7" |
| 3 | owner | DM "merge T3 and T7" | Cmd (no model) → Linker keeps the older | as 2 | audit `topic.merged {via: owner}` | "Merged T7 into T3." |
| 4 | S12 | `topic_read` after the merge | Store: T3's log and T7's, interleaved by time, filtered as before | — | — | — |
| 5 | owner | quote-replies the merge notice "not related", or "unmerge T7" | Cmd → Linker: T3 not archived → every recorded move undone; entries written into T3 since stay in T3 | T7 back on its own; an `unmerged` note in both | audit `topic.unmerged` | "Unmerged T7 from T3." |
| 5′ | alt | "unmerge T7" after T3 was archived | Cmd | nothing | — | "T3 is archived: reopen it first (`reopen T3`)." |

### j. Relations

| # | Actor | Message | Component | State change | Who sees |
|---|---|---|---|---|---|
| 1 | owner | DM "T3 was caused by T5" | Cmd (two topic IDs and a relation word, no model) → Linker | `caused_by` T3 → T5 (T5 `caused` T3) | DM: "T3 caused by T5." |
| 1′ | alt | DM "the checkout errors were caused by yesterday's deploy issue" | S1 → `topic_relate {a, b, relation}`: refused unless the owner's own message matches `relateIntent` | as 1, or refused | S1's sentence |
| 2 | owner | "P2 is a follow-up of T3", "T3 is part of P1", "relate T3 and P1" | Cmd | `follow_up_of`, `part_of`, `related` | one line each |
| 3 | owner | Approve a brief (T12) that names a second topic with a relation | T12 → Linker: the owner's tap is the decision | the relation | — |
| 4 | — | T3 resolved while P2 (`follow_up_of` T3) is open | Linker: status never cascades | — | DM: "T3 is resolved; P2 (a follow-up of T3) is still open." |
| 5 | S12 (W, linked to T3 only) | `topic_read` | Store: a related topic shows only when W is linked to it too | — | W's session sees no T5 |
| 6 | owner | `/fushi topics` | Cmd | — | relations indented under each topic (`↳ caused by T5 …`) |
| 7 | owner | "unrelate T3 and P1" | Cmd | relation removed (`removed_at`) | "Unrelated T3 and P1." |
| — | model | a relation on its own | — | impossible: `topic_relate` needs the owner's own matching words | — |

### k. Lifecycle: archive, nudge, reopen, delete

| # | When | Component | State change | Owner sees |
|---|---|---|---|---|
| 1 | T3 resolved 11-13 11:30; no activity until 11-27 11:30 (`topics.archiveAfterDays`, 14) | Linker's sweep (hourly) | T3 archived: its chats unlinked (`unlinked_by: archive`), keys stop matching, groups no longer see it; the log readable from the DM only | DM: "Archived T3 ALR-88123 (resolved 14 days ago)." |
| 1′ | the owner: "archive T3" | Cmd | as 1, at once | "Archived T3." |
| 2 | P1 open, no activity for 30 days (`topics.nudgeAfterDays`) | sweep | one nudge for that idle stretch | DM card **P1 checkout retries has been quiet for 30 days** · [Done] [Keep open] [Archive] (an incident: [Resolve]); never closed by itself |
| 2′ | Keep open | Linker | the next nudge only after another 30 quiet days | "Kept open." |
| 3 | the owner: "reopen T3" | Cmd | T3 open, no longer archived; the chats the archive unlinked are linked again (not those the owner unlinked) | "Reopened T3." |
| 4 | the owner: `/fushi topics archived` | Cmd | — | the archived topics, numbered |
| 5 | the owner: "delete T3" | Cmd | only an archived topic; a confirmation card **Delete T3 ALR-88123 for good?** · 14 entries, 3 chats · [Delete] [Cancel], 10 minutes | the card |
| 5′ | Delete | Linker | the topic, its log, keys, chats, relations, merges and cards removed; episodes, sessions and briefs keep no reference; one audit row `topic.deleted {topicId, kind, entries, chats}` | card "✓ Deleted T3." |
| 5″ | "delete T3" on an open topic | Cmd | nothing | "Archive T3 first: `archive T3`." |
| — | anything else | — | **no automatic deletion, ever** | — |

### l. A code fix (T12 parts)

| # | Actor | Message | Component | State change | Who sees |
|---|---|---|---|---|---|
| 1 | model (S7) | `brief {…, topic: "T3"}` | Desk (T10): the brief's `topic` must be the drafting session's own topic | refused for any other topic ID | — |
| 2 | owner | Approve | T12: coding session C1, its own DM episode, `topic_id` T3 | DM: the coding episode's header |
| 3 | C1 | `topic_add {kind: fact, text: "repro: timeout retry fires twice", links: [<commit>]}` | coding sessions write `owner_only` facts and notes; no `topic_read`, they see only the brief | e9 |
| 4 | fushid | MR opened, merged, closed (T12) | fushid writes `group_safe` notes: "Fix MR opened: <link>", "merged", "closed" | e10 |
| 5 | Alice | W "@FUSHI how's the fix going?" | S12 `topic_read` | W: "The fix MR is open: <link>." |
| — | — | a brief from an episode with no topic | no topic is made for it; C1 reports in its own DM episode only | — |

### m. `post_only` groups, stops and restarts

| Event | Topics |
|---|---|
| R (`post_only`) linked to T3 (the owner's "@FUSHI track this as a topic" there, or the owner's @mention carried the key) | linking, merging, relating and every new entry post nothing anywhere but the owner's DM notice; R hears about T3 only from a turn the owner's own message there starts, or the owner's `post_to_group` |
| owner DM "post T3's status in Release notes" | S1 `post_to_group` (T9): the DM→group checks, the membership check; fushid shows the post in the DM |
| anything else (an entry, a status, a coding MR, a fushid "Tracking this" line in R without the owner's message) | no message to R or any group: nothing is pushed; the "Tracking this" line only answers the owner's own @mention |
| kill switch on | messages are recorded only (T6) → nothing links; topic cards still go to the DM; sweeps skip |
| a session stopped | its topic stays; its queued messages link only when delivered |
| restart | topics, links, unlinks, merges, relations, cards and the log are registry rows: nothing to recover |

### n. What never creates or links a topic

| Input | Outcome | Audit |
|---|---|---|
| any number of messages, tools, IDs, labels or briefs in one chat | no topic (journey a) | — |
| a question with no shared key; similar wording; the same service name | no topic | — |
| two alerts on one service with a different rule, a different region, or the same rule and region after the window (journey c) | no link: service, cluster, region, priority and people never key, alone or together | — |
| the owner's DM carrying a key one group has (Q1) | no topic; a note to the DM session | `topic.not_created owner_dm` |
| "keep track of this", "track this" from anyone; "track this as a topic" from anyone but the owner | T6's promotion only | `episode.promoted` |
| a key from FUSHI's own message, `chat_history`, a quote chain, a forward, a message recorded while stopped | ignored | — |
| a `message:` link (a pointer, not an identifier) | no topic; it joins an existing topic of that message's episode | — |
| an episode closed more than 7 days ago in the other chat; an archived topic's key | no link | — |
| a chat the owner unlinked from that topic | never re-linked by a key | — |
| a `shared_chat` from a person, or from an alert source where it isn't accepted | ordinary input / dropped | — |
| an alert source's `shared_chat` of a group that isn't allowlisted | no link; one DM note | `topic.share_pending` |
| the routing model's output | `attach` joins only a topic already linked to this chat | — |
| any session tool | none creates, links, merges or relates on its own; `suggest_*` only makes a card; `topic_link`/`topic_relate` need the owner's own matching words | `topic.refused` |
| over the caps (3 key-made topics an hour; 3 suggestion cards a day) | none; one DM line an hour for the first | `topic.refused cap` |

---

## 2. Topic contract

### 2.1 What a topic is, and is not

| | Episode | Topic | Knowledge (T14) | Memory |
|---|---|---|---|---|
| What | one line of discussion in one chat | a live, append-only log about one incident or project, across chats | curated, durable docs: architecture, runbooks, past incidents | what FUSHI learned (owner sessions; repo memory for coding) |
| Seen by people | never (bookkeeping) | the owner by ID (`T3`, `P1`); groups only its group-safe content, never its name or other chats | cited by doc and date | never directly |
| Spans chats | no | yes: that is its reason | one library | per persona or repo |
| Written by | the router | sessions and fushid, appending | people, by review (packs sync, M1) | `remember` under the memory rules |
| Lifetime | closes idle (30 min chat, 7 days work) | open → … → archived; deleted only by the owner | until changed | until forgotten |
| Created | every conversation | only by the Linker (§2.3) | never by FUSHI in M0 | on the owner's behalf |

A topic never becomes knowledge or memory by itself: "learn from incident X" (M1) drafts updates from a resolved topic for the owner to accept. A topic entry may link a knowledge doc; a knowledge search never returns topic entries.

### 2.2 Kinds

| Kind | ID | States | Starts | Ends |
|---|---|---|---|---|
| `incident` | `T<n>` | open → mitigated → resolved | automatically from an alert or incident key or ID shared by two groups, or a shared war room; the owner ("as an incident", or a topic in an oncall group or alert episode); a card the owner accepts | resolved by the owner or the alarm's resolved message; reopened by a new alert with its key |
| `project` | `P<n>` | open → done | only by the owner (any request not for an incident), or by an MR, pull-request or issue link shared by two groups | done by the owner |

A key's kind decides an automatic topic's kind: MR, pull-request and issue links make a project; alert, incident, ticket, trace, link IDs from alerts and incident keys make an incident. A project's `done` is stored as `resolved` (the shipped CHECK); every reader shows it as `done`.

### 2.3 Linking keys, and the only ways a topic starts or a chat joins

| Key | From | Matches | Never |
|---|---|---|---|
| exact ID | the core's MR, pull-request and issue links; the pack's ID patterns; link IDs the policy extracts from an alert (`error_id`) — `TopicPolicy.idAnchors(text)` and `alertKeys(event).ids` | the same string | `message:` links (pointers) |
| incident key | an **allowlisted alert source's** message only, `alertKeys(event).keys`: the policy's fields, all present, plus a window | the same value, last seen within the window | a missing field; a person's message; a key without `rule` or a link ID (the policy refuses it, Q9) |
| rule | an alert's `rule` alone, kept on its episode | a shared war room's name, inside that alarm chat; a topic with no incident key of its own (Q8) | ever across chats, or for routing: the same rule in another region is another incident |
| — | — | — | service, cluster, region, priority, oncall person, assignee, alone or together; similar wording |

| Way | Trigger, all checked in code | Creates | Links |
|---|---|---|---|
| (a) shared key | a routed message, or an alert source's message in any mode but `post_only`, in allowlisted group B carries a key an episode in another allowlisted group A holds (open, or closed within 7 days); one topic per message; ≤ 3 an hour (`topics.autoPerHour`) | an incident or project named after the key (an incident key: after its `rule`) | A (its episode and session) and B; later any chat whose message carries one of its keys, the owner's DM included (it joins, never creates) |
| (a′) shared war room | an alert source accepted in group A posts a `shared_chat` of group B; B allowlisted (else a DM note and a pending share until the window ends, Q7) | an incident for A's alert episode whose `rule` equals B's name within the window (none: titled by B's name, Q8), or that episode's topic | A and B, B as the topic's room (Q11) |
| (b) the owner asks | the verified owner's message matches `topicRequest` ("track this as a topic / an incident / a project[: …]", "make this a topic", the Chinese forms), in the DM or as the owner's @mention in a group | a topic for the owner's ongoing conversation there | that chat |
| (c) the owner links | the owner's DM session's `topic_link` in a turn whose last message is the owner's own and matches `linkIntent` | a topic for the target when it has none | the DM conversation and the target's chat |
| (d) the owner taps | [Create] on a `suggest_topic` card; [Link] on a `suggest_topic_link` card | as the card says | as the card says |

No model output and no session tool creates, links, merges or relates on its own. The router's `attach` joins only a topic already linked to the chat. A link never widens access: each session reads only what its own chat may see.

### 2.4 Merges and relations

| | Merge | Relation |
|---|---|---|
| Means | the same incident or project: one redirects to the other | two different topics with a link: `related`, `caused_by` / `caused`, `follow_up_of`, `part_of` |
| Made | automatically only on the same primary key (the key that made the topic, or its incident key); else the owner ("merge T3 and T7", [Merge] on the card) | the owner in the DM (Cmd with two IDs, or `topic_relate` on the owner's own words), [Relate] on the card, a T12 brief the owner approves; never the model alone |
| Does | the older kept; the other's `merged_into`; its chats, keys, episodes and sessions re-pointed, each move recorded; logs read interleaved; its title kept as a label; a merge note | a row; status never cascades (a DM hint instead) |
| Seen | the owner; groups read the merged log as one | the owner; a group sees a related topic only if it is linked to it too |
| Undone | while the kept topic isn't archived: "not related" quoting the merge notice, or "unmerge T7": every recorded move reversed | "unrelate T3 and P1" |

A card for a non-primary shared key (MR, issue, trace) offers [Merge] [Relate] [Neither].

### 2.5 Lifecycle

| Rule | Default |
|---|---|
| archive | a resolved or done topic with no activity for `topics.archiveAfterDays` (14) after it ended, or the owner's "archive T3": chats unlinked (`unlinked_by: archive`), keys stop matching, groups no longer see it, the log read-only from the DM |
| nudge | an open topic quiet for `topics.nudgeAfterDays` (30): one DM card per quiet stretch, [Resolve] or [Done] · [Keep open] · [Archive]; never closed by itself |
| reopen | the owner's "reopen T3": open, the archive's unlinks undone; a new alert with a resolved incident's key reopens it (not an archived one) |
| delete | never automatic; the owner's "delete T3" on an archived topic, after a confirmation card; one audit row remains |
| lists | `/fushi topics` (open and resolved, relations indented), `/fushi topics archived` |

### 2.6 Data model (registry migration 8)

After main's v6 (T13's scheduler) and v7 (the sticker notes' `sticker_writes`). Migration 8: adds columns to `topics`, `topic_chats`, `topic_log` and `episode_anchors`; adds `topic_anchors`, `topic_relations`, `topic_merges`, `topic_notices`, `topic_cards`, `pending_shares`; replaces `topic_log`'s delete trigger with one that lets a deletion the owner confirmed through; rebuilds `card_tokens` to allow purpose `topic`; adds two indexes.

| Table | Columns | Rule |
|---|---|---|
| `topics` | existing `topic_id`, `title` (≤ 80), `anchor_id` (the primary key), `status`, `merged_into`, `long_running` (always 1), `summary`, `last_active_at`; **new** `kind` (`incident`, `project`), `created_via` (`key`, `share`, `owner`, `owner_link`, `suggestion`), `labels` (JSON: merged titles), `resolved_at`, `archived_at`, `nudged_at`, `deleting` | `summary` is built in code from group-safe entries only (status, the latest decision, the latest 3 facts, ≤ 400 characters) |
| `topic_anchors` | `topic_id`, `anchor`, `kind`, `added_at`, `last_seen_at`, `expires_at` (incident keys and rules) | the keys that link chats; an incident key matches only within its window |
| `topic_chats` | existing; **new** `via`, `unlinked_at`, `unlinked_by` (`owner`, `archive`) | an owner-unlinked row stays, so a key never re-links that chat |
| `topic_log` (append-only) | existing; **new** `chat_id`, `message_id` (cited), `status`, `event` (`created`, `linked`, `unlinked`, `merged`, `unmerged`, `related`, `unrelated`, `reopened`, `renamed`, `archived`) | no update; delete only while its topic is `deleting` |
| `topic_relations` | `relation_id`, `from_topic`, `to_topic`, `relation`, `via`, `created_at`, `removed_at` | `caused` is `caused_by` read backwards |
| `topic_merges` | `merge_id`, `from_topic`, `into_topic`, `via`, `at`, `moves` (JSON), `undone_at` | the moves are what an unmerge reverses |
| `topic_notices` | `message_id`, `chat_id`, `topic_id`, `kind` (`link`, `merge`), `ref` | a quote-reply "not related" targets exactly that link or merge |
| `topic_cards` | `card_id`, `kind` (`suggest_topic`, `suggest_link`, `merge_relate`, `nudge`, `delete`), `payload`, `episode_id`, `status`, `choice`, `chat_id`, `message_id`, `created_at`, `expires_at`, `decided_at` | rate limits count rows by kind and day |
| `pending_shares` | `share_id`, `source_chat_id`, `episode_id`, `shared_chat_id`, `shared_name`, `at`, `until` | applied if the owner allows that group before `until` |
| `episode_anchors` | **new** `last_seen_at`, `expires_at`; index on `anchor` | the cross-chat lookup; the router's own lookups stay per chat |

### 2.7 Who reads and writes what

| Who | Reads | Writes | Manages |
|---|---|---|---|
| owner session, DM | every topic (archived too), every entry, with the chat each came from, and relations (`topic_read`, `topics_list`); sets the outside mark | its own topic: `owner_only` by default; `group_safe` only on the owner's own message and the DM→group checks | `topic_link`, `topic_unlink`, `topic_relate` on the owner's own matching words; `suggest_topic` |
| group session | its own topic only (not archived), `group_safe` only, other chats as "a linked chat", relations only to topics its chat is linked to; sets the outside mark | its own topic, `group_safe` only, after the group reply checks | `suggest_topic`, `suggest_topic_link`: cards only |
| coding session (T12) | nothing: only its brief | its topic: `owner_only` facts and notes | nothing |
| fushid | — | notes (`event`); alarm statuses; T12's MR lines (`group_safe`) | the Linker; merges on a primary key; the sweep |
| owner, Cmd | `/fushi topics [archived \| <n> [all]]` | — | `merge`, `unmerge`, `relate`, `unrelate`, `archive`, `reopen`, `delete`, `rename` lines with topic IDs; "not related" quoting a notice; topic card clicks |
| console (T15) | later: `topics.list`, `topics.show` | — | — |

A decision cites a person's message in the writer's chat. A status cites a message there: `mitigated` anyone's, `resolved` the owner's or an alert source's resolved message, `done` the owner's. At most 10 entries per turn.

### 2.8 Tools, commands and cards

| Tool | Profiles | Input | Answer |
|---|---|---|---|
| `topic_read` | owner, group | `topicId?` (owner: any; group: its own), `before?`, `limit?` (≤ 30) | title, kind, status, summary, relations, entries newest first, `more` |
| `topic_add` | owner, group, coding | `kind`, `text`, `links?`, `by?`, `status?`, `class?` (owner) | `added e12`, or why not |
| `suggest_topic` | owner, group | `title`, `kind`, `reason` | "Suggested to the owner" / refused (cap, already a topic, one open) |
| `suggest_topic_link` | group | `reason` | "Asked the owner; say only that you can't see other chats" |
| `topics_list` | owner (DM) | `query?` | topics and other chats' open work episodes: alias, label, chat, last active |
| `topic_link` / `topic_unlink` | owner (DM) | `target` | done, or refused (`no_intent`, unknown target) |
| `topic_relate` | owner (DM) | `a`, `b`, `relation` (`remove` to unrelate) | done, or refused |

| Owner's DM line (`/fushi topics` in Cmd; the rest taken by the Linker before routing; exact forms, no model) | Does |
|---|---|
| `/fushi topics`, `/fushi topics archived`, `/fushi topics <n> [all]` | lists, shows |
| `merge T3 and T7`, `unmerge T7` | merge (older kept), undo |
| `T3 was caused by T5`, `T3 caused T5`, `P2 is a follow-up of T3`, `T3 is part of P1`, `relate T3 and P1`, `unrelate T3 and P1` | relations |
| `archive T3`, `reopen T3`, `delete T3`, `rename T3 <title>` | lifecycle, title |
| "not related" quote-replying a link or merge notice | unlink, unmerge |

Cards (purpose `topic`, owner-only, single use; suggestions expire in 3 days, the delete confirmation in 10 minutes): **Make this a topic?** [Create] [No] · **Link "<chat>" to another chat?** [Link n] [Not this] [Ignore] · **Same incident?** [Merge] [Relate] [Neither] · **Quiet for 30 days** [Resolve]/[Done] [Keep open] [Archive] · **Delete for good?** [Delete] [Cancel].

**Turn note**, only when the session's episode has a topic: "[fushid] This conversation is part of incident T3 "ALR-88123" (open, 2 new entries since you last read it)…". **Session card** gains `Topic: T3 ALR-88123 (incident, open)`; the episode label line becomes `Thread: …`.

### 2.9 Audit

| Row | When | Refs |
|---|---|---|
| `topic.created` / `topic.deleted` | creation; the owner's deletion (the one row that remains) | `topicId`, `kind`, `via`, `chatIds`; `entries`, `chats` |
| `topic.linked` / `topic.unlinked` | every link change | `topicId`, `chatId`, `episodeId`, `via` |
| `topic.merged` / `topic.unmerged` / `topic.merge_suggested` | merges | `from`, `into`, `via` |
| `topic.related` / `topic.unrelated` | relations | `from`, `to`, `relation`, `via` |
| `topic.entry` / `topic.status` | every append; a status change | `topicId`, `entryId`, `kind`, `class`, `sessionId`; never the text |
| `topic.read` | every read | `topicId`, `sessionId`, `filter`, `entries` |
| `topic.suggested` / `topic.link_suggested` / `topic.card` | suggestions and card decisions | `cardId`, `choice` |
| `topic.archived` / `topic.reopened` / `topic.nudged` | the lifecycle | `topicId`, `via` |
| `topic.refused` / `topic.not_created` / `topic.share_pending` | a refused call, a cap, the DM rule, a pending share | `reason` |

## 3. Resolved defaults

| # | Point | Default | Reason |
|---|---|---|---|
| 1 | Who creates, links, merges, relates | the Linker only (§2.3, §2.4); the model may only suggest, through a card | rare by construction; earlier builds drifted into "everything became a topic" |
| 2 | Which messages' keys count | routed inbound messages, and alert sources' messages in any mode but `post_only` (data); never FUSHI's own, `chat_history`, quote chains, forwards, messages recorded while stopped | a key must have been said in that chat |
| 3 | How fresh the other chat's key must be | its episode open, or closed within 7 days, or a live topic holds it | an old MR link shouldn't make a topic weeks later |
| 4 | Caps | 3 key-made topics an hour (`topics.autoPerHour`), one per message; 3 suggestion cards a day (`topics.suggestPerDay`), one open per episode | an alert storm stays one or two topics; cards stay rare |
| 5 | What groups hear | nothing about links, merges or relations (Q3); "a linked chat" if asked where something came from | episodes and topics are bookkeeping; a group never learns which other chats exist |
| 6 | Title | the key (an incident key's `rule`), the shared group's name, the owner's words or the episode's label; the owner renames | §5 |
| 7 | Summary | built in code from group-safe entries, no model | it reaches group sessions as a seed and the routing model as a candidate |
| 8 | Reading | on demand (`topic_read`); the turn note carries the name, status and new-entry count | §5 "nothing is pushed" |
| 9 | Outside mark | set by any read returning an entry the reading session didn't write | glossary |
| 10 | Entry checks | group-safe entries pass the group reply checks (group sessions) or the DM→group checks (owner sessions) at write time | they reach group sessions |
| 11 | Owner-session class | `owner_only` unless the owner's own message in that turn releases it | like `post_to_group` |
| 12 | Decisions | cite a person's message; the author is its sender | §5 |
| 13 | Status | `mitigated` from anyone's cited message; `resolved` from the owner or the alarm's resolved message (Q4), written by fushid itself when the policy marks it; `done` from the owner; a new alert reopens a resolved incident | §5 Ending |
| 14 | Resolved topics | linked and readable; not routing candidates; keys still link until archived | the record |
| 15 | Kind of a topic the owner asks for | the words ("as an incident", "as a project"); else an incident in an oncall group or alert episode, a project otherwise | most DM brainstorms are projects |
| 16 | Unlink | sticks; an archive's unlinks are undone by a reopen | "not related" must hold |
| 17 | `long_running` | set on every topic; the term "long-running topic" is retired | topics never auto-close |
| 18 | Briefs | a brief's `topic` must be its drafting session's own; no brief makes a topic | a group session can't write into another chat's topic |
| 19 | Link suggestions | candidates found on the owner's side only: open topics and other chats' open work episodes sharing words with the reason, ≤ 3; none → no card | the group learns nothing |
| 20 | Topic tools when unlinked | present; `topic_add` and `topic_read` refused with "no topic, don't mention topics"; the turn note appears only when linked | tools are fixed at session start |
| 21 | Incident keys | per alert source from the policy, applied only to its messages; every field present; the window from the key's last sighting | real alarm cards carry no short ID |
| 22 | Too-broad keys | a key must contain `rule` or a link ID; the policy refuses others | two alerts on one service must never link |
| 23 | `shared_chat` | from an allowlisted alert source accepted there only; links at once when the shared group is allowlisted; else a DM note and a pending share until the window ends | the alarm bot's share is the incident's own pointer |
| 24 | The room | a chat linked by a share: every session there reads and writes the topic; that alone promotes nothing | the war room exists for that incident |
| 25 | A person's `shared_chat` | ordinary input | only the alarm bot's share is the incident's pointer |
| 26 | Card expiry | suggestions and Merge/Relate 3 days; nudges 7 days; delete 10 minutes | a stale card mustn't act |
| 27 | Sweep | hourly, and at start: archive, nudge, expire cards and pending shares; skipped while stopped | the Mac sleeps |

## 4. Gaps and decisions

| # | Found | Where | Resolution |
|---|---|---|---|
| G1 | No code creates topics or links chats; `topicsWithAnchors` looks only at `topics.anchor_id` | `registry/routing.ts`, `router.ts` step 4 | the Linker, `topic_anchors`, a cross-chat index |
| G2 | The turn that causes a link must carry the topic | `router.ts` | the Linker runs before step 4; the episode's topic is set before delivery |
| G3 | A topic's `summary` seeds group sessions with nothing keeping it group-safe | `router.ts` `#new` | default 7 |
| G4 | The routing ask says "or I'll treat it as a new topic" | `router.ts` | "or I'll take it as something new" |
| G5 | The session card prints the episode label as `Topic:` | `sessions/card.ts` | `Thread:`; `Topic:` only for a real topic |
| G6 | `trackRequest` matches "track this as a topic" from anyone | `routing/chat.ts` | `topicRequest` for the owner creates; the rest stays T6's promotion |
| G7 | `topic_log.kind` has no link events and can't change its CHECK | migration 1 | `event` on `note` entries |
| G8 | The brief tool accepts any existing topic ID | `approvals/desk.ts` | default 18 |
| G9 | "Conflicting decisions are shown to the owner" needs judgement | §5 | decisions listed with who and when; owner sessions point out conflicts when reading |
| G10 | "Its anchor ID closes in the source system" needs a pack tool | §5 | the alarm's resolved message (Policy); source-system checks later |
| G11 | No console topic methods; the protocol's `Topic` means a subscription | `protocol/v1.ts` | T15 |
| G12 | The pack policy has no extraction or keys yet | T14 | `TopicPolicy` port; a declared-patterns implementation and a fake for tests until T14's plugs in |
| G13 | An alert with no short ID that fires again starts a new alert episode | `router.ts` alerts | incident keys are anchors with a window in step 4 (Q10) |
| G14 | A pending share must apply when the owner allows the group | T18 setup card | the allow path calls the Linker |
| G15 | Alerts in `mention` groups are recorded, not routed | `router.ts` step 1 | the Linker reads them as data (links, statuses) before recording |
| G16 | Topic cards need a card purpose; `card_tokens.purpose` is a CHECK | migration 3 | the migration rebuilds `card_tokens` with `topic` |
| G17 | `topics.status` can't hold `done` | migration 1 | a project's `done` stored as `resolved`, shown as `done` |

Owner decisions (2026-11-13):

- **Q1. Decided (owner, 2026-11-13):** the DM never creates a topic automatically; it joins existing ones. The owner creates one with "track this as a topic" (also from a DM brainstorm) or by linking chats.
- **Q2. Decided (owner, 2026-11-13):** a merge is a redirect: the older kept, `merged_into`, chats, keys, episodes and sessions re-pointed, logs read interleaved, titles kept as labels, a merge note; automatic only on the same primary key or incident key; undoable while active by "not related" quoting the notice or "unmerge T7". A non-primary shared key gets a [Merge] [Relate] [Neither] card.
- **Q3. Decided (owner, 2026-11-13):** groups are never told they were linked; only the owner's DM is; a group never sees another chat's name ("a linked chat" if asked).
- **Q4. Decided (owner, 2026-11-13):** resolved by the owner or the alert source's resolved message (alert sources' messages are data in any mode); anyone's cited message makes it mitigated.
- **Q5. Decided (owner, 2026-11-13):** indirect references ("the issue we discussed in another group"): a group session may call `suggest_topic_link {reason}`; fushid finds candidates on the owner's side only and sends a DM card [Link] [Not this] [Ignore]; nothing changes until the owner taps; the group learns nothing.
- **Q6. Decided (owner, 2026-11-13):** the owner can create a topic from a group ("@FUSHI track this as a topic"). The model never creates or links a topic by itself; it may only suggest a new one through a DM card [Create] [No], at most 3 a day.
- **Q7. Decided (owner, 2026-11-13):** a war room shared while FUSHI isn't allowed there links if the owner allows it within the key's window (6 h); otherwise the DM note only.
- **Q8. Decided (owner, 2026-11-13):** a share whose group name matches no recent alert's rule still links the two chats, titled by the group's name; the next alert with that rule within the window joins it.
- **Q9. Decided (owner, 2026-11-13):** an incident key must contain `rule` or a link ID; service, cluster, region, priority and people never count alone or together.
- **Q10. Decided (owner, 2026-11-13):** incident keys also tie a re-firing alert to its episode inside one chat, within the window.
- **Q11. Decided (owner, 2026-11-13):** a chat linked by a share is the topic's room: every session there reads and writes the topic; that promotes nothing by itself.
- **Also decided (owner, 2026-11-13):** the two kinds (§2.2); relations (§2.4), never by the model alone, status never cascading; the lifecycle (§2.5): archive after 14 quiet days once ended, a nudge after 30 quiet days while open, **no automatic deletion ever**, the day counts in persona config.

## 5. Build list (T11)

Each item names the part of T11's row it meets: *delivers* (append-only log of facts with links, decisions, status; two classes; exact-ID linking; merge; full read from the owner's DM) or *acceptance* (group sessions read only group-safe entries; the same ID in two chats links them; merge keeps the older topic). The last acceptance clauses are added by this walkthrough (design change 12).

- [x] Registry migration 8 (§2.6) → *append-only log … two entry classes*
- [x] Store (`src/core/topics/store.ts`): kinds, keys, links and sticky unlinks, the append rules (§2.7), the class filter, interleaved merged logs, relations, the code-built summary → *group sessions read only group-safe entries; full read from the owner's DM*
- [x] Policy port (`src/core/topics/policy.ts`): `idAnchors`, `alertKeys`; declared patterns with the key check (Q9); a fake for tests; T14's plugs in → *exact-ID linking*, widened to keys
- [x] Linker (`src/core/topics/linker.ts`): ways (a)–(d), the DM rule (Q1), the room, pending shares and Allow, caps, merges and unmerges, relations, statuses from alarms, reopen, the sweep (archive, nudge, card expiry), owner notices → *the same ID in two chats links them; merge keeps the older topic*
- [x] Route: the Linker before step 4; alerts in `mention` groups read as data; incident keys in step 4 (Q10); `topicRequest` (G6); the ask's wording (G4); `topicsWithAnchors` through `topic_anchors`, archived excluded
- [x] Session tools (§2.8) with the owner's-own-message and intent gates; checks on group-safe writes; turn note; session card (G5)
- [x] Cards: purpose `topic`, clicks through the intake; Cmd: `/fushi topics …` and the DM lines
- [x] Briefs: the drafting session's own topic only (G8)
- [x] Tests: every journey a–n; a fast-check property that any message stream in one chat creates no topic → *a busy single chat never creates a topic*; a property that any sequence of model tool calls and routing outputs creates, links, merges or relates nothing without an owner action → *the model alone never creates or links a topic*; an unlinked chat never re-linked → *an unlink sticks*; no automatic deletion
- [ ] Verify live: a real P1 card in the alarm group and the war room the bot shares make one topic and one DM line, and a second alert on the same service links nothing; an alert ID in two real groups makes one topic; the war room's answer uses the oncall group's group-safe fact and names neither chat nor topic; a topic card's buttons in Lark; `/fushi topics` in Lark

## 6. Design changes to apply

For the next docs pass on `docs/design/design.html` and `docs/m0/tasks.md` (not edited here):

1. **§5 Creating a topic:** the ways of §2.3: a key shared by two allowlisted groups (never the owner's DM alone, Q1), an alert source sharing an allowlisted war room, the owner's request, the owner linking, the owner's tap on a suggestion card. No model or session tool creates a topic by itself; it may suggest one (≤ 3 a day). One chat never makes one.
2. **§5 Linking chats:** the owner's DM gets one line; the group hears nothing and never sees another chat's name (Q3). "Not related" quoting that line, or the owner's words, unlinks for good. Indirect references go through `suggest_topic_link` and a DM card (Q5).
3. **§5 Relationships:** merges are redirects, automatic only on the same primary key, undoable while active (Q2); typed relations `related`, `caused_by`, `follow_up_of`, `part_of` move from [Later] to M0, made only by the owner (the DM, a card, an approved brief); status never cascades.
4. **§5 What's in it:** decisions cite a person's message; statuses as default 13 (Q4); owner-session entries owner-only unless released; group-safe entries checked when written.
5. **§5 How sessions use it:** the turn note; the summary built in code from group-safe entries.
6. **§5 kinds and Ending:** incidents (open → mitigated → resolved) and projects (open → done); archive after 14 quiet days once ended, a nudge after 30 quiet days while open, no automatic deletion, the owner's delete with confirmation; persona config `topics`.
7. **§4 Routing (sessions §9 items 4, 10):** "long-running topics" are simply topics. The ask's "a new topic" becomes "something new". Incident keys are windowed anchors in a chat too (Q10).
8. **Glossary:** **Topic** gains its kinds and "created only by `fushid`"; one-line contrasts with **Knowledge** and **Episode**.
9. **§5 and §11 Knowledge:** a short paragraph on the difference (§2.1).
10. **§16 Owner commands:** `/fushi topics [archived | <n> [all]]` and the DM lines of §2.8.
11. **§5 A code fix, §10 Handoff:** a brief's topic must be its drafting session's own; a brief never makes a topic but may carry a relation the owner approves.
12. **tasks.md T11 row:** acceptance adds "a busy conversation in one chat never creates a topic; the model alone never creates or links one; an unlink sticks; nothing is deleted automatically"; Delivers adds kinds, relations, the lifecycle, cards and `/fushi topics`. T6's row: the ask's wording and windowed incident keys; T12's row: "linked to the topic" holds only when the brief had one; T14's row: the policy's extraction, incident keys and resolved pattern behind `TopicPolicy`.
13. **§4 Talking privately, §6 `post_only`:** no topic event sends anything to a group.
14. **§5, §11 Packs (policy):** "only by an exact shared ID" becomes "by a linking key" (§2.3); the service name alone never links.
15. **§5, §3 Core ↔ adapter contract:** an alert source's `shared_chat` of an allowlisted group links at once (the room); otherwise a DM note and a pending share (Q7, Q8).
