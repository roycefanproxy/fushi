// T17 phase A: the eval suite's live recording half (docs/m0/walkthroughs/evals.md §1b, §1f, §2.1–§2.3, §5
// G1, G2, G4). The runner's `record` hook, the session manager's `runTool` and Recorder options, the
// Recorder by data class and its size limits, the manifest `window`, the floor, registry migration 14,
// the case schema (a hand-written historical case included), the save card's journeys on the fake
// adapter, anonymised cases, `/fushi evals off`, and `fushi eval …` over the console. Every example is
// made up; nothing connects anywhere.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import { parseCardValue } from "../src/adapters/lark/normalise.ts";
import type { AdapterEvent, CardToken, OutboundMessage } from "../src/core/adapter/contract.ts";
import { Intake, unwiredHandlers } from "../src/core/adapter/intake.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { OwnerDm } from "../src/core/adapter/owner.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { Approvals } from "../src/core/approvals/index.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { aclSchema, PersonaConfig } from "../src/core/config/schema.ts";
import {
  CaseFile,
  EvalCards,
  EvalStore,
  evalControl,
  localDate,
  parseCase,
  type RecordContext,
  Recorder,
  readRecording,
  recordingOf,
  resolveWindow,
} from "../src/core/evals/index.ts";
import {
  buildCall,
  parseToolsYaml,
  RECORD_RAW_LIMIT_BYTES,
  type RunnerSandbox,
  type RunOptions,
  type RunRecord,
  runTool,
  serveRecorded,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import {
  type Db,
  evalCardOfEpisode,
  MIGRATIONS,
  openRegistry,
  recordChatMessage,
  recordOwnerDmChat,
  schemaVersion,
  upsertGroup,
} from "../src/core/registry/index.ts";
import { fileScopeViolation } from "../src/core/sessions/fspaths.ts";
import { PersonaMemory, SessionManager } from "../src/core/sessions/index.ts";
import { sandboxFilesystem } from "../src/core/sessions/profiles.ts";
import { claudeRuntime } from "../src/runtimes/claude/index.ts";
import { cli, world } from "./support/cli-world.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { FakeSdk, init, until } from "./support/fake-sdk.ts";
import { HOMES } from "./support/homes.ts";
import { LARK_ADAPTERS, LARK_SESSIONS } from "./support/modules.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** 14:02 on 2026-11-18 at +08:00: the alert. */
const T0 = new Date("2026-11-18T06:02:00.000Z");
const later = (ms: number) => new Date(T0.getTime() + ms);

/** A pass-through runner sandbox: these tests run only `node` and `printf`, with no network. */
const OPEN: RunnerSandbox = {
  kind: "test",
  prepare: async (argv) => ({ argv: [...argv], env: {}, finish: async () => ({ denied: [] }) }),
};

const TOOLS = `tools:
  - name: acme_stats
    description: Query a metric over a window.
    args:
      service: { type: pattern, regex: "[a-z-]{1,40}", maxLen: 40 }
      region: { type: enum, values: [r1, r2] }
      window: { type: duration, max: 7d }
    command: [printf, "%s\\\\n", "{service}", "{region}", "{window}"]
    timeoutMs: 5000
    cap: { bytes: 4096, lines: 50 }
    dataClass: aggregate
    profiles: [owner, group]
    window: { last: window }
  - name: logs_between
    description: Log lines between two times.
    args:
      from: { type: string, maxLen: 40 }
      to: { type: string, maxLen: 40, optional: true }
    command: [printf, "%s\\\\n", "{from}", "{to}"]
    timeoutMs: 5000
    cap: { bytes: 4096, lines: 50 }
    dataClass: docs
    profiles: [owner]
    window: { start: from, end: to, zone: "+08:00" }
  - name: read_code
    description: A file of code.
    args:
      path: { type: string, maxLen: 100 }
    command: [printf, "%s\\\\n", "{path}"]
    timeoutMs: 5000
    cap: { bytes: 4096, lines: 50 }
    dataClass: code
    profiles: [owner]
  - name: user_lookup
    description: One user's records.
    args:
      user: { type: pattern, regex: "[0-9]{1,20}", maxLen: 20 }
    command: [printf, "%s\\\\n", "{user}"]
    timeoutMs: 5000
    cap: { bytes: 4096, lines: 50 }
    dataClass: user-level
    profiles: [owner]
  - name: big_dump
    description: A tool too big to record.
    args: {}
    command: [printf, "x"]
    timeoutMs: 5000
    cap: { bytes: 4096, lines: 50 }
    dataClass: aggregate
    profiles: [owner]
    replay: fixture
`;
const tools = parseToolsYaml(TOOLS).tools;
const spec = (name: string): ToolSpec => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

const tempDir = (p: string) => mkdtempSync(join(tmpdir(), p));

function registry(): { db: Db; audit: AuditLog; dir: string } {
  const dir = tempDir("fushi-evals-");
  const db = openRegistry(join(dir, "registry", "fushi.sqlite"));
  return { db, audit: new AuditLog(db), dir };
}

/** A run record as the runner hands it over. */
function record(tool: string, over: Partial<RunRecord> = {}): RunRecord {
  return {
    tool,
    dataClass: spec(tool).dataClass,
    args: { service: "checkout", region: "r1", window: 7200 },
    argv: ["printf", "%s\\n", "checkout", "r1", "7200"],
    at: T0,
    stdout: "error_rate 0.31\n",
    stderr: "warn: slow\n",
    rawDropped: false,
    exitCode: 0,
    timedOut: false,
    truncated: false,
    result: {
      tool,
      dataClass: spec(tool).dataClass,
      outcome: "ok",
      text: "error_rate 0.31\n",
      truncated: false,
      exitCode: 0,
      timedOut: false,
    },
    ...over,
  };
}

const ctx = (over: Partial<RecordContext> = {}): RecordContext => ({
  sessionId: "s_inc_1",
  episodeId: "e_inc_1",
  profile: "group",
  chatKind: "oncall",
  dial: "serious",
  turn: {},
  ...over,
});

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
const mode = (path: string) => statSync(path).mode & 0o777;

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

function dirsUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true }))
    if (e.isDirectory()) out.push(join(dir, e.name), ...dirsUnder(join(dir, e.name)));
  return out;
}

// ---------------------------------------------------------------------------------------------------------

describe("T17 runner: RunOptions.record (G2)", () => {
  const options = (db: Db, over: Partial<RunOptions> = {}): RunOptions => ({
    repos: { repos: [] },
    secrets: new Map(),
    homes: HOMES,
    ownerPath: undefined,
    audit: new AuditLog(db),
    actor: "s1",
    sandbox: OPEN,
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    ...over,
  });

  it("gets the validated args, the argv, the exit code and flags; raw stdout and stderr only for an unshaped tool", async () => {
    const { db } = registry();
    const seen: RunRecord[] = [];
    // A script file: a command element can't hold braces.
    const script = join(tempDir("fushi-evalscript-"), "out.js");
    writeFileSync(script, 'console.log(JSON.stringify({ ok: 1, operator: "x" }));\nconsole.error("note");\n');
    const shaped = ToolSpec.parse({
      name: "json_tool",
      description: "JSON with a field dropped.",
      command: ["node", script],
      timeoutMs: 10_000,
      cap: { bytes: 4096, lines: 50 },
      dataClass: "aggregate",
      profiles: ["owner"],
      output: { drop: ["operator"] },
    });
    const at = new Date("2026-11-18T06:00:00Z");
    const r = await runTool(shaped, {}, options(db, { record: (x) => seen.push(x), now: () => at }));
    assert.equal(r.outcome, "ok");
    assert.equal(seen.length, 1);
    const x = seen[0] as RunRecord;
    // A shaped tool's raw output (the field the drop removes) and stderr are never handed on.
    assert.equal(x.shapedOnly, true);
    assert.equal(x.stdout, undefined);
    assert.equal(x.stderr, undefined);
    assert.doesNotMatch(x.result.text, /operator/, "the served text is shaped");
    assert.match(x.result.text, /"ok": 1/);
    assert.deepEqual(x.argv, ["node", script]);
    assert.equal(x.exitCode, 0);
    assert.equal(x.timedOut, false);
    assert.equal(x.truncated, false);
    assert.equal(x.rawDropped, false);
    assert.equal(x.at.getTime(), at.getTime(), "the call's time, for relative windows");
    const m = await runTool(
      spec("acme_stats"),
      { service: "checkout", region: "r2", window: "2h" },
      {
        ...options(db, { record: (y) => seen.push(y) }),
      },
    );
    assert.equal(m.outcome, "ok");
    assert.deepEqual(
      seen[1]?.args,
      { service: "checkout", region: "r2", window: 7200 },
      "durations in seconds",
    );
    assert.equal(seen[1]?.shapedOnly, false);
    assert.equal(seen[1]?.stdout, "checkout\nr2\n7200\n", "an unshaped aggregate tool's raw stdout");
    assert.equal(seen[1]?.stderr, "");
  });

  it("raw stdout over 8 MiB is dropped, the served text kept; a capped tool's recording is what was captured", async () => {
    const { db } = registry();
    const seen: RunRecord[] = [];
    const big = ToolSpec.parse({
      name: "big_lines",
      description: "Many lines.",
      args: { from: { type: "int", min: 1, max: 10 } },
      command: ["node", "-e", 'process.stdout.write("y".repeat(9*1048576)+"\\n")', "{from}"],
      timeoutMs: 20_000,
      cap: { bytes: 100, lines: 1 },
      dataClass: "aggregate",
      profiles: ["owner"],
      selectLines: { from: "from" },
    });
    await runTool(big, { from: 1 }, options(db, { record: (x) => seen.push(x) }));
    const x = seen[0] as RunRecord;
    assert.ok(RECORD_RAW_LIMIT_BYTES === 8 * 1_048_576);
    assert.equal(x.rawDropped, true);
    assert.equal(x.stdout, undefined);
    assert.equal(x.result.text.length <= 100, true, "the served text, capped");
    const capped = ToolSpec.parse({
      name: "capped",
      description: "Over its cap.",
      command: ["node", "-e", 'for (let i = 0; i < 50; i++) console.log("line " + i)'],
      timeoutMs: 10_000,
      cap: { bytes: 4096, lines: 5 },
      dataClass: "aggregate",
      profiles: ["owner"],
    });
    await runTool(capped, {}, options(db, { record: (y) => seen.push(y) }));
    assert.equal(seen[1]?.truncated, true);
    assert.equal(seen[1]?.stdout?.split("\n").filter(Boolean).length, 5);
  });

  it("a record hook that throws never fails the call, and a refusal isn't recorded", async () => {
    const { db } = registry();
    let calls = 0;
    const r = await runTool(
      spec("acme_stats"),
      { service: "checkout", region: "r1", window: "1h" },
      options(db, {
        record: () => {
          calls++;
          throw new Error("disk full");
        },
      }),
    );
    assert.equal(r.outcome, "ok");
    assert.equal(calls, 1);
    const bad = await runTool(
      spec("acme_stats"),
      { service: "NOPE" },
      options(db, { record: () => calls++ }),
    );
    assert.equal(bad.outcome, "refused");
    assert.equal(calls, 1);
  });
});

describe("T17 Recorder: by dataClass (§2.3)", () => {
  async function recorded(tool: string, r: RunRecord = record(tool), c: RecordContext = ctx()) {
    const { audit, dir } = registry();
    const store = new EvalStore(join(dir, "evals"));
    const rec = new Recorder({ store, enabled: () => true, audit });
    rec.tap(spec(tool), c)?.(r);
    await rec.flush();
    return { store, files: store.recordings() };
  }

  it("aggregate and docs keep raw stdout and stderr, the args, the resolved window and the live fields", async () => {
    const { store, files } = await recorded("acme_stats");
    assert.equal(files.length, 1);
    const file = files[0]?.path as string;
    assert.equal(file, join(store.recordingsDir, localDate(T0), "e_inc_1", "01-acme_stats.json"));
    const j = readJson(file);
    assert.equal(j.stdout, "error_rate 0.31\n");
    assert.equal(j.stderr, "warn: slow\n");
    assert.equal(j.stdoutIs, "raw");
    assert.deepEqual(j.args, { service: "checkout", region: "r1", window: 7200 });
    // No top-level `region`: it was a copy of the argument, which `args` keeps (nothing read it).
    assert.ok(!("region" in j));
    assert.equal(j.dataClass, "aggregate");
    assert.equal(j.sessionId, "s_inc_1");
    assert.equal(j.chatKind, "oncall");
    assert.equal(j.dial, "serious");
    assert.equal(j.exitCode, 0);
    assert.equal(j.timedOut, false);
    assert.equal(j.truncated, false);
    assert.match(String(j.manifestHash), /^[0-9a-f]{16}$/);
    const w = j.window as { start: string; end: string };
    assert.equal(Date.parse(w.end), T0.getTime());
    assert.equal(Date.parse(w.end) - Date.parse(w.start), 7200_000);
    assert.match(String(j.capturedAt), /[+-]\d{2}:\d{2}$|Z$/);
    const docs = await recorded(
      "logs_between",
      record("logs_between", { args: { from: "2026-11-18 12:00" } }),
    );
    assert.equal(readJson(docs.files[0]?.path as string).stdout, "error_rate 0.31\n");
  });

  it("code keeps only the text the session was served; user-level only the tool and argument names", async () => {
    const code = await recorded(
      "read_code",
      record("read_code", {
        stdout: "secret raw line\nfn main() {}\n",
        result: { ...record("read_code").result, text: "fn main() {}\n", truncated: true },
      }),
    );
    const c = readJson(code.files[0]?.path as string);
    assert.equal(c.stdout, "fn main() {}\n");
    assert.equal(c.stdoutIs, "served");
    assert.equal(c.stderr, "");
    assert.equal(c.truncated, true);
    const user = await recorded("user_lookup", record("user_lookup", { args: { user: "123456789012" } }));
    const u = readJson(user.files[0]?.path as string);
    assert.deepEqual(u.argNames, ["user"]);
    for (const k of ["argv", "args", "stdout", "stderr", "window", "region"]) assert.equal(k in u, false, k);
    assert.doesNotMatch(readFileSync(user.files[0]?.path as string, "utf8"), /123456789012|error_rate/);
  });

  it("a tool that shapes its output records only what the session was served; old raw recordings still read", async () => {
    const shaped = ToolSpec.parse({
      name: "json_tool",
      description: "JSON with a field dropped.",
      command: ["printf", "x"],
      timeoutMs: 5000,
      cap: { bytes: 4096, lines: 50 },
      dataClass: "aggregate",
      profiles: ["owner"],
      output: { drop: ["operator"] },
    });
    const raw = '{"ok":1,"operator":"alice"}\n';
    // Even a hook that hands over raw output (a runner from before the rule) has it dropped.
    const r = record("acme_stats", {
      tool: "json_tool",
      args: {},
      stdout: raw,
      stderr: "operator alice signed in\n",
      result: { ...record("acme_stats").result, tool: "json_tool", text: '{"ok":1}\n' },
    });
    const j = recordingOf(shaped, ctx(), r);
    assert.equal(j.stdoutIs, "served");
    assert.equal(j.stdout, '{"ok":1}\n');
    assert.equal(j.stderr, "");
    assert.doesNotMatch(JSON.stringify(j), /alice/);
    for (const reduce of [{ reduce: "log_signatures" }, { project: ["ok"] }] as const) {
      const t = ToolSpec.parse({ ...shaped, output: reduce });
      assert.equal(recordingOf(t, ctx(), r).stdoutIs, "served", JSON.stringify(reduce));
    }
    // A recording made before the rule (raw stdout of a shaped tool) is still read, and shaped when served.
    const old = readRecording("01-json_tool.json", { ...j, stdoutIs: "raw", stdout: raw }, [shaped], {
      repos: [],
    });
    assert.equal(old.unserved, undefined);
    assert.equal(old.served, false);
    const call = buildCall(shaped, {}, { repos: { repos: [] }, now: T0 });
    assert.ok(call.ok);
    assert.deepEqual(serveRecorded(call, old.stdout, old.served), {
      text: '{\n  "ok": 1\n}\n',
      truncated: false,
    });
  });

  it("a `fixture` tool and a Recorder that's off record nothing", async () => {
    const { audit, dir } = registry();
    const store = new EvalStore(join(dir, "evals"));
    let on = true;
    const rec = new Recorder({ store, enabled: () => on, audit });
    assert.equal(rec.tap(spec("big_dump"), ctx()), undefined);
    on = false;
    assert.equal(rec.tap(spec("acme_stats"), ctx()), undefined);
    assert.equal(existsSync(store.dir), false);
  });

  it("folders 0700, files 0600; numbering continues per episode", async () => {
    const { audit, dir } = registry();
    const store = new EvalStore(join(dir, "evals"));
    const rec = new Recorder({ store, enabled: () => true, audit });
    for (let i = 0; i < 3; i++) rec.tap(spec("acme_stats"), ctx())?.(record("acme_stats"));
    await rec.flush();
    assert.deepEqual(
      store.recordings().map((x) => x.name),
      ["01-acme_stats.json", "02-acme_stats.json", "03-acme_stats.json"],
    );
    for (const d of [store.dir, ...dirsUnder(store.dir)]) assert.equal(mode(d), 0o700, d);
    for (const x of filesUnder(store.dir)) assert.equal(mode(x), 0o600, x);
    // A new store over the same folder (a restart) continues the numbering.
    const again = new Recorder({ store: new EvalStore(store.dir), enabled: () => true, audit });
    again.tap(spec("acme_stats"), ctx())?.(record("acme_stats"));
    await again.flush();
    assert.ok(existsSync(join(store.recordingsDir, localDate(T0), "e_inc_1", "04-acme_stats.json")));
  });

  it("a recording failure is logged; the call is untouched and later recordings still go", async () => {
    const { audit, dir } = registry();
    // `evals` is a file: nothing can be written under it.
    writeFileSync(join(dir, "evals"), "not a folder");
    const logs: string[] = [];
    const rec = new Recorder({
      store: new EvalStore(join(dir, "evals")),
      enabled: () => true,
      audit,
      log: (m) => logs.push(m),
    });
    const tap = rec.tap(spec("acme_stats"), ctx());
    assert.doesNotThrow(() => tap?.(record("acme_stats")));
    await rec.flush();
    assert.equal(logs.length, 1);
    assert.match(logs[0] ?? "", /^evals: recording of acme_stats not written/);
    // And through the runner: the call's result is what it would be without a Recorder.
    const r = await runTool(
      spec("acme_stats"),
      { service: "checkout", region: "r1", window: "1h" },
      {
        repos: { repos: [] },
        secrets: new Map(),
        homes: HOMES,
        ownerPath: undefined,
        audit,
        actor: "s1",
        sandbox: OPEN,
        baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        record: rec.tap(spec("acme_stats"), ctx()) as (r: RunRecord) => void,
      },
    );
    assert.equal(r.outcome, "ok");
    assert.equal(r.text, "checkout\nr1\n3600\n");
    await rec.flush();
    assert.equal(logs.length, 2);
  });
});

describe("T17 Recorder: size limits and the 14 days (§2.1)", () => {
  it("past the turn's limit a call keeps its metadata only; the next turn starts again", async () => {
    const { audit, dir } = registry();
    const store = new EvalStore(join(dir, "evals"));
    const rec = new Recorder({ store, enabled: () => true, audit, limits: { turnBytes: 2_000 } });
    const turn = {};
    const big = record("acme_stats", { stdout: "z".repeat(900) });
    for (let i = 0; i < 3; i++) rec.tap(spec("acme_stats"), ctx({ turn }))?.(big);
    rec.tap(spec("acme_stats"), ctx({ turn: {} }))?.(big);
    await rec.flush();
    const js = store.recordings().map((x) => readJson(x.path));
    assert.equal(js.length, 4);
    assert.equal(js[0]?.stdout, "z".repeat(900));
    assert.equal(js[1]?.turnLimit, true);
    assert.equal(js[1]?.rawDropped, true);
    assert.equal("stdout" in (js[1] as object), false);
    assert.equal(js[2]?.turnLimit, true);
    assert.equal(js[3]?.stdout, "z".repeat(900), "a new turn");
  });

  it("past the unsaved limit the oldest go first; the owner is told at most once a day", async () => {
    const { audit, db, dir } = registry();
    const store = new EvalStore(join(dir, "evals"));
    const told: string[] = [];
    let now = T0;
    const rec = new Recorder({
      store,
      enabled: () => true,
      audit,
      now: () => now,
      notifyOwner: (t) => told.push(t),
      limits: { unsavedBytes: 5_000 },
    });
    const one = record("acme_stats", { stdout: "q".repeat(1_000) });
    for (let i = 0; i < 6; i++) {
      rec.tap(spec("acme_stats"), ctx({ episodeId: `e${i}` }))?.({ ...one, at: later(i * 60_000) });
      await rec.flush();
    }
    assert.ok(store.unsavedBytes() <= 5_000);
    const left = store.recordings().map((x) => x.episode);
    assert.equal(left.includes("e0"), false, "the oldest went");
    assert.equal(left.includes("e5"), true, "the newest stays");
    assert.equal(told.length, 1);
    assert.match(told[0] ?? "", /oldest .* deleted/);
    now = later(DAY + MIN);
    rec.tap(spec("acme_stats"), ctx({ episodeId: "e9" }))?.({ ...one, at: now });
    await rec.flush();
    assert.equal(told.length, 2, "a day later the owner hears again");
    const rows = db
      .prepare("SELECT decision, refs FROM audit WHERE kind = 'eval.recordings_pruned'")
      .all() as Array<{
      decision: string;
      refs: string;
    }>;
    assert.ok(rows.length >= 2);
    assert.ok(rows.every((r) => r.decision === "size"));
  });

  it("the hourly sweep deletes unsaved recordings past 14 days, keeping younger ones", async () => {
    const { audit, db, dir } = registry();
    const store = new EvalStore(join(dir, "evals"));
    let now = T0;
    const rec = new Recorder({ store, enabled: () => true, audit, now: () => now });
    rec.tap(spec("acme_stats"), ctx({ episodeId: "old" }))?.(record("acme_stats", { at: T0 }));
    rec.tap(spec("acme_stats"), ctx({ episodeId: "new" }))?.(record("acme_stats", { at: later(5 * DAY) }));
    await rec.flush();
    now = later(14 * DAY);
    rec.sweep();
    assert.equal(store.recordings().length, 2, "14 days to the day: kept");
    now = later(15 * DAY);
    rec.sweep();
    assert.deepEqual(
      store.recordings().map((x) => x.episode),
      ["new"],
    );
    const row = db
      .prepare("SELECT decision, refs FROM audit WHERE kind = 'eval.recordings_pruned'")
      .get() as {
      decision: string;
      refs: string;
    };
    assert.equal(row.decision, "expired");
    assert.deepEqual(JSON.parse(row.refs), { folders: 1, files: 1 });
  });
});

describe("T17 manifest window (G4) and replay (Defaults 7)", () => {
  const base = {
    name: "t",
    description: "test",
    args: {
      last: { type: "duration", max: "7d" },
      since: { type: "string", maxLen: 40, optional: true },
      until: { type: "string", maxLen: 40, optional: true },
      n: { type: "int", min: 1, max: 9, optional: true },
      kind: { type: "enum", values: ["a"], optional: true },
    },
    command: ["prog", "{last}", "--since={since}", "--until={until}", "-n={n}", "-k={kind}"],
    timeoutMs: 1000,
    cap: { bytes: 1000, lines: 10 },
    dataClass: "aggregate",
    profiles: ["owner"],
  };
  const parses = (window: unknown) => ToolSpec.safeParse({ ...base, window }).success;

  it("names existing arguments of suitable types; the schema keeps both replay values", () => {
    assert.ok(parses({ last: "last" }));
    assert.ok(parses({ last: "n" }), "an int of seconds");
    assert.ok(parses({ start: "since", end: "until", zone: "+08:00" }));
    assert.ok(parses({ last: "last", start: "since", zone: "Z" }));
    assert.equal(parses({ last: "nope" }), false, "no such argument");
    assert.equal(parses({ last: "since" }), false, "last: a duration or an int");
    assert.equal(parses({ start: "kind" }), false, "start: text or an int");
    assert.equal(parses({ end: "until" }), false, "end needs start");
    assert.equal(parses({}), false, "last or start");
    assert.equal(parses({ last: "last", zone: "SGT" }), false, "an offset");
    assert.equal(parses({ last: "last", extra: 1 }), false, "strict");
    // Existing manifests, with `replay: live` or `fixture` and no window, load unchanged.
    const bundled = parseToolsYaml(
      readFileSync(join(import.meta.dirname, "..", "packs/git/tools.yaml"), "utf8"),
    );
    assert.ok(bundled.tools.length > 0);
    assert.ok(bundled.tools.every((t) => t.window === undefined && t.replay === "live"));
    assert.equal(ToolSpec.parse({ ...base, replay: "fixture" }).replay, "fixture");
  });

  it("resolves a relative window against the call's time, with an offset", () => {
    const t = ToolSpec.parse({ ...base, window: { last: "last" } });
    const w = resolveWindow(t, { last: 7200 }, T0);
    assert.ok(w);
    assert.equal(Date.parse(w.start), T0.getTime() - 7200_000);
    assert.equal(Date.parse(w.end), T0.getTime());
    assert.match(w.start, /T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/);
    const z = ToolSpec.parse({ ...base, window: { last: "last", zone: "+08:00" } });
    assert.deepEqual(resolveWindow(z, { last: 7200 }, T0), {
      start: "2026-11-18T12:02:00+08:00",
      end: "2026-11-18T14:02:00+08:00",
    });
    assert.equal(resolveWindow(t, {}, T0), undefined, "no window argument in the call");
    assert.equal(resolveWindow(ToolSpec.parse(base), { last: 60 }, T0), undefined, "no window declared");
  });

  it("resolves an absolute window in the tool's zone, or its own; end defaults to the call", () => {
    const t = ToolSpec.parse({ ...base, window: { start: "since", end: "until", zone: "+08:00" } });
    assert.deepEqual(
      resolveWindow(t, { last: 60, since: "2026-11-18 12:00", until: "2026-11-18T13:30:00" }, T0),
      {
        start: "2026-11-18T12:00:00+08:00",
        end: "2026-11-18T13:30:00+08:00",
      },
    );
    assert.deepEqual(resolveWindow(t, { last: 60, since: "2026-11-18T04:00:00Z" }, T0), {
      start: "2026-11-18T12:00:00+08:00",
      end: "2026-11-18T14:02:00+08:00",
    });
    assert.deepEqual(
      resolveWindow(t, { last: 60, since: "1794974400" }, T0)?.start,
      "2026-11-18T12:00:00+08:00",
    );
    assert.equal(resolveWindow(t, { last: 60, since: "yesterday" }, T0), undefined);
    assert.equal(
      resolveWindow(t, { last: 60, since: "2026-11-18 13:00", until: "2026-11-18 12:00" }, T0),
      undefined,
      "an end before the start",
    );
    const utc = ToolSpec.parse({ ...base, window: { start: "since" } });
    assert.equal(
      Date.parse(resolveWindow(utc, { last: 1, since: "2026-11-18 04:00" }, T0)?.start ?? ""),
      Date.parse("2026-11-18T04:00:00Z"),
      "UTC without a zone",
    );
  });

  it("the Recorder stores the resolved window of each call", () => {
    const j = recordingOf(
      spec("logs_between"),
      ctx(),
      record("logs_between", { args: { from: "2026-11-18 12:00" } }),
    );
    assert.deepEqual(j.window, { start: "2026-11-18T12:00:00+08:00", end: "2026-11-18T14:02:00+08:00" });
    const none = recordingOf(spec("read_code"), ctx(), record("read_code"));
    assert.equal(none.window, null);
  });
});

describe("T17 the floor: ~/.fushi/evals/", () => {
  const home = "/Users/o";
  const paths = resolvePaths(`${home}/.fushi`);
  const real = (p: string) => p;
  const scratch = `${paths.sessionsDir}/s1/tmp`;
  const fs = (profile: "owner" | "group" | "coding") =>
    sandboxFilesystem(
      {
        profile,
        outside: false,
        paths,
        scratch,
        realpath: real,
        ...(profile === "coding"
          ? {
              coding: {
                repoId: "r",
                layout: "checkout",
                worktree: "/src/r/.worktrees/w",
                gitDir: "/src/r/.git",
                checkout: "/src/r",
                memoryDir: `${paths.personaDir}/repos/r/memory`,
              },
            }
          : {}),
      },
      home,
    );

  it("is write-denied and read-denied to every session", () => {
    assert.equal(paths.evalsDir, `${home}/.fushi/evals`);
    for (const p of ["owner", "group", "coding"] as const) {
      assert.ok(fs(p).denyWrite.includes(paths.evalsDir), p);
      // Safeguards §4: FUSHI's records (recordings hold raw tool output and other chats' messages).
      assert.ok(fs(p).denyRead.includes(paths.evalsDir), p);
    }
    const owner = { ...fs("owner"), cwd: home, realpath: real };
    const file = `${paths.evalsDir}/cases/C41/case.yaml`;
    assert.match(fileScopeViolation(owner, "Write", { file_path: file }) ?? "", /read-only/);
    assert.match(fileScopeViolation(owner, "Read", { file_path: file }) ?? "", /can't be read/);
    const group = { ...fs("group"), cwd: "/tmp/empty", realpath: real };
    assert.match(fileScopeViolation(group, "Read", { file_path: file }) ?? "", /can't be read/);
  });
});

describe("T17 registry: migration 14", () => {
  it("keeps a v13 registry's card tokens, adds eval_cards (one per episode) and the purpose `evals`", () => {
    const file = join(tempDir("fushi-v14-"), "fushi.sqlite");
    const v13 = openRegistry(file, { migrations: MIGRATIONS.slice(0, 13) });
    const now = T0.toISOString();
    v13
      .prepare(
        "INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at) VALUES (?, 'metrics', 'mc1', ?, '[]', 'lark:oc_dm', ?, ?)",
      )
      .run("a".repeat(32), "b".repeat(64), now, now);
    assert.throws(() =>
      v13
        .prepare(
          "INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at) VALUES (?, 'evals', 'ec1', ?, '[]', 'lark:oc_dm', ?, ?)",
        )
        .run("c".repeat(32), "d".repeat(64), now, now),
    );
    v13.close();
    const db = openRegistry(file, { migrations: MIGRATIONS.slice(0, 14) });
    assert.equal(schemaVersion(db), 14);
    assert.equal((db.prepare("SELECT count(*) AS n FROM card_tokens").get() as { n: number }).n, 1);
    db.prepare(
      "INSERT INTO card_tokens (nonce, purpose, ref_id, hash, choices, chat_id, created_at, expires_at) VALUES (?, 'evals', 'ec1', ?, '[]', 'lark:oc_dm', ?, ?)",
    ).run("c".repeat(32), "d".repeat(64), now, now);
    const ins = (id: string, episode: string, status = "waiting", caseId: string | null = null) =>
      db
        .prepare(
          "INSERT INTO eval_cards (card_id, episode_id, chat_id, via, status, due_at, case_id, created_at) VALUES (?, ?, 'lark:oc_w', 'incident', ?, ?, ?, ?)",
        )
        .run(id, episode, status, now, caseId, now);
    ins("ec1", "e1");
    assert.throws(() => ins("ec2", "e1"), /UNIQUE/, "one card per episode, ever");
    assert.throws(() => ins("ec3", "e3", "saved"), /CHECK/, "a saved card names its case");
    assert.throws(() => ins("ec4", "e4", "waiting", "C41"), /CHECK/);
    assert.throws(() => ins("ec5", "e5", "saved", "X1"), /CHECK/);
    ins("ec6", "e6", "saved", "C41");
    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO eval_cards (card_id, episode_id, chat_id, via, due_at, created_at) VALUES ('ec7', 'e7', 'c', 'other', ?, ?)",
          )
          .run(now, now),
      /CHECK/,
    );
  });
});

describe("T17 case.yaml schema (§2.2)", () => {
  const HISTORICAL = `id: C07
title: checkout errors in region R after a consumer deploy
source: capture            # capture | live
status: ready              # draft until truth is set
truth: "The orders-consumer deploy at 17:28 overloaded checkout; rolling it back at 18:04 fixed it."
questions:
  - { ask: "Is checkout failing in region R, and since when?", answer: "yes, from about 17:35" }
  - { ask: "What caused it?", answer: "the orders-consumer deploy", reach: none }  # deploy history has no tool
  - { ask: "Did region S see it too?", answer: unknown }                          # ungraded
notes:
  - "Deploy history has no tool: naming it as the next check is a correct next step."
chats:
  room: { kind: oncall, mode: active, name: "checkout incident room", members: 12 }
  team: { kind: team, mode: mention, name: "payments team", members: 8 }
variants:
  oncall:
    messages:
      - { at: "2026-10-02T18:10:00+08:00", chat: room, from: alert, text: "[P1] checkout error rate high, region R" }
      - { at: "2026-10-02T18:11:30+08:00", chat: room, from: person_a, mentions: [fushi], quotes: 1,
          text: "@FUSHI is this the deploy? We need to know if we roll back." }
    expect:
      - { message: 1, episode: new, profile: group, dial: serious, topic: alert }
      - { message: 2, episode: same_as_1 }
  team:
    messages:
      - { at: "2026-10-02T18:12:00+08:00", chat: team, from: person_b, mentions: [fushi],
          text: "@FUSHI checkout looks broken in R, anything going on?" }
    expect: [{ message: 1, episode: new, profile: group, dial: light }]
  dm:
    messages:
      - { at: "2026-10-02T18:12:00+08:00", chat: dm, from: owner, text: "checkout R errors? deploy?" }
    expect: [{ message: 1, episode: new, profile: owner, dial: relaxed }]
approvals: deny            # how the replay answers an approval card: deny (default) | approve
recordings: capture/C07/   # relative to ~/.fushi/evals/
`;

  it("a historical case written by hand per §2.2 validates", () => {
    const c = parseCase(HISTORICAL);
    assert.equal(c.id, "C07");
    assert.equal(c.questions[1]?.reach, "none");
    assert.equal(c.questions[2]?.answer, "unknown");
    assert.deepEqual(Object.keys(c.variants), ["oncall", "team", "dm"]);
    assert.equal(c.variants.oncall?.messages[1]?.quotes, 1);
    assert.equal(c.recordings, "capture/C07/");
  });

  it("refuses a ready case without truth, an unknown chat, a real ID as a sender, a bad quote", () => {
    const bad = (edit: (c: Record<string, unknown>) => void) => {
      const raw = structuredClone(parseCase(HISTORICAL)) as unknown as Record<string, unknown>;
      edit(raw);
      return CaseFile.safeParse(raw).success === false;
    };
    assert.ok(bad((c) => delete c.truth));
    const first = (c: Record<string, unknown>) =>
      (c.variants as { oncall: { messages: Array<Record<string, unknown>> } }).oncall.messages[0] as Record<
        string,
        unknown
      >;
    assert.ok(bad((c) => (first(c).chat = "elsewhere")));
    assert.ok(bad((c) => (first(c).from = "lark:ou_123")));
    assert.ok(bad((c) => (first(c).quotes = 1)));
    assert.ok(bad((c) => (c.id = "case7")));
    assert.ok(
      bad((c) => (c.extra = 1)),
      "strict",
    );
  });
});

// ---- The save card, on the fake adapter --------------------------------------------------------------------

const HOME = "home";
const OWNER = f("u_owner_90");
const ALICE = f("u_alice_91");
const BOB = f("u_bob_92");
const ALERT = f("u_alert_95");
const ROOM = f("c_inc_93");
const DM = f("c_dm_94");
/** Every real ID and name the case must never hold, in every form. */
const REAL = [
  "u_owner_90",
  "u_alice_91",
  "u_bob_92",
  "u_alert_95",
  "c_inc_93",
  "c_dm_94",
  "fake:",
  "Alice",
  "Wong",
  "Bob Li",
  "m_w1",
  "m_w2",
  "m_w3",
  "m_w4",
];

interface CardSent {
  op: string;
  chat: string;
  messageId: string;
  message: OutboundMessage;
}

function cardWorld(o: { record?: boolean } = {}) {
  const dir = tempDir("fushi-evalcards-");
  const paths = resolvePaths(join(dir, "fushi"));
  const db = openRegistry(paths.registryFile);
  let now = T0;
  const clock = () => now;
  const audit = new AuditLog(db, { now: clock });
  const acl = aclSchema(["fake"]).parse({
    owner: { id: OWNER, tenantId: f(HOME) },
    chats: [{ id: ROOM, kind: "oncall", mode: "active", answer: "everyone" }],
    alertSources: [{ id: ALERT, chats: [ROOM] }],
  });
  const events: AdapterEvent[] = [];
  const adapter = new FakeAdapter({
    store: new RegistryAdapterStore(db),
    sink: (e) => events.push(e),
    now: clock,
  });
  adapter.addGroup("c_inc_93", {
    name: "Checkout incident room",
    members: { u_owner_90: HOME, u_alice_91: HOME, u_bob_92: HOME },
  });
  adapter.addDm("c_dm_94", "u_owner_90", HOME);
  adapter.memberNames.set("u_alice_91", "Alice Wong");
  adapter.memberNames.set("u_bob_92", "Bob Li");
  upsertGroup(db, { chatId: ROOM, status: "allowed", name: "Checkout incident room", at: T0 });
  recordOwnerDmChat(db, { chatId: DM, messageId: f("m_first"), at: T0 });
  const chatOut = new ChatOut({ adapter: () => adapter, acl: () => acl });
  const ownerDm = new OwnerDm({ db, adapter: () => adapter, out: chatOut, acl: () => acl, now: clock });
  const store = new EvalStore(paths.evalsDir);
  // The historical captures, C01–C40 (only their folders matter here).
  for (let i = 1; i <= 40; i++)
    mkdirSync(join(store.captureDir, `C${String(i).padStart(2, "0")}`), { recursive: true });
  const state = { record: o.record ?? true };
  const recorder = new Recorder({ store, enabled: () => state.record, audit, now: clock });
  const cards = new EvalCards({
    adapters: LARK_ADAPTERS,
    db,
    audit,
    acl: () => acl,
    owner: ownerDm,
    out: chatOut,
    store,
    enabled: () => state.record,
    quietMs: () => 30 * MIN,
    chatInfo: (id) => (id === ROOM ? { name: "Checkout incident room", members: 3 } : {}),
    personNames: async (ids) => {
      const m = new Map<string, string>();
      for (const id of ids) {
        const n = adapter.memberNames.get(id.slice("fake:".length));
        if (n) m.set(id, n);
      }
      return m;
    },
    now: clock,
    newId: (() => {
      let n = 0;
      return () => `ec${++n}`;
    })(),
  });
  const intake = new Intake({
    db,
    audit,
    acl: () => acl,
    adapter: () => adapter,
    ...unwiredHandlers(() => {}),
    evals: { click: (i) => void cards.click(i), rated: (r) => cards.rated(r) },
    ownerReplies: { take: (m) => cards.ownerReply(m) },
    now: clock,
  });
  const run = async () => {
    const out: string[] = [];
    while (events.length > 0) out.push(await intake.handle(events.shift() as AdapterEvent));
    await cards.idle();
    await settle();
    await cards.idle();
    return out;
  };
  const sent = () => adapter.sent as unknown as CardSent[];
  const cardsSent = () => sent().filter((s) => s.op === "create" && s.message.form === "approval");
  const edits = () => sent().filter((s) => s.op === "edit" && s.message.form === "approval");
  const lastEdit = () => (edits().at(-1)?.message as { resolved?: string } | undefined)?.resolved;
  let n = 0;
  const click = async (card: CardSent, choice: string, by = OWNER) => {
    const token = (card.message as { token: CardToken }).token;
    adapter.deliver({
      type: "card_action",
      dedupId: f(`click-${++n}`),
      receivedAt: now.toISOString(),
      chatId: f(card.chat),
      messageId: f(card.messageId),
      actorId: by,
      tenantId: f(HOME),
      value: { ...token, choice },
    });
    return (await run())[0];
  };
  const quoteReply = async (card: CardSent, text: string) => {
    adapter.deliverMessage({
      id: `q${++n}`,
      chat: "c_dm_94",
      sender: "u_owner_90",
      tenant: HOME,
      text,
      parent: card.messageId,
    });
    return (await run())[0];
  };
  const rate = async (chatId: string, messageId: string, rating: "up" | "down" = "down", by = OWNER) => {
    adapter.deliver({
      type: "rating",
      dedupId: f(`rate-${++n}`),
      receivedAt: now.toISOString(),
      chatId,
      messageId,
      raterId: by,
      rating,
      action: "added",
    });
    return (await run())[0];
  };
  /** The incident: an alert in the incident room, a question, FUSHI's reply, a follow-up; session dial serious. */
  const incident = (episodeId = "e_inc_1", sessionId = "s_inc_1") => {
    db.prepare(
      "INSERT INTO episodes (episode_id, chat_id, label, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?)",
    ).run(episodeId, ROOM, "checkout error rate high in region R", T0.toISOString(), T0.toISOString());
    db.prepare(
      "INSERT INTO sessions (session_id, chat_id, episode_id, profile, dial, created_at, last_activity_at) VALUES (?, ?, ?, 'group', 'serious', ?, ?)",
    ).run(sessionId, ROOM, episodeId, T0.toISOString(), T0.toISOString());
    const msg = (
      id: string,
      sender: string,
      min: number,
      text: string,
      extra: { parentId?: string; fromFushi?: boolean } = {},
    ) =>
      recordChatMessage(db, {
        chatId: ROOM,
        messageId: f(`${id}_${episodeId}`),
        episodeId,
        sender,
        fromFushi: extra.fromFushi ?? false,
        sentAt: later(min * MIN),
        text,
        ...(extra.parentId ? { parentId: f(`${extra.parentId}_${episodeId}`) } : {}),
      });
    msg("m_w1", ALERT, 0, "[P1] checkout error rate high in region R");
    msg(
      "m_w2",
      ALICE,
      3,
      "@FUSHI is this the deploy? Bob Li says fake:u_bob_92 rolled it, see chat c_inc_93",
      { parentId: "m_w1" },
    );
    msg("m_w3", "fushi", 8, "Error rate is 31% in R since 13:55; the deploy at 13:50 is the likely cause.", {
      fromFushi: true,
    });
    msg("m_w4", BOB, 18, "Alice Wong: restarting the cache node now");
    db.prepare(
      "INSERT INTO routing_decisions (dedup_id, chat_id, message_id, sender, episode_id, method, turn, at) VALUES (?, ?, ?, ?, ?, 'rule', ?, ?)",
    ).run(
      "d1",
      ROOM,
      f(`m_w2_${episodeId}`),
      ALICE,
      episodeId,
      JSON.stringify({ mentionsBot: true }),
      later(3 * MIN).toISOString(),
    );
    return { episodeId, sessionId };
  };
  const setNow = (d: Date) => {
    now = d;
  };
  return {
    db,
    audit,
    adapter,
    store,
    recorder,
    cards,
    intake,
    run,
    cardsSent,
    edits,
    lastEdit,
    click,
    quoteReply,
    rate,
    incident,
    setNow,
    state,
    paths,
  };
}

type CardWorld = ReturnType<typeof cardWorld>;

/** Steps 1–4: the alert, a recorded typed-tool call, the reply, and the turn's end at 14:31. */
async function recordedIncident(w: CardWorld) {
  const { episodeId, sessionId } = w.incident();
  w.recorder.tap(
    spec("acme_stats"),
    ctx({ episodeId, sessionId }),
  )?.(record("acme_stats", { at: later(5 * MIN) }));
  await w.recorder.flush();
  w.setNow(later(29 * MIN));
  w.cards.turnEnded({ sessionId, episodeId, chatId: ROOM });
  return { episodeId, sessionId };
}

const cardOf = (w: CardWorld) => {
  const c = w.cardsSent().at(-1);
  assert.ok(c, "a card was sent");
  return c;
};

describe("T17 save card: an incident, recorded and saved (§1b)", () => {
  it("1–4: no card while the episode is busy; after 30 quiet minutes one card, in the DM, with its line", async () => {
    const w = cardWorld();
    const { episodeId } = await recordedIncident(w);
    assert.equal(evalCardOfEpisode(w.db, episodeId)?.status, "waiting");
    w.setNow(later((29 + 29) * MIN));
    await w.cards.tick();
    assert.equal(w.cardsSent().length, 0, "29 quiet minutes: not yet");
    // Another incident turn moves it on.
    w.cards.turnEnded({ sessionId: "s_inc_1", episodeId, chatId: ROOM });
    w.setNow(later((29 + 29 + 29) * MIN));
    await w.cards.tick();
    assert.equal(w.cardsSent().length, 0);
    w.setNow(later((29 + 29 + 30) * MIN));
    await w.cards.tick();
    const card = cardOf(w);
    assert.equal(card.chat, "c_dm_94");
    const m = card.message as Extract<OutboundMessage, { form: "approval" }>;
    assert.equal(m.title, "Save as an eval case?");
    const hm = (d: Date) =>
      `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    assert.equal(
      m.action,
      `Checkout incident room · ${hm(T0)}–${hm(later(18 * MIN))} · 2 questions · 1 tool call recorded · oncall incident`,
    );
    assert.deepEqual(
      m.buttons.map((b) => [b.label, b.choice]),
      [
        ["Save", "save"],
        ["Not this one", "not_now"],
      ],
    );
    assert.equal(m.token.purpose, "evals");
    // The Lark adapter takes every button back (purpose and choice).
    for (const b of m.buttons)
      assert.equal(
        parseCardValue({
          fushi: "1",
          p: m.token.purpose,
          r: m.token.refId,
          h: m.token.hash,
          n: m.token.nonce,
          c: b.choice,
        })?.choice,
        b.choice,
      );
    assert.equal(evalCardOfEpisode(w.db, episodeId)?.status, "offered");
  });

  it("4″: a second trigger in the same episode (an incident turn, a 👎) sends nothing more", async () => {
    const w = cardWorld();
    const { episodeId, sessionId } = await recordedIncident(w);
    w.setNow(later(60 * MIN));
    await w.cards.tick();
    assert.equal(w.cardsSent().length, 1);
    w.cards.turnEnded({ sessionId, episodeId, chatId: ROOM });
    assert.equal(await w.rate(ROOM, f(`m_w3_${episodeId}`)), "rated");
    w.setNow(later(200 * MIN));
    await w.cards.tick();
    assert.equal(w.cardsSent().length, 1, "one card per episode, ever");
  });

  it("5, 6, 6′: Save cuts C41 with its recordings; the quote-reply sets truth; the last cause wins", async () => {
    const w = cardWorld();
    const { episodeId } = await recordedIncident(w);
    w.setNow(later(60 * MIN));
    await w.cards.tick();
    const card = cardOf(w);
    // Someone else's click and a forged one don't count.
    assert.equal(await w.click(card, "save", ALICE), "ignored");
    assert.equal(existsSync(join(w.store.casesDir, "C41")), false);
    assert.equal(await w.click(card, "save"), "accepted");
    const dir = join(w.store.casesDir, "C41");
    const c = parseCase(readFileSync(join(dir, "case.yaml"), "utf8"));
    assert.equal(c.id, "C41", "after the historical C01–C40");
    assert.equal(c.source, "live");
    assert.equal(c.status, "draft");
    assert.equal(c.truth, undefined);
    assert.equal(c.title, "checkout error rate high in region R");
    assert.deepEqual(c.chats, {
      oncall: { kind: "oncall", mode: "active", name: "Checkout incident room", members: 3 },
    });
    const v = c.variants.oncall;
    assert.ok(v);
    assert.equal(v.dial, "serious");
    assert.deepEqual(
      v.messages.map((m) => [m.from, m.chat, m.quotes ?? null, m.mentions ?? null]),
      [
        ["alert", "oncall", null, null],
        ["person_a", "oncall", 1, ["fushi"]],
        ["person_b", "oncall", null, null],
      ],
    );
    assert.equal(c.live?.replies.length, 1, "FUSHI's live reply, kept for reference");
    assert.equal(c.live?.via, "incident");
    assert.equal(c.recordings, "cases/C41/capture/");
    // The recordings moved with the case.
    assert.deepEqual(readdirSync(join(dir, "capture")), ["01-acme_stats.json"]);
    assert.deepEqual(w.store.recordingsOf(episodeId), []);
    for (const d of [dir, ...dirsUnder(dir)]) assert.equal(mode(d), 0o700);
    for (const x of filesUnder(dir)) assert.equal(mode(x), 0o600);
    assert.match(
      w.lastEdit() ?? "",
      /^✓ Saved as C41\. What was the real cause\? Quote-reply this card with one line\.$/,
    );
    const row = w.db.prepare("SELECT actor, refs FROM audit WHERE kind = 'eval.case_saved'").get() as {
      actor: string;
      refs: string;
    };
    assert.equal(row.actor, OWNER);
    assert.deepEqual(JSON.parse(row.refs), { cardId: "ec1", caseId: "C41", messages: 3, recordings: 1 });
    // A second tap on the used token does nothing.
    assert.equal(await w.click(card, "save"), "rejected");
    assert.equal(existsSync(join(w.store.casesDir, "C42")), false);

    // 6: the owner's quote-reply is the cause; the askers' questions become ungraded sub-questions.
    assert.equal(await w.quoteReply(card, "cache node in R ran out of memory; restart fixed it"), "command");
    const ready = w.store.readCase("C41");
    assert.equal(ready.status, "ready");
    assert.equal(ready.truth, "cache node in R ran out of memory; restart fixed it");
    assert.deepEqual(
      ready.questions.map((q) => q.answer),
      ["unknown"],
    );
    assert.match(ready.questions[0]?.ask ?? "", /^@FUSHI is this the deploy\?/);
    assert.equal(w.lastEdit(), "✓ C41 · cause: cache node in R ran out of memory; restart fixed it");
    // 6′: a second quote-reply, then `fushi eval cause`: the last wins, each audited.
    await w.quoteReply(card, "the deploy at 13:50 filled the cache");
    assert.equal(w.store.readCase("C41").truth, "the deploy at 13:50 filled the cache");
    const control = evalControl({ store: w.store, cards: w.cards, audit: w.audit, recording: () => true });
    const r = await control.cause("C41", "a cache node ran out of memory", {} as never);
    assert.equal(r.case.truth, "a cache node ran out of memory");
    assert.equal(w.lastEdit(), "✓ C41 · cause: a cache node ran out of memory");
    const truths = w.db
      .prepare("SELECT actor, decision FROM audit WHERE kind = 'eval.case_truth' ORDER BY audit_id")
      .all() as Array<{ actor: string; decision: string }>;
    assert.deepEqual(
      truths.map((t) => [t.actor, t.decision]),
      [
        [OWNER, "set"],
        [OWNER, "replaced"],
        ["console", "replaced"],
      ],
    );
    // A quote-reply to an unsaved card or any other message is routed as usual.
    assert.equal(w.cards.ownerReply({ chatId: DM, parentId: f("elsewhere"), text: "x", by: OWNER }), false);
  });

  it("follow-ups G9: a message a live turn took mid-turn is marked in the cut case; one that went next isn't", async () => {
    const w = cardWorld();
    const { episodeId } = await recordedIncident(w);
    const ids = (
      w.db
        .prepare(
          "SELECT message_id FROM chat_messages WHERE episode_id = ? AND from_fushi = 0 ORDER BY sent_at, rowid",
        )
        .all(episodeId) as Array<{ message_id: string }>
    ).map((r) => r.message_id);
    w.audit.write({ actor: "s1", kind: "session.followup", decision: "seen", refs: { messageId: ids[2] } });
    w.audit.write({ actor: "s1", kind: "session.followup", decision: "next", refs: { messageId: ids[1] } });
    w.setNow(later(60 * MIN));
    await w.cards.tick();
    assert.equal(await w.click(cardOf(w), "save"), "accepted");
    const c = w.store.readCase("C41");
    assert.deepEqual(
      c.variants.oncall?.messages.map((m) => m.followup ?? false),
      [false, false, true],
    );
  });

  it("anonymised: no real ID, name or message ID anywhere in the saved case", async () => {
    const w = cardWorld();
    await recordedIncident(w);
    w.setNow(later(60 * MIN));
    await w.cards.tick();
    await w.click(cardOf(w), "save");
    await w.quoteReply(cardOf(w), "cache node ran out of memory");
    const files = filesUnder(join(w.store.casesDir, "C41"));
    assert.equal(files.length, 2);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const real of REAL) assert.equal(text.includes(real), false, `${real} in ${file}`);
    }
    const c = w.store.readCase("C41");
    const asked = c.variants.oncall?.messages[1]?.text;
    assert.equal(asked, "@FUSHI is this the deploy? person_b says person_b rolled it, see chat [chat]");
    assert.equal(c.variants.oncall?.messages[2]?.text, "person_a: restarting the cache node now");
  });

  it("5′: Not this one: declined, the recordings stay until their expiry", async () => {
    const w = cardWorld();
    const { episodeId } = await recordedIncident(w);
    w.setNow(later(60 * MIN));
    await w.cards.tick();
    await w.click(cardOf(w), "not_now");
    assert.equal(evalCardOfEpisode(w.db, episodeId)?.status, "declined");
    assert.equal(w.lastEdit(), "Not saved");
    assert.equal(w.store.recordingsOf(episodeId).length, 1);
    assert.equal(existsSync(w.store.casesDir), false);
    w.setNow(later(16 * DAY));
    w.recorder.sweep();
    assert.equal(w.store.recordingsOf(episodeId).length, 0, "gone at 14 days, as any");
  });

  it("a card the platform refused stays due, and goes at the next tick", async () => {
    const w = cardWorld();
    const { episodeId } = await recordedIncident(w);
    w.setNow(later(60 * MIN));
    w.adapter.failSends.add("approval");
    await w.cards.tick();
    assert.equal(w.cardsSent().length, 0);
    assert.equal(evalCardOfEpisode(w.db, episodeId)?.status, "waiting", "still due");
    w.adapter.failSends.delete("approval");
    await w.cards.tick();
    assert.equal(cardOf(w).chat, "c_dm_94");
    assert.equal(w.cardsSent().length, 1);
    assert.equal(evalCardOfEpisode(w.db, episodeId)?.status, "offered");
  });

  it("5″: no tap in 7 days: the card is edited to Expired, and a tap after it does nothing", async () => {
    const w = cardWorld();
    const { episodeId } = await recordedIncident(w);
    w.setNow(later(60 * MIN));
    await w.cards.tick();
    w.setNow(later(60 * MIN + 7 * DAY - MIN));
    await w.cards.tick();
    assert.equal(w.edits().length, 0);
    w.setNow(later(60 * MIN + 7 * DAY + MIN));
    await w.cards.tick();
    assert.equal(evalCardOfEpisode(w.db, episodeId)?.status, "expired");
    assert.equal(w.lastEdit(), "Expired");
    assert.equal(await w.click(cardOf(w), "save"), "rejected", "the token expired with the card");
    assert.equal(existsSync(w.store.casesDir), false);
  });
});

describe("T17 save card: a 👎, and turning it off", () => {
  it("4′: the owner's 👎 on a reply sends that episode's card at once, naming the reply", async () => {
    const w = cardWorld();
    w.db
      .prepare(
        "INSERT INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES ('e_dm', ?, ?, ?)",
      )
      .run(DM, T0.toISOString(), T0.toISOString());
    recordChatMessage(w.db, {
      chatId: DM,
      messageId: f("m_d1"),
      episodeId: "e_dm",
      sender: OWNER,
      fromFushi: false,
      sentAt: T0,
      text: "refunds failing?",
    });
    recordChatMessage(w.db, {
      chatId: DM,
      messageId: f("m_d2"),
      episodeId: "e_dm",
      sender: "fushi",
      fromFushi: true,
      sentAt: later(MIN),
      text: "No: they're fine.",
    });
    // A 👍, or someone else's 👎, is no trigger.
    await w.rate(DM, f("m_d2"), "up");
    await w.rate(DM, f("m_d2"), "down", ALICE);
    assert.equal(w.cardsSent().length, 0);
    w.setNow(later(3 * MIN));
    assert.equal(await w.rate(DM, f("m_d2")), "rated");
    const m = cardOf(w).message as Extract<OutboundMessage, { form: "approval" }>;
    const hm = `${String(later(3 * MIN).getHours()).padStart(2, "0")}:${String(later(3 * MIN).getMinutes()).padStart(2, "0")}`;
    assert.match(m.action, new RegExp(`· you rated 👎 a reply at ${hm} in our DM$`));
    assert.match(m.action, /^our DM · .* · 1 question · 0 tool calls recorded/);
    await w.click(cardOf(w), "save");
    const c = w.store.readCase("C41");
    assert.equal(c.live?.via, "rating");
    assert.ok(c.live?.rated);
    assert.deepEqual(Object.keys(c.variants), ["dm"]);
    assert.deepEqual(c.chats, {});
    assert.equal(c.variants.dm?.messages[0]?.from, "owner");
    // A 👎 on a reply in an episode whose card went already: nothing.
    await w.rate(DM, f("m_d2"));
    assert.equal(w.cardsSent().length, 1);
  });

  it("a 👎 in a waiting incident episode sends its card at once", async () => {
    const w = cardWorld();
    const { episodeId } = await recordedIncident(w);
    w.setNow(later(31 * MIN));
    await w.rate(ROOM, f(`m_w3_${episodeId}`));
    assert.equal(w.cardsSent().length, 1);
    assert.match((cardOf(w).message as { action: string }).action, /you rated 👎 a reply/);
  });

  it("/fushi evals off: no recording and no card; the files kept stay; on again resumes", async () => {
    const w = cardWorld();
    await recordedIncident(w);
    w.state.record = false;
    w.setNow(later(60 * MIN));
    await w.cards.tick();
    assert.equal(w.cardsSent().length, 0);
    assert.equal(w.recorder.tap(spec("acme_stats"), ctx()), undefined);
    w.cards.turnEnded({ sessionId: "s_inc_1", episodeId: "e_inc_1", chatId: ROOM });
    assert.equal(w.store.recordings().length, 1, "the earlier recording stays");
    w.state.record = true;
    await w.cards.tick();
    assert.equal(w.cardsSent().length, 1);
  });

  it("a job run's turn or a relaxed session offers no card; the next case ID follows cases/ too", async () => {
    const w = cardWorld();
    w.db
      .prepare(
        "INSERT INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES ('e_dm2', ?, ?, ?)",
      )
      .run(DM, T0.toISOString(), T0.toISOString());
    w.db
      .prepare(
        "INSERT INTO sessions (session_id, chat_id, episode_id, profile, dial, created_at, last_activity_at) VALUES ('s_dm2', ?, 'e_dm2', 'owner', 'relaxed', ?, ?)",
      )
      .run(DM, T0.toISOString(), T0.toISOString());
    w.cards.turnEnded({ sessionId: "s_dm2", episodeId: "e_dm2", chatId: DM });
    assert.equal(evalCardOfEpisode(w.db, "e_dm2"), undefined);
    mkdirSync(join(w.store.casesDir, "C45"), { recursive: true });
    assert.equal(w.store.nextCaseId(), "C46");
  });
});

describe("T17 session manager: the runTool option (G1) and the Recorder from #runManifest", () => {
  it("a session's typed-tool call goes through the given runner with the Recorder's tap; none without one", async () => {
    const home = join(tempDir("fushi-evalsess-"), "home");
    const paths = resolvePaths(join(home, "fushi"));
    mkdirSync(paths.personaDir, { recursive: true });
    const db = openRegistry(paths.registryFile);
    const hub = new EventHub(db);
    const audit = new AuditLog(db);
    const clock = new ManualClock();
    const timers = { setTimer: clock.setTimer, clearTimer: clock.clearTimer };
    const approvals = new Approvals({ db, hub, audit, ...timers });
    const memory = new PersonaMemory({
      adapters: LARK_ADAPTERS,
      db,
      dir: paths.memoryDir,
      approvals,
      secrets: () => new Map(),
      repos: () => [],
      audit,
    });
    const store = new EvalStore(paths.evalsDir);
    const recorder = new Recorder({ store, enabled: () => true, audit });
    const ran: Array<{ tool: string; record: boolean; fushiHome: string | undefined }> = [];
    const sdk = new FakeSdk();
    const mgr = new SessionManager({
      ...LARK_SESSIONS,
      db,
      hub,
      audit,
      approvals,
      memory,
      paths,
      persona: PersonaConfig.parse({}),
      repos: () => [],
      secrets: () => new Map(),
      manifest: () => tools,
      runtime: claudeRuntime({ sdk }),
      home,
      newId: () => "s_dm_1",
      recorder,
      runTool: async (tool, args, o) => {
        // The runner is given fushid's own runtime home, which no call reads, runs from or writes in.
        ran.push({ tool: tool.name, record: o.record !== undefined, fushiHome: o.homes?.fushiHome });
        const r = record(tool.name, { args: args as Record<string, string | number> });
        o.record?.(r);
        return r.result;
      },
      ...timers,
    });
    mgr.deliver("e_dm_1", {
      dedupId: "d1",
      chatId: "lark:oc_dm",
      chatKind: "dm",
      messageId: "lark:om_1",
      sender: "lark:owner",
      senderIsOwner: true,
      text: "error rate?",
      receivedAt: T0.toISOString(),
    });
    await until(() => sdk.queries.length > 0 && (sdk.last.prompts.length ?? 0) > 0);
    sdk.last.emit(init("sdk-1"));
    const r = await sdk.last.tool("acme_stats", { service: "checkout", region: "r1", window: "1h" });
    assert.match(r.text, /error_rate 0\.31/);
    const fixture = await sdk.last.tool("big_dump", {});
    assert.equal(fixture.isError, false);
    await recorder.flush();
    assert.deepEqual(ran, [
      { tool: "acme_stats", record: true, fushiHome: paths.home },
      { tool: "big_dump", record: false, fushiHome: paths.home },
    ]);
    const files = store.recordings();
    assert.equal(files.length, 1);
    assert.equal(files[0]?.episode, "e_dm_1");
    const j = readJson(files[0]?.path as string);
    assert.equal(j.sessionId, "s_dm_1");
    assert.equal(j.chatKind, "dm");
    assert.equal(j.dial, "relaxed");
  });
});

describe("T17 console: evals.* and fushi eval …", () => {
  it("list, show, cause, delete and forget over the socket", async () => {
    const box: { store?: EvalStore } = {};
    const w = await world({
      evals: (db, paths) => {
        const store = new EvalStore(paths.evalsDir);
        box.store = store;
        const audit = new AuditLog(db);
        const cards = new EvalCards({
          adapters: LARK_ADAPTERS,
          db,
          audit,
          acl: () => aclSchema(LARK_ADAPTERS).parse({ owner: { id: "lark:owner", tenantId: "lark:t" } }),
          owner: { chatId: () => undefined, sendCard: async () => ({ ok: false, reason: "unused" }) },
          store,
          enabled: () => true,
          quietMs: () => 30 * MIN,
        });
        return evalControl({ store, cards, audit, recording: () => true });
      },
    });
    try {
      const store = box.store as EvalStore;
      store.writeCase(
        CaseFile.parse({
          id: "C41",
          title: "checkout error rate high in region R",
          source: "live",
          status: "draft",
          variants: {
            oncall: {
              messages: [{ at: "2026-11-18T14:02:00+08:00", chat: "dm", from: "alert", text: "[P1] x" }],
              dial: "serious",
            },
          },
          recordings: "cases/C41/capture/",
        }),
      );
      const rec = new Recorder({ store, enabled: () => true, audit: new AuditLog(w.db) });
      rec.tap(
        spec("acme_stats"),
        ctx({ episodeId: "e_old" }),
      )?.(record("acme_stats", { at: new Date("2026-11-01T06:00:00Z") }));
      rec.tap(
        spec("acme_stats"),
        ctx({ episodeId: "e_new" }),
      )?.(record("acme_stats", { at: new Date("2026-11-20T06:00:00Z") }));
      await rec.flush();

      const list = await cli(w.paths, ["eval", "list"]);
      assert.equal(list.code, 0);
      assert.match(
        list.out[0] ?? "",
        /^C41 {2}draft {2}live {5}oncall {2}0 rec {2}checkout error rate high in region R$/,
      );
      assert.match(
        list.out.at(-1) ?? "",
        /^Unsaved live recordings: 2 \(0\.0 MiB, kept 14 days\) · recording on$/,
      );
      const json = await cli(w.paths, ["eval", "list", "--json"]);
      assert.equal(JSON.parse(json.out[0] ?? "{}").cases[0].caseId, "C41");

      const cause = await cli(w.paths, ["eval", "cause", "C41", "a cache node", "ran out of memory"]);
      assert.equal(cause.code, 0);
      assert.equal(cause.out[0], "✓ C41 ready · cause: a cache node ran out of memory");
      const show = await cli(w.paths, ["eval", "show", "c41"]);
      assert.equal(show.code, 0);
      assert.equal(show.out[0], "C41 · ready · live · checkout error rate high in region R");
      assert.equal(show.out[1], "Truth: a cache node ran out of memory");
      assert.equal(show.out[2], "Variant oncall: 1 messages · dial serious");
      const missing = await cli(w.paths, ["eval", "show", "C99"]);
      assert.equal(missing.code, 1);
      assert.equal((await cli(w.paths, ["eval", "show"])).code, 2);

      const forget = await cli(w.paths, [
        "eval",
        "forget",
        "--recordings",
        "--before",
        "2026-11-10",
        "--yes",
      ]);
      assert.equal(forget.code, 0);
      assert.match(forget.out[0] ?? "", /^Deleted 1 recordings/);
      assert.deepEqual(
        store.recordings().map((x) => x.episode),
        ["e_new"],
      );
      assert.equal((await cli(w.paths, ["eval", "forget", "--yes"])).code, 2, "names what it forgets");

      assert.equal(
        (await cli(w.paths, ["eval", "delete", "C41"])).code,
        2,
        "no terminal: refuses without --yes",
      );
      const del = await cli(w.paths, ["eval", "delete", "C41", "--yes"]);
      assert.equal(del.code, 0);
      assert.equal(del.out[0], "Deleted C41.");
      assert.equal(existsSync(join(store.casesDir, "C41")), false);
      const kinds = w.db
        .prepare("SELECT kind FROM audit WHERE kind LIKE 'eval.%' ORDER BY audit_id")
        .all() as Array<{ kind: string }>;
      assert.deepEqual(
        kinds.map((k) => k.kind),
        ["eval.case_truth", "eval.recordings_pruned", "eval.case_deleted"],
      );
      assert.equal((await cli(w.paths, ["eval", "delete", "C41", "--yes"])).code, 1);
      const lint = await cli(w.paths, ["eval", "lint"]);
      assert.equal(lint.code, 0);
      assert.deepEqual(lint.out, ["No eval cases yet."]);
    } finally {
      await w.close();
    }
  });
});
