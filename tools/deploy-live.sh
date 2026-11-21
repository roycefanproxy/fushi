#!/bin/bash
# Installs a FUSHI release: an annotated tag vX.Y.Z on main of FUSHI's GitHub repo (config.yaml's
# upgrade.github, default the upstream in src/core/upgrade/upstream.ts), downloaded from GitHub, never a
# bare commit and never a dev checkout. See docs/m0/walkthroughs/upgrade.md §2.7 (prepare, the slot, the
# switch, the launcher), §2.10 (going back, the restore) and §1 journeys e, h, j, l. The GitHub side (the scan, the
# tag's checks, the download) is tools/github-release.ts, for chat and terminal alike. No git runs here:
# what is trusted is GitHub's API and download host over TLS.
#
#   tools/deploy-live.sh prepare [--json] <tag>
#       Builds the slot ~/.fushi/app/<sha12>; nothing stops, and it is safe to retry. fushid runs it as its
#       own child; the two forms below run it first. Steps (exit 1 names the first that fails; with --json,
#       one JSON line on stdout, {"ok":false,"step","reason"} or {"ok":true,"slot","commit",...}, and every
#       human line on stderr):
#         tag      the name is semver; in the last scan of GitHub (scanned now if it lacks the tag), the
#                  tag is annotated, its commit on main, it hasn't moved since the registry's
#                  release_tags first saw it, and its GitHub Release is published, not marked pre-release;
#         disk     at least FUSHI_MIN_FREE_GIB GiB free;
#         download GitHub's tarball of the commit (or the copy kept in ~/.fushi/releases/, its sha256
#                  checked) extracted into ~/.fushi/app/.<sha12>.partial (a plain export, no .git; no path
#                  may escape it); a slot already built for the same commit is reused;
#         engines  this node satisfies the tag's engines.node (tools/engines.ts);
#         deps     pnpm install --frozen-lockfile --offline, then once --prefer-offline;
#         release  .fushi-release.json {commit, describe, tag, schema, floor, builtAt};
#         check    `fushid --check --json` against the live config and registry;
#       then the rename into place, and pruning.
#
#   tools/deploy-live.sh <tag>
#       The terminal switch. Refused while an upgrade is open or `next` exists, when the LaunchAgent predates
#       the launcher or `current` predates schema floors (the one-time rollout: runbook "Rollout"), and when
#       the tag's floor is above the live schema (a trial that doesn't confirm must fall back to `current`).
#       It scans GitHub (a failure is a warning: the last scan and the kept downloads still serve);
#       prepare; `state.json` (`mode: terminal`, `switching`), then `next` → the slot. fushid up: `fushi
#       shutdown --restart` (exit 75, launchd's KeepAlive restarts it, the launcher consumes `next`, the slot
#       runs on trial). fushid down: `launchctl kickstart` (`-k` for a job that runs but doesn't answer). Then up to FUSHI_WAIT_SECONDS until `current` is the
#       slot (the trial promoted itself). Not installed yet: `current` → the slot, then `fushi install`.
#       Nothing rolls back: a trial that doesn't confirm leaves the next start on `current`. Any failure
#       after `next` was written takes it away again.
#
#   tools/deploy-live.sh --restore <backup> <tag>
#       The only way below the registry's schema floor (or back to v0.1.0, from before floors). Prepares the
#       tag (scanning GitHub if the last scan lacks it), runs its check against a temp copy of the backup, names the
#       backup's time and asks y/N (everything since is lost), unloads the LaunchAgent (`launchctl bootout`,
#       waiting until launchd lets go, so nothing respawns while the registry is replaced), keeps the
#       registry as it was as a backup, copies the backup over it, points `current` straight at the slot
#       (no trial), removes `next`, and loads the LaunchAgent again (`launchctl bootstrap`).
#
# One lock (app/.deploy.lock) for every form, shared with fushid's own `prepare` and its chat switch.
#
# Pruning, after a prepare and after a switch: slots other than `current`'s, `next`'s, `next.used`'s, the
# last switch's `from` slot (the previous live one) and the one just prepared, the newest 3 kept; backups,
# the newest 10; upgrade folders and logs/upgrade files, the newest 20.
#
# Overrides (tests): FUSHI_HOME, FUSHI_PERSONA, FUSHI_GITHUB_REPO, FUSHI_GITHUB_API, FUSHI_GITHUB_CODELOAD
# (a fake GitHub), FUSHI_GITHUB_TOKEN (optional, any run), FUSHI_DEPLOY_BRANCH, FUSHI_NODE,
# FUSHI_PNPM, FUSHI_LAUNCHCTL, FUSHI_SQLITE3, FUSHI_PLIST, FUSHI_WAIT_SECONDS (default 300),
# FUSHI_POLL_SECONDS (default 1: the pause between two looks while waiting; the wait is still
# FUSHI_WAIT_SECONDS), FUSHI_MIN_FREE_GIB (default 5), FUSHI_YES=1 (answers y/N questions yes).
set -euo pipefail

usage() {
  echo "usage: tools/deploy-live.sh prepare [--json] <tag> | <tag> | --restore <backup> <tag>" >&2
  exit 2
}

json=0
backup=""
case "${1:-}" in
  prepare)
    shift
    if [ "${1:-}" = "--json" ]; then
      json=1
      shift
    fi
    [ $# -eq 1 ] || usage
    mode=prepare
    tag=$1
    ;;
  --restore)
    [ $# -eq 3 ] || usage
    mode=restore
    backup=$2
    tag=$3
    ;;
  "" | -*) usage ;;
  *)
    [ $# -eq 1 ] || usage
    mode=switch
    tag=$1
    ;;
esac
[ -n "$tag" ] || usage

here=$(cd "$(dirname "$0")" && pwd)
home_dir=${FUSHI_HOME:-$HOME/.fushi}
persona=${FUSHI_PERSONA:-fushi}
label="fushi.fushid.$persona"
pick() { for c in "$@"; do if [ -x "$c" ]; then echo "$c"; return; fi; done; command -v "$(basename "$1")" || true; }
node=${FUSHI_NODE:-$(pick /opt/homebrew/bin/node /usr/local/bin/node)}
pnpm=${FUSHI_PNPM:-$(pick /opt/homebrew/bin/pnpm /usr/local/bin/pnpm)}
launchctl=${FUSHI_LAUNCHCTL:-launchctl}
sqlite3=${FUSHI_SQLITE3:-sqlite3}
wait_s=${FUSHI_WAIT_SECONDS:-300}
poll_s=${FUSHI_POLL_SECONDS:-1}
min_gib=${FUSHI_MIN_FREE_GIB:-5}
branch=${FUSHI_DEPLOY_BRANCH:-main}
domain="gui/$(id -u)"
plist=${FUSHI_PLIST:-$HOME/Library/LaunchAgents/$label.plist}
app="$home_dir/app"
registry="$home_dir/registry/$persona.sqlite"
cli="$app/current/src/cli/main.ts"

# Human lines go to stdout, or to stderr when stdout carries the JSON answer.
say() { if [ "$json" = 1 ]; then echo "deploy: $*" >&2; else echo "deploy: $*"; fi; }
warn() { echo "deploy: warning: $*" >&2; }
# A JSON string literal.
jstr() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\t'/\\t}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/\\r}
  s=$(printf '%s' "$s" | LC_ALL=C tr -d '\000-\037')
  printf '"%s"' "$s"
}
fail() {
  echo "deploy: FAILED at $1: $2" >&2
  if [ "$json" = 1 ]; then printf '{"ok":false,"step":"%s","reason":%s}\n' "$1" "$(jstr "$2")"; fi
  exit 1
}
[ -n "$node" ] || fail setup "no node found (set FUSHI_NODE)"
[ -n "$pnpm" ] || fail setup "no pnpm found (set FUSHI_PNPM)"
[[ $poll_s =~ ^[0-9]+(\.[0-9]+)?$ ]] && awk -v p="$poll_s" 'BEGIN { exit !(p > 0) }' ||
  fail setup "FUSHI_POLL_SECONDS isn't a number of seconds above 0: $poll_s"
# The looks a wait of wait_s seconds takes, one every poll_s (at least one).
polls=$(awk -v w="$wait_s" -v p="$poll_s" 'BEGIN { n = int(w / p); print (n < 1 ? 1 : n) }')

# jget <json> <dotted path>: the value (a string as is, anything else as JSON; nothing when absent). Exit 1
# when the text isn't a JSON object.
jget() {
  "$node" -e '
    let v;
    try { v = JSON.parse(process.argv[1]); } catch { process.exit(1); }
    if (v === null || typeof v !== "object") process.exit(1);
    for (const k of process.argv[2].split(".").filter(Boolean)) v = v == null ? undefined : v[k];
    if (v !== undefined) process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
  ' "$1" "$2"
}
# tools/github-release.ts <cmd> …: its one JSON line in $gr_out, or a failure naming its step and reason.
gr_out=""
gr() {
  local out rc=0 step reason
  out=$(FUSHI_HOME="$home_dir" FUSHI_PERSONA="$persona" FUSHI_DEPLOY_BRANCH="$branch" \
    "$node" "$here/github-release.ts" "$@" | tail -n 1) || rc=$?
  gr_out=$out
  if [ "$(jget "$out" ok 2>/dev/null)" = true ]; then return 0; fi
  step=$(jget "$out" step 2>/dev/null) || step=""
  reason=$(jget "$out" reason 2>/dev/null) || reason=""
  fail "${step:-$1}" "${reason:-tools/github-release.ts $1 exited $rc}"
}

# The deploy lock: one at a time, chat (fushid's own prepare) and terminal alike.
lock="$app/.deploy.lock"
take_lock() {
  local holder
  mkdir -p "$app"
  for _ in 1 2; do
    if mkdir "$lock" 2>/dev/null; then
      echo $$ >"$lock/pid"
      trap 'rm -rf "$lock"' EXIT
      return 0
    fi
    holder=$(cat "$lock/pid" 2>/dev/null || true)
    if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
      fail lock "another deploy is running (pid $holder); try again when it is done"
    fi
    rm -rf "$lock"
  done
  fail lock "couldn't take $lock"
}

target() { basename "$(readlink "$1" 2>/dev/null || echo none)"; }
# An atomic replace of a symlink: a new link, then rename(2) onto the name (never a write through it).
point() { # $1 the link, $2 its target
  local tmp
  tmp="$(dirname "$1")/.$(basename "$1").new"
  ln -sfn "$2" "$tmp"
  perl -e 'rename($ARGV[0], $ARGV[1]) or die "rename: $!\n"' "$tmp" "$1"
}
# One line of `fushi status --json` through a CLI (default: `current`'s); fails when fushid doesn't answer.
status_json() {
  local c=${1:-$cli} out
  [ -f "$c" ] || return 1
  out=$("$node" "$c" status --json 2>/dev/null | tail -n 1) || return 1
  jget "$out" "" >/dev/null 2>&1 || return 1
  printf '%s' "$out"
}
installed() { "$launchctl" print "$domain/$label" >/dev/null 2>&1; }
running() { "$launchctl" print "$domain/$label" 2>/dev/null | grep -q "^[[:space:]]*pid = "; }

# A slot goes with rm -rf; an old worktree slot's record left in a dev checkout is harmless.
remove_slot() { rm -rf "$1" || warn "couldn't remove $1"; }
# The last switch's `from` slot (the previous live one), from the newest state.json.
previous_slot() {
  local f
  f=$(ls -1t "$home_dir/upgrades"/*/state.json 2>/dev/null | head -1) || true
  [ -n "$f" ] || return 0
  basename "$("$node" -e 'try { const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(s.from?.slot ?? "none"); } catch { process.stdout.write("none"); }' "$f")"
}
prune() { # $1 a slot name never removed (the one just prepared)
  local cur nxt used prev n=0 d f
  cur=$(target "$app/current")
  nxt=$(target "$app/next")
  used=$(target "$app/next.used")
  prev=$(previous_slot)
  for d in $(ls -1t "$app" 2>/dev/null | grep -E '^[0-9a-f]{12}$' || true); do
    if [ "$d" = "$cur" ] || [ "$d" = "$nxt" ] || [ "$d" = "$used" ] || [ "$d" = "$prev" ] || [ "$d" = "${1:-}" ]; then
      continue
    fi
    n=$((n + 1))
    if [ "$n" -gt 3 ]; then remove_slot "$app/$d"; fi
  done
  # Partials a failed prepare left, once nothing could still be writing them.
  find "$app" -maxdepth 1 -name '.*.partial' -mmin +60 -exec rm -rf {} + 2>/dev/null || true
  ls -1t "$home_dir/backups"/*.sqlite 2>/dev/null | tail -n +11 | while read -r f; do rm -f "$f"; done || true
  ls -1td "$home_dir/upgrades"/*/ 2>/dev/null | tail -n +21 | while read -r f; do rm -rf "$f"; done || true
  ls -1t "$home_dir/logs/upgrade"/*.log 2>/dev/null | tail -n +21 | while read -r f; do rm -f "$f"; done || true
}

# --- prepare -------------------------------------------------------------------------------------------
# Sets sha, short, slot, describe, schema, floor and check_json. $1 = 1: a restore, whose check may say the
# live registry is out of reach (the restore replaces it); then only a config refusal counts.
prepare() {
  local restore=${1:-0} pkg range nodev rc kib reuse=0 partial work out errf line ok reason msg sf check_home

  # 1. The tag: its checks against the last scan of GitHub.
  [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] ||
    fail tag "$tag isn't a release tag. Only release tags can be installed (vMAJOR.MINOR.PATCH). An urgent fix is a patch release: tools/release.sh."
  gr resolve "$tag"
  sha=$(jget "$gr_out" commit)
  msg=$(jget "$gr_out" message) || msg=""
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || fail tag "$tag doesn't name a commit"
  short=${sha:0:12}
  say "$tag is $short on $branch"

  # 2. Disk.
  mkdir -p "$app"
  chmod 700 "$home_dir" 2>/dev/null || true
  kib=$(df -Pk "$app" | awk 'NR == 2 { print $4 }')
  awk -v k="$kib" -v m="$min_gib" 'BEGIN { exit !(k >= m * 1048576) }' ||
    fail disk "Not enough disk for a new slot ($(awk -v k="$kib" 'BEGIN { printf "%.1f", k / 1048576 }') GiB free)."

  # 3. The slot: the release's files, downloaded (or the copy kept, its sha256 checked).
  slot="$app/$short"
  partial="$app/.$short.partial"
  if [ -f "$slot/.fushi-release.json" ] &&
    [ "$(jget "$(cat "$slot/.fushi-release.json")" commit 2>/dev/null)" = "$sha" ]; then
    reuse=1
    work=$slot
    say "slot already built: $slot"
  else
    if [ -e "$slot" ] && { [ "$(target "$app/current")" = "$short" ] || [ "$(target "$app/next")" = "$short" ]; }; then
      fail slot "$slot exists, isn't a release slot, and is in use (current or next): nothing replaced"
    fi
    rm -rf "$partial"
    gr get "$tag" "$partial"
    work=$partial
  fi

  # 4. Node.
  pkg=$(cat "$work/package.json" 2>/dev/null) || pkg=""
  range=""
  if [ -n "$pkg" ]; then range=$(jget "$pkg" engines.node 2>/dev/null) || range=""; fi
  if [ -n "$range" ]; then
    nodev=$("$node" -p 'process.versions.node')
    rc=0
    "$node" "$here/engines.ts" "$range" "$nodev" || rc=$?
    case $rc in
      0) ;;
      1) fail engines "$tag needs Node $range; this machine has $nodev. Upgrade Node at the terminal first." ;;
      *) fail engines "$tag's engines.node isn't a range I can read: $range" ;;
    esac
  fi

  if [ "$reuse" = 1 ]; then
    out=$(cat "$slot/.fushi-release.json")
    describe=$(jget "$out" describe) || describe=$tag
    schema=$(jget "$out" schema) || schema=null
    floor=$(jget "$out" floor) || floor=null
  else
    # 5. Deps: offline first, then one try that may reach the registry. Dependency lifecycle scripts stay
    # off through the repo's own pnpm settings; no flag here turns them on.
    if ! (cd "$partial" && "$pnpm" install --frozen-lockfile --offline) >&2; then
      say "pnpm install --offline failed; trying once with --prefer-offline"
      (cd "$partial" && "$pnpm" install --frozen-lockfile --prefer-offline) >&2 ||
        fail deps "$tag needs packages this machine doesn't have, and the package registry couldn't be reached."
    fi

    # 6. The release file. The commit is the tag's, so the version shown is the tag.
    describe=$tag
    schema=null
    floor=null
    if [ -f "$partial/tools/schema.ts" ]; then
      out=$(cd "$partial" && "$node" tools/schema.ts 2>&1 | tail -n 1) || fail release "tools/schema.ts: $out"
      schema=$(jget "$out" schema 2>/dev/null) || fail release "tools/schema.ts printed $out"
      floor=$(jget "$out" floor 2>/dev/null) || floor=null
    else
      # An old release: the schema and floor its tag message records ("schema 18 · floor 18"), if any.
      sf=$(printf '%s\n' "$msg" | grep -oE 'schema [0-9]+' | head -1) || sf=""
      [ -z "$sf" ] || schema=${sf#schema }
      sf=$(printf '%s\n' "$msg" | grep -oE 'floor [0-9]+' | head -1) || sf=""
      [ -z "$sf" ] || floor=${sf#floor }
    fi
    [[ $schema =~ ^[0-9]+$ ]] || schema=null
    [[ $floor =~ ^[0-9]+$ ]] || floor=null
    printf '{"commit":"%s","describe":%s,"tag":%s,"schema":%s,"floor":%s,"builtAt":"%s"}\n' \
      "$sha" "$(jstr "$describe")" "$(jstr "$tag")" "$schema" "$floor" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      >"$partial/.fushi-release.json"
  fi
  [[ $schema =~ ^[0-9]+$ ]] || schema=null
  [[ $floor =~ ^[0-9]+$ ]] || floor=null

  # 7. The check, against the live config (before `fushi install` moved it, that is still ~/fushi).
  check_home=$home_dir
  if [ -z "${FUSHI_HOME:-}" ] && [ ! -d "$home_dir/personas" ] && [ -d "$HOME/fushi/personas" ]; then
    check_home="$HOME/fushi"
  fi
  errf=$(mktemp "${TMPDIR:-/tmp}/fushi-check.XXXXXX")
  rc=0
  out=$(cd "$work" && FUSHI_HOME="$check_home" "$node" src/daemon/main.ts --check --json 2>"$errf") || rc=$?
  line=$(printf '%s\n' "$out" | tail -n 1)
  ok=$(jget "$line" ok 2>/dev/null) || ok=""
  check_json=null
  if [ "$ok" = true ] || [ "$ok" = false ]; then check_json=$line; fi
  if [ "$rc" -ne 0 ] || [ "$ok" = false ]; then
    reason=""
    if [ "$check_json" != null ]; then
      reason=$(jget "$line" config.error) || reason=""
      if [ -z "$reason" ]; then reason=$(jget "$line" schema.reason) || reason=""; fi
    fi
    if [ "$restore" = 1 ] && [ "$check_json" != null ] && [ "$(jget "$line" config.ok)" = true ]; then
      warn "the check says: ${reason:-the registry is out of reach}; the restore replaces the registry"
    else
      [ -n "$reason" ] || reason=$(grep -v '^[[:space:]]*$' "$errf" | tail -n 1) || true
      rm -f "$errf"
      fail check "${reason:-fushid --check exited $rc}"
    fi
  fi
  rm -f "$errf"

  # 8. Into place.
  if [ "$reuse" = 0 ]; then
    if [ -e "$slot" ]; then remove_slot "$slot"; fi
    mv "$partial" "$slot"
  fi
  say "ready: $tag ($describe, $short) in $slot · schema $schema, floor $floor"
}

# --- the switch ----------------------------------------------------------------------------------------
# A scan of GitHub now; when GitHub can't be read, the last scan and the kept downloads still serve.
refresh_releases() {
  local out rc=0
  out=$(FUSHI_HOME="$home_dir" FUSHI_PERSONA="$persona" FUSHI_DEPLOY_BRANCH="$branch" \
    "$node" "$here/github-release.ts" refresh | tail -n 1) || rc=$?
  if [ "$(jget "$out" ok 2>/dev/null)" = true ]; then
    say "scanned GitHub's releases"
  else
    warn "couldn't scan GitHub's releases ($(jget "$out" reason 2>/dev/null || echo "exit $rc")); going on with the last scan and the kept downloads"
  fi
}

take_lock

if [ "$mode" = prepare ]; then
  prepare 0
  prune "$short"
  if [ "$json" = 1 ]; then
    printf '{"ok":true,"slot":%s,"commit":"%s","describe":%s,"tag":%s,"schema":%s,"floor":%s,"check":%s}\n' \
      "$(jstr "$slot")" "$sha" "$(jstr "$describe")" "$(jstr "$tag")" "$schema" "$floor" "$check_json"
  fi
  exit 0
fi

old_target=$(readlink "$app/current" 2>/dev/null || true)
old=$(target "$app/current")
old_name=$old
if [ -n "$old_target" ] && [ -f "$old_target/.fushi-release.json" ]; then
  old_name=$(jget "$(cat "$old_target/.fushi-release.json")" describe 2>/dev/null) || old_name=$old
fi

# The schema `current` knows: its release file, else its tools/schema.ts; nothing before floors.
live_schema() {
  local t=$1 v out
  [ -n "$t" ] || return 0
  if [ -f "$t/.fushi-release.json" ]; then
    v=$(jget "$(cat "$t/.fushi-release.json")" schema 2>/dev/null) || v=""
    if [[ $v =~ ^[0-9]+$ ]]; then
      echo "$v"
      return 0
    fi
  fi
  if [ -f "$t/tools/schema.ts" ]; then
    out=$(cd "$t" && "$node" tools/schema.ts 2>/dev/null | tail -n 1) || out=""
    v=$(jget "$out" schema 2>/dev/null) || v=""
    [[ $v =~ ^[0-9]+$ ]] && echo "$v"
  fi
  return 0
}
# The full commit `current` runs: its release file, else $2 (its slot's name).
live_commit() {
  local t=$1 c=""
  if [ -f "$t/.fushi-release.json" ]; then
    c=$(jget "$(cat "$t/.fushi-release.json")" commit 2>/dev/null) || c=""
  fi
  echo "${c:-$2}"
}
# state.json for this switch (`mode: terminal`), written atomically before `next`.
write_state() {
  local dir="$home_dir/upgrades/$switch_id"
  mkdir -p "$dir"
  chmod 700 "$home_dir/upgrades" "$dir" 2>/dev/null || true
  "$node" -e '
    const [file, id, fromCommit, fromVersion, fromSlot, tag, commit, version, slot, direction] = process.argv.slice(1);
    const fs = require("fs");
    const s = {
      id, state: "switching",
      from: { commit: fromCommit, version: fromVersion, ...(fromSlot ? { slot: fromSlot } : {}) },
      to: { tag, commit, version, slot },
      direction, mode: "terminal", switchedAt: new Date().toISOString(), restart: "switch",
    };
    fs.writeFileSync(file + ".tmp", JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
  ' "$dir/state.json" "$switch_id" "$(live_commit "$old_target" "$old")" "$old_name" "$old_target" \
    "$tag" "$sha" "$describe" "$slot" "$direction"
}
state_of() { # the switch's state.json `state`
  "$node" -e 'try { process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).state ?? ""); } catch {}' \
    "$home_dir/upgrades/$switch_id/state.json"
}
# Once `next` was written, any failure takes it away again (if it is still this switch's).
armed=0
disarm() {
  if [ "$armed" = 1 ] && [ "$(target "$app/next")" = "$short" ]; then
    rm -f "$app/next"
    warn "next removed: nothing will start $tag by surprise"
  fi
}
fail_switch() {
  disarm
  fail "$@"
}

if [ "$mode" = switch ]; then
  # 1. Is fushid up, and is anything else switching?
  up=0
  if st=$(status_json); then
    up=1
    u=$(jget "$st" upgrade) || u=""
    if [ -n "$u" ] && [ "$u" != null ]; then
      fail upgrade "an upgrade is open in fushid (fushi status shows it); let it finish, or /fushi upgrade cancel"
    fi
    if [ -L "$app/next" ] || [ -e "$app/next" ]; then
      fail upgrade "next exists: a switch is under way ($app/next → $(readlink "$app/next" || true))"
    fi
    c=$(jget "$st" commit) || c=""
    [ -z "$c" ] || old=$c
  else
    say "fushid isn't answering"
  fi
  refresh_releases
  if installed; then
    # The one-time rollout (runbook "Rollout"): a LaunchAgent from before the launcher can't take `next`.
    if [ -f "$plist" ] && ! grep -q 'fushid-start' "$plist"; then
      fail bootstrap "the LaunchAgent predates the launcher ($plist): it can't run a trial. Run fushi install first (runbook \"Rollout\")"
    fi
  fi

  # 2. Prepare.
  prepare 0
  if [ "$old" = "$short" ]; then
    say "$tag is already live ($slot)"
    exit 0
  fi

  # 3. Not installed: `current` → the slot; `fushi install` starts it.
  if ! installed; then
    point "$app/current" "$slot"
    prune "$short"
    say "slot ready: $slot. Not installed yet: run fushi install (node $app/current/src/cli/main.ts install)"
    exit 0
  fi

  # The floor both ways (§2.3 rule 7): what `current` knows must run on what the tag leaves.
  live=$(live_schema "$old_target")
  if [ -z "$live" ]; then
    fail bootstrap "current ($old_name) predates schema floors: if $tag's trial didn't confirm, current couldn't run on its registry. Roll it out with the live slot's own deploy script, then fushi install (runbook \"Rollout\")"
  fi
  if [ "$floor" != null ] && [ "$floor" -gt "$live" ]; then
    fail floor "$tag needs a release that knows schema $floor first (its floor is $floor; $old_name knows $live): a trial that didn't confirm couldn't fall back"
  fi
  direction=$("$node" -e '
    const v = (t) => (t.match(/^v?(\d+)\.(\d+)\.(\d+)/) || []).slice(1).map(Number);
    const [a, b] = [v(process.argv[1]), v(process.argv[2])];
    let d = "up";
    if (a.length === 3 && b.length === 3) for (let i = 0; i < 3; i++) if (a[i] !== b[i]) { d = b[i] < a[i] ? "back" : "up"; break; }
    process.stdout.write(d);
  ' "$old_name" "$tag")

  # A chat upgrade that began meanwhile wins: look again just before `next`.
  if st=$(status_json); then
    u=$(jget "$st" upgrade) || u=""
    if [ -n "$u" ] && [ "$u" != null ]; then fail upgrade "an upgrade opened in fushid meanwhile; nothing changed"; fi
  fi
  if [ -L "$app/next" ] || [ -e "$app/next" ]; then fail upgrade "next appeared meanwhile; nothing changed"; fi

  # 4. state.json, then `next` (a start that finds `next` finds what it is the trial of), then 5. the restart.
  switch_id="t$(date -u +%Y%m%dT%H%M%S)$$"
  write_state || fail state "couldn't write $home_dir/upgrades/$switch_id/state.json"
  point "$app/next" "$slot"
  armed=1
  if [ "$up" = 1 ]; then
    say "next → $slot; asking fushid to restart"
    if ! out=$("$node" "$cli" shutdown --restart 2>&1); then
      fail_switch restart "fushid didn't take the restart ($(printf '%s\n' "$out" | tail -n 1)); nothing changed"
    fi
  else
    say "next → $slot; starting fushid"
    # A job that runs but doesn't answer is hung: -k replaces it (a plain kickstart would be a no-op).
    k=""
    if running; then k="-k"; fi
    if ! out=$("$launchctl" kickstart $k "$domain/$label" 2>&1); then
      fail_switch restart "launchctl kickstart $domain/$label: $out; nothing changed"
    fi
  fi

  # 6. The trial: live only once `current` is the slot (it promoted itself); the old commit back or a
  # not_confirmed state is a trial that didn't confirm.
  seen_new=0
  old_back=0
  waited=0
  while [ "$waited" -lt "$polls" ]; do
    if [ "$(target "$app/current")" = "$short" ]; then
      say "live: $tag ($short), promoted after its trial"
      prune "$short"
      exit 0
    fi
    if [ "$(state_of)" = not_confirmed ]; then
      fail_switch trial "$tag didn't confirm; still on $old_name; see fushi status and $home_dir/logs/fushid.err.log"
    fi
    st=$(status_json) || st=$(status_json "$slot/src/cli/main.ts") || st=""
    if [ -n "$st" ]; then
      c=$(jget "$st" commit) || c=""
      if [ "$c" = "$short" ]; then
        if [ "$seen_new" = 0 ]; then say "$tag is up; on trial, confirming…"; fi
        seen_new=1
      elif [ "$c" = "$old" ]; then
        # The old commit answering again: after the new one had a turn, or once `next` was consumed.
        if [ "$seen_new" = 1 ]; then
          old_back=3
        elif [ ! -L "$app/next" ]; then
          old_back=$((old_back + 1))
        fi
        if [ "$old_back" -ge 3 ]; then
          fail_switch trial "$tag didn't confirm; still on $old_name; see fushi status and $home_dir/logs/fushid.err.log"
        fi
      fi
    fi
    sleep "$poll_s"
    waited=$((waited + 1))
  done
  fail_switch wait "$tag didn't confirm within $wait_s s; see fushi status and $home_dir/logs/fushid.err.log"
fi

# --- the restore ---------------------------------------------------------------------------------------
[ -f "$backup" ] || fail restore "no backup at $backup"
backup="$(cd "$(dirname "$backup")" && pwd)/$(basename "$backup")"
b=$(basename "$backup")
if [[ $b =~ ^([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z- ]]; then
  when="${BASH_REMATCH[1]}-${BASH_REMATCH[2]}-${BASH_REMATCH[3]} ${BASH_REMATCH[4]}:${BASH_REMATCH[5]}:${BASH_REMATCH[6]} UTC"
else
  when="$(date -u -r "$backup" '+%Y-%m-%d %H:%M:%S') UTC (the file's time)"
fi
was_installed=0
if installed; then was_installed=1; fi
if [ "$was_installed" = 1 ] && [ ! -f "$plist" ]; then
  fail restore "the LaunchAgent is loaded but $plist is missing: it couldn't be loaded again; nothing changed"
fi

# The tag's slot (the tag's checks scan GitHub if the last scan hasn't seen it).
prepare 1

# The backup, checked by the tag's own fushid against a temp copy: can it run on it?
tmp_home=$(mktemp -d "${TMPDIR:-/tmp}/fushi-restore.XXXXXX")
mkdir -p "$tmp_home/registry"
chmod 700 "$tmp_home" "$tmp_home/registry"
for d in personas secrets; do [ -e "$home_dir/$d" ] && ln -s "$home_dir/$d" "$tmp_home/$d"; done
cp "$backup" "$tmp_home/registry/$persona.sqlite"
chmod 600 "$tmp_home/registry/$persona.sqlite"
rc=0
out=$(cd "$slot" && FUSHI_HOME="$tmp_home" FUSHI_PERSONA="$persona" "$node" src/daemon/main.ts --check --json 2>/dev/null) || rc=$?
line=$(printf '%s\n' "$out" | tail -n 1)
rm -rf "$tmp_home"
if [ "$(jget "$line" schema.canRun 2>/dev/null)" = false ]; then
  fail check "$tag can't run on $b: $(jget "$line" schema.reason 2>/dev/null || echo "its schema check refused it"); nothing changed"
elif jget "$line" "" >/dev/null 2>&1; then
  [ "$rc" -eq 0 ] || fail check "$tag refused $b: $(jget "$line" config.error 2>/dev/null || echo "exit $rc"); nothing changed"
else
  # A release from before --check --json: its schema against the backup's, when both are known.
  bv=$("$sqlite3" -readonly "$backup" "PRAGMA user_version;" 2>/dev/null) || bv=""
  if [ "$schema" != null ] && [[ $bv =~ ^[0-9]+$ ]] && [ "$bv" -gt "$schema" ]; then
    fail check "$b has schema $bv; $tag knows only $schema; nothing changed"
  fi
  warn "$tag predates --check --json: only its schema number was compared with the backup's"
fi

say "restore: the registry goes back to $b, taken $when; everything since is lost."
if [ "${FUSHI_YES:-}" = 1 ]; then
  say "FUSHI_YES=1: going ahead"
else
  printf 'Restore %s and run %s? [y/N] ' "$b" "$tag" >&2
  ans=""
  read -r ans || true
  case "$ans" in
    y | Y | yes | YES) ;;
    *)
      say "not restored; nothing changed"
      exit 1
      ;;
  esac
fi

# Stop fushid. Loaded: unload the job (a clean shutdown), and wait until launchd lets go of it, so nothing
# respawns while the registry, its WAL and SHM are replaced. Not loaded: the console's shutdown.
if [ "$was_installed" = 1 ]; then
  "$launchctl" bootout "$domain/$label" >/dev/null 2>&1 || warn "launchctl bootout $domain/$label failed"
  for _ in $(seq 1 120); do
    installed || break
    sleep 0.5
  done
  if installed; then fail stop "launchd still has $label after 60 s; nothing restored"; fi
elif status_json >/dev/null; then
  "$node" "$cli" shutdown >/dev/null 2>&1 || warn "fushid didn't take the shutdown"
fi
for _ in $(seq 1 60); do
  status_json >/dev/null || break
  sleep 0.5
done
if status_json >/dev/null; then fail stop "fushid still answers after the shutdown; nothing restored"; fi

# The registry as it is now is kept as a backup too; then the copy.
mkdir -p "$home_dir/backups" "$(dirname "$registry")"
chmod 700 "$home_dir/backups"
if [ -f "$registry" ]; then
  keep="$home_dir/backups/$(date -u +%Y%m%dT%H%M%SZ)-pre-restore.sqlite"
  "$sqlite3" "$registry" ".backup '$keep'" || fail restore "sqlite3 .backup of $registry before the restore"
  say "the registry as it was: $keep"
fi
cp "$backup" "$registry" || fail restore "cp $backup $registry"
chmod 600 "$registry" 2>/dev/null || true
rm -f "$registry-wal" "$registry-shm" "$app/next"
point "$app/current" "$slot"
say "registry restored from $b; current → $slot"

if [ "$was_installed" = 0 ]; then
  prune "$short"
  say "not installed: run fushi install (node $app/current/src/cli/main.ts install)"
  exit 0
fi
"$launchctl" bootstrap "$domain" "$plist" >/dev/null 2>&1 || warn "launchctl bootstrap $domain $plist failed: run fushi install"
waited=0
while [ "$waited" -lt "$polls" ]; do
  st=$(status_json) || st=""
  if [ -n "$st" ] && [ "$(jget "$st" commit)" = "$short" ]; then
    prune "$short"
    say "live: $tag ($short), restored from $b"
    exit 0
  fi
  sleep "$poll_s"
  waited=$((waited + 1))
done
fail wait "$tag didn't answer within $wait_s s after the restore; see fushi status and $home_dir/logs/fushid.err.log"
