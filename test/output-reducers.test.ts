// Skills and packs 7: manifest output reducers. `reduce: log_signatures` turns log entries into `<*>`
// signatures with counts, first and last seen and top locations, and passes only that on; `project` and
// `drop` shape any JSON output. Property tests: no run of 6 digits and no UUID survives a reduction.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { AuditLog } from "../src/core/audit/index.ts";
import {
  ERROR_FIELD_MAX,
  errorFields,
  logSignatures,
  maskMessage,
  SIGNATURE_MAX,
  shapeOutput,
} from "../src/core/manifests/reduce.ts";
import { type RunRecord, runTool } from "../src/core/manifests/run.ts";
import { OutputSpec, parseToolsYaml, ToolSpec } from "../src/core/manifests/schema.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { type FakeSpawnReply, fakeSpawn } from "./support/fake-spawn.ts";
import { HOMES } from "./support/homes.ts";
import { audits } from "./support/registry.ts";
import { passSandbox } from "./support/runner-sandbox.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";

const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
const spec = (o: Record<string, unknown> = {}) => OutputSpec.parse({ reduce: "log_signatures", ...o });

describe("output.jsonStart (live: a CLI's config SDK logs to stdout before its JSON)", () => {
  it("drops lines before the first line starting with { or [, and they never reach the session", () => {
    const stdout =
      'Warn 2026-11-15 11:43:06 client.go:200 token is empty\nWarn get key from config error\n{\n  "tasks": []\n}\n';
    const spec = OutputSpec.parse({ jsonStart: true });
    const r = shapeOutput(stdout, spec);
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.ok(r.ok && !r.text.includes("Warn") && /"tasks"/.test(r.text));
    // Without it, the same output is refused; with it but no JSON at all, still refused.
    assert.ok(!shapeOutput(stdout, OutputSpec.parse({ drop: ["x"] })).ok);
    assert.ok(!shapeOutput("Warn only\n", spec).ok);
  });
});

describe("skills and packs 7: log_signatures", () => {
  it("masks numbers, hex, UUIDs, long IDs and quoted values", () => {
    assert.equal(
      maskMessage(
        'send to user 7301234567890123 failed after 250ms: "conv-abc" err=0x1f trace 3f2a9c81d0b4e6f7',
      ),
      "send to user <*> failed after <*>ms: <*> err=<*> trace <*>",
    );
    assert.equal(maskMessage("req 123e4567-e89b-12d3-a456-426614174000 timed out"), "req <*> timed out");
    assert.equal(maskMessage("logid 20261115093000ABCDEF0123 dropped"), "logid <*> dropped");
    assert.equal(maskMessage("cache miss for key 'room:991:member:12'"), "cache miss for key <*>");
  });

  it("keeps error and status codes (1–5 digits) in each form; longer numbers there are still masked", () => {
    const kept: Array<[string, string]> = [
      ["request failed error=[1606] after 250ms", "request failed error=[1606] after <*>ms"],
      ["<Error: [1606] upstream refused>", "<Error: [1606] upstream refused>"],
      ["call failed error_code=1606 retry 3", "call failed error_code=1606 retry <*>"],
      ["call failed code=42", "call failed code=42"],
      ["reply status=503 in 12ms", "reply status=503 in <*>ms"],
      ["reply STATUS_CODE=429", "reply STATUS_CODE=429"],
      ["got http code 503 from upstream", "got http code 503 from upstream"],
      ["got HTTP Code 404", "got HTTP Code 404"],
    ];
    for (const [msg, want] of kept) assert.equal(maskMessage(msg), want, msg);
    const masked: Array<[string, string]> = [
      ["lookup failed code=1234567", "lookup failed code=<*>"],
      ["lookup failed error_code=7301234567890123", "lookup failed error_code=<*>"],
      ["user [123456] not found", "user [<*>] not found"],
      ["status=12345678 for order", "status=<*> for order"],
      ["http code 987654", "http code <*>"],
      // A bracket that doesn't close on the number isn't a code: a timestamp, an index range.
      ["[2026-11-15 09:30:00] start", "[<*>] start"],
    ];
    for (const [msg, want] of masked) assert.equal(maskMessage(msg), want, msg);
    // The reducer's output keeps the codes too, and no 6+ digit run.
    const r = shapeOutput(
      JSON.stringify([
        { message: "error=[1606] for user 7301234567890" },
        { message: "error=[1606] for user 1" },
      ]),
      spec(),
    );
    assert.ok(r.ok);
    assert.match(r.text, /×2\n {3}error=\[1606\] for user <\*>/);
    assert.doesNotMatch(r.text, /\d{6,}/);
  });

  it("a long pipe-delimited line keeps its |error| segment in the signature", () => {
    const filler = Array.from({ length: 40 }, (_, i) => `field${String.fromCharCode(97 + (i % 26))}=on`).join(
      " ",
    );
    const line = `|basic| svc start ${filler} |info| ${filler} |error| write rejected error_code=1606 by upstream |trace| span 42`;
    const sig = maskMessage(line);
    assert.ok(sig.length <= SIGNATURE_MAX, String(sig.length));
    assert.ok(sig.startsWith("|basic| svc start"), sig);
    assert.ok(sig.endsWith(" … |error| write rejected error_code=1606 by upstream"), sig);
    // A short line, or one with no error segment, is cut as before.
    assert.equal(maskMessage(`a |error| b`), "a |error| b");
    assert.equal(maskMessage(`x ${filler} ${filler}`).length, SIGNATURE_MAX);
  });

  it("groups by signature with counts, first and last seen and top locations, on configured paths", () => {
    const root = {
      data: {
        items: [
          {
            log: { msg: "rpc to 10.0.0.1:8080 timeout after 3000ms" },
            ts: "2026-11-15T01:00:00Z",
            at: "call.go:88",
          },
          {
            log: { msg: "rpc to 10.0.0.2:8080 timeout after 3100ms" },
            ts: Date.parse("2026-11-15T01:01:00Z") / 1000,
            at: "call.go:88",
          },
          {
            log: { msg: "rpc to 10.0.0.3:8080 timeout after 2900ms" },
            ts: Date.parse("2026-11-15T01:02:00Z"),
            at: "retry.go:12",
          },
          { log: { msg: "user 7301234567890123 not found" }, ts: "2026-11-15T01:05:00Z", at: "user.go:40" },
          { log: {} },
        ],
      },
    };
    const r = logSignatures(
      root,
      spec({ entriesPath: "data.items", messagePath: "log.msg", timePath: "ts", locationPath: "at" }),
    );
    assert.ok(r.ok);
    const lines = r.text.trimEnd().split("\n");
    assert.match(
      lines[0] ?? "",
      /^\[log_signatures\] 5 entries, 2 signatures, 1 without a message\. .*raw lines are not shown\.$/,
    );
    assert.equal(
      lines[1],
      "1. ×3 · first 2026-11-15T01:00:00Z · last 2026-11-15T01:02:00Z · at call.go:88 (2), retry.go:12 (1)",
    );
    assert.equal(lines[2], "   rpc to <*> timeout after <*>ms");
    assert.match(lines[3] ?? "", /^2\. ×1 · first .* · at user\.go:40 \(1\)$/);
    assert.equal(lines[4], "   user <*> not found");
    assert.doesNotMatch(r.text, /7301234567890123|10\.0\.0\./);
  });

  it("keeps the top signatures, groups counts so no long digit run appears", () => {
    const entries = [
      ...Array.from({ length: 1_234_567 % 1000 }, () => ({ message: "a 1" })),
      { message: "b 2" },
      { message: "c 3" },
    ];
    const r = logSignatures(entries, spec({ top: 1 }));
    assert.ok(r.ok);
    assert.match(r.text, /3 signatures \(top 1 shown\)/);
    assert.equal(r.text.split("\n").filter((l) => /^\d+\./.test(l)).length, 1);
    const big = logSignatures(
      Array.from({ length: 1000 }, () => ({ message: "x" })),
      spec(),
    );
    assert.ok(big.ok);
    assert.match(big.text, /1,000 entries/);
  });

  // Entries that come as key/value pairs (a log service's shape): the message, time and location are items.
  const pairs = (msg: string, ts: string, loc: string) => ({
    messages: [
      { key: "_level", value: "Error" },
      { key: "_msg", value: msg },
      { key: "_ts", value: ts },
      { key: "_location", value: loc },
    ],
  });
  const PAIRS = {
    entriesPath: "data.content",
    messagePath: "messages[key=_msg].value",
    timePath: "messages[key=_ts].value",
    locationPath: "messages[key=_location].value",
  };

  it("reads key/value entries by a [field=value] selector; microsecond times are read by their size", () => {
    const us = (iso: string) => String(Date.parse(iso) * 1000);
    const root = {
      data: {
        content: [
          pairs("join room 7301234567890123 failed: timeout", us("2026-11-15T01:00:00Z"), "room/join.go:41"),
          pairs("join room 7301234567890999 failed: timeout", us("2026-11-15T01:04:00Z"), "room/join.go:41"),
          { messages: [{ key: "_ts", value: us("2026-11-15T01:05:00Z") }] },
        ],
      },
    };
    const r = shapeOutput(JSON.stringify(root), spec(PAIRS));
    assert.ok(r.ok);
    const lines = r.text.trimEnd().split("\n");
    assert.match(lines[0] ?? "", /^\[log_signatures\] 3 entries, 1 signatures, 1 without a message\./);
    assert.equal(
      lines[1],
      "1. ×2 · first 2026-11-15T01:00:00Z · last 2026-11-15T01:04:00Z · at room/join.go:41 (2)",
    );
    assert.equal(lines[2], "   join room <*> failed: timeout");
    // Without the selector, the first pair is read: the level, not the message.
    const first = logSignatures(root, spec({ ...PAIRS, messagePath: "messages[*].value" }));
    assert.ok(first.ok);
    assert.match(first.text, /^ {3}Error$/m);
  });

  it("times in seconds, milliseconds, microseconds, nanoseconds and ISO; timeUnit overrides the size", () => {
    const at = Date.parse("2026-11-15T01:00:00Z");
    const first = (ts: unknown, o: Record<string, unknown> = {}) => {
      const r = logSignatures([{ message: "m", ts } as never], spec({ timePath: "ts", ...o }));
      assert.ok(r.ok);
      return /first (\S+)/.exec(r.text)?.[1];
    };
    for (const ts of [at / 1000, String(at / 1000), at, String(at), at * 1000, String(at * 1000)])
      assert.equal(first(ts), "2026-11-15T01:00:00Z", `ts ${ts}`);
    assert.equal(first(`${at}000000`), "2026-11-15T01:00:00Z", "nanosecond digits");
    assert.equal(first("2026-11-15T09:00:00+08:00"), "2026-11-15T01:00:00Z");
    assert.equal(
      first(String(at), { timeUnit: "us" }),
      new Date(at / 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      "the unit given wins",
    );
    assert.ok(!OutputSpec.safeParse({ reduce: "log_signatures", timeUnit: "h" }).success);
  });

  it("property: key/value entries with microsecond times: no run of 6 or more digits and no UUID survives", () => {
    const text = fc.oneof(
      fc.uuid(),
      fc.stringMatching(/^[0-9]{6,20}$/),
      fc.stringMatching(/^[a-z :=/._-]{0,16}$/),
      fc.string({ maxLength: 12 }),
    );
    const message = fc.array(text, { maxLength: 8 }).map((p) => p.join(" "));
    const entry = fc
      .tuple(message, fc.integer({ min: 1_600_000_000_000_000, max: 1_900_000_000_000_000 }), message)
      .map(([m, ts, loc]) => pairs(m, String(ts), loc));
    fc.assert(
      fc.property(fc.array(entry, { maxLength: 30 }), (content) => {
        const r = shapeOutput(JSON.stringify({ data: { content } }), spec(PAIRS));
        assert.ok(r.ok);
        assert.doesNotMatch(r.text, /\d{6,}/);
        assert.doesNotMatch(r.text, UUID);
      }),
      { numRuns: 200 },
    );
  });

  it("property: no run of 6 or more digits and no UUID survives", () => {
    const uuid = fc.uuid();
    const digits = fc.stringMatching(/^[0-9]{6,20}$/);
    const hex = fc.stringMatching(/^[0-9a-f]{8,32}$/);
    const word = fc.stringMatching(/^[a-zA-Z_:./=-]{0,12}$/);
    const quoted = fc.string({ maxLength: 20 }).map((s) => `"${s.replaceAll('"', "")}"`);
    const piece = fc.oneof(uuid, digits, hex, word, quoted, fc.string({ maxLength: 10 }));
    const sep = fc.constantFrom(" ", "", "/", ":");
    const message = fc.tuple(fc.array(piece, { maxLength: 12 }), sep).map(([p, s]) => p.join(s));
    const entry = fc.record({
      message,
      ts: fc.oneof(
        fc.integer({ min: 1_600_000_000, max: 1_900_000_000 }),
        fc.constant("2026-11-15T01:00:00Z"),
      ),
      loc: fc.oneof(message, fc.constant("main.go:12")),
    });
    fc.assert(
      fc.property(fc.array(entry, { maxLength: 40 }), (entries) => {
        const r = logSignatures(entries, spec({ timePath: "ts", locationPath: "loc" }));
        assert.ok(r.ok);
        assert.doesNotMatch(r.text, /\d{6,}/);
        assert.doesNotMatch(r.text, UUID);
      }),
      { numRuns: 300 },
    );
  });
});

describe("skills and packs 7: project and drop", () => {
  const out = JSON.stringify({
    task: {
      id: "t1",
      level: "p1",
      labels: [
        { name: "db", operator: "alice" },
        { name: "net", operator: "bob" },
      ],
    },
    chats: ["oc_1"],
  });

  it("drop removes paths (in arrays too); project keeps only the listed ones", () => {
    const d = shapeOutput(out, OutputSpec.parse({ drop: ["task.labels[*].operator", "chats"] }));
    assert.ok(d.ok);
    assert.deepEqual(JSON.parse(d.text), {
      task: { id: "t1", level: "p1", labels: [{ name: "db" }, { name: "net" }] },
    });
    const p = shapeOutput(out, OutputSpec.parse({ project: ["task.id", "task.labels[*].name"] }));
    assert.ok(p.ok);
    assert.deepEqual(JSON.parse(p.text), { task: { id: "t1", labels: [{ name: "db" }, { name: "net" }] } });
  });

  it("a [field=value] selector in project and drop picks list items by a field", () => {
    const d = shapeOutput(out, OutputSpec.parse({ drop: ["task.labels[name=db].operator", "chats"] }));
    assert.ok(d.ok);
    assert.deepEqual(JSON.parse(d.text).task.labels, [{ name: "db" }, { name: "net", operator: "bob" }]);
    const gone = shapeOutput(out, OutputSpec.parse({ drop: ["task.labels[name=net]"] }));
    assert.ok(gone.ok);
    assert.deepEqual(JSON.parse(gone.text).task.labels, [{ name: "db", operator: "alice" }]);
    const p = shapeOutput(out, OutputSpec.parse({ project: ["task.labels[name=net].operator"] }));
    assert.ok(p.ok);
    assert.deepEqual(JSON.parse(p.text), { task: { labels: [null, { operator: "bob" }] } });
    assert.ok(
      OutputSpec.safeParse({ reduce: "log_signatures", messagePath: "messages[key=_msg].value" }).success,
    );
    assert.ok(!OutputSpec.safeParse({ drop: ["a[key=]"] }).success);
    assert.ok(!OutputSpec.safeParse({ drop: ["a[=x]"] }).success);
  });

  it("output that isn't JSON passes nothing on", () => {
    const r = shapeOutput(
      "raw line with user 7301234567890123\n",
      OutputSpec.parse({ reduce: "log_signatures" }),
    );
    assert.equal(r.ok, false);
  });

  it("the schema: one of reduce, project, drop; no selectLines with it; JSON paths only", () => {
    assert.ok(!OutputSpec.safeParse({}).success);
    assert.ok(!OutputSpec.safeParse({ drop: ["a..b"] }).success);
    assert.ok(OutputSpec.safeParse({ drop: ["$.a.*.b", "items[*].op"] }).success);
    const base = {
      name: "t",
      description: "d",
      args: { from: { type: "int", min: 1, max: 9 } },
      command: ["prog", "--n={from}"],
      timeoutMs: 1000,
      cap: { bytes: 100, lines: 10 },
      dataClass: "aggregate",
      profiles: ["owner"],
    };
    assert.ok(
      !ToolSpec.safeParse({ ...base, selectLines: { from: "from" }, output: { reduce: "log_signatures" } })
        .success,
    );
    assert.ok(ToolSpec.safeParse({ ...base, output: { reduce: "log_signatures" } }).success);
  });
});

describe("skills and packs 7: the runner passes only the reduction", () => {
  const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-reduce-")), "registry", "fushi.sqlite"));
  const opts = {
    repos: { repos: [] },
    secrets: new Map<string, string>(),
    homes: HOMES,
    ownerPath: undefined,
    audit: new AuditLog(db, { secretValues: () => [] }),
    actor: "session:t",
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() },
  };
  const dir = mkdtempSync(join(tmpdir(), "fushi-reduce-scripts-"));
  let n = 0;
  const tool = (script: string, okExitCodes = "[0]") => {
    const file = join(dir, `s${++n}.js`);
    writeFileSync(file, script);
    return parseToolsYaml(`tools:
  - name: acme_logs_signatures
    description: Log signatures.
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(file)}]
    timeoutMs: 20000
    cap: { bytes: 4000, lines: 40 }
    dataClass: aggregate
    profiles: [owner, group]
    okExitCodes: ${okExitCodes}
    output: { reduce: log_signatures, messagePath: msg }
`).tools[0] as ToolSpec;
  };

  it("[mac] raw lines and the IDs in them never reach the session", { skip: NO_REAL_SANDBOX }, async () => {
    const lines = Array.from({ length: 50 }, (_, i) => ({
      msg: `user 73012345678${String(i).padStart(4, "0")} kicked from conv 99${i}`,
    }));
    const r = await runTool(tool(`console.log(${JSON.stringify(JSON.stringify(lines))});`), {}, opts);
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.match(r.text, /^\[log_signatures\] 50 entries, 1 signatures/);
    assert.match(r.text, /user <\*> kicked from conv <\*>/);
    assert.doesNotMatch(r.text, /7301234|kicked from conv 99/);
    const row = audits(db, "tool.call", "refs").at(-1);
    assert.match(row?.refs ?? "", /"reduced":"log_signatures"/);
  });

  it("a failing or non-JSON run passes nothing: no stdout, no stderr in the reason", async () => {
    const fakeTool = parseToolsYaml(`tools:
  - name: acme_logs_signatures
    description: Log signatures.
    command: [fake-reduce]
    timeoutMs: 20000
    cap: { bytes: 4000, lines: 40 }
    dataClass: aggregate
    profiles: [owner, group]
    okExitCodes: [0]
    output: { reduce: log_signatures, messagePath: msg }
`).tools[0] as ToolSpec;
    const r = await runTool(
      fakeTool,
      {},
      {
        ...opts,
        sandbox: passSandbox(),
        spawn: fakeSpawn(() => ({
          stdout: "raw user 7301234567890123\n",
          stderr: "raw err 7301234567890123\n",
          exitCode: 0,
        })),
      },
    );
    assert.equal(r.outcome, "failed");
    assert.equal(r.text, "");
    assert.doesNotMatch(r.reason ?? "", /7301234567890123/);
    const f = await runTool(
      fakeTool,
      {},
      {
        ...opts,
        sandbox: passSandbox(),
        spawn: fakeSpawn(() => ({ stderr: "line 7301234567890123\n", exitCode: 3 })),
      },
    );
    assert.equal(f.outcome, "failed");
    assert.equal(f.text, "");
    assert.doesNotMatch(f.reason ?? "", /7301234567890123/);
  });
});

// Owner decision 2026-12-01: a metric tool's raw series are 2–4× the size of a summary, and a big breakdown
// hit the line cap and lost data. `reduce: timeseries_summary` turns OpenTSDB-shaped series into one table.
describe("timeseries_summary", () => {
  const T0 = Date.UTC(2026, 10, 30, 10, 0, 0) / 1000;
  const dps = (f: (i: number) => number | string | null, n = 5, step = 60) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [String(T0 + i * step), f(i)]));
  const ts = (o: Record<string, unknown> = {}) => OutputSpec.parse({ reduce: "timeseries_summary", ...o });
  const run = (out: unknown, o: Record<string, unknown> = {}, args = {}) => {
    const r = shapeOutput(JSON.stringify(out), ts(o), args);
    assert.ok(r.ok, r.ok ? "" : r.reason);
    return r.ok ? r.text : "";
  };
  const series = [
    { metric: "http.errors", tags: { env: "prod", host: "web-1" }, dps: dps((i) => i) },
    { metric: "http.errors", tags: { env: "prod", host: "web-2" }, dps: dps((i) => 10 * i) },
    { metric: "http.errors", tags: { env: "prod", host: "web-3" }, dps: dps(() => 1) },
  ];

  it("one row per series, the highest mean first, then the total and the series count", () => {
    const text = run(series);
    const lines = text.trimEnd().split("\n");
    assert.equal(
      lines[0],
      "[timeseries_summary] metric http.errors · 2026-11-30 10:00 → 10:04 UTC · step 1m · on every series: env=prod",
    );
    assert.equal(lines[1], "| series | n | first | last | mean | min | max | last value |");
    assert.equal(lines[3], "| host=web-2 | 5 | 10:00 | 10:04 | 20 | 0 | 40 | 40 |");
    assert.equal(lines[4], "| host=web-1 | 5 | 10:00 | 10:04 | 2 | 0 | 4 | 4 |");
    assert.equal(lines[5], "| host=web-3 | 5 | 10:00 | 10:04 | 1 | 1 | 1 | 1 |");
    // The total sums the series at each timestamp: 1, 12, 23, 34, 45.
    assert.equal(
      lines[6],
      "| total (sum of 3 series per timestamp) | 5 | 10:00 | 10:04 | 23 | 1 | 45 | 45 |",
    );
    assert.equal(lines[7], "Series: 3.");
    assert.equal(lines.length, 8);
  });

  it("flags a list as possibly cut when its series count equals the limit, fixed or an argument's", () => {
    assert.match(
      run(series, { seriesLimit: 3 }),
      /^Possibly cut: 3 series is the query's series limit.*Add a top-N or narrow the filters\.$/m,
    );
    assert.doesNotMatch(run(series, { seriesLimit: 4 }), /Possibly cut/);
    assert.doesNotMatch(run(series), /Possibly cut/);
    // The limit an int argument sets: the call's value wins, and the line names the argument.
    const text = run(series, { seriesLimit: "top" }, { seriesLimit: 3 });
    assert.match(text, /^Series: 3\.\nPossibly cut: .*Raise `top` or narrow the filters\.$/m);
  });

  it("says plainly when nothing matched, or when no series has a point", () => {
    assert.match(run([]), /^\[timeseries_summary\] No series: nothing matched\./);
    assert.match(run(null), /No series/);
    assert.match(run({ results: [] }, { seriesPath: "results" }), /No series/);
    const none = run([
      { tags: { host: "a" }, dps: { [T0]: null } },
      { tags: { host: "b" }, dps: {} },
    ]);
    assert.match(none, /2 series, none with a point .*: host=a; host=b\./);
    // Output with no series list at all is refused, not guessed at.
    assert.equal(shapeOutput(JSON.stringify({ rows: 1 }), ts()).ok, false);
  });

  it("leaves out null points, reads numeric strings, and reads [timestamp, value] pairs", () => {
    const text = run(
      [
        { tags: { host: "a" }, dps: { [T0]: "2.5", [T0 + 60]: null, [T0 + 120]: "x", [T0 + 180]: 3.5 } },
        {
          tags: { host: "b" },
          values: [
            [T0, "1"],
            [T0 + 60, "2"],
          ],
        },
      ],
      { pointsPath: "dps" },
    );
    assert.match(text, /^\| host=a \| 2 \| 10:00 \| 10:03 \| 3 \| 2\.5 \| 3\.5 \| 3\.5 \|$/m);
    assert.match(text, /^No points in 1 series: host=b\.$/m);
    assert.match(text, /^2 null or unreadable points left out\.$/m);
    const pairs = run(
      [
        {
          tags: { host: "b" },
          values: [
            [T0, "1"],
            [T0 + 60, "2"],
          ],
        },
      ],
      { pointsPath: "values" },
    );
    assert.match(pairs, /^\| host=b \| 2 \| 10:00 \| 10:01 \| 1\.5 \| 1 \| 2 \| 2 \|$/m);
  });

  it("says when series report at different intervals; times keep their date across days", () => {
    const text = run([
      { tags: { host: "a" }, dps: dps(() => 1, 4, 30) },
      { tags: { host: "b" }, dps: dps(() => 1, 4, 60) },
    ]);
    assert.match(text, /^The series report at different intervals \(30s, 1m\): the total adds/m);
    assert.doesNotMatch(text.split("\n")[0] ?? "", /step/);
    const days = run([{ tags: { host: "a" }, dps: { [T0]: 1, [T0 + 86_400]: 2 } }]);
    assert.match(days, /2026-11-30 10:00 → 2026-12-01 10:00 UTC · step 1d/);
    assert.match(days, /\| 2026-11-30 10:00 \| 2026-12-01 10:00 \|/);
  });

  it("caps the rows, saying how many were left out and how to see them", () => {
    const many = Array.from({ length: 7 }, (_, k) => ({ tags: { host: `h${k}` }, dps: dps(() => k) }));
    const text = run(many, { top: 3, reduceUnless: "raw=yes" });
    assert.equal(text.split("\n").filter((l) => /^\| host=h\d/.test(l)).length, 3);
    assert.match(text, /^\| host=h6 \|/m);
    assert.match(text, /^\| total \(sum of 7 series per timestamp\) \| 5 \| .* \| 21 \|/m);
    assert.match(text, /^Series: 7, 3 shown\.$/m);
    assert.match(
      text,
      /^4 more series not shown \(lower means; the total includes them\)\. Narrow the filters to see them, or pass `raw: yes` for every series' points\.$/m,
    );
  });

  it("several metrics label each row; labels stay one table cell", () => {
    const text = run([
      { metric: "a.count", tags: { k: "x|y" }, dps: dps(() => 2) },
      { metric: "b.count", tags: { k: "z\nw" }, dps: dps(() => 1) },
    ]);
    assert.match(text, /^\[timeseries_summary\] 2026/);
    assert.match(text, /^\| a\.count k=x\\\|y \| 5 \|/m);
    assert.match(text, /^\| b\.count k=z w \| 5 \|/m);
  });

  it("reduceUnless skips the summary for a call: each series on its own line", () => {
    const text = run({ data: series }, { seriesPath: "data", reduceUnless: "raw=yes" }, { skipReduce: true });
    const lines = text.trimEnd().split("\n");
    assert.equal(lines[0], "[timeseries_summary skipped: raw points] 3 series, one per line.");
    assert.deepEqual(JSON.parse(lines[1] ?? ""), series[0]);
    assert.equal(lines.length, 4);
  });

  it("the schema: reducer fields stay with their reducer; reduceUnless and seriesLimit name declared arguments", () => {
    assert.ok(!OutputSpec.safeParse({ reduce: "log_signatures", seriesPath: "a" }).success);
    assert.ok(!OutputSpec.safeParse({ reduce: "timeseries_summary", entriesPath: "a" }).success);
    assert.ok(!OutputSpec.safeParse({ drop: ["x"], seriesLimit: 20 }).success);
    // log_signatures keeps raw lines out of every session: it can't be skipped.
    assert.ok(!OutputSpec.safeParse({ reduce: "log_signatures", reduceUnless: "raw=yes" }).success);
    assert.ok(!OutputSpec.safeParse({ drop: ["x"], reduceUnless: "raw=yes" }).success);
    assert.ok(!OutputSpec.safeParse({ reduce: "timeseries_summary", reduceUnless: "raw" }).success);
    const tool = (output: Record<string, unknown>, args: Record<string, unknown> = {}) =>
      ToolSpec.safeParse({
        name: "metric_query",
        description: "d",
        args: { top: { type: "int", min: 1, max: 100, optional: true, default: 20 }, ...args },
        command: ["metrics-cli", "query", "--top={top}"],
        timeoutMs: 1000,
        cap: { bytes: 1000, lines: 10 },
        dataClass: "aggregate",
        profiles: ["owner"],
        output: { reduce: "timeseries_summary", ...output },
      });
    const raw = { raw: { type: "enum", values: ["yes", "no"], optional: true, default: "no" } };
    // An argument only reduceUnless reads counts as used.
    assert.ok(tool({ seriesLimit: "top", reduceUnless: "raw=yes" }, raw).success);
    assert.ok(!tool({ reduceUnless: "raw=yes" }).success, "no such argument");
    assert.ok(!tool({ reduceUnless: "raw=maybe" }, raw).success, "not one of its values");
    assert.ok(!tool({ reduceUnless: "top=1" }).success, "not an enum");
    assert.ok(!tool({ seriesLimit: "raw" }, raw).success, "not an int");
    // New fields are optional without defaults: a tool's manifest hash is unchanged by them.
    assert.deepEqual(Object.keys(OutputSpec.parse({ drop: ["x"] })).sort(), ["drop", "messagePath", "top"]);
  });
});

describe("timeseries_summary through the runner", () => {
  const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-series-")), "registry", "fushi.sqlite"));
  const passThrough = passSandbox();
  const T0 = Date.UTC(2026, 10, 30, 10, 0, 0) / 1000;
  const out = Array.from({ length: 30 }, (_, k) => ({
    metric: "queue.depth",
    tags: { shard: `s${k}` },
    dps: Object.fromEntries(Array.from({ length: 240 }, (_, i) => [String(T0 + 30 * i), k + (i % 5)])),
  }));
  const rawOut = JSON.stringify(out);
  const opts = {
    repos: { repos: [] },
    secrets: new Map<string, string>(),
    homes: HOMES,
    ownerPath: undefined,
    audit: new AuditLog(db, { secretValues: () => [] }),
    actor: "session:t",
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() },
    sandbox: passThrough,
    spawn: fakeSpawn(() => ({ stdout: rawOut })),
  };
  const tool = parseToolsYaml(`tools:
  - name: queue_depth
    description: Queue depth by shard.
    args:
      top: { type: int, min: 1, max: 100, optional: true, default: 30 }
      raw: { type: enum, values: [yes, no], optional: true, default: no }
    command: [fake-series, "--top={top}"]
    timeoutMs: 20000
    cap: { bytes: 65536, lines: 200 }
    dataClass: aggregate
    profiles: [owner]
    output: { reduce: timeseries_summary, seriesLimit: top, top: 10, reduceUnless: raw=yes }
`).tools[0] as ToolSpec;
  const lastRefs = () =>
    JSON.parse(audits(db, "tool.call", "refs").at(-1)?.refs ?? "{}") as Record<string, unknown>;

  it("a whole breakdown fits the cap as a summary; the default limit flags it as possibly cut", async () => {
    const r = await runTool(tool, {}, opts);
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.equal(r.truncated, false);
    assert.match(
      r.text,
      /^\[timeseries_summary\] metric queue\.depth · 2026-11-30 10:00:00 → 11:59:30 UTC · step 30s/,
    );
    assert.match(r.text, /^\| shard=s29 \| 240 \|/m);
    assert.ok(r.text.length < JSON.stringify(out).length / 50, "a fraction of the raw size");
    assert.match(r.text, /^Series: 30, 10 shown\.\nPossibly cut: 30 series .*Raise `top`/m);
    assert.equal(lastRefs().reduced, "timeseries_summary");
    // A call that raises the limit past the count isn't flagged.
    assert.doesNotMatch((await runTool(tool, { top: 50 }, opts)).text, /Possibly cut/);
  });

  it("raw: yes skips the reducer: the series come one per line, and the cap cuts whole series", async () => {
    const r = await runTool(tool, { raw: "yes" }, opts);
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.match(r.text, /^\[timeseries_summary skipped: raw points\] 30 series, one per line\.\n\{"metric"/);
    assert.equal(r.truncated, true, "240 points × 30 series are over 64 KiB");
    for (const line of r.text.trimEnd().split("\n").slice(1)) JSON.parse(line);
    assert.equal(lastRefs().reduceSkipped, "timeseries_summary");
    assert.equal(lastRefs().reduced, undefined);
  });
});

// Owner decision 2026-12-01: a reducer passes nothing of a failed call on, so a metrics tool's bad query read
// only "exited with code 1". `output.errorPath` names the JSON fields that say why; only they come back.
describe("output.errorPath: a failed call's error", () => {
  const long = "x".repeat(400);
  const errorOut = JSON.stringify({
    error: { message: `unknown metric "http.erors"\n\tat line 1\u0007${long}`, code: 400, detail: null },
    data: { rows: ["raw user 7301234567890123"] },
  });

  it("only the named fields, each one line without control characters, cut to ERROR_FIELD_MAX", () => {
    const spec = OutputSpec.parse({
      reduce: "timeseries_summary",
      errorPath: ["error.message", "error.code"],
    });
    const text = errorFields(errorOut, spec) ?? "";
    const [message, code] = text.split("; ");
    assert.match(message ?? "", /^error\.message: unknown metric "http\.erors" at line 1 x+…$/);
    assert.equal((message ?? "").length, "error.message: ".length + ERROR_FIELD_MAX);
    assert.equal(code, "error.code: 400");
    assert.doesNotMatch(text, /[\p{Cc}]|7301234567890123|rows/u);
    // One path as plain text; a path through a list gives its values; jsonStart drops the lines before.
    const one = OutputSpec.parse({ project: ["data"], errorPath: "errors[*].reason", jsonStart: true });
    assert.equal(
      errorFields('WARN sdk 10.0.0.1\n{"errors": [{"reason": "quota"}, {"reason": "auth"}]}', one),
      "errors[*].reason: quota, auth",
    );
  });

  it("nothing when the output isn't JSON, no path holds a value, or the spec names none", () => {
    const spec = OutputSpec.parse({ reduce: "log_signatures", errorPath: ["error.message"] });
    assert.equal(errorFields("error: raw line 7301234567890123\n", spec), undefined);
    assert.equal(errorFields('{"error": {"message": null}}', spec), undefined);
    assert.equal(errorFields('{"error": {"message": "  "}}', spec), undefined);
    assert.equal(errorFields('{"other": 1}', spec), undefined);
    assert.equal(errorFields(errorOut, OutputSpec.parse({ reduce: "log_signatures" })), undefined);
  });

  it("the schema: a path or up to 8, with any reducer or project; not output on its own", () => {
    for (const o of [
      { reduce: "log_signatures", errorPath: "error.message" },
      { reduce: "timeseries_summary", errorPath: ["error.message", "error.code"] },
      { project: ["data"], errorPath: ["errors[*].reason"] },
    ])
      assert.ok(OutputSpec.safeParse(o).success, JSON.stringify(o));
    assert.ok(!OutputSpec.safeParse({ errorPath: "error.message" }).success, "errorPath shapes nothing");
    assert.ok(!OutputSpec.safeParse({ project: ["a"], errorPath: "a..b" }).success);
    assert.ok(!OutputSpec.safeParse({ project: ["a"], errorPath: [] }).success);
    const nine = Array.from({ length: 9 }, (_, i) => `e${i}`);
    assert.ok(!OutputSpec.safeParse({ project: ["a"], errorPath: nine }).success);
  });

  describe("through the runner", () => {
    const db = openRegistry(
      join(mkdtempSync(join(tmpdir(), "fushi-errorpath-")), "registry", "fushi.sqlite"),
    );
    const records: RunRecord[] = [];
    const replies = new Map<string, FakeSpawnReply>();
    const opts = {
      repos: { repos: [] },
      secrets: new Map<string, string>(),
      homes: HOMES,
      ownerPath: undefined,
      audit: new AuditLog(db, { secretValues: () => [] }),
      actor: "session:t",
      baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() },
      sandbox: passSandbox(),
      spawn: fakeSpawn(({ argv }) => {
        const reply = replies.get(argv[1] ?? "");
        if (!reply) throw new Error(`unexpected fake-errorpath command: ${argv.join(" ")}`);
        return reply;
      }),
      record: (r: RunRecord) => records.push(r),
    };
    let n = 0;
    /** A tool whose command prints `stdout`, writes a raw line to stderr and exits `code`. */
    const tool = (output: string, stdout: string, code = 1) => {
      const key = `e${++n}`;
      replies.set(key, { stdout, stderr: "stderr raw 7301234567890123\n", exitCode: code });
      return parseToolsYaml(`tools:
  - name: acme_query
    description: A query.
    command: [fake-errorpath, ${key}]
    timeoutMs: 20000
    cap: { bytes: 4000, lines: 40 }
    dataClass: aggregate
    profiles: [owner]
    output: ${output}
`).tools[0] as ToolSpec;
    };
    const lastAudit = () => {
      const row = audits(db, "tool.call", "reason", "refs").at(-1);
      assert.ok(row);
      return row;
    };
    const series = "{ reduce: timeseries_summary, errorPath: [error.message, error.code] }";

    it("a failed reducer tool returns only its errorPath fields: no text, no stderr, no other field", async () => {
      const r = await runTool(tool(series, errorOut), {}, opts);
      assert.equal(r.outcome, "failed");
      assert.equal(r.text, "");
      assert.match(
        r.reason ?? "",
        /^exited with code 1: error\.message: unknown metric "http\.erors" at line 1 x+…; error\.code: 400$/,
      );
      assert.doesNotMatch(r.reason ?? "", /7301234567890123|stderr raw|rows|[\p{Cc}]/u);
      // The audit row keeps the summary only, as for every failure; the recording, what the session got.
      assert.equal(lastAudit().reason, "exited with code 1");
      assert.doesNotMatch(lastAudit().refs, /unknown metric|7301234567890123/);
      const rec = records.at(-1);
      assert.equal(rec?.shapedOnly, true);
      assert.equal(rec?.stdout, undefined);
      assert.equal(rec?.stderr, undefined);
      assert.equal(rec?.result.reason, r.reason);
    });

    it("an exit 0 whose output isn't a series list says why, from the same fields", async () => {
      const r = await runTool(tool(series, errorOut, 0), {}, opts);
      assert.equal(r.outcome, "failed");
      assert.match(
        r.reason ?? "",
        /^the output isn't a list of series \(set output\.seriesPath\): error\.message: unknown metric/,
      );
    });

    it("without errorPath, or with output that isn't JSON, a reducer's failure stays blank", async () => {
      for (const t of [
        tool("{ reduce: timeseries_summary }", errorOut),
        tool("{ reduce: log_signatures, messagePath: msg }", errorOut),
        tool(series, "error: raw user 7301234567890123\n"),
        tool(
          `{ reduce: log_signatures, messagePath: msg, errorPath: error.message }`,
          "Traceback 7301234567890123",
        ),
      ]) {
        const r = await runTool(t, {}, opts);
        assert.equal(r.outcome, "failed");
        assert.equal(r.text, "");
        assert.equal(r.reason, "exited with code 1", JSON.stringify(t.output));
      }
    });

    const projected = JSON.stringify({ error: { message: "rate limited" }, data: { id: 7 } });

    it("a project tool with errorPath passes the fields instead of its text and stderr", async () => {
      const r = await runTool(tool("{ project: [data], errorPath: error.message }", projected), {}, opts);
      assert.equal(r.text, "");
      assert.equal(r.reason, "exited with code 1: error.message: rate limited");
    });

    // Declaring errorPath says only those fields may describe a failure: when they hold nothing, a tool
    // without a reducer falls back to the summary alone, never to its text or stderr (a crash's raw lines).
    it("a project tool with errorPath and output that isn't JSON: the summary only, no stderr", async () => {
      const r = await runTool(
        tool("{ project: [data], errorPath: error.message }", "panic: user 7301234567890123\n"),
        {},
        opts,
      );
      assert.equal(r.outcome, "failed");
      assert.equal(r.text, "");
      assert.equal(r.reason, "exited with code 1");
      assert.equal(lastAudit().reason, "exited with code 1");
      assert.equal(records.at(-1)?.result.reason, "exited with code 1");
    });

    it("a project tool with errorPath and JSON that holds none of the paths: the summary only, no text", async () => {
      const r = await runTool(
        tool(`{ project: [data], errorPath: [error.code, "errors[*].reason"] }`, projected),
        {},
        opts,
      );
      assert.equal(r.outcome, "failed");
      assert.equal(r.text, "", "not the projected data either");
      assert.equal(r.reason, "exited with code 1");
    });

    it("a project tool without errorPath fails as before: its projected text, and stderr in the reason", async () => {
      const json = await runTool(tool("{ project: [data] }", projected), {}, opts);
      assert.match(json.text, /"id": 7/);
      assert.equal(json.reason, "exited with code 1: stderr raw 7301234567890123");
      const raw = await runTool(tool("{ project: [data] }", "panic: not JSON\n"), {}, opts);
      assert.equal(raw.text, "");
      assert.equal(raw.reason, "exited with code 1: stderr raw 7301234567890123");
    });
  });
});
