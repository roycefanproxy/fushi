// Manifest runner execution (T8): validates a call, starts it through the shared spawn helper outside the
// session's sandbox (argv only, never a shell; allowlisted environment) but inside the runner's own network
// sandbox (./sandbox.ts: only the manifest's declared `hosts`), enforces the timeout and the output cap,
// attaches the data class, and writes exactly one audit row per call, refusals and failures included. A
// command that tried an undeclared host through the proxy comes back `refused`, naming the host. T17: a
// caller's `record` hook gets each run call's input and its raw output before shaping, except for a tool
// that shapes its output or is user-level: then only what the session was served (the eval Recorder).
// A passthrough tool (./passthrough.ts), and a typed tool that declares `writable`, runs with a write scope:
// its per-call temp folder (also its cwd and TMPDIR) and its declared `writable` folders, nothing else. No
// call writes in FUSHI's runtime home (`homeWriteDeny`), scoped or not, but in its own temp folder. A call
// that timed out, or exited non-zero with stderr that reads like a network failure, gets fushid's check of
// its declared hosts when the caller passes `reachability` (sessions do): when none answers, its `hint`
// says so, added after the audit row and the recording, so neither holds it.
// `retry` (schema `RetrySpec`): a failed call whose `errorTokens` scope names one of its tokens runs again
// after a random, growing wait, within the tool's `timeoutMs`; still one audit row, listing each retry (no
// output). `errorTokens`: a failure's reason names which tokens its scope held, whole words, never the text.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AuditLog } from "../audit/index.ts";
import { type HostReachability, NETWORK_FAILURE, unreachableHint } from "../network/reachability.ts";
import { hardenGit } from "../process/git-safe.ts";
import { type CapturedStream, type SpawnResult, spawnProcess } from "../process/spawn.ts";
import { childEnvDrops, type Secrets } from "../secrets/file.ts";
import { grantRefusal } from "../sessions/writescope.ts";
import { type ArgAliases, hasAliases } from "./aliases.ts";
import { aliasNote, type BuiltCall, buildCall, capOutput, type RepoSet, selectLines } from "./build.ts";
import { errorFields, failureValues, shapeOutput } from "./reduce.ts";
import { platformSandbox, type RunnerSandbox } from "./sandbox.ts";
import type { DataClass, ToolSpec } from "./schema.ts";

export const TOOL_AUDIT_KIND = "tool.call";

export type ToolOutcome = "ok" | "refused" | "failed" | "timedOut";

/** What the model gets back. `text` is stdout after line selection and the cap. */
export interface ToolResult {
  tool: string;
  dataClass: DataClass;
  outcome: ToolOutcome;
  text: string;
  truncated: boolean;
  /** Present when truncated, e.g. "[output truncated: 300 of 4000 lines, at most 300 lines and 65536 bytes]". */
  note?: string;
  exitCode: number | null;
  timedOut: boolean;
  /**
   * Why it was refused or failed, written for the model: for a failure, with the start of stderr; for a tool
   * with `output.errorPath`, only those fields of its JSON output, or nothing else when they hold none; for a
   * reducer's without it, nothing else.
   */
  reason?: string;
  /**
   * fushid's own line for the session about a failure, never the tool's output: none of the tool's declared
   * hosts answered (src/core/network/reachability.ts). Served after the result, never recorded or audited.
   */
  hint?: string;
  /** How many tries the call took, when its `retry` ran it again. */
  attempts?: number;
}

export interface RunOptions {
  repos: RepoSet;
  /** The loaded secrets; their names and values never reach the child. */
  secrets: Secrets;
  audit: Pick<AuditLog, "write">;
  /** Who asked: the session ID. */
  actor: string;
  now?: () => Date;
  /** The environment the allowlist picks from; defaults to `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Working folder for the child; defaults to the OS temp folder (git tools name their `.git` explicitly). */
  cwd?: string;
  killGraceMs?: number;
  /** Aborting (a session stop) kills the running command. */
  signal?: AbortSignal;
  /** The network sandbox every command runs in; defaults to this platform's (./sandbox.ts). */
  sandbox?: RunnerSandbox;
  /** Hosts the command tried that its manifest doesn't declare: blocked, and the owner may want to know. */
  blockedHosts?: (tool: string, hosts: readonly string[], toolStillWorked: boolean) => void;
  /**
   * T17 (docs/m0/walkthroughs/evals.md §2.3, G2): told once per call that ran (not a refusal), after its
   * audit row, with the input and the raw output before shaping. It must return at once; a throw is ignored.
   */
  record?: (r: RunRecord) => void;
  /**
   * The owner's home and FUSHI's runtime home, for a tool's `writable` folders (`~/` resolves
   * against `home`; neither home, nor a never-writable place, may be one). Defaults to this user's home and
   * `FUSHI_HOME` or `~/.fushi`.
   */
  homes?: { home: string; fushiHome: string };
  /** Where a write-scoped call's per-call temp folder is made; the OS temp folder by default. */
  tmpRoot?: string;
  /**
   * The alias tables of enum arguments that declare `aliases` (skills walkthrough §4c), refreshed before
   * such a tool's call. Without them those arguments take their values only.
   */
  aliases?: ArgAliases;
  /**
   * fushid's check of the tool's declared hosts after a timeout or a network-like failure; without it no
   * check runs. Sessions pass it; the scheduler's checks, the desk and eval replays don't.
   */
  reachability?: Pick<HostReachability, "check">;
  /** For `retry` (tests): the wait between tries, a number in [0, 1) for the random first wait, ms now. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  clock?: () => number;
}

/** One call that ran, for the eval Recorder: the input, the raw output, and what the session was served. */
export interface RunRecord {
  tool: string;
  dataClass: DataClass;
  /** Validated, defaults applied, durations in seconds: the `tool.call` audit form. */
  args: Record<string, string | number>;
  argv: string[];
  /** When the call was validated: `{arg:ago}` placeholders and relative windows resolve against it. */
  at: Date;
  /** Raw stdout and stderr as captured, before shaping; absent when `rawDropped` or `shapedOnly`. */
  stdout?: string;
  stderr?: string;
  /** Raw stdout was over RECORD_RAW_LIMIT_BYTES: only the served text (`result.text`) is there. */
  rawDropped: boolean;
  /**
   * The tool shapes its output (`output`: a reducer, `project`, `drop`, `jsonStart`) or is `user-level`: the
   * raw output is never handed on, only the served text (`result.text`).
   */
  shapedOnly?: boolean;
  exitCode: number | null;
  timedOut: boolean;
  /** The capture stopped at the tool's cap or the read limit: the raw output is what was captured. */
  truncated: boolean;
  /** What the session got back. */
  result: ToolResult;
}

/** The most raw stdout a recording keeps (T17 §2.1); above it only the served text. */
export const RECORD_RAW_LIMIT_BYTES = 8 * 1_048_576;

/** `sandbox-exec` exits 71 (EX_OSERR) when it can't exec the program it wraps. */
const WRAPPER_EXEC_FAILED = 71;
const WRAPPER_EXEC = /^sandbox-exec: execvp\(\) of '[^']*' failed: (.*)$/m;

/** Output that says a direct connection was blocked (the sandbox can't name its host). */
const DIRECT_BLOCKED =
  /Operation not permitted|Could not resolve host|Couldn't connect to server|nodename nor servname|Temporary failure in name resolution|Network is unreachable/i;

/** How much output a `selectLines` tool may read before the range is picked. */
export const SELECT_READ_LIMIT_BYTES = 16 * 1_048_576;
const STDERR_CAP = { bytes: 8192, lines: 40 };
const REASON_STDERR_CHARS = 1000;

/** Validates `rawArgs`, runs the tool and audits the call. Throws only when the audit row can't be written. */
export async function runTool(tool: ToolSpec, rawArgs: unknown, options: RunOptions): Promise<ToolResult> {
  const now = options.now?.() ?? new Date();
  if (options.aliases && hasAliases(tool.args)) {
    try {
      await options.aliases.refresh();
    } catch {
      // The last tables read stay; a table never read says it is unavailable.
    }
  }
  const built = buildCall(tool, rawArgs, {
    repos: options.repos,
    now,
    ...(options.aliases ? { aliases: options.aliases } : {}),
  });
  if (!built.ok) {
    options.audit.write({
      actor: options.actor,
      kind: TOOL_AUDIT_KIND,
      decision: "refused",
      reason: built.reason,
      refs: { tool: tool.name, dataClass: tool.dataClass, argNames: argNames(rawArgs) },
    });
    return {
      tool: tool.name,
      dataClass: tool.dataClass,
      outcome: "refused",
      text: "",
      truncated: false,
      exitCode: null,
      timedOut: false,
      reason: built.reason,
    };
  }
  return execute(built, options, now);
}

async function execute(call: BuiltCall, options: RunOptions, at: Date): Promise<ToolResult> {
  const sandbox = options.sandbox ?? platformSandbox();
  // A `git` command gets the read hardening (src/core/process/git-safe.ts): nothing its repo's config names runs.
  const spawned = hardenGit(call.argv, call.hosts);
  // A fixed value the child's environment would drop (its name is a loaded secret's, or it holds one's
  // value): the call is refused, not run without it, so a policy it carries never silently goes.
  const lost = call.setEnv ? childEnvDrops(call.setEnv, options.secrets) : [];
  // `retry` (schema `RetrySpec`): a failure whose `errorTokens` scope names one of its tokens runs again after
  // a wait, while the whole call, tries and waits included, stays within `timeoutMs` (wall-clock time: a
  // monotonic clock stops while the Mac sleeps). A retry is recorded only when its try starts.
  const clock = options.clock ?? (() => Date.now());
  const started = clock();
  const retries: RetryRow[] = [];
  const deniedAll = new Set<string>();
  let notRetried: string | undefined;
  let once: Attempt;
  let timeoutMs = call.timeoutMs;
  for (;;) {
    once = await attempt(call, options, sandbox, spawned, lost, timeoutMs);
    if ("refused" in once) break;
    for (const h of once.denied) deniedAll.add(h);
    const failed = failureTokens(call, once.run);
    const matched = call.retry?.on.find((t) => failed.includes(t));
    if (!call.retry || matched === undefined || retries.length >= call.retry.attempts) break;
    // Each wait random in [min, max], times `factor` for each retry before it: callers never retry in step.
    const [min, max] = call.retry.firstWaitSeconds;
    const random = options.random ?? Math.random;
    const waitMs = Math.round((min + random() * (max - min)) * 1000 * call.retry.factor ** retries.length);
    // A clock that went back (a time change) counts as the budget used up, never as time gained.
    const before = clock() - started;
    if (before < 0 || before + waitMs + RETRY_MIN_RUN_MS > call.timeoutMs) break;
    // Retries waiting at once: at most RETRY_WAITS_PER_TOOL of one tool across sessions and jobs, and one
    // per session of it; past either, fail now. The reason doesn't say whose waits they are.
    const mine = `${options.actor}\0${call.tool}`;
    if ((retryWaits.get(call.tool) ?? 0) >= RETRY_WAITS_PER_TOOL || retryWaits.has(mine)) {
      notRetried = "the tool is busy";
      break;
    }
    bump(call.tool, 1);
    bump(mine, 1);
    try {
      await (options.sleep ?? pause)(waitMs, options.signal);
    } finally {
      bump(call.tool, -1);
      bump(mine, -1);
    }
    if (options.signal?.aborted) break;
    const elapsed = clock() - started;
    const left = Math.floor(call.timeoutMs - elapsed);
    if (elapsed < 0 || left < RETRY_MIN_RUN_MS) break;
    retries.push({ attempt: retries.length + 2, exitCode: once.run?.exitCode ?? null, matched, waitMs });
    timeoutMs = Math.min(left, call.timeoutMs);
  }
  if ("refused" in once) {
    options.audit.write({
      actor: options.actor,
      kind: TOOL_AUDIT_KIND,
      decision: "refused",
      reason: once.refused,
      refs: {
        tool: call.tool,
        dataClass: call.dataClass,
        args: call.args,
        sandbox: sandbox.kind,
        ...(retries.length > 0 ? { retries } : {}),
      },
    });
    return {
      tool: call.tool,
      dataClass: call.dataClass,
      outcome: "refused",
      text: "",
      truncated: false,
      exitCode: null,
      timedOut: false,
      reason: once.refused,
      ...(retries.length > 0 ? { attempts: retries.length + 1 } : {}),
    };
  }
  const { run, startError, scope, fixedSet } = once;
  const denied = [...deniedAll];

  const result: ToolResult = {
    tool: call.tool,
    dataClass: call.dataClass,
    outcome: "ok",
    text: "",
    truncated: false,
    exitCode: run?.exitCode ?? null,
    timedOut: run?.timedOut ?? false,
  };
  // Skills and packs: a tool with `output` passes on only its shaped output; a reducer's raw output (and its
  // stderr, which may echo lines) never reaches the session, and of a failure only its `errorPath` fields.
  let shapeFailed: string | undefined;
  if (run) {
    const output = call.output ? shaped(run.stdout, call) : shape(run.stdout, call);
    if ("failed" in output) shapeFailed = output.failed;
    else {
      result.text = output.text;
      result.truncated = output.truncated;
      if (output.note !== undefined) result.note = output.note;
    }
  }

  // `summary` goes to the audit row: no stderr, which may echo arguments or file content. `network`: the
  // call timed out, or exited non-zero with stderr that reads like a network failure.
  let summary: string | undefined;
  let network = false;
  if (!run) summary = `could not start ${call.argv[0]}: ${startError}`;
  else if (run.timedOut) {
    summary = `timed out after ${once.timeoutMs} ms and was killed`;
    network = true;
  } else if (run.error !== undefined) summary = `could not start ${call.argv[0]}: ${run.error}`;
  else if (run.aborted) summary = "stopped before it finished";
  else if (run.exitCode === null) summary = `killed by ${run.signal ?? "a signal"}`;
  else if (run.exitCode === WRAPPER_EXEC_FAILED && WRAPPER_EXEC.test(run.stderr.text))
    summary = `could not start ${call.argv[0]}: ENOENT (${WRAPPER_EXEC.exec(run.stderr.text)?.[1] ?? "not found"})`;
  else if (!call.okExitCodes.includes(run.exitCode)) {
    summary = `exited with code ${run.exitCode}`;
    network = NETWORK_FAILURE.test(run.stderr.text);
  } else if (shapeFailed !== undefined) summary = shapeFailed;
  if (summary !== undefined) {
    result.outcome = run?.timedOut ? "timedOut" : "failed";
    // `errorPath` (owner decision 2026-12-01): only the named fields of the JSON output, as the reason; no
    // text, no stderr. When they hold nothing (output that isn't JSON, no value at the paths), the summary
    // alone, with or without a reducer: the pack author said only those fields may describe a failure.
    // Without `errorPath`, a reducer's failure passes nothing on, any other tool's its text and stderr.
    const fieldsOnly = call.output?.errorPath !== undefined || call.output?.reduce !== undefined;
    const fields =
      run && !run.stdout.truncated && call.output?.errorPath !== undefined
        ? errorFields(run.stdout.text, call.output)
        : undefined;
    if (fieldsOnly) result.text = "";
    const detail =
      fields ?? (fieldsOnly ? "" : (run?.stderr.text.trim().slice(0, REASON_STDERR_CHARS) ?? ""));
    result.reason = detail === "" ? summary : `${summary}: ${detail}`;
    if (denied.length === 0 && DIRECT_BLOCKED.test(detail))
      result.reason +=
        call.hosts.length === 0
          ? ` [The runner's sandbox gives ${call.tool} no network: its manifest declares no hosts.]`
          : ` [The runner's sandbox lets ${call.tool} reach only ${declared(call.hosts)}, through its proxy.]`;
  }
  // `errorTokens`: the error types a failure names in its scope, by token; the text itself goes nowhere.
  const tokens = failureTokens(call, run);
  if (tokens.length > 0) result.reason = `${result.reason ?? summary} [matched: ${tokens.join(", ")}]`;
  if (notRetried !== undefined) result.reason = `${result.reason ?? summary} [not retried: ${notRetried}]`;
  if (retries.length > 0) {
    const tries = retries.length + 1;
    result.attempts = tries;
    const after = [...new Set(retries.map((r) => r.matched))].join(", ");
    if (summary === undefined)
      result.note = [result.note, `succeeded on try ${tries} (retried after ${after})`]
        .filter((n) => n !== undefined)
        .join("; ");
    else result.reason = `${result.reason ?? summary} [tried ${tries} times, retrying after ${after}]`;
  }
  if (denied.length > 0) {
    // Nothing reached an undeclared host either way. A command that still succeeded (live: CLIs whose own
    // telemetry SDKs call home) keeps its result; one that failed may have needed the host, and says so.
    const hosts = denied.join(", ");
    if (summary === undefined) {
      result.note = [result.note, `blocked ${hosts} (not declared; the tool still worked)`]
        .filter((n) => n !== undefined)
        .join("; ");
    } else {
      summary = `${summary}; also tried to reach ${hosts}, blocked`;
      result.reason =
        `${result.reason ?? summary} [${call.tool} also tried to reach ${hosts}, which its manifest does not ` +
        `declare (it may reach ${declared(call.hosts)}); nothing was sent there. If it needed that host, ` +
        "declaring it is a pack change the owner makes at the terminal; don't retry with another host or tool.]";
    }
    options.blockedHosts?.(call.tool, denied, summary === undefined);
  }

  // The session hears which aliases it gave and the values they ran as.
  const aliases = aliasNote(call.aliased);
  if (aliases !== undefined) {
    result.note = result.note === undefined ? aliases : `${aliases}; ${result.note}`;
    if (result.reason !== undefined) result.reason = `${result.reason} (${aliases})`;
  }

  options.audit.write({
    actor: options.actor,
    kind: TOOL_AUDIT_KIND,
    decision: result.outcome,
    ...(summary === undefined ? {} : { reason: summary }),
    refs: {
      tool: call.tool,
      dataClass: call.dataClass,
      args: call.args,
      ...(call.aliased ? { aliased: call.aliased } : {}),
      env: call.env,
      ...(fixedSet.length > 0 ? { setEnv: fixedSet } : {}),
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      truncated: result.truncated,
      ...(call.output?.reduce
        ? call.shaping?.skipReduce
          ? { reduceSkipped: call.output.reduce }
          : { reduced: call.output.reduce }
        : {}),
      sandbox: sandbox.kind,
      ...(call.hosts.length > 0 ? { hosts: call.hosts } : {}),
      ...(denied.length > 0 ? { deniedHosts: denied } : {}),
      ...(scope ? { writable: scope.dirs } : {}),
      ...(run ? { outputBytes: run.stdout.totalBytes, durationMs: run.durationMs } : {}),
      ...(run?.signal ? { signal: run.signal } : {}),
      ...(retries.length > 0 ? { retries } : {}),
      ...(tokens.length > 0 ? { matched: tokens } : {}),
    },
  });
  if (options.record) {
    const stdout = run?.stdout.text ?? "";
    const rawDropped = Buffer.byteLength(stdout, "utf8") > RECORD_RAW_LIMIT_BYTES;
    // Only what the session was served of a shaped or user-level tool: its raw output (log lines, the
    // fields a projection drops, user-level records) is never kept.
    const shapedOnly = call.output !== undefined || call.dataClass === "user-level";
    try {
      options.record({
        tool: call.tool,
        dataClass: call.dataClass,
        args: call.args,
        argv: call.argv,
        at,
        ...(rawDropped || shapedOnly ? {} : { stdout, stderr: run?.stderr.text ?? "" }),
        rawDropped,
        shapedOnly,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        truncated: run?.stdout.truncated ?? false,
        result: { ...result },
      });
    } catch {
      // A recording never fails the call (T17): the hook logs its own failures.
    }
  }
  // After the audit row and the recording: the hint is fushid's, not the tool's.
  if (network && options.reachability) {
    const hint = await unreachableHint(options.reachability, call.tool, call.hosts);
    if (hint !== undefined) result.hint = hint;
  }
  return result;
}

/** A retried try, for the audit row: which try comes next, why, and the wait before it. No output. */
interface RetryRow {
  /** The try that follows the wait (2 is the first retry). */
  attempt: number;
  exitCode: number | null;
  /** The `retry.on` token the failed try's raw output held. */
  matched: string;
  waitMs: number;
}

/** One try of a call: refused before it ran, or what it did. */
type Attempt =
  | { refused: string }
  | {
      run?: SpawnResult;
      startError?: string;
      /** Undeclared hosts it tried (blocked). */
      denied: string[];
      /** Its write scope, gone by now: the declared folders, for the audit row. */
      scope?: { tmp: string; dirs: string[] };
      /** The pack's fixed variables the child got. */
      fixedSet: string[];
      /** The time it was given. */
      timeoutMs: number;
    };

/** A retry runs only with at least this long left in the call's `timeoutMs`. */
const RETRY_MIN_RUN_MS = 1000;

/** Runs the command once in the runner's sandbox, with its write scope; `timeoutMs` for this try. */
async function attempt(
  call: BuiltCall,
  options: RunOptions,
  sandbox: RunnerSandbox,
  spawned: ReturnType<typeof hardenGit>,
  lost: ReturnType<typeof childEnvDrops>,
  timeoutMs: number,
): Promise<Attempt> {
  let prepared: Awaited<ReturnType<RunnerSandbox["prepare"]>>;
  let scope: { tmp: string; dirs: string[] } | undefined;
  try {
    if (lost.length > 0)
      prepared = {
        refused: `its pack's fixed ${lost
          .map((l) => `${l.name} (${l.by === "name" ? "a loaded secret's name" : "holds a loaded secret"})`)
          .join(", ")} would be dropped, so it doesn't run without ${lost.length === 1 ? "it" : "them"}`,
      };
    else if (call.writes) {
      const s = writeScope(call.writes.dirs, options);
      if ("refused" in s) prepared = { refused: s.refused };
      else if (!sandbox.writeScopes) {
        rmSync(s.tmp, { recursive: true, force: true });
        prepared = {
          refused: `${call.tool} writes only in its own folders, which the ${sandbox.kind} sandbox can't enforce`,
        };
      } else {
        scope = s;
        prepared = await sandbox.prepare(spawned.argv, call.hosts, {
          writes: [s.tmp, ...s.dirs],
          denyWrites: homeWriteDeny(options, s.tmp),
        });
      }
    } else prepared = await sandbox.prepare(spawned.argv, call.hosts, { denyWrites: homeWriteDeny(options) });
  } catch (err) {
    prepared = { refused: `the runner's sandbox could not start: ${(err as Error).message}` };
  }
  if ("refused" in prepared) {
    if (scope) rmSync(scope.tmp, { recursive: true, force: true });
    return { refused: prepared.refused };
  }
  const runnerEnv: Record<string, string> = {
    ...spawned.env,
    ...prepared.env,
    ...(scope ? { TMPDIR: scope.tmp } : {}),
  };
  // The pack's fixed variables the child got: those the runner's own don't replace.
  const fixedSet = call.setEnv
    ? Object.keys(call.setEnv)
        .filter((n) => !(n in runnerEnv))
        .sort()
    : [];
  let run: SpawnResult | undefined;
  let startError: string | undefined;
  try {
    run = await spawnProcess(prepared.argv, {
      env: { kind: "allowlist", extra: call.env },
      // The pack's fixed values first: the runner's own (git's, the proxy's, TMPDIR) always win.
      set: { ...call.setEnv, ...runnerEnv },
      secrets: options.secrets,
      ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
      cwd: scope?.tmp ?? options.cwd ?? tmpdir(),
      timeoutMs,
      ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
      capture: call.lines || call.output ? { bytes: SELECT_READ_LIMIT_BYTES } : call.cap,
      stderrCapture: STDERR_CAP,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    startError = (err as Error).message;
  }
  const { denied } = await prepared.finish();
  if (scope) rmSync(scope.tmp, { recursive: true, force: true });
  return {
    ...(run ? { run } : {}),
    ...(startError === undefined ? {} : { startError }),
    denied,
    ...(scope ? { scope } : {}),
    fixedSet,
    timeoutMs,
  };
}

/**
 * Retry waits one tool may have at once, across sessions and jobs; past it a call fails at once. One session
 * (its actor) may have one of them.
 */
export const RETRY_WAITS_PER_TOOL = 2;
/** Waiting retries by tool, and by `<actor>\0<tool>`. */
const retryWaits = new Map<string, number>();
const bump = (key: string, by: number) => {
  const n = (retryWaits.get(key) ?? 0) + by;
  if (n > 0) retryWaits.set(key, n);
  else retryWaits.delete(key);
};

/**
 * The `errorTokens` a failed try names, each a whole word in its scope (`from`: those JSON fields' values, or
 * stderr). Only for an exit code outside `okExitCodes`: never a timeout, a start failure, a signal or a stop.
 * The scope's text goes nowhere.
 */
function failureTokens(call: BuiltCall, run: SpawnResult | undefined): string[] {
  const spec = call.errorTokens;
  if (!spec || !run || run.timedOut || run.aborted || run.error !== undefined || run.signal) return [];
  if (run.exitCode === null || call.okExitCodes.includes(run.exitCode)) return [];
  if (run.exitCode === WRAPPER_EXEC_FAILED && WRAPPER_EXEC.test(run.stderr.text)) return [];
  const texts =
    spec.from === "stderr"
      ? [run.stderr.text]
      : run.stdout.truncated
        ? []
        : failureValues(
            run.stdout.text,
            spec.from,
            spec.jsonStart === true || call.output?.jsonStart === true,
          );
  return spec.tokens.filter((t) => texts.some((x) => hasWord(x, t)));
}

/**
 * `token` in `text` as a whole word of the token alphabet: no letter, digit, `_`, `-` or `.` right before it
 * (`1.429`, `2024-429` and `row 14290` don't hold `429`), none of the first four right after it, and no `.`
 * followed by one of them (a sentence's closing full stop still ends a word).
 */
function hasWord(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_])`).test(text);
}

/** Waits `ms`, or less when `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(ms, undefined, signal ? { signal } : {}).catch(() => undefined);
}

/**
 * T17 (docs/m0/walkthroughs/evals.md §2.4): a recorded call's answer as the session would be served it
 * now, through the tool's current line selection, output shaping and cap. `served`: the text is already
 * what a session got (a `code` tool's recording), so only the cap applies. A failure passes nothing on.
 */
export function serveRecorded(
  call: BuiltCall,
  stdout: string,
  served = false,
): { text: string; truncated: boolean; note?: string } | { failed: string } {
  if (served) return capOutput(stdout, call.cap);
  const stream: CapturedStream = {
    text: stdout,
    truncated: false,
    lines: stdout.split("\n").length,
    totalLines: stdout.split("\n").length,
    totalBytes: Buffer.byteLength(stdout, "utf8"),
  };
  if (call.output) return shaped(stream, call);
  if (call.lines) return shape(stream, call);
  return capOutput(stdout, call.cap);
}

/** A tool's `output` shaping, then its cap; a failure passes nothing on. */
function shaped(
  stdout: CapturedStream,
  call: BuiltCall,
): { text: string; truncated: boolean; note?: string } | { failed: string } {
  if (!call.output) throw new Error("unreachable: no output spec");
  if (stdout.truncated)
    return { failed: `the output is over ${SELECT_READ_LIMIT_BYTES} bytes, so nothing from it is passed on` };
  const r = shapeOutput(stdout.text, call.output, call.shaping);
  if (!r.ok) return { failed: r.reason };
  return capOutput(r.text, call.cap);
}

/** Applies the tool's line selection and cap to captured stdout, with a note the model can read. */
function shape(stdout: CapturedStream, call: BuiltCall): { text: string; truncated: boolean; note?: string } {
  const cap = call.cap;
  if (!call.lines) {
    if (!stdout.truncated) return { text: stdout.text, truncated: false };
    return {
      text: stdout.text,
      truncated: true,
      note: `[output truncated: ${stdout.lines} of ${stdout.totalLines} lines, at most ${cap.lines} lines and ${cap.bytes} bytes]`,
    };
  }
  const capped = capOutput(selectLines(stdout.text, call.lines), cap);
  const readCut = stdout.truncated && (call.lines.to === undefined || call.lines.to > stdout.lines);
  if (!readCut) return capped;
  const readNote = `[read stopped at the ${SELECT_READ_LIMIT_BYTES}-byte limit, line ${stdout.lines} of ${stdout.totalLines}]`;
  return { text: capped.text, truncated: true, note: capped.note ? `${capped.note} ${readNote}` : readNote };
}

/** How fushid runs a fixed argv of its own the way the runner runs a tool (`runProbe`). */
export interface ProbeOptions extends Homes {
  secrets: Secrets;
  timeoutMs: number;
  /** Variables beyond the basics, by name, as a tool's `env` (secrets still stripped). */
  env?: readonly string[];
  /** Folders it may write besides its temp folder, as a tool's `writable` (each checked as theirs). */
  writable?: readonly string[];
  sandbox?: RunnerSandbox;
  baseEnv?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  signal?: AbortSignal;
}

/**
 * Runs a fixed argv for fushid's own check (a program's version probe, CLI version drift) the way the
 * runner runs a typed tool: in the runner's sandbox with no hosts (no network), the allowlisted environment,
 * a fresh temp folder as its cwd and TMPDIR, writes only there and in `writable` where the sandbox scopes
 * writes, never in FUSHI's runtime home. A small capture. Audits nothing: the caller does.
 */
export async function runProbe(
  argv: readonly string[],
  o: ProbeOptions,
): Promise<{ ran: SpawnResult } | { refused: string }> {
  const sandbox = o.sandbox ?? platformSandbox();
  const s = writeScope(o.writable ?? [], o);
  if ("refused" in s) return s;
  try {
    let prepared: Awaited<ReturnType<RunnerSandbox["prepare"]>>;
    try {
      const denyWrites = homeWriteDeny(o, s.tmp);
      prepared = await sandbox.prepare(
        argv,
        [],
        sandbox.writeScopes ? { writes: [s.tmp, ...s.dirs], denyWrites } : { denyWrites },
      );
    } catch (err) {
      return { refused: `the runner's sandbox could not start: ${(err as Error).message}` };
    }
    if ("refused" in prepared) return prepared;
    try {
      const ran = await spawnProcess(prepared.argv, {
        env: { kind: "allowlist", extra: [...(o.env ?? [])] },
        set: { ...prepared.env, TMPDIR: s.tmp },
        secrets: o.secrets,
        ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
        cwd: s.tmp,
        timeoutMs: o.timeoutMs,
        ...(o.killGraceMs === undefined ? {} : { killGraceMs: o.killGraceMs }),
        capture: { bytes: 4096, lines: 20 },
        stderrCapture: { bytes: 4096, lines: 20 },
        ...(o.signal ? { signal: o.signal } : {}),
      });
      return { ran };
    } finally {
      await prepared.finish();
    }
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
}

/** Where the runner's write rules find the homes and its temp folders (`RunOptions`, `ProbeOptions`). */
type Homes = Pick<RunOptions, "homes" | "tmpRoot">;

/**
 * A write-scoped call's folders: a new per-call temp folder, and the declared `writable` folders resolved
 * (`~/` against the home) to real paths, each refused when it is the home, FUSHI's home, or holds or sits in
 * a never-writable place (src/core/sessions/writescope.ts `grantRefusal`), as written or as resolved.
 */
function writeScope(
  declaredDirs: readonly string[],
  options: Homes,
): { tmp: string; dirs: string[] } | { refused: string } {
  const homes = homesOf(options);
  const home = realish(homes.home);
  const fushiHome = realish(homes.fushiHome);
  const dirs: string[] = [];
  for (const d of declaredDirs) {
    const abs = d.startsWith("~/") ? join(homes.home, d.slice(2)) : d;
    const real = realish(abs);
    const why = grantRefusal(abs, homes.home, homes.fushiHome) ?? grantRefusal(real, home, fushiHome);
    if (why) return { refused: `the tool's writable folder ${d} is refused: ${why}` };
    dirs.push(real);
  }
  const tmp = realpathSync(mkdtempSync(join(options.tmpRoot ?? tmpdir(), "fushi-call-")));
  return { tmp, dirs };
}

/** The owner's home and FUSHI's runtime home (`RunOptions.homes`, or this user's and `FUSHI_HOME`'s). */
function homesOf(options: Homes): { home: string; fushiHome: string } {
  return options.homes ?? { home: homedir(), fushiHome: process.env.FUSHI_HOME ?? join(homedir(), ".fushi") };
}

/**
 * Every call's write deny (./sandbox.ts `writeDenyRules`): FUSHI's runtime home, by its real path (and, when
 * it is a symlink, the link itself, so it can't be swapped), but the call's own temp folder `tmp` when that
 * lies inside. Its persona config, packs and lock file are read live, so a command that wrote them would
 * change what FUSHI trusts; its registry and secrets are FUSHI's own.
 */
function homeWriteDeny(options: Homes, tmp?: string): { dirs: string[]; keep: string[] } {
  const fushiHome = homesOf(options).fushiHome;
  const link = join(realish(dirname(fushiHome)), basename(fushiHome));
  return { dirs: [...new Set([realish(fushiHome), link])], keep: tmp === undefined ? [] : [tmp] };
}

/** The real path of `p`, or of its nearest existing parent with the rest appended (a folder not made yet). */
function realish(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(realish(parent), basename(p));
  }
}

const declared = (hosts: readonly string[]) => (hosts.length > 0 ? hosts.join(", ") : "no hosts");

/** Argument names only, for a refused call's audit row: the values failed their checks. */
function argNames(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  return Object.keys(raw)
    .slice(0, 32)
    .map((k) => k.slice(0, 64));
}
