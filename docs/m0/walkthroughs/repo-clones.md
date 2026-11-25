# Repo clones walkthrough

Status: **Decided (owner, 2026-11-16): Q1–Q5 of §6 as recommended, plus three additions from the review: a coding tree runs the repo's own setup step (e.g. its codegen) before building, since builds outside the checkout's path may need it; a coding start falls back to a last-fetched state at most 4 h old (not 24 h) when the fetch fails; and the floor denies `~/.fushi` as a whole to sessions, with named exceptions (each session's own scratch folder, a coding session's own tree and repo memory), rather than a list of paths. Post-M0.**

Built (branch `repo-clones`): every §4 item but Live; the setup step is another walkthrough's. Where the build differs from the text: §4 Build notes.

Sources: design Part A (the decision row), §9 (the enforcement table: "FUSHI works only on registered repos", "FUSHI removes only what it created", "A coding session can't change its repo's git config or hooks"), §10 (Where code lives, Workspace & repos, Machine protection), §13 (repo memory), §14 (Kill switch), §15 (Sleep); tasks T8, T12, T13, T16, T17; the [coding](coding.md) (journeys a, b, e, g, h; §2.1 the registry, §2.2 the worktree lifecycle, §2.3 the coding profile; G4, G15, G16), [skills](skills.md) (the source mirrors) and [evals](evals.md) (§2.3 recordings, §2.4 the replay, the no-hindsight rule) walkthroughs; `docs/runbook.md` (Disk, Sleep, Stopping); code `src/core/workspace/{repos,worktrees,disk,starter}.ts`, `src/core/config/{schema,load}.ts` (`RepoEntry`, `resolveRepo`), `src/core/packs/{git,sources,updates}.ts` (`realSourceGit.fetch`, `mirrorDir`, `SkillSources.tick`), `packs/git/tools.yaml`, `src/core/manifests/{build,run}.ts`, `src/core/sessions/{profiles,manager}.ts` (`floorPaths`, `writable`, `gitDenies`, `#codingPlace`, `otherWorktreeAdmins`), `src/core/evals/recordings.ts` (`argValue`), `src/core/process/spawn.ts`, `src/daemon/compose.ts` (the ticks, `repoSnapshot`).

**Notation.** `DM` the owner's DM; `G` "Payments team" (a team group); `S5` a group session in G; `C1` a coding session, `w1` its tree row, `B4` its brief; repos `mono` (the owner's monorepo: checkout `~/work/mono`, a 1.4 GB `.git`, remote `git@code.example.com:platform/mono.git`, default branch `master`) and `payments` (new: `https://code.example.com/payments/payments.git`, default `main`); `9a1b…`, `3f9c…` full commit hashes. Registry migration **17** (16 is taken). Times are the Mac's local time.

| Component | Meaning |
|---|---|
| Clones | new, `src/core/workspace/clones.ts`: the only code that creates, fetches, gcs or deletes a clone; one writer queue per clone (first clone, fetch, gc, keep refs); the freshness gate; the scheduled fetch |
| Gate | `Clones.ready(repoId, need)`: run before any typed tool with a `repo` argument; `need` is the call's commit arguments, or a ref for a tool declaring `fresh` |
| Repos | `src/core/workspace/repos.ts`: the registry as loaded, now with each entry's clone state; reloaded on the file's stamp and when a clone's state changes |
| Trees | `src/core/workspace/worktrees.ts`: coding trees under `~/.fushi/worktrees/<id>/`, made from the clone (shape: Q1) |
| Guard | the disk guard (T12, `disk.ts`); now also checks the clones' volume |
| Starter | T12's coding desk (`starter.ts`): a fetch and the clone's `origin/<default>` before every start |
| Runner | the manifest runner (T8, `manifests/run.ts`) and its caller `SessionManager.#runManifest`: calls Gate first |
| Profiles | `src/core/sessions/profiles.ts`: the sandbox lists (the floor, a coding session's writes) |
| OwnerDm | `src/core/adapter/owner.ts`: fushid's lines and cards in the owner's DM |

---

## 1. Journeys

### a. First registration: the initial clone

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | at the terminal, adds `payments` to `~/.fushi/repos.yaml` (the floor): `remote: https://code.example.com/payments/payments.git`, `defaultBranch: main`, `allow: read` | Repos: the stamp changed → parsed; no clone yet → `repo_clones` row `waiting`; audit `repos.loaded`, `clone.queued` | DM: "Repo registry: mono (coding), payments (read code, cloning)." |
| 2 | Clones | disk check on `~/.fushi`'s volume: 212 GiB free ≥ the resume mark (30 GiB) plus the estimate (unknown for a new remote: 0) | row `cloning`; audit `clone.started` | — |
| 3 | Clones | `git init --bare ~/.fushi/repos/.payments.partial`, its config written (§2.2), then `git fetch --progress origin` (60 min bound, killed after 5 min without progress). Auth as the mirrors: the owner's SSH agent (`SSH_AUTH_SOCK`) or Kerberos cache (`KRB5CCNAME`), the owner's `~/.gitconfig` (`insteadOf`, credential helper), `GIT_TERMINAL_PROMPT=0` | objects arriving into the partial folder | DM (one message, edited at most once a minute): "Cloning payments: 41% of objects, 580 MiB, 4.2 MiB/s." |
| 4 | Clones | `refs/remotes/origin/main` resolves; `git commit-graph write --reachable`; rename `.payments.partial` → `payments` (one `rename`: readers never see a half clone) | row `ready`, `size_bytes`, `last_fetch_ok_at`; audit `clone.ready {ms, bytes}` | the same message: "payments cloned: 1.4 GB in 6 min. Code reads use it; it's fetched every hour." |
| 5 | S5 | `code_search {repo: payments, commit: 9a1b…, pattern: "refundWindow"}` | Gate: the commit is there → `git --git-dir=~/.fushi/repos/payments grep …` | — |
| 2′ | alt | 24 GiB free | row stays `waiting (disk)`; tried again when the guard's free space is back at the resume mark | DM: "Not cloning payments yet: 24 GiB free, and a clone starts only at 30 GiB plus its size. It starts by itself." |
| 3′ | alt | `Permission denied (publickey)`, `Host key verification failed`, `Could not resolve host`, an HTTP 401 | the partial folder deleted; row `failed`, `last_fetch_error`; retried at each scheduled tick (hourly) | DM, once (then at most daily): "Couldn't clone payments: Permission denied (publickey). Is your SSH agent unlocked? For a new host, run `ssh -T git@code.example.com` once in a terminal. Retry now with `fushi repos fetch payments`." |
| 3″ | alt | the transfer stalls for 5 min, or the 60 min bound passes | as 3′, reason `stalled` or `timed out` | as 3′ |
| 3‴ | alt | `fushi stop` (the kill switch) mid-clone | the clone process killed, the partial folder deleted, row `waiting`; it starts over after `fushi start` | the progress message: "Cloning payments: stopped with FUSHI. It starts over when FUSHI starts." |
| 5′ | alt | a read before step 4 | Gate refuses for the model | S5's tool result: "payments is still being cloned (41%): try again in a few minutes." |
| 1′ | alt | `allow: code` before the clone is ready | the entry loads as `read` with the reason; switches to `code` at step 4 | DM: "payments stays read-only until its clone is ready." then "Repo registry: payments (coding)." |
| 1″ | alt | `allow: code` with `remote:` a local path (an absolute or `~/` path, or a `file://` URL: an imported folder) | the entry loads as `read` whatever the clone's state, and never switches to `code`: a push to a folder runs that repo's own receiving side (its hooks, its `receive.*` config) outside the sandbox | DM, once: "payments stays read-only: its remote is a folder on this Mac; coding needs its code-host remote." and "payments: set `remote:` to its code host (its origin, e.g. `git@…`), then coding is allowed." |

### b. A code read: present, missing, fetch failed

Code tools take a full commit hash (`packs/git/tools.yaml`), and a commit's content never changes, so a present commit is always fresh: no fetch, no note. Only a missing commit, or a tool that reads a moving ref (`code_head`, new), needs the clone to be recent.

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | Alice | G: "@FUSHI why do refunds fail since the 10:30 deploy?" → S5 `deployed_version` → `3f9c…` | — | — |
| 2 | S5 | `code_read {repo: mono, commit: 3f9c…, path: "pay/refund.go"}` | Gate: `git --git-dir=~/.fushi/repos/mono cat-file -e 3f9c…^{commit}` (milliseconds) → present → the runner runs `git show` there | — |
| 2′ | alt | `3f9c…` missing (deployed after the last fetch, 09:12) | Gate: a fetch (or joins the one running), waits up to **20 s**; the commit arrives → the read runs; the fetch's own bound stays 10 min | the tool's note: "[mono fetched just now]" |
| 2″ | alt | missing after a fetch that ended under 2 min ago | one `git fetch origin 3f9c…` (a commit on a branch the clone doesn't follow); still missing → refused | "Commit 3f9c… isn't on mono's remote as of 10:41 (fetched just now). Check the hash." |
| 2‴ | alt | the fetch fails, or is still running at 20 s | refused; a slow fetch carries on in the background | "Commit 3f9c… isn't in mono's clone and the fetch failed (Could not resolve host). The clone is as of 09:12 (1 h 29 min ago); master there is 9a1b… (09:05). Code at 9a1b… or older can still be read." |
| 3 | S5 | `code_head {repo: mono, branch: master}` (declares `fresh: 10m`) | Gate: the last good fetch was 7 min ago → no fetch | result `9a1b… master 2026-11-16T09:05:12+08:00`, note "[as fetched 7 min ago]" |
| 3′ | alt | the last good fetch 25 min ago | a fetch, up to 20 s; then the new tip | "[fetched just now]" |
| 3″ | alt | the fetch fails | the last fetched tip, with its age | "[as fetched 3 h 10 min ago, 07:31; fetching failed: Permission denied (publickey)]"; S5 tells G which master it read |
| 4 | Gate | a session asks for made-up hashes in a loop | a miss within 2 min of a finished fetch never starts another (per repo); one `fetch origin <sha>` per hash | audit `repo.fetch {trigger: read}` only for real fetches |

### c. A coding session starts

T12's journey b from the owner's tap, on the clone. Tree shape as recommended in Q1 (a per-session clone borrowing objects from FUSHI's own clone).

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | Approve on `B4` (`fix`, repo `mono`, base `master`) | Desk → Starter.start | — |
| 2 | Starter | T12's re-checks, plus: `mono`'s clone `ready`; the Guard checks the clones' and trees' volume | `w1` `creating`, path `~/.fushi/worktrees/mono/fushi-refund-window-7c2d`, branch `fushi/refund-window-7c2d` | — |
| 3 | Clones | a fetch before every start (skipped when one ended under 2 min ago; joins one running), waiting up to **5 min** | `last_fetch_ok_at` | — |
| 4 | Starter | the base: `refs/remotes/origin/master` in the clone → `9a1b…` (a commit base: `rev-parse --verify`, missing → `fetch origin <sha>` once); a branch clash: a registry row, or `refs/remotes/origin/fushi/refund-window-7c2d` in the clone → `-2` | `w1.base_commit`; keep ref `refs/fushi/keep/w1` → `9a1b…` in the clone (FUSHI's gc keeps the base's history) | — |
| 5 | Trees | `git clone --shared --no-checkout --no-tags ~/.fushi/repos/mono <tree>` (hooks off), then fushid writes the tree's `.git/config` (§2.4: `origin` = the real remote, `push.default=nothing`, hooks off), then `git -C <tree> switch --no-track -c fushi/refund-window-7c2d 9a1b…` | `w1` `active`; audit `worktree.created {layout: clone}` | the header, as T12: **Coding: refund window** · repo mono · base 9a1b… (master, fetched just now) · branch `fushi/refund-window-7c2d` |
| 6 | C1 | edits, tests, `git commit` in its tree: objects and refs go to the tree's own `.git`; the clone is read through `objects/info/alternates`, never written | — | — |
| 7 | C1 | `push_branch` | fushid pushes `refs/heads/fushi/refund-window-7c2d` from the tree straight to `code.example.com` with the owner's SSH agent, then fetches the clone, which brings `origin/fushi/…` in | — |
| 8 | C1 | `draft_mr` | Host: the tip from the tree (`git -C <tree> rev-parse refs/heads/<branch>`), the pack's `mr_open_draft` (T12) | DM, in E9: "Draft MR opened: …" |
| 9 | Host | the MR merges | Trees: `status --porcelain` empty in the tree and its tip contained in `mr_sha` (`merge-base --is-ancestor` in the tree: the clone's fetched objects are visible through the alternates) → delete the tree folder (its path must equal the row's and sit inside `~/.fushi/worktrees/mono/`), `update-ref -d refs/fushi/keep/w1` in the clone | `w1` `removed (merged)` | T12's line: "MR 1302 merged. I closed this coding session and removed its worktree; the branch stays on the code host." |
| 3′ | alt | the fetch fails, and the clone's `origin/master` is under 24 h old | the start goes on from it | the header says "base 9a1b… (master as fetched 3 h ago; the fetch failed: …)" |
| 3″ | alt | the fetch fails and the clone is over 24 h old | `w1` `failed` | T12's card **C3 didn't start** · "mono's clone is 2 days old and fetching fails (…)" · [Retry] [Discard] |
| 5′ | alt | the clone isn't ready (being made, failed) | refused at step 2, as a `read` repo | "mono's clone isn't ready, so nothing started." |

### d. The scheduled fetch

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | Clones | each minute's tick: a repo whose last fetch attempt is 60 min old or more (`fetch.everyMinutes`), one repo at a time; at fushid's start and at a wake every repo is due | — | — |
| 2 | Clones | `git --git-dir=<clone> fetch --prune --no-tags --no-recurse-submodules origin` (10 min bound, the mirrors' `realSourceGit.fetch` limit) | `refs/remotes/origin/*` moved; `last_fetch_ok_at`; `fail_count` 0; audit `repo.fetch {trigger: schedule, ok, ms, refs}` | — |
| 3 | Clones | after a good fetch, when the last gc is 7 days old: `git gc --quiet` (never below the disk floor) | `last_gc_at`, `size_bytes` | — |
| 2′ | alt | the fetch fails | `fail_count` +1, `last_fetch_error` | nothing for the first two |
| 2″ | alt | the third failure in a row | — | DM, then at most once a day while failing: "mono: fetching fails since 09:12 (Permission denied (publickey)). Reads use the clone as of 09:12; coding starts say so. `/fushi repos` for every repo." |
| 2‴ | alt | the first good fetch after a reported failure | `fail_count` 0 | DM: "mono: fetching works again (it failed for 3 h)." |
| 1′ | alt | FUSHI stopped, the disk below the floor, or the first clone still running | skipped | — |
| 1″ | alt | the owner: `/fushi repos fetch mono` or `fushi repos fetch mono` | a fetch now, through the queue | "mono fetched: 23 refs moved, master 9a1b… → 4e07…." |

### e. A fetch while a coding tree exists

| What | During a fetch of the clone |
|---|---|
| The tree's files, index, branch, commits | untouched: they live in the tree's own `.git` |
| The tree's view of old objects | kept: the keep ref holds its base and all its history, and `gc.pruneExpire` is 2 weeks |
| New objects in the clone | visible to the tree through the alternates (add-only) |
| `origin/fushi/<branch>` in the clone | moves when someone else pushes to the MR's branch; the session sees it only by fetching in its tree (its `origin` is the real remote), and a non-fast-forward push fails as it should |
| `--prune` after the MR's source branch is deleted | removes the clone's `origin/fushi/<branch>`; the tree keeps its local branch; cleanup (c 9) compares with `mr_sha`, not the remote ref |
| fushid's own writes to the clone (fetch, gc, keep refs) | one at a time through the clone's queue; a tree creation waits for a running fetch; reads never wait |

With the alternative shape (Q1 b, `git worktree add` from the clone), the branch and its commits live in the clone: a fetch and a session's `git commit` write the same `.git` at once (loose refs under different names, so git's own locks settle it; T12's lock retries stay).

### f. The disk-guard floor

| Event | Component | Outcome | Owner sees |
|---|---|---|---|
| free space on the volume of `~/.fushi/repos` or `~/.fushi/worktrees` below 20 GiB (`coding.diskPauseGiB`) | Guard (each minute, and before a first clone, a fetch, a gc, a tree) | coding paused as T12 (journey g); scheduled and read-triggered fetches skipped; no gc; no first clone; a running first clone killed and its partial folder deleted | once, T12's line plus: "Fetching and cloning are paused too; code reads use the clones as they are." |
| a read of a missing commit while paused | Gate | refused, no fetch | "Commit 3f9c… isn't in mono's clone, and fetching is paused (14 GiB free). The clone is as of 09:12." |
| back at 30 GiB (`coding.diskResumeGiB`) | Guard | resumed; each repo's due fetch runs; a waiting first clone starts if free ≥ 30 GiB plus its estimate | T12's "Disk OK" line |
| a first clone's estimate | Clones | the size of `checkout`'s `.git/objects` when the entry names one (read as files), else unknown | — |

### g. Removing a repo

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | deletes `payments` from `repos.yaml` | Repos: gone from the registry: code tools refuse it ("not a registered repo"), no new coding start; row `orphaned`; nothing deleted on a file edit (a typo must not cost a 1.4 GB download) | DM card **Delete payments' clone?** · "1.4 GB at ~/.fushi/repos/payments. 1 coding session still uses it (C2); its repo memory stays." · [Delete when C2 closes] [Keep] |
| 2 | owner | Delete when C2 closes | row `removing` | `✓ It goes when C2 closes.` |
| 3 | Starter | C2 closes (any T12 close path; its tree removed if clean, else T12's keep card) | — | — |
| 4 | Clones | no tree row left on the repo → the clone folder deleted | row deleted; audit `clone.removed {bytes}` | "Deleted payments' clone (1.4 GB)." |
| 1′ | alt | no coding session uses it | the card says so; [Delete] deletes at once | — |
| 2′ | alt | Keep, or no tap in 7 days | the clone stays, listed in `/fushi repos` as "not registered" and never fetched; re-adding the same id with the same remote reuses it | — |
| 1″ | alt | the entry comes back with another `remote` | a new clone (step a); the old one goes through this card | — |

Repo memory (`~/.fushi/personas/<p>/repos/<id>/memory/`) is never deleted with a clone: it is small, persona-owned, and returns when the id is registered again.

### h. Moving `mono` from the owner's checkout to a clone

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | fushid | the new code loads `mono` as written today (`gitDir: ~/work/mono/.git`, no `remote`) | a legacy entry: reads use the owner's `.git` as today; `allow: code` loads as `read` ("coding needs FUSHI's own clone"); no fushid fetch ever runs there | DM, once: "mono still reads your checkout. Add `remote: git@code.example.com:platform/mono.git` (your checkout's origin) and rename `gitDir: ~/work/mono/.git` to `checkout: ~/work/mono` to move it to FUSHI's own clone." (the URL read from `~/work/mono/.git/config` as a file) |
| 2 | owner | adds `remote:`, keeps `gitDir:` for now | the clone starts (journey a); reads stay on `gitDir` until it is `ready` | the progress message |
| 3 | Clones | with Q2 approved: first `git fetch <owner .git> +refs/remotes/origin/*:refs/remotes/origin/*` into the partial clone (a read of the owner's repo, as the code tools do today: its objects copied, nothing written there), then `git fetch origin` for the rest | the clone has only what `origin` had, never the owner's local branches | "Cloning mono from your checkout's copy of origin (1.4 GB, local), then from code.example.com." |
| 4 | Clones | ready | Repos: `gitDir` now resolves to the clone; `repo_clones.former_git_dir` = `~/work/mono/.git` | "mono now reads FUSHI's own clone. Rename `gitDir:` to `checkout:` in repos.yaml; FUSHI no longer reads your checkout." |
| 5 | fushid | the `fushi/…` branches and `.worktrees/fushi-*` folders in the owner's checkout that no open row holds (refs and folders read as files) | nothing changed in the owner's repo | DM, once: "Left in ~/work/mono from earlier coding sessions: 3 `fushi/…` branches, 1 worktree folder. FUSHI no longer uses them: `git branch -D …`, `git worktree remove …` if you don't need them." |

What stays, keyed by the repo id or by commit: repo memory (the same folder), the `worktrees` rows and their history, briefs, approvals and topic entries naming `mono`, the repo skill snapshots (`sources/` by id and commit), audit rows (`tool.call` args hold the id), eval recordings (args by id; their `argv` path maps through `former_git_dir`, §2.6). What changes: a coding session still open in `~/work/mono/.worktrees/` finishes there (`layout: checkout`, Q5); every new one uses the clone. (`readOwnerMemory`, which needed `checkout:`, has since been retired: [safeguards](safeguards.md) §2.3.)

### i. fushid down for a week

| Event | Outcome | Owner sees |
|---|---|---|
| fushid starts on 11-23 | Clones reconciles: a `.<id>.partial` folder is deleted and that clone starts over; a `ready` row whose folder is gone becomes `waiting` (cloned again); every repo is due: one fetch each, in turn (a week of a monorepo: minutes) | nothing, unless one fails (then d 2″ at once, since the clone is over 24 h old) |
| a read in the first minutes | a present commit reads at once; a missing one waits up to 20 s on the running fetch, else the refusal names the clone's age ("as of 11-16 18:40, 7 days old; fetching now") | — |
| a brief approved before the downtime | T10's expiry holds; a start fetches first (c 3) | — |
| open coding sessions | resume from their rows (T12 h); their trees are intact (own `.git`, keep refs) | — |
| the weekly gc | runs after the first good fetch | — |

---

## 2. Contract

### 2.1 `repos.yaml`

```yaml
fetch:
  everyMinutes: 60             # the scheduled fetch (new, default 60)
repos:
  - id: mono
    remote: git@code.example.com:platform/mono.git   # new: FUSHI's clone comes from here
    checkout: ~/work/mono       # new, optional: your own checkout; never written
    defaultBranch: master
    allow: code
    writable: [~/Library/Caches/go-build]
  - id: payments
    remote: https://code.example.com/payments/payments.git
    defaultBranch: main
    follow: [main, "release/*"] # new, optional: branches fetched (default all)
    allow: read
```

| Field | Rule | Status |
|---|---|---|
| `remote` | `git@host:path`, `ssh://…`, `https://…` without user or password, or an absolute local path (a repo with no hosted origin: its branches are then what reads see; read only, a 1″); one id per remote; required for `allow: code`, and for coding it must be a code host, not a local path | new |
| `checkout` | the owner's checkout folder: the one-time seed (Q2), and a write-deny in coding sessions (a clone-layout tree's sessions may not read it either); no fushid git command runs there except the seed's read | new |
| `follow` | branch names or globs fetched into `refs/remotes/origin/`; default all branches; the default branch always | new |
| `gitDir` | legacy: without `remote`, reads use it as today (`read` only, never fetched); with `remote`, reads use it until the clone is ready, then it is ignored with a DM line | kept for the move, removed later |
| `worktreeDir` | ignored when `remote` is set (trees are always `~/.fushi/worktrees/<id>/`), with a DM line; the T12 check that it is git-ignored in the checkout goes. A legacy `gitDir` entry may leave it out (its trees would go under `~/.fushi/worktrees/<id>/`); on an `allow: read` legacy entry nothing reads it, so it loads with a one-time DM line to remove it | kept for legacy `code` entries (their coding trees in the owner's checkout) |
| `id`, `defaultBranch`, `branchPrefix`, `allow`, `worktreeName`, `writable`, `hosts`, `skillsDir` | unchanged (`readOwnerMemory` is retired: it loads and is ignored, [safeguards](safeguards.md) §2.3); the id also names the clone and the tree folder, so a renamed id is a new repo (new clone; memory doesn't follow) | built |
| `services` | `{files: <glob of tracked files>, name: <field path, e.g. resources[].name>}`, YAML or JSON files: the repo's service index, built at the read commit (`refs/remotes/origin/<defaultBranch>` in the read path) and rebuilt when it moves; the hints and `service_lookup` ([knowledge](knowledge.md) §2.8) | new (2026-11-20) |
| `knowledge` | up to 20 tracked paths, each a string or `{path, class, title}`: the repo's entry docs, served as knowledge docs `repo/<id>/<path>` at the read commit; `class` is `owner-only` (the default) or `group-safe` ([knowledge](knowledge.md) §2.8) | new (2026-11-20) |
| `fetch.everyMinutes` | 15 to 1440 | new |
| Checks at load | as T12, plus: a `code` entry needs `remote` and a `ready` clone, else it loads as `read` with the reason; a remote with credentials in it is refused | new |

### 2.2 The clone

| Item | Rule |
|---|---|
| Place and form | `~/.fushi/repos/<id>`, a bare repo (no checked-out files), shared by all personas like `repos.yaml`; built in `~/.fushi/repos/.<id>.partial` and renamed when complete |
| Config (written by fushid at init, never by a session) | `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `protocol.ext.allow=never`, `remote.origin.url` = `remote`, `remote.origin.fetch` = `+refs/heads/<each follow>:refs/remotes/origin/<same>`, `remote.origin.tagOpt=--no-tags`, `fetch.prune=true`, `fetch.recurseSubmodules=false`, `gc.auto=0`, `gc.pruneExpire=2.weeks.ago` |
| Every fushid git command | argv through the shared spawn helper, as Trees and the mirrors: `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.ext.allow=never --git-dir=<clone>`; the allowlisted environment plus `SSH_AUTH_SOCK`, `KRB5CCNAME`; `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`; `cwd` the temp folder |
| Refs | `refs/remotes/origin/*` (fetched), `refs/fushi/keep/<worktreeId>` (one per open tree: its base), nothing else; no local branches |
| Bounds | first clone 60 min, killed after 5 min without progress; fetch 10 min; a read waits 20 s; a coding start waits 5 min; gc 30 min |
| Queue | one writer at a time per clone: first clone, fetch, `fetch <sha>`, gc, keep-ref updates, tree creation; reads (`grep`, `show`, `log`, `cat-file`) never queue |
| Removed | only on the owner's tap (journey g), only with no tree on it |

### 2.3 The freshness rule (Gate)

| Call | Fresh when | Otherwise |
|---|---|---|
| A tool whose `commit` arguments are all in the clone (`cat-file -e`) | always: a commit is immutable | — |
| A missing commit | — | a fetch unless one ended under 2 min ago (then `fetch origin <sha>` once); wait 20 s; still missing → refused with the clone's age and its default-branch tip |
| A tool declaring `fresh: <duration>` (`code_head`: 10 min) | the last good fetch is within it | a fetch, wait 20 s; on failure the last fetched state, with its age |
| A coding start | a fetch ended under 2 min ago | a fetch, wait 5 min; on failure the last fetched state when under 24 h old, said in the header; older → the failed-start card |
| A clone not ready | — | the legacy `gitDir` when there is one, else refused ("being cloned, 41%") |
| FUSHI stopped, or below the disk floor | as above without any fetch | refusals name the reason |

The Gate's notes go in the runner's `note`, never in the served text.

`code_head` (new in `packs/git/tools.yaml`): `repo`, `branch` (a branch-name pattern); `git --git-dir={repo} for-each-ref --format=%(objectname) %(refname:lstrip=3) %(committerdate:iso-strict) refs/remotes/origin/{branch}`; `fresh: 10m`; `dataClass: code`; profiles owner, group, coding.

### 2.4 Coding trees (per Q1's recommendation)

| Step | What fushid runs | Rule |
|---|---|---|
| Create | `git clone --shared --no-checkout --no-tags <clone> <tree>`; then writes `<tree>/.git/config`: `remote.origin.url` = `remote`, `push.default=nothing` (a push needs an explicit refspec), `core.hooksPath=/dev/null`, `core.fsmonitor=false`; then `git -C <tree> switch --no-track -c <branch> <hash>` | `<tree>` = `~/.fushi/worktrees/<id>/<worktreeName>`; the keep ref first |
| Use | the session's working folder; it commits into `<tree>/.git`, and fushid pushes its branch to the real remote on `push_branch` | the clone is read only, through `objects/info/alternates`; fushid never pushes to a local-path remote (`pushTree` refuses it before any git runs; the desk audits `branch.push` `refused` and tells the owner) |
| Remove | T12's clean-and-pushed check run in the tree → delete the folder, drop the keep ref | the path must equal the row's and sit inside `~/.fushi/worktrees/<id>/` |
| Reconcile at start | a `creating` row: folder with a `.git` and the branch checked out → `active`, else `failed` and the folder deleted; keep refs with no open row dropped | only recorded rows |

Borrowing objects is safe here and not from the owner's checkout because FUSHI runs its clone's gc, never with `--prune=now`, and the keep ref holds each tree's base. A clone is deleted only after its last tree.

### 2.5 Security

| Rule | How |
|---|---|
| The owner's repos are never written | no fushid git command names a checkout as `--git-dir`, `-C`, `--work-tree` or `cwd`, except the seed's read of a `checkout` (Q2); legacy entries never fetch; the T12 property test extended to `Clones` |
| No repo code runs in fushid | hooks and fsmonitor off on every command and in the clone's and trees' config; `protocol.ext` off; no submodules; no LFS or other filters (no filter driver is configured) |
| Sessions can't write a clone (the floor) | `~/.fushi/repos` joins `floorPaths` for every profile; a coding session's `allowWrite` holds its own tree, never the clone |
| Sessions can't write another session's tree | `~/.fushi/worktrees` joins `floorPaths` for owner and group sessions; a coding session's writes are an allowlist (its tree, scratch, repo memory, `writable`), so other trees are out; the folder is left off a coding session's floor because a deny wins over its own tree's allow |
| A coding session can't change its tree's git setup | write-denied: `<tree>/.git/config` (filters, hooks, the remote), `hooks/`, `info/`, `objects/info/alternates`; so fushid's `status` at cleanup runs no filter the session wrote |
| Credentials | fushid's git gets the SSH agent socket and the Kerberos cache only, as the mirrors and Trees (T12 G15); no token in any config or URL; the coding session keeps `SSH_AUTH_SOCK` for its push (T12); Q3 for a key of FUSHI's own |
| Removing `~/.fushi` removes everything | no ref, worktree, config or hook of FUSHI's in any of the owner's repos; pushed `fushi/…` branches and MRs stay on the code host, as T12 |

### 2.6 What else changes

| Part | Change |
|---|---|
| Code tools (`code_search`, `code_read`, `code_history`) | `{repo}` renders the clone's path (`buildCall` → `ResolvedRepo.gitDir`); the Gate runs before them; no other change; the runner's sandbox still gives them no network (fetches are fushid's) |
| Owner sessions | unchanged reads of anything; can't write `~/.fushi/repos` or `~/.fushi/worktrees` |
| Group sessions | unchanged: typed tools only; they see `origin`'s code, never the owner's unpushed work |
| Repo memory | unchanged folder, keyed by id: FUSHI's own memory for the repo, the coding session's only memory. The owner's Claude Code memory for the checkout (`~/.claude/projects/<checkout as dashes>/memory`) isn't read: `readOwnerMemory` is retired ([safeguards](safeguards.md) §2.3) |
| Repo skills (`skillsDir`, root CLAUDE.md / AGENTS.md) | read from the clone's objects at the base commit (`compose.ts` `repoSnapshot`) |
| T17 eval | typed tools never run in a replay, so no fetch ever happens there (the Gate sits on the live runner path, which the Replay swaps out); recordings keep the served text, never the Gate's note; a capture's `argv` naming `--git-dir=<former path>` or the clone's path both parse to the repo id (`former_git_dir`); a `code_head` recording is served only when captured no later than 2 min after the replay's now (the no-hindsight rule, applied to `fresh` tools) |
| Runbook (`docs/runbook.md`) | Disk table: "Repo clones · one per registered repo, deleted on the owner's tap · `/fushi repos`"; coding worktrees under `~/.fushi/worktrees/`; Stopping: a stop also halts fetching |

### 2.7 Data model (registry migration 17)

| Table | Columns | Rule |
|---|---|---|
| `repo_clones` (new) | `repo_id`, `remote`, `path`, `state` (`waiting`, `cloning`, `ready`, `failed`, `orphaned`, `removing`), `wait_reason`, `size_bytes`, `estimate_bytes`, `created_at`, `last_fetch_at`, `last_fetch_ok_at`, `last_fetch_error`, `fail_count`, `reported_at`, `last_gc_at`, `former_git_dir` | one row per id; written only by Clones |
| `worktrees` | `layout` (`checkout` for rows from before, `clone`), `keep_ref` | `layout` picks Trees' commands |
| `card_tokens` | purpose `repos` (rebuilt CHECK) | the delete card |

### 2.8 What the owner sees

| Where | What |
|---|---|
| Owner's DM | the registry line with "cloning"; the progress message; clone done or failed; fetch failing (third in a row, then daily) and working again; the delete card; the move lines (journey h) |
| `/fushi repos`, `fushi repos [--json]` (`repos.list`) | `mono · ready · 1.4 GB · fetched 12 min ago · master 4e07… · 1 tree` · `payments · cloning 41%` · `old-api · not registered · 0.3 GB` |
| `/fushi repos fetch <id>`, `fushi repos fetch <id>` (`repos.fetch`) | a fetch now, or a failed first clone tried again |
| `fushi doctor` | each clone's state and age; a `code` entry left `read`, and why |
| A coding session's header | the base and when its branch was fetched |

### 2.9 Audit

| Row | When | Refs |
|---|---|---|
| `clone.queued` / `clone.started` / `clone.ready` / `clone.failed` / `clone.removed` | Clones | `repoId`, `ms`, `bytes`, `reason` |
| `repo.fetch` | every fetch and `fetch <sha>` | `repoId`, `trigger` (`schedule`, `read`, `coding`, `start`, `wake`, `owner`), `ok`, `ms`, `refs` moved, `reason` |
| `repo.gc` | every gc | `repoId`, `ms`, `bytesBefore`, `bytesAfter` |
| `worktree.created` | as T12 | adds `layout` |

---

## 3. Defaults

| # | Point | Default |
|---|---|---|
| 1 | Clone form | bare, `~/.fushi/repos/<id>`, one per repo for all personas; built under a partial name and renamed |
| 2 | What's fetched | every branch into `refs/remotes/origin/` (narrowed by `follow`), with prune, no tags, no submodules, no LFS |
| 3 | Reads by commit | never a fetch when the commit is there |
| 4 | Missing commit | one fetch per repo at most every 2 min, a 20 s wait, then `fetch origin <sha>` once |
| 5 | Moving refs | `code_head` fresh for 10 min; a coding start always fetches unless one ended under 2 min ago (5 min wait) |
| 6 | Scheduled fetch | every 60 min, at start and at every wake; one repo at a time; skipped while stopped, below the disk floor or during the first clone |
| 7 | Bounds | first clone 60 min, 5 min stall; fetch 10 min; gc 30 min |
| 8 | Failure lines | the first failure of a first clone; the third fetch failure in a row, then at most daily; the recovery |
| 9 | gc | weekly after a good fetch; `gc.auto=0`, 2-week prune; keep refs for open trees |
| 10 | Kill switch | no fetch or clone starts while stopped; a running one is killed (a first clone starts over) |
| 11 | Disk | a first clone starts at the resume mark plus its estimate; everything that writes a clone stops below the pause mark |
| 12 | Removal | never on a file edit; a card; the clone goes after its last tree; repo memory stays |

## 4. Build list

- [x] Schema: `remote`, `checkout`, `follow`, top-level `fetch`; `gitDir` and `worktreeDir` optional (one of `gitDir`, `remote` required); load checks (§2.1)
- [x] Registry migration 17: `repo_clones`, `worktrees.layout` and `keep_ref`, card purpose `repos`
- [x] Clones (`clones.ts`): first clone with progress and stall watch, the queue, fetch, `fetch <sha>`, gc, keep refs, reconcile at start, removal; reusing the mirrors' safe options and env (`packs/git.ts`)
- [x] Gate: in the runner's caller (`SessionManager.#runManifest`, the scheduler's checks, the desk's approved actions) before any `repo` tool; `fresh` in `ToolSpec`; `code_head` in the git pack
- [x] Repos: `ResolvedRepo` split into the read path (clone or legacy `gitDir`) and `checkout`; reload on clone state changes
- [x] Trees and Starter: the clone layout (§2.4), fetch before start, the header's base age; legacy rows keep T12's commands
- [x] Profiles: `~/.fushi/repos` on every floor, `~/.fushi/worktrees` on owner and group floors; a coding session's writes and denies for its tree
- [x] Guard: the clones' volume; pause and resume of fetches and first clones
- [x] Evals: `argValue` maps `former_git_dir` and the clone path; the no-hindsight cut for `fresh` tools
- [x] Commands: `/fushi repos [fetch <id>]`, `fushi repos [fetch <id>] [--json]`, `repos.list`, `repos.fetch` with `pnpm gen:protocol`; `fushi doctor` rows; runbook rows
- [x] Tests: every journey a–i on real temporary repos (a bare "remote", a clone, trees, a force-push and prune, a gc with a keep ref), a fake `statfs`, the clock; the property test that no fushid argv names a checkout
- [ ] Live: the first clone of `mono` (time, 1.4 GB on disk, progress in the DM); a fetch with the agent locked; a coding start, push and cleanup from a tree; a build in `~/.fushi/worktrees/mono/` (G10)

### Build notes

- The floor: the sandbox lets a deny win over an allow, so "`~/.fushi` as a whole, but the session's own places" is every entry under `~/.fushi` at the session's start except the folders leading to its own places, plus every path FUSHI names (there or not yet). A brand-new name a session makes under `~/.fushi` itself is writable to that session; nothing of fushid reads it.
- A coding start's base resolves in the clone; a short commit hash the clone doesn't have is refused with "give the full hash" (only a full one can be fetched with `fetch origin <sha>`).
- A ready clone whose entry's `remote` changes is orphaned (the delete card); the new remote's clone starts once the old one is deleted (one folder per id).
- The Gate's refusals and notes, the coding header and the DM lines follow §1's wording; times are the Mac's local time.
- `fushi doctor` reads `repos.list`: a row per clone, and one per `code` entry left `read` with its reason (also in `repos.list` as `readOnly`).

## 5. Gaps

| # | Found | Where | Resolution |
|---|---|---|---|
| G1 | One path, `ResolvedRepo.gitDir`, is at once where reads go, where worktrees are made, what a coding session may write, and (by `dirname`) the owner's checkout | `config/load.ts` `resolveRepo`; `sessions/manager.ts` `#codingPlace` (`checkout = dirname(repo.gitDir)`, the owner-memory path); `profiles.ts` `writable()` | split: the read path from the clone state, `checkout` from the registry; `ResolvedRepo` gains `clone` |
| G2 | A `git worktree` needs its session to write the shared `.git` (objects, refs, `worktrees/<own>`): `writable()` adds `c.gitDir`. With worktrees of the clone, "sessions can't write the clone" can't hold, and one session's mistake (a deleted pack) breaks every group's code reads | `profiles.ts` `writable`, `gitDenies` | Q1 |
| G3 | Trees assumes the session's branch lives in the repo's one `.git` | `worktrees.ts` `tip`, `contained`, `remove` (`worktree list`, `branch -D`), `prune`; `starter.ts` `#place` (`trees.tip`); `manager.ts` `otherWorktreeAdmins` | per-row `layout`; the clone layout reads the tree's `.git` |
| G4 | Today's base resolution fetches into the owner's `.git` (its `origin/*` refs, `FETCH_HEAD`, its locks) | `worktrees.ts` `resolveBase` | gone: starts fetch the clone; legacy entries are `read` and never fetched |
| G5 | The runner is generic and `buildCall` pure: there is no place for a fetch before a tool | `manifests/run.ts` `runTool`, `build.ts` | the Gate in the callers; the Replay's swapped `runTool` skips it by construction |
| G6 | The spawn helper can't stream a clone's progress, and keeps only 8 KiB / 40 lines of stderr | `process/spawn.ts` `spawnProcess` | an `onStderr` line callback (as `spawnStreaming` has), and the stall watch on it |
| G7 | The floor lists paths, not the runtime home: owner sessions may write `$HOME` minus the floor, so new folders under `~/.fushi` are writable until listed; and a deny wins over a coding session's own allow | `profiles.ts` `floorPaths`, `sandboxFilesystem` | §2.5 |
| G8 | Eval captures name the repo by its `--git-dir` path; after the move they'd be `stale` and never served | `evals/recordings.ts` `argValue` (`r.gitDir === text`) | `former_git_dir` |
| G9 | The registry is read by the file's stamp only; a clone becoming ready must change `allow` and the read path without an edit | `repos.ts` `RepoSource.#load` | a second stamp: the clone rows' version |
| G10 | Builds that depend on the checkout's location (a GOPATH-style path, absolute paths in generated files) may fail in `~/.fushi/worktrees/` | T12 G16, live | the live check; if needed a per-repo tree folder outside every checkout |
| G11 | No typed tool turns a branch into a commit, so "reads see origin" had no way to read origin's tip | `packs/git/tools.yaml` | `code_head` |
| G12 | Two clones of one remote cost twice the disk | §2.1 | one id per remote |

## 6. Questions (decided by the owner, 2026-11-16: all five as recommended)

- **Q1. The shape of a coding tree.** *Recommended:* a per-session clone that borrows objects from FUSHI's own clone (`git clone --shared ~/.fushi/repos/mono ~/.fushi/worktrees/mono/<name>`). The session writes only its own folder and its own `.git`, never FUSHI's clone, so a session's mistake can't break the code reads every group depends on. Borrowing is safe here, unlike from your checkout, because FUSHI runs that clone's gc and pins each tree's base. *The alternative* is `git worktree add` from the clone, as T12 does today in your checkout: one set of refs, but the session must write the clone's `objects/` and `refs/`, so "sessions can't write the clone" doesn't hold.
- **Q2. Seed mono's first clone from your checkout?** *Recommended:* yes, once, for entries that name a `checkout`. FUSHI copies only your checkout's copy of `origin` (`refs/remotes/origin/*`) into its new clone. That takes about a minute locally, instead of downloading 1.4 GB. It reads your `.git` once, the kind of read the code tools do today, and writes nothing there. Then it fetches `origin` for the rest. Your local branches and unpushed commits never come across. *The alternative* is always cloning from the remote: never a read of your checkout, but minutes to tens of minutes per large repo.
- **Q3. Whose credentials fetch and push?** *Recommended for M1:* your SSH agent (or Kerberos ticket), as the skill-source mirrors and T12 already use. fushid's git gets only the agent socket, and a coding session keeps it for its push. Nothing new is stored. *The alternative* is a key of FUSHI's own (a deploy key, or a token limited to these repos) in `~/.fushi/secrets`, used through `core.sshCommand`. It limits what a coding session's push can reach, but it is one more credential to set up and rotate per repo.
- **Q4. What does removing a repo from `repos.yaml` delete?** *Recommended:* nothing at once. A card asks to delete the clone (its size shown). The clone goes after its last coding session closes, and the repo's FUSHI memory always stays, so a typo in the file never costs a re-download. *The alternatives* are deleting the clone automatically after 7 days unregistered, or deleting it at once along with its memory.
- **Q5. Coding sessions already open in `~/work/mono/.worktrees/` when mono moves.** *Recommended:* they finish where they are, on T12's commands (`layout: checkout`), and every new one uses the clone. The entry keeps `gitDir` only until those sessions close. *The alternative* is to close them at the move, through T12's cleanup card (removed if clean and pushed, otherwise yours to decide).

## 7. Design changes (next docs pass on `design.html`)

1. §10 Where code lives: "the code source is the owner's monorepo itself" and the cost-of-sharing table go. The new text: FUSHI's own clone per repo, fetched by fushid, read at a commit. The [Later] devbox clone and the `reference-transaction` hook are now covered.
2. §10 Workspace & repos: the registry table gets `remote`, `checkout`, `follow` (`gitDir` legacy); trees go under `~/.fushi/worktrees/<id>/` (Q1); clones and the scheduled fetch are added to the diagram text; the step 1 text: a fetch and `origin/<default>`.
3. §9 enforcement table: "FUSHI never writes the owner's repos", and "Sessions can't write FUSHI's clones" (the floor).
4. §14 Kill switch: fetching and cloning stop too. §16: `/fushi repos [fetch <id>]` and `fushi repos`.
5. Glossary "Repo registry" and "Runtime home": the clones and trees folders.
