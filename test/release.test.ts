// Upgrade walkthrough §2.1: tools/release.sh against a temp repo whose `origin` is a temp bare repo and whose
// `main` ends in a PR's merge commit (or, with `squash`, its squash commit), with the real node (a
// `.node-version` that matches it, a stub tools/schema.ts), a fake `pnpm` on PATH that only logs (the release
// runs no tests and installs nothing), and a fake `gh` answering `pr list`, `pr view`, `run list` and `api`
// from state files (the merged PR, its CI run, that run's jobs, the merge it tested) and logging `release
// create` with its notes. Every refusal names its step and leaves no tag, locally or on the remote; the happy
// path pushes one annotated tag and no branch, creates the GitHub Release as a pre-release, runs the install
// check (tools/github-release.ts get against a FakeGitHub serving the bare `origin`, whose Releases are what
// the fake gh made), then publishes it; a failing `release create`, install check or `release edit` leaves
// the pushed tag and prints the command to run by hand. With --mac-local (CI's mac job never got a runner), a
// fake `uname` and the fake pnpm's `test:mac` output stand in for this Mac and its [mac] tests; with --local
// (GitHub Actions runs nothing), the fake pnpm's outputs stand in for every check, run in the script's clone.
import assert from "node:assert/strict";
import {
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
import { describe, it, type TestContext } from "node:test";
import { spawnProcess } from "../src/core/process/spawn.ts";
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
  install) case " $* " in *" --offline "*) exit "$(cat "$FAKE_STATE/offline-exit" 2>/dev/null || echo 0)" ;; esac ;;
  exec) cat "$FAKE_STATE/node-version" 2>/dev/null || "$FUSHI_NODE" --version ;;
  test:mac) out mac ;;
  vocab:check) out vocab ;;
  test:files) case "$2" in --test-name-pattern=*) out rerun-mac ;; *) out rerun-test ;; esac ;;
  *) out "$1" ;;
esac
`;

/** A `uname` that says the machine is $1, for --mac-local's macOS check (the shards run on Linux). */
const fakeUname = (os: string) => `#!/bin/sh\necho ${os}\n`;

/** `pnpm test:mac`'s output, as node --test prints it: two files without [mac] tests, then `mac` of them. */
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

// `gh pr list`, `gh run list`, `gh api …/actions/runs/R/jobs`, `gh api …/actions/runs/R` and
// `gh api …/commits/M` print $FAKE_STATE/{pr,runs,jobs,run,commit}.json (`…/actions/runs/R` prints
// $FAKE_STATE/run-R.json instead when there is one); `gh pr view N` prints
// $FAKE_STATE/title-N and `gh api …/pulls/N` (with --jq .merge_commit_sha) $FAKE_STATE/pull-N (none: exit
// 1, as gh does for a PR this repo hasn't); `gh repo view` prints $FAKE_STATE/repo; `gh release create`
// copies its notes file to $FAKE_STATE/notes.md and exits with $FAKE_STATE/release-exit (default 0), and
// `gh release edit` with $FAKE_STATE/edit-exit, each (when it exits 0) leaving the Release's state in
// $FAKE_STATE/rel-<tag> (published, prerelease or draft) for the fake GitHub to serve. Each call's args are
// logged to $FAKE_STATE/gh.log.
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

/**
 * The time one run (of the script, git or the install check) and one test may take. A release run starts
 * dozens of processes (git, node, the fakes, the install check's download and unpack), and this file runs 8
 * tests at once: on a Mac whose endpoint scanner checks each new process, during the whole suite, a run took
 * past 60 s and a test of one world 111 s. These only stop a hung run (the script's own waits are counted
 * in tries, `FUSHI_RELEASE_CHECK_WAIT` / `FUSHI_RELEASE_CHECK_FOR`), so they are 5 times that.
 */
const RUN_MS = 5 * 60_000;
const TEST_MS = 10 * 60_000;

/** Runs `argv`; with `signal` (a test's), it is killed once that test has ended, at its timeout too. */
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

/**
 * A working repo whose `main` is `base`, then PR #12's merge of branch `feature` (one commit, `prHead`;
 * GitHub's message: the PR's title "feat: b" in the body), pushed to a bare `origin`; the fake pnpm and gh
 * and their state folder, gh answering that PR #12 merged as HEAD and its CI run 7 passed, with its check
 * and mac jobs, testing the merge of `prHead` onto `base`; this repo's PR #12 is that merge. With `history`,
 * `base` is itself two PR merges after a release: #10 (tagged v0.1.0, pushed, the local tag deleted), then
 * #11, whose merge has no body (this repo's PR #11 is it, and gh pr view titles it "docs: from gh").
 * With `squash`, PR #12 lands as GitHub's squash commit instead ("feat: b (#12)", one parent, `base`; the
 * tree the merge would have had), as PRs do once the repo allows only squash merges; `merge` is then that
 * commit. With `squashHistory`, `base` is commits on main after a release v0.1.0 at the first commit: one
 * pushed with no PR, #10's merge commit (from before squash merges), and squash commits #9 (this repo's),
 * #8 (no such PR here), #7 (this repo's #7 is another commit) and #5, whose title names an old #6.
 * With `local`, the PR also adds test files (test/a, b and m.test.ts, and test/support/shared.ts), the private
 * vocabulary list is in HOME's ~/.config/fushi, and the fake pnpm's outputs are those of passing checks: the
 * vocabulary check's 2 tests, the full suite's 9 passed and 1 skipped, the 3 [mac] tests in 5.
 */
async function setup(
  c: Pick<TestContext, "after" | "signal">,
  { history = false, squash = false, squashHistory = false, local = false } = {},
) {
  // A test past its timeout goes on running: it starts no more worlds, and its release runs are killed (`sh`).
  c.signal.throwIfAborted();
  const t = mkdtempSync(join(tmpdir(), "frel-"));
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
      }
    }
    writeFileSync(join(state, "title-11"), "docs: from gh\n");
  }
  if (squashHistory) {
    await git(repo, "tag", "-a", "v0.1.0", "-m", "v0.1.0");
    await git(repo, "push", "-q", "origin", "main", "refs/tags/v0.1.0");
    await git(repo, "tag", "-d", "v0.1.0");
    const commit = async (file: string, ...msg: string[]) => {
      writeFileSync(join(repo, file), `${file}\n`);
      await git(repo, "add", "-A");
      await git(repo, "commit", "-q", ...msg.flatMap((m) => ["-m", m]));
      return git(repo, "rev-parse", "HEAD");
    };
    await commit("direct.txt", "chore: pushed straight to main");
    await git(repo, "checkout", "-q", "-b", "old10");
    await commit("old10.txt", "old 10");
    await git(repo, "checkout", "-q", "main");
    await git(
      repo,
      "merge",
      "-q",
      "--no-ff",
      "-m",
      "Merge pull request #10 from old10",
      "-m",
      "fix: old merge",
      "old10",
    );
    writeFileSync(join(state, "pull-10"), `${await git(repo, "rev-parse", "HEAD")}\n`);
    writeFileSync(join(state, "pull-9"), `${await commit("c.txt", "fix: c (#9)", "* c")}\n`);
    await commit("d.txt", "docs: d (#8)");
    await commit("e.txt", "feat: e (#7)");
    writeFileSync(join(state, "pull-7"), `${"a".repeat(40)}\n`);
    await commit("f.txt", "fix: follow-up to #6 (#5)");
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
  /** HEAD's files, which the merge CI tested has too. */
  const tree = await git(repo, "rev-parse", "HEAD^{tree}");
  writeFileSync(join(state, "pull-12"), `${merge}\n`);
  await git(repo, "push", "-q", "origin", "main");
  const answer = (file: string, v: unknown) => writeFileSync(join(state, file), JSON.stringify(v));
  const gh = {
    pr: (v: unknown) => answer("pr.json", v),
    runs: (v: unknown) => answer("runs.json", v),
    /** The run, as `gh api repos/{owner}/{repo}/actions/runs/7` gives it once the PR merged. */
    run: (o: Record<string, unknown> = {}) =>
      answer("run.json", {
        id: 7,
        event: "pull_request",
        status: "completed",
        conclusion: "success",
        head_sha: prHead,
        display_title: `feat: b · tested ${TESTED}`,
        pull_requests: [],
        ...o,
      }),
    /** Run `id`, as `gh api repos/{owner}/{repo}/actions/runs/<id>` gives it: run 7's answer with `o`. */
    runOf: (id: number, o: Record<string, unknown> = {}) =>
      answer(`run-${id}.json`, {
        id,
        event: "pull_request",
        status: "completed",
        conclusion: "success",
        head_sha: prHead,
        display_title: `feat: b · tested ${TESTED}`,
        pull_requests: [],
        ...o,
      }),
    /** The run's jobs, as `gh api repos/{owner}/{repo}/actions/runs/7/jobs` gives them. */
    jobs: (jobs: Record<string, unknown>[]) => answer("jobs.json", { total_count: jobs.length, jobs }),
    /** The merge the run tested: its parents, base first, and its tree (by default HEAD's). */
    tested: (parents: string[], testedTree = tree) =>
      answer("commit.json", {
        sha: TESTED,
        commit: { tree: { sha: testedTree } },
        parents: parents.map((sha) => ({ sha })),
      }),
  };
  gh.pr([
    { number: 11, headRefOid: "f".repeat(40), mergeCommit: { oid: "e".repeat(40) } },
    { number: 12, headRefOid: prHead, mergeCommit: { oid: merge } },
  ]);
  gh.runs([{ databaseId: 7 }]);
  gh.run();
  gh.jobs([
    { id: 70, name: "check", status: "completed", conclusion: "success" },
    { id: 71, name: "mac", status: "completed", conclusion: "success" },
  ]);
  gh.tested([base, prHead]);
  writeFileSync(join(state, "repo"), "owner/fushi\n");
  // GitHub, serving the bare origin; each tag's Release is the one the fake gh made, if any.
  const github = await FakeGitHub.start(remote, "owner/fushi", c);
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
  /** The Release's state as the fake gh left it, "" for none. */
  const releaseState = (tag: string) => {
    try {
      return readFileSync(join(state, `rel-${tag}`), "utf8").trim();
    } catch {
      return "";
    }
  };
  const env = {
    HOME: t,
    TMPDIR: t,
    FUSHI_RELEASE_REPO: repo,
    FUSHI_NODE: process.execPath,
    PATH: `${bin}:${ENV.PATH}`,
    FUSHI_GH: join(bin, "gh"),
    FUSHI_PNPM: join(bin, "pnpm"),
    FAKE_STATE: state,
    FUSHI_GITHUB_API: github.api,
    FUSHI_GITHUB_CODELOAD: github.codeload,
    // The owner's token, if any, never reaches the install check: it reads GitHub as an install does.
    FUSHI_GITHUB_TOKEN: "owner-token",
    // The install check's retry of a tag or Release GitHub doesn't show yet: once, a second later.
    FUSHI_RELEASE_CHECK_WAIT: "1",
    FUSHI_RELEASE_CHECK_FOR: "1",
  };
  const release = (
    version: string,
    input?: string,
    more: Record<string, string> = {},
    flags: string[] = [],
  ) => sh(repo, ["/bin/bash", SCRIPT, version, ...flags], { ...env, ...more }, input ?? "", c.signal);
  /** tools/release.sh <version> --mac-local, on a machine whose uname says `os`. */
  const releaseMacLocal = (version: string, os = "Darwin") => {
    writeFileSync(join(bin, "uname"), fakeUname(os), { mode: 0o755 });
    return release(version, "", {}, ["--mac-local"]);
  };
  /** tools/release.sh <version> --local (or `flags`), on a machine whose uname says `os`. */
  const releaseLocal = (
    version: string,
    { os = "Darwin", flags = ["--local"], more = {} as Record<string, string> } = {},
  ) => {
    writeFileSync(join(bin, "uname"), fakeUname(os), { mode: 0o755 });
    return release(version, "", more, flags);
  };
  /** Where each pnpm check ran, a line each: its folder, that folder's HEAD, `git status --porcelain`'s
   * line count, "leak" if leak.txt was there, and FUSHI_TEST_SHARD, FUSHI_LIVE_LAUNCHD,
   * FUSHI_PRIVATE_VOCAB_FILE and FUSHI_TEST_SKIP_PATTERN ("-" when unset). */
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
  /** The folders --local made in TMPDIR (its clone and logs) that are still there. */
  const localDirs = () => readdirSync(t).filter((n) => n.startsWith("fushi-release-local."));
  /** What gh was asked, one call's args a line. */
  const ghLog = () => {
    try {
      return readFileSync(join(state, "gh.log"), "utf8").trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  /** What `gh release create` was given as its notes, "" when it wasn't run. */
  const notes = () => {
    try {
      return readFileSync(join(state, "notes.md"), "utf8");
    } catch {
      return "";
    }
  };
  const localTags = async () => (await git(repo, "tag", "-l")).split("\n").filter(Boolean);
  const remoteTags = async () => (await git(remote, "tag", "-l")).split("\n").filter(Boolean);
  /** What pnpm ran, "" when nothing (always: the release runs no tests). */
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
    base,
    prHead,
    merge,
    tree,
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

/** A --local refusal at step local: exit 1, no tag or Release, and the logs kept without the clone, their
 * folder printed; that folder is returned. */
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

describe("tools/release.sh", { concurrency: 8 }, () => {
  it("tags after the merged PR's CI passed on the base it landed on with its mac job, pushes the tag only, creates the GitHub Release as a pre-release, checks it installs, then publishes it", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    assert.equal(await git(s.remote, "rev-parse", "refs/heads/main"), s.merge);
    const r = await s.release("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(
      r.out,
      /release: CI run 7 passed for PR #12, tested on [0-9a-f]{12} as it landed, with its mac job/,
    );
    assert.match(r.out, /release: pushed v0\.1\.0\n/);
    assert.match(r.out, /release: created v0\.1\.0's GitHub Release as a pre-release\n/);
    // The install check: FUSHI's own download of the tag from GitHub, its files the tag's four.
    assert.match(
      r.out,
      /release: install check passed: v0\.1\.0 from GitHub as an upgrade gets it \(\d+ bytes, sha256 [0-9a-f]{64}\), 4 files, the tag's own\n/,
    );
    assert.match(r.out, /release: published v0\.1\.0 on GitHub\n/);
    assert.equal(s.releaseState("v0.1.0"), "published");
    // It read GitHub as an install does: the tag and release lists (seeing the pre-release), the tag, its
    // place on main, the tarball; with no token, though one was in the environment.
    assert.deepEqual(
      [
        s.github.count("git/matching-refs"),
        s.github.count("releases"),
        s.github.count("git/tags/"),
        s.github.count("compare/"),
        s.github.count("tarball/"),
        s.github.downloads.length,
      ],
      [1, 1, 1, 1, 1, 1],
    );
    assert.equal(s.github.authorized, 0, "no token sent");
    assert.deepEqual(await s.remoteTags(), ["v0.1.0"]);
    assert.equal(await git(s.remote, "cat-file", "-t", "v0.1.0"), "tag", "annotated");
    const line = `ci run 7 (PR #12) · node ${NODE_VERSION} · schema 7 · floor 5`;
    assert.equal(await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"), `v0.1.0\n\n${line}`);
    assert.equal(await git(s.remote, "rev-parse", "v0.1.0^{commit}"), s.merge);
    assert.equal(
      await git(s.remote, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"),
      `refs/heads/main ${s.merge}`,
      "no branch pushed",
    );
    // No tests, no install: the PR's CI ran every test once on this merge, and typecheck and lint.
    assert.equal(s.ran(), "", "pnpm never ran");
    // gh was asked for the PR merged as HEAD, its run at the PR's head, that run, the merge it tested and
    // the run's jobs; then it made the Release of the pushed tag, never a tag of its own.
    const log = s.ghLog();
    assert.deepEqual(log.slice(0, 7), [
      `pr list --state merged --base main --search ${s.merge} --json number,headRefOid,mergeCommit`,
      `run list --workflow CI --event pull_request --commit ${s.prHead} --limit 20 --json databaseId,startedAt,createdAt,attempt`,
      "api repos/{owner}/{repo}/actions/runs/7",
      `api repos/{owner}/{repo}/commits/${TESTED}`,
      "api repos/{owner}/{repo}/actions/runs/7/jobs",
      "repo view --json nameWithOwner --jq .nameWithOwner",
      // This repo's PR #12 is that merge, so the notes keep its #12.
      "api repos/{owner}/{repo}/pulls/12 --jq .merge_commit_sha",
    ]);
    assert.equal(log.length, 10);
    assert.match(
      log[7] ?? "",
      /^release create v0\.1\.0 --verify-tag --title v0\.1\.0 --notes-file \S+ --prerelease$/,
    );
    assert.equal(log[8], "repo view --json isPrivate --jq .isPrivate");
    assert.equal(log[9], "release edit v0.1.0 --draft=false --prerelease=false --latest");
    assert.match(r.out, /release: install check: anonymous \(public repo\)\n/);
    // The first release: every PR merged so far, titled by its merge's body (GitHub puts the title there).
    assert.equal(s.notes(), `${line}\n\nPull requests merged:\n- feat: b (#12)\n`);

    // A leading v is accepted, and the version must be above v0.1.0; no PR merged since: the notes say so.
    const r2 = await s.release("v0.1.1");
    assert.equal(r2.code, 0, r2.err);
    assert.deepEqual(await s.remoteTags(), ["v0.1.0", "v0.1.1"]);
    assert.equal(s.notes(), `${line}\n\nPull requests merged since v0.1.0:\n- none\n`);
  });

  it("notes the PRs merged since the previous release, newest first, the tag fetched if only on origin", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { history: true });
    assert.deepEqual(await s.localTags(), [], "v0.1.0 only on the remote");
    const r = await s.release("0.2.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(
      s.notes(),
      [
        `ci run 7 (PR #12) · node ${NODE_VERSION} · schema 7 · floor 5`,
        "",
        "Pull requests merged since v0.1.0:",
        "- feat: b (#12)",
        // #11's merge has no body: its title comes from gh pr view. #10 is v0.1.0's, so not listed.
        "- docs: from gh (#11)",
        "",
      ].join("\n"),
    );
    assert.ok(s.ghLog().includes("pr view 11 --json title --jq .title"));
    assert.deepEqual(await s.remoteTags(), ["v0.1.0", "v0.2.0"]);
  });

  it("drops a merge's #N when this repo has no such PR, or its PR #N is another merge (a recreated repo)", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { history: true });
    // No PR #12 here; PR #11 here is some other merge.
    rmSync(join(s.state, "pull-12"));
    writeFileSync(join(s.state, "pull-11"), `${"a".repeat(40)}\n`);
    const r = await s.release("0.2.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(
      s.notes(),
      [
        `ci run 7 (PR #12) · node ${NODE_VERSION} · schema 7 · floor 5`,
        "",
        "Pull requests merged since v0.1.0:",
        "- feat: b",
        // No body, and gh pr view 11 would title another PR: the subject, without its #11.
        "- old11",
        "",
      ].join("\n"),
    );
    assert.doesNotMatch(s.notes().split("\n").slice(1).join("\n"), /#\d/, "no #N GitHub would link");
    assert.ok(!s.ghLog().some((l) => l.startsWith("pr view")), "no title from another PR");
    // A title that names an old PR itself loses its # too.
    const s2 = await setup(t);
    rmSync(join(s2.state, "pull-12"));
    await git(
      s2.repo,
      "commit",
      "-q",
      "--amend",
      "-m",
      "Merge pull request #12 from feature",
      "-m",
      "fix: follow-up to #6",
    );
    const merge = await git(s2.repo, "rev-parse", "HEAD");
    await git(s2.repo, "push", "-q", "-f", "origin", "main");
    s2.gh.pr([{ number: 12, headRefOid: s2.prHead, mergeCommit: { oid: merge } }]);
    const r2 = await s2.release("0.1.0");
    assert.equal(r2.code, 0, r2.err + r2.out);
    assert.match(s2.notes(), /\n- fix: follow-up to PR 6\n$/);
  });

  it("a failing release create leaves the pushed tag, prints the command to run by hand, and exits at release", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    writeFileSync(join(s.state, "release-exit"), "1\n");
    const r = await s.release("0.1.0");
    assert.equal(r.code, 1, r.err);
    assert.match(r.out, /release: pushed v0\.1\.0\n/);
    assert.match(r.err, /release: FAILED at release: gh release create v0\.1\.0 failed/);
    assert.match(
      r.err,
      /release: v0\.1\.0 is pushed and stays; create its GitHub Release by hand \(this skips the install check\):/,
    );
    const cmd = r.err.match(
      /^ {2}gh release create v0\.1\.0 --verify-tag --title v0\.1\.0 --notes-file (\S+) --latest$/m,
    );
    assert.ok(cmd?.[1], r.err);
    // The notes outlive the run: the file named in the command holds them.
    assert.equal(readFileSync(cmd[1], "utf8"), s.notes());
    assert.match(s.notes(), /^ci run 7 \(PR #12\) · .*\n\nPull requests merged:\n- feat: b \(#12\)\n$/);
    assert.deepEqual(await s.localTags(), ["v0.1.0"]);
    assert.deepEqual(await s.remoteTags(), ["v0.1.0"], "the tag stays");
  });

  it("the install check asks GitHub the same five requests and one download, whatever the number of tags", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    // Eight older release tags on GitHub, each with a published Release.
    for (let i = 1; i <= 8; i++) {
      await git(s.repo, "tag", "-a", `v0.0.${i}`, "-m", `v0.0.${i}`, s.base);
      writeFileSync(join(s.state, `rel-v0.0.${i}`), "published\n");
    }
    await git(s.repo, "push", "-q", "origin", "--tags");
    const r = await s.release("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    const tagObject = await git(s.remote, "rev-parse", "refs/tags/v0.1.0");
    assert.deepEqual(s.github.requests, [
      "GET /repos/owner/fushi/git/matching-refs/tags/v0.1.0",
      "GET /repos/owner/fushi/releases",
      `GET /repos/owner/fushi/git/tags/${tagObject}`,
      `GET /repos/owner/fushi/compare/${s.merge}...main`,
      `GET /repos/owner/fushi/tarball/${s.merge}`,
    ]);
    assert.deepEqual(s.github.downloads, [`/owner/fushi/legacy.tar.gz/${s.merge}`]);
  });

  it("a failed install check leaves the Release a pre-release, says why, prints the publish command and exits at install-check", {
    timeout: TEST_MS,
  }, async (t) => {
    const publish = /^ {2}gh release edit v0\.1\.0 --draft=false --prerelease=false --latest$/m;
    const unpublished = async (s: Setup, r: { code: number | null; out: string; err: string }) => {
      assert.equal(r.code, 1, r.err);
      assert.match(r.out, /release: created v0\.1\.0's GitHub Release as a pre-release\n/);
      assert.match(
        r.err,
        /release: v0\.1\.0 is pushed and stays; its GitHub Release stays a pre-release, so FUSHI won't install it\./,
      );
      assert.match(r.err, /release: once you're sure it installs, publish it by hand:/);
      assert.match(r.err, publish);
      assert.doesNotMatch(r.out, /install check passed|published v0\.1\.0/);
      assert.ok(!s.ghLog().some((l) => l.startsWith("release edit")), "not published");
      assert.equal(s.releaseState("v0.1.0"), "prerelease");
      assert.deepEqual(await s.remoteTags(), ["v0.1.0"], "the tag stays");
    };
    // GitHub's download lacks files the tag has, and has one it hasn't.
    const s = await setup(t);
    const top = "owner-fushi-0000000/";
    s.github.archive = makeTar([
      { name: top, type: "dir" },
      { name: `${top}README.md`, content: "a\n" },
      { name: `${top}stray.txt`, content: "x\n" },
    ]);
    const r = await s.release("0.1.0");
    await unpublished(s, r);
    assert.match(
      r.err,
      /release: FAILED at install-check: the files FUSHI unpacked from GitHub's download of v0\.1\.0 aren't the tag's \(git ls-tree\): missing 3: \.node-version feature\.txt tools\/schema\.ts; extra 1: stray\.txt\n/,
    );
    // GitHub refuses the download (as it answered FUSHI's v0.2.3–v0.2.6 with 415).
    const s2 = await setup(t);
    s2.github.tarballStatus = 415;
    const r2 = await s2.release("0.1.0");
    await unpublished(s2, r2);
    assert.match(
      r2.err,
      /release: FAILED at install-check: FUSHI couldn't install v0\.1\.0 from GitHub \(step download\): couldn't download v0\.1\.0: GitHub answered 415 for \/repos\/owner\/fushi\/tarball\/[0-9a-f]{40}\n/,
    );
    // Not the refusal GitHub's cache explains: no retry, one try only.
    assert.doesNotMatch(r2.out, /checking again/);
    assert.equal(s2.github.count("releases"), 1, "checked once");
    // The Release isn't the pre-release the check may look past (here: a draft, which GitHub lists to no
    // install): the tag's own check refuses it, after the one retry GitHub's cache could explain.
    const s3 = await setup(t);
    s3.github.releaseOf = () => null;
    const r3 = await s3.release("0.1.0");
    assert.equal(r3.code, 1);
    assert.match(
      r3.err,
      /FAILED at install-check: FUSHI couldn't install v0\.1\.0 from GitHub \(step tag\): v0\.1\.0 has no published GitHub Release\./,
    );
    assert.match(r3.err, publish);
    assert.equal(r3.out.match(/checking again in 1 s/g)?.length, 1, r3.out);
    assert.equal(s3.github.count("releases"), 2, "tried, then once more");
  });

  it("the install check tries again while GitHub's cached answers don't show the new Release yet, then passes", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    // GitHub's first release lists predate the new Release (its unauthenticated answers are cached 60 s).
    const shown = s.github.releaseOf;
    let lists = 0;
    s.github.releaseOf = (tag) => (tag === "v0.1.0" && ++lists <= 2 ? null : shown(tag));
    const r = await s.release("0.1.0", "", { FUSHI_RELEASE_CHECK_WAIT: "1", FUSHI_RELEASE_CHECK_FOR: "3" });
    assert.equal(r.code, 0, r.err + r.out);
    const again =
      "release: GitHub doesn't show v0.1.0's Release yet (its API answers are cached up to 60 s); checking again in 1 s\n";
    assert.ok(
      r.out.includes(
        `release: created v0.1.0's GitHub Release as a pre-release\nrelease: install check: anonymous (public repo)\n${again}${again}release: install check passed: v0.1.0 `,
      ),
      r.out,
    );
    assert.match(r.out, /release: published v0\.1\.0 on GitHub\n/);
    assert.equal(s.releaseState("v0.1.0"), "published");
    assert.equal(s.github.count("releases"), 3, "two refusals, then the pass");
    assert.equal(s.github.downloads.length, 1, "downloaded once");
    assert.equal(s.github.authorized, 0, "no token sent");
  });

  it("a failing release edit leaves the checked Release a pre-release, prints the publish command and exits at publish", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    writeFileSync(join(s.state, "edit-exit"), "1\n");
    const r = await s.release("0.1.0");
    assert.equal(r.code, 1, r.err);
    assert.match(r.out, /release: install check passed: v0\.1\.0 /);
    assert.match(
      r.err,
      /release: v0\.1\.0 passed its install check but stays a pre-release; publish it by hand:/,
    );
    assert.match(r.err, /^ {2}gh release edit v0\.1\.0 --draft=false --prerelease=false --latest$/m);
    assert.match(r.err, /release: FAILED at publish: gh release edit v0\.1\.0 failed/);
    assert.equal(s.releaseState("v0.1.0"), "prerelease");
    assert.deepEqual(await s.remoteTags(), ["v0.1.0"]);
  });

  it("refuses a HEAD that isn't a PR's merge commit: every change reaches main through a PR", {
    timeout: TEST_MS,
  }, async (t) => {
    const through = /every change reaches main through a PR/;
    // A commit pushed straight to main.
    const s = await setup(t);
    writeFileSync(join(s.repo, "README.md"), "c\n");
    await git(s.repo, "commit", "-q", "-am", "c");
    await git(s.repo, "push", "-q", "origin", "main");
    await refused(s, await s.release("0.1.0"), "ci", through);
    // A merge no PR merged: gh knows none, or only other PRs.
    const s2 = await setup(t);
    s2.gh.pr([]);
    await refused(s2, await s2.release("0.1.0"), "ci", through);
    s2.gh.pr([{ number: 11, headRefOid: s2.prHead, mergeCommit: { oid: "e".repeat(40) } }]);
    await refused(s2, await s2.release("0.1.0"), "ci", through);
    // The PR merged as HEAD, but its head isn't the merge's second parent.
    s2.gh.pr([{ number: 12, headRefOid: "f".repeat(40), mergeCommit: { oid: s2.merge } }]);
    await refused(s2, await s2.release("0.1.0"), "ci", /PR #12's head f{12} isn't HEAD's second parent/);
  });

  it("refuses when the PR's CI hasn't passed: missing, still running, failed, or not the PR's run", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    s.gh.runs([]);
    await refused(s, await s.release("0.1.0"), "ci", /PR #12 has no CI run for its head [0-9a-f]{12}/);
    s.gh.runs([{ databaseId: 7 }]);
    s.gh.run({ status: "in_progress", conclusion: null });
    await refused(s, await s.release("0.1.0"), "ci", /CI run 7 \(PR #12\) is still in_progress/);
    s.gh.run({ conclusion: "failure" });
    await refused(s, await s.release("0.1.0"), "ci", /CI run 7 \(PR #12\) ended failure/);
    s.gh.run({ event: "push" });
    await refused(s, await s.release("0.1.0"), "ci", /CI run 7 \(PR #12\) is a push run, not pull_request/);
    s.gh.run({ head_sha: "d".repeat(40) });
    await refused(s, await s.release("0.1.0"), "ci", /CI run 7 tested head d{12}, not PR #12's head/);
  });

  // Three tests, a world each: one test with all three worlds and their five releases ran past the 120 s
  // test timeout once on a loaded Mac.
  it("takes the PR head's latest CI run by startedAt, whatever order gh lists them in: past a cancelled older duplicate", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    const cancelled = { status: "completed", conclusion: "cancelled" };
    // A push that started CI twice: the older run cancelled, the newer one passed. gh lists the older first.
    s.gh.runs([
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
    ]);
    s.gh.runOf(44921634673, cancelled);
    s.gh.runOf(44921636070);
    const r = await s.release("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(
      r.out,
      /release: PR #12's head has 2 CI runs; the latest is run 44921636070 \(attempt 1\)\n/,
    );
    assert.match(r.out, /release: CI run 44921636070 passed for PR #12/);
    assert.ok(s.ghLog().includes("api repos/{owner}/{repo}/actions/runs/44921636070"));
    assert.ok(
      !s.ghLog().includes("api repos/{owner}/{repo}/actions/runs/44921634673"),
      "the older run unread",
    );
    assert.match(s.notes(), /^ci run 44921636070 \(PR #12\) · /);
  });

  it("takes the PR head's latest CI run by startedAt: to a re-run older run", {
    timeout: TEST_MS,
  }, async (t) => {
    // The older run re-run: its startedAt is its newest attempt's, now the latest; the newer run failed.
    const s2 = await setup(t);
    s2.gh.runs([
      { databaseId: 9, attempt: 1, createdAt: "2026-11-21T15:54:14Z", startedAt: "2026-11-21T15:54:14Z" },
      { databaseId: 8, attempt: 2, createdAt: "2026-11-21T15:54:13Z", startedAt: "2026-11-21T16:30:00Z" },
    ]);
    s2.gh.runOf(9, { conclusion: "failure" });
    s2.gh.runOf(8);
    const r2 = await s2.release("0.1.0");
    assert.equal(r2.code, 0, r2.err + r2.out);
    assert.match(r2.out, /the latest is run 8 \(attempt 2\)/);
    assert.match(s2.notes(), /^ci run 8 \(PR #12\) · /);
  });

  it("takes the PR head's latest CI run by startedAt: to the higher id on a tie, by createdAt without startedAt", {
    timeout: TEST_MS,
  }, async (t) => {
    // The same startedAt: the higher id. The latest is what counts: cancelled refuses, though 8 passed.
    const s3 = await setup(t);
    const cancelled = { status: "completed", conclusion: "cancelled" };
    const at = "2026-11-21T15:54:13Z";
    s3.gh.runs([
      { databaseId: 8, attempt: 1, createdAt: at, startedAt: at },
      { databaseId: 9, attempt: 1, createdAt: at, startedAt: at },
    ]);
    s3.gh.runOf(8);
    s3.gh.runOf(9, cancelled);
    await refused(s3, await s3.release("0.1.0"), "ci", /CI run 9 \(PR #12\) ended cancelled/);
    // A latest run still running is still running, whatever an older one did.
    s3.gh.runOf(9, { status: "in_progress", conclusion: null });
    await refused(s3, await s3.release("0.1.0"), "ci", /CI run 9 \(PR #12\) is still in_progress/);
    // No startedAt (gh older than the field, say): createdAt orders them.
    s3.gh.runs([
      { databaseId: 9, createdAt: "2026-11-21T15:54:13Z" },
      { databaseId: 8, createdAt: "2026-11-21T15:54:14Z" },
    ]);
    const r3 = await s3.release("0.1.0");
    assert.equal(r3.code, 0, r3.err + r3.out);
    assert.match(r3.out, /the latest is run 8 \(attempt 1\)/);
  });

  it("refuses a run without a passing mac job: one from before that job, or one whose mac job didn't succeed", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    const check = { id: 70, name: "check", status: "completed", conclusion: "success" };
    s.gh.jobs([check]);
    const r = await s.release("0.1.0");
    await refused(s, r, "ci", /CI run 7 \(PR #12\) has no mac job: the \[mac\] tests didn't run/);
    assert.match(r.err, /update the PR and let CI run again/);
    s.gh.jobs([check, { id: 71, name: "mac", status: "completed", conclusion: "skipped" }]);
    await refused(s, await s.release("0.1.0"), "ci", /CI run 7 \(PR #12\)'s mac job is completed, skipped/);
    s.gh.jobs([check, { id: 71, name: "mac", status: "in_progress", conclusion: null }]);
    await refused(s, await s.release("0.1.0"), "ci", /CI run 7 \(PR #12\)'s mac job is in_progress, -/);
  });

  // A world per test: one test with these three worlds and their three releases took 71 to 91 s of its
  // 120 s test timeout, and ran past it on a loaded Mac.
  // Queued still, so the run is in progress; then cancelled before it got a runner, so the run failed.
  for (const [mac, run] of [
    [QUEUED, { status: "in_progress", conclusion: null }],
    [NEVER_STARTED, { conclusion: "failure" }],
  ] as const) {
    it(`--mac-local, with a mac job that never got a runner (${mac.status}, ${mac.conclusion ?? "-"}) and every other job passed, runs the [mac] tests here once and tags, saying so`, {
      timeout: TEST_MS,
    }, async (t) => {
      const s = await setup(t);
      s.gh.run(run);
      s.gh.jobs(allJobs(mac));
      writeFileSync(join(s.state, "mac.log"), macLog(3));
      const r = await s.releaseMacLocal("0.1.0");
      assert.equal(r.code, 0, r.err + r.out);
      assert.match(
        r.out,
        new RegExp(
          `release: CI run 7 passed for PR #12 but for its mac job, which never got a runner \\(${mac.status}, ${mac.conclusion ?? "-"}\\), tested on [0-9a-f]{12} as it landed: every other job succeeded\n`,
        ),
      );
      assert.match(r.out, /release: --mac-local: 3 \[mac\] tests passed on this Mac, none skipped\n/);
      assert.equal(
        s.ran(),
        "install --frozen-lockfile --offline\ntest:mac\n",
        "installed offline, then ran once",
      );
      const line = `ci run 7 (PR #12) · mac: local, 3 tests (CI runner unavailable) · node ${NODE_VERSION} · schema 7 · floor 5`;
      assert.equal(await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"), `v0.1.0\n\n${line}`);
      assert.equal(await git(s.remote, "rev-parse", "v0.1.0^{commit}"), s.merge);
      // Steps 5 to 9 as without it: the notes, the pre-release, the install check, then published.
      assert.equal(s.notes(), `${line}\n\nPull requests merged:\n- feat: b (#12)\n`);
      assert.match(r.out, /release: install check passed: v0\.1\.0 /);
      assert.equal(s.releaseState("v0.1.0"), "published");
    });
  }

  it("--mac-local, when the offline install fails, installs with --prefer-offline, then runs the [mac] tests here once", {
    timeout: TEST_MS,
  }, async (t) => {
    // An offline install that fails (pnpm's store lacks a package) is tried again with --prefer-offline.
    const s = await setup(t);
    s.gh.run({ conclusion: "failure" });
    s.gh.jobs(allJobs(NEVER_STARTED));
    writeFileSync(join(s.state, "mac.log"), macLog(2));
    writeFileSync(join(s.state, "offline-exit"), "1\n");
    const r = await s.releaseMacLocal("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(
      s.ran(),
      "install --frozen-lockfile --offline\ninstall --frozen-lockfile --prefer-offline\ntest:mac\n",
    );
    assert.match(
      await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"),
      /· mac: local, 2 tests \(CI runner unavailable\) ·/,
    );
  });

  it("--mac-local refuses a mac job that ran in CI and failed, or was cancelled after it started", {
    timeout: TEST_MS,
  }, async (t) => {
    const failed =
      /FAILED at ci: mac failed in CI; --mac-local is only for a mac job that never got a runner/;
    const s = await setup(t);
    s.gh.run({ conclusion: "failure" });
    s.gh.jobs(allJobs(ran("failure")));
    writeFileSync(join(s.state, "mac.log"), macLog(3));
    const r = await s.releaseMacLocal("0.1.0");
    await refused(s, r, "ci", failed);
    assert.match(r.err, /CI run 7's mac job is completed, failure, after it got a runner/);
    // Cancelled once it had a runner (by hand, or at its timeout): it ran, so it isn't excused.
    s.gh.run({ conclusion: "cancelled" });
    s.gh.jobs(allJobs(ran("cancelled")));
    const r2 = await s.releaseMacLocal("0.1.0");
    await refused(s, r2, "ci", failed);
    assert.match(r2.err, /CI run 7's mac job is completed, cancelled, after it got a runner/);
    // Cancelled with no runner but a step begun: it started.
    s.gh.jobs(
      allJobs({
        ...NEVER_STARTED,
        steps: [{ name: "Set up job", status: "completed", conclusion: "cancelled" }],
      }),
    );
    await refused(s, await s.releaseMacLocal("0.1.0"), "ci", failed);
    // Running on a runner now: not --mac-local's either.
    s.gh.run({ status: "in_progress", conclusion: null });
    s.gh.jobs(allJobs({ ...ran("success"), status: "in_progress", conclusion: null }));
    await refused(
      s,
      await s.releaseMacLocal("0.1.0"),
      "ci",
      /CI run 7's mac job is running \(in_progress, -\): let it finish; --mac-local is only for a mac job that never got a runner/,
    );
  });

  it("--mac-local refuses when a job other than mac didn't pass, or the run lacks one", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    s.gh.run({ conclusion: "failure" });
    const jobs = allJobs(NEVER_STARTED);
    s.gh.jobs(jobs.map((j) => (j.name === "lint" ? { ...j, conclusion: "failure" } : j)));
    writeFileSync(join(s.state, "mac.log"), macLog(3));
    const r = await s.releaseMacLocal("0.1.0");
    await refused(
      s,
      r,
      "ci",
      /CI run 7 \(PR #12\): its lint job is completed, failure, not completed, success; --mac-local excuses only the mac job/,
    );
    // The gate failed with a shard, and one shard is still running.
    s.gh.jobs(
      jobs.map((j) =>
        j.name === "check" || j.name === "test (2/3)"
          ? { ...j, conclusion: "failure" }
          : j.name === "test (3/3)"
            ? { ...j, status: "in_progress", conclusion: null }
            : j,
      ),
    );
    await refused(
      s,
      await s.releaseMacLocal("0.1.0"),
      "ci",
      /its test \(2\/3\) job is completed, failure, not completed, success; its test \(3\/3\) job is in_progress, -, not completed, success; its check job is completed, failure, not completed, success; --mac-local/,
    );
    // No check job at all (the gate never ran): the mac job's isn't the only thing missing.
    s.gh.jobs(jobs.filter((j) => j.name !== "check"));
    await refused(
      s,
      await s.releaseMacLocal("0.1.0"),
      "ci",
      /CI run 7 \(PR #12\): it has no check job; --mac-local/,
    );
    // No mac job (a run from before it): as without --mac-local.
    s.gh.jobs(allJobs(null));
    await refused(s, await s.releaseMacLocal("0.1.0"), "ci", /CI run 7 \(PR #12\) has no mac job/);
  });

  it("without --mac-local, a mac job that never got a runner refuses and names --mac-local", {
    timeout: TEST_MS,
  }, async (t) => {
    const named =
      /release: FAILED at ci: CI's mac job never got a runner \(GitHub macOS capacity\); re-run it, or use --mac-local to run the \[mac\] tests here\n/;
    const s = await setup(t);
    s.gh.run({ status: "in_progress", conclusion: null });
    s.gh.jobs(allJobs(QUEUED));
    await refused(s, await s.release("0.1.0"), "ci", named);
    s.gh.run({ conclusion: "failure" });
    s.gh.jobs(allJobs(NEVER_STARTED));
    await refused(s, await s.release("0.1.0"), "ci", named);
    // Another job failed too: --mac-local wouldn't help, so the run's failure is what it says.
    s.gh.jobs(allJobs(NEVER_STARTED).map((j) => (j.name === "lint" ? { ...j, conclusion: "failure" } : j)));
    const r = await s.release("0.1.0");
    await refused(s, r, "ci", /CI run 7 \(PR #12\) ended failure/);
    assert.doesNotMatch(r.err, /--mac-local/);
  });

  it("--mac-local with a mac job that passed in CI isn't needed: it says so and releases as without it", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    s.gh.jobs(allJobs(ran("success")));
    const r = await s.releaseMacLocal("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(
      r.out,
      /release: --mac-local isn't needed: CI run 7's mac job passed, so the \[mac\] tests ran in CI; releasing as without it\n/,
    );
    assert.match(
      r.out,
      /release: CI run 7 passed for PR #12, tested on [0-9a-f]{12} as it landed, with its mac job/,
    );
    assert.equal(s.ran(), "", "pnpm never ran");
    assert.equal(
      await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"),
      `v0.1.0\n\nci run 7 (PR #12) · node ${NODE_VERSION} · schema 7 · floor 5`,
    );
  });

  it("--mac-local refuses, with no tag, when a [mac] test skips here, none ran, one failed, or this isn't macOS", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    s.gh.run({ conclusion: "failure" });
    s.gh.jobs(allJobs(NEVER_STARTED));
    const noTag = async (r: { code: number | null; err: string }, reason: RegExp) => {
      assert.equal(r.code, 1, r.err);
      assert.match(r.err, reason);
      assert.deepEqual(await s.localTags(), [], "no new local tag");
      assert.deepEqual(await s.remoteTags(), [], "no tag on the remote");
      assert.ok(!s.ghLog().some((l) => l.startsWith("release ")), "no GitHub Release");
    };
    // One [mac] test of three skipped itself: it would run nowhere.
    writeFileSync(join(s.state, "mac.log"), macLog(3, 1));
    const r = await s.releaseMacLocal("0.1.0");
    await noTag(
      r,
      /release: FAILED at mac-local: pnpm test:mac skipped some \[mac\] tests: every one must run on the Mac \(no 'ℹ skipped 0'\)\n/,
    );
    assert.match(r.err, /﹣ \[mac\] case 0/, "names the skipped test");
    assert.match(s.ran(), /test:mac\n$/);
    // No [mac] test at all: only the files' own top-level passes.
    writeFileSync(join(s.state, "mac.log"), macLog(0));
    await noTag(await s.releaseMacLocal("0.1.0"), /FAILED at mac-local: pnpm test:mac ran 0 \[mac\] tests/);
    // A failing run.
    writeFileSync(join(s.state, "mac.log"), macLog(3));
    writeFileSync(join(s.state, "mac-exit"), "1\n");
    await noTag(await s.releaseMacLocal("0.1.0"), /FAILED at mac-local: pnpm test:mac exited 1/);
    // Not macOS: refused before anything is asked or run.
    rmSync(join(s.state, "mac-exit"));
    rmSync(join(s.state, "log"));
    rmSync(join(s.state, "gh.log"));
    await refused(
      s,
      await s.releaseMacLocal("0.1.0", "Linux"),
      "setup",
      /--mac-local runs the \[mac\] tests on this machine, which must be macOS; uname says Linux/,
    );
    assert.deepEqual(s.ghLog(), [], "gh never asked");
  });

  it("releases a squash commit on main: the PR merged as it, CI tested its files on its base", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { squash: true });
    assert.equal(await git(s.repo, "rev-list", "--count", "--merges", "HEAD"), "0", "linear history");
    const r = await s.release("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(
      r.out,
      /release: CI run 7 passed for PR #12, tested on [0-9a-f]{12} as it landed, with its mac job/,
    );
    assert.match(r.out, /release: published v0\.1\.0 on GitHub\n/);
    assert.equal(await git(s.remote, "rev-parse", "v0.1.0^{commit}"), s.merge);
    // gh was asked the same as for a merge commit: the run is at the PR's head, not at HEAD.
    assert.deepEqual(s.ghLog().slice(0, 2), [
      `pr list --state merged --base main --search ${s.merge} --json number,headRefOid,mergeCommit`,
      `run list --workflow CI --event pull_request --commit ${s.prHead} --limit 20 --json databaseId,startedAt,createdAt,attempt`,
    ]);
    // The notes take the squash commit's subject, its (#12) this repo's PR.
    assert.equal(
      s.notes(),
      `ci run 7 (PR #12) · node ${NODE_VERSION} · schema 7 · floor 5\n\nPull requests merged:\n- feat: b (#12)\n`,
    );
  });

  it("refuses a squash or merge commit whose files aren't the ones CI tested", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { squash: true });
    s.gh.tested([s.base, s.prHead], "9".repeat(40));
    const r = await s.release("0.1.0");
    await refused(
      s,
      r,
      "ci",
      /the squashed commit's files aren't what CI tested \(tree [0-9a-f]{12} landed vs 9{12} tested, in run 7's merge 1234abcd1234\): update the PR and let CI run again/,
    );
    assert.ok(r.err.includes(`tree ${s.tree.slice(0, 12)} landed`), r.err);
    // A merge commit's tree is checked too.
    const s2 = await setup(t);
    s2.gh.tested([s2.base, s2.prHead], "9".repeat(40));
    await refused(
      s2,
      await s2.release("0.1.0"),
      "ci",
      /the merged commit's files aren't what CI tested \(tree /,
    );
  });

  it("refuses a squash commit on a base CI didn't test on, or whose PR CI didn't test", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { squash: true });
    s.gh.tested(["c".repeat(40), s.prHead]);
    await refused(
      s,
      await s.release("0.1.0"),
      "ci",
      /the PR's CI ran against an older main: update the PR and let CI run again \(PR #12 landed on base [0-9a-f]{12} but CI tested on base c{12}, in run 7\)/,
    );
    // CI tested the merge of another head.
    s.gh.tested([s.base, "d".repeat(40)]);
    await refused(s, await s.release("0.1.0"), "ci", /CI run 7's merge 1234abcd1234 isn't of PR #12's head/);
    // No PR merged as the squash commit.
    s.gh.tested([s.base, s.prHead]);
    s.gh.pr([{ number: 12, headRefOid: s.prHead, mergeCommit: { oid: "e".repeat(40) } }]);
    await refused(s, await s.release("0.1.0"), "ci", /isn't the commit of a PR merged into main/);
  });

  it("notes squash commits by their subjects, a (#N) kept only when this repo's PR #N is that commit", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { squash: true, squashHistory: true });
    const r = await s.release("0.2.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(
      s.notes(),
      [
        `ci run 7 (PR #12) · node ${NODE_VERSION} · schema 7 · floor 5`,
        "",
        "Pull requests merged since v0.1.0:",
        "- feat: b (#12)",
        // #5 isn't this repo's: its (#5) goes, and the #6 its title names isn't linked.
        "- fix: follow-up to PR 6",
        // This repo's #7 is another commit; it has no #8.
        "- feat: e",
        "- docs: d",
        "- fix: c (#9)",
        // A merge commit from before squash merges, as before.
        "- fix: old merge (#10)",
        // "chore: pushed straight to main" has no (#N): no PR's, so not listed.
        "",
      ].join("\n"),
    );
  });

  it("refuses a PR whose CI ran against an older main", { timeout: TEST_MS }, async (t) => {
    const older = /the PR's CI ran against an older main: update the PR and let CI run again/;
    const s = await setup(t);
    s.gh.tested(["c".repeat(40), s.prHead]);
    const r = await s.release("0.1.0");
    await refused(s, r, "ci", older);
    assert.match(r.err, /PR #12 landed on base [0-9a-f]{12} but CI tested on base c{12}, in run 7/);
    // A run whose title names no tested merge (a run from before ci.yml's run-name) can't show its base.
    s.gh.tested([s.base, s.prHead]);
    s.gh.run({ display_title: "feat: b" });
    await refused(s, await s.release("0.1.0"), "ci", older);
    // The tested merge must be of the PR's head too.
    s.gh.run();
    s.gh.tested([s.base, "d".repeat(40)]);
    await refused(s, await s.release("0.1.0"), "ci", /CI run 7's merge 1234abcd1234 isn't of PR #12's head/);
  });

  it("runs the install check with gh's token on a private repo, and says so without printing it", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t);
    writeFileSync(join(s.state, "private"), "true\n");
    const r = await s.release("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /release: install check: with a token \(private repo\)\n/);
    assert.match(r.out, /release: install check passed: v0\.1\.0 /);
    assert.ok(s.github.authorized > 0, "token sent");
    assert.ok(s.ghLog().includes("auth token"));
    assert.doesNotMatch(r.out + r.err + s.ghLog().join("\n"), /fake-gh-token|owner-token/);
    assert.equal(s.releaseState("v0.1.0"), "published");
  });

  it("refuses when gh names no GitHub repo for the Release", { timeout: TEST_MS }, async (t) => {
    const s = await setup(t);
    writeFileSync(join(s.state, "repo"), "not a repo\n");
    await refused(
      s,
      await s.release("0.1.0"),
      "repo",
      /gh repo view named no GitHub repo \(owner\/name\): notarepo/,
    );
  });

  it("refuses a dirty tree, an untracked file included", { timeout: TEST_MS }, async (t) => {
    const s = await setup(t);
    writeFileSync(join(s.repo, "stray.txt"), "x\n");
    await refused(s, await s.release("0.1.0"), "tree", /isn't clean/);
  });

  it("refuses a branch other than main", { timeout: TEST_MS }, async (t) => {
    const s = await setup(t);
    await git(s.repo, "checkout", "-q", "-b", "side");
    await refused(s, await s.release("0.1.0"), "tree", /the branch is side, not main/);
  });

  it("refuses HEAD ahead of origin/main", { timeout: TEST_MS }, async (t) => {
    const s = await setup(t);
    writeFileSync(join(s.repo, "README.md"), "b\n");
    await git(s.repo, "commit", "-q", "-am", "b");
    await refused(s, await s.release("0.1.0"), "tree", /HEAD [0-9a-f]{12} isn't origin\/main/);
  });

  it("refuses a node that doesn't match .node-version", { timeout: TEST_MS }, async (t) => {
    const s = await setup(t);
    writeFileSync(join(s.repo, ".node-version"), "1.2.3\n");
    await git(s.repo, "commit", "-q", "-am", "old node");
    await git(s.repo, "push", "-q", "origin", "main");
    await refused(s, await s.release("0.1.0"), "node", /\.node-version says 1\.2\.3/);
  });

  it("refuses a version that isn't semver", { timeout: TEST_MS }, async (t) => {
    const s = await setup(t);
    await refused(s, await s.release("1.2"), "version", /isn't semver/);
    await refused(s, await s.release("v1.02.0"), "version", /isn't semver/);
  });

  it("refuses an existing tag, local or only on the remote", { timeout: TEST_MS }, async (t) => {
    const s = await setup(t);
    await git(s.repo, "tag", "-a", "v0.1.0", "-m", "v0.1.0");
    await refused(s, await s.release("0.1.0"), "version", /v0\.1\.0 already exists/, ["v0.1.0"]);

    const s2 = await setup(t);
    await git(s2.repo, "tag", "-a", "v0.1.0", "-m", "v0.1.0");
    await git(s2.repo, "push", "-q", "origin", "refs/tags/v0.1.0");
    await git(s2.repo, "tag", "-d", "v0.1.0");
    const r = await s2.release("v0.1.0");
    assert.equal(r.code, 1);
    assert.match(r.err, /release: FAILED at version: v0\.1\.0 already exists/);
    assert.deepEqual(await s2.localTags(), []);
    assert.deepEqual(await s2.remoteTags(), ["v0.1.0"]);
  });

  it("refuses a version not above the newest tag, compared numerically", { timeout: TEST_MS }, async (t) => {
    const s = await setup(t);
    await git(s.repo, "tag", "-a", "v0.10.0", "-m", "v0.10.0");
    await refused(s, await s.release("0.9.0"), "version", /v0\.9\.0 isn't above the newest tag v0\.10\.0/, [
      "v0.10.0",
    ]);
    // A newer tag only on the remote counts too.
    const s2 = await setup(t);
    await git(s2.repo, "tag", "-a", "v2.0.0", "-m", "v2.0.0");
    await git(s2.repo, "push", "-q", "origin", "refs/tags/v2.0.0");
    await git(s2.repo, "tag", "-d", "v2.0.0");
    const r = await s2.release("1.0.0");
    assert.equal(r.code, 1);
    assert.match(r.err, /release: FAILED at version: v1\.0\.0 isn't above the newest tag v2\.0\.0/);
    assert.deepEqual(await s2.remoteTags(), ["v2.0.0"]);
  });

  it("--local, with no CI run at all, checks HEAD in a fresh clone here as CI would, tags 'ci: local' with the counts, and releases as without it", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { squash: true, local: true });
    // GitHub Actions ran nothing; --local never asks.
    s.gh.runs([]);
    // An ignored file in this checkout (the tree is clean all the same) doesn't reach the clone.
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
    assert.match(
      r.out,
      /release: --local: HEAD [0-9a-f]{12} \(PR #12\) passed here: install, typecheck, lint, vocab:check, test 9\/10, 1 skipped · mac 3\/3\n/,
    );
    // Each check once, in that order, after the offline install.
    assert.equal(
      s.ran(),
      "install --frozen-lockfile --offline\nexec node --version\ntypecheck\nlint\nvocab:check\ntest\ntest:mac\n",
    );
    // All in the clone: not this checkout, at HEAD, clean, without the ignored file; the full suite unsharded and
    // without the real LaunchAgent test, the vocabulary check given the list.
    const ran = s.where();
    assert.equal(ran.length, 5);
    for (const w of ran) {
      assert.match(w.dir, /\/fushi-release-local\.[^/]+\/clone$/);
      assert.deepEqual([w.head, w.dirty, w.leak], [s.merge, "0", "-"]);
    }
    assert.deepEqual(
      ran.map((w) => [w.shard, w.launchd]),
      [
        ["1/3", "1"],
        ["1/3", "1"],
        ["1/3", "1"],
        ["-", "-"],
        ["1/3", "1"],
      ],
    );
    assert.equal(ran[2]?.vocab, join(s.t, ".config", "fushi", "private-vocab.txt"));
    // Each [mac] test runs once: the full suite skips them (on a Mac it would run them all), and test:mac, held
    // to the mac job's rules, runs them.
    assert.deepEqual(
      ran.map((w) => w.skip),
      ["-", "-", "-", "\\[mac\\]", "-"],
    );
    // The clone and its logs are gone.
    assert.deepEqual(s.localDirs(), []);
    assert.ok(!existsSync(ran[0]?.dir ?? ""));
    // The tag says where it was checked, with node's counts, and nothing of this machine's.
    const line = `ci: local (PR #12) · test 9/10, 1 skipped · mac 3/3 · node ${NODE_VERSION} · schema 7 · floor 5`;
    assert.equal(await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"), `v0.1.0\n\n${line}`);
    assert.equal(await git(s.remote, "rev-parse", "v0.1.0^{commit}"), s.merge);
    assert.equal(
      s.notes(),
      `${line}\n\nVerified locally, because CI was unavailable: tools/release.sh --local ran the install, typecheck, lint, the vocabulary check, the full suite and the [mac] tests on a fresh clone of this commit, instead of the PR's CI run.\n\nPull requests merged:\n- feat: b (#12)\n`,
    );
    // gh: the PR merged as HEAD, then steps 5 to 9 as without --local; no CI run, job or tested merge.
    const log = s.ghLog();
    assert.equal(
      log[0],
      `pr list --state merged --base main --search ${s.merge} --json number,headRefOid,mergeCommit`,
    );
    assert.ok(!log.some((l) => /^run |actions\/runs|\/commits\//.test(l)), log.join("\n"));
    assert.match(r.out, /release: install check passed: v0\.1\.0 /);
    assert.equal(s.releaseState("v0.1.0"), "published");
    // A clean run with nothing skipped: N/N.
    const s2 = await setup(t, { squash: true, local: true });
    writeFileSync(join(s2.state, "test.log"), nodeTestLog({ pass: 10 }));
    const r2 = await s2.releaseLocal("0.1.0");
    assert.equal(r2.code, 0, r2.err + r2.out);
    assert.match(
      await git(s2.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"),
      /\n\nci: local \(PR #12\) · test 10\/10 · mac 3\/3 · node /,
    );
  });

  it("--local refuses when a check fails or breaks CI's rules, with no tag or Release, its logs kept", {
    timeout: TEST_MS,
  }, async (t) => {
    const cases: [string, (state: string) => void, RegExp, string][] = [
      [
        "typecheck",
        (d) => writeFileSync(join(d, "typecheck-exit"), "2\n"),
        /pnpm typecheck exited 2\n/,
        "typecheck",
      ],
      ["lint", (d) => writeFileSync(join(d, "lint-exit"), "1\n"), /pnpm lint exited 1\n/, "lint"],
      [
        "node",
        (d) => writeFileSync(join(d, "node-version"), "v1.2.3\n"),
        new RegExp(`pnpm's scripts run node v1\\.2\\.3, not ${NODE_VERSION.replaceAll(".", "\\.")} `),
        "node",
      ],
      [
        "a vocabulary check that skips",
        (d) => writeFileSync(join(d, "vocab.log"), nodeTestLog({ pass: 1, skipped: 1 })),
        /pnpm vocab:check skipped 1 tests: every one must run here/,
        "vocab",
      ],
      [
        "a failing vocabulary check",
        (d) => {
          writeFileSync(join(d, "vocab.log"), nodeTestLog({ pass: 1, failed: ["test/a.test.ts"] }));
          writeFileSync(join(d, "vocab-exit"), "1\n");
        },
        /pnpm vocab:check exited 1, 1 failed and 0 cancelled\n/,
        "vocab",
      ],
      [
        "a todo test",
        (d) => writeFileSync(join(d, "test.log"), nodeTestLog({ pass: 9, todo: 1 })),
        /pnpm test has 1 todo tests, which CI refuses\n/,
        "test",
      ],
      [
        "counts that don't add up",
        (d) =>
          writeFileSync(join(d, "test.log"), nodeTestLog({ pass: 9 }).replace("ℹ tests 9", "ℹ tests 12")),
        /pnpm test has counts that don't add up: 9 passed, 0 failed, 0 cancelled, 0 skipped of 12\n/,
        "test",
      ],
      [
        "no counts",
        (d) => writeFileSync(join(d, "test.log"), "boom\n"),
        /pnpm test has no 'ℹ tests N' line\n/,
        "test",
      ],
      [
        "an exit without a failed test",
        (d) => writeFileSync(join(d, "test-exit"), "1\n"),
        /pnpm test exited 1, with no test failed\n/,
        "test",
      ],
      [
        "a skipped [mac] test",
        (d) => writeFileSync(join(d, "mac.log"), macLog(3, 1)),
        /pnpm test:mac skipped 1 tests: every one must run here \(no 'ℹ skipped 0'\)\n/,
        "mac",
      ],
      [
        "no [mac] test",
        (d) => writeFileSync(join(d, "mac.log"), macLog(0)),
        /pnpm test:mac ran 0 \[mac\] tests\n/,
        "mac",
      ],
      // A property test's counterexample is a real bug, never a flake (v0.3.36 passed one as a flake on its
      // re-run): refused at once, its seed and path printed, nothing run again, beside a plain failure too.
      [
        "a property test's counterexample in the full suite",
        (d) => {
          writeFileSync(
            join(d, "test.log"),
            nodeTestLog({
              pass: 8,
              failed: ["test/b.test.ts"],
              property: [{ at: "test/a.test.ts", seed: 1632275904, path: "331:8:10:10:10" }],
            }),
          );
          writeFileSync(join(d, "test-exit"), "1\n");
        },
        /release: --local: pnpm test: property test failed: test\/a\.test\.ts: seed 1632275904, path "331:8:10:10:10"\n[\s\S]*FAILED at local: pnpm test: a property test failed \(fast-check found a counterexample\): a real bug, never a flake, so nothing is run again\n/,
        "test",
      ],
      [
        "a property test's counterexample in the [mac] tests",
        (d) => {
          writeFileSync(
            join(d, "mac.log"),
            nodeTestLog({ pass: 2, files: 1, property: [{ at: "test/m.test.ts", seed: -7, path: "0:1" }] }),
          );
          writeFileSync(join(d, "mac-exit"), "1\n");
        },
        /release: --local: pnpm test:mac: property test failed: test\/m\.test\.ts: seed -7, path "0:1"\n[\s\S]*FAILED at local: pnpm test:mac: a property test failed/,
        "mac",
      ],
    ];
    await Promise.all(
      cases.map(async ([what, make, reason, log]) => {
        const s = await setup(t, { squash: true, local: true });
        make(s.state);
        const r = await s.releaseLocal("0.1.0");
        const kept = await refusedLocal(s, r, reason).catch((e: Error) => {
          throw new Error(`${what}: ${e.message}`);
        });
        assert.ok(existsSync(join(kept, `${log}.log`)), `${what}: its log is kept`);
        assert.doesNotMatch(s.ran(), /test:files/, `${what}: nothing run again`);
      }),
    );
  });

  it("--local: a step that prints nothing for FUSHI_RELEASE_QUIET_MAX seconds is hung: it and everything under it is killed, and the release fails", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { squash: true, local: true });
    writeFileSync(join(s.state, "test.log"), "✔ test/a.test.ts (1.5ms)\n");
    writeFileSync(join(s.state, "test-hang"), "");
    const r = await s.releaseLocal("0.1.0", { more: { FUSHI_RELEASE_QUIET_MAX: "3" } });
    assert.notEqual(r.code, 0, r.out);
    assert.match(
      r.err,
      /release: FAILED at local: test printed nothing for 3s, so it's hung: killed it and everything under it/,
    );
    const left = await spawnProcess(["/usr/bin/pgrep", "-f", "^sleep 7317$"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 5_000,
    });
    assert.equal(left.stdout.text.trim(), "", "the hung step's child is gone");
  });

  it("--local runs the files of a failed or cancelled test again, once, alone, and goes on when they pass, recording them", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { squash: true, local: true });
    // The full suite: a test failed in a.test.ts, two timed out in b.test.ts; then those two files pass.
    writeFileSync(
      join(s.state, "test.log"),
      nodeTestLog({ pass: 7, failed: ["test/a.test.ts"], cancelled: ["test/b.test.ts", "test/b.test.ts"] }),
    );
    writeFileSync(join(s.state, "test-exit"), "1\n");
    writeFileSync(join(s.state, "rerun-test.log"), nodeTestLog({ pass: 5 }));
    // The [mac] tests: one failed in m.test.ts; then it passes, alone.
    writeFileSync(join(s.state, "mac.log"), nodeTestLog({ pass: 2, failed: ["test/m.test.ts"], files: 2 }));
    writeFileSync(join(s.state, "mac-exit"), "1\n");
    writeFileSync(join(s.state, "rerun-mac.log"), nodeTestLog({ pass: 2 }));
    const r = await s.releaseLocal("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(
      r.out,
      /release: --local: pnpm test: 1 failed and 2 cancelled \(test 7\/10\), in test\/a\.test\.ts test\/b\.test\.ts; running only those files again, once\n/,
    );
    assert.match(
      r.out,
      /release: --local: pnpm test: test\/a\.test\.ts test\/b\.test\.ts passed when run again \(test 5\/5\): a flake, which the tag records\n/,
    );
    assert.match(
      r.out,
      /release: --local: pnpm test:mac: test\/m\.test\.ts passed when run again \(mac 2\/2\): a flake, which the tag records\n/,
    );
    // Only those files, once each, test:mac's with its name pattern and the real LaunchAgent test's switch.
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
      s.where().map((w) => w.launchd),
      ["-", "-", "-", "-", "-", "-", "1"],
    );
    // The full suite's files run again as it ran them, without their [mac] tests (test:mac's job).
    assert.deepEqual(
      s.where().map((w) => w.skip),
      ["-", "-", "-", "\\[mac\\]", "-", "-", "-"],
    );
    const line = `ci: local (PR #12) · test 7/10 · mac 2/3 · re-ran: test/a.test.ts test/b.test.ts (test 5/5); test/m.test.ts (mac 2/2) · node ${NODE_VERSION} · schema 7 · floor 5`;
    assert.equal(await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"), `v0.1.0\n\n${line}`);
    assert.match(
      s.notes(),
      new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n\nVerified locally, `),
    );
    assert.equal(s.releaseState("v0.1.0"), "published");
    assert.deepEqual(s.localDirs(), []);
  });

  // A world per test: one test with these six worlds and their six --local runs took 93 to 107 s of its
  // 120 s test timeout, run alone on a loaded Mac.
  it("--local refuses a file that fails again when run alone", { timeout: TEST_MS }, async (t) => {
    // The full suite's a.test.ts fails twice.
    const s = await setup(t, { squash: true, local: true });
    writeFileSync(join(s.state, "test.log"), nodeTestLog({ pass: 9, failed: ["test/a.test.ts"] }));
    writeFileSync(join(s.state, "test-exit"), "1\n");
    writeFileSync(join(s.state, "rerun-test.log"), nodeTestLog({ pass: 3, failed: ["test/a.test.ts"] }));
    writeFileSync(join(s.state, "rerun-test-exit"), "1\n");
    const kept = await refusedLocal(
      s,
      await s.releaseLocal("0.1.0"),
      /FAILED at local: pnpm test: run again, test\/a\.test\.ts exited 1, 1 failed and 0 cancelled: it failed twice, so it isn't a flake\n/,
    );
    assert.ok(existsSync(join(kept, "rerun-test.log")));
    assert.equal(s.ran().match(/^test:files /gm)?.length, 1, "run again once, never twice");
    assert.doesNotMatch(s.ran(), /test:mac/, "nothing after it");
  });

  it("--local refuses a test:mac file that fails again when run alone", { timeout: TEST_MS }, async (t) => {
    // test:mac's m.test.ts fails twice, the second time with a [mac] test skipped.
    const s2 = await setup(t, { squash: true, local: true });
    writeFileSync(join(s2.state, "mac.log"), nodeTestLog({ pass: 2, failed: ["test/m.test.ts"], files: 1 }));
    writeFileSync(join(s2.state, "mac-exit"), "1\n");
    writeFileSync(join(s2.state, "rerun-mac.log"), nodeTestLog({ pass: 1, skipped: 1 }));
    await refusedLocal(
      s2,
      await s2.releaseLocal("0.1.0"),
      /FAILED at local: pnpm test:mac: run again, test\/m\.test\.ts skipped 1 tests: every one must run here .*: it failed twice/,
    );
    assert.equal(s2.ran().match(/^test:files /gm)?.length, 1);
  });

  // A failed test that node places in test/support/ (a shared test), or in a file the clone hasn't: no test
  // file to run alone, so nothing is run again.
  for (const at of ["test/support/shared.ts", "test/gone.test.ts", "/elsewhere/test/a.test.ts"]) {
    it(`--local refuses a failure it can't run again alone: one at ${at}`, {
      timeout: TEST_MS,
    }, async (t) => {
      const s3 = await setup(t, { squash: true, local: true });
      writeFileSync(join(s3.state, "test.log"), nodeTestLog({ pass: 9, failed: ["test/a.test.ts", at] }));
      writeFileSync(join(s3.state, "test-exit"), "1\n");
      await refusedLocal(
        s3,
        await s3.releaseLocal("0.1.0"),
        new RegExp(
          `pnpm test: a failing test is at ${at.replaceAll(".", "\\.")}, in no test file of its own: there's none to run again alone\n`,
        ),
      );
      assert.doesNotMatch(s3.ran(), /test:files/);
    });
  }

  it("--local refuses failures it can't run again alone: none with a place named", {
    timeout: TEST_MS,
  }, async (t) => {
    // Failures, but no place named for them.
    const s4 = await setup(t, { squash: true, local: true });
    writeFileSync(
      join(s4.state, "test.log"),
      nodeTestLog({ pass: 9, failed: ["test/a.test.ts"] }).replace(/^test at .*\n/m, ""),
    );
    writeFileSync(join(s4.state, "test-exit"), "1\n");
    await refusedLocal(
      s4,
      await s4.releaseLocal("0.1.0"),
      /pnpm test: 1 failed and 0 cancelled, but node --test named no failing test's file\n/,
    );
  });

  it("--local refuses before anything is asked or run: without the private vocabulary list, off macOS, or with --mac-local", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { squash: true, local: true });
    const list = join(s.t, ".config", "fushi", "private-vocab.txt");
    rmSync(list);
    const none =
      /--local runs pnpm vocab:check, which needs the private vocabulary list: there is none at ~\/\.config\/fushi\/private-vocab\.txt \(set FUSHI_PRIVATE_VOCAB_FILE\), and it is never skipped/;
    await refused(s, await s.releaseLocal("0.1.0"), "setup", none);
    // An empty list is none.
    writeFileSync(list, "");
    await refused(s, await s.releaseLocal("0.1.0"), "setup", none);
    // One named by FUSHI_PRIVATE_VOCAB_FILE must be there too; then it is the one used.
    const named = join(s.t, "vocab.txt");
    await refused(
      s,
      await s.releaseLocal("0.1.0", { more: { FUSHI_PRIVATE_VOCAB_FILE: named } }),
      "setup",
      /there is none at \S+vocab\.txt/,
    );
    assert.deepEqual(s.ghLog(), [], "gh never asked");
    writeFileSync(named, "some-term\n");
    const r = await s.releaseLocal("0.1.0", { more: { FUSHI_PRIVATE_VOCAB_FILE: named } });
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(s.where().find((w) => w.vocab !== "-")?.vocab, named);

    const s2 = await setup(t, { squash: true, local: true });
    await refused(
      s2,
      await s2.releaseLocal("0.1.0", { os: "Linux" }),
      "setup",
      /--local runs the \[mac\] tests on this machine, which must be macOS; uname says Linux/,
    );
    for (const flags of [
      ["--local", "--mac-local"],
      ["--mac-local", "--local"],
    ]) {
      await refused(
        s2,
        await s2.releaseLocal("0.1.0", { flags }),
        "setup",
        /--mac-local and --local don't go together: --local runs every check here, the \[mac\] tests among them/,
      );
    }
    assert.deepEqual(s2.ghLog(), [], "gh never asked");
    const r2 = await s2.releaseLocal("0.1.0", { flags: ["--locally"] });
    assert.equal(r2.code, 2);
    assert.equal(r2.err, "usage: tools/release.sh <version> [--mac-local | --local]\n");
  });

  it("without --local, the PR's CI run decides as before, though all --local needs is there", {
    timeout: TEST_MS,
  }, async (t) => {
    const s = await setup(t, { squash: true, local: true });
    writeFileSync(join(s.bin, "uname"), fakeUname("Darwin"), { mode: 0o755 });
    s.gh.runs([]);
    await refused(s, await s.release("0.1.0"), "ci", /PR #12 has no CI run for its head [0-9a-f]{12}/);
    s.gh.runs([{ databaseId: 7 }]);
    const r = await s.release("0.1.0");
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(
      r.out,
      /release: CI run 7 passed for PR #12, tested on [0-9a-f]{12} as it landed, with its mac job/,
    );
    assert.doesNotMatch(r.out, /--local/);
    assert.equal(s.ran(), "", "pnpm never ran");
    assert.deepEqual(s.localDirs(), []);
    const line = `ci run 7 (PR #12) · node ${NODE_VERSION} · schema 7 · floor 5`;
    assert.equal(await git(s.remote, "tag", "-l", "--format=%(contents)", "v0.1.0"), `v0.1.0\n\n${line}`);
    assert.equal(s.notes(), `${line}\n\nPull requests merged:\n- feat: b (#12)\n`);
  });
});
