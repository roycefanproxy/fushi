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

## 3. Packs, through FUSHI

Code: `src/core/packs/install.ts` (the source, the plan, the swap), `src/core/packs/change.ts` (a change's operations on the source's files, §3.5; a tool added or removed, §3.6), `src/core/packs/authored.ts` (the rules for a session-written tool, §3.6), `src/core/commands/fix.ts` (`/fushi fix`, §3.5), `src/core/packs/card.ts` (the card's parts), `src/core/packs/source-dir.ts`, `src/core/packs/refusal-notice.ts` (a refusal's detail, to the owner), `src/core/sessions/manager-packs.ts`, `src/core/config/trial.ts` (a pack folder's record and rollback). Tests: `test/pack-requests.test.ts`, `test/pack-change.test.ts`, `test/pack-add-tool.test.ts`, `test/fushi-fix.test.ts`.

### 3.1 Where a pack comes from

A pack is installed or updated only from the source config.yaml registers for it, `packSources.<name>`: a folder on this machine (`dir`), or a folder (`path`) in a skills source at the commit the lock pins (`source`). Registering one is a `config_request` (`set ["packSources", "<name>"]`), whose card says what each pack card will list. A session never names a path to install from, and the bundled packs (`git`, `knowledge`) come only with an upgrade.

fushid checks a source a change adds or changes itself, as each pack card does (owner decision 2026-12-04; `checkPackSource` in `source-dir.ts`, with the live limits and the pinned snapshots): the folder is one the rules below allow, it is there, and it holds a `pack.yaml` at its top whose `name` is the pack's and whose `version` the loader takes (a semantic version of at most 64 characters). Only those two fields are read; the install card loads the whole pack. A folder that doesn't hold the pack is refused with the reason, and when its subfolder `<name>` or `packs/<name>` does, the reason names it as the change would (`register ~/src/acme-repo/acme`); no other subfolder is looked for. The card shows the version the folder held when it was made. A skills source with no pinned snapshot yet is noted on the card as not checked; each install card checks it. A path the pinned snapshot doesn't have is refused with a pointer to a skills check (`skills_request` `check`, `/fushi skills check <source>`), since it may have been added upstream since the pin. A source the change doesn't touch isn't checked, and the tap checks again.

What a check says reaches a session whose `pack_request` and `config_request` output keeps it clean, so it is fushid's own wording with only the source as registered, the pack's name, a version and a commit in it: never a file or folder name from the source, a message from reading it, or another pack's name its pack.yaml gives.

A `dir` source is a folder FUSHI's sessions and tools can't write. It is never the home folder itself, FUSHI's home (its worktrees, clones and scratch folders), a temp or shared folder, `~/Downloads` or `~/Desktop`, or a folder a session or a loaded tool may write (a write grant, a repo's `writable` folders or coding trees, a loaded tool's `writable` folders). Nor is it a folder that holds one of those. A `config_request` change and each pack card check them all, the live write grants and writable folders included, by real path. The path is normalised first, so a trailing `/` or `/.` names the same folder. The folder itself is no link, and the way to it passes through no folder a session or tool may write: links are followed one hop at a time (a link to a link, a `..` in a link's target), at most 32 of them (macOS's own limit; a loop ends there), and every folder the walk visits counts, not only a link's own. A code folder kept on another disk behind an owner's link is fine; a path a session could change between the check and the read (repoint a link, swap a folder a `..` passes) is not. The check hands on the real folder it resolved, and that is the folder read, never the path walked again. Others may still write it: a shared repo checkout brings their commits with each `git pull`, and the config card says so. Each card shows exactly what landed.

### 3.2 The tool and the guard

`pack_request` is offered to owner DM sessions only. `{action: "show"}` needs no card and says everything a session needs, so it never looks into a pack's folder itself (a shell or git read of one can count as outside content, which blocks the very change it was for): each installed pack with its version, folder, whether it loads, and where FUSHI installed it from; each registered source with what it holds now against the installed files (update, install, nothing to install, or why it isn't usable, with the change that points it elsewhere); and for a pack with no source the exact `config_request` change that registers one, with the folder from the install record when there is one. Each install writes that record into the new version's folder before the swap, `.installed-from.json`: the source as registered (and a skills source's commit), the version, the files' hash, the time. The loader and every pack hash leave dot-files out and an install never copies a source's own, and the record moves with its folder to the backups and back on a rollback. A copy by hand can still bring one, and the files' hash is a plain sha256 anyone can compute, so the record is signed: an HMAC under a key derived from the registry's own secret key, which no session, and no pack author who only ships files, can read. Installed pack tools can't read it either: the runner's sandbox denies them FUSHI's runtime home but the repo clones, the pinned source snapshots and their own temp folder ([safeguards §3](safeguards.md#3-the-floor-and-per-action-rules-every-session-whatever-the-taint)). A record that doesn't verify (unsigned, another machine's, edited) reads as none. A pack put there by hand has none, and `show` says so. `show` uses a record only when its hash is the folder's files' hash and, for a skills source, config.yaml still lists the source; its fields are held to `packSources`' own rules (one printable line, no `..`, an absolute or `~/` folder; a source ID and a path in the source). A record copied in with other files, or a folder changed by hand since, says nothing: `show` reports that the files don't match the record, and gives the change with a folder to ask the owner for.

`show` is fushid's own wording, with only pack names, versions, the folders config.yaml names and a record's checked fields: a pack the loader refuses is said to be refused (the owner's pack notice and `fushi status` say why), a folder that doesn't read gets the kind of problem without a file name, and a link where a pack's folder should be is reported as one.

`{action: "install", pack}` is refused before any card when:

1. it isn't on the owner's own message in the DM, or the session read outside content;
2. the pack is bundled, or has no registered source (or its source folder, or the skills source's pinned snapshot, isn't there), or the source folder is one §3.1 rules out;
3. the source isn't a pack the real load takes. Its files are read as the loader reads a pack: regular files only, dot-files left out, each entry lstat-ed and the running count and bytes checked before each read, at most 2,000 files and 20 MiB. They are copied to a scratch folder and loaded by fushid's own loader in the live load, with the real packs and bundled folders behind every check. It fails, or its `pack.yaml` names another pack, or a tool name, role or skill is another pack's, or a command item names a path in a pack, the packs folder or the sources folder. That last check catches any spelling of the path: repeated slashes, case and compatibility folding, links, `..`, `@file`, a percent-encoded file URL. It is a fast early refusal only: a path a command builds at run time is beyond it, and a clean taint pin covers the whole pack anyway (below). A script runs from a skills source, `{source:<id>}/…`;
4. a file name, a skill's file, a knowledge doc or `policy.yaml` holds a character the owner can't see and a model reads: a format character (zero-width, bidi controls, tag characters), a control other than tab, LF and CR, a private-use character, a line or paragraph separator, or a supplementary variation selector;
5. it would make another loaded pack refuse;
6. it is the installed version already (the same files' hash);
7. its card would be too long to show whole even as a summary, or a skill's file or a group-safe doc can't be shown whole (below);
8. an upgrade is under way or on trial, or another change is on trial.

A refusal reaches the session as the guard's reason, and the same refusal at the tap (the source changed since the card, a write that fails while staging) as the tool's answer. `pack_request` keeps a session clean, and a source's text can't (owner decision 2026-12-04): the loader's reasons quote it (an unknown key in `policy.yaml`, which a quoted key can make any text; a YAML error's excerpt of the bad line; a command item), and so do a file's name, a write's error and the line of an invisible character. So a session is told only the kind of problem and the kind of file, in fixed words: the loader's refusals from `PACK_FAULTS` in `load.ts` ("its policy.yaml doesn't follow the policy format", "a skill folder's name isn't …", and `error` for one the loader didn't expect), the install's own checks from `install.ts` ("a file name in the source holds an invisible or reordering character", "the changes to 2 skill files are too big for one card"). With them go the pack's name, FUSHI's own folders and counts, and whether the owner has the detail. Another pack the install would break is named: it is one config.yaml lists. A failure on FUSHI's side (staging the new version in its packs folder, reading the installed pack, loading the scratch copy) is worded as FUSHI's, not the source's. A source's file is looked at once: the read's own look gives its mode, so a file removed after the read can't put its name in an error. Anything `pack_request` or `config_request` didn't expect answers in fixed words, with its error in fushid's log and the audit.

fushid sends the owner the detail itself, as a notice in the DM (`RefusalNotices`): the pack, its source as config.yaml registers it, and what exactly is wrong in a code block, with invisible characters and lone carriage returns written out as `\u{…}`, a line past 300 characters wrapped onto `↪ ` lines with every character kept, and the whole cut at 1,500 (never inside a surrogate pair). A guard decides a call again, a session retries, the tap checks again: the same detail for the same pack is told once an hour, and at most six notices are sent an hour in all. A send that fails doesn't count, and the next refusal tries again. fushid's log has each detail the first time and a short line for each repeat within the hour. A detail the owner isn't told (the DM can't be reached, such as an adapter that can't send to a person by ID before the owner's first DM, or the hour's six are used up) is in the log only, and the session hears that: the owner reads it at the terminal (`fushi status` shows only the loaded packs' refusals, never an install's). Otherwise the session hears that the owner has a notice. The guard and the tool wait at most 10 s for the send: past that the session hears that the notice may not have reached the owner yet and that fushid's log has it, and the send carries on. Either way the session is told not to read or quote the notice or look into the source, since that marks it (below), and the notice's last line asks the owner not to paste or quote it to FUSHI. The same detail from a source pointed elsewhere (another `packSources` entry) is news, told again within the hour. The pack notice at a start fences a refused pack's reason the same way, and the knowledge docs' and index's notes too (a header's YAML error, an unknown field, an audience's handle), ending with the same line; `fushi status` and `fushi doctor` write a refused pack's reason out on one line.

The notice can't reach a session as clean text. It is one of fushid's own lines (outbox origin `owner_notice`, no session), and a line no session wrote marks whoever reads it back: a `chat_history` read or a quote of it marks the session ("a FUSHI message that may quote other text"), which then can't install a pack or change config. A session's reaction to it changes nothing: a reaction's or an ack's outbox row carries the ID of the message it is on, and the lookup of the row that sent a message skips those. What the session then reads of it is shown as data, as other people's messages are. The history read at a start or a reconnect never takes FUSHI's own messages in, and the adapter drops them from live events. The owner pasting its text into their own message is the owner's call, as any pasted text is.

### 3.3 The card

> **Update pack acme? It widens what FUSHI can do** · pack acme: 2.3.0 → 2.4.0; 1 new, 1 changed, 1 removed tools; 5 files added, changed or removed · From folder `~/src/acme-pack`.
> **Warnings:** ⚠ New tool `acme_logs`: runs `logs-cli`, with no identity flag, reaches `logs.example.com`, for owner, group (groups can use it), aggregate data. ⚠ Tool `acme_stats` now acts as `--profile=team` `--as=app`; … ⚠ Group-safe doc `acme/faq.md` changes text: … ⚠ 1 file's content isn't shown on this card …
> **New tool `acme_logs`** (every field) · **Changed tool `acme_stats`** (the changed lines, `-` old, `+` new) · **Removed tool `acme_old`** · **policy.yaml** · **Skills and pack.yaml** · **Files** · **Text changes** · **[Update]** **[No]**

Nothing a version changes is invisible:

- **Tools.** Each shows its description, each argument's spec (type, pattern, enum values), each command item, hosts, the profiles that may use it, writable folders, the identity flags in its command (`--profile`, `--as`, `--user`, `--account`, …, behind an `{if:}` too), data class, the environment names it passes, its program's fixed environment by name, role, passthrough rules, `risky`, every other field, and its taint setting.
- **policy.yaml**, entry by entry: ID and person patterns, alert sources, incident rooms.
- **Skills and pack.yaml**, leaf by leaf; a program's fixed environment values are shown here, once.
- **Files.** Every file added, changed or removed, with its size and, for text, its `+`/`−` line counts; a knowledge doc with its class. A skill's files (its SKILL.md first, then its scripts and references) and group-safe docs are always shown whole: what sessions are told and run, and what every allowlisted group reads. If they can't be, the request is refused ("too big for one card: install it from the terminal or split the change"). Other text files are diffed while the card fits. Any file left is marked "content not shown", and a warning line counts them by kind (owner-only knowledge doc, binary file, other file). Markdown is diffed ignoring whitespace (runs of it compare as one space, blank lines left out), so a reflowed file shows only what its words change. Other files ignore trailing whitespace only, since indentation can matter in a script.
- **Invisible characters** anywhere else (the pack's own `tools.yaml`, other files) are written out as `\u{…}`, with a warning.

Warning lines say in words what widens FUSHI or narrows its checks:
- **Tools:** a new tool; a new host, profile (groups called out) or writable folder; an argument that accepts more (a new one, a type change, a changed pattern, a bigger length or range, more enum values, newlines allowed); a changed description ("sessions are told differently"); environment names it passes, or its program's fixed environment, added or changed; identity flags changed; a passthrough tool, or new passthrough rules; `risky` dropped (or added); a role; a user-level tool's data class lowered; the pack's first tool that can change things outside FUSHI.
- **Docs:** docs made group-safe, or a group-safe doc's text changed.
- **policy.yaml:** dropping or changing a person pattern or an alert source's people fields, or adding an incident room.
- **The card itself:** content not shown; invisible characters written out; a summary card; clean pins that lapse.

A clean taint pin (`sessions.taint.tools: {<pack>/<tool>: {mode: clean, hash}}`) names the tool's taint hash: its manifest hash with its pack's files hash. Any change to the pack lapses it, a file a command could read included, so a script edited behind an unchanged manifest can't keep a tool trusted. The card says "clean pin LAPSES" with both hashes, for unchanged tools too, and the tool's results mark sessions again until you pin the new hash yourself. Taint settings stay the owner's own edit.

A card is shown whole or not at all, as config's: a long line wraps onto `↪` lines and is never cut; at most 7,500 characters and 30 warning lines. A version too big for the full tool fields gets a summary: every warning line (a new tool's line carries its program, identity flags, hosts, profiles, writable folders, environment, role, passthrough, `risky` and data class), then one line per changed tool with who it acts as, its environment, its profiles and which fields change, and a warning that descriptions, arguments and full commands aren't shown. One too long even as a summary is refused: split the pack, or install it at the terminal.

### 3.4 The tap and the trial

On the tap the pinned install runs once: the source must still hash as the card's version and the installed folder as it was; the new version is written to a staging folder beside the packs and checked (a staging folder an earlier tap left goes first); a change record goes first; the packs' live reload (the 15 s watch) is held from here until the restart, so the new tools and policy go live only on the trial; then the old folder moves to `~/.fushi/backups/packs/<name>/<time>` and the staging folder into place, both renames. The newest 3 old versions and the newest 3 rejected ones are kept, never the one the change record names. fushid restarts 15 s later and runs the new version on trial exactly as a config change (§2.4): one start, the folder checked against the card's hash, held after a minute connected; otherwise the old folder goes back (the new one kept as `rejected-<time>` beside the backups; a first install just goes away), and the owner hears why. A swap cut off between its two renames (no folder, the old one in the backups) is put back at the next start. A rollback is recorded `rolled_back` only once the folder hashes as the old version again; otherwise it is recorded `rollback_failed`, and the owner's DM says what is where and to put it back by hand. A source folder inside a git work tree gets its install committed there once the trial holds: the pack's files, the owner's edits in them included, so the repo's history matches what FUSHI runs (§3.5, "The commit").

### 3.5 Changing a pack (owner decision 2026-12-11)

Diagnosis already named the fix ("if it is meant to use the Keychain, its pack needs `keychain: true`"), but a session couldn't apply it: it may never open or edit a pack's source folder, so the owner had to edit `tools.yaml` by hand, bump the version, then ask for the install. Now a session proposes the edit and fushid makes it, on one card. The rule of 2026-12-04 stands: the **session** never writes or reads a pack's source folder; fushid writes the edit, only on the owner's tap, exactly as the card showed it.

`{action: "change", pack, ops}` takes up to 10 typed operations, as `config_request`'s (`set` or `unset` a key path, `add` or `drop` a list item; values plain JSON, one printable line each, at most 4,000 characters), each with one address:

- `tool`: a key path in that tool's entry (`{"op": "set", "tool": "acme_stats", "path": ["keychain"], "value": true}`), in whichever `tools.yaml` declares it, the pack's own or a skill's. Never by its place in the list. A tool's `name` isn't changed this way: it is how operations find it.
- `file`: `pack.yaml` or `policy.yaml`, a key path in it. pack.yaml's `name`, `version` and `schemaVersion` aren't among them.

No other file: a skill's `SKILL.md`, a knowledge doc or a script stays the owner's own edit. Values may hold a backtick, `<` or `>` (a policy's named groups), since the card shows every value in a code block.

`show` lists, for each pack whose source is a folder, each loaded tool and the fields it declares (names only, no values), so a session can name the operation without looking into the folder. A tool-health line whose fix its pack can declare (`keychain: true`, `credentials: [~/.netrc]`) ends with the exact `change` that applies it, and the owner sessions' prompt says to propose that, never a hand edit.

It is held to exactly `install`'s rules, which are `config_request change`'s: never in a job run (a job's session isn't offered the tool), never offered to a group or coding session, only on the owner's own message in the DM, only from a session that read no outside content (`/fushi new` otherwise). Planned read-only first, and refused before any card when:

1. the pack is bundled, has no registered source (the refusal points to the `config_request` that registers one), or its source is a skills source (FUSHI pinned that snapshot; a change goes upstream);
2. the source folder fails `checkPackSource` (§3.1);
3. an operation names a file other than the three, a tool the source doesn't declare (or declares twice), or a place the file's shape doesn't take;
4. it changes nothing;
5. it changes anything no operation named (a YAML alias shares a node): the session hears the kind of file, the owner's notice the places;
6. the result fails anything an install would refuse (§3.2): the loader's checks in the live load, another pack it would break, a card too long.

**From any conversation: `/fushi fix <tool>`** (owner decision 2026-12-11). The owner's conversations have usually read outside content, so the fix diagnosis named needed `/fushi new` first. But fushid already knows it: the tool's health record (`src/core/packs/health.ts`, the `tool_health` table) holds its own diagnosis, from its own signals (the sandbox's lines, the proxy's refusals, exit 71), never from a model or the tool's text: the kind of block and the declaration that would allow it. So the owner's typed command applies exactly that, with no model in the loop:

- **Parsed by fushid**, as `/fushi upgrade` and `/fushi send`, only from the verified owner's typed message in the DM. In a group it is ordinary input; a forward is a transcript, never a command; a session has no way to send it (`pack_request` has no such action). No session takes part, so a conversation's mark doesn't matter. While FUSHI is stopped it changes nothing, and a card still waiting is cancelled at the stop, as an approval card is.
- **The operations come from the record only**: `fixOps`, the mapping `show`'s line uses, over the declarations the record names (`keychain: true`, `credentials: [~/.netrc]`, and the owner's own detail: `hosts: [api.example.com]`, `writable: [~/.acme-cache]`, a file under a credential folder). The command names a tool, nothing else. Then the same planner as a session's `change`, every check included (a registered folder source, `checkPackSource`, the loader and the install planner, the alias refusal, the version bump), and the same **one card**, the same tap.
- **What FUSHI saw, on top of the card**: which call (a session's call, FUSHI's run of the tool's check after a failed call, or its re-run of the same call), when, from what kind of conversation (an owner's, a group's, a job run; whether it had read outside content), what exactly was blocked (the Keychain, the host, the folder, the file), and "likely" or "blocked by". The first reason says to apply it only if the tool is meant to reach that.
- **No card, a plain reason**, when the tool isn't loaded, has no health record, works, isn't checked yet, failed with no block FUSHI could see, or was kept only from something no declaration allows (FUSHI's own files, a git folder, `launchctl`); when its pack has no registered source (the answer says how to register one); and when the planner refuses (passed on, its detail with it: the answer goes to the owner alone). A tool's other blocks no declaration allows are named on the card: the fix may not be enough.
- **Siblings.** A tool with no problem of its own that runs the same program as one kept from the Keychain (`show`'s "may be the same") gets its own card, which says the fix isn't confirmed yet. A fix never covers another tool.
- **A host or folder the tool tried** is kept in fushid's memory only (`tool_health` keeps keyed hashes, never the name), like the owner's notice. After a restart FUSHI names it again at the tool's next blocked call (a refused host comes with every call) or diagnosis; until then the command says so.
- **Mentions.** `show`'s health line ends with `/fushi fix <tool>` where it applies (for a host or a folder, with no `change`: the session never sees the name), and so does the owner's notice. `/fushi fix` alone lists the tools it would fix, one line each.
- **Audit**: the command (`owner.command`: the tool, the pack, key paths only) and the tap (`pack.fix`: changed, not changed, declined or cancelled), never a value.

The residual: a conversation that read outside content can call a tool so that its sandbox blocks it (a host, a folder), and the diagnosis then suggests widening. The card names exactly what would be allowed and when the blocked call ran, so the owner sees it.

The operations are applied to the source's YAML in memory, comments and order kept. The writer reformats some lines it never touched (a flow collection's spacing), so only the lines the edit reached are the writer's; every other line keeps the file's own bytes, and the result must parse exactly as the writer's. Then fushid bumps pack.yaml's `version` itself, a patch release (`2.3.0` → `2.3.1`; a pre-release becomes its release, `2.4.0-rc.1` → `2.4.0`), so the owner never has to. The plan pins the source's files hash before the edit, the installed folder's hash, and the hash of what will be installed.

**One card per change.** First the edit, as a line diff of each source file it changes (`skills/metrics/tools.yaml (+1 −0)`, then `pack.yaml`'s version line); then the install's own card (§3.3), so a widening keeps its warning: `keychain`, `credentials`, `hosts` and `writable` each say what they let the tool reach. A source that already differed from the installed version says so: the install brings those changes too. A source folder inside a git checkout (a `.git` at or above it) gets "FUSHI will commit this in `<repo>` once the trial holds" (the checkout folder's name, in FUSHI's words), and a file the commit will hold that already has uncommitted changes of the owner's is named plainly: "`tools.yaml` has uncommitted changes of yours; FUSHI's commit will include them". The tap is the owner's consent to that. The title is "Change pack acme?", the button **Apply**; the summary the audit keeps is key paths and versions only (`pack acme: set tools[acme_stats].keychain; version 2.3.0 → 2.3.1`).

**The tap.** The pinned change runs once (a replay finds nothing to change):

1. the source and the installed folder must hash as they did on the card, and the operations must give the card's files; else nothing is written ("changed since the card was made");
2. the new version is staged in the packs folder, as an install's;
3. each source file the edit changes is backed up, only if it is still the bytes the plan read: beside it, as a dot-file the loader and every pack hash leave out (`.tools.yaml.pre-change-<time>.bak`, the newest ten kept); or, for a source in a git checkout, in FUSHI's own backups (`~/.fushi/backups/packs/<name>/source-<time>/`, the newest three kept), so no `.bak` goes into the repo: the commit is its record;
4. the change record goes first (§2.4), naming the source files, their backups and both hashes, and, for a source in a git checkout, what to commit there once the trial holds;
5. each file is written atomically, only if nothing wrote it since its backup, and the source must then hash as the staged version; a failure undoes the edit, removes the backups and the record, and says only that the source couldn't be written (the error, which names a file, goes to the owner's notice);
6. then the install's swap, restart and trial (§3.4); a swap that fails undoes the edit too.

**A trial that fails** puts the old version back, as today, and undoes the edit in the source folder: each file that still holds exactly what fushid wrote gets its backup back. A file the owner changed since is left as it is (its backup stays beside it), and so is one already as it was. The same happens when the new version never went in (a start cut off before the swap). The owner's DM says which: "The edit to the pack's source folder … was undone too", or which file was left. Why undo: the edit was made for this install alone; a source left edited would offer the same broken version again at the next install, and the backups keep the edit for the owner. Nothing was committed, since the commit comes only after the trial holds. Declining the card changes nothing.

**The commit** (owner decision 2026-12-12: "let fushi always commit when updating pack"). Before, a source in a git checkout was left with FUSHI's edit uncommitted, and with its `.bak` files: the owner's real source repo ended up with both. Now every update FUSHI applies from a source folder inside a git work tree is committed there: `change`, `add_tool`, `remove_tool`, `/fushi fix` and `install`.

- **When:** once the trial holds, by the start that confirms it, so a version FUSHI rolls back is never committed and needs no revert commit. The owner's "in effect" DM says how it went: "Committed in `<repo>` as `<sha>` (2 files; not pushed)", "Nothing to commit", or one line saying the commit didn't happen and why, with "The pack's files stay uncommitted in …".
- **Exactly FUSHI's files** (owner decisions 2026-12-12): every pack file the update installed whose content differs from the repo's last commit, and the files it removed where HEAD has them, for a change as for an install, so the repo's history matches what FUSHI runs. The card names those that carry the owner's own uncommitted edits ("… has uncommitted changes of yours; FUSHI's commit will include them"). Nothing outside the pack's files goes in: another file the owner changed stays as it is, staged or not. At commit time the source folder must still hold exactly the bytes FUSHI installed (a removed file still gone); else no commit, and the owner hears which file changed.
- **From FUSHI's own bytes, not the disk.** The commit runs after the trial lifted the block on another change, so a change tapped meanwhile may be writing the same files. So the commit never reads the source folder for its content: FUSHI reads its installed copy once, checks each file against the hash the tap recorded, and stores the changed ones as blobs (`git hash-object -w`, as git stores them at their paths). It puts them into a temporary index of its own read from HEAD (`GIT_INDEX_FILE`), with the removals, then runs `write-tree` and `commit-tree`. `update-ref HEAD <new> <old>` moves the branch only if it is still at the HEAD FUSHI built on; if the owner committed meanwhile, there is no commit. Last, the owner's index takes those entries, so `git status` is clean for the committed files. If another git locked the index just then, the commit stands and the owner is told to run `git reset` on them. No porcelain command runs, so no hook and no auto gc.
- **Safe git:** run by fushid, argv only, in a clean environment (`PATH`, `HOME`, `LANG`, `TMPDIR`, `TZ`, `USER`; nothing of git's own), with a time limit per command: no hooks (`-c core.hooksPath=/dev/null`; the plumbing it runs has none to skip, so there is no `--no-verify` to pass), no fsmonitor, no signing, no editor, no pager, no transport, no prompt (`GIT_TERMINAL_PROMPT=0`), no auto gc or maintenance (`gc.auto=0`, `maintenance.auto=false`: nothing detached outlives the limit), and no git above the checkout (`GIT_CEILING_DIRECTORIES`). A file whose git attributes name a filter isn't committed (a filter is a program the repo's config names; the card says so up front). The identity is the one git reads for the repo (`user.name`, `user.email`; `user.useConfigOnly`, so never a guessed one); with none, no commit, and the owner is told to set one. FUSHI never changes git's config and never pushes.
- **The message:** `pack <name> <old> → <new>: <the operations>` (key paths and tool names, as the audit keeps them; for an install, the tools added, changed and removed by name), a blank line, then `Committed-by: FUSHI on the owner's approval (card <id>)`.
- **Old backups:** after a commit, FUSHI's own leftover backups beside the committed files go: only a file named exactly `.<committed file>.pre-change-<time>.bak` in its folder that git doesn't track; never anything else. fushid's log lists what went.
- **Failures never block the update:** a locked index, a merge, rebase, cherry-pick or revert in progress, a HEAD that moved, a folder git doesn't read as a work tree, a repo with no commit yet, no identity, a filter, git failing to write an object: the update stands, the owner gets the one line and the "uncommitted" note, and the audit has a `pack.commit` row (`committed`, `nothing_to_commit` or `not_committed`, with why) for every commit or failure.

A source folder that isn't in a git checkout is unchanged: backups beside the files, no commit.

### 3.6 Adding a tool to a pack (owner decision 2026-12-11)

The owner asked FUSHI to update a doc, and FUSHI had only read tools for docs. Asked to "add write access for yourself", it rightly said `change` edits fields of existing tools only. The owner's decision: FUSHI may add a tool to a pack, on one card. But a session that proposes a tool writes a **command that runs as the owner**. The model may be confused or steered (a clean conversation can still have read a doc or a repo file that steers it), and the owner may tap without reading every field. So a session-written tool is held to rules of its own, each one standing alone.

Code: `src/core/packs/change.ts` (the two operations and the edit), `src/core/packs/authored.ts` (the rules), `src/core/packs/install.ts` (the plan and the card), `src/core/packs/call-card.ts` (a risky tool's per-call card), `src/core/manifests/values.ts` (`noFileRef`). Tests: `test/pack-add-tool.test.ts`.

**What existed.** `change` (§3.5) could already `set` any field of an existing tool, `command` and `dataClass` included, with a warning line. `risky: true` holds every call as an approval bound to the hash of its exact input; the tap releases exactly that input, once; a job run is denied; a risky tool has no `check` and no `retry`, isn't a follow-up's condition and is never re-run by a diagnosis. Its card showed the input as raw JSON, cut without a word at 8,000 characters. The schema refuses shells and wrappers as a program but not interpreters: `python3 -c …` loads. A pack never runs its own files; a script comes only from a pinned skills source.

**Two operations in `change`**, with the same gate, plan, card, tap, version bump, record, backups, trial, undo and commit as §3.5:

- `{"op": "add_tool", "tool": "<new name>", "like": "<tool>", "copy": [...], "value": {...}}`. `like` is a loaded tool of the same pack: the new tool runs its program (`command[0]`). `copy` names which of its `hosts`, `keychain`, `credentials`, `writable` and `env` the new tool takes, each whole. The session never writes a program or a sandbox value, and never sees one: `show` lists fields by name only, and marks the tools that can be a `like`. `value` holds only `description`, `args`, `argv` (the command after the program), `timeoutMs`, `cap`, `okExitCodes`, `output` and `errorTokens`; any other key is refused by name. fushid sets the rest itself: `dataClass: user-level`, `profiles: [owner]`, `risky: true`, `replay: fixture` (default `timeoutMs` 60 s and `cap` 16 KB when left out).
- `{"op": "remove_tool", "tool": "<name>"}` deletes the tool's entry from whichever tools.yaml declares it; one whose node a YAML alias elsewhere still names is refused (§3.5's alias refusal).
- One `add_tool` per request, with `remove_tool` operations only beside it: one new tool per card. A request can't remove the tool it adds or its `like`, nor remove a tool twice.

fushid writes the new entry right after its `like` tool, in that tool's tools.yaml, under its own comment (`# Added through FUSHI: proposed by a session, like <tool>.`), fields in a fixed order, short lists and maps in flow style; every other line keeps its bytes. The audit and the change record keep tool names only (`add_tool doc_note like doc_read`), never a value. To undo it later: a `remove_tool` card, or the owner's own edit; in a git checkout, the commit before FUSHI's, else the pre-change backup beside the file.

**Refused outright**, on the tool as the loader loaded it, before any card:

1. **Program.** The `like` tool's program is refused when it is a shell, a wrapper or an interpreter (the schema's list; the runtimes, package managers and tools whose namespace changes how they load code; programs that run others: `find`, `awk`, `sed`, `make`, `timeout`, `nice`, `ssh`, `tar`, `rsync`, `sqlite3`, editors and pagers, …), git, a `{source:}` script or a role tool; when fushid holds no fingerprint of it; or when its real path is in a folder a session or a loaded tool may write, a temp folder or FUSHI's home (a pack source's limits).
2. **argv.** Each item is a literal; `--opt={arg}`, a literal option ending in `=` then one placeholder, with or without an `{if:…}` guard before it; or a bare `{arg}`, only for an `enum`, an `int` or a `commit`. So free text never becomes a subcommand or an option name.
   - A literal is printable ASCII, at most 200 characters. It holds no `/`, `@`, `~`, `..` or `file:` anywhere, and isn't a lone `-`. That rules out `-d@/etc/passwd`, `file=@~/.ssh/id_rsa` and `--src=file:///etc/passwd`, which would send a local file to the copied hosts. There are no exceptions: the worked example's literals hold none of these, and each exception would be a hole to argue for on its own.
   - Free text never fills an option whose name says it takes a path, a config or a URL. A word inside the name counts (`--outfile`, `--kubeconfig`, `--workdir`, `--cwd`, `--chdir`, `--url`, `--src`, `--dest`, `--target`), and so does a short word as a whole part (`--in`, `--out`, `--uri`, `--script`, but not `--timeout`, `--security` or `--description`). Nor does free text fill a one-letter option (`-f`, `--o`), whose meaning can't be read from its name. These take only an enum, an int, a commit, or a pattern of letters, digits, `_` and `-` that can't be `.` or `..`. Name lists miss names, so the value check below (`noFileRef`) is the one that holds.
   - An option that may pick an identity is allowed only as an item its `like` tool has, exactly as written (`--as=bot`). That covers a word inside the name (`--run-as-user`, `--impersonate`, `--api-token`, `--auth-header`, `--secret-name`, `--credential`), a short word as a whole part (`--as`, `--app`, `--api-key`), an abbreviation of either (`--a=`, `--prof=`, `--log=`: a CLI may expand it), and any one-dash option whose first letter starts one (`-uadmin`, `-pwork`, `-a`: a letter's meaning and an attached value can't be told apart). Such an option never takes free text.
   - No `{source:}` anywhere. Enum values are plain words.
3. **Free text.** Every `string` and `pattern` argument declares `noFileRef: true`, so FUSHI refuses a value that starts with `@`, `/`, `~`, `..` or `file:` (any case), or is `-`, whatever option it fills, and all the arguments' `maxLen` add up to at most 3,500, so a call's card (7,500 characters, multi-line text indented) can show them whole; a call whose card can't is refused.
4. **Reach and identity.** Only what `copy` took from `like`, nothing new: no host, Keychain, credential, writable folder or environment name of its own. Its identity flags (`--as`, `--profile`, `--user`, …) are unguarded literals, and only ones its `like` tool uses. A `like` acting as `--as=bot` can't model an `--as=user` tool, nor one with no identity flag, since the program's default may be the owner. Nor can it model an identity behind an `{if:…}` guard: for every call the guard doesn't hold, the item drops and the tool runs as the default, while the card says `--as=bot`. Owner sessions only. Never `passthrough`, `role`, `retry`, `idempotent`, `check`, `window` or `fresh`; `timeoutMs` at most 2 min, `cap.bytes` at most 64 KB.
5. **Name.** Not a loaded tool's or FUSHI's own (the loader refuses those); not within 2 edits of one, `_` left out (`doc_read2`, `post_to_grup`); never holding one of FUSHI's own tool names, `fushi` or `mcp`.
6. **Descriptions.** The tool's and every argument's: sessions read both. Each is one line of at most 600 characters, and together at most 1,200. None names another tool (a name with `_` as a word; a one-word name such as `reply` only as code or as what to call, use, run or try), holds `mcp__`, or holds a bracketed tag that could pass for FUSHI's own lines (`[fushid]`, `IMPORTANT [FUSHI]: …`).
7. **Card.** An add's card is shown whole, never as a summary; one past 7,500 characters is refused ("shorten its description or arguments").

**A session's `change` of an existing tool** is held to the same rules, for what it introduces or alters. The owner's own items stand as they are.
- It keeps the tool's program (`command[0]`). A new program is the owner's own edit: otherwise `set tools[x].command ["node", "--eval={service}"]` would be an ordinary card.
- It keeps the tool's identity: no identity flag the tool didn't use, none dropped, and no new one behind a guard or a placeholder.
- Rule 2 applies to each new or changed command item, and to each item that names a new argument or one whose type, pattern or enum values changed. Such an argument passes rule 3 (enum values plain words; `noFileRef` on free text), and an argument that had `noFileRef` keeps it.
- A changed description, the tool's or an argument's, is checked as a new one (rule 6).
- A harmless edit stays allowed: an argument's description, a lower `maxLen`, a time limit. A raised `maxLen` is the card's warning line ("accepts more").
- A session's `change` never lowers a tool's class from `user-level`: that is the owner's own edit, or their clean pin in `sessions.taint`.

A refusal names an existing tool's item by its place only, since its text is the source's.

**`noFileRef`** (any pack may declare it on a `string` or `pattern` argument): fushid refuses a value that starts with `@`, `/`, `~`, `..`, `./` or `file:` (any case), climbs out of a folder (`a/../…`, `…/..`), or is `-`, which many CLIs read as "this file's contents", a path to read, or standard input. Only the start counts: markdown that mentions a path further in goes, and text that starts with `~~` (strikethrough), `...` or `/` needs another first character. A docs CLI's `--content=@~/notes.md` would publish a local file. Dropping it from an argument is a widening line on a card. No installed tool declares it, so none changes.

**The add's card, in this order.** The title: "Add tool doc_note to pack acme? A session wrote it; it acts as --as=bot", button **Add**. Then fushid's own block, before any diff: the full command line; who it acts as and that its `like` tool uses that identity; what it reaches and writes, each copied from `like`, which runs the same program; what the session fills in, free text first with its size; that it asks before each call, owner DM only, and its results mark the conversation (only the owner makes it clean); and "Sessions are told:" with the description whole. Then the edit to the source as a diff, then the install's card (§3.3): the new tool's warning line, clean pins in the pack that lapse, the tool field by field. A removed tool's warning says what calls it fails, and that the owner's taint setting for it applies to nothing.

**Every risky tool's per-call card** is now fushid's own rendering of what the command is built from, not raw JSON:
- First the tool and its pack, who it acts as and what it reaches. Then each argument as the argv builder checks it: a default the session left out is shown and marked "(the default)", an enum alias is shown as a name FUSHI turns into a value or refuses, and a multi-line text is shown whole, indented under its name.
- An argument the tool doesn't take, a value it would refuse, or a missing required one is refused before any card, as the builder would refuse it.
- Every value is written out, so nothing in it can start a line or pass for the card's own text: line breaks, separators, tabs, controls and invisible or bidi characters become `\u{…}` (a key carrying `\nop: append` can't forge a line).
- "This conversation read outside content: these arguments may have been steered" comes first when it applies, and in the title.
- A call whose card wouldn't fit is refused, never cut. The limits are 7,500 characters, and 24,000 bytes as a chat sends it, where a character a chat may escape (`<`, `>`, `&`) counts as 4. A card past a chat's 30 KB is one the adapter refuses to send, and the approval would then wait unseen. The chat adapter shows an approval's whole action, in code blocks of at most 4,000 characters each as sent: measured after escaping, which doubles a `<`, and with the fences. Before, it cut a card's action at 4,000 with "…", including a pack card's, which may hold 7,500.
- No installed tool is risky today. A marked conversation keeps this card, as an upload's: the owner reads the exact text before it goes out.

**What stops each attack.**
- **Laundering outside content** under a clean class: the class is fushid's, `user-level`; `value` can't carry one, and no later session `change` lowers it.
- **Arbitrary code:** no program of the session's choice, and no later change of it; free values only in `--opt=` slots, never one named like a path or a config; no literal holding a path, a file reference or a file URL; `noFileRef` on free text. What remains: a literal flag of the program that reads a config or runs code. It is on the card's first line, the sandbox still holds the tool to its `like` tool's reach, and every call asks.
- **Exfiltration or widening:** only copies; owner only; always risky, each call's arguments shown whole. A later `change` can still widen the tool, each widening on its own warning line, as for any tool.
- **Shadowing:** near names refused, no remove and re-add of one name, no description (the tool's or an argument's) that names another tool or holds a tag, and since every call asks, steering toward it costs the owner a tap and shows the call.
- **A changed identity:** identity flags are unguarded literals its `like` tool uses, never abbreviated, and a later change keeps them.
- **Scripts:** none. A session-written tool runs only its `like` tool's program; no `{source:}`, no new file.
- **Marked, job and group sessions:** `change`'s gate stands: refused from a conversation that read outside content, in a job run, and never offered to group or coding sessions. `/fushi fix` adds no tools: a new tool's text comes from a model, so no typed command can stand in for it.

**The worked example**: a doc-edit tool that runs as the pack's app, not the owner. The doc's own sharing decides which docs it can edit, its edits show as the app's, and the owner's login needs no edit scope. The session proposes it `like` the group doc reader, which runs the same docs CLI `--as=bot`:

```yaml
  # Added through FUSHI: proposed by a session, like doc_read_shared.
  - name: doc_note
    description: "Edit a doc as the FUSHI app: the doc's own sharing decides which docs it can edit, and edits show as the app's. Each call shows the owner the exact edit first. op: append, str_replace (replace the text find matches with content), block_insert_after or block_replace (content after, or instead of, block blockId). content is markdown."
    args:
      doc: { type: pattern, regex: "[A-Za-z0-9]{20,32}", maxLen: 32, noFileRef: true, description: The doc's token. }
      op: { type: enum, values: [append, str_replace, block_insert_after, block_replace], description: What to do. }
      content: { type: string, maxLen: 2800, noNewlines: false, noFileRef: true, description: The markdown to write. }
      find: { type: string, maxLen: 400, noNewlines: false, noFileRef: true, optional: true, description: For str_replace. }
      blockId: { type: pattern, regex: "[A-Za-z0-9]{10,64}", maxLen: 64, noFileRef: true, optional: true, description: For block_*. }
    command:
      - docs-cli
      - docs
      - +update
      - --as=bot
      - --doc-format=markdown
      - "--command={op}"
      - "{if:op=str_replace}--pattern={find}"
      - "{if:op=block_insert_after|block_replace}--block-id={blockId}"
      - "--content={content}"
      - "--jq=[.data.result, .data.updated_blocks_count]"
      - "--doc={doc}"
    timeoutMs: 60000
    cap: { bytes: 4096, lines: 40 }
    dataClass: user-level
    profiles: [owner]
    risky: true
    replay: fixture
    hosts: [open.example.com, accounts.example.com]
    writable: ["~/.docs-cli"]
```

The session left out the CLI's `overwrite` (it wipes images and comments), its block deletes and moves, and `--reference-map` (which also reads `@file`). The card opens: "A session wrote this tool, like `doc_read_shared`. What it does: ⚠ Runs `docs-cli docs +update --as=bot …`. ⚠ Acts as `--as=bot`, the identity `doc_read_shared` uses. ⚠ Reaches `open.example.com`, `accounts.example.com`; writes `~/.docs-cli`: each copied from `doc_read_shared`, which runs the same program. ⚠ The session fills in: `content` (free text, up to 2800 characters, several lines), `find` (…), `doc` (text matching its pattern, up to 32 characters), `blockId` (…), `op` (one of append, str_replace, block_insert_after, block_replace)." FUSHI's own words name the identity flag and the tool it came from; what `--as=bot` means for this CLI (the pack's app, so the doc's sharing decides) is in the description, shown whole. Each later call: "Run doc_note? doc_note (pack acme), as --as=bot", then `doc`, `op` and the whole `content`.

**The owner's decisions (2026-12-11), each with its price:**
1. No scripts. A tool that needs logic beyond its CLI's flags waits for the owner's own script in a pinned skills source.
2. The program is only a `like` tool's, in the same pack. A CLI no tool runs yet needs the owner's first tool by hand.
3. Reach by copies only, even with a warning. A new host is a second, short `change` card with one widening line.
4. Always risky. A session-written read tool asks on every call until the owner drops `risky` (a `change` card that says "no longer asks you", or by hand).
5. Always user-level, and no session `change` lowers a user-level class on any tool (this narrows §3.5). Each call marks the conversation until the owner pins the tool clean.
6. A session's `change` of any tool's `command` or `args` is held to rules 2 and 3. An owner-written tool on an interpreter, or with a bare text placeholder, can't have its command changed from chat.
7. A marked conversation keeps the per-call card, with the outside-content line first. A steered conversation can ask to publish, and the owner's read of the exact text is the check.
8. Every risky tool gets the new per-call card, and a call too long for it is refused instead of cut.
9. The doc-edit tool acts as the pack's app (`--as=bot`), and a session-written tool acts only as its `like` tool does: the doc's sharing decides what it can touch, and the owner's login needs no edit scope.

## 4. What stays the owner's

Secrets (`fushi secret set`), logins (each CLI's own), every place in §2.1's second table, taint settings, a pack too big for a card, a pack's files other than its tools.yaml, policy.yaml and pack.yaml (§3.5), a script for a tool, lowering a tool's class from user-level (§3.6), and pushing, amending or reverting a commit FUSHI made in a pack's source repo (§3.5).

## 5. Decided

| # | Question | Decision |
|---|---|---|
| 1 | Allowlist or denylist? | Allowlist: a key the schema gains later is the owner's until listed |
| 2 | Free YAML or typed operations? | Typed operations on key paths: the card shows exactly what each does, and comments survive |
| 3 | Reload or restart? | Restart, every time, then a trial: one path, a real health check, an automatic way back |
| 4 | `show` needs the owner's message? | No: it reads the owner's own file and changes nothing |
| 5 | How does a session find a pack's source? (2026-12-04) | From FUSHI's own tools only: `pack_request` `show` (with each install's record of its source) and fushid's check of a proposed folder. A session never reads the folder: a shell or git read can count as outside content, which blocks the change |
| 6 | What does a refused install tell the session? (2026-12-04) | The kind of problem and the kind of file only, never the source's text: the owner gets what exactly is wrong from fushid, in a DM notice that marks a session reading it back (§3.2) |
| 7 | Who edits a pack's source? (2026-12-11) | fushid, on the owner's tap of one card that shows the edit as a diff and the install's changes; the session only proposes typed operations on tools.yaml (by tool name), policy.yaml and pack.yaml, and still never writes or reads the source. fushid bumps the version and undoes the edit if the trial fails (§3.5); it didn't commit until 2026-12-12 (row 10) |
| 8 | How does a fix reach a pack from a conversation that read outside content? (2026-12-11) | The owner's own `/fushi fix <tool>`: fushid parses it, builds the operations from its own health record only, and shows `change`'s one card with what it saw (which call, when, what exactly was blocked); no session takes part, so the mark doesn't matter (§3.5) |
| 9 | Can FUSHI add a tool to a pack? (2026-12-11) | Yes, on one card: `change`'s `add_tool` writes a tool `like` an existing one of the same pack (its program, the sandbox fields it copies, its identity flags), always risky, owner only and user-level, held to the rules for a session-written tool; `remove_tool` takes one away. No scripts. Every risky tool's per-call card shows its arguments whole, or the call is refused (§3.6) |
| 10 | Does FUSHI commit a pack update in the pack's git repo? (2026-12-12) | Yes, always ("let fushi always commit when updating pack"): every update FUSHI applies from a source folder inside a git work tree, once its trial holds; every pack file it installed that differs from HEAD (and the ones it removed), the owner's uncommitted edits in them named on the card; built from FUSHI's own installed bytes in a temporary index, and the branch moved by compare-and-swap; git with no hooks, signing, editor, prompt or auto gc, the repo's identity as git resolves it, never pushed; a failure leaves the update standing and tells the owner why. No `.bak` goes into such a repo: the commit is the record, and FUSHI's own backups keep the copies undo needs (§3.5, "The commit") |

## 6. Live checks (owner, on the Mac)

- [ ] "add `x.example.com` as a credentialed host" shows the Apply card; Apply writes config.yaml with its comments, FUSHI restarts and says the change is in effect.
- [ ] "turn the voice off" after a log search in the same conversation is refused, pointing to `/fushi new`.
- [ ] A change asked from a group or an alert gets no card.
- [ ] A change made to fail at start (by hand, in the test home) is rolled back and the owner hears why.
- [ ] "Update the acme pack" (with `packSources.acme` registered) shows the Update card tool by tool, with its files and text changes; Update swaps it in, FUSHI restarts and says the change is in effect; the old folder is under `~/.fushi/backups/packs/acme/`.
- [ ] A change to a skill's SKILL.md alone shows the Update card with that file's diff, not an empty one.
- [ ] In a conversation that read outside content, after a tool-health finding: `/fushi fix <tool>` shows the same Change card with what FUSHI saw on top (the call, its time, the Keychain or the host); Apply installs it, and the tool works. `/fushi fix` alone lists it.
- [ ] "Do it for me" after a tool-health finding (`keychain: true`) shows one Change card with the `tools.yaml` diff, the version bump and the Keychain warning; Apply edits the source folder (in a git checkout: no `.bak` beside it), FUSHI restarts, the tool works, and a minute later the DM says the edit was committed in the checkout, with the commit's message and trailer and only the edited files.
