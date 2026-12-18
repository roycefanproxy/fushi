# Skills and packs walkthrough

Status: **core built offline (2026-11-15)**, per the owner's decisions of 2026-11-14 on skills, sources, the lock and per-chat user-level data. It replaces T14's "packs load at start; a change takes a restart" and T12's "the repo's `.claude` from the owner's checkout". The company pack itself (its manifests, the owner-session skills it names, its knowledge) lives outside this repo.

Skill management (the owner's decisions of 2026-11-28, §6a and §6b): commands to enable and disable skills in the lock, and a per-source `paths` rule for which upstream changes get an update card.

Code: `src/core/packs/{git,sources,lock,skillsets,updates,watch,manage,fingerprints,status,report}.ts`, `src/core/manifests/reduce.ts`, `src/core/manifests/aliases.ts` and `src/core/knowledge/aliases.ts` (§4c), `src/core/acl/userlevel.ts`, the profile builder (`src/core/sessions/profiles.ts`), the session manager's post-start check, registry migrations 11 and 32.

## 1. The rules

| Rule | How it holds |
|---|---|
| Skills grant no power | a skill is instructions. Typed tools (manifests run by fushid's runner) are the only power of group and coding sessions; group sessions get no skills at all (the lock refuses a non-empty `group` list, and the profile passes `skills: []`, no plugins) |
| Sources are pinned, immutable snapshots | `~/.fushi/sources/<id>@<commit>/`, written by fushid from git objects (`ls-tree`, `cat-file --batch`) of its own bare mirror (`sources/.mirrors/<id>.git`), never from a working tree; whole subtrees (helper scripts walk up to a shared `lib/`); made read-only; on the floor (write-denied to every session); a link that leaves the tree refuses the snapshot; the content hash is checked once per run before use |
| The lock says what each kind of session gets | `personas/<p>/lock.yaml`: a pinned commit per source and an explicit list per kind (`owner`, `coding/<repoId>`, `group`). Read live by its stamp; a bad file keeps the last good lock and the owner is told once. Only fushid writes it, on the owner's decision (Pin, `/fushi skills pin`, `/fushi skills enable` and `disable`, §6a) |
| Every session gets an explicit list | never `"all"`; `syncClaudeAiSkills: false`, `disableSkillShellExecution: true`; after start, the loaded skills, commands and subagents are compared with the set and a mismatch ends the session before its first turn reaches it (audited `skills.check`, the owner told) |
| Coding sessions read nothing from the repo's config | `settingSources: []`, no `projectConfigRoot`: no repo hooks, settings, commands or agents. fushid reads the root `CLAUDE.md` / `AGENTS.md` at the base commit and adds it to the instructions; the repo's skills come from a snapshot of `skillsDir` (repos.yaml) at the base commit, filtered by the lock's `coding/<repoId>` |
| Packs reload live | a change to a listed pack, the lock or the persona config's `packs` is picked up within 15 s; a pack that now fails is refused (the owner told, "it loads by itself" once fixed) |

## 2. How the SDK loads a snapshot (probe, 2026-11-15, SDK 0.3.318, CLI 2.1.318)

Checked with a local plugin of three skills in a temp folder and a temp `CLAUDE_CONFIG_DIR` (no login needed: everything below is answered before a model call).

| Finding | Consequence |
|---|---|
| A local plugin's skills load as `<plugin>:<folder>`; `plugin.json` `skills: ["./tree/a/b"]` loads nested folders; `agents: []` and `commands: []` suppress the default folders | a snapshot's root is fushid's: `.claude-plugin/plugin.json` listing every skill folder of `tree/`, nothing else at the root |
| `Options.skills: ["p:alpha"]` (or the bare `alpha`) leaves only that skill in the model's listing (`getContextUsage().skills`), bundled skills included; `[]` leaves none | fushid passes qualified names only |
| `supportedCommands()` and the init message list every skill of every loaded plugin, whatever the filter | the post-start check reads the model-visible set from `getContextUsage()`; commands may only be skills of fushid's plugins |
| A plugin's `hooks/hooks.json` runs at session start even with `"hooks": {}` in its manifest | no snapshot root ever holds a `hooks/` folder: git content goes under `tree/` only |
| Symlinked skill folders, and `skills` paths outside the plugin root, are not loaded | snapshots hold the real files; per-session subsets are a filter, not a generated folder |
| `settingSources: []` loads no project `.claude/` skills, agents, commands or CLAUDE.md, and no skills from the config folder | coding sessions get their instructions from fushid |
| A read-only plugin folder loads | snapshots stay 0555 |

## 3. Tool scripts in sources

A manifest names a script in a pinned source with a `{source:<id>}` prefix, run by an interpreter:

```yaml
command: [python3, -I, "{source:team_skills}/skills/querying-metrics/scripts/query_metrics.py", "--region={region}"]
```

| Rule | |
|---|---|
| Where | only at the start of an element after `command[0]`, followed by a fixed `/path`; no placeholders in that element |
| Resolved | by the pack loader, to the lock's pinned snapshot (`<snapshot>/tree/<path>`), which must hold it as a regular file (not through a link); otherwise the pack is refused |
| `command[0]` | never a source path, never a program inside a pack or `~/.fushi/sources`: always an interpreter or CLI on PATH (`python3 -I` keeps the script's folder and `PYTHONPATH` off `sys.path`). No other item names a path in a pack, the packs folder or `~/.fushi/sources` either: a script is named only as `{source:<id>}/…` |
| Recorded | each tool's scripts (`ScriptRef`), so an update card names the typed tools a changed script backs |
| Readable | the runner's sandbox reads the pinned snapshots, `~/.fushi/sources/<id>@<commit>/`, and nothing else of FUSHI's home but the clones of the call's repos and the call's temp folder ([safeguards §3](safeguards.md#3-the-floor-and-per-action-rules-every-session-whatever-the-taint)): a script finds its shared `lib/` in its own snapshot, never in the sources' mirrors, the repos' skill snapshots or a pack's folder |

## 4. Output reducers

| Manifest `output` | What the session gets |
|---|---|
| `reduce: log_signatures` | the tool's JSON log entries (`entriesPath`, default the output itself) as signatures: numbers, hex, UUIDs, long IDs and quoted values become `<*>`, except error and status codes (below); grouped with counts, first and last seen (`timePath`: ISO text or an epoch number, its unit read from its size or set by `timeUnit: s/ms/us/ns`) and top locations (`locationPath`); `messagePath` defaults to `message`; `top` signatures. Raw lines, and the tool's stderr, never reach the session; a final pass removes any UUID or run of 6+ digits |
| `reduce: timeseries_summary` | the tool's JSON time series (`seriesPath`, default the output itself; in each, `metricPath`, `tagsPath`, `pointsPath`, default `metric`, `tags`, `dps`: an object of timestamp to value, or `[timestamp, value]` pairs) as one table: a row per series, the highest mean first (its non-shared tags as `k=v`, points, first and last timestamps, mean, min, max, last value), at most `top` rows with a line on how many were left out, a total row (the sum across series per timestamp), the series count, and a "possibly cut" line when the count equals `seriesLimit` (a number, or the int argument that sets the backend's top-N). No series, `null` points, numeric strings and mixed intervals are each said plainly ([pack guide](../../guides/pack-authoring.md#time-series-output)) |
| `reduceUnless: <arg>=<value>\|…` | with `timeseries_summary` only: a call whose enum argument has one of those values skips the reducer and gets the list one item per line (raw points on request); `project`, `drop` and `jsonStart` still apply. Refused with `log_signatures`, which is what keeps raw lines out of every session |
| `project: [paths]` / `drop: [paths]` | the JSON output with only, or without, those paths (`a.b`, `items[*].op`, `$.data.*`; `messages[key=_msg].value` picks a list's items by a field's value, in every path) |
| `errorPath: path` or `[paths]` | with any shaping: on a failed call, only the values at those paths of the JSON output (before `project` and `drop`), each one line without control characters, at most 300 characters, as the failure's reason; no output text, no stderr. Output that isn't JSON, or no value at the paths, gives the summary alone (`exited with code 1`), with or without a reducer. The pack author names fields that hold no user data ([pack guide](../../guides/pack-authoring.md#a-failed-calls-error)) |
| output that isn't JSON | nothing is passed on; the call fails |

In a `log_signatures` signature:
- **Error and status codes are kept:** a number of 1 to 5 digits after `code=`, `error_code=`, `status=`, `status_code=` or `http code ` (any case), or one that fills brackets (`[1606]`). Codes aren't personal data, and they are the most useful part of a pattern. A longer number in those places is an ID and is still masked, as is a bracket that doesn't close on the number (`[2026-11-15 …`).
- **The 300-character limit keeps the error part:** a longer signature is cut to its first 300 characters. When it holds an `|error|` segment past that point, as pipe-delimited lines do (`|basic| … |info| … |error| …`), the segment is kept instead: the head, ` … `, then the segment up to the next `|label|`, at most 200 characters.

**Recordings** (evals.md §2.3): a tool with `output` (any reducer, `project`, `drop` or `jsonStart`) records only the text the session was served, never its raw stdout or stderr. The runner doesn't hand the raw output to the Recorder (`RunRecord.shapedOnly`), and the Recorder drops it anyway. A recording made before this rule (`stdoutIs: raw`) is still read, and shaped again when it is served.

## 4a. Passthrough tools

A pack can expose a company CLI's **read** subcommands to owner sessions without the session's sandbox getting the CLI's hosts (safeguards §3). fushid's runner runs each call, and checks the argv first:

```yaml
- name: acme
  description: Read logs, metrics and tickets with the company CLI.
  command: [/usr/local/bin/acme]
  timeoutMs: 60000
  cap: { bytes: 65536, lines: 400 }
  dataClass: user-level        # or aggregate; never code or docs
  profiles: [owner]            # owner sessions only
  hosts: [api.corp.example]    # reached through the runner's proxy
  writable: [~/.cache/acme]    # the CLI's own data and cache folders
  passthrough:
    globalFlags:
      value:
        - --format
        - { flag: --site, values: [a, b, c], default: a }   # limited to these values
      bare: [--verbose]
    allow: [[logs, search], [logs, aggregate], [metrics, query], [tickets, get], [docs, "*"]]
    denyFlags: [--output, -o, --print-token, --filter-tags-file]
    allowFlags:                  # real options that are prefixes of a denied one, on these paths
      - { flag: --filter, paths: [[logs, aggregate]] }
    valueFlags: [--start, --end] # options after the subcommand that take a value
```

The session calls `acme {argv: ["--site", "b", "logs", "search", "level:error"]}`: an array of strings, never a shell string, at most `maxArgs` (32) of at most `maxArgLen` (1024) characters each.

| Rule | How it holds |
|---|---|
| Before the subcommand | only the declared global options, written out in full: `--x value` or `--x=value` for a `value` option, `--x` alone for a `bare` one. Any other option there is refused, an abbreviation included |
| A limited option | a `value` entry `{flag, values, default}` (a long option; a plain string takes any value, as before). Checked anywhere in the call, since some CLIs read root options after the subcommand: `--site v` and `--site=v` must name a listed value; any other spelling (`--sit`, `-site`, `-site=v`) is refused like a denied option; a second `--site` is refused, since CLIs differ in which one wins. When the call gives none, `default` is added before the subcommand (`--site a`). If the option has a short alias, deny it. The session's schema lists the values |
| The subcommand | the words after the global options must start with an `allow` path; a trailing `*` means any subcommand below it, and needs one. Anything else is refused: writes aren't offered (no card path for now) |
| Positionals | allowed only after a matched path. The CLI decides whether such a word is a positional or a subcommand, so list a command only if every word below it is a read: a leaf, or `*` over reads only |
| `denyFlags` | refused anywhere, in every form a parser might read: `--x`, `--x=v`, an abbreviation (`--ou` for `--output`, as getopt_long and argparse accept), `-x`, a short cluster holding it (`-vx`, `-xvalue`), and Go's single-dash long forms (`-output`, `-output=v`). List each option's full name |
| `allowFlags` | a long option listed here is matched exactly on the `allow` paths it names (entries without `*`): `--filter` and `--filter=v` pass there although they abbreviate the denied `--filter-tags-file`. Every other abbreviation, `-filter`, and `--filter` on other paths are still refused. List an option only where that subcommand's `--help` shows it as its own option. That is what makes it sound: a CLI that expands abbreviations takes an exact match first (getopt_long, argparse), and one that doesn't never reads `--filter` as anything else. A `*` path isn't accepted, since a later subcommand under it may lack the option. An entry that abbreviates no denied or limited option is refused as needless |
| Values | the argument after a long value option written out in full (a global `value` one, or one in `valueFlags`) is its value, not an option. A value starting with one `-` (`--start -7d`) is joined to it, and `--start=-7d` runs. Every parser reads that form as the value, and a CLI that knows `--start` as bare refuses it, so a wrong `valueFlags` entry can't turn `-7d` into `-7 -d`. A value starting with `--` is refused, and so is one starting with `-` after a short global option (a number like `-5` passes). `-7d` anywhere else is read as options, so a denied `-d` in it is refused |
| Fixed | `--` and a lone `-` are refused; no argument names `command[0]` again; no option points the CLI at another config (`-c`, `--config`, `--config-file`, `-kubeconfig`, an abbreviation of `--config`) unless it is a declared global option |
| The command | fixed: no named `args`, placeholders or guards (a `{source:<id>}` script is fine); never git or a shell |
| Writes | only in a per-call temp folder (the call's cwd and `TMPDIR`, removed after the call) and the `writable` folders, under the runner's Seatbelt profile (`writeScopeRules` in `src/core/manifests/sandbox.ts`). A `writable` folder is refused at call time when it is the home, FUSHI's home, outside the home, or holds or sits in a never-writable place (`~/.ssh`, all of `~/Library`, …), as written or through a link. Linux can't enforce this, so the call is refused there |
| Output | `user-level` or `aggregate`; a passthrough call marks the session whatever its class (safeguards §4); recordings follow §4 above (a `user-level` tool records only its argument names) |

When the parse is unclear, the call is refused, with the reason the session reads. The argv that runs, and the audit row, are the checked one: a default added, a dash-led value joined.

## 4b. `writable` on typed tools

A typed tool (named `args`, no `passthrough`) may declare `writable` too, and **declaring it is recommended**:

```yaml
- name: acme_docs
  description: Read a page of the internal wiki.
  args:
    page: { type: string, maxLen: 200 }
  command: [/usr/local/bin/acme-wiki, read, "{page}"]
  timeoutMs: 30000
  cap: { bytes: 65536, lines: 400 }
  dataClass: docs
  profiles: [owner]
  hosts: [wiki.example-corp.test]
  writable: [~/.cache/acme-wiki]   # the CLI's own cache: the only place it writes, besides the call's temp folder
```

| | |
|---|---|
| Validation | the same as a passthrough tool's: 1 to 8 unique folders, each absolute or `~/`, no quotes, backslashes, control characters or `.`/`..` segments, never `~/` or `/`. At each call a folder is refused when it is the home, FUSHI's home, outside the home, a link or under a link, a folder on a PATH, or holds or sits in a never-writable place (`~/.ssh`, `~/Library/LaunchAgents`, …; under apps' preferences only a direct `<name>-nodejs` folder) |
| What runs | the runner's write scope, exactly as for a passthrough tool (`BuiltCall.writes`): the command writes only in a per-call temp folder (its cwd and `TMPDIR`, removed after the call) and the declared folders, never a `.git` or a bare `<name>.git` in them. Linux can't enforce this, so the call is refused there |
| Without it | the tool writes only its per-call temp folder (owner decision 2026-12-05): a CLI that keeps a cache, a token or an update check's state needs that folder declared. Before round 7 a tool without it kept the runner's default profile, writing anywhere but FUSHI's runtime home and a deny list |

## 4c. Enum arguments that take aliases

A pack's tool may take an enum (`region: [region-a, region-b, region-c]`) while people and alerts name something finer that maps to one value (a zone name such as `zone-a1`). When the mapping lives in a file of a registered repo, the argument can declare it, and the tool takes the alias directly:

```yaml
args:
  region:
    type: enum
    values: [region-a, region-b, region-c]
    description: The region to check.
    aliases:
      from: { repo: acme_app, path: mapping/acme_zones.yaml }   # a tracked YAML or JSON file
      each: "areas[].regions[]"    # where the entries are
      value: "id"                  # in an entry: its canonical value, one of `values`
      names: ["zones[]"]           # in an entry: its alias names (a string or a list of strings at each path)
      skip: [staging]              # optional: values the file has that this tool deliberately doesn't take
```

```yaml
# mapping/acme_zones.yaml in acme_app
areas:
  - regions:
      - { id: region-a, zones: [zone-a1, zone-a2] }
      - { id: region-b, zones: [zone-b1] }
      - { id: staging, zones: [zone-s1] }   # skipped: left out without a warning
```

Field paths are the service index's (knowledge.md §2.8): `.`-separated keys, `[]` after a key for every item of that list, and a path may open with `[]` alone when the file itself is a list (`each: "[]"`). `value` and `names` are read inside each entry; `names` takes up to 8 paths (`["zones[]", "retired.zone"]`).

| | |
|---|---|
| Resolution | at call time, a value that isn't one of `values` is looked up as an alias, without regard to case, and replaced by its canonical value before the tool runs: the argv, the `{if:}` guards, the audit row's `args` and a recording all see the canonical value. The values themselves also match in any case (`REGION-B` runs as `region-b`) |
| What the session hears | the result's note names each alias: ``region: `zone-b1` → `region-b` ``; the audit row keeps the pair under `aliased` |
| Unknown | refused as before, listing the values and saying aliases are taken: `must be one of: region-a, region-b, region-c, or a known alias of one from acme_app:mapping/acme_zones.yaml; "zone-zz" is neither` |
| Ambiguous | an alias that names two values (an alias that is spelled like another value counts) is a warning when the mapping is read, the owner told once per distinct set of warnings (across restarts, and whatever the commit: the record is `src/core/audit/once.ts`; a clean read clears it, so a return is told again), and a call that gives it is refused, naming both values |
| Never outside `values` | only entries whose canonical value is one of `values` count (the others are left out, with a warning), and the resolved value is checked against `values` again before anything runs. A default must be a value, not an alias |
| Skipped values | `skip` (optional, up to 50 unique entries of 1 to 200 characters, none of them one of `values`: the manifest is refused otherwise) lists values the file has that the tool deliberately doesn't take. Their entries are left out without a warning, and their names alias nothing (`zone-s1` is refused like any unknown); other outside values still warn. A `skip` entry no entry of the file has is only logged (`skip lists qa, which the file doesn't have`), never told to the owner. `skip` is part of the manifest, so its hash (recordings, `sessions.taint` pins) covers it |
| Read from | the tracked file at the repo's read commit (`refs/remotes/origin/<defaultBranch>` as last fetched, `src/core/knowledge/reporead.ts`), from git objects only: never the working tree, a local commit or uncommitted work; a link is followed once, inside the repo; at most 512 KiB |
| Freshness | the repo's read commit is looked up at most every 5 s, before an aliased tool's call, and on the daemon's knowledge tick (each minute and at start); when it moved, the file is read again and the tables rebuilt |
| Unavailable | a repo that isn't registered or not fetched yet, a file that isn't there at the commit, or one that doesn't parse: that argument's aliases are unavailable (its refusal says why), the owner hears once per reason until it reads again (kept across restarts, the commit left out of the reason's record), and the enum still takes its values |
| The session's schema | an aliased enum is offered as text, with a description listing the values "or a known alias of one from `<repo>:<path>`", and the tool's description says the argument takes aliases |

Code: `src/core/manifests/aliases.ts` (the table), `src/core/manifests/build.ts` (resolution), `src/core/knowledge/aliases.ts` (the index read from repos), `src/core/config/fieldpath.ts` (field paths).

## 4d. Expression arguments

Owner decision 2026-12-02. A metrics CLI may take a formula: `$name = …` lines of `q("<query>", "<window>", "<step>")` calls, reducers, numbers, arithmetic, comparisons and logic. A `pattern` can't hold that within 500 characters, and a `string` would let a steered session pass anything to the CLI. An `expression` argument declares the language, and fushid checks the text against it before the argv is built. The fields, an example and the list of refusals are in the [pack guide](../../guides/pack-authoring.md#expression-arguments).

| | |
|---|---|
| Parser | hand-written: a tokenizer (names, `$variables`, numbers, double-quoted strings without escapes, operators, parentheses, commas, line breaks and `;` between statements) and a recursive-descent parser with the usual precedence. It types what it reads: an expression or a string. A string goes only into a string parameter, directly or through a `$variable`, and meets that parameter's pattern there |
| Every string checked | a string variable no function argument uses is refused, as is one overwritten before use, so no string in the text reaches the CLI without meeting a pattern. Its length is checked first, against the parameter's `maxLen` (256 by default, or the named pattern argument's), so a pattern's regex never runs on more |
| What a string holds | printable ASCII by default, never `$`, `\` or `"`. An evaluator may expand `$name` as text even inside a string, so `$a = q(" + evil(1) + ")` then `q("x$a")` would call a function outside the allowlist: `$` is the language's sigil, never string content. Other characters only with `strings: unicode`, and then never a control, format (bidi, tags), surrogate, private-use or unassigned one, each checked by code point: a CLI may drop or rewrite lines holding other scripts, and with the `u` flag a case-insensitive `[a-z]` matches `ſ` and the Kelvin sign |
| The argv | the canonical text of what was parsed, not the session's: one statement per line, single spaces around binary operators and between two unary ones (`- -1`, never `--1`). A real evaluator refused `;` between statements (HTTP 400), so line breaks are what it gets; and nothing the tokenizer skipped (other whitespace, line-ending styles) can reach the CLI. The canonical text checks to itself |
| Textual expansion | an evaluator may expand `$a` into its right-hand side's text, so `$a = x + 1` then `$a * 2` would read `x + 1 * 2`. The canonical text puts a compound right-hand side in parentheses (`$a = (x + 1)`), and keeps parentheses the session put around a whole one; the right-hand side counts as one level of `maxDepth` either way, so the canonical text checks to itself. A test evaluates random programs both ways, by value and by expansion, and gets the same numbers |
| Numbers | a leading `0` before a digit is refused: an evaluator with Go's number syntax reads `010` as octal |
| Errors | `at line L, column C: …`, naming the token: the session fixes the text and calls again |
| `patternOf` | a string parameter can take the regex and `maxLen` of a pattern argument, of its own tool or of another tool in the same `tools.yaml`. The file's parse replaces the reference with both, so the manifest hash (eval recordings, `sessions.taint` pins) covers what is enforced; a tool parsed on its own, outside a file, keeps the reference and refuses every call that would need it |
| Limits | `maxLength` is checked before anything else; `maxDepth` bounds the parser's recursion (calls, parentheses, unary operators); a chain of binary operators is a loop, not recursion. The check is linear in the text's length (a test times a 4 KB input, and 2 KB against 16 KB) besides the patterns' own regexes |
| Not touched | the tool's `dataClass`, taint and output shaping apply as for any typed tool |

Code: `src/core/manifests/expression.ts` (the tokenizer, parser and canonical text), `src/core/manifests/args.ts` (the schema), `src/core/manifests/schema.ts` (`patternOf` resolution), `test/expression-arg.test.ts` (accepts, refusals, a fuzz over token sequences, the timing check).

## 5. User-level data per chat

| | |
|---|---|
| On | the ACL's `userLevel: allowed` (`/fushi userlevel <chat> on|off`, or the toggle on an allowed group's card from `/fushi groups <n>`); automatically for a war room the alarm bot shared, while its incident topic is open or mitigated (the owner hears when it starts and ends) |
| Never | while the group has members from outside the company (`allowExternalMembers`, or the membership last seen) |
| Replies there | identifiers (user, conversation, device, message IDs) and lines from tool output pass; emails, phone numbers, secrets and code blocks are still blocked; each such reply is audited (`reply.user_level`, with what the normal checks would have blocked) |
| Tools | apart from this switch (owner decision 2026-12-18): a `user-level` tool listing `group` is offered to the group session of every allowed group without outside members, and refused at call time once the chat stops qualifying; replies there still follow this switch. A `user-level` tool never goes to coding sessions |

## 6. Updates

| Step | |
|---|---|
| Check | hourly tick; each source in the persona config's `skills.sources` (a git URL or local repo path, and the branch it follows) is fetched every `checkEveryHours` (24) into fushid's mirror |
| Card | when the head moved past the pin and the change touches what you use from the source (§6b): the skills that changed (new, removed), the scripts that changed and the typed tools they back, what of yours it touches, risk flags (owner-session skills, typed-tool scripts, shared code outside skill folders, coding skills), the diff stat and the `git diff` command on the mirror; [Pin] [Not now]. One card per head; a newer head supersedes a waiting card. A change that touches none of it is skipped quietly: no card |
| Pin | writes the snapshot, dry-validates the packs with it (every tool that uses the source still loads and every `{source:}` path resolves), then writes the lock; refused otherwise, with the reason on the card |
| Rollback | `/fushi skills pin <source> <commit>`: any commit the mirror has; old snapshots are kept |
| CLIs on PATH | each manifest program's path, sha256 and version (its probe, `--version` or the pack's `versionArgs`, in the runner's sandbox with no network; a number named by `version` or a `v` is preferred, an IPv4 address or a clock time never taken over another, or the pack's `versionPattern`) are recorded at load, hourly and at `fushi doctor`; when the hash or version changes, the owner is told once, naming the tools that run it, and `fushi doctor` warns for 7 days; a version outside a pack's `expect` range is a doctor warning; an interpreter running a pinned source script isn't tracked for that tool; nothing is blocked ([pack guide](../../guides/pack-authoring.md#programs-and-their-versions)) |
| Showing it | `/fushi skills` (DM) and `fushi skills` (`daemon.skills`): per kind, each skill with `source@commit` (or a pack, or the repo's own), how many more are available but off, the sources (with a skipped head: `upstream at 8a7b6c5d4e3f (21 commits, none touching your skills; …)`) and the updates waiting |

## 6a. Managing the lock from the DM and the terminal

The owner's DM and the terminal take the same verbs. At the terminal they go through the console protocol (`skills.available`, `skills.show`, `skills.enable`, `skills.disable`; [protocol reference](../../protocol/v1.md)), so only the owner can run them. Groups and sessions can't run them.

```
/fushi skills                                   what each session kind gets, plus how many more are available but off
/fushi skills available [<source>]              every skill you could enable, on or off per kind, with its description
/fushi skills enable  <kind> <source>:<skill>   kind: owner or coding/<repo>
/fushi skills disable <kind> <source>:<skill>
/fushi skills show <source>:<skill>             its SKILL.md at the pinned commit, read-only
```

| | |
|---|---|
| Names | as the lock reads them: `<source>:<skill>` is a pinned source's skill. A bare name is a loaded pack's skill for `owner`, or the repo's own (its `skillsDir`, read at each session's base commit) for `coding/<repo>`. A bare name that no pack or repo has is the one pinned source that has it, written into the lock as `<source>:<skill>`; two sources with it make it ambiguous. `disable` also takes the bare name of any entry in that kind's list |
| `available` | each pinned source's snapshot, the loaded packs' skills and each coding repo's own skills (at its read commit: the default branch as last fetched), every skill marked `on: <kinds>` or `off`, with its SKILL.md `description` cut at 100 characters. With `<source>`, that source only, and a line on what its update cards watch (§6b). A long list comes in several messages |
| `enable`, `disable` | fushid writes `lock.yaml`: first a backup of the file as it was beside it (`lock.yaml.pre-skills-<time>.bak`, the newest ten kept), then the YAML edited in place (comments and order kept), checked against the lock's schema, written atomically; an audit row `skills.enable` or `skills.disable` with the kind, the entry, its source and commit, and the backup's name. Without a lock file the owner's default (the packs' skills) is written out whole, so a new pack's skill then needs enabling too |
| Live | the lock is read live, so new sessions get the change. Running ones keep the skills they started with: the reply says so, and `/fushi new` in the DM closes a conversation still running with the old set, so the next message starts one with the new set. A coding session keeps its skills to its end |
| Refused | each with one line, nothing written: kind `group` (groups never get skills); an unknown kind, or a repo that isn't a coding repo in repos.yaml; a skill not at the source's pinned commit (pointing to `available`); a source that isn't in the persona config, or isn't pinned yet; an ambiguous bare name; a name the kind already has from elsewhere (two skills of one name can't both load). Refusals are audited too |
| Already | enabling a skill that's on, or disabling one that's off, says so and writes nothing (no backup, no audit row) |
| `show` | the SKILL.md where the lock would read it (a source's snapshot at its pin, a pack's folder, a repo's own at its read commit), cut at 3000 characters at a line end, with the snapshot file's path (or the `git show` for a repo's own) to read the rest. It enables nothing |

`/fushi skills pin` and `/fushi skills check` stay in the DM.

## 6c. Through FUSHI (owner decision 2026-12-02)

The owner can also ask FUSHI in the DM ("turn off the team's metrics skills"). An owner DM session has two tools for it, on the same code as the commands above:

| Tool | What it does |
|---|---|
| `skills_list` | read-only: `status`, `available [source]` or `show <skill>`, exactly what `/fushi skills` answers (a source's failed check shows as `(failed)`, without git's error), cut at 12,000 characters |
| `skills_request` | `enable` or `disable` up to 8 skills for one kind (`owner` or `coding/<repo>`), behind a card; or `check [source]`, once a turn, which looks for an update as the scheduled check does (a head touching none of the watched paths is skipped, never forced) and whose card's Pin is the tap |

- **Refused before any card,** each with one line (audited `guard.refused` or `guard.request`):
  - a turn that isn't the owner's own message in the DM: an alert, someone else's message, a scheduled run (job runs aren't offered either tool);
  - a session that read outside content: skills change only from a clean conversation, so the reply says to send `/fushi new` and ask again;
  - an action other than enable, disable or check;
  - what `enable` and `disable` would refuse (an unknown kind or skill, kind `group`, a name clash), a request with nothing to change, more than 8;
  - one skill named twice by any of its names (`beta` and `team:beta`), or two skills of one name (`aaa:dup` and `bbb:dup`), which can't both load.
- **The card** names each skill, where it resolved (`<source> at <commit> (<folder>)`, a pack, the repo's own) and that skill's own description; what's already so; that lock.yaml is backed up first; and what happens to running conversations. Approve is the action's own word (Enable, Disable).
- **What the tap runs is pinned:** the guard stores the card's text and the input fushid planned (each skill's lock entry and exactly where it resolved: a source's full pinned commit, a pack and skill name, a repo's own skill by its folder's content) with the approval, as a publish card's, listed as kind `skills_request`. On the tap exactly that input runs, once. fushid plans those entries again first: for an enable, if any now resolves elsewhere (the pin moved, a repo gained a skill of that name, the repo's skill itself changed; an unrelated fetch doesn't count), nothing is applied and the reply says to ask again. A disable only needs each entry still on the list.
- **Applied** through the same `enable`/`disable`, with the approval named as who did it (`skills.enable`/`skills.disable` with actor `owner (<approval>)`), plus one `skills.request` row from the session (`done`, `unchanged`, `refused`, or for a check `done`/`failed`). A replay of the approved call asks again. Decline or expiry changes nothing.
- **After an owner change,** the asking session's process restarts after its turn and resumes the conversation with the new set. Other conversations keep theirs until `/fushi new`.
- **Not here:** adding, removing or editing a skill source (`skills.sources` in config.yaml) stays the owner's own config change, because it brings new code onto the machine.

## 6b. Which updates get a card: `paths`

An update card for a source is offered only when the change from the pin to the branch's head touches a file under the source's watched paths, or a script a loaded pack's tool runs (`{source:<id>}/…`, §3). The snapshot still holds the whole tree.

| | |
|---|---|
| `paths` set | `skills.sources.<id>.paths` in the persona config: up to 50 path patterns in the repo (`skills/alert-rca`, `skills/querying-*`, `lib`). A pattern names a file or a folder (a file under it counts); `*` and `?` match within one name, `**` any number of folders. The pack scripts count as well, file by file |
| `paths` absent | the default: (1) the folder of every skill the lock enables from that source, in any kind, at the pin and at the head; (2) for each pack script, the folder of the skill it sits in (its own folder when it sits in none); (3) every top-level folder of the source that holds no skill and that their code imports. An import is a Python `import <folder>` or `from <folder>`, or a relative path that climbs to it (`../lib/`, `../../lib`), found in the files of (1) and (2) in the pin's snapshot; the folders found are read too, until nothing new turns up. Without the pin's snapshot to read, every such folder counts |
| Skipped | no card. The check records the head (`skill_checks.skipped`, registry migration 31: from, to, the commits and files between them) and audits `skills.check` with decision `skipped`. `/fushi skills` shows `upstream at <head> (N commits, none touching your skills; …)`. A card waiting for an older head goes, as with a newer card |
| Judged at each check | the rule reads the lock in force, so enabling a skill the change touches brings the card at the next check. A card waiting for the same head, sent before this rule, is judged again: superseded (its card says why) when it touches nothing you use |
| Forced | `/fushi skills check [<source>]` offers a card for the head whatever it touches; the card says it touches none of what you use, and the next check keeps it |

The import scan reads text only and is loose on purpose: a false match costs a card you didn't need, a miss costs one you did.

## 7. Persona files

```yaml
# personas/fushi/config.yaml
skills:
  sources:
    team_skills:
      git: "git@code.example:team/skills.git"
      ref: main
      paths: [skills/alert-rca, "skills/querying-*", lib]   # optional (§6b); absent: what the lock enables
# personas/fushi/lock.yaml (written by fushid on the owner's decision)
sources:
  team_skills: { commit: 3f9c2e1a0b4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f }
skills:
  owner: [knowledge, team_skills:alert-rca, team_skills:querying-metrics]
  coding/web: [lint, unit-test]
  group: []
# repos.yaml, per repo
skillsDir: skills
services: { files: "services/**/service.yaml", name: "resources[].name" }   # knowledge.md §2.8
knowledge: [{ path: knowledge/AGENTS.md, class: group-safe }]              # knowledge.md §2.8
```

A pack's knowledge doc may reference a registered repo's files instead of copying them (`from: {repo, paths}`, [knowledge](knowledge.md) §2.3 and §2.8): its body is read from the repo at the commit FUSHI reads code at, and the owner gets one card when a referenced file changes.

Without a lock file the owner gets the loaded packs' skills and nothing else.

## 8. Live checks still to do

1. A logged-in session: the model is offered exactly the lock's skills, and a Skill call to an unlisted one is refused.
2. The first real Pin from a DM card, and a rollback.
3. A coding session on a repo with `skillsDir`: the repo's CLAUDE.md in the instructions, its hooks not run.
