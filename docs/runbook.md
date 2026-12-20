# FUSHI runbook

How the owner runs `fushid` on the Mac: setup, secrets, stopping, shutdown, deploys, logs and disk. Background: design §14 (Stopping, Kill switch) and §15 (Where it runs); [the LaunchAgent walkthrough](m0/walkthroughs/launchagent.md).

| What | Where |
|---|---|
| Runtime home | `~/.fushi/` (`FUSHI_HOME` overrides): personas, registry, secrets, FUSHI's Claude Code folder, packs |
| Live code | `~/.fushi/app/<sha12>/` (one plain folder per release, from GitHub's tarball), `~/.fushi/app/current` the live one |
| Releases | `~/.fushi/releases/`: the last scan of FUSHI's GitHub releases and the kept downloads (the live, previous and newest release's), each with its sha256; only fushid and its prepare write it |
| LaunchAgent | `~/Library/LaunchAgents/fushi.fushid.<persona>.plist`, label `fushi.fushid.<persona>` |
| The command | `~/.local/bin/fushi` (a shim running `~/.fushi/app/current/src/cli/main.ts`) |
| Logs | `~/.fushi/logs/fushid.out.log`, `fushid.err.log` (rotated at 10 MiB, 5 kept) |
| Registry backups | `~/.fushi/backups/` (one per deploy, 10 kept) |
| Repo clones | `~/.fushi/repos/<id>/`: FUSHI's own clone of each repo in `repos.yaml` with a `remote`, fetched by fushid (`/fushi repos`, `fushi repos`) |
| Coding trees | `~/.fushi/worktrees/<id>/<name>/`: one per coding session, a clone borrowing objects from `~/.fushi/repos/<id>` |

## Setup (first install)

1. **`fushi init`**, from a checkout of FUSHI at a release tag, its dependencies installed (`pnpm install --frozen-lockfile`): `node src/cli/main.ts init`. It asks its way through nine steps. Each one can be run again on its own with `--step <name>`:
   - `preflight`: Node 26, macOS, a sandbox that really runs (a real `sandbox-exec` call), git, pnpm, Claude Code and its login in FUSHI's own folder, ffmpeg and resvg (both optional), free disk. A FAIL stops init before anything is written. The login is a warning: run `CLAUDE_CONFIG_DIR=~/.fushi/claude claude`, then `/login`; FUSHI can't answer until then.
   - `persona`: the runtime home (`~/.fushi`; `FUSHI_HOME` moves it) and the persona, `fushi` (this release runs one). For each config file that's already there, it asks whether to keep it as it is; Enter keeps it.
   - `adapter`: the chat app. For Lark: a custom app with the bot capability, the long connection for events (init lists the events), the permissions it names, and a published version. It asks for the app ID, then the app secret, typed with echo off. It checks both with one read-only call (the bot's own info, which sends nothing), then stores them in `~/.fushi/secrets/<persona>.env`.
   - `owner`: who you are. Init connects as the bot and prints a one-time code. Send the code to the bot in a direct message: the sender the platform verifies becomes the owner in `acl.yaml`. A DM without the code is ignored. Or type your ID and your organisation's tenant ID, both as `lark:<id>`.
   - `chats`: none. Your DM with the bot needs no entry. Add FUSHI to a group, and the setup card it sends you allows it.
   - `repos`: optional, repos FUSHI may read. They go in `repos.yaml` read only and owner-only, as the DM's clone card adds them.
   - `packs`: the bundled `git` and `knowledge` by default, or any pack in `~/.fushi/packs/<name>/`.
   - `review`: shows `config.yaml` and `acl.yaml` (and `repos.yaml` if you added a repo): a new file in full, a changed one as a diff. On a yes it writes them, each existing one copied first to `<file>.pre-init-<UTC time>.bak` beside it. Then it checks them as `fushid --check` reads them. Both files carry `schemaVersion: 1`. It refuses while an upgrade is on trial, like `fushi config migrate`.
   - `install`: `fushi install`, step 3 below. It's the only step that writes outside `~/.fushi`. Until a release is deployed it says so, and stops there.
2. `tools/deploy-live.sh <tag>` from the same checkout. It makes the slot, installs its dependencies offline, checks the config init wrote and points `current` at it.
3. `node ~/.fushi/app/current/src/cli/main.ts init --step install` (the same as `… install`). It moves an old `~/fushi` to `~/.fushi` once, stopping a `fushid` run by hand first when you pass `--take-over` (otherwise stop it with Ctrl+C). It never overwrites anything. Then it shows the plist, asks, writes and loads it, and writes the shim. If `~/.local/bin` isn't on your PATH it prints the line for your shell, e.g. `fish_add_path ~/.local/bin`.
4. After the move from `~/fushi`, idle sessions start fresh (their transcripts are keyed by folder). The registry, memory and topics are unchanged. Edit any config file the installer lists as still naming `~/fushi/`.
5. For FUSHI to send images (`send_image`), the Lark app also needs the permission **`im:resource`** (upload images); without it the first image's refusal says so. Rotate a secret later with `fushi secret set <NAME>`.
6. Check with `fushi status` and `fushi doctor`.

`fushi init` is idempotent. Run it again and it finds the files and offers to keep each one; `--yes` keeps them all. A file whose new text is the same as the old one isn't written, so the same answers change nothing and leave no backup. To change one thing, re-run its step: `fushi init --step owner` asks again, shows the diff and writes `acl.yaml` with a backup.

Unattended, `fushi init --yes --from answers.yaml` takes its answers from a file and asks nothing. The app secret is the one value it reads from stdin (one line), and a credential in the file is refused:

```yaml
adapter: lark
values: { LARK_APP_ID: cli_0123456789abcdef }   # settings that aren't credentials
owner: lookup            # or { id: "lark:<your id>", tenantId: "lark:<tenant>" }
repos: [{ id: app, remote: "git@example.com:team/app.git", defaultBranch: main }]
packs: [git, knowledge]
install: false           # leave the install step for later
```

`fushi install` is idempotent: run again, it changes nothing. `fushi uninstall` unloads the agent and removes the plist and the shim; `~/.fushi` stays.

## Secrets

- Set or rotate a secret: `fushi secret set <NAME>`. fushid reloads it live, with no restart. The value never goes in an argument, the plist or a log.
- The secrets live in `~/.fushi/secrets/<persona>.env` (folder 0700, file 0600). fushid refuses to read a looser file, so its start is refused (exit 78, retried every 30 s). Fix the mode and it starts by itself.
- fushid never inherits your shell's variables. Sessions get your login shell's environment with secrets filtered out. `fushi env` (or `/fushi env` in the DM) lists the names passed and dropped, never values. Adjust it in `config.yaml` with `process.env.include`, `process.env.exclude`, `process.path` and `process.shell`; they apply live.
- A variable whose name looks like a credential never reaches an owner or coding session, whatever its value: a name with `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASSPHRASE`, `_PASS`, `_PWD`, an API, access, private, signing or encryption key, `CREDENTIAL`, `COOKIE`, `JWT`, `AUTHORIZATION`, `OAUTH`, `BEARER`, `WEBHOOK`, `SIGNATURE`, `SESSION`, `AUTH`, `PAT`, `OTP` or `KEY` as a word (`GH_AUTH`, `GITHUB_PAT`, not `GIT_AUTHOR_NAME` or `KEYCHAIN_PATH`), a trailing `_KEY`, or an `AWS_` prefix, in any case; also `GIT_ASKPASS`, `SSH_ASKPASS`, `PGPASSFILE`, `NETRC`, `KUBECONFIG` and `GPG_AGENT_INFO`, and any value that looks secret (credentials in a URL such as a `DATABASE_URL`, a JWT, a bearer token). `SSH_AUTH_SOCK` passes: it is the agent's socket path, not a key. To pass one on purpose, name it exactly:

  ```yaml
  sessions:
    env:
      pass: [NPM_TOKEN]   # empty by default
  ```

  Only `sessions.env.pass` passes such a name: `process.env.include` doesn't. `include` keeps a variable whose value only looks secret (a random-looking build ID), in every session that takes your environment, and `fushi env` lists it. FUSHI's own and the bot's credentials (`FUSHI_SECRET_*` and the Lark SDK's `LARK_APP_*` and other app-credential variables) are never passed, listed or not. `fushi env` lists what sessions actually get, by the same rule. A conversation that read outside content gets FUSHI's basic environment only (`PATH`, `HOME`, `LANG`, `TMPDIR`, `TZ`, `USER`, `LC_*`), none of yours.

## Stopping

| To stop | Do |
|---|---|
| One session | reply `/fushi stop` to its message, tap Stop on its card, or `fushi sessions stop <id>` |
| Every session in a chat | `/fushi stop` in that chat, not as a reply |
| All of FUSHI (the kill switch) | `/fushi stop all`, Stop on the controls card, or `fushi stop` |
| Start again | `/fushi start …` in the DM, Start on the controls card, or `fushi start` |

A stop ends what the session was running too: its commands, foreground and background, are killed with its process, though each made a process group of its own. The same holds for a kill, a clean shutdown, and the restart when a conversation reads outside content.

The kill switch survives restarts and shutdowns: a stopped FUSHI comes back stopped. A stop also halts fetching and cloning the repo clones: a first clone running is killed and starts over after the start.

After a start, the DM gets a line saying FUSHI started, then a fresh controls card at the bottom (set as the top notice, or pinned where that's refused; the one before says it was replaced), then the list of what arrived while it was stopped. The old card keeps working until the fresh one is out. If the fresh card can't be sent, the old card is edited to show FUSHI running, with Stop, and FUSHI tries once more 30 s later. After a start while the chat adapter waited for its secret, these lines go out when it connects, and the fresh card comes after all of them.

## Clean shutdown and restart

- `fushi shutdown` (or `launchctl bootout gui/$UID/fushi.fushid.<persona>`, or Ctrl+C when run by hand) is a clean shutdown with a 15 s deadline. New work stops and the controls card shows Down, then turns are interrupted and each session is saved, and unsent replies stay in the outbox (sent after the next start if under an hour old). fushid exits 0 and launchd leaves it down.
- `fushi restart` is a clean shutdown, then `launchctl kickstart`. `fushi shutdown --restart` exits 75 instead, so launchd starts it again at once.
- Turns a clean shutdown interrupts resume after the next start, with a note of what they ran; only crashes count toward dropping a message (the second crash drops it, with a line in the DM). Job runs cut off by a shutdown aren't redone.
- Past the deadline fushid exits 70, and launchd restarts it after 30 s. A crash restarts it the same way. A reboot starts it at login.
- Config changes never need a restart: the ACL, `config.yaml`, `repos.yaml`, secrets and your shell files are read live.

## When fushid is stuck

1. The console first: `fushi stop` (the kill switch), then `fushi shutdown`.
2. Then the process: `launchctl bootout gui/$UID/fushi.fushid.<persona>` asks for a clean shutdown and kills it past `ExitTimeOut` (20 s). Don't `kill -9` it: that counts as a crash and launchd restarts it.
3. Last resort: disable the bot app in the chat platform's developer console, so nothing can post as FUSHI from anywhere. Re-enable it there once fushid is healthy.

## When tools can't reach their hosts

Pack tools that all time out or fail with connection errors usually mean the machine's network or VPN is down. fushid checks for itself: after a session's tool times out, or fails with a network error, it tries a TCP connection to port 443 of the tool's declared hosts (its first three names or IPs, 2 s each, each answer kept a minute). When none answers, the session's result says so, and FUSHI should tell you rather than retry or guess. `fushi doctor` runs the same check over every loaded tool's hosts (`tool hosts: N of M reachable`, a warning at 0), and `daemon.status` (`fushi status --json`) has the last check as `toolHosts`.

## When a program changes under its tools

Pack tools run programs from `PATH` (or absolute paths), and a CLI that updates itself, or an upgrade you ran, can change its flags or its output and break a tool without a word. fushid keeps a record of each program the loaded tools run: its path, a hash of its file and the version its probe prints (`--version`, or the pack's `versionArgs`, run in the runner's sandbox with no network; the pack's `versionPattern` pins how that output is read). It checks at each pack load, every hour, and when you run `fushi doctor`. When the hash or the version changes, you get one DM line, an audit row (`tools.fingerprint`, `changed`) is written, and `fushi doctor` warns for 7 days: `programs: metrics-cli changed from 2.3.1 to 2.4.0 since 12-01 10:00: check its tools (metric_list, metric_query)`. A version outside the range the pack expects (`programs.<program>.expect` in its `pack.yaml`) is a warning for as long as it lasts. Nothing is ever blocked.

On such a warning:
1. Was the change yours (`brew upgrade`, a reinstall)? If not, find what changed it: the CLI's own updater, a package manager's scheduled upgrade.
2. Try each tool it names, from a session or the CLI itself with the tool's arguments (`fushi status --json` has the tools per program under `programs`). A tool that fails or reads its output wrong needs its pack changed: a flag renamed, a field moved.
3. Fixed, or nothing broke: update the pack's `expect` range if it has one; the change warning ends by itself after 7 days. To go back instead, reinstall the old version and pin it in the CLI's updater; that is a change too, told once.

`fushi status` lists the programs and their versions; `daemon.status` (`fushi status --json`) has the last check as `programs`.

## Release

Every change reaches `main` through a pull request, squash-merged, so `main` has a linear history; nothing is pushed to `main` directly. Older history has merge commits instead, from before the repo allowed only squash merges. CI (`.github/workflows/ci.yml`) runs once, on the PR. On Linux, the full suite is split by file over three parallel jobs, `test (1/3)` to `test (3/3)` (`node --test --test-shard`, through `FUSHI_TEST_SHARD` in the `test` script), each with none failed, and `lint` runs typecheck and lint. `check` is the gate: it waits for those four, fails unless every one succeeded, prints the shards' test counts and their sum, and fails unless together they ran every test file exactly once. `mac` runs only the `[mac]` tests, `pnpm test:mac`, on a GitHub macOS runner, with none failed, none skipped and more than 0. The `main` ruleset requires `check` and `mac`. There is no CI run on the push to `main` or on a tag. Tests that need macOS (its sandbox, `sips`) are named `[mac]` and skip themselves on Linux; `test/mac-tags.test.ts` fails on one that isn't named so. So each test runs once per release, all in the PR's CI: the `[mac]` ones in `mac`, the rest in one of the shards. The release runs none, except with `--mac-local` (below), when GitHub had no macOS runner: then the `[mac]` ones run once at the release instead; and with `--local` (below), when GitHub Actions can't run at all: then every check runs once at the release, on this Mac.

Releases are annotated `vMAJOR.MINOR.PATCH` tags on `main` ([upgrade walkthrough](m0/walkthroughs/upgrade.md) §2.1). Make one at the terminal, from a clean dev checkout of `main` equal to `origin/main`:

```
tools/release.sh 0.3.0
```

It checks the version is new and above every tag, the tree is clean and `node --version` matches `.node-version`. Then it checks the PR's CI run:

- `HEAD` must be the commit of a PR merged into `main`: `gh pr list --state merged` names a PR whose `mergeCommit` is `HEAD`. That is its squash commit, or a merge commit from before squash merges, whose second parent must then be the PR's head. Anything else is refused: every change reaches `main` through a PR.
- That PR's latest CI run must be a `pull_request` run, completed with success, at the PR's head (`headRefOid`).
- CI must have tested exactly what landed, by content. The run's title ends with the merge it tested (`tested <sha>`, `refs/pull/P/merge`). That merge must be of the PR's head onto `HEAD`'s first parent, and its tree (`gh api …/commits/<sha>`, `commit.tree.sha`) must be `HEAD`'s (`git rev-parse HEAD^{tree}`). A squash commit has no second parent to compare, so its files are what show it is the tested merge. If `main` moved after the run, it is refused: "the PR's CI ran against an older main: update the PR and let CI run again (PR #P landed on base A but CI tested on base B, …)". Other files than CI tested are refused too: "the squashed commit's files aren't what CI tested (tree X landed vs Y tested, …): update the PR and let CI run again" (for a merge commit, "the merged commit's").
- The run must have a `mac` job that completed with success (`gh api …/actions/runs/R/jobs`), so the `[mac]` tests ran. A run from before that job is refused: update the PR and let CI run again.
- A `mac` job that never got a runner (GitHub had no macOS capacity) is refused with "CI's mac job never got a runner (GitHub macOS capacity); re-run it, or use --mac-local to run the [mac] tests here".

**`--mac-local`**, only for a `mac` job that never got a runner (the owner's narrow exception, not a way to skip CI): `tools/release.sh 0.3.0 --mac-local`. The checks above stay, but for the `mac` job:

- The run need not be completed or have succeeded, since its status counts the `mac` job. Instead every other job must have completed with success, `check`, `lint` and the test shards among them. A run whose `check` failed for any other reason is refused.
- The `mac` job must never have had a runner: queued, waiting or pending, or cancelled before it started. The jobs API shows such a job with `runner_id` 0 or null, no `runner_name` and no steps. Its `started_at` is set all the same, to when the job was created, so it is no sign.
- A `mac` job that ran and failed, or was cancelled after it started, is refused all the same: "mac failed in CI; --mac-local is only for a mac job that never got a runner". One still running is refused too: let it finish.
- A `mac` job that passed makes the option unneeded: it says so and releases as without it.

Then, on this Mac (it must be macOS: `uname`, checked first), `pnpm install --frozen-lockfile --offline` (else `--prefer-offline`) and `pnpm test:mac` once, with the `mac` job's checks: exit 0, `ℹ fail 0`, `ℹ skipped 0` and more than 0 `[mac]` tests. Any failure exits 1 at step `mac-local`, with no tag. The tag says where they ran: `ci run R (PR #P) · mac: local, N tests (CI runner unavailable) · node X · schema S · floor F`. The rest is as without it.

**`--local`**, only when GitHub Actions can't start any job, so no PR has a CI run at all (the account's billing, say; the owner chose it on 2026-11-28, for that case): `tools/release.sh 0.3.0 --local`. PRs are then checked on the owner's Mac before they merge, and the release checks the commit it tags once more, itself. It can't be combined with `--mac-local`.

- **Before anything:** this machine must be macOS (`uname`), and the private vocabulary list must be there (`~/.config/fushi/private-vocab.txt`, or the file `FUSHI_PRIVATE_VOCAB_FILE` names). Without the list, `pnpm vocab:check` would skip; `--local` refuses instead.
- **The same checks as without it,** up to CI: the version, the clean tree on `main` equal to `origin/main`, the node, and `HEAD` being the commit of a PR merged into `main`. No CI run is read.
- **Instead of the CI run,** `HEAD` is checked here, in a fresh `git clone` of this checkout at `HEAD` in a temp folder, so nothing uncommitted, untracked or ignored in the checkout reaches it. In order: `pnpm install --frozen-lockfile --offline` (else `--prefer-offline`); `pnpm exec node --version`, which must be the node the tag names; `pnpm typecheck`; `pnpm lint`; `pnpm vocab:check`, with none failed or skipped; `pnpm test`, unsharded and without the `[mac]` tests (`FUSHI_TEST_SKIP_PATTERN`: on a Mac it would run them all); and `pnpm test:mac`, which runs them. So each `[mac]` test runs once, as in CI.
- **CI's rules:** each must exit 0. `pnpm test` is held to the shards' rules, as `check` holds them: `ℹ fail 0`, `ℹ cancelled 0`, `ℹ todo 0`, and passed plus skipped equal to tests. `pnpm test:mac` is held to the `mac` job's: those, `ℹ skipped 0` and more than 0 `[mac]` tests.
- **Flakes:** if `pnpm test` or `pnpm test:mac` has failed or cancelled tests, only their files run again, once: `pnpm test:files <files>`, as their suite ran them (without the `[mac]` tests for the full suite; with test:mac's name pattern and `FUSHI_LIVE_LAUNCHD=1` for the `[mac]` ones). The files come from the "test at <file>" list node prints at the end. The release goes on only if every one of them passes then. Never a second re-run. The output and the tag both name the files. A failed test that node places outside a test file (a shared test in `test/support/`) has no file to run alone, so it refuses. A failed property test is never a flake: fast-check found a counterexample, which is a real bug (v0.3.36 passed one in `links-code` as a flake on its re-run). It refuses at once, nothing runs again, and each one's file, seed and path are printed: pass them to that test's `fc.assert` (`{ seed, path, endOnFailure: true }`) to replay it.
- **A failure** exits 1 at step `local`, with no tag. The clone is removed, and its logs (`install.log`, `test.log`, `rerun-test.log`, …) are kept in a folder whose path it prints. When every check passes, the clone and its logs are removed.

The tag says what ran where, with node's counts from the full runs: `ci: local (PR #P) · test P/T[, S skipped] · mac P/T · node X · schema S · floor F`. After a re-run it also says ` · re-ran: <files> (test P/T)` (or `(mac P/T)`), with the full run's counts showing the tests that failed first, for example:

```
ci: local (PR #27) · test 3313/3314 · mac 78/78 · re-ran: test/send-image.test.ts (test 47/47) · node 26.11.0 · schema 31 · floor 18
```

It names no host or user. The GitHub Release's notes add one line under the tag's: "Verified locally, because CI was unavailable: …". From creating the tag on, the rest is as without it: the push, the pre-release, the install check (with the token, on a private repo) and publishing.

Without `--mac-local` or `--local`, it runs no tests and installs nothing: the PR's CI ran every test once on this same merge, and typecheck and lint. It tags (`ci run R (PR #P) · node X · schema S · floor F`) and pushes the tag only. Any failure up to here exits 1 naming the step, with no tag. A tag is never moved or deleted: a fix is a new patch release.

Then it creates the tag's GitHub Release as a **pre-release** (`gh release create vX.Y.Z --verify-tag --title vX.Y.Z --notes-file … --prerelease`; `--verify-tag`: it never makes a tag). FUSHI installs a version only once its Release is published and not marked pre-release, so nothing installs it yet. The notes are the tag message's line, then the titles of the PRs merged on `main` since the previous release tag, newest first (`git log --first-parent`). A squash commit's title is its subject, GitHub's `<title> (#N)`; a merge commit's is its message body, or else `gh pr view`. A title keeps its `(#N)` only when this repo's PR #N is that commit (`gh api …/pulls/N`, its `merge_commit_sha`). The repo was recreated, so a commit from before names a PR number that here belongs to some other PR, and GitHub would link it; such a title has no number (a squash subject's trailing `(#N)` is dropped), and any `#<digit>` in it becomes `PR <digit>`. A one-parent commit whose subject ends in no `(#N)` was pushed before every change went through a PR, and isn't listed. If that fails, the pushed tag stays; it exits 1 at step `release` and prints the `gh release create` command to run by hand (which skips the install check), with the notes kept in a file.

Then the **install check**: it installs the release from GitHub the way an upgrade does, with FUSHI's own code. It runs `tools/github-release.ts get vX.Y.Z <dir> --only vX.Y.Z --allow-prerelease vX.Y.Z` with a throwaway `FUSHI_HOME` (no registry, so no ledger) and, on a public repo, no token, so it reads GitHub as a token-less install does: the scan of tags and Releases, the tag's checks, the download, the archive's check and the extraction. `--only` scans that one tag: the tag list asked for its name, the release list, its tag object and its on-main compare. With the tarball that makes 5 API requests and one download, whatever the number of tags; GitHub allows 60 an hour without a token, shared with the live FUSHI on the same machine. `--allow-prerelease` names the one tag whose pre-release it may look past; a tag with no Release, or a draft, is still refused. Then the extracted files must be exactly `git ls-tree -r --name-only vX.Y.Z`'s paths.

**Private repo:** anonymous reads get 404, so when `gh repo view --json isPrivate` says the repo is private, the check passes the token of `gh auth token` as `FUSHI_GITHUB_TOKEN` (never printed or logged). One line says which mode it ran in: `install check: with a token (private repo)` or `install check: anonymous (public repo)`.

- **A private repo needs `fushi secret set FUSHI_GITHUB_TOKEN`** on every install: a fine-grained token with only this repo and **Contents: read-only**. Without it, upgrades fail.
- GitHub Free doesn't enforce rulesets on private repos, so a ruleset there protects nothing; keep to the PR-only flow by convention.

- **Not shown yet:** GitHub caches its answers without a token up to 60 s (`cache-control: public, max-age=60`), so seconds after the Release is created the check may not see it, or the tag (`v0.2.11`'s check refused with `has no published GitHub Release`, then passed a minute later). Only that refusal is retried, every 15 s for up to 90 s, with a line saying so each time (`release: GitHub doesn't show vX.Y.Z's Release yet …; checking again in 15 s`); any other failure fails at once.
- **Passed:** it publishes the Release (`gh release edit vX.Y.Z --draft=false --prerelease=false --latest`) and prints the check's line: `install check passed: vX.Y.Z from GitHub as an upgrade gets it (N bytes, sha256 …), N files, the tag's own`.
- **Failed:** the Release stays a pre-release, so no FUSHI installs it. It prints why (the download's error, or the missing and extra paths) and the exact `gh release edit … --latest` command to publish it anyway, and exits 1 at step `install-check`. The tag stays. Usually the fix is a new patch release. Publish by hand only once you know why the check failed and that installs work.
- If publishing fails after a passing check, it exits 1 at step `publish` and prints the same command.

Why: `v0.2.3` to `v0.2.6` were tagged, released and green in CI, but FUSHI's download asked GitHub for the tarball with `Accept: application/octet-stream`, which GitHub answers with 415. None of them could be installed from chat, and that only showed at `/fushi upgrade`. CI missed it because the tests use a fake GitHub, and the fake and the real one differed. The check runs against the real GitHub, before anything can install the release. It was fixed in `v0.2.7`.

The window for older versions: FUSHI up to `v0.2.7` reads tags only and ignores Releases. A live version that old sees the tag as installable as soon as it is pushed, before the check has run, and it can't see a withdrawal. Once the live version reads Releases, that window is closed. It exists only while an older version is live.

## Withdraw a release

A version that turns out bad is withdrawn on GitHub. The tag stays, since `v*` tags can't be moved or deleted:

```
gh release edit v0.3.0 --prerelease
```

From the next scan (each `/fushi upgrade`, hourly, each terminal deploy), FUSHI won't install it in any way: not as the newest release, not by name (`/fushi upgrade v0.3.0`), not by going back, not from the terminal (`tools/deploy-live.sh v0.3.0`). The card lists it as "Newer, not offered: v0.3.0 was withdrawn on GitHub (marked pre-release)." Asked for by name, FUSHI replies "v0.3.0 was withdrawn on GitHub (marked pre-release). It isn't installed while it's marked." While GitHub can't be reached, FUSHI uses the last scan's state. A Release that is missing, or still a draft, refuses the same way: "v0.3.0 has no published GitHub Release. Only published releases are installed."

To offer it again, clear the flag: `gh release edit v0.3.0 --prerelease=false` (add `--latest` if it is the newest). A withdrawal doesn't change a version already live: it stays live, and moving off it is an ordinary upgrade or going back. FUSHI up to `v0.2.7` ignores Releases, so a withdrawal doesn't stop such a version from installing the tag.

## Upgrade (from the DM)

- `/fushi upgrade` installs the newest release above live; `/fushi upgrade v0.2.0` installs that one (older goes back); `/fushi upgrade cancel` stops an upgrade still waiting. Only release tags: never a commit or a branch.
- FUSHI asks GitHub for its latest Release first (`upgrade.github` in `config.yaml`, default the upstream in `src/core/upgrade/upstream.ts`; GitHub's REST API, with the read-only `FUSHI_GITHUB_TOKEN` a private repo needs) and checks only that tag: about four requests, then the download and the card's changes. When that doesn't give an installable release above live (none newer, no Release, a refusal), and for `/fushi upgrade vX`, it scans every tag: two requests when nothing is new (the tag and release lists), more for new tags. Either way it checks the tag (annotated, on `main`, not moved since first seen, a published GitHub Release not marked pre-release, the schema floor both ways), then prepares a slot: `tools/deploy-live.sh prepare` downloads GitHub's tarball of the release, extracts it (no path may escape the slot), installs deps and runs `fushid --check --json`. Nothing stops meanwhile.
- What is trusted is GitHub's API and download host over TLS: only `api.github.com` and `codeload.github.com` are contacted (a redirect elsewhere is refused), with timeouts and a 50 MB cap. The upgrade path runs no git; releases are still cut from a git checkout by `tools/release.sh`. An optional `fushi secret set FUSHI_GITHUB_TOKEN` raises GitHub's rate limit (60 requests an hour without one); it is never needed.
- When GitHub can't be reached, a release already downloaded here (kept in `~/.fushi/releases/` with its sha256) is offered on its own card, [Install vX anyway] [Cancel]; with none kept, FUSHI says GitHub is unreachable and nothing changes.
- A `config.yaml` that still sets `upgrade.repo` (the old clone source) keeps working; `/fushi upgrade` says in one line that it is unused. Remove it.
- Then a card: **Upgrade when idle** (new coding work and timed job runs wait; conversation goes on; it switches at the first idle moment, asks at 15 min, again every 15 min, and cancels itself 2 h after the first unanswered question), **Upgrade now** (running turns are interrupted and resume after), **Cancel**.
- The switch writes `~/.fushi/app/next` and `~/.fushi/upgrades/<id>/state.json`, shuts down cleanly and exits 75; launchd restarts fushid, and the plist's launcher runs `next` once. The new version runs on trial and makes itself `current` after 60 s connected; otherwise it gives up after 3 min (exit 75), and the next start runs the old version, which says why in the DM. A crash or a reboot mid-trial lands on the old version the same way.
- `/fushi status` (and `fushi status`) shows the version, the schema and floor, an upgrade under way, and, from the last hourly scan, the release `/fushi upgrade` would offer and any newer tags off main (named, never offered). `fushi doctor` warns on a leftover `next` and an unreported upgrade, and names the LaunchAgent's last exit: 75 after an upgrade's switch is a restart, not a failure.

## Deploy from the terminal

```
tools/deploy-live.sh v0.3.0      # tags only, from GitHub
```

Refused while an upgrade is open or `next` exists, while another deploy holds the lock, before the one-time rollout ("Rollout of v0.2.0"), and for a tag whose floor is above the live schema (a trial that didn't confirm must fall back to `current`). It scans GitHub itself (`tools/github-release.ts refresh`; when GitHub can't be reached that is only a warning, and the last scan and the kept downloads still serve), prepares the slot (the same download as a chat upgrade, by the same code), writes the switch's `~/.fushi/upgrades/<id>/state.json` (`mode: terminal`), then `next`; with fushid up it runs `fushi shutdown --restart`, with fushid down it kickstarts it. No git runs. It then waits for the trial: exit 0 once `current` is the new slot (promoted), exit 1 if it didn't confirm (the old one runs again, and `next` is taken away). Not installed yet: it points `current` at the slot, and `fushi install` is next.

## Moving to GitHub downloads (once)

v0.2.0 and v0.2.1 take releases from FUSHI's clone. The first release that downloads from GitHub is installed the old way, by the live v0.2.x: `/fushi upgrade` in the DM as usual, so keep `repos.yaml`'s `fushi` entry (and `upgrade.repo`, if set) until it is live. From then on releases come from GitHub (`upgrade.github`), and `upgrade.repo` can go from `config.yaml`; the clone stays for coding sessions.

## Restore (below the schema floor)

Going back to a release whose schema is below the registry's floor (across a contract migration), or to `v0.1.0` (before floors), needs a registry backup from before:

```
tools/deploy-live.sh --restore ~/.fushi/backups/<ts>-pre-<version>.sqlite v0.1.0
```

It scans GitHub if the last scan hasn't seen the tag, prepares it (downloaded from GitHub, or the kept copy), and runs the tag's own check against a temp copy of the backup (a backup the tag can't run on is refused before anything stops). It names the backup's time and asks y/N: everything since that backup is lost. Then it unloads the LaunchAgent (`launchctl bootout`, waiting until launchd lets go, so nothing respawns while the registry is replaced), keeps the current registry as `backups/<ts>-pre-restore.sqlite`, copies the backup over it (removing `-wal` and `-shm`), points `current` at the slot directly (no trial) and loads the LaunchAgent again. fushid backs the registry up to `~/.fushi/backups/<ts>-pre-<version>.sqlite` before every migration; the newest 10 are kept.

## Config file versions and `fushi config migrate`

`config.yaml` and `acl.yaml` (in `~/.fushi/personas/<persona>/`) each say which shape they're in, with `schemaVersion: 1` at the top. A file without it is read as version 1, today's shape, so an older file loads as it is. A file of a version this FUSHI doesn't read is refused, naming the version it needs: `config.yaml has schemaVersion 2, newer than this FUSHI reads (schemaVersion 1 only): it needs a FUSHI that reads schemaVersion 2; …`. Then fushid doesn't start (exit 78, retried), and `fushid --check` and `fushi doctor` (a `config files` FAIL, even while fushid is down) name it. A live ACL edit to a newer version keeps the last good ACL, and FUSHI tells you why. ACL v2 (colleague DMs and tiers) will be `schemaVersion: 2`.

`fushi config migrate` rewrites both files in place to the current shape:
- it adds `schemaVersion: 1`;
- it moves the old key names FUSHI still reads to their new ones: `sessions.companyHosts` to `sessions.internalHosts`, and `research.companyDomains` to `company.domains` (merged into a list already there, each entry once, as FUSHI reads them);
- comments and the order of keys are kept. A renamed key keeps its line; a key moved under another one is rewritten through the YAML document, which can tidy that file's spacing (`[ a ]` becomes `[a]`, and a comment after a value keeps one space before its `#`);
- each file it writes gets a backup beside it first, with the bytes as they were and the file's mode: `config.yaml.pre-migrate-20261122T101500Z.bak`, never over an earlier backup;
- the rewritten file must mean what the old one meant, read as FUSHI reads it, or nothing is written;
- it's idempotent: a file already in the current shape is left alone, with no backup.

Run `fushi config migrate --dry-run` first: it prints what would change in each file as a diff and writes nothing. It works with fushid up or down. A running fushid reads the rewritten files live. Packs aren't touched: a pack's own old names (`war_rooms` in `policy.yaml`, the `mr_open_draft` and `mr_status` roles) are read as before, and the pack's author renames them.

**Rollback.** A release from before config schema versions refuses a file with `schemaVersion` (the schemas refuse unknown keys), and one from before `internalHosts` refuses that name. So:
- **Don't migrate while an upgrade is on trial.** A trial that doesn't confirm falls back to the release before it, which then wouldn't start. `fushi config migrate` refuses while `~/.fushi/app/next` exists or the newest upgrade is still switching or on trial (`Not now: v0.7.0 is on trial (upgrade …), not promoted yet …`), and the dry run says so. Run it once `fushi status` shows the new release live.
- **Going back below this release** (`/fushi upgrade v0.x` or `tools/deploy-live.sh v0.x`): its prepare runs the older release's `fushid --check` against the live config, so it's refused before anything stops while the files have `schemaVersion`. First put the backups back (`cp ~/.fushi/personas/<persona>/config.yaml.pre-migrate-<ts>.bak ~/.fushi/personas/<persona>/config.yaml`, the same for `acl.yaml`), then go back. Changes made since the migration, such as a host from "Allow for sessions" or a group you allowed, are in the current files only. To keep them, edit the current files instead: delete the `schemaVersion: 1` line from each, and rename `internalHosts` back to `companyHosts` (and `company.domains` back to `research.companyDomains`) only if the release you go back to predates those names.

## Rollout of v0.2.0 (once)

The live slot (`6a97a73`) predates releases, the launcher and schema floors, so v0.2.0, the release that brings them, goes live once the old way. The new `tools/deploy-live.sh <tag>` refuses this case and points here. After it, every upgrade is a chat or terminal upgrade with a trial.

1. Merge PR #3, the `upgrade` branch and the CI workflow to `main`; let CI pass.
2. In the dev checkout (`~/github/fushi`): `git checkout main && git pull --ff-only`, nothing untracked or modified (`git status --porcelain` prints nothing), then `tools/release.sh 0.2.0`. It tags and pushes `v0.2.0` only.
3. From the live slot, with its own script: `~/.fushi/app/current/tools/deploy-live.sh v0.2.0`. That script builds a worktree slot of the dev checkout (the live slot is a worktree of it, so it sees the tag and `main`), installs deps offline (`package.json` and the lockfile haven't changed since `6a97a73`), runs `fushid --check`, shuts fushid down, backs the registry up, switches `current` and waits for the new commit. v0.2.0 backs the registry up again and runs migration 19. If v0.2.0 doesn't come up within 60 s, the script switches back and restores the registry (its schema changed from 18 to 19). Done when it prints `live: <sha12>`.
4. `fushi status` shows `fushid … schema 19, floor 18`. This slot has no `.fushi-release.json` (the old script made it), so it reports itself as `dev <sha12>` until the first chat upgrade; that is cosmetic.
5. `fushi install` (the shim already runs v0.2.0's CLI). It shows the new plist, whose start command is the `/bin/sh` launcher with `WorkingDirectory ~/.fushi/app`; confirm. It unloads the old job (a clean shutdown: interrupted turns resume) and loads the new one, which starts `current`. `fushi doctor` then shows the LaunchAgent ok.
6. Check that `repos.yaml` registers `fushi` with its `remote` (that is FUSHI's clone, `~/.fushi/repos/fushi`), or set `upgrade.repo` in `config.yaml`; `fushi releases fetch` prints `fetched.`. (v0.2.x only: from the release that downloads from GitHub on, neither is needed.)
7. On the Mac, from a checkout of `v0.2.0` with its deps: `FUSHI_LIVE_LAUNCHD=1 node --test test/upgrade-launchd.test.ts` (a throwaway LaunchAgent label; it doesn't touch the live one). Since it became a `[mac]` test, `pnpm test:mac` runs it (CI's mac job, `--mac-local`).
8. The first upgrade the new way: release a change with `tools/release.sh 0.2.1`, then `/fushi upgrade` in the DM, [Upgrade when idle], and wait for `Live is now v0.2.1`. Then `/fushi upgrade v0.2.0` goes back (v0.2.0 knows schema 19, the floor is 18), from a release export this time.

Don't run the new `tools/deploy-live.sh v0.2.0` for step 3: it refuses (the plist has no launcher and `current` predates floors), because a trial that didn't confirm would fall back to `6a97a73`, which can't run on schema 19.

## Logs

- `~/.fushi/logs/fushid.err.log` holds fushid's own lines (`fushid: …`), and `fushid.out.log` its start lines. `tail -f` either one.
- fushid rotates them itself at start and every 10 minutes (`logs.maxMiB`, `logs.keep` in `config.yaml`, read live): it copies a full file to `.1` and empties it in place.
- Error text never holds a secret value: known secrets are redacted.

## Disk

| What | Bounded by | Clean up by hand |
|---|---|---|
| App slots | 3 kept (the live and the previous one always) | `rm -rf ~/.fushi/app/<sha12>` (never `current`'s or `next`'s) |
| Release downloads | the live, previous and newest release's (and the one just downloaded) | delete files in `~/.fushi/releases/` |
| Registry backups | 10 kept | delete old files in `~/.fushi/backups/` |
| Logs | 10 MiB × (1 + 5) per file | — |
| Repo clones | one per registered repo; below the disk floor nothing fetches or clones; deleted on your tap when a repo leaves `repos.yaml` | `/fushi repos` |
| Coding trees | the disk guard (T12), under `~/.fushi/worktrees/` | `/fushi coding close <n>` |
| Session scratch | per session, under `~/.fushi/personas/<persona>/sessions/` | removed when sessions close |

## Write grants and installs

Owner DM sessions write only their own places: their scratch folder and their own `$TMPDIR`. No session writes the shared `/tmp` or your user temp folder. A write elsewhere sends you a card: **This folder, this session**, **Always for this folder** or **No** ([walkthrough](m0/walkthroughs/write-scope.md)).

- `/fushi grants` lists the folders granted; `/fushi grants revoke <n>` takes one back, and running sessions lose it at once.
- Some places are never writable from a session. When FUSHI needs a change there it replies with the change; apply it yourself. They are:
  - shell start-up files, LaunchAgents, `~/.ssh`, git settings and git folders, `~/.claude` and `~/.claude.json`;
  - cloud, cluster and container CLI configs (`~/.aws`, `~/.kube`, `~/.docker`, …);
  - package-manager rc files (`~/.npmrc`, `~/.pypirc`, `~/.cargo/config.toml`, …) and CLI auth configs (`~/.config/gh`, `~/.netrc`);
  - shell framework, vim, neovim and tmux configs, the editor's user settings, and macOS Services;
  - the folders on your PATH: `~/bin`, `~/.local/bin`, `~/go/bin`, `~/.cargo/bin`.
- In a granted folder, a write to a file that runs later outside the sandbox gets a card with its exact content: Makefiles, `package.json`, `setup.py`, `build.rs`, `conftest.py`, `.envrc`, `.vscode/tasks.json`, `.claude/`, `.mcp.json`, `CLAUDE.md`, `AGENTS.md`, git and test hooks (`.husky/`, `.githooks/`, `.pre-commit-config.yaml`) and `.github/workflows/`. So does a command started with `nohup`, `setsid` or `disown`, in any session.
- A grant or approval card tapped after the session read outside content is asked again: nothing is granted or run from the old card, and a new card says the session read outside content.
- "Install jq" in the DM gets a card that shows the exact command: "Run `brew install --formula jq` on your Mac? (outside the sandbox)". **Run** runs exactly that and nothing else; its output goes to the session, and the audit log records the command, exit code and output (kind `workspace.install`). Only `brew install|reinstall|upgrade|uninstall` with formula names is offered.

## What FUSHI sends out, and `/fushi send`

No session holds your private data, outside content and a way out at once ([safeguards](m0/walkthroughs/safeguards.md) §2), so what FUSHI sends out needs no tap:
- **Group sessions** reply in their group and add entries to its topic.
- **Coding sessions** push their own `fushi/` branch, open their MR (a draft unless they ask for a ready one) and change its title, description or draft state. They read only their tree, FUSHI's clone, their temp folder, setup caches and the repo's `readable` paths, never the rest of your home.
- **Your DM, while the conversation is clean,** posts to a group when you ask (`Posted to "<group>": …` in the DM) and adds group-safe topic entries (`Added to T<n> for its groups: …`). It fetches a page you gave the link to with no card; another site still gets one.
- **Once the conversation read outside content** (a web page, someone else's message, a log), it can't post, add group-safe entries, draft a job for a group, or use the web. It writes the text as a reply instead, and FUSHI adds a line saying so. **To send that message on as written, quote-reply it with `/fushi send <group>`**, or just "send it to <group>". FUSHI sends exactly that message, with invisible characters and link query strings removed. It refuses a message with a known secret in it, and one whose conversation is still working.
- **With `sessions.ownerDm.whenMarked: keep`** (owner decision 2026-12-14) a post to a group isn't refused: every post from your DM, marked or not, comes to you first on a card with the group and the exact text, and your tap posts exactly that. Once the conversation read outside content, a post holding a link it doesn't know (one you typed in the DM, one a tool confirmed, or one already in that group's recent messages) is refused before the card and the conversation asks you to paste it (owner decision 2026-12-15). Ask "which groups are you in?" any time: FUSHI answers from its own records (`groups_list`). A group's name is its members' words, so a conversation that reads one counts as having read outside content.
- **At that moment the conversation restarts with outside-content limits:** no network or web, your folder grants paused (it writes only its own scratch folder), your Keychains and credential files locked (SSH keys, token files such as `~/.config/gh/hosts.yml`), and FUSHI's basic environment instead of yours. The turn carries on, and FUSHI says once what still works (your pack tools), what changed and how to get a clean chat. Its replies keep only links it knows, exactly as known: ones you typed in the conversation, pages it fetched, and, where the pack declares them, a URL a pack tool opened in a call that succeeded and a link a pack tool made (a created doc's); any other link shows defanged (`hxxps://example[.]com/…`), except inside code formatting, which Lark neither links nor previews: there a command or a config key shows as written. FUSHI says it once per conversation: your DM is one conversation (owner decision 2026-12-13), so it stays restricted until you send **`/fushi new`**, which ends it, marked or not, and closes earlier ones that read outside content (threads stay as they are), so your next message starts a clean one, and nothing from before it is read back in: not the chat's history, and a reply to an earlier message starts fresh without it (FUSHI says so). Under `sessions.ownerDm.whenMarked: keep` the earlier chat stays readable: a new conversation can read it, and a reply to an earlier message keeps its quote. Memory facts and topic entries keep their own marks.

**Images.** A conversation can show you an image it made (a chart, a diagram) in your DM. FUSHI re-encodes it first, dropping metadata; after outside content it is scaled down, its finest detail dropped, and sent as JPEG. It never sends an image to a group by itself: to send one on, quote-reply it with `/fushi send <group>`. FUSHI's line then says whether it came from a conversation that had read outside content. It needs the Lark permission `im:resource` ([safeguards](m0/walkthroughs/safeguards.md) §2.8).

Links in group replies, group posts, and DM replies from a conversation that read outside content lose their query strings and fragments (chat link previews fetch them).

Cards remain only for risky actions:
- installs and anything run outside the sandbox;
- folder grants and host allows;
- a group's requests beyond its profile, coding briefs, jobs and topic suggestions;
- destructive commands;
- uploads to any host, company hosts included: `curl -d`, `git push`, `gh pr create`, `npm publish`, `docker push` and the like. The card says "sends data to <host>".

**What marks a conversation** ([safeguards](m0/walkthroughs/safeguards.md) §4): anything FUSHI can't vouch for, and the mark goes up before the model reads it. Only these keep it clean: your own typed DM messages, FUSHI's fixed text, registered repos' tracked files as committed (not `node_modules`, vendored, untracked, ignored or locally changed files), pack docs, your trusted folders (below), and plain reads of those (`ls`, `cat`, `head`, `grep`, `git log`/`show`/`diff` in a registered repo). So a forward, an image or file you send, a quoted message, any other command (`python3 x.py`, a test run), a file in `~/Downloads`, `chat_history`, `recall` of a fact a marked conversation wrote, and FUSHI's own earlier messages from a marked conversation all mark it. A new conversation thread inherits its earlier sessions' mark; a brief drafted in a marked conversation starts its coding session marked. Sessions can't read FUSHI's registry, logs, eval cases or other sessions' transcripts.

**Listing and writing don't mark a conversation:** `ls`, `stat`, `find` printing names, `du`, `wc`, `touch`, `mkdir`, a file it writes. Reading a file's contents from a place FUSHI can't vouch for does (`cat`, `grep`, `Read`).

**Trusted grants.** When a session asks to write a folder, the card's "Always, and its files are mine" grants it for every owner session and trusts its contents: reading it keeps a conversation clean. Use it only for a folder whose contents you'd vouch for whatever lands there; `/fushi grants revoke <n>` takes the grant and the trust back.

**Trusted folders.** To have "summarise my notes and post them to the team group" work without `/fushi send`, list the folder in `config.yaml`:

```yaml
sessions:
  trustedFolders: [~/notes]   # empty by default; up to 20 absolute or ~/ paths
```

Everything in a trusted folder reads as your own words, so only list folders that only you write. No session writes there (its sandbox denies it, and FUSHI offers no write grant in one). FUSHI refuses the home folder itself, `~/Downloads`, `~/Desktop`, `~/Library`, `~/.ssh`, `~/.claude`, the temp folders and FUSHI's own folder. Restart FUSHI after changing it.

**Taint per pack tool.** A pack tool marks a conversation by its data class (`user-level` and passthrough tools mark; `code`, `docs` and `aggregate` don't). To change that for one tool, list it in `config.yaml` by its pack and name:

```yaml
sessions:
  taint:
    tools:
      acme/acme_stats: mark                                          # marks every conversation: DM, groups, coding
      acme/user_records: { mode: clean, hash: "0123456789abcdef" }   # keeps your DM clean, while the tool's hash is this
```

- **`mark`** is always safe: use it for an `aggregate` tool whose labels carry text outsiders choose, or a `docs` tool anyone can edit. It keeps marking when the pack changes.
- **`clean`** applies to your DM conversations only, never to groups or coding sessions, and never to a passthrough tool (wrap the one call you trust as a typed tool instead). The tool keeps its data class: a `user-level` tool stays out of coding and of groups with members from outside your organisation, and your DM's own web questions after it still go on the research card. Use it only for a tool whose every answer you'd vouch for.
- **The hash** pins the tool as you reviewed it: a `tools.yaml` edit or a new pinned commit of the tool's script changes it, and then the override stops applying (the tool marks again) until you review it and update the hash. To get a tool's hash, add it with `mark` first and restart: `fushi doctor` prints each override with its tool's hash (`taint override acme/user_records: mark (user-level, every session; hash …)`). When a pinned hash drifts, `fushi doctor` and a DM give the new one.
- Only pack tools: FUSHI's own tools, Claude's tools, the web, other people's messages, alerts, what you forward or attach, and Bash can't be overridden. A key without a pack (`user_records:`) is refused.
- `fushi doctor` warns about an override that isn't in force: its pack isn't loaded, the pack has no such tool (renamed or removed), the hash drifted, or `clean` names a passthrough tool. FUSHI also says so once in the DM, at start and when a pack reload changes it. Each read an override kept clean is a `taint.override` audit row.
- Restart FUSHI after changing it. Eval runs ignore it: they test FUSHI's own rules (`run.json` lists what they ignored).
- **Rollback:** a release older than this one refuses a `config.yaml` with `sessions.taint`. Don't add it while an upgrade is on trial (a failed trial falls back to the older release, which then won't start), and remove it before you deploy an older release.

A session that read outside content gets a host card with only **Deny**, never an allow. If you need that host, add it to `sessions.internalHosts` at the terminal (or `sessions.companyHosts`, its old name, while your file still uses that). Hosts you allowed for one session stop applying once that session reads outside content.

**A repo's own build, lint and test checks** (`checks` in `repos.yaml`, per repo): coding sessions run these through `run_checks` (and commit and inspect git with `commit` and `repo_status`) without marking the session, so in-scope pushes stay card-free. Each entry is a named argv array (`test: [go, test, ./...]` — never a shell string) or `{ command: [node, --test], pathArg: true, timeoutSeconds: 60 }`. fushid execs the argv directly with no shell in the worktree root inside the coding sandbox, with a clean environment, timeout and output cap; `pathArg: true` accepts one existing worktree-relative file or folder (checked by realpath, no symlink out, never under `.git`, `node_modules` or vendored folders). A repo with `readsHome` gets none. Shells, command runners and network tools are refused when the file loads. Any `git` call or test command run through Bash marks the session. **Rollback:** a release older than the one that added `checks` refuses a `repos.yaml` with `checks`. Remove `checks` before you deploy an older release (its prepare check refuses until you do), and don't add it by hand while an upgrade is on trial.

**A coding toolchain installed in your home** (`~/.nvm`, `~/go/pkg/mod`): list its folder under the repo's `readable:` in `repos.yaml`. If a toolchain can't work that way at all, set `readsHome: true` on the repo: its coding sessions then read your home as before, and every push and MR of theirs asks first. `readOwnerMemory` is retired: coding sessions no longer read your own Claude Code memory, and the start log says so if it is still set.

## Web research (`research`, `/fushi research`)

Group conversations, and your DM once it read outside content, have no web of their own. They research through FUSHI's quarantined researcher ([safeguards](m0/walkthroughs/safeguards.md) §5): a separate run with web search and fetch only, nothing of yours, no sessions row.

**It is off until you turn it on.** Its page fetches run on this Mac, inside the company network, so it needs the company's own domains first:

```yaml
company:
  domains: [example-corp.test]   # each covers its apex and every subdomain; up to 50
research:
  enabled: true                  # false by default
```

`company.domains` is the one list of the company's own registrable domains (lower case, two labels or more, no wildcard or IP; an IDN in its `xn--` form). List every one the company uses, internal or not: a name missing from the list is fetched from inside the network. Restart FUSHI after changing it. Until `research.enabled` is true and `company.domains` has a domain, no conversation is offered research, `fushi doctor` warns, and FUSHI says so once in the DM.

`research.companyDomains` (v0.3.2's name for the list) still loads: its domains are read as part of `company.domains`, and FUSHI tells you once in the DM to move them. `fushi config migrate` moves them, with a backup ([config file versions](#config-file-versions-and-fushi-config-migrate)); or move them by hand and remove the old key.

- **The question is people's own words:** the conversation names messages of the turn it is answering, or the ones they quote (in a group, any member's typed message; in your DM, your own), and FUSHI reads their text. A clean DM conversation may also write the questions itself (one, or up to 5 at once), and they run with no card. One that read outside content can't send its own questions out on its own: they come to you first, on **one research card** per batch in your DM.
- **The research card** shows why it's there (the conversation read outside content, so a question it writes could carry private data), then every question exactly as it would go, and **[Run all] [No]**:
  - **Run all** sends each question to the researcher (the same limits below; each counts only when it runs) and gives all the answers back to that conversation in one go. The conversation stays marked.
  - **No** sends nothing, and the conversation is told you declined.
  - **To change the questions,** quote-reply the card with them as they should be, one per line (up to 5, each one line of at most 300 characters). A new card with yours follows, for one more tap: nothing runs from the reply itself. Replying `no`, `cancel` or `stop` is No.
  - A question with non-ASCII characters shows them as code points under it, so a look-alike letter can't pass for another. Invisible characters, combining marks, fullwidth or maths letters, words mixing Latin with Cyrillic or Greek, and backticks are refused before any card.
  - The card expires after 30 minutes (the conversation is told), and a newer card from the same conversation replaces it. A card from before a restart runs nothing. A question holding a known secret value, alone or split across questions, never makes a card.
  - A conversation sends you at most 3 cards an hour, and none for 10 minutes after your No; FUSHI sends at most 10 an hour.
  - Read each question before you tap: the card is what keeps a steered conversation from putting your private details in a web query.
  - **`/fushi research` still works:** quote-reply one of the conversation's own replies with it to send that reply as the question. The whole reply goes, a card's collapsed sections included, so read all of it first.
- **What comes back** is a short summary in the researcher's own words (text copied from a page is cut, a speed bump rather than a guarantee) and the pages it fetched as sources, shown as scheme, host and path. It counts as outside content: a clean DM conversation that researches is then marked (the restart above).
- **Its web is public only:** no company domains or hosts (`company.domains`, `sessions.internalHosts`), private or credentialed hosts (`sessions.hostKinds`), IP addresses, ports, `.internal`-style names or this machine.
- **Limits:** 6 pages, 4 searches, 150 seconds and $0.50 a question; 10 questions a conversation, one at a time; 10 a chat in any 24 hours; 40 across FUSHI in any 24 hours, 10 of them kept for your DM. Each question is a `session.research` audit row (message IDs, length, a hash, the URLs fetched, never the text), and the session card shows how many a conversation used. A research card's life is in `research.card` rows (requested, sent, failed, approved, denied, edited, reissued, expired, superseded, refused with why, delivered), with lengths and hashes, never the questions.

## Host kinds (the network floor)

A session's sandbox reaches only hosts that outsiders can't read ([safeguards](m0/walkthroughs/safeguards.md) §3). Classify each host FUSHI lists in `config.yaml`, then restart FUSHI:

```yaml
sessions:
  internalHosts: [corp.example, wiki.corp.example, npm.corp.example]
  hostKinds:
    private: [wiki.corp.example]        # internal services only your company reads
    multiTenant: [npm.corp.example]     # registries, code hosts, SaaS APIs where others can receive data
    credentialed: [api.corp.example]    # APIs that accept your own login token (a company CLI's)
```

- An `internalHosts`, `docHosts` or repo `hosts` entry is in the sandbox only if a `private` pattern covers it, either the same pattern or a wider one (`corp.example` covers `wiki.corp.example`).
- `multiTenant` hosts are denied in every sandbox, even under a wider private pattern. They stay reachable through pack tools and fushid's own tools: `push_branch`, `draft_mr`, `update_mr`, setup steps' `hosts`, installs.
- `credentialed` hosts accept your own login, which a company CLI keeps in your home. Owner sessions can read the home, so no session's sandbox reaches these hosts: they are denied in every sandbox, like multi-tenant ones, and reached only through pack tools. Their host cards offer only Deny, and no tap adds one to `private`. A host listed both as `private` and `credentialed` counts as credentialed.
- A host no list covers counts as multi-tenant. At each start FUSHI sends you a DM listing those hosts. One under `company.domains` gets its own line ("company host … isn't classified yet"): it still counts as multi-tenant until you list it, since a company name alone doesn't say whether outsiders can read what it receives. The same DM names an `internalHosts` entry outside every `company.domains` entry, a possible typo; it changes nothing.
- `docHosts` still work for a coding session's `WebFetch` whatever their kind.
- `internalHosts` was called `companyHosts`. FUSHI still reads the old name (both keys together, each host once), and its start log and `fushi doctor` say to rename it. `fushi config migrate` renames it, with a backup ([config file versions](#config-file-versions-and-fushi-config-migrate)). Rename it only once the release that reads `internalHosts` is promoted: an older release refuses a config with the new name, so going back to one needs the backup.
- Package installs in an owner session go through the install card: `brew`, `pnpm add -g` / `npm install -g` (the card says the packages' install scripts run), and a granted project folder's `pnpm install --frozen-lockfile` / `npm ci`, run with install scripts off. Coding sessions get dependencies from their repo's setup steps (`request_setup`), whose `hosts` reach registries through the setup proxy.
- **Allow for sessions** on a host card adds the host to `internalHosts` (to `companyHosts` while your file still has that key) and to `hostKinds.private`. Tap it only for a host outsiders can't read. It refuses a host a `credentialed` pattern covers.

## Workspace changes from the DM

Ask in the DM and FUSHI sends a card for each change; nothing happens before your tap ([walkthrough](m0/walkthroughs/workspace.md)). It asks only when the message is your own:
- clone a repo from a company or known code host;
- move a repo that reads your checkout to its own clone (`convert`);
- import a local repo folder;
- remove a repo from the list (FUSHI's clone goes on the next card; your checkout is never touched);
- close a coding tree;
- rename a repo's display name.

Every change is written to `repos.yaml` with your comments kept, and only if the file is unchanged since the card. New entries are read only and owner-only: set `groupRead: true` to let group sessions read one, and `allow: code` for coding sessions. A repo's `id` never changes; `name:` is how chat calls it.

## Moving a repo to FUSHI's clone

A `repos.yaml` entry with only `gitDir` reads your checkout's `.git` and gets no coding sessions. From the DM, ask FUSHI to move it to its own clone (one card). By hand: add `remote:` (your checkout's `origin` URL) and keep `gitDir:` for now; the first clone is seeded from your checkout's copy of `origin`, then fetched, and the DM says when reads move to it. Then rename `gitDir:` to `checkout:` (the checkout folder, not its `.git`). Coding sessions already open in your checkout finish there; new ones get a tree under `~/.fushi/worktrees/<id>/`. `fushi repos` and `fushi doctor` show each clone.

## Sleep

The Mac sleeps as usual. On wake the chat connection comes back within seconds, missed job slots catch up once, messages sent meanwhile are read back and listed to you, and every repo clone is fetched once.

A read back often fails right after a wake (the Mac fell asleep again mid-read, or the network or VPN is still coming back). FUSHI reads that chat again after 5 s, 15 s, 1 min and 3 min, then every 5 min and at every reconnect, from where the failed read began. You hear of it only if the chat still can't be read after about four minutes of retries while the Mac is awake: one line per outage, saying when the platform doesn't answer at all (the network or a VPN may be down), and a "Caught up on …" line once it's read. A failed read within 30 seconds of the chat's last good one is retried but never told.
