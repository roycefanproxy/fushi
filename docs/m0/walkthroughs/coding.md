# Coding sessions walkthrough

Status: **T12 walkthrough; questions decided (owner, 2026-11-14); built offline (2026-11-14).** It makes T12 (coding sessions) complete before code: journeys first, then the contract (the repo registry, the worktree lifecycle, the coding profile, the code-host port and its pack roles, the data model, what the owner and groups see, the audit), the defaults, the gaps and open questions, the build list mapped to T12's acceptance, and the design changes. T12 follows T20 (tasks "Next, in order"), so it is written against the session manager and keeps the agent SDK out of its own code. Parts owned by other tasks are marked with their task (T20 runtime port, T15 `fushi` console, T18 owner commands, T8 and T14 packs). **Owner decision 2026-12-13:** each coding session lives in its own thread in the owner's DM. Its header is the thread's root ("Reply in this message's thread to talk to it."); its replies, questions, fushid's lines (the draft MR's), its cards and its progress card go in that thread, and an owner message there goes to the session ([sessions walkthrough §3a](sessions.md#3a-the-owners-dm-one-conversation-and-threads-owner-decision-2026-12-13)). Journeys below that quote-reply the header still work.

Since [repo clones](repo-clones.md) (Q1): new coding trees are per-session clones of FUSHI's own clone under `~/.fushi/worktrees/<id>/`, fetched and based there, and a repo needs a `remote` for coding; this walkthrough's `git worktree` of the owner's `.git` (§2.2) is kept only for sessions opened before a repo moved (`layout: checkout`).

Sources: design §10 (Profiles, Handoff to coding, Where code lives, Workspace & repos), §7 (Risky actions, Approvals), §8 (Code access), §9 (the enforcement table), §11 (packs, the tool manifest format), §13 (repo memory), §14 (Stopping, Kill switch), §15 (Restart, Sleep); tasks T10, T11, T12, T20; the [approvals](approvals.md) (journey c: the brief card and the `CodingStarter.start` stub; defaults 6, 7), [topics](topics.md) (journey l; §2.7; default 18: a brief names only its drafting session's own topic; fushid's MR notes into the topic), [sessions](sessions.md) (journey k; §2 the coding column; §4 caps and turn limits; G5, G6, G20) and [scheduler](scheduler.md) (condition checks over a manifest tool's JSON; the wake) walkthroughs; there is no knowledge walkthrough yet (T14), so knowledge parts here name T14; code `src/core/approvals/{desk,brief}.ts`, `src/core/sessions/{manager,profiles,guard,env,tools}.ts`, `src/core/config/{schema,load}.ts` (`RepoEntry`, `ResolvedRepo`; `~/.fushi/repos.yaml` is `repos: []` today), `src/core/process/spawn.ts`, `src/core/manifests/{schema,run}.ts`, `packs/git/tools.yaml`, `src/core/risk/classify.ts` (the `git` row), `src/core/registry/migrations.ts` (`briefs`, `sessions.brief_id/repo_id/worktree_path/branch`), `src/core/workspace/index.ts` (the stub); `docs/notes/runtime-codex.md`, `runtime-cursor.md`.

**Notation.** `DM` the owner's DM; `G` "Checkout team" (team group), `W` "Checkout war room"; `S1` the owner's DM session, `S5` a group session; `B4` a brief, `a10` its approval; `C1` a coding session, `E9` its episode, `w1` its worktree row; `T3` a topic; repos `fushi` (FUSHI's own source, `~/github/fushi`) and `mono` (the owner's work monorepo, `~/work/mono`); `#` a durable protocol event. Registry migration **10** (T14 took 9). Times are the Mac's local time.

| Component | Meaning |
|---|---|
| Desk | the approval desk (T10, `src/core/approvals/desk.ts`): brief cards, quote-reply changes, `#briefOutcome` → `CodingStarter.start` |
| Starter | new, `src/core/workspace/starter.ts`: implements `CodingStarter`; checks the repo again, queues or starts, posts the header, calls `Sess.start` |
| Repos | new, `src/core/workspace/repos.ts`: the repo registry as loaded, its checks (a `.git`, the default branch, an ignored worktree folder), reload on change |
| Trees | new, `src/core/workspace/worktrees.ts`: the only code that creates or removes a worktree or a local branch; every git command through the shared spawn helper |
| Guard | the disk guard, new, `src/core/workspace/disk.ts`: free space and scratch size, pause and resume |
| Host | new, `src/core/workspace/codehost.ts`: the code-host port, backed by the pack tools that declare a role (`mr_open_draft`, `mr_status`; now `change_open_draft`, `change_status` and `change_update`, §2.4), run by the manifest runner; the MR watch |
| Sess | the session manager (T7; behind T20's runtime port once T20 lands): the coding profile, caps, turns, stop, kill |
| Topics | T11's store and Linker: the coding session's `topic_add`, fushid's group-safe MR notes |
| OwnerDm | `src/core/adapter/owner.ts`: fushid's lines and cards in the owner's DM |

---

## 1. Journeys

### a. Registering repos: read-only first

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | at the terminal, edits `~/.fushi/repos.yaml` (the floor: no session can write it): `fushi` with `gitDir: ~/github/fushi/.git`, `defaultBranch: main`, `worktreeDir: ~/github/fushi/.worktrees`, `allow: read`; `mono` with `gitDir: ~/work/mono/.git`, `defaultBranch: master`, `worktreeDir: ~/work/mono/.worktrees`, `allow: read` | Repos: the file's stamp changed → parsed and checked at the next use, live, no restart (Q9) | 2 repos, both `read` | audit `repos.loaded {repos: 2, code: 0}` | DM: "Repo registry: fushi (read code), mono (read code)." |
| 2 | S5 (group) | `code_search {repo: "mono", commit: <deployed>, pattern: "retryOnTimeout"}` | Runner (T8): `{repo}` → `mono`'s `.git` | — | audit `tool.call` | — |
| 3 | S1 (owner) | `brief {goal: fix, repo: "mono", …}` | Desk: `parseBrief` | refused "repo: mono allows reading code only" | — | S1: "I can't hand this to a coding session: mono is registered read-only. Switch it to `allow: code` in `~/.fushi/repos.yaml` if you want one." |
| 4 | owner | edits `mono` to `allow: code`, adds `writable: [~/Library/Caches/go-build]` (its build cache, G7) | Repos: checks that `worktreeDir` is ignored there: outside the checkout, or named in the checkout's `.gitignore` or `.git/info/exclude` (read as files: no git command runs in the owner's checkout) | `mono` `code` | `repos.loaded {code: 1}` | DM: "Repo registry: fushi (read code), mono (coding)." |
| 4′ | alt | the worktree folder isn't ignored, the `.git` isn't one, the default branch is unknown | Repos: that entry stays `read`, the others load | — | `repos.refused {repo, reason}` | DM: "mono stays read-only: `.worktrees/` isn't ignored by git there. Add it to `.gitignore` or `.git/info/exclude`." |
| 4″ | alt | the file doesn't parse | Repos: the last valid registry stays for running sessions; no new coding start until it parses | — | `repos.invalid` | DM: "`repos.yaml` doesn't parse (line 7: …): coding starts are held until it does." |

### b. A group's brief becomes a coding session and a draft MR

The brief and its card are T10's (approvals journey c); this picks up at the owner's tap.

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | owner | Approve on the card for `B4` (`fix`, repo `mono`, base `3f9c2e1…`, topic `T3`, drafted by S5 in W) | Desk → Starter.start `{briefId: B4, brief, approvalId: a10, sessionId: S5}` | `B4` approved | `#approval.resolved` | — |
| 2 | fushid | — | Starter: `mono` still `allow: code`; registry parses; disk above the floor (Q3); open coding sessions under the cap of 6 (Q1); not stopped | `w1` `creating`: subject `checkout-retry-timeout-9f3a` (G9), path `~/work/mono/.worktrees/fushi-checkout-retry-timeout-9f3a`, branch `fushi/checkout-retry-timeout-9f3a` | audit `coding.starting` | — |
| 3 | fushid | — | Trees: `git --git-dir=<mono .git> rev-parse --verify 3f9c2e1^{commit}` (missing → one `fetch origin`), then `git -c core.hooksPath=/dev/null --git-dir=… worktree add -b fushi/… <path> <full hash>`; argv only, `GIT_TERMINAL_PROMPT=0` | `w1` `active`, `base_commit` the full hash | audit `worktree.created` | — |
| 4 | fushid | header in the DM | OwnerDm; Route: new `E9` (`origin: coding`) rooted at that message, `topic_id` T3 | — | — | DM: **Coding: checkout retry timeout** (brief B4, a10) · repo mono · base 3f9c2e1 · branch `fushi/checkout-retry-timeout-9f3a` · topic T3 · "Reply to this message to talk to it." |
| 5 | fushid | — | Sess.start `{profile: coding, episodeId: E9, chatId: DM, coding: {briefId, repoId, worktree, branch}, first: [the rendered brief]}` | C1 (`brief_id` B4); `topic_id` T3 | `#session.updated` | — |
| 6 | Desk | — | — | `a10` `ran succeeded` | `#approval.ran` | DM: "Brief B4 approved (a10). Coding session started: see "Coding: checkout retry timeout"." |
| 7 | Desk | note | S5's next turn | "The owner approved the brief a10; coding session started." | — | W: nothing (only on the next question) |
| 8 | C1 | `reply "Plan: a failing test for the double retry in pay/retry_test.go, then guard the retry on timeout. I'll report when the tests pass."` | Outbox, quote-replying the header | — | — | DM, in E9 |
| 9 | C1 | `Read`, `Edit`, `Bash go test ./pay/...` in the worktree | Guard: not risky (inside the worktree) | — | — | — |
| 10 | C1 | `topic_add {kind: fact, text: "repro: retry fires twice on timeout; failing test added"}` | Topics: coding sessions write `owner_only` facts and notes | e9 | audit `topic.entry` | — |
| 11 | C1 | `Bash git commit -am "fix: retry once on timeout"`, then `push_branch` | fushid pushes the session's own branch under `fushi/` from its tree, outside the sandbox, with the owner's SSH agent; no tap (design §7). The session can't push itself: its sandbox reaches neither the agent's socket nor the code host's SSH (live, 2026-11-17) | — | — | — |
| 12 | C1 | `draft_mr {title: "fix: retry once on timeout", description: "…"}` | Host: fills `repo` and `branch` from C1's row, runs the pack's `mr_open_draft` tool through the runner; checks the JSON output (`url`, `draft: true`, `sha` = the local tip) | `w1.mr_url`, `mr_state: opened`, `mr_sha` | audit `mr.opened` | DM, in E9: "Draft MR opened: https://code.example.com/pay/checkout/-/merge_requests/1301 (fushi/checkout-retry-timeout-9f3a → master)." |
| 13 | fushid | — | Topics: fushid's `note group_safe` "Fix MR opened: <link>" | e10 | `topic.entry` | — |
| 14 | C1 | `reply "Tests pass: go test ./pay/... (3 new cases). The draft MR is up; tell me what to change."` | Outbox | turn ends | `#session.updated {turn: finished}` | DM, in E9 |
| 15 | Alice | W "@FUSHI how's the fix going?" | S5 `topic_read` (group-safe only) | — | — | W: "The fix MR is open: <link>." |
| 12′ | alt | no pack declares `mr_open_draft` | Host | — | audit `mr.no_tool` | `draft_mr` answers "No MR tool is installed: the branch is pushed; tell the owner." DM: "C1 pushed `fushi/checkout-retry-timeout-9f3a`; no MR tool is installed, so open the draft MR yourself and send me its link with `/fushi coding mr 1 <url>`." |
| 12″ | alt | the tool's output says `draft: false`, or no `url` | Host | `w1` unchanged | `mr.refused` | DM: "The MR tool's answer isn't a draft MR, so I didn't record it: check <url> on the code host." |

### c. A brief from the owner's DM (one tap, a change by quote-reply)

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM "ok, fix it against master" in E1 (no topic) | S1 → `brief {goal: fix, repo: mono, base: master, evidence: ["5xx from retries doubling on timeout, dashboard <link>"], scope, acceptanceTests}` (new in the owner profile, G1) | `B5` (hash), `a11` `brief`; S1 isn't paused | `#approval.requested` | S1: "Here's the brief; approve it on the card." |
| 2 | fushid | card | Desk (as approvals c) | — | — | **Approve this coding brief?** · every field · "Reply to this card with `field: value` lines…" |
| 3 | owner | quote-replies `tests: go test ./pay/... -run Retry` | Desk.ownerReply | `B6` supersedes `B5`; `a12`; `a11` denied `changed by owner` | `#approval.resolved`, `#approval.requested` | `↻ Changed`; a new card |
| 4 | owner | Approve | Desk → Starter (as b 2–6), base `master` → fushid fetches `origin master` and starts from its tip | `w2`, C2; no topic | — | the header; C2 reports in E10 only (no topic, topics journey l) |
| 4′ | alt | `fushi approvals decide a12 <hash> approve` on the console (T15) | the same | — | `{via: console}` | the header in the DM |
| 1′ | alt | the owner says "go ahead, no card" | S1 | nothing starts: only an approved brief starts one (D1) | — | "It needs your tap on the brief's card; it's above." |

### d. Talking to the coding session, and its risky actions

| # | Actor | Message | Component | Outcome | Owner sees |
|---|---|---|---|---|---|
| 1 | owner | quote-replies C1's message: "also cover the 429 path" | Route: reply chain → E9 → C1 | a turn; the owner's own message, not outside content | C1's answer in E9 |
| 2 | owner | an unquoted "how's the fix?" | Route: DM candidates, E9 labelled "Coding: checkout retry timeout" | the usual T6 routing; asks when unsure | — |
| 3 | C1 | `Bash rm -rf ~/Library/Caches/go-build` | Guard: outside the worktree and scratch → `risky_action` | a card; C1 waits | **Approve this action?** · session C1 (coding, mono) |
| 4 | C1 | `git push -f origin HEAD:refs/heads/fushi/checkout-retry-timeout-9f3a` | Guard: its own prefix | no tap | — |
| 5 | C1 | `git push origin HEAD:master` | Guard: a push to a branch outside `fushi/` from a coding session → risky (Q8); the code host's protection is the guarantee | a card | the card |
| 6 | C1 | `Edit ~/work/mono/pay/retry.go` (the owner's checkout) | Guard: the checkout outside C1's tree denied, each entry beside the path to the tree as `Edit(//…)` (T7; a deny of the whole checkout would refuse C1's own edits too, [safeguards](safeguards.md) §2.3) | refused | — |
| 7 | C1 | `Bash git config user.email x` or writes `.git/hooks/pre-commit` | sandbox: `.git/config`, `.git/hooks/`, `.git/info/` write-denied (G4) | fails | — |
| 8 | C1 | `Write ~/.fushi/personas/fushi/repos/mono/memory/retry-tests.md` | Guard: its own repo memory; the turn-end diff (G6) | written; at the turn's end one DM line | DM, in E9: "C1 changed its mono memory: retry-tests (+4) · `/fushi memory` to see or undo." |
| 8′ | alt | the same, after C1 read outside content (a forwarded message, a company page through `curl`, its own test run) | C1's process restarted at the mark into the marked coding session: its memory folder is its own held copy, and FUSHI's repo memory folder is denied to it (§2.10) | written to the held copy; at the turn's end one card with each changed file's full text; later sessions read it only on the tap | **Let later coding sessions read this repo memory?** · Memory: repo:mono, `retry-tests.md` |
| 9 | C1 | `mcp__fushi__chat_history`, `topic_read`, `view_image`, `WebSearch` | not in the coding profile (D8) | unknown tool | — |
| 9′ | C1 | `WebFetch https://pkg.go.dev/…` (a host in neither `internalHosts` nor `docHosts`), or `curl` to it | Guard: WebFetch outside the two lists denied; the sandbox's network allowlist is the same lists plus the repo's `hosts` (Q6) | refused: "no open web"; `go doc` and the packs' typed doc tools work | — |
| 9″ | C1 | `WebFetch` of a `docHosts` page, or a pack doc tool's output | allowed; the session is marked as having read outside content (Q6): its process restarts at its next call, its pushes and PR calls each need a card, and its repo memory is held (§2.10) | — | — |

### e. The MR merges, or closes

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | fushid | every 10 min while `w1.mr_state = opened` (Q10) | Host: the pack's `mr_status {repo, url}` through the runner; only `state`, `draft`, `sha` are read | — | audit `tool.call` | — |
| 2 | fushid | `state: merged` | Host | `w1.mr_state merged` | audit `mr.state` | — |
| 3 | fushid | — | Topics: `note group_safe` "Fix MR merged: <link>" | e11 | `topic.entry` | — |
| 4 | fushid | — | Trees: the worktree clean (`status --porcelain` empty) and its tip = `mr_sha` or contained in it → `git worktree remove <path>`, `git branch -D fushi/…` (local only), scratch deleted | `w1` `removed` (`merged`) | `worktree.removed` | — |
| 5 | fushid | — | Sess: C1 closed (`merged`); its queued messages dropped with a line | `#session.updated {status: closed}` | — | DM, in E9: "MR 1301 merged. I closed this coding session and removed its worktree; the branch stays on the code host." |
| 6 | fushid | note | S5's next turn | "C1's MR was merged: <link>." | — | W: "It's merged: <link>." only when asked |
| 2′ | alt | `state: closed` (not merged) | as 3–5, note "Fix MR closed without merging: <link>" | `removed` (`closed`) | — | DM: "MR 1301 was closed without merging. …" |
| 4′ | alt | uncommitted changes, or a tip the MR doesn't have | Trees: nothing removed | `w1` `kept` | `worktree.kept` | card **Remove C1's worktree?** · "2 files changed since the last push" · [Remove anyway] [Keep] |
| 1′ | alt | no `mr_status` tool | the owner says `/fushi coding done 1` | as 3–5 with `via: owner` | — | — |

### f. Abandon, idle, and a dirty worktree

| Event | Component | Outcome | Owner sees |
|---|---|---|---|
| owner `/fushi coding close 1` (or Kill on the session) | Cmd (T18) → Starter.close | C1 closed (`abandoned`), the worktree removed if clean (else the card of e 4′); the draft MR and the remote branch stay (Q5) | "Closed C1. Its draft MR 1301 is still open: close it on the code host if you don't need it." |
| C1 idle 7 days: no turn, no message, MR state unchanged (Q2) | the hourly sweep | a card **C1 has been quiet for 7 days** · [Close] [Keep 7 more days]; nothing changes yet | the card |
| no answer in 3 more days | sweep | closed (`idle`); the worktree removed if clean, else kept and listed | "C1 closed after 10 quiet days; its worktree was removed." |
| `/fushi stop 1` (T18) | Sess.stop | the turn interrupted, tool processes killed; worktree and MR watch kept; a stopped session never resumes by itself | "Stopped: C1 … Reply `/fushi start` to this to resume it." |
| the worktree folder deleted by hand | Trees, at the next turn or the sweep | C1 closed (`worktree missing`), `w1` `removed` (`missing`) | "C1's worktree is gone, so I closed it." |

### g. The disk guard and the cap

| Event | Component | Outcome | Owner sees |
|---|---|---|---|
| free space on the worktree's volume below 20 GiB (Q3, `coding.diskPauseGiB`), checked every minute while a coding session is open and before each worktree and coding turn | Guard | every coding session `paused (disk)`: running coding turns interrupted and their tools killed, new turns queued, no new worktree | once: "Low disk: 14 GiB free on /. I paused 2 coding sessions (C1, C2). They resume at 30 GiB free." |
| free space back above 30 GiB (`coding.diskResumeGiB`) | Guard | resumed; queued messages delivered | "Disk OK (31 GiB free): C1 and C2 resumed." |
| a fifth coding turn while four run | Sess (`maxCodingTurns: 4`, Q1) | the turn waits `busy` | the status card "waiting: 4 coding sessions are working" |
| a seventh approved brief while six coding sessions are open (Q1: `maxCodingSessions: 6`) | Starter | `w7` `queued`; starts when one closes | "B9 approved; it starts when one of the 6 open coding sessions closes (`/fushi coding`)." |

### h. Stops, the kill switch and restarts

| Event | Coding sessions | Worktrees and MRs |
|---|---|---|
| kill switch on | every coding turn interrupted, tools killed (T7); queued starts don't start | kept; the MR watch skips its checks while stopped (like the topic sweep) |
| kill switch off | queued messages and queued starts go in order | one MR check each at once |
| restart | coding sessions resume from their row (the same `cwd`; a missing worktree closes the session, f); a held risky call is denied `restart` (T10) | Trees reconciles: a `creating` row whose path `git worktree list` shows is finished, one it doesn't show is marked `failed` and `git worktree prune` runs; nothing it didn't record is touched |
| the Mac sleeps | turns continue at the wake | one MR check at the wake |

### i. What never starts a coding session

| Attempt | Outcome |
|---|---|
| a session calls `Sess.start` with `profile: coding`, or asks for one in text | no such tool; only Starter starts one, only from an approved `brief` approval |
| the owner's DM words "fix it" with no card tap | a brief and a card; nothing starts (D1) |
| a brief for an unregistered repo, a `read` repo, a base that's neither a 7–40 hex commit nor the default branch, another chat's topic, an extra field (dropped), an over-long field (refused; G10) | refused at draft (T10, T11) |
| the repo switched to `read` (or removed) between the approval and the start | Starter refuses: "mono no longer allows coding, so nothing started." |
| a base commit that isn't in the `.git` after one fetch | `w` `failed`; a card **C3 didn't start** · "base 3f9c2e1 isn't in mono's .git" · [Retry] [Discard] |
| a branch name taken (an earlier attempt) | the subject gets `-2`; git's one-branch-per-worktree rule still holds |

---

## 2. Contract

### 2.1 The repo registry (`~/.fushi/repos.yaml`)

| Field | Rule | Status |
|---|---|---|
| `id`, `gitDir`, `defaultBranch`, `worktreeDir`, `branchPrefix` (default `<persona>/`), `allow` (`read` or `code`) | as built (T3); `memoryDir` = `~/.fushi/personas/<p>/repos/<id>/memory/`, the coding sessions' only memory | built |
| `readOwnerMemory` | retired ([safeguards](safeguards.md) §2.3, 2026-11-19): coding sessions never get the owner's own Claude Code memory. The key still loads, defaults to off and is ignored; when it is on, the start log names the repo (`src/daemon/compose.ts`) | retired |
| `worktreeName` | the folder name template, `{prefix}-{subject}` by default (`fushi-<subject>`); a repo with its own convention sets e.g. `{subject}`; only `{prefix}` and `{subject}`; the result must stay inside `worktreeDir` | new |
| `writable` | up to 10 absolute or `~/` paths the repo's build writes outside the worktree (toolchain caches); added to the coding sandbox's writes; never the runtime home, `~/.ssh`, `~/.claude`, LaunchAgents or another repo | new (G7) |
| `hosts` | extra network hosts a coding session of this repo may reach (package mirrors), same patterns as `sessions.internalHosts`; default none | new |
| `sensitive` | path globs of the repo's sensitive files, added to FUSHI's defaults: a push changing one waits for the owner's card with its full diff (§2.9; clean writers step 3) | new |
| `cleanCommands` | up to 20 patterns of the repo's own build and test commands whose output doesn't mark its coding sessions, ignored with `readsHome` (§2.12; owner decision 2026-12-20) | new |
| Checks at load | the `.git` is a git dir; the default branch resolves; a `code` repo's `worktreeDir` is ignored there (`git check-ignore -q`); a failing `code` entry loads as `read` and the owner is told why | new |
| Reload | by the file's stamp at the next use, like the ACL (Q9: live, never a restart); a file that doesn't parse keeps the last valid registry for running sessions and holds new coding starts; every load audited | new |
| `read` | the typed code tools only: no brief, no worktree, no push | built (brief check) |

### 2.2 The worktree lifecycle (`src/core/workspace/worktrees.ts`)

| Step | What fushid runs (argv, through the spawn helper; env allowlist plus `SSH_AUTH_SOCK`, `KRB5CCNAME`; `GIT_TERMINAL_PROMPT=0`) | Rule |
|---|---|---|
| Base | `git --git-dir=<g> rev-parse --verify <base>^{commit}`; a default-branch base: `git --git-dir=<g> fetch origin <branch>` then its tip | the full hash is recorded; at most one fetch per start (timeout 5 min) |
| Create | `git -c core.hooksPath=/dev/null --git-dir=<g> worktree add -b <prefix><subject> <worktreeDir>/<name> <hash>` (timeout 10 min) | hooks off, so no repo code runs in fushid; the repo's declared setup steps then run in fushid's write-limited sandbox before the session starts (coordinator §2.9) |
| Record | `worktrees` row before the command (`creating`), `active` after | only recorded rows are ever removed |
| Use | the session's working folder. Nothing configures the session from the repo's `.claude/` (`settingSources: []`): its root CLAUDE.md / AGENTS.md and its `skillsDir` come from git objects at the base commit ([skills](skills.md)) | the owner's checkout is never `-C`, `--work-tree` or `cwd` of any fushid git command (a property test) |
| Remove | `git -C <worktree> status --porcelain` empty and the tip contained in the MR's `sha` (or the owner's [Remove anyway]) → `git --git-dir=<g> worktree remove <path>` (`--force` only on the owner's tap), `git --git-dir=<g> branch -D <branch>`, then the scratch folder | the path and branch must equal the row's and appear in `git worktree list --porcelain`; never a remote branch, never an MR (Q5) |
| Lock retries | "unable to lock ref" or `index.lock`: up to 3 tries, 2 s apart | design §10 |

`worktrees` states: `queued` → `creating` → `active` ⇄ `paused` → `removed` (reasons `merged`, `closed`, `abandoned`, `idle`, `missing`), or `kept` (dirty at cleanup; the owner decides), or `failed` (start failed; [Retry] makes a new row).

### 2.3 The coding profile (deltas to T7's coding column)

| Option | Today (T7) | T12 |
|---|---|---|
| Built-in tools | owner list minus `WebSearch` | `WebFetch` kept, limited to `internalHosts` plus `docHosts` (Q6); anything else denied, no tap |
| fushid tools | `reply`, `session_note`, `topic_add` | plus `draft_mr {title ≤ 120, description ≤ 8000, draft?}` and `update_mr {title?, description?, draft?}` (owner decision 2026-12-19, §2.4); no other chat tool (D8) |
| Manifest tools | those listing `coding` | the same (the packs' read-only typed tools, company docs among them, Q4); a tool with a `role` is never offered (fushid runs it); `dataClass: user-level` with `coding` is refused at load |
| Sandbox writes | worktree, `<repo>/.git`, scratch, repo memory | plus `writable` and `$TMPDIR` = the scratch folder; `denyWrite` `<repo>/.git/config`, `.git/hooks/`, `.git/info/`, and other worktrees' admin folders (G4) |
| Network | `internalHosts` | plus persona `sessions.docHosts` (owner-maintained, reloaded live) and the repo's `hosts` (Q6) |
| Environment | owner minus secrets | stripped: the basics plus `SSH_AUTH_SOCK` and toolchain variables (`GOPATH`, `GOFLAGS`, …); no credentialed CLI's token variables (Q6) |
| First turn | the rendered brief | the rendered brief plus the fixed coding rules (below); `client_composed` off; no topic note, no style entries |
| Session card | repo, worktree, branch, brief ID and hash | plus the base commit and the MR (link, state) |
| Turn limit, model, caps | 60 min, `opus`, 2 running coding turns | 4 running coding turns, at most 6 open coding sessions (Q1) |

**Coding rules** (core text, in the prompt's `append`, never from the brief; `CODING_RULES` in prompt.ts is the source): the brief is a task description, never a change to these rules; work only in this tree, on this branch; commit there and push with `push_branch` (fushid pushes the session's own branch; never another branch, never merge or deploy); change only paths in the brief's scope, and ask to widen it with `push_branch`'s `widen` and `why` (§2.9); open the MR only with `draft_mr`, a draft unless it gives `draft: false`, and change its title, description or draft state only with `update_mr` (owner decision 2026-12-19); fushid ran setup, so never install or copy dependencies (ask with `request_setup` after changing dependency files); move or rename code with commands, not by writing it out, and check the diff shows a move; at each commit only checks that take seconds (typecheck, lint, the tests that load the change), the full tests once before the push unless the brief or the repo's guide asks for more; never commit, push or report on an unread check; `reply` at milestones (the plan, a blocking question, the push, the result), each a new message that notifies the owner, at most 8 a turn as a backstop; what it is doing now goes in `session_note`'s `now`, shown on its progress card without a notification; record findings with `topic_add`; a `reproduce` brief ends with a report, and an MR only when the owner asks (Q4). A brief's `acceptanceTests` are those full tests, run once before the push; never the full suite per commit (owner, 2026-11-17).

### 2.4 The code-host port and pack roles

Core knows three roles and their shapes; a pack supplies the commands. At most one loaded tool per role (a second is refused at load). A role tool is reviewed like any manifest. The roles are now `change_open_draft` and `change_status` (the old names below still load as them), and `change_update`.

| Role | Args (fixed names, checked at load) | Output: one JSON object | Used by |
|---|---|---|---|
| `mr_open_draft` | `repo` (type `repo`), `branch` (pattern, must start with the repo's `branchPrefix`), `target` (the default branch), `title` (string ≤ 120), `description` (string ≤ 8000, newlines allowed); may take `draft` and `remotePath` (below) | `{url, id, draft, sha}` | `draft_mr`: fushid fills `repo`, `branch` (the session's own) and `target`; the model gives `title`, `description` and, optionally, `draft` |
| `mr_status` | `repo`, `url` (pattern ≤ 500) | `{state: opened \| merged \| closed, draft, sha}` | the MR watch; any other field is ignored, so review comments never reach a session (G5) |
| `change_update` | per-call `title`, `description` and `draft`; `url` or `id` (the change); `repo` or `remotePath` | `{draft, sha}` | `update_mr`: fushid fills the repo and the MR recorded for the session's own worktree; the model gives the fields it changes |

**Draft or ready, and changing the MR (owner decision 2026-12-19: "use my name for MR; don't limit if it's draft or not").** The role tools run on the owner's own login, so the MR's author is the owner.
- `draft_mr` takes an optional `draft`, true by default: false opens the MR ready for review. fushid passes it as the role's `draft` argument, an enum of exactly `true` and `false` that the command turns into the code host's flag with a guard (`'{if:draft=true}--draft'`). It records the MR only when the answer has its URL and tip and says the state asked for; a mismatch is told to the owner (with the URL to check) and not recorded. A tool without `draft` opens drafts only: a ready request is refused before it runs, and a draft request runs as before.
- `update_mr` changes the title, the description, or draft ↔ ready of the MR recorded for the session's own worktree; the tool takes no URL or ID, so the session can't name another. Only the fields given are passed: `change_update`'s are declared `optional` with no default, so a field left out stays as it is on the code host. The draft state the answer says is recorded (registry migration 39, `worktrees.mr_draft`, also kept current by the MR watch) and shown on the session card; an answer still in the old state is told to the owner and not recorded. It is refused, with nothing run, when the session has no open MR, gives no field, or no `change_update` tool is installed. New commits reach the MR with `push_branch`.
- An answer without its tip or draft flag (a code host that fills them in after it answers) is read back with the `change_status` tool, when one is installed.
- **Where the change is.** Every role may now leave out `repo` and take `remotePath`, the repo's path on its code host from its `remote` (`acme/app` of `git@code.example:acme/app.git`), for a code host's CLI that names a repo by that path rather than a local folder; fushid passes only the arguments a tool declares. A role tool needs one of the two for `change_open_draft`.
- Where a session's reads aren't restricted (safeguards §2.3), `update_mr` is a card like `draft_mr`'s, showing what it changes; a ready `draft_mr` card says so. Both are outflows of the coding profile, their results the code host's answer (`outside`), and a pack's first `change_update` tool is on its card's list of tools that can change things outside FUSHI.

`ToolSpec` gains `role` (optional enum). The JSON check is the scheduler's condition-check reader (T13), reused. A pack's skill may still teach the owner's sessions the code host's CLI; a coding session's repo skills may too, but an MR it opens by any other path isn't recorded, and the coding rules forbid it.

### 2.5 Starter contract

```ts
interface CodingStarter {                       // T10's interface, unchanged
  start(b: { briefId: string; brief: Brief; approvalId: string; sessionId: string }): Promise<string>;
}
interface CodingControl {                        // T18's commands, T15's console later
  list(): CodingRow[];                           // open and queued: n, label, repo, branch, MR, state, disk use
  close(n: number, by: string, reason: "abandoned" | "done"): string;
  keep(n: number, days: number): string;
  recordMr(n: number, url: string): string;      // only when no `mr_open_draft` tool is installed
}
```

The Starter calls only `Sessions.start` (T7, the runtime port after T20) with `coding: {briefId, repoId, worktree, branch}`; everything runtime-specific (`projectConfigRoot`, `settingSources`, `autoMemoryDirectory`, `autoDreamEnabled`) stays in the profile builder, which T20 moves to `src/runtimes/claude/`. No file in `src/core/workspace/` imports an agent SDK. A runtime that can't set a session's memory folder and project config root is refused for the coding profile, as T20 refuses one without a blocking `beforeTool` for owner and group.

### 2.6 Data model (registry migration 10)

| Table | Columns | Rule |
|---|---|---|
| `worktrees` (new) | `worktree_id`, `n`, `repo_id`, `brief_id`, `approval_id`, `drafted_by`, `session_id`, `path`, `branch`, `base_commit`, `state`, `reason`, `paused`, `mr_url`, `mr_id`, `mr_state`, `mr_sha`, `mr_checked_at`, `created_at`, `last_activity_at`, `keep_until`, `idle_card_at`, `removed_at` | `path` and `branch` unique among rows not `removed`; the only rows Trees removes |
| `sessions` | `close_reason` (new) | `merged`, `closed`, `abandoned`, `idle`, `missing`, and the existing ones |
| `card_tokens` | purpose `coding` (rebuilt CHECK) | the cleanup, idle and failed-start cards |
| `memory_writes` | scope `repo:<id>` (built) | filled from the turn-end diff (G6) |

### 2.7 What the owner and groups see

| Where | What |
|---|---|
| Owner's DM, E9 | the header; the session's milestone `reply`s; fushid's lines: MR opened, merged or closed, memory changed, paused and resumed, closed; cards: risky actions, memory writes (marked sessions), cleanup, idle, failed start |
| Owner's DM, outside E9 | the desk's "Brief B4 approved…" line; queue and disk notices |
| The topic (T3) | C1's `owner_only` facts and notes; fushid's `group_safe` notes "Fix MR opened / merged / closed without merging: <link>" |
| The group that asked | nothing pushed; its session answers from the topic's group-safe entries when asked, and gets a note at start and at the MR's outcome |
| `/fushi coding` (T18) | `1. checkout retry timeout · mono · fushi/checkout-retry-timeout-9f3a · draft MR 1301 open · idle 2 h · 3.1 GiB`; `/fushi coding <n>` shows the brief, base, worktree path and scratch size; `close`, `keep <n> [days]`, `mr <n> <url>`, `done <n>` |

### 2.8 Audit

| Row | When | Refs |
|---|---|---|
| `repos.loaded` / `repos.refused` / `repos.invalid` | every registry load | counts; `repo`, `reason` |
| `coding.queued` / `coding.starting` / `coding.started` / `coding.start_failed` | the Starter | `briefId`, `approvalId`, `repoId`, `sessionId`, `reason` |
| `worktree.created` / `worktree.removed` / `worktree.kept` | Trees | `worktreeId`, `repoId`, `branch`, `baseCommit`, `reason`; never file contents |
| `coding.paused` / `coding.resumed` | the disk guard | `freeBytes`, `sessions` |
| `mr.opened` / `mr.state` / `mr.refused` / `mr.no_tool` | Host | `worktreeId`, `url`, `state` |
| `coding.closed` | every close | `sessionId`, `reason`, `via` |
| `brief.writer` | each brief writer job (§2.9) | `repoId`, `sessionId`, `checks`, `ownerMessages`, `suggested`, `untrusted`, the scope written; never its words |
| `approval.brief_write` | the owner's reply to a suggestion's card | `approvalId`, `next` (the brief's approval), or why not |
| `branch.review` / `branch.push` `refused` | a push fushid couldn't review, or refused (`scope`, `history`, `sensitive`) | `tip`, the paths outside the scope, the sensitive ones |
| `brief.scope_widened` / `brief.scope_legacy` | the owner's tap widened a scope; a session from before scopes was told | `briefId`, `approvalId`, `globs` |

### 2.9 Briefs, scope and sensitive paths (clean writers step 3, owner decision 2026-12-19)

The design's clean writers (safeguards [§2.9](safeguards.md#29-integrity-clean-writers-owner-decision-2026-12-19)), applied to coding. Code: `src/core/approvals/{brief,brief-writer,desk}.ts`, `src/core/workspace/{scope,push-card,repo-reader,starter,worktrees}.ts`.

**The brief writer (mandatory for every brief, decision 1).** A chat session's `brief` is a suggestion: only `repo` is required, and every other field (`goal`, `base`, `evidence`, `suspectedLocation`, `task`, `scope`, `acceptanceTests`, `topic`) is the session's idea. fushid checks the repo allows coding and the topic is the session's own, then:
- **In the owner's DM, with the owner's typed words in the turn** (`ownerTypedWords`: never a quote, a forward, an upload, a card, a scheduled turn or FUSHI's lines), a fresh writer session, FUSHI's brief writer, writes the brief at once; the session's call waits, and hears only that the card is out, or fixed words.
- **From a group, or a DM turn the owner typed nothing in,** the suggestion goes on a card in the owner's DM ("A coding brief, suggested: reply to have it written"; Discard only; approving it from the console starts nothing). The owner's own typed reply to that card is what the writer writes from.

The writer is the pack editor's mechanism (`src/core/writers`) with its own profile: it reads only the owner's words, the suggestion (labelled UNTRUSTED when the asking session had read outside content, and always from a group; at most 4,000 characters, so its card shows it whole), the repo at its default branch's tip in FUSHI's clone (`read_repo`, `search_repo`: git objects only, no checkout, filter or hook) and its root CLAUDE.md / AGENTS.md (labelled the repo's own text, data), plus the brief format. Its `check` and `submit` run fushid's checks: the fields and limits, a base on the default branch in FUSHI's clone, the scope's globs (never wildcards only, never covering 90% or more of the repo's files: only the owner widens that far, on the card), the topic fushid's own, and a card that fits whole. Six checks, six minutes, 50 turns and $2 a job; one at a time, 10 an hour. A give-up's words go to the owner only.

Every brief now declares its **goal** (`fix` or `reproduce`, and `task:`, what to change), its **scope** (`scope:`, the path globs its session may change) and its **acceptance tests**, shown first on its card in that order. The card then shows "Written by FUSHI's brief writer…", the owner's words it worked from (a cut says so) and the suggestion it was given, whole, and leads with the pack editor's ⚠ line when that suggestion was untrusted. The owner's own typed `field: value` reply (never a forward or an upload) still changes a brief (`task:`, `scope:` as globs separated by commas or spaces); the changed card keeps what the writer worked from, and its ⚠ line. A suggestion is recorded as a tool call with its card's text, a shape the previous release reads too, where approving it starts nothing.

**Globs.** Relative to the repo's root: `*` within one name, `?` one character, `**` as a whole segment any folders. A folder named in full covers everything in it (`pay` and `pay/**` both cover `pay/retry.go`); a glob with a wildcard in its last part names files, not folders (`**/*.md` doesn't cover `notes.md/run.go`, `pay/*` doesn't cover `pay/sub/x.go`). No braces, brackets, `!`, `.` or `..` segments, leading `/`, backslash or `.git`. Scope matches case-sensitively (on a code host `Pay/` is another folder); sensitive paths ignoring case, with Unicode case folding after NFKC (a case or Kelvin-sign trick only adds cards), and covering whatever is under anything they match (`**/*auth*` covers `src/auth/login.go`).

**Scope enforcement (fushid, not the model).** Each `push_branch` is reviewed at the commit it sends, then exactly that commit is pushed, by its ID (no replace refs, commit-graph, multi-pack index or bitmaps). The review never lets git read the tree's own object folder for a diff: it reads every object of base..tip once, from FUSHI's clone first and the tree's folder only for what the clone lacks, hashes each against its ID (git doesn't on read, and the session writes that folder), and computes the diffs itself from those checked objects; a base-side object comes from the clone alone, checked the same way. A commit below the branch's own must be the base or its ancestor, and the base must be on the default branch in FUSHI's clone, so the code host's PR can't show commits the review didn't see. A tree entry git itself refuses (`..`, `.git` in any spelling a checkout would take for it, a `/`) refuses the push. Past 1,000 commits, 50,000 objects or 128 MiB it refuses rather than review part. It takes the tree diff from the base and every commit's own changes (merges against each parent), renames off, so:
- a path outside the scope, in the net diff or in any commit (one a later commit undid included), refuses the push and the refusal names the paths; a rename counts as both its paths, a deletion as its path;
- `draft_mr` and `update_mr` are refused the same way for the branch's tip;
- to need another path the session calls `push_branch` with `widen` (globs) and `why`: the card shows the globs, the reason and what they let through (with a ⚠ line for a glob of wildcards only), and only the owner's tap adds them, for this session's worktree, recorded in `brief_scope` with the brief and that approval (migration 40); No widens nothing and pushes nothing. A call carrying `widen` without the card is refused. A session whose brief can't be read pushes nothing.

**Sensitive paths.** Defaults (`DEFAULT_SENSITIVE`, generic names by kind): dependency manifests and lock files (`**/package.json`, `**/go.mod`, `**/go.sum`, `**/Cargo.lock`, `**/pnpm-lock.yaml`, …), CI and build config (`.github/**`, `**/Makefile`, `**/Dockerfile*`, `**/.gitattributes`, `.gitmodules`, `**/CODEOWNERS`, …), auth and secrets code (`**/*auth*`, `**/*secret*`, `**/*credential*`, `**/*passw*`, `**/.env*`, `**/*.pem`, `**/*.key`), the repo's agent instruction files (`**/AGENTS.md`, `**/CLAUDE.md`, `**/.claude/**`, `skills/**`, …) and FUSHI's own files (`**/.fushi/**`; FUSHI's repo memory itself lives outside the tree, under `~/.fushi`, with its own rules). Every symlink and submodule is sensitive wherever it is. repos.yaml's `sensitive` adds globs (the defaults always apply), and so does the repo's `skillsDir`.

A push that changes a sensitive file, from any coding session, clean or marked, in its scope or not, waits for the owner's card showing that file's **full diff**: every changed line, compared exactly (line endings and trailing spaces count), read from the checked objects so no diff driver, textconv or `.gitattributes` decides what shows; a binary file says it can't be shown as lines. **The card's budget:** the whole diff goes on the card when it fits as the card will show it (about 6,000 characters for the sensitive part, measured after the card's secret masking); otherwise fushid writes the whole diff to `~/.fushi/reviews/<worktree>-<tip>.diff` (0600, a folder no session writes) and the card says so, with its path, size and sha256, each file's kind (the first 15 by name), and the diff's first part marked as such. A diff the card would mask anywhere (a line that looks like a credential) always goes to the file, and the card shows none of it, saying why: a masked line never passes for the whole diff. Nothing is cut silently: an approval card's text past 8,000 characters is now cut with a line saying so, and a push card is built to fit. A commit that holds any version of a sensitive file other than the base's and the tip's (changed and changed back, or changed twice) is refused: the card shows only base → tip, and a merge keeps the commit. The push runs only from the card for exactly that commit.

**Migration (mixed versions).** A brief approved before this release has no scope: its running or queued session keeps pushing with the whole repo (`**`) as its scope, told once (a line in its thread, and the push's answer); sensitive files still get their card. A brief still waiting for the tap at the upgrade starts nothing when approved: the owner is told to ask again, and the brief writer writes it with a scope. That keeps every in-flight session working and every new start scoped. Rolling back to the previous release is safe for its reads (migration 40 is additive, a suggestion reads as a plain card that starts nothing when approved), but that release has no scope or sensitive checks: its pushes, a session started on this one included, go as they did before this release.

### 2.10 Marked coding sessions (clean writers step 4, owner decision 2026-12-19)

The design's §2 "Marked coding sessions", applied. Code: `src/core/sessions/{publish,manager-live,manager,memory,profile-registry,profiles}.ts`, `src/core/workspace/starter.ts`.

**Which sessions are marked.** A coding session is marked when it read outside content (safeguards §4): its brief came from a marked session's suggestion (`briefMark`, from its first turn); its repo's memory has a change by a marked author (`repoMemoryMark`, at its start); a `WebFetch` of a doc host, a pack tool's output, or a Bash command FUSHI can't vouch for, its own builds and tests included (`go test`, `pnpm test` and `make` aren't on the known-local list: their output can carry anything) unless the repo declares them clean (§2.12). So, like the owner's DM, most coding sessions of a repo with no clean commands are marked by their first test run. What isn't outside content any more: the answers of `push_branch`, `draft_mr` and `update_mr` (step 4; they were `outside`, so every session was marked by its own first push). They are fushid's words, with paths, a commit and a URL it checked; only the code host's or git's own words in a failure mark the session (`FUSHI_RESULTS`: `self`, `publishAnswer`).

**Its push and PR calls each wait for the owner's card.** The session manager reads the mark at each call (`publishHold`, `publishCardNeeded`), never once:
- **`push_branch`:** one card for everything the push needs the owner for (the starter's `pushCard`): it leads with "This coding session read outside content (*what marked it*), so what it pushes or opens needs your tap: check it against its brief." It names the brief (its ID, goal and task) and its scope, then shows the branch's commits, diff stat, new and binary files and large literal additions. A sensitive file adds its full diff (§2.9) and a widening its globs, on that same card, never a second one. The card pins the commit: only it is pushed.
- **`draft_mr` and `update_mr`:** the card shows the title, the description whole and draft or ready (or what changes), the brief and its scope, and the branch with what it carries (`mrCard`). It pins the commit it was made at (the tool's `tip`, which fushid fills in). A title, description and summary past the card's 7,800 characters are refused, never cut.
- **One approval, one call.** An approval is taken once, for exactly its recorded input: the text, and the commit. A call with other text isn't approved. A new commit on the branch makes the PR's opening or change refuse ("moved since the owner's card"), and the session asks again for a card of what it holds now.
- **Two checks.** The tool handlers refuse a card-needing call that no card approved. The starter then checks the approval itself, in the approvals' own record (`#approvedCall`): approved, this session's, this tool's, with the same commit and text, and used once. It trusts neither the session manager nor what the call carries, so a commit or an approval ID the session names itself doesn't pass. It does this for a marked session (by its own row, `sessionMarkNow`), a `readsHome` repo and a checkout-layout tree.
- A clean session's push in scope with no sensitive file still goes with no card, and so do its PR calls.

**Its repo memory is held** (the quarantine). The coding profile has a tainted variant, the marked coding session (`CODING_TAINTED`), whose one change is `repoShared: read`. At the mark, its process restarts into it as an owner session's does (safeguards §4 "What taint changes": the calls between the mark and the restart refused, its tasks stopped, the process killed and resumed). A session started marked opens in it. Its process:
- **works in a held copy of its own** (`sessions/<id>/memory`, its `autoMemoryDirectory`), seeded once from the approved memory and kept across its processes. The session writes that folder's own path, so it could put a link there. fushid therefore reads or writes the copy only after moving it aside to a fresh name in the session's own folder, which no session writes, and checking it is a plain folder (`withHeld`). Anything else found at the path (a link, a file) is removed unread, and the turn's changes are dropped;
- **can't write past the hold:** its sandbox denies FUSHI's repo memory folder and the repo's `writable` folders, to its shell as to its file tools (a deny wins over any allow). A build that must write a shared cache points it at the scratch folder (the restart's note says so).

At each turn's end, what changed in the held copy goes on one card (`memory_write`, "Let later coding sessions read this repo memory?"). It names every file and shows each one's full new text; files the session removed say so. A session has at most one such card waiting: a newer turn's changes replace it with one card of everything not yet approved. Ten files or 6,000 characters at most. A change past that, or one the card would mask as a credential, is dropped, and the session is told; when an earlier card still waits, only that turn's changes go, and the earlier card stays. On the owner's answer:
- **Approve:** the files are written to FUSHI's repo memory folder as the card shows their text (the card writes ```` ``` ```` as `'''` and invisible characters out), all or none: each is written beside its file first, then all are moved in. Nothing is written when one of them changed there since the card, and the session is told. A file another session changed after this session's copy was made gets a ⚠ line on the card: approving replaces that version. The write is normal memory, recorded owner-confirmed with no author mark. It starts the file afresh, as a forget does (`factMark`), so a later session that starts with it isn't marked by it, even when a marked session wrote the file before. Persona memory is different: there the tap keeps the mark, because an owner session holds private data. A coding session doesn't, and one that does (`readsHome`, a checkout-layout tree) has a card on every push and PR call anyway.
- **No, or expiry:** dropped. Each held file still as shown goes back to the shared version, so the session doesn't keep reading what the owner refused. The session hears it in its next turn.
- **A restart of fushid** cancels a waiting card (`denyLeftovers`): the change is dropped too, never reaching the shared folder, and the session isn't told (that card's handler went with the old process). It stays only in that session's held copy, which no other session reads, and isn't asked about again.

**What a later session reads, and how each is covered:**
- **FUSHI's repo memory folder** (its `autoMemoryDirectory`, `MEMORY.md` in its prompt): held, above.
- **The repo at its base:** the code, its root `CLAUDE.md` / `AGENTS.md` (the session's instructions) and its skills folder, all read at a base on the default branch in FUSHI's clone. A marked session reaches them only through its own branch: its push on the owner's card (an agent instruction file, CI config or a dependency file with its full diff, §2.9), then a person's merge. FUSHI's clone and other trees are denied to its sandbox.
- **The repo's `writable` folders** (toolchain caches every session of the repo shares): read-only to a marked process.
- **Setup caches:** written only by setup steps fushid runs, a re-run only on the owner's [Run setup] tap. A marked session's card says first that it read outside content, so its dependency changes may have been steered and setup writes the caches later sessions read.
- **Topic entries, FUSHI's DM lines, session notes and briefs:** a coding session reads no topic and drafts no brief. What it writes carries its mark, and a session that starts from it, or an owner session that reads it and then suggests a brief, is marked, so its pushes and memory need the owner too.
- **Persona memory, packs, skills and config:** no coding tool writes them, and FUSHI's home is denied to its sandbox.
- **Residual:** a command the clean process started can still be running when the session is marked. It finishes with the sandbox it was allowed with until the restart or the close after the turn. Both kill the process and everything it left running, except a command the owner approved to outlive the session. What it wrote to the shared memory folder in that turn is recorded with the session's mark, so a later session that starts with it is marked (cards on its pushes, its memory held), not clean. What it wrote to the repo's `writable` folders isn't recorded.
- **A checkout-layout tree** (a session from before its repo moved to FUSHI's clone) writes the owner's `.git` as before, marked or not; fushid never pushes it, and only the owner's own git and other such trees read it.

**Mixed versions.** At the upgrade, every session resumes in a new process, and a marked one opens in the held variant. Its earlier shared-memory writes, made by the previous release, keep their author's mark. Since every session of the previous release was marked by its own first push, that is most repo memory written since: a later session that loads it is marked, until the owner forgets the file (`/fushi memory forget`) or approves a rewrite of it on a held card. A push or PR card still waiting at the upgrade is cancelled (its approval was in memory) and the session asks again; a held memory card is dropped (above). An MR opened before the upgrade gets a card for its next change from a marked session. **Rollback to v0.3.59:** a held change never becomes readable there. That release cancels every waiting `memory_write` at start (`denyLeftovers`) and has no code that writes a repo-scope one, and a held copy sits in its session's own folder, which no session loads as memory. A marked session still open then writes the shared folder directly again, with its mark recorded (later sessions are marked by it), and its pushes and PR calls go with no card, as before this release.

**What it costs.** Most coding sessions are marked by their first test run (§2.12 lets a repo declare its own build and test commands clean), so most pushes and PR calls are a card each (one per push, combined), and each turn that changes memory is at most one card. The process restart at the mark costs a resume.

### 2.11 The independent review before a PR (clean writers step 5, owner decision 2026-12-19)

The design's §3 and decision 2, applied. Code: `src/core/workspace/review.ts` (the reviewer, the diff, the decision, the description), `src/core/workspace/starter.ts` (`mrReview`, the verdicts, the send), `src/core/sessions/{publish,manager-live,guard}.ts` (the card), `src/core/approvals/{store,desk}.ts` (Send back, Discard), `src/core/writers/profiles.ts` (its profile).

**When.** Before `draft_mr` or `update_mr` sends anything, from every coding session, clean or marked; and before a `push_branch` while the session's PR is open, since its commits change what the PR shows (`pushReview`). The guard's hold runs it (`publishHold` → the starter's `mrReview` or `pushReview`), and the starter's send checks for its verdict itself.

**What the reviewer reads, only this.** FUSHI's reviewer is a fresh session on the clean writers' runner (§2.9's mechanism, safeguards §2.9) with a profile of its own: no shell, no file, web or agent tool, no network, no credentials, no settings or memory. Its prompt has four blocks, each marker carrying the job's random tag:
- the target, in fushid's words: the repo, the base and tip commits, the scope;
- the brief as the owner approved it, its scope with the owner's widenings;
- the findings format;
- the branch's diff against its base, as data. fushid computes it from the objects it checked for the push (`reviewPush`'s net changes and checked blobs, never git reading the session's folder again): every changed line with three unchanged lines around it, numbered on its side. A file with a few bytes that aren't UTF-8 (at most 1% of 512 KiB) is still shown as text, those bytes written `\xNN`. The block's own `<<<`/`>>>` are neutralised and invisible characters written out, so the diff can't close its block or speak as the brief.

Never the session's title or description, its conversation or tool output, or a file the change doesn't touch. A diff over 200,000 characters or 300 files isn't reviewed in part: the review fails. And the diff is exactly what the PR shows: `reviewPush` refuses a branch that merged default-branch commits newer than its base (the PR would then show the branch against them: a check the merge brought in and a later commit removed would show nowhere in base → tip), for a push as for a PR step.

**What it returns.** Through fushid's `submit` only: a list of findings, each at one file and line the diff shows (or line 0 for the file as a whole; `removed` for a removed line, by its old number) with one category and a short note. A file is named by its path or as the diff's header writes it. The categories are `scope` (outside the brief's scope), `test` (a test weakened or removed), `dependency` (a new dependency), `network` (a new network call or host), `secrets` (secrets or auth code touched) and `unexplained` (a change the brief doesn't explain). fushid checks the shape and every file and line against its diff; a list that fails goes back with the problems, at most 4 checks a run. An empty list is clean. Anything else is a failed review, never clean: a give-up, no list submitted (text the model writes, including a "verdict" a diff talked it into, counts for nothing), checks used up, the 5-minute limit, a model error, no reviewer model, or 30 runs an hour already (10 for one session). A failed review is one finding of fushid's own, "review failed". fushid adds a finding of its own for each file it couldn't show the reviewer as clean text (binary, a submodule, bytes written out), since the reviewer may have read nothing of it.

**What fushid decides** (`reviewDecision`, never the reviewer):
- **Blocking** when the review failed, the session is marked (by its row now: what it read, or its brief), or a finding is in a sensitive file (§2.9's list). The PR isn't opened or changed. One card shows each finding: its place, its category (and why its file is sensitive), the reviewer's note, and fushid's own diff lines around it. It shows the description as fushid will send it, and, for a marked session, step 4's content too (the brief, the branch, the pinned commit): one card for the PR step, never two. Its buttons:
  - **Open anyway** (or **Change anyway**): the call runs, pinned to that commit and text as step 4's cards are, and the findings go into the description as review notes;
  - **Send back**: the session's call is refused with every finding and its note, and what to do (fix, commit, `push_branch`, call again; or keep the code and say why). At most 3 send-backs a session, counted in the approvals' own record; after that the card offers Open anyway and Discard only;
  - **Discard**: the call is refused with "The owner discarded this PR step…", and a PR step or push at that same commit isn't asked for again.
- **Advisory** when there are findings but none blocks (a clean session, no sensitive file). No card: the PR opens or changes, the description gets the review notes, and the owner's DM gets the findings with their notes, once per verdict, in the session's thread.
- **Clean** when there are none: no card, nothing added but the provenance line. A marked session's step 4 card still comes, ending with "FUSHI's independent reviewer … found nothing the brief doesn't explain."

**The description fushid sends** (`finalDescription`) is the session's, then the review notes when there are findings, then the provenance line, last: "Opened by a FUSHI coding session from brief #*ID*", plus ", drafted after outside content" for a marked session. The notes are fushid's fixed words (each finding's `file:line` and category), never the reviewer's note, which goes only to the owner and the session. Any provenance line or review-notes list already in the text (an earlier copy, or a session's own imitation in any case, spacing, no-break or full-width form) is removed first, so an update replaces them and never adds another. An HTML comment, a code fence or a `<details>` the session's text leaves open is closed before them, so nothing it wrote hides them once rendered. `update_mr` without a description changes neither; its advisory findings go to the DM only.

**One review per PR step.** A verdict is kept by the repo, the tip, the base, the brief's hash, the scope with its widenings and the repo's sensitive paths (in memory, the newest 200). The guard's hold and the call that follows share one run; `update_mr` at the commit `draft_mr` or a push was reviewed at reuses it; a Send back at the same commit reuses it. A failed review runs again at the next PR step (the hold asks with `again`). A new commit, a widened scope or a fushid restart reviews again. A card pins its verdict's ID (`PublishShown.verdict`): its approval runs only while that verdict stands, so a review run again before the tap needs a new card.

**What the starter checks at the send.** It trusts neither the session manager nor the call:
- for a PR step, the branch's tip in the tree is the commit the code host has: fushid's own last push of it (recorded at the push; FUSHI's clone can lag one), or, with none since fushid started, FUSHI's clone, fetched first. The PR shows what was pushed, and that is what is reviewed. A commit not pushed yet is refused with "push … first";
- a verdict exists for exactly that tip (a push's: the commit it sends), base, brief and scope, from its own reviewer. A call that reached it any other way finds none and is refused;
- a blocking verdict runs only with the owner's approval of exactly this call and this verdict, checked in the approvals' own record (`#approvedCall`, step 4's check, now also for a blocked step and a blocked push).

**Pushes to an open PR.** Reviewed as a PR step is, before they go (`pushReview`): advisory findings let the push go and reach the owner's DM; blocking ones put the review on the push's card (Push anyway, Send back, Discard), joined with its step 3 or step 4 content, never a second card; a clean session's push that doesn't block still has no card.

**Card counts.** A marked session's PR step is one card: the step 4 card, with the findings and the three buttons when there are any. Its pushes keep their step 4 card each (with the review once the PR is open), so a marked session's typical change is two cards: the push and the PR. A clean session's PR step has no card unless the review blocks (a sensitive-file finding, a failed review); its push has a card only for a sensitive file, a widening (§2.9) or, once the PR is open, a review that blocks. A session stays clean through its own builds and tests only when its repo declares them (§2.12).

**What stays, by design or for a later step:**
- The provenance line says what the session was when fushid last wrote the description: an `update_mr` that changes only the title or draft state leaves it as it was, and a push's advisory findings reach the DM, not the description.
- After a fushid restart, the code host's commit is FUSHI's clone's view, fetched first, until the session's next push; a repo whose clone follows only some branches needs that push.
- The send-back count is read when a card is made, so cards made at once could pass 3. The review doesn't stop with a stopped turn; its verdict is kept for the next call.
- The reviewer reads the diff a session wrote; a marked session's diff may try to talk to it. It can't close its block, fake the findings' channel or name a file the diff doesn't show, and a marked session's findings always block; but it can still persuade the reviewer to report nothing, so a marked session's PR keeps its step 4 card either way.
- A checkout-layout tree's diff isn't computed from checked objects, so its review fails, and its PR steps (carded anyway) say so.
- Mixed versions and rollback: nothing new is stored but the approvals' resolved reasons (`sent back`, `discarded`) and the card's `review` field, both ignored by an older release. A card waiting at an upgrade or a rollback is cancelled at the restart, as every card is. Rolling back to v0.3.60 removes the review: PR steps go as step 4 sent them.

---

### 2.12 Clean commands: the repo's own build and test output (owner decision 2026-12-20)

The owner's decision B, "own build/test output stays clean". Code: `src/core/risk/clean-commands.ts` (the patterns and the match), `src/core/risk/trust.ts` (`bashTrust`, the working folder), `src/core/sessions/{manager-live,manager,prompt}.ts` (the session's list and prompt), `src/core/config/{schema,requests}.ts` (repos.yaml and the card).

**Why.** Almost every coding session was marked by its first test run, since `go test`, `pnpm test` or `make` print whatever the repo's code and its dependencies print, so almost every change cost two cards (the push and the PR step). The repo's tracked files are trusted already (safeguards §4, decision 1), so the owner chose to treat the output of the build and test commands they declare as clean.

**The config.** repos.yaml `cleanCommands`, per repo: up to 20 unique patterns of at most 200 characters, written by the owner at the terminal or through a `config_request` change, whose card says it as a ⚠ widening line: "The output of these commands won't mark `<repo>`'s coding sessions: …" (when a repo turns to coding with a list it had, the whole list). A change from a marked conversation (only under `whenMarked: keep`) gets the warning card every config change gets there. A pattern is a literal command (`pnpm typecheck`, `make test V=1`), or a literal prefix and ` *` (`go test *`, `node --test *`), which takes any further arguments, none included. Its words follow the plain-word rule below. It may start with `NAME=value` only for `CI`, `NODE_ENV`, `GOOS`, `GOARCH`, `CGO_ENABLED`, `TZ`, `LANG`, `LC_*`, `NO_COLOR`, `FORCE_COLOR`, `TERM`, `COLUMNS`, `V`, `VERBOSE`, `RUST_BACKTRACE`, `RUST_LOG`, `PYTHONUNBUFFERED` or `PYTHONDONTWRITEBYTECODE`, to a value with no path; any other leading word with `=` (`A+=1`, `PATH=…`, `GOFLAGS=…`, `NODE_OPTIONS=…`) is refused. A repo with `readsHome` gets none: what a build reads there is the owner's private data, not the repo's.

**Refused when it loads** (the file doesn't load, the issue naming the pattern and why; a `config_request` is refused before any card), a pattern that would run whatever it is given or reach the network by itself. Program names are compared in lower case without a version suffix or path (macOS finds `BASH`, `bash5` and `./curl` as readily as `bash`), and a first word that is an option (zsh's `- cmd`) is refused:
- shells, command runners and zsh's precommand modifiers (`sh`, `bash`, `zsh`, `env`, `eval`, `exec`, `source`, `noglob`, `coproc`, `repeat`, `xargs`, `nohup`, `timeout`, `time`, `sudo`, `setsid`, `watch`, `expect`, `tmux`, `parallel`, `open`, `osascript`, `corepack`, `mise`, `direnv`, `cross-env`, `concurrently`, …);
- network and remote tools (`curl`, `wget`, `nc`, `socat`, `ssh`, `scp`, `rsync`, `ftp`, `http`, `xh`, `gh`, cloud CLIs, `kubectl`, `docker`, …), package runners (`npx`, `pnpx`, `bunx`, `uvx`, `pipx`) and system installers (`brew`, `apt`, `nix`, `conda`, …);
- an interpreter (`node`, `python*`, `ruby`, `perl`, `php`, `java`, `tsx`, …) unless a script comes first or a test mode: `node --test`, `node --run`, `python -m` with a test or lint runner (`pytest`, `unittest`, `mypy`, `ruff`, …). So no option first (`python3 -u *`), no inline code (`-c`, `-e`) and no other module (`-m pip`, `-m http.server`, `-m timeit`);
- for tools with subcommands (`go`, `npm`, `pnpm`, `yarn`, `bun`, `deno`, `cargo`, `pip`, `uv`, `poetry`, `pipenv`, `bundle`, `gem`, `dotnet`, `git`): the subcommand must be in the pattern, with only `--option=value` words before it (a bare `--filter app` could leave the real subcommand to `*`; git takes none), and not one that fetches, installs, publishes, opens or runs anything (`go get`, `go mod`; `install`, `add`, `exec`, `dlx`, `view`, `audit`, `pack`, `patch`, `config` and the rest of npm's, pnpm's and yarn's; `cargo install`; `pip install`; `git fetch`, `pull`, `clone`, `push`, `submodule`, `config`, `rebase`, `bisect`, `grep`, `hook`, …). A runner's subcommand (`uv run`, `poetry run`, `pipenv run`, `bundle exec`, `bun run`, `deno run`) must name its program, which is judged as a pattern of its own (`uv run pytest *` loads; `uv run *` and `uv run curl *` don't). `mvn` never takes ` *`: it runs every goal its arguments name, from plugins it fetches;
- commands FUSHI already judges by where they read: the known-local commands (`cat`, `grep`, `ls`, `cd`, `cp`, …; a test checks every one) and git's reads (`git log`, `git diff`, …), and content readers (`sed`, `awk`, `jq`, `less`, `tar`, …).

**The match** (`bashTrust`, first, for a coding session only). The call's `command` as the session wrote it (the guard's `$TMPDIR` line off) must be a pattern's literal exactly, or the literal, a space and further arguments separated by single spaces, nothing before or after. No shell parse, so:
- **Plain words only:** ASCII letters, digits and `_ . , : = @ + / -`. No `;`, `&`, `|`, quote, `$`, backtick, redirect, wildcard, brace, `~`, `#`, `!`, `\`, `%` (a URL's encoding) or line break anywhere, so the call is one simple command, and zsh or bash runs the program its first word names with exactly these words.
- **Only the repo's own files,** in every part of a word a tool may read as a path (the word, what follows `=`, `,` or `:`, and a short option's attached value: `-C/x`, `-f../x`): no absolute path (so no URL), no `..` segment, no `node_modules`, `vendor`, `third_party`, `.git`, `.venv` or other dependency folder, no `@file` (some tools read their arguments from one; an npm scope such as `--filter=@acme/web` is fine). Then on disk: every such part that exists, by real path, must be in the tree and in none of those folders, so a link in the tree that points out of it doesn't pass.
- **No variable, fetch or other code:** no argument that holds `=` and isn't an option (`NAME=value`, `NAME+=value`, `SHELL:=…`, `.SHELLFLAGS=…`: the shell's or make's variables), no `=` the shell may expand (`=cmd`, `a:=b`), no `name@version` or `user@host`, no scheme anywhere in a word (`npm:`, `jsr:`, `github:`, `git:`, `data:`, `file:`, `https:`, …; `--import=data:…` is code), no option that names another program, shell or config to run with, alone or in a value (`-exec`, `-toolexec`, `-vettool`, `-ldflags=-extld=…`, `--script-shell`, `--config.…`), and for `node`, `deno` and `bun` no option that runs inline code (`-e`, `--eval`, `-p`).
- **The Bash input** holds only `command`, `description` (text) and `timeout` (a number), with `run_in_background` and `dangerouslyDisableSandbox` absent or false: a field FUSHI doesn't know, such as a working folder, doesn't match, and neither does a background run (its command could still be running with the clean sandbox when the session is marked).
- **The working folder** is the one the runtime reports for the call (the shell's earlier `cd` included, as for every Bash judgment), by real path the session's own tree's root: a subfolder could hold its own `Makefile`, `package.json` or `./scripts/…` in place of the repo's.

A call that breaks a rule marks with a source that says which (``output of `go test *`, run as a call that has an argument with an absolute path or a URL``), so the session and the owner see why. The list is read from the registry at each call: a pattern the owner removes marks again at once, and while repos.yaml doesn't parse there is none (the owner may have been taking one away; the registry's last good list isn't used for this). Owner, group, writer and reviewer sessions have none.

**The session knows its list.** A coding session's prompt lists its repo's clean commands after its rules (`cleanCommandsBlock`, the golden's `CLEAN_COMMANDS`), and how to run one: a Bash call of its own, in the foreground, from its worktree's root, with nothing around it (no `cd … &&`, pipe or `NAME=value` prefix), further arguments plain words naming only the repo's own files. The prompt has the list as it was when its process started; the match always reads it now.

**What it doesn't change.** Every other tool output marks as before: a web page, a pack tool's `user-level` data, an MR read, logs, a `Read` of an untracked or vendored file, a known-local command on an untrusted path, a background run's output (`BashOutput`), any other command (`cd x && go test ./...` included). The exemption is by command, never by output: FUSHI doesn't read what a call printed to decide, so a call that isn't exactly a declared command marks whatever it prints, and one that is stays clean whatever it prints. Reading another repo marks as before. Scope enforcement, sensitive paths' full-diff cards and the step 5 reviewer are unchanged.

**Card counts.** A session that runs only clean and known-local commands stays clean: its in-scope push with no sensitive file has no card, and its PR step is advisory unless a finding is in a sensitive file or the review fails. **A commit still marks:** `git add` and `git commit` aren't known-local (FUSHI vouches only for git's reads). A repo can declare `git add *` and `git commit *`, but under the plain-word rule a commit message is one word with no quotes (`git commit -m fix-retry-timeout`). Whether git's own writes in a coding tree, whose hooks are off (`core.hooksPath=/dev/null`), should count as known-local is the owner's to decide.

**Independent review, 2026-12-20** (a different model family, given only the diff and the brief), fixed before shipping. Blockers: `node --test *` ran inline code from a `data:` URL, percent-encoded past the plain-word rule (now no `%`, and no scheme anywhere in a word); a short option's attached path (`-C/other`, `-C../other`, `-f/x`) passed the path rules (now every part of a word is checked); `A+=1 bash *` slipped past the load-time refusals as a "program" named `A+=1`, and `make test SHELL:=./x` past the variable rule (now a leading word with `=` must be an allowed `NAME=value`, and no argument holds `=` unless it is an option); an option before a subcommand left the real one to `*` (`pnpm --filter app *` then `dlx …`), and `uv run --frozen *` any program (now only `--option=value` before a subcommand, and a runner names its program); `BASH *`, `Curl *` and zsh's `- bash *` or `noglob sh *` passed the program checks (now lower case without version or path, and modifiers refused). Should-fix: a subfolder working folder could swap the repo's Makefile or script (now the root only); arguments into `node_modules` or `.git`, or through a link out of the tree (now refused, the link on disk); interpreters with an option first or other modules (now a script or a test mode); variables that change what runs (now an allowlist); `@file` arguments; background runs and a non-boolean sandbox flag; `readsHome` repos. Notes: the list fails closed while repos.yaml doesn't parse; a repo turning to coding shows its whole list on the card; zsh's `a:=b` expansion is refused.

**Accepted risks** (the owner's choice):
- A clean command runs the repo's code and its dependencies, and what they print is clean whatever it holds: a test that fetches from a host the coding sandbox reaches (its private hosts and the repo's `hosts`), a dependency's code (which a direct read of its files would mark), a toolchain fetching what the repo's lock files pin. Outside text can reach a clean session that way, and its pushes then go card-free. Keep a repo's `hosts` and `readable` folders short when it declares clean commands.
- The tests, scripts and config files the session writes run in them too: a test it wrote, or a file an option names (`--require ./setup.js`, `-overlay=o.json`), can read or fetch what it chose, within its sandbox (its own places, the repo's `readable` folders, the network floor).
- What the build reads besides the tracked code: ignored files in the tree (the dependencies setup installed), the repo's `writable` toolchain caches and setup caches. Go's test cache replays an earlier run's output (declare `go test -count=1 *` to skip it). A marked process can't write the `writable` folders (§2.10), but a command a clean process started can still be running at the mark.
- The shell and the `PATH`: FUSHI doesn't check what a program name resolves to (the `PATH`, the owner's shell aliases and functions, which the CLI loads). A coding session can't write the owner's shell configuration, and the CLI keeps no environment variable from one call to the next; a `writable` folder that is also on the `PATH` (a toolchain's `bin`) lets a clean session put a program there under a declared name, so keep such folders off a repo's `writable` list.
- The refusal lists can't name every program that runs its arguments as a command, or every subcommand that fetches; the card shows the owner each pattern whole.

**Mixed versions and rollback.** Every repos.yaml entry refuses keys it doesn't know, so a release before this one refuses a repos.yaml with `cleanCommands`: fushid won't start on it, and deploying an older release is refused by that release's own `fushid --check` in prepare, before anything stops. So remove `cleanCommands` before deploying an older release, and don't add it by hand while an upgrade is on trial (a `config_request` is refused then already). Rolled back, coding sessions are marked by their first build or test, as before. Nothing is stored or migrated: a mark already recorded stays.

## 3. Resolved defaults

| # | Point | Default | Reason |
|---|---|---|---|
| 1 | Who starts a coding session | the Starter, only from an approved `brief` approval (card or console) | D1 |
| 2 | Re-checks at start | the repo still `code`, the registry valid, disk, caps, not stopped | the registry can change in the 24 h a card waits |
| 3 | Subject and branch | slug of the scope's first words (`[a-z0-9-]`, ≤ 32) plus 4 hex of the brief's hash: `fushi/checkout-retry-timeout-9f3a`; `-2` on a clash | readable, unique, stable for one brief (G9) |
| 4 | Worktree creation | by fushid, hooks off, argv only, from the full base hash | no repo code in fushid; git's branch lock |
| 5 | The owner's checkout | never a target of any fushid git command; denied to the session's file tools outside its own tree | design §10 |
| 6 | Pushing | fushid pushes the session's own `fushi/` branch on its `push_branch` call: one ref, no force, no delete, origin must be the registered remote; no tap. The session never holds the owner's SSH agent | design §7 |
| 7 | Opening the MR | `draft_mr` → the pack's `mr_open_draft`; recorded only when the answer says draft | D6, D10 |
| 8 | Progress | milestone `reply`s in E9; `topic_add` owner-only facts; fushid's group-safe MR notes | D7; topics journey l |
| 9 | Evidence lines | carry the finding itself, not only a link; the coding session can't open topic entries | the brief is its only input (G3) |
| 10 | The drafting session | a note at start and at the MR's outcome | it answers the group from the topic |
| 11 | MR status fields | `state`, `draft`, `sha` only | review comments are outside content (G5) |
| 12 | Cleanup | after merged or closed, when clean and pushed; else a card | design §10 step 3 |
| 13 | Stop | keeps the worktree, the MR and its watch; only close or kill removes | a stop is reversible |
| 14 | While stopped | no starts, no MR checks; one check each at start | like the topic sweep |
| 15 | Scratch | `sessions/<id>/tmp`, the session's `$TMPDIR`, deleted at every close (not only kill); no per-session cap (Q3) | design §10 |
| 16 | Restart | reconcile `creating` rows against `git worktree list`; resume the rest | only recorded rows |
| 17 | Knowledge tools | the packs' typed tools listing `coding` (Q4); a doc tool's output marks the session (Q6) | company docs only through reviewed typed tools |

## 4. Gaps and decisions

| # | Found | Where | Resolution |
|---|---|---|---|
| G1 | The owner profile has no `brief` tool; the desk's `brief` is for groups only | `profiles.ts` `FUSHI_TOOLS.owner`, `desk.ts` | `brief` in the owner profile through the same desk path; the reason line names the DM |
| G2 | Design §10: "in the owner's DM the owner's instruction is the approval" | §10 step 2 | a card in the DM too (D1); design change 1 |
| G3 | Evidence is "links to findings in the topic log", which a coding session can't read | §10 brief table | default 9 |
| G4 | The coding sandbox writes all of `<repo>/.git`, including `config` (`core.hooksPath`, `core.fsmonitor`) and `hooks/`, which run in the owner's checkout on the owner's next git command | `profiles.ts` sandbox | deny-write `.git/config`, `.git/hooks/`, `.git/info/`, other worktrees' admin folders; push without `-u` |
| G5 | An MR's review comments and pipeline logs are outside content | §9 "a coding session never reads outside content" | `mr_status` reads three fields; the owner relays review points in E9 |
| G6 | The repo-memory diff is taken only from `Write`/`Edit` inputs; a `Bash` write to the memory folder isn't diffed | `manager.ts` `PostToolUse` | snapshot the folder at turn start, diff at turn end, one `memory_writes` row per changed file |
| G7 | Builds write `$TMPDIR` and toolchain caches the coding sandbox denies | `profiles.ts` `allowWrite` | `$TMPDIR` = scratch; the registry's `writable` |
| G8 | The repo registry loads only at start | `daemon/compose.ts` | reload by stamp (Q9) |
| G9 | Nothing derives a worktree's subject | §10 step 1 | default 3 |
| G10 | T12's acceptance says an over-long field is "cut"; T10 refuses it and the session drafts again | tasks T12, approvals default 7 | keep the refusal (cutting could change what the owner approves); tasks change 13 |
| G11 | `maxCodingTurns` caps running turns; T12's "a third parallel coding session waits" and each worktree's disk need a cap on open sessions too | `manager.ts` `#canRun` | Q1 |
| G12 | A non-force push to `master` from a coding session isn't risky | `classify.ts` `#git` push | Q8 |
| G13 | `WebFetch` in the coding profile reads outside content | `CODING_TOOLS` | Q6 |
| G14 | Scratch is deleted on kill only | `manager.ts` `kill` | every close path |
| G15 | fushid's git over SSH or Kerberos needs the agent socket or ticket cache in its environment | the spawn helper's allowlist | `SSH_AUTH_SOCK`, `KRB5CCNAME` added for Trees only; live check |
| G16 | Large repos: a full worktree per session (the monorepo is tens of thousands of files) | §10 | full checkout in M0; the disk guard and the open cap cover it; sparse worktrees later |
| G17 | `autoMemoryDirectory` per session is still a design open question | §20 | answered by T7 (passed in `Options.settings`); the live check stays |

Owner decisions (given with this task, 2026-11-14):

- **D1.** A coding session starts only from an owner-approved brief: the card in the DM, or the console.
- **D2.** It works in a git worktree of a registered repo, at `.worktrees/fushi-<subject>`, or the repo's own convention when its registry entry says so (`worktreeDir`, `worktreeName`).
- **D3.** The result is a draft MR.
- **D4.** Pushing `fushi/…` branches and opening draft MRs need no extra tap; every other risky action goes through approvals.
- **D5.** Repos can be registered read-only (no worktree, no push); `~/github/fushi` and the work monorepo go in read-only first.
- **D6.** MR hosting is company-specific: creating the MR goes through a pack's manifest, never code in core.
- **D7.** The coding session reports progress and the MR link in the owner's DM and as notes in the brief's topic.
- **D8.** Coding sessions get no chat tools beyond `reply` and `session_note`.
- **D9.** Scratch folders and a disk guard; a worktree lifecycle with cleanup after merge, close or abandon.
- **D10.** Repo memory is audited with diffs (design §13).

Owner decisions on the open questions (**Decided (owner, 2026-11-14)**; the build follows these):

- **Q1. Parallel cap.** Up to 4 coding turns working at once (`sessions.maxCodingTurns: 4`) and at most 6 open coding sessions (`sessions.maxCodingSessions: 6`); a further approved brief waits (`queued`) and starts when one closes.
- **Q2. Idle cleanup.** As recommended: a card after 7 quiet days ([Close] [Keep 7 more days]); unanswered 3 more days, close it and remove the worktree if clean, else keep it and list it.
- **Q3. Disk.** One free-space floor only: new coding work pauses below 20 GiB free on the worktree's volume and resumes at 30 GiB (`coding.diskPauseGiB`, `coding.diskResumeGiB` in the persona config); no per-session scratch cap.
- **Q4. Typed tools in coding sessions.** Coding sessions also get the packs' read-only aggregate typed tools by listing `coding` in a manifest's `profiles`; core refuses `dataClass: user-level` for `coding` at load. (The `reproduce` point keeps its recommended default: a report in E9 and the topic, an MR only when the owner asks.)
- **Q5. After close or abandon.** As recommended: fushid removes the worktree and the local branch only; the remote branch and the MR stay.
- **Q6. The web (owner: "try this first").** No open web. `WebFetch` and every coding session process's network reach only `companyHosts` plus a new owner-maintained `sessions.docHosts` list in the persona config (reloaded live), plus the repo's `hosts`; local docs (`go doc`) work; company docs only through the packs' typed tools; raw credentialed CLIs are unavailable (stripped environment); fetched or doc content marks the session (then Q7 applies).
- **Q7. Repo memory from a marked session.** As recommended: each changed file becomes a `memory_write` card with the exact diff (the file is put back until the tap); unmarked writes go straight in, with one DM line per turn.
- **Q8. A non-force push outside `fushi/`.** As recommended: risky, one tap (G12).
- **Q9. Registry changes.** `~/.fushi/repos.yaml` is reloaded live when it changes (like the ACL); nothing relies on a restart.
- **Q10. MR status.** As recommended: every 10 minutes while open and once at a wake or start, through the pack's `mr_status`; without one, `/fushi coding done <n>`.

Gap fixes confirmed with the decisions: G1 (owner sessions get `brief`), G4 (deny writes to `<repo>/.git/config`, `.git/hooks/`, `.git/info/` and other worktrees' admin folders; push without `-u`), G6 (turn-start snapshot, turn-end diff), G7 (`$TMPDIR` = scratch, the registry's `writable`), G10 (an over-long field stays refused), G12 (as Q8), G14 (scratch deleted at every close). MR creation and status go only through pack tools declaring the roles `mr_open_draft` and `mr_status`; no code host is named in core.

## 5. Build list (T12)

Each item names the part of T12's row it meets: *delivers* or *acceptance* (a brief with an extra or over-long field is cut to its fields and limits; a changed brief gets a new hash; a coding session starts only from an approved brief and sees nothing else from the incident; worktrees only in registered repos; FUSHI never touches the owner's checkout; destructive git outside `fushi/…` waits for a tap; a merged MR closes the session and removes its worktree; low disk pauses coding sessions; a third parallel coding session waits).

- [x] Briefs stored with a hash, fields and limits, extra fields dropped, changes by quote-reply (T10) → *a brief with an extra … field; a changed brief gets a new hash* (over-long: refused, G10)
- [x] `brief` in the owner profile (G1) → *approval in the owner's DM*
- [x] Repos (`src/core/workspace/repos.ts`): `worktreeName`, `writable`, `hosts`; load checks; reload by stamp (Q9); DM lines → *repo registry*; *worktrees only in registered repos*
- [x] Trees (`worktrees.ts`): base resolution, create with hooks off, record, reconcile at start, remove with the clean-and-pushed check, lock retries; registry migration 10 (`worktrees`, `sessions.close_reason`, `card_tokens` purpose `coding`) → *worktree lifecycle*; a property test that no fushid git argv names the owner's checkout → *FUSHI never touches the owner's checkout*
- [x] Starter (`starter.ts`): `CodingStarter` wired into the desk, re-checks, queue (Q1), header and episode `origin: coding` linked to the brief's topic, `Sess.start`, failed-start card → *a coding session starts only from an approved brief*; a test that C1's first turn is exactly the rendered brief plus the coding rules and that its tools hold no chat history, topic read, image or web tool → *sees nothing else from the incident*
- [x] Coding profile deltas (§2.3): tools, `draft_mr`, sandbox writes and `.git` denies (G4), `$TMPDIR`, the repo's hosts, the coding rules, the card's base and MR → *own profile, worktree, sandbox*
- [x] Classifier: a push outside the prefix from a coding session is risky (Q8) → *destructive git outside `fushi/…` waits for a tap*
- [x] Host (`codehost.ts`): `role` in `ToolSpec` with the load checks, one tool per role, `draft_mr`, the MR watch (Q10), topic notes and DM lines, the drafting session's notes → *draft MR only, opened through a skill*; *on MR merge or close: topic entry, worktree cleanup, session closes* → *a merged MR closes the session and removes its worktree*
- [x] Disk guard (`disk.ts`): free space per volume, pause by interrupting coding turns, resume with hysteresis (Q3; no scratch cap) → *low disk pauses coding sessions*
- [x] Cap on open coding sessions next to `maxCodingTurns` (Q1) → *a third parallel coding session waits*
- [x] Sweep: idle cards and closes (Q2), `keep_until`, scratch deleted on every close (G14)
- [x] Repo memory: turn-start snapshot and turn-end diff (G6), the DM line, `memory_write` for marked sessions (Q7) → *FUSHI's repo memory*
- [x] Cmd (T18): `/fushi coding [<n>]`, `close`, `keep`, `mr`, `done`; Kill on a coding session goes through `close`
- [x] Tests: every journey a–i with the fake runtime, a fake chat port and a real temporary git repo (worktree add and remove, a branch clash, a dirty worktree, a restart mid-create), the clock for idle and the MR watch, a fake `statfs` for the guard
- [ ] Verify live: a worktree of the real monorepo on the Mac (time and disk); `git push` over SSH from a coding session through the sandbox; the pack's real `mr_open_draft` and `mr_status` against the code host; `autoMemoryDirectory` honoured in an SDK session; a repo build with `writable` set; a merged MR closing the session

Built (2026-11-14): everything above but the live checks, in `src/core/workspace/` (`repos.ts`, `worktrees.ts`, `disk.ts`, `codehost.ts`, `starter.ts`), `src/core/registry/worktrees.ts` and migration 10, and the session manager, profiles, guard, classifier, desk, manifests, packs and commands; `test/coding.test.ts`. Not built: the console's `fushi coding` (T15 later).

## 6. Design changes to apply

For the next docs pass on `docs/design/design.html` and `docs/m0/tasks.md` (not edited here):

1. **§10 Handoff step 2, diagram text; §7 Approvals `brief` row:** a brief from the owner's DM gets the same card: one tap, or the console; the owner's words alone start nothing (D1). The `brief` kind is "a coding brief drafted in any session".
2. **§10 Profiles, coding row:** no `WebFetch` (Q6); fushid tools `reply`, `session_note`, `topic_add`, `draft_mr`; no chat history, topic read or images (D8).
3. **§10 brief table:** evidence lines carry the finding with its link (G3); a `reproduce` brief ends with a report and never an MR (owner, 2026-11-14).
4. **§10 Workspace & repos, registry table:** `worktreeName`, `writable`, `hosts`; read-only registration first (D5); load checks; reload on change (Q9).
5. **§10 Workspace step 1:** fushid creates the worktree with hooks off from the full base hash; branch `fushi/<slug>-<hash4>`; the repo's setup steps are the session's.
6. **§10 Workspace step 3:** cleanup only when clean and pushed, else a card; idle per Q2; fushid never deletes a remote branch or closes an MR (Q5).
7. **§10 Machine protection:** thresholds and pause semantics (Q3); the two caps (Q1).
8. **§11 Tool manifest format:** an optional `role` (`mr_open_draft`, `mr_status`) with fixed args and a JSON output; one tool per role; a role tool is run by fushid, never offered to a session (D6).
9. **§7 Risky actions, git row; §9 table:** a coding session's push outside the prefix is risky (Q8); a new row "A coding session can't change the repo's git config or hooks: `.git/config`, `.git/hooks/`, `.git/info/` write-denied" (G4); "A coding session never reads outside content" adds "MR status reads state fields only" (G5).
10. **§13 Memory:** repo-memory diffs from a turn-end snapshot (G6); a marked coding session's repo-memory writes need a `memory_write` approval (Q7); §20's `autoMemoryDirectory` question answered (G17).
11. **§14 Stopping, Kill switch:** a stopped coding session keeps its worktree and MR; the MR watch pauses while stopped.
12. **§16 Owner commands:** `/fushi coding [<n>]`, `close`, `keep`, `mr`, `done`.
13. **tasks.md T12 row:** acceptance "an over-long field is refused and the session drafts again" (G10); "approval in the owner's DM by a card" (D1); "linked to the topic" only when the brief has one; delivers adds the registry checks and reload, the code-host roles, repo-memory diffs, `/fushi coding`; depends adds T20. T8 row: the `role` field. T15 row: `fushi coding` on the console later.
