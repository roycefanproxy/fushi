# Agent guide — fushi

All FUSHI notes, docs and design live in this repo. Do not store FUSHI decisions in other repos' memory or in `~/.claude/plans`.

## Layout

| Path | What |
|---|---|
| `docs/design/design.html` | The design. **Source of truth.** Also published as a private artifact (the owner has its link) |
| `docs/design/design.md` | Markdown copy, regenerated from the HTML. Never edit it by hand |
| `docs/design/_plan-header.md`, `_plan-acl-admin.md` | Extra blocks merged into `design.md` |
| `docs/README.md` | The docs map. User docs: `quickstart.md`, `concepts.md`, `security-model.md`, `guides/pack-authoring.md` |
| `docs/reference/` | Generated references: `config.md` (`tools/gen-config-ref.ts`, from the config schemas' `.describe()`) and `cli.md` (`tools/gen-cli-ref.ts`, from `src/cli/help.ts`) |
| `docs/design-history/README.md` | An index of the walkthroughs (they stay in `docs/m0/walkthroughs/`) |
| `docs/explainers/` | Background pages (agent harness crash course) |
| `docs/notes/` | Working notes and research |
| `docs/internal/` | **Gitignored.** Deployment specifics for one installation: the organisation's platforms and CLIs, regions and compliance rules, the Lark app review, which in-house skills map to which tool manifests. Never move this content into tracked files |
| `tools/gen-protocol.ts` | Generates `docs/protocol/v1.md` and `protocol/v1.schema.json` from `protocol/v1.ts` |
| `tools/html2md.py` | Converts `design.html` to markdown (`python3 tools/html2md.py docs/design/design.html`) |
| `docs/m0/tasks.md` | M0 build order: tasks, acceptance criteria, what needs the owner |
| `protocol/` | Versioned console protocol: `v1.ts` (zod schemas, the source of truth, and inferred types), `ndjson.ts` (framing), `v1.schema.json` (generated JSON Schema) |
| `docs/protocol/` | Console protocol reference, `v1.md`, generated from `protocol/v1.ts` |
| `src/core/` | Generic core: `acl`, `adapter` (the chat adapter contract, intake, membership check, progress card, card tokens, the owner-card helper: an owner card's send, tap checks and final edit), `config`, `secrets`, `registry`, `audit`, `routing`, `sessions`, `manifests` (runner), `replychecks`, `approvals`, `topics`, `workspace`, `scheduler`, `knowledge` (the library, the knowledge tools, privileged-read marks), `packs` (loading packs at start, skill links, the packs' policy), `protocol` (server), `commands` (the owner's `/fushi` commands, T18), `people` (the owner's people notes), `metrics` (usage metrics and the weekly report, T19), `writers` (the clean writers: fresh writer sessions fushid starts for one job, from the owner's own words; their profiles, inputs and runner), `evals` (the eval suite, T17: case schema and store, the live Recorder, the save card; the Matcher, the Replay, the Recording runtime, the code checks and the judge, runs, reports, spot checks, lint and fill), `util` (shared small helpers: serial queues, repeating timers, atomic file writes, time and path forms) |
| `src/adapters/` | Chat adapters: `lark`, `fake` (tests), `replay` (an eval replay's chat: the fake platform, every send captured) |
| `src/daemon/` | `fushid` entry point |
| `src/cli/` | `fushi` command |
| `packs/git/` | Generic git pack (tool manifests only) |
| `packs/knowledge/` | Generic knowledge pack: the one thin knowledge skill (docs come in other packs) |
| `packs/example/` | A minimal example pack to copy (not bundled): one typed tool beside one skill, one knowledge doc, an empty policy |
| `test/` | `node:test` tests, including fast-check property tests |

## Commands

Node 26 LTS, pinned in `.node-version` / `.nvmrc` and `engines` (engine-strict). pnpm, pinned in `packageManager`. **No mise and no corepack in this project.**

| Purpose | Command |
|---|---|
| Install | `pnpm install` (lockfile `pnpm-lock.yaml` is committed) |
| Typecheck | `pnpm typecheck` |
| Test (local) | `pnpm test:affected` (the tests a change can affect; `--list` prints the selection, `--base <ref>` overrides the base) |
| Test some files | `pnpm test:files test/a.test.ts test/b.test.ts` (for specific files; uses the same temp-folder wrapper: a fresh `$TMPDIR`, removed afterwards) |
| Test (PR CI) | `pnpm test` (full suite: `node --test` on `.ts` files directly and fast-check property tests — runs in PR CI; do not run locally, it takes a long time on macOS) |
| Lint | `pnpm lint` |
| Format | `pnpm format` |
| Build | `pnpm build` (outputs to `dist/`) |
| Goldens | `pnpm golden:update` (rewrites `test/golden/`: `UPDATE_GOLDEN=1` over `test/golden-*.test.ts`) |
| Protocol reference | `pnpm gen:protocol` (regenerates `docs/protocol/v1.md` and `protocol/v1.schema.json`; a test fails when they are stale) |
| Config and CLI references | `pnpm gen:config-ref` (`docs/reference/config.md`), `pnpm gen:cli-ref` (`docs/reference/cli.md`); `test/reference-docs.test.ts` fails when either is stale, or a config field has no `.describe()` |
| Public-vocabulary guard | `pnpm vocab:check` (local only: scans the tree and this branch's commit messages for the terms in an untracked list, `FUSHI_PRIVATE_VOCAB_FILE` or `~/.config/fushi/private-vocab.txt`; skips without it) |

Before pushing, run `pnpm typecheck`, `pnpm lint` and `pnpm test:affected` (or `pnpm test:files test/<file>.test.ts …` for specific files — never a bare `node --test`: the tests make temp folders and leave them, and only the wrapper's fresh `$TMPDIR` takes them away), plus `pnpm test:mac` only if you touched code that `[mac]` tests cover. The full suite (`pnpm test`) runs in PR CI; do not run it locally (it takes a long time on macOS).

`node --test` runs the files in parallel; a file can also run its own tests concurrently with a `concurrency` option on a `describe` (the deploy, release, coding-setup and evals-replay files do). Tests in such a describe must not share mutable state: each makes its own temp dir and world, nothing is reassigned in `beforeEach`, no fixed paths. A test that needs another's result stays in a sequential `describe`. `test/test-concurrency.test.ts` checks the `beforeEach` case. Opt a file in only if its tests wait (on spawned processes, I/O, real timers): concurrency inside one process doesn't speed up CPU-bound tests.

Private vocabulary stays out of this public tree in three layers, none of which names a term. (1) Locally, `core.hooksPath` is `~/.config/fushi/hooks`: hooks that scan a commit, then run any existing hooks you chain; `pnpm vocab:check` runs the same scan over the tree and the branch's commit messages. (2) In CI, the `vocab` job (required by `check`) scans a PR's added lines, each commit message, and the PR title and body against the Actions secret `PRIVATE_VOCAB`; it prints only a file and line, "commit message of <sha>" or "PR title"/"PR body", and fails if the secret is empty. Both layers run `tools/vocab-scan.ts`, so they can't drift. (3) Adding a term means updating both: the local list, `~/.config/fushi/private-vocab.txt`, and the secret, with `gh secret set PRIVATE_VOCAB < ~/.config/fushi/private-vocab.txt`.

Goldens (`test/golden/`, written by `test/golden-*.test.ts` through `test/support/golden.ts`) pin behaviour as it is on `main`: the manifest runner's and setup's Seatbelt profiles, and every profile's session options (sandbox, permissions, tools, hooks, env keys, model, and which rule sets of `src/core/sessions/prompt.ts` make up the system prompt, by name: never a hash of its text, so a wording change shows only in prompt.ts's diff, and `test/session-prompt.test.ts` pins each rule) over a fixed matrix. Paths, the user, ports and times are placeholders, unordered lists are sorted, so a golden is the same on every machine. A refactor proves it changed no behaviour by leaving them alone: CI's lint job (`tools/golden-guard.sh`) fails a PR whose diff touches `test/golden/` unless it carries the `golden-update` label. Use the label only for a deliberate behaviour change, reviewed as one: run `pnpm golden:update`, read the golden diff, say in the PR why each change is intended. Never regenerate goldens to make a failing refactor pass.

Two snapshots pin behaviour the same way, each with its own switch: `test/snapshots/owner-cards/` (`test/owner-card-flows.test.ts`: the flows of the safety cards, host access, write grants and approvals, each table by named columns so a new column changes nothing; `UPDATE_SNAPSHOTS=1`) and `test/fixtures/chat-tools-main.json` (`test/chat-tools-snapshot.test.ts`: every profile's chat tools, keyed by tool name; `UPDATE_TOOL_SNAPSHOT=1`). The other owner cards' flows are checked step by step by their features' own tests.

Supply-chain settings live in `pnpm-workspace.yaml`: dependency build scripts blocked (empty allowlist), releases younger than 7 days held back, engine-strict, exact versions. Prefer Node built-ins (`node:sqlite`, `node:test`, fetch, WebSocket) over adding packages.

Stub modules carry a one-line comment naming their task in `docs/m0/tasks.md`; update the task's status when you implement it.

## Changing the design

1. Edit `docs/design/design.html` as a whole: keep sections coherent, terms per the glossary, stage tags (M0 / M1 / External / Later) correct. History goes only in the decision log.
2. Render it headless at 1280px and 390px, light and dark, and look at every diagram and changed section before publishing.
3. Republish to the existing artifact URL (never a new URL).
4. Regenerate `docs/design/design.md`: `_plan-header.md`, then the converter output with `_plan-acl-admin.md` inserted before "### What enforces it [M0]".

## Changing the config files' schemas

Every field of `config.yaml`, `acl.yaml` and `repos.yaml` (`src/core/config/schema.ts`) gets a `.describe(...)`: user-facing text, generic, no task numbers (keep those in a `//` comment). Then run `pnpm gen:config-ref`; the regenerated `docs/reference/config.md` belongs to the same change. Docs links are checked by `test/docs-links.test.ts`.

## Changing the console protocol

Edit `protocol/v1.ts` (every field gets a `.describe(...)`, shared types a `.meta({ id })`), then run `pnpm gen:protocol`; the regenerated files belong to the same change. Never edit `docs/protocol/v1.md` or `protocol/v1.schema.json` by hand. Overview prose, examples and the list of unspecified points live in `tools/gen-protocol.ts`.

## Rules

- This repo holds the generic core, chat adapters and the generic pack only. Integrations arrive as packs (skills plus tool manifests); corporate in-house packs stay out of this repo, and internal endpoints, platform names and workflows stay out of tracked files (put deployment specifics in `docs/internal/`).
- Commit or push only when the owner asks.
- Every change reaches `main` through a pull request, squash-merged (the repo allows only squash merges; `main` has a linear history). Its title becomes the commit's subject, `<title> (#N)`, and the release notes' line, so write it as a commit subject. `tools/release.sh` checks that the squash commit has the files CI tested ([runbook](docs/runbook.md#release)).
