# Writing a pack

A pack is how FUSHI learns about your organisation's systems: the tools it may run, the skills that tell an owner session how to use them, the curated docs it may cite, and the shapes of your alerts. A pack is data, never code: fushid reads its files and runs nothing from it, but for its optional [self-check](#self-check), which fushid runs on each new version before its card, in a sandbox, and never again once it is installed. Everything it declares is checked when it loads, before a session sees it.

This guide covers the format, version 1. The bundled packs, [`packs/git`](../../packs/git/) and [`packs/knowledge`](../../packs/knowledge/), are real ones to read. [`packs/example`](../../packs/example/) is a minimal pack to copy: one typed tool beside one skill, one knowledge doc and an empty policy. The walkthroughs linked below hold the full rules and the reasons for them.

## What a pack may never do

A pack can add tools and checks. It can't take a safeguard away, so it may never:
- widen a sandbox (a tool reaches only the hosts it declares, through fushid's proxy);
- name a chat, a person or the owner;
- change the network floor, the never-writable list or an approval rule;
- remove a check;
- add prompt text. Skills steer owner sessions, which is why you review them, but nothing in a pack reaches the core prompt or another profile's prompt.

## Layout

```
<pack>/
  pack.yaml                    the pack's name, version and format
  tools.yaml                   optional: tools at the root (a pack of tools only, like packs/git)
  skills/<skill>/SKILL.md      optional: a skill for owner sessions
  skills/<skill>/tools.yaml    optional: the tools beside that skill
  knowledge/index.md           required when knowledge/ has docs
  knowledge/**/*.md            optional: curated docs
  policy.yaml                  optional: ID patterns, person patterns, alert shapes
```

Regular files only: a symlink anywhere refuses the pack, and other files are ignored. Tool names are unique across the loaded packs and never one of FUSHI's own. Only the bundled `knowledge` pack may have a skill named `knowledge`. Details: [knowledge walkthrough §2.1](../m0/walkthroughs/knowledge.md#21-pack-layout).

## `pack.yaml`

```yaml
schemaVersion: 1
name: acme
version: 1.4.0
description: Read-only tools and docs for Acme's services.
```

| Field | Rule |
|---|---|
| `schemaVersion` | `1`, the format this guide describes. Absent reads as 1, and the owner hears once: "Add `schemaVersion: 1` to it to say so." A newer version is refused, naming the version it needs |
| `name` | lowercase letters, digits and dashes, starting with a letter (up to 64); the folder's name. `repo` is reserved |
| `version` | a semantic version, `1.4.0`, of at most 64 characters |
| `description` | one line, up to 500 characters |
| `programs` | optional: how fushid reads the version of a program the pack's tools run, the versions they expect, and fixed environment values for it ([below](#programs-and-their-versions)) |
| `selfCheck` | optional: a command fushid runs on each new version before its install or change card; a failure means no card ([below](#self-check)) |

### Programs and their versions

Tools run programs from `PATH` or absolute paths, and those change outside FUSHI: a CLI that updates itself can change its flags and break a tool without a word. So fushid keeps a record of each program the loaded tools run (`command[0]`): its resolved path, a sha256 of its file (the binary, or a script CLI's entry file) and its version. It reads the version with a probe, `<program> --version`, run like a tool: in the runner's sandbox with no network, at most 5 s. From what it prints, a number named by the word `version` or a `v` is kept (`git version 2.47.1` → `2.47.1`, `acme-cli version v0.1.3` → `0.1.3`), else the first version number that isn't an IPv4 address or a clock time (`Python 3.12.4` → `3.12.4`), else the first that is, else the first line. So a CLI whose SDK logs the machine's address before its version still reads as its version, and a new address is no change. It checks at each pack load, every hour, and when you run `fushi doctor`. An interpreter running a pinned source script (`python3 -I {source:…}/x.py`) isn't tracked for that tool: the source's pin already covers the script.

When a program's hash or version changes, you hear once in the DM, an audit row is written, and `fushi doctor` warns for 7 days: `metrics-cli changed from 2.3.1 to 2.4.0 since 12-01 10:00: check its tools (…)`. Nothing is ever blocked. What to do then: the [runbook](../runbook.md#when-a-program-changes-under-its-tools).

`programs` tunes this per program, keyed as the tools name it in `command[0]`:

```yaml
programs:
  metrics-cli:
    versionArgs: [version, --short]   # the probe's arguments; default [--version]
    versionPattern: '^metrics-cli (\S+)$'  # optional: pins how its output is read
    expect: ">=2.3 <3"                # the versions the tools were written for
    env:                              # fixed values for every tool of this pack that runs it
      METRICS_CLI_POLICY: read-only   # names start with METRICS_CLI_
      METRICS_CLI_STRICT: "true"      # quote numbers and booleans
      METRICS_CLI_PROFILE: team-a
    editable: [METRICS_CLI_POLICY]    # what a conversation may see and change (below)
    visible: [METRICS_CLI_STRICT]     # what it may see, not change
    secret: [METRICS_CLI_PROFILE]     # what it never sees; an unlisted name is secret too
```

| Field | Rule |
|---|---|
| `versionArgs` | 1 to 8 fixed arguments after the program, no placeholders. For a CLI whose `--version` isn't one, or prints too much |
| `versionPattern` | a regex with exactly one capture group, the version, matched against the probe's output with the `m` and `u` flags (`^` and `$` match at each line). For output the default reading gets wrong. Output it doesn't match reads no version: the last one recorded stays, and nothing is told |
| `expect` | a version range: comparators joined by spaces, all of which must hold (`>=2.3 <3`), `^1.4.0` (below 2), `~2.3` (2.3.x), `2.3` (any 2.3.x), alternatives with `\|\|`. A version outside it is a `fushi doctor` warning, never a block |
| `env` | fixed environment values for every tool of this pack that runs the program: settings it reads from its own variables, such as a local command policy or a config profile's name. Each name starts with the program's prefix: its file name, upper case, with every character but a letter or digit as `_`, then `_` (`metrics-cli` → `METRICS_CLI_…`). Values are strings of printable ASCII (U+0020 to U+007E): quote numbers and booleans (`METRICS_CLI_ENABLED: "true"`). Up to 16 variables, each value up to 8192 characters and all of them up to 16384 |
| `editable`, `visible`, `secret` | optional lists of `env`'s names: how FUSHI treats each value in a conversation ([below](#who-sees-a-programs-settings)). Each name in one list at most, and only a name `env` sets; else the pack is refused. A name no list names is `secret` |

Set at least one of the four. A key no tool of the pack runs refuses the pack. When two packs set `versionArgs` or `versionPattern` for one program, the first in load order wins; every pack's `expect` is checked.

**How `env` applies.** A key with version settings names the program as the tools spell it; `env` matches the tools by the program's file name, case folded, so `programs.metrics-cli` also reaches a tool that runs `/usr/local/bin/metrics-cli`. When a key has `env`, the pack's tools must spell that program one way, or the pack is refused. The values are set on top of the allowlisted environment (the basics and the tool's own `env` names), and under the runner's own variables, which always win: its temp folder, its proxy and git's settings. The version probe runs without them. The pack loader puts the values on each tool that runs the program, so they are part of its manifest hash: changing one re-pins the tool (a `clean` override in `sessions.taint.tools` stops applying until you review the new hash, and the eval suite sees the tool changed). An install card shows such a change once: one warning naming the program, the variables set, changed or removed, and how many of the pack's tools run it, and the value under pack.yaml, a long one by its changed part; a tool is listed as changed only when its own definition changes. Each call's audit row names the variables it set, never their values.

Why the prefix: a program reads its own variables, and every other name belongs to something that can change what it loads, runs or trusts: a runtime (`PYTHONUSERBASE` with a `.pth` file runs code, `NODE_OPTIONS`, `GOFLAGS=-toolexec`), a library (`OPENSSL_CONF`, `SSLKEYLOGFILE`), the platform (`XDG_CONFIG_HOME`, `LOGNAME`) or a pager the CLI starts. For the same reason a program whose prefix is, or starts with, a runtime's, a package manager's, a shell's or a tool's own namespace gets no `env` at all, version digits included: interpreters (`node`, `deno`, `bun`, `python*`, `ruby`, `perl`, `php`, `lua`, `java`, `erl`, `elixir`, `iex`, `dotnet`, `R`, `Rscript`, `julia`, `go`, …), package managers and build tools (`npm`, `yarn`, `pnpm`, `gem`, `bundle`, `pip`, `uv`, `cargo`, `rustup`, `mvn`, `gradle`, …), shells, and `openssl`, `ssl`, `curl`, `git`, `xdg`, `lc`, `dyld`, `ld` and `fushi`; so `git-config` (`GIT_CONFIG_PARAMETERS`) and `node-extra` (`NODE_EXTRA_CA_CERTS`) get none either. Also refused: a program whose file name has no letter or digit, the proxy's variables (the runner sets them), and a name shaped like a credential (`*TOKEN*`, `*SECRET*`, `*_KEY`, `*SESSION*`, `*AUTH*`, `AWS_*`, …). Two `programs` keys for one program (`metrics-cli` and `/usr/local/bin/metrics-cli`) that both set `env` refuse the pack: set it under one key. A program's own variable can still name a program, a config or a plugin folder: review it like the command.

#### Who sees a program's settings

You classify each `env` name (owner decision 2026-12-19). FUSHI does what the class says, wherever a conversation could read or change the value:

| Class | A conversation reading a tool's definition (`pack_request show` with the tool) | A conversation's `change` |
|---|---|---|
| `editable` | sees the value whole | may set it, the whole value as a string (up to `env`'s 8192 characters); your card shows the edit by its changed part |
| `visible` | sees the value whole | can't change it |
| `secret`, or in no list | sees `<hidden>` | can't change it |

Mark a setting a conversation has to read to do its work, such as a CLI's command policy that a tool change must match, `editable` or `visible`. Leave anything you wouldn't paste into a chat `secret`. Adding, removing or renaming a name, and the lists themselves, are yours, at the terminal: a conversation's change to them is refused. A classified value that holds one of FUSHI's loaded secrets or looks like a credential is still hidden, and the definition warns that its class looks wrong. A pack without the lists hides every value, as before.

When a conversation's change sets a long value that you wrote over several lines (a policy, one rule a line, in a quoted or plain scalar), FUSHI writes only the changed part into your file and keeps your line breaks. So the card's diff is the lines it touches, and your repo keeps its layout.

Never write a secret into a tool's command: an owner session can read a tool's whole definition, and FUSHI hides only what looks like a secret there. No secret goes in `env`: a pack's files are read by whoever reads the pack. A value that holds one of FUSHI's loaded secrets, or looks like a secret (a JWT, a bearer token, a PEM block, credentials in a URL, a long random token), refuses the pack. A tool that needs a secret passes it from fushid's environment with its own `env` list; a name that a tool of that program also passes that way refuses the pack too, so one place sets each. And if a value would still be dropped at run time (a secret loaded later that it holds, or a name that is a secret's), the call is refused before it starts, never run without it: a policy the values carry never silently goes.

**The format promise.** A FUSHI reads its own pack version and the one before it. Within a version, changes are additive: new optional files and fields, whose meaning never changes. A safety check may be added at any time and may refuse a pack that loaded before; the release notes say so.

### Self-check

Some of a pack's files must agree in a way the pack format can't see. A passthrough tool's allowed commands, say, and the CLI's own command policy in its fixed environment: add a command to the first and not the second, and the card looks fine, the install goes through, and the CLI refuses the command at its first call. So a pack may declare a self-check (owner decision 2026-12-18), a command of its own that checks its files:

```yaml
selfCheck:
  command: [python3, -I, checks/lists.py]   # a script in the pack, by its path relative to the pack
  timeoutMs: 30000                          # optional: 30000 by default, at most 120000
```

FUSHI runs it on every version it would install or change, before any card: an install from the pack's source, a change a conversation proposes, `/fushi fix`. It runs in a copy of the version's files made for it alone, as its working folder, read-only, in the runner's sandbox: no network (no hosts), no credential file, no Keychain, writes only in a temp folder of its own (`$TMPDIR`), the basic environment (`PATH`, `HOME`, `LANG`, …) with the pack's fixed variables for its program if it has any. Exit 0 passes, and the card says "Its self-check passed on this version". Anything else refuses the version, so there is no card: an exit but 0, its time limit, a program that doesn't start. You get a DM notice with the command and the start of what it printed (its first 20 lines, stderr then stdout, FUSHI's secrets and credential-looking values redacted). The conversation that asked hears how it failed ("it exited 1") and gets the same first lines, so it can fix its own change (owner decision 2026-12-19). Before it reads them, each of these is written `<hidden>`: FUSHI's secrets, the pack's `secret` and unlisted `env` values, and anything shaped like a credential. So print names and rules in a check's messages, never a value you'd keep from a chat. Fix the pack and ask again. Each run is an audit row, `pack.self_check`, `passed` or `failed`, never its output.

| Field | Rule |
|---|---|
| `command` | 1 to 32 items. `command[0]` is a program on `PATH` or an absolute path outside every pack and source, never a shell, a wrapper (`env`, `xargs`, …) or git; a script in the pack runs with an interpreter. No placeholders: its working folder is the pack's, so a file in the pack is named relative to it (`checks/lists.py`), and no argument names a place outside it (an absolute or `~/` path, a `..` segment) |
| `timeoutMs` | 1000 to 120000; 30000 when absent |

What a check may use: the interpreter's standard library (`python3 -I` ignores your user site and the `PYTHON*` variables; a package you installed for yourself may not be there), the pack's own files, and its temp folder. A check that reads YAML without a parser can carry the facts it compares in a form it reads, or parse the few lines it needs. It never reaches a service: that is a tool's health check's job ([below](#health-checks-and-diagnosis)).

A pack without `selfCheck` installs exactly as before. A conversation's change never sets or removes it: it is your guard on every later version, whoever edits the pack. A version that drops it says so on its card.

## Loading

- **Where:** the bundled packs (`git`, `knowledge`) from the install; every other pack from `~/.fushi/packs/<name>/`, a reviewed copy: put there by FUSHI from the pack's registered source on your tap (below), or by you.
- **Which:** only the packs listed in `config.yaml`'s [`packs`](../reference/config.md#configyaml), in that order. A folder that isn't listed doesn't load.
- **When:** at start, and again within about 15 s when a listed pack, the list or the lock changes. No restart. While FUSHI installs a pack on your tap, this reload waits for the restart that follows.
- **A bad pack is refused as a whole:** fushid runs without it and tells you why. A bad knowledge doc is only left out, and the rest of the pack loads.
- **Nobody in a session writes a pack:** pack folders are write-denied in every sandbox.

`fushi status` lists the packs loaded and refused.

## Tools

A tool is a command the manifest runner runs for a session: an argv array, never a shell string, in an OS sandbox that reaches only the tool's `hosts` through fushid's proxy (none: no network). Sessions call it with typed arguments, checked before anything runs.

**What a tool can't read.** The same sandbox keeps FUSHI's own state from every tool (macOS; the Linux fallback restricts neither reads nor the console socket). A command can't read, list or `stat` anything in FUSHI's home, `~/.fushi`, nor test whether a file there exists or run a program from there. That covers the registry with its chat messages and audit log, the secrets, session transcripts, the persona's config, ACL and memory, logs, backups and installed packs, its own pack included. It can't connect to the console socket either: the sandbox refuses every Unix socket. Inside FUSHI's home it reads only three things:
- FUSHI's clones of the repos the call may use, `~/.fushi/repos/<id>`, which `{repo}` names (read only; nothing there runs);
- the pinned source snapshots, `~/.fushi/sources/<id>@<commit>/`, where a `{source:<id>}/…` script runs from and finds its shared `lib/`;
- its own per-call temp folder.

Nor does a tool read your credentials: SSH private keys (`~/.ssh`'s keys; its `config`, `known_hosts` and `.pub` files stay readable), Kerberos caches, the Keychains (but with `keychain: true`, below) and the token files `.netrc`, `.git-credentials`, `~/.config/gh/hosts.yml`, `~/.aws/credentials`, `~/.docker/config.json`, `~/.npmrc`, `~/.pypirc`, `~/.kube/config`, `~/.config/gcloud`, `~/.gnupg`, `~/.password-store`. A tool that needs one names it in `credentials`, each file by its exact name (never a folder), read only, and your card shows it: `gh` reads `~/.config/gh/hosts.yml` each time it starts and fails without it (example below); kubectl reads `~/.kube/config`. A file it names that doesn't exist reads as missing, as a CLI expects; one it doesn't name reads as "Operation not permitted", whether it exists or not. Nor does it read another of your processes' arguments, environment or open files.

Everything else outside FUSHI's home reads as before, so keep a tool's data and cache in its own `writable` folder, never under `~/.fushi`. A link into FUSHI's home, and another case of a name, are refused the same way: the sandbox judges the real path. A hard link is another name for the same file, and the sandbox goes by the name a file is opened by, so what holds there is that a tool can't make one to a file in FUSHI's home (it writes nothing there). FUSHI makes none elsewhere; don't make one by hand.

**What a tool can't reach.** The sandbox denies everything by default and allows back only what commands need: running programs, reading files, writing (as above), the devices, and a short list of system services (logging, user lookups, the temp folder, fonts, the file-type map). So a tool can't have a program run outside its sandbox, or answer for it: it can't ask LaunchServices to open or register an app (`open`, `lsregister`), send Apple events, write another app's preferences, query Spotlight (`mdfind`), run a Shortcut, start an XPC service an app bundle holds, reach the pasteboard or the window server, run `launchctl`, signal a process outside its sandbox, or use another program's shared memory or semaphores (Python's multiprocessing keeps its own, named `/mp-…`, and those work). It reads the system's settings by name only (CPUs, memory, OS version, boot time, interfaces); a CLI that reads another one gets "Operation not permitted". A service off the list fails as if it weren't there, and the system log names it (`log show --last 5m --predicate 'eventMessage CONTAINS "deny(1)"'`): ask for it to be added, one line in `BASE_SERVICES`. A tool that declares `hosts` also gets the certificate-trust services its TLS checks need. A tool that opens a browser for a login, or scripts another app, doesn't work under FUSHI; give it a token in the secrets file instead.

**Where a tool writes.** Only in its own per-call temp folder (its working folder and `$TMPDIR`, removed after the call) and the folders it declares as `writable`; everywhere else a write gets "Operation not permitted". So a CLI that keeps a cache, a token or an update check's state (kubectl in `~/.kube/cache`, a CLI built on `conf` in `~/Library/Preferences/<name>-nodejs`, the one kind of folder there a tool may declare) needs that folder declared, or moved, usually by an environment variable, into one it declares. At each call fushid refuses a declared folder that is outside your home, your home itself, FUSHI's home or one holding it, a link or under a link, a folder on FUSHI's PATH or yours, or a place where what is written runs later as you or one holding such a place (shell and git start-up files, `~/.ssh`, LaunchAgents, apps' preference files and scripts, the config files that name commands to run: the never-writable list of [safeguards §3](../m0/walkthroughs/safeguards.md#3-the-floor-and-per-action-rules-every-session-whatever-the-taint)).

**The Keychain.** No tool reaches it unless it declares `keychain: true`, for a CLI that keeps its token there (as `gh` does). Your approval card shows it. The tool's command can then read any Keychain item the `security` command made, FUSHI's own Claude login among them, and the Keychains' files, so declare it only for a CLI you trust with that. `gh` needs both: its token is in the Keychain, and its `hosts.yml`, which it reads as it starts, is a credential file every other tool is denied:

```yaml
  - name: gh_pr
    description: One pull request's title and state.
    args:
      number: { type: pattern, regex: "[0-9]{1,7}", maxLen: 7, description: The pull request's number. }
    command: [gh, pr, view, "{number}", --repo, example/app, --json, "title,state"]
    timeoutMs: 30000
    cap: { bytes: 16384, lines: 100 }
    dataClass: aggregate
    profiles: [owner]
    hosts: [api.github.com]
    keychain: true
    credentials: [~/.config/gh/hosts.yml]
```

```yaml
tools:
  - name: acme_errors
    description: Error counts for one service over a recent window.
    args:
      service: { type: pattern, regex: "[a-z0-9-]{2,40}", maxLen: 40, description: The service name. }
      last: { type: duration, max: 24h, optional: true, default: 1h, description: How far back. }
    command: [acme-cli, errors, "--service={service}", "--since={last:ago}"]
    timeoutMs: 30000
    cap: { bytes: 65536, lines: 300 }
    dataClass: aggregate
    profiles: [owner, group]
    hosts: [api.example.com]
    writable: [~/.cache/acme-cli]
```

| Field | Rule |
|---|---|
| `name` | lower_snake_case, unique across packs |
| `description` | what the session reads to decide when to call it (up to 2,000 characters). Group sessions have no skills, so the how-to goes here |
| `args` | named arguments (camelCase), each with a type below; optional ones may take a `default` |
| `command` | the argv. `command[0]` is a literal program on `PATH` or an absolute path: never a shell or a wrapper that runs one (`sh`, `bash`, `env`, `xargs`, `sudo`, …), never a program inside a pack. No item names a path in a pack, the packs folder or the sources folder, in any spelling (`--config=…`, `~/…`, `…/../…`): a pack's files are data, never run or read by its tools. `{arg}` fills part of one element, and an element ends with its last placeholder (`--service={service}`). `{arg:ago}` turns a duration into a time that long ago. `{if:arg=a\|b}` opens an element that is kept only for those values of an enum argument. `{source:<id>}/path` runs a script from a pinned skills source ([skills §3](../m0/walkthroughs/skills.md#3-tool-scripts-in-sources)) |
| `timeoutMs`, `cap` | the time limit (100 ms to 10 min) and the most output a session gets (`bytes`, `lines`) |
| `dataClass` | what the output is: `code`, `docs`, `aggregate` (counts, rates, no one's records) or `user-level` (people's records, raw log lines). It decides taint (below) and who may have the tool |
| `profiles` | which sessions get it: `owner`, `group`, `coding`. A `user-level` tool never goes to coding sessions, and goes to every group FUSHI is allowed in without members from outside your organisation; whether replies there may show what it returns is the chat's `userLevel` switch |
| `hosts` | [host patterns](../reference/config.md#host-patterns) the command may reach; default none. When the tool times out or fails with a network error, fushid tries the first few names and IPs here on port 443 and, if none answers, tells the session the network or a VPN may be down; `fushi doctor` checks them too. A wildcard names no one host to try, so declare the hosts the tool talks to by name |
| `risky` | `true`: every call waits for your tap on an approval card that shows who the tool acts as, what it reaches and each argument's value as the command is built from it, whole, defaults marked (an argument it doesn't take, a value it would refuse, or a call too long for its card is refused, never cut) |
| `env` | variables the command needs beyond the basics, passed from fushid's environment by name; credential-looking ones are still stripped |
| `writable` | the tool's own data and cache folders, the only places besides its per-call temp folder it may write; a tool without it writes only that temp folder. Checked at each call (above) ([skills §4b](../m0/walkthroughs/skills.md#4b-writable-on-typed-tools)) |
| `keychain` | `true`: the command may read the login Keychain (a CLI that keeps its token there, such as `gh`); default off. It can then read any item `security` made, FUSHI's own Claude login among them, so your card shows it and each call's audit row says so |
| `credentials` | credential files (absolute or `~/`) the command may read, which every other tool is denied: SSH keys, token files such as `~/.config/gh/hosts.yml` or `~/.kube/config`. Each file by its exact name, read only; fushid's version probe of the tool's program reads them too. At each call fushid refuses one that is a folder, a link, below a folder that is a link, the home or above it, or in FUSHI's home; your card shows them, an update that adds one asks you again, and each call's audit row lists them |
| `output` | shaping fushid applies to JSON output before the session sees it: `reduce: log_signatures` (log lines become counted signatures, never raw lines), `reduce: timeseries_summary` (metric series become one table, [below](#time-series-output)), `project` or `drop` (keep or remove paths), `jsonStart`, `errorPath` (a failed call's error, [below](#a-failed-calls-error)) ([skills §4](../m0/walkthroughs/skills.md#4-output-reducers)) |
| `okExitCodes`, `selectLines`, `fresh`, `window`, `replay` | exit codes that mean success (`[0, 1]` for grep); a line range from two int arguments; how fresh a repo's fetch must be; which arguments are the call's time window (for evals); how evals replay it, `live` (recorded) or `fixture` |
| `errorTokens`, `retry`, `idempotent` | name a failure's error type by token, looked for in named fields of its output or its stderr; try again after a growing random wait when it names one of `retry.on`, within `timeoutMs`. `retry` needs `idempotent: true`, your promise that running it twice is harmless ([below](#retry-and-error-tokens)) |
| `outputLinks` | `path` (a JSON path into the output) and `host` (a regex): where a successful call's output holds a link the tool made, such as a created doc's URL, which then stays clickable in replies ([below](#links-a-call-opens-or-makes)) |
| `role` | `change_open_draft`, `change_status` or `change_update`: a code-host tool fushid runs itself for coding sessions' changes (MRs, pull requests), with fixed arguments ([below](#code-host-roles)) |
| `check` | a fixed command that shows the tool works in its sandbox: `args` after the tool's own program (no placeholders), `timeoutMs` (1 to 30 s, default 10 s), `okExitCodes` (default `[0]`). Held to a command's rules: for git, git's own (a check can't name a repo, so a git tool has none), for a passthrough tool its argv rules, and no path in a pack. Not on a `risky` or `role` tool. Your promise: it only reads (`auth status`, `--version`, a small query). FUSHI runs it in the tool's own sandbox at load, after its program changes, to diagnose a failure, and when you ask; your card shows it ([below](#health-checks-and-diagnosis)) |

Argument types:

| `type` | Fields | Takes |
|---|---|---|
| `string` | `maxLen`, `noNewlines` (default true), `noFileRef` | free text |
| `pattern` | `regex` (matched whole), `maxLen`, `noFileRef`, `knownLink` | text matching the regex |
| `int` | `min`, `max` | a whole number |
| `duration` | `max` (`24h`) | `30m`, `6h`, `7d` |
| `enum` | `values`, optional `aliases` | one of the values |
| `repo` | | a registered repo's ID; the command gets its read path |
| `commit` | | a full 40-character commit hash |
| `expression` | `maxLength`, `functions`, `operators`, `numbers`, `constants`, `statements`, `maxStatements`, `maxDepth` | a small formula language, parsed and allowlisted before the command runs ([below](#expression-arguments)) |

Every type also takes `description` and `optional`. An absent optional argument drops its whole argv element, or uses its `default` (an `expression` takes none).

`noFileRef: true` on a `string` or `pattern` refuses a value that starts with `@`, `/`, `~`, `..`, `./` or `file:` (any case), climbs out of a folder (`a/../…`, `…/..`), or is `-`: many CLIs read `--content=@notes.md` as the file's contents, a leading path or `file:///…` as a file to read, and `-` as standard input, which would put a local file where the value goes. Only the start counts, so markdown that mentions a path further in still goes; text that starts with `~~` (strikethrough), `...` or `/` needs another first character. Declare it on any free text a CLI might read that way. A tool a session wrote must declare it on every such argument.

**Enum aliases.** An enum may also take the names people use for its values, read from a YAML or JSON file of a registered repo at the commit FUSHI reads code at. `skip` lists values the file has that the tool deliberately doesn't take, so they're left out without a warning:

```yaml
args:
  region:
    type: enum
    values: [region-a, region-b]
    aliases:
      from: { repo: acme_app, path: mapping/zones.yaml }
      each: "areas[].regions[]"   # where the entries are
      value: "id"                 # an entry's value, one of `values`
      names: ["zones[]"]          # its alias names
      skip: [staging]             # optional
```

A call that gives `zone-b1` runs with `region-b`, and the session is told so. An alias naming two values is refused. Details: [skills §4c](../m0/walkthroughs/skills.md#4c-enum-arguments-that-take-aliases).

### Expression arguments

Some CLIs take a formula, such as a metrics expression: function calls, arithmetic, comparisons and variables. A `pattern` can't describe that within its limits, and a `string` would let a session pass anything to the CLI. An `expression` argument declares the language instead. fushid parses the session's text, refuses anything outside the language, and builds the argv only from what it parsed.

```yaml
args:
  expr:
    type: expression
    maxLength: 4000              # characters of the session's text (up to 16384)
    maxDepth: 8                  # nesting of calls, parentheses and unary operators (default 8)
    statements: true             # `$name = …` lines before the result
    maxStatements: 16            # the result included
    numbers: true                # 2, 0.5, 1e-9
    constants: ["true", "false"] # bare names taken as values
    operators: ["+", "-", "*", "/", "()", "-x", ">", "&&"]
    functions:
      q:                         # q("<query>", "<window>", "<step>")
        params:
          - { type: string, patternOf: series_read.query }        # another tool's pattern argument
          - { type: string, pattern: "[1-9][0-9]{0,3}[smhd]", maxLen: 8 }
          - { type: string, pattern: "(?:[1-9][0-9]{0,3}[smhd])?" }  # "" too; maxLen 256
      sum: { params: [expr] }
      nv: { params: [expr, number] }
      max: { params: [expr], maxArgs: 4 }                         # max(a, b, c, d)
    description: The expression, its result last.
command: [acme-metrics, eval, "{expr}"]
```

A session that calls the tool with

```
$errors = nv(sum(q("sum:http.errors{}{svc=api}", "30m", "1m")), 0); $total = sum(q("sum:http.requests{}{svc=api}", "30m", "1m"))
$rate = $errors / $total
$rate > 0.05 && true
```

runs `acme-metrics eval` with one argument, four lines long:

```
$errors = nv(sum(q("sum:http.errors{}{svc=api}", "30m", "1m")), 0)
$total = sum(q("sum:http.requests{}{svc=api}", "30m", "1m"))
$rate = ($errors / $total)
$rate > 0.05 && true
```

| Field | Rule |
|---|---|
| `functions` | up to 64, by name: `params` in order, each `expr` (a nested expression), `number` (a number literal, `-1` too) or `{ type: string, pattern, maxLen }` (a double-quoted string, or a `$variable` holding one, at most `maxLen` characters, 256 when not given, then matched whole against the regex). A call takes as many arguments as `params` lists, or `minArgs` to `maxArgs`; arguments past the list take the last one's kind |
| `patternOf` | in place of `pattern` and `maxLen`: a pattern argument whose regex and `maxLen` the string takes. `<arg>` names one of the same tool; `<tool>.<arg>` one of another tool in the same `tools.yaml`, so a `q()` reuses the strict query pattern a pack already has. Resolved when the file loads, as if written inline: the tool's [manifest hash](#data-class-and-taint) covers both, and a change to that argument changes this tool's hash too |
| `strings` | what a string may hold: `ascii` (the default), printable ASCII; `unicode`, any character but control, format (zero-width, bidi, tags), surrogate, private-use and unassigned ones, checked by code point. Never `"`, `\` or `$`. Keep `ascii` unless the CLI needs more: a CLI may treat lines with other scripts differently, and a regex's `[a-z]` can match more than ASCII |
| `operators` | any of binary `+ - * / %`, `== != < <= > >=`, `&&`, `\|\|`; `()` for grouping; `-x` (unary minus) and `!x` (not). Default none. Precedence, lowest first: `\|\|`, `&&`, comparisons, `+ -`, `* / %`, then unary |
| `numbers` | number literals as values (`2`, `0.5`, `.5`, `1e-9`; never a leading `0` before a digit, which an evaluator may read as octal); a `number` parameter takes one either way |
| `constants` | bare names taken as values, such as `true` (none by default) |
| `statements` | `$name = <expression>` or `$name = "<string>"` lines, one per line or separated by `;`, then the result: an expression on its own. Off by default (one expression). A variable is assigned before it is used; a string variable goes only into string parameters, is checked against each one's pattern, and must be used: an unused string is refused, so every string in the text has met a pattern |
| `maxLength`, `maxDepth`, `maxStatements` | the most characters (checked first); the deepest nesting, an assignment's right-hand side counting as one level; the most statements |

What the command gets is the **canonical text**: one statement per line (a `;` becomes a line break), a space on each side of a binary operator and between two unary ones (`- -1`), `, ` between arguments, strings, numbers and names as written, nothing else: no comments, no other whitespace. An assignment's compound right-hand side is put in parentheses (`$rate = ($errors / $total)`), and one the session wrote in them keeps them: an evaluator that expands `$rate` as text, as some do, still reads `$rate * 100` as `($errors / $total) * 100`. It is one argv element like any other placeholder's value, and the audit row records it. The argument must be the last placeholder in its element, and an element it opens can't start with `-` (write `(-x)`). The session's schema offers it as text up to `maxLength`, described with the language: each function's parameter kinds, the operators, whether statements are taken.

Refused, each with the line and column for the session to fix:
- **Outside the grammar:** an unknown character, function or name; an operator the pack didn't list; `#` comments; single-quoted or backtick strings; control and format characters anywhere (zero-width, bidi); a line break in a string (strings end on their line). A line break inside parentheses is only layout.
- **In a string:** `\`; `$`, which an evaluator may expand as a variable even there; with `strings: ascii`, anything outside printable ASCII.
- **Shapes:** a wrong number of arguments; a string longer than its `maxLen` (checked before the regex runs) or that doesn't match its pattern; a string where an expression goes, or the reverse; unbalanced parentheses; an unterminated string; a malformed number (`1.2.3`, `0x10`, `010`).
- **Limits and statements:** too long, too deep, too many statements; a variable used before it is assigned; an assignment to a bare name (`warn = …`); a bare expression before the last statement, or an assignment as the last one; a string variable no function uses.

The check is linear in the text's length, besides the patterns' own regexes, which never run on more than a parameter's `maxLen`: as with `pattern`, keep them simple. The tool's `dataClass` applies as usual. Details: [skills §4d](../m0/walkthroughs/skills.md#4d-expression-arguments).

### Time series output

A metric tool's raw JSON, a list of series each with its tags and points, is several times the size of a summary of it, and a big breakdown can hit the tool's `cap` and lose series. `reduce: timeseries_summary` turns it into one table. It reads the OpenTSDB shape by default, `[{metric, tags: {k: v}, dps: {"<timestamp>": value}}]`, and points as `[[timestamp, value], …]` pairs as well:

```yaml
    args:
      limit: { type: int, min: 1, max: 100, optional: true, default: 20, description: How many series. }
      raw: { type: enum, values: [yes, no], optional: true, default: no, description: yes for every point. }
    command: [metrics-cli, query, "--limit={limit}", "{if:raw=yes}--keep-nulls"]
    output:
      reduce: timeseries_summary
      seriesPath: data.series      # where the list is; the output itself when omitted
      seriesLimit: limit           # the backend's top-N: a number, or the int argument that sets it
      top: 30                      # at most this many rows (default 50)
      reduceUnless: raw=yes        # these values of an enum argument skip the summary
```

What the session gets:

```
[timeseries_summary] metric http.errors · 2026-11-30 10:00 → 10:04 UTC · step 1m · on every series: env=prod
| series | n | first | last | mean | min | max | last value |
|---|---|---|---|---|---|---|---|
| host=web-2 | 5 | 10:00 | 10:04 | 20 | 0 | 40 | 40 |
| host=web-1 | 5 | 10:00 | 10:04 | 2 | 0 | 4 | 4 |
| host=web-3 | 5 | 10:00 | 10:04 | 1 | 1 | 1 | 1 |
| total (sum of 3 series per timestamp) | 5 | 10:00 | 10:04 | 23 | 1 | 45 | 45 |
Series: 3.
```

- **Rows:** one per series, the highest mean first: its tags as `k=v` (tags every series shares go in the heading once; the metric name too when there is one), the number of points, the first and last timestamps, mean, min, max and the last value. Past `top` rows, a line says how many were left out and how to see them.
- **The total:** the sum across series at each timestamp, summarised the same way. When series report at different intervals, a line says the total adds whichever have a point at each timestamp.
- **Possibly cut:** when the series count equals `seriesLimit`, a line says more may exist and tells the session to raise the top-N or narrow the filters.
- **Robust:** no series says so plainly; `null` and non-numeric points are left out and counted; numeric strings (`"12.5"`) are read; timestamps are epoch numbers (unit by size, or `timeUnit`) or ISO text.
- **Paths:** `seriesPath`, and within each series `metricPath` (default `metric`), `tagsPath` (`tags`), `pointsPath` (`dps`).
- **Raw points on request:** `reduceUnless: <arg>=<value>|…` names an enum argument; a call with one of those values skips the summary and gets each series as one compact JSON line, so the cap cuts whole series. `project`, `drop` and `jsonStart` still apply. Never with `log_signatures`, which is what keeps raw log lines out of every session. An argument only `reduceUnless` reads counts as used.

### A failed call's error

A reducer passes nothing of a failed call on: its output and its stderr may hold raw lines, so the session reads only `exited with code 1`, not why. When the CLI prints its error as JSON, `errorPath` names the fields that say why:

```yaml
    output:
      reduce: timeseries_summary
      errorPath: [error.message, error.code]   # one path, or up to 8
```

A bad query then reads `exited with code 1: error.message: unknown metric "http.erors"; error.code: 400`.

- **Only those fields:** when the call fails (an exit code not in `okExitCodes`, or output its shaping can't read), fushid parses the output as JSON (after `jsonStart`; `project` and `drop` don't apply) and passes on the values at those paths as the failure's reason, nothing else: no output text, no stderr. Each value is flattened to one line without control characters and cut at 300 characters; a path through a list gives its values joined by commas.
- **Nothing found, the summary alone:** when the output isn't JSON (a crash, a stack trace) or no path holds a value, the reason is only the summary, such as `exited with code 1` or `timed out after 30000 ms and was killed`, with or without a reducer. Declaring `errorPath` says only those fields may describe a failure, so neither the output text nor stderr, which may hold raw log lines, falls through.
- **Without `errorPath`, as before:** a reducer's failure passes nothing on, so a `log_signatures` tool stays blank; a tool without a reducer passes its projected text, and the start of stderr in the reason.
- **Any shaping:** with either reducer, `project`, `drop` or `jsonStart`. On a tool without a reducer, the fields (or the summary alone) replace the failure's projected text and stderr.
- **Your responsibility:** as with `project`, name fields that hold no user data. An error message that echoes a query's values or a log line passes them on.
- **Records:** the audit row keeps the summary only (`exited with code 1`), as for every failure; an eval recording keeps the reason the session got.

### Retry and error tokens

Some backends rate-limit each account and document the answer: wait a little, then try again, waiting longer each time. `errorTokens` lets the session tell such a failure from another without seeing the output, and `retry` waits and tries again in the runner:

```yaml
    output:
      reduce: log_signatures
      errorPath: error.message
    errorTokens:
      from: [error.code]                 # where to look: JSON fields of a failure, or stderr
      tokens: [RateLimited, TooManyRequests, QuotaExceeded]
    idempotent: true                     # your promise: running it twice is harmless
    retry:
      on: [RateLimited, TooManyRequests] # tokens of errorTokens that mean "slow down"
      attempts: 2                        # more tries after the first (1 to 4; default 2)
      firstWaitSeconds: [5, 30]          # each wait random in [min, max] (default [5, 30]) ...
      factor: 2                          # ... times factor for each retry before it (1 to 4; default 2)
```

- **Where tokens are looked for (`from`):** named JSON fields of the failed call's output, their text, number and boolean values only, or `stderr`. The fields' own values reach the session only if `errorPath` names them too.
- **The JSON:** the failed call's whole stdout is parsed as JSON. With `output.jsonStart` or `errorTokens.jsonStart`, from its first line that starts with `{` or `[`, so log lines a CLI prints before its JSON are skipped. Output that doesn't parse, or that the capture cut short, matches nothing.
- **A tool that shapes its output** (`output`, `selectLines`) keeps its output from the session, so it looks only in named fields, never stderr, and only under a root its `output.errorPath` names. With `errorPath: [status, error.code]` the roots are `status` and `error`: `from: [error.message]` is allowed, matching error codes inside a message that must not be passed on because it can quote log lines, but `rows[*].flag` is refused. Without `errorPath`, such a tool can't use `errorTokens`.
- **Pick error codes, never data values:** a token found in a free-text field is a yes or no about that field each call. Error codes reveal next to nothing that way; a name, a country or a role would reveal whose records the output held.
- **Whole words of the token alphabet:** a token matches only with no letter, digit, `_`, `-` or `.` right before it, none of the first four right after it, and no `.` followed by one of them. So `429` doesn't match `row 14290`, `1.429`, `2024-429` or `429-retries`, but does match the end of `throttled: 429.`
- **Only real failures:** an exit code outside `okExitCodes`. Never a timeout, a program that couldn't start, a signal or a stop, whose output may be partial.
- **`errorTokens` alone:** a failure's reason ends with the tokens found, such as `[matched: RateLimited]`, so the session knows the backend asked it to slow down even when `errorPath` or a reducer keeps every other word from it. A success, or a failure without a token, adds nothing.
- **When `retry` runs again:** when a failure names one of `on`, which must be tokens of `errorTokens`. Each wait is drawn afresh, random in `firstWaitSeconds` times `factor` for each retry before it, so callers never retry in step.
- **Within `timeoutMs`:** the whole call, tries and waits together, stays within the tool's `timeoutMs`, counted in wall-clock time (a Mac that sleeps during a wait uses up the budget, and a clock set back counts as the budget used up). A retry is made only when its wait leaves at least a second, a try starts only with a second or more left, and it runs only for the time left. Set `timeoutMs` to cover the tries you want.
- **Waiting retries are limited:** across all sessions and jobs, at most 2 retries of one tool wait at once, and at most 1 for each session. Past either, a call fails straight away with `[not retried: the tool is busy]`, which doesn't say whose waits they are.
- **`idempotent: true` is required, and it's your promise:** running the command twice is harmless. It reads, or what it writes (a CLI refreshing its token cache in its `writable` folder) comes out the same however often it runs. A `risky` tool (each call waits for your tap), a `role` tool (fushid runs it once and reads its answer) or a passthrough tool (its argv is the session's) can't retry.
- **What the session reads:** a success that took more than one try says so in its note (`succeeded on try 2 (retried after RateLimited)`); a failure says how many tries it took (`[tried 3 times, retrying after RateLimited]`). Stopping the session stops a wait, and a try that never started isn't counted.
- **Tokens, never text:** each token is 2 to 64 ASCII letters, digits, `_`, `-` or `.`, at most 8 in `on` and 16 in `errorTokens`. The text they're matched in still goes nowhere: not to the session, not to the audit row.
- **Records:** the call still writes one audit row. It lists each retry (the try that followed, the failed try's exit code, the token and the wait) and `matched` for the error tokens. All three settings are part of the tool's manifest hash. The pack card lists them, and a tool that newly retries, or retries more, gets the warning line "runs again on its own up to N times", ending "and writes `<folder>` on each try" when it has `writable` folders.

### Links a call opens or makes

Once a conversation has read outside content, a link in FUSHI's replies stays clickable only if the conversation knows that exact link; any other is defanged (`hxxps://example[.]com/…`), so no chat client fetches it and nothing a steered session wrote into it leaves ([safeguards §2.5](../m0/walkthroughs/safeguards.md#25-the-owners-dm-tainted-no-channel-out)). Your tools add two kinds, both only where you declare them, and only from a call that exited 0 with an ok outcome:

- **A URL the call opened.** A `pattern` argument that declares `knownLink: true`, whose whole value is an http(s) URL, as long as it went into the command. Nothing is recorded from an argument without it. The session chooses the value within your regex, so declare it **only for a tool that fails when the URL names no real resource**: a read that exits non-zero on a missing doc. Never on a tool that exits 0 with an error in its output, opens whatever it is given, or succeeds on an ID that doesn't exist: there the session could make up a path and keep it clickable, and a chat client's preview fetches that path, following redirects. Your regex must also fix the host: FUSHI changes each character of the host in turn, and if your regex still matches, it records nothing. `https://docs\.example\.com/d/[A-Za-z0-9]{20,32}` counts; `https://[a-z.]+example\.com/d/…` doesn't (it takes any name ending in `example.com`, `secret.example.com` among them), nor does `[a-z]{2}\.docs\.example\.com`. Write a choice of hosts out in full: `(?:eu|us)\.docs\.example\.com`.

  ```yaml
      args:
        doc: { type: pattern, regex: 'https://docs\.example\.com/d/[A-Za-z0-9]{20,32}', maxLen: 80, knownLink: true }
  ```
- **A link the call made.** Declare where it is:

  ```yaml
      outputLinks: { path: data.document.url, host: 'docs\.example\.com' }
  ```

  `path` names a text field of the JSON output (after `output.jsonStart`; `project` and `drop` don't apply), and `host` is matched whole against the link's host. A link there counts only in the exact form a URL parser writes it, and only if it doesn't appear in any of the call's arguments (nor any path segment of 8 or more characters of it), so a tool that hands back what the session passed adds nothing. Declare it only where the service makes the link itself (a new document's ID), never where it builds the link from what the session passed (a title's slug): the check finds an argument copied into the link, not one transformed on the way (a slug, a case or encoding change, a hash of it), so a link derived from the session's text would pass it. A link anywhere else in the output, or in its text, never counts. Not on a passthrough or `role` tool.

Your card shows both (`knownLink <arg>: a successful call vouches for this argument's URL: replies keep it clickable`, and the `outputLinks` line), and an update that adds or changes either is a widening line on your card. A tool a session writes, or a session's change of yours, can't declare either.

### Health checks and diagnosis

FUSHI keeps each tool's health itself (owner decision 2026-12-10), so a failure caused by the tool's sandbox reaches you and the session in FUSHI's words, never as the CLI's own advice. A CLI kept from the Keychain may well say "move your key into a plain file"; FUSHI never passes that on.

- **Signals.** Every call's sandbox profile names the call and each rule in its denies. FUSHI reads those names back only during a **diagnosis**: it starts a log reader for that diagnosis alone, runs the tool again under watch, reads which rules that run hit, and stops the reader. Those names come from the kernel's line, or, for a program's first denials, from the violation report sandboxd writes in its place; the reader takes both. It also uses two signals every call gives for free: the hosts its proxy refused, and a program the sandbox wouldn't start.
- **What it runs again.** The tool's `check` if it has one. Otherwise the same call, but only when the tool is safe to run again on its own:
  - not `risky`, no `role`, not passthrough;
  - and either `idempotent: true`, or no `hosts`, no `writable` and no `keychain` (then it can change nothing).

  A re-run reads only the repos its call could; a check reads none.

  A tool with neither is never run again. Instead each of its calls is **watched**: a log reader of its own starts before the call (a few milliseconds here) and stops with it, and its first failure is judged on that call's own lines (`config.yaml` `toolHealth.captureCalls`, default on). `show` says such a tool is "diagnosed from its calls", and a session that asks for a diagnosis of it hears what its calls showed. If its last failed call ran without a reader, both say FUSHI couldn't watch it, name why in FUSHI's words, and point to `fushi doctor`, with no word on the cause. With `captureCalls` off it can't be diagnosed, and the session hears "needs the owner's OK". **Give your tools a `check` anyway**: it also catches a break at load, before any call.
- **When.** A tool's first failure in its current state, at most every 10 minutes, within 15 seconds in all (no verdict after a timeout). A check that fails at load. A session's `pack_request diagnose` (owner sessions, one that read outside content included, once a minute per tool; it re-runs only the check or that session's own call, as it ran). A run that failed with no rule seen runs once more, never again: the system log can drop a line. A watched call is judged on itself, with no re-run; two failing calls with the same rule count as two runs.
- **What you and the session hear.** A rule seen in one failing run is evidence, not proof: a CLI can touch the Keychain in passing and fail for another reason. So the words say "likely", and a fix that widens access reads "if it is meant to …":
  > Likely a FUSHI setup problem: doc_read (pack acme) failed. When FUSHI re-ran doc_read's check under watch, its sandbox kept it from the Keychain, which its manifest doesn't declare. If doc_read is meant to use the Keychain, add `keychain: true` to it in tools.yaml in the pack's source folder: make it yourself and ask me to install the update, or have me make it. Until a check or call passes, sessions hear it is likely out of service. To have me make it on one card (the edit, then the install), send `/fushi fix doc_read`.

  You hear it once per problem: a different block after you change the pack is told again. The session gets the same in FUSHI's words instead of the CLI's, and calls keep running: one that works brings the tool back. "Blocked by" needs every rule named to have been seen in two failing runs, or a program that never started.

  A path or host the tool chose (a folder it wrote, a file under a credential folder, a host its proxy refused) is named only in your notice, and a path only when it looks plain. The session hears "writing outside its declared folders" or "a credential file under ~/.gnupg".
- **Upgrades.** At load (so after an install or a FUSHI upgrade), every check runs. A check that passed on the last version and fails now is reported as a regression, naming both versions.
- **Where to look.** `pack_request show` lists each tool's health; so does `fushi doctor`. When the fix is one the pack can declare (`keychain: true`, `credentials: [~/.netrc]`), `show` also gives the exact `pack_request change` that applies it ([below](#changing-a-pack-through-fushi)), and the line ends with `/fushi fix <tool>`. A fix that names a host or folder the tool tried shows only the command: the session never sees the host or the folder.
- **Applying the fix yourself: `/fushi fix <tool>`** (owner decision 2026-12-11). Typed by you in your DM with FUSHI, it applies the fix FUSHI's own diagnosis named, from any conversation, one that read outside content too: no session takes part. It shows `change`'s one card ([below](#changing-a-pack-through-fushi)) with what FUSHI saw on top: which call (a session's, or FUSHI's run of the check), when, from what kind of conversation, what exactly was blocked (the Keychain, the host, the folder, the file), and "likely" or "blocked by". `/fushi fix` alone lists every tool with such a fix, one line each. Nothing is fixed when the tool works, isn't checked yet, has no record, or was kept from something no declaration allows; nor without a registered folder source. A tool that only "may be the same" as one kept from the Keychain (the same program) gets its own card, marked not confirmed; a fix never covers another tool. FUSHI keeps a host or folder a tool tried in memory only, so after a restart it names it again at the tool's next blocked call (a refused host comes with every call).

```yaml
    command: [acme-docs, fetch, "--doc={doc}"]
    hosts: [api.acme.example]
    check: { args: [auth, status] }
```

### Passthrough tools

A passthrough tool hands a credentialed CLI's read subcommands to owner sessions without giving their sandbox the CLI's hosts. It declares no `args`: the session passes an argv, which the runner checks against the declared global options, the `allow`ed subcommand paths and the `denyFlags` before it runs. A passthrough tool is for `owner` sessions only, `user-level` or `aggregate`, always write-scoped, and its output always marks the session. The rules, and how each is made sound against real option parsers, are in [skills §4a](../m0/walkthroughs/skills.md#4a-passthrough-tools).

### Code-host roles

A coding session opens and changes its MR only through fushid, which runs the code-host pack's role tools itself, on the owner's login, so the MR's author is the owner. A session is never offered a role tool, and names no repo, branch or MR: fushid fills them in. Each role takes fixed argument names, checked at load, and answers with one JSON object (a failed call may answer `{"error": "…"}`, which fushid quotes in its reason). At most one loaded tool serves a role. Every argument is required, except where the table says a tool may leave it out (fushid then doesn't pass it) or it is per-call.

| Role | Arguments | Answer |
|---|---|---|
| `change_open_draft` | `branch` (pattern), `target` (pattern or string), `title` (string ≤ 120), `description` (string ≤ 8000), and may take `draft`, `repo`, `remotePath` | `url`, `sha` (the change's tip), `draft`, optionally `id` |
| `change_status` | `url` (pattern ≤ 500), and may take `repo`, `remotePath` | `state` (`opened`, `merged` or `closed`), `draft`, `sha`; nothing else is read |
| `change_update` | per-call `title`, `description` and `draft`, and may take `url`, `id`, `repo`, `remotePath` (it names the change with `url` or `id`) | `draft`, `sha` |

- `repo` (type `repo`) is the repo's read path, for a CLI that finds the code host from a git folder; `remotePath` (pattern ≤ 300) is the repo's path on its code host from its `remote` (`acme/app` of `git@code.example:acme/app.git`), for a CLI that names the repo that way. A role tool declares at least one of them for `change_open_draft`.
- `draft` is an `enum` of exactly `true` and `false`, no aliases. Pass the code host's draft flag with a guard: `'{if:draft=true}--draft'`. A `change_open_draft` tool without it opens drafts only, and a ready request is refused before it runs.
- `id` is the `id` the open answer gave, as fushid recorded it; `url` is the change's URL.
- A per-call argument is declared `optional: true` with no default, and passed only when the session changes that field: a default would change a field the session left alone (a ready MR back to a draft).
- fushid records the change only when the answer says the draft state asked for. An answer without its `sha` or `draft` is read back with the `change_status` tool, when one is installed.
- An answer is the tool's whole JSON output: no `output` shaping, no `selectLines`. Shape it with the CLI's own filter (a `--jq` option) instead, and keep review comments and pipeline logs out of it. No `check`, `retry` or `outputLinks` on a role tool.

```yaml
- name: mr_open
  description: Open a merge request for a coding session's branch, a draft or ready.
  role: change_open_draft
  args:
    remotePath: { type: pattern, regex: '[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)+', maxLen: 300 }
    branch: { type: pattern, regex: 'fushi/[a-z0-9._/-]+', maxLen: 200 }
    target: { type: pattern, regex: '[A-Za-z0-9._/-]+', maxLen: 200 }
    title: { type: string, maxLen: 120, noFileRef: true }
    description: { type: string, maxLen: 8000, noNewlines: false, noFileRef: true }
    draft: { type: enum, values: ['true', 'false'] }
  command: [acme, --json, mr, create, '--repo={remotePath}', '--head={branch}', '--base={target}',
    '--title={title}', '--body={description}', '{if:draft=true}--draft']
```

Details: [coding walkthrough §2.4](../m0/walkthroughs/coding.md#24-the-code-host-port-and-pack-roles).

### Data class and taint

A session that reads content no one vouches for is marked (tainted), and a marked session can no longer send anything out on its own ([security model](../security-model.md)). For a pack tool, the mark follows `dataClass`: `code`, `docs` and `aggregate` keep a session clean; `user-level` and every passthrough tool mark it. Pick the class that tells the truth about the output: an `aggregate` tool whose labels carry text outsiders choose isn't clean.

The owner can override this per tool, in `config.yaml`'s [`sessions.taint.tools`](../reference/config.md#sessions), keyed by `<pack>/<tool>`:
- `mark` makes the tool mark every session, whatever its class: always safe.
- `{ mode: clean, hash: … }` keeps an owner session clean after the tool, while its manifest hash is the one the owner reviewed (`fushi doctor` prints it). Any change to the tool's spec, or to its script's pinned commit, changes the hash, and the override stops applying until the owner reviews it again. Never on a passthrough tool.

A pack can't set these: they are the owner's. When a tool's output changes in a way that matters to taint, say so in the pack's release notes. Details: [safeguards §4](../m0/walkthroughs/safeguards.md#4-taint) and the [runbook](../runbook.md#what-fushi-sends-out-and-fushi-send).

## Skills

`skills/<name>/SKILL.md` is a skill in the Claude Code format: front matter with `name` and `description`, then the instructions. A skill grants no power: it tells an owner session how and when to use the tools. Group sessions get no skills, and coding sessions get only their repo's own skills, as the lock allows them. Which skills each kind of session gets is in the persona's `lock.yaml`, which only fushid writes, on your decision; without a lock, owner sessions get the loaded packs' skills. A skill may sit beside its own `tools.yaml`. Details: [skills walkthrough §1](../m0/walkthroughs/skills.md#1-the-rules).

The owner turns skills on and off with `/fushi skills enable <kind> <skill>` and `disable` in the DM, or `fushi skills enable` at the terminal: a pack's skill by its bare name, a skills source's as `<source>:<skill>`. `/fushi skills available` lists every skill that could be on, with its `description`, so write the description as the line that tells the owner what the skill is for; `/fushi skills show <skill>` prints the SKILL.md before it's enabled. When a pack's tool runs a script from a skills source (`{source:<id>}/…`), an upstream change to that script, or to the skill folder it sits in, always gets the owner an update card; other upstream changes get one only when they touch a skill the lock enables, shared code those skills import, or the source's `paths` ([skills walkthrough §6a and §6b](../m0/walkthroughs/skills.md#6a-managing-the-lock-from-the-dm-and-the-terminal)).

## Knowledge

Docs in `knowledge/`, listed by `knowledge/index.md` (one line per doc: a relative link and when to read it), are what `knowledge_search` and `knowledge_read` serve. Each doc starts with a header:

```markdown
---
title: Refund job retries
owner: payments team
updated: 2026-09-14
class: group-safe
summary: What to check when the refund job is stuck or retrying.
link: https://docs.example.com/payments/refund-retries
---
```

| Field | Rule |
|---|---|
| `title`, `owner` | required; `owner` is a team or role, never a personal contact |
| `updated` | `YYYY-MM-DD`, required unless `from` is given |
| `class` | `group-safe` (your DM and every allowlisted group), `restricted` (your DM and the chats in `audience`), `owner-only` (your DM). Absent: `owner-only` |
| `audience` | with `restricted` only: up to 20 chats' handles |
| `summary`, `link`, `kind` | a search result's summary; the source's `https://` URL, for citations; `reference` (default) or `incident` |
| `from` | `{repo: <registered repo id>, paths: [<tracked file>, …]}`: the doc's body is read from those files at the commit FUSHI reads code at, instead of a copy that goes stale. The doc's own text becomes a note before them, and `updated` comes from the files. When a file changes, sessions get the new text at once and you get one card to keep the doc's class or make it owner-only |

A doc holding a known secret is refused, and one matching a person-identifying pattern becomes owner-only. A doc a session can't see reads exactly like one that doesn't exist. Details: [knowledge §2.3](../m0/walkthroughs/knowledge.md#23-doc-header) and, for `from`, [§2.8](../m0/walkthroughs/knowledge.md#28-knowledge-from-registered-repos).

## Policy

`policy.yaml` teaches FUSHI your organisation's shapes, and can only add checks:
- `id_patterns`: exact IDs (a ticket number) that route a message to the work it belongs to;
- `person_patterns`: person-identifying patterns the reply checks block, besides the built-in ones;
- `alert_sources`: the card shapes of your alert bots: a title regex whose named groups are keys, fields, tags, IDs from links, a resolved pattern, the incident key, and the fields that name people (never repeated in replies);
- `incident_rooms`: the name patterns of groups an alert source shares for an incident (the old key `war_rooms` is still read).

Every regex must compile and match no empty string; a bad policy refuses the pack. Details and a full example: [knowledge §2.7](../m0/walkthroughs/knowledge.md#27-pack-policy).

## Trying a pack

1. Copy it into place: `cp -R packs/example ~/.fushi/packs/example`.
2. Add it to `config.yaml`: `packs: [git, knowledge, example]`.
3. Within about 15 s FUSHI loads it. If it refuses the pack, it tells you why in your DM; `fushi status` lists the packs loaded and refused.
4. Ask in your DM: "what time is it in UTC?" The owner session calls `example_clock`.

To change a pack, edit the copy in `~/.fushi/packs/<name>/`: the change is picked up live. Keep your packs in a repo of their own, reviewed like code, and copy a reviewed version into place.

## How a new version reaches FUSHI

Register where each pack's new versions come from, once: `config.yaml`'s [`packSources`](../reference/config.md#configyaml), a folder on this machine that FUSHI's sessions and tools can't write (`dir`: not FUSHI's home, a temp folder, or a folder a session or a loaded tool may write) or a folder in a skills source at the commit the lock pins (`source`, `path`). FUSHI can do it for you (`config_request`, on your tap): it checks the folder first, which must be there with a `pack.yaml` at its top naming the pack and a version of at most 64 characters (a refusal names the subfolder `<name>` or `packs/<name>` if that holds it), and the card shows the version it held. The way to the folder, links included, must pass through no folder a session or tool may write, and the folder itself is no link. Then ask FUSHI in your DM to update the pack. Its session starts from `pack_request`'s `show` (each installed pack and where FUSHI installed it from, each source and what it holds now, the exact change that registers a missing source), so it never looks into your folder itself. Each install records its source in the pack's folder as a dot-file, `.installed-from.json`, which the loader and the pack's hash leave out. It is signed with a key from your FUSHI's registry, which a pack's files can't reproduce, and FUSHI trusts it only while it matches the folder's files: a pack you copied there yourself, record or not, makes FUSHI ask you for its folder the first time. For the update, FUSHI reads the source, loads it with its own loader in the live load, runs the pack's [self-check](#self-check) on it if it declares one (a failure: no card, and a DM notice to you), and sends you a card. The card lists every tool the new version adds, changes or removes, field by field (description, arguments, each command item, hosts, who can use it, what it writes, the identity flags in its command, data class, environment, role, passthrough, taint setting), policy.yaml's changes, its skills and pack.yaml changes, and every file added, changed or removed with its size. A skill's files and group-safe docs are always shown whole, or there is no card. Other text changes are shown while they fit, and the rest is marked "content not shown". Warning lines say what it widens or narrows. Skills, knowledge docs and `policy.yaml` are refused if they hold invisible characters (zero-width, bidi, tag or private-use characters, controls). When FUSHI refuses a version, the conversation that asked hears only the kind of problem and which kind of file (`pack.yaml`, a `tools.yaml`, `policy.yaml`, a skill, a knowledge doc), never your files' names or text: a pack's text can't be trusted in a conversation that may change FUSHI. You get the exact problem from FUSHI itself, in a DM notice: the file, the key, the loader's message with its excerpt of the line. When the notice can't be sent (or six have gone out this hour), the problem is in fushid's log instead. Fix it in the source and ask again; don't paste or quote the notice to FUSHI, since it holds your source's text. On your tap it swaps the new version in, keeps the old one under `~/.fushi/backups/packs/<name>/`, restarts, and puts the old version back on its own if FUSHI doesn't come back healthy; with the source folder in a git checkout, once the new version holds, FUSHI commits the pack's files there (below) ([config-requests walkthrough §3](../m0/walkthroughs/config-requests.md#3-packs-through-fushi)).

### Changing a pack through FUSHI

You can also ask FUSHI to change a pack for you (owner decision 2026-12-11): "add `keychain: true` to acme_stats", "let acme_logs reach logs.example.com", or "do it" after a tool-health finding. **FUSHI's pack editor writes the change** (owner decision 2026-12-19, clean writers), not the conversation you're talking to: a fresh session that reads only your own typed words in that message (never a quote, a forward or FUSHI's own lines), your pack's files with secrets hidden, and the tool format, with no network, credentials or way out; it works in any conversation, also one that read outside content. The conversation may pass it a suggestion (a fix FUSHI's diagnosis named, a command it read in a program's help); from a conversation that read outside content the card's first line says the change is based on that untrusted suggestion. The editor drafts typed operations on a scratch copy and runs FUSHI's checks on them (the loader, the rules below, your `selfCheck` with what it printed) until they pass, or gives up and FUSHI tells you why in a DM notice ([config-requests walkthrough §3.8](../m0/walkthroughs/config-requests.md#38-fushis-pack-editor-owner-decision-2026-12-19)). The operations are as for `config_request`: `set` or `unset` a key path, `add` or `drop` a list item, in one tool's entry named by the tool's name (in whichever `tools.yaml` declares it, the pack's own or a skill's), or in `pack.yaml` or `policy.yaml`. And `edit_doc` replaces one exact text in an existing knowledge doc. Nothing else in a pack is changed this way: skills, scripts and new or removed doc files stay yours to edit, and so does pack.yaml's `selfCheck`, which runs on the changed version before its card. The session still never opens your source folder: `show` lists each tool's declared fields by name, with its program, the plain words its command starts with and the identity flags it acts as (`runs docs-cli wiki +edit, acting as --as=user`), so it can name the operation.

FUSHI applies the operations to your files in memory, comments and order kept, and leaves every line the edit doesn't reach byte for byte as you wrote it. It bumps the pack's version itself, a patch release (`2.3.0` → `2.3.1`). Then you get **one** card: the edit as a diff of each file, then the install card above for the result, warnings included (a new `keychain`, `credentials`, host or writable folder says what it lets the tool reach). Only your source folder (`packSources.<name>.dir`) can be changed, never a skills source's snapshot. On your tap FUSHI checks that nothing changed since the card, backs each file up beside it as a dot-file (`.tools.yaml.pre-change-<time>.bak`, which the pack's hash leaves out), writes the edit, and installs the result as above. If FUSHI doesn't come back healthy, the old version goes back and the edit is undone too, unless you changed that file again meanwhile ([config-requests walkthrough §3.5](../m0/walkthroughs/config-requests.md#35-changing-a-pack-owner-decision-2026-12-11)).

**A source in a git checkout** (owner decision 2026-12-12). When your source folder is inside a git work tree, FUSHI commits each update it applies there, a change, an added or removed tool, a `/fushi fix` or an install, once the trial holds; a version rolled back is never committed. The card says "FUSHI will commit this in `<repo>`", and names any of those files that already hold uncommitted changes of yours: the commit includes them, and your tap agrees to that. It commits every pack file the update installed that differs from your last commit, and the ones it removed, so your history matches what FUSHI runs; nothing outside the pack's files. The commit only happens while the folder still holds exactly those bytes, and it is built from FUSHI's own copy, so an edit landing meanwhile can't slip in. It moves your branch only if nobody committed meanwhile, and uses the identity git gives the repo (none set: no commit, and you're told). No hooks, no signing, no editor, no auto gc, and it never pushes. If a merge, rebase, cherry-pick or revert is in progress, or another git holds the index, it doesn't commit. The message is `pack acme 2.3.0 → 2.3.1: set tools[acme_stats].keychain`, then `Committed-by: FUSHI on the owner's approval (card <id>)`. In such a folder no `.bak` is written: the commit is the record, the copies undo needs go to `~/.fushi/backups/packs/<name>/`, and FUSHI's own old `.<file>.pre-change-<time>.bak` files beside a committed file (untracked ones only) go after the commit. If git fails (a locked index, a merge in progress), the update still stands and the DM says why it wasn't committed. A file with a git filter (`filter=` in `.gitattributes`) isn't committed by FUSHI: a filter runs a program.

**Adding a tool through FUSHI** (owner decision 2026-12-11). When you ask for a tool a pack lacks ("let FUSHI edit that doc"), the pack editor writes `add_tool`: a new tool `like` an existing tool of the same pack. The new tool runs that tool's program and takes, whole, only the sandbox fields the session names in `copy` (`hosts`, `keychain`, `credentials`, `writable`, `env`); the session writes its description, arguments and the command after the program, and never sees a sandbox value. FUSHI makes it user-level (its results mark the conversation), owner only, `risky` (each call asks you) and `replay: fixture`, and writes it right after its `like` tool under a comment saying a session proposed it. Before any card FUSHI refuses a tool modelled on a shell, an interpreter, git, a program that runs others, a script or a program it hasn't fingerprinted; free text anywhere but after a literal option ending in `=` (`--doc={doc}`), or in an option named like a path or a config; a literal holding `/`, `@`, `~`, `..` or `file:`; free text without `noFileRef`; an identity flag its `like` tool doesn't use, one behind an `{if:}` guard, or an abbreviated one; a name close to another tool's, or a description (the tool's or an argument's) that names one. A later change of an existing tool keeps its program and identity, and is held to the same rules for what it introduces or alters. The card opens with what the tool does as whom, in FUSHI's words, and is never a summary. `remove_tool` takes a tool away. A session never lowers a user-level tool's class: that is your edit, or your clean pin. Scripts stay yours. The rules and the attacks they answer: [config-requests walkthrough §3.6](../m0/walkthroughs/config-requests.md#36-adding-a-tool-to-a-pack-owner-decision-2026-12-11).

**How a session drafts a tool** (owner decision 2026-12-14). The session reads the tool format from FUSHI: `pack_request schema` gives each field the value takes, each argument type and its keys, the argv forms, these rules and a made-up worked example, all generated from the schema FUSHI loads tools with. It reads the `like` tool's program's own help too: `pack_request help` with the tool and its subcommand words runs the program with those plain words and `--help`, as FUSHI's own version probes run, with no network, no Keychain, no credential file, no writes but its own temp folder and only the basic environment and the pack's fixed variables (never the tool's `env` names, which may name a credential); the output is capped, shown fenced, and marks the conversation as that tool's own results would (its data class, your `sessions.taint` setting for it). It never asks you for a command. FUSHI checks the draft's own values against the tool format and these rules before it reads your source, and answers the session with every problem by its key (`args.title: unknown key "maxLength" (did you mean maxLen?)`); the session fixes them and asks again, in the same turn. Nothing of a session's own draft reaches you as a notice. When the loader still refuses the result, FUSHI loads your source without the change. If that loads, the problem is the change's and only the session hears it. If your source doesn't load as it is, you get the notice, quoting the loader on your source as it is now and saying the problem is in your files, not in the conversation's draft.

So write tools with that card in mind: a tool's `command`, `hosts`, `profiles`, `env` and `writable` are what the owner reviews, and small versions make cards the owner can read whole: a card is at most 7,500 characters, and a bigger version is refused (split the pack or copy it into `~/.fushi/packs/` by hand). A clean taint pin covers its tool's whole pack: any change to the pack lapses it until the owner pins the new hash.
