# Concepts

The ideas FUSHI is built from, one short section each, with a link to where the detail lives. The terms mean the same thing everywhere in these docs; the full glossary is design §1 ([`design/design.md`](design/design.md)). For setting FUSHI up, start with the [quickstart](quickstart.md). For why it is safe, read the [security model](security-model.md).

## Persona and owner

A **persona** is one agent identity: a `fushid` process, its config and its own chat identity (its own bot app), memory, registry and audit log. Its files live in `~/.fushi/personas/<persona>/`. This release runs one persona, `fushi`; the persona ID is already part of every path, so a second one needs no migration later (design §17).

The **owner** is the one person who runs FUSHI on their own machine. Only the owner has owner powers: approving risky actions, changing the allowlist, managing memory, jobs and packs. The owner acts only through the **owner channels**: their DM with the bot and the `fushi` command on this machine. `acl.yaml` names the owner by an internal ID (`<adapter>:<platform id>`, such as `lark:ou_0123`) and their organisation's tenant. `fushi init` finds both from one DM you send the bot.

**Tiers** (T1 team, T2 internal guest, T3 external) are designed for M1 and **not built**. Today there is only the owner, plus the people in the groups the owner allowlisted ([genericity plan](design/genericity.md#11-who-an-install-serves)).

## Chats, episodes and sessions

A **chat** is one group or DM. Its members are the audience for everything posted in it, and it is a hard boundary: a session reads and writes only its own chat.

- **The owner's DM** is always served and needs no ACL entry.
- **Groups** are served only when they are on the **allowlist** in `acl.yaml`. When you add FUSHI to a group, it sends you a setup card; your tap on Allow writes the entry. Each entry has:
  - a **mode**: `mention` (FUSHI answers when @mentioned), `active` (every message), or `post_only` (only the owner is heard there, and FUSHI posts only on the owner's explicit instruction);
  - **whom it answers**: `everyone`, or a list of people;
  - a **kind**: `team` (the default) or `oncall`, which sets how playful FUSHI may be there (the context dial);
  - optional switches: `allowExternalMembers`, `userLevel: allowed`, and a short `handle`.

  Every key is in the [config reference](reference/config.md).
- **Alert sources** are bots whose messages FUSHI reads as data, never as instructions.

Inside a chat, an **episode** is one line of discussion: a thread, or a run of related messages. FUSHI keeps this bookkeeping itself and never names an episode to anyone. A **session** is the agent's conversation for one episode in one chat. Its audience never changes. Between turns its process stays warm for a while, then closes, and the next turn resumes it. In a group, a small model routes a message to its episode ([sessions walkthrough](m0/walkthroughs/sessions.md#3-router-contract)).

**The owner's DM is one conversation** (owner decision 2026-12-13): every message in its main timeline goes to it, the way a Claude Code session works, and only `/fushi new` ends it; idle time, restarts and upgrades don't. A message sent while FUSHI is working reaches the running turn at its next step. A quote-reply brings the quoted message in as context. For a separate discussion, reply in a Lark thread: each thread is a conversation of its own, and FUSHI answers in it. Each coding session lives in its own thread under its header, where you talk to it; a quote-reply of one of its messages reaches it too, and so do replies to a job run's messages ([sessions walkthrough §3a](m0/walkthroughs/sessions.md#3a-the-owners-dm-one-conversation-and-threads-owner-decision-2026-12-13)).

A **topic** is a shared, append-only log about one subject, an incident or a project, that several chats' sessions read and add to. Only `fushid` creates one: from a key two allowlisted chats share (such as an alert ID), or on the owner's request. The model may only suggest one. Each entry is group-safe or owner-only ([topics walkthrough](m0/walkthroughs/topics.md#21-what-a-topic-is-and-is-not)).

## Profiles

A session's **profile** fixes its tools, sandbox, memory and network for its whole life. The chat sets it, or, for a coding session, the brief that started it.

| Profile | Where | What it gets |
|---|---|---|
| **owner** | the owner's DM | a shell and file tools in a sandbox, the web, memory, people notes, knowledge, topics, the pack tools that list `owner`, and the owner's skills |
| **owner, tainted** | the owner's DM, once the session read outside content | the same profile narrowed: no network, no `WebFetch` or `WebSearch` (it uses the researcher instead), folder grants paused, FUSHI's basic environment only, and no way to post out. You send its text on yourself with `/fushi send` |
| **group** | an allowlisted group | no shell, file or web tools; only typed tools that list `group`, the chat's own history, its topic's group-safe entries, and knowledge its audience may see |
| **coding** | a coding session in the owner's DM, started by an approved brief | its own coding tree of FUSHI's clone of the repo, a sandbox that reads only its own places (unless the repo sets `readsHome`), `push_branch`, `draft_mr` (a draft or ready) and `update_mr`; no chat history, people, knowledge or memory beyond the repo's own |

A job run takes its destination's profile. Why each profile is shaped this way is the Rule of Two ([safeguards](m0/walkthroughs/safeguards.md#2-the-rule-of-two)). Coding sessions are in the [coding walkthrough](m0/walkthroughs/coding.md); FUSHI's own repo clones in [repo clones](m0/walkthroughs/repo-clones.md).

## Packs

A **pack** is a folder that brings one environment's tools and knowledge. It holds:
- `pack.yaml`: its name, version and `schemaVersion`;
- **tool manifests** (`tools.yaml`): typed tools, each an argv template FUSHI's runner fills in and runs, never through a shell, with the data class of what it returns and the profiles that see it. A **passthrough** tool lets owner sessions run a CLI's read subcommands, checked argument by argument;
- **skills** (`skills/<name>/SKILL.md`): instructions for owner sessions. A skill grants no power: typed tools are the only power of group and coding sessions. Which skills each kind of session gets is the persona's `lock.yaml`, changed with `/fushi skills enable` and `disable`;
- **knowledge** docs (`knowledge/`), with an index;
- **policy** (`policy.yaml`): ID patterns, person-identifying patterns and alert-card shapes.

FUSHI ships two generic packs: `git` (read-only code search, read and history at a commit) and `knowledge` (the one thin skill that says how to use the library). Every other pack is a reviewed copy you put in `~/.fushi/packs/<name>/` and list in `config.yaml`'s `packs`. Nothing loads because it sits in a folder. A pack can add checks, but never remove one, widen a sandbox or add prompt text. Writing one: the [pack-authoring guide](guides/pack-authoring.md). The rules: [skills and packs](m0/walkthroughs/skills.md#1-the-rules).

## Knowledge

**Knowledge** is what is true: curated docs, written by people, in the packs' `knowledge/` folders (or read from a registered repo's tracked files). Sessions read it only through FUSHI's `knowledge_search` and `knowledge_read`. Each doc has a **class**, and FUSHI applies it on every call:

| Class | Who can read it |
|---|---|
| `group-safe` | the owner's DM and every allowlisted group |
| `restricted` | the owner's DM, and the chats whose handle the doc's `audience` names (never one with members from outside your organisation) |
| `owner-only` | the owner's DM only; also the class of a doc that names none |

A doc a session may not read looks exactly like one that doesn't exist. After a session reads an owner-only doc, or a restricted doc whose audience leaves a group out, a post to that group needs the owner's tap. Details: [knowledge walkthrough](m0/walkthroughs/knowledge.md#23-doc-header).

Knowledge, memory and topics are three separate stores, and none feeds another on its own.

## Memory

| Store | What it is | Who reads it | Who writes it |
|---|---|---|---|
| **Persona memory** | facts the owner told FUSHI to keep, plain markdown, each entry typed `style` or `other` | owner sessions, through `recall`; every session's prompt gets the `style` entries only | owner sessions, through `remember`, and `forget`, `undo` and `tidy` on the owner's own words. A session that read outside content needs the owner's tap to write |
| **People notes** | one record per person: name, role, team, notes | owner sessions; a group session sees only its members' name, role and team (`who_is`) | only the verified owner (`/fushi person`, or an owner session on the owner's own message) |
| **Repo memory** | FUSHI's memory for one registered repo | that repo's coding sessions | that repo's coding sessions |

Every change is recorded with its diff, so any can be undone. FUSHI never reads or writes your own Claude Code memory. Design §13 has the rules.

## Approvals and cards

Some actions are risky whatever the session read: an install, a folder write grant, a host allow, a coding brief, a job, a destructive command, an upload. The **guard**, FUSHI's hook on every tool call, holds such a call and sends the owner a **card** showing exactly what will run. Only the owner decides, on the card or with `fushi approvals decide`, and an approval releases exactly that call. A card unanswered for 24 hours expires as denied. Group requests beyond the group profile reach the owner the same way (`ask_owner`). Which cards remain, and why: [safeguards](m0/walkthroughs/safeguards.md#27-the-cards-that-remain). The card contract: [approvals walkthrough](m0/walkthroughs/approvals.md#2-card-and-decision-contract).

The **floor** is what no tap allows from chat: changing FUSHI itself, its config, packs, secrets and records.

## Jobs and follow-ups

A **job** is a task you set up: a schedule, a brief and a destination chat, created by your tap on a job card. Each run is an ordinary session in that chat. A **follow-up** continues a session later, at a time ("remind me at 5") or when a condition holds ("when CI passes"), checked with a pack tool. Both stop with the kill switch. See the [scheduler walkthrough](m0/walkthroughs/scheduler.md#21-job-model).

## Stopping

`/fushi stop` as a reply stops one session. `/fushi stop all`, Stop on the controls card, or `fushi stop` is the **kill switch**: everything stops, nothing new starts, and FUSHI stays stopped across restarts until you start it again. See the [runbook](runbook.md#stopping).
