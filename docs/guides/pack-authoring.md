# Writing a pack

A pack is how FUSHI learns about your organisation's systems: the tools it may run, the skills that tell an owner session how to use them, the curated docs it may cite, and the shapes of your alerts. A pack is data, never code: fushid reads its files and runs nothing from it. Everything it declares is checked when it loads, before a session sees it.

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
| `version` | a semantic version, `1.4.0` |
| `description` | one line, up to 500 characters |

**The format promise.** A FUSHI reads its own pack version and the one before it. Within a version, changes are additive: new optional files and fields, whose meaning never changes. A safety check may be added at any time and may refuse a pack that loaded before; the release notes say so.

## Loading

- **Where:** the bundled packs (`git`, `knowledge`) from the install; every other pack from `~/.fushi/packs/<name>/`, a copy you put there and reviewed.
- **Which:** only the packs listed in `config.yaml`'s [`packs`](../reference/config.md#configyaml), in that order. A folder that isn't listed doesn't load.
- **When:** at start, and again within about 15 s when a listed pack, the list or the lock changes. No restart.
- **A bad pack is refused as a whole:** fushid runs without it and tells you why. A bad knowledge doc is only left out, and the rest of the pack loads.
- **Nobody in a session writes a pack:** pack folders are write-denied in every sandbox.

`fushi status` lists the packs loaded and refused.

## Tools

A tool is a command the manifest runner runs for a session: an argv array, never a shell string, in an OS sandbox that reaches only the tool's `hosts` through fushid's proxy (none: no network). Sessions call it with typed arguments, checked before anything runs.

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
| `command` | the argv. `command[0]` is a literal program on `PATH` or an absolute path: never a shell or a wrapper that runs one (`sh`, `bash`, `env`, `xargs`, `sudo`, …), never a program inside a pack. `{arg}` fills part of one element, and an element ends with its last placeholder (`--service={service}`). `{arg:ago}` turns a duration into a time that long ago. `{if:arg=a\|b}` opens an element that is kept only for those values of an enum argument. `{source:<id>}/path` runs a script from a pinned skills source ([skills §3](../m0/walkthroughs/skills.md#3-tool-scripts-in-sources)) |
| `timeoutMs`, `cap` | the time limit (100 ms to 10 min) and the most output a session gets (`bytes`, `lines`) |
| `dataClass` | what the output is: `code`, `docs`, `aggregate` (counts, rates, no one's records) or `user-level` (people's records, raw log lines). It decides taint (below) and who may have the tool |
| `profiles` | which sessions get it: `owner`, `group`, `coding`. A `user-level` tool never goes to coding sessions, and goes to a group only where you allowed user-level data |
| `hosts` | [host patterns](../reference/config.md#host-patterns) the command may reach; default none. When the tool times out or fails with a network error, fushid tries the first few names and IPs here on port 443 and, if none answers, tells the session the network or a VPN may be down; `fushi doctor` checks them too. A wildcard names no one host to try, so declare the hosts the tool talks to by name |
| `risky` | `true`: every call waits for your tap on an approval card |
| `env` | variables the command needs beyond the basics, passed from fushid's environment by name; credential-looking ones are still stripped |
| `writable` | the tool's own data and cache folders, the only places besides a per-call temp folder it may write. Recommended for every typed tool ([skills §4b](../m0/walkthroughs/skills.md#4b-writable-on-typed-tools)) |
| `output` | shaping fushid applies to JSON output before the session sees it: `reduce: log_signatures` (log lines become counted signatures, never raw lines), `project` or `drop` (keep or remove paths), `jsonStart` ([skills §4](../m0/walkthroughs/skills.md#4-output-reducers)) |
| `okExitCodes`, `selectLines`, `fresh`, `window`, `replay` | exit codes that mean success (`[0, 1]` for grep); a line range from two int arguments; how fresh a repo's fetch must be; which arguments are the call's time window (for evals); how evals replay it, `live` (recorded) or `fixture` |
| `role` | `change_open_draft` or `change_status`: a code-host tool fushid runs itself for coding sessions' draft changes, with fixed arguments ([coding walkthrough](../m0/walkthroughs/coding.md)) |

Argument types:

| `type` | Fields | Takes |
|---|---|---|
| `string` | `maxLen`, `noNewlines` (default true) | free text |
| `pattern` | `regex` (matched whole), `maxLen` | text matching the regex |
| `int` | `min`, `max` | a whole number |
| `duration` | `max` (`24h`) | `30m`, `6h`, `7d` |
| `enum` | `values`, optional `aliases` | one of the values |
| `repo` | | a registered repo's ID; the command gets its read path |
| `commit` | | a full 40-character commit hash |

Every type also takes `description` and `optional`. An absent optional argument drops its whole argv element, or uses its `default`.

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

### Passthrough tools

A passthrough tool hands a credentialed CLI's read subcommands to owner sessions without giving their sandbox the CLI's hosts. It declares no `args`: the session passes an argv, which the runner checks against the declared global options, the `allow`ed subcommand paths and the `denyFlags` before it runs. A passthrough tool is for `owner` sessions only, `user-level` or `aggregate`, always write-scoped, and its output always marks the session. The rules, and how each is made sound against real option parsers, are in [skills §4a](../m0/walkthroughs/skills.md#4a-passthrough-tools).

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
