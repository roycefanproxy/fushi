# Owner commands walkthrough

Status: **built offline** (2026-11-13; live checks in T18's row of `docs/m0/tasks.md`). Owner decisions Q1–Q4 are applied; design changes in §6 still wait for the next docs pass on `design.html`. It makes T18 (owner DM commands) complete before code: journeys first, then the command contract, the defaults, the gaps and open questions, the build list mapped to T18's "Done when", and the design changes. Parts owned by other tasks are marked with their task (T13 jobs, T15 `fushi` console, T19 usage metrics, sticker labelling built separately).

Sources: design §6 (Inbound checks, Adding FUSHI to a group, ACL administration details), §14 (Stopping, Kill switch), §15 Restart behaviour, §16 Owner commands; tasks T5 (its notes: controls card, history read, missed messages by age), T13, T18, T19; the [sessions](sessions.md) (journey i; §9 items 22, 31, 35), [approvals](approvals.md) (journeys g, h; G8), [replies](replies.md) (journey on stopping, the outbox stop rule) and [console](console.md) (journeys c, d) walkthroughs; code `src/core/adapter/{intake,owner,controls,awaynotice,backfill,contract}.ts`, `src/core/acl/{decide,audited}.ts`, `src/core/killswitch/index.ts`, `src/core/registry/{inbound,chat,migrations}.ts`, `src/core/config/{schema,load}.ts`, `src/core/sessions/{manager,console}.ts`, `src/core/routing/router.ts` (`recordOwn`, the reply chain), `src/core/network/access.ts` (the config.yaml writer), `src/core/protocol/handlers.ts`, `src/adapters/lark/cards.ts`, `src/daemon/compose.ts`.

**Notation.** `DM` the owner's DM, `G1`… allowlisted groups, `S7` a session, `E7` its episode, `a7` an approval, `#` a durable protocol event. Times are the Mac's local time.

| Component | Meaning |
|---|---|
| Intake | `src/core/adapter/intake.ts`: dedup, audited ACL decision; a verified owner's `/fushi …` (and "what's running?" in the DM) goes to Cmd, never the router |
| Cmd | the owner-command handler (new, `src/core/commands/`): parser, help, runners; replaces `unwiredHandlers().commands` |
| KS | the kill switch (`src/core/killswitch/index.ts`): `stop(by)` / `start(by)`, `onChange` |
| Sess | the session manager: `stop`, `resumeStopped`, `activity`, `list` |
| Away | the arrived-while-away list: `inbound_queue` (`openArrivedList`, `pickArrived`, `skipArrivedList`, `expireArrivedList`) and its DM text; replaces `AwayNotifier` |
| Groups | setup cards, the `groups` registry rows (new), the ACL writer (new) |
| Ctrl | the controls card (`src/core/adapter/controls.ts`) |
| OwnerDm | `src/core/adapter/owner.ts`: every fushid notice to the owner, an `owner_notice` that a stop doesn't drop |

---

## 1. Journeys

### a. Help and unknown commands

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM: `/fushi` (or `/fushi help`) | Intake: owner channel, `canCommand` → Cmd | — | audit `owner.command help` | the help text (§2.1), grouped, one example each |
| 2 | owner | `/fushi help mode` | Cmd | — | audit | "`/fushi mode <chat> mention\|active\|post_only` — how FUSHI listens in a group. mention: answers @mentions. active: reads every message, alerts start triage. post_only: only you are heard; FUSHI posts only when you tell it to. `<chat>`: a number from `/fushi groups`, a quoted name, or its ID. Example: `/fushi mode 2 active`" |
| 3 | owner | `/fushi stpo all` | Cmd: closest match | — | audit `owner.command unknown` | "Unknown command `stpo`. Did you mean `/fushi stop all`? `/fushi help` lists them." |
| 4 | owner | G1: `/fushi help` | Intake: decide → owner group command (help) → Cmd | — | audit | ✅ on the command in G1; DM: "In groups only `/fushi stop` works: as a reply (that session), alone (every session in that chat), or `/fushi stop all`. Everything else goes here." (Q1) |
| 5 | Alice | G1: "@FUSHI /fushi help" | Intake: `canCommand` false → Router | ordinary input | — | — (a normal group question) |
| 6 | owner | G1: "@FUSHI /fushi groups" | Intake: not stop or help → Router | ordinary input, group profile | — | — |

### b. The kill switch

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | fushid | start, adapter connected | Ctrl (built, T5) | a new card; the one before retired (tokens revoked, edited) | audit `chat.controls_card` | DM top notice: **FUSHI controls** · Running · nothing in progress · [Stop]; the old one: grey "Replaced by a newer card · 09:02" |
| 2 | owner | DM: `/fushi stop all` (or Stop on the controls card, or from any allowlisted group) | Cmd → `KS.stop("lark:<owner>")` | flag on; waiting sends dropped, approvals denied `stopped`, turns interrupted, job runs cut, an open away list skipped | `#daemon.status`; audit `killswitch stopped`, `owner.command` | ✅ on the command; card **FUSHI stopped** · 14:05 · by you (`/fushi stop all` in our DM) · Interrupted 2 turns · killed 1 tool · dropped 3 replies · cancelled 1 approval · "New messages wait for you; no jobs run." · [Start]; controls card "Stopped since 14:05" · [Start] |
| 3 | Alice | G1: "@FUSHI is checkout down?" | Intake → Router | `arrived_while_stopped` | — | — |
| 4 | owner | `/fushi stop all` again | Cmd | — | audit `noop` | "Already stopped since 14:05." |
| 5 | owner | Start on the confirmation card | Intake: owner, token purpose `controls`, ref `stopped:<at>` → `KS.start` | flag off; the away list opened | `#daemon.status`; audit `killswitch started` | card edited "✓ Started at 14:20", no button; controls card "Running · nothing in progress" · [Stop]; DM "FUSHI started at 14:20 (stopped 14:05–14:20). Nothing interrupted was resumed." then the list (journey d) |
| 5′ | alt | `/fushi start all`, Start on the controls card, `fushi start` | same | same | same | same; "by the console" when it came from there |
| 5″ | alt | G1: `/fushi start all` | Intake: not stop or help | ordinary input (queued while stopped) | — | — |
| 6 | alt | `fushi stop` on the console | `KS.onChange` → Cmd | as 2 | as 2 | the same card, "by the console" |

### c. Stopping and starting one session

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | G1: `/fushi stop` quote-replying FUSHI's answer in E7 | Intake: owner stop, any mode → Cmd: `parentId` (then `rootId`) → `chat_messages.episode_id` → E7's session S7 | `Sess.stop(S7)` | `#session.updated {status: stopped}` | ✅ in G1; DM "Stopped: ALR-88123 triage in "Payments oncall". Reply `/fushi start` to this to resume it." (recorded as S7's line) |
| 1′ | alt | Stop on S7's progress card | Intake (stop token, built) → Sess.stop + Cmd's confirmation | as 1 | as 1 | the DM line |
| 1″ | alt | `/fushi stop` replying to a message with no session | Cmd | nothing | audit `owner.command no-target` | "That message isn't part of any session: nothing stopped." |
| 2 | owner | DM: "what's running?" (or `/fushi running`) | Intake (exact phrase, owner's DM) → Cmd → registry | the numbered list kept until the next one | audit | "1. ALR-88123 triage · "Payments oncall" · group · stopped 14:05 / 2. checkout retries · our DM · owner · topic T3 · waiting for you (a7) / 3. fushi M0 status · our DM · owner · working / 4. deploy question · "Checkout team" · group · warm / `/fushi stop <n>` · `/fushi start <n>`" |
| 3 | owner | `/fushi stop 3` (or `/fushi stop m0`) | Cmd: number, or unique label substring → `Sess.stop` | S3 stopped | `#session.updated` | ✅; DM "Stopped: fushi M0 status in our DM. Reply `/fushi start` to this to resume it." |
| 3′ | alt | `/fushi stop checkout` matching two | Cmd | nothing | audit | "2 match: 2. checkout retries, 4. checkout deploy. Use the number." |
| 4 | owner | G2: `/fushi stop` (not a reply) | Cmd: every session of G2 not stopped or closed | 2 stopped | `#session.updated` ×2 | ✅ in G2; DM "Stopped 2 sessions in "Checkout team": deploy question, flaky test. Reply `/fushi start` to this to resume them." |
| 5 | owner | DM: `/fushi start` quote-replying the line from 1 | Cmd: `stop_lines` → S7 → `Sess.resumeStopped` | S7 idle; its queued messages delivered in order as one turn | `#session.updated` | ✅; "Started: ALR-88123 triage; 2 waiting messages delivered." |
| 5′ | alt | `/fushi start 1` | Cmd: the last list | as 5 | as 5 | as 5 |
| 5″ | alt | `/fushi start 1` with the kill switch on | Cmd | nothing | audit | "FUSHI is stopped: `/fushi start all` first. Sessions stopped one by one stay stopped." |
| 5‴ | alt | G1: `/fushi start` as a reply | Intake | ordinary input | — | — |

### d. The arrived-while-away list

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | — | the Mac sleeps 07:00–09:15; five messages 06:58–07:40, one at 09:01 | — | — | — | — |
| 2 | fushid | reconnect 09:15, history read (built) | backfill: the 09:01 one is younger than 30 min → live, answered; the five older → `arrived_while_down`; `openArrivedList` numbers 1–5, alerts first | `#daemon.status` | audit `inbound.backfill {live: 1, queued: 5}` | the list (below) |
| 3 | owner | `/fushi handle 1 3 5` (also `1,3,5`, `1-3`) | Cmd → `pickArrived` → each picked message decided again → `Router.route`, in send order | 3 `handled`, 2 `skipped`; list closed | audit `owner.command handle {picked, skipped}` | "Handling 3 (5, 3, 1, in the order sent); skipped 2." then the answers in their chats, quote-replying each message |
| 3′ | alt | `/fushi handle all` / `none` | Cmd | all handled / all skipped | audit | "Handling all 5." / "Skipped all 5." |
| 3″ | alt | `/fushi handle` alone | Cmd | — | — | the open list again |
| 3‴ | alt | `/fushi handle 9` | Cmd | nothing | audit | "There's no 9: the list is 1–5. Nothing changed." |
| 3⁗ | alt | a picked message is itself `/fushi …` | Cmd | skipped, never routed | audit | "4 is a command: send it again to run it." (Q3) |
| 4 | Lark | two late redeliveries at 09:16 | Intake → numbered 6–7 | — | — | "2 more arrived while away: 6. … 7. … `/fushi handle` covers 1–7." |
| 5 | fushid | no pick by 09:15 the next day | Away sweep (hourly) → `expireArrivedList` | skipped | audit `inbound.list_expired` | "The away list from 09:15 yesterday was skipped after 24 hours (5 messages)." |
| 5′ | alt | a stop while the list is open | KS (built) → `skipArrivedList` | skipped | — | the stop card adds "The open away list (5) was skipped." |

The list (one owner notice; more than 30 lines → the first 30, then "+N more: `/fushi handle` shows the rest"):

```
While I was away, 5 messages came that are too old to answer on their own:
"Payments oncall" 3 (2 alerts) · "Checkout team" 1 · our DM 1

1. 07:12 ⚠ alert bot · "Payments oncall": [P1] checkout-api 5xx rate 4.2% in region A…
2. 07:40 ⚠ alert bot · "Payments oncall": [resolved] checkout-api 5xx rate back under…
3. 07:05 Alice · "Payments oncall": is the refund job stuck again?
4. 07:31 Bob · "Checkout team": can you look at the flaky test in…
5. 06:58 you · our DM: remind me to check the canary after lunch

Reply /fushi handle 1 3 5 (ranges like 1-3 work), /fushi handle all or /fushi handle none.
Unanswered, they're skipped at 09:15 tomorrow.
```

### e. FUSHI added to a group

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | Bob | adds FUSHI to "Payments incident room" (G5) | Lark `bot_added {addedBy: Bob}` → Intake: audit; `groupMetadata` (no messages) → Groups | `groups` row `undecided`; token `setup`, ref G5, choices `allow_oncall` `allow_team` `ignore` `leave`, 7 days | audit `chat.bot_added setup-card` | **FUSHI was added to a group** · Group: Payments incident room · Added by: Bob Li · Members: 42 · From outside the company: 0 · Other bots: 2 · Suggested kind: oncall (the name says "incident") · "Nothing was posted there and none of its messages were read." · [Allow as oncall] [Allow as team] [Ignore] [Leave group] |
| 2 | Bob | G5: "@FUSHI hi" | Intake: `chat-not-allowlisted` | dropped | audit | — (nothing in G5) |
| 3 | owner | Allow as oncall | Intake: owner, token redeemed → Groups: bot still a member → ACL writer: `{id: G5, kind: oncall, mode: mention, answer: everyone}`, validated, atomic write, hot reload | row `allowed` | audit `chat.card_click accepted`, `acl.changed {chatId, before, after}` | card edited "✓ Allowed as oncall · answers everyone who @mentions FUSHI · `/fushi mode 5 active` to read every message · `/fushi alert-source` for its alert bots" |
| 3′ | alt | Allow as team | as 3 | kind `team` | as 3 | "✓ Allowed as team …" |
| 3″ | alt | Ignore | Groups | row `ignored`; ACL unchanged | audit | "Ignored: FUSHI reads and posts nothing there. `/fushi groups` brings this card back." |
| 3‴ | alt | Leave group | Groups → `adapter.leaveGroup` | row `left` | audit `chat.bot_removed` | "Left the group." |
| 3⁗ | alt | the ACL write fails validation | ACL writer | nothing | audit `acl.changed refused` | card stays; DM "Not changed: <reason>. The last good ACL stays in force." |
| 4 | — | 3 members from outside the company | Groups | Allow writes the entry without `allowExternalMembers` | dropped `external-members`; sends refused by the membership check | red card, "Warning: 3 members are from outside the company. FUSHI won't serve this group while they are members, even if you allow it. Leave group suggested."; after Allow "✓ Allowed as team, but not served while 3 members are from outside the company." |
| 5 | owner | taps a card for a group FUSHI has since left | Groups: membership says not a member | nothing | audit `group.setup rejected left` | card edited "FUSHI is no longer in this group: nothing changed." |
| 6 | Carol | a click on any FUSHI button (third time) | Intake (built): ignored `not-owner` → Cmd.nonOwnerClicks | — | audit `chat.card_click ignored` | "Carol Tan clicked FUSHI's buttons 3 times; only your clicks count. I won't mention them again." |
| 7 | — | a member from outside the company joins G1 | Intake (built) → Cmd.outsideMemberJoined | — | audit | "1 person from outside the company joined "Payments oncall". FUSHI won't post there while they're a member." |
| 8 | fushid | 7 days undecided, `groups.leaveUndecidedAfterDays: 7` set | Groups sweep | left; row `left` | audit | "Left "Random 2": no decision in 7 days." (off by default, Q4) |
| 9 | fushid | first setup: FUSHI is already in 3 groups not in the ACL | Groups: `listGroups` (new) | 3 rows `undecided` | — | one summary card (`setup_list`, owner addition 2026-11-13): a row per group (name, members, outside members, suggested kind, any warning) with that row's own [Oncall] [Team] [Ignore] [Leave] and token; a click decides only its group through the setup path and the row is edited in place to its outcome; at most 10 rows a card (Lark's 30 KB cap), more as further cards; at most 50 groups, then one line "… and 4 more: `/fushi groups`". Fewer than 3: one card each |
| 9′ | Lark | 3 or more `bot_added` within 3 s (a burst redelivered after fushid was down) | Cmd waits 3 s for more | rows `undecided` | — | the same summary card |

### f. Groups and the ACL from the DM

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | `/fushi groups` | Groups: ACL + `groups` rows + `listGroups` | numbers kept until the next list | audit | "1. "Payments oncall" · oncall · active · everyone / 2. "Checkout team" · team · mention · everyone / 3. "Release notes" · team · post_only / 4. "Random 2" · undecided since 11-10, added by Bob / 5. "Vendor sync" · ignored · ⚠ 3 from outside the company / `/fushi groups <n>` sends a group's card again." |
| 2 | owner | `/fushi groups 4` | Groups | a fresh setup card (the old one's token revoked) | audit | the card |
| 3 | owner | `/fushi kind 2 oncall` | ACL writer: `kind` only | — | audit `acl.changed` | ""Checkout team": kind oncall (was team). Its default dial is serious now." |
| 4 | owner | `/fushi mode 3 post_only` | ACL writer: `mode`, `answer` removed | — | audit | ""Release notes": post_only (was mention). Only you are heard there: `/fushi stop`, or an @mention to summon FUSHI. FUSHI posts there only when you tell it to." |
| 4′ | alt | `/fushi mode 3 mention` | ACL writer | `answer: everyone` | audit | "… mention (was post_only), answering everyone. `/fushi allow 3 <people>` narrows it." |
| 5 | owner | `/fushi allow 2 lark:u_alice lark:u_bob` | ACL writer: `answer` | — | audit | ""Checkout team": answers Alice Wong and Bob Li only." (Q2) |
| 6 | owner | `/fushi ignore 2` | ACL writer: entry removed; row `ignored` | — | audit | ""Checkout team": no longer served; everything there is dropped. `/fushi groups 2` to allow it again." |
| 7 | owner | `/fushi alert-source` | Groups: bots dropped `sender-is-bot` in served groups, last 7 days (audit) | numbers kept | — | "Bots seen in served groups: 1. lark:cli_a1… in "Payments oncall" (14 messages since 11-06) / 2. … `/fushi alert-source add 1` reads it there as data." |
| 8 | owner | `/fushi alert-source add 1` (or `add 1 all`) | ACL writer: `alertSources` entry, chats merged | — | audit | "Reading lark:cli_a1… in "Payments oncall" as data. Its alerts start triage only in active groups; this one is active." |
| 8′ | alt | `/fushi alert-source remove 1` | ACL writer | — | audit | "Not reading lark:cli_a1… anywhere now." |
| 9 | owner | a change that fails validation | ACL writer | nothing | audit `acl.changed refused` | "Not changed: alertSources.0.chats.0: chat not in the allowlist." |

### g. Memory, jobs, settings, stickers

| # | Message | Component | Owner sees |
|---|---|---|---|
| 1 | `/fushi memory list` (`persona` or `repo:<id>`) | `memory.list` | "persona (12): oncall-handover · deploy-windows · … / repo:pay (3): …" |
| 2 | `/fushi memory show oncall-handover` | `memory.show` | the fact's title and text |
| 3 | `/fushi memory forget oncall-handover` | `memory.forget`, audited with its diff | "Forgotten: oncall-handover ("Handover is at 10:00 …"). Ask me to undo it if that was wrong." |
| 4 | `/fushi jobs`, `/fushi jobs show\|pause\|resume\|delete\|run\|edit <n\|id>`, `/fushi login [<id>]` | T13's scheduler (`Scheduler.commands()`), the same calls as `jobs.*` and `logins.*` | the numbered list and the scheduler's own lines ([scheduler](scheduler.md) journeys h, j) |
| 5 | `/fushi saved 30` (or as a reply, that message's topic) | audit `owner.saved {minutes, topicId}` for T19 | "Logged 30 min saved on T3 payments-retry." |
| 6 | `/fushi voice off` / `on` | persona config `voice.on`, written like `sessions.internalHosts` (validated, atomic, comments kept); the session header and reply path read it | "Voice off: plain replies, only ✅/👀 reactions." |
| 7 | `/fushi stickers off` / `on` | persona config `voice.stickers` | "Stickers off." |
| 8 | `/fushi sticker` as a reply to a sticker in the DM | the sticker label card (built separately) | its label and explanation card |
| 9 | `/fushi skills …`, or asking FUSHI ("turn off the team's metrics skills") | skills management ([skills walkthrough §6a](skills.md)); asked in words, the owner session's `skills_list` and `skills_request` ([§6c](skills.md)): a change waits for the owner's tap on a card naming each skill | the lock's lists, or the card, then "Disabled `team:querying-metrics` for owner sessions …" |
| 10 | asking FUSHI ("add this host as a credentialed one", "let FUSHI code in app") | the owner session's `config_request` ([config-requests walkthrough](config-requests.md)): `show` reads config.yaml or repos.yaml; a change on the allowlist waits for the owner's tap on a card saying what it widens; fushid restarts to run it on trial | the card, then "Applied to config.yaml …", and after the restart "Your config.yaml change is in effect" |
| 11 | asking FUSHI ("update the acme pack") | the owner session's `pack_request` ([config-requests walkthrough §3](config-requests.md#3-packs-through-fushi)): an install or update from the pack's registered source, on a card listing each tool it adds, changes or removes, policy.yaml's changes and every file with its size and text changes; fushid restarts to run it on trial | the card, then "Installed pack acme …", and after the restart "Your pack acme change is in effect" |

### h. Input that isn't a command

| Input | Outcome | Audit |
|---|---|---|
| anyone else's `/fushi …`, in any chat | ordinary input (dropped, or routed by the chat's rules) | `acl.decision` only |
| an alert source's `/fushi stop` | data only (`canCommand` false) | `acl.decision alert` |
| the owner's command other than stop, help, person or allow in a group | ordinary input under the group profile | `acl.decision` |
| the owner's `/fushi person @Alice role QA` or `/fushi allow @Alice @Bob` in group G1 (owner request, 2026-11-13) | taken like the group help (`acl.decision` reason `owner-person` / `owner-allow`): the person is the mention's ID from the message, never its name; `allow` sets G1 only (`<chat>` left out, or naming G1; another chat is refused); answered in the DM, ✅ on the command in G1, nothing posted in G1, never a model; the command is a `command_messages` row | `owner.command` (`mentioned`), `people.write` / `acl.changed` |
| the same from anyone else in G1 | ordinary input (routed by G1's rules, or dropped) | `acl.decision` |
| a command sent while fushid was away, older than the live window | on the away list, never run (3⁗ when picked) | `inbound.backfill` |
| a command sent while away, younger than the live window | run on reconnect, in send order (sessions §9 item 35) | `owner.command` |
| a card click by anyone else, or a value the registry doesn't hold | ignored / rejected (built, T5) | `chat.card_click` |
| a session's attempt at a `setup` or `controls` form | refused by the reply path (built, T9) | the tool's refusal, in the transcript |

---

## 2. Command contract

### 2.1 Grammar

The help text lists these groups in this order, one example each; `/fushi help <command>` gives the row's detail.

| Group | Command | Where | Does | Console |
|---|---|---|---|---|
| Stop and start | `/fushi stop all` · `/fushi start all` | stop: any allowlisted chat; start: DM | the kill switch, like Ctrl+C | `fushi stop` · `fushi start` |
| | `/fushi stop` as a reply | any allowlisted chat | the replied message's session | `fushi sessions stop` |
| | `/fushi stop` alone | any allowlisted chat | every session in that chat | — |
| | "what's running?" · `/fushi running` | DM | the numbered session list | `fushi sessions list` |
| | `/fushi stop <n\|label>` · `/fushi start <n\|label>` · `/fushi start` as a reply | DM | one session | `fushi sessions stop\|start` |
| Groups | `/fushi groups [<n>]` | DM | the list; a group's setup card again | — |
| | `/fushi kind <chat> team\|oncall` | DM | the kind only | ACL file |
| | `/fushi mode <chat> mention\|active\|post_only` | DM | the mode | ACL file |
| | `/fushi allow <chat> everyone\|<person>…` | DM; in a group for that group, `<chat>` left out | allows the group, or sets whom it answers | ACL file |
| | `/fushi ignore <chat>` | DM | removes it from the allowlist | ACL file |
| | `/fushi alert-source [add\|remove <bot> [<chat>\|all]]` | DM | bots seen; read one as data, or stop | ACL file |
| Away list | `/fushi handle <numbers>\|all\|none` · `/fushi handle` | DM | picks; the rest are skipped / shows the list | `fushi start` prints counts |
| Memory | `/fushi memory list\|show\|forget …` | DM | as the console | `fushi memory …` |
| Jobs | `/fushi jobs [list\|pause\|resume\|delete\|run <n\|id>]` | DM | T13 | `fushi jobs …` |
| Stickers | `/fushi sticker` as a reply to a sticker · `/fushi stickers on\|off` | DM | the label card · stickers | config.yaml |
| Settings | `/fushi voice on\|off` · `/fushi saved <minutes>` | DM | voice · time saved (T19) | config.yaml · — |
| Help | `/fushi` · `/fushi help [<command>]` | DM; in a group the owner's help is answered in the DM | the help text | — |

### 2.2 Parsing

| Rule | |
|---|---|
| Recognised | text (mentions of FUSHI removed, trimmed) starting `/fushi` followed by a space or the end; case-insensitive words; in the DM also exactly "what's running?" (optional `?`, curly or straight apostrophe, "whats") |
| Arguments | split on spaces; `"quoted names"` kept whole; numbers `1 3`, `1,3`, `1-3`; extra arguments → the command's usage line, nothing done |
| `<chat>` | a number from the last `/fushi groups`, a unique part of a group's name in quotes, or its internal ID; ambiguous or unknown → "2 groups match …" / "No group …". In a group (`allow`): left out, or that group's number, ID or whole name |
| `<person>` | an @mention (the ID the platform gave for that mention, by its place in the message's `mentionSpans`: never matched by name, so two people of one name are told apart; a mention with no ID is refused), a number from the last `/fushi people`, an internal ID, or a name (people notes, then the groups' member lists; several matches → a card). `allow` takes several: mentions, IDs and comma-separated names in any mix. FUSHI's own mention is removed before parsing |
| `<n\|label>` | a number from the last "what's running?", or a unique case-insensitive part of a session's label |
| Numbers last | until the next list of the same kind (in memory and the registry); every reply names its target, so a stale number is visible |
| Unknown | "Unknown command `x`. Did you mean `/fushi y`? `/fushi help` lists them." (edit distance ≤ 2 or a prefix; no suggestion otherwise) |
| Reply target | `parentId`, then `rootId`: a T18 confirmation line (`stop_lines`), then `chat_messages.episode_id` → its session, then a card token's `refId` (`stop`, `approval`) |
| Never | passed to a session, the router or the model; stored in a transcript; returned by `chat_history` or a quote chain |

### 2.3 Who and where

| Sender | Owner's DM | Allowlisted group (any mode) | Other chat |
|---|---|---|---|
| verified owner | every command | `/fushi stop …` (all forms), `/fushi help`, `/fushi person …` and `/fushi allow …` (that group); the rest ordinary input | dropped (not allowlisted) |
| anyone else, an alert source | dropped (`dm-not-owner`) | ordinary input | dropped |

Commands work while stopped. Clicks (setup, controls, stop confirmation, progress Stop) count only from the verified owner, redeemed against the registry (built, T5).

### 2.4 Replies

| Part | Rule |
|---|---|
| Ack | ✅ reaction on the command where it was given; fushid's own, so it goes out while stopped and in `post_only` groups |
| Answer | one owner notice in the DM (OwnerDm), fixed text, no model; it goes out while stopped |
| Stop lines | recorded in `stop_lines (message_id, session_ids)`; `/fushi start` replying to one resumes those sessions |
| Kill-switch card | purpose `controls`, ref `stopped:<stoppedAt>`, one choice `start`; edited "✓ Started at HH:MM" on any start; sent for every stop, console ones included |
| Times | the Mac's local time, `HH:MM` (dates `MM-DD` when not today), like the controls card |

### 2.5 Audit

| Row | When | Refs |
|---|---|---|
| `owner.command` | every command, done or not | `chatId`, `messageId`, `verb`, `outcome` (`done`, `noop`, `refused`, `unknown`, `no-target`), targets as IDs and numbers; never free text |
| `acl.changed` | every ACL write or refusal | `chatId` or `botId`, `before`, `after`, `via` (`command`, `setup_card`, `auto_allow`) |
| `group.setup` | card sent, decided, auto-allowed (`owned-by-owner`, `owned-by-bot`), rejected (`left`, `replaced`) | `chatId`, `choice` |
| `owner.saved` | `/fushi saved` | `minutes`, `topicId` |
| existing | `killswitch`, `session.stop`/`start`, `chat.card_click`, `inbound.backfill`, `memory.forget` (with diff) | — |

---

## 3. Resolved defaults

| # | Point | Default | Reason |
|---|---|---|---|
| 1 | Controls card | built (T5): a new card at every start as the DM's top notice (pin only where refused), the one before retired; "Running · 1 working · 1 waiting for you · 2 warm" | owner decision 2026-11-12; tasks.md's "pinned" is outdated |
| 2 | Bot menu | not used: the two menu items are removed in the developer console; `bot_menu` events are audited and ignored (`no-menu`) | owner decision; the controls card replaces it |
| 3 | Kill-switch confirmation | a card for every stop, whatever started it; its Start does `start all` | §14; one place to start from |
| 4 | Missed messages | judged by age (built): younger than 30 min handled live (commands included), older ones listed; arrivals while stopped all listed | sessions §9 item 35 |
| 5 | Picked messages | decided again by the ACL, then routed in send order as if just arrived; dropped ones counted in the reply | the ACL may have changed meanwhile |
| 6 | List expiry | hourly sweep in Cmd (not only `inbound.list`); the owner is told | 24 h rule, T13's sweep doesn't exist yet |
| 7 | List size | 30 lines a message, alerts first; `/fushi handle` alone shows the rest | Lark message length, readability |
| 8 | Bare `/fushi start` in the DM | shows what can start (the kill switch, stopped sessions); starts nothing | no guessing which |
| 9 | Allow from the card or `/fushi allow` | `mode: mention`, `answer: everyone`, no `allowExternalMembers`; `/fushi allow` without a kind is `team` | §6 |
| 10 | Back from `post_only` | `answer: everyone` | the schema refuses `answer` on post_only, so nothing is kept |
| 11 | ACL writer | YAML edited in place (comments kept), validated with `aclSchema`, atomic rename; re-read first if the file's stamp changed | same as the config.yaml writer in `network/access.ts` |
| 12 | Setup card token | 7 days; `/fushi groups <n>` reissues; a click checks membership first | matches the auto-leave window |
| 13 | First-setup cards | 3 or more groups at once: one summary card (10 rows a card, at most 50 groups, then one line); fewer: a card each | no card storm |
| 14 | Alert sources | offered from bots dropped `sender-is-bot` in served groups (audit, 7 days), not from the setup card | Lark's member list omits bots |
| 15 | Voice and stickers | persona config `voice: {on, stickers}`, written by the command, kept in memory | §16 says "edit the persona config"; the schema has no such keys yet |
| 16 | `/fushi saved` | an audit row; the topic of the reply's episode, else the DM's last work episode, else none | T19 counts from the audit log |
| 17 | Session list | working, waiting for you, warm and stopped sessions; idle ones without a process left out | matches the controls card counts |
| 18 | Non-owner clicks notice | once per person per fushid run, by name | T5 built the count |

## 4. Gaps and open questions

| # | Found | Where | Resolution |
|---|---|---|---|
| G1 | `decide()` takes only `/fushi stop` in groups; the owner's group `/fushi help` would be ordinary input | `src/core/acl/decide.ts` `isStopCommand` | add help to the group exception; design change 2 |
| G2 | The stop confirmation line has no link to its session (`recordOwn` drops the episode for a DM post about a group session) | `router.ts`, registry | new `stop_lines` table |
| G3 | No way to list the groups FUSHI is in | adapter contract | `listGroups` (Lark `im.v1.chat.list`) |
| G4 | No person-name lookup for list lines and notices (only `addedByName` via `groupMetadata`) | adapter contract | `personName(id)`, cached; fallback "someone" |
| G5 | Undecided, ignored and left groups aren't recorded anywhere | registry | new `groups` table; the ACL stays the truth for allowed ones |
| G6 | `expireArrivedList` runs only on `inbound.list` | `protocol/handlers.ts` | default 6 |
| G7 | `KS.start` has `TODO(T18)` for the list; `AwayNotifier` is the stopgap | `killswitch`, `compose.ts` | Cmd sends the list; `AwayNotifier` removed |
| G8 | `voiceOff`/`stickersOff` ports exist but aren't wired from config | `manager.ts`, `compose.ts` | default 15 |
| G9 | The owner's commands and fushid's answers can reach a model through `chat_history` and quote chains | `chatlog.ts`, router quote chain | filter the owner's `/fushi` lines and `stop_lines`/command answers |
| G10 | `/fushi jobs edit` has no grammar | §16 | with T13 |
| G11 | The kill-switch card needs a Start that isn't the controls card's | card purposes | purpose `controls`, ref `stopped:<at>` (no migration); intake already maps its `start` |
| G12 | Approvals G8 (locale) pointed at T18 | approvals walkthrough | local `HH:MM` in T18 text; approval cards stay UTC; English only |

Open questions for the owner (each has a default):

- **Q1. Decided (owner, 2026-11-13):** `/fushi help` from the owner in a group is answered in the owner's DM, with ✅ on the command in the group.
- **Q2. Decided (owner, 2026-11-13):** `/fushi allow <chat>` sends a card with a `multi_select_person` picker filled with the group's members (open_ids as `options`), Save / Everyone in the group / Cancel; typed names stay a shortcut, with buttons when a name is ambiguous. Live check 2026-11-13: the picker renders with names and avatars, and a form submit arrives as `action.form_value.<name>: [open_id, …]` (an array, even for one pick) with the button's `value` and `name`. Today's `cardFormInput` takes only the first pick, so T18 reads every pick for this field.
- **Q3. Decided (owner, 2026-11-13):** a `/fushi` command picked from the away list is skipped with "send it again", never run.
- **Q4. Decided (owner, 2026-11-13):** off. An undecided group stays, every message dropped, listed as undecided in `/fushi groups`; no auto-leave setting in M0.
- **Q5. Decided (owner, 2026-11-13):** person arguments take @mentions, resolved from the message's mention list; the owner's `/fushi person …` and `/fushi allow …` (that group) work in a group too, answered in the DM like the help.

## 5. Build list (T18)

Each item names the "Done when" clause of T18's row it meets.

- [x] Cmd in `src/core/commands/`: parser (§2.2), help and per-command help, unknown with closest match, audit rows (§2.5); wired in `compose.ts` in place of `unwiredHandlers().commands` → *each command works only from the owner … audited, never reaches the model*
- [x] Intake: "what's running?" in the DM goes to Cmd; `decide()` takes the owner's group help (G1) → *the same text from anyone else … or any other command in a group is ordinary input*
- [x] Kill switch: `/fushi stop all` (any chat), `/fushi start all` (DM), controls-card clicks, the confirmation card with Start (G11) via `KS.onChange` for every stop; repeats answered "Already …" → *work while stopped and confirm in the DM; the confirmation's Start button starts FUSHI*
- [ ] (owner, live) Live: the controls card is a new top notice at each start, the old one "Replaced"; Stop → "Stopped since HH:MM" with Start; Start → back → *controls card live check (reworded, design change 3)*
- [x] Session stop and start: reply target (§2.2), bare stop per chat, `<n|label>`, `stop_lines` (G2), DM lines, ✅ acks; progress-card Stop gets the line too → *reply-targeted stop stops exactly that session; bare stop in a group stops only that chat's; stop in any allowlisted chat, start outside the DM is ordinary input; replying `/fushi start` resumes it*
- [x] "what's running?" from the registry with working / waiting / warm / stopped (default 17) → *answered from the registry*
- [x] Away list: the numbered DM list at start and after each history read (alerts first, 30 lines), follow-ups for late numbers, `/fushi handle` (ranges, re-decide, send order, commands skipped), hourly expiry with a notice; `AwayNotifier` removed (G7) → *nothing … answered until the owner picks; picked routed in arrival order, the rest skipped; unanswered list skipped after 24 hours* (by age: design change 5)
- [x] Groups: `groups` table (G5), `listGroups` (G3), the setup card on `bot_added` and at first setup (default 13), clicks with membership check at click time, `/fushi groups [<n>]`, optional auto-leave (Q4) → *being added posts nothing and sends one setup card; Ignore or no decision leaves it unmonitored; a card for a left group does nothing; `/fushi groups` lists allowed, ignored and undecided*
- [x] ACL writer (default 11) and `/fushi allow`, `ignore`, `mode` (with `post_only`), `kind`, `alert-source` (default 14) → *each click … updates the ACL through validation and hot reload; outside-company group stays unserved after Allow; `/fushi kind` changes only the kind*
- [x] Card clicks by anyone else or a model change nothing (built, T5/T9; a test per card purpose) → *a card click from anyone but the owner, or by the model, changes nothing*
- [x] Notices: non-owner clicks (G4 for the name), outside member joined
- [x] `/fushi memory …` on `PersonaMemory`; `/fushi jobs …` answering "arrives with T13" until then; `/fushi saved`; `/fushi voice`, `/fushi stickers` (G8, default 15); help lists `/fushi sticker`
- [x] `chat_history` and quote chains leave out commands and their answers (G9)
- [x] Bot menu: drop the `fushi_stop`/`fushi_start` routing (default 2)
- [x] People notes (owner addition, 2026-11-13): `personas/<persona>/people.yaml` (0600) by person ID (`name`, `role`, `team`, `notes`), every write a `people_writes` row with its diff and an audit row, `/fushi people [undo]` and `/fushi person <name|id|n> [role|team|note <text>|clear <field>]` (ambiguous names get buttons); owner sessions read everything (`person_info`) and write through `remember`'s `person` target on the owner's own DM instruction; group sessions get `who_is` (name, role and team of their own group's members, never notes); coding sessions nothing
- [x] Sticker changes in words (owner addition, 2026-11-14): owner sessions' `sticker_update` (`ref` of a sticker seen in the session's chat; `description`, `note`, `real_person`, `person` as an @mention or a name, `audience` added the card's way, `redescribe` through the describer), gated like `forget`/people notes (the owner's own DM message; in a marked session only when it asks about a sticker), person and audience only on a real-person sticker, every change a `sticker_writes` row with its diff and an audit row; `undo` with `s<N>` or `sticker` reverts one, refused when the sticker changed since
- [ ] (owner, live) Owner, live: remove the two bot-menu items in the developer console; Q1–Q4

## 6. Design changes to apply

For the next docs pass on `docs/design/design.html` and `docs/m0/tasks.md` (not edited here):

1. **§16 Owner commands:** add `/fushi help [<command>]` and bare `/fushi` (grouped list, one example each; details per command). "An unknown `/fushi` command gets the list of commands" becomes "Unknown command `x`. Did you mean `/fushi y`? `/fushi help` lists them."
2. **§6 Inbound checks, §14 Stopping:** in a group the owner's `/fushi help`, `/fushi person …` and `/fushi allow …` (that group) are taken like `/fushi stop` and answered in the DM (Q1, Q5); "any other command in a group … is ordinary input" gains those exceptions. **§16:** a person argument may be an @mention, resolved by the mention's ID (Q5).
3. **§14 Stopping, §16 (the controls card), T5 and T18 rows:** the card is not pinned and not posted once: every start posts a new one as the DM's top notice (a pin only where refused) and retires the one before; it shows working / waiting for you / warm. Drop "if the card was unpinned or deleted, the next start posts and pins a fresh one". T18's live check becomes: each start brings a new top-notice card and greys the old one; Stop → "Stopped since HH:MM" with Start; Start edits it back.
4. **§14, §16, §3 capabilities, T5:** no bot menu. Drop "its clicks stay handled as a fallback" and the bot-menu capability; the owner removes the two items. The reason (a bot menu shows to everyone) can stay.
5. **§14 Kill switch, §15 Restart behaviour, T18 "Done when":** "nothing that arrived … or was sent while fushid was down is answered until the owner picks it" and "a message sent before fushid started is listed, never answered" become by age (sessions §9 item 35): younger than the live window is handled live, older waits on the list; everything that arrived while stopped waits. The stopgap plain-text count is replaced by the numbered list.
6. **§6 Adding FUSHI to a group, §16, T18:** "the same click can mark one or more bot members as alert sources" can't work on Lark (its member list omits bots: a count only). Alert sources are added with `/fushi alert-source`, which offers the bots seen posting in that group (in its audit log, and in each served group's last 50 messages: Lark never pushes other bots' messages, so the history is where they show).
7. **§6 Inbound checks (ACL changes), §16:** `/fushi mode … mention|active` gains `post_only` (sessions §9 item 22); add `/fushi ignore <chat>`; define `<chat>` (a number from `/fushi groups`, a quoted name, or the ID) and the `/fushi allow` and `/fushi alert-source` forms (§2.1).
8. **§6, §16:** `/fushi groups` and first-setup cards need the adapter to list the groups it is in (`listGroups`); the contract has no such call.
9. **§16 voice and stickers:** "Edit the persona config at the terminal" needs persona config keys (`voice.on`, `voice.stickers`); the commands write them like `sessions.internalHosts`.
10. **§14 Kill switch, "Still goes out":** add fushid's ✅ ack on the owner's own command.
11. **§4 Talking privately / §10 chat history:** the owner's `/fushi` commands and fushid's answers to them are left out of `chat_history` and quote chains, so they never reach a model.
12. **§16 `/fushi jobs`:** `edit` answers with how to change a job in words (T13), and `/fushi login [<id>]` records a tool login.
13. **tasks.md:** T18's row drops "pinned" (three places) and the bot menu, adds help, `post_only` and `/fushi ignore`, and rewords the away-list clause by age; the status table's "the pinned controls card" (T5) becomes "the controls card".
