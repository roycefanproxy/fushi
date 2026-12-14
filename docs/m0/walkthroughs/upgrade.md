# Upgrade walkthrough

Status: **Decided (owner, 2026-11-17): Q1–Q5 all decided (§6). Built offline on branch `upgrade` (2026-11-18), with the two reviews' fixes: every build-list item but the live rollout (§4, runbook "Rollout"). Release source changed (owner, 2026-11-18): releases are downloaded from GitHub through its REST API, and the upgrade path runs no git (§2.1–§2.3, §2.7, journey l).** It writes up the owner's DM discussion with FUSHI on 2026-11-17, the review that followed it, and the owner's two decisions of the same day: **try before commit** and **a schema the previous version can still run on**. Releases are annotated semver tags on GitHub (`v0.1.0` exists, on `09714e6`), made by `tools/release.sh` at the terminal. The owner upgrades from the DM with `/fushi upgrade`, through the owner-command path only. FUSHI builds the new slot from GitHub's tarball of the release and drains long work without blocking conversation. It then writes a one-shot `next` and restarts. The new version runs on trial and makes itself `current` only after about a minute of good health. Anything else (a crash, a refused start, a reboot) leaves the next start on the untouched old version. Migrations are additive, and each registry records the oldest schema that can still run on it, so going back to the previous version is an ordinary chat upgrade. Interrupted turns resume by themselves. The review found three gaps, all verified against the code (§5 G1, G2, and G3 to G4), and this design closes them. Out of scope: sessions that outlive a restart (a separate session host process) and automatic upgrades. Section 6: **Q1, Q2, Q4 and Q5 are decided (owner, 2026-11-17); Q3 is open. Q1: every deploy, from chat or the terminal, installs a tagged release (since 2026-11-18 downloaded from GitHub, no longer built from FUSHI's clone). There is no untagged path: an urgent fix is a patch release. Q4: an unanswered deadline question cancels the upgrade after 2 hours.**

Sources: design §9 (the floor), §14 (Kill switch), §15 (Clean shutdown, Restart behaviour), §16 (owner commands, console protocol); tasks T3, T7, T9, T12, T13, T16, T18; the [launchagent](launchagent.md) (journey d, Q2: a script, not `fushi deploy`; Q8), [coordinator](coordinator.md) (§1h restarts, §2.8, G10; decided 2026-11-17), [repo clones](repo-clones.md) (§2.4 the clone, the writer queue), [coding](coding.md) (journey g, the disk guard), [scheduler](scheduler.md) (Q1 catch-up), [approvals](approvals.md) and [metrics](metrics.md) walkthroughs. Code:
- `tools/deploy-live.sh` (the slot, deps, `--check`, backup, `kickstart`, the health wait, the rollback, pruning) and `.github/workflows/ci.yml`;
- `src/cli/{launchd,install}.ts` (the plist's `ProgramArguments`), `src/daemon/{main,commit,compose,config,shutdown}.ts`;
- `src/core/registry/db.ts` (`openRegistry`, `migrate`, `schemaVersion`), `registry/migrations.ts` (`MIGRATIONS`, 18 entries on `main`), `registry/inbound.ts` (`finishTaken`, `releaseTakenAtStart`, `JOB_RUN_SQL`), `registry/sessions.ts` (`transcript`);
- `src/core/sessions/manager.ts` (`shutdown`, `reconcileAtStart`, `#drain`, `#canRun`, `setCodingHold`, `#onEvent`, `#interrupt`, `deliverQueued`), `manager-intake.ts` (`restartNote`), `manager-types.ts` (`RESTARTED_NOTE`), `manager-live.ts`;
- `src/core/commands/index.ts` (`#command`, `#dispatch`), `src/core/adapter/cards.ts` (`issueCardToken`), `src/adapters/lark/normalise.ts` (`CHOICE`);
- `src/core/workspace/{clones,starter,disk}.ts` (`#fetch`, the clone's config, `#waitReason`, `#next`, `#diskChanged`);
- `src/core/scheduler/scheduler.ts` (`start`, `stop`, `#dueTimed`, `#runSlot`), `src/core/approvals/store.ts` (`denyLeftovers`).

| Component | Meaning |
|---|---|
| Release | an annotated tag `vMAJOR.MINOR.PATCH` on a commit of `main`, pushed to GitHub by `tools/release.sh` (new), run at the terminal by the owner or their engineer; its message records the test count and the release's schema and floor |
| Source | FUSHI's GitHub repo, `upgrade.github` in `config.yaml` (default: the upstream, `UPSTREAM` in `src/core/upgrade/upstream.ts`), read through GitHub's REST API. The upstream repo is private, so every install needs a read-only token (`fushi secret set FUSHI_GITHUB_TOKEN`, [runbook](../../runbook.md)); a public repo reads without one. What upgrades keep of it is in `~/.fushi/releases/`: the last scan and the downloads (§2.3, §2.7). The trust root is GitHub's API and download host over TLS. No git runs on the upgrade path |
| Upgrades | new, `src/core/upgrade/`: `/fushi upgrade`, the confirm card, the drain and its hold, the switch, the trial and its promotion, the reports; one record per upgrade in the registry (`upgrades`) |
| Prepare | `deploy-live.sh prepare`: a slot extracted from GitHub's tarball of the release (or the copy kept from an earlier download), deps, the release file, `fushid --check --json`. Nothing stops. fushid runs it as its own child |
| Launcher | new: the LaunchAgent's start command, written by `fushi install` into the plist and part of no release. At every start it consumes `~/.fushi/app/next` if present and execs that slot; otherwise it execs `current` (§2.7) |
| `next` | a one-shot symlink `~/.fushi/app/next` → the new slot. fushid writes it just before an upgrade's restart; the launcher renames it away at the very next start |
| Trial | a fushid started from `next` (its slot isn't `current`). It promotes itself after 60 s of good health, or gives up (§2.7) |
| Promotion | the trial's atomic `current` → its own slot, recorded in the state file and in `upgrades` |
| State file | `~/.fushi/upgrades/<id>/state.json`: the switch, the trial and the outcome; written atomically by whichever fushid is running; the next start reports from it |
| Schema floor | new: the lowest schema version that can still run on the registry, kept in the registry (`schema_compat`). Code that knows at least the floor runs on a newer registry instead of refusing it (§2.10) |
| Hold | new: while draining, new **long** work waits (coding starts, coding turns, job runs); conversation goes on |
| Resume | the clean-shutdown requeue (coordinator §2.8, G10) plus a richer resume note; shared by upgrades, `fushi restart`, terminal deploys and the open item "a deploy strands a running coding task" |

**Notation.** `v0.1.0` (`09714e6`) is the last release before this design: it knows schema 18 and reads no floor. `v0.2.0` (`3e7a9c2`, made up) is the first release that carries this design. It goes live from the terminal (§4), adds migration 19 and sets the floor to 18. In the journeys **live is `v0.2.0`**. `v0.3.0` (`5d2e8a1`, made up) adds migration 20, an expand step (floor stays 19). `v0.4.0` (`b41c07e`, made up) is used where a step fails. Upgrade `u7`; `D1` the owner's DM session; `C1` a coding session ("split the router"); `S5` a group session in "Payments team"; `J1` the job "morning digest". Times are the Mac's local time.

---

## 1. Journeys

### a. An upgrade with nothing running

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | `/fushi upgrade` in the DM, 17:20 | command parsed by fushid (never a session); `upgrades` row `u7 preparing`; audit `upgrade.requested` | 👀, then "Checking for a new version…" |
| 2 | Upgrades | a scan of GitHub (§2.3): `GET /repos/R/git/matching-refs/tags/v`, then the tag object of `v0.3.0` (`GET …/git/tags/<sha>`, not seen before) and `GET …/compare/5d2e8a1…main` (`ahead`); 20 s per request | the scan, tags up to `v0.3.0`, in `~/.fushi/releases/scan.json`; `release_tags` ledger: `v0.3.0 → 5d2e8a1`, first seen 17:20 | — |
| 3 | Upgrades | picks the highest plain semver tag that is annotated, on `main` (the scan's compare said `ahead` or `identical`), newer than live, and whose floor (from its tag message) live can run on: `v0.3.0` | `u7.to = v0.3.0` | — |
| 4 | Prepare | `deploy-live.sh prepare --json v0.3.0`: `tools/github-release.ts get` checks the tag against the scan, downloads `GET …/tarball/5d2e8a1…` (a redirect to codeload; at most 50 MB) into `~/.fushi/releases/` with its sha256, checks that no entry escapes the slot, and extracts it (top folder stripped) into `~/.fushi/app/.5d2e8a1c40b7.partial`; then `pnpm install --frozen-lockfile --offline`, `.fushi-release.json` written, `fushid --check --json` (config, plus the registry schema read-only), renamed to `~/.fushi/app/5d2e8a1c40b7` | slot ready; `u7 offered`; schema 19 → 20, floor 19 | — |
| 5 | Upgrades | the confirm card (§2.4), one token per button | card purpose `upgrade` | **Upgrade FUSHI: v0.2.0 → v0.3.0** · 12 changes (subjects) · Running now: nothing · Schema: 1 migration (20, expand) · v0.2.0 can still run on it · "Down for about a minute, then on trial for a minute" · [Upgrade when idle] [Upgrade now] [Cancel] |
| 6 | owner | [Upgrade when idle] | `u7 draining`; hold on (§2.6) | card: "Upgrading when idle…" |
| 7 | Upgrades | nothing runs: the idle test passes at once. It writes `state.json` `switching`, then `next` → the slot (a new symlink, then a rename), then a clean shutdown with `restart: true` | `u7 switching`; audit `daemon.shutdown {by: upgrade, id: u7}` | card: "Switching to v0.3.0 now. Back in about a minute." Controls card: "Down (upgrade to v0.3.0, 17:21)" |
| 8 | fushid | the shutdown steps as today (§2.9 keeps interrupted turns), then **exit 75** | — | — |
| 9 | launchd | a non-zero exit, so `KeepAlive` restarts the job at once (the old process ran far longer than `ThrottleInterval`) | — | — |
| 10 | Launcher | `next` exists: renamed to `next.used`, a line in `fushid.err.log`, exec of `~/.fushi/app/5d2e8a1c40b7` | `next` gone | — |
| 11 | trial | its slot isn't `current` and `state.json` names it: on trial. It backs up the registry before migrating (`~/.fushi/backups/<ts>-pre-v0.3.0.sqlite`), migrates 19 → 20, runs `reconcileAtStart`, and the adapter connects | `state.json` `trial {pid, startedAt}` | card: "v0.3.0 is up; confirming (about a minute)…" |
| 12 | trial | 60 s of awake time since Lark connected, with no disconnect and nothing fatal: promotion | `current` → `5d2e8a1c40b7` (atomic); `state.json` `promoted`; `u7 done`; audit `upgrade.promoted {downMs: 38000}` | card: "✓ Live: v0.3.0 since 17:22". DM: "Live is now v0.3.0 (was v0.2.0)." |
| 13 | — | a DM message sent during the 38 s | the history read handles it live (it's inside the 30-minute live window) | the answer, a minute late |
| 7′ | alt | writing `next` fails (disk, permissions) | `u7 failed {step: next}`; hold released; nothing stopped | card: "Couldn't start the switch (…). Nothing changed." |
| 12′ | alt | the owner talks to FUSHI during the trial | the trial answers as usual; only promotion waits | answers from v0.3.0 |

### b. When idle, with a 40-minute coding turn; the deadline question

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | `/fushi upgrade`, 16:50; C1's turn has run 38 min (`pnpm test`) | prepared as a2–a4 | card · Running now (1): coding "split the router" · 38 min · running `pnpm test` |
| 2 | owner | [Upgrade when idle] | `u7 draining`, `drain_deadline` 17:05; hold on | card: "Waiting for 1 turn: coding "split the router" (38 min in). New coding work and job runs wait meanwhile; conversation goes on. · [Upgrade now] [Cancel]" |
| 3 | owner | "why are refunds failing?" in the DM, 16:55 | D1's turn runs as usual (not held) | the answer |
| 4 | owner | a new message to C1 | C1 is busy: a follow-up, as today (§2.6: not a new turn) | as today |
| 5 | Scheduler | J1 due 17:00 | the slot isn't started and isn't skipped: it waits (§2.6) | — |
| 6 | Upgrades | 17:05, C1 still running | `u7 asking`; question card, its own tokens; nothing interrupted | **Still waiting to upgrade** "1 turn still running: coding "split the router", 53 min in, running `pnpm test`." [Interrupt them] [Keep waiting] |
| 7 | owner | [Keep waiting] | `drain_deadline` 17:20; the question card is edited | "Waiting. I'll ask again at 17:20." |
| 8 | C1 | its turn ends, 17:12 | the idle test passes at that turn end | — |
| 9 | Upgrades | the switch as a7–a12; J1's slot runs after the restart (17:00 is under 6 h late, the catch-up rule) | `u7 done` | "Live is now v0.3.0." Then J1's post |
| 7′ | alt | [Interrupt them] | as journey c from step 2 | — |
| 7″ | alt | no answer | asked again every 15 min, never interrupting; 2 h after the first question (Q4) the upgrade cancels itself and the hold is off, as journey i | "No answer for 2 hours, so I cancelled the upgrade to v0.3.0; v0.2.0 stays live. The prepared slot is kept: `/fushi upgrade` when it suits." |
| 3′ | alt | the owner starts coding work during the drain (a brief approved) | the worktree row `queued`; `starter.#waitReason` → "after the upgrade to v0.3.0" | "Brief B9 approved. It starts after the upgrade to v0.3.0 (waiting for 1 turn) · [Upgrade now] [Cancel upgrade]" |

### c. [Upgrade now] with turns running: interrupted, then resumed

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | — | 16:52: C1 is 40 min in (`pnpm test`), D1 answering a DM question | — | — |
| 2 | owner | [Upgrade now] | `next` written; `u7 switching` | card: "Upgrading now. 2 turns are interrupted and resume after the switch." |
| 3 | Sess | `shutdown`: each turn interrupted, tools' process groups killed; a call with no result gets a transcript entry `cut: Bash pnpm test (no result, the restart)`; the rows each turn holds **stay taken**, marked `held_at_shutdown` (not `handled`) | C1's and D1's rows `queued`, `taken_by` kept | — |
| 4 | fushid | exit 75; the launcher starts the trial (a9–a11) | — | — |
| 5 | trial | `reconcileAtStart` → `releaseTakenAtStart`: the shutdown-held rows come back `busy`, uncounted; leftover approvals cancelled | rows `busy`, `restarted_by = shutdown` | — |
| 6 | Sess | adapter connected → `deliverQueued` → `#drain(C1)` and `#drain(D1)`, each through `resume` with the resume note (§2.9) | rows taken by `C1:6`, `D1:3` | C1's progress card again |
| 7 | C1 | runs `git status`, sees the edit, runs the tests again (not the install it already did) | — | — |
| 8 | trial | promotes (a12) | `u7 done` | "Live is now v0.3.0 (was v0.2.0; down 38 s). Resumed 2 interrupted turns: coding "split the router", our DM." |
| 3′ | alt | J1 was running | the scheduler's `stop` fails the run `shutdown` (exists); its rows are resolved `handled` (scheduled turns aren't redone); a follow-up's turn too | after the restart: "Job "morning digest" (17:00) was cut off by the upgrade; nothing was posted. Next: tomorrow 08:00." |
| 8′ | alt | the trial crashes while C1's resumed turn runs | that restart counts: the launcher finds no `next` and runs v0.2.0, and the row comes back once more (`restarted`). A second counted restart drops it (§2.9). The not-confirmed report is journey f | journey f's line; then C1 again, on v0.2.0 |

### d. A turn waiting on an approval

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | S5 | waiting 6 min on a `risky_action` approval (`git push origin fushi/fix-retry`) | `turn.waiting` | the approval card in the DM |
| 2 | owner | `/fushi upgrade` | a waiting turn counts as running | card · Running now (1): group Payments team · **waiting on your approval** (Bash `git push …`) · 6 min |
| 3 | owner | [Upgrade when idle] | draining | — |
| 4 | owner | approves the push | S5 runs it, its turn ends; idle | then as a7–a12 |
| 4′ | alt | [Upgrade now] instead | S5 interrupted; its rows held; at the start `denyLeftovers` resolves the approval `cancelled` (reason `restart`), not `denied` (G9) | approval card: "Cancelled: FUSHI restarted for an upgrade. It will ask again if it still needs this." |
| 5′ | alt | S5's resumed turn | the note says the approval was cancelled, not refused | a new approval card for the same push |
| 4″ | alt | no answer by 17:05 | the deadline question names it: "group Payments team: waiting on your approval, 21 min" | the question |

Approvals that no turn waits on (a brief, a job, a setup card) stay pending across the restart, as today.

### e. A failed `--check`: nothing changes

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | `/fushi upgrade v0.4.0` | — | "Checking v0.4.0…" |
| 2 | Prepare | `fushid --check` in the new slot refuses the live config (v0.4.0 needs `sessions.maxCodingTurns` to be at most 3; it's 4) | the slot stays (pruned later); `u7 refused`, `step: check`; audit `upgrade.refused {step: check}` | "v0.4.0 can't go live: its config check refused the live config: `sessions.maxCodingTurns: at most 3`. Nothing changed; v0.2.0 stays live. Fix the config, then `/fushi upgrade` again. Log: ~/.fushi/logs/upgrade/u7.log" |
| 2′ | alt | `deps`: the lockfile needs a package not in the pnpm store | one online try, `pnpm install --frozen-lockfile --prefer-offline` with dependency scripts off (§2.7) | if that fails too: "v0.4.0 needs packages this Mac doesn't have, and the package registry couldn't be reached. Nothing changed." |
| 2″ | alt | `engines.node` in the new `package.json` is `>=27`; the Mac has 26.11 | refused before deps | "v0.4.0 needs Node ≥27; this Mac has 26.11.0. Upgrade Node at the terminal first." |
| 2‴ | alt | disk below the coding pause floor | refused | "Not enough disk for a new slot (3.1 GiB free)." |

No card, no hold, and nothing stops. The prepare phase is safe to retry.

### f. The new version doesn't confirm: the next start is the old one

Nothing rolls back. The trial never touched `current`, so any start after the trial ends runs the old version.

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | trial | v0.4.0 starts from `next` (consumed), migrates 20 → 21 (expand; floor stays 19; backup taken first), but Lark never connects | `state.json` `trial` | card: "v0.4.0 is up; confirming…" |
| 2 | trial | 3 min of awake time without promotion: it gives up | `state.json` `not_confirmed {reason: "Lark didn't connect within 3 min"}`; a clean shutdown (rows kept taken, §2.9); **exit 75** | — |
| 3 | launchd, Launcher | the restart finds no `next`: exec of `current`, v0.3.0 | — | — |
| 4 | v0.3.0 | opens schema 21 with floor 19 (it knows 20 ≥ 19): it runs on it (§2.10); interrupted turns resume (c5–c6) | — | — |
| 5 | v0.3.0 | finds `u7` in `state.json`: not promoted, not its own commit, not reported | `u7 not_confirmed`; `reportedAt`; audit `upgrade.result {outcome: not_confirmed, reason}` | "v0.4.0 didn't confirm: Lark didn't connect within 3 min. Still on v0.3.0 (down 4 min). Log: ~/.fushi/logs/fushid.err.log from 17:21." |
| 2′ | alt | v0.4.0 throws at start, or its start is refused (exit 1 or 78) | launchd restarts after `ThrottleInterval` (30 s): the launcher runs `current`. Before exiting, the refused (or throwing) start writes its reason into `state.json` | as 5, in owner words: "v0.4.0 didn't confirm: the new version refused to start: the registry didn't open: …" (or "crashed at start: …"), with the log path |
| 2″ | alt | v0.4.0 connects, then crashes 40 s in | the same: no `next`, so `current` | as 2′ |
| 3′ | alt | v0.3.0 also fails to start | launchd keeps retrying `current`; the hourly "FUSHI can't start. Run: fushi doctor" notice; `fushi doctor` names `u7` and its reason. No upgrade-specific path | a macOS notification; nothing in Lark |
| 5′ | alt | v0.4.0's migration were a contract step whose floor is above v0.3.0 | can't happen: such a target is refused before the card (§2.3, rule 7) | — |

After a promotion the new version is `current`. A crash loop later on is fixed by `/fushi upgrade v0.3.0`, if it stays up long enough to take the command, or at the terminal.

### g. The Mac sleeps or reboots mid-upgrade

| # | When | What happens | Owner sees |
|---|---|---|---|
| 1 | asleep while draining | no turn runs; the deadline is wall clock; on wake, if it passed, the question is posted then, and nothing is interrupted | the question after wake |
| 2 | asleep during the trial | the 60 s and 3 min count awake time only, and the 60 s restarts after Lark reconnects on wake | as journey a, later |
| 3 | rebooted during the shutdown, before `next` was written | at login the launcher finds no `next` and runs `current`, v0.2.0. `state.json` is `switching` with no `next` and no trial | "The upgrade to v0.3.0 stopped before v0.3.0 started (the Mac restarted). Still on v0.2.0. `/fushi upgrade` to try again." Interrupted turns resume |
| 4 | rebooted after `next` was written, before any start used it | at login the launcher consumes `next`: v0.3.0 starts on trial then, and promotes or doesn't | as journey a or f |
| 5 | rebooted during the trial | `next` was consumed at the trial's start: at login the launcher runs `current`, v0.2.0 | "v0.3.0 didn't confirm: the Mac restarted during its trial. Still on v0.2.0." |
| 6 | rebooted after the promotion | `current` is v0.3.0: an ordinary start | — |

No step needs anything to survive a reboot: the launcher has no state, and `next` and `current` say everything.

### h. Going back with `/fushi upgrade v0.2.0`

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | `/fushi upgrade v0.2.0` (live v0.3.0, registry schema 20, floor 19) | a pin: that tag, older than live | — |
| 2 | Upgrades | checks the tag as any (§2.3); v0.2.0 knows schema 19, which is at least the floor (19) | — | — |
| 3 | Upgrades | prepares; `--check --json` in the v0.2.0 slot: `canRun: true` | `u8 offered`, `direction: back` | **Back to v0.2.0 from v0.3.0** · the 12 commits being removed · running turns · Schema: "v0.2.0 runs on the current registry (schema 20, floor 19); no restore" · [Go back when idle] [Go back now] [Cancel] |
| 4 | owner | [Go back when idle] | as journey a, with v0.2.0 on trial | "Live is now v0.2.0 (was v0.3.0)." |
| 2′ | alt | a contract step since then moved the floor above v0.2.0's schema | refused in chat (Q2 decided) | "v0.2.0 can't run on this registry: v0.5.0 removed things it needs (schema floor 22; v0.2.0 knows 19). Going back that far means restoring a backup from before v0.5.0 and losing everything since. That's done at the terminal: `tools/deploy-live.sh --restore <backup> v0.2.0`. `/fushi upgrade v0.4.0` is the oldest that works from here." |
| 2″ | alt | `/fushi upgrade v0.1.0` | refused: v0.1.0 reads no floor and refuses any newer schema | "v0.1.0 predates schema floors and can't run on this registry. Going back to it means a restore at the terminal (`tools/deploy-live.sh --restore ~/.fushi/backups/<ts>-pre-v0.2.0.sqlite v0.1.0`), losing everything since 11-18 10:02." |
| 5 | — | `/fushi status` afterwards | — | "v0.2.0 · v0.3.0 available" |

### i. Cancel during the drain

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | — | `u7 draining`; C1 runs; brief B9 queued behind the hold; J1's 17:00 slot waiting | — | — |
| 2 | owner | `/fushi upgrade cancel` (or [Cancel] on the card) | `u7 cancelled`; hold off; audit `upgrade.cancelled` | card: "Cancelled at 17:04. v0.2.0 stays live." |
| 3 | fushid | what waited goes now: `#pumpWaiting` (coding turns), `starter.#next` (B9), a scheduler tick (J1's 17:00 slot, 4 min late) | — | "Brief B9 was waiting. Coding: …"; J1's post |
| 2′ | alt | `next` already written (`switching`) | refused: past the point of no return | "Too late to cancel: switching now. If v0.3.0 doesn't confirm within a few minutes, FUSHI stays on v0.2.0 by itself. To go back afterwards: `/fushi upgrade v0.2.0`." |
| 2″ | alt | `/fushi stop all` during the drain | the stop wins: `u7 cancelled` (reason `stopped`) and the hold off; the stop then acts as usual | the stop card, and "Upgrade to v0.3.0 cancelled: FUSHI was stopped." |
| 2‴ | alt | `cancel` with no upgrade open | — | "No upgrade is waiting." |

### j. A moved tag, or a tag not on `main`

| # | Case | What fushid does | Owner sees |
|---|---|---|---|
| 1 | `v0.3.0` re-pointed on GitHub after a scan saw it | the next scan sees a new tag object whose commit isn't the one `release_tags` first recorded: the ledger marks it moved for good (audit `release.tag_moved`); the tag is excluded from picking and refused when pinned, in chat and by `tools/github-release.ts` alike | "v0.3.0 moved on GitHub (was 5d2e8a1, now 9c0f3b2). I won't install a moved tag: release a new version (v0.3.1)." |
| 2 | `~/.fushi/releases/` deleted (the scan gone), and v0.3.0 now points elsewhere | the registry's `release_tags` ledger outlives the scan: the same refusal | as 1 |
| 3 | `v0.3.1` tagged on a branch, not on `main` | never offered by a bare `/fushi upgrade`, but named: the card for v0.3.0 says "Newer, not offered: v0.3.1 (b71e0a4) isn't on main." (§2.4); with nothing else above live, the reply is "v0.3.1 (b71e0a4) is newer but isn't on main. Only commits on main are installed; v0.3.0 stays live (checked just now)." Refused when pinned | pinned: "v0.3.1 (b71e0a4) isn't on main. Only commits on main are installed." |
| 4 | a lightweight tag `v0.3.2` | refused | "v0.3.2 isn't an annotated release tag (tools/release.sh makes those)." |
| 5 | `v0.4.0-rc.1`, `v2-test` | a pre-release is used only when pinned; a non-semver tag is ignored | — |
| 6 | `/fushi upgrade 5d2e8a1` or `/fushi upgrade main` | refused: **tags only** | "Only release tags can be installed (vMAJOR.MINOR.PATCH). An urgent fix is a patch release: tools/release.sh." |
| 7 | a tag deleted on GitHub | the scan keeps it, marked gone, with the state its GitHub Release last had (GitHub turns that Release into a draft); still installable (the tarball is fetched by commit) | — |
| 8 | `v0.3.1`'s GitHub Release marked pre-release (withdrawn: runbook "Withdraw a release"), or none published (a draft, or none at all) | never offered, but named on the card: "Newer, not offered: v0.3.1 was withdrawn on GitHub (marked pre-release)." or "Newer, not offered: v0.3.1 has no published GitHub Release."; refused when pinned, when going back, and by `tools/github-release.ts`. Clearing the flag offers it again from the next scan. A live version that is withdrawn stays live | pinned: "v0.3.1 was withdrawn on GitHub (marked pre-release). It isn't installed while it's marked." / "v0.3.1 has no published GitHub Release. Only published releases are installed." |

### k. A schema migration in the new version

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | Prepare | `--check --json` in the v0.3.0 slot: `schema: {registry: 19, code: 20, floor: 19, new: [{20, "upgrade question cards", kind: expand}], canRun: true}` | — | card · **Schema: 1 migration** (20, expand). "v0.2.0 can still run on it." |
| 2 | trial | backs up the registry, then migrates 19 → 20 at start | `backups/<ts>-pre-v0.3.0.sqlite` | — |
| 3 | trial | promotes, or doesn't (journey f): either way v0.2.0 can run on schema 20 | — | as a12 or f5 |
| 1′ | alt | a **contract** step in v0.5.0 (migration 22 drops `own_messages.legacy_ref`, which v0.4.0 already stopped using; floor → 21, v0.4.0's schema) | from live v0.4.0: allowed, since live knows 21 ≥ 21. From live v0.3.0: refused before the card: "v0.5.0 needs v0.4.0 first (its schema floor is 21; v0.3.0 knows 20). `/fushi upgrade v0.4.0`, then v0.5.0." | card · **Schema: 1 contract migration** (22). "After this, going back below v0.4.0 needs a restore at the terminal." |
| 4 | — | going back later | journey h | — |

### l. GitHub can't be reached (network or VPN)

| # | Actor | What happens | State change | Owner sees |
|---|---|---|---|---|
| 1 | owner | `/fushi upgrade` | — | — |
| 2 | Upgrades | the scan fails (could not resolve host; 20 s per request), and no release newer than live is downloaded here | `u7 refused {step: fetch}` | "Couldn't reach GitHub just now (could not resolve host), and no newer release is downloaded here. v0.2.0 stays live; `/fushi upgrade` again once GitHub is back." |
| 2′ | alt | the last successful scan (09:12) passed `v0.3.0`, and its download is kept in `~/.fushi/releases/` (an earlier `/fushi upgrade` prepared it, then was cancelled) | from the last scan, checked as any; `u7 offered`, step `offline`; one-use card tokens, purpose `upgrade` | **GitHub can't be reached: install v0.3.0 anyway?** "v0.3.0 (5d2e8a1) is downloaded here: first seen 2026-11-18 09:12, downloaded 2026-11-18 09:14." [Install v0.3.0 anyway] [Cancel]. The tap prepares from the kept download (its sha256 checked first; a mismatch drops it, never installs it), then the confirm card as a5, whose changes read "GitHub couldn't list them just now" |
| 2″ | alt | the scan works but `pnpm` can't reach the package registry and the lockfile changed | journey e 2′ | — |
| 3′ | alt | `/fushi upgrade v0.2.0` (going back) while GitHub can't be reached | as 2′ when its download is kept (the live and previous versions' are); otherwise "…, and v0.2.0 isn't downloaded here, so it can't be installed now." | — |

### m. The owner types `/fushi upgrade` twice

| # | When the second one comes | What happens | Owner sees |
|---|---|---|---|
| 1 | while preparing | joined: one upgrade at a time (the open `upgrades` row) | "Already checking v0.3.0…" |
| 2 | while the card waits for a tap | no second card | "An upgrade to v0.3.0 is waiting for your answer (the card above)." |
| 3 | while draining | — | "Already upgrading to v0.3.0: waiting for 1 turn (coding "split the router", 47 min in). `/fushi upgrade cancel` stops it." |
| 4 | `/fushi upgrade v0.2.0` while an upgrade to v0.3.0 is open | refused | "An upgrade to v0.3.0 is open. Cancel it first (`/fushi upgrade cancel`)." |
| 5 | during the trial, to the trial | refused until it promotes or gives up | "v0.3.0 is on trial (confirming, about a minute). Try again after." |
| 6 | a terminal `deploy-live.sh` running | refused (the console says an upgrade is open, or `next` exists) | "A deploy from the terminal is running." |
| 7 | a double tap on [Upgrade now] | the token is used once; the second tap is a no-op | — |

---

## 2. Contract

### 2.1 Releases

| Part | Rule |
|---|---|
| Tag | annotated, `vMAJOR.MINOR.PATCH`, on a commit of `main`; never moved or deleted once pushed (a fix is a new patch version) |
| GitHub Release | a version is installable only while its GitHub Release exists, is published (not a draft) and isn't marked pre-release (§2.3 rule 6). `tools/release.sh` publishes it only once its install check passed; `gh release edit vX --prerelease` withdraws it later, and clearing the flag offers it again. Releases are how a bad version is withdrawn, since tags can't be moved or deleted. Every tag `v0.1.0`–`v0.2.7` has a published Release. FUSHI up to `v0.2.7` reads tags only, so while such a version is live it sees a tag as soon as it is pushed, and never sees a withdrawal |
| `tools/release.sh <version>` | at the terminal, from a dev checkout: (1) `<version>` is semver (a leading `v` optional), above every existing `v*` tag, and absent locally and on `origin`; (2) the branch is `main`, `git fetch origin`, `HEAD` = `origin/main`, `git status --porcelain` empty (untracked files too); (3) `node --version` matches `.node-version`; (4) CI passed on the PR that landed as `HEAD`: `HEAD` is the squash commit of a PR merged into `main`, or a merge commit from before squash merges (`gh pr list --state merged --search HEAD`, matching `mergeCommit`; a merge commit's second parent is the PR's head; anything else refuses: every change reaches `main` through a PR); that PR's latest CI run is event `pull_request`, completed, success, with `head_sha` the PR's head; and the merge it tested (`refs/pull/P/merge`, named at the end of the run's title, read with `gh api …/commits/M`) is of the PR's head onto `HEAD`'s first parent, with `HEAD`'s tree. A different tree refuses: "the squashed commit's files aren't what CI tested". A run on an older base refuses: "the PR's CI ran against an older main: update the PR and let CI run again"; and the run's jobs (`gh api …/actions/runs/R/jobs`) include a `mac` job, completed, success (a run from before that job refuses). No tests run and nothing is installed: the PR's CI ran each test once on this merge, and typecheck and lint; (5) `git tag -a v0.3.0 -m v0.3.0 -m "ci run 4420… (PR #5) · node 26.11.0 · schema 20 · floor 19"`; (6) `git push origin v0.3.0`, the tag only. Any failure up to here: exit 1 naming the step; no tag (before (5), `gh repo view` names the GitHub repo for (8), else exit 1 at `repo`); (7) `gh release create v0.3.0 --verify-tag --title v0.3.0 --notes-file … --prerelease`, the GitHub Release (never a tag), a pre-release so nothing installs it yet, its notes the tag message's line, then the titles of the PRs merged on `main` since the previous release tag (`git log --first-parent`, each title a squash commit's subject, or a merge's message, else `gh pr view`; `(#N)` only when this repo's PR #N is that commit, by `gh api …/pulls/N`'s `merge_commit_sha`, since PRs from before the repo was recreated share numbers with later ones here). If it fails, the tag stays: exit 1 at `release`, printing the command to run by hand (it skips the install check), the notes kept in a file; (8) **the install check**: `tools/github-release.ts get v0.3.0 <dir> --only v0.3.0 --allow-prerelease v0.3.0` (this checkout's, the tag's own code) with a throwaway `FUSHI_HOME` (no registry, so no ledger) and no token, as an install reads GitHub: the scan (`--only`: of this tag alone, `matching-refs/tags/v0.3.0`, the release list, its tag object and its compare; with the tarball, 5 API requests and one download whatever the number of tags), the tag's checks (the pre-release of that one tag let through; no Release, or a draft, still refused), the download, the archive's check and the extraction; then the extracted paths against `git ls-tree -r --name-only v0.3.0`, the same set. A failure leaves the Release a pre-release: exit 1 at `install-check`, saying why (the step and reason, or the missing and extra paths) and printing `gh release edit v0.3.0 --draft=false --prerelease=false --latest` to publish it anyway; (9) that command, the Release published, printing the check's line "install check passed: v0.3.0 from GitHub as an upgrade gets it (N bytes, sha256 …), N files, the tag's own"; if it fails, exit 1 at `publish`, printing the command |
| Why the install check | `v0.2.3`–`v0.2.6` were tagged, released and CI-green, but FUSHI's download asked for the tarball with `Accept: application/octet-stream`, which GitHub answers with 415: none could be installed from chat, which showed only at `/fushi upgrade` (fixed in `v0.2.7`). CI can't see such a thing: the tests use a fake GitHub (`test/support/fake-github.ts`), so wherever the fake and the real one differ, CI passes. The check runs FUSHI's own download against the real GitHub before the Release is published, and nothing installs an unpublished one. Why a pre-release rather than a draft: GitHub lists drafts only to a token that can push, so checking a draft would read GitHub with the owner's token, unlike any install; a pre-release is listed to everyone who can read the repo, so the check reads GitHub exactly as an install does (with no token on a public repo; on a private one, such as the upstream, with `gh auth token`, as an install reads with its read-only token), and a failed check leaves the Release in the state a withdrawal uses, refused by every FUSHI that reads Releases |
| Why each test runs once | on 2026-11-17 a run silently dropped tests and still exited 0 (`--test-force-exit`, since removed), so releases first ran the suite twice, then CI plus a full Mac run. Each run of a test now has one job. Every change reaches `main` through a PR, and CI runs the full suite once, there, on the merge with the `main` it lands on (the release checks that base is what landed). The tests that need macOS skip on Linux and are named `[mac]` (`test/mac-tags.test.ts` keeps that honest); CI's `mac` job runs only those, on a GitHub macOS runner, with none skipped (chosen while the repo was public and its macOS runners were free; a private repo's macOS minutes count against the account's Actions quota; before, the release ran them on the Mac). The release runs no tests. The schema test (§2.10) runs in CI (owner, 2026-11-18) |
| Schema in the tag | `schema` (the release's migration count) and `floor` (its registry floor) come from the code. fushid reads them from the tag message, so it can tell which releases can run here without building their slots |
| CI | `.github/workflows/ci.yml` runs on pull requests only (every change reaches `main` through one); no run on the push to `main` or on a tag. fushid doesn't check its result. The card says nothing about CI |
| Version shown | the tag itself (the slot's commit is the tag's), written by Prepare to the slot's `.fushi-release.json` as `describe`; `package.json`'s `version` stays `0.0.0` |
| Source | the repo `upgrade.github` names (`owner/name`, default the upstream in `src/core/upgrade/upstream.ts`, read live), through GitHub's REST API. A private repo, as the upstream is, needs the `FUSHI_GITHUB_TOKEN` secret (a read-only token); on a public one it is optional and only raises the rate limit. The token goes to the API host only. Only `https://api.github.com` and `https://codeload.github.com` are contacted: a redirect anywhere else is refused. 20 s per API request and 8 MB per answer; a download gets 180 s and 50 MB, and unpacks to at most 500 MB. What is trusted is GitHub's API and download host over TLS: the tag, its commit and the tarball all come from there. No git runs on the upgrade path (chat, `tools/github-release.ts`, `deploy-live.sh` prepare, switch and restore); releases are still cut from a git checkout by `tools/release.sh` |

### 2.2 `/fushi upgrade`

| Form | Meaning |
|---|---|
| `/fushi upgrade` | first, the quick way: GitHub's latest Release (`GET /repos/R/releases/latest`, the newest published one not marked pre-release, so a withdrawn one is never it) proposes the candidate, and only that tag is scanned (`refreshScan`'s `only`: its ref, its tag object unless seen, its on-main compare unless known) and checked by every rule of §2.3. Passed: the card, with no "Newer, not offered" lines (nothing newer has a published Release, so nothing newer is installable). Anything else falls back to the full scan below, which then answers as it always has: no Release at all (404); a latest that isn't a release above live (the full scan still names newer tags off main, at the cost of its two requests); a refusal (so the reply says what's wrong, and names the others); GitHub failing (unreachable goes straight to the offline path, journey l, without a second try). Otherwise: the highest release above live that passes §2.3, with any newer release a check refused named on the card (§2.4). None installable: the newest one's refusal (never a tag off main or a lightweight one), followed by one "Newer, not offered: …" line per tag off main above it; tags off main only: "v0.3.1 (b71e0a4) is newer but isn't on main. Only commits on main are installed; v0.3.0 stays live (checked just now)." (two or three are listed, "v0.3.2 (…) and v0.3.1 (…) are newer but aren't on main", then "and N more"); nothing above live at all: "v0.3.0 is live and is the newest release (checked just now)." |
| `/fushi upgrade v0.2.0` | that tag, older or newer than live (going back is a pin), from the full scan, as are the "needs vX first" case and `/fushi status`; live itself: "v0.2.0 is already live." |
| `/fushi upgrade cancel` | releases the hold of an open upgrade before `next` is written |
| `/fushi status` | new: "FUSHI v0.2.0 (3e7a9c2) · up 3 d · running · v0.3.0 available (checked 16:00) · `/fushi upgrade`". During an upgrade: its state ("on trial, 40 s"). From the last scan; no request. The release named is the one `/fushi upgrade` would offer (`Releases.pick`, every check of §2.3), so a tag off main, a withdrawn or an unpublished Release is never it. Newer tags off main are named after it, not offered: "· v0.3.1 (b71e0a4) is newer but isn't on main: not offered" (with nothing to offer: "newest release (checked 16:00) · v0.3.1 (…) is newer but isn't on main: not offered"). A newest release refused by a schema floor or a moved tag says why in one sentence; a withdrawn or unpublished one isn't named. `daemon.status` carries the same as `releaseCheck` (kept by fushid, refreshed after each hourly scan and each `fushi releases fetch`), and `fushi status` prints it: "Release v0.3.0 is available (checked 16:00): /fushi upgrade in our DM", "Not offered: v0.3.1 (b71e0a4) is newer but isn't on main" |
| Who, where | the verified owner, in the owner's DM only, through `commands/index.ts` (parsed by fushid, never by a model; recorded in `command_messages`, so sessions never see it). Not in a group, not via the console's session tools, and never through a session tool (`work`, the coordinator's, gets no upgrade verb). Card taps are owner-only and token-checked (`issueCardToken`, purpose `upgrade`, one use) |
| Card choices | `when_idle`, `now`, `cancel`, `interrupt`, `keep_waiting`, `install_anyway` (the adapter's `[a-z_]` rule) |

### 2.3 Which tags can be installed

A tag is installable when all of these hold, checked against the last scan of GitHub:
1. its name is `vX.Y.Z`, or `vX.Y.Z-pre` only when pinned;
2. the ref's object is a tag object (`type: tag` in the tag list): annotated; a lightweight tag isn't installable;
3. its commit is on `main`: `GET /repos/R/compare/<commit>...main` answered `ahead` or `identical`;
4. its commit equals the one in `release_tags` (the first sighting), or it has no entry yet (one is then written);
5. the commit isn't live;
6. **its GitHub Release is published and not marked pre-release**, in the scan's release list (`GET /repos/R/releases?per_page=100`; without a token GitHub leaves drafts out, and a draft listed to a token counts as none). Marked pre-release: `withdrawn`, "v0.3.1 was withdrawn on GitHub (marked pre-release). It isn't installed while it's marked."; none published: `unreleased`, "v0.3.1 has no published GitHub Release. Only published releases are installed." Checked after rule 5, so a live version that is withdrawn stays "already live". It holds for every path: `/fushi upgrade`, a pin, going back, and `tools/github-release.ts resolve` and `get` (the terminal deploy and prepare); offline, the last scan's state. `get --allow-prerelease <tag>` lets that one tag's pre-release through, for `tools/release.sh`'s install check only (with `--only <tag>`, whose scan asks for that tag alone: `refreshScan`'s `only`, which leaves the last scan's other tags as they were);
7. **the schema rule**, both ways: the target's schema is at least the registry's floor (it can run here), and the target's floor is at most the live version's schema (the live version can run on what the target leaves, so a trial that doesn't confirm falls back safely). A tag from before floors (`v0.1.0`) fails the first half on any registry above 18. `--check --json` checks the same rule again against the real registry.

**The scan** (`refreshScan`, `src/core/upgrade/releases.ts`, the same code for fushid and `tools/github-release.ts`) asks GitHub as little as it can, since unauthenticated is 60 requests an hour: the tag list, `GET /repos/R/git/matching-refs/tags/v` (one request per 100 tags); the release list, `GET /repos/R/releases?per_page=100` (one request per 100 Releases), read every scan since a Release can be withdrawn; `GET /repos/R/git/tags/<sha>` only for a tag object it hasn't seen (a tag object's sha names its content, so it never changes; its message holds the schema and floor `tools/release.sh` wrote, and its tagger date); and the compare only until GitHub once says a commit is on `main` (main only grows). With nothing new, a scan is two requests (the two lists); a failed list fails the scan, and the last scan stays. It is kept in `~/.fushi/releases/scan.json` with each tag's Release state, a tag gone from GitHub is kept marked gone, and each annotated tag is sighted into `release_tags`. A scan runs at each `/fushi upgrade`, hourly (for `/fushi status`), at `fushi releases fetch` and at each terminal deploy.

| One plain `/fushi upgrade`, a new release out since the last scan | Requests |
|---|---|
| GitHub's latest Release (`releases/latest`) | 1 |
| its ref (`matching-refs/tags/<tag>`) | 1 |
| its tag object | 1 |
| its on-main compare | 1 |
| the tarball (`tarball/<commit>`, a redirect to codeload; prepare, which finds the tag in the scan) | 1 API + 1 codeload |
| the card's changes (`compare/<live>...<new>`) | 1 |
| **total** | **6 API + 1 codeload**, whatever the number of tags; a release already downloaded: no tarball |

| Other paths | API requests |
|---|---|
| plain `/fushi upgrade`, nothing newer | 1 (latest) + the full scan's 2 (the two lists), then its reply |
| plain `/fushi upgrade`, the latest refused or no Release (404) | the quick way's 1–4, then the full scan's |
| `/fushi upgrade vX`, going back, the hourly scan, `/fushi status` (none: the last scan), a terminal deploy | the full scan: 2 when nothing is new, plus a tag object and a compare per new tag |
| `tools/release.sh`'s install check (`get --only <tag> --allow-prerelease <tag>`; its tag is a pre-release, so never the latest) | 4 (its ref, the release list, its tag object, its compare) + the tarball's 1 API + 1 codeload |

### 2.4 The confirm card

| Part | Content |
|---|---|
| Title | **Upgrade FUSHI: v0.2.0 → v0.3.0** (or **Back to v0.2.0 from v0.3.0**) |
| Versions | live: tag (or describe), short commit, how long it has run; new: tag, short commit, tag date, "on main" |
| Newer, not offered | each release newer than the one offered that a check refused (§2.3), newest first, one line each in its refusal's own first sentence: "Newer, not offered: v0.3.1 (b71e0a4) isn't on main.", "Newer, not offered: v0.4.0 moved on GitHub (was 5d2e8a1, now 9c0f3b2).", "Newer, not offered: v0.4.1 was withdrawn on GitHub (marked pre-release).", "Newer, not offered: v0.4.2 has no published GitHub Release."; at most 3, then "+N more". Lightweight tags and pre-releases aren't named. No line when none is refused |
| Changes | GitHub's `GET /repos/R/compare/<live>...<new>`, merges left out, newest first (going back: `new...live`, headed "removed"), at most 15 lines, then "+ N more"; when GitHub can't be reached, "GitHub couldn't list them just now" |
| Running now | each running turn: chat kind and label ("coding "split the router"", "our DM", "group Payments team"), how long, its current step (the progress card's), and **waiting on your approval (…)** for a waiting turn. Background tasks are listed as "background: …". "nothing" when none |
| Schema | from `--check --json`: "no migration", or each new migration's number, name and kind; for expand steps, "v0.2.0 can still run on it"; for a contract step, the version below which going back needs a restore |
| Downtime | "Down for about a minute, then on trial for a minute; messages sent meanwhile are answered after." |
| Buttons | [Upgrade when idle] (first, the default) [Upgrade now] [Cancel]; the card expires after 24 h (`u7 expired`, the slot kept) |

### 2.5 The upgrade record

`upgrades`: `id`, `from_commit`, `from_version`, `to_tag`, `to_commit`, `direction` (`up`|`back`), `state`, `step`, `reason`, `mode` (`idle`|`now`), `card_message_id`, `question_message_id`, `drain_deadline`, `asked_at`, `requested_at`, `switched_at`, `promoted_at`, `finished_at`, `reported_at`. At most one row not in a final state.

| State | Next | Final |
|---|---|---|
| `preparing` | `offered`, `refused` | |
| `offered` | `draining`, `switching` (now), `cancelled`, `expired` | |
| `draining` | `asking`, `switching`, `cancelled` | |
| `asking` | `draining` (keep waiting), `switching` (interrupt), `cancelled` (also 2 h unanswered, Q4) | |
| `switching` | `trial`, or `not_confirmed` (no trial ever started: journey g3) | |
| `trial` | `done` (promoted), `not_confirmed` | |
| `refused`, `cancelled`, `expired`, `done`, `not_confirmed`, `failed` | — | yes |

The registry row and `state.json` are written by whichever fushid runs. If they disagree, `state.json` decides, because it is also written when the trial dies before its registry write. The report is idempotent through `reportedAt`.

### 2.6 The drain

| Part | Rule |
|---|---|
| Order | Prepare first (nothing held), then the card, then the hold only after a tap |
| Held (new long work) | new coding sessions (`starter.#waitReason` → "after the upgrade to v0.3.0"; the brief is approved and queued); new turns of coding sessions (`#canRun` returns false for `coding` under a **start hold**; the message waits `busy`, with one DM line per session: "Held for the upgrade; it runs after. [Upgrade now]"); timed and one-shot job runs (the tick neither starts nor skips them; after the restart the newest missed slot runs under the 6 h catch-up rule); setup re-runs |
| Not held | DM and group conversation (owner, group and coordinator turns); follow-ups into running turns; scheduled follow-ups that resume a session; condition checks; approvals; clone fetches |
| Start hold ≠ disk hold | the disk guard's `setCodingHold(true)` interrupts running coding turns. The upgrade's start hold never interrupts anything (G7) |
| Idle | no turn (a waiting one counts), no background task, no setup step running. Tested at every turn end, at every background task end, and every 5 s. The first idle moment switches |
| Deadline | 15 min after the tap: the question card (§1b 6), then every 15 min; nothing is interrupted without [Interrupt them] or [Upgrade now]; 2 h after the first question with no answer, the upgrade cancels itself (Q4 decided) |
| Release | cancel, `/fushi stop all`, the 2 h cap, a failed switch, or the card expiring: the hold is off, and `#pumpWaiting`, `starter.#next` and a scheduler tick run at once |
| Across a fushid crash while draining | the hold is in memory only: a crash ends it. At start an open `draining` or `asking` row becomes `cancelled {reason: restart}`, and the owner reads "The upgrade to v0.3.0 was cancelled: FUSHI restarted. `/fushi upgrade` to try again." |

### 2.7 The switch, the launcher and the trial

| Part | Rule |
|---|---|
| Prepare | `deploy-live.sh prepare [--json] <tag>`: `tools/github-release.ts resolve` checks the tag against the last scan (scanning once if the scan lacks it: annotated `vX.Y.Z` on `main`, unmoved, per Q1 decided; never a bare commit or the dev checkout); the disk check; `tools/github-release.ts get` fills `.<sha12>.partial`: the kept download of the commit when there is one and its sha256 still matches, else `GET /repos/R/tarball/<commit>` (kept in `~/.fushi/releases/` with its sha256); before extracting, every entry of the archive is read, and an absolute path, a `..`, an entry outside the top folder, a hard link, a device or a symbolic link pointing outside the slot refuses it; then the system `tar -x --strip-components 1 --no-same-owner`; the `engines.node` check (the slot's `package.json`); deps: `pnpm install --frozen-lockfile --offline`, and when the store lacks a package, one try with `--prefer-offline` (dependency lifecycle scripts stay off: pnpm's default, with no `onlyBuiltDependencies`); `.fushi-release.json` `{commit, describe, tag, schema, floor, builtAt}` (schema and floor from `tools/schema.ts`, or from the tag message for an older release); `fushid --check --json`; rename into place. Prints JSON `{slot, commit, describe, schema}`. Run by fushid as its child, or by the terminal one-shot. One implementation: the shell calls `tools/github-release.ts`, it doesn't redo it |
| Kept downloads | `~/.fushi/releases/<commit>.tar.gz` with `<commit>.json` `{tag, commit, sha256, message, date, downloadedAt, bytes}`: the live version's, the previous one's (the last switch's `from`) and the newest one's, plus the one just downloaded; the rest go after each download. A kept tarball is used only when its sha256 still matches. The folder is on every session's write-deny floor (`floorPaths`), so no session can plant a scan or a download an offline install would trust |
| Slot | a plain export, not a worktree: no `.git`, no link to any repository. Pruning is `rm -rf` (a stale worktree record of an old slot in a dev checkout is harmless). It never removes `current`'s target, `next`'s target or the previous slot |
| Switch (chat) | fushid, at the idle moment or on [Upgrade now]: writes `state.json` `switching`, then `next` (a new symlink `.next.new`, then a rename onto `next`; state first, so a start that finds `next` always finds what it is the trial of; any failure takes `next` away), then runs the clean shutdown with `restart: true`, which exits **75** instead of 0. `KeepAlive {SuccessfulExit: false}` restarts it. Nothing has to outlive fushid, so there's no separate job, no lock file and no kickstart |
| Switch (terminal) | `tools/deploy-live.sh <tag>` (tags only, from GitHub, Q1), under the deploy lock it shares with fushid's own prepare and chat switch: refused if an upgrade is open or `next` exists, if the LaunchAgent predates the launcher or `current` predates floors (the one-time rollout, runbook "Rollout"), and if the tag's floor is above the live schema. It scans GitHub itself (`tools/github-release.ts refresh`; a failure is only a warning: the last scan and the kept downloads still serve); prepare; `state.json` (`mode: terminal`, `switching`), then `next`; `daemon.shutdown {restart: true}`. When fushid is down: it prepares, writes `state.json` and `next`, then `launchctl kickstart` (`-k` for a job that runs but doesn't answer). It reports live only once `current` is the slot (promoted). With `--restore <backup>` it checks the backup against a temp copy, unloads the LaunchAgent (`bootout`, waiting until launchd lets go) before replacing the registry, and loads it again (the only path below the floor, §2.10) |
| Why no job now | gap 2 (§5 G2) was a switch script that had to outlive fushid in order to kickstart, wait and roll back. With `next`, the restart is launchd's own `KeepAlive` and the wait is the trial's. There's nothing left to roll back |
| Launcher | `ProgramArguments` = `["/bin/sh", "-c", <the text below>, "fushid-start"]`, rendered by `fushi install` with absolute paths, shown in full before writing, and checked by `fushi doctor` like the rest of the plist. It's part of no release, holds no state, and writes one line per start to `fushid.err.log` (launchd's `StandardErrorPath`). The plist (under `~/Library/LaunchAgents`) and `~/.fushi/app` are both write-denied to sessions, so no session can plant a `next` |
| `WorkingDirectory` | `~/.fushi/app` (the launcher `cd`s into the slot) |
| Trial | fushid finds it is on trial when its own slot isn't `current`'s target and `state.json` names its commit (also at a login start that consumed a leftover `next`). It records `trial {pid, startedAt}` and works normally |
| Backup | taken by the starting fushid before `migrate` runs any migration (`openRegistry`, any version, any reason): `~/.fushi/backups/<ts>-pre-<version>.sqlite`. Used only for terminal restores (§2.10) |
| Promotion | 60 s of awake time after the Lark adapter connected, with no disconnect in those 60 s (a disconnect restarts the count), `reconcileAtStart` done, and no fatal error (a fatal error exits, which ends the trial anyway). Then: `ln -s <slot> .current.new` and a rename onto `current`, `state.json` `promoted {at}`, `u7 done`, audit `upgrade.promoted`, the report |
| Giving up | not promoted within 3 min of awake time since the trial started: `state.json` `not_confirmed {reason}`, a clean shutdown (turns kept, §2.9), exit 75. The next start runs `current`. The trial never touches `current` |
| Report | the trial reports its own promotion. Any other start reads the newest unreported `state.json`: `promoted` for its own commit → "Live is now …"; not promoted and not its own commit → "vX didn't confirm: <reason: the trial's own ('the chat didn't connect within 3 min', 'the new version refused to start: …'), or 'it stopped before confirming (a crash, a refused start, or the Mac restarted during its trial)'>. Still on vY. Log: ~/.fushi/logs/fushid.err.log from <time>"; `switching` with no trial → journey g3. Then it writes `reportedAt` and edits the card |
| Exit 75 | new: "restart requested", set only by a shutdown with `restart: true`. `fushi status` shows "last exit 75 (restart)"; a clean shutdown's turns aren't counted as a crash (§2.9) |
| Real-restart test | `test/upgrade-launchd.test.ts`, a `[mac]` test gated by `FUSHI_LIVE_LAUNCHD=1`, which `pnpm test:mac` sets: CI's mac job runs it (a GitHub macOS runner has its logged-in user's GUI launchd domain), and so do `tools/release.sh --mac-local` and `--local`; a plain `pnpm test` leaves it out. Temp `FUSHI_HOME`, a temp bare origin with tags `v9.0.0`…`v9.0.3`, a real LaunchAgent with the launcher under a test label, the trial times shortened by environment, and a fake chat adapter that reports itself connected. It checks: (1) v9.0.1 starts from `next`, promotes, and `current` moves; (2) v9.0.2 exits 1 at start, and the next start is v9.0.0, which reports not confirmed; (3) v9.0.3 never connects: it gives up, exits 75, and v9.0.0 runs; (4) `kill -9` of a trial before promotion runs v9.0.0 next; (5) `next` pointing at a missing folder: one exit 78, then `current` 30 s later; (6) a `launchctl kickstart -k` (a stand-in for a reboot) at each step lands on `current` or a fresh trial, never on a half state |

The launcher's text (paths as `fushi install` renders them):

```sh
app=/Users/owner/.fushi/app
slot=
if [ -L "$app/next" ]; then
  # One shot: renamed away before it is used, so a crash or a reboot can't use it twice.
  slot=$(readlink "$app/next") && mv -f "$app/next" "$app/next.used" || slot=
  [ -n "$slot" ] && echo "fushid-start: $(date -u +%Y-%m-%dT%H:%M:%SZ) trying next $slot" >&2
fi
if [ -z "$slot" ]; then
  slot=$(readlink "$app/current") || { echo "fushid-start: no current slot" >&2; exit 78; }
  echo "fushid-start: $(date -u +%Y-%m-%dT%H:%M:%SZ) current $slot" >&2
fi
cd "$slot" || exit 78
exec /opt/homebrew/bin/node "$slot/src/daemon/main.ts"
```

### 2.8 Versions in status

`readCommit` (`src/daemon/commit.ts`) reads `.fushi-release.json` first and the git files second (a dev checkout). `daemon.status` adds `version` (the describe, or `dev <sha12>`), `trial` (true while on trial) and the registry's `schema` and `floor`. `fushi status` prints `fushid v0.3.0 (5d2e8a1) · schema 20, floor 19`; the controls card and `/fushi status` show the version too.

### 2.9 Interrupted turns resume

This is built once and shared by `/fushi upgrade`, `fushi restart`, a terminal deploy and any clean shutdown. It closes coordinator G10 and the open item "a deploy strands a running coding task".

| Event | Rows the turn holds | Counted toward the drop | Note on the next turn |
|---|---|---|---|
| clean shutdown (any reason, exit 0 or 75) | **stay taken**, marked `held_at_shutdown` (today `manager.ts:shutdown` resolves them `handled`) | no | the resume note |
| a job run's or a scheduled follow-up's turn at a clean shutdown | resolved `handled`: scheduled turns aren't redone (the scheduler's `stop` fails the run `shutdown`, as today) | — | — (the owner's line: "cut off by the upgrade; nothing was posted") |
| a stopped session's or a closed session's rows | as today: `handled` or dropped | — | — |
| crash restart (a trial's crash included) | back once | yes (`restarted`) | the resume note |
| second counted restart | **dropped**, per row, audit `inbound.dropped {queueId, sessionId, reason: crash_twice}` | — | DM: "I couldn't finish your 16:31 message to coding "split the router": FUSHI crashed twice while working on it. Resend it if it still matters." |

`releaseTakenAtStart` returns `{back, backShutdown, dropped}`. Shutdown-held rows come back `busy` with `restarted_by = shutdown`, and a crash sets `restarted = 1`. "Once" stays the crash-loop guard: only crashes count, as the coordinator decided.

**The resume note** (`restartNote`, `manager-intake.ts`) keeps what it says today about sends, and adds:
- why the turn stopped: "Your last turn was interrupted at 16:52 by an upgrade of FUSHI (v0.2.0 → v0.3.0); this turn continues it." (or "by a restart", or "by a crash"). It names an upgrade only when the restart was marked as one: the switch (chat or terminal) writes `restart: switch` into `state.json` before its shutdown, a trial giving up writes `restart: gave_up` ("a restart of FUSHI after v0.3.0 didn't confirm (back on v0.2.0)"), and the next start takes the mark once (`restartSeenAt`), so a later restart is a plain restart;
- what that turn ran, from fushid's own `transcript` table (`role: tool` entries since the turn's first row's `taken_at`), one line each: the step label (`describeToolCall`, already sanitised) and an outcome of `ok`, `failed (exit 1)` or `cut by the restart (no result)`. At most 20 lines, oldest first, then "+ N earlier";
- "Every process the turn started was killed. Check the state before repeating anything (git status, the files, whether a push, a send or an approval went through): don't redo what finished.";
- for a cancelled approval: "Your request to approve `git push origin fushi/fix-retry` was cancelled by the restart; it was not refused. Ask again if you still need it.";
- `RESTARTED_NOTE` as today (tool rules may have changed); after an upgrade, the closed `upgradeNote` (vA → vB) in its place, once per conversation (owner decision 2026-12-15, sessions walkthrough item 43).

A tool call with no result when the interrupt lands (`#onEvent` knows it from `t.toolUses`) is written to the transcript by `#interrupt`, as `cut: <step>`. The note doesn't read the runtime's session files: the coordinator rule stands.

### 2.10 Schema migrations and the floor

| Part | Rule |
|---|---|
| Additive (expand) | new tables; new columns that are nullable or have a default (old code's inserts name their columns, so they still work); new indexes; a CHECK list that only grows (SQLite needs a table rebuild for that, which is allowed when the columns and their meaning are unchanged); a new value in an enum column only when the previous release tolerates rows with it (it skips or ignores them), otherwise it's a contract. Old code reads by column name (`SELECT *` mapped by name), so it ignores what it doesn't know |
| Destructive (contract) | a drop, a rename, a narrowed CHECK, or a changed meaning. Split across releases: release N adds the new shape (expand) and stops using the old one; release N+1 removes it (contract). A contract migration is marked `kind: "contract"` with `floor: <N's schema>`, so release N can still run on N+1's registry |
| The floor | `schema_compat (floor INTEGER NOT NULL)`, one row, created by migration 19 (v0.2.0) with floor 18. An expand leaves it alone; a contract raises it in the same transaction as its migration |
| Opening | `migrate` (`db.ts`): `user_version` ≤ latest: migrate as today (after the backup). Above latest: read `floor`. If floor ≤ latest, it runs on the registry without migrating ("registry schema 21 is newer than this fushid's 20; running on it, floor 19"). Otherwise it refuses: "this registry needs fushid ≥ v0.5.0 (schema floor 22); to go back further, restore a backup at the terminal". The current refusal's advice to move the registry aside and "create a fresh one" goes (G11) |
| `--check --json` | opens the registry read-only: `{registry, code, floor, new: [{version, name, kind}], canRun}` |
| The test | `test/schema-compat.test.ts`, run on every migration list. (1) Statically, for each migration not marked contract, the schema before and after (`sqlite_schema` and `pragma_table_info` on a fresh database): every table and column survives with its type; CHECK lists only grow; new columns are nullable or defaulted. (2) Old code on the new schema: the previous release's code (its `src/` and `protocol/` from its tag) opens a registry migrated by this code and seeded with this code's new rows, reads it, and writes it through its own registry functions and approvals store (inbound rows taken, held at a shutdown, finished and released at a start; card tokens issued, bound and used; an outbox send claimed and marked sent; approvals approved and cancelled as leftovers); this code then reads those rows back. (3) A contract migration must raise the floor, and the floor never exceeds the previous release's schema |
| Going back (Q2 decided) | to any version whose schema is at least the live registry's floor: from chat, an ordinary upgrade (journey h), no restore. Below the floor, or to a release from before floors (`v0.1.0`): terminal only, `deploy-live.sh --restore <backup> <tag>`, which names the backup's time and warns that everything since is lost, then asks "y/N" |
| The first compatible release | v0.2.0 is the first release that writes and reads a floor. v0.1.0 refuses any `user_version` above 18, so once v0.2.0's migration 19 has run, v0.1.0 can't run here: **going back from v0.2.0 to v0.1.0 needs a restore**. For the same reason v0.2.0 can't be tried before commit from v0.1.0 (v0.1.0 has no launcher or trial, and couldn't take over again after migration 19): it goes live from the terminal with today's script, whose failed-start path restores the backup. From v0.2.0 on, every upgrade is try-before-commit |
| Today's migrations | migrations 1–18 include table rebuilds (`DROP TABLE` and `RENAME` for `own_messages`, `card_tokens`, `jobs`) and `DROP COLUMN` on `stickers`. These are history; the rule applies from migration 19 on |

### 2.11 Audit

`upgrade.requested {to?}`, `upgrade.prepared {to, schemaFrom, schemaTo, floor, ms}`, `upgrade.refused {step, reason}`, `upgrade.drain {mode}`, `upgrade.asked {running}`, `upgrade.kept_waiting`, `upgrade.cancelled {by: owner|stop|restart|expired|unanswered}`, `upgrade.switch {mode, interrupted}`, `upgrade.trial {pid}`, `upgrade.promoted {downMs}`, `upgrade.result {outcome, reason}`, `daemon.started {slot, trial, via: next|current}`, `registry.backup {file, from, to}`, `release.tag_moved {tag, was, now}`, `inbound.requeued_shutdown {count}`, `inbound.dropped {…}`. Numbers, tags and commits only; never message text.

## 3. Defaults

| # | Point | Default |
|---|---|---|
| 1 | Default button | [Upgrade when idle] |
| 2 | Drain deadline | 15 min after the tap, then asked again every 15 min; never interrupted without a tap; 2 h unanswered cancels (Q4 decided) |
| 3 | Coding turns during the drain | new ones wait; running ones finish (**Q3**) |
| 4 | Job runs during the drain | wait; after the restart the newest missed slot runs under the 6 h rule (built-in jobs however late) |
| 5 | Idle test | at every turn end, background task end, and every 5 s |
| 6 | Trial | promote after 60 s of awake time connected; give up after 3 min of awake time |
| 7 | Scan of GitHub | at each `/fushi upgrade`, hourly (for `/fushi status`), at `fushi releases fetch` and at each terminal deploy; 20 s per request; two requests when nothing is new (the tag and release lists) |
| 8 | New-version notice | none: `/fushi status` only; no automatic upgrades |
| 9 | Which repo | `upgrade.github` in `config.yaml`, read live, default the upstream (`src/core/upgrade/upstream.ts`); `upgrade.repo` (the old clone source) is still accepted and unused, and `/fushi upgrade` and the deploy script say so in one line |
| 10 | Card expiry | 24 h (the slot is kept for the retention) |
| 11 | Retention | 3 slots (never `current`, `next` or the previous); 10 backups; 20 upgrade folders with their logs; kept downloads: the live, previous and newest release's (and the one just downloaded) |
| 12 | Resume note | at most 20 tool lines, step labels only |
| 13 | Commit subjects on the card | at most 15, `--no-merges` |
| 14 | CI | not checked by fushid |
| 15 | Who | the owner, in the DM only |
| 16 | Terminal deploys | tags only, from GitHub, like chat (Q1 decided); refused while an upgrade is open or `next` exists |

## 4. Build list

Rollout order matters: v0.1.0 has none of this, so v0.2.0 is deployed once from the terminal with today's script, followed by `fushi install` to write the launcher.

- [x] `tools/release.sh` (§2.1), with the schema and floor in the tag message; `test/release.test.ts`: a temp repo whose `main` ends in a PR merge, a fake `gh` (HEAD not from a PR; the PR's CI missing, running, failed or on an older base; a run without a passing `mac` job; a dirty tree, not on `main`, an existing tag: each refused; the Release's command and notes, a `#N` dropped when this repo has no such PR or its PR #N is another merge, and a failing `release create` that leaves the tag), and a fake `pnpm` that never runs
- [x] The Release gate (§2.1, §2.3 rule 6): the scan reads `GET /repos/R/releases`; `withdrawn` and `unreleased` refusals for every path (chat, pin, going back, `tools/github-release.ts`, offline from the last scan); `tools/release.sh` creates the Release as a pre-release, runs the install check (`get --allow-prerelease`, the paths against `git ls-tree`), then publishes; `test/upgrade-github.test.ts`, `test/deploy-github.test.ts`, `test/release.test.ts` (the fake `gh` making the Releases a `FakeGitHub` serves: the check passing, an archive missing files, a 415, a missing Release, a failing publish)
- [x] Registry floor (§2.10): migration 19 with `schema_compat`; `kind` and `floor` on `Migration`; `migrate` runs on a newer registry at or above the floor and refuses below it with the restore hint; the pre-migration backup in `openRegistry`; `test/schema-compat.test.ts`
- [x] The launcher in `src/cli/launchd.ts` (`ProgramArguments`, `WorkingDirectory`) and `fushi install`/`fushi doctor`; `test/install.test.ts` renders and runs it with a fake `next`, a missing slot and no `next`
- [x] The trial in `src/daemon/`: trial detection, the promotion (atomic `current`), giving up with exit 75, `daemon.shutdown {restart}`, exit 75 in `shutdown.ts`; `daemon.status` `version`, `trial`, `schema`, `floor`
- [x] `tools/deploy-live.sh`: `prepare` (slots from GitHub's tarball since 2026-11-18, `.fushi-release.json`, the `engines` and disk checks, the online deps retry), the terminal one-shot with `next` (console or `kickstart`), `--restore`, `rm -rf` pruning; the old swap, health wait and rollback removed; `test/deploy.test.ts` rewritten
- [x] `fushid --check --json`: config plus the registry schema read-only (`canRun`)
- [x] `src/daemon/commit.ts`: the release file first; `fushi status`, `fushi doctor` (an unreported upgrade, a leftover `next`, `current` missing)
- [x] Releases: the scan of GitHub (§2.3), `release_tags`, the installable check with the schema rule, commit subjects; tests for a moved tag, a lightweight tag, a tag not on `main`, and a floor above live
- [x] GitHub downloads (owner, 2026-11-18): `src/core/upgrade/{github,cache,download}.ts`, `tools/github-release.ts` (refresh, resolve, get) called by `deploy-live.sh`; `upgrade.github`; the hosts, redirect refusal, timeouts and size caps; kept downloads with their sha256; the path-escape check; the offline card (journey l 2′); `Clones.fetchTags` and `upgrade.repo` gone; `test/upgrade-github.test.ts` and `test/deploy.test.ts` against a fake GitHub on `node:http`, one of them with no git on `PATH`
- [x] `src/core/upgrade/`: the record, the card and the question card, the drain and the 2 h cap, the switch (`next`, `switching`, restart), the reports at start
- [x] The start hold: `SessionManager.setStartHold` (never interrupts), `starter.#waitReason`, the scheduler's tick waiting on held job runs; release paths
- [x] Resume (§2.9): `manager.ts:shutdown` keeps rows taken; `releaseTakenAtStart` tells shutdown from crash and resolves scheduled rows; per-row drop audit and DM line; the cut call in `#interrupt`; `restartNote` gains the tool list and the approval line; `denyLeftovers` resolves `cancelled`. The coordinator's property test covers a clean restart
- [x] Commands: `/fushi upgrade [vX.Y.Z|cancel]`, `/fushi status`, help lines; card purpose `upgrade` (registry and the Lark card parser)
- [x] Migration 19 (with the floor): `upgrades`, `release_tags`, inbound `held_at_shutdown` and `restarted_by`, approval status `cancelled` if missing, card purpose `upgrade`, all additive
- [x] `test/upgrade-launchd.test.ts` (§2.7), run on the Mac before the first chat upgrade (written and gated by `FUSHI_LIVE_LAUNCHD=1`; not run yet: the owner runs it)
- [x] `docs/runbook.md` "Release", "Upgrade" and "Restore"; `docs/m0/tasks.md` row
- [ ] Live: CI's workflow merged to `main`; `tools/release.sh 0.2.0`; v0.2.0 deployed **from the terminal with today's script** (the live slot `6a97a73` predates all of this; a failed start restores the backup); `fushi install` (the launcher); then `tools/release.sh 0.2.1`, `/fushi upgrade` from the DM, and `/fushi upgrade v0.2.0` back

## 5. Gaps

| # | Found | Resolution |
|---|---|---|
| G1 | `tools/deploy-live.sh` step 2: `git -C "$repo" worktree add --detach "$slot"`, and pruning's `git -C "$repo" worktree remove`. Slots are worktrees of the **owner's dev checkout**; today's three slots in `~/.fushi/app` are registered there | Prepare takes the tag from FUSHI's clone; slots become plain exports (§2.7); the dev checkout is never a source (Q1) |
| G2 | `tools/deploy-live.sh` (whole): it runs as its caller's child, with no record but stdout and the exit code. A run started by fushid would die with fushid's job before its kickstart, leaving FUSHI down | not needed any more: `next`, exit 75 and launchd's `KeepAlive` restart fushid; the trial waits and reports (§2.7) |
| G3 | `src/core/workspace/clones.ts:#fetch` and the clone's config (`remote.origin.tagOpt --no-tags`, `--no-tags` on every fetch): FUSHI's clone has **no tags** (checked: `~/.fushi/repos/fushi` lists none) | the separate unforced tag fetch (§2.3); replaced on 2026-11-18 by the scan of GitHub |
| G4 | No release gate: nothing checks a tag, `main` or a test count; `.github/workflows/ci.yml` exists only on branch `ci/github-actions` (`3d1511e`), not on `main`, so `v0.1.0` had no CI run | `tools/release.sh`; merge the workflow |
| G5 | `src/core/sessions/manager.ts:shutdown` → `finishTaken(…, "handled")`: an upgrade loses every interrupted turn (coordinator G10) | keep taken (§2.9) |
| G6 | `src/core/registry/inbound.ts:releaseTakenAtStart` counts every restart (`restarted = 1` for all) and treats job-run rows like any other. `src/core/sessions/manager.ts:reconcileAtStart` audits only the counts | shutdown vs crash; scheduled rows resolved at shutdown; per-row drop audit and DM line |
| G7 | `src/core/sessions/manager.ts:setCodingHold` (the disk guard's hold) interrupts running coding turns | a separate start hold that only holds starts |
| G8 | `src/core/scheduler/scheduler.ts:#dueTimed` / `#runSlot` know only the stop flag, which skips a slot for good | a hold that leaves the slot due |
| G9 | `src/core/approvals/store.ts:denyLeftovers` resolves leftovers `denied` (reason `restart`): the model would read a refusal | `cancelled`, with the resume note's line |
| G10 | `src/core/sessions/manager.ts:#onEvent` writes a tool's transcript entry only with its result, and `#interrupt` writes just "interrupted: why": the call that was cut is lost | `#interrupt` records each call with no result |
| G11 | `src/core/registry/db.ts:migrate` refuses **any** `user_version` above `MIGRATIONS.length` and advises moving the registry aside to "create a fresh one", which loses everything. There is no floor, no record of a migration's kind, and `openRegistry` takes no backup before migrating. `src/daemon/config.ts:check` doesn't open the registry | the floor (§2.10); `--check --json` reports `canRun` |
| G12 | `src/core/registry/migrations.ts:MIGRATIONS` (18 entries on `main`): several are destructive (`DROP TABLE` with `RENAME` for `own_messages`, `card_tokens` and `jobs`; `DROP COLUMN` on `stickers`), and about a hundred enum columns use `CHECK (… IN (…))`, so adding a value means a table rebuild. Nothing tests that a migration is additive | the rule and `test/schema-compat.test.ts` from migration 19 on |
| G13 | `src/cli/launchd.ts`: `ProgramArguments` runs `node ~/.fushi/app/current/src/daemon/main.ts` directly, with `WorkingDirectory` `current`: there's no place to consume a `next` | the launcher (§2.7); `fushi install` again at rollout |
| G14 | `src/core/commands/index.ts:#dispatch` has no `status` (and no `upgrade`) | add both |
| G15 | `tools/deploy-live.sh` step 2: `pnpm install --offline` fails for a release that adds a package; there's no Node `engines` check | the online retry, the engines check |
| G16 | `src/daemon/commit.ts:readCommit` reads `.git` files; an exported slot has none; `package.json` says `0.0.0` | the release file (§2.8) |
| G17 | Live is slot `6a97a73`, untagged and older than `v0.1.0`; v0.1.0 has no launcher, no trial and no floor | v0.2.0 goes live from the terminal with today's script; going back from v0.2.0 to v0.1.0 needs a restore (§2.10) |
| G18 | `src/daemon/compose.ts`: `reconcileAtStart` runs before `scheduler.start`, and `scheduler.stop` fails runs without closing their sessions. With rows kept taken, a job run's rows would be redelivered as a new turn | resolve job-run and follow-up rows at shutdown (§2.9) |

## 6. Open questions for the owner

**Q1. Where does a terminal deploy take its code from?** *Decided (owner, 2026-11-17): "upgrade should always use tagged ver". Every deploy, chat or terminal, installs an annotated `vX.Y.Z` tag on `main`, built from FUSHI's own clone (a fetch first); since 2026-11-18 (owner), downloaded from GitHub instead, with no git on the upgrade path. No dev-checkout source and no untagged hotfix (`FUSHI_DEPLOY_ANY` is dropped): an urgent fix is a patch release through `tools/release.sh`.*

**Q2. Going back across a schema migration.** *Decided (owner, 2026-11-17): migrations are additive, and the registry records a floor (§2.10). Going back to any version at or above the live schema's floor works from chat, with no restore. Below the floor (across a contract step), or to `v0.1.0`, which predates floors, it's terminal only: `deploy-live.sh --restore <backup> <tag>`, with a warning of what is lost. A destructive change is split into an expand release and a later contract release, so the previous version can always run.*

**Q3. During a drain, do new turns of existing coding sessions wait?** *Decided (owner, 2026-11-17): yes. They wait (a line in the DM says so, with [Upgrade now]); turns already running finish. DM and group conversation is never held.*

**Q4. What happens when nobody answers the deadline question?** *Decided (owner, 2026-11-17): a cap. Asked again every 15 minutes, never interrupting without a tap; after 2 hours unanswered the upgrade cancels itself and releases the hold, with a line in the DM saying so (the prepared slot stays for a later `/fushi upgrade`).*

**Q5. What if the new version crashes, refuses to start, or the Mac restarts mid-upgrade?** *Decided (owner, 2026-11-17): try before commit. The switch writes a one-shot `next` and restarts. The launcher consumes `next` at the next start; the new version makes itself `current` only after about a minute of good health. Any failure before that leaves the next start on `current`, the old version, untouched, and that version tells the owner "vX didn't confirm; still on vY" with the log path. No rollback logic, no "once" flag, no restore at boot.*

## 7. Design changes (next docs pass on `design.html`)

1. §15: releases and tags; `/fushi upgrade` with the drain; slots from GitHub's tarball of the release (no git on the upgrade path); `next`, the launcher, the trial and the promotion; exit 75.
2. §15 Clean shutdown: a turn's rows stay taken and resume after the start, uncounted (with coordinator §2.8).
3. §3 (registry): additive migrations, the floor, the pre-migration backup, the expand and contract rule.
4. §16: `/fushi upgrade`, `/fushi status`; `daemon.status` `version`, `trial`, `schema`, `floor`; `daemon.shutdown {reason, restart}`.
5. Launchagent: the plist's launcher replaces `node …/current/src/daemon/main.ts`; journey d becomes prepare, `next`, restart and trial; the rollback and the restore-on-failure go (kept once, for v0.2.0's own deploy).
6. Decision log: release and upgrade, try before commit, schema floor (owner, 2026-11-17).
