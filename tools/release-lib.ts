// Decision logic for tools/release.sh, shared with test/release.test.ts so every rule is unit-tested
// directly in-process while the script calls this module for the same decisions (as tools/vocab-scan.ts
// shares the vocabulary scan with CI and test/public-vocab.test.ts).
//
// Zero external dependencies (Node built-ins only): tools/release.sh runs in a dev checkout where nothing
// may be installed yet.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const OLDER_MAIN = "the PR's CI ran against an older main: update the PR and let CI run again";

function stripV(s: string): string {
  return s.startsWith("v") ? s.slice(1) : s;
}

function cmpAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parseSemver(s: string): readonly [number, number, number] | null {
  const m = SEMVER_RE.exec(s);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** True when semver `a` is strictly above semver `b` (both X.Y.Z, compared numerically). */
export function semverAbove(a: string, b: string): boolean {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i++) {
    const ai = pa[i] ?? 0;
    const bi = pb[i] ?? 0;
    if (ai > bi) return true;
    if (ai < bi) return false;
  }
  return false;
}

/** Tag names from `git ls-remote --tags origin 'v*'`, skipping peeled `^{}` lines. */
export function parseRemoteTags(lsRemoteOutput: string): string[] {
  const out: string[] = [];
  for (const line of lsRemoteOutput.split(/\r?\n/)) {
    const m = /^[0-9a-f]*\s+refs\/tags\/([^^]+)$/.exec(line);
    if (m?.[1]) out.push(m[1]);
  }
  return out;
}

export type VersionCheckResult =
  | { ok: true; version: string; tag: string; newest: string | null }
  | { ok: false; reason: string };

/**
 * Step 1: `<version>` (optional leading `v`) is semver X.Y.Z, absent locally and on origin, and strictly
 * above every existing semver `v*` tag.
 */
export function checkVersion(
  versionArg: string,
  localTags: readonly string[],
  remoteTags: readonly string[],
): VersionCheckResult {
  const version = stripV(versionArg);
  if (!SEMVER_RE.test(version)) {
    return { ok: false, reason: `${versionArg} isn't semver X.Y.Z` };
  }
  const tag = `v${version}`;
  const all = new Set<string>();
  for (const t of localTags) if (t) all.add(t);
  for (const t of remoteTags) if (t) all.add(t);
  let newest: string | null = null;
  for (const t of all) {
    if (t === tag) return { ok: false, reason: `${tag} already exists` };
    const v = stripV(t);
    if (!SEMVER_RE.test(v)) continue;
    if (newest === null || semverAbove(v, stripV(newest))) newest = t;
  }
  if (newest !== null && !semverAbove(version, stripV(newest))) {
    return { ok: false, reason: `${tag} isn't above the newest tag ${newest}` };
  }
  return { ok: true, version, tag, newest };
}

export type PrShape = "merged commit" | "squashed commit";

export function parseCommitParents(
  parentsLine: string,
  head: string,
  branch: string,
): { ok: true; base: string; second: string | null } | { ok: false; reason: string } {
  const notPr = `HEAD ${head.slice(0, 12)} isn't the commit of a PR merged into ${branch}: every change reaches main through a PR`;
  const parts = parentsLine.trim().split(/\s+/).filter(Boolean);
  const base = parts[1];
  const second = parts[2] ?? null;
  if (!base || parts.length > 3) return { ok: false, reason: notPr };
  return { ok: true, base, second };
}

export type PrMatchResult =
  | { ok: true; number: number; headRefOid: string; base: string; shape: PrShape }
  | { ok: false; reason: string };

/**
 * Step 4a: HEAD is the squash commit (1 parent) or merge commit (2 parents, second = PR head) of a PR
 * merged into `branch`, matched against `gh pr list --json number,headRefOid,mergeCommit`.
 */
export function matchPr(prJsonRaw: string, head: string, parentsLine: string, branch: string): PrMatchResult {
  const notPr = `HEAD ${head.slice(0, 12)} isn't the commit of a PR merged into ${branch}: every change reaches main through a PR`;
  const parents = parseCommitParents(parentsLine, head, branch);
  if (!parents.ok) return parents;
  let parsed: unknown;
  try {
    parsed = JSON.parse(prJsonRaw || "null");
  } catch {
    return { ok: false, reason: `can't read gh's answer: ${prJsonRaw}` };
  }
  const list = Array.isArray(parsed) ? parsed : parsed == null ? [] : [parsed];
  const match = list.find(
    (e): e is Record<string, unknown> =>
      typeof e === "object" &&
      e !== null &&
      String((e as { mergeCommit?: { oid?: unknown } }).mergeCommit?.oid) === head,
  );
  if (!match) return { ok: false, reason: notPr };
  const num = Number(match.number);
  if (!Number.isInteger(num) || num <= 0) return { ok: false, reason: notPr };
  const headRefOid = match.headRefOid == null || match.headRefOid === "" ? "-" : String(match.headRefOid);
  if (parents.second !== null) {
    if (headRefOid !== parents.second) {
      return {
        ok: false,
        reason: `PR #${num}'s head ${headRefOid.slice(0, 12)} isn't HEAD's second parent ${parents.second.slice(0, 12)}: ${notPr}`,
      };
    }
    return { ok: true, number: num, headRefOid, base: parents.base, shape: "merged commit" };
  }
  return { ok: true, number: num, headRefOid, base: parents.base, shape: "squashed commit" };
}

export interface GhRunSummary {
  databaseId?: unknown;
  startedAt?: unknown;
  createdAt?: unknown;
  attempt?: unknown;
}

export type PickCiRunResult =
  | { ok: true; runId: number; attempt: number; total: number; note: string | null }
  | { ok: false; reason: string };

/**
 * Picks the latest CI run for the PR's head: newest `startedAt` (or `createdAt` if absent), then higher
 * `databaseId` on a tie.
 */
export function pickLatestCiRun(runsJsonRaw: string, prNumber: number, prHead: string): PickCiRunResult {
  let runs: unknown;
  try {
    runs = JSON.parse(runsJsonRaw || "null");
  } catch {
    return { ok: false, reason: `can't read gh's answer: ${runsJsonRaw}` };
  }
  if (!Array.isArray(runs)) {
    return { ok: false, reason: `can't read gh's answer: ${runsJsonRaw}` };
  }
  const at = (r: GhRunSummary) => Date.parse(String(r.startedAt || r.createdAt || "")) || 0;
  const latest = (runs as GhRunSummary[])
    .filter((r) => Number(r?.databaseId) > 0)
    .sort((a, b) => at(b) - at(a) || Number(b.databaseId) - Number(a.databaseId))[0];
  if (!latest) {
    return { ok: false, reason: `PR #${prNumber} has no CI run for its head ${prHead.slice(0, 12)}` };
  }
  const runId = Number(latest.databaseId);
  const attempt = Number(latest.attempt) || 1;
  const total = runs.length;
  const note =
    total === 1
      ? null
      : `PR #${prNumber}'s head has ${total} CI runs; the latest is run ${runId} (attempt ${attempt})`;
  return { ok: true, runId, attempt, total, note };
}

export type CiRunMetaResult =
  | { ok: true; status: string; conclusion: string; tested: string }
  | { ok: false; reason: string };

/** Checks the CI run's event, `head_sha`, and the tested merge SHA at the end of `display_title`. */
export function checkCiRunMeta(
  runJsonRaw: string,
  ciRun: number,
  prNumber: number,
  prHead: string,
): CiRunMetaResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(runJsonRaw || "null");
  } catch {
    return { ok: false, reason: `can't read gh's answer for CI run ${ciRun}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: `can't read gh's answer for CI run ${ciRun}` };
  }
  const r = parsed as Record<string, unknown>;
  const field = (k: string) => (r[k] == null || r[k] === "" ? "-" : String(r[k]));
  const event = field("event");
  const status = field("status");
  const conclusion = field("conclusion");
  const headSha = field("head_sha");
  const title = field("display_title");
  if (event !== "pull_request") {
    return { ok: false, reason: `CI run ${ciRun} (PR #${prNumber}) is a ${event} run, not pull_request` };
  }
  if (headSha !== prHead) {
    return {
      ok: false,
      reason: `CI run ${ciRun} tested head ${headSha.slice(0, 12)}, not PR #${prNumber}'s head ${prHead.slice(0, 12)}`,
    };
  }
  const m = / tested ([0-9a-f]{40})$/.exec(title);
  if (!m?.[1]) {
    return {
      ok: false,
      reason: `CI run ${ciRun}'s title names no tested merge (a run from before run-name): ${OLDER_MAIN}`,
    };
  }
  return { ok: true, status, conclusion, tested: m[1] };
}

export type OkOrReason = { ok: true } | { ok: false; reason: string };

/** Checks the merge commit CI tested (`refs/pull/P/merge`): its parents are `[base, prHead]` and its tree is HEAD's. */
export function checkTestedMerge(
  mergeJsonRaw: string,
  opts: {
    ciRun: number;
    prNumber: number;
    prHead: string;
    base: string;
    headTree: string;
    tested: string;
    shape: PrShape;
  },
): OkOrReason {
  let parsed: unknown;
  try {
    parsed = JSON.parse(mergeJsonRaw || "null");
  } catch {
    return { ok: false, reason: `can't read gh's answer for commit ${opts.tested.slice(0, 12)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: `can't read gh's answer for commit ${opts.tested.slice(0, 12)}` };
  }
  const obj = parsed as {
    parents?: Array<{ sha?: unknown }>;
    commit?: { tree?: { sha?: unknown } };
  };
  const str = (v: unknown) => (v == null || v === "" ? "-" : String(v));
  const testedBase = str(obj.parents?.[0]?.sha);
  const testedHead = str(obj.parents?.[1]?.sha);
  const testedTree = str(obj.commit?.tree?.sha);
  if (testedHead !== opts.prHead) {
    return {
      ok: false,
      reason: `CI run ${opts.ciRun}'s merge ${opts.tested.slice(0, 12)} isn't of PR #${opts.prNumber}'s head ${opts.prHead.slice(0, 12)}`,
    };
  }
  if (testedBase !== opts.base) {
    return {
      ok: false,
      reason: `${OLDER_MAIN} (PR #${opts.prNumber} landed on base ${opts.base.slice(0, 12)} but CI tested on base ${testedBase.slice(0, 12)}, in run ${opts.ciRun})`,
    };
  }
  if (testedTree !== opts.headTree) {
    return {
      ok: false,
      reason: `the ${opts.shape}'s files aren't what CI tested (tree ${opts.headTree.slice(0, 12)} landed vs ${testedTree.slice(0, 12)} tested, in run ${opts.ciRun}'s merge ${opts.tested.slice(0, 12)}): update the PR and let CI run again`,
    };
  }
  return { ok: true };
}

export interface GhJob {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  runner_id?: unknown;
  runner_name?: unknown;
  steps?: unknown;
}

export type MacJobKind = "none" | "passed" | "unstarted" | "running" | "ran" | "other";

/** Classifies a CI run's `mac` job: whether it passed, never got a runner, is running, or ran and failed. */
export function classifyMacJob(mac: GhJob | undefined): { kind: MacJobKind; state: string } {
  if (!mac) return { kind: "none", state: "" };
  const status = mac.status ? String(mac.status) : "-";
  const conclusion = mac.conclusion ? String(mac.conclusion) : "-";
  const state = `${status}, ${conclusion}`;
  const steps = Array.isArray(mac.steps) ? mac.steps : [];
  const runnerless = !(Number(mac.runner_id) > 0) && !mac.runner_name && steps.length === 0;
  const kind: MacJobKind =
    mac.status === "completed" && mac.conclusion === "success"
      ? "passed"
      : runnerless && ["queued", "waiting", "pending"].includes(String(mac.status)) && !mac.conclusion
        ? "unstarted"
        : runnerless && mac.status === "completed" && mac.conclusion === "cancelled"
          ? "unstarted"
          : mac.status === "in_progress"
            ? "running"
            : mac.status === "completed" && mac.conclusion !== "skipped"
              ? "ran"
              : "other";
  return { kind, state };
}

export type CiJobsResult =
  | { ok: true; runMacLocal: boolean; messages: string[] }
  | { ok: false; reason: string };

/** Judges the CI run's jobs and run outcome, with or without `--mac-local`. */
export function evaluateCiJobs(
  jobsJsonRaw: string,
  opts: {
    ciRun: number;
    prNumber: number;
    base: string;
    status: string;
    conclusion: string;
    macLocal: boolean;
  },
): CiJobsResult {
  let jobs: unknown;
  try {
    const parsed = JSON.parse(jobsJsonRaw || "null") as { jobs?: unknown } | null;
    jobs = parsed?.jobs;
  } catch {
    return { ok: false, reason: `can't read gh's answer for CI run ${opts.ciRun}'s jobs` };
  }
  if (!Array.isArray(jobs)) {
    return { ok: false, reason: `can't read gh's answer for CI run ${opts.ciRun}'s jobs` };
  }
  const list = jobs as GhJob[];
  const { kind: macKind, state: macState } = classifyMacJob(list.find((j) => j.name === "mac"));
  const others: string[] = [];
  for (const j of list) {
    if (j.name === "mac" || (j.status === "completed" && j.conclusion === "success")) continue;
    const st = `${j.status || "-"}, ${j.conclusion || "-"}`;
    others.push(`its ${String(j.name)} job is ${st}, not completed, success`);
  }
  if (!list.some((j) => j.name === "check")) others.push("it has no check job");
  if (!list.some((j) => j.name === "lint")) others.push("it has no lint job");
  if (!list.some((j) => typeof j.name === "string" && /^test \(\d+\/\d+\)$/.test(j.name))) {
    others.push("it has no test shard job");
  }

  const { ciRun, prNumber, base, status, conclusion } = opts;
  const noMac = `CI run ${ciRun} (PR #${prNumber}) has no mac job: the [mac] tests didn't run (a run from before ci.yml's mac job); update the PR and let CI run again`;
  const noRunner =
    "CI's mac job never got a runner (GitHub macOS capacity); re-run it, or use --mac-local to run the [mac] tests here";

  let effectiveMacLocal = opts.macLocal;
  const messages: string[] = [];

  if (effectiveMacLocal) {
    switch (macKind) {
      case "none":
        return { ok: false, reason: noMac };
      case "passed":
        messages.push(
          `--mac-local isn't needed: CI run ${ciRun}'s mac job passed, so the [mac] tests ran in CI; releasing as without it`,
        );
        effectiveMacLocal = false;
        break;
      case "unstarted":
        break;
      case "ran":
        return {
          ok: false,
          reason: `mac failed in CI; --mac-local is only for a mac job that never got a runner (CI run ${ciRun}'s mac job is ${macState}, after it got a runner)`,
        };
      case "running":
        return {
          ok: false,
          reason: `CI run ${ciRun}'s mac job is running (${macState}): let it finish; --mac-local is only for a mac job that never got a runner`,
        };
      default:
        return {
          ok: false,
          reason: `CI run ${ciRun} (PR #${prNumber})'s mac job is ${macState}: --mac-local is only for a mac job that never got a runner`,
        };
    }
  }

  if (effectiveMacLocal) {
    if (others.length > 0) {
      return {
        ok: false,
        reason: `CI run ${ciRun} (PR #${prNumber}): ${others.join("; ")}; --mac-local excuses only the mac job`,
      };
    }
    messages.push(
      `CI run ${ciRun} passed for PR #${prNumber} but for its mac job, which never got a runner (${macState}), tested on ${base.slice(0, 12)} as it landed: every other job succeeded`,
    );
    return { ok: true, runMacLocal: true, messages };
  }

  if (macKind === "unstarted" && others.length === 0) {
    return { ok: false, reason: noRunner };
  }
  if (status !== "completed") {
    return {
      ok: false,
      reason: `CI run ${ciRun} (PR #${prNumber}) is still ${status}; try again when it passes`,
    };
  }
  if (conclusion !== "success") {
    return { ok: false, reason: `CI run ${ciRun} (PR #${prNumber}) ended ${conclusion}` };
  }
  if (macKind === "none") return { ok: false, reason: noMac };
  if (macKind !== "passed") {
    return {
      ok: false,
      reason: `CI run ${ciRun} (PR #${prNumber})'s mac job is ${macState}, not completed, success`,
    };
  }
  messages.push(
    `CI run ${ciRun} passed for PR #${prNumber}, tested on ${base.slice(0, 12)} as it landed, with its mac job`,
  );
  return { ok: true, runMacLocal: false, messages };
}

export type TallyKind = "vocab" | "test" | "mac" | "rerun-test" | "rerun-mac";

export interface TestCounts {
  tests: number;
  pass: number;
  fail: number;
  cancelled: number;
  skipped: number;
  todo: number;
  files: number;
}

export interface TallyResult {
  counts: TestCounts | null;
  why: string | null;
  skippedLines: string[];
}

const COUNT_KEYS = ["tests", "pass", "fail", "cancelled", "skipped", "todo"] as const;

/** Parses the last `node --test` summary in `log` and checks the CI rules for `kind`. */
export function tallyTestLog(log: string, kind: TallyKind): TallyResult {
  const lines = log.split(/\r?\n/);
  const last = new Map<string, number>();
  let files = 0;
  const skippedLines: string[] = [];
  for (const line of lines) {
    const cm = /^ℹ (tests|pass|fail|cancelled|skipped|todo) ([0-9]+)$/.exec(line);
    if (cm?.[1] && cm[2] !== undefined) last.set(cm[1], Number(cm[2]));
    if (/^✔ [^ ]+\.test\.ts \([0-9.]+ms\)$/.test(line)) files++;
    if (/^ *﹣ /.test(line)) skippedLines.push(line);
  }
  for (const k of COUNT_KEYS) {
    if (!last.has(k)) {
      return { counts: null, why: `has no 'ℹ ${k} N' line`, skippedLines: [] };
    }
  }
  const counts: TestCounts = {
    tests: last.get("tests") ?? 0,
    pass: last.get("pass") ?? 0,
    fail: last.get("fail") ?? 0,
    cancelled: last.get("cancelled") ?? 0,
    skipped: last.get("skipped") ?? 0,
    todo: last.get("todo") ?? 0,
    files,
  };
  let why: string | null = null;
  let reportedSkipped: string[] = [];
  if (counts.todo !== 0) {
    why = `has ${counts.todo} todo tests, which CI refuses`;
  } else if (counts.pass + counts.fail + counts.cancelled + counts.skipped !== counts.tests) {
    why = `has counts that don't add up: ${counts.pass} passed, ${counts.fail} failed, ${counts.cancelled} cancelled, ${counts.skipped} skipped of ${counts.tests}`;
  } else if (counts.tests === 0) {
    why = "ran no tests";
  } else if (kind !== "test" && kind !== "rerun-test" && counts.skipped !== 0) {
    why = `skipped ${counts.skipped} tests: every one must run here (no 'ℹ skipped 0')`;
    reportedSkipped = skippedLines;
  } else if (kind === "mac" && counts.tests - counts.files <= 0) {
    why = "ran 0 [mac] tests";
  }
  return { counts, why, skippedLines: reportedSkipped };
}

/** Formats test counts as the tag records them: `test P/T[, S skipped]` or `mac P/T`. */
export function formatTally(kind: TallyKind, counts: TestCounts): string {
  if (kind.endsWith("mac")) {
    return `mac ${counts.pass - counts.files}/${counts.tests - counts.files}`;
  }
  if (counts.skipped === 0) {
    return `test ${counts.pass}/${counts.tests}`;
  }
  return `test ${counts.pass}/${counts.tests}, ${counts.skipped} skipped`;
}

export function failingSectionLines(log: string): string[] {
  const lines = log.split(/\r?\n/);
  const idx = lines.indexOf("✖ failing tests:");
  return idx === -1 ? [] : lines.slice(idx);
}

function normalizeTestPath(raw: string, cloneDir: string): string {
  let f = raw.replace(/^file:\/\//, "");
  if (cloneDir) {
    const prefix = cloneDir.endsWith("/") ? cloneDir : `${cloneDir}/`;
    if (f.startsWith(prefix)) f = f.slice(prefix.length);
  }
  return f;
}

export interface PropertyFailure {
  file: string;
  seed: string;
  path: string;
}

/** Each fast-check property failure (`Property failed after …` + `{ seed, path }`) in node's failing list. */
export function propertyFailures(log: string, cloneDir: string): PropertyFailure[] {
  const out: PropertyFailure[] = [];
  let file = "";
  let sawPropertyFailed = false;
  for (const line of failingSectionLines(log)) {
    if (line.startsWith("test at ")) {
      file = normalizeTestPath(line.slice(8).replace(/:[0-9]+:[0-9]+$/, ""), cloneDir);
      sawPropertyFailed = false;
      continue;
    }
    if (line.includes("Property failed after")) {
      sawPropertyFailed = true;
      continue;
    }
    if (sawPropertyFailed) {
      const m = /\{ seed: (-?[0-9]+), path: "([^"]*)"/.exec(line);
      if (m?.[1] !== undefined && m[2] !== undefined) {
        out.push({ file: file || "?", seed: m[1], path: m[2] });
        sawPropertyFailed = false;
      }
    }
  }
  return out;
}

/** Splits the files named in node's failing-tests list into clone test files vs unrunnable places. */
export function failingFiles(
  log: string,
  cloneDir: string,
  fileExists: (relPath: string) => boolean,
): { runnable: string[]; unrunnable: string[] } {
  const raw = new Set<string>();
  for (const line of failingSectionLines(log)) {
    const at = /^test at (.*):[0-9]+:[0-9]+$/.exec(line);
    if (at?.[1] !== undefined) raw.add(normalizeTestPath(at[1], cloneDir));
  }
  const sorted = [...raw].sort(cmpAscii);
  const runnable: string[] = [];
  const unrunnable: string[] = [];
  for (const f of sorted) {
    if (
      f.startsWith("test/") &&
      f.endsWith(".test.ts") &&
      !f.includes("..") &&
      !/\s/.test(f) &&
      fileExists(f)
    ) {
      runnable.push(f);
    } else {
      unrunnable.push(f);
    }
  }
  return { runnable, unrunnable };
}

export type LocalVocabResult = { ok: true } | { ok: false; reason: string; skippedLines: string[] };

export function evaluateLocalVocab(log: string, exitCode: number): LocalVocabResult {
  const t = tallyTestLog(log, "vocab");
  let why = t.why;
  if (!why && t.counts && (exitCode !== 0 || t.counts.fail + t.counts.cancelled !== 0)) {
    why = `exited ${exitCode}, ${t.counts.fail} failed and ${t.counts.cancelled} cancelled`;
  }
  if (why) {
    return { ok: false, reason: `pnpm vocab:check ${why}`, skippedLines: t.skippedLines };
  }
  return { ok: true };
}

export type LocalSuiteResult =
  | { outcome: "pass"; tallyText: string; message: string }
  | {
      outcome: "rerun";
      tallyText: string;
      files: string[];
      message: string;
      failingLines: string[];
    }
  | {
      outcome: "fail";
      reason: string;
      stderrLines: string[];
      tailLog: boolean;
    };

/** Judges one `--local` suite run (`pnpm test` or `pnpm test:mac`): pass, single-file rerun, or fail. */
export function evaluateLocalSuite(
  log: string,
  exitCode: number,
  opts: {
    label: string;
    kind: "test" | "mac";
    cloneDir: string;
    fileExists: (relPath: string) => boolean;
  },
): LocalSuiteResult {
  const { label, kind, cloneDir, fileExists } = opts;
  const t = tallyTestLog(log, kind);
  if (t.why || !t.counts) {
    return {
      outcome: "fail",
      reason: `${label} ${t.why ?? "failed"}`,
      stderrLines: t.skippedLines,
      tailLog: true,
    };
  }
  const { counts } = t;
  const tallyText = formatTally(kind, counts);
  if (counts.fail + counts.cancelled === 0) {
    if (exitCode !== 0) {
      return {
        outcome: "fail",
        reason: `${label} exited ${exitCode}, with no test failed`,
        stderrLines: [],
        tailLog: true,
      };
    }
    return { outcome: "pass", tallyText, message: `--local: ${label} passed: ${tallyText}` };
  }
  const failingLines = failingSectionLines(log).slice(0, 60);
  const props = propertyFailures(log, cloneDir);
  if (props.length > 0) {
    return {
      outcome: "fail",
      reason: `${label}: a property test failed (fast-check found a counterexample): a real bug, never a flake, so nothing is run again`,
      stderrLines: [
        ...failingLines,
        ...props.map(
          (p) =>
            `release: --local: ${label}: property test failed: ${p.file}: seed ${p.seed}, path "${p.path}"`,
        ),
      ],
      tailLog: false,
    };
  }
  const { runnable, unrunnable } = failingFiles(log, cloneDir, fileExists);
  if (runnable.length === 0 && unrunnable.length === 0) {
    return {
      outcome: "fail",
      reason: `${label}: ${counts.fail} failed and ${counts.cancelled} cancelled, but node --test named no failing test's file`,
      stderrLines: failingLines,
      tailLog: false,
    };
  }
  if (unrunnable.length > 0) {
    return {
      outcome: "fail",
      reason: `${label}: a failing test is at ${unrunnable.join(" ")}, in no test file of its own: there's none to run again alone`,
      stderrLines: failingLines,
      tailLog: false,
    };
  }
  return {
    outcome: "rerun",
    tallyText,
    files: runnable,
    message: `--local: ${label}: ${counts.fail} failed and ${counts.cancelled} cancelled (${tallyText}), in ${runnable.join(" ")}; running only those files again, once`,
    failingLines,
  };
}

export type LocalRerunResult =
  | { ok: true; again: string; message: string; entry: string }
  | { ok: false; reason: string; skippedLines: string[] };

/** Judges the single rerun of failing files under `--local`. */
export function evaluateLocalRerun(
  log: string,
  exitCode: number,
  opts: { label: string; kind: "test" | "mac"; files: readonly string[] },
): LocalRerunResult {
  const { label, kind, files } = opts;
  const rerunKind: TallyKind = kind === "mac" ? "rerun-mac" : "rerun-test";
  const t = tallyTestLog(log, rerunKind);
  const list = files.join(" ");
  if (t.why || !t.counts || t.counts.fail + t.counts.cancelled !== 0 || exitCode !== 0) {
    const why =
      t.why ?? `exited ${exitCode}, ${t.counts?.fail ?? 0} failed and ${t.counts?.cancelled ?? 0} cancelled`;
    return {
      ok: false,
      reason: `${label}: run again, ${list} ${why}: it failed twice, so it isn't a flake`,
      skippedLines: t.skippedLines,
    };
  }
  const again = formatTally(rerunKind, t.counts);
  return {
    ok: true,
    again,
    message: `--local: ${label}: ${list} passed when run again (${again}): a flake, which the tag records`,
    entry: `${list} (${again})`,
  };
}

export type MacLocalResult =
  | { ok: true; count: number; message: string }
  | { ok: false; reason: string; skippedLines: string[]; tailLog: boolean };

/** Judges `pnpm test:mac`'s output under `--mac-local`. */
export function evaluateMacLocal(log: string, exitCode: number): MacLocalResult {
  if (exitCode !== 0) {
    return { ok: false, reason: `pnpm test:mac exited ${exitCode}`, skippedLines: [], tailLog: true };
  }
  const lines = log.split(/\r?\n/);
  if (!lines.includes("ℹ fail 0")) {
    return { ok: false, reason: "pnpm test:mac has no 'ℹ fail 0'", skippedLines: [], tailLog: true };
  }
  if (!lines.includes("ℹ skipped 0")) {
    return {
      ok: false,
      reason: "pnpm test:mac skipped some [mac] tests: every one must run on the Mac (no 'ℹ skipped 0')",
      skippedLines: lines.filter((l) => /^ *﹣ /.test(l)),
      tailLog: false,
    };
  }
  let total: number | null = null;
  let files = 0;
  for (const line of lines) {
    const m = /^ℹ tests ([0-9]+)$/.exec(line);
    if (m?.[1] !== undefined) total = Number(m[1]);
    if (/^✔ [^ ]+\.test\.ts \([0-9.]+ms\)$/.test(line)) files++;
  }
  if (total === null) {
    return { ok: false, reason: "pnpm test:mac has no 'ℹ tests N' line", skippedLines: [], tailLog: false };
  }
  const count = total - files;
  if (count <= 0) {
    return { ok: false, reason: "pnpm test:mac ran 0 [mac] tests", skippedLines: [], tailLog: false };
  }
  return {
    ok: true,
    count,
    message: `--mac-local: ${count} [mac] tests passed on this Mac, none skipped`,
  };
}

export function checkRepoName(raw: string): { ok: true; repo: string } | { ok: false; reason: string } {
  const repo = raw.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo)) {
    return { ok: false, reason: `gh repo view named no GitHub repo (owner/name): ${repo}` };
  }
  return { ok: true, repo };
}

export function parseSchemaJson(
  raw: string,
): { ok: true; schema: number; floor: number } | { ok: false; reason: string } {
  try {
    const o = JSON.parse(raw) as { schema?: unknown; floor?: unknown };
    if (
      typeof o?.schema === "number" &&
      Number.isInteger(o.schema) &&
      o.schema >= 0 &&
      typeof o?.floor === "number" &&
      Number.isInteger(o.floor) &&
      o.floor >= 0
    ) {
      return { ok: true, schema: o.schema, floor: o.floor };
    }
  } catch {}
  return { ok: false, reason: `tools/schema.ts printed no schema and floor: ${raw}` };
}

export type TagMessageInput =
  | {
      mode: "local";
      prNumber: number;
      localNote: string;
      nodeVersion: string;
      schema: number;
      floor: number;
    }
  | {
      mode: "ci" | "mac-local";
      ciRun: number;
      prNumber: number;
      macCount?: number;
      nodeVersion: string;
      schema: number;
      floor: number;
    };

export function buildTagMessage(input: TagMessageInput): string {
  if (input.mode === "local") {
    return `ci: local (PR #${input.prNumber}) · ${input.localNote} · node ${input.nodeVersion} · schema ${input.schema} · floor ${input.floor}`;
  }
  const macNote =
    input.mode === "mac-local" ? ` · mac: local, ${input.macCount ?? 0} tests (CI runner unavailable)` : "";
  return `ci run ${input.ciRun} (PR #${input.prNumber})${macNote} · node ${input.nodeVersion} · schema ${input.schema} · floor ${input.floor}`;
}

export interface LogCommit {
  sha: string;
  parents: string[];
  subject: string;
  body: string;
}

/** Parses `git log --first-parent --format='%H%x1f%P%x1f%s%x1f%b%x1e'`. */
export function parseGitLogCommits(raw: string): LogCommit[] {
  const out: LogCommit[] = [];
  for (const rec of raw.split("\x1e")) {
    const trimmed = rec.replace(/^\r?\n/, "");
    if (!trimmed) continue;
    const parts = trimmed.split("\x1f");
    const sha = parts[0]?.trim() ?? "";
    if (!sha) continue;
    const parents = (parts[1] ?? "").trim().split(/\s+/).filter(Boolean);
    const subject = parts[2] ?? "";
    const body = parts[3] ?? "";
    out.push({ sha, parents, subject, body });
  }
  return out;
}

export interface NoteCandidate {
  sha: string;
  subject: string;
  title: string;
  number: string | null;
}

/** Extracts PR commits from first-parent history, omitting direct non-PR commits. */
export function extractNoteCandidates(commits: readonly LogCommit[]): NoteCandidate[] {
  const out: NoteCandidate[] = [];
  for (const c of commits) {
    if (c.parents.length >= 2) {
      const firstBodyLine = c.body.split(/\r?\n/).find((l) => /\S/.test(l)) ?? "";
      const num = /^Merge pull request #([0-9]+) /.exec(c.subject)?.[1] ?? null;
      out.push({ sha: c.sha, subject: c.subject, title: firstBodyLine, number: num });
    } else {
      const num = / \(#([0-9]+)\)$/.exec(c.subject)?.[1] ?? null;
      if (!num) continue;
      const title = c.subject.replace(/ \(#[0-9]+\)$/, "");
      out.push({ sha: c.sha, subject: c.subject, title, number: num });
    }
  }
  return out;
}

export interface NotesLookup {
  /** Merge commit SHA for this repo's PR #N, or null if this repo has no such PR. */
  pullMergeSha(prNumber: string): string | null;
  /** Title for this repo's PR #N (called only when verified and the commit has no title). */
  prTitle(prNumber: string): string | null;
}

/** Builds the GitHub Release notes markdown from first-parent commits and verified PR lookups. */
export function buildReleaseNotes(opts: {
  message: string;
  localCi: boolean;
  newest: string | null;
  commits: readonly LogCommit[];
  lookup: NotesLookup;
}): string {
  const lines: string[] = [opts.message, ""];
  if (opts.localCi) {
    lines.push(
      "Verified locally, because CI was unavailable: tools/release.sh --local ran the install, typecheck, lint, the vocabulary check, the full suite and the [mac] tests on a fresh clone of this commit, instead of the PR's CI run.",
      "",
    );
  }
  lines.push(opts.newest ? `Pull requests merged since ${opts.newest}:` : "Pull requests merged:");
  const entries: string[] = [];
  for (const c of extractNoteCandidates(opts.commits)) {
    const ours = c.number !== null && opts.lookup.pullMergeSha(c.number) === c.sha;
    let title = c.title;
    if (!title && ours && c.number !== null) {
      title = opts.lookup.prTitle(c.number) ?? "";
    }
    if (!title) {
      title = c.subject.replace(/^Merge pull request #[0-9]+ from /, "");
    }
    if (ours && c.number !== null) {
      entries.push(`- ${title} (#${c.number})`);
    } else {
      entries.push(`- ${title.replace(/#([0-9])/g, "PR $1")}`);
    }
  }
  if (entries.length === 0) entries.push("- none");
  return `${[...lines, ...entries].join("\n")}\n`;
}

export function parseInstallCheckTiming(
  waitRaw: string,
  forRaw: string,
): { ok: true; wait: number; total: number; retries: number } | { ok: false; reason: string } {
  if (!/^[1-9][0-9]*$/.test(waitRaw) || !/^[0-9]+$/.test(forRaw)) {
    return {
      ok: false,
      reason: `FUSHI_RELEASE_CHECK_WAIT (${waitRaw}) must be a whole number of seconds above 0, FUSHI_RELEASE_CHECK_FOR (${forRaw}) one of 0 or more`,
    };
  }
  const wait = Number(waitRaw);
  const total = Number(forRaw);
  return { ok: true, wait, total, retries: Math.floor(total / wait) };
}

export type InstallCheckDecision =
  | { outcome: "pass"; sha256: string; bytes: string }
  | { outcome: "retry"; unseen: string }
  | { outcome: "fail"; reason: string };

/** Evaluates one attempt of `tools/github-release.ts get`: pass, retry on cache lag, or fail. */
export function evaluateInstallCheck(
  jsonLine: string,
  logTail: string,
  tag: string,
  retriesLeft: number,
): InstallCheckDecision {
  let obj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(jsonLine || "null");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {}
  const field = (k: string) => {
    const v = obj?.[k];
    return v == null || v === "" ? "-" : String(v);
  };
  if (field("ok") === "true") {
    return { outcome: "pass", sha256: field("sha256"), bytes: field("bytes") };
  }
  const step = field("step");
  const reason = field("reason");
  if (step === "tag" && retriesLeft > 0) {
    if (reason.startsWith(`${tag} has no published GitHub Release.`)) {
      return { outcome: "retry", unseen: `${tag}'s Release` };
    }
    if (reason.startsWith(`${tag} isn't a release on GitHub (`)) {
      return { outcome: "retry", unseen: `${tag}'s tag` };
    }
  }
  const why =
    reason !== "-" ? reason : `tools/github-release.ts get printed no answer: ${logTail.replace(/\n/g, " ")}`;
  return {
    outcome: "fail",
    reason: `FUSHI couldn't install ${tag} from GitHub (step ${step}): ${why}`,
  };
}

/** Compares `git ls-tree` paths against the unpacked download's paths. */
export function diffTreePaths(
  tag: string,
  treePaths: readonly string[],
  gotPaths: readonly string[],
): { ok: true; count: number } | { ok: false; reason: string } {
  const expected = [...new Set(treePaths.filter(Boolean))].sort(cmpAscii);
  const actual = [...new Set(gotPaths.filter(Boolean))].sort(cmpAscii);
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const missing = expected.filter((p) => !actualSet.has(p));
  const extra = actual.filter((p) => !expectedSet.has(p));
  if (missing.length > 0 || extra.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) {
      parts.push(`missing ${missing.length}: ${missing.slice(0, 10).join(" ")}`);
    }
    if (extra.length > 0) {
      parts.push(`extra ${extra.length}: ${extra.slice(0, 10).join(" ")}`);
    }
    return {
      ok: false,
      reason: `the files FUSHI unpacked from GitHub's download of ${tag} aren't the tag's (git ls-tree): ${parts.join("; ")}`,
    };
  }
  return { ok: true, count: expected.length };
}

function walkFiles(dir: string, rel = "", out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink() || entry.isFile()) {
      out.push(p);
    } else if (entry.isDirectory()) {
      walkFiles(join(dir, entry.name), p, out);
    }
  }
  return out;
}

function lastLines(text: string, n: number): string {
  const hadTrailing = text.endsWith("\n");
  const lines = text.split("\n");
  const actual = hadTrailing ? lines.slice(0, -1) : lines;
  const tail = actual.slice(-n).join("\n");
  return hadTrailing && tail.length > 0 ? `${tail}\n` : tail;
}

function readStdin(): string {
  return readFileSync(0, "utf8");
}

function writeErrLines(lines: readonly string[]): void {
  if (lines.length > 0) process.stderr.write(`${lines.join("\n")}\n`);
}

function failOut(reason: string): never {
  process.stdout.write(`${reason}\n`);
  process.exit(1);
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case "check-version": {
      const [versionArg = "", localFile = "", remoteFile = ""] = args;
      const localTags = existsSync(localFile)
        ? readFileSync(localFile, "utf8").split(/\r?\n/).filter(Boolean)
        : [];
      const remoteTags = existsSync(remoteFile) ? parseRemoteTags(readFileSync(remoteFile, "utf8")) : [];
      const r = checkVersion(versionArg, localTags, remoteTags);
      if (!r.ok) failOut(r.reason);
      process.stdout.write(`${r.version}\n${r.tag}\n${r.newest ?? ""}\n`);
      break;
    }
    case "match-pr": {
      const [head = "", branch = "", parentsLine = ""] = args;
      const r = matchPr(readStdin(), head, parentsLine, branch);
      if (!r.ok) failOut(r.reason);
      process.stdout.write(`${r.number}\n${r.headRefOid}\n${r.base}\n${r.shape}\n`);
      break;
    }
    case "pick-ci-run": {
      const [prNum = "0", prHead = ""] = args;
      const r = pickLatestCiRun(readStdin(), Number(prNum), prHead);
      if (!r.ok) failOut(r.reason);
      process.stdout.write(`${r.runId}\n${r.attempt}\n${r.total}\n${r.note ?? ""}\n`);
      break;
    }
    case "check-ci-run": {
      const [ciRun = "0", prNum = "0", prHead = ""] = args;
      const r = checkCiRunMeta(readStdin(), Number(ciRun), Number(prNum), prHead);
      if (!r.ok) failOut(r.reason);
      process.stdout.write(`${r.status}\n${r.conclusion}\n${r.tested}\n`);
      break;
    }
    case "check-tested-merge": {
      const [ciRun = "0", prNum = "0", prHead = "", base = "", headTree = "", tested = "", shape = ""] = args;
      const r = checkTestedMerge(readStdin(), {
        ciRun: Number(ciRun),
        prNumber: Number(prNum),
        prHead,
        base,
        headTree,
        tested,
        shape: shape === "merged commit" ? "merged commit" : "squashed commit",
      });
      if (!r.ok) failOut(r.reason);
      break;
    }
    case "eval-ci-jobs": {
      const [ciRun = "0", prNum = "0", base = "", status = "", conclusion = "", macLocal = ""] = args;
      const r = evaluateCiJobs(readStdin(), {
        ciRun: Number(ciRun),
        prNumber: Number(prNum),
        base,
        status,
        conclusion,
        macLocal: macLocal === "1",
      });
      if (!r.ok) failOut(r.reason);
      process.stdout.write(`${r.runMacLocal ? "1" : "0"}\n${r.messages.join("\n")}\n`);
      break;
    }
    case "eval-mac-local": {
      const [logFile = "", exitCode = "0"] = args;
      const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
      const r = evaluateMacLocal(log, Number(exitCode));
      if (!r.ok) {
        writeErrLines(r.skippedLines);
        if (r.tailLog) process.stderr.write(lastLines(log, 40));
        failOut(r.reason);
      }
      process.stdout.write(`${r.count}\n${r.message}\n`);
      break;
    }
    case "eval-local-vocab": {
      const [logFile = "", exitCode = "0"] = args;
      const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
      const r = evaluateLocalVocab(log, Number(exitCode));
      if (!r.ok) {
        writeErrLines(r.skippedLines);
        process.stderr.write(lastLines(log, 40));
        failOut(r.reason);
      }
      break;
    }
    case "eval-local-suite": {
      const [logFile = "", exitCode = "0", label = "", kind = "test", cloneDir = ""] = args;
      const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
      const r = evaluateLocalSuite(log, Number(exitCode), {
        label,
        kind: kind === "mac" ? "mac" : "test",
        cloneDir,
        fileExists: (rel) => {
          const full = join(cloneDir, rel);
          return existsSync(full) && statSync(full).isFile();
        },
      });
      if (r.outcome === "pass") {
        process.stdout.write(`${r.tallyText}\n${r.message}\n`);
      } else if (r.outcome === "rerun") {
        writeErrLines(r.failingLines);
        process.stdout.write(`${r.tallyText}\n${r.message}\n${r.files.join("\n")}\n`);
        process.exit(10);
      } else {
        writeErrLines(r.stderrLines);
        if (r.tailLog) process.stderr.write(lastLines(log, 40));
        failOut(r.reason);
      }
      break;
    }
    case "eval-local-rerun": {
      const [logFile = "", exitCode = "0", label = "", kind = "test", ...files] = args;
      const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
      const r = evaluateLocalRerun(log, Number(exitCode), {
        label,
        kind: kind === "mac" ? "mac" : "test",
        files,
      });
      if (!r.ok) {
        writeErrLines(r.skippedLines);
        process.stderr.write(lastLines(log, 40));
        failOut(r.reason);
      }
      process.stdout.write(`${r.again}\n${r.message}\n${r.entry}\n`);
      break;
    }
    case "check-repo": {
      const r = checkRepoName(readStdin());
      if (!r.ok) failOut(r.reason);
      process.stdout.write(`${r.repo}\n`);
      break;
    }
    case "build-tag-message": {
      const [mode = "ci", prNum = "0", nodeVersion = "", extra = "", macCount] = args;
      const schemaRes = parseSchemaJson(readStdin());
      if (!schemaRes.ok) failOut(schemaRes.reason);
      const msg =
        mode === "local"
          ? buildTagMessage({
              mode: "local",
              prNumber: Number(prNum),
              localNote: extra,
              nodeVersion,
              schema: schemaRes.schema,
              floor: schemaRes.floor,
            })
          : buildTagMessage({
              mode: mode === "mac-local" ? "mac-local" : "ci",
              ciRun: Number(extra),
              prNumber: Number(prNum),
              ...(macCount !== undefined ? { macCount: Number(macCount) } : {}),
              nodeVersion,
              schema: schemaRes.schema,
              floor: schemaRes.floor,
            });
      process.stdout.write(`${msg}\n`);
      break;
    }
    case "notes-plan": {
      const [logFile = ""] = args;
      const commits = parseGitLogCommits(existsSync(logFile) ? readFileSync(logFile, "utf8") : "");
      for (const c of extractNoteCandidates(commits)) {
        if (c.number !== null) {
          process.stdout.write(`${c.number}\t${c.sha}\t${c.title ? "0" : "1"}\n`);
        }
      }
      break;
    }
    case "notes-build": {
      const [message = "", localCi = "0", newest = "", logFile = "", pullsFile = ""] = args;
      const commits = parseGitLogCommits(existsSync(logFile) ? readFileSync(logFile, "utf8") : "");
      const shas = new Map<string, string>();
      const titles = new Map<string, string>();
      if (existsSync(pullsFile)) {
        for (const line of readFileSync(pullsFile, "utf8").split(/\r?\n/)) {
          if (!line) continue;
          const t1 = line.indexOf("\t");
          if (t1 === -1) continue;
          const t2 = line.indexOf("\t", t1 + 1);
          const num = line.slice(0, t1);
          const sha = t2 === -1 ? line.slice(t1 + 1) : line.slice(t1 + 1, t2);
          const title = t2 === -1 ? "" : line.slice(t2 + 1);
          if (sha) shas.set(num, sha);
          if (title) titles.set(num, title);
        }
      }
      const notes = buildReleaseNotes({
        message,
        localCi: localCi === "1",
        newest: newest || null,
        commits,
        lookup: {
          pullMergeSha: (n) => shas.get(n) ?? null,
          prTitle: (n) => titles.get(n) ?? null,
        },
      });
      process.stdout.write(notes);
      break;
    }
    case "check-install-timing": {
      const [waitRaw = "", forRaw = ""] = args;
      const r = parseInstallCheckTiming(waitRaw, forRaw);
      if (!r.ok) failOut(r.reason);
      process.stdout.write(`${r.retries}\n`);
      break;
    }
    case "eval-install-check": {
      const [tag = "", retriesLeft = "0", logFile = "", treeFile = "", checkDir = ""] = args;
      const logTail = existsSync(logFile) ? lastLines(readFileSync(logFile, "utf8"), 3) : "";
      const r = evaluateInstallCheck(readStdin().trim(), logTail, tag, Number(retriesLeft));
      if (r.outcome === "pass") {
        const treePaths = existsSync(treeFile)
          ? readFileSync(treeFile, "utf8").split(/\r?\n/).filter(Boolean)
          : [];
        const gotPaths = existsSync(checkDir) ? walkFiles(checkDir) : [];
        const diff = diffTreePaths(tag, treePaths, gotPaths);
        if (!diff.ok) failOut(diff.reason);
        process.stdout.write(`${r.sha256}\n${r.bytes}\n${diff.count}\n`);
      } else if (r.outcome === "retry") {
        process.stdout.write(`${r.unseen}\n`);
        process.exit(10);
      } else {
        failOut(r.reason);
      }
      break;
    }
    default:
      process.stderr.write(`usage: node tools/release-lib.ts <command> [args...]\n`);
      process.exit(2);
  }
}
