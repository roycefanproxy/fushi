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
import { logSignatures, maskMessage, SIGNATURE_MAX, shapeOutput } from "../src/core/manifests/reduce.ts";
import { runTool } from "../src/core/manifests/run.ts";
import { OutputSpec, parseToolsYaml, ToolSpec } from "../src/core/manifests/schema.ts";
import { openRegistry } from "../src/core/registry/index.ts";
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
    const row = db
      .prepare("SELECT refs FROM audit WHERE kind = 'tool.call' ORDER BY audit_id DESC")
      .get() as { refs: string };
    assert.match(row.refs, /"reduced":"log_signatures"/);
  });

  it("a failing or non-JSON run passes nothing: no stdout, no stderr in the reason", async () => {
    const r = await runTool(
      tool("console.log('raw user 7301234567890123'); console.error('raw err 7301234567890123')"),
      {},
      opts,
    );
    assert.equal(r.outcome, "failed");
    assert.equal(r.text, "");
    assert.doesNotMatch(r.reason ?? "", /7301234567890123/);
    const f = await runTool(tool("console.error('line 7301234567890123'); process.exit(3)"), {}, opts);
    assert.equal(f.outcome, "failed");
    assert.equal(f.text, "");
    assert.doesNotMatch(f.reason ?? "", /7301234567890123/);
  });
});
