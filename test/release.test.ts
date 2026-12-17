// Upgrade walkthrough §2.1: unit tests for the release decisions in tools/release-lib.ts, plus end-to-end
// runs of tools/release.sh (one per mode, plus post-tag recovery and pre-tag shell gates) against template
// temp repos copied per test (so git init/commit/merge runs once per variant, not once per test).
//
// No test here needs real macOS hardware (fake `uname` and fake `pnpm` stand in for macOS and `test:mac`),
// so no test title carries "[mac]" (pnpm test:mac skips the file).
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it, type TestContext } from "node:test";
import { spawnProcess } from "../src/core/process/spawn.ts";
import {
  buildReleaseNotes,
  buildTagMessage,
  checkCiRunMeta,
  checkRepoName,
  checkTestedMerge,
  checkVersion,
  classifyMacJob,
  diffTreePaths,
  evaluateCiJobs,
  evaluateInstallCheck,
  evaluateLocalRerun,
  evaluateLocalSuite,
  evaluateLocalVocab,
  evaluateMacLocal,
  failingFiles,
  formatTally,
  matchPr,
  parseGitLogCommits,
  parseInstallCheckTiming,
  parseRemoteTags,
  parseSchemaJson,
  pickLatestCiRun,
  propertyFailures,
  semverAbove,
  tallyTestLog,
} from "../tools/release-lib.ts";
import { FakeGitHub, type FakeRelease, makeTar } from "./support/fake-github.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "tools", "release.sh");
const NODE_VERSION = process.versions.node;

// Any pnpm call is logged to $FAKE_STATE/log: there should be none, but with --mac-local or --local. There,
// `pnpm install` exits 0, or with --offline $FAKE_STATE/offline-exit (default 0); `pnpm exec node --version`
// prints $FAKE_STATE/node-version, or FUSHI_NODE's; and any other command prints $FAKE_STATE/<name>.log and exits
// with $FAKE_STATE/<name>-exit (default 0), its name: mac for `test:mac`, vocab for `vocab:check`, rerun-mac for
// `test:files` with a name pattern (test:mac's re-run), rerun-test for one without, else the script's
// (typecheck, lint, test). Each of those also appends where it ran, and with which test switches, to
// $FAKE_STATE/where (see `where` in setup).
const FAKE_PNPM = `#!/bin/bash
echo "$*" >> "$FAKE_STATE/log"
out() {
  # A hung step: its output, then a child that never ends (a test's CLI that never exits).
  if [ -e "$FAKE_STATE/$1-hang" ]; then cat "$FAKE_STATE/$1.log" 2>/dev/null; sleep 7317 & wait; fi
  echo "$PWD $(git rev-parse HEAD 2>/dev/null) $(git status --porcelain 2>/dev/null | wc -l | tr -d ' ') $([ -e leak.txt ] && echo leak || echo -) \${FUSHI_TEST_SHARD:--} \${FUSHI_LIVE_LAUNCHD:--} \${FUSHI_PRIVATE_VOCAB_FILE:--} \${FUSHI_TEST_SKIP_PATTERN:--}" >> "$FAKE_STATE/where"
  cat "$FAKE_STATE/$1.log" 2>/dev/null
  exit "$(cat "$FAKE_STATE/$1-exit" 2>/dev/null || echo 0)"
}
case "$1" in
  install) echo installed; case " $* " in *" --offline "*) exit "$(cat "$FAKE_STATE/offline-exit" 2>/dev/null || echo 0)" ;; esac ;;
  exec) cat "$FAKE_STATE/node-version" 2>/dev/null || "$FUSHI_NODE" --version ;;
  test:mac) out mac ;;
  vocab:check) out vocab ;;
  test:files) case "$2" in --test-name-pattern=*) out rerun-mac ;; *) out rerun-test ;; esac ;;
  *) out "$1" ;;
esac
`;

/** A `uname` that says the machine is $1, for --mac-local's macOS check (the shards run on Linux). */
const fakeUname = (os: string) => `#!/bin/sh\necho ${os}\n`;

/** `pnpm test:mac`'s output, as node --test prints it: two files without mac tests, then `mac` of them. */
function macLog(mac: number, skipped = 0) {
  const lines = ["✔ test/a.test.ts (1.5ms)", "✔ test/b.test.ts (2.25ms)", "▶ [mac] the sandbox"];
  for (let i = 0; i < mac; i++) {
    lines.push(i < skipped ? `  ﹣ [mac] case ${i} (0.1ms) # SKIP not macOS` : `  ✔ [mac] case ${i} (3.1ms)`);
  }
  lines.push("✔ [mac] the sandbox (10.2ms)");
  const total = mac + 2;
  for (const [k, v] of [
    ["tests", total],
    ["suites", 1],
    ["pass", total - skipped],
    ["fail", 0],
    ["cancelled", 0],
    ["skipped", skipped],
    ["todo", 0],
  ] as const) {
    lines.push(`ℹ ${k} ${v}`);
  }
  return `${lines.join("\n")}\nℹ duration_ms 20.5\n`;
}

/**
 * What node --test prints (its spec reporter) for `pass` passing tests, `skipped` skipped and `todo` todo ones,
 * a failed test placed at each of `failed`, a property test that fast-check failed (its counterexample's seed
 * and path, as fast-check prints them) at each of `property`, and a cancelled one at each of `cancelled` (the
 * list it ends with names their places, "test at <file>:L:C"), and `files` files none of whose tests matched
 * the name pattern (one passing test each, to node).
 */
function nodeTestLog({
  pass = 0,
  skipped = 0,
  todo = 0,
  failed = [] as string[],
  property = [] as Array<{ at: string; seed: number; path: string }>,
  cancelled = [] as string[],
  files = 0,
} = {}) {
  const lines: string[] = [];
  for (let i = 0; i < files; i++) lines.push(`✔ test/none${i}.test.ts (1.5ms)`);
  lines.push("▶ the suite");
  for (let i = 0; i < pass; i++) lines.push(`  ✔ [mac] case ${i} (3.1ms)`);
  for (let i = 0; i < skipped; i++) lines.push(`  ﹣ [mac] skipped ${i} (0.1ms) # SKIP not here`);
  for (let i = 0; i < todo; i++) lines.push(`  ✔ [mac] todo ${i} (0.1ms) # TODO`);
  const bad = [
    ...failed.map((at) => ({ at, why: "AssertionError [ERR_ASSERTION]: 1 !== 2" })),
    ...property.map(({ at, seed, path }) => ({
      at,
      why: `Error: Property failed after 332 tests\n  { seed: ${seed}, path: "${path}", endOnFailure: true }\n  Counterexample: [["www.IP4","a:///p"]]\n  Shrunk 4 time(s)`,
    })),
    ...cancelled.map((at) => ({ at, why: "'test timed out after 120000ms'" })),
  ];
  bad.forEach((_, i) => {
    lines.push(`  ✖ [mac] bad ${i} (2.2ms)`);
  });
  lines.push(`${bad.length ? "✖" : "✔"} the suite (20.1ms)`);
  const counts = {
    tests: files + pass + skipped + todo + bad.length,
    suites: 1,
    pass: files + pass,
    fail: failed.length + property.length,
    cancelled: cancelled.length,
    skipped,
    todo,
  };
  for (const [k, v] of Object.entries(counts)) lines.push(`ℹ ${k} ${v}`);
  lines.push("ℹ duration_ms 25.5");
  if (bad.length) {
    lines.push("", "✖ failing tests:", "");
    bad.forEach(({ at, why }, i) => {
      lines.push(`test at ${at}:${10 + i}:3`, `✖ [mac] bad ${i} (2.2ms)`, `  ${why}`, "");
    });
  }
  return `${lines.join("\n")}\n`;
}

/** CI run 7's jobs, as GitHub lists them, with the mac job given: the shards, lint and check all passed. */
function allJobs(mac: Record<string, unknown> | null) {
  const passed = (id: number, name: string) => ({
    id,
    name,
    status: "completed",
    conclusion: "success",
    runner_id: 1000 + id,
    runner_name: `GitHub Actions ${1000 + id}`,
    steps: [{ name: "Set up job", status: "completed", conclusion: "success" }],
  });
  return [
    passed(72, "test (1/3)"),
    passed(73, "test (2/3)"),
    passed(74, "test (3/3)"),
    passed(75, "lint"),
    passed(76, "check"),
    ...(mac ? [{ id: 71, name: "mac", ...mac }] : []),
  ];
}

/** The mac job as GitHub gives one that never got a runner: queued, or cancelled after 15 min of that. */
const QUEUED = {
  status: "queued",
  conclusion: null,
  started_at: "2026-11-18T15:31:01Z",
  runner_id: null,
  runner_name: null,
  steps: [],
};
const NEVER_STARTED = {
  status: "completed",
  conclusion: "cancelled",
  started_at: "2026-11-18T15:31:01Z",
  completed_at: "2026-11-18T15:46:02Z",
  runner_id: 0,
  runner_name: "",
  steps: [],
};
/** One that got a runner, ran its steps and ended so. */
const ran = (conclusion: string) => ({
  status: "completed",
  conclusion,
  started_at: "2026-11-18T15:31:03Z",
  runner_id: 1071,
  runner_name: "GitHub Actions 1071",
  steps: [{ name: "pnpm test:mac", status: "completed", conclusion }],
});

const FAKE_GH = `#!/bin/bash
echo "$*" >> "$FAKE_STATE/gh.log"
case "$1:$2" in
  pr:list) cat "$FAKE_STATE/pr.json" ;;
  pr:view) cat "$FAKE_STATE/title-$3" 2>/dev/null || exit 1 ;;
  run:list) cat "$FAKE_STATE/runs.json" ;;
  api:*/actions/runs/*/jobs) cat "$FAKE_STATE/jobs.json" ;;
  api:*/actions/runs/*) cat "$FAKE_STATE/run-\${2##*/}.json" 2>/dev/null || cat "$FAKE_STATE/run.json" ;;
  api:*/commits/*) cat "$FAKE_STATE/commit.json" ;;
  api:*/pulls/*) cat "$FAKE_STATE/pull-\${2##*/}" 2>/dev/null || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; } ;;
  repo:view) case "$*" in *isPrivate*) cat "$FAKE_STATE/private" 2>/dev/null || echo false ;; *) cat "$FAKE_STATE/repo" ;; esac ;;
  auth:token) echo fake-gh-token ;;
  release:create)
    tag=$3 state=published
    while [ $# -gt 0 ]; do
      case "$1" in
        --notes-file) cp "$2" "$FAKE_STATE/notes.md" ;;
        --prerelease) state=prerelease ;;
        --draft) state=draft ;;
      esac
      shift
    done
    rc=$(cat "$FAKE_STATE/release-exit" 2>/dev/null || echo 0)
    [ "$rc" = 0 ] && echo "$state" > "$FAKE_STATE/rel-$tag"
    exit "$rc" ;;
  release:edit)
    rc=$(cat "$FAKE_STATE/edit-exit" 2>/dev/null || echo 0)
    [ "$rc" = 0 ] && [ "$*" = "release edit $3 --draft=false --prerelease=false --latest" ] && echo published > "$FAKE_STATE/rel-$3"
    exit "$rc" ;;
  *) echo "fake gh: unexpected $*" >&2; exit 1 ;;
esac
`;

/** The merge GitHub made for the PR's CI run (refs/pull/12/merge); only the fake gh knows it. */
const TESTED = "1234abcd".repeat(5);

const ENV = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

const RUN_MS = 5 * 60_000;
const TEST_MS = 10 * 60_000;

async function sh(
  cwd: string,
  argv: string[],
  env: Record<string, string> = {},
  input?: string,
  signal?: AbortSignal,
) {
  const r = await spawnProcess(argv, {
    env: { kind: "allowlist" },
    secrets: new Map(),
    set: { ...ENV, ...env },
    cwd,
    timeoutMs: RUN_MS,
    ...(input === undefined ? {} : { input }),
    ...(signal ? { signal } : {}),
  });
  return { code: r.exitCode, out: r.stdout.text, err: r.stderr.text };
}

async function git(dir: string, ...args: string[]) {
  const r = await sh(dir, ["git", ...args]);
  assert.equal(r.code, 0, r.err);
  return r.out.trim();
}

// ---------------------------------------------------------------------------
// Direct in-process unit tests for tools/release-lib.ts (no subprocesses).
// ---------------------------------------------------------------------------
describe("tools/release-lib.ts", () => {
  const BASE = "a".repeat(40);
  const PR_HEAD = "b".repeat(40);
  const MERGE = "c".repeat(40);
  const TREE = "d".repeat(40);

  it("checkVersion validates semver, strips optional leading v, rejects existing tags, and compares numerically", () => {
    assert.deepEqual(checkVersion("1.2", [], []), { ok: false, reason: "1.2 isn't semver X.Y.Z" });
    assert.deepEqual(checkVersion("v1.02.0", [], []), { ok: false, reason: "v1.02.0 isn't semver X.Y.Z" });
    assert.deepEqual(checkVersion("vv0.1.0", [], []), { ok: false, reason: "vv0.1.0 isn't semver X.Y.Z" });
    assert.deepEqual(checkVersion("", [], []), { ok: false, reason: " isn't semver X.Y.Z" });

    // First release: leading v optional, newest is null.
    assert.deepEqual(checkVersion("0.1.0", [], []), {
      ok: true,
      version: "0.1.0",
      tag: "v0.1.0",
      newest: null,
    });
    assert.deepEqual(checkVersion("v0.1.1", ["v0.1.0"], []), {
      ok: true,
      version: "0.1.1",
      tag: "v0.1.1",
      newest: "v0.1.0",
    });

    // Existing tag refused whether local or remote-only.
    assert.deepEqual(checkVersion("0.1.0", ["v0.1.0"], []), {
      ok: false,
      reason: "v0.1.0 already exists",
    });
    const remoteRaw = [
      `${BASE}\trefs/tags/v0.1.0`,
      `${MERGE}\trefs/tags/v0.1.0^{}`,
      `${PR_HEAD}\trefs/tags/v-not-semver`,
    ].join("\n");
    const remoteTags = parseRemoteTags(remoteRaw);
    assert.deepEqual(remoteTags, ["v0.1.0", "v-not-semver"]);
    assert.deepEqual(checkVersion("v0.1.0", [], remoteTags), {
      ok: false,
      reason: "v0.1.0 already exists",
    });

    // Numeric semver comparison (local and remote-only).
    assert.equal(semverAbove("0.10.0", "0.9.0"), true);
    assert.equal(semverAbove("0.9.0", "0.10.0"), false);
    assert.equal(semverAbove("0.10.0", "0.10.0"), false);
    assert.deepEqual(checkVersion("0.9.0", ["v0.10.0"], []), {
      ok: false,
      reason: "v0.9.0 isn't above the newest tag v0.10.0",
    });
    assert.deepEqual(checkVersion("1.0.0", [], ["v2.0.0"]), {
      ok: false,
      reason: "v1.0.0 isn't above the newest tag v2.0.0",
    });
    assert.deepEqual(checkVersion("0.10.1", ["v0.9.0", "v-note"], ["v0.10.0"]), {
      ok: true,
      version: "0.10.1",
      tag: "v0.10.1",
      newest: "v0.10.0",
    });
  });

  it("matchPr accepts merged and squashed PR commits and refuses non-PR or mismatched commits", () => {
    const prs = JSON.stringify([
      { number: 11, headRefOid: "f".repeat(40), mergeCommit: { oid: "e".repeat(40) } },
      { number: 12, headRefOid: PR_HEAD, mergeCommit: { oid: MERGE } },
    ]);
    // Merge commit (two parents: base, prHead).
    assert.deepEqual(matchPr(prs, MERGE, `${MERGE} ${BASE} ${PR_HEAD}`, "main"), {
      ok: true,
      number: 12,
      headRefOid: PR_HEAD,
      base: BASE,
      shape: "merged commit",
    });
    // Squash commit (one parent: base).
    assert.deepEqual(matchPr(prs, MERGE, `${MERGE} ${BASE}`, "main"), {
      ok: true,
      number: 12,
      headRefOid: PR_HEAD,
      base: BASE,
      shape: "squashed commit",
    });
    // Root commit (no parents) or octopus merge (3 parents).
    const r0 = matchPr(prs, MERGE, `${MERGE}`, "main");
    assert.equal(r0.ok, false);
    assert.match(r0.reason, /every change reaches main through a PR/);
    const r3 = matchPr(prs, MERGE, `${MERGE} ${BASE} ${PR_HEAD} ${TREE}`, "main");
    assert.equal(r3.ok, false);
    assert.match(r3.reason, /every change reaches main through a PR/);
    // Empty PR list or only other PRs.
    const rEmpty = matchPr("[]", MERGE, `${MERGE} ${BASE}`, "main");
    assert.equal(rEmpty.ok, false);
    assert.match(rEmpty.reason, /isn't the commit of a PR merged into main/);
    const rOther = matchPr(
      JSON.stringify([{ number: 11, headRefOid: PR_HEAD, mergeCommit: { oid: "e".repeat(40) } }]),
      MERGE,
      `${MERGE} ${BASE} ${PR_HEAD}`,
      "main",
    );
    assert.equal(rOther.ok, false);
    assert.match(rOther.reason, /every change reaches main through a PR/);
    // PR merged as HEAD, but headRefOid isn't HEAD's second parent.
    const rWrongParent = matchPr(
      JSON.stringify([{ number: 12, headRefOid: "f".repeat(40), mergeCommit: { oid: MERGE } }]),
      MERGE,
      `${MERGE} ${BASE} ${PR_HEAD}`,
      "main",
    );
    assert.equal(rWrongParent.ok, false);
    assert.match(rWrongParent.reason, /PR #12's head f{12} isn't HEAD's second parent/);
    // Malformed JSON.
    const rBad = matchPr("not-json", MERGE, `${MERGE} ${BASE}`, "main");
    assert.equal(rBad.ok, false);
    assert.match(rBad.reason, /can't read gh's answer/);
  });

  it("pickLatestCiRun orders by startedAt, handles re-runs, ties by databaseId, and falls back to createdAt", () => {
    const empty = pickLatestCiRun("[]", 12, PR_HEAD);
    assert.equal(empty.ok, false);
    assert.match(empty.reason, /PR #12 has no CI run for its head b{12}/);

    assert.deepEqual(pickLatestCiRun(JSON.stringify([{ databaseId: 7 }]), 12, PR_HEAD), {
      ok: true,
      runId: 7,
      attempt: 1,
      total: 1,
      note: null,
    });

    // Cancelled older duplicate listed first; newer run wins.
    const dup = pickLatestCiRun(
      JSON.stringify([
        {
          databaseId: 44921634673,
          attempt: 1,
          createdAt: "2026-11-21T15:54:13Z",
          startedAt: "2026-11-21T15:54:13Z",
        },
        {
          databaseId: 44921636070,
          attempt: 1,
          createdAt: "2026-11-21T15:54:14Z",
          startedAt: "2026-11-21T15:54:14Z",
        },
      ]),
      12,
      PR_HEAD,
    );
    assert.deepEqual(dup, {
      ok: true,
      runId: 44921636070,
      attempt: 1,
      total: 2,
      note: "PR #12's head has 2 CI runs; the latest is run 44921636070 (attempt 1)",
    });

    // Re-run older run has newer startedAt (attempt 2).
    const rerun = pickLatestCiRun(
      JSON.stringify([
        { databaseId: 9, attempt: 1, createdAt: "2026-11-21T15:54:14Z", startedAt: "2026-11-21T15:54:14Z" },
        { databaseId: 8, attempt: 2, createdAt: "2026-11-21T15:54:13Z", startedAt: "2026-11-21T16:30:00Z" },
      ]),
      12,
      PR_HEAD,
    );
    assert.deepEqual(rerun, {
      ok: true,
      runId: 8,
      attempt: 2,
      total: 2,
      note: "PR #12's head has 2 CI runs; the latest is run 8 (attempt 2)",
    });

    // Tie on startedAt -> higher databaseId.
    const at = "2026-11-21T15:54:13Z";
    const tie = pickLatestCiRun(
      JSON.stringify([
        { databaseId: 8, attempt: 1, createdAt: at, startedAt: at },
        { databaseId: 9, attempt: 1, createdAt: at, startedAt: at },
      ]),
      12,
      PR_HEAD,
    );
    assert.equal(tie.ok, true);
    assert.equal(tie.runId, 9);

    // No startedAt -> createdAt orders them.
    const createdOnly = pickLatestCiRun(
      JSON.stringify([
        { databaseId: 9, createdAt: "2026-11-21T15:54:13Z" },
        { databaseId: 8, createdAt: "2026-11-21T15:54:14Z" },
      ]),
      12,
      PR_HEAD,
    );
    assert.equal(createdOnly.ok, true);
    assert.equal(createdOnly.runId, 8);
    assert.equal(createdOnly.attempt, 1);
  });

  it("checkCiRunMeta and checkTestedMerge enforce event, head_sha, tested merge parents, and tree content", () => {
    const runJson = (o: Record<string, unknown> = {}) =>
      JSON.stringify({
        id: 7,
        event: "pull_request",
        status: "completed",
        conclusion: "success",
        head_sha: PR_HEAD,
        display_title: `feat: b · tested ${TESTED}`,
        ...o,
      });

    assert.deepEqual(checkCiRunMeta(runJson(), 7, 12, PR_HEAD), {
      ok: true,
      status: "completed",
      conclusion: "success",
      tested: TESTED,
    });
    const wrongEvent = checkCiRunMeta(runJson({ event: "push" }), 7, 12, PR_HEAD);
    assert.equal(wrongEvent.ok, false);
    assert.match(wrongEvent.reason, /CI run 7 \(PR #12\) is a push run, not pull_request/);

    const wrongHead = checkCiRunMeta(runJson({ head_sha: "d".repeat(40) }), 7, 12, PR_HEAD);
    assert.equal(wrongHead.ok, false);
    assert.match(wrongHead.reason, /CI run 7 tested head d{12}, not PR #12's head/);

    const noTested = checkCiRunMeta(runJson({ display_title: "feat: b" }), 7, 12, PR_HEAD);
    assert.equal(noTested.ok, false);
    assert.match(
      noTested.reason,
      /the PR's CI ran against an older main: update the PR and let CI run again/,
    );

    const mergeJson = (parents: string[], tree = TREE) =>
      JSON.stringify({
        sha: TESTED,
        commit: { tree: { sha: tree } },
        parents: parents.map((sha) => ({ sha })),
      });
    const baseOpts = {
      ciRun: 7,
      prNumber: 12,
      prHead: PR_HEAD,
      base: BASE,
      headTree: TREE,
      tested: TESTED,
      shape: "squashed commit" as const,
    };
    assert.deepEqual(checkTestedMerge(mergeJson([BASE, PR_HEAD]), baseOpts), { ok: true });

    const wrongTestedHead = checkTestedMerge(mergeJson([BASE, "e".repeat(40)]), baseOpts);
    assert.equal(wrongTestedHead.ok, false);
    assert.match(wrongTestedHead.reason, /CI run 7's merge 1234abcd1234 isn't of PR #12's head/);

    const olderBase = checkTestedMerge(mergeJson(["9".repeat(40), PR_HEAD]), baseOpts);
    assert.equal(olderBase.ok, false);
    assert.match(
      olderBase.reason,
      /the PR's CI ran against an older main: update the PR and let CI run again \(PR #12 landed on base a{12} but CI tested on base 9{12}, in run 7\)/,
    );

    const wrongSquashTree = checkTestedMerge(mergeJson([BASE, PR_HEAD], "9".repeat(40)), baseOpts);
    assert.equal(wrongSquashTree.ok, false);
    assert.match(
      wrongSquashTree.reason,
      /the squashed commit's files aren't what CI tested \(tree d{12} landed vs 9{12} tested, in run 7's merge 1234abcd1234\): update the PR and let CI run again/,
    );

    const wrongMergeTree = checkTestedMerge(mergeJson([BASE, PR_HEAD], "9".repeat(40)), {
      ...baseOpts,
      shape: "merged commit",
    });
    assert.equal(wrongMergeTree.ok, false);
    assert.match(wrongMergeTree.reason, /the merged commit's files aren't what CI tested \(tree /);
  });

  it("classifyMacJob and evaluateCiJobs judge normal CI runs and --mac-local exceptions", () => {
    assert.equal(classifyMacJob(undefined).kind, "none");
    assert.equal(classifyMacJob(ran("success")).kind, "passed");
    assert.equal(classifyMacJob(QUEUED).kind, "unstarted");
    assert.equal(classifyMacJob(NEVER_STARTED).kind, "unstarted");
    assert.equal(classifyMacJob(ran("failure")).kind, "ran");
    assert.equal(classifyMacJob(ran("cancelled")).kind, "ran");
    assert.equal(
      classifyMacJob({
        ...NEVER_STARTED,
        steps: [{ name: "Set up job", status: "completed", conclusion: "cancelled" }],
      }).kind,
      "ran",
    );
    assert.equal(
      classifyMacJob({ ...ran("success"), status: "in_progress", conclusion: null }).kind,
      "running",
    );
    assert.equal(classifyMacJob({ status: "completed", conclusion: "skipped" }).kind, "other");

    const evalJobs = (
      jobs: Record<string, unknown>[],
      o: Partial<{ status: string; conclusion: string; macLocal: boolean }> = {},
    ) =>
      evaluateCiJobs(JSON.stringify({ total_count: jobs.length, jobs }), {
        ciRun: 7,
        prNumber: 12,
        base: BASE,
        status: o.status ?? "completed",
        conclusion: o.conclusion ?? "success",
        macLocal: o.macLocal ?? false,
      });

    // Normal mode: pass, running, failed, missing/skipped/in_progress mac.
    assert.deepEqual(evalJobs(allJobs(ran("success"))), {
      ok: true,
      runMacLocal: false,
      messages: [`CI run 7 passed for PR #12, tested on ${BASE.slice(0, 12)} as it landed, with its mac job`],
    });
    const inProg = evalJobs(allJobs(ran("success")), { status: "in_progress", conclusion: "-" });
    assert.equal(inProg.ok, false);
    assert.match(inProg.reason, /CI run 7 \(PR #12\) is still in_progress/);
    const failed = evalJobs(allJobs(ran("failure")), { conclusion: "failure" });
    assert.equal(failed.ok, false);
    assert.match(failed.reason, /CI run 7 \(PR #12\) ended failure/);
    const cancelled = evalJobs(allJobs(ran("cancelled")), { conclusion: "cancelled" });
    assert.equal(cancelled.ok, false);
    assert.match(cancelled.reason, /CI run 7 \(PR #12\) ended cancelled/);
    const noMac = evalJobs(allJobs(null));
    assert.equal(noMac.ok, false);
    assert.match(noMac.reason, /CI run 7 \(PR #12\) has no mac job: the \[mac\] tests didn't run/);
    const skippedMac = evalJobs(allJobs({ status: "completed", conclusion: "skipped" }));
    assert.equal(skippedMac.ok, false);
    assert.match(skippedMac.reason, /CI run 7 \(PR #12\)'s mac job is completed, skipped/);
    const runningMac = evalJobs(allJobs({ status: "in_progress", conclusion: null }));
    assert.equal(runningMac.ok, false);
    assert.match(runningMac.reason, /CI run 7 \(PR #12\)'s mac job is in_progress, -/);

    // Without --mac-local, an unstarted mac job (all else passed) refuses and names --mac-local.
    const namedRe =
      /CI's mac job never got a runner \(GitHub macOS capacity\); re-run it, or use --mac-local to run the \[mac\] tests here/;
    const qNorm = evalJobs(allJobs(QUEUED), { status: "in_progress", conclusion: "-" });
    assert.equal(qNorm.ok, false);
    assert.match(qNorm.reason, namedRe);
    const nsNorm = evalJobs(allJobs(NEVER_STARTED), { conclusion: "failure" });
    assert.equal(nsNorm.ok, false);
    assert.match(nsNorm.reason, namedRe);
    // If another job also failed, --mac-local wouldn't help: report the run's failure without naming it.
    const nsAndLint = evalJobs(
      allJobs(NEVER_STARTED).map((j) => (j.name === "lint" ? { ...j, conclusion: "failure" } : j)),
      { conclusion: "failure" },
    );
    assert.equal(nsAndLint.ok, false);
    assert.match(nsAndLint.reason, /CI run 7 \(PR #12\) ended failure/);
    assert.doesNotMatch(nsAndLint.reason, /--mac-local/);

    // With --mac-local: queued or never-started accepted when every other job succeeded.
    for (const [mac, run] of [
      [QUEUED, { status: "in_progress", conclusion: "-" }],
      [NEVER_STARTED, { status: "completed", conclusion: "failure" }],
    ] as const) {
      const ok = evalJobs(allJobs(mac), { ...run, macLocal: true });
      assert.equal(ok.ok, true);
      assert.equal(ok.runMacLocal, true);
      assert.match(
        ok.messages[0] ?? "",
        new RegExp(
          `CI run 7 passed for PR #12 but for its mac job, which never got a runner \\(${mac.status}, ${mac.conclusion ?? "-"}\\), tested on ${BASE.slice(0, 12)} as it landed: every other job succeeded`,
        ),
      );
    }

    // --mac-local with a mac job that already passed isn't needed: falls back to normal release.
    const unneeded = evalJobs(allJobs(ran("success")), { macLocal: true });
    assert.deepEqual(unneeded, {
      ok: true,
      runMacLocal: false,
      messages: [
        "--mac-local isn't needed: CI run 7's mac job passed, so the [mac] tests ran in CI; releasing as without it",
        `CI run 7 passed for PR #12, tested on ${BASE.slice(0, 12)} as it landed, with its mac job`,
      ],
    });

    // --mac-local refuses mac that ran and failed, was cancelled after starting, is running, or is missing.
    for (const [mac, want] of [
      [
        ran("failure"),
        /mac failed in CI; --mac-local is only for a mac job that never got a runner \(CI run 7's mac job is completed, failure, after it got a runner\)/,
      ],
      [ran("cancelled"), /mac failed in CI; .*completed, cancelled, after it got a runner/],
      [
        { ...NEVER_STARTED, steps: [{ name: "Set up job", status: "completed", conclusion: "cancelled" }] },
        /mac failed in CI; --mac-local is only for a mac job that never got a runner/,
      ],
      [
        { ...ran("success"), status: "in_progress", conclusion: null },
        /CI run 7's mac job is running \(in_progress, -\): let it finish; --mac-local is only for a mac job that never got a runner/,
      ],
      [null, /CI run 7 \(PR #12\) has no mac job/],
    ] as const) {
      const r = evalJobs(allJobs(mac), { conclusion: "failure", macLocal: true });
      assert.equal(r.ok, false);
      assert.match(r.reason, want);
    }

    // --mac-local refuses when another job didn't pass, or check/lint/test shard is missing.
    const jobs = allJobs(NEVER_STARTED);
    const lintFail = evalJobs(
      jobs.map((j) => (j.name === "lint" ? { ...j, conclusion: "failure" } : j)),
      { conclusion: "failure", macLocal: true },
    );
    assert.equal(lintFail.ok, false);
    assert.match(
      lintFail.reason,
      /CI run 7 \(PR #12\): its lint job is completed, failure, not completed, success; --mac-local excuses only the mac job/,
    );
    const multiFail = evalJobs(
      jobs.map((j) =>
        j.name === "check" || j.name === "test (2/3)"
          ? { ...j, conclusion: "failure" }
          : j.name === "test (3/3)"
            ? { ...j, status: "in_progress", conclusion: null }
            : j,
      ),
      { conclusion: "failure", macLocal: true },
    );
    assert.equal(multiFail.ok, false);
    assert.match(
      multiFail.reason,
      /its test \(2\/3\) job is completed, failure, not completed, success; its test \(3\/3\) job is in_progress, -, not completed, success; its check job is completed, failure, not completed, success; --mac-local/,
    );
    const noCheck = evalJobs(
      jobs.filter((j) => j.name !== "check"),
      { conclusion: "failure", macLocal: true },
    );
    assert.equal(noCheck.ok, false);
    assert.match(noCheck.reason, /CI run 7 \(PR #12\): it has no check job; --mac-local/);
  });

  it("evaluateMacLocal refuses non-zero exits, missing fail/tests counts, skips, or zero mac tests", () => {
    assert.deepEqual(evaluateMacLocal(macLog(3), 0), {
      ok: true,
      count: 3,
      message: "--mac-local: 3 [mac] tests passed on this Mac, none skipped",
    });

    const nonZero = evaluateMacLocal(macLog(3), 1);
    assert.equal(nonZero.ok, false);
    assert.equal(nonZero.reason, "pnpm test:mac exited 1");
    assert.equal(nonZero.tailLog, true);

    const noFail0 = evaluateMacLocal(macLog(3).replace("ℹ fail 0", "ℹ fail 1"), 0);
    assert.equal(noFail0.ok, false);
    assert.equal(noFail0.reason, "pnpm test:mac has no 'ℹ fail 0'");

    const skipped = evaluateMacLocal(macLog(3, 1), 0);
    assert.equal(skipped.ok, false);
    assert.equal(
      skipped.reason,
      "pnpm test:mac skipped some [mac] tests: every one must run on the Mac (no 'ℹ skipped 0')",
    );
    assert.ok(skipped.skippedLines.some((l) => l.includes("﹣ [mac] case 0")));

    const noTests = evaluateMacLocal("ℹ fail 0\nℹ skipped 0\n", 0);
    assert.equal(noTests.ok, false);
    assert.equal(noTests.reason, "pnpm test:mac has no 'ℹ tests N' line");

    const zeroMac = evaluateMacLocal(macLog(0), 0);
    assert.equal(zeroMac.ok, false);
    assert.equal(zeroMac.reason, "pnpm test:mac ran 0 [mac] tests");
  });

  it("tallyTestLog, evaluateLocalVocab, evaluateLocalSuite, and evaluateLocalRerun enforce --local rules", () => {
    const existing = new Set(["test/a.test.ts", "test/b.test.ts", "test/m.test.ts"]);
    const fileExists = (p: string) => existing.has(p);

    // Vocab check: passing, skipped, failed.
    assert.deepEqual(evaluateLocalVocab(nodeTestLog({ pass: 2 }), 0), { ok: true });
    const vocabSkip = evaluateLocalVocab(nodeTestLog({ pass: 1, skipped: 1 }), 0);
    assert.equal(vocabSkip.ok, false);
    assert.match(vocabSkip.reason, /pnpm vocab:check skipped 1 tests: every one must run here/);
    const vocabFail = evaluateLocalVocab(nodeTestLog({ pass: 1, failed: ["test/a.test.ts"] }), 1);
    assert.equal(vocabFail.ok, false);
    assert.equal(vocabFail.reason, "pnpm vocab:check exited 1, 1 failed and 0 cancelled");

    // Clean and skipped tallies.
    const tClean = tallyTestLog(nodeTestLog({ pass: 10 }), "test");
    assert.equal(tClean.why, null);
    assert.ok(tClean.counts);
    assert.equal(formatTally("test", tClean.counts), "test 10/10");
    const tSkip = tallyTestLog(nodeTestLog({ pass: 9, skipped: 1 }), "test");
    assert.equal(tSkip.why, null);
    assert.ok(tSkip.counts);
    assert.equal(formatTally("test", tSkip.counts), "test 9/10, 1 skipped");
    const tMac = tallyTestLog(macLog(3), "mac");
    assert.equal(tMac.why, null);
    assert.ok(tMac.counts);
    assert.equal(formatTally("mac", tMac.counts), "mac 3/3");

    // Suite rule violations: todo, mismatched counts, missing counts, non-zero exit without failure,
    // skipped mac test, zero mac tests.
    const badCases: Array<[string, string, number, "test" | "mac", RegExp]> = [
      [
        "pnpm test",
        nodeTestLog({ pass: 9, todo: 1 }),
        0,
        "test",
        /pnpm test has 1 todo tests, which CI refuses/,
      ],
      [
        "pnpm test",
        nodeTestLog({ pass: 9 }).replace("ℹ tests 9", "ℹ tests 12"),
        0,
        "test",
        /pnpm test has counts that don't add up: 9 passed, 0 failed, 0 cancelled, 0 skipped of 12/,
      ],
      ["pnpm test", "boom\n", 0, "test", /pnpm test has no 'ℹ tests N' line/],
      ["pnpm test", nodeTestLog({ pass: 9 }), 1, "test", /pnpm test exited 1, with no test failed/],
      [
        "pnpm test:mac",
        macLog(3, 1),
        0,
        "mac",
        /pnpm test:mac skipped 1 tests: every one must run here \(no 'ℹ skipped 0'\)/,
      ],
      ["pnpm test:mac", macLog(0), 0, "mac", /pnpm test:mac ran 0 \[mac\] tests/],
    ];
    for (const [label, log, exitCode, kind, want] of badCases) {
      const r = evaluateLocalSuite(log, exitCode, { label, kind, cloneDir: "/clone", fileExists });
      assert.equal(r.outcome, "fail");
      assert.match(r.reason, want);
    }

    // Property test counterexamples are never flakes: refused at once with seed and path, even beside plain failures.
    const propTestLog = nodeTestLog({
      pass: 8,
      failed: ["test/b.test.ts"],
      property: [{ at: "file:///clone/test/a.test.ts", seed: 1632275904, path: "331:8:10:10:10" }],
    });
    assert.deepEqual(propertyFailures(propTestLog, "/clone"), [
      { file: "test/a.test.ts", seed: "1632275904", path: "331:8:10:10:10" },
    ]);
    const propTest = evaluateLocalSuite(propTestLog, 1, {
      label: "pnpm test",
      kind: "test",
      cloneDir: "/clone",
      fileExists,
    });
    assert.equal(propTest.outcome, "fail");
    assert.match(
      propTest.reason,
      /pnpm test: a property test failed \(fast-check found a counterexample\): a real bug, never a flake, so nothing is run again/,
    );
    assert.ok(
      propTest.stderrLines.includes(
        'release: --local: pnpm test: property test failed: test/a.test.ts: seed 1632275904, path "331:8:10:10:10"',
      ),
    );
    const propMac = evaluateLocalSuite(
      nodeTestLog({ pass: 2, files: 1, property: [{ at: "test/m.test.ts", seed: -7, path: "0:1" }] }),
      1,
      { label: "pnpm test:mac", kind: "mac", cloneDir: "/clone", fileExists },
    );
    assert.equal(propMac.outcome, "fail");
    assert.ok(
      propMac.stderrLines.includes(
        'release: --local: pnpm test:mac: property test failed: test/m.test.ts: seed -7, path "0:1"',
      ),
    );

    // Runnable failing and cancelled files trigger a single rerun, deduplicated and ASCII-sorted.
    const flakeLog = nodeTestLog({
      pass: 7,
      failed: ["file:///clone/test/a.test.ts"],
      cancelled: ["/clone/test/b.test.ts", "test/b.test.ts"],
    });
    assert.deepEqual(failingFiles(flakeLog, "/clone", fileExists), {
      runnable: ["test/a.test.ts", "test/b.test.ts"],
      unrunnable: [],
    });
    const rerunReq = evaluateLocalSuite(flakeLog, 1, {
      label: "pnpm test",
      kind: "test",
      cloneDir: "/clone",
      fileExists,
    });
    assert.equal(rerunReq.outcome, "rerun");
    assert.deepEqual(rerunReq.files, ["test/a.test.ts", "test/b.test.ts"]);
    assert.equal(rerunReq.tallyText, "test 7/10");
    assert.equal(
      rerunReq.message,
      "--local: pnpm test: 1 failed and 2 cancelled (test 7/10), in test/a.test.ts test/b.test.ts; running only those files again, once",
    );

    // Unrunnable failing files (shared support, missing file, outside clone, traversal) and unnamed failures refuse.
    for (const at of [
      "test/support/shared.ts",
      "test/gone.test.ts",
      "/elsewhere/test/a.test.ts",
      "test/../a.test.ts",
    ]) {
      const r = evaluateLocalSuite(nodeTestLog({ pass: 9, failed: ["test/a.test.ts", at] }), 1, {
        label: "pnpm test",
        kind: "test",
        cloneDir: "/clone",
        fileExists,
      });
      assert.equal(r.outcome, "fail");
      assert.equal(
        r.reason,
        `pnpm test: a failing test is at ${at}, in no test file of its own: there's none to run again alone`,
      );
    }
    const noPlace = evaluateLocalSuite(
      nodeTestLog({ pass: 9, failed: ["test/a.test.ts"] }).replace(/^test at .*\n/m, ""),
      1,
      { label: "pnpm test", kind: "test", cloneDir: "/clone", fileExists },
    );
    assert.equal(noPlace.outcome, "fail");
    assert.equal(
      noPlace.reason,
      "pnpm test: 1 failed and 0 cancelled, but node --test named no failing test's file",
    );

    // Rerun pass and second-failure refusals (full suite and mac suite).
    assert.deepEqual(
      evaluateLocalRerun(nodeTestLog({ pass: 5 }), 0, {
        label: "pnpm test",
        kind: "test",
        files: ["test/a.test.ts", "test/b.test.ts"],
      }),
      {
        ok: true,
        again: "test 5/5",
        message:
          "--local: pnpm test: test/a.test.ts test/b.test.ts passed when run again (test 5/5): a flake, which the tag records",
        entry: "test/a.test.ts test/b.test.ts (test 5/5)",
      },
    );
    assert.deepEqual(
      evaluateLocalRerun(nodeTestLog({ pass: 2 }), 0, {
        label: "pnpm test:mac",
        kind: "mac",
        files: ["test/m.test.ts"],
      }),
      {
        ok: true,
        again: "mac 2/2",
        message:
          "--local: pnpm test:mac: test/m.test.ts passed when run again (mac 2/2): a flake, which the tag records",
        entry: "test/m.test.ts (mac 2/2)",
      },
    );
    const failTwice = evaluateLocalRerun(nodeTestLog({ pass: 3, failed: ["test/a.test.ts"] }), 1, {
      label: "pnpm test",
      kind: "test",
      files: ["test/a.test.ts"],
    });
    assert.equal(failTwice.ok, false);
    assert.equal(
      failTwice.reason,
      "pnpm test: run again, test/a.test.ts exited 1, 1 failed and 0 cancelled: it failed twice, so it isn't a flake",
    );
    const macSkipRerun = evaluateLocalRerun(nodeTestLog({ pass: 1, skipped: 1 }), 0, {
      label: "pnpm test:mac",
      kind: "mac",
      files: ["test/m.test.ts"],
    });
    assert.equal(macSkipRerun.ok, false);
    assert.match(
      macSkipRerun.reason,
      /pnpm test:mac: run again, test\/m\.test\.ts skipped 1 tests: every one must run here .*: it failed twice/,
    );
  });

  it("checkRepoName, parseSchemaJson, buildTagMessage, and buildReleaseNotes format tags and notes accurately", () => {
    assert.deepEqual(checkRepoName("owner/fushi\n"), { ok: true, repo: "owner/fushi" });
    assert.deepEqual(checkRepoName("not a repo\n"), {
      ok: false,
      reason: "gh repo view named no GitHub repo (owner/name): notarepo",
    });

    assert.deepEqual(parseSchemaJson('{"schema":7,"floor":5}\n'), { ok: true, schema: 7, floor: 5 });
    assert.equal(parseSchemaJson("bad").ok, false);

    assert.equal(
      buildTagMessage({ mode: "ci", ciRun: 7, prNumber: 12, nodeVersion: "26.11.0", schema: 7, floor: 5 }),
      "ci run 7 (PR #12) · node 26.11.0 · schema 7 · floor 5",
    );
    assert.equal(
      buildTagMessage({
        mode: "mac-local",
        ciRun: 7,
        prNumber: 12,
        macCount: 3,
        nodeVersion: "26.11.0",
        schema: 7,
        floor: 5,
      }),
      "ci run 7 (PR #12) · mac: local, 3 tests (CI runner unavailable) · node 26.11.0 · schema 7 · floor 5",
    );
    assert.equal(
      buildTagMessage({
        mode: "local",
        prNumber: 12,
        localNote: "test 9/10, 1 skipped · mac 3/3",
        nodeVersion: "26.11.0",
        schema: 7,
        floor: 5,
      }),
      "ci: local (PR #12) · test 9/10, 1 skipped · mac 3/3 · node 26.11.0 · schema 7 · floor 5",
    );

    // Git log parsing round-trip.
    const rawLog = [
      `sha12\x1fbase12\x1ffeat: b (#12)\x1f* b\n\x1e`,
      `sha5\x1fbase5\x1ffix: follow-up to #6 (#5)\x1f\x1e`,
      `sha7\x1fbase7\x1ffeat: e (#7)\x1f\x1e`,
      `sha8\x1fbase8\x1fdocs: d (#8)\x1f\x1e`,
      `sha9\x1fbase9\x1ffix: c (#9)\x1f* c\n\x1e`,
      `sha10\x1fbase10 old10\x1fMerge pull request #10 from old10\x1ffix: old merge\n\x1e`,
      `shadirect\x1fbase0\x1fchore: pushed straight to main\x1f\x1e`,
    ].join("\n");
    const commits = parseGitLogCommits(rawLog);
    assert.equal(commits.length, 7);

    const msg = "ci run 7 (PR #12) · node 26.11.0 · schema 7 · floor 5";
    const pulls = new Map<string, string>([
      ["12", "sha12"],
      ["9", "sha9"],
      ["10", "sha10"],
      ["7", "a".repeat(40)],
    ]);
    assert.equal(
      buildReleaseNotes({
        message: msg,
        localCi: false,
        newest: "v0.1.0",
        commits,
        lookup: { pullMergeSha: (n) => pulls.get(n) ?? null, prTitle: () => null },
      }),
      [
        msg,
        "",
        "Pull requests merged since v0.1.0:",
        "- feat: b (#12)",
        "- fix: follow-up to PR 6",
        "- feat: e",
        "- docs: d",
        "- fix: c (#9)",
        "- fix: old merge (#10)",
        "",
      ].join("\n"),
    );

    // Bodyless merges: verified calls prTitle; unverified does not and drops #N from subject.
    let titleLookups = 0;
    const mergeCommits = parseGitLogCommits(
      [
        `m12\x1fb12 h12\x1fMerge pull request #12 from feature\x1ffix: follow-up to #6\n\x1e`,
        `m11\x1fb11 h11\x1fMerge pull request #11 from old11\x1f\x1e`,
      ].join("\n"),
    );
    assert.equal(
      buildReleaseNotes({
        message: msg,
        localCi: false,
        newest: "v0.1.0",
        commits: mergeCommits,
        lookup: {
          pullMergeSha: (n) => (n === "11" ? "a".repeat(40) : null),
          prTitle: () => {
            titleLookups++;
            return "wrong title";
          },
        },
      }),
      [msg, "", "Pull requests merged since v0.1.0:", "- fix: follow-up to PR 6", "- old11", ""].join("\n"),
    );
    assert.equal(titleLookups, 0, "unverified PR never asks gh pr view");

    // Empty range + --local banner + first release header.
    assert.equal(
      buildReleaseNotes({
        message: msg,
        localCi: true,
        newest: null,
        commits: [],
        lookup: { pullMergeSha: () => null, prTitle: () => null },
      }),
      [
        msg,
        "",
        "Verified locally, because CI was unavailable: tools/release.sh --local ran the install, typecheck, lint, the vocabulary check, the full suite and the [mac] tests on a fresh clone of this commit, instead of the PR's CI run.",
        "",
        "Pull requests merged:",
        "- none",
        "",
      ].join("\n"),
    );
  });

  it("parseInstallCheckTiming, evaluateInstallCheck, and diffTreePaths handle retries and file mismatches", () => {
    assert.deepEqual(parseInstallCheckTiming("15", "90"), { ok: true, wait: 15, total: 90, retries: 6 });
    assert.deepEqual(parseInstallCheckTiming("1", "0"), { ok: true, wait: 1, total: 0, retries: 0 });
    assert.equal(parseInstallCheckTiming("0", "90").ok, false);
    assert.equal(parseInstallCheckTiming("abc", "90").ok, false);

    assert.deepEqual(evaluateInstallCheck('{"ok":true,"sha256":"abc","bytes":42}', "", "v0.1.0", 1), {
      outcome: "pass",
      sha256: "abc",
      bytes: "42",
    });
    // Cached GitHub answer on tag step retries when retriesLeft > 0, fails when exhausted.
    assert.deepEqual(
      evaluateInstallCheck(
        '{"ok":false,"step":"tag","reason":"v0.1.0 has no published GitHub Release. Only published releases are installed."}',
        "",
        "v0.1.0",
        2,
      ),
      { outcome: "retry", unseen: "v0.1.0's Release" },
    );
    assert.deepEqual(
      evaluateInstallCheck(
        '{"ok":false,"step":"tag","reason":"v0.1.0 isn\'t a release on GitHub (not listed)."}',
        "",
        "v0.1.0",
        1,
      ),
      { outcome: "retry", unseen: "v0.1.0's tag" },
    );
    const exhausted = evaluateInstallCheck(
      '{"ok":false,"step":"tag","reason":"v0.1.0 has no published GitHub Release."}',
      "",
      "v0.1.0",
      0,
    );
    assert.equal(exhausted.outcome, "fail");
    assert.match(
      exhausted.reason,
      /FUSHI couldn't install v0\.1\.0 from GitHub \(step tag\): v0\.1\.0 has no published GitHub Release\./,
    );

    // Download 415 is never retried even with retries left.
    const dl415 = evaluateInstallCheck(
      '{"ok":false,"step":"download","reason":"couldn\'t download v0.1.0: GitHub answered 415"}',
      "",
      "v0.1.0",
      3,
    );
    assert.equal(dl415.outcome, "fail");
    assert.match(dl415.reason, /\(step download\): couldn't download v0\.1\.0: GitHub answered 415/);

    // Missing JSON falls back to stderr tail.
    const noJson = evaluateInstallCheck("", "line1\nline2\n", "v0.1.0", 0);
    assert.equal(noJson.outcome, "fail");
    assert.match(noJson.reason, /tools\/github-release\.ts get printed no answer: line1 line2 /);

    // Tree path diffing.
    assert.deepEqual(
      diffTreePaths("v0.1.0", [".node-version", "README.md"], ["README.md", ".node-version"]),
      { ok: true, count: 2 },
    );
    const diff = diffTreePaths(
      "v0.1.0",
      [".node-version", "README.md", "feature.txt", "tools/schema.ts"],
      ["README.md", "stray.txt"],
    );
    assert.equal(diff.ok, false);
    assert.equal(
      diff.reason,
      "the files FUSHI unpacked from GitHub's download of v0.1.0 aren't the tag's (git ls-tree): missing 3: .node-version feature.txt tools/schema.ts; extra 1: stray.txt",
    );
  });
});

// ---------------------------------------------------------------------------
// End-to-end tests of tools/release.sh, one per mode plus recovery & shell gates.
// Each template variant is built once and cpSync'd per test (rewriting only
// repo/.git/config's origin URL), so setup runs zero git commands per test.
// ---------------------------------------------------------------------------
type Variant = "plain" | "history" | "squash" | "local";

interface Template {
  dir: string;
  remote: string;
  base: string;
  prHead: string;
  merge: string;
  tree: string;
}

const templateRoot = mkdtempSync(join(tmpdir(), "frel-tpl-"));
const templates = new Map<Variant, Promise<Template>>();
after(() => rmSync(templateRoot, { recursive: true, force: true }));

function getTemplate(variant: Variant): Promise<Template> {
  const existing = templates.get(variant);
  if (existing) return existing;
  const p = buildTemplate(variant);
  templates.set(variant, p);
  return p;
}

async function buildTemplate(variant: Variant): Promise<Template> {
  const history = variant === "history";
  const squash = variant === "squash" || variant === "local";
  const local = variant === "local";
  const t = join(templateRoot, variant);
  const repo = join(t, "repo");
  const remote = join(t, "remote.git");
  const bin = join(t, "bin");
  const state = join(t, "state");
  for (const d of [repo, bin, state, join(repo, "tools")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "pnpm"), FAKE_PNPM, { mode: 0o755 });
  writeFileSync(join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  await git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".node-version"), `${NODE_VERSION}\n`);
  writeFileSync(join(repo, "tools", "schema.ts"), `console.log('{"schema":7,"floor":5}');\n`);
  writeFileSync(join(repo, "README.md"), "a\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "a");
  await git(t, "init", "-q", "--bare", "-b", "main", remote);
  await git(repo, "remote", "add", "origin", remote);
  if (history) {
    // Older published tag to verify install check's --only stays at 5 requests regardless of tag count.
    await git(repo, "tag", "-a", "v0.0.1", "-m", "v0.0.1");
    await git(repo, "push", "-q", "origin", "refs/tags/v0.0.1");
    await git(repo, "tag", "-d", "v0.0.1");
    writeFileSync(join(state, "rel-v0.0.1"), "published\n");
    for (const [n, body] of [
      [10, "fix: old"],
      [11, ""],
    ] as const) {
      await git(repo, "checkout", "-q", "-b", `old${n}`);
      writeFileSync(join(repo, `old${n}.txt`), "o\n");
      await git(repo, "add", "-A");
      await git(repo, "commit", "-q", "-m", `old ${n}`);
      await git(repo, "checkout", "-q", "main");
      const msg = ["-m", `Merge pull request #${n} from old${n}`, ...(body ? ["-m", body] : [])];
      await git(repo, "merge", "-q", "--no-ff", ...msg, `old${n}`);
      writeFileSync(join(state, `pull-${n}`), `${await git(repo, "rev-parse", "HEAD")}\n`);
      if (n === 10) {
        await git(repo, "tag", "-a", "v0.1.0", "-m", "v0.1.0");
        await git(repo, "push", "-q", "origin", "main", "refs/tags/v0.1.0");
        await git(repo, "tag", "-d", "v0.1.0");
        writeFileSync(join(state, "rel-v0.1.0"), "published\n");
      }
    }
    writeFileSync(join(state, "title-11"), "docs: from gh\n");
  }
  const base = await git(repo, "rev-parse", "HEAD");
  await git(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "feature.txt"), "b\n");
  if (local) {
    mkdirSync(join(repo, "test", "support"), { recursive: true });
    for (const f of ["a.test.ts", "b.test.ts", "m.test.ts", "support/shared.ts"]) {
      writeFileSync(join(repo, "test", f), "// a test\n");
    }
    mkdirSync(join(t, ".config", "fushi"), { recursive: true });
    writeFileSync(join(t, ".config", "fushi", "private-vocab.txt"), "some-term\n");
    writeFileSync(join(state, "vocab.log"), nodeTestLog({ pass: 2 }));
    writeFileSync(join(state, "test.log"), nodeTestLog({ pass: 9, skipped: 1 }));
    writeFileSync(join(state, "mac.log"), macLog(3));
  }
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "b");
  const prHead = await git(repo, "rev-parse", "HEAD");
  await git(repo, "checkout", "-q", "main");
  if (squash) {
    await git(repo, "merge", "-q", "--squash", "feature");
    await git(repo, "commit", "-q", "-m", "feat: b (#12)", "-m", "* b");
  } else {
    await git(
      repo,
      "merge",
      "-q",
      "--no-ff",
      "-m",
      "Merge pull request #12 from feature",
      "-m",
      "feat: b",
      "feature",
    );
  }
  const merge = await git(repo, "rev-parse", "HEAD");
  const tree = await git(repo, "rev-parse", "HEAD^{tree}");
  writeFileSync(join(state, "pull-12"), `${merge}\n`);
  await git(repo, "push", "-q", "origin", "main");
  const answer = (file: string, v: unknown) => writeFileSync(join(state, file), JSON.stringify(v));
  answer("pr.json", [
    { number: 11, headRefOid: "f".repeat(40), mergeCommit: { oid: "e".repeat(40) } },
    { number: 12, headRefOid: prHead, mergeCommit: { oid: merge } },
  ]);
  answer("runs.json", [{ databaseId: 7 }]);
  answer("run.json", {
    id: 7,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_sha: prHead,
    display_title: `feat: b · tested ${TESTED}`,
    pull_requests: [],
  });
  answer("jobs.json", {
    total_count: 2,
    jobs: [
      { id: 70, name: "check", status: "completed", conclusion: "success" },
      { id: 71, name: "mac", status: "completed", conclusion: "success" },
    ],
  });
  answer("commit.json", {
    sha: TESTED,
    commit: { tree: { sha: tree } },
    parents: [{ sha: base }, { sha: prHead }],
  });
  writeFileSync(join(state, "repo"), "owner/fushi\n");
  return { dir: t, remote, base, prHead, merge, tree };
}

async function setup(
  c: Pick<TestContext, "after" | "signal">,
  variant: Variant = "plain",
  { withGithub = true } = {},
) {
  c.signal.throwIfAborted();
  const tpl = await getTemplate(variant);
  const t = mkdtempSync(join(tmpdir(), "frel-"));
  cpSync(tpl.dir, t, { recursive: true });
  const repo = join(t, "repo");
  const remote = join(t, "remote.git");
  const bin = join(t, "bin");
  const state = join(t, "state");
  // Point the copied working repo at its own copied bare origin (no git spawn needed).
  const cfgPath = join(repo, ".git", "config");
  writeFileSync(cfgPath, readFileSync(cfgPath, "utf8").replaceAll(tpl.remote, remote));

  const answer = (file: string, v: unknown) => writeFileSync(join(state, file), JSON.stringify(v));
  const gh = {
    pr: (v: unknown) => answer("pr.json", v),
    runs: (v: unknown) => answer("runs.json", v),
    run: (o: Record<string, unknown> = {}) =>
      answer("run.json", {
        id: 7,
        event: "pull_request",
        status: "completed",
        conclusion: "success",
        head_sha: tpl.prHead,
        display_title: `feat: b · tested ${TESTED}`,
        pull_requests: [],
        ...o,
      }),
    jobs: (jobs: Record<string, unknown>[]) => answer("jobs.json", { total_count: jobs.length, jobs }),
  };

  let github: FakeGitHub | undefined;
  if (withGithub) {
    github = await FakeGitHub.start(remote, "owner/fushi", c);
    github.releaseOf = (tag): FakeRelease | null => {
      let v = "";
      try {
        v = readFileSync(join(state, `rel-${tag}`), "utf8").trim();
      } catch {}
      return v === "published"
        ? {}
        : v === "prerelease"
          ? { prerelease: true }
          : v === "draft"
            ? { draft: true }
            : null;
    };
  }
  const releaseState = (tag: string) => {
    try {
      return readFileSync(join(state, `rel-${tag}`), "utf8").trim();
    } catch {
      return "";
    }
  };
  const env: Record<string, string> = {
    HOME: t,
    TMPDIR: t,
    FUSHI_RELEASE_REPO: repo,
    FUSHI_NODE: process.execPath,
    PATH: `${bin}:${ENV.PATH}`,
    FUSHI_GH: join(bin, "gh"),
    FUSHI_PNPM: join(bin, "pnpm"),
    FAKE_STATE: state,
    ...(github ? { FUSHI_GITHUB_API: github.api, FUSHI_GITHUB_CODELOAD: github.codeload } : {}),
    FUSHI_GITHUB_TOKEN: "owner-token",
    FUSHI_RELEASE_CHECK_WAIT: "1",
    FUSHI_RELEASE_CHECK_FOR: "1",
  };
  const release = (
    version: string,
    input?: string,
    more: Record<string, string> = {},
    flags: string[] = [],
  ) => sh(repo, ["/bin/bash", SCRIPT, version, ...flags], { ...env, ...more }, input ?? "", c.signal);
  const releaseMacLocal = (version: string, os = "Darwin") => {
    writeFileSync(join(bin, "uname"), fakeUname(os), { mode: 0o755 });
    return release(version, "", {}, ["--mac-local"]);
  };
  const releaseLocal = (
    version: string,
    { os = "Darwin", flags = ["--local"], more = {} as Record<string, string> } = {},
  ) => {
    writeFileSync(join(bin, "uname"), fakeUname(os), { mode: 0o755 });
    return release(version, "", more, flags);
  };
  const where = () => {
    try {
      return readFileSync(join(state, "where"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [
            dir = "",
            head = "",
            dirty = "",
            leak = "",
            shard = "",
            launchd = "",
            vocab = "",
            skip = "",
          ] = l.split(" ");
          return { dir, head, dirty, leak, shard, launchd, vocab, skip };
        });
    } catch {
      return [];
    }
  };
  const localDirs = () => readdirSync(t).filter((n) => n.startsWith("fushi-release-local."));
  const ghLog = () => {
    try {
      return readFileSync(join(state, "gh.log"), "utf8").trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const notes = () => {
    try {
      return readFileSync(join(state, "notes.md"), "utf8");
    } catch {
      return "";
    }
  };
  const localTags = async () => (await git(repo, "tag", "-l")).split("\n").filter(Boolean);
  const remoteTags = async () => (await git(remote, "tag", "-l")).split("\n").filter(Boolean);
  const ran = () => {
    try {
      return readFileSync(join(state, "log"), "utf8");
    } catch {
      return "";
    }
  };
  return {
    t,
    bin,
    repo,
    remote,
    state,
    base: tpl.base,
    prHead: tpl.prHead,
    merge: tpl.merge,
    tree: tpl.tree,
    gh,
    github,
    releaseState,
    release,
    releaseMacLocal,
    releaseLocal,
    where,
    localDirs,
    notes,
    ghLog,
    localTags,
    remoteTags,
    ran,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function refused(
  s: Setup,
  r: { code: number | null; err: string },
  step: string,
  reason: RegExp,
  tags: string[] = [],
) {
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, new RegExp(`release: FAILED at ${step}: `));
  assert.match(r.err, reason);
  assert.deepEqual(await s.localTags(), tags, "no new local tag");
  assert.deepEqual(await s.remoteTags(), [], "no tag on the remote");
  assert.deepEqual(
    s.ghLog().filter((l) => l.startsWith("release ")),
    [],
    "no GitHub Release",
  );
  assert.equal(s.ran(), "", "pnpm never ran");
}

async function refusedLocal(s: Setup, r: { code: number | null; err: string }, reason: RegExp) {
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /release: FAILED at local: /);
  assert.match(r.err, reason);
  assert.deepEqual(await s.localTags(), [], "no new local tag");
  assert.deepEqual(await s.remoteTags(), [], "no tag on the remote");
  assert.ok(!s.ghLog().some((l) => l.startsWith("release ")), "no GitHub Release");
  const kept = r.err.match(/^release: --local: the logs are kept in (\S+)$/m)?.[1] ?? "";
  assert.ok(existsSync(join(kept, "clone.log")), r.err);
  assert.ok(!existsSync(join(kept, "clone")), "the clone is removed");
  assert.deepEqual(s.localDirs(), [kept.split("/").pop()]);
  return kept;
}

describe("tools/release.sh (end-to-end)", { concurrency: 8 }, () => {
  it("normal mode: tags a merged PR after CI, fetches remote-only previous tag for notes, runs anonymous 5-request install check, and publishes", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, "history");
    assert.ok(s.github);
    assert.deepEqual(await s.localTags(), [], "v0.1.0 only on the remote");
    const r = await s.release("0.2.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(
      r.out,
      /release: CI run 7 passed for PR #12, tested on [0-9a-f]{12} as it landed, with its mac job/,
    );
    assert.match(r.out, /release: pushed v0\.2\.0\n/);
    assert.match(r.out, /release: created v0\.2\.0's GitHub Release as a pre-release\n/);
    assert.match(r.out, /release: install check: anonymous \(public repo\)\n/);
    assert.match(
      r.out,
      /release: install check passed: v0\.2\.0 from GitHub as an upgrade gets it \(\d+ bytes, sha256 [0-9a-f]{64}\), 6 files, the tag's own\n/,
    );
    assert.match(r.out, /release: published v0\.2\.0 on GitHub\n/);
    assert.equal(s.releaseState("v0.2.0"), "published");

    // Same 5 API requests + 1 download despite older tags v0.0.1 and v0.1.0 on GitHub; anonymous.
    const tagObject = await git(s.remote, "rev-parse", "refs/tags/v0.2.0");
    assert.deepEqual(s.github.requests, [
      "GET /repos/owner/fushi/git/matching-refs/tags/v0.2.0",
      "GET /repos/owner/fushi/releases",
      `GET /repos/owner/fushi/git/tags/${tagObject}`,
      `GET /repos/owner/fushi/compare/${s.merge}...main`,
      `GET /repos/owner/fushi/tarball/${s.merge}`,
    ]);
    assert.deepEqual(s.github.downloads, [`/owner/fushi/legacy.tar.gz/${s.merge}`]);
    assert.equal(s.github.authorized, 0, "no token sent");

    // Tag is annotated, pushed alone (no branch), pnpm never ran.
    assert.deepEqual(await s.remoteTags(), ["v0.0.1", "v0.1.0", "v0.2.0"]);
    assert.equal(await git(s.remote, "cat-file", "-t", "v0.2.0"), "tag", "annotated");
    const line = `ci run 7 (PR #12) · node ${NODE_VERSION} · schema 7 · floor 5`;
    assert.equal(await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.2.0"), `v0.2.0\n\n${line}`);
    assert.equal(await git(s.remote, "rev-parse", "v0.2.0^{commit}"), s.merge);
    assert.equal(
      await git(s.remote, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"),
      `refs/heads/main ${s.merge}`,
      "no branch pushed",
    );
    assert.equal(s.ran(), "", "pnpm never ran");

    // Notes fetched v0.1.0 from origin, listed PR #12 and bodyless PR #11 (titled via gh pr view).
    assert.equal(
      s.notes(),
      [line, "", "Pull requests merged since v0.1.0:", "- feat: b (#12)", "- docs: from gh (#11)", ""].join(
        "\n",
      ),
    );
    const log = s.ghLog();
    assert.deepEqual(log.slice(0, 8), [
      `pr list --state merged --base main --search ${s.merge} --json number,headRefOid,mergeCommit`,
      `run list --workflow CI --event pull_request --commit ${s.prHead} --limit 20 --json databaseId,startedAt,createdAt,attempt`,
      "api repos/{owner}/{repo}/actions/runs/7",
      `api repos/{owner}/{repo}/commits/${TESTED}`,
      "api repos/{owner}/{repo}/actions/runs/7/jobs",
      "repo view --json nameWithOwner --jq .nameWithOwner",
      "api repos/{owner}/{repo}/pulls/12 --jq .merge_commit_sha",
      "api repos/{owner}/{repo}/pulls/11 --jq .merge_commit_sha",
    ]);
    assert.equal(log[8], "pr view 11 --json title --jq .title");
    assert.match(
      log[9] ?? "",
      /^release create v0\.2\.0 --verify-tag --title v0\.2\.0 --notes-file \S+ --prerelease$/,
    );
    assert.equal(log[10], "repo view --json isPrivate --jq .isPrivate");
    assert.equal(log[11], "release edit v0.2.0 --draft=false --prerelease=false --latest");
  });

  it("squash mode + private repo: releases a squash commit with leading v and runs install check with gh's token without printing it", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, "squash");
    assert.ok(s.github);
    writeFileSync(join(s.state, "private"), "true\n");
    assert.equal(await git(s.repo, "rev-list", "--count", "--merges", "HEAD"), "0", "linear history");
    const r = await s.release("v0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(
      r.out,
      /release: CI run 7 passed for PR #12, tested on [0-9a-f]{12} as it landed, with its mac job/,
    );
    assert.match(r.out, /release: install check: with a token \(private repo\)\n/);
    assert.match(r.out, /release: install check passed: v0\.1\.0 /);
    assert.match(r.out, /release: published v0\.1\.0 on GitHub\n/);
    assert.ok(s.github.authorized > 0, "token sent");
    assert.ok(s.ghLog().includes("auth token"));
    assert.doesNotMatch(r.out + r.err + s.ghLog().join("\n"), /fake-gh-token|owner-token/);
    assert.equal(await git(s.remote, "rev-parse", "v0.1.0^{commit}"), s.merge);
    assert.equal(
      s.notes(),
      `ci run 7 (PR #12) · node ${NODE_VERSION} · schema 7 · floor 5\n\nPull requests merged:\n- feat: b (#12)\n`,
    );
    assert.equal(s.releaseState("v0.1.0"), "published");
  });

  it("--mac-local mode: with an unstarted mac job and offline install fallback, runs mac tests here once, tags and publishes", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, "plain");
    s.gh.run({ conclusion: "failure" });
    s.gh.jobs(allJobs(NEVER_STARTED));
    writeFileSync(join(s.state, "mac.log"), macLog(3));
    writeFileSync(join(s.state, "offline-exit"), "1\n");
    const r = await s.releaseMacLocal("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(
      r.out,
      /release: CI run 7 passed for PR #12 but for its mac job, which never got a runner \(completed, cancelled\), tested on [0-9a-f]{12} as it landed: every other job succeeded\n/,
    );
    assert.match(r.out, /release: --mac-local: 3 \[mac\] tests passed on this Mac, none skipped\n/);
    assert.equal(
      s.ran(),
      "install --frozen-lockfile --offline\ninstall --frozen-lockfile --prefer-offline\ntest:mac\n",
    );
    const line = `ci run 7 (PR #12) · mac: local, 3 tests (CI runner unavailable) · node ${NODE_VERSION} · schema 7 · floor 5`;
    assert.equal(await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"), `v0.1.0\n\n${line}`);
    assert.equal(s.notes(), `${line}\n\nPull requests merged:\n- feat: b (#12)\n`);
    assert.equal(s.releaseState("v0.1.0"), "published");
  });

  it("--local mode: checks HEAD in an isolated fresh clone, records counts in tag and notes, cleans up, and publishes", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, "local");
    s.gh.runs([]);
    writeFileSync(join(s.repo, ".git", "info", "exclude"), "leak.txt\n");
    writeFileSync(join(s.repo, "leak.txt"), "local edit\n");
    const r = await s.releaseLocal("0.1.0", { more: { FUSHI_TEST_SHARD: "1/3", FUSHI_LIVE_LAUNCHD: "1" } });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(
      r.out,
      /release: PR #12 landed as HEAD [0-9a-f]{12}; --local: checking it here, as CI would, instead of its CI run\n/,
    );
    assert.match(r.out, /release: --local: pnpm test passed: test 9\/10, 1 skipped\n/);
    assert.match(r.out, /release: --local: pnpm test:mac passed: mac 3\/3\n/);
    assert.equal(
      s.ran(),
      "install --frozen-lockfile --offline\nexec node --version\ntypecheck\nlint\nvocab:check\ntest\ntest:mac\n",
    );
    const ran = s.where();
    assert.equal(ran.length, 5);
    for (const w of ran) {
      assert.match(w.dir, /\/fushi-release-local\.[^/]+\/clone$/);
      assert.deepEqual([w.head, w.dirty, w.leak], [s.merge, "0", "-"]);
    }
    assert.deepEqual(
      ran.map((w) => [w.shard, w.launchd, w.skip]),
      [
        ["1/3", "1", "-"],
        ["1/3", "1", "-"],
        ["1/3", "1", "-"],
        ["-", "-", "\\[mac\\]"],
        ["1/3", "1", "-"],
      ],
    );
    assert.equal(ran[2]?.vocab, join(s.t, ".config", "fushi", "private-vocab.txt"));
    assert.deepEqual(s.localDirs(), []);
    assert.ok(!existsSync(ran[0]?.dir ?? ""));
    const line = `ci: local (PR #12) · test 9/10, 1 skipped · mac 3/3 · node ${NODE_VERSION} · schema 7 · floor 5`;
    assert.equal(await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"), `v0.1.0\n\n${line}`);
    assert.equal(
      s.notes(),
      `${line}\n\nVerified locally, because CI was unavailable: tools/release.sh --local ran the install, typecheck, lint, the vocabulary check, the full suite and the [mac] tests on a fresh clone of this commit, instead of the PR's CI run.\n\nPull requests merged:\n- feat: b (#12)\n`,
    );
    assert.ok(!s.ghLog().some((l) => /^run |actions\/runs|\/commits\//.test(l)));
    assert.equal(s.releaseState("v0.1.0"), "published");
  });

  it("--local flake rerun mode: reruns only failing test files once with each suite's flags and records them in the tag", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, "local");
    writeFileSync(
      join(s.state, "test.log"),
      nodeTestLog({ pass: 7, failed: ["test/a.test.ts"], cancelled: ["test/b.test.ts", "test/b.test.ts"] }),
    );
    writeFileSync(join(s.state, "test-exit"), "1\n");
    writeFileSync(join(s.state, "rerun-test.log"), nodeTestLog({ pass: 5 }));
    writeFileSync(join(s.state, "mac.log"), nodeTestLog({ pass: 2, failed: ["test/m.test.ts"], files: 2 }));
    writeFileSync(join(s.state, "mac-exit"), "1\n");
    writeFileSync(join(s.state, "rerun-mac.log"), nodeTestLog({ pass: 2 }));
    const r = await s.releaseLocal("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(
      s.ran(),
      [
        "install --frozen-lockfile --offline",
        "exec node --version",
        "typecheck",
        "lint",
        "vocab:check",
        "test",
        "test:files --test-skip-pattern=\\[mac\\] test/a.test.ts test/b.test.ts",
        "test:mac",
        "test:files --test-name-pattern=\\[mac\\] test/m.test.ts",
        "",
      ].join("\n"),
    );
    assert.deepEqual(
      s.where().map((w) => [w.launchd, w.skip]),
      [
        ["-", "-"],
        ["-", "-"],
        ["-", "-"],
        ["-", "\\[mac\\]"],
        ["-", "-"],
        ["-", "-"],
        ["1", "-"],
      ],
    );
    const line = `ci: local (PR #12) · test 7/10 · mac 2/3 · re-ran: test/a.test.ts test/b.test.ts (test 5/5); test/m.test.ts (mac 2/2) · node ${NODE_VERSION} · schema 7 · floor 5`;
    assert.equal(await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"), `v0.1.0\n\n${line}`);
    assert.equal(s.releaseState("v0.1.0"), "published");
    assert.deepEqual(s.localDirs(), []);
  });

  it("--local hung-step kill: kills a silent step and its child process tree after FUSHI_RELEASE_QUIET_MAX seconds and keeps logs", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, "local", { withGithub: false });
    writeFileSync(join(s.state, "test.log"), "✔ test/a.test.ts (1.5ms)\n");
    writeFileSync(join(s.state, "test-hang"), "");
    const r = await s.releaseLocal("0.1.0", { more: { FUSHI_RELEASE_QUIET_MAX: "3" } });
    const kept = await refusedLocal(
      s,
      r,
      /test printed nothing for 3s, so it's hung: killed it and everything under it/,
    );
    assert.ok(existsSync(join(kept, "test.log")));
    const left = await spawnProcess(["/usr/bin/pgrep", "-f", "^sleep 7317$"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 5_000,
    });
    assert.equal(left.stdout.text.trim(), "", "the hung step's child is gone");
  });

  it("install check retry: tries again while GitHub's cached answers hide the new Release, then passes and publishes", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, "plain");
    assert.ok(s.github);
    const shown = s.github.releaseOf;
    let lists = 0;
    s.github.releaseOf = (tag) => (tag === "v0.1.0" && ++lists <= 1 ? null : shown(tag));
    const r = await s.release("0.1.0", "", { FUSHI_RELEASE_CHECK_WAIT: "1", FUSHI_RELEASE_CHECK_FOR: "2" });
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(
      r.out.includes(
        "release: GitHub doesn't show v0.1.0's Release yet (its API answers are cached up to 60 s); checking again in 1 s\n",
      ),
      r.out,
    );
    assert.equal(s.github.count("releases"), 2, "one cache miss, then pass");
    assert.equal(s.releaseState("v0.1.0"), "published");
  });

  it("install check rate limit: an anonymous check GitHub rate-limits is done again, once, with gh's token, and publishes", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, "plain");
    assert.ok(s.github);
    s.github.rateLimitAnonymous = true;
    const r = await s.release("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /release: install check: anonymous \(public repo\)\n/);
    assert.match(
      r.out,
      /release: install check: GitHub's anonymous rate limit is used up at this network address; checking again with gh's token\n/,
    );
    assert.match(r.out, /release: install check passed: v0\.1\.0 /);
    assert.ok(s.github.authorized > 0, "token sent on the second check");
    assert.doesNotMatch(r.out + r.err + s.ghLog().join("\n"), /fake-gh-token|owner-token/);
    assert.equal(s.releaseState("v0.1.0"), "published");
  });

  it("step 7 recovery: failing release create leaves the pushed tag, keeps the notes file, and prints the hand command", {
    timeout: TEST_MS,
  }, async (t) => {
    const s1 = await setup(t, "plain", { withGithub: false });
    writeFileSync(join(s1.state, "release-exit"), "1\n");
    const r1 = await s1.release("0.1.0");
    assert.equal(r1.code, 1, r1.err);
    assert.match(r1.err, /release: FAILED at release: gh release create v0\.1\.0 failed/);
    const cmd = r1.err.match(
      /^ {2}gh release create v0\.1\.0 --verify-tag --title v0\.1\.0 --notes-file (\S+) --latest$/m,
    );
    assert.ok(cmd?.[1], r1.err);
    assert.equal(readFileSync(cmd[1], "utf8"), s1.notes());
    assert.deepEqual(await s1.remoteTags(), ["v0.1.0"], "the tag stays");
  });

  it("step 8 recovery: failing install check leaves the Release a pre-release and prints the publish command", {
    timeout: TEST_MS,
  }, async (t) => {
    const s2 = await setup(t, "plain");
    assert.ok(s2.github);
    const top = "owner-fushi-0000000/";
    s2.github.archive = makeTar([
      { name: top, type: "dir" },
      { name: `${top}README.md`, content: "a\n" },
      { name: `${top}stray.txt`, content: "x\n" },
    ]);
    const r2 = await s2.release("0.1.0");
    assert.equal(r2.code, 1, r2.err);
    assert.match(
      r2.err,
      /release: FAILED at install-check: the files FUSHI unpacked from GitHub's download of v0\.1\.0 aren't the tag's \(git ls-tree\): missing 3: \.node-version feature\.txt tools\/schema\.ts; extra 1: stray\.txt\n/,
    );
    assert.match(r2.err, /^ {2}gh release edit v0\.1\.0 --draft=false --prerelease=false --latest$/m);
    assert.equal(s2.releaseState("v0.1.0"), "prerelease");
    assert.deepEqual(await s2.remoteTags(), ["v0.1.0"]);
  });

  it("step 9 recovery: failing release edit leaves the checked Release a pre-release and prints the publish command", {
    timeout: TEST_MS,
  }, async (t) => {
    const s3 = await setup(t, "plain");
    writeFileSync(join(s3.state, "edit-exit"), "1\n");
    const r3 = await s3.release("0.1.0");
    assert.equal(r3.code, 1, r3.err);
    assert.match(r3.out, /release: install check passed: v0\.1\.0 /);
    assert.match(r3.err, /^ {2}gh release edit v0\.1\.0 --draft=false --prerelease=false --latest$/m);
    assert.match(r3.err, /release: FAILED at publish: gh release edit v0\.1\.0 failed/);
    assert.equal(s3.releaseState("v0.1.0"), "prerelease");
    assert.deepEqual(await s3.remoteTags(), ["v0.1.0"]);
  });

  it("setup and usage gates refuse before git or gh: bad flag, conflicting flags, off macOS, missing vocab list", {
    timeout: TEST_MS,
  }, async (t) => {
    const s0 = await setup(t, "local", { withGithub: false });
    const badFlag = await s0.releaseLocal("0.1.0", { flags: ["--locally"] });
    assert.equal(badFlag.code, 2);
    assert.equal(badFlag.err, "usage: tools/release.sh <version> [--mac-local | --local]\n");
    await refused(
      s0,
      await s0.releaseLocal("0.1.0", { flags: ["--local", "--mac-local"] }),
      "setup",
      /--mac-local and --local don't go together/,
    );
    await refused(
      s0,
      await s0.releaseLocal("0.1.0", { os: "Linux" }),
      "setup",
      /--local runs the \[mac\] tests on this machine, which must be macOS; uname says Linux/,
    );
    rmSync(join(s0.t, ".config", "fushi", "private-vocab.txt"));
    await refused(
      s0,
      await s0.releaseLocal("0.1.0"),
      "setup",
      /there is none at ~\/\.config\/fushi\/private-vocab\.txt/,
    );
    assert.deepEqual(s0.ghLog(), [], "gh never asked");
  });

  it("pre-tag shell gates and refusal wiring: version, CI, dirty tree, wrong branch, ahead of origin/main, node mismatch", {
    timeout: TEST_MS,
  }, async (t) => {
    const s1 = await setup(t, "plain", { withGithub: false });
    await refused(s1, await s1.release("1.2"), "version", /isn't semver/);
    s1.gh.runs([]);
    await refused(s1, await s1.release("0.1.0"), "ci", /PR #12 has no CI run for its head [0-9a-f]{12}/);

    writeFileSync(join(s1.repo, "stray.txt"), "x\n");
    await refused(s1, await s1.release("0.1.0"), "tree", /isn't clean/);
    rmSync(join(s1.repo, "stray.txt"));

    await git(s1.repo, "checkout", "-q", "-b", "side");
    await refused(s1, await s1.release("0.1.0"), "tree", /the branch is side, not main/);
    await git(s1.repo, "checkout", "-q", "main");

    writeFileSync(join(s1.repo, "README.md"), "ahead\n");
    await git(s1.repo, "commit", "-q", "-am", "ahead");
    await refused(s1, await s1.release("0.1.0"), "tree", /HEAD [0-9a-f]{12} isn't origin\/main/);

    writeFileSync(join(s1.repo, ".node-version"), "1.2.3\n");
    await git(s1.repo, "commit", "-q", "-am", "old node");
    await git(s1.repo, "push", "-q", "origin", "main");
    await refused(s1, await s1.release("0.1.0"), "node", /\.node-version says 1\.2\.3/);
  });
});
