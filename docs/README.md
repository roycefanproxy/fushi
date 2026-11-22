# FUSHI docs

Start with the quickstart; come back here for the rest.

## Using FUSHI

| Page | What it's for |
|---|---|
| [Quickstart](quickstart.md) | From nothing to FUSHI's first reply in your DM, with `fushi init` |
| [Concepts](concepts.md) | The ideas FUSHI is built from: persona and owner, chats and sessions, profiles, packs, knowledge, memory, cards |
| [Security model](security-model.md) | How FUSHI keeps a manipulated model from doing harm, and what it trusts |
| [Runbook](runbook.md) | Running it day to day: setup, secrets, stopping, releases, upgrades, restores, logs, host kinds |

## Reference

| Page | What it's for |
|---|---|
| [Config reference](reference/config.md) | Every key of `config.yaml`, `acl.yaml` and `repos.yaml`, generated from the schemas |
| [`fushi` command reference](reference/cli.md) | Every `fushi` command and option, generated from its help |
| [Console protocol](protocol/v1.md) | The local socket protocol the `fushi` command speaks, generated from [`protocol/v1.ts`](../protocol/v1.ts) |

## Extending FUSHI

| Page | What it's for |
|---|---|
| [Writing a pack](guides/pack-authoring.md) | Tools, skills, knowledge and policy for your organisation's systems; [`packs/example`](../packs/example/) to copy |

## Design

| Page | What it's for |
|---|---|
| [Design](design/design.html) | The design, the source of truth ([markdown copy](design/design.md)) |
| [Genericity plan](design/genericity.md) | FUSHI as a generic project: the extension points, their contracts and the migration |
| [Design history](design-history/README.md) | An index of the walkthroughs: each feature's journeys, decisions and status |
| [Build order](m0/tasks.md) | M0's tasks, their acceptance criteria and status |
| [Agent harness crash course](explainers/agent-harness-crash-course.html) | Background on agent harnesses |

The reference pages are generated: change the schema or the help text, then run `pnpm gen:config-ref`, `pnpm gen:cli-ref` or `pnpm gen:protocol`. A test fails when one is stale, and another when a relative link in these docs doesn't resolve.
