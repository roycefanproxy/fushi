# `fushi` command walkthrough

Status: **T15 built offline (2026-11-14)**, per this walkthrough; Q1–Q3 decided by the owner (2026-11-13, section 4); its live checks are the last item of section 5. It made T15 (the `fushi` terminal command) complete before code: journeys first, then the command contract, the defaults, the gaps and open questions, the build list mapped to T15's acceptance, and the design changes. What exists: `fushi --version` and a `doctor` with the secrets check only (`src/cli/{main,doctor}.ts`, bin `fushi` → `dist/src/cli/main.js`); no protocol client. The protocol side is in the [console](console.md) walkthrough and [`docs/protocol/v1.md`](../../protocol/v1.md), and is not repeated here. Parts owned by other tasks are marked with their task (T13 jobs, T14 packs in `fushi status`, T16 `fushi shutdown` and the runbook, T18 the DM commands).

Sources: design §15 Secrets & signing, §16 Owner app (Owner commands, Console protocol); tasks T2, T3, T15, T16, T18; the [console](console.md) (journeys a, b, d, f, g, h, i), [owner commands](owner-commands.md) (§2.1, journeys b, c), [approvals](approvals.md) (journey e) and [knowledge](knowledge.md) (§2.2 status) walkthroughs; code `src/cli/{main,doctor}.ts`, `protocol/{v1,ndjson}.ts`, `src/core/protocol/{socket,server,handlers}.ts`, `src/daemon/console.ts`, `src/core/secrets/file.ts`, `src/core/config/load.ts` (`resolvePaths`), `src/core/approvals/notify.ts`.

**Notation.** `$` a line the owner types, `→` client to `fushid`, `←` back, `k=K1` the request's `idempotencyKey`, `#812` an event's `seq`. Times are the Mac's local time, as in the DM.

| Component | Meaning |
|---|---|
| CLI | the `fushi` command (`src/cli/`): argument parser, help, output |
| Client | the protocol client (new, `src/cli/client.ts`): connect, `hello`/`welcome`, requests, idempotency keys, reconnect and retry, subscriptions with `sinceSeq` |
| Doctor | `src/cli/doctor.ts`: the local permission checks, then the daemon checks over the socket |
| Conn | the server's connection handler (`src/core/protocol/server.ts`, built in T2) |
| Life | the lifecycle: limited start, adapters, the kill switch |
| Sess · Appr · Mem · Sched | the console ports: sessions (T7), approvals (T10), memory (T7), jobs (T13, not wired) |

---

## 1. Journeys

### a. First run: limited start, `doctor`, `secret set`

| # | Actor | Input | Component | On the wire | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | launchd | starts fushid, no secrets file | Life | — | `#1 daemon.status {state: limited, adapters: [{name: lark, connected: false, missingSecrets: [LARK_APP_SECRET]}]}` | — |
| 2 | owner | `$ fushi doctor` | Doctor: local stats, then Client | `→ hello`, `← welcome`, `→ daemon.status {}` (no key) | — | `warn secrets permissions: ~/.fushi/secrets/fushi.env doesn't exist yet (limited start)` / `ok   socket permissions: ~/.fushi/run is 700, fushid.sock is 600` / `ok   daemon reachable: fushid 0.1.0, protocol 1` / `warn daemon state: limited start: missing LARK_APP_SECRET. Run: fushi secret set LARK_APP_SECRET`; exit 0 |
| 3 | owner | `$ fushi secret set LARK_APP_SECRET` | CLI: stdin is a terminal → echo off | `→ events.subscribe {topics: [daemon]}` | — | `Value for LARK_APP_SECRET (typing is hidden):` and nothing as it's typed |
| 4 | owner | pastes, Enter | CLI: one line, surrounding spaces and the newline trimmed, checked against the protocol's value pattern | `→ secrets.set {name, value} k=K1` | — | — |
| 5 | fushid | writes `~/.fushi/secrets/fushi.env` (folder 0700, file 0600, atomic) | Conn → `writeSecret`; audit without the value | `← {name: LARK_APP_SECRET, updatedAt}` before the adapter starts | — | `Stored LARK_APP_SECRET at 09:14. Starting lark…` |
| 6 | Life | adapter connects | Life | — | `#2 daemon.status {state: running, adapters: [{connected: true}]}` | `lark connected.`; exit 0 |
| 6′ | alt | wrong secret | Life | — | `daemon.status {state: adapter_disconnected, adapters: [{connected: false, error: "auth failed"}]}` | `lark failed: auth failed. Run fushi secret set LARK_APP_SECRET again.`; exit 1 |
| 6″ | alt | no event within 30 s | CLI | — | — | `lark is still starting: see fushi status.`; exit 0 |
| 3′ | alt | `$ fushi secret set LARK_APP_SECRET s3cret` | CLI: an extra argument | nothing sent | — | `The value is read from the terminal, never an argument: it would stay in your shell history. Nothing was stored.`; exit 2 |
| 3″ | alt | `$ pbpaste \| fushi secret set LARK_APP_SECRET` | CLI: stdin not a terminal → one line read (Q1, decided) | as 4 | as 6 | as 5–6 |
| 3‴ | alt | Ctrl+C at the prompt, or an empty line | CLI | nothing sent | — | `Nothing was stored.`; exit 1 |
| 3⁗ | alt | `$ fushi secret set` | Client → `daemon.status` | — | — | `usage: fushi secret set <NAME>` / `Missing now: LARK_APP_SECRET`; exit 2 |
| 2′ | alt | fushid isn't running | Client: `ENOENT` on the socket | — | — | `FAIL daemon reachable: fushid isn't running (no socket at ~/.fushi/run/fushid.sock)`; exit 1; any other command: `fushid isn't running…`, exit 3 |

### b. Status

| # | Actor | Input | On the wire | Owner sees |
|---|---|---|---|---|
| 1 | owner | `$ fushi status` | `→ daemon.status {}` | `fushid 0.1.0 · persona fushi · up since 09:02 · protocol 1` / `Running` / `lark: connected` / `Sessions: 3 active, 1 stopped` / `Waiting for you: 1 approval (fushi approvals)` / `Away list: 5 messages: pick them in the DM` / `Packs: git 0.1.0, knowledge 0.1.0, acme 2.3.0` (T14) |
| 1′ | alt | while stopped | as 1 | `Stopped since 14:05 by you in our DM (fushi start to start)` in place of `Running` |
| 1″ | alt | `$ fushi status --json` | as 1 | the `DaemonStatus` object as one JSON line |

### c. Sessions

| # | Actor | Input | Component | On the wire | Owner sees |
|---|---|---|---|---|---|
| 1 | owner | `$ fushi sessions` (or `sessions list`) | Client: pages through `nextCursor` (at most 500), closed ones left out | `→ sessions.list {limit: 100}` | one line each, newest first, ID · chat name · state · label: `s-7f3a  "Payments oncall"  working           ALR-88123 triage` / `s-51aa  our DM             waiting for you   checkout retries` / `s-9d10  "Checkout team"    warm              checkout deploy` / `s-0c2e  "Checkout team"    stopped           deploy question` |
| 1′ | alt | `--all`, `--profile group`, `--status stopped` | CLI → the protocol's filters | `→ sessions.list {…}` | the same lines; `--all` includes closed |
| 1″ | alt | `--chat checkout` (a unique part of a chat's name) or `--chat checkout-team` (its handle) | CLI: chat target (§2.2) via `chats.list` (G12) | `→ chats.list {}`, then `sessions.list {chatId}` | that chat's sessions |
| 1‴ | alt | `--chat pay` matching "Payments oncall" and "Payouts team" | CLI | `chats.list` only | terminal: `2 chats match "pay": 1. "Payments oncall" (payments-oncall) 2. "Payouts team" (payouts). Which one? [1-2]`; no terminal: the same list, then `Name one: fushi sessions --chat <handle>.`, exit 2 |
| 2 | owner | `$ fushi sessions show 7f3a` | CLI: session target (§2.2) | `→ sessions.show {sessionId: s-7f3a}` | the description first: `s-7f3a · "Payments oncall" (group) · working · ALR-88123 triage` / `Started 14:01 · 6 turns · topic T3` / `Goal: find why checkout-api 5xx rose in region A` (the session card's goal line) / `Last reply 14:03: "Error rate is 4.2%, all from one region; checking the deploy at 13:40…"` / `Waiting on: nothing` (or `approval a7: rm -rf ~/old-build`, or `2 queued messages`); then the last 50 entries oldest first, `(31 earlier entries)`, partial text in progress |
| 3 | owner | `$ fushi sessions show 7f3a --follow` | Client | subscribe `session:s-7f3a` first, then `sessions.show`, then events; reconnect with `sinceSeq` | as console journey a; Ctrl+C ends the follow, never the session (`Stopped following. The session keeps running.`) |
| 4 | owner | `$ fushi sessions stop 7f3a` | Client → Sess | `→ sessions.stop {sessionId} k=K2` | `Stopped: ALR-88123 triage in "Payments oncall". Interrupted 1 turn · killed 1 tool · dropped 1 reply. fushi sessions start 7f3a resumes it.` |
| 4′ | alt | `$ fushi sessions stop checkout` matching two labels | CLI | `sessions.list` only | terminal: `2 sessions match "checkout": 1. s-51aa checkout retries (our DM) 2. s-9d10 checkout deploy ("Checkout team"). Which one? [1-2]`, then as 4; no terminal: the list, then `Name one by its ID.`, exit 2 |
| 4‴ | alt | `$ fushi sessions stop refund retry` (words from a label) | CLI: every word in the label, any order | as 4 | as 4 |
| 4″ | alt | stopping a stopped session | Sess: no-op success | as 4 | `Already stopped: ALR-88123 triage.` |
| 5 | owner | `$ fushi sessions start 7f3a` | Client: `daemon.status` first | `→ sessions.start k=K3` | `Started: ALR-88123 triage.` |
| 5′ | alt | while FUSHI is stopped | CLI: `stopped` in `daemon.status` | nothing sent (G7) | `FUSHI is stopped: fushi start first. Sessions stopped one by one stay stopped.`; exit 1 |
| 6 | owner | `$ fushi sessions kill 0c2e` | CLI: asks `Kill s-0c2e (deploy question, "Checkout team")? It ends for good. [y/N]` | `→ sessions.kill k=K4` | `Killed: deploy question. Dropped 2 queued messages · blocked 1 send · denied 1 approval.` |
| 6′ | alt | `--yes`, or no terminal without `--yes` | CLI | sent / nothing sent | as 6 / `Refusing to kill without --yes when there's no terminal to ask.`, exit 2 |
| 7 | owner | an unknown ID | Conn `not_found` | — | `No session s-zzzz.`; exit 1 |

### d. Approvals

| # | Actor | Input | Component | On the wire | Owner sees |
|---|---|---|---|---|---|
| 1 | fushid | Lark is down; an approval waits | OsNotifier (T10) | — | macOS: "FUSHI — An approval is waiting for you. Run: fushi approvals" |
| 2 | owner | `$ fushi approvals` | Client | `→ approvals.list {status: pending}` | `a7  risky action · session s-51aa (checkout retries) · our DM · expires 11-14 09:00` / `  rm -rf ~/old-build` / `  files: delete outside the workspace` / `fushi approvals decide a7` |
| 3 | owner | `$ fushi approvals decide a7` | Client | `→ events.subscribe {topics: [approvals]}`, `→ approvals.list {approvalId: a7}` | the card's content: kind, who asked and where, why, expiry, the exact action (secrets masked by fushid), the risk reasons, the outside mark; `Approve, deny or cancel? [a/d/C]` |
| 4 | owner | `a` | Client: `actionHash` from step 3's result | `→ approvals.decide {approvalId: a7, actionHash, decision: approve} k=K5` | `Approved a7; running…` |
| 5 | fushid | the guard releases the held call | Appr → Sess | `#904 approval.ran {outcome: succeeded}` | `Done.` (waits ≤ 30 s, else `Still running: fushi sessions show 51aa`); the card is edited `✓ Approved` when Lark is back |
| 3′ | alt | `$ fushi approvals decide a7 deny` | Client | as 3, then decide with no prompt | the action, then `Denied a7.` |
| 4′ | alt | it was tapped in Lark meanwhile | Conn `conflict {reason: already_decided, status, via, decidedAt}` | — | `Already approved in chat at 14:05.`; exit 0 when that matches the choice, 1 otherwise |
| 4″ | alt | it expired | Conn `conflict already_decided {status: expired}` | — | `a7 expired at 09:00: no decision in 24 hours, so denied.`; exit 1 |
| 2′ | alt | nothing pending | — | as 2 | `Nothing is waiting for you.` |
| 2″ | alt | `$ fushi approvals --all` | — | `→ approvals.list {}` (paged) | every approval, newest first, with its outcome |

### e. The kill switch

| # | Actor | Input | Component | On the wire | Owner sees |
|---|---|---|---|---|---|
| 1 | owner | `$ fushi stop` | Client: `daemon.status`, then | `→ daemon.stop {} k=K6` | `Stopped at 14:05. Interrupted 2 turns · killed 1 tool · dropped 3 replies · cancelled 1 approval. New messages wait for you; no jobs run. fushi start to start.` |
| 2 | fushid | — | KS → OwnerDm (owner commands journey b.6) | `daemon.status {stopped: true, stoppedBy: console}` | DM: the stop confirmation card "… by the console" with [Start] |
| 1′ | alt | already stopped | CLI (from the status read) | `daemon.stop` (a no-op success) | `Already stopped since 14:05.` |
| 3 | owner | `$ fushi start` | Client | `→ daemon.start {} k=K7` | `Started at 14:20 (stopped 14:05–14:20). Nothing interrupted was resumed. 5 messages arrived while away: "Payments oncall" 3, "Checkout team" 1, our DM 1. Pick them in the DM.` |
| 4 | fushid | — | Cmd (T18) | — | DM: the card edited "✓ Started at 14:20"; the numbered away list |
| 3′ | alt | already running | CLI | `daemon.start` (a no-op success) | `Already running.` |

### f. Memory and jobs

| # | Input | On the wire | Owner sees |
|---|---|---|---|
| 1 | `$ fushi memory` (or `memory list [persona\|repo:<id>]`) | `→ memory.list {}` (paged) | `persona (12): oncall-handover · deploy-windows · …` / `repo:pay (3): …`, as the DM |
| 2 | `$ fushi memory show oncall-handover` | `→ memory.show {factId}` | the fact's title and text |
| 3 | `$ fushi memory forget oncall-handover` | `memory.show`, then `Forget "oncall-handover"? [y/N]`, then `→ memory.forget {scope: persona, factId} k=K8` | `Forgotten: oncall-handover ("Handover is at 10:00 …"). It can be undone from the registry diff.` |
| 4 | `$ fushi jobs`, `jobs pause\|resume\|delete <id>` | `→ jobs.*` | until T13 (`unavailable`): `Jobs arrive with the scheduler (T13).`, exit 1; then as console journey c |

### g. A dropped connection

| # | Actor | Input | Component | On the wire | Owner sees |
|---|---|---|---|---|---|
| 1 | owner | `$ fushi approvals decide a7 approve` | Client | `→ approvals.decide … k=K9` | — |
| 2 | — | the connection drops before the response (fushid restarted, or the Mac slept) | Client | EOF | — |
| 3 | Client | reconnects (0.2 s, doubling to 5 s, for up to 30 s): `hello`, the same subscriptions | Conn | `→ approvals.decide …` with the **same** `K9` | `(reconnecting…)` |
| 4 | fushid | case 1: the decision committed before the drop → the stored result; case 2: it didn't → it runs now | Conn, Reg | `← {approval: … approved}` | `Approved a7; running…`, once either way |
| 5 | — | fushid stays down past 30 s | Client | — | `Lost the connection to fushid; the request may or may not have been done. Check with fushi approvals.`; exit 3 |
| 6 | owner | runs the same command again later (a new key) | Conn `conflict already_decided` | — | `Already approved on the console at 14:05.`; exit 0 |

The same holds for every command that changes state: one key per run of the command, reused for its retries, never stored on disk.

### h. `doctor`

| # | Check | How | FAIL (exit 1) | warn |
|---|---|---|---|---|
| 1 | secrets permissions | local `lstat` of `~/.fushi/secrets/` and `fushi.env` (`checkSecretsPermissions`) | folder looser than 0700, file looser than 0600, a symlink, another owner | the file doesn't exist (a limited start) |
| 2 | socket permissions | local `lstat` of `~/.fushi/run/` and `fushid.sock` | folder looser than 0700 or not the owner's; socket looser than 0600 or not a socket | — |
| 3 | daemon reachable | connect, `hello` within 5 s | `ENOENT` (not running), `ECONNREFUSED` (a stale socket), no `welcome`, `version_unsupported` (both sides' versions printed) | — |
| 4 | daemon state | `daemon.status` | — | limited (names the missing secrets), stopped (by whom, since when, the away list), an adapter disconnected or failing, approvals pending, a pack refused (T14) |

Then one line: version, persona, `startedAt`, sessions (active, stopped), approvals pending, `headSeq`. Checks 3 and 4 run after a failure in 1 or 2. Doctor sends no idempotency key: it changes nothing.

### i. Help, version and mistakes

| Input | Outcome | Exit |
|---|---|---|
| `$ fushi` or `$ fushi help` | the commands, grouped (§2.1), one example each | 0 |
| `$ fushi help sessions` | that group's commands with their options | 0 |
| `$ fushi --version` (or `-v`) | `fushi 0.1.0`; offline (`fushi status` shows fushid's version) | 0 |
| `$ fushi sesions list` | `Unknown command "sesions". Did you mean fushi sessions? fushi help lists them.` | 2 |
| `$ fushi sessions stop` (no target) | `usage: fushi sessions stop <session>` (an ID prefix or words from its label) | 2 |
| `$ fushi stop all` · `$ fushi start all` | the same as `fushi stop` · `fushi start` (the DM's form) | 0 |
| a response that isn't valid JSON or doesn't match the result schema | `fushid sent something this fushi doesn't understand (protocol 1). Check that fushi and fushid are the same version.` | 1 |

---

## 2. Command contract

### 2.1 Commands

The help lists these groups in this order. Setup (`fushi init`, genericity plan §5.2) comes first.

| Group | Command | Methods | Key | Asks first | DM equivalent (owner commands §2.1) |
|---|---|---|---|---|---|
| Setup | `fushi init [--step <name>] [--from <answers.yaml>] [--yes]` | none: the persona's files and secrets on disk, written before fushid runs, then `fushi install` ([runbook](../../runbook.md#setup-first-install)) | — | each file, and the install | — |
| Status | `fushi status [--json]` | `daemon.status` | no | — | the controls card |
| | `fushi doctor` | local checks, `daemon.status` | no | — | — |
| | `fushi --version` | none | — | — | — |
| Stop and start | `fushi stop` · `fushi start` (`stop all` · `start all` too) | `daemon.status`, `daemon.stop` · `daemon.start` | yes | no | `/fushi stop all` · `/fushi start all` |
| Sessions | `fushi sessions [list] [--all] [--chat <chat>] [--profile <p>] [--status <s>]` | `chats.list` (with `--chat`), `sessions.list` | no | — | "what's running?" |
| | `fushi sessions show <session> [--follow] [--limit <n>]` | `events.subscribe`, `sessions.show` | no | — | — |
| | `fushi sessions stop <session>` · `start <session>` | `sessions.stop` · `daemon.status`, `sessions.start` | yes | no | `/fushi stop <n\|label>` · `/fushi start <n\|label>` |
| | `fushi sessions kill <session> [--yes]` | `sessions.kill` | yes | yes | — |
| Approvals | `fushi approvals [list] [--all]` | `approvals.list` | no | — | the approval cards |
| | `fushi approvals decide <id> [approve\|deny]` | `events.subscribe`, `approvals.list`, `approvals.decide` | yes | without a choice | the card's buttons |
| Memory | `fushi memory [list] [persona\|repo:<id>]` · `show <fact>` · `forget <fact> [--yes]` | `memory.*` | forget | forget | `/fushi memory list\|show\|forget` |
| Jobs | `fushi jobs [list]` · `pause\|resume\|delete <id>` | `jobs.*` | pause, resume, delete | delete | `/fushi jobs …` |
| Secrets | `fushi secret set <NAME>` | `events.subscribe`, `secrets.set` | yes | — | — (never in chat) |
| Config files | `fushi config migrate [--dry-run]` | none: the persona's `config.yaml` and `acl.yaml` on disk, each with a backup (fushid reads them live; [runbook](../../runbook.md#config-file-versions-and-fushi-config-migrate)) | — | — | — |
| Skills | `fushi skills [--json]` | `daemon.skills` | no | — | `/fushi skills` |
| | `fushi skills available [<source>]` | `skills.available` | no | — | `/fushi skills available [<source>]` |
| | `fushi skills enable <kind> <skill>` · `disable <kind> <skill>` | `skills.enable` · `skills.disable` | yes | no (a backup of lock.yaml is kept) | `/fushi skills enable\|disable <kind> <skill>` |
| | `fushi skills show <skill>` | `skills.show` | no | — | `/fushi skills show <skill>` |
| Help | `fushi help [<group>]` | none | — | — | `/fushi help` |

`/fushi skills pin` and `/fushi skills check` stay in the DM: a pin and an update card are answered there ([skills walkthrough §6a](skills.md#6a-managing-the-lock-from-the-dm-and-the-terminal)).

Not on the console, as in owner commands §2.1: the ACL and groups (edit the ACL file), `/fushi stop` alone for one chat, `/fushi handle` (the away list is picked in the DM), voice, stickers and `/fushi saved`. `fushi shutdown` arrives with `daemon.shutdown` in T16.

### 2.2 Arguments

| Rule | |
|---|---|
| `<session>` | a full session ID, an ID prefix of at least 4 characters (with or without `s-`), or words from its label (case-insensitive, each word in the label, any order); resolved with `sessions.list` (every status but closed, plus closed for `show`); none → "No session …" (Q3, decided) |
| `<chat>` | a chat's ACL handle, or a unique case-insensitive part of its name; never the exact full name required; resolved with `chats.list` (G12); none → "No chat …" (Q2, decided) |
| Ambiguous | the matches, numbered; on a terminal the CLI asks which one (Enter or anything else cancels, nothing done); without a terminal it prints them and exits 2 |
| No numbers across runs | the numbers in an "ambiguous" prompt live only in that prompt; the DM's numbered lists aren't on the console, since a number kept between runs would need state |
| `<fact>` | a fact ID; `scope` defaults to `persona`, `repo:<id>` as the memory command's first argument |
| Options | after the command; unknown options → the command's usage line, nothing sent |
| Secret values | never an argument, an option or an environment variable; one line from the terminal with echo off, or from a pipe (Q1) |

### 2.3 Connection and retries

| Rule | |
|---|---|
| Socket | `resolvePaths().socketFile` (`~/.fushi/run/fushid.sock`, `FUSHI_HOME` respected); nothing else is opened, read or written, except doctor's two `lstat`s |
| Handshake | `hello {client: "fushi", clientVersion, protocolVersions: [1]}`; no `welcome` within 5 s → exit 3 |
| Keys | a random UUID per state-changing request, made once per run, reused for every retry of that request; read-only requests send none |
| Retries | a dropped connection, a response missing after 30 s, or a `retryable` error (`unavailable`, `internal`): reconnect with backoff 0.2 s doubling to 5 s, at most 30 s in all, then resend with the same key; a `conflict` or `not_found` is never retried |
| Subscriptions | made before the request whose events the command waits for (`secret set`, `approvals decide`, `--follow`); after a reconnect, the same topics with `sinceSeq` = the highest `seq` seen |
| Waits | after a request, at most 30 s for its event (`approval.ran`, the adapter's `daemon.status`), then a pointer to `fushi status` or `sessions show` |
| Results | parsed with `protocol/v1.ts`'s result schemas, unknown fields ignored |

### 2.4 Output

| Part | Rule |
|---|---|
| Wording | the DM's wording where both do the same thing (stop, start, session stop and start, memory, jobs until T13), with "fushi …" in place of "/fushi …" |
| Chats | `"<chatName>"` for a group, `our DM` for the owner's DM, like the DM lists; the internal ID only when `chatName` is absent |
| Times | local `HH:MM`, `MM-DD` when not today |
| Session state | as the DM list: `working` (turn `thinking`), `waiting for you` (turn `waiting_approval`), `warm` (`warm: true`, no turn running), `stopped`, else the status (`active`, `idle`, `closed`) |
| Session description | `sessions show` starts with chat, state, label, started, turns, topic, the goal line, the last reply's first 200 characters and what it waits on (§1 c.2); a field fushid doesn't send is left out |
| `--json` | on `status` and the list and show commands: the result as one JSON line; with `--follow`, one line per event |
| Errors | to stderr, one line, fushid's `message`; never a secret value (fushid never echoes one) |
| Exit | 0 done (a no-op included), 1 refused or failed (an error response, a doctor FAIL, an adapter that failed after `secret set`), 2 usage, 3 fushid not reachable |

### 2.5 Never

| | |
|---|---|
| Imports | only `protocol/` and `resolvePaths`, `checkSecretsPermissions` and the socket-folder check (G4); nothing else from `src/core` or `src/daemon` |
| Files | reads no registry, transcript, ACL, config or secrets file; writes no file; keeps no key or cursor between runs |
| Secrets | a value is never in argv, the environment, the terminal echo, an error line or a log |
| Chat | no chatting through the console in M0 (§16) |

---

## 3. Resolved defaults

| # | Point | Default | Reason |
|---|---|---|---|
| 1 | Built only on the protocol | every subcommand over the socket; doctor's two local stats are the only exception, and an import test enforces it | T15 acceptance; the M1 app reuses the same protocol |
| 2 | Keys | one per request per run, held in memory, reused for its retries | a re-run is a new intent; a state already held is a no-op, and a decided approval is `already_decided` |
| 3 | `fushi stop` | no question asked | it only takes power away, like Ctrl+C |
| 4 | Asks first | `sessions kill`, `memory forget`, `jobs delete`, and `approvals decide` without a choice; `--yes` skips; no terminal and no `--yes` → refused | the irreversible ones; an approval's action is always printed before it is decided |
| 5 | `fushi approvals` alone | the pending list | the OS notification says "Run: fushi approvals" |
| 6 | Session stop from the console | printed only; no DM line | the kill switch's card exists so starting is one tap (owner commands default 3); one session stopped at the terminal is restarted there |
| 7 | `sessions start` while stopped | refused with the DM's text, after a `daemon.status` read | same behaviour as `/fushi start <n>` (G7) |
| 8 | `doctor` and a missing secrets file | warn (a limited start), not FAIL | console journey i; today it fails (G3) |
| 9 | `--version` | offline, the CLI's version only | it must work when fushid is down |
| 10 | Waiting for events | 30 s, then a pointer | no command hangs |
| 11 | Lists | all pages up to 500 rows; closed sessions and decided approvals only with `--all` | the protocol pages at 100 and 50 |
| 12 | `secret set` | waits for the adapter's next `daemon.status` up to 30 s; says connected, failed or still starting | console journey g |
| 13 | Jobs | `Jobs arrive with the scheduler (T13).` while `jobs.*` are unwired | the DM's text (owner commands g.4) |
| 14 | Secrets from a pipe | one line when stdin isn't a terminal | owner decision (Q1) |
| 15 | Naming a chat or a session | handle or a part of the name; ID prefix or label words; ambiguous → ask on a terminal, list and exit 2 otherwise | owner decision (Q2, Q3) |

## 4. Gaps and open questions

| # | Found | Where | Resolution |
|---|---|---|---|
| G1 | `SessionSummary`, `Approval` and `daemon.start`'s `arrived` carry a `chatId` only, so the console can't name chats as the DM does | `protocol/v1.ts` | optional `chatName` on all three (Q2, decided; additive in v1) |
| G2 | The DM's list shows "warm" sessions; the protocol has no such field | owner commands default 17 | optional `warm` on `SessionSummary` (a live process, no turn running; additive) |
| G3 | `doctor` FAILs on a missing secrets file | `src/cli/doctor.ts` | warn (default 8); add checks 2–4 |
| G4 | `checkSocketDir` lives in the server's `socket.ts`, which pulls server code into the CLI | `src/core/protocol/socket.ts` | move the folder check to a small module both import |
| G5 | Nothing stops `src/cli/` from importing fushid internals | `test/imports.test.ts`, Biome | an import test: `src/cli/` imports only `protocol/` and the allowlist (§2.5) |
| G6 | `jobs.*` answer a generic `unavailable` until T13 | `src/core/protocol/handlers.ts` | the CLI prints default 13's line for `jobs.*` |
| G7 | `/fushi start <n>` refuses while FUSHI is stopped; `sessions.start` succeeds and leaves the session to run at `daemon.start` | owner commands c.5″, `docs/protocol/v1.md` | the console does what the DM does (default 7); the protocol stays as it is |
| G8 | T15's row omits `status`, `sessions show --follow` and help, which §16 implies ("follows a conversation live") | tasks.md | design change 4 |
| G9 | `fushi shutdown` | §16, T16 | arrives with `daemon.shutdown` in T16; help lists it then |
| G10 | `inbound.list` has no command | protocol | none in M0: the away list is picked in the DM, and `fushi status` gives its count |
| G11 | How `fushi` gets on the owner's PATH | `package.json` `bin` | the T16 runbook (`pnpm build`, then `pnpm link --global` from the repo) |
| G12 | Naming a chat by handle or name needs the chats and their handles, which no method returns; handles come with T14 (its G12) | `protocol/v1.ts` | new read-only `chats.list` → `{chats: [{chatId, name?, handle?, kind, mode}]}` (allowlisted chats and the owner's DM; additive in v1) |
| G13 | `SessionDetail` has `createdAt` but no turn count, goal line, last reply or what it waits on; the last reply may be outside the transcript page | `protocol/v1.ts` | optional `turns`, `goal` (the session card's goal line), `lastReply {at, text}` (≤ 200 characters), `waitingOn {kind: approval \| queued, approvalId?, summary}` on `SessionDetail` (additive in v1) |

Decisions:

- **Q1. Decided (owner, 2026-11-13):** `fushi secret set` reads one line from a pipe when stdin isn't a terminal. It keeps the value out of the shell history just as the prompt does.
- **Q2. Decided (owner, 2026-11-13):** the protocol carries an optional `chatName` for display. Wherever the CLI takes a chat, it accepts the chat's ACL handle or a unique case-insensitive part of its name, never only the exact full name; ambiguous → the matches, and a prompt on a terminal or an error listing them otherwise (needs `chats.list`, G12).
- **Q3. Decided (owner, 2026-11-13):** a session is named by an ID prefix of 4 or more characters or by words from its label; ambiguous → list and ask, as for chats. `fushi sessions` shows ID, chat name, state (working, waiting for you, warm, stopped) and label; `fushi sessions show` starts with chat, state, started, turns, the goal line, the last reply's excerpt and what it waits on (G2, G13).

## 5. Build list (T15)

Each item names the clause of T15's row it meets.

- [x] Client in `src/cli/client.ts`: connect, `hello`/`welcome`, requests with ids, keys, reconnect and retry (§2.3), subscriptions with `sinceSeq`, results parsed with `protocol/v1.ts` → *every subcommand goes through the socket*
- [x] Keys reused across retries; tests on a real socket that drops the connection after the commit and before it (`sessions.stop`, `daemon.stop`, `approvals.decide`, `memory.forget`, `secrets.set`) and check the change happened once → *state-changing subcommands send an idempotency key and a retry after a dropped connection doesn't act twice*
- [x] Parser and help in `src/cli/main.ts`: groups, per-group help, unknown with closest match, exit codes (§2.1, §2.4)
- [x] `fushi status` (journey b) → *(§16; design change 4)*
- [x] `fushi sessions list|show|stop|start|kill`, session and chat targets with the ambiguity prompt (§2.2), the list line and the description (§2.4), `--follow` as console journey a, `start` refused while stopped (G7) → *sessions list, show, stop, start, kill*
- [x] `fushi jobs list|pause|resume|delete`, the T13 line until then → *jobs list, pause, resume, delete*
- [x] `fushi approvals [list]` and `decide` with the action printed, the hash from the list, `approval.ran` waited for, `already_decided` → *approvals list and decide*
- [x] `fushi stop`, `fushi start` with their effects and counts → *`stop` and `start` (the kill switch)*
- [x] `fushi memory list|show|forget` → *memory list, show, forget*
- [x] `fushi secret set <NAME>`: echo off, one line from a pipe (Q1), refused with an argument, the adapter's status waited for → *`secret set` (value read from the terminal, never an argument; works against a limited start)*
- [x] `doctor`: checks 1–4 (journey h), missing secrets file warns (G3), the socket check moved (G4) → *`doctor` limited to M0 checks; fails on a loose secrets file or socket folder*
- [x] Import test for `src/cli/` (G5, in `test/cli.test.ts`) → *built only on the protocol*
- [x] Protocol, additive in v1 (`protocol/v1.ts`, `pnpm gen:protocol`): `chatName` (Q2), `warm` (G2), `chats.list` (G12), `SessionDetail`'s `turns`, `goal`, `lastReply`, `waitingOn` (G13); filled by the session manager and the registry
- [x] tasks.md status: T15 done offline; the T16 runbook still gets the PATH step (G11)
- [ ] Owner, live: `fushi secret set` against the real limited start; `fushi approvals decide` while Lark is down, then the card edited when it's back; `--follow` across a Mac sleep

Tests: `test/cli.test.ts` (journeys a–i against the real console socket, a proxy that drops connections before and after the commit, the real command as a child process for the pipe), `test/support/cli-world.ts`; the session facts (`turns`, `goal`, `lastReply`, `waitingOn`, `warm`) in `test/knowledge-sessions.test.ts`; `chats.list` and the new fields in `test/protocol.test.ts`. Built as written; `doctor` also checks that the socket folder exists ("fushid never started").

## 6. Design changes to apply

For the next docs pass on `docs/design/design.html`, `docs/m0/tasks.md` and the owner commands walkthrough (not edited here):

1. **§16 Owner app (M0 row):** the command also has `fushi status`, `fushi doctor`, `fushi help` and `--version`; `fushi approvals` alone lists what is pending, as the OS notification says.
2. **§15 Secrets & signing:** `fushi secret set <NAME>` reads the value with echo off from the terminal, or one line from a pipe (Q1); given as an argument it is refused and nothing is stored.
3. **§16 Console protocol:** optional `chatName` on `SessionSummary`, `Approval` and `daemon.start`'s `arrived` (Q2), and `warm` on `SessionSummary`; `turns`, `goal`, `lastReply` and `waitingOn` on `SessionDetail`; a read-only `chats.list` with names and handles; next to T14's `packs` on `DaemonStatus`. All additive in v1.
4. **tasks.md T15 row:** add `status`, `sessions show --follow` and help; `doctor` warns on a missing secrets file (a limited start) and fails on a loose one; "built only on the protocol" is checked by an import test.
5. **Owner commands walkthrough §2.1, Console column:** `fushi sessions stop|start <session>` (an ID prefix or label words; no numbers on the console); `<chat>` on the console takes a handle or a part of the name, like the DM's (which takes a quoted part of the name, a number or the ID: consider handles there too); the approvals row (`fushi approvals`, `fushi approvals decide`); a session started on the console while FUSHI is stopped is refused, as in the DM (c.5″).
6. **§16 Owner commands table:** the console column for "what's running?" is `fushi sessions`; for the approval card, `fushi approvals [decide]`.
