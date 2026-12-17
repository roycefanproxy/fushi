#!/bin/bash
# Tags a release of this repo and pushes the tag (upgrade walkthrough docs/m0/walkthroughs/upgrade.md
# §2.1). Run at the terminal, from a dev checkout:
#
#   tools/release.sh <version>               # X.Y.Z, a leading v optional
#   tools/release.sh <version> --mac-local   # CI's mac job never got a runner: run the [mac] tests here
#   tools/release.sh <version> --local       # GitHub Actions runs no job at all: run CI's checks here
#
# 1. the version is semver, above every existing v* tag (local and on origin), and absent from both;
# 2. the branch is main, `git fetch origin`, HEAD = origin/main, `git status --porcelain` empty;
# 3. `node --version` matches .node-version;
# 4. CI passed on the PR that landed as HEAD (every change reaches main through a PR, and CI runs once,
#    there): HEAD is a PR's squash commit (PRs are squash-merged) or, as before that, its merge commit, and
#    `gh pr list --state merged --search HEAD` names the PR whose mergeCommit is HEAD (for a merge commit,
#    with HEAD's second parent as its head); that PR's latest CI run at its head (`gh run list`, up to 20
#    runs in no promised order: the newest startedAt, which a re-run's newest attempt sets, so an older run
#    re-run becomes the latest; the higher databaseId on a tie. A push that starts CI twice leaves a
#    cancelled duplicate, so far always the older run: 44921634673, cancelled, started 15:54:13, beside
#    44921636070, success, 15:54:14), then `gh api .../actions/runs/R`, is event pull_request, completed,
#    success, at the PR's head; and the merge it
#    tested (refs/pull/P/merge, named at the end of the run's title, `gh api .../commits/M`) is of the PR's
#    head onto HEAD's first parent, with HEAD's tree (`commit.tree.sha` against `git rev-parse HEAD^{tree}`),
#    so what CI tested is exactly what landed, by content; and the run's jobs
#    (`gh api .../actions/runs/R/jobs`) include a `mac` job, completed with success, so the [mac] tests ran
#    on macOS (a run from before that job refuses). Anything else refuses, naming which; an older base or a
#    tree that differs asks for the PR to be updated and tested again; a mac job that never got a runner
#    names --mac-local. The release runs no tests: the PR's CI ran each test once on these same files (the
#    full suite on Linux, the [mac] ones on macOS), and typecheck and lint;
#    with --mac-local, for when GitHub had no macOS runner for the mac job (and only then), the same checks
#    but for the mac job: the run need not be completed or have succeeded, but every job other than mac
#    must have completed with success (check, lint and the test shards among them), and the mac job must
#    never have got a runner: queued, waiting or pending, or cancelled before it started (the jobs API
#    gives such a job runner_id 0 or null, no runner_name and no steps; its started_at is set all the
#    same). A mac job that ran and failed, or was cancelled after it started, still refuses; one that
#    passed makes --mac-local unneeded, and the release goes on as without it. Then, on this Mac (uname
#    Darwin, checked first), `pnpm install --frozen-lockfile --offline` (else --prefer-offline) and
#    `pnpm test:mac` once, with the mac job's own checks: exit 0, `ℹ fail 0`, `ℹ skipped 0` (every [mac]
#    test ran) and more than 0 [mac] tests;
#    with --local, for when GitHub Actions can't start any job (the account's billing, say: the owner's call,
#    2026-11-28), and never with --mac-local: HEAD is a PR's commit as above, but no CI run is read. Instead, on
#    this Mac (uname Darwin, and the private vocabulary list, FUSHI_PRIVATE_VOCAB_FILE or
#    ~/.config/fushi/private-vocab.txt, both checked first: vocab:check skips without it, and --local never
#    lets it), HEAD is checked as CI checks a PR, in a fresh `git clone` of this checkout at HEAD (nothing
#    uncommitted, untracked or ignored reaches it): `pnpm install --frozen-lockfile --offline` (else
#    --prefer-offline), `pnpm exec node --version` = node's (the node the tests run under is the tag's),
#    `pnpm typecheck`, `pnpm lint`, `pnpm vocab:check` (exit 0, none failed, cancelled or skipped), `pnpm test`
#    without the [mac] tests (FUSHI_TEST_SKIP_PATTERN; the shards' rules, as check holds them: exit 0, fail,
#    cancelled and todo 0, passed + skipped = tests) and `pnpm test:mac` (the mac job's: those, none skipped,
#    more than 0 [mac] tests), so each [mac] test runs once, as in CI. A test file with a failed or cancelled
#    test (node's "test at <file>" list), in either suite, runs again alone, once (`pnpm test:files`, as its
#    suite ran it: without the [mac] tests, or for test:mac with its name pattern and FUSHI_LIVE_LAUNCHD=1),
#    never twice: the release goes on only if every such file passes then, and the tag and the output name
#    them. A property test that fast-check failed is never run again: its counterexample is a real bug, never
#    a flake, so its file, seed and path are printed and it refuses. A failing test that node places in a
#    file that isn't a test file (a shared test in test/support/) has none to run again, and refuses. Any
#    failure exits 1 at step "local", with no tag; the clone is removed and its logs kept, their path printed.
#    When all pass, both go;
#    then the GitHub repo gh releases to (`gh repo view`), for step 8;
# 5. the schema and floor from tools/schema.ts (no dependencies: nothing is installed), the release notes
#    (the tag message's line, then the titles of the PRs merged on main since the previous release tag, from
#    `git log --first-parent`: a squash commit's subject, a merge commit's body; each with its "#N" only when
#    this repo's PR #N is that commit),
#    then an annotated tag "ci run R (PR #P) · node X · schema S · floor F" (with --mac-local:
#    "ci run R (PR #P) · mac: local, N tests (CI runner unavailable) · node X · schema S · floor F"; with
#    --local: "ci: local (PR #P) · test P/T[, S skipped] · mac P/T[ · re-ran: <files> (<their counts>)[; …]] ·
#    node X · schema S · floor F", node --test's own counts of the full runs, and the notes' second line says
#    the release was checked locally because CI was unavailable; nothing names this machine or its user);
# 6. `git push origin <tag>`, the tag only. Any failure up to here: exit 1 naming the step, and no tag;
# 7. `gh release create <tag> --verify-tag --title <tag> --notes-file <notes> --prerelease`, the GitHub
#    Release of the pushed tag (--verify-tag: it never makes a tag), marked pre-release: FUSHI installs a
#    version only once its Release is published and not marked pre-release, so none installs it yet (a
#    FUSHI before v0.2.8 reads tags only, and could). If it fails, the tag stays (release tags can't be
#    moved or deleted): exit 1 at step "release", printing the command to run by hand, with the notes kept
#    in a file;
# 8. the install check: FUSHI's own download path against GitHub, `tools/github-release.ts get <tag> <dir>
#    --only <tag> --allow-prerelease <tag>` (this checkout's, which is the tag's code), with a throwaway
#    FUSHI_HOME (no registry, so no ledger) and, on a public repo, no token, as an install reads GitHub: the
#    scan (--only: of this tag alone, so about 5 API requests and the download whatever the number of tags,
#    out of the 60 an hour GitHub allows without a token), the tag's checks, the download, the archive's
#    check and the extraction. On a private repo (`gh repo view --json isPrivate`) anonymous reads get 404,
#    so the check runs with the token of `gh auth token` as FUSHI_GITHUB_TOKEN (never printed or logged), as
#    an install with `fushi secret set FUSHI_GITHUB_TOKEN` does. One line says which mode it ran in. Then the extracted paths must be
#    `git ls-tree -r --name-only <tag>`'s, no more and no fewer. Any failure leaves the Release a
#    pre-release: exit 1 at step "install-check", saying why and printing the command that publishes it
#    anyway. Except one: GitHub caches its answers without a token up to 60 s, so a check that doesn't see
#    the tag or its Release yet is run again every 15 s for up to 90 s, a line saying so each time;
# 9. `gh release edit <tag> --draft=false --prerelease=false --latest`: published, and installable. If it
#    fails: exit 1 at step "publish", printing that command.
#
# Overrides (tests): FUSHI_RELEASE_REPO (the repo to release; default the one this script lives in),
# FUSHI_RELEASE_BRANCH, FUSHI_NODE, FUSHI_GH, FUSHI_PNPM (--mac-local's and --local's), FUSHI_PRIVATE_VOCAB_FILE
# (--local's list), FUSHI_RELEASE_CHECK_WAIT and FUSHI_RELEASE_CHECK_FOR (step 8's
# retry: seconds between tries, default 15, and in all, default 90).
set -euo pipefail

usage() { echo "usage: tools/release.sh <version> [--mac-local | --local]" >&2; exit 2; }
version_arg=""
mac_local=""
local_ci=""
for a in "$@"; do
  case $a in
    --mac-local) mac_local=1 ;;
    --local) local_ci=1 ;;
    -*) usage ;;
    *) [ -z "$version_arg" ] || usage; version_arg=$a ;;
  esac
done
[ -n "$version_arg" ] || usage

here=$(cd "$(dirname "$0")/.." && pwd)
lib="$here/tools/release-lib.ts"
repo=${FUSHI_RELEASE_REPO:-$here}
branch=${FUSHI_RELEASE_BRANCH:-main}
pick() { for c in "$@"; do if [ -x "$c" ]; then echo "$c"; return; fi; done; command -v "$(basename "$1")" || true; }
node=${FUSHI_NODE:-$(pick /opt/homebrew/bin/node /usr/local/bin/node)}
gh=${FUSHI_GH:-$(pick /opt/homebrew/bin/gh /usr/local/bin/gh)}

say() { echo "release: $*"; }
fail() { echo "release: FAILED at $1: $2" >&2; exit 1; }
[ -n "$node" ] || fail "setup" "no node found (set FUSHI_NODE)"
[ -n "$gh" ] || fail "setup" "no gh found (set FUSHI_GH)"
[ -z "$mac_local" ] || [ -z "$local_ci" ] ||
  fail "setup" "--mac-local and --local don't go together: --local runs every check here, the [mac] tests among them"
if [ -n "$mac_local$local_ci" ]; then
  opt=${mac_local:+--mac-local}${local_ci:+--local}
  # The [mac] tests need macOS (its sandbox, sips): anywhere else they skip themselves, and that refuses.
  os=$(uname -s 2>/dev/null || true)
  [ "$os" = Darwin ] ||
    fail "setup" "$opt runs the [mac] tests on this machine, which must be macOS; uname says ${os:-nothing}"
  pnpm=${FUSHI_PNPM:-$(pick /opt/homebrew/bin/pnpm /usr/local/bin/pnpm)}
  [ -n "$pnpm" ] || fail "setup" "no pnpm found for $opt (set FUSHI_PNPM)"
fi
if [ -n "$local_ci" ]; then
  # pnpm vocab:check skips without the private list; --local never lets it.
  vocab=${FUSHI_PRIVATE_VOCAB_FILE:-$HOME/.config/fushi/private-vocab.txt}
  shown=$vocab
  case $vocab in "$HOME"/*) shown="~${vocab#"$HOME"}" ;; esac
  [ -s "$vocab" ] ||
    fail "setup" "--local runs pnpm vocab:check, which needs the private vocabulary list: there is none at $shown (set FUSHI_PRIVATE_VOCAB_FILE), and it is never skipped"
fi
cd "$repo"

work=$(mktemp -d "${TMPDIR:-/tmp}/fushi-release.XXXXXX")
# With --local, $local_dir (step 4): removed, or, when its checks failed ($local_keep), all but its logs.
local_dir=""
local_keep=""
cleanup() {
  rm -rf "$work"
  [ -n "$local_dir" ] || return 0
  if [ -n "$local_keep" ]; then rm -rf "$local_dir/clone"; else rm -rf "$local_dir"; fi
}
trap cleanup EXIT

# 1. The version.
git ls-remote --tags origin 'v*' >"$work/remote-tags" || fail "version" "can't list the tags on origin"
git tag -l 'v*' >"$work/local-tags"
rc=0
ver_out=$("$node" "$lib" check-version "$version_arg" "$work/local-tags" "$work/remote-tags") || rc=$?
[ "$rc" -eq 0 ] || fail "version" "${ver_out:-version check failed}"
{ IFS= read -r version || true; IFS= read -r tag || true; IFS= read -r newest || true; } <<<"$ver_out"

# 2. The tree.
cur=$(git symbolic-ref --short -q HEAD || true)
[ "$cur" = "$branch" ] || fail "tree" "the branch is ${cur:-a detached HEAD}, not $branch"
git fetch -q origin || fail "tree" "git fetch origin failed"
head=$(git rev-parse HEAD)
upstream=$(git rev-parse --verify --quiet "refs/remotes/origin/$branch") || fail "tree" "no origin/$branch"
[ "$head" = "$upstream" ] || fail "tree" "HEAD ${head:0:12} isn't origin/$branch ${upstream:0:12}"
[ -z "$(git status --porcelain)" ] || fail "tree" "the working tree isn't clean (git status --porcelain)"

# 3. Node.
node_version=$("$node" --version) || fail "node" "$node --version failed"
node_version=${node_version#v}
[ -f .node-version ] || fail "node" "no .node-version"
want=$(tr -d '[:space:]' <.node-version)
want=${want#v}
[ "$node_version" = "$want" ] || fail "node" "node is $node_version, .node-version says $want"

# 4. CI, on the PR that landed as HEAD.
# HEAD is a PR's squash commit (one parent, the base) or, as before squash merges, its merge commit (two:
# the base, then the PR's head). Either way gh names the PR whose mergeCommit is HEAD.
not_pr="HEAD ${head:0:12} isn't the commit of a PR merged into $branch: every change reaches main through a PR"
parents=$(git rev-list --parents -n 1 "$head")
read -r _ base second extra <<<"$parents"
[ -n "${base:-}" ] && [ -z "${extra:-}" ] || fail "ci" "$not_pr"
pr_json=$("$gh" pr list --state merged --base "$branch" --search "$head" --json number,headRefOid,mergeCommit) ||
  fail "ci" "gh pr list failed (is gh logged in?)"
rc=0
pr_out=$(printf '%s' "$pr_json" | "$node" "$lib" match-pr "$head" "$branch" "$parents") || rc=$?
[ "$rc" -eq 0 ] || fail "ci" "${pr_out:-match-pr failed}"
{ IFS= read -r pr_number || true; IFS= read -r pr_head || true; IFS= read -r base || true; IFS= read -r shape || true; } <<<"$pr_out"

# With --local, GitHub Actions can't run (it starts no job), so instead of the PR's CI run this commit is checked
# here, now, as CI would: in a fresh clone of HEAD (not this checkout, so nothing uncommitted, untracked or
# ignored reaches it), the install, typecheck, lint, the private-vocabulary check, the full suite without the
# [mac] tests and then the [mac] tests (each [mac] test once, as CI runs it on macOS only), each held to the
# rules of the CI job that runs it. A test file with a failed or cancelled test, in the full suite or the [mac]
# tests, runs again alone, once: the release goes on only if every such file passes then, and the tag names
# them. A failed property test (a fast-check counterexample) is never run again: it refuses, with its seed and
# path. The logs are in $local_dir, the clone in $local_dir/clone; both go when the checks pass, and only the
# clone when they fail (the logs stay, their path printed).
if [ -n "$local_ci" ]; then
  say "PR #$pr_number landed as HEAD ${head:0:12}; --local: checking it here, as CI would, instead of its CI run"
  local_dir=$(mktemp -d "${TMPDIR:-/tmp}/fushi-release-local.XXXXXX")
  clone="$local_dir/clone"
  local_fail() {
    local_keep=1
    echo "release: --local: the logs are kept in $local_dir" >&2
    fail "local" "$1"
  }
  # in_clone <log> <command…>: runs it in the clone, its output to $local_dir/<log>.log, its exit code in $code.
  # A step that prints nothing for $quiet_max seconds is hung (a test's child that never exits keeps node --test
  # waiting for its file forever): it is killed with everything under it, and the release fails. Every test has
  # at most 10 minutes, so 20 minutes of silence is never a slow run.
  quiet_max=${FUSHI_RELEASE_QUIET_MAX:-1200}
  kill_tree() {
    local c
    for c in $(pgrep -P "$1" || true); do kill_tree "$c"; done
    kill -KILL "$1" 2>/dev/null || true
  }
  in_clone() {
    local name=$1 log=$local_dir/$1.log pid size last="" quiet=0
    shift
    code=0
    (cd "$clone" && "$@") >"$log" 2>&1 &
    pid=$!
    while kill -0 "$pid" 2>/dev/null; do
      sleep 1
      size=$(wc -c <"$log" 2>/dev/null || echo 0)
      if [ "$size" != "$last" ]; then
        last=$size
        quiet=0
      else
        quiet=$((quiet + 1))
      fi
      if [ "$quiet" -ge "$quiet_max" ]; then
        kill_tree "$pid"
        wait "$pid" 2>/dev/null || true
        tail -n 20 "$log" >&2
        local_fail "$name printed nothing for ${quiet_max}s, so it's hung: killed it and everything under it"
      fi
    done
    wait "$pid" || code=$?
  }
  reran=""
  # suite <label> <kind> <command…>: runs a suite once, holds it to its kind's rules (eval-local-suite) and
  # sets $suite_tally. A failed or cancelled test's files run again once, alone, held to the rules of
  # rerun-<kind> (eval-local-rerun); they must all pass then, and go into $reran. A failed property test
  # refuses first: nothing runs again.
  suite() {
    local label=$1 kind=$2 out rc msg file again entry
    local files=()
    shift 2
    say "--local: $label"
    in_clone "$kind" "$@"
    rc=0
    out=$("$node" "$lib" eval-local-suite "$local_dir/$kind.log" "$code" "$label" "$kind" "$clone") || rc=$?
    if [ "$rc" -eq 0 ]; then
      { IFS= read -r suite_tally || true; IFS= read -r msg || true; } <<<"$out"
      say "$msg"
      return
    fi
    if [ "$rc" -ne 10 ]; then
      local_fail "${out:-$label failed}"
    fi
    {
      IFS= read -r suite_tally || true
      IFS= read -r msg || true
      while IFS= read -r file; do [ -n "$file" ] && files+=("$file"); done
    } <<<"$out"
    say "$msg"
    if [ "$kind" = mac ]; then
      in_clone rerun-mac env FUSHI_LIVE_LAUNCHD=1 "$pnpm" test:files '--test-name-pattern=\[mac\]' "${files[@]}"
    else
      in_clone rerun-test env -u FUSHI_LIVE_LAUNCHD "$pnpm" test:files '--test-skip-pattern=\[mac\]' "${files[@]}"
    fi
    rc=0
    out=$("$node" "$lib" eval-local-rerun "$local_dir/rerun-$kind.log" "$code" "$label" "$kind" "${files[@]}") || rc=$?
    [ "$rc" -eq 0 ] || local_fail "${out:-$label rerun failed}"
    { IFS= read -r again || true; IFS= read -r msg || true; IFS= read -r entry || true; } <<<"$out"
    say "$msg"
    reran="${reran:+$reran; }$entry"
  }

  say "--local: a fresh clone of ${head:0:12} in $local_dir"
  git clone -q --no-checkout "$PWD" "$clone" >"$local_dir/clone.log" 2>&1 &&
    git -C "$clone" checkout -q --detach "$head" >>"$local_dir/clone.log" 2>&1 ||
    { cat "$local_dir/clone.log" >&2; local_fail "git clone of this checkout at ${head:0:12} failed"; }
  [ "$(git -C "$clone" rev-parse HEAD)" = "$head" ] || local_fail "the clone isn't at HEAD ${head:0:12}"
  say "--local: pnpm install --frozen-lockfile --offline"
  in_clone install "$pnpm" install --frozen-lockfile --offline
  if [ "$code" -ne 0 ]; then
    say "--local: the offline install failed; pnpm install --frozen-lockfile --prefer-offline"
    in_clone install "$pnpm" install --frozen-lockfile --prefer-offline
    [ "$code" -eq 0 ] || {
      tail -n 20 "$local_dir/install.log" >&2
      local_fail "pnpm install --frozen-lockfile (--offline, then --prefer-offline) failed"
    }
  fi
  # The node the tests run under (pnpm's scripts find it on PATH) is the one the tag names.
  in_clone node "$pnpm" exec node --version
  clone_node=$(tr -d '[:space:]' <"$local_dir/node.log")
  [ "$code" -eq 0 ] && [ "$clone_node" = "v$node_version" ] ||
    local_fail "pnpm's scripts run node ${clone_node:-?}, not $node_version ($node): put that node first on PATH"
  for s in typecheck lint; do
    say "--local: pnpm $s"
    in_clone "$s" "$pnpm" "$s"
    [ "$code" -eq 0 ] || { tail -n 40 "$local_dir/$s.log" >&2; local_fail "pnpm $s exited $code"; }
  done
  # The list is there (checked at setup), so none of its tests may skip.
  say "--local: pnpm vocab:check"
  in_clone vocab env FUSHI_PRIVATE_VOCAB_FILE="$vocab" "$pnpm" vocab:check
  rc=0
  vocab_out=$("$node" "$lib" eval-local-vocab "$local_dir/vocab.log" "$code") || rc=$?
  [ "$rc" -eq 0 ] || local_fail "${vocab_out:-pnpm vocab:check failed}"
  # The full suite, as the shards run it between them: unsharded, with no JUnit report, and without the [mac]
  # tests (on this Mac it would run them all, then test:mac again), which test:mac runs next, the real
  # LaunchAgent test among them.
  suite "pnpm test" test env -u FUSHI_TEST_SHARD -u FUSHI_TEST_JUNIT -u FUSHI_LIVE_LAUNCHD \
    FUSHI_TEST_SKIP_PATTERN='\[mac\]' "$pnpm" test
  local_test=$suite_tally
  suite "pnpm test:mac" mac "$pnpm" test:mac
  local_note="$local_test · $suite_tally${reran:+ · re-ran: $reran}"
  say "--local: HEAD ${head:0:12} (PR #$pr_number) passed here: install, typecheck, lint, vocab:check, $local_note"
  rm -rf "$local_dir" || say "--local: couldn't remove all of $local_dir"
  local_dir=""
else
  # The latest run at the PR's head: gh promises no order, and a push that started CI twice leaves a cancelled
  # duplicate beside the run that counts. Newest startedAt first (a re-run's newest attempt sets it; createdAt
  # when gh has none), then the higher databaseId. The checks below apply to that run alone: still running is
  # still running, and a cancelled latest run is refused like any other ending.
  runs_json=$("$gh" run list --workflow CI --event pull_request --commit "$pr_head" --limit 20 \
    --json databaseId,startedAt,createdAt,attempt) || fail "ci" "gh run list failed (is gh logged in?)"
  rc=0
  run_pick=$(printf '%s' "$runs_json" | "$node" "$lib" pick-ci-run "$pr_number" "$pr_head") || rc=$?
  [ "$rc" -eq 0 ] || fail "ci" "${run_pick:-pick-ci-run failed}"
  { IFS= read -r ci_run || true; IFS= read -r _ || true; IFS= read -r _ || true; IFS= read -r ci_note || true; } <<<"$run_pick"
  [ -z "$ci_note" ] || say "$ci_note"

  run_json=$("$gh" api "repos/{owner}/{repo}/actions/runs/$ci_run") || fail "ci" "gh api for CI run $ci_run failed"
  rc=0
  run_meta=$(printf '%s' "$run_json" | "$node" "$lib" check-ci-run "$ci_run" "$pr_number" "$pr_head") || rc=$?
  [ "$rc" -eq 0 ] || fail "ci" "${run_meta:-check-ci-run failed}"
  { IFS= read -r ci_status || true; IFS= read -r ci_conclusion || true; IFS= read -r tested || true; } <<<"$run_meta"

  # What it tested is what landed, by content: the merge it checked out (refs/pull/P/merge, named at the end
  # of the run's title) has HEAD's first parent as base, the PR's head as second parent, and HEAD's tree.
  merge_json=$("$gh" api "repos/{owner}/{repo}/commits/$tested") || fail "ci" "gh api for commit ${tested:0:12} failed"
  head_tree=$(git rev-parse "$head^{tree}") || fail "ci" "git rev-parse HEAD^{tree} failed"
  rc=0
  merge_err=$(printf '%s' "$merge_json" | "$node" "$lib" check-tested-merge "$ci_run" "$pr_number" "$pr_head" "$base" "$head_tree" "$tested" "$shape") || rc=$?
  [ "$rc" -eq 0 ] || fail "ci" "${merge_err:-check-tested-merge failed}"

  # The run's jobs: the mac job and every other job (eval-ci-jobs in tools/release-lib.ts).
  jobs_json=$("$gh" api "repos/{owner}/{repo}/actions/runs/$ci_run/jobs") ||
    fail "ci" "gh api for CI run $ci_run's jobs failed"
  rc=0
  jobs_out=$(printf '%s' "$jobs_json" | "$node" "$lib" eval-ci-jobs "$ci_run" "$pr_number" "$base" "$ci_status" "$ci_conclusion" "${mac_local:+1}") || rc=$?
  [ "$rc" -eq 0 ] || fail "ci" "${jobs_out:-eval-ci-jobs failed}"
  {
    IFS= read -r run_mac_local || true
    while IFS= read -r msg; do [ -n "$msg" ] && say "$msg"; done
  } <<<"$jobs_out"
  [ "$run_mac_local" = 1 ] && mac_local=1 || mac_local=""
fi

# With --mac-local: the [mac] tests, once on this Mac, with the checks ci.yml's mac job makes. The
# dependencies first: from pnpm's store alone if it can, else fetching what the store lacks.
if [ -n "$mac_local" ]; then
  say "--mac-local: pnpm install --frozen-lockfile --offline"
  if ! "$pnpm" install --frozen-lockfile --offline >"$work/install.log" 2>&1; then
    say "--mac-local: the offline install failed; pnpm install --frozen-lockfile --prefer-offline"
    if ! "$pnpm" install --frozen-lockfile --prefer-offline >"$work/install.log" 2>&1; then
      tail -n 20 "$work/install.log" >&2
      fail "mac-local" "pnpm install --frozen-lockfile (--offline, then --prefer-offline) failed"
    fi
  fi
  out="$work/test-mac.log"
  code=0
  say "--mac-local: pnpm test:mac"
  "$pnpm" test:mac >"$out" 2>&1 || code=$?
  rc=0
  mac_out=$("$node" "$lib" eval-mac-local "$out" "$code") || rc=$?
  [ "$rc" -eq 0 ] || fail "mac-local" "${mac_out:-pnpm test:mac failed}"
  { IFS= read -r n_mac || true; IFS= read -r mac_msg || true; } <<<"$mac_out"
  say "$mac_msg"
fi

# The GitHub repo the Release goes to (gh's, from origin): the install check reads it as FUSHI does.
gh_repo_raw=$("$gh" repo view --json nameWithOwner --jq .nameWithOwner) || fail "repo" "gh repo view failed"
rc=0
gh_repo=$(printf '%s' "$gh_repo_raw" | "$node" "$lib" check-repo) || rc=$?
[ "$rc" -eq 0 ] || fail "repo" "${gh_repo:-gh repo view failed}"

# 5. Schema, floor, notes, tag.
schema_json=$("$node" tools/schema.ts) || fail "tag" "tools/schema.ts failed"
rc=0
if [ -n "$local_ci" ]; then
  message=$(printf '%s' "$schema_json" | "$node" "$lib" build-tag-message local "$pr_number" "$node_version" "$local_note") || rc=$?
elif [ -n "$mac_local" ]; then
  message=$(printf '%s' "$schema_json" | "$node" "$lib" build-tag-message mac-local "$pr_number" "$node_version" "$ci_run" "$n_mac") || rc=$?
else
  message=$(printf '%s' "$schema_json" | "$node" "$lib" build-tag-message ci "$pr_number" "$node_version" "$ci_run") || rc=$?
fi
[ "$rc" -eq 0 ] || fail "tag" "${message:-tools/schema.ts printed no schema and floor: $schema_json}"

# The notes: that line, then each PR merged on main since the previous release ($newest, from step 1),
# newest first (notes-plan and notes-build in tools/release-lib.ts).
range=$head
if [ -n "$newest" ]; then
  if ! git rev-parse -q --verify "refs/tags/$newest" >/dev/null; then
    git fetch -q origin "refs/tags/$newest:refs/tags/$newest" || fail "notes" "can't fetch $newest from origin"
  fi
  range="$newest..$head"
fi
notes="$work/notes.md"
git log --first-parent --format='%H%x1f%P%x1f%s%x1f%b%x1e' "$range" >"$work/log.txt" ||
  fail "notes" "git log $range failed"
: >"$work/pulls.tsv"
while IFS=$'\t' read -r number m needs_title; do
  [ -n "$number" ] || continue
  sha=$("$gh" api "repos/{owner}/{repo}/pulls/$number" --jq .merge_commit_sha 2>/dev/null || true)
  title=""
  if [ "$sha" = "$m" ] && [ "$needs_title" = 1 ]; then
    title=$("$gh" pr view "$number" --json title --jq .title 2>/dev/null || true)
  fi
  printf '%s\t%s\t%s\n' "$number" "$sha" "$title" >>"$work/pulls.tsv"
done < <("$node" "$lib" notes-plan "$work/log.txt")
"$node" "$lib" notes-build "$message" "${local_ci:+1}" "$newest" "$work/log.txt" "$work/pulls.tsv" >"$notes"

git tag -a "$tag" -m "$tag" -m "$message" || fail "tag" "git tag failed"
say "tagged $tag: $message"

# 6. Push the tag only.
if ! git push -q origin "refs/tags/$tag"; then
  git tag -d "$tag" >/dev/null 2>&1 || true
  fail "push" "git push origin $tag failed; the local tag is removed"
fi
say "pushed $tag"

# 7. The GitHub Release of the pushed tag, a pre-release until it is shown to install. The tag stays whatever
# happens from here: it can't be moved or deleted.
if ! "$gh" release create "$tag" --verify-tag --title "$tag" --notes-file "$notes" --prerelease; then
  kept=$(mktemp "${TMPDIR:-/tmp}/fushi-release-$tag-notes.XXXXXX") && cp "$notes" "$kept" ||
    { kept=""; cat "$notes" >&2; }
  echo "release: $tag is pushed and stays; create its GitHub Release by hand (this skips the install check):" >&2
  printf '  gh release create %s --verify-tag --title %s --notes-file %q --latest\n' "$tag" "$tag" "${kept:-<the notes above>}" >&2
  fail "release" "gh release create $tag failed"
fi
say "created $tag's GitHub Release as a pre-release"

# 8. The install check: the tag downloaded and unpacked by FUSHI's own code, as an upgrade does, then its
# files against the tag's tree.
publish="gh release edit $tag --draft=false --prerelease=false --latest"
check_failed() {
  echo "release: $tag is pushed and stays; its GitHub Release stays a pre-release, so FUSHI won't install it." >&2
  echo "release: once you're sure it installs, publish it by hand:" >&2
  echo "  $publish" >&2
  fail "install-check" "$1"
}
check_home="$work/check-home"
check_dir="$work/check-files"
# GitHub caches its answers to requests without a token (cache-control: public, max-age=60), so seconds
# after step 7 its release list (or tag list) can predate the new Release (or tag): only that refusal is
# retried, every $check_wait s, for up to $check_for s in all; any other failure fails at once.
check_wait=${FUSHI_RELEASE_CHECK_WAIT:-15}
check_for=${FUSHI_RELEASE_CHECK_FOR:-90}
rc=0
retries=$("$node" "$lib" check-install-timing "$check_wait" "$check_for") || rc=$?
[ "$rc" -eq 0 ] || check_failed "${retries:-invalid FUSHI_RELEASE_CHECK_WAIT/FOR}"
# Public repo: anonymous, as a token-less install reads it (with gh's token once if GitHub's anonymous rate limit
# is used up at this address). Private: anonymous reads get 404, so the check
# gets gh's token, held in a variable and exported only inside the check's subshell (never in an argument,
# the output or a log; tracing is off around it).
is_private=$("$gh" repo view --json isPrivate --jq .isPrivate) || check_failed "gh repo view --json isPrivate failed"
check_token=""
case $is_private in
  true)
    { set +x; } 2>/dev/null
    check_token=$("$gh" auth token 2>/dev/null) || check_token=""
    [ -n "$check_token" ] || check_failed "$gh_repo is private and gh auth token printed no token"
    say "install check: with a token (private repo)" ;;
  false) say "install check: anonymous (public repo)" ;;
  *) check_failed "gh repo view --json isPrivate printed '$is_private', not true or false" ;;
esac
git -c core.quotePath=false ls-tree -r --name-only "$tag" >"$work/tree-paths" ||
  check_failed "git ls-tree $tag failed"
while :; do
  rm -rf "$check_home" "$check_dir"
  check_out=$(
    if [ -n "$check_token" ]; then export FUSHI_GITHUB_TOKEN="$check_token"; else unset FUSHI_GITHUB_TOKEN; fi
    env -u FUSHI_PERSONA FUSHI_HOME="$check_home" FUSHI_GITHUB_REPO="$gh_repo" \
      FUSHI_DEPLOY_BRANCH="$branch" "$node" "$here/tools/github-release.ts" get "$tag" "$check_dir" \
      --only "$tag" --allow-prerelease "$tag" 2>"$work/check.log" | tail -n 1) || true
  rc=0
  check_eval=$(printf '%s' "$check_out" | "$node" "$lib" eval-install-check "$tag" "$retries" "$work/check.log" "$work/tree-paths" "$check_dir") || rc=$?
  if [ "$rc" -eq 0 ]; then
    { IFS= read -r check_sha || true; IFS= read -r check_bytes || true; IFS= read -r files || true; } <<<"$check_eval"
    break
  elif [ "$rc" -eq 10 ]; then
    unseen=$check_eval
    retries=$((retries - 1))
    say "GitHub doesn't show $unseen yet (its API answers are cached up to 60 s); checking again in $check_wait s"
    sleep "$check_wait"
  elif [ -z "$check_token" ] && [[ $check_eval == *"rate limit is used up"* ]]; then
    # A public repo's anonymous check shares GitHub's 60-an-hour limit with everyone behind this network
    # address (an office network's shared address uses it up). Check again, once, with gh's token: what the
    # check proves (the tag's Release downloads and installs as the tag's own files) doesn't depend on it.
    { set +x; } 2>/dev/null
    check_token=$("$gh" auth token 2>/dev/null) || check_token=""
    [ -n "$check_token" ] || check_failed "$check_eval, and gh auth token printed no token to check with"
    say "install check: GitHub's anonymous rate limit is used up at this network address; checking again with gh's token"
  else
    check_failed "${check_eval:-eval-install-check failed}"
  fi
done
say "install check passed: $tag from GitHub as an upgrade gets it ($check_bytes bytes, sha256 $check_sha), $files files, the tag's own"

# 9. Published: installable.
if ! "$gh" release edit "$tag" --draft=false --prerelease=false --latest; then
  echo "release: $tag passed its install check but stays a pre-release; publish it by hand:" >&2
  echo "  $publish" >&2
  fail "publish" "gh release edit $tag failed"
fi
say "published $tag on GitHub"
