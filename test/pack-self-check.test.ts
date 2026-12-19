// A pack's self-check (owner decision 2026-12-18): pack.yaml's `selfCheck`, a command fushid runs on every
// candidate version of the pack before its install or change card, for files that must agree in a way the
// pack format can't see (a tool's allowed commands and the CLI's own command policy). It runs in a read-only
// copy of the candidate, with no network, no credentials and no Keychain, writing only its own temp folder; a
// failure refuses the version with no card, the session hears how it failed, the owner's notice quotes the
// start of what it printed. A pack without one plans exactly as before.
import assert from "node:assert/strict";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AuditEntry } from "../src/core/audit/index.ts";
import { ManifestError, parsePackFile } from "../src/core/manifests/schema.ts";
import {
  asPackRequest,
  DETAIL_TO_OWNER,
  SELF_CHECK_AUDIT_KIND,
  type SelfCheckRun,
  type SelfCheckRunner,
  selfCheckRunner,
} from "../src/core/packs/install.ts";
import { loadPacks } from "../src/core/packs/load.ts";
import { refusalNotice } from "../src/core/packs/refusal-notice.ts";
import {
  acmeFiles,
  BUNDLED,
  change,
  IDENTIFIERS,
  packRequestsWorld,
  RESERVED,
  tempPacks,
  writePack,
} from "./support/packs.ts";
import { passSandbox } from "./support/runner-sandbox.ts";
import { NO_LOOPBACK, NO_REAL_SANDBOX } from "./support/sandbox.ts";

const META = "schemaVersion: 1\nname: acme\nversion: 2.3.0\ndescription: An in-house pack (test fixture).\n";
const install = { action: "install" as const, pack: "acme" };
const CHECK = "checks/lists.mjs";

/** acme with `selfCheck` (a YAML line) in its pack.yaml and the script it runs. */
function withCheck(selfCheck = `selfCheck: { command: [node, ${CHECK}] }`, script = "process.exit(0);\n") {
  const f = acmeFiles();
  f["pack.yaml"] = `${f["pack.yaml"]}${selfCheck}\n`;
  f[CHECK] = script;
  return f;
}

/** A runner that answers `answer`, keeping each call and what it saw in its folder. */
function fakeRunner(answer: SelfCheckRun = { exitCode: 0, timedOut: false, stdout: "", stderr: "" }) {
  const calls: Array<{
    argv: string[];
    cwd: string;
    timeoutMs: number;
    set?: Readonly<Record<string, string>>;
    packYaml: string;
    tools: string;
    writable: boolean;
  }> = [];
  const run: SelfCheckRunner = async (argv, o) => {
    let writable = true;
    try {
      accessSync(o.cwd, constants.W_OK);
    } catch {
      writable = false;
    }
    calls.push({
      argv: [...argv],
      ...o,
      packYaml: readFileSync(join(o.cwd, "pack.yaml"), "utf8"),
      tools: readFileSync(join(o.cwd, "skills/metrics/tools.yaml"), "utf8"),
      writable,
    });
    return answer;
  };
  return { run, calls };
}

/** A pack-request world over `source` (installed: acme as it is), its audit rows kept. */
function world(o: {
  source: Record<string, string>;
  installed?: Record<string, string> | null;
  run?: SelfCheckRunner;
  secrets?: string[];
}) {
  const rows: AuditEntry[] = [];
  const w = packRequestsWorld({
    prefix: "fushi-selfcheck-",
    source: o.source,
    installed: o.installed === undefined ? acmeFiles() : o.installed,
    options: {
      ...(o.run ? { selfCheck: o.run } : {}),
      audit: { write: (e) => rows.push(e) },
      ...(o.secrets ? { secrets: () => o.secrets ?? [] } : {}),
    },
  });
  return Object.assign(w, { rows });
}

describe("pack.yaml selfCheck: the format", () => {
  it("takes a command and a time limit: 30 s by default, at most 120 s", () => {
    assert.deepEqual(
      parsePackFile(`${META}selfCheck: { command: [python3, -I, checks/lists.py] }\n`).pack.selfCheck,
      {
        command: ["python3", "-I", "checks/lists.py"],
        timeoutMs: 30_000,
      },
    );
    assert.equal(
      parsePackFile(`${META}selfCheck: { command: [/usr/bin/python3, checks/lists.py], timeoutMs: 120000 }\n`)
        .pack.selfCheck?.timeoutMs,
      120_000,
    );
    assert.equal(parsePackFile(META).pack.selfCheck, undefined);
  });

  it("refuses bad values", () => {
    const bad: Array<[string, RegExp]> = [
      ["selfCheck: { command: [] }", /selfCheck\.command/],
      ["selfCheck: { command: [python3, x.py], timeoutMs: 120001 }", /selfCheck\.timeoutMs/],
      ["selfCheck: { command: [python3, x.py], timeoutMs: 999 }", /selfCheck\.timeoutMs/],
      ["selfCheck: { command: [python3, x.py], timeoutMs: 1500.5 }", /selfCheck\.timeoutMs/],
      ["selfCheck: { command: [checks/run.sh] }", /command\[0\] is a program on PATH or an absolute path/],
      ["selfCheck: { command: [./run] }", /command\[0\] is a program on PATH or an absolute path/],
      ["selfCheck: { command: [sh, -c, 'true'] }", /program "sh" is not allowed \(no shells\)/],
      ["selfCheck: { command: [bash, x.sh] }", /no shells/],
      ["selfCheck: { command: [env, python3, x.py] }", /no shells/],
      ["selfCheck: { command: [git, status] }", /a self-check doesn't run git/],
      ["selfCheck: { command: [python3, '{pack}/x.py'] }", /no placeholders/],
      ["selfCheck: { command: [python3, /etc/x.py] }", /relative to the pack's folder/],
      ["selfCheck: { command: [python3, ~/x.py] }", /relative to the pack's folder/],
      ["selfCheck: { command: [python3, --config=/etc/x] }", /relative to the pack's folder/],
      ["selfCheck: { command: [python3, ../x.py] }", /stays inside the pack's folder/],
      ["selfCheck: { command: [python3, checks/../../x.py] }", /stays inside the pack's folder/],
      ['selfCheck: { command: [python3, "x\\u0007.py"] }', /no control characters/],
      ["selfCheck: { command: [python3, x.py], hosts: [example.com] }", /Unrecognized key/],
      ["selfCheck: [python3, x.py]", /selfCheck/],
    ];
    for (const [yaml, why] of bad)
      assert.throws(
        () => parsePackFile(`${META}${yaml}\n`),
        (e: unknown) => e instanceof ManifestError && why.test(e.message),
        yaml,
      );
  });

  it("the loader refuses a self-check that runs a program from inside a pack", () => {
    const home = tempPacks();
    const files = acmeFiles();
    files["pack.yaml"] = `${files["pack.yaml"]}selfCheck: { command: ['${home}/acme/checks/run'] }\n`;
    files["checks/run"] = "#!/usr/bin/env node\n";
    writePack(home, "acme", files);
    const load = loadPacks({
      names: ["git", "knowledge", "acme"],
      bundledDir: BUNDLED,
      homeDir: home,
      reservedTools: RESERVED,
      handles: new Set(),
      secrets: [],
      identifiers: IDENTIFIERS,
    });
    const refused = load.refused.find((r) => r.name === "acme");
    assert.equal(refused?.fault, "pack-self-check");
    // A pack whose check runs an interpreter on a script in it loads, with its check.
    writePack(home, "acme", withCheck());
    const ok = loadPacks({
      names: ["git", "knowledge", "acme"],
      bundledDir: BUNDLED,
      homeDir: home,
      reservedTools: RESERVED,
      handles: new Set(),
      secrets: [],
      identifiers: IDENTIFIERS,
    });
    assert.deepEqual(ok.packs.find((x) => x.name === "acme")?.selfCheck, {
      command: ["node", CHECK],
      timeoutMs: 30_000,
    });
  });

  it("a session's change can't set or unset it: it is the owner's guard on every version", () => {
    for (const op of [
      { op: "unset", file: "pack.yaml", path: ["selfCheck"] },
      { op: "set", file: "pack.yaml", path: ["selfCheck", "command"], value: ["true"] },
    ]) {
      const r = asPackRequest({ action: "change", pack: "acme", ops: [op] });
      assert.ok("refused" in r, JSON.stringify(op));
      assert.match(r.refused, /pack\.yaml's `selfCheck` isn't changed this way \(the pack's own check/);
    }
  });
});

describe("pack requests: a pack's self-check runs on every candidate before its card", () => {
  it("passes: the card goes through and says so; it ran once, in a read-only copy of the candidate", async () => {
    const r = fakeRunner();
    const source = withCheck();
    const w = world({ source, run: r.run });
    const p = await w.requests.plan(install);
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.equal(r.calls.length, 1);
    const c = r.calls[0] as (typeof r.calls)[number];
    assert.deepEqual(c.argv, ["node", CHECK]);
    assert.equal(c.timeoutMs, 30_000);
    assert.equal(c.packYaml, source["pack.yaml"]);
    assert.equal(c.writable, false, "the copy is read-only");
    assert.ok(
      !c.cwd.startsWith(w.sourceDir) && !c.cwd.startsWith(w.packsDir),
      "a copy, not the source or the packs",
    );
    assert.equal(existsSync(c.cwd), false, "the copy is removed after the run");
    assert.match(
      p.plan.shown.detail,
      /^Its self-check passed on this version: `node checks\/lists\.mjs` \(pack\.yaml `selfCheck`\)\.$/m,
    );
    assert.match(
      p.plan.shown.detail,
      /^\+ pack\.yaml\.selfCheck: \{"command":\["node","checks\/lists\.mjs"\],"timeoutMs":30000\}$/m,
    );
    assert.deepEqual(
      w.rows.map((x) => [
        x.kind,
        x.decision,
        x.refs?.pack,
        x.refs?.version,
        x.refs?.action,
        x.refs?.exitCode,
      ]),
      [[SELF_CHECK_AUDIT_KIND, "passed", "acme", "2.3.0", "install", 0]],
    );
    assert.deepEqual(w.told, []);
  });

  it("fails: refused with no card; the session hears how and its first lines, hidden; the owner gets them, redacted", async () => {
    const lines = Array.from({ length: 25 }, (_, i) => `missing allow rule: logs search${i}`);
    const r = fakeRunner({
      exitCode: 1,
      timedOut: false,
      stdout: "checked 2 lists\n",
      stderr: `${lines.join("\n")}\nleaked tok-live-7f3a9c2e\n`,
    });
    const w = world({ source: withCheck(), run: r.run, secrets: ["tok-live-7f3a9c2e"] });
    const p = await w.requests.plan(install);
    assert.ok(!p.ok);
    assert.ok(
      p.reason.startsWith(
        `the pack's own self-check (pack.yaml \`selfCheck\`) fails on this version: it exited 1. ${DETAIL_TO_OWNER}\n\nWhat the self-check printed (its first 20 lines, at most 2048 characters;`,
      ),
      p.reason,
    );
    assert.equal(w.told.length, 1);
    const d = w.told[0]?.detail ?? "";
    assert.match(d, /^the pack's self-check `node checks\/lists\.mjs` exited 1 on version 2\.3\.0;/);
    assert.match(d, /^stderr:$/m);
    assert.match(d, /^missing allow rule: logs search0$/m);
    assert.match(d, /^missing allow rule: logs search18$/m);
    // Its first 20 lines: the label and 19 of stderr's.
    assert.doesNotMatch(d, /logs search19|checked 2 lists/);
    // The owner's notice quotes it, fenced; since 2026-12-19 the session's reason does too, the same first
    // lines, with FUSHI's secrets written <hidden>.
    assert.match(
      refusalNotice(w.told[0] as NonNullable<(typeof w.told)[0]>),
      /```\n.*\nstderr:\nmissing allow rule: logs search0\n/s,
    );
    assert.match(p.reason, /\nstderr:\nmissing allow rule: logs search0\n/);
    assert.match(p.reason, /^missing allow rule: logs search18$/m);
    assert.doesNotMatch(p.reason, /logs search19|checked 2 lists|tok-live-7f3a9c2e/);
    assert.deepEqual(
      w.rows.map((x) => [x.kind, x.decision, x.reason, x.refs?.exitCode, x.refs?.timedOut]),
      [[SELF_CHECK_AUDIT_KIND, "failed", "exited 1", 1, false]],
    );
  });

  it("a secret in what it printed is hidden from the owner's notice", async () => {
    const r = fakeRunner({
      exitCode: 2,
      timedOut: false,
      stdout: "",
      stderr: "token tok-live-7f3a9c2e rejected\nAuthorization: Bearer abcdefgh12345678\n",
    });
    const w = world({ source: withCheck(), run: r.run, secrets: ["tok-live-7f3a9c2e"] });
    const p = await w.requests.plan(install);
    assert.ok(!p.ok);
    const d = w.told[0]?.detail ?? "";
    assert.match(d, /exited 2/);
    assert.doesNotMatch(d, /tok-live-7f3a9c2e|abcdefgh12345678/);
    assert.match(d, /\[redacted\]/);
  });

  it("a timeout, a check that doesn't start, and a sandbox that refuses it each refuse the version", async () => {
    const cases: Array<[SelfCheckRun, RegExp, "fushi" | undefined]> = [
      [
        { exitCode: null, timedOut: true, stdout: "", stderr: "" },
        /fails on this version: it timed out after 30 s\./,
        undefined,
      ],
      [
        { exitCode: null, timedOut: false, error: "spawn node ENOENT", stdout: "", stderr: "" },
        /fails on this version: it didn't start\./,
        undefined,
      ],
      [
        { exitCode: null, timedOut: false, stdout: "", stderr: "" },
        /it was stopped by a signal\./,
        undefined,
      ],
      [
        { refused: "the runner's sandbox could not start: nope" },
        /couldn't run in FUSHI's sandbox, so FUSHI can't check this version\./,
        "fushi",
      ],
    ];
    for (const [answer, why, kind] of cases) {
      const w = world({ source: withCheck(), run: fakeRunner(answer).run });
      const p = await w.requests.plan(install);
      assert.ok(!p.ok, JSON.stringify(answer));
      assert.match(p.reason, why);
      assert.equal(w.told[0]?.kind, kind);
      assert.equal(w.rows[0]?.decision, "failed");
    }
    // Without a runner, a pack that declares a check is refused: its check can't run.
    const none = world({ source: withCheck() });
    const p = await none.requests.plan(install);
    assert.ok(!p.ok);
    assert.match(p.reason, /declares a self-check \(pack\.yaml `selfCheck`\), which FUSHI can't run here/);
  });

  it("runs on the candidate: a change's result, with the change made, before its card", async () => {
    const r = fakeRunner({ exitCode: 1, timedOut: false, stdout: "the lists differ\n", stderr: "" });
    const source = withCheck();
    const w = world({ source, installed: source, run: r.run });
    const p = await w.requests.plan(
      change([{ op: "set", tool: "acme_stats", path: ["description"], value: "Error rate, reworded." }]),
    );
    assert.ok(!p.ok);
    assert.match(r.calls[0]?.tools ?? "", /description: Error rate, reworded\./);
    assert.match(r.calls[0]?.packYaml ?? "", /^version: 2\.3\.1$/m);
    assert.match(
      p.reason,
      /self-check \(pack\.yaml `selfCheck`\) fails on the pack with this change: it exited 1/,
    );
    assert.equal(w.told[0]?.action, "change");
  });

  it("no selfCheck: nothing runs, nothing is audited, and the card is the card it was", async () => {
    const source = acmeFiles();
    source["pack.yaml"] = (source["pack.yaml"] as string).replace("version: 2.3.0", "version: 2.4.0");
    const r = fakeRunner();
    const a = world({ source, run: r.run });
    const b = world({ source });
    const pa = await a.requests.plan(install);
    const pb = await b.requests.plan(install);
    assert.ok(pa.ok && pb.ok);
    assert.equal(r.calls.length, 0);
    assert.deepEqual(a.rows, []);
    const same = (t: string, home: string) => t.split(home).join("<home>");
    assert.equal(same(pa.plan.shown.detail, a.home), same(pb.plan.shown.detail, b.home));
    assert.doesNotMatch(pa.plan.shown.detail, /self-check/i);
  });

  it("a version that drops the self-check says so on its card", async () => {
    const source = acmeFiles();
    source["pack.yaml"] = (source["pack.yaml"] as string).replace("version: 2.3.0", "version: 2.4.0");
    const w = world({ source, installed: withCheck(), run: fakeRunner().run });
    const p = await w.requests.plan(install);
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.match(
      p.plan.shown.detail,
      /⚠ The pack's self-check goes: FUSHI no longer runs `node checks\/lists\.mjs` on its later versions before their cards\./,
    );
  });
});

/**
 * A node script for the check's folder: each probe's line, then the exit code its argument names. The places
 * it tries (a port, a folder outside, a credential file) are in `checks/where.json`: a check's arguments name
 * nothing outside the pack.
 */
const PROBE = [
  'import { readFileSync, writeFileSync } from "node:fs";',
  'import { connect } from "node:net";',
  'import { join } from "node:path";',
  "const [, , code] = process.argv;",
  'const { port, outside, credential } = JSON.parse(readFileSync("checks/where.json", "utf8"));',
  "const say = (what, f) => {",
  '  try { f(); console.log(what + ": done"); } catch (e) { console.log(what + ": blocked " + (e.code ?? "")); }',
  "};",
  'say("read pack", () => readFileSync("pack.yaml"));',
  'say("write pack", () => writeFileSync("x.txt", "x"));',
  'say("write tmp", () => writeFileSync(join(process.env.TMPDIR, "x.txt"), "x"));',
  'if (outside) say("write outside", () => writeFileSync(join(outside, "x.txt"), "x"));',
  'if (credential) say("read netrc", () => readFileSync(credential));',
  "if (port)",
  "  console.log(await new Promise((ok) => {",
  '    const s = connect(Number(port), "127.0.0.1");',
  '    s.on("connect", () => { s.destroy(); ok("network: reached"); });',
  '    s.on("error", (e) => ok("network: blocked " + (e.code ?? "")));',
  "  }));",
  'if (code === "hang") setInterval(() => {}, 1000);',
  "else process.exit(Number(code));",
  "",
].join("\n");

/** acme with a self-check that runs PROBE by node's absolute path, exiting `code`, trying the places in `where`. */
const probing = (code: string, where: Record<string, unknown> = {}, timeoutMs?: number) => {
  const f = withCheck(
    `selfCheck: { command: ${JSON.stringify([process.execPath, "checks/probe.mjs", code])}${timeoutMs ? `, timeoutMs: ${timeoutMs}` : ""} }`,
  );
  f["checks/where.json"] = JSON.stringify(where);
  return f;
};

function realWorld(source: Record<string, string>, root: string, sandbox?: ReturnType<typeof passSandbox>) {
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  source["checks/probe.mjs"] = PROBE;
  return world({
    source,
    run: selfCheckRunner({
      homes: { home, fushiHome: join(root, ".fushi") },
      ownerPath: undefined,
      secrets: new Map(),
      ...(sandbox ? { sandbox } : {}),
      baseEnv: { PATH: "/usr/bin:/bin", HOME: home },
    }),
  });
}

describe("a pack's self-check, run by the real runner", () => {
  it("runs the script in the pack, in its folder, which it can't write; its own temp folder it can", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-selfcheck-run-")));
    const pass = await realWorld(probing("0"), root, passSandbox({ writeScopes: true })).requests.plan(
      install,
    );
    assert.ok(pass.ok, !pass.ok ? pass.reason : "");
    // Failing, its output shows what it could do.
    const w = realWorld(probing("3"), root, passSandbox({ writeScopes: true }));
    const fail = await w.requests.plan(install);
    assert.ok(!fail.ok);
    assert.match(fail.reason, /it exited 3/);
    const d = w.told[0]?.detail ?? "";
    assert.match(d, /^read pack: done$/m);
    assert.match(d, /^write tmp: done$/m);
    if (process.getuid?.() !== 0) assert.match(d, /^write pack: blocked/m);
  });

  it("a check past its time limit is stopped and refuses the version", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-selfcheck-hang-")));
    const w = realWorld(probing("hang", {}, 1000), root, passSandbox({ writeScopes: true }));
    const p = await w.requests.plan(install);
    assert.ok(!p.ok);
    assert.match(p.reason, /it timed out after 1 s/);
  });

  it("[mac] in the real sandbox: no network, no credential, no write outside its temp folder", {
    skip: NO_REAL_SANDBOX || NO_LOOPBACK,
  }, async () => {
    const server = createServer((s) => s.end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-selfcheck-mac-")));
      const home = join(root, "home");
      const outside = join(root, "outside");
      for (const d of [home, outside]) mkdirSync(d, { recursive: true });
      const credential = join(home, ".netrc");
      writeFileSync(credential, "machine open.example.com login x password y\n");
      const w = realWorld(probing("1", { port, outside, credential }), root);
      const p = await w.requests.plan(install);
      assert.ok(!p.ok);
      const d = w.told[0]?.detail ?? "";
      assert.match(d, /^read pack: done$/m);
      assert.match(d, /^write tmp: done$/m);
      assert.match(d, /^write pack: blocked/m);
      assert.match(d, /^write outside: blocked/m);
      assert.match(d, /^read netrc: blocked/m);
      assert.match(d, /^network: blocked/m);
      assert.equal(existsSync(join(outside, "x.txt")), false);
    } finally {
      server.close();
    }
  });
});
