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

- Design, the source of truth: [`docs/design/design.html`](docs/design/design.html), with a markdown copy in [`docs/design/design.md`](docs/design/design.md).
- Genericity design (core plus extension points): [`docs/design/genericity.md`](docs/design/genericity.md).
- Running it: [`docs/runbook.md`](docs/runbook.md) covers install, secrets, stopping, releases, upgrades and restores.
- Journeys and decisions per feature: [`docs/m0/walkthroughs/`](docs/m0/walkthroughs/).
- Console protocol reference: [`docs/protocol/v1.md`](docs/protocol/v1.md), generated from [`protocol/v1.ts`](protocol/v1.ts).
- Background: [`docs/explainers/agent-harness-crash-course.html`](docs/explainers/agent-harness-crash-course.html).

## Requirements

- **macOS:** the LaunchAgent, Keychain secrets and the Seatbelt sandbox are macOS features. The test suite also runs on Linux; macOS-only tests are tagged `[mac]`.
- **Node 26 LTS** (`.node-version`) and **pnpm** (version in `package.json` → `packageManager`).
- **A Lark app** for the bot, and **Claude access** for the Agent SDK.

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
