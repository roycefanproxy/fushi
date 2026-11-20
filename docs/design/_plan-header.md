# FUSHI — design

Status: M0 built offline (tasks T1–T16, tested against fakes), with live checks under way; still to build: the in-house pack with the skills redesign, the agent-runtime boundary, the eval suite, usage metrics. Last updated 2026-11-15.
Visual copy with diagrams: [`design.html`](design.html). This doc and that page carry the same sections, terms and decisions; this doc adds a few operational details (ACL administration). FUSHI decisions live here and on that page.
Code repo: `~/github/fushi`. The repo holds the generic core, the chat adapters and the generic pack; a company's in-house pack lives in that company's private repo, and one installation's deployment notes live in `docs/internal/`, which is gitignored. Runtime state lives in `~/.fushi/` and never in a repo.
Background: [Agent Harness Crash Course](../explainers/agent-harness-crash-course.html).
Stages: [M0] built now, [M1] next, [External] when other people and platforms use it (after M1 proves useful), [Later] only when needed. Part A is the M0 build spec; Part B is the full target design.

| Name | What |
|---|---|
| `fushi` | The harness (the project) and its first persona, the FUSHI Lark bot |
| `fushid` | Gateway daemon, one per persona: the generic core (with the manifest runner) plus chat adapters and packs; holds the bot secret |
| `fushi` command | The owner's terminal client over the versioned console protocol |
| Pack | Tool manifests, knowledge docs and, for a company, its policy (data, not code) |

**Pitch:** a self-hosted agentic ChatOps gateway, Lark first — an AI teammate for coding, debugging and oncall, with policy enforced outside the model.

