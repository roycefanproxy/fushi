---
title: The example pack
owner: the pack's author
updated: 2026-11-22
class: group-safe
summary: What the example pack holds, and how to make a pack of your own from it.
---
The example pack shows each part of a pack once:

- `pack.yaml`: the pack's name, version and format (`schemaVersion: 1`).
- `skills/clock/SKILL.md`: a skill, the instructions an owner session reads when it needs the clock.
- `skills/clock/tools.yaml`: the typed tool beside it, `example_clock`, which runs `date` with no network.
- `knowledge/`: this doc and the index that links it.
- `policy.yaml`: empty; a pack's ID patterns, person patterns and alert shapes go there.

To make your own, copy the folder, rename the pack and its tool, and replace the clock with a command of
yours. Every tool name must be unique across the loaded packs.
