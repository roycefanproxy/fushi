# LaunchAgent walkthrough

Status: **T16 built offline (2026-11-15)**, per this walkthrough and the owner's decisions of 2026-11-15 (section 4). Nothing is installed on the Mac yet: the owner approves `fushi install` (tasks.md, Needs the owner). Parts owned by other tasks are marked with their task (T2 console, T7 sessions, T9 outbox, T13 scheduler, T15 `fushi`, T18 owner commands).

Sources: design §14 (Stopping, Kill switch, If `fushid` itself is stuck), §15 (Where it runs, Clean shutdown, Restart behaviour); task T16 and its owner row in `docs/m0/tasks.md`; the [console walkthrough](console.md) (journeys g, h, i); code `src/daemon/{main,lifecycle,compose,status,shutdown,logs}.ts`, `src/cli/{main,commands,launchd,install}.ts`, `src/core/process/{spawn,shellenv}.ts`, `src/core/sessions/{env,profiles}.ts`, `tools/deploy-live.sh`; the installation's deployment notes (gitignored).

**How it ran before T16.** `fushid` was started by hand as `env -u <bot secrets> node src/daemon/main.ts` from a clean detached checkout in the home folder; a laptop restart left it down. A deploy was: stop, `sqlite3 .backup` of the registry, move the checkout, `pnpm install --frozen-lockfile --offline`, start, wait for `adapter lark: connected`. `fushi` was not on PATH. The runtime home was `~/fushi/`.

**Owner rule.** Config changes are picked up live, never by a restart. A restart is only for new code (a deploy) or a crash.

| Component | Meaning |
|---|---|
| Plist | `src/cli/launchd.ts`: renders the LaunchAgent plist and the shim; reads `launchctl print` |
| Installer | `src/cli/install.ts`: `fushi install` / `fushi uninstall` and the one-time move of `~/fushi` to `~/.fushi` (local only: they work while `fushid` is down) |
| Shutdown | `src/daemon/shutdown.ts`: the ordered clean shutdown with its hard deadline; `daemon.shutdown`, SIGTERM, SIGINT |
| Deploy | `tools/deploy-live.sh <commit>`: backup, slot, deps, check, switch, kickstart, wait, roll back |
| Logs | `src/daemon/logs.ts`: copy-truncate rotation of the files launchd writes |
| ShellEnv | `src/core/process/shellenv.ts`: the owner's login-shell environment, captured, filtered, re-captured live |
| launchd | the per-user `gui/$UID` domain; label `fushi.fushid.<persona>` |

---

## 1. Journeys

### a. First install (from a hand-run `fushid` in `~/fushi`)

| # | Actor | Action | Component | State change | Owner sees |
|---|---|---|---|---|---|
| 1 | owner | `tools/deploy-live.sh <commit>` from a dev checkout | Deploy | slot `~/.fushi/app/<sha12>/` (detached worktree), deps installed offline, `fushid --check` passes, `current` → it; not installed, so nothing restarts | "slot ready; run fushi install" |
| 2 | owner | `node ~/.fushi/app/current/src/cli/main.ts install` | Installer | `~/fushi` exists; `~/.fushi` holds only `app/` | — |
| 3 | Installer | any fushid besides launchd's own: one answering on `~/fushi/run/fushid.sock` or `~/.fushi/run/fushid.sock` (an older one whose `daemon.status` this version can't read counts), or a FUSHI `daemon/main` process in `ps` (its checkout's package.json checked) | — | refuses unless `--take-over`, which sends `daemon.shutdown` (SIGTERM to one without it), waits until its process and socket are gone, and refuses after 25 s; nothing moved or loaded before that | "fushid runs outside launchd: pid 55119 (~/github/fushi-live). Stop it (Ctrl+C), or pass --take-over…" |
| 4 | Installer | move | — | every entry of `~/fushi` renamed into `~/.fushi` (same disk), an existing entry never overwritten (refuses before moving anything); the registry checked to open; `~/fushi` removed once empty; config files naming `~/fushi/` listed | "Moved ~/fushi to ~/.fushi: personas, registry, secrets, claude… Idle sessions start fresh." |
| 5 | Installer | plist rendered | Plist | shown in full | the plist, "Write it and load it? [y/N]" |
| 6 | Installer | write, lint, load | — | `~/Library/LaunchAgents/<label>.plist` (atomic, 0644), `plutil -lint`; a changed plist: `launchctl bootout`, then wait until `launchctl print` no longer finds the job (a bootstrap during the teardown fails with 5: Input/output error); `enable`, `launchctl bootstrap gui/$UID` (retried 5 times; a final failure says the job is not loaded and how to load it); shim `~/.local/bin/fushi` (0755) | — |
| 7 | Installer | `~/.local/bin` not on PATH | — | — | the line for the owner's shell, e.g. `fish_add_path ~/.local/bin` |
| 8 | launchd | `RunAtLoad` | fushid | start (stale socket removed, flags from the registry) | — |
| 9 | Installer | polls `daemon.status` ≤ 60 s | — | — | "Installed: fushid 0.0.0 bda23be, pid 5012, running" |
| 10 | owner | `fushi install` again | Installer | same plist, loaded, same shim: no change | "Already installed." |

### b. Crash, reboot, login

| # | Event | launchd | fushid |
|---|---|---|---|
| 1 | uncaught error, OOM, `kill -9` | non-zero exit → restart after `ThrottleInterval` (30 s) | console journey h: turns cut off, stop flag, approvals, inbound queue read back; the history read lists what arrived while down |
| 2 | Mac restarts, owner logs in | loads the agent (`RunAtLoad`) | as 1. Nothing runs before login (FileVault, keychain) |
| 3 | start refused (bad config, loose secrets file, registry error) | exit 78 → retried every 30 s | one log line per try; one macOS notification an hour: "FUSHI can't start. Run: fushi doctor"; the fix is picked up by the next try, no owner action |

### c. Clean shutdown

| # | Actor | Action | Component | State change | Events / owner sees |
|---|---|---|---|---|---|
| 1 | owner | `fushi shutdown` → `daemon.shutdown {} k=K1`; or `launchctl bootout gui/$UID/<label>` (SIGTERM); or Ctrl+C by hand | Shutdown | deadline = now + 15 s | `← {deadline}` before anything stops |
| 2 | Shutdown | stop new work | intake, console, scheduler | owner commands closed; new console requests `unavailable` (`daemon.status` still answers); scheduler stopped (runs end `shutdown`; missed slots catch up once, T13) | `daemon.status {state: shutting_down}` to every client |
| 3 | Shutdown | end running work | Sessions (T7) | interrupts, tool process groups killed, each card and SDK session ID saved (≤ 10 s of the 15) | — |
| 4 | Shutdown | keep replies | Outbox (T9) | unsent rows stay `pending`; the next start sends those under an hour old, same idempotency keys | — |
| 5 | Shutdown | controls card, then chat | card, adapter | card edited "Down", then the Lark connection closed and the socket removed | controls card: Down (shutdown at 14:05) |
| 6 | Shutdown | close | Registry | audit `daemon.shutdown` `by owner` (or `by signal`), registry closed | exit 0 → launchd leaves it down |
| 6′ | alt | deadline passes | Shutdown | logs the step it was in and the ones not run | exit 70 → launchd restarts it |
| 7 | owner | `fushi restart` | CLI | shutdown, wait for the exit, `launchctl kickstart`, wait for the new `startedAt` | back up; a stopped FUSHI comes back stopped |

A second SIGINT or SIGTERM during a shutdown exits 130 at once (the hand-run escape hatch); launchd restarts it.

### d. Deploy under launchd

| # | Step | On failure |
|---|---|---|
| 1 | `deploy-live.sh <commit>`: the commit resolves and is reachable from `main` (`FUSHI_DEPLOY_ANY=1` skips that); the slot `current` points to is recorded | abort, nothing touched |
| 2 | `git worktree add --detach ~/.fushi/app/<sha12> <sha>`; `pnpm install --frozen-lockfile --offline`; `node src/daemon/main.ts --check` against the live config | abort; the running fushid untouched |
| 3 | not installed: `current` → the slot, "run fushi install", exit 0 | — |
| 4 | record the pid (`fushi status --json`); `fushi shutdown` (waits for the exit) | console down → `launchctl kill SIGTERM`, logged |
| 5 | `sqlite3 <registry> ".backup ~/.fushi/backups/<ts>-<oldsha>.sqlite"`, its `user_version` recorded | `kickstart` the old slot, exit 1 |
| 6 | `current` → the new slot (atomic rename of a new symlink); `launchctl kickstart gui/$UID/<label>` | — |
| 7 | wait ≤ 60 s for `daemon.status` with the new `commit`, a new `pid`, every adapter connected (or a `limited` start) | roll back: shutdown, `current` → old slot, the backup restored only when `user_version` changed, `kickstart`, wait for the old commit; exit 1 naming the step |
| 8 | prune: keep 3 slots (current and previous always), 10 backups | — |

### e. Sleep and wake

The Mac sleeps as usual (Q5): nothing keeps it awake. On wake Lark reconnects in ~5 s (built), the scheduler and the MR watch catch up (T12, T13), approvals sweep by wall clock (T10), and messages sent meanwhile are read back by the history read.

### f. The owner's shell environment (Q7)

| # | Event | ShellEnv | Sessions get |
|---|---|---|---|
| 1 | start | runs the login shell once through the spawn helper (`$SHELL`, or `process.shell` in `config.yaml`: zsh and bash `-l -i -c`, fish `-l -c`; 15 s timeout; `env -0` between two markers) | — |
| 2 | captured | filtered by name and by value (section 2) | owner: the filtered set; coding: its allowlist of it; group: nothing from the shell |
| 3 | `~/.zshrc` (or `.zprofile`, `.zshenv`, `.zlogin`, `.bashrc`, `.bash_profile`, `.profile`, `~/.config/fish/**`) changes | stamps checked every minute; captured again | each session's next process start |
| 4 | `process.env.include`/`exclude` or `process.path` edited | read live, no new capture; `process.shell` edited: captured again | next process start |
| 5 | capture fails (timeout, no markers) | the last good set stays; the owner is told once (until a capture works) | unchanged; before any good capture, fushid's own environment minus secrets |
| 6 | owner | `fushi env` or `/fushi env` | names only, never values: what each profile gets and what was dropped, with the reason |

### g. `fushi status` and `fushi doctor`

`fushi status` adds `launchd: fushi.fushid.fushi loaded · pid 5012 · last exit 0` and the commit and supervisor from `daemon.status`. While fushid is down it prints the launchd line (`not running · last exit 70 (deadline missed)`; a non-zero code carries its meaning, `75 (restart)` after an upgrade's switch) and exits 3. `fushi doctor` adds: a second fushid process besides launchd's (fail), the LaunchAgent installed and matching what `fushi install` would write (warn), `~/.local/bin` on PATH (warn), `current` resolving to a slot (fail when installed), the last exit with its meaning: 75 is a restart someone asked for (an upgrade's switch, a trial giving up, `fushi shutdown --restart`) and is ok; 70, 78, 130 and a crash warn.

### h. Uninstall

`fushi uninstall` shows what it removes, asks, then `launchctl bootout` (a clean shutdown via SIGTERM), removes the plist and the shim (only when it carries FUSHI's marker line). It keeps `~/.fushi/` (registry, slots, logs, backups). Run twice: "Not installed."

---

## 2. Contract

| Part | Rule |
|---|---|
| Runtime home | `~/.fushi/` (`FUSHI_HOME` overrides); code in `~/.fushi/app/<sha12>/`, `current` the live slot; logs `~/.fushi/logs/`, backups `~/.fushi/backups/` |
| `daemon.shutdown` | params `{}`, idempotency key; result `{deadline}` sent before the shutdown begins; the same key after the restart returns the stored result and shuts nothing down |
| `daemon.env` | names only: the shell, when captured, the last error, the names each profile gets, the dropped names with their reason |
| DaemonState | adds `shutting_down` (first match); `DaemonStatus` adds `pid`, `supervisor` (`launchd` when `XPC_SERVICE_NAME` is a FUSHI label, else `manual`) and `commit` (the checkout's HEAD) |
| Exit codes | 0 clean; 70 deadline missed; 75 restart asked for (upgrade walkthrough §2.7); 78 start refused (also the launcher's, for a missing slot); 130 second signal; anything else a crash. `exitMeaning` in `src/cli/launchd.ts` names each for `fushi status` and `fushi doctor` |
| Plist keys | `Label`; `ProgramArguments` = [node (the installer's `process.execPath`, `/opt/homebrew/bin/node`), `~/.fushi/app/current/src/daemon/main.ts`]; `WorkingDirectory` `~/.fushi/app/current`; `EnvironmentVariables` = `PATH` `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`, `LANG` `en_US.UTF-8` (and `FUSHI_HOME` only when the installer ran with one); `RunAtLoad` true; `KeepAlive` `{SuccessfulExit: false}`; `ThrottleInterval` 30; `ExitTimeOut` 20; `StandardOutPath`/`StandardErrorPath` `~/.fushi/logs/fushid.{out,err}.log`; `Umask` 63 (077); `ProcessType` `Standard`; `LimitLoadToSessionType` `Aqua` |
| Never in the plist | secrets, persona config, anything the owner tunes: those live in `~/.fushi/` and are read live |
| Shell env, names dropped | any case: `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*PASSWD*`, `*_KEY`, `*APIKEY*`, `*CREDENTIAL*`, `*COOKIE*`, `*SESSION*`, `AWS_*`, the Lark SDK's credential variables (`LARK_APP_*` and its other prefix), `FUSHI_SECRET_*`, FUSHI's own secret names; shell internals `PWD`, `OLDPWD`, `SHLVL`, `_` |
| Shell env, values dropped | a JWT, `Bearer …`, a PEM block, credentials in a URL (`scheme://user:pass@`), a long random string (≥ 32 characters of a token alphabet with letters and digits, ≥ 4 bits of entropy per character; paths excluded), a FUSHI secret value |
| Overrides | `process.env.exclude` (names or `*` globs) always drops; `process.env.include` keeps a name the patterns would drop and adds it to the coding allowlist; neither ever passes a FUSHI secret or the Lark SDK's credential variables |
| Per profile | owner: the filtered set; coding: basics plus `SSH_AUTH_SOCK`, `SHELL`, `TERM`, `GO*`, `*PROXY`/`*_proxy`, `NO_PROXY`, `PNPM_HOME`, `JAVA_HOME`, `CARGO_HOME`, `RUSTUP_HOME`, `NVM_DIR` and `include`; group: fushid's own basics only. `PATH`: `process.path` when set, else the shell's, else fushid's |
| Installer | owner-run at the terminal only (`~/Library/LaunchAgents` and `~/.local/bin/fushi` are write-denied to sessions); shows the plist before writing; `--yes` skips the prompt, never the display |

## 3. Resolved defaults

| # | Point | Default | Reason |
|---|---|---|---|
| 1 | Label | `fushi.fushid.<persona>` | one agent per persona (§15) |
| 2 | Deadlines | 15 s for the whole shutdown, 10 s of it for sessions, inside `ExitTimeOut` 20 s | §15; launchd SIGKILLs after `ExitTimeOut` |
| 3 | Shutdown order | as §15, except the controls card is edited before the chat connection closes | the card edit needs the connection |
| 4 | Signals | SIGTERM and SIGINT start a clean shutdown; a second one exits 130; no SIGHUP reload | config is already live |
| 5 | Refused start | exit 78, retried every 30 s, one notification an hour | a fix is picked up with no owner step |
| 6 | Deploy restart | `fushi shutdown` then `kickstart`; `launchctl kill SIGTERM` only when the console doesn't answer | the clean path keeps replies and sessions |
| 7 | Retention | 3 app slots, 10 registry backups, 5 log generations of 10 MiB | bounded disk |
| 8 | After a shutdown | down until `fushi restart`, `launchctl kickstart` or the next login | §15: a clean exit stays down |

## 4. Owner decisions

| # | Question | Decision |
|---|---|---|
| Q1 | Where the live code and the runtime home live | **Decided (owner, 2026-11-15): changed.** The runtime home moves from `~/fushi` to `~/.fushi` (`FUSHI_HOME` still overrides). `fushi install` moves an existing `~/fushi` once: fushid stopped first, entries moved, never overwriting, verified, reported. Code in slots `~/.fushi/app/<sha>/` with a `current` symlink, deps installed before the stop, rollback a flip. Idle SDK sessions start fresh after the move (transcripts are keyed by folder); registry, memory and topics are unaffected |
| Q2 | `fushi deploy` or a script | **Decided (owner, 2026-11-15):** `tools/deploy-live.sh <commit>` (backup, slot, deps, kickstart, wait ≤ 60 s, roll back on failure) |
| Q3 | Where the shim goes | **Decided (owner, 2026-11-15):** `~/.local/bin/fushi`, a `/bin/sh` script (works from bash, zsh, fish), write-denied to sessions; `fushi install` prints the PATH line for the owner's shell only when it is missing |
| Q4 | Log rotation | **Decided (owner, 2026-11-15):** fushid rotates its own log files at 10 MiB, keeps 5, checked at start and every 10 min; `logs.maxMiB` and `logs.keep` in `config.yaml`, read live |
| Q5 | Stay awake on power | **Decided (owner, 2026-11-15): changed.** No stay-awake: no `caffeinate`, no setting. The Mac sleeps as usual; the reconnect handles wake |
| Q6 | Sessions' PATH | **Decided (owner, 2026-11-15):** plist PATH `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` for fushid; sessions' PATH from `process.path` in `config.yaml`, read live (unset: the shell's PATH) |
| Q7 | Sessions' environment under launchd | **Decided (owner, 2026-11-15): extended.** fushid captures the owner's login-shell environment (journey f), filters secrets by name and value, re-captures when the shell's config files change; owner sessions get the filtered set, coding sessions an allowlist, group sessions nothing; `process.env.include`/`exclude` override; `fushi env` and `/fushi env` list names only; a failed capture keeps the last good set and tells the owner once |
| Q8 | Registry on a failed deploy | **Decided (owner, 2026-11-15):** restored from the backup only when the new code changed the schema version |
| Q9 | Restart command | **Decided (owner, 2026-11-15): changed.** `fushi restart` (not `fushi shutdown --restart`) |
| — | Exit codes, `daemon.shutdown`, `shutting_down`, the status fields, the plist keys, the two departures from §15, the runbook | **Decided (owner, 2026-11-15):** as proposed |

## 5. Build list

| # | Item | T16 acceptance it serves | Test |
|---|---|---|---|
| 1 | `daemon.shutdown`, `daemon.env`, `shutting_down`, `pid`/`supervisor`/`commit` in `protocol/v1.ts`; `pnpm gen:protocol` | clean shutdown exits 0 | `test/protocol.test.ts`, `test/shutdown.test.ts` |
| 2 | `src/daemon/shutdown.ts`: steps in order, 15 s deadline, exit 0/70, second signal 130; `compose.ts` steps; `main.ts` signals and `process.exit` | clean exit stays down; a missed deadline exits non-zero and restarts | `test/shutdown.test.ts` (a hung step → 70 and the step named) |
| 3 | the console refuses requests while shutting down | stop new work | `test/shutdown.test.ts` |
| 4 | stop flag across a shutdown and start; outbox rows kept `pending` | after a shutdown while stopped, comes back stopped; no reply sent twice | `test/shutdown.test.ts` (compose, registry reopened) |
| 5 | `~/.fushi` default, `logsDir`, `appDir`, `backupsDir`; the moved-home hint at start | — (Q1) | `test/config.test.ts`, `test/install.test.ts` |
| 6 | plist and shim rendering; `fushi install`/`uninstall` (migration, take-over, prompt, lint, bootstrap, shim, PATH line, idempotent) | restarts after a crash and after login (`KeepAlive`, `RunAtLoad`) | `test/install.test.ts` with a fake `launchctl` in a temp HOME |
| 7 | exit 78 on a refused start; hourly notification | crash restarts | `test/install.test.ts` (exit code of `main.ts` with a bad home) |
| 8 | `src/daemon/logs.ts`, `logs` config, live | — (Q4) | `test/logs.test.ts` |
| 9 | `src/core/process/shellenv.ts`; sessions' env per profile; `process.*` config; `daemon.env`; `fushi env`; `/fushi env` | — (Q6, Q7) | `test/shellenv.test.ts` |
| 10 | `fushi shutdown`, `fushi restart`, launchd line in `fushi status`, doctor checks, help | — | `test/install.test.ts` |
| 11 | `tools/deploy-live.sh` | — (deploys) | `test/deploy*.test.ts` (the world in `test/support/deploy-world.ts`): fake `launchctl`, `node` and `pnpm` in a temp repo and home, real `sqlite3`: success, rollback with and without a schema change |
| 12 | `~/.local/bin/fushi` on the floor's write-deny | — (Q3) | `test/fspaths.test.ts` |
| 13 | `docs/runbook.md` | runbook items in T16 | read-through |
| 14 | Live (owner, on the Mac): the runbook's "First install" and the checklist in tasks.md | all | checklist |

## 6. Design changes

1. §15 On the Mac: the runtime home is `~/.fushi/`; the code runs from `~/.fushi/app/current` (slots) under the runtime home's write-deny; the plist keys of section 2; logs and their rotation. No stay-awake.
2. §15 Clean shutdown: the controls card edited before the chat connection closes; exit codes 70 and 78; the second signal.
3. §16 Console protocol: `daemon.shutdown`, `daemon.env`; `shutting_down`; `pid`, `supervisor`, `commit` in `daemon.status`.
4. §9 floor: the `fushi` shim write-denied.
5. §10 Profiles: session environments from the owner's login shell, filtered (section 2), live.
6. Deployment targets: the deploy flow (journey d).

Not yet applied to `docs/design/design.html` (it needs its render check and republish); `~/fushi` there reads `~/.fushi` from T16 on.
