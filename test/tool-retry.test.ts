// A manifest tool's `retry` (backoff on named errors) and `errorTokens` (a failure's error types by token, in a
// declared scope, whole words): the schema's rules, the runner's tries and waits within `timeoutMs`, one audit
// row, nothing of the output anywhere.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import { manifestHash } from "../src/core/manifests/hash.ts";
import {
  parseToolsYaml,
  RETRY_WAITS_PER_TOOL,
  type RunOptions,
  runTool,
  TOOL_AUDIT_KIND,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import { toolLines } from "../src/core/packs/card.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { HOMES } from "./support/homes.ts";

const RAW = "raw line 7301234567890123 user=alice";

const base = {
  name: "acme_logs",
  description: "Searches logs.",
  command: ["acme-cli", "logs"],
  timeoutMs: 60_000,
  cap: { bytes: 4000, lines: 40 },
  dataClass: "aggregate",
  profiles: ["owner"],
};
const tokens = { from: "stderr", tokens: ["RateLimited", "E429"] };
const retrying = { idempotent: true, errorTokens: tokens, retry: { on: ["RateLimited"] } };

describe("retry and errorTokens in the schema", () => {
  it("fills the defaults and keeps both in the manifest hash; no change to other tools' hashes", () => {
    const t = ToolSpec.parse({ ...base, ...retrying });
    assert.deepEqual(t.retry, { on: ["RateLimited"], attempts: 2, firstWaitSeconds: [5, 30], factor: 2 });
    const plain = ToolSpec.parse(base);
    assert.equal(plain.retry, undefined);
    assert.equal(plain.errorTokens, undefined);
    assert.equal(plain.idempotent, undefined, "no default: existing tools keep their hashes");
    assert.notEqual(manifestHash(t), manifestHash(plain));
    const more = ToolSpec.parse({ ...base, ...retrying, retry: { on: ["RateLimited"], attempts: 3 } });
    assert.notEqual(manifestHash(more), manifestHash(t));
    const scoped = ToolSpec.parse({ ...base, errorTokens: tokens });
    assert.notEqual(manifestHash(scoped), manifestHash(plain));
    assert.notEqual(
      manifestHash(ToolSpec.parse({ ...base, errorTokens: { ...tokens, from: ["error.code"] } })),
      manifestHash(scoped),
    );
  });

  it("takes only short ASCII identifier tokens, in a declared scope", () => {
    const bads = ["a", "has space", 'quote"d', "tab\tx", "é-accent", "x".repeat(65), "line\nbreak", "{x}"];
    for (const bad of bads) {
      const e = { from: "stderr", tokens: [bad] };
      assert.equal(ToolSpec.safeParse({ ...base, errorTokens: e }).success, false, JSON.stringify(bad));
    }
    for (const good of ["RateLimited", "42901", "rate-limited", "E.429", "TOO_MANY"])
      assert.equal(
        ToolSpec.safeParse({ ...base, errorTokens: { from: "stderr", tokens: [good] } }).success,
        true,
      );
    const e = (x: object) => ToolSpec.safeParse({ ...base, errorTokens: x }).success;
    assert.equal(e({ from: "stderr", tokens: ["dup", "dup"] }), false);
    assert.equal(e({ from: "stderr", tokens: [] }), false);
    assert.equal(e({ tokens: ["E429"] }), false, "no scope");
    assert.equal(e({ from: "stdout", tokens: ["E429"] }), false);
    assert.equal(e({ from: [], tokens: ["E429"] }), false);
    assert.equal(e({ from: ["not a path!"], tokens: ["E429"] }), false);
    assert.equal(e({ from: "stderr", tokens: Array.from({ length: 17 }, (_, i) => `t${i}`) }), false);
    // The old unscoped list form is refused.
    assert.equal(ToolSpec.safeParse({ ...base, errorTokens: ["E429"] }).success, false);
  });

  it("a tool that shapes its output looks only in named fields, never stderr", () => {
    const issues = (extra: object) => {
      const p = ToolSpec.safeParse({ ...base, errorTokens: tokens, ...extra });
      return p.success ? [] : p.error.issues.map((i) => i.message);
    };
    assert.ok(issues({ output: { project: ["data"] } }).some((m) => /named JSON fields/.test(m)));
    assert.ok(issues({ output: { reduce: "log_signatures" } }).some((m) => /named JSON fields/.test(m)));
    assert.equal(
      ToolSpec.safeParse({
        ...base,
        output: { reduce: "log_signatures", errorPath: "error.message" },
        errorTokens: { from: ["error.code"], tokens: ["E429"] },
      }).success,
      true,
    );
  });

  it("a shaping tool's paths lie under a root its errorPath names: the error, never the data", () => {
    const issues = (output: object, from: string[]) => {
      const p = ToolSpec.safeParse({ ...base, output, errorTokens: { from, tokens: ["VIP", "E429"] } });
      return p.success ? [] : p.error.issues.map((i) => i.message);
    };
    // A data path on a reducer tool, with or without an errorPath elsewhere.
    assert.ok(
      issues({ reduce: "log_signatures" }, ["rows[*].flag"]).some((m) => /declare output.errorPath/.test(m)),
    );
    assert.ok(
      issues({ reduce: "log_signatures", errorPath: ["status", "error.code"] }, ["rows[*].flag"]).some((m) =>
        /isn't under a root output.errorPath names \(status, error\)/.test(m),
      ),
    );
    // Under a named root, though not a named field: the message that must not be passed on, matched in.
    assert.deepEqual(
      issues({ reduce: "log_signatures", errorPath: ["status", "error.code"] }, ["error.message"]),
      [],
    );
    assert.deepEqual(
      issues({ project: ["data"], errorPath: "$.error.code" }, ["$.error.detail", "error.message"]),
      [],
    );
    // A tool that shapes nothing may look anywhere in its output, which already reaches the session.
    assert.equal(
      ToolSpec.safeParse({ ...base, errorTokens: { from: ["rows[*].flag"], tokens: ["E429"] } }).success,
      true,
    );
  });

  it("bounds attempts, waits and factor", () => {
    const r = (retry: object) =>
      ToolSpec.safeParse({ ...base, ...retrying, retry: { on: ["RateLimited"], ...retry } }).success;
    assert.equal(r({ attempts: 0 }), false);
    assert.equal(r({ attempts: 5 }), false);
    assert.equal(r({ attempts: 4 }), true);
    assert.equal(r({ firstWaitSeconds: [30, 5] }), false);
    assert.equal(r({ firstWaitSeconds: [0, 5] }), false);
    assert.equal(r({ firstWaitSeconds: [5, 121] }), false);
    assert.equal(r({ factor: 0.5 }), false);
    assert.equal(r({ factor: 5 }), false);
    assert.equal(r({ unknown: 1 }), false);
  });

  it("needs idempotent and errorTokens, and refuses risky, role and passthrough tools", () => {
    const issues = (extra: object) => {
      const p = ToolSpec.safeParse({ ...base, ...retrying, ...extra });
      return p.success ? [] : p.error.issues.map((i) => i.message);
    };
    assert.ok(issues({ idempotent: undefined }).some((m) => /idempotent: true/.test(m)));
    assert.ok(issues({ idempotent: false }).some((m) => /idempotent: true/.test(m)));
    assert.ok(issues({ errorTokens: undefined }).some((m) => /tokens of errorTokens/.test(m)));
    assert.ok(issues({ retry: { on: ["Other"] } }).some((m) => /isn't one of errorTokens.tokens/.test(m)));
    assert.ok(issues({ risky: true }).some((m) => /risky tool/.test(m)));
    assert.ok(
      issues({
        role: "change_status",
        args: {
          repo: { type: "repo" },
          url: { type: "pattern", regex: "https://[a-z./0-9-]+", maxLen: 200 },
        },
      }).some((m) => /role tool/.test(m)),
    );
    assert.ok(
      issues({ passthrough: { allow: [["logs"]], denyFlags: ["--output"] } }).some((m) =>
        /passthrough tool/.test(m),
      ),
    );
    // A tool that writes its own folders (a CLI's token cache) may retry: idempotent is the author's promise.
    assert.equal(ToolSpec.safeParse({ ...base, ...retrying, writable: ["~/.cache/acme-cli"] }).success, true);
    // errorTokens alone is fine anywhere: it only names what a failure held.
    assert.equal(ToolSpec.safeParse({ ...base, risky: true, errorTokens: tokens }).success, true);
  });
});

describe("retry and errorTokens through the runner", () => {
  const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-retry-")), "registry", "fushi.sqlite"));
  const dir = mkdtempSync(join(tmpdir(), "fushi-retry-scripts-"));
  const rows = () =>
    db
      .prepare("SELECT decision, reason, refs FROM audit WHERE kind = ? ORDER BY audit_id")
      .all(TOOL_AUDIT_KIND) as { decision: string; reason: string | null; refs: string }[];
  let n = 0;

  /**
   * A tool whose command runs `body` its first `failures` runs (by default: prints `token` with a raw line to
   * stdout and stderr and exits 1), then prints "done" and succeeds. The runs are counted in a file.
   */
  function tool(o: { failures: number; token?: string; body?: string; yaml?: string; timeoutMs?: number }) {
    const id = ++n;
    const counter = join(dir, `count${id}`);
    writeFileSync(counter, "0");
    const file = join(dir, `t${id}.js`);
    const failing =
      o.body ??
      `process.stdout.write(${JSON.stringify(`{"error":{"code":"${o.token ?? "Other"}","message":"${RAW}"}}`)});
       process.stderr.write(${JSON.stringify(`${o.token ?? "Other"} ${RAW}\n`)});
       process.exitCode = 1;`;
    writeFileSync(
      file,
      `const fs = require("fs");
       const c = Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8")) + 1;
       fs.writeFileSync(${JSON.stringify(counter)}, String(c));
       if (c <= ${o.failures}) { ${failing} } else process.stdout.write("done");`,
    );
    const spec = parseToolsYaml(`tools:
  - name: acme_logs_${id}
    description: Searches logs.
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(file)}]
    timeoutMs: ${o.timeoutMs ?? 600000}
    cap: { bytes: 4000, lines: 40 }
    dataClass: aggregate
    profiles: [owner]
${o.yaml ?? ""}`).tools[0];
    assert.ok(spec);
    return { spec, runs: () => Number(readFileSync(counter, "utf8")) };
  }
  const RETRY = (on = "RateLimited", more = "") =>
    `    idempotent: true\n    errorTokens: { from: stderr, tokens: ["${on}", Other2] }\n    retry: { on: ["${on}"]${more} }\n`;

  /** Options with a fake clock the waits advance, and the waits recorded. */
  function options(over: Partial<RunOptions> = {}) {
    let now = 0;
    const waits: number[] = [];
    const o: RunOptions = {
      repos: { repos: [] },
      secrets: new Map<string, string>(),
      homes: HOMES,
      ownerPath: undefined,
      audit: new AuditLog(db, { secretValues: () => [] }),
      actor: "session:t",
      baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() },
      sandbox: {
        kind: "test",
        prepare: async (argv: readonly string[]) => ({
          argv: [...argv],
          env: {},
          finish: async () => ({ denied: [] }),
        }),
      },
      clock: () => now,
      random: () => 0.5,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
      ...over,
    };
    return { o, waits, advance: (ms: number) => (now += ms) };
  }

  it("retries on a named error with growing waits, then succeeds; one audit row, no raw text", async () => {
    const t = tool({ failures: 2, token: "RateLimited", yaml: RETRY() });
    const { o, waits } = options();
    const before = rows().length;
    const r = await runTool(t.spec, {}, o);
    assert.equal(r.outcome, "ok");
    assert.equal(r.text, "done");
    assert.equal(r.attempts, 3);
    assert.equal(t.runs(), 3);
    // Random 0.5 in [5, 30] s is 17.5 s, then ×2.
    assert.deepEqual(waits, [17_500, 35_000]);
    assert.match(r.note ?? "", /succeeded on try 3 \(retried after RateLimited\)/);
    assert.equal(rows().length, before + 1, "still one audit row per call");
    const refs = JSON.parse(rows().at(-1)?.refs ?? "{}");
    assert.deepEqual(refs.retries, [
      { attempt: 2, exitCode: 1, matched: "RateLimited", waitMs: 17_500 },
      { attempt: 3, exitCode: 1, matched: "RateLimited", waitMs: 35_000 },
    ]);
    assert.ok(!JSON.stringify(rows()).includes("7301234567890123"));
  });

  it("draws every wait afresh (jitter on each), still growing by the factor", async () => {
    const t = tool({ failures: 2, token: "RateLimited", yaml: RETRY() });
    const draws = [0, 0.8];
    const { o, waits } = options({ random: () => draws.shift() ?? 0 });
    assert.equal((await runTool(t.spec, {}, o)).outcome, "ok");
    // 5 + 0 × 25 = 5 s; then (5 + 0.8 × 25) × 2 = 50 s.
    assert.deepEqual(waits, [5_000, 50_000]);
  });

  it("gives up after its attempts, says so, and names the matched tokens without the raw text", async () => {
    const t = tool({ failures: 99, token: "RateLimited", yaml: RETRY("RateLimited", ", attempts: 2") });
    const { o, waits } = options();
    const r = await runTool(t.spec, {}, o);
    assert.equal(r.outcome, "failed");
    assert.equal(t.runs(), 3);
    assert.equal(waits.length, 2);
    assert.equal(r.attempts, 3);
    assert.match(r.reason ?? "", /\[matched: RateLimited\]/);
    assert.match(r.reason ?? "", /\[tried 3 times, retrying after RateLimited\]/);
    const refs = JSON.parse(rows().at(-1)?.refs ?? "{}");
    assert.deepEqual(refs.matched, ["RateLimited"]);
    assert.equal(refs.retries.length, 2);
    assert.ok(!JSON.stringify(rows()).includes("7301234567890123"));
  });

  it("keeps the whole call within timeoutMs: a wait that leaves no room isn't taken", async () => {
    // 20 s budget: the first wait (15 s) leaves room for a try, the second (30 s) doesn't.
    const t = tool({
      failures: 99,
      token: "E429",
      yaml: RETRY("E429", ", attempts: 4, firstWaitSeconds: [15, 15]"),
      timeoutMs: 20_000,
    });
    const { o, waits } = options();
    const r = await runTool(t.spec, {}, o);
    assert.equal(r.outcome, "failed");
    assert.deepEqual(waits, [15_000]);
    assert.equal(t.runs(), 2);
    assert.equal(r.attempts, 2);
  });

  it("never starts a try with under a second left, however long the wait really took", async () => {
    // The wait overshoots (a sleeping Mac): no 1 ms try, and no retry recorded.
    const t = tool({
      failures: 99,
      token: "E429",
      yaml: RETRY("E429", ", attempts: 1, firstWaitSeconds: [5, 5]"),
      timeoutMs: 10_000,
    });
    const box = options();
    const r = await runTool(t.spec, {}, { ...box.o, sleep: async (ms) => void box.advance(ms + 60_000) });
    assert.equal(r.outcome, "failed");
    assert.equal(t.runs(), 1);
    assert.equal(r.attempts, undefined);
    assert.equal(JSON.parse(rows().at(-1)?.refs ?? "{}").retries, undefined);
    assert.equal(r.timedOut, false);
  });

  it("doesn't retry a failure without its token, a token inside a longer word, a success, or a timeout", async () => {
    const other = tool({ failures: 1, token: "SomethingElse", yaml: RETRY("E429") });
    const a = options();
    const ra = await runTool(other.spec, {}, a.o);
    assert.equal(ra.outcome, "failed");
    assert.equal(other.runs(), 1);
    assert.equal(a.waits.length, 0);
    assert.equal(ra.attempts, undefined);

    // Whole words of the token alphabet only: none of these hold the token 429.
    for (const line of [
      "row 14290 ok, E4291 too",
      "latency 1.429 s",
      "id 2024-429",
      "429-retries",
      "v429.5",
    ]) {
      const inside = tool({
        failures: 99,
        body: `process.stderr.write(${JSON.stringify(`${line}\n`)}); process.exitCode = 2;`,
        yaml: RETRY("429"),
      });
      const i = options();
      const ri = await runTool(inside.spec, {}, i.o);
      assert.equal(inside.runs(), 1, line);
      assert.equal(i.waits.length, 0, line);
      assert.ok(!(ri.reason ?? "").includes("[matched"), line);
    }
    // A sentence's closing full stop still ends the word.
    const stop = tool({
      failures: 1,
      body: `process.stderr.write("throttled: 429.\\n"); process.exitCode = 2;`,
      yaml: RETRY("429"),
    });
    const st = options();
    assert.equal((await runTool(stop.spec, {}, st.o)).outcome, "ok");
    assert.equal(stop.runs(), 2);

    const ok = tool({ failures: 0, yaml: RETRY("E429") });
    const b = options();
    assert.equal((await runTool(ok.spec, {}, b.o)).outcome, "ok");
    assert.equal(b.waits.length, 0);

    const hang = tool({
      failures: 1,
      body: `process.stderr.write("E429\\n"); setInterval(() => 0, 1000);`,
      yaml: RETRY("E429"),
      timeoutMs: 400,
    });
    const c = options({ killGraceMs: 100, clock: () => Date.now() });
    const rc = await runTool(hang.spec, {}, c.o);
    assert.equal(rc.outcome, "timedOut");
    assert.equal(hang.runs(), 1);
    assert.equal(c.waits.length, 0);
    assert.ok(!(rc.reason ?? "").includes("[matched"), "never matched on a timeout");
  });

  it("a stop during the wait ends the call there: no try is claimed that never ran", async () => {
    const t = tool({ failures: 99, token: "E429", yaml: RETRY("E429", ", attempts: 4") });
    const stop = new AbortController();
    const { o } = options({
      signal: stop.signal,
      sleep: async () => {
        stop.abort();
      },
    });
    const r = await runTool(t.spec, {}, o);
    assert.equal(r.outcome, "failed");
    assert.equal(t.runs(), 1);
    assert.equal(r.attempts, undefined);
    assert.equal(JSON.parse(rows().at(-1)?.refs ?? "{}").retries, undefined);
  });

  it("limits the retries of one tool waiting at once; past it a call fails at once and says why", async () => {
    const t = tool({ failures: 99, token: "E429", yaml: RETRY("E429", ", attempts: 1") });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const waiting: number[] = [];
    const blocked = options({
      sleep: async (ms) => {
        waiting.push(ms);
        await gate;
      },
    });
    // Different sessions: the per-tool limit.
    const calls = Array.from({ length: RETRY_WAITS_PER_TOOL }, (_, i) =>
      runTool(t.spec, {}, { ...blocked.o, actor: `session:${i}` }),
    );
    // Let those reach their waits.
    while (waiting.length < RETRY_WAITS_PER_TOOL) await new Promise((r) => setTimeout(r, 20));
    const extra = await runTool(t.spec, {}, { ...options().o, actor: "session:other" });
    assert.equal(extra.outcome, "failed");
    // Generic: it doesn't say whose waits they are, or how many.
    assert.match(extra.reason ?? "", /\[not retried: the tool is busy\]$/);
    release();
    for (const r of await Promise.all(calls)) assert.equal(r.attempts, 2);
  });

  it("gives each session one waiting retry of a tool", async () => {
    const t = tool({ failures: 99, token: "E429", yaml: RETRY("E429", ", attempts: 1") });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let waiting = 0;
    const blocked = options({
      actor: "session:same",
      sleep: async () => {
        waiting++;
        await gate;
      },
    });
    const first = runTool(t.spec, {}, blocked.o);
    while (waiting < 1) await new Promise((r) => setTimeout(r, 20));
    const same = await runTool(t.spec, {}, { ...options().o, actor: "session:same" });
    assert.match(same.reason ?? "", /\[not retried: the tool is busy\]$/);
    const other = runTool(t.spec, {}, { ...blocked.o, actor: "session:else" });
    while (waiting < 2) await new Promise((r) => setTimeout(r, 20));
    release();
    assert.equal((await first).attempts, 2);
    assert.equal((await other).attempts, 2);
  });

  it("a clock that goes back uses up the budget: no retry, no longer timeout", async () => {
    const t = tool({
      failures: 99,
      token: "E429",
      yaml: RETRY("E429", ", attempts: 1, firstWaitSeconds: [5, 5]"),
      timeoutMs: 10_000,
    });
    let now = 1_000_000;
    const r = await runTool(
      t.spec,
      {},
      {
        ...options().o,
        clock: () => now,
        sleep: async () => {
          now -= 3_600_000;
        },
      },
    );
    assert.equal(r.outcome, "failed");
    assert.equal(t.runs(), 1);
    assert.equal(r.attempts, undefined);
  });

  it("errorTokens from stderr: a failure names its tokens, a success nothing", async () => {
    const t = tool({
      failures: 1,
      token: "RateLimited",
      yaml: "    errorTokens: { from: stderr, tokens: [RateLimited, Other2] }\n",
    });
    const r = await runTool(t.spec, {}, options().o);
    assert.equal(r.outcome, "failed");
    assert.match(r.reason ?? "", /\[matched: RateLimited\]$/);
    assert.ok(!(r.reason ?? "").includes("Other2"));
    const again = await runTool(t.spec, {}, options().o);
    assert.equal(again.outcome, "ok");
    assert.equal(again.reason, undefined);
  });

  it("errorTokens from JSON fields looks only there: the rest of the output can't match", async () => {
    // The error says "partial failure"; the user records elsewhere in the output hold the other tokens.
    const t = tool({
      failures: 1,
      body: `process.stdout.write(JSON.stringify({ error: { code: "E429", message: "partial failure" }, users: [{ id: "u7731", country: "CN", role: "admin" }] }));
             process.stderr.write("admin u7731 CN\\n"); process.exitCode = 1;`,
      yaml:
        "    output: { project: [data], jsonStart: true, errorPath: error.message }\n" +
        "    errorTokens: { from: [error.code], tokens: [admin, CN, u7731, E429] }\n",
    });
    const r = await runTool(t.spec, {}, options().o);
    assert.equal(r.outcome, "failed");
    assert.equal(r.text, "");
    assert.match(r.reason ?? "", /error\.message: partial failure/);
    assert.match(r.reason ?? "", /\[matched: E429\]$/);
    for (const leak of ["admin", "u7731", "CN"]) assert.ok(!(r.reason ?? "").includes(leak), leak);
    // The field's own value isn't passed on unless errorPath names it.
    assert.ok(!(r.reason ?? "").includes("error.code"));
  });

  it("a shaping tool that times out with partial output names no tokens", async () => {
    const t = tool({
      failures: 1,
      body: `process.stdout.write('{"error":{"code":"VIP"},"rows":[{"user":"alice","flag":"VIP"}'); setInterval(() => 0, 1000);`,
      yaml:
        "    output: { reduce: log_signatures, errorPath: error.code }\n" +
        "    errorTokens: { from: [error.code], tokens: [VIP, alice] }\n",
      timeoutMs: 1500,
    });
    const r = await runTool(t.spec, {}, options({ killGraceMs: 100, clock: () => Date.now() }).o);
    assert.equal(r.outcome, "timedOut");
    assert.ok(!(r.reason ?? "").includes("matched"));
    assert.ok(!(r.reason ?? "").includes("alice"));
  });
});

describe("the pack card", () => {
  it("shows a tool's retry and errorTokens", () => {
    const t = ToolSpec.parse({
      ...base,
      idempotent: true,
      retry: { on: ["RateLimited"], attempts: 3 },
      errorTokens: { from: ["error.code"], tokens: ["RateLimited", "TooManyRequests"] },
    });
    const lines = toolLines(t, undefined).join("\n");
    assert.match(
      lines,
      /retry: runs again on its own up to 3 times when a failure names RateLimited; first wait 5-30 s/,
    );
    assert.match(
      lines,
      /errorTokens: RateLimited, TooManyRequests \(whole words, in error\.code of a failure\)/,
    );
    assert.ok(!/other: .*"retry"/.test(lines));
  });
});
