# fushi

A self-hosted agentic ChatOps gateway: an AI teammate for coding, debugging and oncall that lives in your work chat (Lark first), with policy enforced outside the model.

FUSHI runs on your own Mac as a background service (`fushid`). People talk to it in chat; it answers, runs tools and coding sessions through the Claude Agent SDK, and asks before anything risky. What it may read, run and say is decided by `fushid`'s code, not by the prompt: an allowlist per chat, a tool guard that fails closed, a sandbox for coding sessions, approval cards for risky actions, and checks on every reply before it is sent.

**Status:** M0, a single-owner installation in daily use. Built:
- the Lark adapter;
- routing and sessions;
- the tool guard and approval cards;
- coding sessions in FUSHI's own repo clones;
- the scheduler, knowledge and packs;
- the `fushi` command and the LaunchAgent;
- releases with `/fushi upgrade` from chat;
- an eval harness and usage metrics.

Multi-user features (tiers, colleague DMs, other platforms) are designed but not built. Progress and build order: [`docs/m0/tasks.md`](docs/m0/tasks.md).

## Docs

- **Start here:** the [quickstart](docs/quickstart.md), from nothing to a first reply with `fushi init`.
- Ideas and safety: [concepts](docs/concepts.md) and the [security model](docs/security-model.md).
- Running it: the [runbook](docs/runbook.md) covers install, secrets, stopping, releases, upgrades and restores.
- Reference: [config](docs/reference/config.md) (`config.yaml`, `acl.yaml`, `repos.yaml`, generated from the schemas), the [`fushi` command](docs/reference/cli.md) and the [console protocol](docs/protocol/v1.md) (generated from [`protocol/v1.ts`](protocol/v1.ts)).
- Extending it: [writing a pack](docs/guides/pack-authoring.md), with [`packs/example`](packs/example/) to copy.
- Design, the source of truth: [`docs/design/design.html`](docs/design/design.html), with a markdown copy in [`docs/design/design.md`](docs/design/design.md). The genericity plan (core plus extension points): [`docs/design/genericity.md`](docs/design/genericity.md). Journeys and decisions per feature: the [design history](docs/design-history/README.md), an index of [`docs/m0/walkthroughs/`](docs/m0/walkthroughs/).
- Background: [`docs/explainers/agent-harness-crash-course.html`](docs/explainers/agent-harness-crash-course.html).
- Every page: [`docs/README.md`](docs/README.md).

## Requirements

- **macOS:** the LaunchAgent and the Seatbelt sandbox are macOS features. Secrets live in an owner-only file, `~/.fushi/secrets/<persona>.env` (folder 0700, file 0600), set with `fushi secret set <NAME>`. The test suite also runs on Linux; macOS-only tests are tagged `[mac]`.
- **Node 26 LTS** (`.node-version`) and **pnpm** (version in `package.json` → `packageManager`).
- **git**, **a Lark app** for the bot, and **Claude access** for the Agent SDK (Claude Code, logged in to FUSHI's own folder). The [quickstart](docs/quickstart.md) walks through each.

## Build and test

```sh
pnpm install
pnpm typecheck
pnpm lint
pnpm test        # pnpm test:mac runs only the [mac] tests
pnpm build
```

Changes reach `main` through pull requests; CI runs the suite on each one (on Linux, and the `[mac]` tests on macOS). Releases are annotated `vX.Y.Z` tags cut by `tools/release.sh` (see the runbook).

## Licence

Apache License 2.0: see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

FUSHI depends on the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk), which is not open source: it is © Anthropic PBC, and its use is subject to Anthropic's terms. Each installation gets it from npm under those terms.

Security issues: see [`SECURITY.md`](SECURITY.md).
