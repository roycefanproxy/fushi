# FUSHI's own config, through FUSHI

Status: **built offline (2026-12-03)**, per the owner's approved design of 2026-12-03. Not live-checked yet (see §5). The pack install and update (the second half of the design) come in a later change.

Code: `src/core/config/requests.ts` (the allowlist, the plan, the card, the write), `src/core/config/trial.ts` (the change record, the trial, the rollback), `src/core/sessions/manager-config.ts` (the guard's refusals, the pinned input, the tool), `src/core/sessions/tools.ts` (`config_request`), `src/daemon/compose.ts` (the wiring, the trial, the restart), `src/daemon/main.ts` (the rollback when a start can't run with the change). Tests: `test/config-requests.test.ts`.

## 1. Why

Until now a change to `config.yaml` or `repos.yaml` (a credentialed host, a repo turned to `allow: code`, a setup step, a skill source) meant the owner opening a terminal and editing YAML. The owner asked for FUSHI to look after its own config, so a blocker found in chat can be fixed in chat. The terminal stays for what FUSHI must never hold: secrets and logins.

## 2. The design

### 2.1 What FUSHI may change: the allowlist

`config_request` reaches only the places listed here. Everything else in the two files is the owner's own edit, at the terminal. The list is written as places that **may** change, never as places that may not, so a key added to the schema later stays the owner's until it is added here on purpose.

| File | May change |
|---|---|
| config.yaml | `packs`; `skills.sources.<id>` (an entry, and its `git`, `ref`, `paths`), `skills.checkEveryHours`; `logins`; `backfill.*`; `alerts.pollSeconds`; `sessions.internalHosts`, `publicDocHosts`, `docHosts`, `hostKinds.private`, `hostKinds.multiTenant`, `hostKinds.credentialed`; the session limits (`maxRunningTurns`, `maxCodingTurns`, `maxCodingSessions`, `maxWarmProcesses`, `warmMinutes`, `backgroundLimitMinutes`, `styleEntryMaxChars`, `followUps`, `followUpCap`, `bashTimeoutSeconds`); `coding.*`; `routing.*`; `topics.*`; `voice.*`; `replies.minGapMs`, `progressAfterMs`, `resendWithinMinutes`; `evals.record`; `company.domains`; `research.enabled`; `logs.maxMiB`, `logs.keep` |
| repos.yaml | `fetch.everyMinutes`; a repo entry (add or remove); a repo's `name`, `purpose`, `groupRead`, `remote`, `checkout`, `commitAs`, `gitDir`, `defaultBranch`, `branchPrefix`, `allow`, `worktreeName`, `skillsDir`, `services`, and its lists `follow`, `writable`, `readable`, `hosts`, `knowledge`, `setup` |

Never through FUSHI, and why:

| Place | Why it stays the owner's |
|---|---|
| `sessions.taint`, `sessions.trustedFolders` | the Rule of Two: what keeps a session clean is what a fooled session would want to change |
| `sessions.env`, `process.*` | what a session's environment and `PATH` hold: a way to pass a credential in or put a program first |
| `replies.overlapLines`, `overlapMinChars`, `maxRewrites`, `identifierPatterns` | the reply checks that stop tool output and identifiers leaking into a reply |
| `upgrade.*` | where FUSHI's own code comes from |
| `research.internalNetwork`, `research.companyDomains` | the researcher's fail-closed switch, and a deprecated key |
| `adapter`, `schemaVersion`, `sessions.companyHosts` | start-time identity, the file's format, a deprecated key (its hosts are added through `internalHosts`) |
| a repo's `id`, `remoteInode`, `readsHome`, `readOwnerMemory`, `worktreeDir` | the key everything else hangs on, FUSHI's record of the folder the owner approved, a session reading the whole home, retired keys |
| a setup step with `scripts: on`, whole (its command and hosts too), and its repo's `remote`, `defaultBranch`, `checkout` and `gitDir` | dependency install scripts: set only at the terminal (repo-clones §2.1); such a step is left as it is, or removed, and what it runs against stays the owner's |

The owner's identity, the ACL, secrets, the kill switch and the cards themselves live outside these files: no request reaches them.

### 2.2 The tool and the guard

`config_request` is offered to owner DM sessions only: never to group or coding sessions, never in a job run.

- `{action: "show", file}` returns the file as it is (cut at 20,000 characters) and the allowlist for it. No card, and it doesn't need the owner's own message: it is the owner's own file.
- `{action: "change", file, ops}`: up to 10 operations, applied in order. `set` a key path to a value, `unset` it, `add` an item to a list, `drop` one. A path is a list of keys (`["sessions", "hostKinds", "credentialed"]`); in repos.yaml `["repos", "<id>", …]` names the entry with that ID; a new repo is `set ["repos", "<id>"]` to its fields. Values are plain JSON, strings one printable line, at most 4,000 characters each.

The guard refuses a change before any card when:

1. the turn isn't the owner's own message in the DM (an alert, someone else, a scheduled turn), or the session read outside content (it must be a clean conversation: `/fushi new`);
2. an operation touches a place off the allowlist, or a new entry carries a key off it;
3. **anything changed that no operation named**: the whole file is compared before and after, so a YAML alias that shares one list between an allowed place and a protected one (`docHosts: &h […]`, `process.path: *h`) is refused;
4. a value isn't one a card can show honestly: a string with a line break, a control or format character, a backtick, `<` or `>`; a non-ASCII character under a key that names a place, a host or a branch (`remote`, `git`, `checkout`, the host lists, `defaultBranch`, `command`, …);
5. a skill source's `git` isn't a remote git fetches safely (a leading `-`, a `<transport>::` helper, credentials in the URL);
6. a setup step FUSHI writes isn't one of a short **allowlist**, per kind (`SETUP_FORMS` in `requests.ts`), by the program's bare name, its exact words, only its listed flags and its kind of argument:
   - install: `npm ci|install`, `pnpm install`, `yarn install`, `bun install` (flags such as `--frozen-lockfile`, `--prefer-offline`, `--ignore-scripts`), `go mod download`, `pip install|pip3 install [--require-hashes] [--no-deps] -r <file in the repo>`, `uv sync`, `cargo fetch`, `bundle install`;
   - build: `make <target>…`, `go build|generate [./pkg…]`, `npm|pnpm|yarn run <script>`, `cargo build`.

   Anything else (a shell, a wrapper such as `time` or `env`, an interpreter, `npx` and its kin, `go run`, a flag that changes what runs or turns install scripts back on) is the owner's own setup step, at the terminal;
7. the file wouldn't load: the YAML is applied in memory (comments and order kept) and checked as fushid checks it at start (its `schemaVersion`, the schema, each repo entry's paths);
8. it changes nothing, or the file would be over 256 KiB;
9. its card would be too long to show whole (over 15 warnings, 40 changed lines or 6,000 characters): "split it into smaller requests";
10. an upgrade is under way or on trial, or an earlier config change is still on trial.

A new repo entry is owner-only (`groupRead: false`) unless the request says otherwise.

### 2.3 The card

> **Change repos.yaml? It widens what FUSHI can do** · repos.yaml: set repos[app].allow; add to repos[app].readable
> **Widens access:** ⚠ Gives FUSHI's coding sessions write access to `app` … ⚠ `app`'s coding sessions may read `~/go/pkg/mod`.
> **The change:** (a code block) `~ repos[app].allow: "read" → "code"` · `+ repos[app].readable: ["~/go/pkg/mod"]`
> repos.yaml is backed up beside it first … FUSHI restarts about 15 s after your tap … · **[Apply]** **[No]**

What a change widens is said in words, one line each:
- config.yaml: a pack loaded, a skill source fetched, a host sessions may reach or read, a host no longer denied, web research turned on (`research.enabled`, or the first `company.domains` entry that makes it ready), eval recording back on;
- repos.yaml: a repo registered, turned to coding, given a remote, a checkout or a `gitDir`, a new default branch, branch prefix or skills folder, readable by groups, a group-safe knowledge file, hosts, writable or readable folders, setup steps that run outside the sandbox (their whole argv, JSON-quoted), a commit identity.

The change itself follows in a code block by key path (`+` added, `-` removed, `~` changed): a new or removed map key by key, a list of maps item by item, so no value is ever cut; a single line over 400 characters refuses the request instead. For repos.yaml the loader's own notes follow too (coding stays off until the clone is ready, and why). A card is shown whole or not at all: the approval desk keeps 8,000 characters of a card, and the plan refuses anything near that (§2.2, 9).

The card's summary names key paths only (`set repos[app].allow; add to repos[app].readable`): it is what the guard's audit row keeps, and the change record's summary. Values appear only in the change block. The card's text and the pinned input are stored with the approval, as a publish card's are (`#askShown`): the operations and the file's sha256 before and after.

### 2.4 The tap, the restart and the trial

On **Apply** the session's call runs with exactly the pinned input, once (a replay asks again):

1. The file must still hash to the card's "before", and the same operations must give the card's "after"; else nothing is written ("changed since the card was made").
2. A backup beside the file (`<file>.pre-request-<time>.bak`, the newest ten kept).
3. A record of the change, `personas/<persona>/config-change.json`: the file, the backup, both hashes, the card's summary, the approval. Written **before** the file, so a crash between the two still rolls back.
4. The file, written atomically, only if nothing wrote it since it was read; read back and compared (else the old file goes back).
5. The audit row `config.request`: the file and each operation's key path, never a value.
6. fushid restarts 15 s later (the session's reply goes out first), and the next start runs the change **on trial**, as an upgrade's start does, on the same awake clock (`src/core/upgrade/awake.ts`):
   - each start counts itself in the record before loading anything: a change gets **one** start. A second start while it is still unconfirmed puts the backup back first. That includes your own `/fushi restart` or `fushi restart`, launchd killing fushid, or the Mac restarting, within the trial's 3 minutes: the change is rolled back and the DM says it was "started again before the change was confirmed"; ask again for it if you still want it. A second fushid started beside a running one (its console socket answers) neither counts nor rolls back, and nor does its refused start;
   - a start refused or crashed with a change on trial: the backup goes back (the file as it was then is kept beside it as `<file>.rejected-<time>`), and fushid restarts at once;
   - the trial checks the file at its start and again before it confirms: it must be the change's (its sha256 is the card's "after"). Still the one before: the change "never took effect"; something else: it was edited meanwhile, and FUSHI leaves it as it is. Either ends the trial without a rollback, and the owner hears which at once;
   - after 60 s of awake time with the chat connected, the change holds: the record goes, the owner hears "Your config.yaml change is in effect";
   - not connected for a minute within 3 minutes of awake time: the backup goes back, fushid restarts, and the next start tells the owner what was rolled back, why, and that anything written to the file during the trial went with it (kept in the `.rejected-*` copy).

No change is planned while an upgrade is under way or on trial, or while an earlier change is on trial; and `/fushi upgrade` waits while a config change is on trial. The record and the audit rows hold key paths, never values.

## 3. What stays the owner's

Secrets (`fushi secret set`), logins (each CLI's own), and every place in §2.1's second table. A pack's install or update, with a card listing each tool's command, hosts, profiles, writes and identity, is the design's second half, still to come.

## 4. Decided

| # | Question | Decision |
|---|---|---|
| 1 | Allowlist or denylist? | Allowlist: a key the schema gains later is the owner's until listed |
| 2 | Free YAML or typed operations? | Typed operations on key paths: the card shows exactly what each does, and comments survive |
| 3 | Reload or restart? | Restart, every time, then a trial: one path, a real health check, an automatic way back |
| 4 | `show` needs the owner's message? | No: it reads the owner's own file and changes nothing |

## 5. Live checks (owner, on the Mac)

- [ ] "add `x.example.com` as a credentialed host" shows the Apply card; Apply writes config.yaml with its comments, FUSHI restarts and says the change is in effect.
- [ ] "turn the voice off" after a log search in the same conversation is refused, pointing to `/fushi new`.
- [ ] A change asked from a group or an alert gets no card.
- [ ] A change made to fail at start (by hand, in the test home) is rolled back and the owner hears why.
