// A pack's fixed environment for a program (`pack.yaml` `programs.<program>.env`): non-secret values every
// tool of the pack that runs the program gets (matched by file name), folded into each such tool's manifest
// hash. Names are the program's own (its prefix), never a runtime's or a tool's namespace, a credential's
// shape, a basic or the proxy's; values are printable ASCII and never a secret; a name a tool also passes
// through, or tools spelling the program two ways, refuses the pack; a value the child's environment would
// drop refuses the call; the runner's own variables always win; the version probe runs without them.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import { manifestHash } from "../src/core/manifests/hash.ts";
import { buildCall, PackFile, runTool, ToolSpec } from "../src/core/manifests/index.ts";
import type { RunnerSandbox } from "../src/core/manifests/sandbox.ts";
import { programEnvNameProblem, programEnvPrefix } from "../src/core/manifests/schema.ts";
import { ToolFingerprints } from "../src/core/packs/index.ts";
import { loadPacks } from "../src/core/packs/load.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { fakeSpawn } from "./support/fake-spawn.ts";
import { HOMES } from "./support/homes.ts";
import { acmeFiles, BUNDLED, IDENTIFIERS, tempPacks, writePack } from "./support/packs.ts";
import { audits } from "./support/registry.ts";
import { passSandbox } from "./support/runner-sandbox.ts";

const head = "schemaVersion: 1\nname: acme\nversion: 2.3.0\ndescription: An in-house pack (test fixture).\n";
const reserved = new Set(Object.values(FUSHI_TOOLS).flat());

/** Loads the acme fixture pack (its acme_stats runs metrics-cli) from `files`. */
function loadFiles(files: Record<string, string>, secrets: string[] = []) {
  const home = tempPacks();
  writePack(home, "acme", files);
  return loadPacks({
    names: ["acme"],
    bundledDir: BUNDLED,
    homeDir: home,
    reservedTools: reserved,
    handles: new Set(),
    secrets,
    identifiers: IDENTIFIERS,
  });
}
/** The acme fixture pack with `packYaml` and, optionally, a top-level tools.yaml. */
function load(packYaml: string, toolsYaml?: string, secrets: string[] = []) {
  const files = acmeFiles();
  files["pack.yaml"] = packYaml;
  if (toolsYaml) files["tools.yaml"] = toolsYaml;
  return loadFiles(files, secrets);
}
/** The acme fixture pack whose acme_stats runs `program` instead of metrics-cli. */
function loadRunning(program: string, packYaml: string) {
  const files = acmeFiles();
  files["pack.yaml"] = packYaml;
  files["skills/metrics/tools.yaml"] = (files["skills/metrics/tools.yaml"] as string).replace(
    "command: [metrics-cli,",
    `command: [${program},`,
  );
  return loadFiles(files);
}
const refusal = (l: ReturnType<typeof loadPacks>) => l.refused[0]?.reason ?? "";

const toolYaml = (name: string, command: string[], env: string[] = []) =>
  [
    `  - name: ${name}`,
    "    description: Another tool.",
    `    command: ${JSON.stringify(command)}`,
    "    timeoutMs: 1000",
    "    cap: { bytes: 1000, lines: 10 }",
    "    dataClass: aggregate",
    "    profiles: [owner]",
    ...(env.length > 0 ? [`    env: ${JSON.stringify(env)}`] : []),
    "",
  ].join("\n");
const toolsYaml = (...t: string[]) => `tools:\n${t.join("")}`;

const policy =
  '[{"id":"reads","command":"query","action":"allow"},{"id":"rest","command":"*","action":"deny"}]';
/** pack.yaml with `programs.<program>.env` (metrics-cli by default). */
const withEnv = (env: Record<string, string>, program = "metrics-cli") =>
  `${head}programs:\n  ${JSON.stringify(program)}:\n    env:\n${Object.entries(env)
    .map(([k, v]) => `      ${k}: ${JSON.stringify(v)}`)
    .join("\n")}\n`;

describe("programs.<program>.env: names", () => {
  it("a name starts with the program's prefix: its file name, upper case, other characters as _", () => {
    assert.equal(programEnvPrefix("metrics-cli"), "METRICS_CLI_");
    assert.equal(programEnvPrefix("/usr/local/bin/Acme.Tool"), "ACME_TOOL_");
    assert.equal(programEnvNameProblem("metrics-cli", "METRICS_CLI_POLICY"), undefined);
    for (const name of [
      "METRICS_POLICY",
      "METRICS_CLI_",
      "PYTHONUSERBASE",
      "OPENSSL_CONF",
      "XDG_CONFIG_HOME",
      "GOFLAGS",
      "NPM_CONFIG_NODE_OPTIONS",
      "LOGNAME",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "SSLKEYLOGFILE",
    ])
      assert.match(programEnvNameProblem("metrics-cli", name) ?? "", /not the program's own variable/, name);
  });

  it("refuses every name of a runtime's or a tool's own namespace", () => {
    for (const program of [
      "node",
      "npm",
      "python3",
      "python3.12",
      "/usr/bin/python",
      "ruby",
      "gem",
      "bundle",
      "java",
      "perl",
      "go",
      "cargo",
      "rustup",
      "openssl",
      "curl",
      "git",
      "GIT",
    ]) {
      const prefix = programEnvPrefix(program);
      assert.match(
        programEnvNameProblem(program, `${prefix}ANYTHING`) ?? "",
        /a runtime's or a tool's own variables/,
        program,
      );
    }
    assert.match(refusal(loadRunning("node", withEnv({ NODE_OPTIONS: "x" }, "node"))), /own variables/);
  });

  it("a prefix that starts with a runtime's namespace is one too, version digits and all", () => {
    const cases: Array<[string, string]> = [
      ["git-config", "GIT_CONFIG_PARAMETERS"],
      ["/Library/Developer/CommandLineTools/usr/libexec/git-core/git-config", "GIT_CONFIG_PARAMETERS"],
      ["node-extra", "NODE_EXTRA_CA_CERTS"],
      ["ssl-cert", "SSL_CERT_FILE"],
      ["xdg-config", "XDG_CONFIG_HOME"],
      ["node22", "NODE22_X"],
      ["ruby3.2", "RUBY3_2_X"],
      ["php8.2", "PHP8_2_X"],
    ];
    for (const [program, name] of cases)
      assert.match(programEnvNameProblem(program, name) ?? "", /own variables/, program);
    for (const program of [
      "lua",
      "erl",
      "elixir",
      "iex",
      "php",
      "dotnet",
      "R",
      "Rscript",
      "julia",
      "deno",
      "bun",
      "uv",
      "pip",
      "yarn",
      "pnpm",
      "mvn",
      "gradle",
      "zsh",
    ])
      assert.match(
        programEnvNameProblem(program, `${programEnvPrefix(program)}X`) ?? "",
        /own variables/,
        program,
      );
    // A program whose name only begins with the same letters is its own.
    for (const program of ["gofmt", "ldap-cli", "shellcheck", "rg", "nodemon", "acme-cli"])
      assert.equal(programEnvNameProblem(program, `${programEnvPrefix(program)}MODE`), undefined, program);
  });

  it("refuses a program whose file name has no letter or digit", () => {
    assert.match(programEnvNameProblem("/usr/bin/", "_A") ?? "", /no letter or digit/);
  });

  const refused: Array<[string, string, RegExp]> = [
    ["bash", "BASH_ENV", /own variables/],
    ["http", "HTTP_PROXY", /sandbox sets it/],
    ["no", "NO_PROXY", /sandbox sets it/],
    ["metrics-cli", "METRICS_CLI_TOKEN", /like a credential/],
    ["metrics-cli", "METRICS_CLI_SECRET_ACCESS_KEY", /like a credential/],
    ["metrics-cli", "METRICS_CLI_API_KEY", /like a credential/],
    ["metrics-cli", "METRICS_CLI_PASSWORD", /like a credential/],
    ["metrics-cli", "METRICS_CLI_SESSION", /like a credential/],
    ["metrics-cli", "METRICS_CLI_COOKIE", /like a credential/],
    ["ssh", "SSH_AUTH_SOCK", /like a credential/],
    ["aws", "AWS_REGION", /like a credential/],
  ];
  for (const [program, name, re] of refused)
    it(`refuses ${name} for ${program}`, () => assert.match(programEnvNameProblem(program, name) ?? "", re));

  it("the pack format checks names against the program they're for", () => {
    assert.match(
      refusal(load(withEnv({ OTHER_CLI_MODE: "a" }))),
      /OTHER_CLI_MODE: not the program's own variable/,
    );
    assert.match(refusal(load(withEnv({ METRICS_CLI_TOKEN: "a" }))), /like a credential/);
    assert.deepEqual(load(withEnv({ METRICS_CLI_MODE: "a" })).refused, []);
  });
});

describe("programs.<program>.env: values", () => {
  const parse = (env: Record<string, unknown>) =>
    PackFile.safeParse({ name: "acme", version: "1.0.0", description: "d", programs: { cli: { env } } });

  it("printable ASCII only", () => {
    assert.equal(parse({ CLI_A: " ~azAZ09{}[]\"'\\" }).success, true);
    for (const bad of ["a\nb", "a\u0000b", "a\tb", "a\u0085b", "a​b", "a‮b", "café", "a\u007fb"])
      assert.equal(parse({ CLI_A: bad }).success, false, JSON.stringify(bad));
  });

  it("a number or a boolean must be quoted, and the error says so", () => {
    const r = parse({ CLI_ENABLED: true });
    assert.equal(r.success, false);
    assert.match(JSON.stringify(r.error?.issues), /quote numbers and booleans/);
    assert.equal(parse({ CLI_ENABLED: "true", CLI_LIMIT: "30" }).success, true);
  });

  it("refuses a lowercase name, too many, too long and too much", () => {
    assert.equal(parse({ cli_a: "a" }).success, false);
    assert.equal(parse({ CLI_A: "x".repeat(8192) }).success, true);
    assert.equal(parse({ CLI_A: "x".repeat(8193) }).success, false);
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`CLI_${i}`, "1"]));
    assert.equal(parse(many(16)).success, true);
    assert.equal(parse(many(17)).success, false);
    assert.equal(parse({ CLI_A: "x".repeat(8000), CLI_B: "x".repeat(8000) }).success, true);
    assert.equal(
      parse({ CLI_A: "x".repeat(8000), CLI_B: "x".repeat(8000), CLI_C: "x".repeat(500) }).success,
      false,
    );
  });

  it("the loader refuses a value that holds a loaded secret or looks like one", () => {
    assert.match(
      refusal(load(withEnv({ METRICS_CLI_NOTE: "x s3cret-value-123 y" }), undefined, ["s3cret-value-123"])),
      /programs\.metrics-cli\.env\.METRICS_CLI_NOTE: holds a FUSHI secret: a pack's files hold no secret/,
    );
    assert.match(refusal(load(withEnv({ METRICS_CLI_HEADER: "Bearer abcdef" }))), /bearer token/);
    assert.match(
      refusal(load(withEnv({ METRICS_CLI_URL: "https://user:pa55word@metrics.example/" }))),
      /credentials in a URL/,
    );
    assert.match(
      refusal(load(withEnv({ METRICS_CLI_ID: "q8Zr2Lx0Vb7Nc4Mk1Pw9Ts6Yh3Gd5Fa0Je" }))),
      /random token/,
    );
    assert.deepEqual(load(withEnv({ METRICS_CLI_POLICY: policy })).refused, []);
  });
});

describe("programs.<program>.env: the pack loader", () => {
  it("puts the values on every tool of the pack that runs the program, and only those", () => {
    const l = load(
      withEnv({ METRICS_CLI_POLICY_ENABLED: "true", METRICS_CLI_POLICY_RULES: policy }),
      toolsYaml(toolYaml("acme_other", ["other-cli", "list"])),
    );
    assert.deepEqual(l.refused, []);
    assert.deepEqual(l.tools.find((t) => t.name === "acme_stats")?.programEnv, {
      METRICS_CLI_POLICY_ENABLED: "true",
      METRICS_CLI_POLICY_RULES: policy,
    });
    assert.equal(l.tools.find((t) => t.name === "acme_other")?.programEnv, undefined);
  });

  it("matches the program by file name, case folded: an absolute path or another case gets the values", () => {
    const l = loadRunning("/usr/local/bin/Metrics-CLI", withEnv({ METRICS_CLI_MODE: "a" }));
    assert.deepEqual(l.refused, []);
    assert.deepEqual(l.tools.find((t) => t.name === "acme_stats")?.programEnv, { METRICS_CLI_MODE: "a" });
  });

  it("refuses tools that run the program under two spellings when it has env", () => {
    const l = load(
      withEnv({ METRICS_CLI_MODE: "a" }),
      toolsYaml(toolYaml("acme_abs", ["/usr/local/bin/metrics-cli", "list"])),
    );
    assert.match(
      refusal(l),
      /tools run metrics-cli as \/usr\/local\/bin\/metrics-cli, metrics-cli: spell it one way/,
    );
    // Without env, two spellings load as before.
    const plain = load(head, toolsYaml(toolYaml("acme_abs", ["/usr/local/bin/metrics-cli", "list"])));
    assert.deepEqual(plain.refused, []);
  });

  it("refuses two keys for one program that both set env", () => {
    const l = load(
      `${head}programs:\n  metrics-cli:\n    env: { METRICS_CLI_MODE: read-only }\n  /usr/local/bin/metrics-cli:\n    env: { METRICS_CLI_MODE: read-write }\n`,
    );
    assert.match(
      refusal(l),
      /programs\.metrics-cli and programs\.\/usr\/local\/bin\/metrics-cli both set env for metrics-cli: set it under one key/,
    );
  });

  it("a version setting still names the program as the tools spell it", () => {
    const l = loadRunning(
      "/usr/local/bin/metrics-cli",
      `${head}programs:\n  metrics-cli: { expect: ">=2" }\n`,
    );
    assert.match(refusal(l), /programs\.metrics-cli: no tool of this pack runs it/);
  });

  it("is part of the manifest hash: a value change re-pins; a tool without one keeps its hash", () => {
    const stats = (l: ReturnType<typeof loadPacks>) =>
      l.tools.find((t) => t.name === "acme_stats") as ToolSpec;
    const plain = stats(load(head));
    const a = stats(load(withEnv({ METRICS_CLI_MODE: "a" })));
    const b = stats(load(withEnv({ METRICS_CLI_MODE: "b" })));
    const versioned = stats(load(`${head}programs:\n  metrics-cli: { expect: ">=2" }\n`));
    assert.notEqual(manifestHash(a), manifestHash(plain));
    assert.notEqual(manifestHash(a), manifestHash(b));
    assert.equal(manifestHash(versioned), manifestHash(plain), "a program entry without env changes no hash");
  });

  it("refuses a name a tool of the program also passes from fushid's environment", () => {
    const l = load(
      withEnv({ METRICS_CLI_MODE: "a" }),
      toolsYaml(toolYaml("acme_passes", ["metrics-cli", "list"], ["METRICS_CLI_MODE"])),
    );
    assert.match(
      refusal(l),
      /programs\.metrics-cli\.env sets METRICS_CLI_MODE, which tool acme_passes also passes from fushid's environment/,
    );
    const fine = load(
      withEnv({ METRICS_CLI_MODE: "a" }),
      toolsYaml(toolYaml("acme_other", ["other-cli"], ["METRICS_CLI_MODE"])),
    );
    assert.deepEqual(fine.refused, []);
  });

  it("an entry with only env is enough; an empty env is not", () => {
    assert.deepEqual(load(withEnv({ METRICS_CLI_MODE: "a" })).refused, []);
    assert.match(
      refusal(load(`${head}programs:\n  metrics-cli: { env: {} }\n`)),
      /set at least one of versionArgs, versionPattern, expect, env/,
    );
  });

  it("tools.yaml can't set a tool's programEnv itself", () => {
    const r = ToolSpec.safeParse({
      name: "t",
      description: "d",
      command: ["metrics-cli"],
      timeoutMs: 1000,
      cap: { bytes: 10, lines: 1 },
      dataClass: "aggregate",
      profiles: ["owner"],
      programEnv: { METRICS_CLI_MODE: "a" },
    });
    assert.equal(r.success, false);
  });
});

describe("programs.<program>.env: calls and the probe", () => {
  const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-progenv-")), "registry", "fushi.sqlite"));
  /** Runs the command as it is; `env` stands for what a real sandbox sets (its proxy variables). */
  const sandbox = (env: Record<string, string> = {}) => passSandbox({ env });
  const envSpawn = fakeSpawn(({ env }) => ({ stdout: JSON.stringify(env) }));
  const opts = (s: RunnerSandbox, spawn = envSpawn) => ({
    repos: { repos: [] },
    secrets: new Map([["ACME_BOT_SECRET", "s3cret-value-123"]]),
    homes: HOMES,
    ownerPath: undefined,
    audit: new AuditLog(db, { secretValues: () => [] }),
    actor: "session:t",
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() },
    sandbox: s,
    spawn,
  });
  const lastAudit = () => {
    const row = audits(db, "tool.call", "decision", "reason", "refs").at(-1);
    assert.ok(row);
    return { ...row, refs: JSON.parse(row.refs) as Record<string, unknown> };
  };
  const printEnv = ["fake-print-env"];
  /** A spec as the loader leaves it, values and all (the loader's checks don't apply to a hand-built one). */
  const tool = (programEnv?: Record<string, string>, command = printEnv): ToolSpec => ({
    ...ToolSpec.parse({
      name: "acme_env",
      description: "Prints its environment.",
      command,
      timeoutMs: 10_000,
      cap: { bytes: 65_536, lines: 100 },
      dataClass: "aggregate",
      profiles: ["owner"],
    }),
    ...(programEnv ? { programEnv } : {}),
  });

  it("the call carries the values; the child gets them on top of the basics", async () => {
    const t = tool({ METRICS_CLI_POLICY_ENABLED: "true", METRICS_CLI_POLICY_RULES: policy });
    const built = buildCall(t, {}, { repos: { repos: [] }, now: new Date() });
    assert.ok(built.ok);
    assert.deepEqual(built.setEnv, { METRICS_CLI_POLICY_ENABLED: "true", METRICS_CLI_POLICY_RULES: policy });
    const r = await runTool(t, {}, opts(sandbox()));
    assert.equal(r.outcome, "ok", r.reason ?? "");
    const env = JSON.parse(r.text) as Record<string, string>;
    assert.equal(env.METRICS_CLI_POLICY_ENABLED, "true");
    assert.equal(env.METRICS_CLI_POLICY_RULES, policy);
    assert.ok(!r.text.includes("s3cret-value-123"));
  });

  it("a tool without values gets none", () => {
    const built = buildCall(tool(), {}, { repos: { repos: [] }, now: new Date() });
    assert.ok(built.ok);
    assert.equal(built.setEnv, undefined);
  });

  it("the runner's own variables win, and the audit row names only what the pack set", async () => {
    const r = await runTool(
      tool({ HTTPS_PROXY: "http://elsewhere.example:1", METRICS_CLI_MODE: "fixed" }),
      {},
      opts(sandbox({ HTTPS_PROXY: "http://127.0.0.1:9" })),
    );
    const env = JSON.parse(r.text) as Record<string, string>;
    assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:9");
    assert.equal(env.METRICS_CLI_MODE, "fixed");
    assert.deepEqual(lastAudit().refs.setEnv, ["METRICS_CLI_MODE"]);
  });

  it("a value the child's environment would drop refuses the call before it starts, audited", async () => {
    let spawned = 0;
    const countSpawn = fakeSpawn(({ env }) => {
      spawned++;
      return { stdout: JSON.stringify(env) };
    });
    const r = await runTool(
      tool({ METRICS_CLI_NOTE: "x s3cret-value-123 y", METRICS_CLI_MODE: "a" }),
      {},
      opts(sandbox(), countSpawn),
    );
    assert.equal(r.outcome, "refused");
    assert.match(
      r.reason ?? "",
      /fixed METRICS_CLI_NOTE \(holds a loaded secret\) would be dropped, so it doesn't run without it/,
    );
    assert.ok(!r.reason?.includes("s3cret-value-123"));
    const row = lastAudit();
    assert.equal(row.decision, "refused");
    assert.equal(row.refs.setEnv, undefined);
    assert.equal(spawned, 0, "the command never started");
    // A name that is a loaded secret's is dropped too.
    const named = await runTool(tool({ ACME_BOT_SECRET: "fine" }), {}, opts(sandbox(), countSpawn));
    assert.equal(named.outcome, "refused");
    assert.match(named.reason ?? "", /ACME_BOT_SECRET \(a loaded secret's name\) would be dropped/);
    assert.equal(spawned, 0);
  });

  it("the audit row names the fixed variables, never their values", async () => {
    await runTool(tool({ METRICS_CLI_POLICY_RULES: policy }), {}, opts(sandbox()));
    const row = lastAudit();
    assert.deepEqual(row.refs.setEnv, ["METRICS_CLI_POLICY_RULES"]);
    assert.ok(!JSON.stringify(row).includes('"action"'));
  });

  it("the version probe runs without the pack's values", async () => {
    const root = mkdtempSync(join(tmpdir(), "fushi-progenv-probe-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    const cli = join(bin, "metrics-cli");
    writeFileSync(cli, '#!/bin/sh\necho "metrics-cli version 1.2.$METRICS_CLI_SEEN"\n');
    chmodSync(cli, 0o755);
    const fp = new ToolFingerprints({
      db: openRegistry(join(root, "registry", "fushi.sqlite")),
      homes: HOMES,
      ownerPath: () => undefined,
      audit: { write: () => {} },
      notify: () => {},
      path: () => `${bin}:/usr/bin:/bin`,
      sandbox: sandbox(),
      spawn: fakeSpawn(({ env }) => ({
        stdout: `metrics-cli version 1.2.${env.METRICS_CLI_SEEN ?? ""}\n`,
      })),
    });
    const t = [{ ...tool({ METRICS_CLI_SEEN: "9" }), command: ["metrics-cli", "query"] }];
    const check = await fp.check({
      tools: t,
      programs: [{ pack: "acme", program: "metrics-cli", env: { METRICS_CLI_SEEN: "9" } }],
    });
    assert.equal(check.programs[0]?.version, "1.2", check.programs[0]?.versionError ?? "");
  });
});
