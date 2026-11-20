import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import fc from "fast-check";
import { RepoRegistry } from "../src/core/config/schema.ts";
import {
  type BuiltCall,
  buildCall,
  capOutput,
  ManifestError,
  parsePackYaml,
  parseToolsYaml,
  type Refusal,
  selectLines,
  ToolSpec,
  ToolsFile,
} from "../src/core/manifests/index.ts";

const repos = RepoRegistry.parse({
  repos: [
    {
      id: "mono",
      gitDir: "/Users/owner/src/mono/.git",
      defaultBranch: "master",
      worktreeDir: "/Users/owner/src/mono/.worktrees",
      allow: "code",
    },
  ],
});
const now = new Date("2026-11-11T10:00:00Z");
const ctx = { repos, now };
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** A minimal valid tool; tests override fields. */
const base = (over: Record<string, unknown> = {}) => ({
  name: "t",
  description: "test tool",
  args: { q: { type: "string", maxLen: 50 } },
  command: ["prog", "--query={q}"],
  timeoutMs: 1000,
  cap: { bytes: 1000, lines: 10 },
  dataClass: "aggregate",
  profiles: ["owner"],
  ...over,
});

const tool = (over: Record<string, unknown> = {}) => ToolSpec.parse(base(over));
const invalid = (over: Record<string, unknown>) => ToolSpec.safeParse(base(over)).success === false;
const ok = (r: BuiltCall | Refusal): BuiltCall => {
  if (!r.ok) assert.fail(`refused: ${r.reason}`);
  return r;
};
const refused = (r: BuiltCall | Refusal, match?: RegExp): string => {
  if (r.ok) assert.fail(`expected refusal, got argv ${JSON.stringify(r.argv)}`);
  if (match) assert.match(r.reason, match);
  return r.reason;
};

describe("manifest schema", () => {
  it("accepts a minimal tool and fills defaults", () => {
    const t = tool();
    assert.equal(t.risky, false);
    assert.equal(t.replay, "live");
    assert.equal(t.args.q?.optional, false);
  });

  it("parses pack.yaml and rejects extra or missing fields", () => {
    assert.equal(parsePackYaml("name: git\nversion: 0.1.0\ndescription: d\n").name, "git");
    assert.throws(() => parsePackYaml("name: git\nversion: 1\ndescription: d\n"), ManifestError);
    assert.throws(() => parsePackYaml("name: git\nversion: 0.1.0\n"), ManifestError);
    assert.throws(() => parsePackYaml("name: Git!\nversion: 0.1.0\ndescription: d\n"), ManifestError);
    assert.throws(
      () => parsePackYaml("name: git\nversion: 0.1.0\ndescription: d\nmanifests: []\n"),
      ManifestError,
    );
    assert.throws(() => parseToolsYaml("tools: ["), ManifestError);
  });

  const rejects: Array<[string, Record<string, unknown>]> = [
    ["unknown field", { shell: true }],
    ["bad tool name", { name: "Code-Search" }],
    ["shell program", { command: ["bash", "-c", "{q}"] }],
    ["shell by path", { command: ["/bin/sh", "-c", "{q}"] }],
    ["env wrapper", { command: ["env", "prog", "{q}"] }],
    ["placeholder as program", { command: ["{q}"] }],
    ["undeclared placeholder", { command: ["prog", "{q}", "{other}"] }],
    ["declared but unused argument", { args: { q: { type: "string", maxLen: 5 }, x: { type: "commit" } } }],
    ["literal after placeholder", { command: ["prog", "{q}.txt"] }],
    ["placeholder in the middle", { command: ["prog", "a{q}b"] }],
    [
      "adjacent placeholders",
      { args: { q: { type: "commit" }, r: { type: "string", maxLen: 5 } }, command: ["prog", "{q}{r}"] },
    ],
    [
      "free-form placeholder before another",
      {
        args: { q: { type: "string", maxLen: 5 }, r: { type: "string", maxLen: 5 } },
        command: ["prog", "{q}:{r}"],
      },
    ],
    ["unbalanced brace", { command: ["prog", "{q"] }],
    ["stray closing brace", { command: ["prog", "x}{q}"] }],
    ["bad placeholder name", { command: ["prog", "{q r}"] }],
    ["ago format on a string", { command: ["prog", "--since={q:ago}"] }],
    ["user-level tool for coding sessions", { dataClass: "user-level", profiles: ["owner", "coding"] }],
    ["unknown profile", { profiles: ["admin"] }],
    ["duplicate profile", { profiles: ["owner", "owner"] }],
    ["no profiles", { profiles: [] }],
    ["unknown data class", { dataClass: "secret" }],
    ["unknown replay mode", { replay: "record" }],
    ["timeout too long", { timeoutMs: 3_600_000 }],
    ["cap too large", { cap: { bytes: 10_000_000, lines: 10 } }],
    ["unknown arg type", { args: { q: { type: "path" } } }],
    ["int min above max", { args: { q: { type: "int", min: 5, max: 1 } } }],
    ["regex that doesn't compile", { args: { q: { type: "pattern", regex: "(", maxLen: 5 } } }],
    ["default on a required argument", { args: { q: { type: "string", maxLen: 5, default: "x" } } }],
    [
      "default that fails its own type",
      { args: { q: { type: "int", min: 1, max: 5, optional: true, default: 9 } } },
    ],
    ["bad duration max", { args: { q: { type: "duration", max: "forever" } } }],
    ["empty enum", { args: { q: { type: "enum", values: [] } } }],
    ["selectLines on a non-int", { selectLines: { from: "q" } }],
  ];
  for (const [name, over] of rejects) {
    it(`rejects: ${name}`, () => assert.ok(invalid(over)));
  }

  it("rejects duplicate tool names in one file", () => {
    assert.equal(ToolsFile.safeParse({ tools: [base(), base()] }).success, false);
  });

  it("allows a fixed-format placeholder before a free-form one", () => {
    tool({
      args: { r: { type: "repo" }, c: { type: "commit" }, p: { type: "string", maxLen: 10 } },
      command: ["git", "--git-dir={r}", "show", "{c}:{p}"],
    });
  });

  it("allows a separator-free pattern before another placeholder, and no other pattern", () => {
    const withPattern = (regex: string) =>
      ToolSpec.safeParse(
        base({
          args: {
            s: { type: "pattern", regex, maxLen: 80 },
            g: { type: "enum", values: ["_a", "_b"] },
          },
          command: ["prog", "--filters=x|literal_or({s})|false,{g}|wildcard|*|{g}"],
        }),
      ).success;
    for (const ok of [
      "(svc\\.data\\.keep|svc\\.im\\.[a-z0-9_]+)",
      "[a-z][a-z0-9_-]{0,30}",
      "(?:v[0-9]+)?\\d{2,}",
      "[A-Z.]+",
    ])
      assert.ok(withPattern(ok), ok);
    for (const bad of [
      ".+",
      "[^,]+",
      "[a-z|]+",
      "[.-z]+",
      "[0-z]+",
      "a\\sb",
      "a\\|b",
      "(?=a)a",
      "a,b",
      "a b",
      "[a-z",
    ])
      assert.ok(!withPattern(bad), bad);
  });
});

describe("guards", () => {
  const guarded = (command: string[], over: Record<string, unknown> = {}) =>
    base({
      args: {
        m: { type: "enum", values: ["rate", "lat", "cpu"], optional: true, default: "rate" },
        s: { type: "pattern", regex: "[a-z.]+", maxLen: 40 },
        f: { type: "string", maxLen: 40, optional: true },
      },
      command,
      ...over,
    });
  const g = (command: string[]) => ToolSpec.parse(guarded(command));
  const bad = (command: string[]) => ToolSpec.safeParse(guarded(command)).success === false;

  it("keeps a guarded element only for the listed values, the default included", () => {
    const t = g([
      "prog",
      "--metric={m}",
      "--f={f}",
      "{if:m=cpu}--raw",
      "{if:m=rate|lat}--filters=svc|{s}",
      "{if:m=cpu}--filters=sidecar|primary,svc|{s}",
    ]);
    assert.deepEqual(ok(buildCall(t, { s: "a.b" }, ctx)).argv, [
      "prog",
      "--metric=rate",
      "--filters=svc|a.b",
    ]);
    assert.deepEqual(ok(buildCall(t, { m: "cpu", s: "a.b" }, ctx)).argv, [
      "prog",
      "--metric=cpu",
      "--raw",
      "--filters=sidecar|primary,svc|a.b",
    ]);
  });

  it("drops a guarded element when its enum argument is absent, or one of its placeholders is", () => {
    const t = ToolSpec.parse(
      guarded(["prog", "--s={s}", "{if:m=lat}--tenant=rpc", "{if:m=rate}--q={f}"], {
        args: {
          m: { type: "enum", values: ["rate", "lat"], optional: true },
          s: { type: "pattern", regex: "[a-z.]+", maxLen: 40 },
          f: { type: "string", maxLen: 40, optional: true },
        },
      }),
    );
    assert.deepEqual(ok(buildCall(t, { s: "a" }, ctx)).argv, ["prog", "--s=a"]);
    assert.deepEqual(ok(buildCall(t, { s: "a", m: "rate" }, ctx)).argv, ["prog", "--s=a"]);
    assert.deepEqual(ok(buildCall(t, { s: "a", m: "rate", f: "x" }, ctx)).argv, ["prog", "--s=a", "--q=x"]);
  });

  it("refuses a value that would open the element as an option after a guard", () => {
    const t = g(["prog", "--s={s}", "{if:m=rate}{f}"]);
    refused(buildCall(t, { s: "a", f: "-rf" }, ctx), /must not start with "-"/);
    assert.deepEqual(ok(buildCall(t, { s: "a", f: "x" }, ctx)).argv, ["prog", "--s=a", "x"]);
  });

  it("an argument named only by a guard counts as used", () => {
    g(["prog", "--s={s}", "--f={f}", "{if:m=lat}--tenant=rpc"]);
  });

  const rejects: Array<[string, string[]]> = [
    ["a guard after literal text", ["prog", "--s={s}", "--f={f}", "x{if:m=rate}--raw"]],
    ["two guards", ["prog", "--s={s}", "--f={f}", "{if:m=rate}{if:m=lat}--raw"]],
    ["a guard that guards nothing", ["prog", "--s={s}", "--f={f}", "{if:m=rate}"]],
    ["a guard on a pattern argument", ["prog", "--s={s}", "--f={f}", "{if:s=a}--raw"]],
    ["a guard on an undeclared argument", ["prog", "--s={s}", "--f={f}", "{if:x=a}--raw"]],
    ["a guard value the enum doesn't hold", ["prog", "--s={s}", "--f={f}", "{if:m=rate|mem}--raw"]],
    ["a guard value twice", ["prog", "--s={s}", "--f={f}", "{if:m=rate|rate}--raw"]],
    ["an empty guard value", ["prog", "--s={s}", "--f={f}", "{if:m=rate|}--raw"]],
    ["a guard before a source path", ["python3", "{if:m=rate}{source:team}/a.py", "--s={s}", "--f={f}"]],
    ["a guarded program", ["{if:m=rate}prog", "--s={s}", "--f={f}"]],
  ];
  for (const [name, command] of rejects) {
    it(`rejects: ${name}`, () => assert.ok(bad(command)));
  }

  it("property: a guard keeps or drops whole elements, never changes one", () => {
    const t = g(["prog", "{if:m=lat|cpu}--tenant=x", "--f={f}", "{if:m=cpu}--filters=a|{s}"]);
    fc.assert(
      fc.property(
        fc.constantFrom("rate", "lat", "cpu"),
        fc.string({ minLength: 1, maxLength: 40 }),
        (m, f) => {
          const r = buildCall(t, { m, s: "a.b", f }, ctx);
          if (!r.ok) return true;
          const want = [
            "prog",
            ...(m !== "rate" ? ["--tenant=x"] : []),
            `--f=${f}`,
            ...(m === "cpu" ? ["--filters=a|a.b"] : []),
          ];
          return JSON.stringify(r.argv) === JSON.stringify(want);
        },
      ),
    );
  });
});

describe("argument types", () => {
  const one = (spec: Record<string, unknown>, element = "--v={v}") =>
    tool({ args: { v: spec }, command: ["prog", element] });
  const build = (spec: Record<string, unknown>, v: unknown, element?: string) =>
    buildCall(one(spec, element), v === undefined ? {} : { v }, ctx);

  it("enum", () => {
    const spec = { type: "enum", values: ["p50", "p99"] };
    assert.deepEqual(ok(build(spec, "p99")).argv, ["prog", "--v=p99"]);
    refused(build(spec, "p75"), /one of: p50, p99/);
    refused(build(spec, 1));
  });

  it("pattern is anchored and length-capped", () => {
    const spec = { type: "pattern", regex: "[a-z]+", maxLen: 5 };
    assert.deepEqual(ok(build(spec, "abc")).argv, ["prog", "--v=abc"]);
    refused(build(spec, "abc1"), /pattern/);
    refused(build(spec, "1abc"), /pattern/);
    refused(build(spec, "abcdef"), /longer than 5/);
    refused(build(spec, "ab\nc"), /single line/);
  });

  it("int", () => {
    const spec = { type: "int", min: 1, max: 10 };
    assert.deepEqual(ok(build(spec, 7)).argv, ["prog", "--v=7"]);
    refused(build(spec, 0), /between 1 and 10/);
    refused(build(spec, 11), /between 1 and 10/);
    refused(build(spec, 1.5), /whole number/);
    refused(build(spec, "7"), /whole number/);
  });

  it("duration renders seconds, or a timestamp with :ago", () => {
    const spec = { type: "duration", max: "24h" };
    assert.deepEqual(ok(build(spec, "90m")).argv, ["prog", "--v=5400"]);
    assert.deepEqual(ok(build(spec, "2h", "--since={v:ago}")).argv, ["prog", "--since=2026-11-11T08:00:00Z"]);
    refused(build(spec, "25h"), /at most 24h/);
    refused(build(spec, "1y"), /duration/);
    refused(build(spec, "-1h"), /duration/);
    refused(build(spec, 60), /duration/);
  });

  it("string", () => {
    const spec = { type: "string", maxLen: 10 };
    assert.deepEqual(ok(build(spec, "a b")).argv, ["prog", "--v=a b"]);
    refused(build(spec, ""), /empty/);
    refused(build(spec, "x".repeat(11)), /longer than 10/);
    refused(build(spec, "a\nb"), /single line/);
    refused(build(spec, "a\u2028b"), /single line/);
    refused(build(spec, "a\u0000b"), /control/);
    refused(build(spec, "a\u001bb"), /control/);
    const multi = { type: "string", maxLen: 10, noNewlines: false };
    assert.deepEqual(ok(build(multi, "a\nb")).argv, ["prog", "--v=a\nb"]);
    refused(build(multi, "a\u0000b"), /control/);
  });

  it("repo expands to the registered .git path", () => {
    const spec = { type: "repo" };
    assert.deepEqual(ok(build(spec, "mono", "--git-dir={v}")).argv, [
      "prog",
      "--git-dir=/Users/owner/src/mono/.git",
    ]);
    refused(build(spec, "other"), /registered repo id \(mono\)/);
    for (const traversal of ["../mono", "mono/../..", "/etc", "~", "../../.ssh", "mono/.git", ".", ".."]) {
      refused(build(spec, traversal), /registered repo id/);
    }
  });

  it("commit is 40 hex, normalised to lowercase", () => {
    const spec = { type: "commit" };
    assert.deepEqual(ok(build(spec, COMMIT.toUpperCase(), "{v}")).argv, ["prog", COMMIT]);
    for (const bad of ["HEAD", "master", COMMIT.slice(0, 7), `${COMMIT}0`, "g".repeat(40), `${COMMIT}^`]) {
      refused(build(spec, bad), /40-character/);
    }
  });

  it("unknown, missing and non-object arguments are refused with what to do", () => {
    const t = tool();
    refused(buildCall(t, { q: "x", extra: 1 }, ctx), /unknown argument "extra"; t takes q/);
    refused(buildCall(t, {}, ctx), /missing required argument "q"/);
    refused(buildCall(t, "q=x", ctx), /must be an object/);
    refused(buildCall(t, ["x"], ctx), /must be an object/);
    refused(buildCall(t, null, ctx), /must be an object/);
  });

  it("an absent optional argument drops its element, or takes its default", () => {
    const t = tool({
      args: {
        q: { type: "string", maxLen: 5 },
        n: { type: "int", min: 1, max: 9, optional: true },
        m: { type: "int", min: 1, max: 9, optional: true, default: 3 },
      },
      command: ["prog", "{q}", "-n{n}", "-m{m}"],
    });
    assert.deepEqual(ok(buildCall(t, { q: "a" }, ctx)).argv, ["prog", "a", "-m3"]);
    assert.deepEqual(ok(buildCall(t, { q: "a", n: 2, m: 4 }, ctx)).argv, ["prog", "a", "-n2", "-m4"]);
  });
});

describe("injection attempts", () => {
  const t = tool({ args: { q: { type: "string", maxLen: 200 } }, command: ["prog", "--", "{q}"] });
  const prefixed = tool({ args: { q: { type: "string", maxLen: 200 } }, command: ["prog", "-e{q}"] });

  for (const payload of [
    "; rm -rf ~",
    "$(rm -rf ~)",
    "`id`",
    "a && curl evil",
    "x | sh",
    "'\"; touch /tmp/p",
  ]) {
    it(`keeps ${JSON.stringify(payload)} inside one argv element`, () => {
      const argv = ok(buildCall(t, { q: payload }, ctx)).argv;
      assert.deepEqual(argv, ["prog", "--", payload]);
    });
  }

  it("refuses a value that would read as an option when it opens an element", () => {
    refused(buildCall(t, { q: "--output=/tmp/x" }, ctx), /must not start with "-"/);
    refused(buildCall(t, { q: "-rf" }, ctx), /must not start with "-"/);
  });

  it("accepts a leading dash after a declared prefix", () => {
    assert.deepEqual(ok(buildCall(prefixed, { q: "-foo" }, ctx)).argv, ["prog", "-e-foo"]);
  });

  it("refuses newlines that could start a second command in a log or shell", () => {
    refused(buildCall(t, { q: "a\nrm -rf ~" }, ctx), /single line/);
    refused(buildCall(t, { q: "a\r\nb" }, ctx), /single line/);
  });

  it("property: any accepted string lands verbatim in exactly one element", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 200 }), (s) => {
        const r = buildCall(t, { q: s }, ctx);
        if (!r.ok) return true;
        return r.argv.length === 3 && r.argv[2] === s;
      }),
    );
  });

  it("property: the argv length never depends on argument values", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 50 }), (s) => {
        const r = buildCall(prefixed, { q: s }, ctx);
        return !r.ok || r.argv.length === 2;
      }),
    );
  });
});

describe("git pack", () => {
  const pack = parsePackYaml(readFileSync(new URL("../packs/git/pack.yaml", import.meta.url), "utf8"));
  const file = parseToolsYaml(readFileSync(new URL("../packs/git/tools.yaml", import.meta.url), "utf8"));
  const byName = (n: string) => {
    const t = file.tools.find((x) => x.name === n);
    if (!t) assert.fail(`no tool ${n}`);
    return t;
  };

  it("parses and declares the four code tools", () => {
    assert.equal(pack.name, "git");
    assert.deepEqual(
      file.tools.map((t) => t.name),
      ["code_search", "code_read", "code_history", "code_head"],
    );
    for (const t of file.tools) {
      assert.equal(t.dataClass, "code");
      assert.equal(t.risky, false);
      assert.equal(t.command[0], "git");
      assert.ok(t.profiles.includes("group"));
    }
  });

  it("code_search builds git grep at the commit", () => {
    const call = ok(
      buildCall(
        byName("code_search"),
        { repo: "mono", commit: COMMIT, pattern: "retry(Count)?", path: "svc/*" },
        ctx,
      ),
    );
    assert.deepEqual(call.argv, [
      "git",
      "--git-dir=/Users/owner/src/mono/.git",
      "grep",
      "--no-color",
      "-n",
      "-I",
      "-E",
      "--max-count=50",
      "-eretry(Count)?",
      COMMIT,
      "--",
      "svc/*",
    ]);
    assert.equal(call.dataClass, "code");
    const noPath = ok(buildCall(byName("code_search"), { repo: "mono", commit: COMMIT, pattern: "x" }, ctx));
    assert.deepEqual(noPath.argv.slice(-2), [COMMIT, "--"]);
  });

  it("code_read builds git show commit:path with a line range", () => {
    const call = ok(
      buildCall(
        byName("code_read"),
        { repo: "mono", commit: COMMIT, path: "svc/retry.go", startLine: 10, endLine: 40 },
        ctx,
      ),
    );
    assert.deepEqual(call.argv, [
      "git",
      "--git-dir=/Users/owner/src/mono/.git",
      "show",
      "--no-textconv",
      `${COMMIT}:svc/retry.go`,
    ]);
    assert.deepEqual(call.lines, { from: 10, to: 40 });
    assert.deepEqual(
      ok(buildCall(byName("code_read"), { repo: "mono", commit: COMMIT, path: "a" }, ctx)).lines,
      {
        from: 1,
      },
    );
    refused(
      buildCall(
        byName("code_read"),
        { repo: "mono", commit: COMMIT, path: "a", startLine: 9, endLine: 3 },
        ctx,
      ),
      /must not be less than/,
    );
  });

  it("code_history builds git log since a time, without author names", () => {
    const call = ok(
      buildCall(byName("code_history"), { repo: "mono", commit: COMMIT, path: "svc", since: "7d" }, ctx),
    );
    assert.deepEqual(call.argv, [
      "git",
      "--git-dir=/Users/owner/src/mono/.git",
      "log",
      "--no-color",
      "--format=%H %cs %s",
      "--since=2026-11-04T10:00:00Z",
      "--max-count=50",
      COMMIT,
      "--",
      "svc",
    ]);
    refused(
      buildCall(byName("code_history"), { repo: "mono", commit: COMMIT, path: "svc", since: "2y" }, ctx),
    );
  });

  it("code_head (repo clones §2.3) lists a branch's fetched tip; it declares `fresh`, the others don't", () => {
    const call = ok(buildCall(byName("code_head"), { repo: "mono", branch: "release/*" }, ctx));
    assert.deepEqual(call.argv, [
      "git",
      "--git-dir=/Users/owner/src/mono/.git",
      "for-each-ref",
      "--format=%(objectname) %(refname:lstrip=3) %(committerdate:iso-strict)",
      "--count=50",
      "refs/remotes/origin/release/*",
    ]);
    for (const branch of ["../x", "-x", "/x", "a b", "a/../b"])
      refused(buildCall(byName("code_head"), { repo: "mono", branch }, ctx));
    assert.equal(byName("code_head").fresh, "10m");
    for (const n of ["code_search", "code_read", "code_history"]) assert.equal(byName(n).fresh, undefined);
    assert.throws(
      () =>
        parseToolsYaml(
          "tools:\n  - name: t\n    description: x\n    command: [git, log]\n    fresh: 10m\n    timeoutMs: 1000\n    cap: { bytes: 10, lines: 1 }\n    dataClass: code\n    profiles: [owner]\n",
        ),
      /needs a repo argument/,
    );
  });

  it("refuses path traversal, absolute paths, pathspec magic and options in paths", () => {
    for (const name of ["code_search", "code_read", "code_history"]) {
      const args = (path: string) =>
        name === "code_search"
          ? { repo: "mono", commit: COMMIT, pattern: "x", path }
          : { repo: "mono", commit: COMMIT, path };
      for (const path of [
        "../secrets",
        "a/../../b",
        "..",
        "/etc/passwd",
        ":(top)x",
        ":!x",
        "a b",
        "a\nb",
        "~/x",
      ]) {
        refused(buildCall(byName(name), args(path), ctx));
      }
      refused(buildCall(byName(name), args("--output=x"), ctx), /must not start with "-"|pattern/);
      ok(buildCall(byName(name), args("a/..b/c.go"), ctx));
    }
  });

  it("refuses a ref name in place of a commit", () => {
    refused(buildCall(byName("code_read"), { repo: "mono", commit: "HEAD", path: "a" }, ctx), /40-character/);
    refused(
      buildCall(byName("code_read"), { repo: "mono", commit: "--upload-pack=x", path: "a" }, ctx),
      /40-character/,
    );
  });
});

describe("output handling", () => {
  it("selectLines keeps a 1-based inclusive range", () => {
    assert.equal(selectLines("a\nb\nc\nd\n", { from: 2, to: 3 }), "b\nc\n");
    assert.equal(selectLines("a\nb\n", { from: 2 }), "b\n");
    assert.equal(selectLines("a\nb\n", { from: 5 }), "");
  });

  it("capOutput leaves short output alone", () => {
    assert.deepEqual(capOutput("a\nb\n", { bytes: 100, lines: 10 }), { text: "a\nb\n", truncated: false });
  });

  it("capOutput cuts at the line cap and notes it", () => {
    const r = capOutput("1\n2\n3\n4\n", { bytes: 100, lines: 2 });
    assert.equal(r.text, "1\n2\n");
    assert.equal(r.truncated, true);
    assert.match(r.note ?? "", /2 of 4 lines/);
  });

  it("capOutput cuts at the byte cap on a line boundary, never inside a character", () => {
    const r = capOutput("aaaa\nbbbb\ncccc\n", { bytes: 12, lines: 100 });
    assert.equal(r.text, "aaaa\nbbbb\n");
    assert.equal(r.truncated, true);
    const wide = capOutput("ééééé", { bytes: 5, lines: 100 });
    assert.equal(wide.text, "éé");
    assert.ok(Buffer.byteLength(wide.text) <= 5);
  });
});
