// The `expression` argument type (owner decision 2026-12-02, src/core/manifests/expression.ts): its schema,
// the parser's accepts and refusals, `patternOf` resolution and the hash, the argv it builds, the session's
// schema, a fuzz over token sequences, and a linear-time check.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import fc from "fast-check";
import { parse } from "yaml";
import { z } from "zod";
import { RepoRegistry } from "../src/core/config/schema.ts";
import { checkExpression, type ExpressionSpec, expressionSummary } from "../src/core/manifests/expression.ts";
import { manifestHash } from "../src/core/manifests/hash.ts";
import {
  type BuiltCall,
  buildCall,
  checkValue,
  type ExpressionArgSpec,
  parseToolsYaml,
  type Refusal,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import { buildFushiServer, type FushiToolsOptions } from "../src/core/sessions/tools.ts";

const ctx = { repos: RepoRegistry.parse({ repos: [] }), now: new Date("2026-12-02T10:00:00Z") };

/** A metric query: a name, then optional `{k=v,…}` tag sets. No spaces, quotes or `$`. */
const SERIES =
  "(?:sum|avg|max):[a-z][a-z0-9._]{0,99}(?:\\{(?:[a-z_]+=[a-z0-9_.*|]+(?:,[a-z_]+=[a-z0-9_.*|]+)*)?\\}){0,2}";
const WINDOW = "[1-9][0-9]{0,4}[smhd]";
const STEP = `(?:${WINDOW})?`;

/** A metrics expression: `q(series, window, step)`, reducers, arithmetic, statements. */
const METRICS = {
  type: "expression",
  maxLength: 4096,
  maxDepth: 6,
  statements: true,
  maxStatements: 8,
  operators: ["+", "-", "*", "/", "()", "-x"],
  numbers: true,
  functions: {
    q: {
      params: [
        { type: "string", pattern: SERIES },
        { type: "string", pattern: WINDOW },
        { type: "string", pattern: STEP },
      ],
    },
    sum: { params: ["expr"] },
    avg: { params: ["expr"] },
    max: { params: ["expr"], maxArgs: 4 },
    nv: { params: ["expr", "number"] },
  },
  description: "The expression.",
};

const toolWith = (arg: Record<string, unknown> = METRICS, over: Record<string, unknown> = {}) =>
  ToolSpec.parse({
    name: "metrics_eval",
    description: "Evaluates a metrics expression.",
    args: { expr: arg },
    command: ["metrics-cli", "eval", "{expr}"],
    timeoutMs: 1000,
    cap: { bytes: 1000, lines: 10 },
    dataClass: "aggregate",
    profiles: ["owner"],
    ...over,
  });

const TOOL = toolWith();
const SPEC = TOOL.args.expr as ExpressionArgSpec;

const build = (expr: unknown, tool = TOOL) => buildCall(tool, { expr }, ctx);
const built = (expr: string): string[] => {
  const r = build(expr);
  if (!r.ok) assert.fail(`refused: ${r.reason}`);
  return r.argv;
};
const refusal = (expr: unknown, match: RegExp, tool = TOOL): string => {
  const r: BuiltCall | Refusal = build(expr, tool);
  if (r.ok) assert.fail(`expected a refusal, got ${JSON.stringify(r.argv)}`);
  assert.match(r.reason, match);
  return r.reason;
};

describe("expression arguments: schema", () => {
  it("parses a config and fills its defaults", () => {
    const t = toolWith({ type: "expression", maxLength: 100, numbers: true });
    const e = t.args.expr as ExpressionArgSpec;
    assert.equal(e.maxDepth, 8);
    assert.equal(e.statements, false);
    assert.deepEqual(e.operators, []);
    assert.deepEqual(e.constants, []);
    assert.deepEqual(e.functions, {});
  });

  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    [
      "statements without maxStatements",
      { statements: true, maxStatements: undefined },
      /needs maxStatements/,
    ],
    ["maxStatements without statements", { statements: false }, /goes with statements/],
    ["an unknown operator", { operators: ["+", "^"] }, /operators/],
    ["an operator twice", { operators: ["+", "+"] }, /unique/],
    ["nothing to be made of", { functions: {}, numbers: false }, /something to be made of/],
    ["a constant that is a function", { constants: ["sum"] }, /both a constant and a function/],
    ["a bad function name", { functions: { "x-y": { params: [] } } }, /Invalid key/],
    [
      "a regex that doesn't compile",
      { functions: { f: { params: [{ type: "string", pattern: "(" }] } } },
      /compile/,
    ],
    [
      "both pattern and patternOf",
      { functions: { f: { params: [{ type: "string", pattern: "a", patternOf: "x" }] } } },
      /one of them/,
    ],
    ["neither pattern nor patternOf", { functions: { f: { params: [{ type: "string" }] } } }, /one of them/],
    ["an unknown param kind", { functions: { f: { params: ["series"] } } }, /params/],
    ["minArgs over maxArgs", { functions: { f: { params: ["expr"], minArgs: 2, maxArgs: 1 } } }, /minArgs/],
    ["repeating no param", { functions: { f: { params: [], maxArgs: 2 } } }, /repeats the last/],
    ["a default", { optional: true, default: "1" }, /default/],
    ["maxLength over the limit", { maxLength: 20000 }, /maxLength/],
  ];
  for (const [what, over, match] of bad)
    it(`refuses ${what}`, () => {
      const r = ToolSpec.safeParse({
        name: "t",
        description: "d",
        args: { expr: { ...METRICS, ...over } },
        command: ["prog", "{expr}"],
        timeoutMs: 1000,
        cap: { bytes: 1000, lines: 10 },
        dataClass: "aggregate",
        profiles: ["owner"],
      });
      assert.equal(r.success, false, what);
      assert.match(z.prettifyError(r.error as z.ZodError), match);
    });

  it("never makes __proto__ a function", () => {
    const t = toolWith({ ...METRICS, functions: JSON.parse('{"__proto__": {"params": ["expr"]}}') });
    const e = t.args.expr as ExpressionArgSpec;
    assert.deepEqual(Object.keys(e.functions), []);
    refusal("__proto__(1)", /unknown function __proto__ \(no functions are allowed\)/, t);
    refusal("constructor(1)", /unknown function constructor/, t);
    refusal("toString", /unknown name toString/, t);
  });

  it("keeps an expression the last placeholder of its element", () => {
    assert.doesNotThrow(() => toolWith(METRICS, { command: ["prog", "--expr={expr}"] }));
    assert.throws(
      () =>
        toolWith(METRICS, {
          args: { expr: METRICS, n: { type: "int", min: 1, max: 9 } },
          command: ["prog", "{expr}:{n}"],
        }),
      /must be the last placeholder/,
    );
  });
});

describe("expression arguments: patternOf", () => {
  const file = (patternOf: string, queryRegex = "sum:[a-z.]{1,40}") => `tools:
  - name: series_read
    description: Reads one series.
    args:
      query: { type: pattern, regex: "${queryRegex}", maxLen: 100 }
    command: [metrics-cli, read, "{query}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner]
  - name: series_eval
    description: Evaluates an expression.
    args:
      expr:
        type: expression
        maxLength: 500
        functions:
          q: { params: [{ type: string, patternOf: ${patternOf} }] }
          sum: { params: [expr] }
    command: [metrics-cli, eval, "{expr}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner]
`;

  it("reuses another tool's pattern, resolved inline when the file is parsed", () => {
    const tools = parseToolsYaml(file("series_read.query")).tools;
    const t = tools[1] as ToolSpec;
    const q = (t.args.expr as ExpressionArgSpec).functions.q?.params[0];
    assert.deepEqual(q, { type: "string", pattern: "sum:[a-z.]{1,40}", maxLen: 100 });
    const ok = buildCall(t, { expr: 'sum(q("sum:http.requests"))' }, ctx);
    assert.ok(ok.ok);
    assert.deepEqual(ok.argv, ["metrics-cli", "eval", 'sum(q("sum:http.requests"))']);
    const no = buildCall(t, { expr: 'sum(q("max:http.requests"))' }, ctx);
    assert.ok(!no.ok);
    assert.match(no.reason, /argument 1 of q \("max:http.requests"\) does not match its pattern sum:/);
  });

  it("changes the tool's hash when the named pattern changes", () => {
    const a = parseToolsYaml(file("series_read.query")).tools[1] as ToolSpec;
    const b = parseToolsYaml(file("series_read.query", "sum:[a-z.]{1,50}")).tools[1] as ToolSpec;
    assert.notEqual(manifestHash(a), manifestHash(b));
    assert.equal(
      manifestHash(a),
      manifestHash(parseToolsYaml(file("series_read.query")).tools[1] as ToolSpec),
    );
  });

  it("changes the hash with any part of the config", () => {
    const base = manifestHash(TOOL);
    assert.equal(manifestHash(toolWith()), base);
    for (const over of [
      { maxLength: 4095 },
      { maxDepth: 5 },
      { operators: ["+"] },
      { numbers: false },
      { constants: ["true"] },
      { functions: { ...METRICS.functions, min: { params: ["expr"] } } },
    ])
      assert.notEqual(manifestHash(toolWith({ ...METRICS, ...over })), base, JSON.stringify(over));
  });

  it("refuses a name that is no pattern argument", () => {
    assert.throws(() => parseToolsYaml(file("nope.query")), /no tool nope in this file/);
    assert.throws(
      () => parseToolsYaml(file("series_read.other")),
      /series_read has no pattern argument other/,
    );
    assert.throws(() => parseToolsYaml(file("bad-ref")), /patternOf/);
  });

  it("checks a same-tool reference with the file, and refuses it unresolved at call time", () => {
    const own = {
      ...METRICS,
      functions: { q: { params: [{ type: "string", patternOf: "series" }] } },
    };
    const args = { expr: own, series: { type: "pattern", regex: "sum:[a-z.]+", maxLen: 50 } };
    const cmd = ["prog", "{expr}", "--series={series}"];
    const yamlOf = (a: Record<string, unknown>) =>
      `tools:\n  - ${JSON.stringify({ name: "own", description: "d", args: a, command: cmd, timeoutMs: 1000, cap: { bytes: 1000, lines: 10 }, dataClass: "aggregate", profiles: ["owner"] })}\n`;
    assert.throws(
      () =>
        parseToolsYaml(
          yamlOf({
            ...args,
            expr: { ...own, functions: { q: { params: [{ type: "string", patternOf: "nope" }] } } },
          }),
        ),
      /own has no pattern argument nope/,
    );
    const alone = toolWith(own, { args, command: cmd });
    // Parsed alone (not from a tools.yaml), the reference isn't resolved: the call is refused, never let through.
    const r = buildCall(alone, { expr: 'q("sum:a")', series: "sum:a" }, ctx);
    assert.ok(!r.ok);
    assert.match(r.reason, /isn't resolved/);
    const resolved = parseToolsYaml(yamlOf(args)).tools[0] as ToolSpec;
    const ok = buildCall(resolved, { expr: 'q("sum:a")', series: "sum:a" }, ctx);
    assert.ok(ok.ok, ok.ok ? "" : ok.reason);
  });
});

describe("expression arguments: accepts", () => {
  const cases: Array<[string, string, string]> = [
    ["a single call", 'q("sum:http.requests", "5m", "1m")', 'q("sum:http.requests", "5m", "1m")'],
    [
      "a reduced call",
      'sum(q("sum:http.requests{code=*}{svc=api}","30m",""))',
      'sum(q("sum:http.requests{code=*}{svc=api}", "30m", ""))',
    ],
    [
      "statements and a ratio",
      '$a = sum(q("sum:http.errors", "5m", "30s")); $b = sum(q("sum:http.requests", "5m", "30s")); $a / $b',
      '$a = sum(q("sum:http.errors", "5m", "30s"))\n$b = sum(q("sum:http.requests", "5m", "30s"))\n$a / $b',
    ],
    [
      "nested functions",
      'nv(avg(max(q("sum:a", "1h", "1m"), 0)), 0)',
      'nv(avg(max(q("sum:a", "1h", "1m"), 0)), 0)',
    ],
    ["a unary minus", '(-sum(q("sum:a", "5m", "1m")))', '(-sum(q("sum:a", "5m", "1m")))'],
    ["numbers", "1e-9 + 0.5 * .25 - 100", "1e-9 + 0.5 * .25 - 100"],
    ["parentheses", "((1 + 2)) * (3 - -4)", "((1 + 2)) * (3 - -4)"],
    [
      "a negative number argument",
      'nv(sum(q("sum:a", "5m", "1m")), -1)',
      'nv(sum(q("sum:a", "5m", "1m")), -1)',
    ],
    [
      "a string variable used twice",
      '$s = "sum:http.requests"\n$now = avg(q($s, "5m", "1m"))\n$before = avg(q($s, "1445m", "1441m")) + 0.001\n($now - $before) / $before',
      '$s = "sum:http.requests"\n$now = avg(q($s, "5m", "1m"))\n$before = (avg(q($s, "1445m", "1441m")) + 0.001)\n($now - $before) / $before',
    ],
    ["a reassignment", "$a = 1\n$a = $a + 1\n$a", "$a = 1\n$a = ($a + 1)\n$a"],
    ["a wrapped right-hand side", "$a = (1 + 2)\n$b = ((3))\n$a * $b", "$a = (1 + 2)\n$b = ((3))\n$a * $b"],
    ["consecutive unary operators", "1 + - -1", "1 + - -1"],
    ["zero and decimals below one", "0 + 0.5 + 0.05 + 1e010", "0 + 0.5 + 0.05 + 1e010"],
    [
      "line breaks inside parentheses, CRLF and blank lines",
      '\r\n  $a = sum(\r\n  q("sum:a",\r\n "5m", "1m"))\r\n\r\n\t$a * 2  \n',
      '$a = sum(q("sum:a", "5m", "1m"))\n$a * 2',
    ],
    ["a repeated last parameter", "max(1, 2, 3)", "max(1, 2, 3)"],
  ];
  for (const [what, input, canonical] of cases)
    it(`takes ${what}, as its canonical text in one argv element`, () => {
      assert.deepEqual(built(input), ["metrics-cli", "eval", canonical]);
      // The canonical text checks to itself.
      assert.deepEqual(checkExpression(SPEC, canonical), { ok: true, text: canonical });
    });

  it("records the canonical text in the audit args", () => {
    const r = build("1+2");
    assert.ok(r.ok);
    assert.deepEqual(r.args, { expr: "1 + 2" });
  });

  it("takes comparisons, logic, not and constants when the pack allows them", () => {
    const rules = {
      ...METRICS,
      operators: ["+", "-", "*", "/", "()", "-x", "!x", "==", "!=", "<", "<=", ">", ">=", "&&", "||", "%"],
      constants: ["true", "false"],
    };
    const t = toolWith(rules);
    const r = buildCall(t, { expr: "$on = true\n$r = 7 % 3\n!($r >= 1) || $r != 2 && $on == false" }, ctx);
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.equal(r.argv[2], "$on = true\n$r = (7 % 3)\n!($r >= 1) || $r != 2 && $on == false");
    const not = buildCall(t, { expr: "!!true" }, ctx);
    assert.ok(not.ok);
    assert.equal(not.argv[2], "! !true");
  });
});

describe("expression arguments: refuses", () => {
  const cases: Array<[string, unknown, RegExp]> = [
    [
      "an unknown function",
      'avgx(q("sum:a", "5m", "1m"))',
      /line 1, column 1: unknown function avgx \(functions: q, sum, avg, max, nv\)/,
    ],
    ["a function named without a call", "sum + 1", /sum is a function: call it as sum\(…\)/],
    ["an unknown name", "foo + 1", /unknown name foo/],
    ["a disallowed operator", "1 % 2", /column 3: operator % isn't allowed \(allowed: \+ - \* \/ \(\) -x\)/],
    ["a disallowed comparison", "1 > 2", /operator > isn't allowed/],
    ["a disallowed unary", "!1", /unary ! isn't allowed/],
    ["too few arguments", 'q("sum:a", "5m")', /q takes at least 3 arguments, got 2/],
    ["too many arguments", 'q("sum:a", "5m", "1m", "1m")', /column 24: q takes at most 3 arguments/],
    ["too many repeated arguments", "max(1, 2, 3, 4, 5)", /max takes at most 4 arguments/],
    [
      "a q() string failing its pattern",
      'q("sum:a b", "5m", "1m")',
      /argument 1 of q \("sum:a b"\) does not match its pattern/,
    ],
    ["a window failing its pattern", 'q("sum:a", "5x", "1m")', /argument 2 of q \("5x"\)/],
    [
      "an expression where a string goes",
      'q(1, "5m", "1m")',
      /argument 1 of q must be a double-quoted string, found 1/,
    ],
    [
      "a string where an expression goes",
      'sum("sum:a")',
      /a string goes only into a function's string argument/,
    ],
    ["a bare string", '"sum:a"', /a string goes only into/],
    ["a non-number for a number parameter", 'nv(1, "0")', /argument 2 of nv must be a number/],
    ["unbalanced parentheses: one open", "(1 + 2", /column 1: this \( isn't closed/],
    ["unbalanced parentheses: a call open", 'sum(q("sum:a", "5m", "1m")', /sum\( isn't closed/],
    ["unbalanced parentheses: one closed", "1 + 2)", /unexpected \)/],
    [
      "an unterminated string",
      'sum(q("sum:a", "5m", "1m))',
      /column 22: this string isn't closed on its line/,
    ],
    ["a string open at the end", 'q("sum:a', /this string isn't closed on its line/],
    ["a control character", "1 +\u0007 2", /control or format character U\+0007/],
    ["a NUL", "1\u0000", /control or format character U\+0000/],
    ["a zero-width character", "1 +\u200b 2", /control or format character U\+200B/],
    [
      "a bidi override in a string",
      'q("sum:a\u202e", "5m", "1m")',
      /control or format character U\+202E in a string/,
    ],
    ["a backtick", "1 + `id`", /backtick strings aren't taken/],
    ["a single quote", "q('sum:a', '5m', '1m')", /single-quoted strings/],
    ["a comment", "1 # note", /comments \(#\) aren't taken/],
    ["a pipe", "1 | 2", /\| isn't an operator/],
    ["an ampersand", "1 & 2", /& isn't an operator/],
    ["command substitution", "$(id)", /\$ starts a variable name/],
    ["a redirect", "1 > /tmp/x", /operator > isn't allowed/],
    ["an at sign", "@/etc/passwd", /character "@" is outside the expression's grammar/],
    ["a brace", "{1}", /character "\{"/],
    ["a non-ASCII letter", "1 + é", /U\+00E9/],
    ["an escape in a string", 'q("sum:a\\"; id", "5m", "1m")', /escapes \(\\\) aren't taken in a string/],
    ["a line break in a string", 'q("sum:a\n", "5m", "1m")', /isn't closed on its line/],
    [
      "shell metacharacters inside a string its pattern refuses",
      'q("sum:a;rm -rf /", "5m", "1m")',
      /does not match its pattern/,
    ],
    [
      "a dollar inside a string, whatever its pattern",
      'q("sum:$(id)", "5m", "1m")',
      /\$ isn't taken in a string/,
    ],
    ["over-long input", `1${" + 1".repeat(1100)}`, /longer than 4096 characters/],
    ["too deep", "(((((((1)))))))", /column 7: nested deeper than 6/],
    ["too deep in calls", 'sum(sum(sum(sum(sum(sum(q("sum:a", "5m", "1m")))))))', /nested deeper than 6/],
    [
      "too many statements",
      `${Array.from({ length: 8 }, (_, i) => `$v${i} = ${i}`).join("\n")}\n$v0`,
      /more than 8 statements/,
    ],
    ["an undefined $var", "$a / $b", /\$a is used before it is assigned/],
    ["a self-reference before assignment", "$a = $a + 1\n$a", /\$a is used before it is assigned/],
    ["a string variable in arithmetic", '$s = "sum:a"\nsum(q($s, "5m", "1m")) + $s', /\$s holds a string/],
    [
      "an expression variable as a string",
      '$e = 1\nq($e, "5m", "1m")',
      /argument 1 of q must be a string, and \$e holds an expression/,
    ],
    [
      "a string variable failing its pattern",
      '$s = "min:a"\nq($s, "5m", "1m")',
      /line 2, column 3: argument 1 of q \("min:a"\) does not match/,
    ],
    [
      "an unused string",
      '$s = "anything at all"\n1',
      /line 1, column 1: the string assigned to \$s is never passed to a function/,
    ],
    ["a string overwritten unused", '$s = "x"\n$s = 1\n$s', /assigned again, but the string it held/],
    ["a final assignment", "$a = 1", /the last statement must be the result/],
    ["an early bare expression", "1\n$a = 2\n$a", /only the last statement may be a bare expression/],
    ["a bare-name assignment", "warn = 1", /"warn = …" isn't taken/],
    ["two values without an operator", "1 2", /unexpected 2/],
    ["a malformed number", "1.2.3", /malformed number/],
    ["hex", "0x10", /malformed number/],
    ["an empty expression", " \n ; \n", /is empty/],
    ["a non-string", 42, /must be a string/],
    ["a semicolon inside parentheses", "sum(1; 2)", /a ; inside parentheses/],
    ["a leading dash opening the element", "-1", /must not start with "-"/],
    [
      "a leading zero",
      "010 + 1",
      /column 1: a number can't start with 0 \(010\): an evaluator may read it as octal/,
    ],
    ["two leading zeros", "00.5", /can't start with 0/],
    ["a $ in a string", 'q("sum:a$b", "5m", "1m")', /column 9: \$ isn't taken in a string/],
    [
      "a non-ASCII letter in a string",
      'q("sum:caf\u00e9", "5m", "1m")',
      /U\+00E9\): strings take printable ASCII only/,
    ],
    ["a tab in a string", 'q("sum:a\tb", "5m", "1m")', /control or format character U\+0009 in a string/],
    [
      "a string longer than its parameter's maxLen",
      `q("sum:${"a".repeat(260)}", "5m", "1m")`,
      /argument 1 of q is longer than 256 characters/,
    ],
  ];
  for (const [what, input, match] of cases) it(`refuses ${what}`, () => void refusal(input, match));

  it("refuses statements and variables when statements are off", () => {
    const one = toolWith({ ...METRICS, statements: false, maxStatements: undefined });
    refusal("$a = 1\n$a", /assignments aren't taken: this argument takes one expression/, one);
    refusal("$a", /\$variables aren't taken/, one);
    refusal("1\n2", /line 2, column 1: a second statement: this argument takes one expression/, one);
  });

  it("refuses numbers and grouping when the pack doesn't allow them", () => {
    const bare = toolWith({ ...METRICS, numbers: false, operators: ["+"] });
    refusal("1 + 2", /numbers aren't allowed here \(1\)/, bare);
    refusal('(sum(q("sum:a", "5m", "1m")))', /parentheses for grouping aren't allowed/, bare);
    // A number parameter still takes a number literal.
    assert.ok(buildCall(bare, { expr: 'nv(sum(q("sum:a", "5m", "1m")), 0)' }, ctx).ok);
  });

  it("names the line and column of a later statement's problem", () => {
    assert.match(
      refusal('$a = sum(q("sum:a", "5m", "1m"))\n$b = ($a +\n  bogus(1))\n$b', /unknown function/),
      /^argument "expr" at line 3, column 3: unknown function bogus/,
    );
  });
});

describe("expression arguments: the session's schema", () => {
  it("offers the expression as bounded text, described with its grammar", () => {
    const own: Partial<FushiToolsOptions> = {
      profile: "owner",
      manifest: [TOOL],
      runManifest: async () => {
        throw new Error("not run");
      },
    };
    const anything: unknown = new Proxy(() => anything, { get: () => anything });
    const o = new Proxy(own, {
      get: (t, k) => (k in t ? t[k as keyof FushiToolsOptions] : k === "jobRun" ? undefined : anything),
      has: () => true,
    }) as FushiToolsOptions;
    const def = buildFushiServer(o).tools.find((t) => t.name === "metrics_eval");
    assert.ok(def);
    const schema = z.object(def.inputSchema);
    assert.ok(schema.safeParse({ expr: "1 + 2" }).success);
    assert.ok(!schema.safeParse({ expr: "x".repeat(4097) }).success);
    const description = (schema.shape.expr as z.ZodString | undefined)?.description ?? "";
    assert.equal(description, `The expression. ${expressionSummary(SPEC)}`);
    assert.equal(
      expressionSummary(SPEC),
      "An expression of: functions q(string, string, string), sum(expr), avg(expr), max(expr, …) (1 to 4 arguments), nv(expr, number); numbers; operators + - * /; parentheses; unary -. Up to 8 statements, one per line (or separated by ;): `$name = <expression>` lines, then the result, an expression on its own. Strings are double-quoted, printable ASCII, without $ or escapes; no comments.",
    );
  });
});

/** Every token of a canonical text, read by a separate, simpler reader: what could reach the argv. */
const CANONICAL_TOKEN =
  /("[^"\\\n]*")|(\$[A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)|((?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)|(==|!=|<=|>=|&&|\|\||[-+*/%<>!=(),\n ])/y;

/** Whether a canonical text is made only of what the spec allows (functions, operators, matching strings). */
function withinGrammar(spec: ExpressionSpec, text: string): string | undefined {
  const patterns = Object.values(spec.functions).flatMap((f) =>
    f.params.flatMap((p) =>
      typeof p === "string" || !p.pattern ? [] : [new RegExp(`^(?:${p.pattern})$`, "u")],
    ),
  );
  const ops = new Set<string>(
    spec.operators.flatMap((o) => (o === "()" ? ["(", ")"] : o === "-x" ? ["-"] : o === "!x" ? ["!"] : [o])),
  );
  let i = 0;
  while (i < text.length) {
    CANONICAL_TOKEN.lastIndex = i;
    const m = CANONICAL_TOKEN.exec(text);
    if (!m) return `unreadable at ${i}: ${JSON.stringify(text.slice(i, i + 10))}`;
    const [tok, str, , id, , op] = m;
    if (str !== undefined && !patterns.some((p) => p.test(str.slice(1, -1)))) return `string ${str}`;
    if (id !== undefined) {
      const call = text[i + tok.length] === "(";
      if (call ? !Object.hasOwn(spec.functions, id) : !spec.constants.includes(id)) return `name ${id}`;
    }
    // `(`, `)`, `,`, `=` and `-` also come from calls, assignments and negative number arguments.
    if (op !== undefined && !["(", ")", ",", "=", "\n", " ", "-"].includes(op) && !ops.has(op))
      return `operator ${op}`;
    i += tok.length;
  }
  return undefined;
}

describe("expression arguments: fuzz", () => {
  const vocab = [
    "q",
    "sum",
    "avg",
    "max",
    "nv",
    "foo",
    "true",
    "warn",
    "$a",
    "$b",
    "$s",
    "$",
    "=",
    "==",
    "(",
    ")",
    ",",
    ";",
    "\n",
    "\r\n",
    "+",
    "-",
    "*",
    "/",
    "%",
    "!",
    "&&",
    "||",
    "|",
    "&",
    ">",
    "<",
    "0",
    "1.5",
    "1e-9",
    ".5",
    "1.2.3",
    '"sum:a"',
    '"5m"',
    '"1m"',
    '""',
    '"x y"',
    '"sum:a',
    '"a\\"b"',
    "`id`",
    "#",
    "@",
    "'x'",
    "{",
    "}",
    "[",
    "\u0000",
    "\u202e",
    "é",
    "\t",
    " ",
  ];
  const spaces = fc.constantFrom("", " ", "  ", "\t");
  const tokens = fc
    .array(fc.tuple(fc.constantFrom(...vocab), spaces), { maxLength: 40 })
    .map((l) => l.map(([t, s]) => t + s).join(""));
  /** Valid expressions from the grammar, so the accepted side is exercised too. */
  const { expr } = fc.letrec<{ expr: string; atom: string }>((tie) => ({
    atom: fc.oneof(
      fc.constantFrom("1", "0.5", "1e-9", 'q("sum:a", "5m", "1m")', 'q("max:b{x=y}", "1h", "")'),
      tie("expr").map((e) => `sum(${e})`),
      tie("expr").map((e) => `(${e})`),
      tie("expr").map((e) => `nv(${e}, -1)`),
    ),
    expr: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      tie("atom"),
      fc
        .tuple(tie("atom"), fc.constantFrom("+", "-", "*", "/"), tie("atom"))
        .map(([a, o, b]) => `${a} ${o} ${b}`),
      tie("atom").map((a) => `-${a}`),
    ),
  }));
  const programs = fc
    .tuple(fc.array(expr, { maxLength: 4 }), expr, fc.constantFrom("\n", "; ", "\r\n"))
    .map(([lets, last, sep]) => [...lets.map((e, i) => `$v${i} = ${e}`), last].join(sep));

  const property = (input: string) => {
    let r: ReturnType<typeof checkExpression>;
    try {
      r = checkExpression(SPEC, input);
    } catch (err) {
      assert.fail(`threw on ${JSON.stringify(input)}: ${String(err)}`);
    }
    if (!r.ok) {
      assert.match(r.reason, /^(?:at line \d+, column \d+: |longer than |is empty|must be a string)/);
      return;
    }
    assert.equal(withinGrammar(SPEC, r.text), undefined, `outside the grammar: ${JSON.stringify(r.text)}`);
    assert.deepEqual(checkExpression(SPEC, r.text), r, "the canonical text checks to itself");
  };

  it("never throws on token sequences, and builds nothing outside the grammar", () => {
    fc.assert(fc.property(tokens, property), { numRuns: 3000 });
  });

  it("never throws on any text", () => {
    fc.assert(fc.property(fc.string({ unit: "binary", maxLength: 200 }), property), { numRuns: 2000 });
  });

  it("accepts the grammar's own programs, and survives one character changed", () => {
    fc.assert(
      fc.property(
        programs,
        fc.nat(),
        fc.constantFrom("", "(", ")", '"', "$", ";", "\n", "|", "`", "q", "#", "\u0000"),
        (p, at, ch) => {
          const ok = checkExpression({ ...SPEC, maxDepth: 64, maxStatements: 8 }, p);
          assert.ok(
            ok.ok || /nested deeper|longer than/.test(ok.reason),
            `${JSON.stringify(p)}: ${ok.ok ? "" : ok.reason}`,
          );
          const i = at % (p.length + 1);
          property(p.slice(0, i) + ch + p.slice(i + 1));
        },
      ),
      { numRuns: 1500 },
    );
  });
});

describe("expression arguments: time", () => {
  /** A text of about `size` characters: statements of calls, arithmetic and nesting, then a sum of them. */
  const program = (size: number): string => {
    const lines: string[] = [];
    let n = 0;
    let len = 0;
    for (;;) {
      const line = `$v${n} = nv(avg(q("sum:http.requests{code=*}{svc=api}", "5m", "1m")), 0) * (1 + ${n}) / 2`;
      if (len + line.length + 40 > size) break;
      lines.push(line);
      len += line.length + 1;
      n++;
    }
    lines.push("$v0");
    return lines.join("\n");
  };
  const median = (f: () => void): number => {
    const times: number[] = [];
    for (let k = 0; k < 15; k++) {
      const t0 = performance.now();
      f();
      times.push(performance.now() - t0);
    }
    return times.sort((a, b) => a - b)[7] as number;
  };
  const wide = { ...SPEC, maxLength: 16384, maxStatements: 256 };

  it("checks a 4 KB input in linear time", () => {
    const text = program(4096);
    assert.ok(text.length > 3500 && text.length <= 4096, String(text.length));
    const r = checkExpression(SPEC, text);
    assert.ok(!r.ok); // more than 8 statements in SPEC
    assert.ok(checkExpression(wide, text).ok);
    const chain = `1${" + 1".repeat(1020)}`; // 4 KB of one binary chain
    const deep = `${"(".repeat(2000)}1${")".repeat(2000)}`; // refused at the depth limit
    const garbage = '"'.repeat(4096);
    for (const t of [text, chain, deep, garbage]) {
      for (let k = 0; k < 20; k++) checkExpression(wide, t); // warm up
      const ms = median(() => checkExpression(wide, t));
      assert.ok(ms < 25, `${ms.toFixed(2)} ms for ${t.length} characters`);
    }
    // Eight times the text takes about eight times as long, never the square of it (64 times).
    const small = program(2048);
    const large = program(16384);
    for (let k = 0; k < 20; k++) {
      checkExpression(wide, small);
      checkExpression(wide, large);
    }
    const ratio =
      median(() => checkExpression(wide, large)) /
      Math.max(
        median(() => checkExpression(wide, small)),
        0.1,
      );
    assert.ok(ratio < 24, `8x the text took ${ratio.toFixed(1)}x as long`);
  });
});

describe("expression arguments: checkValue", () => {
  it("returns the canonical text as a text value", () => {
    assert.deepEqual(checkValue(SPEC, "1+2"), { ok: true, kind: "text", text: "1 + 2" });
    assert.deepEqual(checkValue(SPEC, "1+"), {
      ok: false,
      reason: "at line 1, column 3: expected a value, found the end of the expression",
    });
  });
});

describe("expression arguments: the pack guide's example", () => {
  it("parses, and builds the canonical text the guide shows", () => {
    const guide = readFileSync(new URL("../docs/guides/pack-authoring.md", import.meta.url), "utf8");
    const section = guide.slice(guide.indexOf("### Expression arguments"));
    const blocks = [...section.matchAll(/```(\w*)\n([\s\S]*?)```/g)].slice(0, 3);
    const [yaml, call, canonical] = blocks.map((m) => m[2] as string);
    assert.equal(blocks[0]?.[1], "yaml");
    const example = parse(yaml as string) as { args: Record<string, unknown>; command: string[] };
    const series = {
      name: "series_read",
      description: "Reads one series.",
      args: {
        query: { type: "pattern", regex: "(?:sum|avg):[a-z.]{1,60}(?:\\{[a-z=,]*\\}){0,2}", maxLen: 100 },
      },
      command: ["acme-metrics", "read", "{query}"],
      timeoutMs: 1000,
      cap: { bytes: 1000, lines: 10 },
      dataClass: "aggregate",
      profiles: ["owner"],
    };
    const evalTool = { ...series, name: "series_eval", description: "Evaluates.", ...example };
    const tools = parseToolsYaml(JSON.stringify({ tools: [series, evalTool] })).tools;
    const r = buildCall(tools[1] as ToolSpec, { expr: (call as string).trimEnd() }, ctx);
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.deepEqual(r.argv, ["acme-metrics", "eval", (canonical as string).trimEnd()]);
  });
});

/** A permissive string parameter: anything between the quotes that the tokenizer lets through. */
const OPEN = {
  type: "expression",
  maxLength: 4096,
  statements: true,
  maxStatements: 8,
  operators: ["+", "*", "()"],
  numbers: true,
  functions: { q: { params: [{ type: "string", pattern: '[^"]*' }] }, sum: { params: ["expr"] } },
};

describe("expression arguments: strings (review findings 1 to 3)", () => {
  const open = toolWith(OPEN);
  const unicode = toolWith({ ...OPEN, strings: "unicode" });

  it("refuses $ in a string even when the pattern takes anything", () => {
    // An evaluator that expands $name as text, inside strings too, would run evil(1) outside the allowlist.
    refusal(
      '$a = q(" + evil(1) + ")\n$b = q("x$a")\n$b',
      /line 2, column 10: \$ isn't taken in a string/,
      open,
    );
    refusal('q("$a")', /\$ isn't taken in a string/, unicode);
  });

  it("takes printable ASCII only by default", () => {
    assert.ok(buildCall(open, { expr: 'q(" !#%&\'()*+,-./09:;<=>?@AZ[]^_`az{|}~")' }, ctx).ok);
    for (const [ch, code] of [
      ["\u00e9", "00E9"], // é
      ["\u4e2d", "4E2D"], // CJK, which a CLI's template reader drops whole lines for
      ["\uff21", "FF21"], // fullwidth A
      ["\u017f", "017F"], // long s: [a-z] with the i and u flags matches it
      ["\u212a", "212A"], // Kelvin sign: likewise for k
      ["\u{1f600}", "1F600"], // outside the BMP
    ])
      refusal(`q("a${ch}")`, new RegExp(`U\\+${code}\\): strings take printable ASCII only`), open);
    for (const [ch, code] of [
      ["\u{e0041}", "E0041"], // a tag character, outside the BMP
      ["\ud800", "D800"], // a lone surrogate
      ["\u200b", "200B"],
      ["\u2028", "2028"],
    ])
      refusal(`q("a${ch}")`, new RegExp(`control or format character U\\+${code} in a string`), open);
  });

  it("takes other characters with strings: unicode, never controls, format characters or surrogates", () => {
    const r = buildCall(unicode, { expr: 'q("caf\u00e9 \u4e2d \u{1f600}")' }, ctx);
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.equal(r.argv[2], 'q("caf\u00e9 \u4e2d \u{1f600}")');
    for (const [ch, code] of [
      ["\u{e0041}", "E0041"],
      ["\u{e0001}", "E0001"],
      ["\ud800", "D800"],
      ["\udfff", "DFFF"],
      ["\ue000", "E000"], // private use
      ["\u202e", "202E"],
      ["\u2029", "2029"],
      ["\u0085", "0085"],
    ])
      refusal(`q("a${ch}")`, new RegExp(`control or format character U\\+${code} in a string`), unicode);
  });

  it("checks a string's length before its regex, with a default of 256", () => {
    // (a+)+b backtracks exponentially on a run of a's without b: the length check keeps it from running.
    const slow = toolWith({ ...OPEN, functions: { q: { params: [{ type: "string", pattern: "(a+)+b" }] } } });
    const t0 = performance.now();
    refusal(`q("${"a".repeat(257)}")`, /argument 1 of q is longer than 256 characters/, slow);
    assert.ok(performance.now() - t0 < 50);
    const e = slow.args.expr as ExpressionArgSpec;
    assert.deepEqual(e.functions.q?.params[0], { type: "string", pattern: "(a+)+b", maxLen: 256 });
    const short = toolWith({
      ...OPEN,
      functions: { q: { params: [{ type: "string", pattern: "[a-z]*", maxLen: 3 }] } },
    });
    assert.ok(buildCall(short, { expr: 'q("abc")' }, ctx).ok);
    refusal('q("abcd")', /argument 1 of q is longer than 3 characters/, short);
    assert.notEqual(
      manifestHash(short),
      manifestHash(
        toolWith({
          ...OPEN,
          functions: { q: { params: [{ type: "string", pattern: "[a-z]*", maxLen: 4 }] } },
        }),
      ),
    );
  });

  it("checks a string variable against each parameter's pattern and maxLen", () => {
    const two = toolWith({
      ...OPEN,
      functions: {
        q: { params: [{ type: "string", pattern: "[a-z]*", maxLen: 8 }] },
        r: { params: [{ type: "string", pattern: "[a-z]*", maxLen: 3 }] },
        sum: { params: ["expr"] },
      },
    });
    assert.ok(buildCall(two, { expr: '$s = "abcd"\nq($s) + q($s)' }, ctx).ok);
    refusal('$s = "abcd"\nq($s) + r($s)', /column 11: argument 1 of r is longer than 3 characters/, two);
  });

  it("takes patternOf's maxLen with its regex, and refuses a maxLen beside patternOf", () => {
    const file = (param: Record<string, unknown>) =>
      JSON.stringify({
        tools: [
          {
            name: "series_read",
            description: "Reads.",
            args: { query: { type: "pattern", regex: "[a-z]+", maxLen: 5 } },
            command: ["m", "{query}"],
            timeoutMs: 1000,
            cap: { bytes: 1000, lines: 10 },
            dataClass: "aggregate",
            profiles: ["owner"],
          },
          {
            name: "series_eval",
            description: "Evaluates.",
            args: { expr: { type: "expression", maxLength: 100, functions: { q: { params: [param] } } } },
            command: ["m", "{expr}"],
            timeoutMs: 1000,
            cap: { bytes: 1000, lines: 10 },
            dataClass: "aggregate",
            profiles: ["owner"],
          },
        ],
      });
    const t = parseToolsYaml(file({ type: "string", patternOf: "series_read.query" })).tools[1] as ToolSpec;
    assert.deepEqual((t.args.expr as ExpressionArgSpec).functions.q?.params[0], {
      type: "string",
      pattern: "[a-z]+",
      maxLen: 5,
    });
    assert.ok(buildCall(t, { expr: 'q("abcde")' }, ctx).ok);
    refusal('q("abcdef")', /argument 1 of q is longer than 5 characters/, t);
    assert.throws(
      () => parseToolsYaml(file({ type: "string", patternOf: "series_read.query", maxLen: 9 })),
      /patternOf takes the pattern argument's maxLen/,
    );
  });
});

/** Evaluates arithmetic over numbers: + - * / and parentheses, unary minus. For the expansion check. */
function arith(text: string): number {
  const toks = text.match(/\d+(?:\.\d+)?|[-+*/()]/g) ?? [];
  let i = 0;
  const atom = (): number => {
    const t = toks[i++];
    if (t === "-") return -atom();
    if (t === "(") {
      const v = sum();
      i++;
      return v;
    }
    return Number(t);
  };
  const product = (): number => {
    let v = atom();
    while (toks[i] === "*" || toks[i] === "/") v = toks[i++] === "*" ? v * atom() : v / atom();
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (toks[i] === "+" || toks[i] === "-") v = toks[i++] === "+" ? v + product() : v - product();
    return v;
  };
  return sum();
}

/** A program's value read as statements: each $variable holds its right-hand side's value. */
function byValue(program: string): number {
  const vars = new Map<string, number>();
  const lines = program.split("\n");
  const sub = (e: string) => e.replace(/\$[A-Za-z_]\w*/g, (v) => `(${vars.get(v)})`);
  for (const line of lines.slice(0, -1)) {
    const [name, rhs] = line.split(" = ") as [string, string];
    vars.set(name, arith(sub(rhs)));
  }
  return arith(sub(lines.at(-1) as string));
}

/** A program's value read as an evaluator that expands each $name into its right-hand side's text. */
function byExpansion(program: string): number {
  const texts = new Map<string, string>();
  const lines = program.split("\n");
  const sub = (e: string) => e.replace(/\$[A-Za-z_]\w*/g, (v) => texts.get(v) ?? "");
  for (const line of lines.slice(0, -1)) {
    const [name, rhs] = line.split(" = ") as [string, string];
    texts.set(name, sub(rhs));
  }
  return arith(sub(lines.at(-1) as string));
}

describe("expression arguments: the canonical text under textual expansion (review findings 4 to 6)", () => {
  const ARITH = toolWith({
    ...METRICS,
    maxDepth: 64,
    maxStatements: 8,
    operators: ["+", "-", "*", "/", "()", "-x"],
    functions: {},
  }).args.expr as ExpressionArgSpec;

  it("wraps a compound right-hand side, so $a * 2 keeps its meaning", () => {
    const r = checkExpression(ARITH, "$a = 1 + 2\n$a * 2");
    assert.ok(r.ok);
    assert.equal(r.text, "$a = (1 + 2)\n$a * 2");
    assert.equal(byExpansion(r.text), 6);
    assert.equal(byExpansion("$a = 1 + 2\n$a * 2"), 5); // what the text as written would have meant
    const call = built('$a = sum(q("sum:x", "5m", "1m")) + 1\n$a * 2');
    assert.equal(call[2], '$a = (sum(q("sum:x", "5m", "1m")) + 1)\n$a * 2');
  });

  it("means the same read as statements or expanded as text, for any program", () => {
    const num = fc.integer({ min: 1, max: 9 }).map(String);
    const { e } = fc.letrec<{ e: string }>((tie) => ({
      e: fc.oneof(
        { depthSize: "small" },
        num,
        fc.constantFrom("$v0", "$v1"),
        fc.tuple(tie("e"), fc.constantFrom("+", "-", "*"), tie("e")).map(([a, o, b]) => `${a} ${o} ${b}`),
        tie("e").map((x) => `-${x}`),
        tie("e").map((x) => `(${x})`),
      ),
    }));
    fc.assert(
      fc.property(e, e, e, (a, b, last) => {
        const program = `$v0 = ${a.replaceAll("$v0", "1").replaceAll("$v1", "2")}\n$v1 = ${b.replaceAll("$v1", "3")}\n${last}`;
        const r = checkExpression(ARITH, program);
        if (!r.ok) return;
        assert.ok(!r.text.includes("--"), r.text);
        const want = byValue(r.text);
        const got = byExpansion(r.text);
        assert.ok(
          Object.is(want, got) || Math.abs(want - got) < 1e-9 * Math.max(1, Math.abs(want)),
          `${r.text}: ${want} vs ${got}`,
        );
      }),
      { numRuns: 1500 },
    );
  });
});

describe("expression arguments: fuzz with a permissive pattern (review finding 7)", () => {
  const strings = fc.string({ unit: "binary", maxLength: 12 }).map((x) => `"${x}"`);
  const pieces = fc.oneof(
    strings,
    fc.constantFrom("q(", "sum(", ")", ",", " + ", " * ", "$a", "$a = ", "\n", "1", '"', "$"),
  );
  const programs = fc.array(pieces, { maxLength: 16 }).map((l) => l.join(""));
  const STRING = /"([^"\n]*)"/g;

  for (const mode of ["ascii", "unicode"] as const)
    it(`builds no $, ${mode === "ascii" ? "no non-ASCII, " : ""}no control or format character inside a string (${mode})`, () => {
      const spec = { ...(toolWith({ ...OPEN, strings: mode }).args.expr as ExpressionArgSpec) };
      const property = (input: string) => {
        const r = checkExpression(spec, input);
        if (!r.ok) return;
        for (const m of r.text.matchAll(STRING)) {
          const body = m[1] as string;
          assert.ok(!body.includes("$"), r.text);
          assert.ok(!/[\p{C}\p{Zl}\p{Zp}]/u.test(body), JSON.stringify(r.text));
          if (mode === "ascii") assert.ok(/^[\x20-\x7e]*$/.test(body), JSON.stringify(r.text));
        }
        // Outside strings, printable ASCII and line breaks only.
        assert.ok(/^[\x20-\x7e\n]*$/.test(r.text.replace(STRING, '""')), JSON.stringify(r.text));
      };
      fc.assert(fc.property(programs, property), { numRuns: 3000 });
      fc.assert(
        fc.property(
          strings.map((x) => `q(${x})`),
          property,
        ),
        { numRuns: 3000 },
      );
    });
});
