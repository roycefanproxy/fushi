# Workspace tools: `workspace`, `workspace_fetch`, `workspace_request`

Status: **built offline (2026-11-18)**, from the reviewed design of 2026-11-18 with the review's changes applied. Builds on [write-scope.md](write-scope.md) (which introduced `workspace_request` with `install`). Not live-checked yet (§7).

Code: `src/core/workspace/workspace.ts` (the view, the fetch, each action's plan and run, the import checks), `src/core/workspace/reposfile.ts` (`repos.yaml` writes), `src/core/workspace/repos.ts` (the inode check at load, a folder remote kept `read`), `src/core/workspace/worktrees.ts` (`pushTree` refuses a folder remote), `src/core/workspace/starter.ts` (`treeFacts`, `closeTree`), `src/core/config/schema.ts` (`name`, `purpose`, `groupRead`, `remoteInode`), `src/core/sessions/tools.ts`, `manager-requests.ts`, `manager-live.ts`, `prompt.ts`, `src/core/approvals/desk.ts` (the cards). Tests: `test/workspace.test.ts`, `test/tree-git.test.ts`, `test/coding-push.test.ts`.

## 1. Why

In the owner's DM, FUSHI invented facts about its own setup ("a mirror refreshed on a schedule… maybe under ~/.fushi/run"), because no tool gave it live facts about its repos and trees. These tools do, and every session now has this rule: "Facts about your own environment (repos, trees, files, versions) come from your tools. If no tool tells you, say you don't know."

## 2. `workspace` (read)

One view, built from the same sources as `/fushi repos`: the loaded registry and its refusals (`RepoSource.current()`, `refused()`), Clones' listing (`Clones.list()`) and the coding trees' rows.

| Per repo | |
|---|---|
| id, name, purpose | `name` defaults to the id |
| kind | FUSHI's own clone (of which remote), or "reads your checkout" (no clone) |
| path | the clone's folder, or the owner's checkout (and the git dir it reads) |
| default branch and tip | the clone's last fetched tip, or the checkout's own ref, read from its files |
| last fetch | when, or "never" for a checkout-read repo |
| freshness | fresh: fetched within twice `fetch.everyMinutes`; stale: older, or fetching fails (the error); not ready (cloning, waiting, failed); a checkout-read repo is as fresh as the checkout, and its origin may be ahead |
| allow | `read` or `code`, why it stays read-only if it does, owner-only when `groupRead: false`. A repo whose `remote` is a folder on this Mac (an import) shows "read-only: its remote is a folder on this Mac; coding needs its code-host remote" |
| state | the clone's state (`ready`, `cloning`, …) or `legacy` |

| Per tree | |
|---|---|
| repo, branch, path, id | |
| clean or dirty | `git status` in the tree; "unknown" when it can't be read |
| kept | why, and until when |
| setup | the setup status |

| Scope | Sees |
|---|---|
| owner | everything, including entries that didn't load and why |
| coding | its own repo and its own tree |
| group | the ids, names and purposes of the repos open to groups (`groupRead`), with no paths |

## 3. `workspace_fetch {repo}`

Fetches FUSHI's clone now (`Clones.fetchNow`, the `/fushi repos fetch` path) and returns the default branch's new tip, at most once a minute per repo. A checkout-read repo is never fetched: "this reads your checkout: FUSHI never fetches it. Fetch it yourself, or ask to convert it." A coding session may fetch only its own repo.

## 4. `workspace_request {action, …}`

Every action is an owner-DM card, and the call is refused before any card unless the turn's last message is the owner's own in the DM (as `job_draft`), so injected content can't make cards. The request is planned when the guard sees it: an invalid request is refused with the reason, and no card is made. A valid one is held as a risky approval bound to its exact input, and the card shows the plan. On the tap the plan is made again; if it would change anything other than what the card showed, nothing is done.

| Action | What the card shows | What fushid does on the tap |
|---|---|---|
| `clone {remote, defaultBranch?, name?, purpose?}` | "Clone `<remote>` into FUSHI's workspace?" | a new entry with a generated opaque id (`r-7f3a`), `allow: read`, `groupRead: false`; the first clone starts. Only an internal host (`sessions.internalHosts`) or a known code host (github.com, gitlab.com, bitbucket.org, codeberg.org); a local folder is an `import` |
| `convert {repo}` | "Move `<id>` to FUSHI's own clone?" and the origin | a checkout-read entry gets `remote:` from its checkout's `origin` (same host rule); the first clone is seeded from the checkout as before |
| `import {path}` | "Import `<real path>` as a FUSHI clone?", the git dir, `origin` marked unverified | a new entry whose `remote` is the real git dir and whose `remoteInode` is its device and inode; always a FUSHI clone, never checkout-read, and read only while its `remote` is the folder (below) |
| `remove {repo}` | "Remove `<id>` (name) from FUSHI's repos?" | the entry goes; the existing delete-on-leave flow then sends its own card to delete FUSHI's clone after its last tree. The owner's checkout is never touched |
| `close {tree}` | "Close the coding tree `<branch>` (repo)?", clean or dirty | `/fushi coding close`'s own path: the session ends; a dirty or unpushed tree gets the keep card |
| `rename {repo, name}` | "Rename `<id>` to “name”?" | only `name:` changes |

**Import checks:**
1. The path is made absolute. A symlink anywhere on it is refused: name the real folder.
2. A `.git` file's `gitdir:` is followed, then any `commondir`, and every check below applies to the real git dir too.
3. Neither the folder nor its git dir may be inside `~/.fushi`, `/tmp`, or any folder a session can write: the process temp folder, the session and shell temp roots, the coding trees, every granted folder.
4. A duplicate is checked by real path against every entry's checkout, git dir, clone and local remote, not by `origin`.
5. At every registry load the folder's device and inode are compared with `remoteInode`. If the folder was swapped, the entry is dropped and the owner is told why. Once `remote:` names a code host, there is no folder to compare, and a leftover `remoteInode` is ignored.

**An imported repo can't code while its `remote` is the folder.** A coding tree's `origin` is the repo's `remote`, and a push to a folder runs `git-receive-pack` in that repo, outside the sandbox, with the repo's own hooks and `receive.*` config; fushid's own flags don't reach the receiving side. So a repo whose `remote` is a local path (an absolute or `~/` path, or a `file://` URL) loads as `read` even with `allow: code` (`src/core/workspace/repos.ts`). The owner is told once: "`<id>` stays read-only: its remote is a folder on this Mac; coding needs its code-host remote." and "`<id>`: set `remote:` to its code host (its origin, e.g. `git@…`), then coding is allowed." The note names the folder's own `origin` when that is a code-host URL. As a second guard, `push_branch` refuses to push to such a remote: `Trees.pushTree` runs no git, and the coding desk writes a `branch.push` audit row (`refused`, `local remote`) and tells the owner in the session's thread.

**Fetching from a folder on this Mac** (every `import`, and the seed from the owner's checkout): `git upload-pack` runs in that folder as fushid, outside any sandbox, and reads its config. Every such fetch passes its own `--upload-pack='git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.alternateRefsCommand=true -c uploadpack.allowFilter=false upload-pack'` (command-line config wins over the repo's), with `GIT_ALLOW_PROTOCOL=file`. A pack-objects hook is read only from protected config, never from the repo's own. A network remote keeps its transport (ssh, https). FUSHI's clone must have no `objects/info/alternates`: a first clone that has one fails.

**Names and ids:** `id` is immutable and the key everywhere (memory, trees, the code tools' `repo`); `name:` is a display field defaulting to the id. Tools take the id; a name that only one repo has resolves to its id, and a name several repos share is refused with their ids, so the session asks. A rename refuses a name another repo has. The existing ids (`fushi`, `acme_monorepo`) stay as they are.

**`repos.yaml` writes** (`writeRepos`):
1. The edit goes through the yaml library's Document API, so comments and order survive.
2. Every value written must be one line (a newline or line separator is refused, so a value can't inject keys), and branch names follow `git check-ref-format`'s rules.
3. Compare-and-swap on the file's stamp: the stamp must equal the one the card was planned from, and must still equal it just before the rename.
4. The result is parsed again and diffed: exactly the intended change. A new entry carries only `id`, `name`, `purpose`, `remote`, `remoteInode`, `defaultBranch`, `allow: read` and `groupRead: false` (no `setup`, `writable` or `hosts`).
5. The file is read back after the rename; if it differs from what was meant, the old file is put back.

## 5. Group access: `groupRead`

A per-repo field: whether group sessions' code tools may read the repo. It defaults to `true`, so the existing entries behave as before; every entry fushid writes (clone, import) sets `false`. A group session's code tools get only the repos with `groupRead`: for the others the runner says "must be a registered repo id (none registered)", and `workspace` doesn't list them.

## 6. Profiles

| Profile | Tools |
|---|---|
| owner | `workspace`, `workspace_fetch`, `workspace_request` |
| coding | `workspace` and `workspace_fetch`, for its own repo |
| group | `workspace` (ids, names, purposes) |

Job runs get no `workspace_request`.

## 7. Live checks (owner, on the Mac)

- [ ] "What's the path of your acme_monorepo?" in the DM: the answer is the path `workspace` shows.
- [ ] "Sync to latest master" for a FUSHI clone: the new tip in the answer matches `/fushi repos`; for a checkout-read repo, FUSHI says to fetch it yourself.
- [ ] "Clone it into your workspace" for a checkout-read repo: the Move card with the checkout's origin; Move, then `/fushi repos` shows the clone.
- [ ] Import a local repo: the card shows the real path and the unverified origin.
- [ ] Set the imported repo to `allow: code`: it stays read-only, the DM says to set `remote:` to its code host, and `workspace` shows why.
