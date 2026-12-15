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

semver='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
# 0 when version $1 is above version $2 (both X.Y.Z).
above() {
  local a b i
  IFS=. read -r -a a <<<"$1"
  IFS=. read -r -a b <<<"$2"
  for i in 0 1 2; do
    if ((10#${a[i]} > 10#${b[i]})); then return 0; fi
    if ((10#${a[i]} < 10#${b[i]})); then return 1; fi
  done
  return 1
}

# 1. The version.
version=${version_arg#v}
[[ $version =~ $semver ]] || fail "version" "$version_arg isn't semver X.Y.Z"
tag="v$version"
remote_tags=$(git ls-remote --tags origin 'v*') || fail "version" "can't list the tags on origin"
remote_tags=$(printf '%s\n' "$remote_tags" | sed -n 's|^[0-9a-f]*[[:space:]]*refs/tags/\([^^]*\)$|\1|p')
local_tags=$(git tag -l 'v*')
newest=""
while read -r t; do
  [ -n "$t" ] || continue
  [ "$t" = "$tag" ] && fail "version" "$tag already exists"
  v=${t#v}
  [[ $v =~ $semver ]] || continue
  if [ -z "$newest" ] || above "$v" "${newest#v}"; then newest=$t; fi
done < <(printf '%s\n%s\n' "$local_tags" "$remote_tags" | sort -u)
if [ -n "$newest" ] && ! above "$version" "${newest#v}"; then
  fail "version" "$tag isn't above the newest tag $newest"
fi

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
# Reads gh's JSON on stdin and prints the fields named in $FIELDS (dotted paths, "-" for a missing one) of
# its first element (an array) or of itself; with $MATCH (a path=value), of the first element that matches;
# with $ROOT (a dotted path), of what is there instead of the whole answer.
pickjson() {
  "$node" -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const at = (o, p) => p.split(".").reduce((v, k) => (v == null ? v : v[k]), o);
      let v = JSON.parse(s || "null");
      if (process.env.ROOT) v = at(v, process.env.ROOT);
      if (Array.isArray(v)) {
        const [path, want] = (process.env.MATCH || "").split("=");
        v = process.env.MATCH ? v.find((e) => String(at(e, path)) === want) : v[0];
      }
      if (v == null) return console.log("none");
      console.log(process.env.FIELDS.split(" ").map((f) => { const x = at(v, f); return x == null || x === "" ? "-" : String(x); }).join(" "));
    });'
}
# HEAD is a PR's squash commit (one parent, the base) or, as before squash merges, its merge commit (two:
# the base, then the PR's head). Either way gh names the PR whose mergeCommit is HEAD.
not_pr="HEAD ${head:0:12} isn't the commit of a PR merged into $branch: every change reaches main through a PR"
parents=$(git rev-list --parents -n 1 "$head")
read -r _ base second extra <<<"$parents"
[ -n "${base:-}" ] && [ -z "${extra:-}" ] || fail "ci" "$not_pr"
pr_json=$("$gh" pr list --state merged --base "$branch" --search "$head" --json number,headRefOid,mergeCommit) ||
  fail "ci" "gh pr list failed (is gh logged in?)"
pr=$(printf '%s' "$pr_json" | MATCH="mergeCommit.oid=$head" FIELDS="number headRefOid" pickjson) ||
  fail "ci" "can't read gh's answer: $pr_json"
read -r pr_number pr_headref <<<"$pr"
[ "$pr_number" != "none" ] || fail "ci" "$not_pr"
if [ -n "${second:-}" ]; then
  [ "$pr_headref" = "$second" ] ||
    fail "ci" "PR #$pr_number's head ${pr_headref:0:12} isn't HEAD's second parent ${second:0:12}: $not_pr"
  shape="merged commit"
else
  shape="squashed commit"
fi
pr_head=$pr_headref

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
  # tally <log> <kind>: the counts node --test printed last in $local_dir/<log>.log, into n_tests, n_pass,
  # n_fail, n_cancelled, n_skipped and n_todo, and n_files: the files none of whose tests match a
  # --test-name-pattern, which it counts as one passing test each ("✔ <file> (…ms)" at the top level). Then
  # $why: what breaks the rules of the CI job, but a failed or cancelled test (which a re-run may excuse). Every
  # kind: no todo, the counts add up, more than 0 tests. Kinds mac, rerun-mac and vocab: none skipped too. Kind
  # mac: more than 0 [mac] tests. Kind test is a shard's, as the check job holds it (skips allowed: the
  # FUSHI_LIVE_LAUNCHD test, which test:mac runs, say).
  tally() {
    local out=$local_dir/$1.log kind=$2 k v
    why=""
    for k in tests pass fail cancelled skipped todo; do
      v=$(sed -n "s/^ℹ $k \([0-9][0-9]*\)$/\1/p" "$out" | tail -n 1)
      [ -n "$v" ] || { why="has no 'ℹ $k N' line"; return; }
      printf -v "n_$k" '%s' "$v"
    done
    n_files=$(grep -c -E '^✔ [^ ]+\.test\.ts \([0-9.]+ms\)$' "$out" || true)
    if [ "$n_todo" -ne 0 ]; then
      why="has $n_todo todo tests, which CI refuses"
    elif [ $((n_pass + n_fail + n_cancelled + n_skipped)) -ne "$n_tests" ]; then
      why="has counts that don't add up: $n_pass passed, $n_fail failed, $n_cancelled cancelled, $n_skipped skipped of $n_tests"
    elif [ "$n_tests" -eq 0 ]; then
      why="ran no tests"
    elif [ "$kind" != test ] && [ "$kind" != rerun-test ] && [ "$n_skipped" -ne 0 ]; then
      grep -E '^ *﹣ ' "$out" >&2 || true
      why="skipped $n_skipped tests: every one must run here (no 'ℹ skipped 0')"
    elif [ "$kind" = mac ] && [ $((n_tests - n_files)) -le 0 ]; then
      why="ran 0 [mac] tests"
    fi
  }
  # The counts as the tag gives them: "test P/T[, S skipped]", or "mac P/T" of the [mac] tests alone.
  tallied() {
    if [[ $1 == *mac ]]; then
      echo "mac $((n_pass - n_files))/$((n_tests - n_files))"
    elif [ "$n_skipped" -eq 0 ]; then
      echo "test $n_pass/$n_tests"
    else
      echo "test $n_pass/$n_tests, $n_skipped skipped"
    fi
  }
  # The test files of the failed and cancelled tests, from the list node --test ends with ("test at
  # <file>:L:C"), one a line; "?<where>" for a place that isn't one of the clone's test files (a test shared from
  # test/support/, which node places there: there's no test file to run again).
  failing_files() {
    sed -n '/^✖ failing tests:$/,$ s/^test at \(.*\):[0-9][0-9]*:[0-9][0-9]*$/\1/p' "$1" |
      sed -e 's|^file://||' -e "s|^$clone/||" | LC_ALL=C sort -u |
      while read -r f; do
        if [[ $f == test/*.test.ts && $f != *..* ]] && [ -f "$clone/$f" ]; then echo "$f"; else echo "?$f"; fi
      done
  }
  # property_failures <log>: each property test fast-check failed, from node's failing-tests list, a line each:
  # "<test file>: seed <S>, path "<P>"" (fast-check's "Property failed after N tests", then its
  # "{ seed: S, path: "P", endOnFailure: true }" line, which replays the counterexample).
  property_failures() {
    sed -n '/^✖ failing tests:$/,$p' "$1" | awk -v clone="$clone/" '
      /^test at / {
        f = substr($0, 9); sub(/:[0-9]+:[0-9]+$/, "", f); sub(/^file:\/\//, "", f)
        if (index(f, clone) == 1) f = substr(f, length(clone) + 1)
        p = 0; next
      }
      /Property failed after/ { p = 1; next }
      p && /\{ seed: -?[0-9]+, path: "[^"]*"/ {
        seed = $0; sub(/^.*\{ seed: /, "", seed); sub(/,.*$/, "", seed)
        path = $0; sub(/^.*, path: "/, "", path); sub(/".*$/, "", path)
        print (f == "" ? "?" : f) ": seed " seed ", path \"" path "\""; p = 0
      }'
  }
  reran=""
  # suite <label> <kind> <command…>: runs a suite once, holds it to its kind's rules (tally) and sets
  # $suite_tally. A failed or cancelled test's files run again once, alone, held to the rules of rerun-<kind>;
  # they must all pass then, and go into $reran. A failed property test refuses first: nothing runs again.
  suite() {
    local label=$1 kind=$2 files props p list again
    shift 2
    say "--local: $label"
    in_clone "$kind" "$@"
    tally "$kind" "$kind"
    [ -z "$why" ] || { tail -n 40 "$local_dir/$kind.log" >&2; local_fail "$label $why"; }
    suite_tally=$(tallied "$kind")
    if [ $((n_fail + n_cancelled)) -eq 0 ]; then
      [ "$code" -eq 0 ] || { tail -n 40 "$local_dir/$kind.log" >&2; local_fail "$label exited $code, with no test failed"; }
      say "--local: $label passed: $suite_tally"
      return
    fi
    sed -n '/^✖ failing tests:$/,$p' "$local_dir/$kind.log" | head -n 60 >&2
    props=$(property_failures "$local_dir/$kind.log")
    if [ -n "$props" ]; then
      while IFS= read -r p; do echo "release: --local: $label: property test failed: $p" >&2; done <<<"$props"
      local_fail "$label: a property test failed (fast-check found a counterexample): a real bug, never a flake, so nothing is run again"
    fi
    files=$(failing_files "$local_dir/$kind.log")
    [ -n "$files" ] ||
      local_fail "$label: $n_fail failed and $n_cancelled cancelled, but node --test named no failing test's file"
    if grep -q '^?' <<<"$files"; then
      local_fail "$label: a failing test is at $(grep '^?' <<<"$files" | cut -c2- | paste -sd ' ' -), in no test file of its own: there's none to run again alone"
    fi
    list=$(paste -sd ' ' - <<<"$files")
    say "--local: $label: $n_fail failed and $n_cancelled cancelled ($suite_tally), in $list; running only those files again, once"
    # $list unquoted: test/…/*.test.ts paths of the clone's, none with a space (failing_files).
    if [ "$kind" = mac ]; then
      # shellcheck disable=SC2086
      in_clone rerun-mac env FUSHI_LIVE_LAUNCHD=1 "$pnpm" test:files '--test-name-pattern=\[mac\]' $list
    else
      # shellcheck disable=SC2086
      in_clone rerun-test env -u FUSHI_LIVE_LAUNCHD "$pnpm" test:files '--test-skip-pattern=\[mac\]' $list
    fi
    tally "rerun-$kind" "rerun-$kind"
    if [ -n "$why" ] || [ $((n_fail + n_cancelled)) -ne 0 ] || [ "$code" -ne 0 ]; then
      tail -n 40 "$local_dir/rerun-$kind.log" >&2
      [ -n "$why" ] || why="exited $code, $n_fail failed and $n_cancelled cancelled"
      local_fail "$label: run again, $list $why: it failed twice, so it isn't a flake"
    fi
    again=$(tallied "rerun-$kind")
    say "--local: $label: $list passed when run again ($again): a flake, which the tag records"
    reran="${reran:+$reran; }$list ($again)"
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
  tally vocab vocab
  if [ -z "$why" ] && { [ "$code" -ne 0 ] || [ $((n_fail + n_cancelled)) -ne 0 ]; }; then
    why="exited $code, $n_fail failed and $n_cancelled cancelled"
  fi
  [ -z "$why" ] || { tail -n 40 "$local_dir/vocab.log" >&2; local_fail "pnpm vocab:check $why"; }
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
  ci_run=$(printf '%s' "$runs_json" | "$node" -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const runs = JSON.parse(s || "null");
      if (!Array.isArray(runs)) throw new Error("not an array");
      const at = (r) => Date.parse(r.startedAt || r.createdAt || "") || 0;
      const latest = runs
        .filter((r) => Number(r?.databaseId) > 0)
        .sort((a, b) => at(b) - at(a) || Number(b.databaseId) - Number(a.databaseId))[0];
      console.log(latest ? `${latest.databaseId} ${latest.attempt || 1} ${runs.length}` : "none");
    });') || fail "ci" "can't read gh's answer: $runs_json"
  read -r ci_run ci_attempt ci_runs <<<"$ci_run"
  [ "$ci_run" != "none" ] || fail "ci" "PR #$pr_number has no CI run for its head ${pr_head:0:12}"
  [ "$ci_runs" = 1 ] ||
    say "PR #$pr_number's head has $ci_runs CI runs; the latest is run $ci_run (attempt $ci_attempt)"
  run_json=$("$gh" api "repos/{owner}/{repo}/actions/runs/$ci_run") || fail "ci" "gh api for CI run $ci_run failed"
  run=$(printf '%s' "$run_json" | FIELDS="event status conclusion head_sha" pickjson) ||
    fail "ci" "can't read gh's answer for CI run $ci_run"
  read -r ci_event ci_status ci_conclusion ci_head <<<"$run"
  [ "$ci_event" = "pull_request" ] || fail "ci" "CI run $ci_run (PR #$pr_number) is a $ci_event run, not pull_request"
  [ "$ci_head" = "$pr_head" ] ||
    fail "ci" "CI run $ci_run tested head ${ci_head:0:12}, not PR #$pr_number's head ${pr_head:0:12}"
  # What it tested is what landed, by content: the run's pull_requests[] is empty once the PR is merged, so
  # the base comes from the merge it checked out (refs/pull/P/merge, GITHUB_SHA, which ci.yml's run-name puts at
  # the end of the title). That merge's first parent must be HEAD's (the main the PR landed on), its second the
  # PR's head, and its tree HEAD's: a squash commit has no second parent to compare, but it has the same files
  # as the merge CI tested, or it isn't what CI tested.
  older="the PR's CI ran against an older main: update the PR and let CI run again"
  tested=$(printf '%s' "$run_json" | FIELDS="display_title" pickjson | sed -n 's/.* tested \([0-9a-f]\{40\}\)$/\1/p')
  [ -n "$tested" ] || fail "ci" "CI run $ci_run's title names no tested merge (a run from before run-name): $older"
  merge_json=$("$gh" api "repos/{owner}/{repo}/commits/$tested") || fail "ci" "gh api for commit ${tested:0:12} failed"
  parents=$(printf '%s' "$merge_json" | FIELDS="parents.0.sha parents.1.sha commit.tree.sha" pickjson) ||
    fail "ci" "can't read gh's answer for commit ${tested:0:12}"
  read -r tested_base tested_head tested_tree <<<"$parents"
  [ "$tested_head" = "$pr_head" ] ||
    fail "ci" "CI run $ci_run's merge ${tested:0:12} isn't of PR #$pr_number's head ${pr_head:0:12}"
  [ "$tested_base" = "$base" ] ||
    fail "ci" "$older (PR #$pr_number landed on base ${base:0:12} but CI tested on base ${tested_base:0:12}, in run $ci_run)"
  head_tree=$(git rev-parse "$head^{tree}") || fail "ci" "git rev-parse HEAD^{tree} failed"
  [ "$tested_tree" = "$head_tree" ] ||
    fail "ci" "the $shape's files aren't what CI tested (tree ${head_tree:0:12} landed vs ${tested_tree:0:12} tested, in run $ci_run's merge ${tested:0:12}): update the PR and let CI run again"

  # The run's jobs. The first line is the mac job: "none" (a run from before that job), or its kind, status and
  # conclusion ("-" for none), the kind one of passed (completed, success), unstarted (it never got a runner:
  # queued, waiting or pending, or cancelled before it started), running (in_progress), ran (it got a runner,
  # or ended some other way than success, cancelled-before-starting or skipped) and other. A job that never got
  # a runner has runner_id 0 or null, no runner_name and no steps; its started_at is no sign, as GitHub sets it
  # to the job's created_at even then (run 44336523301's mac job: cancelled after 15 min without a runner,
  # runner_id 0 and runner_name ""; then, re-run, queued with runner_id and runner_name null).
  # Each further line names a job other than mac that didn't complete with success, or one of check (the gate),
  # lint and a test shard that the run doesn't have: --mac-local excuses the mac job and no other.
  jobs_json=$("$gh" api "repos/{owner}/{repo}/actions/runs/$ci_run/jobs") ||
    fail "ci" "gh api for CI run $ci_run's jobs failed"
  jobs=$(printf '%s' "$jobs_json" | "$node" -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const jobs = (JSON.parse(s || "null") || {}).jobs;
      if (!Array.isArray(jobs)) throw new Error("no jobs[]");
      const state = (j) => `${j.status || "-"} ${j.conclusion || "-"}`;
      const mac = jobs.find((j) => j.name === "mac");
      if (!mac) console.log("none");
      else {
        const runnerless = !(Number(mac.runner_id) > 0) && !mac.runner_name && !(mac.steps || []).length;
        const kind =
          mac.status === "completed" && mac.conclusion === "success" ? "passed"
          : runnerless && ["queued", "waiting", "pending"].includes(mac.status) && !mac.conclusion ? "unstarted"
          : runnerless && mac.status === "completed" && mac.conclusion === "cancelled" ? "unstarted"
          : mac.status === "in_progress" ? "running"
          : mac.status === "completed" && mac.conclusion !== "skipped" ? "ran"
          : "other";
        console.log(`${kind} ${state(mac)}`);
      }
      for (const j of jobs) {
        if (j.name === "mac" || (j.status === "completed" && j.conclusion === "success")) continue;
        console.log(`its ${j.name} job is ${state(j).replace(" ", ", ")}, not completed, success`);
      }
      if (!jobs.some((j) => j.name === "check")) console.log("it has no check job");
      if (!jobs.some((j) => j.name === "lint")) console.log("it has no lint job");
      if (!jobs.some((j) => /^test \(\d+\/\d+\)$/.test(j.name))) console.log("it has no test shard job");
    });') || fail "ci" "can't read gh's answer for CI run $ci_run's jobs"
  read -r mac_kind mac_state <<<"$(printf '%s\n' "$jobs" | head -n 1)"
  mac_state=${mac_state/ /, }
  others=$(printf '%s\n' "$jobs" | sed 1d)
  no_mac="CI run $ci_run (PR #$pr_number) has no mac job: the [mac] tests didn't run (a run from before ci.yml's mac job); update the PR and let CI run again"
  no_runner="CI's mac job never got a runner (GitHub macOS capacity); re-run it, or use --mac-local to run the [mac] tests here"
  if [ -n "$mac_local" ]; then
    case $mac_kind in
      none) fail "ci" "$no_mac" ;;
      passed)
        say "--mac-local isn't needed: CI run $ci_run's mac job passed, so the [mac] tests ran in CI; releasing as without it"
        mac_local="" ;;
      unstarted) ;;
      ran) fail "ci" "mac failed in CI; --mac-local is only for a mac job that never got a runner (CI run $ci_run's mac job is $mac_state, after it got a runner)" ;;
      running) fail "ci" "CI run $ci_run's mac job is running ($mac_state): let it finish; --mac-local is only for a mac job that never got a runner" ;;
      *) fail "ci" "CI run $ci_run (PR #$pr_number)'s mac job is $mac_state: --mac-local is only for a mac job that never got a runner" ;;
    esac
  fi
  if [ -n "$mac_local" ]; then
    # Every job but mac succeeded: the run's own status and conclusion count the mac job, so they can't say.
    [ -z "$others" ] ||
      fail "ci" "CI run $ci_run (PR #$pr_number): $(printf '%s\n' "$others" | paste -sd ';' - | sed 's/;/; /g'); --mac-local excuses only the mac job"
    say "CI run $ci_run passed for PR #$pr_number but for its mac job, which never got a runner ($mac_state), tested on ${base:0:12} as it landed: every other job succeeded"
  else
    # A mac job that never got a runner, all else passed: say so, and name the way out.
    if [ "$mac_kind" = unstarted ] && [ -z "$others" ]; then fail "ci" "$no_runner"; fi
    [ "$ci_status" = "completed" ] ||
      fail "ci" "CI run $ci_run (PR #$pr_number) is still $ci_status; try again when it passes"
    [ "$ci_conclusion" = "success" ] || fail "ci" "CI run $ci_run (PR #$pr_number) ended $ci_conclusion"
    # The [mac] tests ran on macOS: the run has a mac job that passed (a run from before that job has none).
    [ "$mac_kind" != none ] || fail "ci" "$no_mac"
    [ "$mac_kind" = passed ] || fail "ci" "CI run $ci_run (PR #$pr_number)'s mac job is $mac_state, not completed, success"
    say "CI run $ci_run passed for PR #$pr_number, tested on ${base:0:12} as it landed, with its mac job"
  fi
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
  if [ "$code" -ne 0 ]; then
    tail -n 40 "$out" >&2
    fail "mac-local" "pnpm test:mac exited $code"
  fi
  grep -qx 'ℹ fail 0' "$out" || { tail -n 40 "$out" >&2; fail "mac-local" "pnpm test:mac has no 'ℹ fail 0'"; }
  if ! grep -qx 'ℹ skipped 0' "$out"; then
    grep -E '^ *﹣ ' "$out" >&2 || true
    fail "mac-local" "pnpm test:mac skipped some [mac] tests: every one must run on the Mac (no 'ℹ skipped 0')"
  fi
  total=$(sed -n 's/^ℹ tests \([0-9][0-9]*\)$/\1/p' "$out" | tail -n 1)
  [ -n "$total" ] || fail "mac-local" "pnpm test:mac has no 'ℹ tests N' line"
  # node --test counts a file none of whose tests match the name pattern as one passing test, "✔ <file> (…ms)"
  # at the top level; the rest are the [mac] tests.
  files=$(grep -c -E '^✔ [^ ]+\.test\.ts \([0-9.]+ms\)$' "$out" || true)
  n_mac=$((total - files))
  [ "$n_mac" -gt 0 ] || fail "mac-local" "pnpm test:mac ran 0 [mac] tests"
  say "--mac-local: $n_mac [mac] tests passed on this Mac, none skipped"
fi

# The GitHub repo the Release goes to (gh's, from origin): the install check reads it as FUSHI does.
gh_repo=$("$gh" repo view --json nameWithOwner --jq .nameWithOwner) || fail "repo" "gh repo view failed"
gh_repo=$(printf '%s' "$gh_repo" | tr -d '[:space:]')
[[ $gh_repo =~ ^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+$ ]] ||
  fail "repo" "gh repo view named no GitHub repo (owner/name): $gh_repo"

# 5. Schema, floor, notes, tag.
schema_json=$("$node" tools/schema.ts) || fail "tag" "tools/schema.ts failed"
schema=$(printf '%s' "$schema_json" | sed -n 's/.*"schema":\([0-9][0-9]*\).*/\1/p')
floor=$(printf '%s' "$schema_json" | sed -n 's/.*"floor":\([0-9][0-9]*\).*/\1/p')
[ -n "$schema" ] && [ -n "$floor" ] || fail "tag" "tools/schema.ts printed no schema and floor: $schema_json"
mac_note=""
[ -z "$mac_local" ] || mac_note=" · mac: local, $n_mac tests (CI runner unavailable)"
if [ -n "$local_ci" ]; then
  message="ci: local (PR #$pr_number) · $local_note · node $node_version · schema $schema · floor $floor"
else
  message="ci run $ci_run (PR #$pr_number)$mac_note · node $node_version · schema $schema · floor $floor"
fi

# The notes: that line, then each PR merged on main since the previous release ($newest, from step 1),
# newest first: each commit on main's first-parent line (`git log --first-parent`). A squash commit is titled
# by its subject, GitHub's "<title> (#N)"; a merge commit, from before squash merges, by its message body
# (GitHub puts the PR's title there). A "#N" is kept only when this repo's PR #N is that commit (`gh api
# .../pulls/N`, its merge_commit_sha): the repo was recreated, so commits from before name PRs that aren't
# this repo's, and GitHub links "#N" in a Release's notes to whatever PR #N is here. A squash subject's
# unverified "(#N)" is dropped. A merge without a body, its PR verified, is titled by `gh pr view`; any other
# by its subject, without the "Merge pull request #N from ". Then no "#<digit>" is left in an unverified title.
# A one-parent commit whose subject ends in no "(#N)" was pushed before every change went through a PR: left out.
range=$head
if [ -n "$newest" ]; then
  if ! git rev-parse -q --verify "refs/tags/$newest" >/dev/null; then
    git fetch -q origin "refs/tags/$newest:refs/tags/$newest" || fail "notes" "can't fetch $newest from origin"
  fi
  range="$newest..$head"
fi
notes="$work/notes.md"
{
  printf '%s\n\n' "$message"
  [ -z "$local_ci" ] ||
    printf '%s\n\n' "Verified locally, because CI was unavailable: tools/release.sh --local ran the install, typecheck, lint, the vocabulary check, the full suite and the [mac] tests on a fresh clone of this commit, instead of the PR's CI run."
  if [ -n "$newest" ]; then echo "Pull requests merged since $newest:"; else echo "Pull requests merged:"; fi
} >"$notes"
landed=$(git log --first-parent --format=%H "$range") || fail "notes" "git log $range failed"
for m in $landed; do
  subject=$(git log -1 --format=%s "$m")
  read -r _ _ m_second _ <<<"$(git rev-list --parents -n 1 "$m")"
  if [ -n "${m_second:-}" ]; then
    title=$(git log -1 --format=%b "$m" | sed -n '/[^[:space:]]/{p;q;}')
    number=$(printf '%s' "$subject" | sed -n 's/^Merge pull request #\([0-9][0-9]*\) .*/\1/p')
  else
    number=$(printf '%s' "$subject" | sed -n 's/.* (#\([0-9][0-9]*\))$/\1/p')
    # No "(#N)": a commit pushed to main before every change went through a PR, so not a PR's.
    [ -n "$number" ] || continue
    title=$(printf '%s' "$subject" | sed 's/ (#[0-9][0-9]*)$//')
  fi
  ours=""
  if [ -n "$number" ]; then
    sha=$("$gh" api "repos/{owner}/{repo}/pulls/$number" --jq .merge_commit_sha 2>/dev/null || true)
    [ "$sha" = "$m" ] && ours=1
  fi
  if [ -z "$title" ] && [ -n "$ours" ]; then
    title=$("$gh" pr view "$number" --json title --jq .title 2>/dev/null || true)
  fi
  [ -n "$title" ] || title=$(printf '%s' "$subject" | sed 's/^Merge pull request #[0-9][0-9]* from //')
  if [ -n "$ours" ]; then
    echo "- $title (#$number)"
  else
    echo "- $title" | sed 's/#\([0-9]\)/PR \1/g'
  fi
done >>"$notes"
grep -q "^- " "$notes" || echo "- none" >>"$notes"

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
field() { printf '%s' "$check_out" | FIELDS="$1" pickjson 2>/dev/null || echo "-"; }
# GitHub caches its answers to requests without a token (cache-control: public, max-age=60), so seconds
# after step 7 its release list (or tag list) can predate the new Release (or tag): only that refusal is
# retried, every $check_wait s, for up to $check_for s in all; any other failure fails at once.
check_wait=${FUSHI_RELEASE_CHECK_WAIT:-15}
check_for=${FUSHI_RELEASE_CHECK_FOR:-90}
[[ $check_wait =~ ^[1-9][0-9]*$ && $check_for =~ ^[0-9]+$ ]] ||
  check_failed "FUSHI_RELEASE_CHECK_WAIT ($check_wait) must be a whole number of seconds above 0, FUSHI_RELEASE_CHECK_FOR ($check_for) one of 0 or more"
retries=$((check_for / check_wait))
# Public repo: anonymous, as a token-less install reads it. Private: anonymous reads get 404, so the check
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
while :; do
  rm -rf "$check_home" "$check_dir"
  check_out=$(
    if [ -n "$check_token" ]; then export FUSHI_GITHUB_TOKEN="$check_token"; else unset FUSHI_GITHUB_TOKEN; fi
    env -u FUSHI_PERSONA FUSHI_HOME="$check_home" FUSHI_GITHUB_REPO="$gh_repo" \
      FUSHI_DEPLOY_BRANCH="$branch" "$node" "$here/tools/github-release.ts" get "$tag" "$check_dir" \
      --only "$tag" --allow-prerelease "$tag" 2>"$work/check.log" | tail -n 1) || true
  [ "$(field ok)" != true ] && [ "$(field step)" = tag ] && [ "$retries" -gt 0 ] || break
  case $(field reason) in
    "$tag has no published GitHub Release."*) unseen="$tag's Release" ;;
    "$tag isn't a release on GitHub ("*) unseen="$tag's tag" ;;
    *) break ;;
  esac
  retries=$((retries - 1))
  say "GitHub doesn't show $unseen yet (its API answers are cached up to 60 s); checking again in $check_wait s"
  sleep "$check_wait"
done
if [ "$(field ok)" != true ]; then
  why=$(field reason)
  [ "$why" != "-" ] || why="tools/github-release.ts get printed no answer: $(tail -n 3 "$work/check.log" | tr '\n' ' ')"
  check_failed "FUSHI couldn't install $tag from GitHub (step $(field step)): $why"
fi
check_sha=$(field sha256)
check_bytes=$(field bytes)
tree_paths=$(git -c core.quotePath=false ls-tree -r --name-only "$tag" | LC_ALL=C sort)
got_paths=$(cd "$check_dir" && find . \( -type f -o -type l \) -print | sed 's|^\./||' | LC_ALL=C sort)
missing=$(LC_ALL=C comm -23 <(printf '%s\n' "$tree_paths") <(printf '%s\n' "$got_paths") | sed '/^$/d')
extra=$(LC_ALL=C comm -13 <(printf '%s\n' "$tree_paths") <(printf '%s\n' "$got_paths") | sed '/^$/d')
if [ -n "$missing" ] || [ -n "$extra" ]; then
  list() { printf '%s\n' "$1" | head -n 10 | paste -sd ' ' -; }
  why=""
  [ -z "$missing" ] || why="missing $(printf '%s\n' "$missing" | wc -l | tr -d ' '): $(list "$missing")"
  [ -z "$extra" ] || why="${why:+$why; }extra $(printf '%s\n' "$extra" | wc -l | tr -d ' '): $(list "$extra")"
  check_failed "the files FUSHI unpacked from GitHub's download of $tag aren't the tag's (git ls-tree): $why"
fi
files=$(printf '%s\n' "$tree_paths" | sed '/^$/d' | wc -l | tr -d ' ')
say "install check passed: $tag from GitHub as an upgrade gets it ($check_bytes bytes, sha256 $check_sha), $files files, the tag's own"

# 9. Published: installable.
if ! "$gh" release edit "$tag" --draft=false --prerelease=false --latest; then
  echo "release: $tag passed its install check but stays a pre-release; publish it by hand:" >&2
  echo "  $publish" >&2
  fail "publish" "gh release edit $tag failed"
fi
say "published $tag on GitHub"
