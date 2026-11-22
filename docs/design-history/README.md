# Design history

The walkthroughs in [`docs/m0/walkthroughs/`](../m0/walkthroughs/) are FUSHI's design history. Each one covers one feature: the journeys people take through it, the contract the code follows, the owner's decisions and why they were made, and the gaps that were left. They were written before the code and kept up to date as it was built. Many files and tests link to them, so they stay where they are. This page is an index, not a copy.

The design itself is [`design.html`](../design/design.html) (with a markdown copy, [`design.md`](../design/design.md)). The plan that makes FUSHI a generic project, with extension points for chat platforms, packs and other platforms, is [`genericity.md`](../design/genericity.md). The build order and each task's status are in [`tasks.md`](../m0/tasks.md).

A walkthrough's own status line is the current word on it. Where the code later moved on, the walkthrough says so at the top, or the design's decision log does.

## Walkthroughs

### Running FUSHI

| Walkthrough | What it decided | Status |
|---|---|---|
| [LaunchAgent](../m0/walkthroughs/launchagent.md) | How `fushid` runs on the Mac: the LaunchAgent, clean shutdown and restart, logs, and the environment sessions get from the owner's login shell. | Built offline (2026-11-15) |
| [`fushi` command](../m0/walkthroughs/fushi-command.md) | The terminal command: what it shows and does over the console socket, and how it reports when `fushid` is down. | Built offline (2026-11-14) |
| [Console protocol](../m0/walkthroughs/console.md) | The rules of the local console protocol that the schemas alone don't show. | Questions resolved by the owner; partly superseded (stop and start replaced pause and resume). [`docs/protocol/v1.md`](../protocol/v1.md) is current |
| [Upgrade](../m0/walkthroughs/upgrade.md) | Upgrades from the owner's DM: try a release before committing to it, keep a registry schema the previous release can still run on, and download releases from GitHub. | Decided (2026-11-17); built offline (2026-11-18), except the live rollout |
| [Usage metrics](../m0/walkthroughs/metrics.md) | A few honest numbers to judge the live trial: one weekly report in the owner's DM, plus `/fushi stats` and `fushi stats`. | Decided and built offline (2026-11-15); draft days not built |
| [Eval suite](../m0/walkthroughs/evals.md) | Replaying about 20 real cases offline through the real turn pipeline, graded by code checks and an AI judge the owner spot-checks. | Decided (2026-11-15); recording, replay and grading built offline |

### Chats, sessions and replies

| Walkthrough | What it decided | Status |
|---|---|---|
| [Routing and sessions](../m0/walkthroughs/sessions.md) | How a message in a chat finds its episode and session, the session profiles, and how Agent SDK sessions are run. | Built offline (2026-11-12) |
| [Follow-ups](../m0/walkthroughs/followups.md) | A message for a turn that is still running joins it at its next tool call, instead of waiting for the next turn. | Decided and built offline (2026-11-16); not live yet |
| [Replies](../m0/walkthroughs/replies.md) | The reply path: the checks every reply passes before it is sent, and the outbox that sends it once. | Built offline (2026-11-12) |
| [Owner commands](../m0/walkthroughs/owner-commands.md) | The owner's `/fushi` commands in the DM, and the cards that go with them. | Built offline (2026-11-13) |
| [Scheduler](../m0/walkthroughs/scheduler.md) | Jobs and follow-ups on a schedule: how a run becomes a session turn, missed slots, limits and the audit. | Built offline (2026-11-13) |
| [Topics](../m0/walkthroughs/topics.md) | Long-running topics (incidents and projects) that link work across chats, and their lifecycle. | Built offline (2026-11-14) |
| [Coordinator](../m0/walkthroughs/coordinator.md) | What makes the owner's DM feel like one assistant across separate sessions, and a coding tree's setup step. | Decided (2026-11-17); the setup step built, the rest design only |

### Safety

| Walkthrough | What it decided | Status |
|---|---|---|
| [Safeguards](../m0/walkthroughs/safeguards.md) | The defence against prompt injection: the Rule of Two, the network floor, taint, the quarantined researcher, and the residual risks accepted. | Decided (2026-11-19); steps 1 to 5 built, the rest not built |
| [Approvals](../m0/walkthroughs/approvals.md) | Approval cards for risky actions: what is held, what the card shows, and that only the exact recorded call is released. | Built offline (2026-11-13) |
| [Write scope](../m0/walkthroughs/write-scope.md) | Where owner sessions may write, folder grants, the places never writable, and the install action. | Built offline (2026-11-18); not live-checked |
| [Agent runtime](../m0/walkthroughs/runtime.md) | The port between FUSHI and the agent SDK: every tool call passes through FUSHI first and fails closed. | Built offline (2026-11-15) |

### Code and repos

| Walkthrough | What it decided | Status |
|---|---|---|
| [Coding sessions](../m0/walkthroughs/coding.md) | Coding sessions: the repo registry, a tree per session, the coding profile, and opening draft changes through a pack's code-host tools. | Decided and built offline (2026-11-14) |
| [Repo clones](../m0/walkthroughs/repo-clones.md) | FUSHI reads and codes in its own clones of each repo, never in the owner's checkout. | Decided (2026-11-16); built except the live checks |
| [Workspace tools](../m0/walkthroughs/workspace.md) | The `workspace`, `workspace_fetch` and `workspace_request` tools: a session's view of the repos, fetching, and asking for changes. | Built offline (2026-11-18); not live-checked |

### Knowledge and packs

| Walkthrough | What it decided | Status |
|---|---|---|
| [Knowledge](../m0/walkthroughs/knowledge.md) | The pack format and the knowledge library: doc classes and audiences, the index, docs read from registered repos, and the pack policy. | Built offline (2026-11-14), with later additions |
| [Skills and packs](../m0/walkthroughs/skills.md) | Skills as pinned snapshots, the lock that says which session gets which skill, output reducers, passthrough tools and enum aliases. | Core built offline (2026-11-15) |

## Research notes

| Note | What it found |
|---|---|
| [Follow-ups probe](../notes/followups-probe.md) | How the agent SDK takes a message sent during a running turn, checked before the follow-ups code used it. |
| [Runtime: Codex](../notes/runtime-codex.md) | Whether Codex could host a FUSHI session with the guard intact: yes through its app server, with medium-high confidence, from reading the source. |
| [Runtime: Cursor](../notes/runtime-cursor.md) | Whether Cursor could: partly, through its local SDK and fail-closed hooks; its cloud API and CLI are not suitable. |
