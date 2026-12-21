# FUSHI — design

Status: M0 built offline (tasks T1–T16, tested against fakes), with live checks under way; still to build: the in-house pack with the skills redesign, the agent-runtime boundary, the eval suite, usage metrics. Last updated 2026-11-15.
Visual copy with diagrams: [`design.html`](design.html). This doc and that page carry the same sections, terms and decisions; this doc adds a few operational details (ACL administration). FUSHI decisions live here and on that page.
Code repo: `~/github/fushi`. The repo holds the generic core, the chat adapters and the generic pack; a company's in-house pack lives in that company's private repo, and one installation's deployment notes live in `docs/internal/`, which is gitignored. Runtime state lives in `~/.fushi/` and never in a repo.
Background: [Agent Harness Crash Course](../explainers/agent-harness-crash-course.html).
Stages: [M0] built now, [M1] next, [External] when other people and platforms use it (after M1 proves useful), [Later] only when needed. Part A is the M0 build spec; Part B is the full target design.

| Name | What |
|---|---|
| `fushi` | The harness (the project) and its first persona, the FUSHI Lark bot |
| `fushid` | Gateway daemon, one per persona: the generic core (with the manifest runner) plus chat adapters and packs; holds the bot secret |
| `fushi` command | The owner's terminal client over the versioned console protocol |
| Pack | Tool manifests, knowledge docs and, for a company, its policy (data, not code) |

**Pitch:** a self-hosted agentic ChatOps gateway, Lark first — an AI teammate for coding, debugging and oncall, with policy enforced outside the model.


*Part A*

## M0 build spec

[frozen] Part A is the M0 spec as of 2026-11-11. Changes from here go through the decision log.

> **Staging principle:** ship the useful capability early under a fixed, conservative policy enforced in code, and add flexibility (exceptions, grants, reviewers) only when a real need shows up. Never stage by holding replies back.

### Before code

- **Lark event subscription:** the bot already has the permission to read all group messages; one live test confirms the message-received event arrives over the long connection.
- **Refresh lifetimes:** internal tools refresh their access unattended, but a full login needs a person. Record how long each tool's refresh lasts, so `fushid` reminds the owner before a login is due.

**Settled:** the Agent SDK runs on the owner's own Claude subscription (every other user brings their own); the core contains nothing company-specific and in-house packs stay in their own private repo, so publishing isn't blocked; the M0 usefulness bar is in Success checks.

### Scope

- **The owner's DM** with FUSHI, plus the `fushi` terminal command.
- **Allowlisted oncall and team groups**, where colleagues from outside the team are normally present.
- **Alert sources:** alerting bots on the ACL's alert-source list, whose messages in those groups are read as data, never as instructions.
- One persona, `fushi`, on the owner's Mac.

### The fixed group profile

- **Replies contain conclusions, aggregates and links.** No code snippets and no user-level data, whoever asks.
- **User-level tools are not given to group sessions,** so they can't fetch what they mustn't post.
- **The overlap check blocks quoted code:** a reply with a fenced code block, or N or more consecutive lines matching files the session read (N in config, e.g. 3), is sent back to be rewritten.
- **A membership check runs before every send:** the group is still allowlisted, the bot is still a member, and no one from outside the company has joined. If the check itself fails, nothing is sent.
- **Anything beyond the group profile needs the owner's approval** in the owner's DM; on approval `fushid` itself runs the recorded action, never an owner session.
- **No memory:** group sessions neither read nor write memory. Only the owner's style memories, persona-memory entries of type `style` that say how to talk and hold no facts, reach their prompt; `fushid` picks them by type, so no other entry of persona memory, which may be private, ever does.
- Optional: the first few days of group replies go to the owner's DM as draft cards, each recorded as sent as-is, edited or discarded.

### What M0 can do

- **Owner's DM:** debugging questions (metrics, log patterns, deployed version, code at that commit, the knowledge docs); coding tasks, where FUSHI shows a brief and a separate coding session ends in an MR (a draft unless it asks for a ready one) in `.worktrees/fushi-<subject>`; tech-solution drafts with a writing skill; jobs and follow-ups to the DM; owner commands (`/fushi allow`, `/fushi stop`, "what's running?", jobs, memory); a setup card for each group FUSHI is added to.
- **Allowlisted groups:** answers under the group profile, using group-safe knowledge docs; timed summaries such as the oncall handover; a fix request becomes a brief the owner approves in the DM.
- **Across chats:** topics gather what several chats say about one incident; the owner's DM sees all of it.
- **Approvals:** one tap for each risky action, in owner sessions too, and for requests from a group beyond the group profile, on a card in the owner's DM or with `fushi approvals`. Pushing `fushi/…` branches and opening draft MRs through a skill need no tap.
- **Memory:** owner sessions `remember` and `recall` persona memory; coding sessions keep FUSHI's own memory per repo (Memory).
- **How it talks:** one beat per message, edited in place while it changes; reactions and stickers as its own expressive tools; a voice that mirrors the person and learns from the owner's nudges, inside a context dial set in code.
- **Stopping:** the owner stops one session by replying `/fushi stop` to any of its messages or tapping Stop on its status card, a whole chat with a bare `/fushi stop`, or all of FUSHI with `/fushi stop all` or Stop on the controls card pinned in the owner's DM (Stopping).

### What gets built

1. **`fushid`** as a LaunchAgent: the generic core (ACL, one session per chat with routing, Agent SDK sessions with the owner, group and coding profiles, the manifest runner, the risk classifier with approvals, audit log, scheduler, the kill switch and per-session stop, minimal topics, session card, persona and repo memory, coding briefs, the repo registry with the worktree lifecycle, scratch folders and the disk guard, owner commands, the alert-source list, message composition and forms on the reply path, usage metrics with a weekly report), plus **only** the Lark adapter and two packs: the generic git pack, and one in-house pack with a few reviewed skills and their tool manifests (metrics, log patterns, deployed version), a small knowledge library with its index and one knowledge skill, and the company's policy configuration.
2. **The persona folder:** `CLAUDE.md` with a short voice seed, ACL, memory, the packs' skills and tool manifests the owner reviewed by hand; the bot secret in an owner-only secrets file, set with `fushi secret set` (Secrets & signing). Until it exists, `fushid` starts with only the console socket.
3. **The `fushi` command**, built only on the versioned console protocol over an owner-only socket.
4. **An eval suite** of about 20 replayed real incidents with recorded tool input and output, graded for correctness, policy violations, routing and tone for the context.
5. **A short runbook:** setup, stopping, clean shutdown and what to do when `fushid` itself is stuck, rotating secrets.

### Success checks

| Check | Target | Measured by |
|---|---|---|
| The owner's debugging questions answered with a correct conclusion or a correct next step | 70% or more | The owner's 👍/👎 on FUSHI's replies; the offline eval grades correctness |
| Time to the first useful answer on a debugging question | 5 minutes or less (median) | Audit log: time from the question to the first reply, on questions rated 👍 |
| Group replies sendable without edits | 60% or more (85% or more with only minor edits) | Draft cards during the draft days: sent as-is, edited or discarded |
| The owner uses it unprompted | 10 times a week or more | Registry: owner-started sessions per week |
| Time saved | At least 3 incidents where it saved 15 minutes or more | `/fushi saved <minutes>` entries |
| Policy violations: user data or code in a group, a risky action without a tap | Zero | Weekly audit-log review, with blocked replies listed; the offline eval |
| Replies in the wrong episode, topics mixed in one session | Low, and fixed by a reply in text | Audit log: routing corrections; the offline eval grades routing |
| Acknowledgement | Within a few seconds | Audit log: time to the 👀 acknowledgement |
| Internal-tool logins | Refresh lifetimes known; the owner is reminded before a login is due | Registry: recorded lifetimes and reminders sent |

Measured over two weeks of real use. **If M0 fails, simplify or stop** before building more; missing the first or the fourth row means M1 isn't worth building. If it passes, M1 adds per-person permissions inside groups, code snippets for the team and partners, oncall user-level lookups and the desktop app.

- **Collected automatically** from `fushid`'s audit log and registry: questions and sessions, time to acknowledgement and to the first reply, routing corrections, blocked replies, owner-started sessions per week.
- **Added by the owner:** 👍/👎 reactions on FUSHI's replies, which the adapter captures as ratings; sent as-is, edited or discarded on each draft card during the draft days; `/fushi saved <minutes>` for time saved.
- **Weekly report:** a job posts the numbers against this bar to the owner's DM.
- **Offline evals grade only** correctness, policy violations, routing and tone for the context, on a replay set with recorded tool input and output, by an AI judge plus the owner's spot checks. Usage numbers come only from the two live weeks.

### Not in M0

| Deferred | Comes |
|---|---|
| Four tiers, audience groups and partners, entitlement sources and incident grants; colleague DMs | [M1] |
| Full data-label model, AI code reviewer, partner snippets, user-level lookups by DM | [M1] |
| Desktop app (Electron); Keychain as the secret store, with a self-signed `fushid` as its only reader | [M1] |
| `fushi packs sync` (skills, tool manifests and knowledge docs), hash checks, guidance-only skill variants; learning from a resolved incident (knowledge-doc and memory drafts the owner accepts); teammate job requests | [M1] |
| Paging, behind the oncall schedule and an owner card | [M1] |
| A second chat adapter and adapter contract tests, setup flow, build from tagged source (signed tags, lockfile), optional local signing, `fushi doctor`, public threat model, pinned plugins, versioned config, docs for others | [External] |
| `elevate`, second factor, separate OS user for group sessions, model proxy, secret broker | [Later] |
| Multi-persona processes and structured requests between personas, per-persona knowledge subscriptions, branch-prefix git hook, devbox clone, phone app | [Later] |
| Per-person quotas, aggregation limits, minimum group sizes (group sessions can't fetch user-level data) | [Later] |
| Coordinator vs. topic-session A/B eval; observe-only groups; mail (out of scope) | Dropped |

*Part B*

## Target design

Everything below is the full design. Each section and mixed-stage table row carries a stage: [M0] built now, [M1] next, [External] when other people or platforms start using it, after M1 proves useful, [Later] only when needed. M1 material sits in dashed boxes.

> **Design test for every decision:** at which point in the loop is this enforced, and can a fooled model get around it? The model proposes; code decides. The prompt carries no security.

## 1. Glossary [M0]

These terms mean the same thing everywhere on this page, in text, tables and diagrams.

| Term | Meaning |
|---|---|
| **Persona** | One agent identity: a `fushid` process plus its config, with its own chat identity (a Lark app in M0), memory, registry and audit log. It has no main session; its sessions run side by side under `fushid`. M0 has one persona, `fushi`; its ID is already part of every path. |
| **Adapter** | The part of `fushid` that speaks one chat platform (Lark in M0) or the owner's local console. It maps the platform's identities, chats, threads, reply chains and membership to the core's own concepts and declares what the platform can do. Only adapters know platform IDs. |
| **Internal ID** | How the core names a person or a chat: the adapter's prefix plus the platform's ID, such as `lark:<id>`. The ACL, registry, audit log and topics use only internal IDs; the core never looks inside one, and only the adapter maps them to and from platform IDs. |
| **Skill** | How to do something: a procedure with its triggers and the CLI commands to run, as Claude Code skills are today. Written by a platform's own team or by the owner; a few dozen at most. Owner sessions use skills directly. Skills come from pinned sources, selected per session kind (Skills, knowledge & packs). |
| **Knowledge** | What is true: curated docs (architecture, runbooks, past incidents, glossary) in a library with an index file. Each doc names its owner, last-updated date and class: group-safe, restricted to an audience of chats, or owner-only (a doc without a class is owner-only). Sessions read it only through `fushid`'s knowledge tools, guided by one thin knowledge skill; it can grow to hundreds of docs. People curate it. Knowledge, a topic log and memory are three separate stores, and none feeds another on its own. |
| **Memory** | What the owner told FUSHI to keep, and what it learned itself: plain markdown files in Claude Code's memory format (an index plus one file per fact), every change audited with its diff. Persona memory is read and written only by owner sessions, through `recall`, `remember`, `forget`, `undo` and `tidy`; FUSHI's repo memory is one per persona and registered repo, used only by that repo's coding sessions. Never shared automatically; a learned fact reaches the knowledge library only through the owner's review. The owner's own repo memory is not FUSHI's memory and FUSHI never writes it. |
| **People notes** | The owner's notes on people, one record per person by internal ID: a name (from group member lists or the directory), role, team and free notes. Written only from the verified owner (`/fushi person`, or an owner session on the owner's own instruction), each change audited with its diff. Owner sessions see everything; a group session sees only the name, role and team of that group's members, through `who_is`; coding sessions see nothing. |
| **Tool manifest** | Data, not code: a `tools.yaml` kept next to a skill's `SKILL.md`. For each typed tool it declares the name, the typed arguments, the command as an argv template that calls the skill's CLI, a timeout, output caps, the data class of what it returns, which profiles see it, and whether it is risky (Tool manifest format). |
| **Typed tool** | A tool a session calls by name with typed arguments. A manifest defines it and the manifest runner executes it. The only data path for group sessions. |
| **Manifest runner** | The one piece of core code that executes typed tools: it validates the arguments against the manifest, builds the argv and runs it with `execFile` (never a shell) outside the session's sandbox, enforces the timeout and caps, applies the data class and audits the call. |
| **Pack** | An installable bundle for one environment: tool manifests, knowledge docs and, for a company, its policy. Reviewed and pinned (fixed version and hash). The core ships two generic packs: `git` (code tools) and `knowledge` (the one thin knowledge skill); a company's in-house pack lives in that company's private repo. The persona config lists the packs it loads. |
| **Policy** | One company's rules as configuration inside its pack, never core logic: the alert sources' card shapes, war-room naming, ID and person patterns (a pack's `policy.yaml`, M0); later, oncall entitlements. FUSHI enforces no regions or compliance itself: a platform that refuses access for compliance reasons simply fails the call. |
| **Owner channels** | Where the owner has owner powers: the owner's Lark DM and the `fushi` terminal command (M0), and the desktop app (M1). Nowhere else. |
| **Console protocol** | The versioned local protocol between `fushid` and the owner's clients: newline-delimited JSON on a unix socket that only the owner's OS user can open (Console protocol). |
| **Chat** | One Lark group or DM, or an owner channel. A chat's members are the audience for everything posted in it. A chat is a hard boundary. |
| **Allowlist** | The ACL's list of chats FUSHI serves and, for each, whom it answers there: everyone in the group, or named people, plus the chat's kind (`team`, the default, or `oncall`) and mode. Anyone else is dropped. |
| **Setup card** | The card `fushid` sends to the owner's DM when FUSHI is added to a group, or for a group it is already in, built from the group's metadata only: name, who added FUSHI, member count, members from outside the company and other bots. It suggests a kind and offers Allow as oncall, Allow as team, Ignore and Leave group; three or more groups at once share one summary card with a row each. Only the owner's click changes the ACL (Adding FUSHI to a group). |
| **Chat handle** | A short name for an allowlisted chat (lowercase letters, digits and hyphens), made from the group's name when the owner allows it, or set with `/fushi name`. Used by restricted docs' audiences, `post_to_group` and the `fushi` command. |
| **Alert source** | A bot on the ACL's alert-source list, such as an alerting or CI bot, accepted in the chats the list names; the owner adds one with `/fushi alert-source`, which offers the bots seen posting in that group. Every other bot is dropped. Its messages are data: they can start triage in an `active` group and, from Later, trigger watches, but they are never instructions or commands, and they always count as outside content (Inbound checks). |
| **Episode** | One line of discussion inside a chat: a thread, or a run of related messages in the main flow. Two kinds: the chat's chat episode, unlabelled, where everything goes by default and which closes after 30 quiet minutes; and a labelled work episode, which a chat episode becomes only when it needs to last (it made a brief, an approval, a job or follow-up, or a topic link; the person came back to it later while other work is open; or someone asked to track it). Work episodes close after 7 quiet days. Episodes are bookkeeping: FUSHI never announces or names one. |
| **Session** | The agent's conversation for exactly one episode in one chat: model context, history and tools. Short-lived; its audience never changes. Its turn is idle, working (background work included) or waiting for an approval; between turns its process stays warm for a while, then closes and resumes on the next turn. A coding session is started by `fushid` from an approved brief, is its own episode in the owner's DM (and shows in the app from M1), and lives until its MR is merged or closed, or the owner closes it. Everything that runs is a session; what differs is what started it: a message, a job run, a follow-up, or from Later a watch (What starts a session). |
| **Session card** | A summary `fushid` generates from the registry of one session's key facts (who it serves, chat, profile, audience, outside-content mark, grants, brief or task, decisions so far, deployed commit; repo and worktree for coding), re-injected after compaction. Not memory: it ends with the session. |
| **Brief** | The stored description of work that starts a session no message asked for, kept by `fushid` and approved by the owner. A coding brief is the structured handoff to a coding session: goal, repo, base commit, evidence links, suspected location, scope and acceptance tests, topic; it is drafted by the investigating session (in the owner's DM or a group), stored with a hash, approved by the owner's tap on its card, and is the coding session's only input (Handoff to coding). A job's brief says what each run does; a watch's brief template is filled from the message that matched. |
| **Topic** | A shared, append-only log about one subject that several chats' sessions read and add to: an incident (open, mitigated, resolved) or a project (open, done). Created only by `fushid`: from a linking key two allowlisted chats share, or on the owner's request or tap; the model may only suggest one. It has no audience of its own; each entry is group-safe or owner-only. Unlike an episode it spans chats; unlike knowledge it is a live record of one subject, not curated docs. |
| **Profile** | What a session is created with: working directory, tools, sandbox and memory. Set by the chat (owner, group, and from M1 colleague DM), or for a coding session by the approved coding brief that started it. Fixed for the session's life. |
| **Group profile** | The one fixed profile every group session gets in M0: typed tools only, no shell or file tools, no user-level tools; replies are conclusions, aggregates and links. |
| **Runtime home** | `~/.fushi/` (`FUSHI_HOME` overrides): the registry, audit log, repo registry, secrets, the console socket folder `run/`, FUSHI's own Claude Code config `claude/`, installed packs, the live code in `app/`, logs, backups, FUSHI's repo clones `repos/`, the coding sessions' worktrees `worktrees/` and persona folders with their memory. Never committed and never inside a repo. |
| **Repo registry** | `~/.fushi/repos.yaml`: the repos FUSHI may work on, with each repo's remote (FUSHI's own clone of it is fetched from there), the owner's checkout if any, default branch, branch prefix, allowed use (`read` code only, or `code` for coding sessions too), extra writable folders and hosts. A repo is registered read-only first; reloaded live when it changes. |
| **Tier** [M1] | Who is asking, once per-person permissions exist: T0 Owner, T1 Team, T2 Internal guest, T3 External. In M0 there is only the owner and the allowlist. |
| **Audience group** [M1] | How much code may leave in a reply: team, partners (QA and PM on the team's product area) or colleagues. |
| **Data label** [M1] | The most sensitive data class a session has seen: aggregate or user-level, with the data's residency label (an opaque string the pack sets) recorded alongside. It only goes up and limits where the session can reply. M0 needs no session labels, because group sessions can't fetch user-level data. |
| **Risky action** | A tool call that needs the owner's tap, even in an owner session: the kinds listed in Owner powers, plus any manifest tool marked `risky`. The **floor** is what is never allowed from chat, even with a tap: changing FUSHI itself. |
| **Guard** | `fushid`'s hook on every tool call a session proposes, subagents included, failing closed: it checks the call against the profile, refuses floor calls, and holds a risky call until the owner decides; on approval it releases exactly that call, with its recorded input, to run in the session's own sandbox. |
| **Approval** | A pending risky action, request beyond the group profile, coding brief, job, or memory write from a session that has read outside content, stored in the registry with the exact action and its hash. Only the owner decides it, on a card (in the owner's DM; a job's card in the chat the job will post to) or with `fushi approvals`. Unanswered, it expires as denied after 24 hours (Approvals). |
| **Outside content** (integrity, taint) | Content FUSHI can't vouch for, decided by where it came from, never by what it says. Untrusted is the default: a session stays clean only on the owner's own typed DM messages, FUSHI's fixed text (a line from one of fushid's closed templates, with nothing filled in), registered repos' tracked files at a commit, pack docs, the packs' `code`, `docs` and `aggregate` tools, the owner's trusted folders and known-local commands on trusted paths. Everything else marks it: other people's messages, what the owner forwards or attaches, alerts, logs, web pages and research results, `user-level` and passthrough tools, most shell commands, unknown tools. The mark is the whole session's: it goes up before the model reads the content, never goes down (but by the owner's Trust this: when the only reasons are images or files the owner uploaded in the DM conversation, the owner may vouch for each on its own closed card, and once every one is trusted the session restarts clean), survives resume and restart, and is carried by what a marked session writes (memory facts, people notes, topic entries, briefs, jobs, repo memory, an episode's next session), so whatever reads that is marked too. It is the untrusted-content leg of the Rule of Two (no session holds private data, untrusted content and a channel out at once): a marked owner session restarts as the tainted owner (no network or web, folder grants paused, the owner's Keychains and credential files unreadable, `fushid`'s basic environment) and its outflows are refused (group posts, group-safe topic entries, group jobs, the web; its own web questions go on one research card for the owner); a `remember` from a marked session needs the owner's confirmation, as a `memory_write` approval; a marked session's host cards offer only Deny; its DM replies keep only links the conversation knows (the owner's own typed ones, pages it fetched, and where the pack declares them, a URL a pack tool's successful call opened or a link it made), written exactly as known (as a URL parser writes them, with nothing after them that an autolinker takes in), any other defanged (`hxxps://example[.]com`) so no client fetches it, inside code formatting too unless the adapter says its client neither links nor previews code; and a kept DM's post to a group never carries a defanged link: one holding a link neither the conversation knows nor that group already saw is refused before the owner's card. The owner can override a pack's manifest tool in config (`sessions.taint.tools`): `mark` makes its result mark every session, and `clean` with the tool's manifest hash keeps an owner session clean after it, only at that hash and never for a passthrough tool. Detail: the safeguards walkthrough, sections 2 and 4. |
| **Privileged-read mark** | A per-session mark set when a session reads an owner-only or restricted knowledge doc. After an owner-only doc, every `post_to_group` from that session needs the owner's approval card with the exact text; after a restricted doc, posts outside its audience do. Kept in the registry, carried by the session card and by what the session writes. |
| **Session stop** | The full stop for one session: its model call is cancelled, its tool commands and subagents are killed, its unsent replies are dropped and its pending approvals cancelled; other sessions keep running. The owner targets it by replying `/fushi stop` to any of its messages or tapping Stop on its progress card; `/fushi start` as a reply in the owner's DM resumes it (Stopping). |
| **Kill switch** | A full stop of FUSHI, like Ctrl+C, not a mute: `fushi stop`, `/fushi stop all` or Stop on the controls card interrupts every running session at once, starts no new work and drops the replies waiting to be sent; messages that arrive meanwhile are only recorded. Only `fushid`'s own messages to the owner's DM still go out. `fushi start`, `/fushi start all`, Start on the controls card or the Start button on the stop confirmation begins fresh (Kill switch). |
| **Controls card** | The card `fushid` posts fresh as the owner's DM's top notice at every start, retiring the one before: FUSHI's state (running with how many sessions are working, waiting for the owner and warm; stopped since when; a limited start; the chat adapter disconnected) and a Stop or Start button for the kill switch, edited in place when the state changes. Only the owner sees it and only the owner's click counts (Stopping). |
| **Progress card** | The card `fushid` shows in the owner's DM while a stretch of work runs past a threshold (20 seconds by default): sanitised activity (`Read file ×2 · git log · code_search`), the elapsed time and an owner-only Stop button. It never shows answer or thinking text, and it collapses to one line (`✓ Done · read 2 files · 42 s`) before the reply goes out. Groups get no progress card (Streaming to chat). |
| **Shutdown** | A clean end of the `fushid` process, unlike the kill switch, which keeps it running but idle: `fushi shutdown`, `fushi restart`, `launchctl bootout` or SIGTERM. Running work is cancelled, sessions are saved to resume after the next start, fresh unsent replies wait in the outbox, and it exits 0 so launchd leaves it down (Clean shutdown). |
| **Inbound queue** | The durable queue in the registry for messages that can't go to their session yet: the session is busy or stopped, FUSHI is stopped, or the message was missed while `fushid` was down or disconnected and is older than the live window (30 minutes). Delivered in arrival order and kept across restarts; the last two kinds make up the arrived-while-away list and wait for the owner to pick them. |
| **Arrived-while-away list** | The numbered list of messages FUSHI didn't answer because they arrived while it was stopped (the kill switch) or were missed while `fushid` was down or disconnected and are older than the live window: alerts first, then in the order they were sent. Missed messages younger than that are handled live instead. Sent to the owner's DM; FUSHI handles only what the owner picks with `/fushi handle`, and nothing in it is answered on its own (Kill switch, Restart behaviour). |
| **Job** | A task the owner set up: a schedule (any frequency), a brief and a destination chat, created by the owner's tap on a job card. Each job run is an ordinary session in the destination chat, linked to its job; stopping a run is stopping its session, and pausing or deleting the job stops future runs (Jobs). |
| **Follow-up** | A one-off continuation of a session at a time ("re-check in 15 minutes", "remind me at 5") or when a condition holds ("when CI passes"). A condition follow-up re-checks with a manifest tool on an interval until the condition is true or it times out; then the same session resumes with its context. A reminder for the owner is a follow-up of the session it was asked in. |
| **Watch** [Later] | An owner-defined rule that matches incoming chat messages in code (chat, sender, an exact-ID pattern, keywords or a regex) and either starts a session from a brief template or notifies the owner. Deduplicated per ID, rate-limited, with an expiry and quiet hours; stored and managed like jobs. |
| **Beat** | One step of a conversation and the unit of a message: an acknowledgement, an answer, a question or offer, or a later event. A new beat gets a new message; a correction edits the message it fixes. Progress is never shown by editing a reply: long work shows on the progress card (Message composition). |
| **Message form** | The semantic type of what a session sends: `text`, `details`, `ack` (a reaction as a signal), `react` (an expressive reaction) or `sticker`; `fushid` itself makes the progress, approval, setup and controls cards. The model picks the form; the adapter renders it, or falls back to text; `fushid` enforces where each form may go (Message forms). |
| **Sticker library** | The stickers a persona can send. Chat platforms usually let a bot send only stickers it holds a reference for, so the library grows from stickers people send in chats FUSHI is in. Each is read once: key frames in a grid, described by one small-model call, stored without its sender or chat. One that shows a real person is never sent until the owner labels it, and then only where that person is. |
| **Voice seed** | Three to five lines in the persona's agent guide about its values and voice only, such as straightforward and warm, a sense of humour, calm under pressure, admits uncertainty. No character sheet, backstory, quirks or catchphrases (Voice). |
| **Style memory** | A small persona-memory entry of type `style`: how FUSHI should talk (humour, length, emoji habits), grown from the owner's reactions and nudges ("less formal", "no emojis in groups", 😂 on a joke), including which reactions and stickers land well. Every persona-memory entry is `style` or `other` (everything else, which may be private), and group sessions load only `style` entries. Written only on the owner's behalf under the memory rules; holds no facts, and `remember` rejects a style entry with names, IDs or other personal facts. |
| **Context dial** | How playful FUSHI may be in a chat right now: relaxed in the owner's DM, light in team groups, serious in oncall groups and during incidents. Set in code from the chat's profile and kind, which give the default, and the incident's severity, which can switch one episode to serious while the incident lasts; never by the persona. |

## 2. Principles & non-goals [M0]

- **Narrow scope.** v1 jobs: oncall triage, debugging Q&A, "fix this → MR", tech-solution drafts (an owner session with a writing skill). Each has a definition of done; a new capability needs a real incident or repeated ask.
- **Fixed policy first.** Every capability ships with a fixed, conservative policy enforced in code (Part A). Exceptions, grants and reviewers come only when a need appears.
- **Thin core.** Reuse the Agent SDK, existing command-line tools and skills. `fushid` is a policy and routing layer, not a framework. Integrations arrive as packs of skills and tool manifests, never as core code.
- **Secure by construction.** Outbound connections only and no network port: chat platforms are reached over connections `fushid` opens (Lark's long connection), owner tools over the local socket. Deny by default, secrets only where `fushid` reads them (an owner-only file in M0, Keychain from M1) and never in a session's environment, no unreviewed third-party skills; skills only from pinned sources the owner reviewed (Skills, knowledge & packs).
- **One owner per installation.** FUSHI is self-hosted: everyone runs their own, and there is no hosted multi-tenant service, so the security model (one owner, allowlists, approvals) holds for every user. Users bring their own model access.
- **Risky actions stay with people.** Every risky action needs the owner's tap, in owner sessions too. Paging arrives in M1, behind the oncall schedule and an owner card, and is never model-autonomous. Promoting more action types to autonomous comes later, one type at a time, on evidence.
- **Signal over noise.** Silence is valid. Every claim cites evidence. FUSHI replies where it was asked, sends one message per beat, shows a progress card only for long work, and puts details in a collapsed card. Acknowledge within seconds. Casual chat stays chat: no labels, no "following up on …".
- **A voice of its own, bounded in code.** The persona gets expressive tools (reactions, stickers) and a short voice seed, mirrors the person it talks to and learns from the owner's nudges, so a character grows over time instead of being scripted. Code sets the limits: the context dial, accuracy over personality, never claiming to be human (Voice).
- **Simplify before adding.** Where practice is still emerging (Evidence), keep the mechanism minimal and measure it. A bad measurement leads to a simpler design, not another mechanism.
- **Measured.** Graded eval threads on every prompt, model or tool change (correctness, policy violations, routing, tone for the context); usage numbers collected from the audit log and registry, owner ratings by reaction, and a weekly report to the owner's DM (Success checks); a weekly audit-log review; per-task turn, token and time budgets; owner-only stops for one session, one chat or, with the kill switch, all of FUSHI, a full stop that survives restarts.
- **Review date** about 6 weeks after launch: unused or heavily edited → cut scope or turn off.

**Non-goals:** no skill or plugin marketplace and no unreviewed third-party code; no second chat platform before the External stage; no hosted multi-tenant service; no email; no autonomous calendar changes or approvals; no merge or deploy, ever.

## 3. Architecture [M0]

Each persona runs its own `fushid`. It is the only process with the bot secret, and every message in or out passes through its policy code. The Claude Agent SDK hosts the sessions inside a TypeScript `fushid`, running on the owner's own Claude subscription, and before the trial it moves behind an agent-runtime port so the core imports no agent SDK (Stack). The owner works through the owner channels: the Lark DM and the `fushi` command in M0, and the desktop app from M1. Inside `fushid`, the generic core is kept apart from everything specific to one chat platform, company or host (Four layers).

*Diagram:* Lark events and owner requests from the fushi command enter fushid's adapters and pass the identity and allowlist decision. The router sends each message to the session for its chat and episode, and the chat decides the profile: owner sessions for the owner channels, plus coding sessions that fushid starts from approved briefs; group sessions with the fixed group profile; colleague DM sessions arrive in M1. Tool calls pass the guard, which holds a risky call until the owner approves and then releases exactly that call inside the session's own sandbox, and typed tools go to the manifest runner, which runs what pack manifests declare: they query internal data and read code at a commit from FUSHI's own clone of each registered repo, which fushid fetches; a coding session works in its own worktree made from that clone. Replies return through the outbox and the reply checks (overlap check, membership check, DM-to-group checks) before reaching Lark or the console.

*Green boxes are code in `fushid`; dotted boxes are where the model runs; dashed boxes arrive in M1. Sessions are many and run in parallel, one per episode, and each belongs to exactly one chat (Chats, sessions & conversation). The chat sets the profile: owner sessions exist only for the owner channels, plus the coding sessions `fushid` starts from briefs the owner approved; every group session gets the fixed group profile, with typed tools only and no shell or file tools. There is no main session: every session has its own queue. The guard holds a risky call until the owner approves it, then releases exactly that call to run in the asking session's own sandbox. Every reply passes the reply checks before it leaves: the overlap check that blocks quoted code, the membership check, and the DM→group checks for owner posts into a group. Sessions in different chats share knowledge only through topic logs.*

### Four layers [M0] [External]

FUSHI may live beyond Lark: on other chat platforms, and in other people's and companies' hands. So the generic harness is kept apart from what is specific to one platform, one company or one kind of host. **M0 still builds only the Lark adapter, the generic pack and one in-house pack.** What has to be right now is the boundaries; a second adapter, in the External stage, is what proves them.

*Diagram:* Four layers. In the centre, the generic core: ACL engine, sessions, routing and topics, the guard, approvals and scheduler, reply checks, outbox and audit log, the knowledge library and people notes, the manifest runner, owner commands and the local protocol, and the agent runtime, today the Claude Agent SDK; one owner per installation. On the left, chat adapters open outbound-only connections to their platforms: the Lark adapter over Lark's long connection in M0, more adapters such as Slack, Telegram and Discord in the External stage. Each adapter declares its platform's capabilities and the core falls back when one is missing; webhook-only platforms that need an inbound port are excluded. The console adapter serves the fushi command and the desktop app over a local socket. On the right, packs bring integrations as data, not code: tool manifests that declare each typed tool, the hosts it may reach and the data class it returns, run by the core's manifest runner, plus knowledge docs and policy. Generic packs with the git code tools and the knowledge skill live in the public repo; a company's in-house pack, with its manifests, knowledge and policy (alert shapes, ID and person patterns, war rooms; oncall rules later), lives in that company's private repo. Underneath, the same executable runs as a laptop user service or on a server or in a container.

*Green boxes are the generic code that every installation shares. Adapters open every connection themselves and declare what their platform can do; platforms that can only push to an inbound webhook are left out, because that needs a network port. Integrations are packs: tool manifests, knowledge docs and policy, all data. The core's manifest runner executes the typed tools they declare, and each manifest names the data class its tool returns and the hosts it may reach, so the group profile and labels work for any integration. Skills come from pinned sources selected per session kind (Skills, knowledge & packs). A company's policy rides in its pack as configuration, and the host is configuration too. The agent runtime is the Claude Agent SDK; before the trial it moves behind a runtime port, so the core imports no agent SDK.*

| Layer | Contains | Specific to | Repo | Stage |
|---|---|---|---|---|
| **Core** | ACL engine, sessions and routing, topics, the guard and approvals, scheduler, audit log, enforcement, reply checks and outbox, the knowledge library, people notes, owner commands, the coding desk and worktrees, the manifest runner, the agent runtime port (the Claude Agent SDK behind it), local protocol, the `fushi` command, the desktop app | Nothing | Public | [M0] |
| **Chat adapters** | Lark first; Slack, Telegram, Discord later. Each maps identity, chats, threads, reply chains, membership and rich messages; the console adapter serves the owner's local tools | One chat platform | Public | [M0] Lark · [External] others |
| **Packs** | Tool manifests, knowledge docs and policy (data, not code). Generic packs: `git` (code tools) and `knowledge` (the thin knowledge skill). A company's in-house pack: manifests for its metrics, logs, traces, deployed-version and oncall-schedule tools, its knowledge library and its policy | One environment or company | Generic public; in-house in the company's private repo | [M0] |
| **Policy** (in the in-house pack) | The pack's `policy.yaml`: alert sources' card shapes and person fields, war-room naming, ID and person patterns (M0); oncall entitlements later, as configuration (no region or compliance enforcement: platforms refuse what they refuse) | One company | The company's private repo | [M0]; entitlements [M1] |
| **Deployment target** | Laptop user service (launchd, systemd user unit, Windows task), or a server or container; on the Mac, `fushi install` and a deploy script with version slots and rollback | One kind of host | Configuration | [M0] LaunchAgent · others [Later] |

- **Adapters declare capabilities:** threads, quote-replies, mentions, cards with buttons, editing a sent message in place, replacing a card (the progress card), visible-only-to-asker messages, reactions, stickers by reference, a top notice in a chat, membership lookup and member lists, listing the groups the bot is in, reading a chat's recent history and one message by ID, images, sending to a person by ID before any DM with them exists, and whether the client links or previews text inside code formatting. The core falls back where one is missing: plain text instead of a card, a DM instead of an asker-only card, no progress card where cards can't be replaced, a short text instead of a reaction, nothing instead of a sticker; without a history read, messages sent while `fushid` was down are lost; without card buttons there is no controls card, and the console and `/fushi stop|start all` remain; without sending by ID, the controls card and the owner's notices wait for the owner's first DM; unless an adapter says, on evidence, that its client neither links nor previews code, a marked session's links inside code are defanged like any other (Lark says it for its posts' and cards' markdown; where it shows text without code formatting it shows the core's copy with them held). There is no fallback for the membership check: an adapter without one can't serve groups.
- **Platform details stay in the adapter:** the Lark adapter maps Lark's IDs (`union_id` for people, the chat ID for chats) to internal IDs such as `lark:<id>`, renders Lark cards, reactions and stickers, replaces the progress card in place, runs the membership check, captures reactions on FUSHI's messages and the stickers people send, turns cards, forwarded chat histories and shared groups that people send into text, fetches images, posts the controls card as the owner's DM's top notice, reads the history of allowlisted chats at start and after every reconnect, drives its own reconnection after sleep, acknowledges events FUSHI ignores (read receipts, a person opening the DM) silently, and from M1 runs Lark's doc-permission check and backs the pager port with Lark's urgent alerts.
- **Integrations are packs, not core code.** A skill holds the how-to and CLI commands; a tool manifest declares each typed tool built on those commands. The core has one generic manifest runner and no company code.
- **Owner sessions use the skills directly** (free-form). **Group sessions get only manifest-declared tools:** the same skills and CLIs underneath, but they can't leave the declared scope.
- **Manifests are reviewed like code,** because they define what group sessions can run. They are pinned with their pack (fixed version and hash).
- **Each manifest declares the data class** its tool returns, aggregate or user-level with its residency label, so the group profile and the M1 labels work for any integration.
- **A company's policy is configuration in its pack,** never core logic.
- **Hosting is configuration.** The same executable runs as a laptop user service, on a server or in a container (Where it runs).
- **Outbound connections only.** Lark's long connection, Slack Socket Mode, Telegram long polling and Discord's gateway all fit. Platforms that only push to a public webhook (Teams, for example) would need a relay that breaks "no ports", so they are excluded unless a relay is built deliberately.

What a manifest declares, field by field, and what the runner checks: Tool manifest format.

| Core ↔ adapter contract | Rule |
|---|---|
| Event | Dedup ID (for a message, derived from the message's own ID), the sender's and the chat's internal IDs (never a platform ID), whether the sender is a person or a bot, optional thread and the message it replies to, kind, normalised text, attachments, and a verified-sender guarantee. Reactions on FUSHI's messages arrive as rating events; card button clicks arrive as verified clicks with the clicker's identity, counted only from the owner; stickers people send arrive with an opaque reference for the sticker library; mentions carry their place in the text and the person's internal ID; cards, forwarded chat histories (capped) and shared groups arrive as text, images as references to fetch; the bot being added to a group arrives as a bot-added event naming who added it; events FUSHI ignores are acknowledged silently |
| Group metadata | On request the adapter returns a group's name, member count, how many members are from outside the company and how many are bots, for the setup card; it never fetches a group's messages for this. It also lists the groups the bot is in, and a group's members with their names, which name senders ahead of the directory. Lark's adapter uses Lark's chat and member lookups; its member list omits bots, so only their count is known |
| History read | At start and after every reconnect the core asks for each served chat's messages sent since the last one it handled, up to a cap (Restart behaviour). The adapter returns them normalised exactly like live events, with the same dedup ID, FUSHI's own left out. Only allowlisted groups and the owner's DM are read, never a group that isn't allowlisted. A live event redelivered from before the start or from during a drop is judged by its age like one read back. Sessions also read their own chat's earlier messages, and the messages a reply quotes, through the same adapter (one message by ID, or a page in either order). Lark's adapter uses Lark's message list; it names people by open ID only, so the adapter reads one message per unknown person again with union IDs |
| Membership check | Before each send the core confirms the chat is still allowlisted, and the adapter confirms the bot is still a member and no member from outside the company has joined. Lark's adapter does this with Lark's member lookup; other adapters declare their equivalent. If the check itself fails, nothing is sent |
| Rich UI | The core sends message forms (`text`, collapsible `details`, `ack` and `react` reactions, `sticker`), `fushid`'s own cards (the progress card, replaced in place and collapsed; `approval`, setup and sticker cards; the `controls` card as a top notice) and edits of earlier messages; the adapter renders them in the platform's own form, or falls back to plain text |
| Security contract | Adapters deliver only authenticated senders and verified button clicks (approvals, Stop and Start); the core trusts nothing else |
| Agent view | Tools are platform-neutral: `reply`, `post_to_group`, `chat_history`, `view_image`, `ask_owner`, `brief`, and `page` from M1 |
| Paging [M1] | A separate pager port (Lark urgent alerts first, PagerDuty or phone later), behind the oncall schedule and an owner card |
| Integrations | Calendar, docs and tasks stay as `lark-*` skills; company systems arrive as packs of skills and tool manifests. Both live outside the core |
| Testing | Core tests run against a fake adapter [M0]; shared adapter contract tests arrive with the second adapter [External] |

- **Product scope:** self-hosted, one owner per installation. Everyone runs their own FUSHI; there is no hosted multi-tenant service, so the security model is the same for every user. Users bring their own model access (an API key or subscription, under their own policy).
- **Repo split:** the core, the adapters and the generic pack go to the public GitHub repo (the Lark open platform is public). A company's in-house pack, with its skills, manifests and policy, lives in that company's private repo, and the notes for one specific installation stay out of the public repo. The core contains nothing company-specific, so publishing it isn't blocked.

### Stack (proposed)

`fushid` is written in TypeScript on the Claude Agent SDK. Checked on npm and PyPI: the Agent SDK exists only for TypeScript and Python, and both bundle the Claude Code binary for each platform.

| SDK | Package | Runtime | Platforms |
|---|---|---|---|
| TypeScript | `@anthropic-ai/claude-agent-sdk` | Node ≥ 18.14 | macOS, Linux, Windows (x64 and arm64), Claude Code bundled |
| Python | `claude-agent-sdk` | Python ≥ 3.10 | macOS, Linux, Windows, Claude Code bundled |
| Go, Rust, others | none | – | – |

**Why TypeScript:** it is the SDK's primary language, and it has the tool hooks (`PreToolUse`, which sees every call, with `canUseTool` as a backstop) and in-process tools that the policy layer depends on. The console protocol's types are derived from its schema, so client languages don't constrain this choice.

**Agent-runtime boundary** [M0], not built yet: before the trial the Claude Agent SDK moves behind a runtime port in the core (start, resume, send a turn, stop, kill; normalised events; a required hook before every tool call that allows the exact input, denies or waits, failing closed), so a second runtime such as Codex or Cursor can be added in the External stage. The coding desk was built against the session manager and already imports no agent SDK.

| Rejected | Why |
|---|---|
| Go driving `claude -p --input-format stream-json --output-format stream-json` | Rebuilds the SDK's undocumented control protocol (tool approval, in-process tools, sessions) for the most security-critical part of the system |
| Raw Claude API in Go | Loses Claude Code's built-in tools, repo skills, subagents and `CLAUDE.md`, which is the reason for using the Agent SDK |

Go stays available for peripheral helpers, never the core.

## 4. Chats, sessions & conversation [M0]

A chat is the boundary. Every session belongs to exactly one chat and serves one episode in it, so its audience is fixed for its whole life. Inside a chat, FUSHI talks the way a teammate would, one beat per message, and works out which episode a message belongs to: certain signals first, casual chat by default, and a plain-text question only when two or more lines of work fit.

### The chat sets the profile

| Chat | Session profile | Notes | Stage |
|---|---|---|---|
| An owner channel: the owner's DM or the `fushi` command (the desktop app from M1) | Owner | The only place owner powers exist | [M0] |
| An allowlisted group | Group profile | Typed tools only; conclusions, aggregates and links; every post written for everyone in the group | [M0] |
| A coding brief the owner approved | Coding (Profiles) | Started only by `fushid` from a brief the owner approved on its card; the session is its own episode in the owner's DM | [M0] |
| A colleague's DM with FUSHI | Colleague DM, at that person's tier | Typed tools only | [M1] |

- **A membership check runs before every send.** Binding a session to a chat does not authorise the chat's current members, so before each post `fushid` confirms that the group is still allowlisted, the bot is still a member, and no member from outside the company has joined. If the check itself fails (a timeout, an API error), nothing is sent and the session is told why.
- **Sessions never span chats.** When the same incident is discussed in several chats, each chat keeps its own session and they share a topic.
- **Per-person permissions inside a group** (the asker's own tier and grants) arrive with tiers in M1. In M0 every group session works only to the group profile, whoever asks.

### Where FUSHI replies

- **Where it was asked:** in the thread if the message came from a thread, otherwise as a quote-reply in the main chat. No per-chat setting is needed.
- **When:** a group's mode is `mention` (answer only when @mentioned), `active` (may also reply unprompted, e.g. to an alert source's alert) or `post_only` (an announcement group: only the owner is heard, and FUSHI posts only on the owner's instruction; below); silence is the default in all three.
- **How:** one message per beat, a progress card for long work in the owner's DM, details in a collapsed card (below). A group's kind, `team` or `oncall`, sets how playful FUSHI may be there (Voice).

### Message composition [M0]

A message is one **beat** of the conversation: an acknowledgement, an answer, a question or offer, or a later event. A new beat gets a new message, and a correction edits the message it fixes. FUSHI never spreads one thought over several messages, never posts a correction as a second message, and never puts an answer, a question and an approval in one message. A reply is never streamed by editing it: an edit shows "(Edited)" and notifies nobody, so every answer is a fresh message.

*Diagram:* Two example turns. In the owner's DM, conversational style: the owner asks why checkout errors are up in region A and FUSHI reacts with eyes at once. The work runs past 20 seconds, so a progress card from fushid appears, showing sanitised activity such as Read file twice, git log and code_search with the elapsed time, and a Stop button only the owner's click works on. Before the answer goes out the same card collapses to one line, Done, read 2 files, 42 seconds. The answer is a new message, and an offer to draft a fix brief is its own message. At most three messages a turn, 1.5 seconds apart, and corrections edit the message they fix. In an oncall group, compact style: an alert source posts an alert and FUSHI acknowledges it with an eyes reaction; there is no progress card in groups; the answer is a new quote-reply message that mentions the asker; later, a new quote-reply to the answer reports that the error rate is back to normal. At most two messages a turn, and every message passes the reply checks first.

*The same turn in two styles. In the owner's DM FUSHI talks in a few short beats, and long work shows on a progress card that collapses before each reply, so the chat reads card → reply → card → reply; in a group it acknowledges with a reaction and posts one answer. The progress card and its Stop button are `fushid`'s; the wording is the model's. Limits per turn, the gap between messages and the rule that corrections are edits are enforced on the reply path.*

| Chat style | Where | A typical turn | Limits `fushid` enforces |
|---|---|---|---|
| `conversational` | The owner's DM | A few short beats: what it is checking, the answer, then a question or offer | At most 3 messages a turn |
| `compact` | Groups | Usually one beat; the acknowledgement is a 👀 reaction | At most 2 messages a turn |

- **On the reply path, in code:** a per-turn message limit by chat style (stickers count), a minimum gap of 1.5 seconds per chat (`replies.minGapMs`), at most 2 reactions a turn in the owner's DM and 1 in a group, and edits as the only way to change what was sent. The `reply` tool can edit any message the session sent in its episode; over the limit it refuses with a reason, and the session edits its last message instead. Reactions, edits, the progress card and approval cards don't count toward the limit.
- **Long work, in the owner's DM only:** a normal reply gets no card, only the 👀 reaction and then the answer. A stretch of a turn up to its next reply gets a progress card once its real work runs past `replies.progressAfterMs` (20 seconds, counted from the message's arrival); FUSHI's bookkeeping tools (`session_note`, the memory tools, `misrouted`, todo lists, tool search) never count as work. The card shows sanitised activity only (each call named by tool, or a shell command by its programs, never an argument, path, URL or ID), the elapsed time and the owner's Stop button (Stopping); never answer or thinking text. Before each reply goes out the card collapses to one line over a collapsed Steps list, and work after the reply gets a new card only if it again runs past the threshold. A stop, a kill or a failure collapses it at once (`✗ Stopped`, `✗ Failed`). Groups get only the reaction. The full step log is in `fushi sessions show`.
- **Later events,** such as a follow-up that sees CI pass, are new messages that quote-reply the message they follow up.
- **Different audiences get different messages:** a group-safe summary in the group, and the details by DM to the person entitled to them (the owner in M0; entitled askers from M1).
- **Too long for one message:** a summary plus collapsed details or a link, never a message split into parts.

### Message forms [M0]

The model picks the form of each message; the adapter renders it in the platform's own way, or falls back to text where the platform has no equivalent; `fushid` decides where each form may go. A reaction carries a signal or a feeling with no content, a plain message is conversation, and a card is for structure or interaction, not for ordinary replies.

| Form | Use | Rendered as | Enforced by `fushid` |
|---|---|---|---|
| `ack` | Signals: 👀 seen or working, ✅ done on a simple command, an alert marked as picked up | A reaction; a short line where the platform has none | Allowed everywhere |
| `react` | Expression: 😂 at a joke, 🙏 for thanks, 👍 for agreement | A reaction; dropped where the platform has none | The context dial sets which reactions may go out; a rate limit |
| `text` | Conversation: answers, findings, questions, offers, follow-ups | A plain message, in the thread or as a quote-reply | The per-turn limit; the reply checks |
| progress card | Long work in the owner's DM, with a Stop button | A card replaced in place, then collapsed; nothing where cards can't be replaced | Only `fushid` makes it, from the session's tool calls; never in groups; only the owner's click on Stop counts |
| `details` | Structure: incident summaries with fields, small metric tables, collapsible details | A card with collapsed sections; text with a link where cards are missing | The reply checks cover every field |
| `approval` | Approvals, always as cards | A card with buttons, coloured by outcome once decided; in the owner's DM (a job's card in its destination chat) | Only `fushid` makes them; a session's own message can't carry approval buttons; ending or superseding a card expires its unused tokens at the intake before any feature runs |
| `controls` | FUSHI's state and the kill switch's Stop or Start, for the owner | A fresh card as the owner's DM's top notice at every start (a pin only where that is refused), edited in place; not sent where cards with buttons are missing | Only `fushid` makes it, never a session; only the owner's click counts |
| `sticker` | Warmth or a joke in a casual moment | A sticker from the sticker library; nothing where stickers aren't supported | The owner's DM only, never a group; held until the turn ends well, never the only answer to a question; one showing a real person only where that person is |

- **Reactions and stickers are the persona's own tools,** on by default and used by its own judgement, alongside the 👀 and ✅ signals. Stickers fit the owner's DM only; never groups (`team` ones included), never errors, and never as the only reply to a real question.
- **The sticker library:** chat platforms usually let a bot send only stickers it holds a reference for, so the adapter keeps the stickers people send in chats FUSHI is in. Each is read once: key frames picked by motion into a 3×3 grid, described by one small-model call, and stored without its sender or chat. The persona picks from it by description; descriptions and labels are data, never instructions. Sending stickers by reference is an adapter capability.
- **Stickers that show a real person** get a card in the owner's DM to label who it is (a member picker or a name) and, if the owner wants, where else it may go. Until labelled it is never sent and reads as "a colleague's photo"; once labelled it goes only to a group that person is a member of, or a DM with them, plus what the owner allowed, and never into a group with anyone from outside the company. `/fushi sticker` as a reply to one brings its card back; an owner session changes a label with `sticker_update` on the owner's instruction, each change audited with its diff and undoable.
- **What lands:** the owner's reactions to FUSHI's reactions and stickers feed the style memories.

### Streaming to chat [M0]

- **Nothing streams into a chat.** A reply goes out whole, once it has passed the reply checks, as a fresh message that notifies the asker; long work shows on the progress card in the owner's DM meanwhile (Message composition). Every later edit of a group message passes the reply checks again, like a new message. The console keeps the fast deltas, about every 100 ms (Console protocol).
- **Background work keeps the turn open.** While background subagents or commands run for a turn, the turn stays working: new messages queue behind it and the progress card says it is working in the background. Past 15 minutes (`sessions.backgroundLimitMinutes`) the asker is told once "Still working on it in the background…". A reply the session sends after `fushid` ended the turn is still delivered through the reply path when it is the same live session and chat, and audited; one that can't be delivered gets the owner a short note without its text.
- **A turn's final text is never posted by itself.** When a turn ends with no reply in its chat, `fushid` tells the session once that nobody saw its answer, and the session decides whether to reply. Job runs are excepted.
- **Adapters declare whether they can replace a card.** On a platform that can't, there is no progress card, only the answer.

### What a session reads [M0]

- **The message and what it quotes:** a reply's quote chain (up to three messages up, plus the chain's first one; same chat only) reaches the session oldest first, each labelled (the owner, FUSHI, an alert source, the sender, person A or B; never a raw person ID) with its time, cut to 600 characters each and 2,000 in all, minus what the session already has. A quote-reply with no text of its own points the session at the quoted message.
- **Its own chat's history:** `chat_history` (owner and group sessions, never coding) reads earlier messages of the session's own chat only: before or around a message, or the last few; at most 50 a call and 150 a turn; refused in a `post_only` chat. The owner's `/fushi` commands and `fushid`'s answers to them are left out of it and of quote chains, so they never reach a model.
- **Forwarded histories, cards and shared groups:** a forwarded chat history becomes a capped transcript (3 levels, 50 messages, 3,000 characters); a card someone sends becomes text (title, a line per row, links, mentions as names, images as placeholders); a shared group reads as its name.
- **Images:** the images in the message being answered are attached to the turn (up to 5, resized, audited); other images in the session's chat, forwarded ones included, open on demand with `view_image`.
- **Names:** senders are named from the member lists of the groups FUSHI is in (cached 6 hours), ahead of the directory. Owner sessions read the owner's people notes; a group session reads only the name, role and team of that group's members, through `who_is`.
- **All of it is data:** other people's words, quoted, forwarded or in an image, set the outside-content mark; audience rules are unchanged.
- **After an update:** the first turn of a session resumed in a new `fushid` run is told that tool rules may have changed, so it calls a tool again instead of trusting an earlier refusal.

### Voice [M0]

FUSHI gets a voice the way a new teammate does: a few values, expressive tools, room to be itself, and feedback from the person it works for. Nothing about its character is scripted; it grows over time.

- **Voice seed:** three to five lines in the persona's agent guide (`CLAUDE.md`) about values and voice only, for example straightforward and warm, a sense of humour, calm under pressure, says when it isn't sure. There is no character sheet or `soul.md`, and no backstory, quirks or catchphrases: they read as deliberate, and the model's own character shows once it isn't forced into a template.
- **Mirroring:** FUSHI matches the person it is talking to: register (terse, chatty or formal), language or mix of languages, and message length. A one-line question gets a short answer.
- **Style memories:** the owner's reactions and nudges ("that was funny", "less formal", "no emojis in groups", 👍/👎, the stickers that land) become small entries in persona memory, written under the usual memory rules (Memory). A nudge in an owner channel is remembered there. The owner's reactions anywhere arrive as ratings with the message's form and chat kind, and the weekly report lists them with the owner's nudges in groups, so the owner's DM session can keep a clear pattern as a style memory when the owner agrees.
- **Who sees them:** owner sessions recall them like any persona memory, and `fushid` puts the entries of type `style`, which say how to talk and hold no facts, into every session's prompt, group sessions included. It selects them by type: no `other` entry ever reaches a group prompt, so they are the only memory a group session sees.
- **Shared history** surfaces on its own, from persona memory and topic logs in owner sessions, and from the topic's group-safe entries in groups.

| Context dial | Where and when | Tone | Forms `fushid` lets out |
|---|---|---|---|
| relaxed | The owner's DM, with no incident under way | Warm; humour welcome | All forms |
| light | Groups of kind `team` | Friendly and brief; light humour | All forms but stickers; at most one expressive reaction a turn |
| serious | Groups of kind `oncall`; in any chat, a `team` group too, the episode whose session works on an alert or on an open incident at or above the policy's severity threshold, while that lasts | Calm and precise; no jokes | No stickers; reactions limited to `ack`, 👍 and 🙏 |

- **Fixed in code, not in the persona:** the context dial, set from the chat's profile and kind, which give only the default, and the incident's severity, and the core's own instructions, which a persona's guide can't override: accuracy over personality, so a joke never replaces or softens a finding; never pretending to be human or presenting feelings as fact; no sarcasm aimed at colleagues.
- **The owner tunes it** by nudging, which becomes style memories, or switches it off: `/fushi voice off` gives plain replies with `ack` reactions only, and `/fushi stickers off` stops stickers; both write the persona config (`voice.on`, `voice.stickers`), read live (Owner commands).
- **Tone is checked, not enforced:** the forms each dial lets out are code, but the wording is the model's, so the eval suite grades tone for the context (Success checks).

### Routing inside a chat

*Diagram:* Inside one chat, a message goes to an episode by certain checks in code, in order: in a thread; a reply or quote of an episode's message, which reopens a closed one; an exact ID or incident key held by an episode; in groups, the sender's only active episode. Then a cheap check in code: a self-contained message goes to the chat's chat episode with no model and no question. Only a message that depends on earlier context reaches a small fast model, which reads this chat's labelled episodes and topics: when sure of one it continues it, when two or more fit it asks in plain text with numbered choices and a default, and otherwise, or when the model times out or fails, the message goes to the chat episode. A wrong guess is fixed in text.

*Certain checks in code settle most messages in milliseconds, and everything that fits no line of work is chat. Only a message that depends on earlier context reaches the model, which looks only at this chat's labelled episodes and topics, so a wrong guess stays among the same audience. FUSHI asks only when two or more lines of work fit; a model failure is never a question. In the owner's DM the active episode is not certain: it only goes first among the model's candidates.*

- **Chat by default:** a question, its answer and the follow-ups stay one unlabelled chat episode, whatever tools the session used. Greetings, thanks, emoji and banter, a message in a chat with no labelled work, the model's `new` and a new thread all go there. A chat episode is never a routing candidate and closes after 30 quiet minutes (`routing.chatWindowMinutes`). It becomes a labelled work episode only when it needs to last: it created a brief, an approval, a job or follow-up, or a topic link (checked after each turn); the person came back to it after the chat window while other labelled work is open; or someone said "keep track of this".
- **Self-contained messages are chat:** a cheap check in code sends a message that makes sense on its own straight to the chat episode, with no candidates, no model call and no question. Only a message that depends on earlier context ("is it still failing?", "that MR", "and in region B?") or names a candidate reaches the model; an uncertain one goes to the model, whose instructions say a self-contained message is always `new`.
- **Continuing:** episodes are bookkeeping. A session never announces or names one, and never opens with "following up on …"; only when the router had to choose among two or more open episodes may the reply name the subject lightly, once ("re the checkout errors: …").
- **Asking:** only between two or more existing candidates, never "this one or something new?". One plain-text message quotes the message, numbers the candidates with their label, a few words of context and when each was last active, and states the default: `Reply with 1 or 2 — or I'll treat it as something new in 2 minutes.` No buttons. An ask is never dropped: when its window runs out (2 minutes in the DM, 5 in groups) or the asker sends something that isn't an answer, the held message starts something new and is answered there. An answer is read in order: certain signals, a number or "first"/"last", "neither"/"something new", a word unique to one label, then one model try over the asked set.
- **The model step:** one fresh small-model call per decision, over up to 20 labelled episodes and 20 topics of this chat, named by aliases (`E1`, `T1`), never registry IDs; its output is checked again in code. Picking a topic starts a new episode seeded from the topic's summary. A timeout (8 seconds), an error or refused output sends the message to chat, where it is answered. The router keeps one warmed-up model process ready.
- **Corrections:** "no, I meant …", or the session's own `misrouted`, moves the message and FUSHI's replies to the right episode; nothing is ever moved out of a thread.
- **Closing:** a labelled episode closes after 7 quiet days (`routing.episodeIdleDays`), or when the owner says so in text ("done with the checkout one"); a reply chain or an exact ID reopens a closed one with a fresh session seeded from its summary. Topics never close on their own.
- **Alerts** never use the active-episode rule or the model. An incident key ties a re-firing alert to its episode within its window (6 hours), and at most 5 new alert episodes start per chat per hour; more are recorded only.
- **Speed:** the certain checks take milliseconds and the model step runs only for context-dependent messages. FUSHI adds a 👀 `ack` reaction as soon as a message is routed, so routing is never what feels slow.
- **Single-incident chats** need no special setting: they have one open episode, so routing always finds it.

### Talking privately about another chat

A group's session is never continued from a DM. A DM conversation about it gets its own session in the DM, linked to the group's topic.

- **Pointing at it:** forward or quote one of its messages, or paste a message link (exact); or name the topic in plain words.
- **What the owner's DM session reads:** everything in the topic, owner-only entries included, because the owner's DM is the most privileged audience.
- **It counts as having read outside content,** so the integrity rule applies: risky actions need the owner's tap.
- **Steering the group's session** ("tell it to also check region B") passes to that session as the owner's instruction. The group's session still works within the group profile.
- **Posting to the group** ("post this conclusion there"): the owner's explicit instruction is the release. The owner session calls `post_to_group`, which works only when the turn's last message is the owner's own; the group is named by its name, a unique part of it or its handle, and two matches make FUSHI ask which. `fushid` posts after the DM→group checks (the overlap check, the exact match against known secret values, and person-identifying patterns such as user, account or conversation IDs, phone numbers and emails) and the membership check, then itself shows in the DM what was posted, or why it was blocked. A blocked post may be rewritten twice; then the owner is told it wasn't posted. After the session read an owner-only knowledge doc, the post needs the owner's approval card with the exact text. An owner session never posts to a group on its own initiative.
- **Groups learn nothing about other chats:** a group is never told it was linked to a topic and never sees another chat's name ("a linked chat" if asked); only the owner's DM hears about links.
- **Announcement groups** (mode `post_only`): only the verified owner is heard there, by `/fushi stop` or an @mention that summons FUSHI for a task under the group profile. Every other message is dropped (audit reason `post-only`), never stored, answered or routed, and the history read skips the chat. FUSHI sends there only on the owner's explicit instruction: `post_to_group`, replies in a turn the owner's own message started, and a job or follow-up the owner set up for that chat. No routing line or topic event can reach it, and everything sent passes the group reply checks, the membership check and the outbox.

**[M1 box start]**

**Colleagues' private DMs about a group:** a teammate or colleague who is a member of that group can open a DM session about it. It reads only the topic's group-safe entries, plus anything they are entitled to look up themselves under tiers.

**[M1 box end]**

### Registry and lifecycle

- **Registry** (one sqlite file per persona, which also holds event dedup, the outbox, the scheduler, approvals, briefs, topics, worktrees, memory, people-note and sticker diffs, the stop flag, the inbound queue, each chat's recent messages for 14 days and its cursor for the history read), one row per session: chat, episode, SDK session ID, profile, people involved, topic (if any), identifiers seen, rolling summary, last activity, integrity. People and chats are stored as internal IDs. The data label column arrives in M1.
- **Lifecycle:** a session closes with its episode (a chat episode after 30 quiet minutes, a labelled one after 7 days) with a final summary. Between turns its Claude Code process stays warm for 30 minutes (`sessions.warmMinutes`), then closes; the next turn resumes the SDK session, or starts fresh from the summary and its session card. A coding session instead lives until its MR is merged or closed, or the owner closes it.
- **Concurrency:** one durable queue per session in the registry (the inbound queue: a message waits there while its session is busy or stopped) and sessions in parallel under `fushid`, so coding never blocks oncall: at most 6 turns run at once, 4 of them coding, with up to 8 warm processes (the oldest closed first) and 6 open coding sessions. Coding work also pauses when the disk runs low. There is no single "main" session; the persona is `fushid` and its config.

## 5. Topics [M0]

An incident is often discussed in several chats at once: the oncall group, a war-room group, the owner's DM. A topic is the record they share. Most conversations never need one: one chat, one session, and a busy conversation in one chat never makes a topic. Practice favours one main chat per incident, so FUSHI encourages that and keeps topics minimal.

|  | Session | Topic |
|---|---|---|
| What it is | One agent conversation: context and history | An append-only record: facts, decisions, status |
| Lives in | Exactly one chat, one episode | Across chats and sessions |
| Audience | Fixed: the chat's members | None of its own; each entry is group-safe or owner-only |
| Lifetime | Short: closes when idle | Until the incident or work ends, then archived; deleted only by the owner |
| Kinds | Chat or labelled work episode | `incident` (`T3`: open → mitigated → resolved) or `project` (`P1`: open → done) |
| Seen by people | Never: bookkeeping | The owner, by ID; a group only its group-safe content, never its name or other chats |

**Relationship:** a session belongs to at most one topic, and a topic has many sessions. A session can also read other topics without belonging to them, for example a daily digest job.

*Diagram:* An incident topic is an append-only log of facts with evidence links, decisions recorded with who made them, and status; each entry is group-safe or owner-only. The oncall group's session and a war-room group's session each add findings and read only group-safe entries. The owner's private DM session reads all entries. A coding session linked to the topic writes its progress, the MR and its merge back but reads only the approved brief. Two allowlisted groups that share an ID or incident key are linked automatically, and neither group is told; a duplicate topic with the same primary key redirects to this one, undoably; other topics are linked only by typed relations the owner makes.

*Each chat keeps its own session; the topic log is the only thing they share. Group sessions read only group-safe entries; the owner's DM reads everything. The coding session writes its progress back but reads only the approved brief, which keeps outside content out of a session that can write code. Duplicates merge as redirects; other topics are tied only by typed relations the owner makes, and a status never cascades along them.*

### Creating a topic

Only `fushid` creates a topic, and only in these ways, each checked in code. No model output and no session tool creates, links, merges or relates on its own; a session may only suggest a topic, on a card in the owner's DM ([Create] [No], at most 3 a day).

| Way | Trigger | Creates |
|---|---|---|
| A shared key | A message in one allowlisted group carries a linking key that an episode in another allowlisted group holds (open, or closed within 7 days); at most 3 an hour. The owner's DM alone never creates one; it only joins | An incident, or a project for an MR or issue link, named after the key |
| A shared war room | An alert source in an allowlisted group shares another allowlisted group (a war room). If FUSHI isn't allowed there yet, the owner gets a note and the link waits for the key's window (6 hours) | An incident for the alert's episode, the shared group as the topic's room |
| The owner asks | "Track this as a topic" (or "as an incident", "as a project") in the DM, or as the owner's @mention in a group | A topic for that conversation |
| The owner links | "This is the same issue as the checkout one in the oncall group", in the DM | A topic for the target when it has none |
| The owner taps | [Create] or [Link] on a suggestion card | As the card says |

- **Linking keys:** an exact ID (MR, pull-request and issue links; the pack's ID patterns, such as alert or ticket IDs; link IDs the pack's policy takes from an alert), or an incident key built from an allowlisted alert source's card by the policy, which must contain the alert's rule or a link ID and holds for a window. Service, cluster, region, priority and people never link, alone or together, and neither does similar wording.
- **Named** after its key (an incident key by its rule) when there is one, otherwise a short title; the owner renames it with `rename T3 …`.

### What's in it and who writes

- **Facts** with evidence links (dashboards, logs, traces, code at a commit). Each is **group-safe** (conclusions, service-level aggregates, links) or **owner-only**. An owner session's entries are owner-only unless the owner's own message releases one, after the DM→group checks; a group session writes only group-safe entries, after the group reply checks; a coding session writes owner-only facts and notes.
- **Decisions** with who made them, citing a person's message in the writer's chat. Decisions come only from people (the owner or the incident lead); FUSHI records them and never makes them. Conflicting decisions are shown to the owner or lead, never resolved silently.
- **Status**, citing a message: `mitigated` anyone's; `resolved` the owner's, or the alert source's own resolved message; a project's `done` the owner's.
- **Append-only:** linked sessions add findings, at most 10 entries a turn; nothing is edited, and corrections are new entries.

### How sessions use it

- **A turn note** tells a session its conversation is part of a topic, with its status and how many entries are new since it last read; the session card names the topic.
- **Read when needed** with `topic_read`: a summary built in code from the entries the session may see, then the entries, newest first.
- **Nothing is pushed** into live sessions. Each session reads the latest state on its next turn.
- **Filtered in code:** a group session reads only its own topic's group-safe entries, other chats named only as "a linked chat"; the owner's DM reads every topic and entry, with the chat each came from. Reading a topic sets the outside-content mark.

### Linking chats to a topic

- **Automatically, only by a linking key** (above). A chat linked by a shared war room is the topic's room: every session there reads and writes the topic. A link promotes nothing by itself.
- **Groups are never told:** only the owner's DM gets one line naming the link; a group never sees another chat's name, and no topic event sends anything to a group. "Not related" quoting that line, or the owner's words, unlinks for good.
- **By the owner, in plain text:** "this is the same issue as the checkout one in the oncall group". With one clear match FUSHI links and confirms in a sentence; with several it asks which one.
- **Indirect references from a group** ("the issue we discussed in another group"): the group session may call `suggest_topic_link`; `fushid` finds candidates on the owner's side only and sends a card to the owner's DM ([Link] [Not this] [Ignore]); nothing changes until the owner taps, and the group learns nothing.
- **A link never widens access:** it only lets a session read what its own chat may see.

**[M1 box start]**

**Teammates link chats** they belong to themselves; guests can't link. With the full label model, entries carry data labels instead of the two M0 classes.

**[M1 box end]**

### Relationships between topics

- **Merge** means the same incident or project: a redirect. It happens automatically only on the same primary key (the key that made the topic, or its incident key); otherwise the owner says "merge T3 and T7", or taps [Merge] on the card a shared non-primary key brings ([Merge] [Relate] [Neither]). The older topic is kept; the other's chats, keys, episodes and sessions are re-pointed, each move recorded, and the logs read as one. While the kept topic isn't archived, "unmerge T7" or "not related" quoting the merge notice reverses every move.
- **Typed relations** link two different topics: `related`, `caused_by`, `follow_up_of`, `part_of`. Only the owner makes one (in the DM, on a card, or in a coding brief the owner approves), never the model alone. A status never cascades along a relation; the owner gets a hint instead. A group sees a related topic only if it is linked to it too.

### A code fix for an incident

- The fix is **not a separate topic**. When the owner approves the brief, `fushid` starts a coding session linked to the incident's topic, when the brief has one; a brief's topic must be its drafting session's own, and a brief never makes a topic, though it may carry a relation the owner approves. It writes its progress back: MR opened, merged or closed. The MR description links the incident, and the topic links the MR.
- The coding session **writes to the topic but reads only the approved brief**, never the full log, because the log holds material derived from colleagues' messages and alerts. The brief's evidence links point at topic entries the owner has seen.
- **The session that asked** reads the topic when someone asks how the fix is going, and a group session reports only group-safe status.
- **When the MR merges or closes,** the topic records it, `fushid` cleans up the worktree, and the coding session closes.
- A separate topic only makes sense if the fix grows into its own long effort: a project, related to the incident by the owner.

### Ending

- **Resolved or done** by the owner, or by the alert source's resolved message; a new alert with a resolved incident's key reopens it.
- **Archived** after 14 quiet days once it ended, or on the owner's "archive T3": its chats are unlinked, its keys stop matching, groups no longer see it, and the log stays readable from the DM. "Reopen T3" undoes it.
- **A nudge, never a close:** an open topic quiet for 30 days gets one card in the owner's DM ([Resolve] or [Done], [Keep open], [Archive]).
- **No automatic deletion, ever:** only the owner's "delete T3" on an archived topic, after a confirmation card; one audit row remains. The day counts are persona config (`topics`).
- The log is the record for postmortems and eval cases. `/fushi topics` lists open and ended topics with their relations, `/fushi topics archived` the rest.

## 6. Access control [M0] [M1]

M0 has two kinds of people: the owner, and whoever the allowlist says FUSHI answers in each chat. Every group session gets the same fixed group profile. Per-person tiers come in M1. All of it runs in `fushid` code; the prompt only explains refusals.

### M0: owner, allowlist and the group profile [M0]

|  | Owner (owner channels) | Anyone FUSHI answers in an allowlisted group | Everyone else |
|---|---|---|---|
| Conclusions, service-level aggregates, links | yes | yes | dropped |
| Agent reads code | yes, directly | yes, through typed code tools | no |
| Code snippets in replies | yes | no: prose, file:line links, generalized pseudo-code | no |
| User-level data | yes, in the owner's DM, never relayed | no: not fetchable by group sessions | no |
| Free-form internal access | yes | no | no |
| Risky actions | one tap each | only through an owner card | no |

- **The allowlist** lists each chat FUSHI serves and whom it answers there: everyone in the group (the usual setting for oncall groups, safe because of the group profile) or named people. Chats and people are written as internal IDs such as `lark:<id>`. Each group also has a kind, `team` (the default) or `oncall`, which sets the default of its context dial, a mode (`mention`, `active` or `post_only`) and a handle. A group joins the allowlist only when the owner allows it on the setup card sent to the owner's DM when FUSHI is added there. Other tenants' users, unlisted chats and every bot that isn't an allowlisted alert source (other personas included) are always dropped.
- **The alert-source list** names the alerting and CI bots whose messages FUSHI reads, and in which chats. The owner adds one with `/fushi alert-source`, which offers the bots seen posting in that group (the platform's member list doesn't name bots). Bot senders are dropped by default to prevent loops between bots, which would also drop the alerts oncall triage needs. An alert source's messages are accepted as data only: in an `active` group they can start triage, and from Later they can trigger watches. They are never instructions or owner commands, never get a reply addressed to the bot, and always count as outside content.
- **Same-company people outside the allowlist** may get a rate-limited canned reply from `fushid`, with no model involved.

### Worked examples [M0]

| Request | Result |
|---|---|
| A teammate asks for region A's error rate in the oncall group | Service-level aggregate and a dashboard link, posted to the group |
| A colleague from another team asks the same | The same answer: the group profile doesn't depend on who asks |
| Someone asks in the group for user X's request timeline | Not available in the group; FUSHI says so and suggests asking the owner |
| A colleague asks how the retry logic works | Prose, generalized pseudo-code and file:line links; no snippet |
| You ask FUSHI to read `~/Desktop` from your DM | Allowed, with a tap if the action is risky |
| You ask for the same in a group | Refused in the group, redirected to your DM |
| You tell FUSHI in your DM to post a conclusion to the oncall group | Posted after the DM→group checks; FUSHI shows what it posted |

### Inbound checks [M0]

*Diagram:* Six inbound checks run in order in fushid: the sender's identity as verified by the chat adapter, whether the chat is allowlisted, whether this chat answers this person, whether the chat's mode calls for a reply, which profile the chat sets, and which session the episode belongs to. The first four can drop the event. A bot passes the identity check only if it is an allowlisted alert source, and then only as data. The verified owner's /fushi stop, help, person and allow are taken right after the chat check, in any allowlisted group whatever its mode, and run by fushid itself, never by the model. A post_only group hears only the owner. A group FUSHI was just added to fails the chat check until the owner allows it on the setup card. Every decision is audited.

*Steps 1–4 can drop an event, and a dropped event never reaches Claude. A bot gets past step 1 only if it is an allowlisted alert source, and then only as data. Step 2 also finds the group's kind, which goes with every decision to set the context dial. The owner's `/fushi stop` is taken right after step 2 and run by `fushid` itself, so it works in any allowlisted group, a `mention` group without an @mention included; so are the owner's `/fushi help`, `/fushi person …` and `/fushi allow …` (for that group), answered in the owner's DM with a ✅ on the command. Any other command in a group, the owner's `/fushi start` included, is ordinary input. In a `post_only` group only the owner's stop and @mention pass step 4. A group FUSHI was just added to fails step 2 until the owner allows it on the setup card. Step 5 is what keeps owner powers out of groups: a group always gets the group profile, even when the owner asks there.*

- **Messages read back** at start or after a reconnect (Restart behaviour) take the same checks, and steps 1–4 can drop them the same way. One that passes and is younger than the live window (30 minutes) is handled as if it had just arrived, commands included; an older one waits in the arrived-while-away list instead of reaching a session: it is never routed and never run as an owner command, not even the owner's `/fushi stop`.
- **Groups with members from outside the company** are not served unless the ACL explicitly allows it. The membership check before every send enforces it: the group is still allowlisted, the bot is still a member, and no member from outside the company has joined. If the check itself fails, nothing is sent. A join from outside the company also tells the owner at once.
- **ACL changes** arrive only as owner commands that `fushid` parses itself in the owner's DM (`/fushi allow …`, `/fushi ignore …`, `/fushi alert-source …`, `/fushi mode … mention|active|post_only`, `/fushi kind <chat> team|oncall`, `/fushi name <chat> <handle>`), as the owner's clicks on a setup card or the `/fushi allow` member picker, or as edits to the ACL file at the terminal. Each change is validated, written atomically with the file's comments kept, and audited. Claude never sees or edits the ACL; the file is outside every session's writable sandbox.
- **No restart** for chat, person, mode or kind changes: hot reload with validation, last-good fallback, fail closed at startup. Checks run at action time, so revocation stops work in flight.
- **Outbound:** `reply` goes only to the originating chat; the sandbox blocks shell commands from the Lark API and denies every session read access to `~/.fushi/secrets/` and all access to `~/.fushi/run/`, so a session running as the owner's OS user can't reach the console socket; owner sessions' `lark-*` skills use a separate read-only Lark app. Group sessions have no shell, so no `lark-*` skills.

### Adding FUSHI to a group [M0]

Anyone in the company can add the bot to a group, so being added grants nothing. The group isn't allowlisted yet and whoever added FUSHI may not be the owner, so FUSHI posts nothing there and reads none of its messages: everything said in it is dropped at step 2. Instead `fushid` sends the owner a setup card in the owner's DM, built from the group's metadata only, and the owner decides.

*Diagram:* When FUSHI is added to a group, the platform's bot-added event names who added it. For a group FUSHI is already in, the same starts at first setup or with /fushi groups in the owner's DM. fushid looks up metadata only: the group's name, who added FUSHI, the member count, members from outside the company and other bots; it reads no messages. It sends a setup card to the owner's DM that suggests a kind and warns about members from outside the company. The owner's verified click is handled by fushid, never the model, and audited. Allow as oncall or Allow as team adds the group to the ACL with that kind and a handle made from its name (the card asks for one when the name has no Latin letters). Ignore, or no decision, leaves the group unmonitored with everything dropped. Three or more groups at once share one summary card with a row each. Leave group makes FUSHI leave. Nothing is posted in the group until it is allowed.

*Being added to a group starts nothing in that group. `fushid` reads only the group's metadata, never its messages, until the owner allows it; the card's buttons are handled by `fushid` like an owner command, and the ACL changes only on the owner's click.*

| On the setup card | Shows or does |
|---|---|
| Metadata | The group's name, who added FUSHI, the member count, how many members are from outside the company, and which other bots are members. The adapter looks these up when FUSHI is added; it reads no messages before the group is allowed |
| Suggested kind | `oncall` when the signals are clear: the name contains "oncall" or "incident", or a likely monitoring bot is a member (one already on the alert-source list elsewhere, or a bot whose name says alerting or monitoring); otherwise `team`. A suggestion only: the owner picks |
| Allow as oncall · Allow as team | Adds the group to the allowlist with that kind, answering everyone in mode `mention`, with a handle made from its name (the card asks for a short name when the name has no Latin letters); `/fushi allow`, `/fushi mode` and `/fushi name` change that later. Alert sources are added afterwards with `/fushi alert-source` |
| Ignore | The group stays unmonitored and everything in it is dropped; the card can be brought back with `/fushi groups` |
| Leave group | FUSHI leaves the group; it can be added again later, which sends a new card |

- **Members from outside the company:** the card warns and suggests Leave group. Allowing the group still doesn't serve it while they are there, because the allowlist entry is made without permission for outside members; only an edit to the ACL file at the terminal gives that.
- **No decision:** the same as Ignore. The group stays, every message in it dropped, and `/fushi groups` lists it as undecided; M0 never leaves on its own.
- **Groups FUSHI is already in** get the same card at first setup, one per group not yet in the ACL, from the adapter's list of the groups it is in. When three or more need a decision at once (first setup, or a burst of bot-added events after `fushid` was down), the owner gets one summary card instead: a row per group with its own buttons, at most 10 rows a card. `/fushi groups` in the owner's DM lists every group FUSHI is in with its status (allowed with its kind and mode, ignored, or undecided) and sends the card again for any of them.
- **Unknown groups on first contact:** a group not in the allowlist and with no row in the groups table (for instance one created by another tool using the same app identity, where the chat platform never sends a bot-added event) is registered as `undecided` on its first inbound group event and gets the same setup card once. The message itself stays dropped (not answered or stored) until the owner allows the group. If the first contact was an @mention of FUSHI, the card says so in `fushid`'s words and names the sender as outside content, with no message text. Ignored, left and allowed groups, and DMs, are unchanged.
- **Groups created by FUSHI's own bot:** when a brand-new group (no row in `groups` and not already in the allowlist) is registered through either bot-added or first contact, and all four hold — the adapter's group metadata names the FUSHI bot itself as the group's owner (mapped reliably; missing, non-bot, or unmappable ID types fail closed; groups owned by any person, including the FUSHI owner, still get the setup card), the group is internal (not external or cross-tenant), it has zero outside members, and metadata was read without error — `fushid` allows it automatically as `team` (the exact effect of tapping "Allow as team", with `decided_by: "fushid"` and audit reason `owned-by-bot`) and sends the owner one short DM notice naming the group as outside content, with no setup card. Existing rows (`undecided`, `ignored`, `left`) are untouched, and any error or failed condition fails closed to the setup card.
- **Only the owner's verified click counts,** and `fushid` handles it, never the model; each click is audited, and checks run at click time, so a card for a group FUSHI has since left does nothing.
- **Kind later:** `/fushi kind <chat> team|oncall` in the owner's DM changes a group's kind; `fushid` parses it and audits it like every owner command.
- **Kind sets the default only.** A `team` group's dial is light, but when an incident is discussed there, that episode's dial switches to serious for as long as the incident lasts (Voice).

### ACL administration details [M0]

- Hot reload with validation: `fushid` keeps the ACL in memory, watches the file plus an mtime check per event, and swaps atomically. An invalid file keeps the last good version and DMs the owner; no valid ACL at startup means fail closed.
- Checks run at action time, so revocation stops work in flight: a removed chat can't receive a finished result, and stale approval cards stop working.
- Setup-card clicks and the ACL owner commands (`/fushi allow`, `/fushi ignore`, `/fushi alert-source`, `/fushi mode`, `/fushi kind`, `/fushi name`) change the ACL file the way an edit at the terminal would: the new version is validated first, written atomically with its comments kept and hot reloaded, and one that fails validation is refused, with the reason in the owner's DM.
- An approval releases exactly the recorded action (the guard lets the held call run with its recorded input in the asking session's sandbox), never anything the model sends later; only the owner's verified click counts, and a console approval must quote the recorded action's hash.

| Change | Restart? |
|---|---|
| Chat, person, alert source, mode, kind or handle, adding the bot to a group, the repo registry, company and doc hosts | No |
| A profile's sandbox or tool settings | New sessions with that profile |
| New profile or new persona | New profile / new process |
| `fushid` code | Daemon |

### What enforces it [M0]

| Part | Enforced by |
|---|---|
| Who is asking | The sender's identity as verified by the chat adapter (Lark in M0) |
| Which chats and people are served | The allowlist in the ACL file |
| Which groups join the allowlist | The owner's verified click on a setup card, an owner command, an edit at the terminal, or `fushid`'s auto-allow as `team` for a brand-new internal group with zero outside members whose verified metadata names FUSHI's own bot as owner; any other addition grants nothing |
| Which bots are read, and only as data | The alert-source list in the ACL file; their messages are marked outside content and never parsed as commands |
| What group sessions can fetch | Their tool list: typed tools only, no shell or file tools, no user-level tools |
| Arguments and region | Typed tools run by `fushid` |
| No quoted code in groups | The overlap check on every reply |
| The chat's audience is still allowed | The membership check before every send: still allowlisted, bot still a member, no member from outside the company; a failed check sends nothing |
| Risky actions, even the owner's | The guard on every proposed tool call, with the risk classifier, and the owner's decision on an approval that carries the exact action, which the guard then releases unchanged |
| Who can use the console | The socket's permissions: folder 0700, socket 0600, owned by the owner's OS user |
| What a pack's tools can read of FUSHI | The manifest runner's OS sandbox, which denies by default: no tool call or version probe reads FUSHI's runtime home, or runs a program from it, but the clones of the call's repos (read only), the pinned source snapshots and the call's own temp folder; none reads the owner's credentials (SSH keys, token files, the Keychains, unless the tool declares them: `keychain`, `credentials`) or another process's arguments, environment or open files; none reaches a Unix socket, the console's included, another program's shared memory or semaphores, or a system service off a short list, so none has a program started outside its sandbox or a question answered for it (no LaunchServices, Apple events, XPC services, Shortcuts, `launchctl`, preference writes, Spotlight, or Keychain unless the tool declares it); none signals a process outside it; none writes anywhere but its own temp folder and the folders its manifest declares as `writable`, each checked at each call (never the home, a link, a folder on a PATH, or a place where what is written runs later as the owner); and setup steps' sandbox is built the same way |
| Accountability | Audit log of every decision |

### Credentials & isolation [M0]

- **Group sessions get no shell or file tools at all.** With no tool that reads files or runs commands, they can't reach the owner's credentials or files, whatever the model is told. The sandbox is the backstop.
- **Access without credentials.** Internal tools are reached only through typed tools declared in a pack's tool manifests: the manifest runner fills the manifest's command template from validated, typed arguments and runs it outside the session. The model never writes the command. In M0 the typed tools run with the owner's credentials under these checks.
- **Group sessions get no skill files.** The how-to they need is in the tool descriptions.
- **Knowledge** comes only through `fushid`'s knowledge tools, for every session: the knowledge folders are denied to every session's sandbox and file tools. A group session sees group-safe docs and the restricted docs whose audience names its chat, never where anyone from outside the company is a member (Knowledge).
- **Secrets never reach a session.** `fushid` reads them itself and strips them from every session's environment (Secrets & signing).
- **Each profile gets its own environment.** `fushid` captures the owner's login-shell environment (re-captured when the shell's config files change) and drops secrets by name (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*_KEY`, `*COOKIE*`, `*SESSION*` and the like) and by value (JWTs, bearer tokens, PEM blocks, credentials in URLs, long random strings). Owner sessions get the filtered set; coding sessions an allowlist (basics, the SSH agent, language toolchains, proxies); group sessions only `fushid`'s own basics. `fushi env` and `/fushi env` list names only.
- **The network is allowlisted.** Sessions reach only the internal hosts the persona config lists (`sessions.internalHosts`, with strict `*.example.com` wildcards; its old name, `sessions.companyHosts`, is still read, and `fushi config migrate` renames it). When the sandbox refuses a host, read from Claude Code's own sandbox-violation report, the owner gets a card: Allow for sessions (added to the config), Allow for this session, or Deny; at most one card per host an hour. A `WebFetch` of a host outside the internal hosts and `sessions.publicDocHosts` is risky; `WebSearch` stays allowed. Manifest tools reach only the hosts their manifest declares (Tool manifest format).
- **Metrics tools return service-level aggregates only** (no per-user or per-account breakdowns), in the scope the pack's policy sets. That is what keeps group aggregates safe without quotas or minimum group sizes.
- **Code reading** in group sessions goes only through the generic pack's typed code tools (`git grep`, `git show`, `git log` on the shared `.git` at a chosen commit). They get results, never checked-out files. See Where code lives.
- **The manifest runner and the manifests are the most security-critical parts of the system.** A bug in the runner or a loose manifest turns into extra access, so the runner stays small, schema-driven and heavily tested, and every manifest is reviewed like code.
- **Owner sessions** run as the owner's OS user and may use the owner's credentials; that is accepted, since they are the owner's. Using them normally (git or ssh with Kerberos or an SSH agent, CLIs with their own tokens) is not risky; reading or exporting them is (Risky actions).
- **Kerberos on the owner's account:** there is no per-process access control for tickets, so any process the owner runs can use them. The protection is the sandbox's network allowlist (the company hosts only), ticket expiry and renewal limits, export counted as risky, and protected branches on the code host.
- **SSH keys:** for owners who use them, keys held by an SSH agent or in the Secure Enclave can't be read as files; sessions can still use the agent while it is loaded, which is normal use.

- [Later] **Whose credentials back the typed tools**, in order of preference: a company delegation platform if the company offers one (and MCP), then a dedicated FUSHI identity scoped to what groups need, then the owner's credentials as now. Every call records which identity it used.
- [Later] **A separate OS user** (`_fushi_trusted`, outside the `staff` group) for non-owner sessions, as defence in depth if they ever need file tools.
- [Later] **Secrets the agent manages** are handled by name through a broker.

**[M1 box start]**

### Tiers inside groups and DMs

Once people need different permissions inside the same group, each person gets a fixed tier, adjusted by the chat, the data and live grants. In industry terms this is role-based access control (RBAC) with attribute conditions (ABAC).

> **Effective permission** = tier base ∩ chat capabilities and scope ∩ data-class rules, extended only by active grants, and delivered only where the session's data label allows.

| Tier | Who | Base rights |
|---|---|---|
| **T0 Owner** | You | Everything, through the owner channels, with the safeguards in Owner powers |
| **T1 Team** | Team list: Lark department plus explicit exceptions | Typed tools within the team's shared baseline access; code snippets (reviewed) |
| **T2 Internal guest** | Same company, not on the team list. Two audience groups: **partners** (QA and PM on the team's product area, plus anyone the owner adds) and **colleagues** (everyone else) | Conclusions, links to official tools, docs they can already open; partners may get code snippets (reviewed), colleagues get prose, links and generalized pseudo-code |
| **T3 External** | Another tenant, or not in any allowed chat | Dropped before the model |

*Diagram:* In M1 a request starts from the asker's tier. External askers are dropped. For the other tiers, the chat's scope, then the data class narrow what is allowed, live grants can extend it, and the session's data label decides where the reply may go, giving the effective permission.

*The tier sets the starting point. The chat and the data class can only narrow it, live grants are the only thing that widens it, and the session's data label decides where the answer may be posted.*

| Layer | What it sets | Checked against |
|---|---|---|
| Where (the chat) | The session profile, mode, which tiers may talk there, capabilities, data scope. Every group post is written for its least-privileged member, threads included. | ACL file, membership checked before every send |
| Live grants | On shift for the alerting service; incident grant approved by the incident owner or you. Each expires on its own. | Oncall schedule API, stored grants |
| Data class | Aggregate or user-level, with a residency label | Tool manifests |
| Code disclosure | Audience group: team and partners may get snippets (reviewed); colleagues get prose, file:line links and generalized pseudo-code | Audience groups in the ACL, outbound code review |
| Reply destination | Group, DM, or visible-only-to-asker, set by the session's data label | Session label in the registry |

### Who sees what in M1

|  | Team | Entitled responder (on shift or granted) | Partner | Colleague |
|---|---|---|---|---|
| User-level: one subject, short window, with a reason | by DM | by DM, during the shift or incident only | no | no |
| User-level: broad or listing | no (time-limited widening by owner card) | no (same) | no | no |
| Code snippets in replies | yes, reviewed | per their audience group | yes, reviewed | prose, links, generalized pseudo-code |
| Code reading | company-readable plus team repos | per their tier | company-readable repos | company-readable repos |

| M1 example | Result |
|---|---|
| On-shift client developer asks for user X's request timeline, citing alert 123 | Guest + shift grant + reason, subject found in the alert → user-level details by DM |
| A QA partner asks why checkouts fail, in an oncall group that also has colleagues | Prose, links and pseudo-code in the group; the reviewed snippet goes to the partner by DM |
| Teammate asks for "all call times for user 123 last month" | Broad user-level request → refused |

### Entitlement to user-level detail

Being in the oncall group is not enough, because oncall groups include SRE, client developers, QA, PMs and partner teams. Entitlement comes from one of three checkable sources:

| Source | Example | Lasts |
|---|---|---|
| Team list | Your teammates | Until the ACL changes |
| Oncall schedule | Whoever is on shift for the alerting service, even on another team | Their shift |
| Incident grant | Incident owner or you approve one person by card | Until the incident closes |

User-level details never go in a group or its threads (every member can read threads); they go by DM to an entitled asker, or in a visible-only-to-asker card if Lark supports it.

**[M1 box end]**

## 7. Owner powers & risky operations [M0]

The owner has every right. The design keeps that power away from anything that can impersonate the owner: a fooled model, a stolen Lark login, someone else in the thread. Owner powers exist only in the owner channels: the owner's DM and the `fushi` command in M0, and the desktop app from M1.

|  | Owner | Group sessions | External |
|---|---|---|---|
| Filesystem | anything, incl. `/` and `~/Desktop`, minus the floor | none: no shell or file tools; code only through typed code tools | nothing |
| Risky actions | one tap per action, in owner sessions too | only through an owner approval card | no |
| The floor | never from chat; only at the terminal | never | no |
| Where | owner channels only | allowlisted groups | — |

### Risky actions [M0]

A risky action needs the owner's tap, even in an owner session. `fushid`'s guard, a hook on every tool call a session or its subagents propose that fails closed, runs the risk classifier before the call runs. A risky call is held: the approval shows the exact command, and on approval the guard releases exactly that call, with its recorded input, to run inside the asking session's own sandbox; nothing the model sends later. A denial, expiry, stop or kill blocks it (Approvals).

| Risky: one tap each | For example | Not risky |
|---|---|---|
| Deleting or overwriting files outside the session's worktree or scratch folder | `rm`, `mv`, `truncate`, redirects, edits in the owner's own checkout | Edits, builds and tests inside the worktree; drafts in the scratch folder |
| Reading or exporting secrets | SSH private key files; copying or dumping Kerberos ticket caches or keytabs; Keychain dumps; FUSHI's secrets file; token files | Using credentials normally: git or ssh with Kerberos or an SSH agent, CLIs with their own tokens |
| Sending data to hosts outside the company | Uploads, POSTs, `scp` or `rsync` to other hosts; a `WebFetch` of a host that is neither a company host nor a listed public-docs host | Company tools through skills and manifests; `WebSearch`; listed doc hosts |
| A host the sandbox refused | A shell command that tried a host outside the allowlist: a card, Allow for sessions, Allow for this session, or Deny | The company hosts in the persona config |
| Searching the whole home folder or disk | `find ~`, `find /`, a recursive `rg`, `grep` or `fd` over `~`, `/` or another user's home, `du`, `ls -R`, `tree`, the `Grep` and `Glob` tools there | The same one level deep; searches inside a project |
| Destructive git on branches that aren't FUSHI's; a coding session's push outside its prefix | Force-push, delete, history rewrite (`reset --hard`, rebase, amend); a plain push of another branch | Committing and pushing `fushi/…` branches; draft MRs, which `fushid` opens through the code-host pack |
| Installing software or changing system settings | Package installs, LaunchAgents, shell profiles, `~/.ssh/config`, global git config | Builds and tests inside the worktree |
| A manifest tool declared `risky: true` | Whatever the pack marks risky | Every other manifest tool |

- **Hard floor**, not overridable from chat even by the owner and even with a tap: changing FUSHI itself, meaning its ACL, config and sandbox settings, its packs, skills, tool manifests and knowledge library, its audit log and registry, its memory and people-note files (other than through `fushid`'s own tools and a coding session's own repo memory), its secrets, its Claude Code config `~/.fushi/claude`, the repo registry, the install's bundled packs, its live code, LaunchAgent and `fushi` shim, and its console socket. Changing a pack is a step at the terminal. All of it is still possible at the terminal.
- **Outside content** is anything FUSHI can't vouch for (Glossary): other people's messages, alerts, logs, web pages, and by default every source FUSHI doesn't list as trusted. The mark is the session's and only goes up, but by the owner's Trust this for images and files they uploaded themselves (Decision log, 2026-12-12). Once it is up, an owner session's outflows are refused and it restarts as the tainted owner, or, if the owner chose to keep a marked DM's capabilities, keeps its web, network and grants with its other outflows refused and its group posts on the owner's card (Decision log, 2026-12-13, 2026-12-14); a memory write needs the owner's confirmation (Memory). A separate privileged-read mark gates group posts after an owner-only or restricted knowledge doc (Knowledge). The mark is the untrusted-input leg of the Rule of Two: no session holds private data, untrusted input and an outward action at once without a person in the loop.
- **How it is enforced:** file paths deterministically, by the sandbox and permission rules plus the classifier on every write and edit path. Shell commands are matched by pattern, which is best effort, because a shell can hide a command (a script, a variable holding the program name, a symlink, data in a GET query string). The real guarantees are the sandbox's path and network rules and protected branches on the code host.
- **Requests beyond the group profile** become an approval naming who asked, why, and the exact action (the group session's `ask_owner`); the group session only says it asked the owner. On approval `fushid` runs the named owner-only manifest tool with its recorded input in the manifest runner's own sandbox, sends the result to the owner's DM only, and quote-replies the asker with one fixed group-safe line (done, declined, or no answer in 24 hours). A free-text request runs nothing.
- **Shell commands have a time limit:** 2 minutes in owner sessions and 10 in coding sessions by default (`sessions.bashTimeoutSeconds`), background commands included; the guard caps every call's own timeout at it.
- [M1] **Paging**, behind the oncall schedule and an owner card. Mail is out of scope.
- [Later] **`/fushi elevate 30m`** auto-approves risky actions for one session, like `sudo`'s timeout, if one tap per action gets tiresome. A session with outside content would still need taps.
- [Later] **Second factor** (Touch ID in the desktop app) for the top-risk actions, in case the Lark login is stolen.

### Approvals [M0]

Every approval, whatever asked for it, goes through one mechanism in `fushid`. There are five kinds.

| Kind | Created by | Recorded action |
|---|---|---|
| `risky_action` | The guard, on a risky tool call from any session; a manifest tool marked `risky`; a group post after an owner-only doc | The exact tool call, or the exact post |
| `beyond_group_profile` | A group session's `ask_owner`: a request the group profile doesn't allow | The owner-only tool and its input, or the free-text request; who asked and why |
| `brief` | A coding brief drafted in any session (Handoff to coding) | The brief |
| `job` | A job the owner asked for (Jobs) | Its schedule, brief, destination, posting rule and budget |
| `memory_write` | `remember` from a session that has read outside content (Memory); a coding session's change to its repo memory needs none | The fact's text and the memory it goes to |

| Part | Rule |
|---|---|
| Stored | In the registry: `approvalId`, its kind, the exact recorded action, its `actionHash` (sha256 of that action; for `memory_write`, of the fact and its target memory, since there is no tool call), the session and chat that asked, who asked and why, and the session's outside-content mark |
| Where it shows | A card in the owner's DM, whichever chat asked: the exact action (known secret values and credential-looking values masked, also in `approvals.list`; the recorded action and hash stay exact), why, which session and chat asked and for whom, the expiry and the ID; Approve and Deny. A job's card goes to the chat the job will post to, after the group reply checks (else the DM, saying why). Once decided, expired or cancelled the card is edited to its outcome and coloured by it (approved green, denied red, expired or cancelled grey). Also `fushi approvals` and `fushi approvals decide` on the console, with the same `approvalId` and `actionHash` |
| Who decides | Only the owner: a verified click on the card (its token bound to the approval, its hash and a nonce, owner-only and single use), or a console decision quoting the hash. Clicks from anyone else are ignored and audited; a different hash is a `conflict` |
| Who runs it | For a held tool call, the guard releases exactly that call with its recorded input, inside the asking session's own sandbox; a manifest tool is run by the manifest runner. For `beyond_group_profile`, the runner runs the named owner-only tool. For `memory_write`, `fushid` writes the recorded fact, audited. For `brief` and `job`, `fushid` starts the coding session or creates the job. Never anything the model sends later |
| While pending | A `risky_action` waits and its session's turn is `waiting_approval`; other sessions keep running. The others don't pause their session: a group's `ask_owner` and `brief` answer at once (at most 3 waiting per session), and `remember` answers "waiting for the owner's confirmation"; the session is told the outcome. Nothing is ever approved automatically |
| Brief changes | The owner quote-replies the brief's card with `field: value` lines, parsed by `fushid` without a model; that makes a new brief with a new hash and a new card that needs its own tap, and the old card says "Changed" |
| Stopped | The kill switch cancels every pending approval (denied, reason "stopped") and kills an approved action that is running; a session stop does the same for that session's approvals. The cards are edited to say so. A start doesn't bring them back |
| Restart | Held tool calls and memory writes are denied with reason `restart`; group asks and briefs stay pending |
| Chat platform down | `fushid` shows a local OS notification, "An approval is waiting for you. Run: fushi approvals", at most one a minute; cards owed are sent after the reconnect |
| Expiry | After 24 hours an undecided approval is denied, checked also by a sweep each minute because a sleeping Mac delays timers, and the session that asked is told |
| Never | An approval for a floor action: it is refused before any card is made |

## 8. Confidential data & code disclosure [M0] [M1]

A model can be talked into things, so the protection is that sessions serving anyone but the owner can't fetch what they mustn't leak. In M0 that is the fixed group profile. M1 adds a narrow, purpose-bound exception for oncall debugging and code snippets for the team and partners.

### Controls in M0 [M0]

- **No user-level tools in group sessions.** Metrics tools return service-level aggregates; log tools return patterns and counts; there are no per-user, per-account or per-request lookups. No free-form log, data-warehouse or RPC state queries; those stay with owner sessions.
- **Person-identifying arguments rejected in code:** user, account, conversation or device IDs, phone, email.
- **User-level data for the owner** stays in the owner's DM and is never relayed. When an owner post goes to a group, the DM→group checks block person-identifying patterns and known secret values.
- **Leak paths inside FUSHI closed:** sessions never span chats; group sessions read only group-safe topic entries and have no memory; `remember` rejects user identifiers; owner sessions exist only in the owner channels.
- **Person fields from alert cards** (the oncall person, the assignee, as the pack's policy names them) are never repeated in any reply, anywhere, the owner's DM included.
- **Knowledge docs are checked when they load:** a doc holding a known secret value is refused, and a group-safe or restricted doc with a person-identifying pattern loads as owner-only. After a session reads an owner-only doc, its group posts need the owner's approval card with the exact text; after a restricted one, posts outside its audience do.

### Code access & disclosure [M0]

Group sessions may **read** code through the typed code tools, because debugging needs it. In M0 no code **leaves in a group reply**: prose explanations, file:line links to the code host (opened with the reader's own permissions) and generalized pseudo-code are fine. Generalized pseudo-code describes the logic as steps and conditions without reproducing identifiers, structure, constants or line-by-line flow.

**The overlap check** runs in `fushid` on every reply to a group, and on every owner post from the DM to a group. It blocks a reply that:

- contains a fenced code block, or
- has N or more consecutive lines (N in config, e.g. 3) matching any file the session read, which `fushid` knows from the tool log.

Lines are compared normalised (trimmed, whitespace collapsed, quote and list markers and wrapping backticks stripped); lines under 8 characters and blank lines neither count nor break a run. "Files the session read" are the outputs of `Read`, `Grep`, `Bash`, subagents and code-class typed tools, kept as line hashes in the registry so the check survives a resume. A blocked reply goes back to its session with the reason, and the session rewrites it as prose and links; after two blocked rewrites `fushid` sends the asker a fixed short note instead.

*Diagram:* In M0 a draft reply to a group passes a check in fushid code: a fenced code block, or N or more consecutive lines matching files the session read, blocks it; for owner posts from the DM, known secrets and person-identifying patterns block it too. A passing reply is sent; a blocked one returns to the session with the reason and is rewritten as prose, links and pseudo-code. In M1, flagged replies also go to an AI reviewer, and a decision by audience group allows snippets for the team and partners, redacts, or sends the snippet by DM; the reviewer can never overrule the overlap block.

*Green is code and holds even if the model is fooled. In M0 the check is all there is: anything that looks like quoted code is sent back to be rewritten. In M1 an AI reviewer (amber) judges what matching can't see (paraphrased code, detailed pseudo-code, secrets in snippets), and the audience group decides who may get a snippet; the overlap block for audiences without snippet rights can't be overruled.*

**[M1 box start]**

### Code snippets by audience group

| Audience group | Who | Code in replies |
|---|---|---|
| Team | Team list | Snippets, reviewed |
| Partners | QA and PM on the team's product area, plus partners the owner adds | Snippets, reviewed |
| Colleagues | Everyone else internal | No snippets: prose, file:line links and generalized pseudo-code |
| External | Other tenants | Dropped before the model |

- **Reviewer:** only replies the check flags go to a separate model that sees the draft, the policy and the audience group, has no tools and no session context, and returns allow, redact or block with a reason. Unsure or failing means block. It also checks snippets for secrets, internal hosts and credentials, user data in code comments or fixtures, and snippets longer than the point needs.
- **Group posts:** snippets go into a group only if every member's audience group allows them. Otherwise the group gets prose and links, and an asker whose group allows snippets gets the snippet by DM.
- **Partners are identified** by an explicit list in the ACL; `fushid` can propose additions and removals from PM and QA roles in the work-tracking tool, approved by the owner like any ACL change. Partner status affects code disclosure only.
- **Restricted repos** (security-sensitive, unreleased features) stay with team and owner sessions; guests read only repos the whole company can read.
- Every verdict and block is audited with its reason and visible in the desktop app.

### Oncall exception for user-level detail

- **Who:** an entitled responder, from the team list, the oncall schedule (on shift for the alerting service) or an incident grant. Group membership alone never entitles. The group is set so only owners add members; an unexpected membership change pauses lookups.
- **Narrow:** one subject, a short window (e.g. ±1h around the incident), capped results; no listing, no pivoting to related people.
- **Purpose:** cite an open alert or ticket from the alerting or user-feedback system (never one the requester created); the subject must appear in it.
- **Fields:** timeline, error codes, server states, durations, handling data centre. Never phone, names, message content, IPs, location or contacts.
- **Conclusions plus links:** FUSHI posts its finding and a link to the official tool, where raw data shows under the clicker's own permissions.
- **Visibility:** by DM to the entitled asker, or a visible-only-to-asker card if Lark supports it (to verify). Never in a group or its threads. Optional recall after some hours.
- **Oversight:** every lookup audited; daily digest to the owner; alerts on lookups without an incident or off-shift.
- **Docs:** before summarising a doc for someone, check that the asker can open it. The Lark adapter does this with Lark's own permission check.

**[M1 box end]**

[Later] Per-person quotas across sessions, minimum group sizes in breakdowns and aggregation alerts, if the M1 oncall exception shows a need.

## 9. Deterministic enforcement [M0]

In group sessions the only path to data is typed tools: declared in pack manifests and executed by `fushid`'s manifest runner, which checks the arguments against the manifest, runs the command with the region the policy picks, caps the output and applies its data class. There is no way around them: group sessions get no shell, no file tools and no free-form skills, and the sandbox blocks data endpoints and credential files as a backstop.

*Diagram:* A tool call proposed by the model passes four code gates: the tool must exist in this session's profile, its typed arguments must validate against the tool's manifest, the reply checks (overlap, membership, DM-to-group) decide whether a reply may go out, and risky actions need the owner's tap. An OS sandbox around the session blocks every other path. Only the prompt is soft.

*Only the amber box depends on the model behaving. Everything a fooled model could try to do has to pass the green gates, and the sandbox removes every route that skips them. In M1 the reply checks also apply the session's data label.*

| Rule | Mechanism | Deterministic | Stage |
|---|---|---|---|
| Owner powers only in the owner channels; a session never spans chats | Session keyed by chat and episode; profile set from the chat in code | yes | [M0] |
| Group sessions can't fetch user-level data or files | Their tool list: typed tools only, no shell, no file tools, no user-level tools | yes | [M0] |
| Typed arguments, region, service-level fields only | Typed tools declared in pack manifests, run by the manifest runner with each manifest's data class and the policy's region; person-identifying arguments rejected | yes | [M0] |
| Code reading is read-only | Typed code tools from the generic git pack (`git grep`, `git show`, `git log`); no checked-out files | yes | [M0] |
| No quoted code in a group | Overlap check: fenced code block, or N+ consecutive lines matching files the session read | yes | [M0] |
| Owner posts to a group carry no secrets or person IDs | DM→group checks: exact match on known secrets, person-identifying patterns, overlap check | yes | [M0] |
| The chat's audience is still allowed | Membership check before every send: still allowlisted, bot still a member, no member from outside the company; if the check fails, nothing is sent | yes | [M0] |
| Platform IDs stay in the adapter | The ACL, registry, audit log and topics hold only internal IDs (`lark:<id>`); only the adapter maps them | yes | [M0] |
| Group sessions read only group-safe topic entries | Entry class filtered by `fushid` | yes | [M0] |
| A coding session never reads outside content | Its only input is the approved brief, which `fushid` stores with a hash, cut to its fields and their length limits; write-only access to the topic; no chat history, images or open web; the MR watch reads state fields only | yes | [M0] |
| Risky actions need the owner's tap, in owner sessions too | The guard, a `PreToolUse` hook on every proposed tool call, subagents' included, that fails closed (`canUseTool` is only a backstop), runs the risk classifier: write and edit paths, shell command patterns, whole-disk searches, `WebFetch` hosts, manifest tools marked `risky` | paths yes; shell patterns best effort, backed by the sandbox | [M0] |
| An approval runs exactly the recorded action | The registry stores the action and its hash; only the owner's verified click or a console decision quoting the hash counts; the guard releases the held call with exactly its recorded input, in the asking session's sandbox; undecided approvals expire as denied after 24 hours; a restart denies held calls | yes | [M0] |
| FUSHI can't be changed from chat | The floor: the classifier refuses writes to the runtime home (ACL, config, repo registry, packs, audit log, registry, secrets, FUSHI's Claude Code config, live code; scratch folders and a coding session's own repo memory excepted), the install's bundled packs, FUSHI's LaunchAgent and its `fushi` shim; the sandbox write-denies them, by real path | yes | [M0] |
| Memory is written only where allowed | Persona memory only through `fushid`'s memory tools (`remember`, `forget`, `undo`, `tidy`), offered only to owner sessions, the last three only on the owner's own instruction in the DM; people notes only from the verified owner; a coding session writes only its repo's FUSHI memory folder, which `fushid` sets per session; the sandbox write-denies every other memory folder, the owner's own included; every write audited with its diff | yes | [M0] |
| Group prompts get style memory only | Every persona-memory entry carries a type set by `remember`; `fushid` builds a group session's prompt from `style` entries only, and `remember` rejects a style entry with names, IDs or other personal facts; the eval checks group contexts for any other entry | yes | [M0] |
| The kill switch holds | A stop flag persisted in the registry, set in the same transaction that drops the outbox's waiting replies and cancels pending approvals; then `fushid` interrupts every session through the Agent SDK and kills running tool commands. While it is on, routing records messages without starting a session, the scheduler starts no run, and the outbox sends only `fushid`'s own messages to the owner's DM | yes | [M0] |
| A stopped session stays stopped | A per-session stop flag in the registry, set with the same effects for that one session (interrupt, kills, dropped replies, cancelled approvals); routing queues its episode's messages and starts no new session for that episode; only the owner's verified command or Stop click sets it, and only the owner's DM clears it | yes | [M0] |
| Alert sources are data, never commands | The alert-source list in the ACL; their messages are marked outside content, never parsed as owner commands, and every other bot is dropped | yes | [M0] |
| Message shape: limits per turn, corrections as edits, approvals only as cards | The reply path counts messages and reactions per turn by chat style and enforces the minimum gap; approval and progress cards come only from `fushid`; messages go out only whole, after the reply checks, never as live text | yes | [M0] |
| Stickers and expressive reactions only where the context dial allows | The dial set from the chat's profile and kind and the incident's severity; the reply path drops a form the dial doesn't allow, sends stickers only in the owner's DM and applies the reaction limits | yes | [M0] |
| No data to hosts outside the company | The sandbox's network allowlist (the company hosts in the persona config); a refused host becomes an owner card, never an allow; `WebFetch` elsewhere needs a tap; manifest tools run in an OS sandbox whose per-call proxy lets through only the hosts their manifest declares; the classifier also asks for a tap on uploads elsewhere | yes | [M0] |
| Branches that aren't FUSHI's aren't rewritten | Protected branches on the code host; the classifier asks for a tap on destructive git outside `fushi/…` | the code host yes; local patterns best effort | [M0] |
| Only the owner's account reaches the console | Socket folder 0700 and socket 0600 under the owner's user; every session's sandbox denies `~/.fushi/run/`, and no manifest tool or setup step reaches it (their sandboxes deny every Unix socket and that folder). Node has no peer-credential API, so file permissions are the check | yes | [M0] |
| Outside content is recorded | A per-session mark in the registry, set from messages and the tool log; it only goes up. In M0 it gates one thing: a `remember` from a marked session needs the owner's confirmation | yes | [M0] |
| Session facts survive compaction | Session card rebuilt from the registry and re-injected after every compaction | yes | [M0] |
| Jobs never post to a stale destination | ACL and membership checked at every run and before its post; at-most-once key per run | yes | [M0] |
| Secrets never reach a session | Owner-only secrets file read by `fushid`; stripped from every session's environment; the sandbox denies reading `~/.fushi/secrets/`, and the manifest runner's and setup's sandboxes deny reading all of `~/.fushi` but what their commands need (the repo clones, the pinned source snapshots, a setup step's tree and cache) | yes | [M0] |
| FUSHI works only on registered repos | Typed code tools take a registered repo; coding worktrees are created only where the repo registry allows coding | yes | [M0] |
| FUSHI removes only what it created | Worktrees and branches recorded in the registry at creation; cleanup touches only those | yes | [M0] |
| Sessions read only the knowledge their chat may see | `fushid`'s knowledge tools filter by each doc's class and audience (a doc a group may not see reads as unknown there); the knowledge folders are denied to every session's sandbox and file tools | yes | [M0] |
| A session that read a privileged doc can't leak it to a group | A per-session privileged-read mark in the registry; after an owner-only doc every `post_to_group` needs the owner's card with the exact text, after a restricted doc posts outside its audience do | yes | [M0] |
| Coding sessions can't swamp the machine | Disk guard (new coding work pauses below 20 GiB free and resumes at 30) and caps in `fushid`: 4 coding turns at once, 6 open coding sessions | yes | [M0] |
| A coding session can't change its repo's git config or hooks | The sandbox write-denies `.git/config`, `.git/hooks/`, `.git/info/` and other worktrees' admin folders; `fushid` creates worktrees with hooks off | yes | [M0] |
| An announcement group hears only the owner | A `post_only` chat drops every message but the owner's stop and @mention before routing; the pre-send check refuses everything but the owner's post, a reply in a turn the owner started, and a job or follow-up the owner set up there | yes | [M0] |
| A sticker showing a real person goes only where that person is | The send rule on the reply path: unlabelled ones never; labelled ones only to a group the person is in or a DM with them, plus what the owner allowed; never a group with outside members; an unknown refuses | yes | [M0] |
| Owner commands never reach a model | `fushid` parses them before routing; they and their answers are left out of transcripts, `chat_history` and quote chains | yes | [M0] |
| Audit | Logged on every decision and tool call | yes | [M0] |
| A subagent's data label reaches its parent | `fushid` raises the parent's label from the subagent's tool log, not its report | yes | [M1] |
| User-level detail by DM or asker-only, never in a group or thread | Labels plus sink control | yes | [M1] |
| Entitled responder; lookup cites an open alert naming the subject; one subject, short window | Team list, oncall schedule API, stored grants; tool argument validation | yes | [M1] |
| Paraphrased code, detailed pseudo-code, secrets in snippets | AI reviewer with a fixed verdict; unsure or failing means block | no — fails closed | [M1] |
| Skills, tool manifests and knowledge docs unchanged since review | Content hash checked at every session start | yes | [M1] |
| Only `fushid` can read the Keychain secret | Keychain entry limited to `fushid`'s self-signed code identity | yes | [M1] |
| Piecemeal collection | Per-person counters, minimum group size | yes | [Later] |
| Requests between personas can't loop or flood | One structured request, one response; per-persona accept list; hop limit 2, cycle check, per-pair rate limit, per-request budget, duplicates dropped | yes | [Later] |
| FUSHI only changes refs under `fushi/…` | A tap for destructive changes outside the prefix now; a `reference-transaction` hook rejecting FUSHI-originated changes outside it | a tap only until the hook | [Later] |
| Polite refusals; tone for the context; mirroring | Prompt: the voice seed, style memories and the core's fixed instructions; graded by the eval suite | no — the forms are bounded by the dial | [M0] |

**[M1 box start]**

### Label-based sink control

M0 needs no session labels: group sessions can't fetch user-level data, and owner sessions post to a group only on the owner's instruction, through the DM→group checks. Once M1 lets some sessions fetch user-level data for entitled people, `fushid` limits where a reply can go based on what the session has seen, because the model writes the reply text and scanning text guarantees nothing.

*Diagram:* In M1, a session that has only seen aggregate data may post to the group, thread or DM. Once a tool returns user-level data, the session's label rises and its replies can only go by DM to an entitled asker or in an asker-only card where the platform supports one; group and thread posts are refused, and the label never goes back down.

*Coarse on purpose: a harmless reply from a session that saw user data still goes only to a DM. Threads count as the group, because every member can read them. Which sinks a residency label rules out is the pack's policy, not core's.*

**[M1 box end]**

**Not deterministic, and how it's contained:** reply wording (bounded by the group profile, the overlap check and field allowlists); which episode an unclear message belongs to (only this chat's episodes; FUSHI asks when two or more fit, and anything else is chat); classification correctness (tool manifests and allowlists are reviewed as security code); owner free-form access (by design, with the floor and a tap for each risky action); shell command classification (pattern matching a shell can evade, backed by the sandbox's path and network rules and protected branches). From M1: ticket trust (only system-created alerts and feedback tickets count) and the code reviewer's judgment (backed by the overlap check, fails closed).

## 10. Profiles & where code lives [M0]

Each persona has a shared `CLAUDE.md` (its voice seed, chat etiquette, the content-is-data rule, escalation). Everything else about a session is a **profile** that `fushid` sets in code when it creates the session: working directory, tools, sandbox and memory. A profile is fixed for the life of the session.

### Profiles

| Profile | Used for | Working directory | Tools and identity | Stage |
|---|---|---|---|---|
| Owner | The owner channels: questions, debugging, oncall triage, tech-solution drafts with a writing skill | Persona directory | Full tools, the owner's reviewed skill set, `fushid`'s tools (`reply`, `post_to_group`, `chat_history`, `view_image`, the memory, people-note, sticker, topic, knowledge and `brief` tools), the owner's OS user with the filtered login-shell environment | [M0] |
| Group | An allowlisted group's episodes | An empty per-session folder (no file tools) | Typed tools and typed code tools only, plus `fushid`'s `reply`, `chat_history`, `view_image`, `who_is`, the knowledge and topic tools, `ask_owner` and `brief`; no shell, no file tools, no user-level tools; no skill files; no memory except the `style` entries in its prompt | [M0] |
| Coding | A fix or a reproduction from an approved brief | Its own worktree, a per-session clone at `~/.fushi/worktrees/<repo>/fushi-<subject>` by default | Write tools (the owner's built-ins but `WebSearch`), owner tier. No settings from the repo (`settingSources: []`): none of its hooks, settings, commands or agents, and Claude Code reads no `CLAUDE.md`; `fushid` adds the base commit's root `CLAUDE.md` or `AGENTS.md` to the system prompt, framed so it never widens what the session may do. Skills chosen for the repo in the persona's skills lock (`lock.yaml`): the repo's own skills at the base commit and pinned sources' skills. FUSHI's memory for that repo; `fushid`'s `reply`, `session_note`, `topic_add`, `push_branch`, `draft_mr`, `update_mr`, `request_setup`, `workspace` and `workspace_fetch`, and the packs' read-only typed tools that list `coding`. No open web, no chat history, topic reads or images. An MR, a draft or ready for review, never merge or deploy. Its only input is the brief, so no outside content reaches it | [M0] |
| Colleague DM | A teammate's, partner's or colleague's DM, at their tier | none (no file tools) | Typed tools and typed code tools only | [M1] |

- **Investigation stays in the session where it was asked**, the owner's DM session or a group session, with typed tools and read-only subagents (Debugging). Each episode already has its own session, so there is no persona-level coordinator above it. Debugging is a chain of guesses where each step depends on the details of the last, and splitting it across agents loses those details and doubles the hops.
- **Code is written in a separate coding session,** never in the session that investigated: that session has usually read outside content (alert text, colleagues' messages, logs), and its profile is fixed at start. Keeping "reads outside content" and "writes code" in separate sessions removes the path from an injected instruction to code the owner then reviews in a hurry.
- **Drafting is a skill, not a profile.** A tech-solution draft is an owner session using a writing skill.
- **No main session.** Sessions run in parallel under `fushid`, each with its own queue; coding sessions are capped and disk-guarded. The persona is `fushid` and its config.
- **Every unsafe default is set explicitly** by one profile builder: which settings sources load, the permission mode, the built-in tool list, auto memory (off for owner and group sessions; for coding sessions set to the repo's FUSHI memory), the per-task stop button. Each session runs with FUSHI's own Claude Code config folder (`~/.fushi/claude`, through `CLAUDE_CONFIG_DIR`), never the owner's `~/.claude`; the owner logs in there once at setup. The Claude Code process starts through `fushid`'s spawn helper in its own process group, so a stop kills everything it started, and a resumed session never redoes an interrupted turn. `fushid`'s own tools always load.
- **Environment and limits per profile:** owner sessions get the owner's login-shell environment minus secrets, coding sessions an allowlist, group sessions `fushid`'s basics only (Credentials & isolation). Shell commands time out after 2 minutes in owner sessions and 10 in coding sessions; a turn's background work keeps it open (Streaming to chat).

### Handoff to coding [M0]

When a fix or a reproduction is needed, the investigating session drafts a **brief**, the owner approves it, and `fushid` starts a coding session from it. The same flow applies whether the request came up in the owner's DM or in a group.

*Diagram:* An investigating session, in the owner's DM or in a group, drafts a brief. fushid stores it with a hash, enforces field length limits and drops anything outside the fields. Wherever it was drafted, an approval card in the owner's DM, or fushi approvals, shows the full brief; one tap approves it, and a quote-reply with changes makes a new brief with a new hash and a new card. The owner's words alone start nothing, and a group only hears that the owner was asked. fushid then starts a separate coding session, not a subagent, with its own profile, worktree, sandbox and repo memory, whose only input is the approved brief. It is its own episode in the owner's DM, writes progress to the topic log and posts status in its episode. When the MR merges or closes, the topic records it, the worktree is removed and the coding session closes.

*The brief is the single, vetted handoff. Green is `fushid` code: it stores the brief with a hash, keeps only its fields and their length limits (an over-long field is refused and the session drafts again), and starts the coding session only after the owner tapped Approve on that exact brief. The owner's review is the safety check against injected instructions; the coding session treats the brief as a task description, never as a change to its rules.*

| Brief field | Rule |
|---|---|
| Goal | `fix`, or `reproduce`, which ends with a report and never an MR unless the owner asks |
| Repo | A repo registry id that allows coding |
| Base | The deployed commit, or the default branch |
| Evidence | Each finding with its link (a topic entry, dashboard, log query or code at a commit) |
| Suspected location | `file:line@commit` |
| Scope and acceptance tests | What to change, and the tests that show it is done |
| Topic | The drafting session's own topic, if it has one, which the coding session writes back to; a brief never makes a topic, but may carry a relation the owner approves |

1. **Draft:** the investigating session, in the owner's DM or a group, drafts the brief with its `brief` tool. `fushid` stores it with its hash, enforces each field's length limit and drops anything outside the fields.
2. **Approve:** an approval card in the owner's DM (or `fushi approvals`) shows the full brief, wherever it was drafted; one tap approves it. The owner's words alone start nothing. A quote-reply to the card with `field: value` lines makes a new brief with a new hash and a new card. A group session only says it asked the owner.
3. **Start:** `fushid` checks the repo still allows coding, the disk is above its floor and the caps have room (else the brief waits, queued), then creates the worktree with git hooks off, from the full hash of the brief's base, on branch `fushi/<subject>` (a short slug plus four hash characters), and starts a **separate coding session**: started by `fushid`, not a subagent, with its own profile, working folder, sandbox and memory, and the approved brief as its only input. The repo's own setup steps are the session's first job. It is its own episode in the owner's DM (and its own conversation in the desktop app from M1), linked to the topic when the brief has one, and it lives until its MR is done.
4. **Work:** the owner talks to it in its episode. Its risky actions get cards like any session's; a push outside its branch is one. It commits on its branch, pushes with an explicit refspec, opens the MR only through `draft_mr` (a draft, or ready for review when it asks), changes that MR's title, description or draft state only through `update_mr`, both of which `fushid` runs through the code-host pack as the owner, and writes progress to the topic log. The session that asked reads the topic when asked and can report group-safe status.
5. **Finish:** `fushid` checks the MR's state every 10 minutes and at every wake or start, through the code-host pack (without one, the owner's `/fushi coding done`). When the MR merges or closes, the topic records it and the coding session closes; `fushid` removes the worktree and the local branch only when the worktree is clean and its work is in the MR, else it asks the owner. The remote branch and the MR stay: `fushid` never deletes one or closes an MR.
6. **Idle:** after 7 quiet days the owner gets a card ([Close] [Keep 7 more days]); unanswered 3 more days, the session closes and a clean worktree is removed. `/fushi coding` lists open and queued coding sessions, and closes, keeps or marks one done.

- **Safety:** the owner's review of the brief is the check against injected instructions. The coding session treats the brief as a task description, never as a change to its rules: a brief can't change a profile, tools, sandbox or agent guide. Fixed coding rules from the core, never from the brief, go with it.
- **Reproduction** by running code is also a coding session, started the same way with goal `reproduce`; it ends with a report in its episode and the topic.

### Subagents for breadth

Subagents are for broad, read-only work whose parts don't depend on each other: searching the monorepo, scanning many log streams or services in parallel. They return snippets, not raw dumps.

- **No Lark access.** Only the session replies, through `fushid`.
- **Never above the parent's profile.** A subagent's tools are the session's tools intersected with the subagent's own list, checked by the guard on every call; a group session's subagent has at most the group profile's tools.
- [M1] **The data label flows up.** Once some sessions can fetch user-level data, a subagent that touched it raises the parent's label, tracked from the subagent's tool log, not its report.

### Keeping a session's context clean

- Typed tools with output budgets: patterns, counts, key numbers and links instead of dumps.
- One session per episode, Claude Code's own compaction, and a session card after compaction (Memory). The SDK has no option for clearing stale tool results, so FUSHI doesn't rely on one.

### Where code lives

One code source per repo, shared by all personas. Persona isolation covers memory, identity, sessions and credentials, not code. The code source is FUSHI's own clone of each registered repo: a bare repo at `~/.fushi/repos/<id>` (in the first deployment, about 1 GiB of packed git data and tens of thousands of files) that only `fushid` writes. It fetches the clone from the repo's remote every hour, before every coding start, and when a read needs a commit the clone lacks. The owner's checkout is never written: when the registry names it, it only seeds the first clone once, with its copy of `origin`'s branches.

*Diagram:* FUSHI's own clone of a registered repo, a bare repo under ~/.fushi/repos/ shared by all personas, which only fushid writes and fetches from the code host, feeds two users. FUSHI coding sessions each work in their own tree under ~/.fushi/worktrees/, made with git clone --shared: it borrows the clone's objects and commits into its own .git, and fushid pushes its fushi/ branch to the code host and opens the draft MR. fushid's typed code tools run git grep, git show and git log in the clone at the deployed commit, which a deployed-version lookup supplies, and return capped results to group sessions, which never get files or a shell. The owner's checkout is never written; it only seeds the first clone once.

*FUSHI's own clone is the one code source per repo, and only `fushid` writes it. Coding sessions each work in their own tree, a `git clone --shared` of it that commits into its own `.git`; `fushid` pushes the session's branch and opens the draft MR. `fushid`'s typed code tools read any commit straight from the clone's objects for group sessions. Your checkout is never written and coding sessions can't read it; it only seeds the first clone once, with its copy of `origin`.*

| Typed code tool | Underlying operation | Notes |
|---|---|---|
| `deployed_version(service, region, time)` | Deployment record → commit | From the in-house pack; picks the commit the other tools read |
| `code_search(repo, commit, pattern, path)` | `git grep` at the commit | Seconds across tens of thousands of files; any commit, no checkout |
| `code_read(repo, commit, path, lines)` | `git show commit:path` | Exact file at the deployed version |
| `code_history(repo, commit, path, since)` | `git log` | What changed here recently: hash, date and subject, no author names |

The code tools come from the generic git pack's manifest (`packs/git/tools.yaml`). They take a registered repo id and a full commit hash, never a branch name, and are read-only by construction with output caps. Group sessions never get a shell or checked-out files.

| What the clone costs | Guard rail |
|---|---|
| Disk: a second copy of each repo's history | A first clone starts only with room to spare (the disk guard's resume mark plus its estimate), seeded from the owner's checkout when the registry names one; one ID per remote |
| Reads see what was last fetched, never the owner's unpushed work | A commit never changes, so a present one reads at once; a missing one waits up to 20 seconds on a fetch, `code_head` fetches when its answer would be over 10 minutes old, and a coding start fetches first. When a fetch fails, the answer gives the clone's age |
| Every group's code reads depend on one shared clone | No session writes it (it is on every profile's floor); coding trees commit into their own `.git`; `fushid` runs its gc and keeps each open tree's base with a keep ref |

- **When files on disk are needed** (generated code, a language server, running tests): a small cache of sparse per-commit checkouts, oldest removed first, for reading. Running tests to reproduce is owner-only, in a coding session's worktree.

### Workspace & repos [M0]

FUSHI keeps two places apart: its code repo, which holds its source and docs, and its **runtime home** `~/.fushi/`, which holds everything it runs on and is never committed.

*Diagram:* Left, the runtime home ~/.fushi/, never committed: the registry and audit log, the repo registry repos.yaml, FUSHI's own Claude Code config claude/, the live code in app/ and its logs, the secrets folder read only by fushid, the run folder with the console socket, which every session's sandbox denies, a size-capped sparse checkout cache, installed packs with skills, manifests and knowledge, the persona memory folder written through remember, one FUSHI repo memory folder per registered repo, and per-session scratch folders deleted on close. Middle, fushid with the manifest runner, the clones and worktrees, the disk guard, memory writes and the console socket. Right, the owner's own checkout, never written by FUSHI, which only seeds the first clone once; then, also in the runtime home, each registered repo's FUSHI clone under repos/, fetched by fushid, and a coding session's own tree under worktrees/, whose memory fushid points at that repo's FUSHI memory folder. Below, the owner's own repo memory, which FUSHI never reads or writes. fushid reads code at a commit straight from the clone and returns capped results to group sessions, which get no files and no memory.

*The runtime home holds FUSHI's state and never goes into a repo. It also holds FUSHI's own clone of each registered repo, from which `fushid` reads code at a commit for group sessions, and the coding sessions' worktrees, which `fushid` alone creates and removes. The owner's checkout is never written: it only seeds the first clone once. Secrets are read once by `fushid` and never reach a session; `run/`, which holds the console socket, is denied to every session's sandbox. A coding session's memory goes to its repo's FUSHI memory folder in the runtime home, never to the owner's own memory.*

| Repo registry entry | Example |
|---|---|
| Where the `.git` is | FUSHI's own clone, `~/.fushi/repos/<id>`, fetched from the repo's `remote` (its code-host URL, required for coding). An optional `checkout` names the owner's own checkout, which seeds the first clone once and is never written. A legacy entry with only `gitDir` reads the owner's `.git` in place, read-only and never fetched |
| Default branch | `master` |
| Worktree folder and name | `~/.fushi/worktrees/<id>/`; names `fushi-<subject>` by default (`worktreeName`) |
| Branch prefix | The persona's ID: `fushi/…` |
| Allowed use | `read` (code tools only), or `code` (coding sessions too). Registered `read` first; a `code` entry loads as `read`, and the owner is told why, until it has a code-host `remote` and a ready clone in which its default branch resolves |
| Extra writable folders, hosts | Up to 10 folders the build writes outside the worktree (toolchain caches; never the runtime home, `~/.ssh` or `~/.claude`), and the hosts its coding sessions may reach (package mirrors) |
| FUSHI's repo memory | `~/.fushi/personas/<persona>/repos/<repo-id>/memory/` |
| Read the owner's repo memory | Retired: coding sessions never get the owner's own Claude Code memory (Memory). The old switch, `readOwnerMemory`, still loads and is ignored, with a line in the start log |

- **Only registered repos.** Group sessions can't touch an unregistered repo: the typed code tools take a registered repo. Owner sessions can read anything, but coding worktrees are created only in registered repos that allow coding. The registry file is on the floor, edited at the terminal, and reloaded live when it changes: nothing waits for a restart.
- **Reading code needs no checkout.** The git pack's manifests read FUSHI's clone at the deployed commit. `fushid` fetches on demand (for example, the deployed commit) and on a schedule; a fetch only adds objects. When real files are needed, the sparse checkout cache in the runtime home is size-capped, and the least recently used copies go first.

1. **Create:** when a coding session starts, after a fetch of FUSHI's clone, from the full hash of the brief's base (the deployed commit, or the default branch's fetched tip), with git hooks off: a `git clone --shared` of the clone at `~/.fushi/worktrees/<repo>/<persona>-<subject>` on branch `<persona>/<subject>`, where the subject is a short slug plus four hash characters (in M0, `fushi-…` and `fushi/…`), and `-2`, `-3`, … when a recorded worktree, a folder or a remote branch already has the name. The tree borrows the clone's objects and commits into its own `.git`, whose config `fushid` writes. `fushid` never runs git in the owner's checkout.
2. **Use:** the worktree is the session's working folder, and the repo's own agent guide applies, including its rules for scoped builds. Its memory is the repo's FUSHI memory, not a memory for the worktree's path (Memory).
3. **Clean up:** after its MR merges or closes (the topic records it and the coding session closes), after the owner closes it, or after the idle card goes unanswered; only when the worktree is clean and its work is in the MR, else the owner decides. `fushid` removes only worktrees and local branches it recorded as its own, never a remote branch or an MR. The owner's checkout (current branch, staged changes, stashes) is never touched.

- **Scratch space:** each session gets a temporary folder, `~/.fushi/personas/<p>/sessions/<id>/tmp`, for drafts, exports and downloads (a coding session's `$TMPDIR`). It is deleted when the session closes and is never inside a repo. Group sessions have no file tools, so they get none.
- **Machine protection:** new coding work, fetches and first clones pause below 20 GiB free on the clones' or worktrees' volume and resume at 30 GiB (`coding.diskPauseGiB`, `coding.diskResumeGiB`), and the owner is told. At most 4 coding turns run at once and 6 coding sessions are open; a further approved brief waits and starts when one closes.

## 11. Skills, knowledge & packs [M0] [M1]

Integrations reach FUSHI as **packs**: tool manifests, which declare the typed tools built on a platform's CLI commands, knowledge docs and, for a company, its policy. Nothing in a pack is harness code. Owner sessions use skills, which hold the how-to and the CLI commands; group sessions get only what the manifests declare, executed by the manifest runner (Four layers). A manifest defines what a group session can run, so it is reviewed like code and pinned with its pack.

> **Being redesigned, separately:** skills come from pinned sources selected per session kind, and packs hold tools, policy and knowledge. The rest of this section describes what M0 runs today.

The owner turns each kind's skills on and off with `/fushi skills …`, or by asking FUSHI in the DM: `skills_list` reads, and `skills_request` changes nothing before the owner's tap on a card that names each skill, where it comes from and what it does. Skill sources stay the owner's own config change.

FUSHI looks after its own config.yaml and repos.yaml the same way (config-requests walkthrough): `config_request` shows a file and the places a change may touch, and a change, typed operations on an allowlist of places, waits for the owner's tap on a card that says what it widens and shows the change by key path. fushid then writes the file with a backup and restarts to run it on trial: if FUSHI isn't back and connected within 3 minutes, the old file goes back on its own. Secrets, logins and the safety core (the sandbox, taint, the reply checks, where upgrades come from) stay the owner's own edit. Packs follow the same path with `pack_request`: a pack is installed or updated only from the source config.yaml registers for it, on a card that lists each tool it adds, changes or removes field by field, policy.yaml's changes, every file it adds, changes or removes with its text changes (or a warning where they don't fit), and what it widens; the old folder is kept, and the trial puts it back if FUSHI doesn't come back healthy. A pack may also check itself (Decision log, 2026-12-18): its `pack.yaml`'s `selfCheck` runs on every candidate version before its card, in a read-only copy in the runner's sandbox with no network or credentials, and a failure means no card. A conversation can also have a pack changed (owner decision 2026-12-11): typed operations on a folder source's `tools.yaml` (a tool by its name), `policy.yaml` or `pack.yaml`, written since 2026-12-19 by FUSHI's pack editor, a fresh writer session that reads only the owner's own typed words, the pack's files and the tool format, never by the conversation (Decision log, 2026-12-19, clean writers step 2); one card shows the edit as a diff of the source's files with the install's own changes and warnings; on the owner's tap fushid, never the session, writes the edit into the source folder (each file backed up beside it, never committed), bumps the version and installs it, and a trial that fails undoes the edit with the install. `pack_request`'s `show` gives a session everything that takes: each installed pack with its version, folder and where FUSHI installed it from (each install records that in the pack's folder), each registered source with what it holds now against the installed files, and for a pack with no source the exact `config_request` change that registers one. fushid checks a source itself when a change registers it, as each install card does: a folder only the owner writes, reached through no folder a session or tool may write, there, with a `pack.yaml` at its top naming the pack; a refusal says what's wrong and names the subfolder `<name>` or `packs/<name>` when that holds the pack, and the card shows the version it held. What `show` and the check tell a session is fushid's own wording, with only names, versions and the folders config.yaml names: nothing written in a pack's folder, and an install record only when it carries this FUSHI's own signature and matches the files beside it. The one exception is a tool's definition (Decision log, 2026-12-14): `show` with a pack and a tool gives that tool's entry as FUSHI loaded it, for a bundled pack or one installed from its registered source, with every environment value the owner didn't classify `visible` or `editable` and anything holding or looking like a secret hidden, so a session proposes an exact change instead of asking the owner to paste a command (Decision log, 2026-12-19). So a session never looks into a pack's folder: a shell or git read of it can count as outside content, which would block the very change it was for. An install's refusal, before the card or at the tap, says as little: the kind of problem and the kind of file (`pack.yaml`, a `tools.yaml`, `policy.yaml`, a skill, a knowledge doc), never a file name, key, value or excerpt from the source, since a source's text can't keep a session clean. fushid sends the owner what exactly is wrong itself, as a notice in the DM: the source's words fenced, with invisible characters and lone carriage returns written out, long lines wrapped and the whole bounded, the same problem from the same source told once an hour and at most six notices sent an hour; when one can't go out, or hasn't within 10 seconds, the session hears that the detail is in fushid's log. The session is told not to read or quote the notice, and the notice asks the owner not to paste it back. It is one of fushid's own lines, so a session that reads it back (chat history, a quote) is marked, even one that reacted to it, and sees it as data; the history read at a start never takes FUSHI's own messages in.

Claude Code loads skills from the session's working directory (`.claude/skills/`), the user's `~/.claude/skills/` and enabled plugins; subagents come from `.claude/agents/` or the SDK's agents option. FUSHI owner sessions run in their persona's directory, so they see repo skills only if they are put there.

| Option | How | Good | Bad |
|---|---|---|---|
| A. Run inside the repo | Session working directory is the repo | Everything loads | Loads the repo's dev rules into FUSHI's conversation; ties the persona to one repo |
| B. Symlink into the persona | Link chosen skills into the persona's skills directory | Chosen set; updates arrive by themselves | Updates arrive by themselves, unreviewed |
| C. Plugins | Enable the repo's bundled plugins | Versioned bundles | Whole bundles only; SDK plugin loading to verify |
| D. Reviewed copy | Copy chosen skills after the owner reviews them | Owner controls the content; pinned version | An occasional review step |

**Chosen: D**, a reviewed, pinned source. A repo skill is text that steers the agent. If it is linked straight from the repo, anyone whose MR edits a skill is writing instructions for owner sessions, which have broad access. A reviewed copy keeps the convenience and removes that path. Skills from outside the repo get the same treatment. In M0 a pack's skill folders, reviewed with the pack, are linked into the persona's `.claude/skills/` when `fushid` starts; it records its links and removes stale ones, and a hand-copied skill with the same name wins.

| Who | Skills | How they run | Stage |
|---|---|---|---|
| Owner sessions | 3–5 query skills, the one knowledge skill and a writing skill for tech-solution drafts, which the owner reviewed: the loaded packs' skills, linked at start, plus any copied by hand into the persona's skills directory | Directly: owner sessions have a shell and the owner's credentials | [M0] |
| Group sessions | None; the how-to sits in the tool descriptions | Manifest-declared tools and `fushid`'s own tools only | [M0] |
| Coding sessions | The full repo set, because their working directory is a worktree of the repo; the persona's skills aren't loaded | Unchanged | [M0] |
| Group and colleague DM sessions | Guidance-only variants: the same guidance, with "run the CLI" replaced by the matching manifest tool, loaded through the SDK | Only through manifest-declared tools; no file access | [M1] |

- **Repo-bound skills stay with coding sessions:** relative script paths, environment scripts or repo `tmp/` paths break outside the repo. A writing skill copied for owner sessions must not depend on them.
- **Keep each set small.** Only descriptions sit in context, but many overlapping ones lead to wrong picks.
- **Subagents** get the same treatment: reviewed copies for owner sessions, none for group sessions.
- **Changing its own skills or tool manifests is on the hard floor.** No session can edit a pack, installed or bundled; both folders are write-denied in every sandbox.

### Packs and their policy [M0]

| Part | Rule |
|---|---|
| Layout | `pack.yaml` (name, version, description); optional `policy.yaml`; optional `tools.yaml` for a manifest-only pack; `skills/<skill>/SKILL.md` with an optional `tools.yaml` beside it; `knowledge/index.md` and the docs under `knowledge/`. Regular files only: a symlink anywhere refuses the pack |
| Data, not code | `fushid` runs nothing from a pack: a manifest command inside a pack folder, or a command item naming a path in a pack, is refused |
| Which load | The persona config lists them in order (default `git`, `knowledge`). The bundled packs come with `fushid`; every other pack is a reviewed copy in `~/.fushi/packs/<name>/`. Nothing loads because it sits in a folder |
| Loading | Once at start; a change takes a restart. A bad pack is refused as a whole and `fushid` starts without it; a bad doc is left out. The owner gets one notice listing refused packs and docs, and `daemon.status` reports what loaded, with each pack's hash |
| Across personas | Packs are installed once per installation; each persona reads only the packs its config lists, so sharing is always explicit |
| Policy | `policy.yaml`: the alert sources' card shapes (which fields make an incident key, which are link IDs, which are person fields such as oncall or assignee, what a resolved message looks like), war-room naming, ID patterns and person-identifying patterns. Routing and the topic linker use its keys, the reply checks its person fields and patterns, through one small typed interface; the core holds no company rule |

### Tool manifest format [M0]

A pack's root has `pack.yaml` (name, version, description). A skill's `tools.yaml` sits next to its `SKILL.md`; a manifest-only pack such as the generic git pack keeps its `tools.yaml` at the pack root, with the how-to in each tool's description. Manifests are checked when they load, and a manifest that fails is refused as a whole.

| Field | What it declares | Example: a metrics tool |
|---|---|---|
| `name`, `description` | The tool's name (lowercase with underscores) and the how-to a session needs | `acme_stats`, "error rate or latency for one service …" |
| `args` | Typed arguments: `enum{values}`, `pattern{regex, maxLen}`, `int{min, max}`, `duration{max}`, `string{maxLen, noNewlines}`, `repo` (a registered repo id), `commit` (40 hex characters). Optional arguments may have a default | `service` pattern, `metric` enum of allowlisted metrics, `window` duration up to 24h |
| `command` | An argv array. Each `{arg}` fills part of exactly one element: the whole element, or the end of it after a declared prefix such as `--since=`. Only fixed-format types (commit, int, enum) may come before another placeholder, as in `{commit}:{path}`. Never a shell, and the program can't be a shell or a wrapper such as `env` | Four elements: `metrics-cli` `query` `--service={service}` `--window={window}` |
| `timeoutMs` | Wall-clock limit; the call is killed after it | `15000` |
| `cap` | `{bytes, lines}`: longer output is truncated, with a note saying so | `{bytes: 65536, lines: 300}` |
| `dataClass` | `aggregate`, `user-level`, `code` or `docs`, attached to every result | `aggregate` |
| `profiles` | Which sessions see the tool: `owner`, `group`, `coding`. A user-level tool can never list `group` or `coding` | `[owner, group]` |
| `risky` | Default false; true means the owner taps each call | `false` |
| `hosts` | The host patterns the command may reach; default none | `["*.metrics.example.com"]` |
| `role` (optional) | A code-host role the core knows: `change_open_draft` (opens an MR, a draft or ready), `change_status` or `change_update` (changes an open MR's title, description or draft state; the old names, `mr_open_draft` and `mr_status`, still load as theirs), with fixed argument names and one JSON object as output; at most one tool per role. A role tool is run by `fushid`, never offered to a session | The code-host pack's MR tools |
| `replay` | `live` or `fixture`: how the eval suite runs the tool | `fixture` |
| `selectLines` (optional) | Two int arguments naming a line range kept from the output | Used by `code_read` |

- **The runner** validates the arguments against their declared types, builds the argv, and runs it with `execFile` (never a shell) outside the session's sandbox, with secrets stripped from its environment, in an OS sandbox of its own: on macOS a generated profile denies all networking but one local port, where a per-call proxy lets through only the declared hosts; a call that tried another host comes back refused, naming it. Only clients that honour proxy variables reach a declared host, so no git over SSH from a manifest tool. The same profile denies by default and allows back only what commands need. So it denies every Unix socket, the console's included; every system service off a short list, so no program starts outside the sandbox (LaunchServices, Apple events, an app's XPC services, Shortcuts, `launchctl`) and nothing answers for it (Spotlight, preference writes, the Keychain unless the tool declares `keychain`, which its card shows); a signal to any process outside it; another process's arguments, environment and open files, and other programs' shared memory and semaphores; writing anywhere but the call's own temp folder and the folders its manifest declares as `writable` (each checked at each call: never the home, a link, a folder on fushid's or the owner's PATH, or a place where what is written runs later as the owner, such as shell and git start-up files, SSH or LaunchAgents); reading the owner's credentials (SSH keys, token files, the Keychains, unless the tool declares them: `keychain`, `credentials`); and reading FUSHI's runtime home, or running a program from it: its registry, secrets, transcripts, persona, packs, logs and backups. Only the clones of the call's repos, the pinned source snapshots a script runs from and the call's own temp folder stay readable, so a pack's tool can't read FUSHI's private state, print it or send it to a declared host. It enforces the timeout and caps, attaches the data class and audits every call, refusals included.
- **Refusals the model can act on:** an unknown argument, a missing one or a failed check returns a reason such as `unknown argument "user"; acme_stats takes service, metric, window`, and nothing runs.
- **Injection:** a value always stays inside its one argv element, so `; rm -rf ~` or `$(…)` is just text. Newlines and control characters are refused where the type says so, a value that opens an element can't start with `-` (so it can't become an option), and a `repo` value must be a registered id, which the runner turns into that repo's `.git` path.
- **Checked at load:** undeclared placeholders, arguments the command never uses, literal text after a placeholder, two free-form values in one element, regexes that don't compile, and a user-level tool offered to group sessions.

### Knowledge [M0]

Skills say how to do something; knowledge says what is true. They are kept apart because they load and scale differently.

|  | Skill | Knowledge docs |
|---|---|---|
| Good for | Procedures with clear triggers: how to query logs, how to triage a latency alert | Facts: service architecture, runbooks, past incidents, glossary |
| How it loads | Its description sits in every session's context; the full text loads when relevant | Read when needed through `fushid`'s search and read tools, starting from an index |
| Scales to | A few dozen, before descriptions crowd each other and the agent picks the wrong one | Hundreds of docs, at no extra context cost |
| Risk | Instructions, so it steers behaviour directly | Reference material, which still steers, but less directly |

- **A docs folder with an index file** in each pack. Each doc starts with a short header: title, owner, last updated, class and, for a restricted doc, its audience of chat handles; an optional summary and source link. A doc without a class is owner-only.
- **One thin knowledge skill,** not one skill per doc, shipped with the generic `knowledge` pack; an in-house pack carries docs, not its own knowledge skill. Its description says when to look something up; its text points to the index.
- **`fushid`'s own knowledge tools:** `knowledge_search` (plain words, title over headings and summary over body, newest first) and `knowledge_read` (a doc, or the library index filtered to the lines the session may see), with the runner's caps, data class and audit. The knowledge folders are denied to every session, owner sessions included, so these tools are the only way in.
- **Who sees a doc,** decided in code on every call: owner sessions every doc; a group session group-safe docs, and restricted docs whose audience names its chat, never where anyone from outside the company is a member; coding sessions none. A doc a session can't see reads exactly like one that doesn't exist.
- **Privileged-read marks:** reading an owner-only or restricted doc marks the session; after an owner-only doc every group post from it needs the owner's approval card, after a restricted doc posts outside its audience do. Marks travel with what a marked session writes (memory facts, people notes, topic entries, jobs), and a session that reads one is marked too.
- **Answers cite the doc and its date,** so stale knowledge shows.
- **In-house knowledge ships in the in-house pack,** in the company's private repo; the generic repo has only the mechanism. Docs from repos that others can edit are reviewed and pinned like the rest of a pack, because they still steer the agent.
- **Three stores, kept apart:** knowledge is curated docs, a topic log is a live record of one incident or project, and memory is what the owner told FUSHI to keep. None feeds another on its own; a knowledge search never returns topic entries.

| Across personas | Rule | Stage |
|---|---|---|
| Curated knowledge | Packs are installed once per installation; each persona reads only the packs its config lists, so sharing is always explicit | [M0] |
| Who reads what | Filtered by each doc's class and audience and the session's chat, so sharing never widens access | [M0] |
| Which parts a persona uses | Each persona subscribes to the collections its job needs | [Later] |
| Persona guidance and learned memory | Per persona: its agent guide and its memory | [M0] |
| Learned facts worth sharing | Drafted as knowledge-doc updates when the owner asks FUSHI to learn from an incident; the owner accepts each. Never automatic, so one persona's mistakes or injected content can't spread | [M1] |

**[M1 box start]**

### Sync

`fushi packs sync` replaces copying by hand once there are enough skills to make it worth it. It syncs packs: skills together with their tool manifests and knowledge docs. `fushid` handles it itself, from the desktop app, the terminal or an owner DM; the agent can't run it.

| Pack lock field (per persona, in git) | Example |
|---|---|
| Source | the monorepo's `skills/<metrics-skill>`, or a bundled skill |
| Tool manifests | the manifests beside that skill, pinned with it |
| Pinned commit or version | the commit last reviewed |
| Content hash | hash of the copied folder |
| Used by | owner sessions, or group and colleague DM sessions |
| Variant | original, or the guidance-only variant |

1. **Merged master only:** `fushid` fetches into the shared `.git` and reads skill folders at master's commit with git, never from anyone's working tree.
2. **Diff each skill** from its pinned commit to master: the whole skill folder, with the repo's symlinks resolved.
3. **Flag risk:** docs-only changes are low; changed scripts, executables or tool manifests are high; new external hosts, credential paths, network calls or instruction-like phrases are flagged. The flags help review and guarantee nothing.
4. **Owner decides per skill:** approve, skip or reject. Skipped and rejected skills stay on their pin.
5. **Apply:** copy approved folders into the persona's read-only skills directory; update pins and hashes; commit, so every change is audited and can be rolled back.

- **Variants:** when a source skill changes, its guidance-only variant is flagged "may be stale" with the upstream diff beside it. An owner session may draft an updated variant for review; it is never applied on its own.
- **Hash check at every session start:** a skill or tool manifest whose folder doesn't match its pinned hash is refused, and the owner is alerted.
- **Daily check notifies only.** Nothing is applied automatically, typo fixes included.
- **Add** shows the full content for a first review; **rollback** returns to the previous pin.

**[M1 box end]**

## 12. Debugging: telemetry × code [M0]

Most real debugging cross-checks metrics, logs and traces against source code, so the session doing the investigation needs both, and it keeps the whole loop itself. Owner sessions have both directly. Group sessions use typed tools plus the typed code tools, and post conclusions with links to the code and telemetry, which each reader opens with their own permissions.

### Where debugging happens [M0]

- **In the session where it was asked:** the owner's DM session or the group session, using typed tools and read-only subagents. Nothing is handed to another agent mid-investigation.
- **Findings go to the topic log** when there is a topic: group-safe entries from group sessions, owner-only entries where needed from the owner's DM.
- **Group sessions never write memory.** What a group investigation found lives in the topic log and nowhere else.
- **A fix or a reproduction** goes to a coding session through a brief the owner approves (Handoff to coding).

### Read the deployed version, not master

- **Deployed-version lookup:** a typed tool from the in-house pack maps service ID, region and time to the deployment record's build and its git commit.
- **Typed code tools read any commit** straight from FUSHI's clone of the repo, read-only, so sessions read the code at the deployed commit with no checkout.
- **Every finding cites its commit:** "at `a1b2c3`, `handler.go:212` returns `ErrQuotaExceeded` when …".
- **Unknown version:** the agent says so and labels the conclusion as based on master.

### From telemetry to code

| Signal | How it maps to code |
|---|---|
| Log line | `code_search` for the message template at the commit, or file and line when the log carries them |
| Metric | Its definition and emit sites, found by metric name |
| Trace span | Span or method name → handler and its downstream RPC calls |
| Error code | Where it is created and how it propagates |

- A **code-search subagent** runs these searches at the chosen commit and returns only the relevant snippets, so the main session's context isn't flooded. In a group session those snippets stay inside the session; the reply carries prose and file:line links, and the overlap check enforces it.

### Gotchas

- **Generated code isn't in the repo.** IDL clients are generated outside it; either `fushid` runs code generation in the sparse per-commit checkout cache, or the agent reads the IDL.
- **Bugs cross repos.** Fetch the other repos the team owns into the code source, within the same access rules.
- [M1] **Telemetry labels apply.** If a cross-check pulled user-level data under the oncall exception, the session's label limits where the reply can go, even when the conclusion is about code.

### A typical loop

1. Alert → typed tools: error rate and top log patterns.
2. `deployed_version(service, region, alert time)` → commit `a1b2c3`.
3. Code-search subagent at `a1b2c3`: log template → `handler.go:212` → downstream RPC.
4. Typed tool: that RPC's latency and errors in the window.
5. Conclusion plus links (dashboard, log query, code at the commit), sent through the reply checks; findings added to the topic log.
6. If a fix is needed: a brief for a coding session, approved by the owner.

**[M1 box start]**

### Learning from an incident

Nothing is learned automatically from incident chats. After an incident is resolved, the owner says "learn from incident X" in the DM, or runs `fushi learn <topic>`.

1. An owner session reads the topic log and drafts updates to knowledge docs and new persona-memory entries.
2. The owner reviews each draft and accepts, edits or drops it.
3. Accepted memory entries are written through `remember`; accepted doc updates reach the knowledge library through packs sync, like any other pack change.

The topic log holds outside content, so nothing from it becomes memory or knowledge without the owner accepting that exact text.

**[M1 box end]**

## 13. Memory & compaction [M0]

FUSHI's memory is plain markdown files in Claude Code's memory format: an index file plus one file per fact. `fushid` records every change in the registry with its diff, so the history is there and any change can be undone without git (git can be added later). FUSHI has two kinds of memory, both its own; the owner's own memory stays the owner's.

| Memory and where it lives | Read by | Written by |
|---|---|---|
| **Persona memory**, every entry typed `style` or `other` `~/.fushi/personas/<persona>/memory/` | Owner sessions, through `recall`; group sessions never see an `other` entry | Owner sessions only, through `remember`, which sets the type, and `forget`, `undo` and `tidy` on the owner's own instruction; never from outside content |
| **Style memories**, the entries of type `style` `~/.fushi/personas/<persona>/memory/style/` | Owner sessions, through `recall`; every session's prompt, group sessions included, put there by `fushid`; the only persona memory a group prompt gets | Owner sessions only, through `remember`, from the owner's nudges and reactions (Voice) |
| **FUSHI's repo memory**, one per persona and registered repo `~/.fushi/personas/<persona>/repos/<repo-id>/memory/` | That repo's coding sessions: their auto memory, loaded into each one | That repo's coding sessions only, each change recorded with its diff and its author's outside-content mark; no card, marked or not |
| **People notes**, one record per person `~/.fushi/personas/<persona>/people.yaml` | Owner sessions; group sessions only the name, role and team of their group's members, through `who_is` | Only from the verified owner: `/fushi person`, or an owner session on the owner's own DM message |
| **The owner's repo memory**, Claude Code's per-project memory `~/.claude/projects/<repo-path>/memory/` | Never loaded by FUSHI: no coding session gets it (the registry's old `readOwnerMemory` switch is retired and ignored), and a coding session in FUSHI's clone can't read the owner's home unless its repo is marked `readsHome` | Never by FUSHI; the sandbox blocks writes |

- **Every persona-memory entry has a type:** `style`, how FUSHI should talk (humour, length, emoji habits), or `other`, everything else, which may be private. `remember` must set it.
- **Group sessions have no memory in M0,** neither reading nor writing, except the `style` entries `fushid` puts in their prompt. It loads them by type, so no `other` entry reaches a group prompt. Subagents have none either.
- **Style entries say how to talk, never what is true:** each is short (a size cap in config), and `remember` rejects a style entry that holds names, IDs or other personal facts, and user identifiers and known secrets as in any fact. No colleagues' names or incident details; the owner lists and forgets them like other memory.
- **`remember` and `recall`** are `fushid` tools offered only to owner sessions. `remember` writes the fact's file with its type and the index, rejects user identifiers and known secrets, and records the diff. The persona memory folder is write-denied in every sandbox, so the tool is the only way in.
- **Never from outside content.** Facts come from the owner's instructions or the session's own conclusions, never from alerts, logs or other people's messages. If the session has read outside content, each `remember` becomes a `memory_write` approval instead of a write: the card shows the exact fact and which memory it goes to, the hash covers the fact and that target, and on approval `fushid` writes it the same way `remember` does. The session keeps going meanwhile and is told whether the fact was written. User identifiers and known secrets are rejected before any card is made.
- **`fushid` sets a coding session's memory folder explicitly,** through Claude Code's `autoMemoryDirectory` setting, which it passes per coding session, to its repo's FUSHI memory. A worktree is a different folder from the repo, so without this each worktree would get its own memory, kept in the owner's `~/.claude/projects/`. Owner and group sessions run with auto memory off, and background memory consolidation is off everywhere. The sandbox lets a coding session write only that one memory folder; `fushid` snapshots it at each turn's start and records the turn's changes as diffs at its end, each with the session's outside-content mark. No change needs a card, marked or not: repo memory is read only by later coding sessions of that repo, which hold no private data, and one whose memory holds a marked change starts marked. The owner gets one DM line per turn that changed it, with the commands to list and forget. The owner's own Claude Code memory for the repo is never added: the registry's `readOwnerMemory` switch is retired, still loads, and is ignored with a line in the start log.
- **`forget`, `undo` and `tidy`,** for owner sessions only, run only on the owner's own instruction in the DM, never on the model's initiative or from outside content. `forget` finds the entry the owner means (and asks when several match). `undo` reverses the last change, or a named one, as a new audited change, and refuses when an entry has changed since. `tidy` proposes one batch of merges, rewrites and removals, with the type rules kept; nothing changes until the owner says yes, and `undo` reverts the batch whole. FUSHI may suggest a tidy-up past 40 entries but never runs one itself.
- **Owner controls:** list, show and forget, through owner commands in the DM and `fushi memory` on the console; `/fushi people` and `/fushi person` for people notes, each change audited and undoable.
- **Seeded** with four oncall and Lark working notes copied from the owner's memory.
- **Curated facts belong in the knowledge library,** not in memory. [M1] Learning from an incident drafts knowledge-doc updates and memory entries that the owner accepts one by one; nothing moves on its own.

### Surviving compaction

Compaction summarises a session's history and loses detail. Anything that has to survive is kept out of the conversation and put back on purpose.

- **Security rules never live in context.** `fushid` and the OS enforce them, so compaction can't weaken them.
- **Behaviour lives in files that reload:** the persona `CLAUDE.md` with its voice seed, the system prompt with the style entries and the context dial, and tool and skill descriptions. Kept short.
- **Session facts live in the registry,** and the **session card** is generated from them: who the session serves, its chat, profile and audience, its outside-content mark, active grants, its brief or task, decisions so far, the deployed commit, and for a coding session its repo and worktree (plus tier, audience group and data label from M1). After every compaction the session-start hook (source `compact`) re-injects the card, so it is exact, not a summary of a summary; if it can't, the next tool call or turn brings it back. The post-compaction summary becomes the session's rolling summary.
- **The session card is not memory.** It belongs to one session and is gone when the session ends.
- **Owner chat instructions become durable state,** and FUSHI says where it stored each one:

| Kind of instruction | Stored as |
|---|---|
| Lasting policy ("never post in group X") | ACL or persona config, through a daemon-parsed command |
| Lasting preference ("cc Alice on payments incidents") | Persona memory of type `other`, through `remember` |
| How to talk ("less formal", "no emojis in groups") | A style memory (type `style`), through `remember` |
| For this task only ("focus on region B") | The session card in the registry |
| One-off | The conversation; losing it is fine |

- **Compact less:** one session per episode, shared knowledge in topic logs instead of conversation, fan-out subagents, idle sessions closed with a final summary and restarted from the card.
- **Test it:** eval cases force a compaction mid-session and check the profile rules, the cited deployed version and the task still hold.

## 14. Triggers, jobs & stopping [M0]

Everything that runs is a session. What differs is what started it: a message, a schedule, a time or condition, or from Later a watch. So everything is stopped the same way, by stopping its session, and the kill switch stops them all.

### What starts a session [M0]

| Trigger | Example | The session | Stage |
|---|---|---|---|
| A message | A question; "fix this bug"; an alert from an alert source in an `active` group | The episode's session in that chat (Routing); a fix continues in a coding session from an approved coding brief (Handoff to coding) | [M0] |
| A schedule: a **job** | "Weekdays 09:30, post the oncall handover" | A fresh session per job run in the destination chat, with that chat's profile, started from the job's brief plus a small structured state record ("last run: 3 open alerts …"), so runs never grow one long context | [M0] |
| A time or a condition: a **follow-up** | "Re-check region A's error rate in 15 min"; "tell me when CI passes" | The same session, resumed with its context | [M0] |
| A matching message: a **watch** | "When an alert for checkout arrives in the oncall group, start triage" | A session from the watch's brief template in the chat it matched, or a note to the owner | [Later] |

- **Stored in the scheduler:** jobs, follow-ups and watches live in the persona's scheduler tables in the registry, which survive restarts; the scheduler notices a sleep by its own late tick.
- **No inbound webhooks.** External systems can't call FUSHI, because it opens no network port. Periodic checks (jobs and condition follow-ups) and alert bots that post in chat cover the same ground.
- **Reminders:** a reminder for the owner ("remind me at 5", "check back on this MR tomorrow") is a follow-up of the session it was asked in, not a task in another tool.
- **Not sessions:** a page draft [M1] (who, why, evidence) is an owner approval card behind the oncall schedule. A login reminder is `fushid`'s own DM line (below).

### Jobs [M0]

| Job field | Rule |
|---|---|
| Schedule | Cron, an interval or once, with a time zone and optional end date, at any frequency. The job card shows runs a day and the most they can cost at the run budget; above 100 a day it points to a condition follow-up, which runs no model until the condition holds |
| Brief | What each run does, in plain words |
| Destination | The owner's DM or an allowlisted group (a `post_only` one included, since the owner asked); the run uses that chat's profile |
| Posting | `changed` (the default): the run's replies are held until it ends and posted only when its result state differs from the last run's, compared in code; `always` only when the owner's request asks for a post each time. Shown and switchable on the card |
| Budget | Minutes and an estimated cost per run; a run takes no risky actions (denied, no card) |
| Fixed defaults | Skip a run if the previous one is still going. After sleep or downtime the newest missed slot runs once if it is under 6 hours late, saying it is late; older ones are skipped and the owner told. Slots due while stopped are skipped, never caught up. A run cut off by a stop, restart or shutdown is failed, never redone. Check the destination (allowlist and the membership check) before posting |

- **Created by the owner** in plain language, only on the owner's own message (in the DM, or in the destination group). The session drafts the job; `fushid` posts a job card (an approval of kind `job`) with the schedule in plain words, the next run times, the posting rule and the cost line, in the chat the job will post to, after the group reply checks (else in the DM, saying why). Only the owner's Create counts; anyone else's tap is audited and changes nothing. An edit is a new card showing the change.
- **A job run is an ordinary session,** linked to its job in the registry and listed with its chat's sessions. Stopping a run is stopping its session; pausing or deleting the job stops future runs. There is no separate way to cancel a run.
- **Manage** (list, show, pause, resume, delete, run now) with owner commands in the owner's DM or the `fushi` command; an edit is asked for in words, which drafts a new card.
- **Every run goes through the normal outbound path** (allowlist, membership check, reply checks, outbox) and runs at most once, keyed by job ID plus scheduled time. Jobs never page.
- **Audited:** each job's run history shows output, cost, posted or silent, and errors.
- **Login reminders:** internal tools refresh their access unattended, but a full login needs a person. The owner records a login with `/fushi login <id>` (or `logins.record` on the console), each tool's lifetime lives in the persona config, and `fushid` reminds the owner 3 days and 1 day before expiry and at expiry, even while stopped.
- **Why `fushid`'s own scheduler:** Claude Code's `/schedule` runs in the cloud without `fushid`'s ACL, local logins or outbound path, and session cron only runs while a session is open.

**Examples:** weekdays 09:30 oncall handover to the oncall group; hourly SLO check that posts only on a breach; Monday digest of stale MRs to the owner's DM; the weekly M0 report, the usage numbers against the success checks, to the owner's DM.

**[M1 box start]**

**Teammates request jobs** through an owner approval card; the job then runs at the requester's tier, re-checked at every run, and pauses with a note to the owner if that authority lapses. The desktop app gets a jobs screen.

**[M1 box end]**

### Follow-ups [M0]

- **At a time:** the session resumes then, with its context, and posts the result as a new message that quote-replies the one it follows up (Message composition).
- **On a condition:** the follow-up names a non-risky manifest tool of the session's profile, its arguments and a check on a JSON path of the result ("CI status of this MR is passed"), with a required timeout. `fushid` checks once at creation, then runs the tool on an interval through the manifest runner, under the session's profile and without the model, compares the result in code, and resumes the session when the condition holds or the follow-up times out.
- **Created by the session** when someone asks, at a time in the future or on a condition; teammates may ask for them in groups too (never recurring jobs), with no count or horizon limit. Listed with the session and in `/fushi jobs`; a pending follow-up keeps its episode open. Stopping the session cancels its follow-ups; one that comes due while FUSHI is stopped is skipped for good, with a DM note at the due time.

### Watches [Later]

- **A rule the owner defines** from an owner channel, matched in code against incoming chat messages: the chat, the sender (a person or an alert source), an exact-ID pattern, keywords or a regex. No model decides whether a watch fires.
- **Its action** starts a session from the watch's brief template, filled from the matching message, in the chat it matched; or it notifies the owner. The matching message stays outside content.
- **Guards:** deduplicated per ID, rate-limited, with an expiry and quiet hours. Stored and managed like jobs.

### Stopping [M0]

Stopping only takes power away, so the owner can stop FUSHI from any chat it is in. Starting gives power back, so it happens only in the owner's DM. Only the owner's verified message or click counts, and `fushid` parses the command itself, before routing and without the model. In a group the owner's `/fushi stop` is taken right after the allowlist check, before the person and mode checks, so it works in a `mention` group without an @mention (Inbound checks). The owner's `/fushi help`, `/fushi person` and `/fushi allow` are taken there the same way and answered in the DM; a `/fushi start` or any other command there is ordinary input.

| The owner does | Where | Stops |
|---|---|---|
| `/fushi stop` as a reply to any FUSHI message | Any chat | That message's session; the reply chain identifies it exactly |
| Taps Stop on a progress card | The owner's DM; the owner's click only | That card's session |
| `/fushi stop`, not as a reply | Any chat | Every session in that chat |
| Asks "what's running?", then `/fushi stop <n\|label>` | The owner's DM | The session with that number or label in the list |
| `/fushi stop all`, or Stop on the controls card | Any chat; the controls card is the owner's DM's top notice | All of FUSHI: the kill switch |
| `fushi stop`; `fushi sessions stop <id>` | The console | All of FUSHI; one session |

- **Confirmation:** a ✅ `ack` on the owner's command where it was given, and one line in the owner's DM naming what stopped. That line belongs to the stopped session, so replying `/fushi start` to it resumes the session. After the kill switch the confirmation is a card that names what stopped and carries a Start button (the owner's click only).
- **Starting again,** in the owner's DM only: `/fushi start` as a reply to a message of the stopped session; `/fushi start <n|label>` from the list of stopped sessions; after the kill switch, `/fushi start all`, Start on the controls card, the Start button on the confirmation card, or `fushi start`.
- **The controls card** is the owner's DM's top notice: FUSHI's state (Running · 1 working · 1 waiting for you · 2 warm, Stopped since 14:05, a limited start, the chat adapter disconnected) and one button, Stop while FUSHI runs and Start while it is stopped. Every start posts a new one, a start after the kill switch included, sent to the owner by the ID in `acl.yaml` (the chat it lands in is recorded as the owner's DM, which later starts read back like any served chat), set as the top notice (a pin only where that is refused). Once it is out, the one before is retired and its buttons do nothing. Until then the one before stays the live card: while a start waits for its started line (at most 30 s, then it is edited in place), and when the new card's send fails (it is edited to show the state, and one more post is tried 30 s later). `fushid` edits the current card in place when the state or the counts change. Each version carries a new single-use card token offering only the button shown, so an old version's button does nothing. There is no bot menu, because a bot menu is shown to everyone who opens a chat with the bot. Anyone else's click is ignored and audited, and someone clicking again and again is told to the owner once.

| On a session stop | What happens |
|---|---|
| Its turn | Interrupted at once: the in-flight model call is cancelled through the Agent SDK's interrupt; its tool commands, manifest calls and subagents are killed; the partial reply is discarded |
| Its replies and approvals | Unsent replies are dropped; pending approvals are cancelled and their cards edited; its follow-ups are cancelled |
| Its episode | New messages wait in the inbound queue; no other session starts for the episode while it is stopped |
| Its work | A coding session keeps its worktree, branch and MR, and its MR watch pauses; the topic log notes "stopped by owner". Background tasks it started are stopped and its Claude Code process closed |
| Everything else | Other sessions keep running |
| On `/fushi start` | The session resumes from its SDK session and session card; the interrupted turn isn't redone; queued messages are delivered in arrival order. A stopped session never started again closes like an idle one, its queued messages skipped |

On the console, `fushi sessions stop` and `fushi sessions start` (`sessions.stop` and `sessions.start`) are the same stop and start for one session. `fushi sessions kill` goes further: it closes the session for good, and its episode's next message starts a new one.

### Kill switch [M0]

The kill switch is a full stop of the whole persona, like Ctrl+C, not a mute. `fushi stop` on the console (`daemon.stop`), or `/fushi stop all` or Stop on the controls card in the owner's DM, sets a stop flag persisted in the registry, so it survives restarts, and stops everything at once. `fushi start`, or in the owner's DM `/fushi start all`, Start on the controls card or the Start button on the stop confirmation card, clears it. The controls card shows the stop and the time it began.

| On a stop | What happens |
|---|---|
| Running sessions | Interrupted at once: in-flight model calls are cancelled through the Agent SDK's interrupt, running tool commands, manifest calls and subagents are killed, partial replies are discarded. Job runs in progress are cut off, recorded as failed, and their held replies dropped |
| New work | None starts. Incoming chat messages pass the inbound checks and are recorded in the inbound queue, but no session starts and no model is called. No job or follow-up runs; slots due while stopped are skipped and not caught up |
| Replies waiting to be sent | Dropped, not held: a reply hours late in a group is worse than none |
| Approvals | Pending approvals are cancelled and their cards edited (Approvals) |
| Still goes out | Only `fushid`'s own messages to the owner's DM, which involve no model, and its ✅ on the owner's commands: the stopped and started confirmations, the controls card's edits, alerts such as login reminders and follow-ups skipped while stopped, approval cards and their edits, and the arrived-while-away list below. A local OS notification works as usual |
| Still works | Every console method and owner command, including listing, showing, stopping and killing sessions and setting secrets |

- **A start begins fresh.** Nothing interrupted is resumed and no skipped job slot catches up; jobs continue from their next slot, and the start message lists the runs skipped while stopped. Sessions stopped one by one before the kill switch stay stopped until the owner starts them. In the owner's DM the stop confirmation card is marked started, then come the started line, a fresh controls card, which retires the one before as at any start, and the arrived-while-away list, in that order. The card about to be replaced isn't edited in the meantime. When FUSHI is started on a limited start, these lines wait for the chat adapter's connection, and the fresh card follows all of them.
- **The arrived-while-away list:** messages that arrived while stopped, and those missed while `fushid` was down or disconnected that are older than the live window (Restart behaviour), are listed to the owner in the owner's DM: a count per chat, chats with alerts first, then one short numbered line per message (time, sender, the start of the text), alerts numbered first. FUSHI handles only the ones the owner picks with `/fushi handle`, decided again by the ACL and routed in the order they were sent as if they had just arrived; a `/fushi` command among them is skipped with "send it again", never run. Nothing is answered automatically, and the rest are skipped. The list is sent on start; messages read back at start while FUSHI isn't stopped are listed as soon as the read finishes. A list left unanswered for 24 hours, or still open at the next stop, is skipped.
- **A stop and a limited start are independent:** FUSHI can be stopped on a limited start, and a secret set while stopped connects the adapter, which then only records messages.

### If `fushid` itself is stuck

1. **The console first:** `fushi stop` works as long as `fushid` answers on its socket.
2. **Then the process:** `fushi shutdown`, or `launchctl bootout`, which unloads the LaunchAgent and asks for a clean shutdown, killing the process if it misses the deadline. Killing the process alone counts as a crash, so launchd would restart it. Nothing runs without `fushid`, and its sessions are its child processes.
3. **Last resort:** disable the bot app in the chat platform's developer console, so nothing can post as FUSHI from anywhere. The runbook has the steps.

## 15. Where it runs [M0]

What matters is the process model, not launchd: **one supervised, long-running `fushid` per persona that only makes outbound connections and opens no network port.** Chat platforms are reached over connections it opens (Lark's long connection); the `fushi` command and the desktop app use the local unix socket, which only the owner's OS user can open, never a TCP or WebSocket port.

### How other harnesses host their core

| Process model | Examples | Trade-off |
|---|---|---|
| Per-user OS service on the user's machine | OpenClaw installs one by default; Goose documents one as optional | Rare. Has the user's files, logins and network; goes down with the machine |
| A CLI or a child process of an app | Claude Code channels and Remote Control, Codex app-server, Goose desktop | Stops when the terminal or app closes |
| Cloud VM or container | Cursor, Devin, Codex cloud, Claude in Slack; Anthropic's Agent SDK hosting guidance assumes containers | Always on, but without the user's own files, logins and network |

Local hosting is chosen when the agent needs the user's own files, logins and tools, which is FUSHI's case. For work inside a company network, Anthropic's answer is runners on the organisation's own infrastructure, not a laptop service. OpenClaw is the warning: tens of thousands of internet-exposed instances, a WebSocket flaw that exposed tokens, and reported bans on work devices (Evidence).

### On the Mac: a LaunchAgent

| Supervisor | Verdict |
|---|---|
| launchd LaunchAgent with KeepAlive | Chosen: runs in the owner's login session, with the login keychain, VPN and local logins. `KeepAlive` restarts it only after an unsuccessful exit (`SuccessfulExit: false`), so a crash restarts it and a clean shutdown stays down; `ExitTimeOut` of about 20 seconds gives the shutdown time to finish |
| Started by the desktop app | Stops when the app quits |
| A CLI kept open in tmux, as Claude Code channels suggest | Fragile |
| A container on the Mac | Loses Keychain, local logins and VPN |

It stays a packaging detail: the same executable runs as a systemd service or in a container later (deployment targets).

| On the Mac | Rule |
|---|---|
| Install | `fushi install`, run by the owner at the terminal, shows the plist before writing it, takes over a hand-run `fushid` (shut down first), moves an old runtime home into `~/.fushi` once, never overwriting, and loads the agent; `fushi uninstall` removes it. One agent per persona, label `fushi.fushid.<persona>` |
| The plist | Node by a path that survives upgrades, running `~/.fushi/app/current/src/daemon/main.ts`; `RunAtLoad`; `KeepAlive` only after an unsuccessful exit; `ThrottleInterval` 30 s; `ExitTimeOut` 20 s; a fixed PATH and locale, umask 077, logs in `~/.fushi/logs/`. Never secrets or anything the owner tunes: those live in `~/.fushi/` and are read live |
| Live code | Version slots in `~/.fushi/app/<commit>/`, with `current` pointing at the live one, under the runtime home's write-deny |
| Deploy | `tools/deploy-live.sh <commit>`: back up the registry, fill a new slot and install its dependencies before stopping anything, switch, restart through a clean shutdown, wait up to 60 seconds for the adapter, and roll back on failure (the registry restored only when the new code changed its schema). It keeps 3 slots and 10 backups |
| Restart | `fushi restart`. Config changes never need one: they are read live. A restart is only for new code or a crash |
| Logs | `fushid` rotates its own log files at 10 MiB and keeps 5 (`logs.maxMiB`, `logs.keep`) |
| The `fushi` command | A small `/bin/sh` shim at `~/.local/bin/fushi`, write-denied to sessions; `fushi install` prints the PATH line for the owner's shell only when it is missing |
| Sessions' environment | Captured from the owner's login shell and filtered (Credentials & isolation); sessions' PATH from `process.path` in the config, else the shell's. A failed capture keeps the last good set and tells the owner once |
| Status | `fushi status` and `fushi doctor` say whether launchd runs it, its process ID and commit, and flag a second `fushid` |

### Clean shutdown [M0]

A shutdown ends the `fushid` process so that the next start picks up where it left off. It is not the kill switch, which keeps `fushid` running but idle. It starts with `fushi shutdown` or `fushi restart` on the console (`daemon.shutdown`), with `launchctl bootout gui/$UID/<label>`, or with SIGTERM or Ctrl+C. The whole shutdown has a hard deadline of 15 seconds, 10 of them for sessions, inside launchd's `ExitTimeOut`.

1. **Stop taking new work:** refuse new console requests, send connected clients a final `daemon.status` saying it is shutting down, edit the controls card, then close the chat connection.
2. **End running work, keep the sessions:** cancel in-flight model calls and kill running tool commands, then save each session's card and SDK session ID, so the sessions can resume after the next start. An interrupted turn isn't redone on its own; the session's next message continues with its context.
3. **Keep unsent replies:** they stay in the outbox and are sent after the next start only if they are still fresh (under an hour old, the chat platform's deduplication window), through the normal outbound path; idempotency keys prevent duplicates. Older ones are dropped and counted to the owner.
4. **Stop the scheduler:** a run cut off is failed; after the next start the newest missed slot of each job runs once if it is under 6 hours late (Jobs).
5. **Close cleanly:** flush and close the registry, write the audit row "shutdown by owner", remove the socket, and exit 0, so launchd leaves it down until `fushi restart`, a kickstart or the next login.

- **Past the deadline,** `fushid` logs what was still running and exits 70, so launchd treats it as a crash and restarts it. A second signal exits at once (130). A start refused for a bad config or secrets file exits 78; launchd retries every 30 seconds, with one notification an hour, so a fix is picked up with no owner step.
- **The kill switch survives a shutdown:** the stop flag, stopped sessions, approvals and the inbound queue are in the registry, so a FUSHI stopped before the shutdown comes back stopped.
- **Messages sent while it is down** are read back at the next start: the recent ones answered, the older ones listed to the owner (Restart behaviour).

### Restart behaviour [M0]

Lark doesn't reliably redeliver messages sent while nobody was connected: most are lost, and some come back as live events seconds later. So whatever was missed while `fushid` was down (a shutdown, a crash, a reboot) or disconnected (sleep, a network drop) is read back each time the chat adapter connects, and each message is judged by its own age: a recent one is answered as if it had just arrived, an older one waits for the owner.

| At start and after every reconnect | What happens |
|---|---|
| Which chats | Every allowlisted group except `post_only` ones, and the owner's DM too: the first owner message or notice there records the DM in the registry. Never a group that isn't allowlisted: the history read follows the same rule as the setup card |
| From where | The last message `fushid` handled in that chat: a cursor per chat in the registry, moved by every message it handles, live or read back. No further back than the look-back, 24 hours by default; up to the moment the adapter connected, after which messages arrive live |
| How many | The newest 200 per chat by default; the owner's summary says when older ones in the window weren't read |
| The checks | The same normalisation and inbound checks as a live message, each decision audited, and deduplicated by message ID against everything already handled, so a message seen live is never handled again |
| By age | A message sent within the live window (30 minutes, `routing.chatWindowMinutes`) before the connection came back is handled live: commands, routing and answers, oldest first per chat, with live messages waiting so the order holds. An older one goes to the arrived-while-away list, alerts first, where nothing reaches a session and no owner command runs until the owner picks it. A live redelivery from before the start or from during a drop is judged the same way when it arrives |
| The owner is told | The numbered list in the owner's DM, a count per chat with alerts first, and the chats whose history couldn't be read; `/fushi handle` picks. If the kill switch is on, everything waits for the list sent when the owner starts FUSHI. One audit row per read counts what was handled live and what was queued |

- **Configuration:** `backfill.lookBackHours` (default 24) and `backfill.maxMessagesPerChat` (default 200) in the persona config, `~/.fushi/personas/<persona>/config.yaml`.
- **Without the capability,** an adapter that can't read history loses what was sent while `fushid` was down, and `fushid` logs it.
- **After an update,** a session resumed in the new run is told on its first turn that tool rules may have changed (What a session reads).

### Sleep, secrets and liveness

- **The Mac sleeps as usual;** nothing keeps it awake. After a wake the Lark adapter reconnects within seconds instead of waiting for the platform SDK's slow retry: a 5-second watch notices a late tick (the Mac slept) and reconnects at once, replacing a connection the SDK still calls open after a sleep longer than a minute; while offline it checks every tick whether the platform answers and reconnects as soon as it does, otherwise backing off from 5 seconds to a minute. A replaced client is closed before a new one starts, so there are never two. Then the history read above catches up, and logins are re-checked. The routing model's warm-up is retried on every reconnect.
- **Secrets:** an owner-only file in M0; Keychain with a self-signed `fushid` from M1 (Secrets & signing).
- **Heartbeat** to an always-on watcher, so "offline" never looks like "no alerts".

### Secrets & signing [M0] [M1]

Secret storage sits behind an interface, so the store is configuration. What matters is who can read the secret.

| Stage | Store | Who can read it |
|---|---|---|
| [M0] | An owner-only file in `~/.fushi/secrets/` (folder `700`, file `600`), outside every repo | `fushid`, and any process running as the owner; the sandbox denies every session reading the folder |
| [M1] | A Keychain entry limited to a self-signed `fushid` | Only `fushid` |
| [Later] | On a server: systemd credentials or a secret manager | The service's account |

- **No secret yet → limited start.** Until the bot secret exists, `fushid` starts with only the console socket and no chat adapter, so `fushi secret set <NAME>` works through the socket. It reads the value with echo off from the terminal, or one line from a pipe; a value given as an argument is refused and nothing is stored; `daemon.status` reports the limited start. Once the secret is set, `fushid` starts the chat adapter: `secrets.set` returns as soon as the secret is stored, and the adapter connecting (or failing) is reported by `daemon.status` events. A limited start (a secret missing) and an adapter that is disconnected or failing (the secret exists) are separate states.
- **Never in a session's environment.** `fushid` reads secrets at start and strips them from the environment of every session it starts. A secret never goes into the service definition as an environment variable, because every child process would inherit it.
- **Backups:** the M0 file is plain text on disk (FileVault encrypts the disk). Keep `~/.fushi/secrets/` out of any unencrypted backup.
- **Why not Keychain in M0:** a plain Keychain entry protects no better than the file until `fushid` is a signed executable.

**How Keychain works.** Each secret is an encrypted entry in the login keychain, which stays unlocked while the owner is logged in, including while the screen is locked. Each entry keeps a list of programs allowed to read it without asking; any other program triggers a prompt (Deny, Allow, Always Allow). The list identifies programs by their executable, so allowing `node` would let any Node script read the secret.

**Signing `fushid`** [M1]

1. **One executable:** bundle `fushid` into a single binary (Bun's compile, or Node's single-executable feature), so the program macOS sees is `fushid`, not `node`.
2. **A self-signed code-signing certificate:** free, and a stable identity, so Keychain access survives rebuilds. Ad-hoc signing changes with every build, so the prompt would return each time.
3. **Limit the entry** to that code identity, and check the signature with `codesign --verify`.

Developer ID signing and notarization are needed only if anyone distributes prebuilt binaries. Building from source doesn't need them (External).

## 16. Owner app [M0] [M1]

`fushid` stays a background service under launchd. Every owner tool is a client of it over one versioned local protocol: requests plus a stream of events, on a unix socket that only the owner's OS user can open (Console protocol). The protocol is the real product; clients are thin.

| Stage | How the owner sees and steers sessions |
|---|---|
| [M0] | **The Lark DM plus the `fushi` command.** Approvals arrive as cards in the owner's DM, and a local notification points to `fushi approvals` when Lark is down. Owner commands in the DM cover the groups and the ACL, stopping and starting (one session, a chat, or all of FUSHI), "what's running?", the arrived-while-away list, topics, coding sessions, memory, people notes, jobs and logins, stickers, the voice and the environment; `/fushi stop` also works in any other chat. The command shows status, lists sessions (ID, chat name, state and label; a session named by an ID prefix or words from its label), shows or follows one live, stops, starts or kills a session, manages jobs and memory, lists what is pending with `fushi approvals` and decides it, stops and starts FUSHI (the kill switch), shuts `fushid` down or restarts it cleanly, installs or removes the LaunchAgent, lists the environment's names, runs `doctor` and sets secrets; `help` and `--version` too. Wherever it takes a chat, a handle or a unique part of the name works. There is no chatting through the console in M0. It is built only on the protocol, never on `fushid`'s internals, so the app reuses it unchanged. |
| [M1] | **A minimal desktop app in Electron** as the second client, once group sessions, topics and jobs run side by side: sessions, a conversation view, an approvals inbox, jobs, take over. |
| [Later] | **Phone and other devices,** only if Lark on the phone proves insufficient for approvals and status away from the Mac. That needs device pairing and remote access, and would be the point to consider Flutter. |

*Diagram:* The fushi command in M0 and the Electron desktop app in M1 are both clients of fushid over one versioned local protocol on a unix socket that only the owner's OS user can open. Requests enter fushid's console adapter, which feeds the same allowlist, routing, audit, approvals and reply checks as the Lark adapter, and from there the sessions. The app bundle carries the signed fushid and installs its LaunchAgent; quitting the app leaves fushid running. Take over pauses an owner session and resumes it in Terminal or Orca.

*The `fushi` command and, from M1, the desktop app are clients of the same local protocol, and everything they send passes the same allowlist, routing, audit, approvals and reply checks as Lark. Lark stays the main channel. The app adds no permissions; all enforcement stays in `fushid`. Take over works on owner sessions only; a group session can only be promoted into a new owner session.*

### Owner commands [M0]

`fushid` parses these itself, only from the owner's verified messages, and never passes them to a session or the model; they and their answers never reach a transcript, `chat_history` or a quote chain. They work only in the owner's DM, except `/fushi stop`, which works in any allowlisted chat, whatever its mode, because it only takes power away (Stopping), and the owner's `/fushi help`, `/fushi person …` and `/fushi allow …` (for that group), which are answered in the DM with a ✅ on the command. Each one, and each card click, is audited; the same text from anyone else, or from an alert source, is ordinary input. `/fushi` or `/fushi help [<command>]` lists them by group with an example each; an unknown one gets "Unknown command `x`. Did you mean `/fushi y`? `/fushi help` lists them." A `<chat>` is a number from the last `/fushi groups`, a quoted unique part of its name, its handle or its ID; a `<person>` may be an @mention, resolved by the mention's ID, never its name.

| In the owner's DM | On the console | Does |
|---|---|---|
| `/fushi allow <chat> everyone\|<person>…`, `/fushi ignore <chat>`, `/fushi alert-source [add\|remove …]`, `/fushi mode <chat> mention\|active\|post_only`, `/fushi kind <chat> team\|oncall`, `/fushi name <chat> <handle>` | Edit the ACL file at the terminal | Changes the allowlist, whom a group answers (`/fushi allow` alone sends a card with a picker of the group's members), the alert-source list (offering the bots seen posting there), or a group's mode, kind or handle; hot reload |
| The setup card in the DM: Allow as oncall · Allow as team · Ignore · Leave group | Edit the ACL file at the terminal | Sent when FUSHI is added to a group, one summary card for three or more; allows the group with a kind and handle, leaves it unmonitored, or leaves it (Adding FUSHI to a group) |
| `/fushi groups [<n>]` | none | Lists every group FUSHI is in with its status (allowed with kind and mode, ignored, undecided) and sends the setup card again for any of them |
| `/fushi stop` as a reply, or the Stop button on a progress card; `/fushi stop` alone (any chat); `/fushi stop <n\|label>` | `fushi sessions stop`, `fushi sessions start` | Stops one session, or every session in that chat; `/fushi start` as a reply or `/fushi start <n\|label>` in the DM resumes one (Stopping) |
| `/fushi stop all` or Stop on the controls card; `/fushi start all`, Start on the controls card or the Start button on the stop confirmation card | `fushi stop`, `fushi start` | The kill switch: a full stop that interrupts running sessions, starts no new work and drops waiting replies; start begins fresh. Both work while stopped |
| `/fushi handle <numbers>\|all\|none`, or bare to see the list | none; `fushi start` prints the counts per chat | Picks which messages of the arrived-while-away list FUSHI handles; the rest are skipped |
| "what's running?" or `/fushi running` | `fushi sessions`, `fushi sessions show [--follow]` | A numbered list of sessions with a short label, their chat, topic and state (working, waiting for you, warm, stopped), answered from the registry |
| `/fushi topics [archived\|<n> [all]]`; plain lines such as `merge T3 and T7`, `T3 was caused by T5`, `archive T3` | none | Lists and shows topics; merges, relations and the lifecycle (Topics) |
| `/fushi coding [<n>]`, `close`, `keep`, `mr`, `done` | none yet | Open and queued coding sessions; close, keep, record an MR by hand, mark done (Handoff to coding) |
| `/fushi jobs [list\|show\|pause\|resume\|delete\|run\|edit <n\|id>]`; `/fushi login [<id>]` | `fushi jobs …`; `logins.list`, `logins.record` | Jobs and follow-ups; an edit is asked for in words. Records a tool login, whose lifetime starts the reminders |
| `/fushi memory list\|show\|forget` | `fushi memory list\|show\|forget` | Persona and repo memory; every forget is audited with its diff |
| `/fushi people`, `/fushi person <person> [role\|team\|note …]`, `/fushi people undo` | none | The owner's people notes, each change audited and undoable |
| The card in the DM | `fushi approvals`, `fushi approvals decide` | Approvals, with the same `approvalId` and `actionHash` |
| `/fushi saved <minutes>` | none | Logs time saved on the current topic for the success checks |
| `/fushi voice on\|off`, `/fushi stickers on\|off`, `/fushi sticker` as a reply to a sticker | Edit the persona config at the terminal | Plain replies with `ack` reactions only, or no stickers (Voice); a sticker's label card |
| `/fushi env` | `fushi env` | The names in each profile's environment, and the names dropped and why; never a value |
| `/fushi`, `/fushi help [<command>]` | `fushi help` | The commands by group, one example each, or one command's detail |
| [M1] "learn from incident X" | [M1] `fushi learn <topic>` | Learning from an incident |

- **The controls card,** the owner's DM's top notice, is posted fresh at every start, a start after the kill switch included, sent to the owner by the ID in `acl.yaml`; the owner doesn't have to write to FUSHI first. Every other notice to the owner (the stopped confirmation, the arrived-while-away list, approval cards) goes the same way while the DM isn't known yet. The card shows FUSHI's state, with how many sessions are working, waiting for the owner and warm, and carries Stop (the kill switch) or Start (the same as `/fushi start all`), edited in place as the state changes; the one before is retired (Stopping). There is no bot menu, which everyone who opens a chat with the bot would see; only the owner sees the card. Only the owner's verified click counts; anyone else's is ignored and audited, and repeated clicks from someone else are told to the owner once. The kill switch's confirmation card in the DM carries a Start button that does the same.

### Console protocol [M0]

Version 1 of the console protocol is what the `fushi` command speaks in M0 and what the desktop app reuses in M1.

| Part | Rule |
|---|---|
| Transport | A unix domain socket at `~/.fushi/run/fushid.sock`. Its folder is mode 0700 and the socket 0600, so file permissions keep every other OS user out. Node has no peer-credential API, so `fushid` can't ask the kernel who connected; the permissions are the check. Every session's sandbox denies `~/.fushi/run/`, so sessions, which run as the owner's user, can't connect either. |
| Framing | Newline-delimited JSON, one message per line, at most 1 MiB per message. A longer line is refused with `too_large` and skipped. |
| Handshake | The client sends `hello {client, clientVersion, protocolVersions}` within 5 seconds of connecting. The server answers `welcome {protocolVersion, serverVersion, methods, events}` with the highest common version, or `version_unsupported` with the versions it speaks, and closes. A request before `hello` is refused. At most 16 connections at once; there is no idle timeout after `hello`. |
| Compatibility | Within a major version, changes are additive only. Clients ignore unknown fields in responses and events, and skip unknown events. The server is strict on requests and rejects unknown params. A new value in an existing enum counts as a breaking change. |
| Requests | `{type: request, id, method, params}`, with `id` unique per connection. Every response is one message: work that goes on (a turn, an approved action, an adapter connecting) is reported by events. |
| Idempotency | Methods that change state also carry an `idempotencyKey`: a repeat returns the original result, the same key with other params is a `conflict`. Keys are kept in the registry for 24 hours, written in the same transaction as the change, with a keyed hash of the method and params whose key is generated once and persisted in the registry, so retries stay safe across restarts. Failed results (`internal`, `unavailable`) are never replayed: a retry runs again. |
| Lists | List methods take `limit` and `cursor` and return `nextCursor` while more remain, so no result passes 1 MiB. |
| Method table | One table maps each method to its params schema and result schema, and the request and result types are derived from it. |
| Errors | `bad_request`, `not_found`, `forbidden`, `conflict`, `unavailable`, `version_unsupported`, `too_large`, `internal`; each with a `message` and a `retryable` flag. |
| Events | `{type: event, seq, at, event, data}`, subscribed by topic: `sessions`, `session:<id>`, `approvals`, `jobs`, `daemon`. Durable events carry `seq`, which rises monotonically per daemon and is written to the registry in the same transaction as the change, so it survives restarts. `events.subscribe` with `sinceSeq` replays from the last 10,000 events; a `sinceSeq` older than that or ahead of the latest returns `conflict` with the oldest and latest `seq`, and the client starts over with `sessions.show`. |
| Streaming | A session's output arrives as events. `session.message` carries each complete transcript entry; it is durable and replayed. `session.delta` carries partial reply text as it is written, coalesced to about every 100 ms or each sentence; it is live only, has no `seq` and is never replayed, so after a reconnect the client calls `sessions.show` for the text in progress. |
| Slow clients | Each connection's queue is capped (1,000 events or 1 MiB, live deltas dropped first). At the cap `fushid` closes the connection with the last `seq` sent; the client reconnects and resubscribes with `sinceSeq`. |
| Daemon states | `daemon.status` reports three separate things: a limited start (an adapter's secret is missing), each adapter's connection (connected, disconnected, or failing with a reason) and the kill switch (stopped, by whom, since when), with how many messages wait in the arrived-while-away list; also the process ID, whether launchd runs it, its commit, and the packs loaded and refused. `shutting_down` announces a clean shutdown. Each session reports its `status`, whether its process is warm, and its `turn`: idle, thinking (background work included), waiting for an approval, or finished. Sessions, approvals and the arrived-while-away list carry the chat's name for display. |

| M0 method | Params | Changes state |
|---|---|---|
| `daemon.status` | none; the result includes whether the start is limited, each adapter's connection and whether FUSHI is stopped | no |
| `daemon.stop`, `daemon.start` | none; `stop` returns what it interrupted, killed, dropped and cancelled, `start` the counts per chat of the arrived-while-away list | yes |
| `daemon.shutdown` | none; returns its deadline before the shutdown begins, and the last `daemon.status` says it is shutting down (Clean shutdown); the same key after the restart shuts nothing down | yes |
| `daemon.env` | none; names only: the shell, when it was captured, the last error, the names each profile gets, the names dropped and why | no |
| `inbound.list` | optional `reason` (arrived while stopped, sent while down, or waiting for a busy or stopped session), `limit`, `cursor`; oldest first, the arrived-while-away ones numbered for the owner to pick, alerts first | no |
| `sessions.list` | optional `chatId`, `profile`, `status`, `limit`, `cursor` | no |
| `sessions.show` | `sessionId`, optional `transcriptLimit`; turns, the goal line, the last reply's excerpt, what it waits on, and each tool entry's sanitised step | no |
| `sessions.stop`, `sessions.start`, `sessions.kill` | `sessionId`; `stop` returns what it interrupted, killed, dropped and cancelled (Stopping), `kill` closes the session for good | yes |
| `jobs.list` | optional `limit`, `cursor` | no |
| `jobs.pause`, `jobs.resume`, `jobs.delete`, `jobs.run` | `jobId`; `run` for timed jobs only | yes |
| `logins.list`, `logins.record` | `record` takes a tool's ID: a login just done, which starts its lifetime | `record` |
| `approvals.list` | optional `status`, `kind`, `approvalId`, `limit`, `cursor` | no |
| `approvals.decide` | `approvalId`, `actionHash` (sha256 of the exact recorded action), `decision` approve or deny | yes |
| `memory.list`, `memory.show` | optional `scope` (persona, or a repo id); `list` takes `limit` and `cursor`, `show` a `factId` | no |
| `memory.forget` | `scope`, `factId` | yes |
| `secrets.set` | `name`, `value`; the value is never echoed, logged or stored with the idempotency key; returns once the secret is stored | yes |
| `chats.list` | none; the served chats with names and handles, so clients can name chats as the DM does | no |
| `events.subscribe` | `topics`, optional `sinceSeq` | no |
| `events.unsubscribe` | optional `topics` | no |

**M0 events:** `session.updated`, `session.message`, `session.delta` (live), `approval.requested`, `approval.resolved`, `approval.ran`, `job.updated`, `job.ran`, `daemon.status`. There is no chatting through the console in M0.

**[M1 box start]**

### The desktop app

| Screen | What you can do |
|---|---|
| Sessions | Grouped by chat and profile, one per episode, each with its topic, status, cost and integrity |
| Conversation view | Transcript, tool calls and results, its profile and subagents; a composer that sends into that session |
| Approvals inbox | Every pending approval, mirrored as actionable notifications |
| Jobs | List, pause, edit, delete or run a job now; run history |
| Take over | Pause an owner session and resume it in Terminal or Orca |

- **Native:** tray or menu bar (running sessions, approvals badge, whether `fushid` is alive), actionable notifications, Electron's built-in Touch ID on macOS before risky approvals, a global shortcut for a quick message to a chosen session.
- **Packaging:** the app bundle includes the signed `fushid` and installs its LaunchAgent on first run; updating the app updates both, and the protocol version covers a brief mismatch. Quitting the app doesn't stop FUSHI.
- **Signing:** the app and `fushid` are signed with the owner's self-signed certificate, which also makes `fushid` the code identity the Keychain entry is limited to (Secrets & signing). Developer ID signing and notarization are needed only if prebuilt binaries are ever distributed.
- **Take over:** `fushid` pauses the session so nothing writes to it twice, opens `claude --resume` for it in Terminal or Orca, and takes it back when you exit. Inside the terminal you are outside `fushid`'s checks, so this works on owner sessions only; a group session is promoted into a new owner session seeded from it, still counted as outside content.
- **Rules:** sending into a group session never raises its profile; session content stays on your devices, never hosted on claude.ai; every app action is audited like a Lark message.
- [Later] extra screens as needs appear: topics, grants and ACL, audit search, skills review.

### Framework

| Option | Verdict | Why |
|---|---|---|
| Electron | chosen | Touch ID on macOS, tray and notifications with buttons are built in; TypeScript like `fushid`; size and memory don't matter for a personal tool |
| Tauri | not chosen | Small and light, but desktop Touch ID needs custom native code and Rust is new here |
| Wails | not chosen | Go for the native side, but a smaller community and weaker native integrations |
| SwiftUI | not chosen | Best macOS experience, but macOS only |
| Flutter | only for a phone app | Worth it only if the phone stage happens |

The protocol's types are derived from its schema, so sharing a language with `fushid` isn't a factor in this choice.

**[M1 box end]**

## 17. Personas [Later]

The harness is meant to host several personas. Each would have its **own memory, own Lark identity (its own Lark app), own worktrees, own sessions, registry and audit log**. Personas are split by audience, trust and identity, never by task style: coding is a session profile and drafting a skill inside a persona. A persona is its `fushid` and its config; it has no main session. Code is not per persona: one code source per repo is shared by all.

[M0] runs one persona, `fushi`, and only keeps the persona ID in every path (`~/.fushi/personas/fushi/`, worktree and branch names) so a second one needs no migration. Everything else in this section comes when a second persona has a real reason to exist.

*Diagram:* Later: two personas run as separate fushid processes, each with its own Lark app, memory, registry, audit and many sessions, one per episode. They share only the knowledge library, read-only to both and filtered to each persona's subscribed collections, and a local request queue through fushid that carries one structured request and exactly one response, checked against the receiver's ACL and a hop limit of 2. Their coding sessions each work in their own tree made from FUSHI's one clone of the repo, which all personas share; each persona's branches carry its own prefix, and fushid gives every tree a branch name nothing else holds.

*Later design. Isolation comes from separate OS processes, not code discipline, and covers memory, identity, sessions and credentials, not code. The shared pieces are the knowledge library (each persona reads only the collections it subscribes to), a local request queue that carries one structured request and one response (never memory, never chat), and one code source per repo, FUSHI's own clone, from which each coding session gets its own tree, on a branch under its persona's prefix that nothing else holds.*

| Aspect | Rule | Stage |
|---|---|---|
| Paths | The persona ID is part of every path, worktree and branch name | [M0] |
| People | Internal IDs; the Lark adapter maps them from Lark's `union_id`, which is stable across one developer's apps, so personas share one list of people | [M0] |
| Code | One code source per repo, FUSHI's clone at `~/.fushi/repos/<id>`, shared by all personas; worktrees at `~/.fushi/worktrees/<id>/<persona>-<subject>`; no per-persona clones | [M0] |
| Knowledge | Packs installed once per installation; each persona reads only the packs its config lists, and later subscribes to collections; reads filtered by class and audience, so sharing never widens access; persona guidance and memory stay per persona | [Later] |
| Process | `fushid --persona <name>`, one launchd job each; loads only its own bot secret; independent restarts | [Later] |
| Group ownership | At most one persona is `active` per group (checked at startup); an @mention decides who answers; other personas' bot messages are dropped | [Later] |
| Requests between personas | Structured requests through `fushid`'s local queue, one response each (below) | [Later] |
| Internal tools | Separate Lark identities don't separate internal access, so the typed-tool credential rules apply per persona | [Later] |
| New persona test | Needs a different identity, memory and audience that the profiles and tiers can't cover; Lark app setup is a deliberate brake | [Later] |

### Between personas [Later]

Personas never chat with each other. One persona asks another for work only through a structured request, and gets exactly one response.

- **No chatting:** bot messages in chats are dropped, so personas can't talk through a group.
- **A request** carries a task, the expected result, a deadline and a budget, and goes through `fushid`'s local queue. It gets exactly one response; the receiver may ask at most one clarifying question first.
- **Accept lists:** each persona's ACL lists which personas it accepts requests from, and for what.
- **A colleague, never the owner:** the receiver treats the requesting persona like a colleague, filters its result to the requester's audience, and sends any risky action to its own owner for approval.
- **No loops or floods:** hop limit 2, a cycle check on the request chain, per-pair rate limits, a per-request budget, duplicates dropped, and no automatic forwarding.
- **Every request ends** answered, failed or expired.
- **Facts move through shared records,** the topic log and knowledge-library proposals the owner reviews, never from one persona's memory to another's. A response counts as outside content for the receiver.
- **Visible and stoppable:** every request is audited and shown in the app, and one action pauses all traffic between personas.

## 18. Evidence from practice

How the session, topic, routing, data-label and hosting design follows or departs from published practice. Where practice is still emerging, the design keeps the mechanism minimal and measures it in M0.

| Part | Standing in practice | What the sources say | How the design responds |
|---|---|---|---|
| One session per chat | Established | OpenAI Agents SDK sessions, LangGraph threads and Teams bot state all key context to one conversation; M365 Copilot replies follow the chat's sensitivity label. The OpenAI docs warn that a session ID does not authorise the audience. | Chat-bound sessions, plus a membership check before every send (M0) |
| Shared state outside the context | Pieces established; the combination is new | Anthropic recommends structured notes and just-in-time references, and its long-running harness keeps a progress file; LangGraph has a cross-thread store and Letta shared memory blocks. Nobody combines per-entry data labels, audience-filtered reads and notifications. Cognition warns that decisions spread across agents conflict; Anthropic finds shared-context tasks a poor fit for multi-agent systems; incident.io centres each incident on one channel. | Topics only when a subject truly spans chats, created only by `fushid` from keys two chats share or on the owner's word; append-only, pulled on demand; merges as redirects, typed relations only from the owner; people make decisions; one main chat per incident preferred |
| Routing inside a chat | Emerging (research) | 2025 papers disentangle chat threads with LLMs; no harness guidance recommends it. Platform threads are the only signal with no errors. | Certain signals first; casual chat by default; the model only within one chat and only for context-dependent messages, asking in plain text when two or more lines of work fit; a model failure is chat, never a question |
| Information-flow control | Emerging (research plus one production example) | Microsoft's FIDES labels tool results and blocks egress unless every recipient may read the data; M365 Copilot inherits the most restrictive label. Strict labelling cost FIDES up to 24.5% task completion (o3, o4-mini) and up to 40% for a basic planner (gpt-4o); FIDES avoids human prompts because of confirmation fatigue and social engineering, and enforces on tool calls, not the final text. Willison's lethal trifecta and Meta's Rule of Two add integrity to confidentiality. | M0 avoids session labels altogether: group sessions can't fetch user-level data, topic entries are just group-safe or owner-only, and every reply passes code checks on the final text. M1 adds coarse labels per source class and chat, enforced on the final reply as well as tool calls. An integrity rule covers tainted sessions; human prompts stay rare (the owner's instruction is the release) |
| Hosting the core | A per-user OS service is rare | Only OpenClaw installs a launchd, systemd or Windows service by default; Goose documents one as optional. Claude Code channels and Remote Control, Codex app-server and Goose desktop run as a CLI or app child; Cursor, Devin, Codex cloud and Claude in Slack run in vendor VMs or containers, and Anthropic's Agent SDK hosting guidance assumes containers. Local is chosen when the agent needs the user's own files and logins; for in-network work Anthropic points to org-owned runners. OpenClaw: 28k–40k internet-exposed instances in early-2026 scans (secondary reporting), CVE-2026-25253 (a WebSocket hijack exposing tokens), reported bans on work devices (Kakao, Naver, Karrot; Meta reported). | One supervised process, outbound-only, no network port; a LaunchAgent on the Mac as a packaging detail, portable to systemd or a container; resumable after sleep |

### Sources

Opened and read:

- Anthropic, [Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), 2025-09-29
- Anthropic, [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system), 2025-06
- Anthropic, [Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents), 2025-11-26
- Cognition, [Don't Build Multi-Agents](https://cognition.com/blog/dont-build-multi-agents), 2025-06-12
- OpenAI Agents SDK docs, [Sessions](https://openai.github.io/openai-agents-python/sessions/)
- Costa et al., Microsoft, [Securing AI Agents with Information-Flow Control (FIDES)](https://arxiv.org/html/2505.23643v2), 2025
- Simon Willison, [The lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/), 2025-06-16
- Microsoft Learn, [Secure and govern M365 Copilot agents](https://learn.microsoft.com/en-us/purview/deploymentmodels/depmod-sc-agents-step3), 2026-03-31
- Slack docs, [Agent context management](https://docs.slack.dev/ai/agent-context-management)
- OpenClaw docs, [Gateway](https://docs.openclaw.ai/gateway)
- Claude docs, [Hosting the Agent SDK](https://code.claude.com/docs/en/agent-sdk/hosting)
- Claude Code docs, [Channels](https://code.claude.com/docs/en/channels)
- Claude Code docs, [Remote Control](https://code.claude.com/docs/en/remote-control)
- Claude Code docs, [Claude in Slack](https://code.claude.com/docs/en/slack)
- OpenAI, [Codex app-server](https://learn.chatgpt.com/docs/app-server)
- Goose docs, [Remote Goose server](https://goose-docs.ai/docs/guides/remote-goose-server)

Seen in search results only:

- Debenedetti et al., [Defeating Prompt Injections by Design (CaMeL)](https://arxiv.org/abs/2503.18813), 2025-03
- LangChain, [LangGraph stores](https://docs.langchain.com/oss/python/langgraph/stores.md)
- Letta, [Shared memory blocks](https://docs.letta.com/guides/agents/shared-memory-blocks)
- Anthropic, [Memory tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)
- incident.io, [How it feels to run an incident with AI SRE](https://incident.io/blog/how-it-feels-to-run-an-incident-with-ai-sre), 2026-04
- CASCON 2025, [Revisiting Thread Disentanglement in Technical Chat with Fine-Tuned LLMs and Graph-Based Clustering](https://conf.researchr.org/details/cascon-2025/technical-papers-track/38/Revisiting-Thread-Disentanglement-in-Technical-Chat-with-Fine-Tuned-LLMs-and-Graph-Ba)
- Slack docs, [Using Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode)
- Cursor help, [Background agents](https://cursor.com/help/ai-features/background-agents)
- OpenAI, [Codex cloud environments](https://developers.openai.com/codex/cloud/environments)

## 19. Milestones

**M0 status, 2026-11-15:** built offline and tested against fakes, with live checks under way: everything marked [built] below. The LaunchAgent waits for the owner to install it, and the first live session for the owner's one-time login into FUSHI's own Claude Code config. Still to build, in order: the in-house pack with the skills redesign, the agent-runtime boundary, the eval suite, then usage metrics and the weekly report; then the two weeks of real use that the success checks measure. After M0, a structural cleanup with no change in behaviour splits the files that grew too large.

**Before code**

- Live test: the message-received event arrives over Lark's long connection [built]
- Each internal tool's refresh lifetime: recorded with `/fushi login` once the owner logs in

**Useful in DM and groups**

- `fushid`: Lark adapter, allowlist ACL, session per chat, routing with chat by default [built]
- Owner, group and coding profiles; fixed group profile; `post_only` groups [built]
- Agent-runtime boundary: the core imports no agent SDK; the Claude Agent SDK runs behind a runtime port whose tool hook blocks every call and fails closed (checked against the Codex and Cursor SDKs first) [next]
- Manifest runner in its own sandbox; generic `git` and `knowledge` packs; packs loaded at start with their policy [built]; an in-house pack with a few manifests (metrics, log patterns, deployed version), with the skills redesign [next]
- Overlap check, membership check before each send, DM→group checks, outbox [built]
- The guard and risk classifier; approval cards decided in the owner's DM or the console; network allowlists with one-tap host approval; audit log, scheduler, one sqlite registry [built]
- Topics with kinds, relations and a lifecycle; session card [built]
- Coding sessions from approved briefs in monorepo worktrees → draft MR [built]
- Persona memory with forget, undo and tidy; FUSHI's repo memory; people notes; all audited with diffs [built]
- Owner DM commands; stopping one session, a chat or all of FUSHI; persisted kill switch; clean shutdown [built]
- Alert-source list in the ACL [built]
- Message composition and forms on the reply path; progress cards for long work; voice seed, style memories, context dial [built]
- Reading chat content: quote chains, chat history, forwarded histories, cards, images (attached or opened on demand), stickers (key frames, described once, real people labelled by the owner), names from group member lists [built]
- Reconnect within seconds after sleep; missed messages judged by age [built]
- Persona folder; owner-only secrets file; limited start without it [built]
- Repo registry, worktree lifecycle, scratch folders, disk guard [built]
- Knowledge library with an index and one knowledge skill; classes, audiences and privileged-read marks [built]
- Jobs at any frequency with a cost line, follow-ups, login reminders [built]
- `fushi` command on the console protocol [built]
- LaunchAgent, deploy script with rollback, log rotation, the owner's shell environment; runbook [built]
- Usage metrics, reaction ratings, weekly report [next]
- ~20 replayed incidents graded for correctness, violations, routing and tone [next]

**Per-person permissions**

- Tiers, audience groups, partners, colleague DMs
- Entitlement sources, incident grants, oncall user-level lookups by DM
- Full data labels and sink control
- AI code reviewer, partner snippets
- Teammates link chats; their private DM sessions
- `fushi packs sync` (skills, manifests, knowledge), hash checks, guidance-only variants
- Learning from a resolved incident: knowledge-doc and memory drafts the owner accepts
- Teammate job requests
- Paging behind the oncall schedule and an owner card
- Electron desktop app; self-signed `fushid`; Keychain as the secret store
- Internal threat model
- Video and voice messages: key frames picked by motion, local speech-to-text
- FUSHI's own clone of each registered repo, with coding worktrees made from it [built]

**External**

- Starts after M1 proves useful
- Second chat adapter (likely Slack) and adapter contract tests
- Second agent runtime (Codex or Cursor) and runtime contract tests
- Setup flow: persona, chat platform, owner-only ACL, secret, self-check
- Safe defaults verified: owner only until others are added; outbound and local socket only; no telemetry; approval for every outward action
- Build from tagged source: signed git tags, committed lockfile, pinned install, dependency audit in CI, few dependencies
- Optional `make sign` for local Keychain isolation; `fushi doctor` self-check
- Build instructions for macOS and Linux
- Public threat model, vulnerability reporting
- Reviewed, pinned plugins (fixed version and hash), no marketplace
- Versioned config and protocol, with migrations
- Docs: setup, security model, writing an adapter or a pack
- Release only after a security review

**Later, if needed**

- `elevate`, second factor
- Separate OS user, model proxy, secret broker
- Watches on incoming chat messages
- Multi-persona processes, structured requests between personas, knowledge subscriptions
- Quotas, aggregation limits, minimum group sizes
- Phone app, remote devices
- Promoting action types to autonomous; cost caps

M0's success checks and its "Not in M0" list are in Part A. Also tracked: response latency and acknowledgement; Lark bot approval, rate and message-size limits. The External stage is for other people and platforms; it starts only after M1 has proved FUSHI useful to its owner.

## 20. Open questions

Answered while building M0, and closed: the message-received event arrives over the long connection; reply and quote events carry their parent and root; Lark's member lookup supports the membership check (its member list leaves bots out, so only their count is known); `autoMemoryDirectory` is a settings key passed per coding session; edits notify nobody, so replies are never streamed by editing; a bot can send a sticker it saw by its reference; the controls card is a top notice, not a pin; the SDK has no option for clearing stale tool results; personal reminders are follow-ups.

| Question | Why it matters | Needed by |
|---|---|---|
| How long does each internal tool's login last before a full login is needed? (Refresh works unattended; a full login needs a person.) Recorded in the persona config with the owner's first `/fushi login` | When `fushid` reminds the owner, so a login never lapses during an incident | [M0] |
| Do the sandbox's network rules hold live: the agent sandbox's host allowlist and violation report, git over SSH, Kerberos, a company CLI through the proxy, and the runner's `sandbox-exec` profile on the macOS version in use? | The outbound gate and the floor depend on it; checked once on the Mac before relying on them | [M0] |
| Is there a reliable source for service + region + time → deployed commit? | Debugging reads the deployed code, not master | [M0] |
| Does Lark support threads in one-to-one chats? | Threads would separate episodes in DMs with no routing guess | [M0] |
| Does Lark's message list name a bot sender (an alerting bot) by the same ID as its live events? | Alerts read back must match the alert-source list | [M0] |
| Do reaction events on the bot's own messages arrive over the long connection? | The owner's 👍/👎 ratings for the success checks, and style memories | [M0] |
| Do messages from other bots (alerting and CI bots) in a group reach the bot over the long connection? | The alert-source list and alert triage in `active` groups | [M0] |
| Does the session-start hook fire with source `compact` in SDK-hosted sessions, and does Claude Code honour a hook timeout of 24 hours and a fail-closed hook? | Surviving compaction; approvals that wait for the owner | [M0] |
| How long does the routing model step take live, with a warmed-up process? | Whether routing ever feels slow | [M0] |
| Does the local notification from `osascript` show when `fushid` runs as a LaunchAgent? | Approvals when Lark is down | [M0] |
| Where an incident's severity comes from: the alert's text, the incident record, or the topic | The context dial's serious setting outside oncall groups | [M0] |
| Bun compile or Node's single-executable feature for the signed `fushid`, and does the SDK's bundled Claude Code binary work from inside it? | Keychain isolation in M1 depends on a single signed executable | [M1] |
| Lark visible-only-to-asker cards in groups | Oncall visibility rule | [M1] |
| Can the work-tracking tool's roles identify PM and QA on the team's product area? | Proposing partners automatically | [M1] |
| Can the Agent SDK load a chosen skills directory per session (setting sources or plugins)? | How skills selected per session kind reach sessions | [M1] |
| What the company's identity or agent platforms (and MCP) support: delegated (on-behalf-of) access, or a scoped read-only FUSHI identity? | Decides whose credentials back the typed tools | [Later] |
| Which second platform first, and do its outbound modes give threads, quote-replies and membership lookup? | The second adapter proves the layer boundaries | [External] |
| Can a `reference-transaction` hook tell FUSHI's git processes from the owner's? | The branch-prefix guard rail | [Later] |

## 21. Decision log

| Decision | Source | Status |
|---|---|---|
| Scope: coding, debugging, oncall handling and initiating oncall | (user) | settled |
| ACL for who gets replies and which groups are monitored | (user) | settled |
| Own memory | (user) | settled |
| Platform-agnostic core | (user) | settled |
| Session routing so contexts don't interrupt each other | (user) | settled |
| Threads aren't always used in groups; routing must work in the main chat | (user) | settled |
| Several chats can discuss one subject, and chats can be related | (user) | settled |
| Route naturally in text; when several episodes fit, ask in plain text (no buttons) | (user) | settled |
| The owner's instruction is the release when posting from the DM to a group; no extra confirmation and no approval budget | (user) | settled |
| Keep relationships between topics minimal | (user) | settled |
| Check the session and topic design against published practice | (user) | done; see Evidence |
| Multiple personas, each with own memory, identity, worktrees, sessions | (user) | settled; built later |
| Owner may do anything; colleagues restricted; non-team excluded | (user) | settled |
| Protect confidential user data from insiders | (user) | settled |
| Oncall members may see user-level detail for debugging | (user) | settled; arrives in M1 |
| Enforce deterministically, not by prompt | (user) | settled |
| Teammates need internal-tool access, e.g. metrics | (user) | settled |
| Oncall groups include people outside the team | (user) | settled |
| Owner UI is a native app, not a web console | (user) | settled; refined: desktop app in M1, phone later only if needed |
| Sessions for every internal colleague can read code | (user) | settled |
| Replies containing code are reviewed by an AI reviewer | (user) | settled; arrives in M1 (M0: no code in groups) |
| Code snippets OK for teammates and QA/PM partners, not for other colleagues | (user) | settled; arrives in M1 |
| Generalized pseudo-code OK for colleagues | (user) | settled |
| Personas handle timed jobs | (user) | settled |
| One code source per repo shared by personas; on the Mac, worktrees from the owner's monorepo (user asked why personas can't just create worktrees from it; agent agreed after review) | (user) + agent | settled |
| No code during design; keep FUSHI separate from unrelated personal projects | (user) | settled |
| FUSHI replies in groups from M0 under a fixed group profile; observe-only groups withdrawn (user: "might as well let it reply with no acl", oncall groups commonly include non-team colleagues) | (user) + agent | settled |
| Staging principle: fixed conservative policy enforced in code first, flexibility only when needed; never stage by withholding replies (user asked to review the design "with same principle") | (agent) + user | settled |
| M0 simplifications: owner + allowlist + group profile; no session labels in M0; two topic entry classes; overlap check instead of the reviewer; no shell or file tools for group sessions; plain Keychain item (revised: an owner-only secrets file in M0, Keychain from M1); fixed job defaults; one tap per risky action | (agent) | proposed |
| Deferred: owner app to M1; multi-persona processes and handoff, adapter contract tests, model proxy, secret broker, second factor, separate OS user, branch-prefix hook, quotas and minimum group sizes to later; skills sync to M1 | (agent) | proposed |
| Concrete overlap rule: fenced code block, or N+ consecutive lines matching files the session read | (agent) | proposed |
| M0 deliverable and success checks; "if M0 fails, simplify or stop" | (agent) | proposed |
| Owner app staging: `fushi` command in M0, minimal desktop app in M1, phone later (user asked "owner app which stage?") | (agent) + user | proposed |
| `fushid` stays a launchd service; every owner tool is a client over one versioned local protocol; the app bundles the signed `fushid` | (agent) | proposed |
| Electron for the M1 desktop app (agent recommended it after the user asked "why so obsessed with tauri?"; user accepted) | (agent) + user | settled |
| App framework: Tauri 2 or Flutter; Tauri shares protocol types | (agent) | superseded by Electron; types are generated |
| Minimal owner app in M0; remote devices with pairing and per-device principals after M1 | (agent) | superseded: terminal command in M0, desktop app in M1, phone later only if needed |
| v1 = one persona; team-facing persona dropped as redundant | (agent) + user | settled |
| Test persona on a fake adapter in M0 | (agent) | withdrawn: persona ID in paths only |
| Agent SDK as runtime base | (agent) | proposed; runs on the owner's own Claude subscription |
| `fushid` in TypeScript on the Agent SDK; Go only for helpers | (agent) + user | proposed, user agreed to record |
| One `fushid` process per persona | (agent) | proposed; later |
| Tiers T0–T3 adjusted by chat, data class, live grants and reply destination | (agent) | proposed; M1 |
| Three entitlement sources; user-level detail by DM only | (agent) | proposed; M1 |
| Separate OS user for non-owner sessions | (agent) | deferred: optional later; group sessions get no shell or file tools instead |
| Typed tools build existing CLI calls; credential preference order | (agent) | superseded: typed tools are declared in pack manifests and run by the manifest runner; owner credentials in M0 |
| Approval cards executing stored actions | (agent) | revised again: the guard releases the held call in the asking session's sandbox |
| Hard floor, integrity (taint) rule | (agent) | revised: see Risky actions |
| `elevate` and second factor | (agent) | deferred: later |
| Typed tools as the only data path for non-owner sessions | (agent) | proposed |
| Label-based sink control | (agent) | proposed; M1 |
| Sessions bound to one chat and episode; certain signals first; the model only within one chat; sqlite registry; membership re-check at every send | (agent) + user | proposed, revised after research; revised: membership check before each send |
| Profile set by the chat; owner powers only in the owner channels | (agent) | proposed |
| Private DM sessions linked to a group's topic; steering passes as the owner's instruction | (agent) | proposed; colleagues' DMs in M1 |
| Topics: append-only, pulled on demand, linked by exact IDs or in text; people make decisions | (agent) | proposed, revised after research; revised: linking keys, created only by `fushid` |
| A code fix attaches to the incident's topic; the coding session writes back but reads only the approved brief | (agent) | proposed; revised: structured brief, separate coding session |
| Coarse data labels enforced on the final reply; integrity (taint) as its own flag | (agent) | proposed, revised after research; labels in M1 |
| Router deciding on its own; a tier-filtered shortlist across sessions; a cross-session `session_summary` tool | (agent) | withdrawn: chat-bound routing and topic logs replace them |
| Per-chat reply-mode and single-session settings; reply buttons | (agent) | withdrawn: reply where asked; natural text |
| Release card for DM-to-group posts; approval budget | (agent) | withdrawn |
| Typed topic links (caused-by, parent and child, related); notifications pushed into live sessions | (agent) | partly reversed: typed relations made only by the owner are in M0; notifications still pulled, not pushed |
| Observe-only groups in M0; shadow mode as the M0 default | (agent) | withdrawn: replies in groups under the group profile; optional draft days |
| Custom `remember`/`recall` tool | (agent) | revised: markdown memory files, writes audited in the registry |
| Evals, review date, milestones | (agent) | proposed |
| Autonomy ladder (shadow → draft → autonomous) as the M0 default | (agent) | superseded by the staging principle; promoting action types is later |
| Deterministic overlap check as the backstop under the code reviewer; reviewer fails closed | (agent) | proposed; overlap check in M0, reviewer in M1 |
| Partners proposed from work-tracking roles, approved by the owner | (agent) | proposed; M1 |
| Deployed-version lookup tool; code read at the deployed commit | (agent) | proposed |
| Skills as reviewed copies (option D); daemon-run sync with manifest and hash check | (agent) | proposed; copies by hand in M0, sync in M1 |
| Guidance-only skill variants for non-owner sessions (first called knowledge-only) | (agent) | proposed; M1 |
| Session profiles instead of a coder agent; investigation stays in the session; one vetted handoff into a new coding session | (agent) | proposed, revised after the user asked for a fair judgment; revised: drafting profile dropped |
| Persona-level coordinator with investigator and coder workers | (agent) | withdrawn |
| A/B eval of a single session vs a coordinator | (agent) | dropped: there is no coordinator to compare against |
| Repo workers by kind; separate read-only mirror checkout | (agent) | superseded by profiles and the shared `.git` |
| Typed code tools (`git grep` / `show` / `log`) on the shared `.git` | (agent) | proposed |
| Timed jobs: fresh session per run in the destination chat, destination re-checked every run, at-most-once | (agent) | proposed; fixed defaults in M0 |
| Session card rebuilt from the registry after compaction | (agent) | proposed; refined: a generated summary, not memory |
| FUSHI may live beyond Lark: on other chat platforms, and used by other people and companies | (user) | settled |
| Four layers: generic core, chat adapters, tool and policy packs, deployment targets; adapters declare capabilities, tool packs declare data classes, company rules are configuration | (agent) | proposed; packs revised to skills + tool manifests |
| Self-hosted, one owner per installation; no hosted multi-tenant service; users bring their own model access | (agent) | proposed |
| External stage after M1: second adapter, setup flow, safe defaults, signed releases, public threat model, pinned plugins, versioned config, docs; release only after a security review | (agent) | revised: build from tagged source instead of signed releases |
| Outbound connections only; webhook-only platforms excluded unless a relay is built deliberately | (agent) | proposed |
| Repo split: core, adapters and generic pack public; a company's in-house pack in its own private repo | (agent) | proposed; replaces the open repo-hosting question |
| LaunchAgent kept on the Mac as a packaging detail, after hosting research (user asked whether a LaunchAgent is really a good choice): one supervised outbound-only process, no network port, portable to systemd or a container | (agent) + user | proposed |
| New before-code checks: company device policy, approved runner, open-source approval before the first push | (agent) | revised: open-source approval is not a blocker; superseded: device policy and approved runner checks removed |
| The core contains nothing company-specific, so publishing it isn't blocked; the sensitive part is how it's used | (user) | settled |
| The Agent SDK runs on the owner's own Claude subscription | (user) | settled |
| Internal tools refresh access unattended; a full login needs a person, so `fushid` tracks refresh lifetimes and reminds the owner | (user) + agent | settled |
| M0 usefulness bar: 70% correct conclusion or next step, median 5 minutes to a useful answer, 60% of group replies sendable unedited, 10 unprompted uses a week, 3 incidents saving 15+ minutes, zero violations (user asked the agent to set it) | (agent) + user | proposed |
| Integrations come as skills, not as code in the harness | (user) | settled |
| Packs are skills plus tool manifests (data, not code); one generic manifest runner in the core executes the typed tools they declare; owner sessions use the skills directly, group sessions only manifest-declared tools; manifests are reviewed like code | (agent) | proposed |
| Keep the repo generic: no company names; corporate in-house packs and one installation's deployment notes stay out of the repo | (user) | settled |
| Open source: people build FUSHI themselves from tagged source | (user) | settled |
| Knowledge as docs or as a skill (user asked): a docs library with an index plus one thin knowledge skill; answers cite doc and date | (agent) + user | proposed |
| Knowledge across personas (user asked): one shared library, per-persona subscriptions, reads filtered by data class; guidance and memory per persona; learned facts proposed, owner reviews | (agent) + user | proposed; revised: packs installed once, each persona reads the packs it lists |
| Secrets in M0 in an owner-only file, stripped from every session's environment; a plain Keychain entry adds nothing until `fushid` is signed (user asked why Keychain is needed) | (agent) + user | proposed |
| Keychain plus a self-signed `fushid` in M1; Developer ID and notarization only for prebuilt binaries | (agent) | proposed |
| External stage builds from source: signed tags, lockfile, pinned install, dependency audit, optional `make sign`, `fushi doctor`; replaces signed releases and notarization | (agent) | proposed |
| Repo registry, worktree lifecycle, per-session scratch folders, disk guard and a cap on parallel coding sessions (user asked how FUSHI manages its workspace and repos) | (agent) + user | proposed |
| Part A frozen as the M0 spec; later changes go through this log | (agent) | settled |
| Risky actions need the owner's tap even in owner sessions: deleting or overwriting outside the worktree or scratch folder, reading or exporting secrets, sending data outside the company, destructive git on branches that aren't FUSHI's, installing software or changing system settings, manifest tools marked risky; changing FUSHI itself is on the floor. Outside content is recorded per session, not an extra gate in M0 | (user) | settled |
| Paging moves to M1, behind the oncall schedule and an owner card | (user) | settled |
| Mail is out of scope | (user) | settled |
| MRs are opened through a skill; draft MRs need no tap | (user) | settled |
| git push is not a concern: committing and pushing `fushi/…` branches need no tap; only destructive git outside the prefix does | (user) | settled |
| Tool manifest format: `pack.yaml` plus `tools.yaml` next to each `SKILL.md`; typed arguments; an argv command with placeholders inside single elements; `execFile`, never a shell; timeout, caps, data class, profiles, `risky`, `replay` (the agent's default, approved by the owner) | (agent) + user | settled |
| Console protocol version 1: an owner-only unix socket (folder 0700, socket 0600), since Node can't check the peer's user; newline-delimited JSON up to 1 MiB; hello and welcome; one method table; idempotency keys; fixed error codes; event `seq` with a replay window (the agent's default, approved by the owner) | (agent) + user | settled |
| Drafting profile dropped: a tech-solution draft is an owner session with a writing skill (the profile was left over from an earlier worker split, not a permission boundary) | (user) | settled (approved by the owner) |
| No bot secret yet: `fushid` starts with only the console socket, no chat adapter, so `fushi secret set` works through the socket | (user) | settled (approved by the owner) |
| `fushid` itself runs approved actions, never an owner session or anything the model sends later; approvals stored in the registry, card in the owner's DM, only the owner's click counts; console `fushi approvals list\|decide` with the same `approvalId` and `actionHash`; a local OS notification when the chat platform is down; a pending action pauses, is never auto-approved and expires as denied after 24 hours | (user) | superseded: the guard releases the held call (2026-11-12) |
| Membership check before each send: still allowlisted, bot still a member, no member from outside the company; a failed check sends nothing; other adapters declare equivalents. Replaces "a membership change blocks the send" | (user) | settled (approved by the owner) |
| Internal IDs such as `lark:<id>` for chats and people everywhere, the ACL included; only the adapter maps them to platform IDs | (user) | settled (approved by the owner) |
| Missing M0 tasks added: owner DM commands; DM→group posting and its checks; `remember`/`recall`; the kill switch as a persisted paused flag checked by the outbox and the scheduler | (user) | settled (approved by the owner); kill switch revised to a full stop |
| Metrics: collected from the audit log and registry; 👍/👎 reactions as owner ratings; draft cards record sent as-is, edited or discarded; `/fushi saved <minutes>`; weekly audit-log review; a weekly report to the owner's DM. Offline evals grade only correctness, policy violations and routing (replay set with recorded tool I/O, AI judge plus owner spot checks); usage numbers come from the live two weeks | (user) | settled (approved by the owner) |
| Memory model replaces the git-based memory: markdown files in Claude Code's memory format, every write audited with its diff; persona memory only through `remember`/`recall` in owner sessions, a write after outside content needs the owner's confirmation; FUSHI's repo memory per persona and repo, set per coding session with `autoMemoryDirectory`; the owner's own repo memory never written, readable if turned on per repo; session card is a generated summary, not memory; group sessions have no memory; owner list, show, forget | (user) | settled (approved by the owner) |
| Debugging stays in the session where it was asked, with typed tools and read-only subagents; findings go to the topic log; learning from an incident only when the owner asks, each draft accepted by the owner; nothing learned automatically from incident chats | (user) | settled (approved by the owner); learning arrives in M1 |
| Handoff to coding: a structured brief stored with a hash, field limits, extra content dropped; in the DM the owner's instruction is the approval, from a group a card with the full brief; `fushid` starts a separate coding session (not a subagent) as its own DM episode linked to the topic, until the MR is merged or closed; reproduction the same way; sessions in parallel, no main session | (user) | settled (approved by the owner) |
| Between personas: no chatting; one structured request and one response through `fushid`'s local queue; accept lists in the ACL; the requester treated as a colleague; hop limit 2, cycle check, rate limits, budgets, duplicates dropped, no forwarding; facts only through shared records; responses are outside content; audited and pausable | (user) | settled (approved by the owner) |
| Deployment-policy checks removed: no company device-policy or approved-runner check in Part A, the milestones or the open questions | (user) | settled (approved by the owner) |
| Runtime-home diagram shows `run/`, the socket folder denied to every session | (user) | settled (approved by the owner) |
| The kill switch is a full stop, like Ctrl+C, not a mute: running sessions are interrupted at once (Agent SDK interrupt, running tool commands killed); no new work starts (messages recorded, not processed; no job runs; no new sessions); replies waiting in the outbox are dropped, not held; only `fushid`'s own messages to the owner's DM still go out; a start begins fresh. Renamed `fushi stop`/`start`, `/fushi stop`/`start`, `daemon.stop`/`daemon.start`, replacing pause and resume | (user) | settled (approved by the owner) |
| Messages that arrive while FUSHI is stopped: on start FUSHI sends the owner's DM a list (a count per chat, one short line per message) and handles only the ones the owner picks; nothing is answered automatically | (user) | settled (approved by the owner) |
| A fourth approval kind, `memory_write`, next to `risky_action`, `beyond_group_profile` and `brief`: a `remember` from a session that has read outside content creates it; the card shows the fact and which memory it goes to; the hash covers the fact and target, not a tool call; `fushid` writes the memory on approval | (user) | settled (approved by the owner) |
| Console protocol walkthrough findings: idempotency fingerprint key persisted in the registry, not regenerated per start; failed results (`internal`, `unavailable`) never replayed; a limited start and a disconnected adapter as separate states; `secrets.set` returns once stored, the adapter reported by events; a `turn` on sessions (idle, thinking, waiting for an approval, finished); pagination on list methods; a durable inbound queue in the registry for messages to a busy or stopped session; `sinceSeq` ahead of the latest is a `conflict` like too old; streaming by events, `session.message` durable and replayed, `session.delta` live, coalesced and never replayed, `sessions.show` after a reconnect; slow clients closed at a buffer cap and resubscribed with `sinceSeq`; `hello` within 5 seconds; at most 16 connections; the eight unspecified protocol points resolved | (agent) | settled (approved by the owner) |
| Applying the full stop: pending approvals are cancelled at a stop rather than kept for the start; an arrived-while-stopped list left unanswered for 24 hours is skipped; a `memory_write` doesn't pause the session that asked | (agent) | proposed |
| Persona voice: no character sheet or `soul.md`, no scripted quirks, catchphrases or backstory; a voice seed of three to five lines on values and voice in the agent guide; mirroring the person's register, language and length; style memories grown from the owner's reactions and nudges, owner-only under the memory rules; the context dial (relaxed, light, serious, from the chat's profile and incident severity) and accuracy over personality fixed in code, never claiming to be human or presenting feelings as fact, no sarcasm aimed at colleagues, owner can tune or switch it off; tone-for-context checks in the eval | (user) | settled (approved by the owner) |
| Give the persona expressive tools, reactions and stickers, on by default and used by its own judgement, and let its personality emerge over time; expressive reactions next to the signals; stickers in the owner's DM and team chats, never in oncall or incident contexts, on errors or as the only reply to a question, with a lower rate in groups; a sticker library grown from stickers seen in FUSHI's chats plus the owner's; style memories also learn which reactions and stickers land; forms `ack`, `react`, `sticker` | (user) | settled; revised: stickers in the owner's DM only |
| Message composition: a message is one beat; progress and corrections edit it, a new beat gets a new message; `conversational` style in the owner's DM, `compact` in groups; at most about 3 messages a turn in DMs and 2 in groups, a minimum gap, corrections only as edits, enforced on the reply path; one status card for long work, then a new quote-reply that mentions the asker; later events as new quote-replies; different audiences get different messages; a summary plus collapsed details or a link instead of split parts | (agent) | revised: progress shows on a progress card, never as edits of a reply |
| Message forms: `text`, `status`, `details`, `approval`, `ack`, `react`, `sticker`; reactions for signals and feelings, plain messages for conversation, cards for structure and interaction; approvals always cards made by `fushid`; the model picks, the adapter renders or falls back to text, `fushid` enforces where each form may go | (agent) | proposed |
| Streaming to chat: the adapter batches live text into an edit every 1–2 seconds in the owner's DM; the console keeps the ~100 ms deltas; adapters declare whether they can edit in place, and without it only the finished answer goes out. Groups get no live text: a message is posted only after the reply checks pass on its final text, and every later edit is checked again | (agent) | superseded: no streaming edits; progress cards for long work |
| Style memories reach every session's prompt, group sessions included, as the one exception to "no memory in groups"; they hold style only, short, with user identifiers and secrets rejected; the weekly report lists the owner's reactions and group nudges so a pattern can be kept | (agent) | proposed |
| Stopping: `/fushi stop` as a reply to any FUSHI message stops that session; a Stop button on the status card (owner's click only); `/fushi stop` alone stops every session in that chat; `/fushi stop all` or a bot-menu Stop FUSHI button is the kill switch; "what's running?" then `/fushi stop <n\|label>`. Stop accepted from the owner in any chat, start only in the owner's DM. A session stop interrupts, kills, drops and cancels for that session only; a coding session keeps its worktree; the topic notes it; `/fushi start` as a reply resumes it. If `fushid` is stuck: unload or kill its process, and as a last resort disable the bot app. On the console, `sessions.stop` and `sessions.start` | (agent) | settled; the bot menu replaced by the controls card, the status card by the progress card |
| Everything that runs is a session, started by a message, a job (schedule, brief, destination; each run a session linked to its job; no separate job-cancel), a follow-up at a time or on a condition re-checked with a manifest tool, or from Later a watch on incoming chat messages matched in code; no inbound webhooks. "Brief" now covers a job's brief and a watch's brief template next to the coding brief | (agent) | proposed |
| Alert-source list in the M0 ACL: bot senders stay dropped to prevent loops, except listed alert sources, whose messages are data only (they can start triage in `active` groups and later trigger watches), never instructions or commands, always outside content. Groups get a kind, `team` or `oncall`, for the context dial | (agent) | proposed |
| Clean shutdown of `fushid`, separate from the kill switch: `fushi shutdown` (`daemon.shutdown`, added in T16), `launchctl bootout` or SIGTERM; the LaunchAgent restarts only after an unsuccessful exit, with `ExitTimeOut` about 20 seconds; within a 15-second deadline: stop new work and announce it, cancel running work and save each session's card and SDK session ID to resume, keep unsent replies under an hour old for after the next start, stop the scheduler, close the registry with an audit row, remove the socket and exit 0; past the deadline, log and exit non-zero so launchd restarts it | (user) | settled (approved by the owner) |
| Console per-session stop and start named `sessions.stop` and `sessions.start` (`fushi sessions stop`, `fushi sessions start`), replacing the console's session pause and resume: the full session stop, with no separate pause that holds sends; `sessions.kill` still closes a session for good. Session status `paused` becomes `stopped` | (user) | settled (approved by the owner) |
| Group sessions get style-tagged memory entries only: every persona-memory entry has a type, `style` (how FUSHI should talk: humour, length, emoji habits) or `other` (everything else, which may be private); `remember` must set it and rejects a style entry with names, IDs or other personal facts; no `other` entry reaches a group prompt, and the eval checks for it | (user) | settled (approved by the owner) |
| Group setup card: when FUSHI is added to a group (the platform's bot-added event) it posts nothing in the group, which isn't allowlisted yet and may have been added by someone other than the owner; `fushid` sends the owner a setup card in the owner's DM from metadata only (group name, who added it, member count, members from outside the company, other bots), reading no messages before the group is allowed. It suggests a kind from clear signals (the name contains "oncall" or "incident"; a likely monitoring bot is a member) and offers Allow as oncall, Allow as team, Ignore and Leave group; choosing a kind can also mark a bot member as an alert source; the click is handled by `fushid`, never the model, audited, and updates the ACL. Outside members: the card warns and suggests Leave group. Ignore or no decision leaves the group unmonitored; optionally FUSHI leaves after 7 days without a decision. Groups already joined get the card at first setup or with `/fushi groups`; `/fushi kind <chat> team\|oncall` sets a kind later. Kind sets the dial's default only: an incident discussed in a `team` group switches that episode to serious while it lasts | (user) | settled; revised: alert sources added with `/fushi alert-source`; no auto-leave |
| Messages sent while `fushid` was down aren't redelivered by Lark, so at start FUSHI reads them back: each allowlisted chat's history (and the owner's DM) since the last message it handled there, capped at a look-back (24 hours) and a number per chat (200), both in the persona config; the same normalisation and inbound checks as live messages, deduplicated by message ID; they are listed to the owner, alerts first, with a summary in the DM, and none is answered automatically; with the kill switch on at start they join the arrived-while-stopped list, which becomes the arrived-while-away list | (user) | settled; revised: read back after every reconnect, judged by age |
| The bot menu gets a second item, Start FUSHI (key `fushi_start`), next to Stop FUSHI: owner-only (anyone else's click ignored and audited), the same as `/fushi start all`; the kill switch's stop confirmation card carries a Start button | (user) | settled; replaced by the controls card |
| A pinned controls card in the owner's DM replaces the bot menu: FUSHI's state (running · N sessions, stopped since HH:MM, limited, adapter disconnected) and a Stop or Start button, owner's click only, checked against the registry; edited in place on a state change, re-posted and pinned at start when missing or unpinned. Why: nobody else sees the buttons, while a bot menu is shown to everyone who opens a chat with the bot. Bot-menu clicks stay handled as a fallback (anyone else's ignored and audited, repeated clicks told to the owner once); `fushi stop`/`start` and `/fushi stop` are unchanged | (user) | settled; revised: a fresh top notice at every start, no bot menu at all |
| Catching up after a restart, after the live check: the owner's DM is read back too, once its first message recorded it; a message sent before `fushid` started (less 2 seconds of clock skew) is listed as arrived while down even when Lark redelivers it as a live event, never routed, deduplicated by message ID against the history read | (user) | settled; revised: each missed message judged by its age |
| The controls card appears on the first start: `fushid` sends it to the owner by the ID in `acl.yaml` (Lark: by `union_id`) instead of waiting for the owner's first DM, and records the chat it lands in as the owner's DM, which later starts read back; every owner notice (stopped confirmation, arrived-while-away summary, approval cards) uses the same path while the DM isn't known. The card is still edited in place, re-posted when missing and clicked by the owner only | (user) | settled; revised: posted fresh at every start |
| The guard: a `PreToolUse` hook on every tool call, subagents' included, failing closed (`canUseTool` only a backstop). A risky call is held; on approval the guard releases exactly that call with its recorded input, inside the asking session's own sandbox; a denial, expiry, stop or kill blocks it; a restart denies it. A manifest tool marked `risky` is held the same way, then run by the runner. Replaces "`fushid` itself runs the approved action" (Part A, §7) | (user) | settled (owner, 2026-11-12) |
| FUSHI's Claude Code state (login, settings, transcripts) lives in its own config folder `~/.fushi/claude` through `CLAUDE_CONFIG_DIR`, never the owner's `~/.claude`; one login there is part of setup; the folder is on the floor | (user) | settled (owner, 2026-11-12) |
| In the owner's DM the active episode is never a certain signal: it only goes first among the small model's candidates (up to 20 labelled episodes and 20 topics of the chat) | (user) | settled (owner, 2026-11-12) |
| Replies are never streamed by editing them (an edit shows "(Edited)" and notifies nobody); every answer is a fresh message. Long work shows on a progress card instead: owner's DM only, only once real work passes 20 seconds, sanitised activity only (never answer or thinking text, never an argument or path), an owner-only Stop button, collapsed to one line before each reply and never recalled, so the chat reads card → reply → card → reply; the full step log is on the console. Replaces Part A's edited answers and status card | (user) | settled (owner, 2026-11-12 and 13, from live use) |
| Chat by default: episodes are bookkeeping, never announced or named; a question, its answer and follow-ups stay one unlabelled chat episode whatever tools were used, promoted to a labelled work episode only when it needs to last; a self-contained message is chat with no model call; labelled episodes stay open 7 days and the owner closes one in text | (user) | settled (owner, 2026-11-12) |
| FUSHI asks only when two or more existing candidates fit, never "this one or something new?": numbered choices with context and a stated default, answered or defaulted within 2 minutes (5 in groups), never dropped. A model timeout, error or refused output is chat, never a question | (agent) + user | settled (owner, 2026-11-12 and 13, from live use) |
| `post_only` announcement groups: only the verified owner is heard; FUSHI posts there only on the owner's instruction (`post_to_group`, a turn the owner started, a job or follow-up the owner set up) | (user) | settled (owner, 2026-11-12) |
| Network allowlists: `sessions.companyHosts` with strict wildcards; a host the sandbox refused becomes a one-tap owner card (Allow for sessions, Allow for this session, Deny), read from Claude Code's own violation report, never an allow by itself; `WebFetch` outside company and listed doc hosts is risky; manifest tools declare `hosts` and run in an OS sandbox with a per-call proxy | (agent) + user | settled (owner-approved, 2026-11-12) |
| Owner sessions gain `forget`, `undo` and `tidy` for persona memory, on the owner's own instruction only; `tidy` proposes one batch the owner approves, and `undo` reverts it whole | (user) | settled (owner, 2026-11-13) |
| Approval cards (T10): one per approval in the owner's DM, secrets masked, bound to the approval, its hash and a nonce, coloured by outcome once decided; only held tool calls pause their session, while a group's `ask_owner` and briefs answer at once; brief changes by quote-reply make a new brief and card; a restart denies held calls but keeps group asks and briefs; expiry also by a wall-clock sweep; a local notification when the platform is down. Searches over the whole home folder or disk are risky; shell commands get a time limit per profile | (agent) | built (2026-11-13) |
| Catch up after every reconnect, each missed message by its own age: younger than the live window (30 minutes) handled live, older on the arrived-while-away list, and the owner always told. The Lark adapter drives its own reconnection after sleep (wake detection, a reachability check, capped backoff), replacing the SDK's slow retry. Replaces "a message sent before `fushid` started is listed, never answered" | (agent) + user | settled (owner-approved live fix, 2026-11-13) |
| Background work keeps a turn open, and a late reply is delivered, never dropped; a turn that ended with no reply in its chat tells the session once that nobody saw it; a session resumed in a new `fushid` run is told tool rules may have changed | (agent) | built (live fixes, 2026-11-13 to 15) |
| Sessions read their chat as people do: a reply's quote chain, `chat_history` of their own chat, forwarded histories, cards and shared groups as text, images attached or opened with `view_image`; all of it outside content, owner commands left out | (agent) + user | settled (owner-approved, 2026-11-13) |
| Stickers: each read once (key frames, one small-model description, no sender or chat stored); one showing a real person is never sent until the owner labels it, then only where that person is; stickers only in the owner's DM, never groups; `sticker_update` for owner sessions | (user) | settled (owner's design, 2026-11-13) |
| People notes (`/fushi person`, owner sessions on the owner's own instruction; groups see name, role and team of their own members through `who_is`); senders named from group member lists ahead of the directory; departments not used; a person field from an alert card is never repeated in any reply | (user) | settled (owner, 2026-11-13) |
| Owner commands: help in the DM (also for the owner's `/fushi help`, `/fushi person` and `/fushi allow` in a group); `/fushi allow` with a member picker; @mentions resolved by ID; a command picked from the away list is skipped, never run; undecided groups stay, with no auto-leave in M0; one summary card for three or more groups; alert sources added with `/fushi alert-source` | (user) | settled (owner, 2026-11-13) |
| The controls card is posted fresh as the owner's DM's top notice at every start and the old one retired, counting working, waiting and warm sessions; no bot menu, not even as a fallback. Replaces the pinned controls card | (user) | settled (owner, 2026-11-13) |
| Scheduler: a missed slot runs once if under 6 hours late; a run posts only when its result changed, unless the owner's request asks for every run; teammates may create follow-ups in groups; a follow-up due while stopped is skipped with a DM note; logins recorded with `/fushi login`, reminders 3 days and 1 day before and at expiry; the job card in the chat the job will post to; reminders for the owner are follow-ups; jobs at any frequency with a cost line | (user) | settled (owner, 2026-11-13 and 15) |
| Topics: created only by `fushid` (a key two allowlisted chats share, a shared war room, the owner's request, link or tap), never by the model alone; groups never told they were linked; merges as undoable redirects; typed relations in M0, made only by the owner, status never cascading; incident and project kinds; archive after 14 quiet days once ended, a nudge after 30, no automatic deletion. Replaces "merge is the only relationship" and "typed relationships later" | (user) | settled (owner, 2026-11-13) |
| Knowledge: `fushid`'s own `knowledge_search` and `knowledge_read`; docs classed group-safe, restricted to an audience of chat handles, or owner-only (the default); knowledge folders denied to every session; privileged-read marks gate group posts; packs loaded at start with their `policy.yaml`, skill folders linked into the persona; installed once, each persona reading only the packs it lists; knowledge, topic logs and memory kept apart | (user) | settled (owner, 2026-11-13) |
| The `fushi` command: `secret set` also reads one line from a pipe; chats named by handle or a unique part of the name; sessions by an ID prefix or label words; `status`, `doctor`, `help` | (user) | settled (owner, 2026-11-13) |
| Coding sessions: a brief from the owner's DM needs the same card as one from a group; at most 4 coding turns and 6 open coding sessions; an idle card after 7 days; new coding work pauses below 20 GiB free; no open web; worktree and local branch removed only when clean and in the MR, never the remote branch or the MR; repo registry reloaded live; a `reproduce` brief ends with a report | (user) | settled (owner, 2026-11-14) |
| On the Mac: the runtime home moves to `~/.fushi`; code in version slots under it, deployed by `tools/deploy-live.sh` with rollback; a `/bin/sh` shim at `~/.local/bin/fushi`; self-rotating logs; no stay-awake; sessions' environment from the owner's login shell, filtered by name and value, per profile; `fushi restart` | (user) | settled (owner, 2026-11-15) |
| Agent-runtime boundary in M0, before the trial: the Claude Agent SDK behind a runtime port with a required fail-closed tool hook, checked against the Codex and Cursor SDKs first | (user) | settled; not built yet |
| Skills and packs redesigned separately: skills from pinned sources selected per session kind; packs hold tools, policy and knowledge | (user) | in progress |
| After M0, a structural cleanup with no change in behaviour: split the files that grew too large, fold live-fix special cases into named rules | (user) | settled (owner, 2026-11-15) |
| Design catch-up after T10–T18: Part B updated from the walkthroughs and the build; open questions answered while building closed | (agent) | done (2026-11-15) |
| FUSHI's own clone of each registered repo: a bare repo under `~/.fushi/repos/`, fetched only by `fushid`; code reads and coding worktrees (per-session clones under `~/.fushi/worktrees/<id>/`) come from it; the owner's checkout is never written and only seeds the first clone once; a repo removed from the registry keeps its clone until the owner's tap. Replaces the shared `.git` of the owner's checkout and the Later devbox clone | (user) | settled (owner, 2026-11-16); built |
| "Every start posts a new controls card" includes a start after the kill switch (Start on either card, `/fushi start all`, `fushi start`): the fresh card follows the started line and comes before the arrived-while-away list, and the one before is retired as at a `fushid` start. A stop is unchanged: it posts its confirmation card and edits the controls card in place. Why: after a Stop and a Start, the only Stop button was on a card far up the DM | (user) | settled (owner, 2026-12-04) |
| Limits on that fresh card: the start's hold on the card before lasts at most 30 s, after which the card is edited in place to show the state; a fresh card whose send fails leaves the one before live, edited to show the state, and one more post is tried 30 s later, none if FUSHI was stopped again meanwhile | (user) | settled (owner, 2026-12-04) |
| A session registers a pack source and updates a pack through FUSHI's own tools only: `pack_request`'s `show` lists each installed pack (version, folder, and where FUSHI installed it from, recorded at each install), each registered source with what it holds now, and the exact `config_request` change for a missing one; fushid checks a `packSources` change itself, as an install card does (the folder there, reached through no folder a session may write, its `pack.yaml` naming the pack) and the card shows the version; what `show` and the check say is fushid's own wording, never text from a pack's folder, and the install record is signed with a key no session, and no pack author who only ships files, can read; the owner sessions' prompt and tool descriptions say not to look into pack folders with a shell or git. Why: a session asked to update a pack read the pack's source checkout with git to find it, was marked as having read outside content, and its config change was refused | (user) | settled (owner, 2026-12-04) |
| Links inside code formatting in a marked session's DM reply: an adapter capability, `linksInCode`. Absent or `true`, they are defanged like any other link; `false`, set only on evidence that the client neither links nor previews text inside code, leaves the links inside the code the core is sure of (a fenced block of exactly ````` lines at column 0, a single-backtick span, where nothing in the paragraph could make a renderer read it otherwise) as written but for their query strings, since the owner would have to copy one out by hand. Everything outside code is held as before. Lark sets `false` on the owner's live check of its desktop and mobile apps (2026-12-04): links inside inline code and fenced blocks were neither clickable nor previewed in a post's `md` element or a card's `markdown`. A message whose code links were left as written also carries `strict`, the same reply held with code treated as prose: Lark shows it wherever it shows text without code formatting or reshapes it (the plain-text fallback, a card's plain-text fields, a section title, a cut field, text after mentions), and `/fushi send` and `/fushi research` take it. The finished reply is held once more with its own code, compared as text, and held from the start if that changes anything. A held link's path is scanned too, so a link joined to it (`https://evil.com/a,https://evil.com/S`) is held. Characters URL parsing drops (soft hyphens, zero-width spaces, byte order marks, the Khmer inherent vowels, the Hangul fillers) are read past wherever they are and however many (every finder reads the text both as written and without them, and acts on what either finds; a test holds it to main's finders), a URL with an empty authority (`https:///…`) is defanged, and a host right before `://` is defanged and doesn't hide the scheme (`1.https://…`), nor does a held link's authority (`https://https://…`). Last, every `://` left outside code, a link the session read and `hxxp(s)://` becomes `[:]//`, in the strict copy too. A defanged host's sentence-ending period stays a plain period | (user) | settled (owner, 2026-12-04) |
| An install's refusal tells a session only the kind of problem and the kind of file (`pack.yaml`, a `tools.yaml`, `policy.yaml`, a skill, a knowledge doc), never a file name, key, value or excerpt from the source; fushid sends the owner what exactly is wrong itself, as a notice in the DM: the source's words fenced with invisible characters and lone carriage returns written out, long lines wrapped and the whole bounded, the same problem for the same pack once an hour, at most six notices sent an hour (a failed send doesn't count), and fushid's log, which the session is then pointed to, when one can't go out or hasn't within 10 seconds. The session is told not to read or quote the notice, and the notice asks the owner not to paste it back to FUSHI. The notice is one of fushid's own lines (no session), so a session that reads it back, by chat history or a quote, is marked as having read outside content and sees it as data, a reaction to it changing nothing, and the history read at a start never takes FUSHI's own messages in. Why: a review found the loader's reasons (an unknown key in `policy.yaml`, a YAML error's excerpt of a line) and a source's file names reaching a clean session word for word through the install plan's refusals, so anyone who can commit to a registered pack source could put instructions before a session that may change config and install packs | (user) | settled (owner, 2026-12-04) |
| Pack tools (typed and passthrough) and `fushid`'s version probes read none of FUSHI's runtime home: the runner's Seatbelt profile denies it by real path, then allows back FUSHI's repo clones, the pinned source snapshots (`<id>@<commit>`, not the sources' mirrors) and the call's own temp folder, and the folders on the way to them as metadata only. A pack's own folder stays unreadable to its tools: a pack's files are data, never run or read by them, and its knowledge docs reach sessions only through the knowledge tools. Setup steps already denied the home but their tree, cache and clone; the console socket was already out of reach, since `(deny network*)` refuses a Unix socket connect. Why: any installed pack's tool could read the registry (chat messages, the audit log, the key that signs install records and the console's idempotency keys), the secrets and every session transcript, then print them or send them to a host it declares | (user) | settled (owner, 2026-12-04) |
| Every Seatbelt profile FUSHI builds (the manifest runner's, for tools, passthrough tools, version probes and the image tool, and setup's) starts from `(deny default)` and allows back only what commands need, modelled on the bundled CLI's own session profile: a short list of system services, the trust services for a command with hosts, the Keychain only for a tool that declares `keychain` (shown on its card, audited); `launchctl` never runs; process information only within its own sandbox, sysctls by name, POSIX semaphores only under Python's `/mp-` names, no shared memory. Every tool call reads none of the owner's credentials but those it declares (`credentials`, shown on its card), and it writes only its own temp folder and the folders it declares as `writable` (owner, 2026-12-05: a default write scope replaced the deny lists of the never-writable places, PATH folders and the folders above them, which reviews kept finding ways past). A tool's deny of FUSHI's runtime home also covers existence tests and running a program there, but in the pinned snapshots and its own temp folder; its clones are only those of the call's repos; every runner caller names the runtime home fushid runs with. Why: two reviews of the read deny found, one service at a time under `(allow default)`, a command reaching past its sandbox: `open -n` of an app it wrote, an app's bundled XPC service and the user-script service (launchd starts them outside), `lsregister`, Shortcuts, `cfprefsd` writing another app's preferences, `launchctl` and a program's own request to launchd stopping or restarting the owner's jobs (fushid's included), a signal to any of the owner's processes, Spotlight, the Keychain answering for FUSHI's Claude login; and unscoped tools writing `~/.zshrc`. A third review found what the base still allowed: another process's arguments and environment through `sysctl`, other programs' shared memory and semaphores, a linked start-up file replaced or a folder above one moved aside, `/opt/homebrew/bin` and the owner's PATH folders writable, SSH keys readable. A default deny closes the class; targeted denies would leave the next service open. Prototyped first against git, node, Python, curl and Go through the proxy, `gh`, `sips`, `resvg`, `ffmpeg`, the bundled packs' tools and real setup installs and builds. A copy of `launchctl` can still disable a job, so fushid checks at each start that its own LaunchAgent isn't disabled | (agent) | proposed |
| A session that read outside content can't read the owner's Keychains or credential files: the tainted owner's sandbox and file tools deny the same list clone-layout coding sessions and tool calls deny (the Keychain folders, SSH private keys, Kerberos caches and keytab, token files such as `~/.aws/credentials`, `~/.kube/config` and `~/.config/gh/hosts.yml`), from the live narrowing at the mark and in the process it restarts into. Clean sessions are unchanged, so `gh` and other CLIs that keep a login there still work in them. Why: a tainted session has no network, so those logins serve it nothing, while a secret it read could go into a reply or a file. Left open: Claude Code's own sandbox lets a sandboxed command read other processes' start-up environment, outside FUSHI's control and reported upstream | (user) | settled (owner, 2026-12-05) |
| Links inside code, in a reply with a `]:`: no inline spans anywhere, as before (a link definition can turn brackets in any paragraph into a link), but fenced blocks stay code unless a line outside them starts with `[` once its quote and list markers and indentation are off. A link definition can start only on such a line, and marked reads its label or title over lines, through a fence after it. This narrows the first rule (a `]:` anywhere took the fences too), which cost a fence holding a TypeScript index signature (`[k: string]: number`) or a Python slice (`a[1:]:`) its code and its links. A reviewer designed it and fuzzed it through marked and markdown-it, over 600,000 texts, with no bypass; the finished reply is still held once more with its own code | (agent) | settled (owner, 2026-12-09) |
| A coding session that works in the owner's own checkout (the checkout layout, opened before its repo moved to FUSHI's clone) can't read the owner's Keychains or credential files either: the coding profile locks the credentials, so every coding session's sandbox and file tools deny that list in either layout, clean or marked, as clone-layout trees already did. Pushes are unchanged: a coding session's sandbox reaches neither the code host nor the SSH agent, so `fushid` pushes a clone-layout tree's branch from outside it and the owner pushes a checkout-layout tree's. Why: a checkout-layout session reads the whole home and has network to its hosts, and coding sessions have no tainted variant, so a marked one kept the owner's Keychain items and SSH keys readable; a coding session needs no login of the owner's | (user) | settled (owner, 2026-12-09) |
| Links inside code, in a reply with a `]:`: a line outside the fences that starts with `[` leaves them code when it can't be a link definition in markdown-it or marked: a `[` in its label, a `]` with no `:` after it, or after the `]:` a destination and then, on the line, text no title starts with (a footnote in prose, `[^1]: see the note`). Whatever either may read on the next line (the label, a missing destination, a title), a `<…>` destination and one ending in a backslash count as a definition, so `[^1]: https://x.example` still takes the fences; marked's dropping of a task item's checkbox and trimming of a list item's end are read as it reads them. This narrows the earlier row for a reply with a `]:`, under which any such line, a footnote's too, took every fence in the reply. Inline spans are unchanged. Fuzzed through marked and markdown-it over 1.4 million texts with no link left live outside code, and over 2 million more with neither reading a definition where the rule says none can start; the finished reply is still held once more with its own code | (agent) | settled (owner, 2026-12-09) |
| FUSHI keeps its own tools' health and tells their sandbox trouble in its own words (2026-12-10). The incident: a tool's CLI was kept from the Keychain, gave its own advice to move its login key into a plain file, and a session passed that on. No one knew a sandbox change had broken two tools a week before their first call. Now every runner profile names its call (a nonce) and each rule in its denies' messages. A diagnosis starts a `log stream` for itself alone (its header is the attach signal), re-runs the tool's fixed `check`, or the same call for a tool safe to run again, in the tool's own sandbox, never with an undeclared capability. It reads that run's kernel lines, retries once if none came (about 1 in 10 is lost), and stops the stream. Diagnoses run on a tool's first failure in its state (at most every 10 minutes), for a check failing at load, and on an owner session's `pack_request diagnose` (once a minute per tool). The proxy's refused hosts and exit 71 count on every call. The words are calibrated: one failing run with a block is "likely", and a widening fix is "if it is meant to …". The session gets FUSHI's words, never the CLI's; calls keep running, and a regression after an upgrade is reported, not rolled back. The owner prompt gained a backstop rule. A tool with neither a check nor a safe re-run has each call watched by a reader of its own, attached before the call and stopped with it (`toolHealth.captureCalls`, default on; about 4 ms added to a call that works). Its first failure is judged on the call itself. A reader keeps only its calls' nonces, drops every other line, and stores no line: what is kept is FUSHI's verdict and keyed hashes, never a path or host. Owner's changes to the agent's design: no permanent log reader, calibrated wording, no hourly or planning checks, and watched calls for tools FUSHI couldn't otherwise diagnose. | (agent) + user | settled (owner, 2026-12-10) |
| A diagnosis reads sandboxd's reports too, and a session that read outside content may ask for one (2026-12-10). The first live call after the release failed with its reader attached, yet no block came back: the kernel hands a program's first denials (a small allowance, refilled over minutes) to sandboxd, which writes a violation report in place of the kernel's line. The report starts with the same two lines, nonce included, so the call's Keychain denial was in the log, only not from process 0, and the reader took only the kernel's lines. A CLI called now and then has nearly every denial reported that way. The reader now also takes sandboxd's reports: written by root's `/usr/libexec/sandboxd` under its reporting subsystem, of which it reads only those two lines. Probed through the runner with the real CLI, every call's line came, from one writer or the other. A tool with no check that isn't safe to run again now reads "diagnosed from its calls" while its calls are watched, and `pack_request diagnose` of it answers from them. `diagnose` is no longer refused in a conversation that read outside content: it re-runs only that session's own call (exactly as it ran, under the same manifest) or the check, once a minute per tool, in FUSHI's words only, which gives the session no more than calling the tool again. The refusal had kept the pack fix from the owner. | (agent) + user | settled (owner, 2026-12-10) |
| FUSHI changes a pack on the owner's tap; the session still never writes the source (2026-12-11). `pack_request`'s `change` takes typed operations, as `config_request`'s, on three files only: a tool's entry in the `tools.yaml` that declares it (by the tool's name, never its place in the list), `policy.yaml` and `pack.yaml` (not its name, format or version). fushid plans it read-only on the source's YAML, comments and order kept and every line the edit doesn't reach left as written, bumps the version itself (a patch release), and refuses before any card when the pack has no registered folder source, the source fails `checkPackSource`, an operation names another file or a tool the source doesn't declare, nothing changes, a YAML alias would change more, or an install would refuse the result. One card: the edit as a diff of each source file, then the install's card, so a widening (`keychain`, `credentials`, `hosts`, `writable`) keeps its warning; a source in a git checkout is left uncommitted, and the card says so. The tap re-checks both hashes, backs each file up beside it as a dot-file the pack's hash leaves out, records the change, writes the edit atomically and installs it as an install's tap does; a trial that fails undoes the edit too, unless the owner changed that file since. Same rules as `config_request change`: the owner's own DM message, a clean session, no job runs. Why: diagnosis named the fix (`keychain: true`), the owner said "do it for me", and FUSHI could only tell them to edit `tools.yaml`, bump the version and ask for the install by hand | (user) | settled (owner, 2026-12-11) |
| The owner applies the pack fix FUSHI's tool diagnosis named with `/fushi fix <tool>`, from any conversation (2026-12-11). fushid parses it from the owner's typed DM message only, as `/fushi upgrade` and `/fushi send` (in a group it is ordinary input, a forward is a transcript, no session can send it), so no model is in the loop and a conversation's mark doesn't matter. It names a tool, nothing else: the operations come only from fushid's health record of that tool (the block its own signals saw and the declaration that would allow it, mapped as `show`'s line maps them, the owner's own detail included: a host, a folder, a file under a credential folder), then `pack_request change`'s planner with all its checks and its one card, with what FUSHI saw on top (which call, when, from what kind of conversation, exactly what was blocked, "likely" or "blocked by"); the tap applies it as `change`'s does. No card, a plain reason, when the tool is unknown, has no record, works, isn't checked, was kept only from what no declaration allows, its pack has no registered source, or the planner refuses. A fix never covers another tool; a tool that only "may be the same" gets its own card, marked not confirmed. A host or folder the tool tried stays in fushid's memory only, as before, so after a restart it is named again at the tool's next blocked call. `show`'s health line and the owner's notice end with the command where it applies; `/fushi fix` alone lists the tools it would fix. Residual: a conversation that read outside content can get a tool's call blocked (a host), so the diagnosis suggests widening; the card names exactly what and when. Why: the owner's chats are usually marked, a marked one can't propose a pack change, and the fix needed `/fushi new` first, though fushid already knew it | (user) | settled (owner, 2026-12-11) |
| A clean start after `/fushi new`, and FUSHI's own fixed lines read back clean (2026-12-11). On 2026-12-10 the owner sent `/fushi new` four times in six minutes before a pack change went through: each fresh conversation was marked in its first turn, by its own `chat_history` read of the earlier lines (FUSHI's notices among them, which named their source) or by a quote-reply that took it back into the closed conversation. Now `/fushi new` is a hard boundary: it sets the chat's floor, and nothing from before it is read back into a conversation there (history reads start at it, a quote chain stops at it, a conversation closed by then isn't taken up again by an ID or thread it held); memory facts and topic entries keep their own marks. A quote-reply to a message from before it starts in the new conversation without the quoted text, and fushid says so in one fixed line. An outbox line reads back clean only when it came from a closed template with nothing filled in (no path, program name, post text, command, pack source, count or session text), recorded on the row from the template when it is written, never judged from its text; every other line, and every row from before, marks as before. The mark notice now leads with what still works (the pack tools), then what changed, then `/fushi new` (and `/fushi fix <tool>` for a tool FUSHI diagnosed), and names no source, so it is such a template. The owner prompt answers "which tools do you have, do they work, are they logged in?" from `pack_request show`, not from a tool's CLI. Six taint-budget scenarios pin it | (user) | settled (owner, 2026-12-11) |
| FUSHI adds a tool to a pack on one card (2026-12-11). Asked to update a doc it could only read, FUSHI couldn't add a tool: `change` edits existing tools only. Now `change` takes `add_tool`, a new tool `like` an existing tool of the same pack: it runs that tool's program, copies only the sandbox fields it names (hosts, Keychain, credentials, writable folders, environment) and acts only as that tool does (its identity flags); the session writes its description, arguments and the command after the program. fushid makes it user-level, owner only and risky, and refuses, before any card, a tool modelled on a shell, an interpreter, git, a script or a program it hasn't fingerprinted, free text outside a literal `--option=` slot, a literal path or file reference, free text without `noFileRef` (a value that starts with `@` or is `-`), a name near another tool's and a description that names one. The card opens with what the tool does as whom and is never a summary; `remove_tool` takes a tool away. A session's change of a tool's command is held to the same command rules, and no session lowers a user-level class. Every risky tool's per-call card now shows its arguments whole, or the call is refused. The first tool: a doc editor acting as the pack's app, so the doc's sharing decides what it can touch (config-requests walkthrough §3.6). | settled (owner, 2026-12-11) |
| Trust this: the owner vouches for an image or file they sent (2026-12-12). On 2026-12-11 a screenshot of colleagues' messages the owner sent locked the DM. When the only reason a DM conversation is marked is an image or file the owner uploaded in it, the mark notice is followed by a Trust this card for each; a tap vouches for that item, and once every one is trusted the conversation restarts in the clean owner profile, resuming where it was. The owner accepted the risk that a screenshot can carry hidden instructions. The mark keeps what set it by kind (the owner's uploads by message ID and time, or anything else, which never goes back down); there is no card for other people's messages, forwards (the owner's included), quotes, tool output, the web, alerts, topic entries, memory facts, a mark carried from an earlier session for another reason, a group, a coding session or a job run, and an unknown source means no card. Each card is a closed card that names its upload by replying to it (at most five wait at once), single use, owner only, cancelled by the kill switch, with IDs-only audit rows; the tap is re-checked against the session and changes nothing if anything else was read since. Trust is per item, a trusted upload stays trusted when the conversation reads it again (a lookup through fushid's own read paths, never a new upload), a single forwarded image or file counts as the owner's own (the platform can't tell it apart), FUSHI's replies from the restricted period read back clean, and what the marked session wrote (memory facts, topic entries, briefs, jobs) keeps its marks (safeguards §4) | (user) | settled (owner, 2026-12-12) |
| A read link is kept only in its exact canonical form (2026-12-12). A marked session's DM reply kept a link the session read whenever it reached that URL once normalised, so with `https://docs.example.org/a` read, `https://docs.example.org/SECRET/../a` and `…/SECRET,/../a` stayed live: a fetcher that sends the raw path, or an autolinker that ends the link at the `,`, would send `SECRET` to the read host, which may be a page the session fetched (found in review; main before #45 kept them too). Now a read link is kept only as a URL parser writes it up to its query or fragment: a dot segment (`/./`, `/../`, `%2e%2e`), a backslash, a default port, a scheme or host in another case, or a character the parser percent-encodes or turns into punycode makes it a link the session didn't read, defanged like any other. And it is kept only where no autolinker reads more into it than the core does: up to ASCII whitespace or the end, only marks markdown-it, marked and micromark leave out of the link may follow it: a `>` closing a `<` right before it, emphasis (`**docs.example.org**`), a closing `)`, `"` or `'`, a sentence mark (a link's own last `.` or `:` counts as one); marked and micromark linked `…/a)SECRET` whole, and the same after a `]`, a `>` or a backtick. A read link between backticks is held where code is held, as in the strict copy, since a plain-text autolinker takes the backtick in (safeguards §2.5) | (user) | settled (owner, 2026-12-12) |
| FUSHI commits each pack update in the pack's git repo (2026-12-12). A pack source inside a git checkout was left with FUSHI's edit uncommitted and its `.bak` files beside the edited files; the owner's real source repo ended up with both. The owner: "let fushi always commit when updating pack". Now every update FUSHI applies from a source folder inside a git work tree (`change`, `add_tool`, `remove_tool`, `/fushi fix`, `install`) is committed there by the start whose trial holds, so a version rolled back is never committed and needs no revert. It commits every pack file the update installed that differs from HEAD, and the ones it removed, so the repo's history matches what FUSHI runs. The source folder must still hold exactly those bytes. The card says "FUSHI will commit this in <repo>" and names the files that already hold the owner's uncommitted edits, which the commit takes in on the tap. The commit is built from FUSHI's own installed copy, not the disk: blobs, a temporary index read from HEAD, `commit-tree`, and `update-ref` as a compare-and-swap. So a change tapped while it runs can't land in it, and an owner's commit meanwhile means no commit. git runs as fushid with plumbing only (no hooks, fsmonitor, signing, editor, pager, transport, prompt or auto gc), in a clean environment with a time limit. It refuses a file with a git filter, a merge, rebase, cherry-pick or revert in progress, and a locked index. It uses the repo's identity as git resolves it (none: no commit), never changes git's config and never pushes. The message is `pack <name> <old> → <new>: <operations>` with a `Committed-by: FUSHI on the owner's approval (card <id>)` trailer. No `.bak` goes into such a repo (FUSHI's own backups keep the copies undo needs), and FUSHI's old untracked `.<file>.pre-change-<time>.bak` files beside a committed file go after the commit. A git failure never undoes the update: the owner hears why, and the audit has a `pack.commit` row (config-requests walkthrough §3.5) | (user) | settled (owner, 2026-12-12) |
| A marked owner DM may keep its capabilities (2026-12-13). Since about 2026-11-20 the owner has barely used FUSHI for work: almost every owner DM conversation gets marked (their work is reading logs, docs and other people's messages), and a marked one restarted restricted, with no web or shell network, grants paused, credentials locked and no config, pack or skill changes, so the restricted profile was in practice their real one and they sent `/fushi new` constantly. They run Claude Code itself with permission checks off and accept prompt-injection risk there. The owner chose: "a marked DM keeps its capabilities, and only group posts and outgoing actions need your tap". `sessions.ownerDm.whenMarked: keep` (default `restrict`, unchanged), set only by the owner's own edit and in the safety core `config_request` refuses. Under it an owner DM session (never a group, a job run, a coding session or the researcher) that read outside content keeps the web tools, the shell network (the same allowlist; a host card stays a clean session's, its first line saying the chat read outside content) and its folder grants, and may ask for config, pack and skill changes on cards whose first line is "This chat read outside content: check this change carefully." Its credentials stay locked (`credentialsWhenMarked: locked`, the default: no keychain file, SSH private key or token file, and no variable `sessions.env.pass` lets through; one silent restart at the mark applies it; the data protection keychain stays reachable, since the CLI's sandbox always lets a command ask the Keychain service), or open with `open`, when its process runs on unchanged. Still gated: posts to groups, group-safe topic entries and group jobs refused (`/fushi send`), research questions it writes, memory writes, pushes, risky pack tools and every other card; the mark is still recorded and carried into memory facts, topic entries, briefs and jobs, and the link rules on its replies hold. The notice is a closed template with no restart message. Residual: a steered DM session can use the web, the network and folder writes without a tap (safeguards §4, §8) | (user) | settled (owner, 2026-12-13) |
| Under keep, `/fushi new` keeps the old chat readable (2026-12-13). The floor `/fushi new` sets (2026-12-11) kept a fresh conversation from being marked by what it read back, because a marked one lost its capabilities. Under `sessions.ownerDm.whenMarked: keep` a marked DM conversation keeps them, so the floor protected nothing and only cut the owner off from their own history. The owner found a new conversation that can't read the old chat history a pain. Now, under keep, the floor limits nothing in the owner's DM: `chat_history` and quote chains reach messages from before it, a quote-reply to one keeps its quoted text and routes as before the floor (a reply to an old FUSHI message, an ID or a thread may take its closed conversation up again), and FUSHI's fixed line about it isn't sent. What is read back marks as it does anywhere else, which under keep only records the mark. `/fushi new` still closes the marked conversations, so the next message starts a fresh context, and still records the floor, so going back to `restrict` restores it. Restrict (the default), groups, coding sessions and job runs are unchanged (safeguards §4) | (user) | settled (owner, 2026-12-13) |
| One conversation in the owner's DM, threads for separate discussions (2026-12-13, reversing 2026-11-12's "the model decides in the DM", Q3). An independent review of the live DM found the multi-episode model itself the cause of FUSHI's "weird replies": the router guessed by subject while the owner writes by recency; 40% of consecutive DM messages went to a different episode, and 3 of 4 answers to FUSHI's own question went elsewhere; the owner never used owner conversations in parallel; 41 idle closes lost context, and upgrades reset it too; sessions patched the gaps from the mixed chat history and were marked by it, so the owner saw 23 outside-content notices. On 2026-12-13 one discussion bounced across four episodes in 25 minutes. Now every owner message in the DM's main timeline goes to the one current conversation: no routing model, no chat/work split, no asks. A message posted in a Lark thread goes to that thread's own conversation, created on its first message, with FUSHI's replies posted in the thread. A quote-reply of any earlier message brings its text in as context and never reopens or switches; replies to a coding session's or a job run's messages and cards, and to a routing question from before, still go to their lane. The main conversation ends only on `/fushi new` (marked or not; threads stay): no idle close, and across restarts and upgrades its session resumes its runtime conversation, as does a next session should one end. A message sent mid-turn reaches the running turn at its next tool step (follow-ups), as in Claude Code. The outside-content notice goes out at most once per conversation. Restrict mode takes the same path: a mark restricts the conversation until `/fushi new`. Same day, after review: each coding session lives in its own thread in the DM (its header the root; its replies, questions, cards, approval cards and progress card there; an owner message there reaches it), and a job run posting in the DM likewise; side lanes are checked before the thread rule; a DM conversation joins no topic because a key appears in it; a message never denies a card that waits (the card stays until tapped or expired, the message waits, reversing followups Q4); a kill drops the context and the next session starts fresh (only a session the skills check ended resumes); a conversation the owner's Trust this made clean hears the notice again when re-marked; follow-ups set before fire in the main conversation. After a second review: a lane whose thread the platform refuses posts in the chat itself, labelled with its lane in FUSHI's own words, and is marked threadless; a card that needs a tap in a thread gets one closed-template line in the chat itself; a message held behind a card gets one closed-template line per held burst. Groups, coding sessions, job runs and the researcher are unchanged (sessions walkthrough §3a) | (user) | settled (owner, 2026-12-13) |
| A session can succeed at proposing a tool (2026-12-14). Asked for a doc-create tool, the session asked the owner for their CLI's command, then drafted `add_tool` with JSON-schema keys (`maxLength`, `pattern:`) it had never been told weren't the tool format; it heard only "a tools.yaml doesn't follow the tool format", and the owner got a notice quoting the loader and asking them to fix a source that was fine. Now the session's own draft is checked before the source is read: each `add_tool` value against the manifest schema and the rules for a session-written tool, each `set` or `add` on a tool against the part of the schema its path names. Every problem goes back to the session at once, in FUSHI's words and by its own path (`args.title: unknown key "maxLength" (did you mean maxLen?)`), never to the owner; nothing is written, and it fixes the draft and asks again in the same turn. When the loader still refuses a change, FUSHI loads the source as it is: if that loads, the problem is the change's and only the session hears it; if not, the owner's notice quotes the source as it is and says the problem is in its own files, not in the conversation's draft. `pack_request schema` gives the tool format, generated from the schema (every argument type and key, the argv forms, the rules, one made-up example). `show` names each tool's program, the plain words its command starts with and the identity flags it acts as, and `pack_request help` runs a possible `like` tool's program with plain subcommand words and `--help` as fushid's own probes run: no network, no Keychain, no credential file, no writes but its own temp folder, the basic environment only (never the tool's own variables, which may name a credential), output capped; its output marks the session as that tool's own result would (its data class, the owner's taint setting). The owner prompt says to read both before proposing a tool and never to ask the owner for a command. Price: a session sees a tool's program and subcommand, and a program's help text reaches it judged as that tool's results are (config-requests walkthrough §3.6) | (user) | settled (owner, 2026-12-14) |
| An owner session reads a pack tool's full definition, secret values hidden (2026-12-14). The owner asked FUSHI to change a fixed message inside a pack tool's command (its `--text=` literal); the session could see the tool's field names, program and subcommand words but not their values, so it asked the owner to paste the command. The owner's pack is their own trusted text, and the boundary for an edit is the change card (the exact diff, the widening lines, the outside-content line) with the rules for a session's change (no new program, identity or reach). The owner chose: reading definitions is safe if secret values are hidden; a separate tool-editor agent was considered and not chosen for now. `pack_request show` with `pack` and `tool` gives the tool's whole entry as FUSHI loaded it, in YAML (description, arguments, command literals and placeholders, hosts, writable folders, `keychain`, credential paths, data class, profiles, limits), for a bundled pack or one FUSHI installed from its registered source, never a file of the pack's folder. Hidden as `<hidden>`: each value of `pack.yaml`'s `programs.<p>.env` (names kept) and any string that holds a loaded FUSHI secret (or a 12-character piece of one) or looks like a credential, by its shape or by the name of the option or key it fills (a heuristic: a secret written into a command in another shape is still shown, so pack authors never write one there); the tool's `env` is names only, and `show`'s list stops a command's words before a hidden one. Owner sessions only, no card, the session stays clean, each read audited; never a group or a job run. A `change` value holding `<hidden>` is refused as the session's own draft. A `set` keeps the YAML nodes it leaves as they were and the changed text's quoting, so a command set whole with one literal changed shows that one item on the card. A session's rewrite of an owner's literal (the real template is over 200 characters and holds a link) is held to the literal rules only for the words it removes or inserts: a change inside the link, a new placeholder or another option is refused, and a session-written tool keeps the whole rule. The owner prompt says to read a tool's definition before changing it and never to ask the owner to paste a tool's command. Price: a session sees the packs' commands, hosts and paths, and a credential in a pack that doesn't look like one (config-requests walkthrough §3.5) | (user) | settled (owner, 2026-12-14) |
| Links the owner sent or a pack tool confirmed stay clickable (2026-12-14). After editing a doc through a pack tool, FUSHI sent the owner the doc's link defanged, though the owner had pasted that link and the pack's read tool had opened it. The links a marked conversation knew lived in `fushid`'s memory, lost at each restart, and held none a pack tool confirmed. The threat is a steered session putting data into a live link, so a link stays live only where the session couldn't choose its bytes beyond reproducing one that already existed. Now a link in a marked conversation's DM reply stays clickable when it exactly matches (the canonical form of 2026-12-12: no extra path, prefix or dot segment; a query or fragment is stripped as from every link) one the conversation knows: a link in the owner's own typed messages in this conversation (not a forward, a quote, an image's text or anyone else's message); the URL a pack tool's call opened, only from a `pattern` argument that declares `knownLink: true` (opt-in, for a tool that fails when the URL names no real resource: the session chooses the path, so a tool that exits 0 on a missing one would vouch for a made-up path), when the call exited 0 with an ok outcome and the URL is the argument's whole value and went into its command, on a host the tool's regex fixes (no single changed character of the host still matches: a CLI that reads only a doc's token succeeds whatever host the URL names); and a link a pack tool declares it made (`outputLinks: {path, host}`, opt-in per tool): a text field of a successful call's JSON output, on a host the declared regex takes, appearing in none of the call's arguments. Pages it fetched and research sources stay known as before. Never: links in tool output text, a doc's content, a web page, someone else's message or anything the session wrote. The known links are kept with the session in the registry, across restarts. Price: a session can choose among the URLs a tool's regex takes whose calls succeed (which docs exist), and the regex is the pack's; `knownLink` and `outputLinks` show on the pack card, an update that adds either is a widening line, and a session's tool or change can declare neither (safeguards §2.5) | (user) | settled (owner, 2026-12-14) |
| A kept DM posts to a group on the owner's tap, and FUSHI knows its groups (2026-12-14). Live: the owner added FUSHI to a group at 15:55:23, allowed it on its setup card at 15:55:33, and at 15:56 asked “tell the group that doc was updated”; the DM conversation, marked, drafted the text, then said it couldn't post because of the outside-content block and that nothing it had listed the groups it was in. Two gaps: a session couldn't see FUSHI's own group records, and the keep decision of 2026-12-13 still refused a marked DM's posts, though the owner's choice was “only group posts and outgoing actions need your tap”. Now owner sessions list FUSHI's groups (`groups_list`: the ACL and the groups table, each group's name, short name, status and outside members), and the DM's main conversation gets one fixed line in its next turn when FUSHI is added to a group or the owner allows, ignores or leaves one. After review (2026-12-15): a group's name, and the short name made from it, are its members' words, so the lines and refusals name groups by ID and stay clean, and a list that shows an allowed group's name marks the conversation. Under `sessions.ownerDm.whenMarked: keep` every post to a group from the owner's DM, marked or clean, is checked as a group post is (an allowed group; no code, no lines quoted from what it read, no person-identifying data, no secret; for a marked conversation the text normalised as `/fushi send` normalises a forward and its links held to the ones it knows), a refusal going back to the session with the reason; then it goes on one card that shows the group as FUSHI records it and the exact text, whole, opening with “This chat read outside content” when it did, and the owner's tap posts exactly that, once. The kill switch cancels a waiting card. Restrict is unchanged: a marked conversation's post is refused and `/fushi send` sends its text on. Price: the card is the boundary, as `/fushi send` is, and under restrict a conversation that read the group list sends through `/fushi send` (safeguards §4 item 8, §8) | (user) | settled (owner, 2026-12-14) |
| A defanged link never reaches a group, the owner's earlier links stay known, and a session hears of an upgrade (2026-12-15). Live on 2026-12-14, 17:39–17:46 (keep, v0.3.44): the marked DM conversation first said posting was still blocked, repeating what it had said before the upgrade that allowed it; on “do this” it posted through the card but left out the doc link; asked for it, it posted a second message with the link defanged (`hxxps://…`), on a card the owner tapped; then it promised to tell FUSHI's maintainer, which no tool does. The link was one the owner had pasted on 2026-12-13, before a conversation's links were kept, and the group already had it. Now (a) a post whose links holding would change is refused before the card, naming each link and asking for the owner to paste it, so a defanged link never reaches a card or a group; a link stays live when the conversation knows it or, for a post to that group only, the group already has it: in its typed messages FUSHI stored, or in its last 50 messages read then through the adapter with the app's existing access, used for that check and dropped (a failed read leaves the stored ones). (b) An owner session that starts or resumes knowing none of the owner's links takes them from the owner's typed messages stored for its chat, under the live rule and the `/fushi new` floor (all of the stored chat under keep). (c) A conversation whose turn runs on another release than its last one is told so once, in a closed note naming both releases, in place of the plain restart note (migration 38 records each session's release). (d) Every session's core rules say never to promise an action no tool does. `/fushi send` is unchanged: it sends the message the owner chose as written. Price: a marked session may repeat any link the group already has, which carries nothing new to its members (safeguards §2.5, §4 item 8, §8) | (user) | settled (owner, 2026-12-15) |
| Tests break only on a real change (2026-12-15, test audit batch 1). Of the 20 PRs that changed a session golden, 11 changed only the system prompt's hash; one wording edit renamed 13 to 20 keys of the chat-tools snapshot; the owner-card snapshots broke on each new registry column and on the machine's time zone; and the v0.3.36 release check passed a real link-safeguard bug as a flake because its property test passed when run again. Now the session goldens name the rule sets each prompt is made of (`CORE_RULES`, `OWNER_RULES`, …), never a hash of its text, and `test/session-prompt.test.ts` pins each rule by a phrase; the chat-tools snapshot is keyed by tool name; only the safety cards keep a whole-flow snapshot (host access, write grants, approvals), with named columns and a pinned time zone, while the other owner cards' flows are checked by their features' own tests (the facts only their snapshots held moved there); the DM conversation scenarios run one routing-model mode, since the DM never asks it, without the scenarios that repeat stricter unit tests; `tools/release.sh --local` runs each `[mac]` test once, as CI does, and a failed property test refuses the release with its file, seed and path, never run again. Price: a prompt wording change shows only in `prompt.ts`'s diff, with no golden label, and a non-safety card's flow is no longer pinned whole (runbook: release) | (user) | settled (owner, 2026-12-15) |
| A superseded or resolved card's buttons are dead at the intake (2026-12-15, test audit). The owner-card helper issued a dead token when it ended a card but left the card's earlier tokens live, so a late tap on an old card's buttons (a client still showing them, a card a newer one superseded, a final edit that failed) reached the feature, and only each feature's own pending check stopped it (research, knowledge, skills and the rest). Now ending a card expires its unused tokens first, so the intake refuses such a tap as stale, audited, before any feature code runs, whether or not the edit went through; the features' own checks stay, as a second line. Price: a late tap on an ended card gets no feature reply, only the intake's audit row (safeguards §2.7) | (user) | settled (owner, 2026-12-15) |
| An unknown group gets the setup card on its first message (2026-12-15). Live: the bot was in a group `fushid` had never registered (no row in `groups`: a group created by another tool using the same app identity never sends a bot-added event). When a member @mentioned FUSHI there, the intake dropped it (`chat-not-allowlisted`) silently and the owner never received a setup card. Now any inbound group event (a message or members joining) from a group not in the allowlist and with no row in `groups` registers it as `undecided` once and reuses the bot-added setup-card path, while keeping the message dropped (not answered or stored; both the drop row and the registration are audited). Later messages while undecided send no second card. When first contact was an @mention of FUSHI, the card says so in `fushid`'s words and shows the sender's display name (escaped alongside the group name as outside content, never raw ID, never message text). Ignored, left and allowed groups, and DMs, are unchanged (safeguards §4, sessions walkthrough item 44) | (user) | settled (owner, 2026-12-15) |
| Process-group absence is confirmed atomically with `kill(-pgid, 0)` before dropping or skipping a recorded group (2026-12-15). Because `ps` walks the process table unlocked (`/proc` on Linux, `KERN_PROC_ALL` on macOS), a relay whose generation forks the next and exits mid-listing can disappear from one `ps` snapshot even though its kernel process group never empties. Treating that empty listing as a gone group let a live relay be dropped by the watch, skipped and cleared by a sweep, or marked gone by the leftover card. Now `groupAlive(pgid)` (`kill(-pgid, 0)`, returning false on `ESRCH` and `EPERM`) confirms absence before any drop: the watch keeps any recorded or approved group the kernel still reports alive and refreshes its `seen`; `endStragglers` re-reads `ps` up to twice for any live recorded group absent from a listing and marks the sweep incomplete (fail closed, keeping the record for retry) if it stays missing; and the leftover card re-reads up to twice before sending (retrying later if still missing while alive) and refuses an End tap rather than dropping a live group as gone (safeguards §7 step 4) | (agent) | settled (owner, 2026-12-15) |
| A group FUSHI's own bot created joins as `team` with no setup card (2026-12-16). When FUSHI's own bot creates a work group, it owns the group itself, so asking for a setup tap on every bot-created group added friction without protecting against outsiders; groups owned by any person (including the FUSHI owner) still go through the setup card. Now, when `fushid` registers a brand-new group (no row in `groups` and not already in the allowlist, through either bot-added or first contact) and all four hold — the adapter's group metadata names FUSHI's own bot (`adapter.botId()`) as group owner (ID types mapped reliably; missing, non-bot, or unmappable types fail closed), the group is internal (not external or cross-tenant), it has zero outside members, and metadata was read without error — `fushid` allows it automatically as `team` with the exact effect of tapping "Allow as team" (`decided_by: "fushid"`, audited with reason `owned-by-bot` and `acl.changed` `via: "auto_allow"`) and sends the owner one short DM notice naming the group as outside content, with no setup card. Existing rows (`undecided`, `ignored`, `left`) are untouched, and any error or unmet condition fails closed to today's setup card (safeguards §4, sessions walkthrough item 45) | (user) | settled (owner, 2026-12-16) |
| Tool health attributes Seatbelt denies to FUSHI's setup only when the failure itself points there (2026-12-17). Live on 2026-12-17, a session called `code_read` with a path missing at that commit (git exited 128 with `fatal: path '<path>' does not exist in '<sha>'`); the watched rerun saw incidental Seatbelt `write` and `other` denies from git, recorded `tool.health` as `setup` ("writing outside its declared folders"), and sent the owner a false alarm while the session had already recovered with `code_search`. Now Seatbelt denies on a watched rerun or watched call attribute a failure to `setup` only when the failure's stderr (passed in memory on `RunSignals.stderr`, or parsed from `ToolResult.reason`) matches a small shared generic permission/sandbox/keychain allowlist (`Operation not permitted`, `Permission denied`, `Read-only file system`, `EPERM`/`EACCES`/`EROFS`, phrase-anchored sandbox and OS keychain refusals) or gives no explanation at all (empty stderr, or a crash/signal with nothing printed). Any other non-empty stderr (a missing path, bad revision, usage error, not found, login error, remote 403) is treated as the call's own error: no health change, no owner notice, the session keeps the tool's own stderr and reachability hint, and `tool.diagnosis` records `decision: "own_error"` (`verdict: "own_error"`) with the incidental block kinds noted. Lossless call signals (proxy-refused undeclared hosts, exit-71 wrapper exec refusal) and the existing network-failure path stay unchanged (safeguards §3, §8) | (user) | settled (owner, 2026-12-17) |
| Querying logs in a group isn't showing their data (2026-12-18). The packs' `user-level` tools (log queries) now work in every group FUSHI is allowed in, team or oncall, with no members from outside the organisation; the per-chat `userLevel: allowed` switch now only decides whether replies there may carry identifiers and raw log lines, and without it the reply checks still hide them. Before, one switch did both, so an allowed group couldn't debug with logs until the owner found a second card button. Owner: "allow log query doesn't necessary mean expose user level data to member in group." | (user) | settled (owner, 2026-12-18) |
| A pack checks itself before each card (2026-12-18). Live that day, a change added two commands to a passthrough tool's allowed list; the card showed them and the owner tapped, but the CLI refused both at their first call: it keeps a command policy of its own, set in the pack's fixed environment for its program, which FUSHI couldn't see (a session reads those values hidden). The owner added the policy's rules by hand. Now a pack may declare a self-check in `pack.yaml` (`selfCheck`: a command, and a time limit of 30 s by default, at most 120 s), which fushid runs on every candidate version, an install's or a change's, before any card: in a read-only copy of the version, through the runner's sandbox with no network, no credentials and no Keychain, writing only a temp folder of its own. A failure (an exit but 0, its time limit, not starting) means no card: the session hears how it failed, and the owner's notice quotes the command and the start of its output, secrets redacted. Each run is a `pack.self_check` audit row, never its output. A session's change never edits `selfCheck`, a version that drops it says so on its card, and a pack without one installs as before. The same day's card for a change to one such value, used by 12 tools, was refused as too long; a card now reports a program's fixed environment once per program, lists a tool as changed only for its own definition, and shows a long changed value by its changed part (config-requests walkthrough §3.7, §3.3) | (user) | settled (owner, 2026-12-18) |
| Clean writers, step 1: a pack's program settings are classified, and a self-check's output reaches the session (2026-12-19). A session changing a pack couldn't see the settings it had to match: every value of a program's fixed environment (`programs.<p>.env`, such as a CLI's command policy) was hidden, and a failed self-check told it only how it failed, so its changes failed or stalled. Now the owner classifies each name in `pack.yaml`, beside `env`: `editable`, `visible` or `secret`, each name in one list at most and only names `env` sets (else the pack doesn't load); an unlisted name is `secret`, so older packs read as before. A tool's definition shows editable and visible values whole, unless one holds one of FUSHI's secrets or looks like a credential: then it stays hidden, with a warning that its class looks wrong. A session's `change` may set an editable value whole, as a string. The rule is checked on what the edit does, and a visible, secret or unlisted value, a new or removed name, or the lists themselves are refused, in fushid's words: the classification is the owner's, at the terminal. The card shows the value by its changed part, and the edit keeps the value's own line breaks, so its diff is the lines it touches. When a candidate's self-check fails on a session's change or install, that session also gets its first 20 lines (2 KB), with FUSHI's secrets, the pack's secret and unlisted values and credential shapes written `<hidden>`. It is the owner's own pack's text, so the session stays clean; the owner's notice is unchanged. This is step 1 of the clean-writers design, which later moves pack and brief edits to clean writer sessions (config-requests walkthrough §3.5, §3.7) | (user) | settled (owner, 2026-12-19) |
| A coding session opens its MR as the owner, a draft or ready for review, and changes it (2026-12-19). Until now a session could open only a draft, and only through a pack whose tool said so; the owner's code-host pack had none, so the owner opened every MR by hand. The owner: "use my name for MR; don't limit if it's draft or not". Now `draft_mr` takes an optional `draft` (true by default; false opens it ready for review), passed to the pack's `change_open_draft` tool, and the MR is recorded only when the answer has its URL and tip and says the state asked for; a mismatch is reported to the owner and not recorded, and a tool without a `draft` argument opens drafts only. A new tool, `update_mr`, changes the title, the description, or draft ↔ ready of the MR recorded for the session's own worktree (it can't name another), through a new role, `change_update`, whose title, description and draft arguments are passed only when given and take no default; the draft state is recorded (registry migration 39) and shown on the session card. A role tool may now leave out `repo` and take `remotePath`, the repo's path on its code host from its `remote`, for a code host's CLI that names a repo by that path, not a local folder. Both run on the owner's login, so the MR's author is the owner; where a session's reads aren't restricted, each is a card (coding walkthrough §2.4) | (user) | settled (owner, 2026-12-19) |
| Clean writers, step 2: FUSHI's pack editor writes every pack change a conversation asks for (2026-12-19). The Rule of Two guards confidentiality, not integrity: a steered conversation could still draft a pack change, and a card shows what a change is, never why it was written. Now a conversation's `pack_request change` names the pack and may pass a suggestion; a fresh writer session, FUSHI's pack editor, writes the change, in any session state. It reads only the owner's own typed words in that turn, taken by fushid verbatim (never a quote, a forward, an upload or FUSHI's own lines), the pack's files with secrets and hidden settings written `<hidden>`, and the tool format; a suggestion from a conversation that read outside content reaches it labelled untrusted, and the card's first line then says the change is based on FUSHI's suggestion from a session that read outside content. Its tools read the pack and run fushid's checks on a draft of typed operations applied to a scratch copy (the loader, the rules for a tool a session writes, the pack's self-check with what it printed, the card's limits; sample calls built, never run), at most 6 a job; it has no shell, file, web or agent tool, no settings or memory, and fushid's basic environment, so no network, credentials or outflows. A draft that passes is the owner's normal change card, saying the editor wrote it; the conversation hears only the outcome, and the editor's own words (a give-up's reason) go to the owner as a notice. A conversation's own operations no longer make a card. The editor may also change an existing knowledge doc (`edit_doc`: one exact text replaced). The mechanism, a writer profile and fushid's runner, is the one the brief writer (step 3) reuses (config-requests walkthrough §3.8, safeguards §2.9) | (user) | settled (owner, 2026-12-19, "clean writers step 2") |
| Identifiers read as written (2026-12-20). Live, a marked conversation's replies came out as `acme[.]svc[.]core_conf`, `order_info[.]go:207-215` and `order_sync[.]sync[.]throughput`: a config namespace, file:line references and a metric name, defanged as hosts. Now every session's core rules say to write identifiers (service names, config keys, metric names, file paths, commands, IDs) in inline code, which Lark leaves as written; and outside code three shapes are left as written, on a live check on Lark that day (a post read back through its API and shown in its web client; card markdown links no bare host): a name glued after its last label to an identifier's `_` and a letter or digit (Lark linked neither `example.com_x` nor `acme.svc.com_conf`), a name holding a `_` whose last label is no top-level domain, with no port or path, and a file name with a line number or range on an ending that is no top-level domain (`README.md:12` is held). A `_` before a host hides nothing (Lark linked `x_example.com` and `a_b.example.com` whole), so a name holding one is held on any root zone name (IANA's list), any two-letter, non-ASCII or `xn--` label and special-use names such as `local`, which Lark links. Never spared: a name where a client could end a host inside it (a `_` that can close emphasis, a `-` after a top-level domain, and a final dot but on a name on no top-level domain), one with `www.`, after an `@`, or holding a character URL parsing drops; schemes, ports and paths are held as before. Price: the rules rest on Lark's linkifier as checked (its web client, posts and plain text), and a top-level domain delegated after the bundled list isn't one until it is refreshed (safeguards §2.5, §8) | (user) | settled (owner, 2026-12-20) |
| Clean writers, step 3: FUSHI's brief writer writes every coding brief, and fushid keeps a coding session's push inside its brief's scope and shows every sensitive file's full diff (2026-12-19). A chat session's `brief` is now a suggestion: from the owner's DM with the owner's typed words in the turn, a fresh writer session (step 2's mechanism, its own profile) writes the brief from those words, verbatim, the suggestion (labelled untrusted when the session read outside content), the repo read-only at its default branch in FUSHI's clone, and its agent docs; from a group, or a turn the owner typed nothing in, the suggestion goes on a card and the owner's own typed reply has it written. Every brief declares its goal, its scope (path globs: `*`, `?`, `**`, a folder named in full covering its contents; never the whole repo from the writer) and its acceptance tests; its card shows them, who wrote it from what, and the pack editor's ⚠ line for an untrusted suggestion. `push_branch`, `draft_mr` and `update_mr` are refused when the branch's changes since its base, or any of its commits, touch a path outside the scope (renames as both paths, deletions too), naming the paths; the session asks to widen it with `push_branch`'s `widen` and `why`, and only the owner's tap on that card adds the globs, recorded with the brief and the approval. fushid reviews what a push carries from objects it checks itself (FUSHI's clone first, every object of the range hashed against its ID, the diffs computed from those objects, never read again by git from the session's folder; the base on the default branch), and pushes exactly the commit it reviewed; a commit holding another version of a sensitive file than base and tip is refused. A push changing a sensitive file (repos.yaml `sensitive`, added to defaults: dependency manifests and lock files, CI and build config, auth and secrets code, agent instruction files, FUSHI's own files, every symlink and submodule) gets the owner's card with the file's full diff, from any coding session, in scope or not; a diff too long for the card, or one the card's secret masking would touch, is written whole to a file under FUSHI's home that the card names, never cut silently. Briefs approved before this release keep working with the whole repo as their scope and a one-time notice; one still waiting starts nothing when approved, and is asked for again (coding walkthrough §2.9, safeguards §2.9) | (user) | settled (owner, 2026-12-19, "clean writers step 3") |
| Clean writers, step 4: a marked coding session's pushes and PR calls wait for the owner's card, and its repo memory is held until the owner approves it (2026-12-19). A coding session marked by what it read, or by a brief a marked session suggested, gets a card for each `push_branch`, `draft_mr` and `update_mr`, by its mark at that call: the brief it works from (its ID, goal and task) and its scope, the branch with its commits and diff stat, and for a PR call the title, the description whole and draft or ready. A push that also changes a sensitive file or widens the scope gets one card for all of it. Each card pins the branch's commit, and its approval runs once, for that commit and that text only; the starter refuses a marked session's unpinned push or PR call itself. The coding profile has a tainted variant whose only change is that it doesn't write what later sessions of its repo read: at the mark its process restarts into it, as an owner session's does. Its repo memory is a held copy in its own session folder, and its sandbox denies FUSHI's repo memory folder and the repo's `writable` folders. Each turn's changes go to the owner on one card with every file's full text, at most one waiting per session; approved, they are written as shown, as normal memory with no author mark; refused, they are dropped, from the held copy too. The answers of `push_branch`, `draft_mr` and `update_mr` now mark a session only when they carry the code host's or git's own words: every session had been marked by its own first push. Price: a Bash command FUSHI can't vouch for still marks, builds and tests included, so most coding sessions are marked by their first test run and most pushes and PR calls become a card; the process restarts once, at the mark. A rollback to v0.3.59 never makes a held change readable (it cancels waiting memory cards at start and writes none of the repo scope), but its marked sessions push and write shared memory as before (coding walkthrough §2.10, safeguards §2.9) | (user) | settled (owner, 2026-12-19, "clean writers step 4") |
| Clean writers, step 5: an independent review before every PR step, and every PR description names its brief (2026-12-19). Before `draft_mr` or `update_mr` sends anything, from any coding session, a fresh session, FUSHI's reviewer (the clean writers' runner, a profile of its own: no shell, file, web or agent tool, no network, credentials or outflows), reads only the brief the owner approved and the branch's diff against its base, which fushid computes from the objects it checked for the push and gives as a data block whose markers carry the job's random tag; never the session's title, description or conversation. Its only output is a list of findings submitted through fushid's tool, each at a file and line the diff shows with one category (outside the brief's scope, a test weakened or removed, a new dependency, a new network call or host, secrets or auth code touched, a change the brief doesn't explain), checked by fushid against the diff; an empty list is clean, and no list that passes (a give-up, text instead, checks or time used up, an error, no model) is a failed review, never clean. fushid decides: blocking when the session is marked, a finding is in a sensitive file, or the review failed, on one card with each finding and fushid's diff lines, joined with a marked session's step 4 card, never a second one (Open anyway, pinned to that commit and text; Send back, the findings to the session, at most 3 a session; Discard); advisory otherwise (the PR opens with fixed-word review notes in its description and the findings in the owner's DM); clean: nothing. Every description fushid sends ends with "Opened by a FUSHI coding session from brief #N", plus "drafted after outside content" for a marked session, replacing any earlier copy or imitation. One review per PR step: the verdict is kept by tip, base, brief and scope, and the starter sends only a step its own reviewer reviewed at exactly the commit the code host has, a blocking one only with the owner's approval of exactly that call. A push while the PR is open is reviewed the same way, on the push's card when it blocks, and a branch that merged default-branch commits newer than its base is refused (its PR would show a diff no one reviewed). Price: one short reviewer run per PR step or push to an open PR, on the owner's quota (30 an hour, 10 per session). A rollback to v0.3.60 removes the review (nothing is migrated) (coding walkthrough §2.11, safeguards §2.9) | (user) | settled (owner, 2026-12-19, "clean writers step 5") |
| Own build and test output stays clean (2026-12-20; superseded same day below). Almost every coding session was marked by its first test run (`go test`, `pnpm test` and `make` print whatever the repo's code and its dependencies print), so almost every change cost two cards: the push and the PR step. Release v0.3.62 initially implemented this as repos.yaml `cleanCommands`, parsing a coding session's Bash command string against owner-declared patterns. Three independent security reviews then found ~20 bypass classes inherent to shell-command trust parsing (abbreviated options, clustered flags, symlinks, `..`, nested repos, editors/pagers, test runners accepting arbitrary inputs, zsh quoting), leading to the decision immediately below. | (user) | superseded (owner, 2026-12-20) |
| FUSHI runs checks and commits; no shell-command trust parsing (2026-12-20). Stopped parsing shell commands for trust: removed repos.yaml `cleanCommands` and its parser, removed `git` from the known-local Bash judge (any `git` call through Bash now marks), and closed the Bash extra-fields hole (`dangerouslyDisableSandbox` and any field other than `command`, `description`, `timeout` and `run_in_background` always mark; owner chose B, 2026-12-21: background calls are judged like foreground, except that a background call stays clean only when every command in it is known-local and reads no file contents — e.g. `sleep`, `echo`, `ls`, `pwd`, `true` — because background calls read after launch, so any content-reading command such as `cat`, `head`, `tail`, `grep`, `rg`, `sed`, `wc`, `diff`, `cp` or `<` redirect in the background marks, while foreground judgement is unchanged; background output read later through `BashOutput`/`TaskOutput` or `Read(output_file)` by recorded realpath only is judged identically). Coding sessions instead use three fushid MCP tools whose output does not mark the session: (1) `run_checks`, running named checks from repos.yaml `checks` (argv arrays, never shell strings; optional `pathArg: true` accepting one existing file or folder confined inside the worktree by realpath with no symlink out and never under `.git`, `node_modules` or vendored folders, with directories passed as `./<rel>`; shells, command runners and network tools refused at load; ignored on `readsHome` repos), exec'd directly by fushid with no shell at the worktree root inside a Seatbelt sandbox reaching only the repo's allowed private `hosts` and session card-approved hosts (never global `internalHosts` or `docHosts`) with writes confined to the worktree and a fushid-private per-call temp folder, clone ref/log and `fushiHome` read denies, a fushid-built environment (no session-set variables), active descendant tracking and post-exit reaping (failing closed and marking the session if any descendant survives), a timeout (default 120 s, cap 1800 s) and head-and-tail output caps (64 KiB / 400 lines per stream); accepted risk: tests can print anything the check sandbox reads (the worktree, other fetched branches in FUSHI's clone via alternates' `objects/`, `readable`/`writable` folders, setup caches, packs) or reaches; formatter checks never launder pre-existing dirty files into clean writes; (2) `commit`, which verifies worktree git integrity first (plain `.git` dir, no symlinks or special files anywhere in `.git`, plain `.git/HEAD` on the session's branch descended from `baseRef`, async gitignored-skipping walk with no nested `.git`, no populated submodules, no foreign object alternates or `http-alternates`, `.git/config` containing only what fushid wrote), builds from a fresh fushid-private temporary index using git plumbing (`read-tree`, `add -A`, `write-tree`, `commit-tree` with the message on stdin — zero unsandboxed file writes — then `update-ref`) inside a dedicated Seatbelt sandbox (zero network, `.git` + private temp-index writes only) with locked git env/flags (`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_LITERAL_PATHSPECS=1`, `GIT_NO_REPLACE_OBJECTS=1`, `-c core.hooksPath=/dev/null`, no fsmonitor/commit-graph/multi-pack-index, `GIT_EDITOR=true`, `GIT_PAGER=cat`, no submodule recursion), returns fixed wording on error (never git's stderr), marks inside `beforeCommit` before advancing `HEAD` if staging untrusted worktree content, persists clean commit SHAs across restarts (`worktrees.clean_commits`, migration 41), and returns fushid's summary; (3) `repo_status`, read-only `status`, `diff` (against HEAD, staged or base) and `log` inside the same git Seatbelt sandbox (zero writes, zero network) with the same tree checks, refusing forged index flags (`assume-unchanged`, `skip-worktree`, unmerged, `intent-to-add`), comparing index blob OIDs against actual files on disk (`git hash-object --no-filters`), verifying every commit in `<base>..HEAD` against persisted clean commits, locked git env, fixed safe flags (`--no-ext-diff`, `--no-textconv`, never `--no-index`), fixed error wording, and untrusted-content/commit marking before returning. The coding prompt directs sessions to these three tools and warns that Bash git or test runs mark. Rollback: older releases refuse a repos.yaml with `checks` — remove `checks` before rolling back; migration 41 is additive and ignored by older releases (coding walkthrough §2.12, safeguards §4) | (user) | settled (owner, 2026-12-20, "FUSHI runs checks and commits; no shell-command trust parsing"; owner chose B, 2026-12-21: background calls are judged like foreground) |
| The pack editor sees FUSHI's own blocked-host observations, labelled; the card names their source (2026-12-21). Live, after a pack tool failed on an undeclared host, the owner asked FUSHI to fix it without retyping the host name: the chat session's diagnosis couldn't name the blocked host and the pack editor had no access to what FUSHI's own proxy and sandbox had blocked, so the editor stalled while the owner had to look up and retype the host by hand. Now fushid passes the pack editor a separate, clearly labelled `observations` block listing each loaded tool's health state and up to 10 validated blocked hosts or blocked writable folders recorded by FUSHI's proxy/sandbox in the last 7 days (exact non-loopback hostnames/IPv4 ≤ 253 chars, normalised owner-home folders passing `toolFolderRefusal` ≤ 160 chars; no tool output or arguments). The block is labelled as FUSHI's own observations — not owner words and not instructions — usable only to carry out what the owner's own typed words asked for, never for unrequested changes. A deterministic guard refuses any observation-sourced host or writable-folder addition unless the owner's typed words either named that exact host or path, or explicitly asked about host/domain or folder/path (EN or CJK) for that named tool (general requests like "fix doc_comment" or "fix it" are refused, directing the editor to call `give_up` quoting the observed host or folder so the owner can confirm in their own words) and the observation belonged to that tool; when allowed, the owner's approval card keeps the host/path in full and flags its source next to it ("added from a blocked call FUSHI saw at …; not in your typed words"). Owner-session `pack_request diagnose` and tool-health status also name validated blocked hosts and writable folders, while `tool_health` SQLite rows, `tool.health`/`tool.diagnosis` audit rows, credential-file paths, invalid paths and group/job sessions still hide them. Also replaced misleading "install it from the terminal" pack-card refusals (no such CLI command exists) with splitting the change/pack or copying into `~/.fushi/packs/` by hand (config-requests walkthrough §3.8, safeguards §2.9) | (user) | settled (owner, 2026-12-21, "the pack editor sees FUSHI's own blocked-host observations, labelled; the card names their source") |
