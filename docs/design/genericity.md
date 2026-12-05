# FUSHI as a generic project: extension points, contracts and migration

Status: **decided** (2026-11-20) after an independent review; PR 0 done (#1). Appendix B lists what changed in revision 2 and which review points were changed or rejected.

Written against `main` at `85a0904`; every `file:line` points there. "To build" marks something that doesn't exist yet. The doc names no company and no internal host: the private pack is "a company pack".

## 0. Summary

FUSHI's core is mostly generic already. It has real seams:
- the chat adapter contract (`src/core/adapter/contract.ts`);
- the runtime port (`src/core/runtime/port.ts`);
- the manifest runner's sandbox port (`RunnerSandbox`, `src/core/manifests/sandbox.ts:46`);
- the pack loader (`src/core/packs/load.ts`).

What isn't generic falls into four groups:

1. **The seams leak.**
   - The daemon wires Lark in by name.
   - Core holds Lark's limits as constants: the 30 KB card, the whole-second history window, the markdown code rule.
   - macOS paths and tools sit inside core modules.
   - Core knows Claude Code specifics: the `<sandbox_violations>` block, the `claude_code` prompt preset, plugin snapshots, transcript folders, model aliases.
2. **One seam is missing.** There's no platform layer. The service manager, the image tools, the notifier and the OS sandbox are each chosen with `process.platform` at the point of use.
3. **Company-shaped words in core.** `companyHosts`, `TOOL_ROLES = ["mr_open_draft", …]`, an upstream repo constant that names a personal account, and "the Mac" in user-facing text.
4. **Closed sets that block M1.** The profile set is `owner | group | coding`, both in TypeScript (`src/core/registry/sessions.ts:10`) and as a DB `CHECK` (`src/core/registry/migrations.ts:227`). The ACL assumes "every allowlisted chat is a group" (`src/core/config/schema.ts:18`). A DM goes only to the owner (`src/core/adapter/membership.ts:63-64`). Config and ACL files carry no schema version.

The plan has four parts:
- **First, pin today's behaviour.** PR 0 adds golden files, and every refactor PR proves "no behaviour change" against them.
- **Then fix the adapter seam** with a static module map, and prove the contract with a real second adapter (Slack) before naming it or writing a guide for it.
- **Then probe Linux before shaping a platform port.** A small port covers service, notify and images; the sandbox port is shaped after bubblewrap has been tried.
- **Then cut packs and config to the least versioned format** onboarding needs: a `schemaVersion` and today's fields.

M1 features add their own surface, each in the M1 feature PR that uses it. §4.5 sketches that surface and isn't normative.

17 PRs in all (§6). Five of them gate M1 work: PR 0 (goldens), PR 1 (module map), PR 11 (pack schema version), PR 12 (profile registry) and PR 14 (config and ACL schema version).

## 1. Scope

### 1.1 Who an install serves

- **One owner per install (tier T0).** One person runs `fushid` on their own machine, holds every owner power, and is the only one who approves risky actions. One persona per process, as today.
- **Other people interact at tiers T1 Team, T2 Internal guest (partners or colleagues) and T3 External.** T3 is dropped before the model. Through M1, people reach FUSHI:
  - as members of allowlisted groups (M0);
  - in their own **colleague DM** (M1), a session profile of its own with typed tools only;
  - as **audience groups** (team, partners, colleagues) that set code disclosure (M1);
  - as **entitled responders** (team list, oncall shift, incident grant) for user-level detail (M1).
- **Data labels** (aggregate or user-level, plus residency) only go up, and they limit where replies may go (M1).

So nothing in this plan may assume "every non-owner is a group member", "a DM is the owner's", or "the asker is the owner". §3.6 lists where code assumes this today, and names the M1 PR that changes each one.

### 1.2 What "generic" promises

- **Nothing company-specific in the public repo.** No company names, internal hosts, CLIs, alert card shapes, regions or compliance rules in tracked files. They come in a pack or in the install's own config.
- **A chat platform that meets the adapter contract can be served.** §4.1.6 says which MUSTs a test suite checks and which rest on a live check and review.
- **An OS whose platform implementation gives the sandbox guarantees (§4.3.3) runs FUSHI with the same safeguards.** A guarantee it can't give means a refusal, never a quiet downgrade. `NO_SANDBOX` already works this way (`src/core/manifests/sandbox.ts:165`).
- **Safeguards stay in core.** No extension can switch off any of these, and an extension can only supply what they need, or refuse:
  - the guard, the Rule of Two, the network floor and taint;
  - the reply checks, card tokens and the outbox;
  - the membership check.
- **Packs have a versioned format** (`schemaVersion`, §4.4). A pack written for one schema version loads on every later fushid that reads that version.

### 1.3 What "generic" doesn't promise

- **Several owners or tenants in one install.** A team that wants several owners runs several installs.
- **Several chat platforms live at once.** One adapter is active per install (`LiveAdapter`, `src/daemon/compose.ts:209`). The registry records which one, and a start with a different adapter is refused (§4.0).
- **A hosted or server deployment.** It runs on the owner's machine: macOS now, and Linux once phase C lands. The server stage stays [Later].
- **Loading third-party code.** Adapters, runtimes and platforms are first-party modules in the repo (§1.4). A loader for installable code is out of scope: it would clash with M1's plan to sign `fushid` as one executable that alone may read the Keychain secret (design line 1691).
- **A public runtime port.** The runtime port is internal and unversioned for this release (§4.2).
- **Windows.**
- **Equal features on every platform.** Capabilities differ (stickers, top notices, asker-only messages). The core falls back as `src/core/adapter/forms.ts` does today, and no fallback may weaken a safeguard.

### 1.4 Trust model

| Kind | Trust | What pins it | What the core checks anyway |
|---|---|---|---|
| Chat adapters, runtimes, platform modules | **Trusted first-party code**, reviewed in this repo, running inside `fushid` with the bot secret | Code review, the release tag, the contract suites | Every MUST a test can check (§4.1.6 "suite-checked"). The rest are **attestations**: a live check and review, recorded in the PR |
| Packs | **Owner-reviewed content, as trusted as a script the owner chose to run.** Manifests become argv that runs CLIs; skills steer owner sessions that have a shell; policy steers routing and checks | The owner's review, then the lock's pins and content hashes (`src/core/packs/lock.ts`, `fingerprints.ts`, `sources.ts`) | Schema checks at load, the manifest runner's sandbox and argv rules, reserved names, secret scan of docs. A pack can **add** checks; it can't remove one, add prompt text or widen a sandbox |
| Install config (`config.yaml`, `acl.yaml`, `repos.yaml`) | The owner's own words, at the terminal or on a card | File permissions, the floor (no session writes them) | Schema checks, refused on error |

The pack loader's own comment calls a pack "data, never code" (`src/core/packs/load.ts:4`). This doc doesn't. fushid doesn't import a pack, but what a pack holds is run or followed, so the review is what makes it safe.

## 2. Layers

| Layer | Holds | Today | Change in this plan |
|---|---|---|---|
| **Core** | Sessions, routing, the guard, the network floor and the Rule of Two, taint, the reply checks, cards and approvals, the outbox, the registry, the scheduler, topics, knowledge access, releases and upgrades. Also the OS-keyed **tables**: risk rules, never-writable paths, credential stores, shared read-denies, developer-tool folders, and the secret store and child environment | `src/core/*` | Loses Lark names and limits (§3.1) and the company-shaped names (§3.5); OS facts become tables keyed by OS |
| **Chat adapter** | One platform's identities, events, rendering, escaping, membership and fitting | `src/adapters/lark` (4,322 lines) | `fits`, an exact `readHistory`, extra detectors and `tenancy` (§4.1); the facet split only after Slack |
| **Agent runtime** | The agent SDK: process, streaming, hooks, mapping the session sandbox, side models | `src/runtimes/claude` | Internal and unversioned for this release; the leaks into core are listed (§3.4), with what a future port needs |
| **Platform** | Service manager, OS sandbox for FUSHI's own runners, image tools, notifier, path aliases, doctor | Scattered (§3.3) | New `src/platform/`, in two steps around a Linux spike (§4.3) |
| **Packs** | Tools and manifests, passthrough, skills, knowledge, alert-source policy | `packs/*`, `~/.fushi/packs/*` | `schemaVersion` plus today's fields (§4.4) |
| **Install config** | Owner, persona, chats, repos, host classifications, upgrade source | `~/.fushi/personas/<p>/*.yaml` | `schemaVersion` in `config.yaml` and `acl.yaml` (PR 14); `companyHosts` → `internalHosts` with an alias (PR 13, as PR A); `adapter:` key (PR 1) |

The M1 ports (pager, entitlement sources, the desktop client, the code reviewer, Keychain, pack sync and variants) are sketched in §4.5, each with the M1 PR that adds it.

## 3. Inventory

Each row gives the `file:line`, what it assumes, and where it belongs:
- **A**: the chat adapter contract;
- **R**: the runtime (internal);
- **P**: the platform layer;
- **K**: a pack;
- **C**: install config;
- **Core**: keep in core because it is generic, or turn it into a core table keyed by OS (the reason is given);
- **Text**: wording only, fixed by rewording.

Two marks:
- **B**: the fix changes behaviour or output;
- **M1**: blocks an M1 feature.

### 3.1 Lark outside `src/adapters/lark` (27 files)

A case-insensitive grep of `src` outside `src/adapters/lark/` for the platform's names lists 27 files: 13 have behaviour, 14 have wording only.

**Behaviour: the boundary leaks**

| # | Where | Assumes | Home |
|---|---|---|---|
| L1 | `src/core/config/ids.ts:6` `KNOWN_ADAPTERS = ["lark"]` | The build knows one adapter by name; every ACL and ID check uses this list | A: the names come from the module map compose was given (PR 1) |
| L2 | `src/daemon/compose.ts:20`, `:819-872`, `:904` | `createLarkAdapter` and `LARK_REQUIRED_SECRETS` wired in by name; `adapters: [lark]` | A: compose takes a module map; `config.adapter` picks one (PR 1) |
| L3 | `src/daemon/compose.ts:209-221` `LiveAdapter` | One adapter slot | Core: one slot is the scope (§1.3); record the adapter's name in the registry and refuse a start with another (PR 1) |
| L4 | `src/daemon/config.ts:2`, `:88` | `fushid --check` checks Lark's secrets | A: the module's `requiredSecrets` (PR 1) |
| L5 | `src/daemon/adapter-check.ts:1-110`, incl. `--to lark:<union_id>` at `:68` | The live check is Lark's | A: moves to `src/adapters/lark/check.ts` as the module's `liveCheck`; `fushid --adapter-check` dispatches (PR 1) |
| L6 | `src/core/process/shellenv.ts:37` `NEVER` lists the Lark SDK's two app-credential prefixes and `FUSHI_SECRET_` | Core names the bot's credential variables | A: `NEVER` becomes `FUSHI_SECRET_`, plus every module's `requiredSecrets` names, plus its `secretEnvPatterns` (PR 1). **Safeguard-relevant:** without this, a second adapter's token could reach a child process |
| L7 | `src/core/replychecks/checks.ts:54`, `:71-80` `fencedCodeLine` | Lark markdown's rule for what renders as code (a fence, or a 4-space indent that isn't a nested list) decides the group code check | Core keeps a **conservative detector** (today's rule, which also catches a fence anywhere). The adapter may **add** lines (`extraCodeLines?`); the check holds a reply if either finds a line (PR 2) |
| L8 | `src/core/replychecks/fields.ts:46-53` `POST_CARD_MAX_CHARS = 3_000` | Sized so that a fully escaped card fits Lark's 30 KB | Core keeps the 3,000 cap as policy: it keeps a card readable on the approval card. A: `fits(message)` decides whether the platform takes it; `post_to_group` refuses a card that doesn't fit, never cuts it (PR 2) |
| L9 | `src/core/commands/index.ts:99` `SETUP_LIST_ROWS = 10` | Lark's 30 KB card limit | A: core splits the setup list until each part `fits` (PR 2) |
| L10 | `src/core/commands/parse.ts:40-43` (a private-use stand-in for mentions) | "The Lark adapter drops them from message text" | A: a contract MUST (§4.1.6 M7), checked by a contract test (PR 2) |
| L11 | `src/core/adapter/chatlog.ts:101` | Lark's history window is in whole seconds, so core reads extra and cuts at the millisecond | A: `readHistory` is **exact** (`since`/`until` to the millisecond). The adapter over-reads and trims; the core-side trim goes (PR 2) |
| L12 | `src/core/scheduler/scheduler.ts:110-111` `WAKE_GAP_MS = 20_000` "(the Lark adapter's threshold)" | The scheduler copies the adapter's sleep-detection constant | Core: the scheduler's own constant; reword the comment (PR 2) |
| L13 | `src/core/replychecks/links.ts:1-5` | "The Lark send API has no per-message switch for previews", so links are always stripped | Core keeps stripping in every case, with a conservative link detector. The adapter may **add** links its renderer makes (`extraLinks?`), never remove one (PR 2) |

**Wording only (Text)**

| # | Where | What |
|---|---|---|
| L14 | `src/core/config/ids.ts:1` | Example `lark:ou_1` |
| L15 | `src/core/evals/cut.ts:193` | Example in a comment; the logic strips any prefix (Core) |
| L16 | `src/core/adapter/content.ts:2-3` | Placeholder examples `lark:om_1/img_2` |
| L17 | `src/core/adapter/backfill.ts:1-3`, `src/daemon/compose.ts:780`, `:802` | "Lark doesn't reliably redeliver": the capability already decides |
| L18 | `src/core/adapter/alertpoll.ts:2`, `src/core/registry/migrations.ts:1203`, `src/core/config/schema.ts:235` | "Lark's long connection never does": `botMessagesPushed` already decides |
| L19 | `src/core/replychecks/outbox.ts:2` | "Lark's `uuid`" |
| L20 | `src/core/stickers/frames.ts:2` | "Lark sends animated WebP" |
| L21 | `src/core/adapter/contract.ts:715` | `e.g. lark` |
| L22 | `src/daemon/lifecycle.ts:21`, `src/daemon/main.ts:3`, `:5`, `src/daemon/compose.ts:7`, `:164`, `:1575` | Comments naming Lark as the adapter |
| L23 | `src/cli/commands.ts:1292`, `src/cli/help.ts:266` | Usage example `LARK_APP_SECRET`; list the active module's names instead |
| L24 | `src/adapters/fake/index.ts:2`, `:73`, `:136`, `:151-153`, `:429`, `src/adapters/replay/index.ts:2` | The fake copies Lark's behaviour; keep it, and add a second fake under another prefix (PR 1) |

### 3.2 Lark-isms inside the contract itself

The contract has the right shape, but some types treat one platform's features as universal. Changes here wait until Slack has been written against the contract (PR 4). The M1 rows wait for their M1 PRs.

| # | Where | Assumes | Change, and when |
|---|---|---|---|
| LC1 | `contract.ts:800-809`: `setTopNotice`, `pin`, `unpin` and `pinnedMessages` are required methods | Every adapter implements them, even with the capability off | Optional methods, present exactly when the capability is set (PR 4) |
| LC2 | `contract.ts:812-820`: `openProgress`, `updateProgress` and `closeProgress` are required | Same | Optional, tied to `progressCards` (PR 4) |
| LC3 | `contract.ts:399` `ReactEmoji` (eight named reactions) | A fixed palette | Keep: it's core's vocabulary. The adapter maps it, and `forms.ts` falls back to text |
| LC4 | `contract.ts:16`, `:66-70`, `:187-188`, `:507-541` (stickers, `sticker_card`) | Stickers are a platform feature | An optional facet (PR 4) |
| LC5 | `contract.ts:198-199`, `:455-466` `suggestedKind: "team" \| "oncall"` | The setup card knows the M0 group kinds | Keep until ACL v2 (M1 colleague DMs PR) |
| LC6 | `contract.ts:236-241` `ContactAccess.missingScopes` | Lark's permission model | Keep: already "the platform's names" |
| LC7 | `contract.ts:143`, `:264`, `:405`, `:646`, `CardActionEvent.tenantId` | Every platform has a tenant, and "outside" means another tenant | Add `tenancy: "verified" \| "none"` and define `tenantId` (§4.1.2) in PR 2. With `none`, groups are served only with a full roster |
| LC8 | `contract.ts:17-18` `askerOnly`, with no send target for it | Asker-only messages can't be addressed. **M1** | Deferred to the M1 "data labels and asker-only" PR. Not in M0 either way: Slack's ephemeral messages can't be edited, and approvals and progress need edits |
| LC9 | `contract.ts:375-381` `dm` target, and ChatOut lets only the owner through | A DM is the owner's. **M1** | Deferred to the M1 "colleague DMs and tiers" PR; the target type stays as is until then |
| LC10 | `contract.ts:345-350` `BotMenuEvent` | Lark's bot menu | Keep as a generic platform-menu click that is audited and ignored |
| LC11 | `contract.ts:292-307` `CardPurpose`, a closed union of 15 | Every new core card changes the contract | Keep closed: adapters render by form, not purpose |

### 3.3 macOS outside a platform layer

A grep for macOS terms finds 58 files under `src/`: 25 with macOS behaviour and 33 with wording only. The terms are `launchd`, `launchctl`, `LaunchAgent`, `Keychain`, `sandbox-exec`, `Seatbelt`, `sips`, `darwin`, `Library/`, `pmset`, `osascript`, `caffeinate`, `homebrew`, `xcrun`, `/private/`, `\bMac\b` and `macOS`.

The platform port stays small (§4.3): service, sandbox, images, notify, path aliases and doctor. The rest becomes **core tables keyed by OS**: plain data in core, chosen by `process.platform` in one place. A table entry for another OS is harmless, and keeping the tables in core keeps them under the floor's review.

**Service manager (launchd): P**

| # | Where | Assumes | Home |
|---|---|---|---|
| M1 | `src/cli/launchd.ts:1-330` (label, plist, `LAUNCHD_PATH` at `:10`, `plistFile` at `:16-18`, `launchctl print` at `:317`) | launchd is the service manager | P: `ServiceManager` (§4.3.1), moved to `src/platform/darwin/launchd.ts` (PR 6) |
| M2 | `src/cli/install.ts:47`, `:251-273`, `:356`, `:425-434`, `:479-550` | install, uninstall, shutdown and restart drive `launchctl`; refused off darwin | P (PR 6) |
| M3 | `src/cli/doctor.ts:14`, `:148-170` `launchdChecks` | Doctor checks the LaunchAgent | P: `doctor()` (PR 6) |
| M4 | `src/cli/commands.ts:33`, `:96-117`, `:147-148` | `fushi status` prints launchd's line | P (PR 6) |
| M5 | `src/daemon/status.ts:63-71` `supervisorOf` reads `XPC_SERVICE_NAME` | launchd marks a supervised start | P: `supervised(env)` (PR 6) |
| M6 | `protocol/v1.ts:621-622` `supervisor: enum(["launchd","manual"])`, `src/daemon/console.ts:63` | **A protocol enum names the service manager.** The protocol's own rule makes adding a value breaking (`protocol/v1.ts:7`) | An additive field `service: { kind: string }`; `supervisor` stays, and reports `manual` for any other manager (PR 7, **B**: additive) |
| M7 | `src/daemon/main.ts:13-17`, `:156-175` (exit 78, 75 and 70; the `osascript` note when a start is refused) | launchd's `KeepAlive` and `ThrottleInterval`; macOS notifications | Core keeps the exit codes. P maps them (§4.3.1), and the note goes through `notify` (PR 6) |
| M8 | `src/daemon/shutdown.ts:2-19` | A 15 s deadline inside launchd's `ExitTimeOut` of 20 s | P: `stopTimeoutMs` (PR 6) |
| M9 | `src/daemon/logs.ts:1-29`, `src/core/config/load.ts:57`, `src/daemon/compose.ts:294` | launchd writes stdout to files that fushid rotates | P: `logs: "files" \| "journal"` (PR 6) |
| M10 | `src/core/upgrade/files.ts:19`, `src/core/upgrade/trial.ts:85`, `src/core/protocol/handlers.ts:118`, `src/cli/help.ts:276-297` | launchd restarts on exit 75 | Core: the exit codes stay; reword |

**Secrets: Core**

| # | Where | Assumes | Home |
|---|---|---|---|
| M11 | `src/core/secrets/file.ts:1-130` | An owner-only file. **This is not Keychain:** the M0 store is the file, and Keychain is M1 | Core keeps `Secrets`, the file store and `childEnv`. The M1 Keychain PR adds a `SecretStore` interface in core with a darwin backend (§4.5) |
| M12 | `src/core/sessions/profiles.ts:564-590` `secretReadDenies` (`~/Library/Keychains`, `/Library/Keychains`, `/etc/krb5.keytab`, `krb5cc*`); `src/core/risk/classify.ts:298`, `:905-916` (`security dump-keychain` and others) | Where an OS keeps credentials | Core table keyed by OS (`CREDENTIAL_STORES.darwin`, `.linux`: `~/.local/share/keyrings`, `~/.gnupg`), with the Kerberos entries common to both (PR 9) |

**Sandbox for FUSHI's own runners: P, after the Linux spike**

| # | Where | Assumes | Home |
|---|---|---|---|
| M13 | `src/core/manifests/sandbox.ts:1-174` (`SANDBOX_EXEC` `:53`, `seatbeltProfile` `:59-67`, `writeScopeRules` `:79-95`, `macSandbox` `:112-138`, `linuxSandbox` `:140-162`, `platformSandbox` `:170-174`) | The manifest runner's sandbox is generated Seatbelt. Linux gets `unshare --net` only and refuses hosts and write scopes | `RunnerSandbox` (`:46`) **stays as it is** until PR 8 has built bubblewrap behind it. Then PR 9 moves it to `src/platform/` with the feature set PR 8 learned (§4.3.3) |
| M14 | `src/core/manifests/run.ts:106-108` `WRAPPER_EXEC` parses `sandbox-exec: execvp() …` | The wrapper's error text | P (PR 9) |
| M15 | `src/core/workspace/setup.ts:5-16`, `:122-160` `setupProfile`, `:191-259` (`macSetupRunner`, `refusingSetupRunner`) | Setup steps run under generated Seatbelt; refused off darwin | Core keeps the policy (which paths); P renders it (PRs 8, 9) |
| M16 | `src/core/workspace/setup.ts:146` `/private/tmp/pnpm-…-locks-<uid>` | pnpm's lock path on macOS | Core (pnpm's rule) plus P path aliases (M18) |
| M17 | `src/core/manifests/schema.ts:58` (`osascript` among the refused programs), `:64`, `:70` (`DYLD_` beside `LD_`), `:365` (case-insensitive disk) | macOS facts in the manifest schema | Core: the union of both OSes' lists, since refusing more is safe; the case fold stays (it's safe on both) |

**The session's sandbox (through the runtime)**

| # | Where | Assumes | Home |
|---|---|---|---|
| M18 | `src/core/sessions/fspaths.ts:1-46` (`/tmp`, `/var` and `/etc` → `/private/*`) | macOS's top-level symlinks | P: `pathAliases()`; Linux returns none (PR 9) |
| M19 | `src/core/sessions/profiles.ts:476-479` `CODING_READ_DENY = ["/Volumes","/Users/Shared","/var/folders"]`, `:530-532` `/private/tmp` | Where shared data lives on macOS | Core table keyed by OS (linux: `/media`, `/mnt`, `/run/media`, `/run/user/<uid>`, `/tmp`) (PR 9) |
| M20 | `src/core/sessions/profiles.ts:481-510` `CLI_TMP_MAX_BYTES = 44`, `codingCliTmp` | Claude Code's per-uid temp folder | R (§3.4) |
| M21 | `src/core/process/devtools.ts:1-60`, `src/runtimes/claude/env.ts:90` | The xcrun shims read a cache in `/var/folders` | Core: it already returns `[]` off darwin. Keep it as an OS-keyed table |
| M22 | `src/core/sessions/prompt.ts:39-49` (bare `mktemp` ignores `$TMPDIR` on macOS; "LaunchAgents" in the prompt) | The prompt states macOS facts | Core: the lines become OS-keyed constants in `prompt.ts` (PR 9) |

**Write scope, risk rules, trust: Core tables**

| # | Where | Assumes | Home |
|---|---|---|---|
| M23 | `src/core/sessions/writescope.ts:8`, `:36` (`Library/LaunchAgents`), `:79`, `:95-115` (`Library/Application Support/Code/User`, `…/Cursor/User`, `Library/Services`) | The never-writable list is macOS's | Core table: the neutral entries plus each OS's (linux: `~/.config/systemd/user`, `~/.config/autostart`, `~/.local/share/applications`, `~/.config/Code/User`, `~/.config/Cursor/User`). **All OSes' entries apply on every OS** (§7 R6) |
| M24 | `src/core/workspace/repos.ts:7`, `:362` | A repo may not live in LaunchAgents | Core: same table |
| M25 | `src/core/grants/index.ts:471` | The grant card names LaunchAgents | Text from the same table |
| M26 | `src/core/risk/classify.ts:75`, `:646-648` (BSD `sed -i`), `:246`, `:279-314`, `:1110-1114` (`launchctl`), `:1134` (`pmset`), `:377` (`caffeinate` as a wrapper), `:398` (`chflags`, `xattr`) | macOS commands and paths in the risk classifier | Core table: add the Linux commands (`systemctl --user`, `loginctl`, `crontab`, `gsettings`, `secret-tool`). **The union applies on every OS** (PR 9) |
| M27 | `src/core/risk/trust.ts:309-310` `PROGRAM_DIRS` includes `/opt/homebrew/bin` | Homebrew's folder counts as a system folder | Core table keyed by OS |
| M28 | `src/core/sessions/activity.ts:377`, `:450`, `:461` | Step labels for macOS programs | Core: harmless; add the Linux ones |

**Installs, images, notifications**

| # | Where | Assumes | Home |
|---|---|---|---|
| M29 | `src/core/sessions/install.ts:6-37`, `:325`; `src/core/sessions/manager-requests.ts:87-134`; `manager-types.ts:251`; `src/core/approvals/desk.ts:736` | The install card's system package manager is Homebrew | Core: Homebrew if found (also on Linux), never `apt` or `dnf` (they need root) |
| M30 | `src/core/adapter/images.ts:6`, `:31`, `:74`, `:184-245` (`sips`) | Images are resized with `sips`, and not shown off darwin | P: `images` (§4.3.4); Linux uses ffmpeg (PRs 6, 10) |
| M31 | `src/core/stickers/frames.ts:7`, `:28-30`, `:200`, `:269-270` | Same, plus Homebrew's ffmpeg paths | P: `images` (PR 6) |
| M32 | `src/core/approvals/notify.ts:1-45` (`osascript`; elsewhere a log line only) | macOS notifications | P: `notify` (PR 6); the fixed text stays in core |

**Process and environment: Core**

| # | Where | Note |
|---|---|---|
| M33 | `src/core/process/shellenv.ts:2` | Reading the login shell once is also needed under systemd; reword |
| M34 | `src/core/process/git-safe.ts:88` | The case fold is safe on both |
| M35 | `src/core/protocol/socket.ts:3`, `:20` | Already stays under both OSes' socket path limits |
| M36 | `src/core/config/load.ts:51`, `:118` | Generic |

**Wording only: "the Mac" (Text).** These use one term, "this machine". Platform-specific nouns are dropped. The sites:
- `src/core/metrics/weekly.ts:27`, `:55`;
- `src/core/upgrade/upgrades.ts:261`, `:1183-1190`;
- `src/core/upgrade/releases.ts:32`;
- `src/core/evals/runs.ts:538`, `window.ts:8`, `store.ts:32`;
- `src/core/config/schema.ts:715`, `:794`;
- `src/core/workspace/worktrees.ts:79-81`, `:480`;
- `src/core/workspace/starter.ts:1163-1172`, `:1403`;
- `src/core/workspace/workspace.ts:363`, `:488`, `:509`;
- `src/core/workspace/repos.ts:9`, `:29-30`;
- `src/core/workspace/clones.ts:55`, `:1649`;
- `src/core/scheduler/scheduler.ts:4`, `:203`, `:444`, `:659`, `:1039`;
- `src/core/approvals/store.ts:8`, `:248`;
- `src/core/sessions/tools.ts:935`, `:1010`;
- `src/core/sessions/manager-requests.ts:87-89`;
- `src/runtimes/claude/route-model.ts:97`;
- `src/adapters/lark/adapter.ts:8`;
- `src/daemon/compose.ts:513`, `:851`, `:1688`;
- `protocol/v1.ts:308`, `:850`, `:1154`, `:1245` (`.describe()` text, which may change within v1).

### 3.4 Runtime knowledge in core

The runtime port is **internal for this release** (§4.2). These rows are recorded so that a future public port knows what it must absorb. None of them moves in this plan, except where a PR is named.

| # | Where | Assumes | Home for a future port |
|---|---|---|---|
| R1 | `src/core/runtime/port.ts:210-215` (`companyHosts`, `deniedHosts`, `tmpdir`); `src/runtimes/claude/options.ts:126-246` builds the sandbox | The runtime gets host lists and builds its sandbox itself | One sandbox vocabulary shared with the platform's runner (§4.2). The name `companyHosts` is renamed in PR 13 |
| R2 | `src/core/config/load.ts:44-46` `claudeConfigDir`, `:55`, `:120` `personaClaudeDir`; `src/core/sessions/profiles.ts:3` | The runtime's folders are in core's `Paths` | The runtime declares its state folders; core read-denies them |
| R3 | `src/core/packs/skills.ts:2-51` | Skills are linked into `.claude/skills` | The runtime installs skill links |
| R4 | `src/core/runtime/port.ts:7-8` (canonical tool names are Claude Code's; `mcp__fushi__*`) | Deliberate (T20) | Keep as the canonical vocabulary |
| R5 | `src/core/sessions/memory.ts:1` | Claude Code's memory format | Keep: plain markdown plus an index |
| R6 | `src/core/routing/model.ts:209` `RouteModel`, `src/core/evals/judge.ts:15` `JudgeModel`, `src/core/stickers/describe.ts:69` `StickerModel`; made in `src/daemon/compose.ts:150` | Three side-model ports with their own shapes | One `structured({ instructions, schema, prompt, tier, timeoutMs })` call (§4.2) |
| R7 | `src/runtimes/claude/options.ts:130` `failIfUnavailable: true` | On Linux, Claude Code's sandbox needs bubblewrap | Keep failing closed; `doctor` checks it (PR 10) |
| R8 | `src/core/network/violations.ts:1-12`, `src/core/sessions/guard.ts:44`, `:54`, `:131` | Core parses Claude Code's `<sandbox_violations>` block to learn which hosts were refused | The runtime reports refused hosts as an event (`{ kind: "host_refused", hosts, source }`); core keeps the "card, never auto-allow" rule |
| R9 | `src/core/sessions/prompt.ts:121-134` (`{ type: "preset", preset: "claude_code", append }` for owner and coding) | Owner and coding prompts are appended to Claude Code's own system prompt | The runtime supplies its base prompt; core's rules are always appended last |
| R10 | `src/core/packs/sources.ts:7`, `:170` (`.claude-plugin/plugin.json` in each snapshot); `src/core/packs/skillsets.ts:21-28` `CLI_AGENTS`; `src/core/runtime/port.ts:201` `skillSet.plugins` | Skill snapshots are Claude Code plugins, and core knows Claude Code's built-in agents | The runtime turns a snapshot folder into what it loads and lists its agents. The snapshot format (a tree plus `snapshot.json`) stays core's |
| R11 | `src/core/sessions/taint.ts:152-155` `ownTranscriptDir(claudeConfigDir, sdkSessionId)`; `src/core/registry/migrations.ts:226` `sdk_session_id` | Core knows where the runtime keeps a session's transcript, and stores its ID | The runtime gives `transcriptDir(ref)`; the column is renamed `runtime_ref` in a migration of its own |
| R12 | `src/core/sessions/profiles.ts:189-212` (`PROFILE_MODELS`: `opus`, `sonnet`, `effort`, `maxTurns`; built-in agents with `model: "sonnet"`) | Core picks Claude's model aliases and effort per profile | The profile declares a tier (`deep`, `standard`, `fast`) and a turn cap; the runtime maps the tier to a model |
| R13 | `src/core/registry/migrations.ts:227` `CHECK (profile IN ('owner','group','coding'))` | The profile set is fixed in the DB. **M1** | Also G1. The M1 colleague-DM work needs a migration, done as its **own** PR (§6.5) |
| R14 | `src/daemon/evals.ts:23-29` (imports `claudeRuntime`, `SdkJudgeModel`, `SdkRouteModel` and others from `src/runtimes/claude`) | The eval daemon wires Claude in by name, like compose | Wired from the same module map as compose (PR 1) |

### 3.5 Company-shaped concepts in core

There's no company name, internal host or internal CLI in `src/`. A grep finds nothing outside the Lark adapter, and test hosts are placeholders (`*.corp`, `example.*`). What remains is vocabulary and defaults one deployment shaped.

Per the review (Appendix B), this plan makes only the **public renames** and wording changes (PR 13). Changes of shape wait for a need:
- open chat kinds;
- pack prompt hints;
- the recording shape;
- the command prefix;
- new config keys.

A pack can only add checks. It never adds prompt text.

**Status (2026-11-22).** PR 13 landed as two PRs; PRs 11 and 14 as one; PR 15 as one. The tables below are the plan as written (line numbers from `85a0904`); where the owner decided otherwise, this list wins.
- **PR A (#8), names with aliases.** `sessions.companyHosts` → `sessions.internalHosts`, not `privateHosts` (that name clashes with `sessions.hostKinds.private` and the researcher's own `privateHosts` list); the old key is still read and merged, and "Allow for sessions" writes to the key the file already has. Pack policy `war_rooms` → `incident_rooms`, both read. Code-host roles `mr_open_draft` / `mr_status` → `change_open_draft` / `change_status`, old names normalised when a manifest is parsed. One `UPSTREAM` constant (CS8). Kept by the owner: `company.domains`, the `draft_mr` tool, `/fushi coding mr` and the `mr_*` columns.
- **PR B, wording, examples and fixtures.**
  - Text: CS3-CS5 ("your organisation", "internal host", "people directory", "credentialed CLI"), CS17 ("incident room", "the alert source", every form), CS23 and the group rule's ID list ("IDs such as …", "the ID you gave"), "this machine" for the Mac, CS10 (the language's own doc tool), CS11 (`Z` or `-05:00` in examples; `Europe/Paris` as the example zone), CS18 (no doc title, no "real or a drill").
  - The bundled git pack and the briefs no longer assume a deployed-version lookup or a `master` branch: "a deployed commit, if a pack provides one", else the repo's default branch.
  - The eval coarse-data note names no backend's rollup (the threshold stays, so the same recordings are flagged).
  - Fixtures: CS32 (the room-name regex, the alert-title shape, "Notify by"), the arg-aliases mapping layout and its walkthrough example, the eval incident-room IDs, the core env tests' bot names, the `items[].id` field-path example.
  - **Reopened by the owner** (Appendix B said otherwise):
    - CS22: the eval recorder no longer writes the top-level `region` (a copy of the argument `args` keeps; nothing read it). Old recordings still read.
    - CS26: the reply-language line is one script-neutral rule for any message with letters ("reply in the language of the message you answer; keep it even when alert cards, logs or docs are in another language"); no language is guessed in code. The CJK intent words stay.
    - One new config key, `research.internalNetwork` (default `true`): `false` says the machine has no internal network, so research may be offered with `company.domains` empty; `fushi doctor` says so. The default still fails closed.
    - Region is not core: the region-as-compliance rows (home region, restricted regions) left `design.html`; a residency label the pack sets is M1 (G5).
- **PRs 11 and 14 landed as one PR (#17, 2026-11-22): schema versions.** `fushi init` (PR 15) writes versioned files from here on.
  - `pack.yaml`, `config.yaml` and `acl.yaml` take `schemaVersion: 1` (`z.literal(1).optional()`; `src/core/config/version.ts` holds each file's current and oldest version). Absent reads as 1. The version is checked before the file's schema, so a newer file is refused by its version, not by one of that version's new keys: "`<file>` has schemaVersion 2, newer than this FUSHI reads (schemaVersion 1 only): it needs a FUSHI that reads schemaVersion 2; upgrade FUSHI …". The refusal names the version the file needs, not a release: no FUSHI release that reads it exists yet.
  - A pack without the field: one owner DM per pack, across restarts (once store slot `pack-schema:<name>`, cleared when the pack declares it). A newer pack is refused as a whole, by version. The bundled `git` and `knowledge` packs and the shared test fixtures declare `schemaVersion: 1`; the bundled packs' own `version` didn't move. `TOOL_ROLES`' `change_open_draft` and `change_status` had already landed in PR A; `test/pack-schema.test.ts` covers both role names anyway.
  - A newer `config.yaml` or `acl.yaml` refuses fushid's start (exit 78), `fushid --check` (so an older release's prepare refuses going back before anything stops) and fushid's own writes; a live ACL edit to one keeps the last good ACL. `fushi doctor` FAILs it from the files themselves, so it works while fushid is down.
  - **`fushi config migrate [--dry-run]`** works on the files, not through the console socket (fushid reads both files live; it needs no protocol change and runs while fushid is down). It adds `schemaVersion: 1`, renames `sessions.companyHosts` → `sessions.internalHosts` and moves `research.companyDomains` → `company.domains` (merging into a list already there in the loader's order). Only the persona's files: pack aliases (`war_rooms`, the `mr_*` roles) stay the pack author's. It keeps comments and order: a key rename and the version line are text edits at the node's place, and only a move between maps re-renders through the YAML document. The result must parse to the same config (old names folded in) or nothing is written. Each written file gets `<file>.pre-migrate-<UTC time>.bak` beside it first. A second run is a no-op with no backup. `--dry-run` prints a unified diff. The `config.deprecated` DM, the start log and doctor's renamed-key line now name it.
  - **Added: a rollback guard.** Migrate refuses to write while `app/next` exists or the newest upgrade is `switching` or `trial` and unreported, since a trial that doesn't confirm falls back to a release that may refuse `schemaVersion`. The dry run still runs and says so. The runbook says how to put the backups back before going back below this release.
- **PR 15 landed (#18, 2026-11-22): `fushi init`** (`src/cli/init.ts`, `test/init.test.ts`). Nine steps, each re-run with `--step <name>`: `preflight`, `persona`, `adapter`, `owner`, `chats`, `repos`, `packs`, `review`, `install`. `--yes` asks nothing and keeps existing files; `--from <answers.yaml>` gives the answers, and a credential in it is refused. A full re-run offers to keep each existing file; a file whose new text is the old one is never written, so the same answers change nothing and leave no backup. Writes happen at `review`, each existing file first copied to `<file>.pre-init-<UTC>.bak`, and are refused while an upgrade is on trial (migrate's guard). Where it differs from §5.2:
  - **No platform layer yet** (PRs 6 to 10 haven't landed): preflight checks macOS itself, with a real `sandbox-exec` call (a FAIL stops init before anything is written), and the last step is `fushi install` as it is.
  - **The adapter's `init`** (`AdapterModule.init`, optional) has `title`, `guide`, `scopes`, `settings` (each value stored in the secrets file, a credential typed hidden and never printed) and `verify` (one read-only call; Lark's is the bot's own info). No `appManifest` (no Slack yet) and **no `findOwner`**: the owner lookup is generic, over the module's own `create`. Init starts the adapter, prints a one-time code, and the first DM carrying it gives the sender and tenant the platform verified. Typing the IDs is the fallback.
  - **Secrets** go through the store's own writer (`writeSecret`, what fushid's `secrets.set` runs), since fushid isn't running yet. The store is the owner-only file, not Keychain.
  - **The persona** is `fushi`: fushid reads only that one today.
  - **No `packs/example/`**: left to PR 16's quickstart. The packs step offers the bundled packs (on by default) and any in `~/.fushi/packs/`.
  - **Host classification** is a commented block in the new `config.yaml`, not a step of its own.
  - **Chats:** none are written. The owner's DM needs no ACL entry, and groups come from the setup card.
- **PR 16 landed (#19, 2026-11-22): the user docs.** §5.3's table, with these differences:
  - **`docs/reference/config.md`** covers `repos.yaml` too, not only `config.yaml` and `acl.yaml`. Every field of the three schemas now has a `.describe()` (user-facing text; task numbers and decision dates moved to `//` comments), and `tools/gen-config-ref.ts` renders those, with types, limits and defaults from the schemas' JSON Schema (input side). `test/reference-docs.test.ts` regenerates and compares, and fails on a field with no description (`pnpm gen:config-ref`).
  - **`docs/reference/cli.md`** has its own generator, `tools/gen-cli-ref.ts` (`pnpm gen:cli-ref`), from `src/cli/help.ts`'s `GROUPS`; the same test checks it.
  - **No `docs/reference/protocol.md`:** the protocol reference stays where `pnpm gen:protocol` writes it, `docs/protocol/v1.md`, which the docs map links. A second copy would only drift.
  - **`packs/example/`** (deferred here by PR 15): `schemaVersion: 1`, one typed tool (`example_clock`, `date` with an `{if:}` guard, no hosts, `aggregate`) in `skills/clock/tools.yaml` beside its skill, one group-safe knowledge doc with its index, and a `policy.yaml` of comments only. It isn't bundled and init doesn't copy it: the quickstart and the pack guide say `cp -R packs/example ~/.fushi/packs/example`, then list it in `packs`. `test/example-pack.test.ts` loads it.
  - **`test/docs-links.test.ts`** checks every relative link of the root's and `docs/`'s markdown files (not `docs/internal/`), `#anchors` included (GitHub's heading slugs, `<a id>`, an HTML file's `id`s); links in code are skipped.
  - **The walkthroughs stay** in `docs/m0/walkthroughs/`; `docs/design-history/README.md` indexes them, as planned.
  - `fushi init`'s new `config.yaml` points at `docs/reference/config.md` instead of the runbook.
- **Known policy in core, unchanged: the incident-room user-level grant** (`src/core/acl/userlevel.ts`). While a chat is the room of an open or mitigated incident topic, user-level data is allowed there with no owner action. It fails safe: never while the group has members from outside your organisation (`allowExternalMembers`, or the membership last seen). The linker's note about it (`#userLevelNote`) is a DM to the owner, never a message in the room. Who may see user-level data during an incident is one organisation's data-access policy, so it moves to M1's entitlement sources (G13, the "incident grant"); no config key in between.
- **Then, in a maintenance PR:**
  - CS9: the help examples (`fushi help`, `/fushi help`) are neutral. The protocol reference's examples (`j-oncall`, `oncall-handover`) stay: `oncall` is a kept concept.
  - CS7: "PR" in the owner's lines, cards and command help, and in the coding tools' answers. Kept: the model-facing prompt and tool descriptions (they say "merge request"; a change there re-runs the evals), the `draft_mr` tool, `/fushi coding mr`, the `mr_*` columns, the `mr.*` audit kinds, the anchor kind `mr`.
  - The hostname guard, `test/public-hosts.test.ts`: no tracked file names a host outside its allowlist (reserved names, example.com/.org/.net, the public services FUSHI talks to or cites). It needs no secret, so it runs in CI's test shards; the word guard stays `tools/vocab-scan.ts`.

**Renamed in PR 13**

| # | Where | Change |
|---|---|---|
| CS1 | `src/core/config/schema.ts:255-260` `sessions.companyHosts` (also `:263`, `:267`, `:274`, `:277`, `:579`, `:726`) | C: `sessions.privateHosts`; the old key is accepted as an alias (**B**: compatible rename) |
| CS2 | The identifier and the strings around it: `src/core/network/access.ts:9`, `:81-84`, `:107`, `:116`, `:140-151`, `:188`, `:193`, `:304-326`, `:432-476`; `src/core/network/hosts.ts:2`, `:156`, `:206`; `src/core/risk/classify.ts:10-12`, `:66-67`, `:195-199`, `:697-707`, `:808`, `:957`, `:967`, `:1145-1153`; `src/core/runtime/port.ts:211`; `src/runtimes/claude/options.ts:50`, `:202`, `:234`; `src/runtimes/claude/session.ts:128`; `src/core/sessions/manager.ts:1007`; `manager-live.ts:486`; `manager-env.ts:34-52`; `manager-types.ts:228-229`; `src/core/evals/recording-runtime.ts:151`; `src/daemon/compose.ts:1271`, `:1290`, `:1329`; `src/core/workspace/workspace.ts:26`, `:69`, `:364-366`, `:416-419`; `src/core/sessions/guard.ts:442`; `src/core/sessions/tools.ts:935`; `src/core/config/write.ts:2`, `:274` | Core: rename; the strings say "private host" (**B**: copy) |
| CS3 | `src/core/manifests/passthrough.ts:1`, `src/core/packs/fingerprints.ts:2`, `src/runtimes/claude/env.ts:35-36` "company CLI" | Text: "credentialed CLI" |
| CS4 | `src/core/adapter/contract.ts:72`, `:218`, `:776` "the company directory" | Text: "the platform's people directory" |
| CS5 | "from outside the company", meaning another tenant: `src/core/adapter/membership.ts:2`, `:49-52`; `contract.ts:250`, `:260`; `src/core/acl/decide.ts:39`, `:52`, `:152-196`; `src/core/acl/userlevel.ts:5`; `src/core/knowledge/access.ts:5`, `:17`; `library.ts:4`, `:15`; `src/core/stickers/rule.ts:5`, `:20`, `:49-52`; `library.ts:87`, `:92`; `src/core/scheduler/scheduler.ts:176`, `:2123`; `src/core/adapter/intake.ts:130`, `:557-719`; `src/core/routing/router.ts:730`, `:1540`; `src/core/commands/index.ts:352`, `:605`, `:1305`, `:1483`, `:1493`, `:1772`, `:2234`, `:3149`; `src/core/commands/parse.ts:244` | Text: "outside your organisation". The tenant test itself is core (see LC7) |
| CS6 | `src/core/manifests/schema.ts:19-24` `TOOL_ROLES = ["mr_open_draft","mr_status"]` | K: `change_open_draft` and `change_status` in pack schema v1, with the old names still read (**B**: compatible). The tool `draft_mr` keeps its name: no alias, since a renamed tool changes what the model sees |
| CS7 | "MR" in user-facing text: `src/core/workspace/codehost.ts:1-90`, `src/core/workspace/starter.ts:10-11`, `:189`, `:1013-1099`, `:1223`, `:1268-1335`, `:1394-1466`, `:1551`, `:1742-1797`, `:1948`; `src/core/sessions/publish.ts:7`, `:17-23`, `:59-69`; `src/core/sessions/prompt.ts:59`, `:66`; `src/core/commands/parse.ts:278-280` | Text: "merge request" stays where the code host is GitLab-like. Generic text says "change request" (**B**: copy). Identifiers, DB columns (`src/core/registry/worktrees.ts:33`, `:95`, `:196`, `:218`) and `draft_mr` stay |
| CS8 | `src/core/upgrade/github.ts:11` `DEFAULT_GITHUB_REPO` (a personal account's repo); also `src/core/config/schema.ts:5`, `:523-530`, `docs/runbook.md`, `docs/m0/walkthroughs/upgrade.md`, `test/config.test.ts`, `tools/deploy-live.sh`, `tools/github-release.ts` | C: one `UPSTREAM` constant in `src/core/upgrade/upstream.ts` naming the project's canonical repo, still overridable by `upgrade.github`; every listed file reads or cites it |
| CS9 | Ops examples in help: `src/core/commands/parse.ts:183`, `:207-209`, `:218`, `:244`, `:251-254`, `:271`; `src/cli/help.ts:143`, `:148`, `:158-163` | Text: neutral examples |
| CS10 | `src/core/sessions/prompt.ts:67` and `src/core/sessions/guard.ts:442` ("use local docs (`go doc`, man pages)") | Text: "the language's own doc tool, man pages" (**B**: prompt text; the eval suite re-runs) |
| CS11 | Model-facing `+08:00` examples: `src/core/sessions/tools.ts:1050`, `src/core/scheduler/scheduler.ts:886`, `src/core/manifests/schema.ts:291`, `:304`, `src/core/evals/{window.ts:30,replay.ts:172,recordings.ts:382}`; `src/core/scheduler/cron.ts:87` | Text: `Z` in the examples (**B**: prompt text) |
| CS12 | `src/core/sessions/tools.ts:1113` ("runbooks, past incidents, glossary") | Text: neutral |

**Kept, with the reason**

| # | Where | Why it stays |
|---|---|---|
| CS13 | `src/core/config/schema.ts:19`, `:27` `GroupKind = ["team","oncall"]` and its spread (`src/core/sessions/prompt.ts:146` `dialFor`, `src/core/commands/index.ts:1276-1295`, `:1322`, `:1351`, `:1619`, `:1630`, `:1679`, `:2217-2218`, metrics and evals) | The two kinds set the context dial and are common to most teams. Opening the set waits for ACL v2 (M1 colleague DMs PR), where chat kinds are redesigned anyway |
| CS14 | `src/core/commands/index.ts:120` `SUGGEST_ONCALL`, `:1330-1337` | It only suggests, and the owner decides. A pack-declared regex isn't a check, so it isn't pack material under §1.4. Reword only |
| CS15 | `src/core/topics/policy.ts:84-93` `NEVER_KEY_FIELDS` | Common alerting field names; packs already shape keys through `policy.yaml` |
| CS16 | `src/core/topics/store.ts:8` `TopicKind = "incident" \| "project"`, DB `CHECK` in `src/core/registry/migrations.ts:900-946`; eval `via IN ('incident','rating')` in `migrations.ts:1271-1284`; `src/core/evals/*` incident vocabulary | Common terms. A DB `CHECK` makes a rename a migration, for no safety gain |
| CS17 | `src/core/topics/linker.ts:367-369`, `:496-501`, `:541`, `:580`, `:615`, `:651-652`, `:773`, `:965`, `:1622`, `:1673`, `:1937` ("the alarm bot", "war room") | User text naming what the pack's policy calls them; reword to "alert source" in PR 13 (Text) |
| CS18 | `src/core/sessions/prompt.ts:28`, `:31`, `:377-378`, `:387` (`KNOWLEDGE_RULE`, `INCIDENT_LINE` naming an "alert triage" doc) | Core prompt text. Pack-supplied prompt text is out (§1.4). PR 13 rewords it to not name a doc title; the posture stays core's (**B**: prompt text, eval re-run) |
| CS19 | `src/core/adapter/alertpoll.ts`, `src/core/config/schema.ts:74-131` (`alertSources`), `:234-248`, `:412-413`; `src/core/acl/decide.ts:192-207`; `src/core/routing/router.ts:505-607` | "Alert" names a generic watched-bot mechanism; renaming config keys costs every install |
| CS20 | `src/core/routing/anchors.ts:45-48` `CODE_LINK` (GitLab and GitHub URL shapes); `src/core/workspace/workspace.ts:27-32` `KNOWN_CODE_HOSTS`; `src/core/risk/classify.ts:709`, `:992-1015` (`gh` only) | Defaults for the common hosts. Adding `glab` and `tea` write rules is a safety improvement for later, not a genericity fix |
| CS21 | `src/core/workspace/worktrees.ts:9`, `:52`, `:57`, `src/core/packs/git.ts:5`, `:53` (`KRB5CCNAME`); `src/core/risk/classify.ts:229-243`, `:447`, `:662-666`; `src/core/sessions/writescope.ts:63-89` | A generic credential list; refusing more is safe. (A new config key was rejected: Appendix B, CS23) |
| CS22 | `src/core/evals/recorder.ts:51-52`, `:203`, `:214` (`region` from the tool's args) | It changes the recording shape for no safety gain |
| CS23 | `src/core/config/schema.ts:38-44` ("user, conversation, device and message IDs") | Reword to "user-level identifiers" in PR 13 (Text); the identifier kinds come from `person_patterns` already |
| CS24 | `src/core/replychecks/checks.ts:110-127` (`\d{11,}`) | It errs towards holding |
| CS25 | `src/core/sessions/prompt.ts:13` ("You are FUSHI"), `src/core/commands/parse.ts:32` (`/fushi`), `src/core/routing/chat.ts:58` | The product's name; a display name is out of scope |
| CS26 | `src/core/sessions/prompt.ts:354-371` (`replyLanguage`, Chinese or English) and the intent words in `src/core/routing/{chat,match,context}.ts`, `src/core/topics/linker.ts:198-218`, `src/core/sessions/memory.ts:107-114` | One owner's languages; a locale table is [Later] |
| CS27 | `src/core/metrics/weekly.ts:27`, `src/core/metrics/stats.ts:111-114` (Monday weeks); `src/runtimes/claude/env.ts:38-55` (Go-heavy `CODING_ENV`) | Defaults; new keys weren't adopted (Appendix B) |
| CS28 | `src/core/sessions/install.ts:1-40`, `:184-318` (brew, pnpm and npm only) | A short, parsed allowlist is the safeguard |
| CS29 | `src/core/stickers/*`, `src/core/registry/stickers.ts` | A capability-gated store. The real-person consent rule is a privacy mechanism that applies on any platform with custom emoji |
| CS30 | `src/core/knowledge/doc.ts:38-40`, `:66-67` (`reference \| incident`) | It drives eval hiding of dated docs |

**Company domains (config for now)**

`company.domains` (the company's registrable domains: the researcher's block list and the network floor's note, safeguards §3 and §5) is company knowledge. Like host classifications it lives in the install's `config.yaml` today. A company pack may later propose it, through the pack schema work (PR 11 onwards), for the owner to accept; until then it is config only, and a pack can't set it.

**Tests and eval fixtures (neutralised in PR 13)**

| # | Where | Change |
|---|---|---|
| CS31 | `test/evals-replay.test.ts:322-353`, `test/manifests.test.ts:243-253`: one metrics CLI's argument and metric names | Neutral: `service`, `--filters=svc\|{service}`, `cpu`, `mem` (done) |
| CS32 | `test/packs.test.ts:455-560`: the war-room regex `^\[(?<regionShort>…)\]\[(?<date>…)\]-\[(?<priority>P[0-9])\] …`, a `[firing][region-a][P1]` title, the field `值班人`, "Notify by: Chat + Phone" | Copies one company's incident-room naming. Neutral labels; one CJK field kept on purpose |
| CS33 | `test/support/packs.ts:81`, `:134-135`, `test/knowledge.test.ts:116-122`, `:266`, `:277`, `test/commands.test.ts:2015`, `:2026` | A payments glossary in Chinese; fine as a CJK case |
| CS34 | `lark:` IDs in core tests: `test/routing.test.ts` (110), `test/registry.test.ts` (81), `test/sessions-followups.test.ts` (47), `test/acl.test.ts` (45), `test/replies.test.ts` (37), `test/knowledge.test.ts` (37), `test/config.test.ts` (28), `test/upgrades.test.ts` (27), `test/sessions-stream.test.ts` (25), `test/topics.test.ts` (23), `test/packs.test.ts` | Tests pass their own module map (PR 1), so these keep working; move to `fake:` over time |
| CS35 | `test/risk.test.ts:74`, `:179-197`, `test/sandbox-boundary.test.ts:166-193` | Mirrors CS21; fine |

### 3.6 Generic-looking assumptions that block M1

Each is assigned to the PR that changes it. "M1 PR" means a feature PR in the M1 list (§6.5), not one of the 17 here.

| # | Where | Assumes | Blocks | Changed in |
|---|---|---|---|---|
| G1 | `src/core/registry/sessions.ts:10`; `src/core/registry/migrations.ts:227` (`CHECK`); `src/core/acl/decide.ts:58`; `src/runtimes/claude/options.ts:141-246` (a branch per profile) | Three profiles, fixed in types and the DB | Colleague DMs | **PR 12**: a profile registry over the same three profiles. Then **M1 PR "migration: open the profile `CHECK`"** (its own PR), then **M1 PR "colleague DMs and tiers"** adds `colleague_dm` |
| G2 | `src/core/config/schema.ts:18-19` ("Every allowlisted chat is a group") | Chats are groups | Colleague DMs, audience groups | **PR 14** versions `acl.yaml` (`schemaVersion: 1` = today's shape). **M1 PR "colleague DMs and tiers"** defines ACL v2 (`schemaVersion: 2`: DM chats, `people` with tiers and audience groups) |
| G3 | `src/core/acl/decide.ts:164-170` (`dm-not-owner`), `src/core/adapter/membership.ts:63-64`, `:77-78` | A DM is the owner's | Colleague DMs | M1 PR "colleague DMs and tiers" (a `Principal { id, tier }` on decisions; ChatOut by tier) |
| G4 | `src/core/config/schema.ts:82` `owner: { id, tenantId }` | One home tenant | — | Generic; keep. `tenancy` (PR 2) covers platforms without tenants |
| G5 | `src/core/manifests/schema.ts:15` `DATA_CLASSES`, no residency; `src/core/config/schema.ts:45` `userLevel` per chat | A data class with no label | Data labels, sink control | M1 PR "data labels and asker-only": `residency` in manifests (pack schema minor addition), a `DataLabel` column (its own migration PR before it) |
| G6 | "owner" where "the asker" is meant: `src/core/sessions/tools.ts:935`, `src/core/sessions/manager-live.ts:386-395`, `src/core/knowledge/access.ts:1-5` | The asker is the owner or a group | Per-person permissions | M1 PR "colleague DMs and tiers" (`asker` beside `owner`; T0 checks keep `owner`) |
| G7 | `contract.ts:17-18` (LC8) | No asker target | User-level by asker-only card | M1 PR "data labels and asker-only" (only on adapters whose asker-only messages fit the flows that use them) |
| G8 | `src/core/knowledge/access.ts:1-5` (a doc's audience is chat handles) | An audience is a chat | Docs restricted to a tier | M1 PR "colleague DMs and tiers" |
| G9 | `src/core/packs/lock.ts:1-13` (per-kind skill lists, pinned source commits), `src/core/packs/sources.ts` (snapshots with a content hash) | No variant and no per-session-start hash check | Pack sync, guidance-only variants | M1 PR "pack sync and variants" (lock fields, check at session start) |
| G10 | `src/core/secrets/file.ts`, called directly from `src/daemon/compose.ts:905`, `src/daemon/config.ts`, `src/daemon/adapter-check.ts` | The store is the file | Keychain with a signed `fushid` | M1 PR "Keychain secret store" (`SecretStore` interface in core plus a darwin backend) |
| G11 | `protocol/v1.ts:621` (M6) | An enum names launchd; one client | The desktop app | PR 7 (the `service` field); M1 PR "desktop app" (client identity, feature list in the hello) |
| G12 | `src/core/replychecks/*` (the overlap check only) | No stage where a reviewer could go | The AI code reviewer | M1 PR "code reviewer" (an ordered list of reply stages, each of which may only hold or narrow) |
| G13 | `src/core/sessions/manager-tools.ts:227`, `src/core/sessions/manager-live.ts:114` (`profile === "group" && dataClass === "user-level"`) | User-level is a group-or-owner switch | Entitled responders | M1 PR "entitlement sources" |

### 3.7 Kept in core, and why

| What | Where | Why |
|---|---|---|
| Internal IDs `<adapter>:<id>` | `src/core/config/ids.ts:9-27` | The prefix keeps adapters apart; only the list of names moves (L1) |
| Card tokens | `src/core/adapter/cards.ts` | The core issues and checks every token; the adapter only carries the value |
| Membership check before every send | `src/core/adapter/membership.ts` | Policy; the adapter supplies `Membership` |
| Outbox and idempotency | `src/core/replychecks/outbox.ts` | Generic; the adapter makes a repeated send with the same key safe (§4.1.6 M9) |
| Forward transcripts, placeholders | `src/core/adapter/forward.ts`, `content.ts` | Generic once the adapter reports the content kind |
| Alert poll and backfill | `src/core/adapter/alertpoll.ts`, `backfill.ts` | Already driven by capabilities |
| Host patterns and the per-call proxy | `src/core/network/*` | OS-neutral |
| Taint, the Rule of Two, the guard | `src/core/sessions/{taint,ruleoftwo,guard}.ts`, `src/core/risk/*` | Safeguards |
| Upgrade engine | `src/core/upgrade/*` | Generic; only the upstream constant changes (CS8) |
| Console protocol | `protocol/v1.ts` | A core-owned client contract (§4.5.3) |
| Secrets type, file store, `childEnv` | `src/core/secrets/file.ts` | Secret hygiene is a safeguard (M11) |

### 3.8 Counts

A row can name several sites. A row with two homes is counted under its main one.

| Section | Rows | Adapter | Runtime (internal) | Platform | Pack | Config | Core (keep or core table) | Text | M1 blockers |
|---|---|---|---|---|---|---|---|---|---|
| 3.1 Lark outside the adapter (27 files) | 24 | 9 | — | — | — | — | 4 | 11 | — |
| 3.2 Lark-isms in the contract | 11 | 6 | — | — | — | — | 5 | — | 2 (LC8, LC9) |
| 3.3 macOS (25 files with behaviour, 33 with wording) | 36 | — | 1 | 16 | — | — | 19 | 1 list (33 files) | 1 (M11 as G10) |
| 3.4 Runtime knowledge in core | 14 | — | 12 | — | — | — | 2 | — | 1 (R13 as G1) |
| 3.5 Company-shaped concepts | 35 | — | — | — | 1 | 2 | 19 (+5 test) | 8 | — |
| 3.6 Blocks M1 | 13 | 1 | — | — | 1 | 1 | 10 | — | 13 |
| 3.7 Kept in core | 11 | — | — | — | — | — | 11 | — | — |
| **Total** | **144** | **16** | **13** | **16** | **2** | **3** | **70 (+5 test)** | **19 + 1 list** | **13 distinct** |

Rows that need a safety review when they move (§7): L6, L7, L8, L13, M12, M13, M15, M23, M26, R8 and CS1.

## 4. The contracts

### 4.0 Modules and loading

**No loader and no global registry.** `compose` takes a static module map. `fushid`'s entry point builds it from imports; tests pass their own.

```ts
// src/daemon/modules.ts (PR 1): the one file that imports the built-in implementations
import { larkModule } from "../adapters/lark/index.ts";
import { claudeModule } from "../runtimes/claude/index.ts";
export const BUILT_IN: Modules = {
  adapters: { lark: larkModule },          // slack added in PR 3
  runtimes: { claude: claudeModule },
};

// src/daemon/compose.ts
export interface Modules {
  adapters: Readonly<Record<string, AdapterModule>>;
  runtimes: Readonly<Record<string, RuntimeModule>>;
}
export interface AdapterModule {
  /** The internal-ID prefix; equal to its key in `Modules.adapters`. */
  readonly name: string;
  /** Secret names it needs before it may start; never their values. Also never passed to a child (L6). */
  readonly requiredSecrets: readonly string[];
  /** Other environment variables that must never reach a child (its SDK's own variable names). */
  readonly secretEnvPatterns: readonly RegExp[];
  create(o: { secrets: Secrets; store: AdapterStore; sink: EventSink; link: ConnectionLink; log: Log }): ChatAdapter;
  liveCheck?(o: LiveCheckOptions): Promise<number>;
}
export function compose(o: ComposeOptions & { modules: Modules }): Composed;
```

- **Config:** `adapter: lark` is the default, so existing configs are unchanged. `runtime:` isn't a config key; there's one runtime.
- **ID checks:** `checkInternalId` and `aclSchema` take `Object.keys(modules.adapters)`. `KNOWN_ADAPTERS` goes away (L1).
- **Registry:** the registry records the active adapter's name (`state` row `adapter`) at the first start. A later start with another adapter is refused, naming both, because internal IDs in the registry, the ACL and topics would no longer resolve. A deliberate switch is an explicit `fushi adapter switch`, [Later].
- **Platform:** `src/platform/index.ts` exports `currentPlatform()`. It reads `process.platform` once and is the only place outside tests that does (§4.3).
- **No version constants** for any contract in this release. The contract is what its test suite checks. It gets a name, a documented version and an authoring guide only after Slack has merged against it (PR 4).

### 4.1 Chat adapter contract

This is the contract as PRs 1-2 amend it. PR 4 then splits out facets and names it.

#### 4.1.1 What changes (PR 2)

```ts
// src/core/adapter/contract.ts: additions in PR 2 (everything else unchanged)
export interface ChatAdapter {
  /* … unchanged … */
  /**
   * Whether the platform takes `message` as one send, as this adapter would render it (escaped, with
   * its chrome). Pure: no I/O. The core splits or refuses a message that doesn't fit; it never cuts one.
   */
  fits(message: OutboundMessage): { ok: true } | { ok: false; reason: string };
  /**
   * Exact: every returned message has `since <= sentAt <= until` to the millisecond. An adapter whose
   * platform has a coarser window reads wider and trims (L11).
   */
  readHistory(chatId: string, options: HistoryOptions): Promise<HistoryRead>;
  /** Lines its renderer shows as code beyond the core's own detector (union; may only add). */
  extraCodeLines?(text: string): number[];
  /** Links its renderer makes beyond the core's own detector (union; may only add). */
  extraLinks?(text: string): string[];
}
export interface Capabilities {
  /* … unchanged … */
  /**
   * "verified": `tenantId` on every person and event is the platform's verified organisation ID, and it
   * equals the owner's only for a full member of the owner's organisation (guests and members of a
   * connected organisation get a different one). "none": the platform has no such notion.
   */
  tenancy: "verified" | "none";
}
```

- **Core's detectors stay conservative,** and the adapter can only add. The code-line rule (`fencedCodeLine`, L7) and the link finder (L13) stay in core as they are. A reply is held, or a link stripped, if core **or** the adapter finds it. An adapter can't make the check weaker.
- **One capability narrows a check, on evidence** (owner decision 2026-12-04): `Capabilities.linksInCode: false` says the client neither links nor previews text inside code, so a marked session's DM reply leaves links inside code as written (safeguards §2.5). It is a statement about the client, not a detector: what counts as code stays the core's (`codeRanges`: ```` ``` ```` fences at column 0 and single-backtick spans, and nothing where a CommonMark or GFM renderer could read otherwise), the adapter's `extraLinks` are still held inside code, and absent it is `true`. A message whose code links were left as written also carries `strict`, the same fields held by the core with code treated as prose; wherever the adapter shows a field without code formatting or reshapes it, it shows that field's `strict` text as it is, so no adapter runs a code detector of its own.
- **`fits` replaces platform limits.** Core keeps its own policy caps (the 3,000-character post card), which are about readability and the approval card, and asks `fits` only whether the platform will take the send. That's exact for each platform: a byte budget, a block count, a field limit.
- **`tenancy: "none"`:** the outside-member test can't be answered, so a group is served only if every member is on an explicit roster, checked before every send. This fails closed.

#### 4.1.2 Tenant, defined

`tenantId` is the ID of the organisation the platform says the person is a **full member** of. It is never a workspace or channel the person merely has access to. So a Slack single-channel or multi-channel guest, or a Slack Connect member, maps to a tenant other than the owner's, and is outside (§4.1.7). This keeps today's meaning: "outside the company" is another tenant.

#### 4.1.3 Lifecycle and errors

These are unchanged from today:
- **Lifecycle:** `create`, then `start()` (resolves after the first connection attempt), then `link.connected()` and `link.disconnected(error)`, then `stop()` (`src/daemon/lifecycle.ts`).
- **Errors:** `SendRefused`, `AdapterError` and `AttachmentTooLarge`.

New rule: no platform SDK error crosses the boundary. Core logs `error.message` after redaction (`src/daemon/adapter-check.ts:56` already has a redactor).

#### 4.1.4 Facets (PR 4, after Slack)

Split the methods only some platforms have into optional facets, each present exactly when its capability is set:
- placement: top notice, pins;
- progress cards;
- stickers;
- people lookup.

The split is LC1, LC2 and LC4. PR 4 also writes `docs/guides/adapter-authoring.md`. The M1 facets come with their M1 PRs: `urgent` (pager), `directory` (entitlement), `docAccess`, and the `asker` and any-person `dm` targets.

#### 4.1.5 Idempotency

Today's `SendOptions.idempotencyKey` is passed to Lark's `uuid` dedup.

New MUST (M9): a second `send` with the same key never posts a second message. Lark gets this from the platform. An adapter whose platform has no dedup implements it itself: it looks the key up in the chat's recent messages before posting (Slack: message `metadata` with the key, read back with `conversations.history`'s metadata option, within the outbox's resend window).

This replaces revision 1's `sendIdempotency` flag. The outbox stays as it is, and the contract suite resends with the same key and expects one message.

#### 4.1.6 What an adapter must and mustn't do for the safeguards to hold

The labels:
- **Suite**: the contract suite (`test/adapter-contract.test.ts`, run against every adapter in the test module map) checks it against the adapter's fake platform;
- **Attest**: only the real platform can show it. The adapter's PR records a live check (`fushid --adapter-check --adapter <name>`) and a reviewer signs off on the mapping to the platform's docs.

| # | MUST / MUST NOT | Safeguard it carries | Label | Pinned by |
|---|---|---|---|---|
| M1 | **Provenance.** `senderId`, `senderKind` and `tenantId` come from the platform's verified envelope, never from message content. A bot's message is `senderKind: "bot"` | ACL decision, owner channel, alert sources as data only | Suite (envelope mapping) + **Attest** (that the platform verifies it) | `adapter-contract.test.ts:210`; to build: "text claiming another sender keeps the envelope's" |
| M2 | **Content kinds.** A forward is `contentType: "forward"`; a quote names `parentId`; a card, image, file or sticker is its own kind. **`text` holds only what the sender typed.** Content the platform added (link unfurls, previews, bot attachments) is never folded into a person's typed text. A message with both takes the less trusted kind | Taint: `ownerContentMark` (safeguards §4); `chat_messages.content_type` | Suite | `forward.test.ts`, `taint.test.ts`; to build: "a forward is never `text`", "an unfurl makes the message `card`" |
| M3 | **Own messages.** FUSHI's own messages are never delivered as events, and are read back only as `own` | Taint of FUSHI's lines, loop prevention | Suite | `adapter-contract.test.ts` |
| M4 | **Edits aren't messages.** A platform's "message edited" or "message changed" event is never a new `MessageEvent` and never re-triggers a turn. It's dropped and audited. Lark subscribes to no edit event today (`src/adapters/lark/adapter.ts:163-166` lists the events it ignores, and its handlers cover no update event) | Provenance of what a turn answered; unfurl injection after the fact | Suite | to build |
| M5 | **Card callbacks.** A click is a `CardActionEvent` only when the platform authenticated the clicker, and it names the chat and message it came from. `value` is passed through, never interpreted. The adapter never acts on a click. Form input is cut | Card tokens bound to chat, message, purpose, hash and nonce (`src/core/adapter/cards.ts:1-5`) | Suite (shape, forged chat) + **Attest** (platform authentication) | `approvals.test.ts`, `controls.test.ts`; to build: "a click from another chat is refused" for each adapter |
| M6 | **Membership.** `membership()` returns the platform's member list (counts per tenant, the external flag, `botIsMember`), at most `maxAgeMs` old. `maxAgeMs: 0` forces a fresh read. An error throws, never guesses | The membership check before every send | Suite (cache rules) + **Attest** (freshness against the real platform) | `adapter-contract.test.ts:241` |
| M7 | **Mentions.** Text shows mentions as `@name`, with FUSHI's own removed. `mentionSpans` give IDs by position. U+E000–U+F8FF is stripped from text. On output, a mention comes only from `OutboundMessage.mention`, never a broadcast (`all`, `here`, `channel`, a user group) | Owner commands read people by position; no session pings a group | Suite | `lark-commands.test.ts`; to build: the private-use strip and broadcast spellings for each adapter |
| M8 | **Escaping.** Every text field a session, the model or another person wrote is escaped for where it's placed: no tag opens, no image renders from a key, no link hides its target, no non-web link. A card that doesn't `fit` is refused, never cut | "No markup from a session" (safeguards §3, PR #21) | Suite (property test against the adapter's own escaper) + **Attest** (against the real renderer: a parser differential, §7 R22) | `lark-escape.test.ts`; to build: a per-adapter fast-check property |
| M9 | **Idempotency:** §4.1.5 | Outbox (T9) | Suite | to build |
| M10 | **Confinement.** A send goes only to the target's chat; `replyTo` belongs to it. `edit` and `unreact` touch only FUSHI's own messages and reactions. Reads never cross chats | A session's own chat only (safeguards §2.2) | Suite | `adapter-contract.test.ts:220`, `chatlog.test.ts`, `images.test.ts` |
| M11 | **No secrets in errors or logs** | Secret hygiene | Suite | `lark-adapter.test.ts` |
| M12 | **Backfill parity.** History reads normalise exactly like live events, with the same `dedupId` | Dedup, ACL on missed messages | Suite | `backfill.test.ts` |
| M13 | **Outbound only.** It opens connections and listens on no port | Design §2 "no network port" | **Attest** | review |

**MUST NOT:**
- interpret a card value;
- read a group's messages when added (metadata only);
- show a member list to a session;
- mention anyone not in `OutboundMessage.mention`;
- retry sends beyond transport retries;
- cache membership longer than `maxAgeMs`;
- **use a platform's out-of-band reply channels.** On Slack these are `response_url` and `trigger_id`: they post or open views outside the send path, so a message would skip the reply checks and the membership check. Every post goes through `send`;
- import core beyond `contract.ts`, `forward.ts`, `content.ts`, `cards.ts` (token hashing) and `store.ts`. `test/adapter-imports.test.ts` enforces this (PR 2).

#### 4.1.7 Slack: the contract's first test (PR 3)

| Contract item | Slack |
|---|---|
| Connection (M13) | Socket Mode over `apps.connections.open`; acknowledge each envelope. Node's `WebSocket` and `fetch`, no Bolt (the repo prefers built-ins) |
| IDs | `slack:<id>` for users (`U…`/`W…`) and channels (`C…`/`G…`/`D…`); messages `<channel>/<ts>` |
| Tenant (§4.1.2) | The owner's organisation is the owner's `enterprise_id` on Enterprise Grid, else `team_id`. A user is in it only if `users.info` shows that ID and not `is_restricted`/`is_ultra_restricted` (guests) and not `is_stranger` (Connect). Otherwise their tenant is `slack:guest:<team>` or `slack:ext:<team>`, which is outside |
| External groups | `is_ext_shared` → external. `is_org_shared` (shared between workspaces of the same Grid organisation) is **not** external: those members share the owner's `enterprise_id`, and each is still checked by the rule above |
| Membership (M6) | `conversations.members` plus `users.info` per member, cached with its own age rule: a member list at most `maxAgeMs`; a person's tenant at most 1 h (guest status can change). A `member_joined_channel` event drops the chat's cache entry at once |
| Content kinds (M2) | `subtype` decides. `file_share` → image or file. A bot (`bot_id`) is `senderKind: "bot"`. Blocks and attachments from bots → `card`. `attachments[].is_share` → `forward`, with core's transcript. **Unfurls:** `attachments` that Slack or an app added to a person's message never enter `text`. A message carrying them is `card`, the less trusted kind |
| Edits (M4) | `message_changed` and `message_deleted` are dropped and audited; never a new message. Unfurls that arrive as `message_changed` are dropped by the same rule |
| Threads, quotes | `threads: true` (`thread_ts`); `quoteReply: false` (core falls back to replying in the thread) |
| Cards, buttons (M5) | Block Kit. A button's `value` carries `CardActionValue` JSON. In `block_actions`, `user.id` and `user.team_id` are Slack's authentication; refuse a payload whose `channel.id` or `container.message_ts` isn't the token's. `response_url` and `trigger_id` are ignored (MUST NOT) |
| Mentions (M7) | Normalise `<@U…>` with spans; strip the private-use range. Output only `<@U…>` from `mention`; `<!channel>`, `<!here>`, `<!everyone>` and `<!subteam^…>` are escaped |
| Escaping (M8) | `&`, `<` and `>` become entities in every untrusted field, so `<url\|text>`, `<!…>` and `<@…>` can't open. `plain_text` where Block Kit allows. A markdown link whose text isn't its URL is shown as `text (URL)` (Slack hides link targets) |
| Code lines | Core's detector already catches fences. `extraCodeLines`: inline backtick spans don't count as code blocks, so none |
| History | `conversations.history`/`replies`. `ts` has microsecond precision and the API takes it as `oldest`/`latest`, so it's exact to the millisecond with no trim |
| Asker-only | `askerOnly: false` in M0: ephemeral messages can't be edited and don't persist, and every M0 card that would use them is edited later. M1 revisits this |
| DM, edit, reactions, pins | `conversations.open` (`dmByPersonId: true`); `chat.update`; `reactions.add`/`remove`; `pins` (`topNotice: false`) |
| Progress | `chat.update`, with `minIntervalMs: 1500` (Slack's rate tiers) |
| Stickers | none |
| Attachments | `files.info`, whose `channels` must include the chat; `url_private` with the bot token; `maxBytes` enforced while streaming |
| Bot messages | Pushed: `botMessagesPushed: true` |
| Idempotency (M9) | `chat.postMessage` `metadata: { event_type: "fushi_send", event_payload: { key } }`; before a resend, look the key up in the chat's history from the outbox window |
| `fits` | Text ≤ 40,000 characters; at most 50 blocks; a section's text ≤ 3,000 characters; button values ≤ 2,000 characters |
| Secrets | `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`; `secretEnvPatterns: [/^SLACK_/i]` |

### 4.2 Runtime port: internal for this release

`src/core/runtime/port.ts` stays as it is, internal and unversioned. There's one runtime, so a public port would freeze guesses. §3.4 records what core knows about Claude Code today (R1-R14).

**What a future public port needs** (recorded, not built):
- **One sandbox vocabulary,** shared with the platform's runner: filesystem allow, deny and read-allow lists, network allow and deny hosts, unix-socket folders, and no localhost. The runtime enforces it in its own sandbox, or the port refuses it. Revision 1's `sandbox: "platform"` mode (core wrapping the runtime's process) is dropped: two sandboxes nested around one process would make it unclear who enforces what.
- **One side-model call** instead of four interfaces: `structured({ instructions, schema, prompt, tier, timeoutMs }) → unknown`. It runs with no tools, no settings and no persistence, and core validates the output against `schema`. Route, judge, describe and the M1 reviewer all use it.
- **Refused hosts as an event** (R8), a base prompt (R9), skill loading (R10), a transcript folder (R11), model tiers (R12).
- **The MUSTs that hold today, as internal invariants:**
  1. every tool call passes `beforeTool`, failing closed;
  2. `afterTool` runs before the result reaches the model, failing closed;
  3. approvals are held (`hold`; `gate.ts` refuses `deny_and_resend` for owner and group);
  4. the sandbox policy is applied exactly and fails closed when unavailable;
  5. there's no unsandboxed escape hatch;
  6. narrowing applies live, or the session restarts narrower;
  7. only core's filtered environment is passed;
  8. the loaded set is reported.
- **New MUST: provider-side tools are off,** or pass `beforeTool` and `afterTool` like any other. Provider-side tools are ones that run at the model provider, such as hosted web search, code execution or remote MCP connectors. Such a tool reaches the outside world without the guard, the sandbox or taint marking. Today the Claude runtime offers only Claude Code's local tools and FUSHI's in-process MCP server. A test asserts that the options offer no server-side tool (`test/runtime.test.ts`, PR 12).

### 4.3 Platform layer

The platform port stays small, and is built in two steps around a Linux probe spike.

```ts
// src/platform/port.ts
export interface Platform {
  readonly id: "darwin" | "linux";
  service: ServiceManager;     // PR 6
  images: ImageTools;          // PR 6
  notify(n: { title: string; text: string }): Promise<void>;   // PR 6; fixed text only
  doctor(): Promise<CheckResult[]>;                            // PR 6, extended in PRs 9 and 10
  sandbox: RunnerSandbox;      // PR 9: today's interface, plus the feature set PR 8 learned
  pathAliases(): ReadonlyArray<readonly [string, string]>;     // PR 9 (M18)
}
```

The following stay in core as tables keyed by OS, not in the port:
- risk rules, never-writable paths and credential stores;
- shared read-denies and developer-tool folders;
- the prompt's OS lines;
- the secret store.

#### 4.3.1 Service manager (PR 6; systemd in PR 10)

```ts
export interface ServiceManager {
  readonly kind: "launchd" | "systemd-user";
  install(o: InstallSpec): Promise<InstallResult>;   // renders and shows the unit first, then loads it
  uninstall(persona: string): Promise<void>;
  restart(persona: string): Promise<void>;
  status(persona: string): Promise<{ loaded: boolean; pid?: number; lastExit?: number }>;
  supervised(env: NodeJS.ProcessEnv): boolean;
  readonly logs: "files" | "journal";
  readonly stopTimeoutMs: number;
}
```

| fushid exit | launchd (today) | systemd user unit (PR 10) |
|---|---|---|
| 0: stay down | `KeepAlive: { SuccessfulExit: false }` | `Restart=on-failure`: 0 isn't a failure |
| 75: restart now | KeepAlive restarts it | restarts with `RestartSec=1` |
| 78: refused, retry later | `ThrottleInterval` 30 s | systemd has **one** `RestartSec` for every exit. So the launcher (`src/cli/launchd.ts:38-41`, a start script that is part of no release) **sleeps 30 s before exiting 78**, keeping the delay without slowing a 75 restart |
| 70: past the deadline | restarts | restarts |
| Repeated restarts | launchd throttles | `StartLimitIntervalSec=0`, so a long run of refused starts never makes systemd give up on the unit |
| Logs | files fushid rotates | journald, with no rotation by fushid |
| Supervised | `XPC_SERVICE_NAME` starts with `fushi.fushid.` | `INVOCATION_ID` set and `FUSHI_UNIT` equal to the unit name |
| Start at login | the LaunchAgent | `systemctl --user enable`; `loginctl enable-linger` only if the owner asks |

#### 4.3.2 Image tools and notify (PR 6)

```ts
export interface ImageTools {
  readonly kind: "sips" | "ffmpeg" | "none";
  size(file: string, signal?: AbortSignal): Promise<{ width: number; height: number } | undefined>;
  resize(input: string, output: string, o: { maxEdge: number; format: "png" | "jpeg" }, signal?: AbortSignal): Promise<boolean>;
  firstFrame(input: string, output: string, signal?: AbortSignal): Promise<boolean>;
}
```

- **Core keeps** the byte signature checks, the 0700 temp folder, the audit and the caps (`src/core/adapter/images.ts`).
- **`notify`** is `osascript` on macOS, and `notify-send` on Linux if present, else a log line. The text stays core's fixed line.

#### 4.3.3 OS sandbox for FUSHI's own runners

FUSHI runs three kinds of process outside the session's sandbox:
- **manifest tools:** network only through a per-call proxy;
- **passthrough tools:** a write scope as well;
- **setup steps:** a write scope, read denies with re-allows, and metadata-only folders.

Today this is Seatbelt (`src/core/manifests/sandbox.ts`, `src/core/workspace/setup.ts`). The session's own sandbox is the runtime's: Claude Code's Seatbelt profile on macOS, and its bubblewrap sandbox on Linux.

**Linux facts the design must respect:**
- **A network namespace doesn't block unix sockets by path.** fushid's console socket, the Docker socket, D-Bus (and through it systemd-resolved and the Secret Service), the SSH agent, and the nscd socket all stay reachable from inside `--unshare-net`.
- **seccomp can't filter `connect()` by path,** because a BPF filter can't read the socket address the call points to. Unix sockets can only be denied as a whole, with `socket(AF_UNIX, …)` refused, or hidden with a filesystem view that doesn't bind them.
- **So a runner needs `unix.none`:** a seccomp filter that refuses `socket(AF_UNIX)`, installed **after** the proxy bridge has opened its own socket, then `exec` of the tool. This is how Claude Code's Linux sandbox does it, as far as its sandbox runtime's design shows. The spike (PR 5) confirms it.
- **bubblewrap can't deny a path that doesn't exist:** it can only mount over existing paths. So `fs.denyMissing` is a feature with two policies:
  - **refuse:** the spec can't be enforced, so the call is refused;
  - **precreate:** fushid creates an empty, owner-only placeholder (a 0700 folder or a 0600 file) at the path before the run, then denies it.

  Writes to a never-writable path that doesn't exist yet (`~/.config/autostart`) need **precreate**. Read-denies of secrets that don't exist need nothing.
- **Ubuntu 24.04 restricts unprivileged user namespaces** (AppArmor's `apparmor_restrict_unprivileged_userns`). bwrap fails there unless an AppArmor profile allows it. So `doctor` runs a real `bwrap --ro-bind / / true` rather than checking that the binary exists, and CI sets the sysctl, or installs the profile, on its runner.

**Guarantees, and the tests that pin them.** Sandbox key: (a) the runtime's session sandbox, (b) the manifest runner, (c) the setup step. A `[mac]` test becomes `[sandbox]` (PR 8) where it tests a guarantee rather than a macOS tool; `[sandbox]` runs on both OSes.

**Network egress**

| # | Guarantee | Sandbox | Pinned by today | Linux needs |
|---|---|---|---|---|
| S1 | No name resolves inside the sandbox, by any resolver path: libc, the system resolver (mDNSResponder, or systemd-resolved over its unix socket or D-Bus), nscd, a DNS stub on localhost, direct UDP or TCP, the runtime's own resolvers | a, b, c | `egress-probes.test.ts:287` "[mac] owner: getaddrinfo, dscacheutil, dig, nslookup, Node's resolvers and curl resolve nothing; …", `:302` "[mac] coding, a repo with hosts: the same" | `--unshare-net` **and** `unix.none`: the netns alone leaves systemd-resolved and nscd reachable by their unix sockets. The probe adds `getent hosts`, `resolvectl query`, `dig` and Node `dns` |
| S2 | The proxy refuses an unlisted name without resolving it, and resolves an allowed one itself | a, b, c | `egress-probes.test.ts:287` (403 "not on the allow list"; 502 for an allowed name); `hosts.test.ts:921` | The same proxy (`src/core/network/proxy.ts`), reached through a unix socket bound into the namespace and bridged to a localhost port inside it, opened before `unix.none` applies |
| S3 | A declared host is reached only through the per-call proxy | b | `hosts.test.ts:904` | The bridge in S2 plus `proxyEnv` |
| S4 | A credentialed host is never in a sandbox's allow list; a manifest tool reaches it through its own proxy | a, b | `hosts.test.ts:911`, `credentialed-sandbox.test.ts` | Unchanged: core computes the lists |
| S5 | A tool that declares no hosts reaches nothing | b, c | `hosts.test.ts:956`, `setup.test.ts:242` (a build step) | `--unshare-net` **and** `unix.none` |
| S6 | A direct connection around the proxy fails, other localhost ports included | a, b, c | `hosts.test.ts:962` | The namespace's own loopback; only the bridged port exists |
| S7 | No unix socket, except (session only) in its own `$TMPDIR` | a, b | `egress-probes.test.ts:11-12` (`allowAllUnixSockets` leaks to mDNSResponder); `src/runtimes/claude/options.ts:204-208` | Runners (b, c): `unix.none`. Sessions (a): Claude Code's Linux sandbox; whether it can allow one folder is **to verify** in the spike. If not, coding sessions' local test servers over unix sockets don't work on Linux, which is a documented limit, not a widening |
| S8 | WebFetch never reaches this machine | guard | `egress-probes.test.ts:51`, `:64`, `:74`, `:418` | OS-independent; runs on Linux too |
| S9 | A redirect to another host or port isn't followed | runtime | `egress-probes.test.ts:362` | The runtime's behaviour; re-run on Linux |

**Filesystem**

| # | Guarantee | Sandbox | Pinned by today | Linux needs |
|---|---|---|---|---|
| S10 | Writes only in the scope (per-call temp, declared folders) | b | `passthrough.test.ts:354` | `--ro-bind / /`, then `--bind` per real-path scope folder, `--dev /dev`; never-writable paths that don't exist get `fs.denyMissing: precreate` |
| S11 | Without a write scope, the default manifest profile restricts only the network, **and that includes unix sockets** (`(deny network*)` covers them on macOS), and writes in FUSHI's runtime home (S11a) | b | `passthrough.test.ts:376`; `src/core/manifests/sandbox.ts:5-6` | `--bind / /`, `--unshare-net` **and** `unix.none`. Today's Linux runner (`unshare --net`) doesn't match: it leaves unix sockets open |
| S11a | No manifest call, scoped or not, writes in FUSHI's runtime home, but its own temp folder there; denied last, so no scope folder allows it again | b | `passthrough.test.ts` ("writes nothing in FUSHI's runtime home"); `src/core/manifests/sandbox.ts` `writeDenyRules` | `--ro-bind` FUSHI's home over the writable binds, then `--bind` the call's temp folder when it lies inside. Today's Linux runner doesn't restrict writes at all |
| S12 | Setup writes only the tree and the cache; `.git/config`, `hooks`, `info` and alternates are denied again inside the tree | c | `setup.test.ts:242` | `--bind` the tree, then `--ro-bind` the `.git` entries over it. A missing `hooks/` or `info/` uses precreate |
| S13 | Read deny with re-allow: `~/.ssh`, the secrets row and `~/.fushi` unreadable; tree, cache and clone readable again; the folders on the way are metadata-only | c | `setup.test.ts:242`, `:356` | `--tmpfs ~/.fushi`, then `--ro-bind` the tree, cache and clone. Metadata-only is approximated (an empty tmpfs parent lists only what's bound); declare `fs.metadataOnly` as approximate |
| S14 | A coding session can't read the home, the user temp folders, FUSHI's records or the checkout; node, pnpm and git still work | a | `coding-sandbox.test.ts:645` | Claude Code's Linux `denyRead`/`allowRead`; whether the precedence matches is **to verify** in the spike |
| S15 | A coding tree's `.git` can't be moved, recreated, removed or replaced | a | `coding-sandbox.test.ts:584` | The runtime's `denyWrite`; renaming the parent folder must be denied too (probe) |
| S16 | A grant and its revoke apply to a running session | a | `write-grants.test.ts:896` | The runtime's live update, or a restart in the narrower profile |
| S17 | No shared `/tmp`; the session's own short `$TMPDIR` works | a | `write-grants.test.ts:949`, `:996` | `--tmpfs /tmp` plus the bound `$TMPDIR` |

**Process**

| # | Guarantee | Sandbox | Pinned by today | Linux needs |
|---|---|---|---|---|
| S18 | A timed-out call is killed, children included | b, c | `runner.test.ts:252`, `setup.test.ts:308` | `--die-with-parent`, `--unshare-pid` |
| S19 | Only the allowed variables; never a secret | b, c | `runner.test.ts:267`, `setup.test.ts:242` | `--clearenv`, then `--setenv` per variable |
| S20 | A failed start writes one audit row with the reason | b | `runner.test.ts:303` | bwrap's exec error parsed (M14) |
| S21 | The git-pack tools work under the default profile | b | `runner.test.ts:136-213`, `output-reducers.test.ts:368`, `sessions-guard.test.ts:305` | The same tests under bwrap |

**Platform contract tests that aren't sandbox guarantees**

| # | Guarantee | Pinned by today | Linux |
|---|---|---|---|
| S22 | First frame of an image, and resize | `stickers.test.ts:264`, `:279`; `images.test.ts:124-266` (fakes) | ffmpeg; the same fake-spawn cases |
| S23 | The service manager's live cycle: trial promotion and rollback, exits 75 and 78, kill -9 | `upgrade-launchd.test.ts:80-234`. **It runs nowhere today:** `FUSHI_LIVE_LAUNCHD=1` gates it, it has no `[mac]` tag, and the tag guard can't see the variable | Fixed in PR 0 (in progress). `upgrade-systemd.test.ts` follows the same pattern in PR 10 |
| S24 | A release refuses when a platform test skipped | `release.test.ts:777`, `:941` | Extended to Linux in PR 10 |

**Implementation route (PR 5, then PR 8):**
1. **Evaluate Anthropic's open-source sandbox runtime package** first, as a library for runners (b, c). It already does the netns, the proxy bridge and the seccomp `AF_UNIX` filter on Linux, and Seatbelt on macOS, so FUSHI's runners would match the session sandbox's semantics. To check:
   - its licence against Apache-2.0 distribution;
   - the 7-day and exact-version rules;
   - whether it takes FUSHI's own proxy (`src/core/network/proxy.ts`, which keeps the credentialed-host logic);
   - whether it can express setup's write-denies inside a write allow.
2. **If not,** `src/platform/linux/bwrap.ts` generates the argv itself, plus a minimal seccomp helper. The spike shows whether it can be a pre-built BPF program applied by a tiny launcher. A native build script is ruled out by the supply-chain rule (no dependency build scripts).
3. **Either way, `RunnerSandbox` gains a declared feature set** in PR 9, not before: `net.none`, `net.proxyOnly`, `unix.none`, `fs.writeScope`, `fs.readDeny`, `fs.readReallow`, `fs.denyMissing` (refuse or precreate), `fs.metadataOnly` (exact or approximate), `proc.dieWithParent`. A spec needing an absent feature is refused.

### 4.4 Pack format v1

**Today, accurately:**
- **`pack.yaml`:** `name`, `version`, `description` (`src/core/manifests/schema.ts:595-601`).
- **Convention:**
  - `tools.yaml` (T8, with `passthrough` entries);
  - `skills/<name>/SKILL.md`, each with an optional `tools.yaml`;
  - `policy.yaml` (`id_patterns`, `person_patterns`, `alert_sources`, `war_rooms`: `src/core/packs/policy.ts:104-125`);
  - `knowledge/` docs.
- **Packs come from** the install (`git`, `knowledge`) or from `~/.fushi/packs/<name>/` (`src/core/packs/load.ts:1-3`).
- **The lock** (`personas/<persona>/lock.yaml`, `src/core/packs/lock.ts:1-13`) is the owner's reviewed selection. Only fushid writes it, and only on an owner decision. It's on the floor, read live like the ACL. It holds:
  - `sources:` the pinned commit of each source in the persona config's `skills.sources`;
  - `skills:` an explicit list per session kind (`owner`, `coding/<repoId>`, `group`, which is always empty).

  A missing lock means owner sessions get the loaded packs' skills, and nothing else.
- **Skill sources** (`src/core/packs/sources.ts:1-10`) are materialised at one commit into immutable folders: `~/.fushi/sources/<id>@<commit>/` and `~/.fushi/sources/repos/<repo>@<commit>/`. Each holds `tree/`, a `snapshot.json` with a content hash, and a generated `.claude-plugin/plugin.json` (runtime-specific: R10).
- **Fingerprints** (`src/core/packs/fingerprints.ts`) record what a reviewed pack contained.

**v1 adds one field** (PR 11):

```yaml
schemaVersion: 1     # required from v1; a pack without it is read as v1 with a one-time owner notice
name: example-company
version: 2.3.0
description: Tools, skills and knowledge for one company's platforms.
```

```ts
export const PackFile = z.object({
  schemaVersion: z.literal(1).optional(),      // absent → 1, with a notice; required once v2 exists
  name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  version: SemVer,
  description: z.string().min(1).max(500),
}).strict();
```

**Added within v1** (2026-11-20, [knowledge](../m0/walkthroughs/knowledge.md) §2.8), additive fields that a pack written before them never uses:
- a knowledge doc's header may carry `from: {repo, paths}`: its body is read from a registered repo's tracked files at the repo's read commit, instead of being copied into the pack; `updated` then comes from the repo. A fushid before this field refuses such a doc (unknown field), not the pack;
- the pack name `repo` is reserved (repos' own knowledge docs, `repo/<repo>/<path>`).

`repos.yaml` (install config, not a pack) gains `services` and `knowledge` per repo, also additive.

**The promise:**
- A fushid reads its own pack schema version and the one before it. A newer version is refused, naming the version it needs.
- Within a version, changes are additive: new optional files and fields.
- A safety check may be added at any time, whatever the version, and may refuse a pack that passed before. Release notes say so.
- Tool manifest field meanings never change within a version.

Revision 1 added more, and v1 drops all of it:
- `requires` and `provides`;
- `hosts.yaml`, including the "private hosts as proposals" scheme;
- entitlements, pager and residency files.

M1 adds what it needs as additive fields in its own PRs. Guidance-only skill variants and lock fields come in "pack sync and variants", and `residency` in manifests comes in "data labels".

**What a pack may never do** (§1.4):
- widen a sandbox;
- name a chat, a person or the owner;
- change the floor, the never-writable list or an approval rule;
- remove a check;
- add prompt text. Skills steer owner sessions, which is why the owner reviews them, but a pack can't put text in the core prompt or another profile's prompt.

### 4.5 M1 surface: a sketch, not normative

Each item names the M1 PR that adds it. The shapes are starting points for those PRs.

| M1 item | Where it plugs in | Sketch |
|---|---|---|
| **Pager** | M1 PR "paging" | A core `Pager` port. Two implementations: the adapter's urgent-message facet (Lark urgent alerts first), or a pack's manifest tool marked `pager` (PagerDuty, phone) run by the manifest runner behind its proxy. Policy in core: an owner card for every page; the target must be on shift by an entitlement source; the model may draft but never page |
| **Entitlement sources** | M1 PR "entitlement sources" | `entitled({ personId, service, at }) → Entitlement \| undefined`, throwing on failure. Three sources: the team list from ACL v2 (config), optionally suggested from the adapter's directory; the oncall schedule from a pack's manifest tool with a typed result; incident grants (core cards). Group membership never entitles |
| **Client protocol** | PR 7 (the `service` field) and M1 PR "desktop app" | Already versioned (`protocol/v1.ts:5-8`, the hello at `:1797-1831`). The desktop app adds `client.kind` and a server feature list to the hello, as additive fields. Rule: no extension's name in a protocol enum. The owner check stays the socket's file modes; Touch ID is extra, never a substitute for a card token |
| **Code reviewer** | M1 PR "code reviewer" | Core policy: it runs only on drafts the overlap check flags; it sees the draft, the policy and the audience group, with no tools and no session context; its verdict is fixed (allow, redact, block); unsure or failing means block. The model comes from the runtime's side-model call (§4.2). The reply checks become an ordered list of stages, each of which may only hold or narrow |
| **Keychain secret store** | M1 PR "Keychain secret store" | A `SecretStore` interface in core (`load`, `set`, `delete`, `names`, `readers`) with a file backend (today's) and a darwin Keychain backend limited to a signed `fushid`. It never falls back to the file quietly. It needs the single signed executable (design line 1691). Linux keeps the file, and systemd credentials are [Later] |
| **Pack sync, hashes, variants** | M1 PR "pack sync and variants" | Lock fields `variant` and `usedBy`; a hash check at every session start; `skills/<name>/variants/guidance-only/SKILL.md`; a skill with no variant is never offered to group or colleague DM sessions |
| **Colleague DMs, tiers, ACL v2** | M1 PR "migration: open the profile `CHECK`", then M1 PR "colleague DMs and tiers" | `acl.yaml` `schemaVersion: 2`; `Principal { id, tier }`; a `colleague_dm` profile in the registry from PR 12; the adapter's any-person `dm` target |
| **Data labels, asker-only** | M1 PR "migration: session data label", then M1 PR "data labels and asker-only" | A `DataLabel` column beside the taint mark; `residency` in manifests; the `asker` send target only on adapters whose asker-only messages fit its flows |

### 4.6 Which safeguards each part carries

| Safeguard (safeguards.md) | Core | Adapter | Runtime (internal) | Platform | Pack |
|---|---|---|---|---|---|
| Rule of Two (§2) | profiles, guard, outflow refusals | M1, M2, M4, M10 | invariants 1-6 | S10-S17 | adds tools only to the profiles its manifests list, under review |
| Network floor (§3) | host lists and kinds, the proxy | M13 | sandbox applied exactly | S1-S7 | — |
| Credentialed hosts | lists, card refusal | — | never allowed | S4 | — |
| No markup from a session | fields; core's code-line and link detectors | M7, M8, `extraCodeLines`, `extraLinks` (add only) | — | — | — |
| Card size | the 3,000-character cap | `fits`; refuse, never cut | — | — | — |
| Card tokens, approvals | issue and check | M5; no `response_url` | `hold` | — | — |
| Membership check | ChatOut | M6, M10; tenant definition (§4.1.2) | — | — | — |
| Taint (§4) | marks, carried marks | M1, M2, M3, M4, M12 | before and after hooks, failing closed; provider tools off | — | reviewed; a pack update re-hashes |
| FUSHI's records unreadable | read-deny lists | — | its state folders (R2, R11) | S13, S14 | — |
| Secrets never in a session | `childEnv`, `NEVER` from module secrets | M11, `requiredSecrets`, `secretEnvPatterns` | invariant 7 | S19 | a doc holding a secret is refused |
| Never-writable list, risky commands | core tables, all OSes' entries everywhere | — | `denyWrite` | `fs.denyMissing: precreate` | — |
| Outbox | outbox | M9 | — | — | — |

## 5. Onboarding

### 5.1 Before anything is published: versioned config (PR 14)

`config.yaml` and `acl.yaml` carry no version today. `fushi init` would write them, and a config reference would document them, so both get a version first:
- **`schemaVersion: 1`** in each. That means today's shape; absent is read as 1.
- **The loader reads versions 1..current** and refuses a newer one, naming it.
- **`fushi config migrate`** rewrites an older file in place, with a backup.
- **ACL v2 is decided in the M1 "colleague DMs and tiers" PR**, as `schemaVersion: 2`. PR 14 decides only that it will be a version, so init can write v1 now without boxing M1 in.

### 5.2 `fushi init` (PR 15)

`fushi init` (`src/cli/init.ts`) is interactive and idempotent, and each step can be re-run (`--step <name>`). It writes nothing outside `~/.fushi` until its last step, which is `fushi install`. **Landed in #18**; what was built, and where it differs from the list below, are in §3.5's status list.

1. **Preflight** (`platform.doctor()`):
   - Node 26, pnpm, git;
   - the runtime's login into FUSHI's own config folder;
   - a sandbox that really runs: `sandbox-exec`, or a real `bwrap` call (§4.3.3);
   - ffmpeg;
   - disk space.

   A sandbox that doesn't run stops init.
2. **Persona:** the ID, and `config.yaml` written from a commented template with `schemaVersion: 1`.
3. **Chat app:** pick an adapter from the module map. Each `AdapterModule` adds:

   ```ts
   init?: {
     guide(): string[];                                   // steps with links to the platform's docs
     appManifest?(persona: string): string;               // Slack takes one
     scopes(): Array<{ name: string; why: string }>;
     findOwner(secrets: Secrets, o: { timeoutMs: number }): Promise<{ id: string; tenantId: string } | undefined>;
   };
   ```

   - **Lark:** a custom app; the bot; long-connection events; scopes (`contact:user.base:readonly` optional, `src/adapters/lark/adapter.ts:147`); publish a version.
   - **Slack:** paste the app manifest (Socket Mode, bot scopes, events, interactivity); install it; copy the bot token and an app-level token with `connections:write`.
4. **Secrets:** `fushi secret set` for each name in `requiredSecrets`, with echo off.
5. **The first owner:** init starts the adapter in live-check mode and asks the owner to DM the bot. `findOwner` returns the verified sender, and init writes `acl.yaml` (`schemaVersion: 1`, the owner, no chats). This replaces finding the ID by hand (`src/daemon/adapter-check.ts:68`).
6. **A sample pack:** `packs/example/` (added in this PR), copied to `~/.fushi/packs/example`. It holds `schemaVersion: 1`, one manifest tool that runs `date` with no hosts, one skill, one knowledge doc and an empty `policy.yaml`.
7. **Host classification:** explain the three lists and that an unlisted host counts as multi-tenant.
8. **Install:** `fushi install` through `platform.service`.

Acceptance is `test/init.test.ts`, which uses a fake adapter module with a scripted `findOwner`, a fake platform and a temp home. It checks:
- which files were written;
- that no secret value is outside the store;
- that a sandbox that doesn't run stops init;
- that re-running a step changes nothing.

### 5.3 Docs plan

There are about 145k words across 22 walkthroughs today, essentially a decision log with 109 owner-dated decisions. **The walkthroughs stay where they are:** `docs/m0/walkthroughs/` is referenced about 104 times in 83 files.

| Path | Content | PR |
|---|---|---|
| `docs/README.md` | The docs map | 16 |
| `docs/design-history/README.md` | **An index**, not a move: each walkthrough, what it decided and its status, linking to `docs/m0/walkthroughs/*` in place | 16 |
| `docs/quickstart.md` | From zero to a reply in 15 minutes with `fushi init` | 16 |
| `docs/concepts.md` | Persona, owner and tiers, chats and sessions, profiles, packs, knowledge, memory | 16 |
| `docs/security-model.md` | The threat, the Rule of Two, the floor, taint, the cards that remain, accepted residuals, the trust model (§1.4) and the adapter MUSTs with their labels | 16 |
| `docs/reference/config.md` | Generated from the zod schemas' `.describe()` (`tools/gen-config-ref.ts`), with a stale-file test; **only after PR 14** | 16 |
| `docs/reference/protocol.md`, `docs/reference/cli.md` | Protocol (generated as today) and CLI (from `src/cli/help.ts`) | 16 |
| `docs/guides/adapter-authoring.md` | The contract, MUSTs, suites, `fits`, escaping, Slack as the worked example; **only after Slack merged** | 4 |
| `docs/guides/pack-authoring.md` | `pack.yaml` v1, manifests and passthrough, skills, knowledge, policy, the lock, the promise | 16 |
| Runtime and platform guides | Not written: the runtime port is internal, and the platform port only settles after PRs 8 and 9 | later |

`test/docs-links.test.ts` (PR 16) checks that every relative link in `docs/` resolves.

## 6. Migration plan

Each PR branches from `main` after the previous one merged, so none is stacked, and each is squash-merged. Each one runs:
- `pnpm typecheck` and `pnpm lint`;
- the named test files (`pnpm test:files`);
- the full suite once, in CI;
- `pnpm test:mac` where `[mac]` code is touched.

Marks:
- **B**: changes behaviour;
- **gate**: must land before M1 feature work that depends on it;
- **Proof**: for a "no behaviour change" PR, what shows it.

### 6.0 The sequence

| # | PR title | B? | Gate | Proof of no behaviour change |
|---|---|---|---|---|
| 0 | test: golden files for sandbox profiles and runtime options (**done**, in the import, #1) | no | **gate** | It is the proof for the rest |
| 1 | refactor: chat adapters from a static module map (**done**, in the import, #1) | no | **gate** | Goldens unchanged; full suite; `compose-second-adapter.test.ts`; `no-lark-in-core.test.ts` |
| 2 | refactor: adapters say what fits, read history exactly, and add to core's detectors (**done**, #6) | no | — | Goldens; `replies`, `post-only`, `commands`, `chatlog` tests unchanged; new contract cases pass on Lark and the fakes |
| 3 | feat: Slack adapter | **B** (new, opt-in) | — | — |
| 4 | refactor: adapter contract facets and authoring guide | no | — | Goldens; the contract suite on Lark, Slack and the fakes |
| 5 | spike: Linux sandbox probes | no (no product code) | — | — |
| 6 | refactor: platform port for service, notify and images | no | — | Goldens; `pnpm test:mac`; `platform-boundary.test.ts` (partial) |
| 7 | feat: service kind in the console protocol | **B** (additive field) | — | — |
| 8 | feat: Linux sandbox for manifest tools and setup steps | **B** (Linux only) | — | macOS goldens unchanged |
| 9 | refactor: platform sandbox and path aliases | no | — | Goldens (macOS profiles byte-identical); `[sandbox]` suite on both OSes |
| 10 | feat: Linux platform: systemd, notifications, images | **B** (Linux only) | — | — |
| 11 | feat: pack schema version (**done**, with 14) | **B** (a one-time notice for packs without it) | **gate** | — |
| 12 | refactor: profile registry (**done**, in the import, #1) | no | **gate** | Goldens: Claude options for each profile byte-identical; full suite |
| 13 | refactor: public names and wording (**done**, #8 and #9) | **B** (renamed keys with aliases; copy) | — | — |
| 14 | feat: schema version for config and ACL (**done**, with 11) | **B** (accepts the field; `fushi config migrate`) | **gate** | — |
| 15 | feat: fushi init (**done**, #18) | **B** (new command) | — | — |
| 16 | docs: index, quickstart, concepts, security model, references, pack guide (**done**, #19) | no (docs only) | — | — |

**Gate PRs (0, 1, 11, 12, 14)** depend on nothing in phases B or C (Slack, Linux). If M1 starts first, merge them first, in the order 0, 1, 12, 11, 14. Each still branches from `main`.

### 6.1 Phase A: pin, then the adapter seam

**PR 0: golden files** (**done**, in the import, #1).
- Goldens taken from `main`:
  - `seatbeltProfile` and `setupProfile` output;
  - the Claude options for each profile over a fixed input matrix.
- A CI rule makes a refactor PR unable to edit `test/golden/**`.
- The S23 gap closes: `upgrade-launchd.test.ts` gets somewhere that runs it.
- From here on, every "no behaviour change" PR proves it against these goldens, and the goldens are never regenerated in the PR they guard (§7 R23).

**PR 1: chat adapters from a static module map.** No behaviour change.
- Adds `src/daemon/modules.ts` (`BUILT_IN`) and `Modules` in compose (§4.0). `src/daemon/evals.ts` takes the same map (R14).
- Fixes L1, L2, L4, L5 (`git mv src/daemon/adapter-check.ts src/adapters/lark/check.ts`; a dispatcher stays at `src/daemon/adapter-check.ts`), L6 and L23.
- `NEVER` is built from `FUSHI_SECRET_`, every module's `requiredSecrets` names and its `secretEnvPatterns`.
- The registry records the adapter's name and refuses a mismatch. Existing installs record `lark` at their first start after the upgrade.
- Tests pass their own map. There's no `FUSHI_TEST` switch, and `fake` isn't in `BUILT_IN`.
- Acceptance:
  - the full suite and goldens unchanged;
  - new `test/adapter-modules.test.ts`: an unknown `adapter:` refuses the start, naming the known ones; a prefix outside the map is refused; `NEVER` holds every module's names and patterns; a recorded `lark` and a configured `fake2` refuse the start;
  - new `test/compose-second-adapter.test.ts`: compose with a map holding only a `FakeAdapter` under `fake2`. Drive end to end: an owner DM, an allowlisted group message (intake, ACL, router, scripted runtime, reply checks, outbox, membership, send), an approval click, the controls card and a backfill;
  - new `test/no-lark-in-core.test.ts`: no Lark naming (any case, either of the platform's names) in `src/core`, `src/daemon` or `src/cli`, except an allowlist of comments that PR 2 empties.

**PR 2: adapters say what fits, read history exactly, and add to core's detectors.** No behaviour change.
- Adds `fits`, exact `readHistory`, `extraCodeLines?`, `extraLinks?` and `tenancy` (§4.1.1).
  - **Lark:** `fits` is today's byte check (`interactive` in `src/adapters/lark/cards.ts`, `POST_MAX_BYTES`, `CARD_MAX_BYTES`); `readHistory` reads a second wider and trims; `tenancy: "verified"`.
  - **Core:** keeps `fencedCodeLine` and the link finder as they are.
- Fixes:
  - L7, L13 (union detectors);
  - L8 (`post_to_group` refuses a card that doesn't fit);
  - L9 (the setup list splits until each part fits);
  - L10 (contract test);
  - L11 (core's trim at `chatlog.ts:101` goes);
  - L12 (comment);
  - L14-L22 (wording).
- New `test/adapter-imports.test.ts`.
- Acceptance:
  - goldens;
  - the listed tests unchanged;
  - new cases in `test/adapter-contract.test.ts`: "strips private-use characters from text", "`fits` refuses what the platform would", "`readHistory` is exact to the millisecond", "an adapter's detectors only add", "a resend with the same key posts once";
  - the `no-lark-in-core.test.ts` allowlist empty.

### 6.2 Phase B: Slack first, then the named contract

**PR 3: Slack adapter.** **B**: a new adapter, opt-in (`adapter: slack`).
- §4.1.7, with the tenant, guest, unfurl, edit and out-of-band rules in this PR.
- Files: `src/adapters/slack/{index,adapter,normalise,blocks,escape,ids,socket,web,check}.ts` and `test/support/slack-platform.ts` (a fake Web API and Socket Mode).
- Acceptance:
  - `test/adapter-contract.test.ts` with a `slack` harness: the whole suite;
  - `test/slack-escape.test.ts`: a fast-check property that no unescaped `<`, `>` or `&` and no `<!` reaches the platform;
  - `test/slack-tenant.test.ts`: guests, Connect users, Grid `is_org_shared`, `is_ext_shared`;
  - `test/slack-normalise.test.ts`: every subtype, unfurls, `message_changed`;
  - `test/slack-socket.test.ts`;
  - `compose-second-adapter.test.ts` run with Slack's fake.
- The live check (`fushid --adapter-check --adapter slack --send-card`) is done by hand and recorded in the PR as the **Attest** items' evidence.

**PR 4: adapter contract facets and authoring guide.** No behaviour change.
- LC1, LC2 and LC4 become optional facets.
- The contract gets its name and a documented version.
- `docs/guides/adapter-authoring.md`.
- A `fake-minimal` adapter (every optional capability off, `tenancy: "none"`) joins the test map.
- Acceptance:
  - goldens;
  - the contract suite on Lark, Slack, `fake` and `fake-minimal`;
  - new cases: "a facet is present exactly when its capability is set" and "with tenancy none a group needs a full roster";
  - `test/forms-fallback.test.ts`.

### 6.3 Phase C: the Linux spike, then the platform

**PR 5: Linux sandbox probes.** No product code.
- `tools/probes/linux/*.sh` and `docs/notes/linux-sandbox-probes.md`, run on Ubuntu 24.04 and one other distribution.
- Step one evaluates Anthropic's sandbox runtime package (§4.3.3).
- It probes:
  - resolver paths with and without `unix.none`;
  - unix sockets with and without seccomp (fushid's console, the Docker socket, D-Bus);
  - `fs.denyMissing`;
  - metadata-only;
  - Claude Code's `allowRead` precedence and per-folder unix sockets (S7, S14);
  - the userns restriction and its fix.
- Acceptance: the probe results recorded, and the feature set for PR 9 written down.

**PR 6: platform port for service, notify and images.** No behaviour change on macOS. Linux is unchanged too: no service manager, log-only notify, no images.
- `src/platform/{port.ts,index.ts,darwin/{launchd,notify,sips}.ts,linux/{index}.ts}`.
- Moves M1-M5, M7-M9, M30-M32. `src/cli/launchd.ts` moves to `src/platform/darwin/launchd.ts`; the launcher stays generic.
- Acceptance:
  - goldens;
  - `pnpm test:mac`;
  - `install.test.ts`, `upgrade-trial.test.ts`, `images.test.ts`, `stickers.test.ts`, `approvals.test.ts` unchanged;
  - new `test/platform-contract.test.ts` (fake spawns, both platforms);
  - new `test/platform-boundary.test.ts`: no `launchctl`, `osascript` or `/usr/bin/sips` in `src/core`, `src/daemon` or `src/cli`. The sandbox and path checks join in PR 9.

**PR 7: service kind in the console protocol.** **B**: an additive protocol field.
- `daemon.status` adds `service: { kind: string }` (M6). `supervisor` stays, reporting `manual` for any other manager.
- `pnpm gen:protocol`.
- Acceptance: `protocol.test.ts`, `protocol-docs.test.ts`, `console.test.ts`; a new case: "a client that ignores `service` still parses `daemon.status`".

**PR 8: Linux sandbox for manifest tools and setup steps.** **B** on Linux only: tools with hosts, passthrough tools and setup steps now run (refused before). macOS is unchanged.
- The chosen route from PR 5, **behind today's `RunnerSandbox`** and `platformSetupRunner`, with `unix.none` and `fs.denyMissing` as PR 5 found them.
- A `[sandbox]` tag and `pnpm test:sandbox`:
  - S1-S21 tests are re-tagged where they test a guarantee;
  - `test:mac` runs `\[mac\]|\[sandbox\]`;
  - `NO_REAL_SANDBOX` is true only when neither sandbox runs.
- A Linux CI job with bwrap and the userns sysctl, where a skipped `[sandbox]` test fails the job.
- Acceptance:
  - new `test/sandbox-contract.test.ts` (S1-S21 with real processes), green on both OSes;
  - `setup.test.ts:395` becomes "runs under the sandbox on Linux; refused where it doesn't run";
  - a new case: "a host's unix socket isn't reachable from a runner";
  - macOS goldens unchanged.

**PR 9: platform sandbox and path aliases.** No behaviour change: macOS profiles stay byte-identical; Linux matches PR 8.
- `RunnerSandbox` moves to `src/platform/` with the declared feature set (§4.3.3). `setupProfile` and `seatbeltProfile` become `src/platform/darwin/seatbelt.ts`; the policy stays in core.
- Path aliases (M18).
- The core tables keyed by OS: M12, M19, M22, M23, M26, M27, each holding the union of all OSes' entries.
- Acceptance:
  - goldens;
  - `[sandbox]` on both OSes;
  - `platform-boundary.test.ts` completed (no `sandbox-exec`, `darwin`, `Library/` or `/private/` in `src/core`);
  - new cases: "a risk rule from either OS classifies the same on both" and "every never-writable entry of every OS applies".

**PR 10: Linux platform: systemd, notifications, images.** **B** on Linux only.
- `src/platform/linux/{systemd,notify,ffmpeg}.ts`, following the exit-code table in §4.3.1. The launcher sleeps before exit 78, and the unit sets `StartLimitIntervalSec=0`.
- `doctor` runs a real bwrap.
- Linux session sandbox: if PR 5 found S7 or S14 don't hold under Claude Code's Linux sandbox, Linux coding sessions use `readsHome`, with its cards on `push_branch` and `draft_mr` (safeguards §2.3). That's documented, never silent.
- Acceptance:
  - new `test/systemd.test.ts` (fakes);
  - `upgrade-systemd.test.ts` behind `FUSHI_LIVE_SYSTEMD=1`, wired the way PR 0 wired launchd's;
  - `images.test.ts` gains ffmpeg cases;
  - the release check is extended (S24).

### 6.4 Phase D: formats, renames, onboarding, docs

**PR 11: pack schema version.** **B**: a one-time notice for packs without the field. **Landed together with PR 14 in one PR (#17)**; what it did, and where it differs from this entry, are in §3.5's status list.
- §4.4. `packs/git/pack.yaml` and `packs/knowledge/pack.yaml` gain `schemaVersion: 1`. `TOOL_ROLES` also accepts `change_open_draft` and `change_status` (CS6).
- Acceptance:
  - `packs.test.ts`, `packs-daemon.test.ts`, `skills-sources.test.ts`;
  - new `test/pack-schema.test.ts`: absent reads as 1 with one notice; 2 is refused, naming the version; both role names work.

**PR 12: profile registry.** No behaviour change.
- `src/core/sessions/profiles.ts` gains a registry of the three M0 profiles: tools, filesystem, network, memory, skills, approval mode, model tier and turn cap.
- `src/runtimes/claude/options.ts` maps a profile spec instead of branching on a name.
- **No migration and no new profile:** `colleague_dm`, `Principal` and `DataLabel` come with their M1 PRs.
- The provider-side tools test (§4.2).
- Acceptance:
  - **goldens**: Claude options for every profile in the fixed matrix byte-identical;
  - `rule-of-two.test.ts`, `sessions-guard.test.ts`, `taint.test.ts`, `userlevel.test.ts`, `runtime.test.ts`, `coding-sandbox.test.ts` (`[mac]`) unchanged;
  - new `test/profile-registry.test.ts`: a profile's tools never exceed its declaration.

**PR 13: public names and wording.** **B**: renamed keys with aliases; copy. **Landed as PR A (#8) and PR B**; what each did, and the owner's changes to this plan, are in §3.5's status list.
- `sessions.companyHosts` → `sessions.internalHosts`, not `privateHosts` (old key read, rewritten by `fushi config migrate`; CS1, CS2; see §3.5's status list).
- `UPSTREAM` in `src/core/upgrade/upstream.ts`, used by `src/core/upgrade/github.ts`, `src/core/config/schema.ts`, `docs/runbook.md`, `docs/m0/walkthroughs/upgrade.md`, `test/config.test.ts`, `tools/deploy-live.sh` and `tools/github-release.ts` (CS8).
- Wording: CS3-CS5, CS7, CS9-CS12, CS17, CS18, CS23, and "this machine".
- Fixtures: CS31 and CS32.
- Acceptance:
  - `config.test.ts`, `schema-compat.test.ts` (the old key still loads), `upgrade-github.test.ts`, `commands.test.ts`;
  - the eval suite re-run for the prompt wording;
  - new `test/public-repo-guard.test.ts`: no tracked file has a hostname outside an allowlist (`example.com`, `example.org`, `*.example.test`, `*.corp` placeholders, and the public services FUSHI talks to). **The word deny list isn't tracked:** the test reads it from `docs/internal/deny-words.txt` (gitignored) or `FUSHI_DENY_WORDS_FILE`, and CI supplies it from a secret. Without one, the test passes and says it ran the hostname check only.

**PR 14: schema version for config and ACL.** **B**: accepts the field; adds `fushi config migrate`. **Landed together with PR 11 in one PR (#17)** (§3.5's status list).
- §5.1.
- Acceptance: `config.test.ts`, `schema-compat.test.ts`; new cases: "absent reads as 1", "a newer version is refused", "migrate rewrites with a backup".

**PR 15: fushi init.** **B**: a new command. **Landed (#18)**; what it did, and where it differs from this entry (no `packs/example/`, no `findOwner`), are in §3.5's status list.
- §5.2, including `packs/example/`.
- Acceptance: `test/init.test.ts`, `cli.test.ts`.

**PR 16: docs.** Docs only. **Landed (#19)**; what it did, and where it differs from §5.3 (a separate CLI generator, no `docs/reference/protocol.md`, `packs/example/` added), are in §3.5's status list.
- §5.3: an index, not a move.
- Acceptance: `test/docs-links.test.ts`, and a stale check for `docs/reference/config.md`.

### 6.5 M1 feature PRs this plan prepares for (not part of the 17)

| M1 PR | Needs first | Adds |
|---|---|---|
| migration: open the profile `CHECK` | PR 12 | A table rebuild for `sessions.profile` (`migrations.ts:227`); nothing else |
| colleague DMs and tiers | the migration above, PRs 1 and 14 | ACL v2, `Principal`, `colleague_dm`, the any-person `dm` target, `asker` beside `owner` (G2, G3, G6, G8, LC9) |
| migration: session data label | PR 12 | A `DataLabel` column; nothing else |
| data labels and asker-only | the migration above, PR 11 | `residency` in manifests, label-based sink control, the `asker` target (G5, G7, LC8) |
| entitlement sources | colleague DMs | §4.5 (G13) |
| paging | entitlement sources | §4.5 |
| code reviewer | PR 12 | Reply stages, review via the runtime's side model (G12) |
| pack sync and variants | PR 11 | Lock fields, the hash check at session start, guidance-only variants (G9) |
| Keychain secret store | — | `SecretStore` and a darwin backend; signed `fushid` (G10) |
| desktop app | PR 7 | Client identity and a feature list in the hello (G11) |

## 7. Risks: where generalising could weaken a safeguard

| # | Risk | How the plan prevents it |
|---|---|---|
| R1 | A second adapter escapes less than Lark does | M8: a per-adapter property suite plus an attested live check; Slack's hidden links shown as `text (URL)` |
| R2 | A platform without tenants can't detect outsiders | `tenancy: "none"` serves groups only with a full roster, checked before every send |
| R3 | Card callbacks aren't bound to the token's chat and message | Core checks every token; M5 forbids interpretation; a forged-chat contract test runs per adapter |
| R4 | Link stripping is dropped once an adapter claims previews can be off | Core strips in every case; adapters can only add links |
| R5 | Moving sandbox code changes a profile | Goldens from PR 0 guard every move (PRs 6, 9, 12); `pnpm test:mac` unchanged |
| R6 | OS-specific risk rules or never-writable paths are dropped in a split | They stay core tables, and all OSes' entries apply on every OS; tested in PR 9 |
| R7 | The outbox double-sends on a platform without dedup | M9 makes a repeated key safe in the adapter; a contract test resends |
| R8 | The Linux runner is weaker than Seatbelt | Probes first (PR 5); `unix.none`; a declared feature set; refusal on a missing feature; `[sandbox]` in Linux CI with skips failing |
| R9 | The Linux session sandbox differs (`allowRead`, unix-socket folders) | Probed in PR 5; the fallback is `readsHome` with cards |
| R10 | Third-party code reaches the process that holds the bot secret | No loader in this release (§1.3) |
| R11 | A pack widens the network | Packs can't touch host lists in this plan (`hosts.yaml` dropped) |
| R12 | Schema versioning lets an old pack skip a new check | Checks apply to every version |
| R13 | The `companyHosts` rename loses the list, or a typo widens it | An alias, `fushi config migrate`, `schema-compat.test.ts`; unknown keys still refused |
| R14 | The profile registry changes who counts as the owner | PR 12 is mapping only, with byte-identical goldens; `owner` and `asker` split in M1 |
| R15 | The protocol change breaks the CLI | Additive only; `supervisor` kept |
| R16 | A runtime without `hold`, or with a weaker sandbox | One runtime; `gate.ts`; `failIfUnavailable`; the internal invariants |
| R17 | The public repo leaks specifics during the moves | `public-repo-guard.test.ts` with an untracked deny list; `docs/internal/` gitignored |
| R18 | The desktop app becomes a weaker owner channel | Same socket and checks; Touch ID only adds |
| R19 | **Trusted code, false assurance.** A green contract suite is read as proof for MUSTs that only the real platform shows | Each MUST is labelled Suite or **Attest**; Attest items need a recorded live check and a review sign-off in the adapter's PR |
| R20 | **Tenant mismatch.** A platform's "workspace" isn't the organisation (guests, Connect, Grid), so outsiders count as members | §4.1.2's definition; Slack's mapping (§4.1.7); `test/slack-tenant.test.ts` |
| R21 | **Content the platform adds, and edits.** Unfurls or later edits put outside text into a person's typed text, after FUSHI decided trust | M2 (`text` is only what was typed; mixed takes the less trusted kind) and M4 (edits are never messages) |
| R22 | **Parser differential.** The escaper and the real renderer disagree, so markup opens | M8 is Attest: tested against the real renderer in the live check; core's detectors are unioned, never replaced |
| R23 | **Goldens regenerated in the PR they guard** | Goldens come from `main` in PR 0; a CI rule stops refactor PRs from editing `test/golden/**` |
| R24 | **Unix sockets and missing paths on Linux.** A netns leaves host sockets open; bwrap can't deny a missing path, so the session creates it | `unix.none` via seccomp after the bridge; `fs.denyMissing` with refuse or precreate; probes in PR 5; S11's equivalence corrected |
| R25 | **Provider-side tools** reach the world without the guard | A runtime MUST and a test that the options offer none (PR 12) |
| R26 | **Pack trust and prompt text.** A pack is treated as inert data and is let into prompts | §1.4: owner-reviewed and as trusted as a script, with hashes pinning the review; no pack prompt text; packs can only add checks |
| R27 | **A loader against the signed `fushid`.** Loading unsigned code into the process the M1 Keychain entry trusts | No loader; static module map only |
| R28 | **Unversioned config.** `fushi init` and the config reference publish a shape M1 must break | PR 14 versions `config.yaml` and `acl.yaml` before PRs 15 and 16 |
| R29 | **A migration inside a refactor PR**, so "no behaviour change" hides a schema change | Migrations get their own PRs (§6.5); PR 12 has none |
| R30 | **A second adapter nobody runs daily** decays and is quietly unsafe | It's opt-in; its contract suite runs in every CI run; a release note says which adapters were live-checked for that release; an adapter whose live check is older than N releases is marked "unverified" in `fushi doctor` |

## Appendix A: files touched per PR

| PR | New | Moved | Changed (main ones) |
|---|---|---|---|
| 0 | `test/golden/**`, CI rule (done, #1) | — | as PR 0 defines |
| 1 | `src/daemon/modules.ts`, 3 tests | `src/daemon/adapter-check.ts` → `src/adapters/lark/check.ts` | `src/core/config/ids.ts`, `src/daemon/{compose,config,main,evals}.ts`, `src/core/process/shellenv.ts`, `src/adapters/lark/index.ts`, `src/core/registry/state.ts`, `src/cli/{commands,help}.ts` |
| 2 | 1 test | — | `src/core/adapter/{contract,chatlog}.ts`, `src/core/replychecks/{checks,fields,links}.ts`, `src/core/commands/{index,parse}.ts`, `src/adapters/{lark,fake,replay}/*`, comments in 10 files |
| 3 | `src/adapters/slack/*`, `test/support/slack-platform.ts`, 5 tests | — | `src/daemon/modules.ts` |
| 4 | `src/adapters/fake/minimal.ts`, `docs/guides/adapter-authoring.md`, 1 test | — | `src/core/adapter/{contract,forms,owner,controls,stream}.ts`, the adapters |
| 5 | `tools/probes/linux/*`, `docs/notes/linux-sandbox-probes.md` | — | — |
| 6 | `src/platform/*`, 2 tests | `src/cli/launchd.ts`, `osascript`, `sips` code | `src/cli/{install,doctor,commands,main}.ts`, `src/daemon/{main,status,logs,shutdown}.ts`, `src/core/{adapter/images,stickers/frames,approvals/notify}.ts` |
| 7 | — | — | `protocol/v1.ts` and its generated files, `src/daemon/console.ts` |
| 8 | the Linux runner, `test/sandbox-contract.test.ts` | — | `src/core/manifests/sandbox.ts`, `src/core/workspace/setup.ts`, `test/support/sandbox.ts`, `package.json`, CI, tags in 9 test files |
| 9 | `src/platform/darwin/seatbelt.ts`, OS tables | `RunnerSandbox`, profile renderers | `src/core/{manifests,workspace,sessions,risk}/*` |
| 10 | `src/platform/linux/{systemd,notify,ffmpeg}.ts`, 2 tests | — | `src/cli/{install,doctor}.ts`, `tools/release.sh` |
| 11 | 1 test | — | `src/core/manifests/schema.ts`, `src/core/packs/load.ts`, `packs/*/pack.yaml` |
| 12 | 1 test | — | `src/core/sessions/profiles.ts`, `src/runtimes/claude/options.ts`, `src/core/runtime/port.ts` |
| 13 | `src/core/upgrade/upstream.ts`, 1 test | — | §3.5 "Renamed" rows; CS31, CS32 |
| 14 | 1 command | — | `src/core/config/{schema,load,write}.ts` |
| 15 | `src/cli/init.ts`, `packs/example/*`, 1 test | — | `src/cli/{main,help}.ts`, adapter modules' `init` |
| 16 | docs pages, `tools/gen-config-ref.ts`, 2 tests | — | links |

## Appendix B: revision 2 notes

**Adopted from the review** (each cited claim was checked at its line on `85a0904`):
- **PR 0 goldens as the proof for every refactor**, built in parallel and in the import (#1) with its scope unchanged; the S23 gap folded into it.
- **No loader, registry or version constants.** No `platform: auto`, no `FUSHI_TEST`; a static module map that tests pass their own of. The clash with the signed `fushid` plan is noted in §1.3.
- **The adapter changes shrunk:**
  - `fits` and an exact `readHistory` replace `PlatformLimits`, `MarkupDialect` and `historyTimeResolutionMs`;
  - union detectors in which an adapter can only add;
  - the M1 surface (`asker`/`dm`, `urgent`, `directory`, `docAccess`, pack entitlements, pager and residency, `Principal`, `DataLabel`, `colleague_dm`) deferred to the M1 PRs that use it;
  - §4.5 marked non-normative.
- **No "v2" and no authoring guide before Slack has merged.** Revision 1's inconsistencies are gone with the version numbers: "minor bump" next to `major: 2`, and Slack's resolution given as 0.001, 1 and µs in three places. The `draft_change` alias is dropped.
- **The Linux corrections:**
  - unix sockets aren't blocked by a netns, and seccomp can't filter by path;
  - `unix.none` after the bridge;
  - the S1, S7 and S11 rows corrected;
  - the sandbox runtime package evaluated first;
  - `fs.denyMissing`;
  - one `RestartSec`, so the launcher sleeps before exit 78, plus `StartLimitIntervalSec=0`;
  - the Ubuntu 24.04 userns restriction;
  - a probe spike before any sandbox port;
  - PR 5 split into 6 (service, notify, images) and 9 (sandbox, paths), with `RunnerSandbox` unchanged until PR 8.
- **The runtime port is internal and unversioned.** New rows R8-R14: `network/violations.ts` with `guard.ts:44`, `:54`, `:131`; `prompt.ts:121-134`; `packs/sources.ts:7`, `:170`, `skillsets.ts:21-28` and `skillSet.plugins`; `taint.ts:152-155` with `sdk_session_id`; `profiles.ts:189-212`; `migrations.ts:227`; `evals.ts:23-29`. The future-port needs are recorded: one `structured` call, no `sandbox: "platform"`, one vocabulary, and the provider-side tools MUST.
- **Pack v1 is `schemaVersion` plus today's fields.** No `provides`, `requires` or `hosts.yaml`. The lock and the sources are described as they are.
- **The platform port is service, sandbox, images, notify, path aliases and doctor.** Risk rules, never-writable paths and credential stores are core tables. `clock`, `machineNoun` and `promptFacts` are dropped. `Secrets` and `childEnv` stay in core.
- **PR 12 is the profile registry only. PR 13 is the public renames** (with every file that cites the upstream repo) **plus wording.** Open chat kinds, prompt hints, the recording shape, the command prefix and new config keys are all dropped. No pack prompt text.
- **`schemaVersion` for `config.yaml` and `acl.yaml` before init and the config reference** (PR 14). ACL v2 is versioned and decided in the M1 colleague-DM PR. G2 and G12 (and every G row) are assigned to named M1 PRs.
- **The trust model:** each MUST labelled Suite or Attest; packs described as owner-reviewed and as trusted as a script.
- **The Slack rules:**
  - a tenant means a full member;
  - `text` is only what was typed, and unfurls make a message the less trusted kind;
  - edits aren't messages;
  - `response_url` and `trigger_id` are in MUST NOT;
  - its own membership cache rule;
  - the Grid `is_org_shared` mapping corrected (revision 1 wrongly mapped it to external);
  - no `asker` in M0.
- **The twelve added risks** (R19-R30).
- **The minor points:**
  - walkthroughs not moved (an index instead);
  - `packs/example` moved to the init PR;
  - the deny list untracked;
  - the adapter recorded in the registry, with a mismatch refused;
  - `NEVER` derived from `requiredSecrets` names too.

**Changed, with the reason:**
- **`findSent` is folded into a MUST on `send`.** Instead of a separate optional method next to a flag, the contract says a second send with the same key never posts twice (§4.1.5). Lark meets it through the platform's own dedup, and Slack through a metadata lookup inside the adapter. The outbox needs no new branch, and one contract test covers both.
- **The secret store's placement is reconciled.** The coordinator's M1 brief asked for the secret store in the platform layer; the review keeps `Secrets` and `childEnv` in core. Both hold: the `SecretStore` interface and the file backend stay in core, and the M1 Keychain PR adds a darwin backend beside the other darwin code. No port is added now, because nothing uses one before M1.
- **The public-repo guard's deny list.** Keeping it untracked means the test can't run from a fresh clone. So it reads an untracked file or a CI secret, always runs the hostname check, and says when it skipped the word check.
- **The walkthrough reference count.** The review said 99 references. `grep -rn m0/walkthroughs`, without `.worktrees` and `node_modules`, finds 104 in 83 files. The conclusion (don't move) is the same.

**Rejected:** none outright.

**Open, left to the PRs named:**
- the sandbox runtime package's licence and fit (PR 5);
- whether Claude Code's Linux sandbox can allow unix sockets in one folder and keeps the `allowRead` precedence (PR 5, with the fallback in PR 10);
- Slack's exact `fits` limits, measured by the live check (PR 3).
