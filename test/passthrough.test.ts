// Passthrough tools (safeguards §3, walkthrough skills.md): a pack exposes a CLI's read subcommands to owner
// sessions through the manifest runner. Covered here: the manifest rules (owner only, user-level or
// aggregate, no named args, a fixed command), the argv checks (a matrix of allowed, refused, flag-smuggling
// and abbreviation cases), the write scope (its Seatbelt rules, the `writable` refusals, and a `[mac]` run of
// a tiny fake CLI under the real profile: a write outside its folders is refused), and the session mark.
// Also `writable` on typed tools: the same validation and the same write scope; without it, the default.
// Every call, scoped or not, writes nothing in FUSHI's runtime home but its own temp folder there.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import {
  buildCall,
  checkPassthrough,
  linuxSandbox,
  macSandbox,
  PassthroughSpec,
  parseToolsYaml,
  type RunnerSandbox,
  type RunOptions,
  runTool,
  seatbeltProfile,
  ToolSpec,
  type WriteDeny,
  writeDenyRules,
  writeScopeRules,
} from "../src/core/manifests/index.ts";
import { type Db, getSession } from "../src/core/registry/index.ts";
import { fakeSpawn } from "./support/fake-spawn.ts";
import { migratedRegistry } from "./support/registry.ts";
import { passSandbox } from "./support/runner-sandbox.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";
import { dm, finish, grp, harness, started } from "./support/sessions-world.ts";

const PROGRAM = "/opt/acmecli/bin/acme";

const pass = PassthroughSpec.parse({
  globalFlags: { value: ["--region", "-r", "--format"], bare: ["--verbose", "-v"] },
  allow: [
    ["logs", "search"],
    ["metrics", "query"],
    ["tickets", "get"],
    ["docs", "*"],
  ],
  denyFlags: ["--output", "-o", "--print-token", "--write"],
});

const tool = (over: Record<string, unknown> = {}) => ({
  name: "acme_read",
  description: "Read from the credentialed CLI.",
  command: [PROGRAM],
  timeoutMs: 10_000,
  cap: { bytes: 4096, lines: 50 },
  dataClass: "user-level",
  profiles: ["owner"],
  passthrough: {
    globalFlags: { value: ["--region"], bare: ["--verbose"] },
    allow: [["logs", "search"]],
    denyFlags: ["--output"],
  },
  ...over,
});

describe("passthrough manifests", () => {
  it("accepts an owner-only user-level or aggregate tool with a fixed command and no named args", () => {
    const t = ToolSpec.parse(tool());
    assert.deepEqual(t.passthrough?.allow, [["logs", "search"]]);
    assert.equal(t.writable, undefined, "no default: other tools' manifest hashes don't change");
    assert.ok(ToolSpec.parse(tool({ dataClass: "aggregate", writable: ["~/.cache/acme"] })));
  });

  const refused: Array<[string, Record<string, unknown>, RegExp]> = [
    ["code data (it wouldn't mark the session)", { dataClass: "code" }, /user-level or aggregate/],
    ["docs data", { dataClass: "docs" }, /user-level or aggregate/],
    ["a group profile", { profiles: ["owner", "group"] }, /owner sessions only/],
    ["a coding profile", { dataClass: "aggregate", profiles: ["coding"] }, /owner sessions only/],
    [
      "named args",
      { args: { q: { type: "string", maxLen: 10 } }, command: [PROGRAM, "{q}"] },
      /declare no args/,
    ],
    ["a placeholder", { command: [PROGRAM, "{if:x=a}--y"] }, /command is fixed/],
    ["git", { command: ["/usr/bin/git"] }, /can't run git/],
    ["a shell", { command: ["/bin/sh"] }, /no shells/],
    ["`*` mid path", { passthrough: { allow: [["logs", "*", "search"]] } }, /`\*` may only end a path/],
    ["a bare `*`", { passthrough: { allow: [["*"]] } }, /at least one subcommand before `\*`/],
    [
      "a denied global option",
      { passthrough: { allow: [["a"]], globalFlags: { bare: ["--output"] }, denyFlags: ["--output"] } },
      /both a global option and denied/,
    ],
    ["an option written loosely", { passthrough: { allow: [["a"]], denyFlags: ["output"] } }, /written out/],
    ["the home as writable", { writable: ["~/"] }, /not the home/],
    ["a .. segment", { writable: ["~/.cache/../.ssh"] }, /no \. or \.\./],
    ["a relative folder", { writable: [".cache/acme"] }, /absolute or ~\//],
  ];
  for (const [name, over, re] of refused)
    it(`refuses ${name}`, () => assert.throws(() => ToolSpec.parse(tool(over)), re));
});

/** A typed tool (named args, no passthrough), with `over` on top. */
const typed = (over: Record<string, unknown> = {}) => ({
  name: "acme_docs",
  description: "Read a page of the internal docs.",
  args: { page: { type: "string", maxLen: 500 } },
  command: [PROGRAM, "read", "{page}"],
  timeoutMs: 10_000,
  cap: { bytes: 4096, lines: 50 },
  dataClass: "docs",
  profiles: ["owner"],
  ...over,
});

describe("`writable` on typed tools", () => {
  it("accepts it, and passes it as the runner's write scope exactly as a passthrough tool's", () => {
    const t = ToolSpec.parse(typed({ writable: ["~/.cache/acme", "/Users/o/acme-data"] }));
    assert.deepEqual(t.writable, ["~/.cache/acme", "/Users/o/acme-data"]);
    const ctx = { repos: { repos: [] }, now: new Date(0) };
    const built = buildCall(t, { page: "runbooks/widget" }, ctx);
    assert.ok(built.ok);
    assert.deepEqual(built.writes, { dirs: ["~/.cache/acme", "/Users/o/acme-data"] });
    // Without it: no write scope, the runner's default sandbox, as before (existing packs unchanged).
    const plain = ToolSpec.parse(typed());
    assert.equal(plain.writable, undefined);
    const b = buildCall(plain, { page: "x" }, ctx);
    assert.ok(b.ok);
    assert.equal(b.writes, undefined);
  });

  const refused: Array<[string, unknown, RegExp]> = [
    ["the home", ["~/"], /not the home/],
    ["the root", ["/"], /at least 2|not the home or the root/],
    ["a .. segment", ["~/.cache/../.ssh"], /no \. or \.\./],
    ["a . segment", ["~/./.ssh"], /no \. or \.\./],
    ["a relative folder", [".cache/acme"], /absolute or ~\//],
    ["a quote", ['~/.cache/a"b'], /without quotes or backslashes/],
    ["a control character", ["~/.cache/a\nb"], /no control characters/],
    ["a duplicate", ["~/.cache/a", "~/.cache/a"], /must be unique/],
    ["an empty list", [], /too_small|>=1|at least 1/i],
    ["more than 8", Array.from({ length: 9 }, (_, i) => `~/.cache/a${i}`), /too_big|<=8|at most 8/i],
  ];
  for (const [name, writable, re] of refused)
    it(`refuses ${name}, as for a passthrough tool`, () => {
      assert.throws(() => ToolSpec.parse(typed({ writable })), re);
      assert.throws(() => ToolSpec.parse(tool({ writable })), re);
    });
});

describe("passthrough argv checks", () => {
  const ok = (argv: string[]) => {
    const r = checkPassthrough(pass, PROGRAM, argv);
    assert.ok(r.ok, `${argv.join(" ")}: ${r.ok ? "" : r.reason}`);
    assert.deepEqual(r.argv, argv);
    return r.path;
  };
  const no = (argv: unknown, re: RegExp) => {
    const r = checkPassthrough(pass, PROGRAM, argv);
    assert.ok(!r.ok, `${JSON.stringify(argv)} was allowed`);
    assert.match(r.reason, re, JSON.stringify(argv));
  };

  it("allows the listed read paths, with global options, positionals and other options after them", () => {
    assert.deepEqual(ok(["logs", "search", "level:error", "--since", "1h"]), ["logs", "search"]);
    ok(["--region", "eu", "--verbose", "metrics", "query", "rate(x[5m])"]);
    ok(["--region=eu", "-v", "-r", "us", "tickets", "get", "123"]);
    ok(["--format", "json", "tickets", "get", "123", "--fields", "title,state"]);
    assert.deepEqual(ok(["docs", "page", "intro"]), ["docs", "page"]);
    ok(["logs", "search", "-n", "50", "-5", "-1h"]);
  });

  it("joins a long global option and a separate value starting with - (the value isn't read as an option)", () => {
    const r = checkPassthrough(pass, PROGRAM, ["--region", "-x", "logs", "search"]);
    assert.deepEqual(r, { ok: true, argv: ["--region=-x", "logs", "search"], path: ["logs", "search"] });
  });

  const cases: Array<[string, unknown, RegExp]> = [
    // The subcommand path.
    ["no subcommand", ["--region", "eu"], /name a subcommand first/],
    [
      "an unlisted (write) subcommand",
      ["tickets", "close", "123"],
      /isn't an allowed subcommand.*a write isn't offered/,
    ],
    ["a listed group without its leaf", ["logs"], /isn't an allowed subcommand/],
    ["`*` needs a subcommand below it", ["docs"], /isn't an allowed subcommand/],
    ["an abbreviated subcommand", ["log", "search"], /isn't an allowed subcommand/],
    ["an option between path words", ["tickets", "--region", "eu", "get"], /isn't an allowed subcommand/],
    ["a different case", ["Logs", "search"], /isn't an allowed subcommand/],
    // Before the subcommand.
    [
      "an unknown global option",
      ["--profile", "prod", "logs", "search"],
      /--profile isn't an option this tool takes/,
    ],
    ["an abbreviated global option", ["--reg", "eu", "logs", "search"], /--reg isn't an option/],
    ["a bare global option with a value", ["--verbose=1", "logs", "search"], /takes no value/],
    ["a value option with no value", ["--region"], /needs a value/],
    ["a value that reads as an option", ["--region", "--output", "logs", "search"], /--output is refused/],
    ["a short option's value starting with -", ["-r", "-x", "logs", "search"], /must not start with "-"/],
    ["an attached short value", ["-reu", "logs", "search"], /-reu isn't an option/],
    ["a short value with =", ["-r=eu", "logs", "search"], /two arguments/],
    ["a short cluster of globals", ["-vr", "eu", "logs", "search"], /-vr isn't an option/],
    // Denied options anywhere.
    ["--output", ["logs", "search", "x", "--output", "/tmp/f"], /--output is refused/],
    ["--output=v", ["logs", "search", "--output=/tmp/f"], /--output is refused/],
    [
      "an abbreviation of --output",
      ["logs", "search", "--out", "/tmp/f"],
      /--output is refused .*abbreviates/,
    ],
    ["a one-letter abbreviation", ["logs", "search", "--o=/tmp/f"], /--output is refused/],
    ["-o", ["logs", "search", "-o", "/tmp/f"], /-o is refused/],
    ["-o in a cluster", ["logs", "search", "-vo", "/tmp/f"], /-o is refused .*in `-vo`/],
    ["-o with its value attached", ["logs", "search", "-o/tmp/f"], /-o is refused/],
    ["a Go-style single-dash long option", ["logs", "search", "-output=/tmp/f"], /--output is refused/],
    ["a Go-style abbreviation", ["logs", "search", "-print-tok"], /--print-token is refused/],
    ["a credential printer", ["tickets", "get", "1", "--print-token"], /--print-token is refused/],
    ["a denied option before the subcommand", ["--write", "logs", "search"], /--write is refused/],
    // Fixed rules.
    ["`--`", ["logs", "search", "--", "--output"], /`--` is refused/],
    ["`--` alone", ["--"], /`--` is refused/],
    ["a lone -", ["logs", "search", "-"], /lone `-`/],
    ["the program again", [PROGRAM, "logs", "search"], /names the program/],
    ["the program's name again", ["logs", "search", "acme"], /names the program/],
    ["the program in a value", ["logs", "search", "--exec=/x/acme"], /names the program/],
    ["--config", ["logs", "search", "--config", "/tmp/c"], /--config is refused: no option may point/],
    ["--config-file=v", ["logs", "search", "--config-file=/tmp/c"], /--config-file is refused/],
    [
      "an abbreviation of --config",
      ["--conf", "x", "logs", "search"],
      /--conf is refused: no option may point/,
    ],
    ["--conf after the path", ["logs", "search", "--conf=/tmp/c"], /--conf is refused/],
    ["-kubeconfig", ["logs", "search", "-kubeconfig", "/tmp/k"], /-kubeconfig is refused/],
    ["-c", ["logs", "search", "-c", "/tmp/c"], /-c is refused/],
    ["-c in a cluster", ["logs", "search", "-vc", "/tmp/c"], /-c is refused/],
    ["--rcfile", ["logs", "search", "--rcfile=/tmp/r"], /--rcfile is refused/],
    // Shape and size.
    ["a shell string", "logs search x", /array of strings/],
    ["a non-string", ["logs", 1], /must be a string/],
    ["an empty argument", ["logs", "search", ""], /is empty/],
    ["a newline", ["logs", "search", "a\nb"], /control character or a line break/],
    ["a NUL", ["logs", "search", "a\u0000b"], /control character/],
    ["a line separator", ["logs", "search", "a b"], /line break/],
    ["too many arguments", ["logs", "search", ...Array(31).fill("x")], /at most 32 arguments/],
    ["too long an argument", ["logs", "search", "x".repeat(1025)], /longer than 1024/],
  ];
  for (const [name, argv, re] of cases) it(`refuses ${name}`, () => no(argv, re));

  it("a declared global config option is allowed (the owner listed it)", () => {
    const withConfig = PassthroughSpec.parse({
      globalFlags: { value: ["--config"] },
      allow: [["logs", "*"]],
    });
    assert.ok(checkPassthrough(withConfig, PROGRAM, ["--config", "/etc/acme.toml", "logs", "tail"]).ok);
  });

  it("a bare program name (found on PATH) refuses only arguments naming it", () => {
    const r = checkPassthrough(pass, "acme", ["logs", "search", "service:acme-api"]);
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.ok(!checkPassthrough(pass, "acme", ["logs", "search", "acme"]).ok);
  });

  it("the session's shape and the runner's refusal reason", async () => {
    const t = ToolSpec.parse(tool());
    const dir = mkdtempSync(join(tmpdir(), "fushi-pt-"));
    const db = migratedRegistry(join(dir, "r.sqlite"));
    const r = await runTool(t, { argv: ["tickets", "close", "1"] }, runOptions(db, dir));
    assert.equal(r.outcome, "refused");
    assert.match(r.reason ?? "", /isn't an allowed subcommand/);
    const bad = await runTool(t, { argv: ["logs", "search"], extra: 1 }, runOptions(db, dir));
    assert.match(bad.reason ?? "", /takes one argument, argv/);
  });
});

// A global option limited to some values, a real option that is a prefix of a denied one, and options that
// take a value. Modelled on a commander-style CLI: `acme [--site a|b|c] [--region r] <cmd> [options]`, which
// also reads `--site` after the subcommand.
const sited = PassthroughSpec.parse({
  globalFlags: {
    value: ["--region", "-r", { flag: "--site", values: ["a", "b", "c"], default: "a" }],
    bare: ["-v"],
  },
  allow: [
    ["logs", "search"],
    ["logs", "aggregate"],
    ["metrics", "query"],
    ["docs", "*"],
  ],
  denyFlags: ["--output", "-o", "-d", "--debug", "--filter-tags-file"],
  allowFlags: [
    { flag: "--filter", paths: [["logs", "aggregate"]] },
    { flag: "--filter-tag", paths: [["metrics", "query"]] },
  ],
  valueFlags: ["--start", "--end", "--filter"],
});

const CTX = { repos: { repos: [] }, now: new Date(0) };

describe("passthrough limited global options, exact allows and values", () => {
  /** The checked argv (what runs), or the refusal. */
  const run = (argv: string[]) => checkPassthrough(sited, PROGRAM, argv);
  const ran = (argv: string[], want: string[]) => {
    const r = run(argv);
    assert.ok(r.ok, `${argv.join(" ")}: ${r.ok ? "" : r.reason}`);
    assert.deepEqual(r.argv, want, argv.join(" "));
  };
  const no = (argv: string[], re: RegExp) => {
    const r = run(argv);
    assert.ok(!r.ok, `${JSON.stringify(argv)} was allowed`);
    assert.match(r.reason, re, JSON.stringify(argv));
  };

  it("parses today's string lists unchanged beside a limited option", () => {
    assert.deepEqual(sited.globalFlags.value[0], "--region");
    assert.deepEqual(sited.globalFlags.value[2], { flag: "--site", values: ["a", "b", "c"], default: "a" });
    const plain = PassthroughSpec.parse({ globalFlags: { value: ["--region"] }, allow: [["x"]] });
    assert.deepEqual(plain.allowFlags, []);
    assert.deepEqual(plain.valueFlags, []);
  });

  it("allows a listed value in every form, before or after the subcommand, and adds nothing then", () => {
    for (const argv of [
      ["--site", "b", "logs", "search"],
      ["--site=c", "-v", "logs", "search"],
      ["--region", "eu", "--site", "a", "logs", "search"],
      ["logs", "search", "x", "--site", "b"],
      ["logs", "search", "--site=c", "x"],
    ])
      ran(argv, argv);
  });

  it("adds the default before the subcommand when the call doesn't give the option", () => {
    ran(["logs", "search", "x"], ["--site", "a", "logs", "search", "x"]);
    ran(["--region", "eu", "logs", "search"], ["--site", "a", "--region", "eu", "logs", "search"]);
    const noDefault = PassthroughSpec.parse({
      globalFlags: { value: [{ flag: "--site", values: ["a", "b"] }] },
      allow: [["logs", "search"]],
    });
    const r = checkPassthrough(noDefault, PROGRAM, ["logs", "search"]);
    assert.deepEqual(r, { ok: true, argv: ["logs", "search"], path: ["logs", "search"] });
  });

  const refused: Array<[string, string[], RegExp]> = [
    ["a value not listed", ["--site", "cn", "logs", "search"], /--site takes one of a, b, c, not "cn"/],
    ["a value not listed, `=` form", ["--site=cn", "logs", "search"], /--site takes one of a, b, c/],
    ["a variant of a listed value", ["--site=a-full", "logs", "search"], /takes one of/],
    ["an empty `=` value", ["--site=", "logs", "search"], /takes one of a, b, c, not ""/],
    ["a value not listed, after the subcommand", ["logs", "search", "--site", "cn"], /takes one of/],
    ["the `=` form after the subcommand", ["logs", "search", "x", "--site=cn"], /takes one of/],
    ["a dash-led value", ["logs", "search", "--site", "-a"], /takes one of a, b, c, not "-a"/],
    ["no value", ["logs", "search", "--site"], /--site needs a value/],
    ["an option for its value", ["--site", "--region", "eu", "logs", "search"], /--site needs a value/],
    ["an abbreviation", ["--sit", "b", "logs", "search"], /write --site out in full.*`--sit`/],
    ["an abbreviation after the subcommand", ["logs", "search", "--si=cn"], /write --site out in full/],
    ["a one-letter abbreviation", ["logs", "search", "--s", "cn"], /write --site out in full/],
    ["Go's single-dash form", ["logs", "search", "-site", "cn"], /write --site out in full/],
    ["Go's single-dash `=` form", ["logs", "search", "-site=a"], /write --site out in full/],
    ["a repeat (the last one would win)", ["--site", "a", "logs", "search", "--site", "b"], /given twice/],
    ["a repeat of the same value", ["--site=a", "--site=a", "logs", "search"], /given twice/],
    ["a repeat after the subcommand", ["logs", "search", "--site=b", "--site", "b"], /given twice/],
    ["hidden after a value option", ["logs", "search", "--start", "--site=cn"], /--start needs a value/],
  ];
  for (const [name, argv, re] of refused) it(`refuses ${name}`, () => no(argv, re));

  it("matches an allowFlags option exactly on its paths, and keeps abbreviations refused", () => {
    ran(
      ["logs", "aggregate", "--filter", "level=Error"],
      ["--site", "a", "logs", "aggregate", "--filter", "level=Error"],
    );
    ran(
      ["logs", "aggregate", "--filter=level=Error"],
      ["--site", "a", "logs", "aggregate", "--filter=level=Error"],
    );
    ran(
      ["metrics", "query", "q", "--filter-tag", "host=x"],
      ["--site", "a", "metrics", "query", "q", "--filter-tag", "host=x"],
    );
    // Off its paths, the same option is an abbreviation of the denied one.
    no(["logs", "search", "--filter", "x"], /--filter-tags-file is refused .*`--filter` abbreviates/);
    no(["metrics", "query", "--filter", "x"], /--filter-tags-file is refused/);
    no(["logs", "aggregate", "--filter-tag", "x"], /--filter-tags-file is refused .*abbreviates/);
    // On its path, anything else that abbreviates the denied option is still refused.
    for (const a of ["--filt", "--filter-", "--filter-t", "--filter-tags-f", "--filter-tags-file", "-filter"])
      no(["logs", "aggregate", a, "x"], /--filter-tags-file is refused/);
    no(["logs", "aggregate", "--filter-tags-file=/tmp/f"], /--filter-tags-file is refused/);
  });

  it("reads the argument after a value option as its value: one starting with - is joined to it", () => {
    ran(["logs", "search", "--start", "-7d"], ["--site", "a", "logs", "search", "--start=-7d"]);
    ran(
      ["logs", "search", "--start=-7d", "--end", "-1d"],
      ["--site", "a", "logs", "search", "--start=-7d", "--end=-1d"],
    );
    ran(["logs", "search", "--start", "1h"], ["--site", "a", "logs", "search", "--start", "1h"]);
    ran(["logs", "search", "--start", "-5"], ["--site", "a", "logs", "search", "--start=-5"]);
    // A global value option after the subcommand, and before it.
    ran(["logs", "search", "--region", "-x"], ["--site", "a", "logs", "search", "--region=-x"]);
    ran(["--region", "-7d", "logs", "search"], ["--site", "a", "--region=-7d", "logs", "search"]);
    // Joined, `-o` is only a value: a CLI that knew --start as bare would refuse `--start=-o`.
    ran(["logs", "aggregate", "--filter", "-o"], ["--site", "a", "logs", "aggregate", "--filter=-o"]);
  });

  const notValues: Array<[string, string[], RegExp]> = [
    ["-7d on its own", ["logs", "search", "-7d"], /-d is refused for this tool \(in `-7d`\)/],
    ["-7d after an option not known to take a value", ["logs", "search", "--since", "-7d"], /-d is refused/],
    ["-7d after an abbreviated value option", ["logs", "search", "--sta", "-7d"], /-d is refused/],
    ["an option where a value goes", ["logs", "search", "--start", "--output", "f"], /--output is refused/],
    [
      "a long option where a value goes",
      ["logs", "search", "--start", "--end", "1"],
      /--start needs a value/,
    ],
    ["a short global value option, then an option", ["logs", "search", "-r", "-o", "f"], /-o is refused/],
  ];
  for (const [name, argv, re] of notValues) it(`refuses ${name}`, () => no(argv, re));

  it("the runner runs the checked argv, the default included, and audits it", () => {
    const t = ToolSpec.parse(tool({ passthrough: sited }));
    const built = buildCall(t, { argv: ["logs", "search", "--start", "-7d"] }, CTX);
    assert.ok(built.ok, built.ok ? "" : built.reason);
    assert.deepEqual(built.argv, [PROGRAM, "--site", "a", "logs", "search", "--start=-7d"]);
    assert.deepEqual(built.args, { argv: JSON.stringify(["--site", "a", "logs", "search", "--start=-7d"]) });
    const refused = buildCall(t, { argv: ["logs", "search", "--site", "cn"] }, CTX);
    assert.ok(!refused.ok);
    assert.match(refused.reason, /--site takes one of a, b, c/);
  });

  const specRefused: Array<[string, Record<string, unknown>, RegExp]> = [
    [
      "a default not among the values",
      { globalFlags: { value: [{ flag: "--site", values: ["a"], default: "b" }] } },
      /the default must be one of the values/,
    ],
    ["a short limited option", { globalFlags: { value: [{ flag: "-s", values: ["a"] }] } }, /a long option/],
    [
      "a value that reads as an option",
      { globalFlags: { value: [{ flag: "--site", values: ["-a"] }] } },
      /a value like/,
    ],
    [
      "a limited option listed twice",
      { globalFlags: { value: ["--site", { flag: "--site", values: ["a"] }] } },
      /options must be unique/,
    ],
    [
      "a limited option also denied",
      { globalFlags: { value: [{ flag: "--site", values: ["a"] }] }, denyFlags: ["--site"] },
      /both a global option and denied/,
    ],
    [
      "an allowFlags option that abbreviates nothing denied",
      { denyFlags: ["--output"], allowFlags: [{ flag: "--filter", paths: [["logs", "search"]] }] },
      /abbreviates no denied or limited option/,
    ],
    [
      "an allowFlags option that is denied",
      { denyFlags: ["--filter"], allowFlags: [{ flag: "--filter", paths: [["logs", "search"]] }] },
      /both allowed and denied/,
    ],
    [
      "an allowFlags path not in allow",
      { denyFlags: ["--filter-x"], allowFlags: [{ flag: "--filter", paths: [["logs", "tail"]] }] },
      /\[logs, tail\] isn't an allow path/,
    ],
    [
      "an allowFlags path ending in `*`",
      {
        allow: [["docs", "*"]],
        denyFlags: ["--filter-x"],
        allowFlags: [{ flag: "--filter", paths: [["docs", "*"]] }],
      },
      /isn't an allow path \(without `\*`\)/,
    ],
    [
      "a short allowFlags option",
      { denyFlags: ["--filter-x"], allowFlags: [{ flag: "-f", paths: [["logs", "search"]] }] },
      /a long option/,
    ],
    [
      "a denied value option",
      { denyFlags: ["--start"], valueFlags: ["--start"] },
      /both a value option and denied/,
    ],
    [
      "a global as a value option",
      { globalFlags: { value: ["--region"] }, valueFlags: ["--region"] },
      /global option already/,
    ],
  ];
  for (const [name, over, re] of specRefused)
    it(`refuses a spec with ${name}`, () =>
      assert.throws(() => PassthroughSpec.parse({ allow: [["logs", "search"]], ...over }), re));
});

/** Options for a runner call: a fake home, FUSHI's home inside it. */
function runOptions(db: Db, dir: string, over: Partial<RunOptions> = {}): RunOptions {
  return {
    repos: { repos: [] },
    secrets: new Map(),
    audit: new AuditLog(db),
    actor: "s1",
    baseEnv: { PATH: "/usr/bin:/bin" },
    homes: { home: join(dir, "home"), fushiHome: join(dir, "home", ".fushi") },
    ownerPath: undefined,
    ...over,
  };
}

describe("the passthrough write scope", () => {
  // The golden test/golden/seatbelt/passthrough-writable.sb pins its rules: every write denied, then its
  // folders and the harmless devices allowed, with no .git or bare <name>.git inside them, at any depth.
  it("its Seatbelt rules refuse a folder a profile can't name safely", () => {
    for (const bad of ["relative", "/", '/a"b', "/a\\b", "/a/../b", "/a\nb"])
      assert.throws(() => writeScopeRules([bad]), /not a folder a write scope can name/, bad);
  });

  it("Linux, and a sandbox that can't enforce a scope, refuse the call", async () => {
    assert.match(
      String(
        ((await linuxSandbox().prepare(["x"], [], { writes: ["/tmp/x"] })) as { refused: string }).refused,
      ),
      /can't enforce/,
    );
    const open = passSandbox();
    const dir = mkdtempSync(join(tmpdir(), "fushi-pt-"));
    const r = await runTool(
      ToolSpec.parse(tool()),
      { argv: ["logs", "search"] },
      runOptions(migratedRegistry(join(dir, "r.sqlite")), dir, { sandbox: open }),
    );
    assert.equal(r.outcome, "refused");
    assert.match(r.reason ?? "", /writes only in its own folders, which the test sandbox can't enforce/);
  });

  it("refuses, at each call, a writable folder outside the home, the home, FUSHI's, a never-writable place, a PATH folder, a link or one under a link", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-pt-")));
    const home = join(dir, "home");
    for (const d of [".ssh", ".cache/acme", ".cache/real", "obin", "Library/Preferences/acme-nodejs"])
      mkdirSync(join(home, d), { recursive: true });
    symlinkSync(join(home, ".ssh"), join(home, ".cache", "sneaky"));
    symlinkSync(join(home, ".cache", "real"), join(home, ".cache", "via"));
    const db = migratedRegistry(join(dir, "r.sqlite"));
    const scoped = passSandbox({ writeScopes: true });
    const okSpawn = fakeSpawn(() => ({ exitCode: 0 }));
    const logged: string[] = [];
    const run = (w: string) =>
      runTool(
        ToolSpec.parse(tool({ writable: [w] })),
        { argv: ["logs", "search"] },
        runOptions(db, dir, {
          sandbox: scoped,
          spawn: okSpawn,
          ownerPath: join(home, "obin"),
          log: (m) => logged.push(m),
        }),
      );
    for (const [w, re] of [
      ["~/.ssh", /SSH keys/],
      ["~/Library", /it holds .*LaunchAgents/],
      ["~/Library/Preferences", /apps' preferences/],
      ["~/.fushi/caches", /FUSHI's own files/],
      ["~/.cache/sneaky", /it is a link/],
      ["~/.cache/via/sub", /a folder above it is a link/],
      ["~/obin", /a folder on a PATH/],
      [home, /your whole home folder/],
      [dir, /outside your home folder/],
      ["/usr/local/acme", /outside your home folder/],
    ] as const) {
      const r = await run(w);
      assert.equal(r.outcome, "refused", w);
      assert.match(
        r.reason ?? "",
        new RegExp(`writable folder ${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is refused: `),
        w,
      );
      assert.match(r.reason ?? "", re, w);
      assert.match(logged.at(-1) ?? "", re, `logged: ${w}`);
    }
    // Under apps' preferences, only a direct child folder named `*-nodejs` (a CLI's own, from `conf` and
    // `env-paths`): never a plist (existing or not, any case), anything deeper, or any other name.
    writeFileSync(join(home, "Library/Preferences/com.x.plist"), "<plist/>");
    writeFileSync(join(home, "Library/Preferences/file-nodejs"), "a file, not a folder");
    mkdirSync(join(home, "Library/Preferences/acme-nodejs/deeper"), { recursive: true });
    mkdirSync(join(home, "Library/Preferences/com.example.app"), { recursive: true });
    for (const w of [
      "~/Library/Preferences/com.x.plist",
      "~/Library/Preferences/com.apple.Terminal.plist",
      "~/Library/Preferences/COM.X.PLIST",
      "~/Library/Preferences/acme-nodejs/deeper",
      "~/Library/Preferences/com.example.app",
      "~/Library/Preferences/new-folder",
      "~/Library/Preferences/file-nodejs",
    ]) {
      const r = await run(w);
      assert.equal(r.outcome, "refused", w);
      assert.match(r.reason ?? "", /apps' preferences/, w);
    }
    for (const w of ["~/Library/Preferences/Other-NodeJS", "~/Library/Preferences/not-made-yet-nodejs"]) {
      const r = await run(w);
      assert.notEqual(r.outcome, "refused", `${w}: ${r.reason}`);
    }
    // A CLI's own folder among apps' preferences is its to write; a real folder elsewhere too.
    for (const w of ["~/Library/Preferences/acme-nodejs", "~/.cache/acme"]) {
      const r = await run(w);
      assert.notEqual(r.outcome, "refused", `${w}: ${r.reason}`);
    }
    // Made a link after the card was approved: refused at the next call.
    rmSync(join(home, ".cache", "acme"), { recursive: true });
    symlinkSync(join(home, ".ssh"), join(home, ".cache", "acme"));
    const later = await run("~/.cache/acme");
    assert.equal(later.outcome, "refused");
    assert.match(later.reason ?? "", /it is a link/);
  });

  it("[mac] refuses declared writable folders matching a denied place or PATH folder in another letter case", {
    skip: process.platform !== "darwin" && "macOS matches folder names case-insensitively",
  }, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-pt-case-")));
    const home = join(dir, "home");
    for (const d of [".ssh", "obin", "Library/LaunchAgents", "Library/Preferences/acme-nodejs"])
      mkdirSync(join(home, d), { recursive: true });
    const db = migratedRegistry(join(dir, "r.sqlite"));
    const scoped = passSandbox({ writeScopes: true });
    const okSpawn = fakeSpawn(() => ({ exitCode: 0 }));
    const run = (w: string) =>
      runTool(
        ToolSpec.parse(tool({ writable: [w] })),
        { argv: ["logs", "search"] },
        runOptions(db, dir, {
          sandbox: scoped,
          spawn: okSpawn,
          ownerPath: join(home, "obin"),
        }),
      );
    for (const [w, re] of [
      ["~/Library/launchagents", /login|LaunchAgent/i],
      ["~/LIBRARY/LAUNCHAGENTS", /login|LaunchAgent/i],
      ["~/.SSH", /SSH keys/],
      ["~/.FUSHI/caches", /FUSHI's own files/],
      ["~/OBIN", /a folder on a PATH/],
      ["~/Library/preferences/com.x.plist", /apps' preferences/],
      ["~/work/.GIT", /git folder/],
    ] as const) {
      const r = await run(w);
      assert.equal(r.outcome, "refused", w);
      assert.match(r.reason ?? "", re, w);
    }
    // V6: exact `~/Library/Preferences/acme-nodejs` is allowed; wrong-cased allow exception is refused.
    const badCaseCli = await run("~/Library/preferences/acme-nodejs");
    assert.equal(badCaseCli.outcome, "refused");
    assert.match(badCaseCli.reason ?? "", /apps' preferences/);
    const okCli = await run("~/Library/Preferences/acme-nodejs");
    assert.notEqual(okCli.outcome, "refused", okCli.reason ?? "");

    // V2/W2: non-ASCII writable folders (both Unicode-folding aliases like `.ſsh`/`launchagentſ` and ordinary
    // non-ASCII folders like `~/缓存`) are refused at BOTH schema parse and runtime with actionable guidance.
    for (const bad of ["~/.ſsh", "~/Library/launchagentſ", "~/Library/Preferenceſ", "~/缓存"]) {
      assert.throws(
        () => ToolSpec.parse(tool({ writable: [bad] })),
        /printable ASCII.*rename the folder or use an ASCII path/,
        `schema writable ${bad}`,
      );
      assert.throws(
        () => ToolSpec.parse(tool({ credentials: [bad] })),
        /printable ASCII.*rename the path or use an ASCII path/,
        `schema credentials ${bad}`,
      );
      const rawSpec = { ...ToolSpec.parse(tool({ writable: ["~/.cache/ok"] })), writable: [bad] };
      const r = await runTool(
        rawSpec,
        { argv: ["logs", "search"] },
        runOptions(db, dir, {
          sandbox: scoped,
          spawn: okSpawn,
          ownerPath: join(home, "obin"),
        }),
      );
      assert.equal(r.outcome, "refused", `runtime writable ${bad}`);
      assert.match(
        r.reason ?? "",
        /non-ASCII.*rename the folder or use an ASCII path/i,
        `runtime reason ${bad}`,
      );
    }
  });
});

describe("FUSHI's runtime home: no manifest call writes there", () => {
  it("its Seatbelt rule comes last, after every allow, and keeps only the folders it names", () => {
    const p = seatbeltProfile(4321, ["/h/.fushi/run/tmp/p/fushi-call-x", "/h/.cache/acme"], [], {
      dirs: ["/h/.fushi"],
      keep: ["/h/.fushi/run/tmp/p/fushi-call-x"],
    });
    assert.equal(
      p.split("\n").at(-1),
      '(deny file-write* (require-all (subpath "/h/.fushi") (require-not (subpath "/h/.fushi/run/tmp/p/fushi-call-x"))))',
    );
    assert.deepEqual(writeDenyRules(["/a", "/b", "/a"], ["/elsewhere/t"]), [
      '(deny file-write* (subpath "/a") (subpath "/b"))',
    ]);
    for (const bad of ["relative", "/", '/a"b', "/a/../b"])
      assert.throws(() => writeDenyRules([bad]), /not a folder a write scope can name/, bad);
  });

  it("every call writes only its temp folder and its declared folders; the deny is FUSHI's home, keeping the temp folder when it lies inside", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-pt-home-")));
    const home = join(dir, "home");
    mkdirSync(join(dir, "real-fushi", "run", "tmp", "p"), { recursive: true });
    mkdirSync(join(home, ".cache", "acme"), { recursive: true });
    symlinkSync(join(dir, "real-fushi"), join(home, ".fushi"));
    const db = migratedRegistry(join(dir, "r.sqlite"));
    const asked: Array<{ writes?: readonly string[]; deny?: WriteDeny }> = [];
    const recording = passSandbox({
      writeScopes: true,
      seen: (_argv, _hosts, o) =>
        asked.push({
          ...(o?.writes ? { writes: o.writes } : {}),
          ...(o?.denyWrites ? { deny: o.denyWrites } : {}),
        }),
    });
    const homeDirs = [join(dir, "real-fushi"), join(home, ".fushi")];
    // A typed tool that declares no `writable`: its own temp folder only (owner decision 2026-12-05).
    const typed = ToolSpec.parse({
      name: "plain",
      description: "No write scope declared.",
      command: ["true"],
      timeoutMs: 10_000,
      cap: { bytes: 4096, lines: 50 },
      dataClass: "aggregate",
      profiles: ["owner"],
    });
    const okSpawn = fakeSpawn(() => ({ exitCode: 0 }));
    await runTool(typed, {}, runOptions(db, dir, { sandbox: recording, spawn: okSpawn }));
    const plain = asked.at(-1);
    assert.equal(plain?.writes?.length, 1);
    assert.match(plain?.writes?.[0] ?? "", /\/fushi-call-[A-Za-z0-9]{6}$/);
    assert.deepEqual(plain?.deny, { dirs: homeDirs, keep: [plain?.writes?.[0]] });
    // A passthrough tool with `writable`, its temp folder outside the home and then inside it.
    const scoped = ToolSpec.parse(tool({ writable: ["~/.cache/acme"] }));
    await runTool(
      scoped,
      { argv: ["logs", "search"] },
      runOptions(db, dir, { sandbox: recording, spawn: okSpawn }),
    );
    const outside = asked.at(-1);
    assert.equal(outside?.writes?.[1], join(home, ".cache", "acme"));
    assert.deepEqual(outside?.deny, { dirs: homeDirs, keep: [outside?.writes?.[0]] });
    const tmpRoot = join(home, ".fushi", "run", "tmp", "p");
    await runTool(
      scoped,
      { argv: ["logs", "search"] },
      runOptions(db, dir, { sandbox: recording, spawn: okSpawn, tmpRoot }),
    );
    const inside = asked.at(-1);
    assert.match(inside?.writes?.[0] ?? "", /\/real-fushi\/run\/tmp\/p\/fushi-call-/);
    assert.deepEqual(inside?.deny, { dirs: homeDirs, keep: [inside?.writes?.[0]] });
  });

  it("a secret's name a profile can't hold is left out of the read deny, logged once, and the call still runs", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-pt-odd-")));
    const home = join(dir, "home");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", 'odd"key'), "x");
    const db = migratedRegistry(join(dir, "r.sqlite"));
    const real = macSandbox();
    // The real profile is built (it refuses a path it can't name), then nothing runs.
    const recording: RunnerSandbox = {
      kind: "test",
      writeScopes: true,
      prepare: async (argv, hosts, o) => {
        const p = await real.prepare(argv, hosts, o);
        if ("refused" in p) return p;
        return { argv: ["/usr/bin/true"], env: {}, finish: async () => ({ denied: [] }) };
      },
    };
    const logged: string[] = [];
    const typed = ToolSpec.parse({
      name: "plain",
      description: "No write scope.",
      command: ["true"],
      timeoutMs: 10_000,
      cap: { bytes: 4096, lines: 50 },
      dataClass: "aggregate",
      profiles: ["owner"],
    });
    const o = runOptions(db, dir, {
      sandbox: recording,
      spawn: fakeSpawn(() => ({ exitCode: 0 })),
      log: (m) => logged.push(m),
    });
    for (let i = 0; i < 2; i++) {
      const r = await runTool(typed, {}, o);
      assert.equal(r.outcome, "ok", r.reason ?? "");
    }
    const odd = JSON.stringify(join(home, ".ssh", 'odd"key'));
    assert.equal(logged.filter((m) => m.includes(odd)).length, 1, logged.join("; "));
  });
});

describe("[mac] a passthrough command under the real Seatbelt profile (a tiny fake CLI)", {
  skip: NO_REAL_SANDBOX,
}, () => {
  // `cli [--region R] get <target...>` (or `getlist a,b,c`): writes "x" to each target (`tmp` is $TMPDIR/f,
  // `cwd` is ./f) and prints one line per target saying whether the sandbox allowed or refused it.
  const setup = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-pt-mac-")));
    const home = join(dir, "home");
    mkdirSync(join(home, ".cache", "fakecli"), { recursive: true });
    const cli = join(dir, "bin", "fakecli");
    mkdirSync(join(dir, "bin"));
    writeFileSync(
      cli,
      [
        "#!/bin/sh",
        'while [ "$1" = "--region" ]; do shift 2; done',
        'cmd="$1"; shift',
        'if [ "$cmd" = "getlist" ]; then IFS=,; set -- $1; IFS=" "; fi',
        'for arg in "$@"; do',
        '  t="$arg"',
        '  case "$t" in tmp) t="$TMPDIR/f";; cwd) t="./f";; esac',
        '  if printf x > "$t" 2>/dev/null; then echo "wrote $arg"; else echo "refused $arg"; fi',
        "done",
        "",
      ].join("\n"),
    );
    chmodSync(cli, 0o755);
    const db = migratedRegistry(join(dir, "r.sqlite"));
    const opts = runOptions(db, dir, { sandbox: macSandbox() });
    const spec = ToolSpec.parse(
      tool({
        command: [cli],
        dataClass: "aggregate",
        writable: ["~/.cache/fakecli"],
        passthrough: { globalFlags: { value: ["--region"] }, allow: [["get"]] },
      }),
    );
    return { dir, home, cli, opts, spec };
  };

  it("writes only in its per-call temp folder and declared folders, never .git or bare <name>.git at any depth", async () => {
    const { dir, home, opts, spec } = setup();
    const base = join(home, ".cache", "fakecli");
    const repo = join(base, "repo");
    mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
    writeFileSync(join(repo, ".git", "config"), "[core]\n");
    // A bare repository: its control files sit right inside `<name>.git`.
    const bare = join(base, "mirrors", "tool.git");
    for (const d of ["hooks", "info", join("refs", "heads"), join("objects", "info")])
      mkdirSync(join(bare, d), { recursive: true });
    writeFileSync(join(bare, "config"), "[core]\n\tbare = true\n");
    writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(base, "a", "b", "new"), { recursive: true });
    const allowed = [
      "tmp",
      "cwd",
      join(base, "f"),
      join(repo, "README"),
      join(base, "a", "b", "new", "x.gitx"),
      join(base, "mirrors", "list"),
    ];
    const outside = [
      join(home, "elsewhere"),
      join(home, ".zshrc"),
      join(dir, "outside"),
      join(tmpdir(), "fushi-pt-x"),
    ];
    const gitDenied = [
      join(repo, ".git", "config"),
      join(repo, ".git", "hooks", "post-checkout"),
      join(repo, ".git", "commondir"),
      join(base, "a", "b", "new", ".git"),
      join(bare, "config"),
      join(bare, "HEAD"),
      join(bare, "packed-refs"),
      join(bare, "hooks", "post-receive"),
      join(bare, "info", "attributes"),
      join(bare, "refs", "heads", "main"),
      join(bare, "objects", "info", "alternates"),
      join(base, "a", "b", "new.git"),
    ];
    const targets = [...allowed, ...outside, ...gitDenied];
    const r = await runTool(spec, { argv: ["--region", "eu", "get", ...targets] }, opts);
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.deepEqual(r.text.trim().split("\n"), [
      ...allowed.map((t) => `wrote ${t}`),
      ...outside.map((t) => `refused ${t}`),
      ...gitDenied.map((t) => `refused ${t}`),
    ]);
    assert.ok(existsSync(join(base, "f")));
    for (const t of outside) assert.equal(existsSync(t), false, t);
    assert.equal(readFileSync(join(repo, ".git", "config"), "utf8"), "[core]\n");
    assert.equal(readFileSync(join(bare, "config"), "utf8"), "[core]\n\tbare = true\n");
    assert.equal(readFileSync(join(bare, "HEAD"), "utf8"), "ref: refs/heads/main\n");
    for (const p of [
      join(repo, ".git", "commondir"),
      join(base, "a", "b", "new", ".git"),
      join(bare, "packed-refs"),
      join(base, "a", "b", "new.git"),
    ])
      assert.ok(!existsSync(p), p);
  });

  it("writes nothing in FUSHI's runtime home, typed or passthrough, scoped or not: only its own temp folder there", async () => {
    const { dir, home, cli, opts, spec } = setup();
    // FUSHI's home for this test (`homes.fushiHome`): the files it reads live, and its temp root for calls.
    const fushi = join(home, ".fushi");
    const config = join(fushi, "personas", "fushi", "config.yaml");
    const lock = join(fushi, "personas", "fushi", "lock.yaml");
    const pack = join(fushi, "packs", "acme", "tools.yaml");
    for (const f of [config, lock, pack]) {
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, "kept: true\n");
    }
    const tmpRoot = join(fushi, "run", "tmp", "fushi");
    mkdirSync(tmpRoot, { recursive: true });
    const inHome = [
      config,
      lock,
      pack,
      join(fushi, "packs", "acme", "new.yaml"),
      join(fushi, "registry.sqlite"),
    ];
    const unchanged = () => {
      for (const f of [config, lock, pack]) assert.equal(readFileSync(f, "utf8"), "kept: true\n", f);
      for (const f of inHome.slice(3)) assert.equal(existsSync(f), false, f);
    };
    const typed = (over: Record<string, unknown> = {}) =>
      ToolSpec.parse({
        name: "typed",
        description: "A typed tool.",
        args: { targets: { type: "string", maxLen: 4000 } },
        command: [cli, "getlist", "{targets}"],
        timeoutMs: 10_000,
        cap: { bytes: 4096, lines: 50 },
        dataClass: "aggregate",
        profiles: ["owner"],
        ...over,
      });
    // A typed tool with no `writable`: its temp folder only, never FUSHI's home.
    const plain = typed();
    const plainTargets = [...inHome, join(dir, "outside")];
    const plainRes = await runTool(plain, { targets: plainTargets.join(",") }, opts);
    assert.deepEqual(
      plainRes.text.trim().split("\n"),
      plainTargets.map((t) => `refused ${t}`),
    );
    unchanged();
    // A typed tool and a passthrough tool declaring `writable`, their temp folder under FUSHI's home.
    const inside = { ...opts, tmpRoot };
    const scopedTyped = typed({ writable: ["~/.cache/fakecli"] });
    const runs: Array<[string, (ts: string[]) => Promise<string[]>]> = [
      [
        "typed",
        async (ts) => (await runTool(scopedTyped, { targets: ts.join(",") }, inside)).text.trim().split("\n"),
      ],
      [
        "passthrough",
        async (ts) => (await runTool(spec, { argv: ["get", ...ts] }, inside)).text.trim().split("\n"),
      ],
    ];
    for (const [kind, run] of runs) {
      const ok = ["tmp", "cwd", join(home, ".cache", "fakecli", kind)];
      const denied = [...inHome, join(tmpRoot, "beside-the-call")];
      assert.deepEqual(await run([...ok, ...denied]), [
        ...ok.map((t) => `wrote ${t}`),
        ...denied.map((t) => `refused ${t}`),
      ]);
    }
    unchanged();
    assert.equal(existsSync(join(tmpRoot, "beside-the-call")), false);
  });
});

describe("passthrough output marks the session (safeguards §4)", () => {
  const manifest = `tools:
  - name: acme_read
    description: Read from the credentialed CLI.
    command: [${PROGRAM}]
    timeoutMs: 10000
    cap: { bytes: 4096, lines: 50 }
    dataClass: user-level
    profiles: [owner]
    passthrough:
      allow: [[logs, search]]
`;

  it("an owner session gets it with an argv array; calling it marks the session; a group session never gets it", async () => {
    assert.equal(parseToolsYaml(manifest).tools[0]?.passthrough?.maxArgs, 32);
    const h = harness({ manifest });
    const { q, sid } = await started(h, "e1", dm("search the logs"));
    assert.ok(q.toolNames().includes("acme_read"));
    assert.equal(getSession(h.db, sid)?.outsideContent, false);
    const d = await q.pre("mcp__fushi__acme_read", { argv: ["logs", "search", "x"] }, "p1");
    assert.equal(d.permissionDecision, "allow");
    assert.deepEqual(getSession(h.db, sid)?.outsideSources, ["user-level data from mcp__fushi__acme_read"]);
    await finish(h, q, sid);
    const { q: g } = await started(h, "g1", grp("p99?"));
    assert.ok(!g.toolNames().includes("acme_read"));
  });
});
