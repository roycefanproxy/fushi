#!/bin/sh
# The goldens' guard (CI's lint job): a pull request that changes anything under test/golden/ fails unless
# it carries the `golden-update` label. The goldens pin today's behaviour (test/support/golden.ts); a change
# to them is a deliberate behaviour change, made with `pnpm golden:update` and reviewed as one.
#
#   tools/golden-guard.sh <base> [<head>]
#
# <base>: the commit the PR is measured against (in CI the merge's first parent, HEAD^1: main's tip when
# the run started); <head> defaults to HEAD. GOLDEN_UPDATE=true says the PR has the label.
set -eu

[ $# -ge 1 ] || { echo "usage: tools/golden-guard.sh <base> [<head>]" >&2; exit 2; }
base=$1
head=${2:-HEAD}
changed=$(git diff --name-only --no-renames "$base" "$head" -- test/golden)
if [ -z "$changed" ]; then
  echo "golden guard: nothing under test/golden/ changed"
  exit 0
fi
printf '%s\n' "$changed" | sed 's/^/  changed: /'
if [ "${GOLDEN_UPDATE:-}" = "true" ]; then
  echo "golden guard: the PR has the golden-update label: a reviewed behaviour change"
  exit 0
fi
echo "::error::this PR changes test/golden/, which pins today's behaviour. If the change is deliberate, label the PR golden-update (a reviewed behaviour change); otherwise undo it. Regenerate with pnpm golden:update."
exit 1
