import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { before, describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import { RepoRegistry } from "../src/core/config/schema.ts";
import {
  parseToolsYaml,
  type RunOptions,
  type RunSignals,
  runTool,
  TOOL_AUDIT_KIND,
  type ToolResult,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { type Db, openRegistry } from "../src/core/registry/index.ts";
import { fakeSpawn } from "./support/fake-spawn.ts";
import { HOMES } from "./support/homes.ts";
import { audits } from "./support/registry.ts";
import { passSandbox } from "./support/runner-sandbox.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const pack = parseToolsYaml(readFileSync(join(root, "packs/git/tools.yaml"), "utf8"));
const gitTool = (name: string): ToolSpec => {
  const t = pack.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

const SECRET_VALUE = "s3cret-value-123";
const secrets = new Map([["LARK_APP_SECRET", SECRET_VALUE]]);

const work = mkdtempSync(join(tmpdir(), "fushi-runner-"));
const home = join(work, "home");
const repoDir = join(work, "repo");
mkdirSync(home);
mkdirSync(repoDir);
/** What the runner picks its allowlist from: HOME points at an empty folder, so no user git config applies. */
const baseEnv = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  LANG: "C",
  TZ: "UTC",
  LARK_APP_SECRET: SECRET_VALUE,
  NOT_ALLOWED: "nope",
  WANTED: "yes",
};

const repos = RepoRegistry.parse({
  repos: [
    {
      id: "demo",
      gitDir: join(repoDir, ".git"),
      defaultBranch: "main",
      worktreeDir: join(repoDir, ".worktrees"),
      allow: "read",
    },
  ],
});

let db: Db;
let commit1 = "";
let commit2 = "";

async function git(...args: string[]): Promise<string> {
  const run = await spawnProcess(["git", "-C", repoDir, ...args], {
    env: { kind: "allowlist", extra: ["GIT_CONFIG_NOSYSTEM"] },
    secrets,
    baseEnv: { ...baseEnv, GIT_CONFIG_NOSYSTEM: "1" },
    timeoutMs: 20_000,
  });
  assert.equal(run.exitCode, 0, `git ${args.join(" ")}: ${run.stderr.text}`);
  return run.stdout.text.trim();
}

const write = (path: string, text: string) => {
  mkdirSync(dirname(join(repoDir, path)), { recursive: true });
  writeFileSync(join(repoDir, path), text);
};

const auditRows = () => audits(db, TOOL_AUDIT_KIND, "decision", "reason", "refs");

function options(over: Partial<RunOptions> = {}): RunOptions {
  return {
    repos,
    secrets,
    homes: HOMES,
    ownerPath: undefined,
    audit: new AuditLog(db, { secretValues: () => secrets.values() }),
    actor: "session:test",
    baseEnv,
    now: () => new Date(),
    ...over,
  };
}

/** Runs a tool and checks it wrote exactly one audit row. */
async function call(tool: ToolSpec, args: unknown, over: Partial<RunOptions> = {}): Promise<ToolResult> {
  const before = auditRows().length;
  const result = await runTool(tool, args, options(over));
  const rows = auditRows();
  assert.equal(rows.length, before + 1, "one audit row per call");
  assert.equal(rows.at(-1)?.decision, result.outcome);
  return result;
}

before(async () => {
  db = openRegistry(join(work, "registry", "fushi.sqlite"));
  if (NO_REAL_SANDBOX) {
    commit1 = "1".repeat(40);
    commit2 = "2".repeat(40);
    return;
  }
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "Test Person");
  await git("config", "user.email", "person@example.test");
  await git("config", "commit.gpgsign", "false");
  write("src/app.ts", "export function handler() {\n  return ErrQuotaExceeded;\n}\n");
  write("README.md", "demo\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "first: add handler");
  commit1 = await git("rev-parse", "HEAD");
  write("src/app.ts", "export function handler() {\n  return ErrQuotaExceeded;\n}\n// retry budget added\n");
  write(
    "big.txt",
    Array.from({ length: 1000 }, (_, i) => `needle ${i + 1}`)
      .join("\n")
      .concat("\n"),
  );
  await git("add", ".");
  await git("commit", "-q", "-m", "second: retry budget");
  commit2 = await git("rev-parse", "HEAD");
  // No checkout: the tools read objects from .git only.
  for (const p of ["src", "README.md", "big.txt"]) rmSync(join(repoDir, p), { recursive: true, force: true });
});

describe("git pack, run for real against .git without a checkout", () => {
  it("[mac] code_search and code_history read objects at a commit without a checkout", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const r = await call(gitTool("code_search"), { repo: "demo", commit: commit1, pattern: "ErrQuota" });
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.equal(r.dataClass, "code");
    assert.equal(r.text, `${commit1}:src/app.ts:2:  return ErrQuotaExceeded;\n`);
    assert.equal(r.truncated, false);
    // Reads the given commit, not the latest: a later line isn't there at commit1 (git grep exits 1 = ok).
    const args = { repo: "demo", pattern: "retry budget", path: "src/*" };
    const later = await call(gitTool("code_search"), { ...args, commit: commit2 });
    assert.equal(later.text, `${commit2}:src/app.ts:4:// retry budget added\n`);
    const earlier = await call(gitTool("code_search"), { ...args, commit: commit1 });
    assert.equal(earlier.outcome, "ok");
    assert.equal(earlier.exitCode, 1);
    assert.equal(earlier.text, "");
    // code_history lists commits touching a path, without author names.
    const hist = await call(gitTool("code_history"), { repo: "demo", commit: commit2, path: "src/app.ts" });
    assert.equal(hist.outcome, "ok", hist.reason ?? "");
    const lines = hist.text.trim().split("\n");
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? "", new RegExp(`^${commit2} \\d{4}-\\d{2}-\\d{2} second: retry budget$`));
    assert.match(lines[1] ?? "", new RegExp(`^${commit1} \\d{4}-\\d{2}-\\d{2} first: add handler$`));
    assert.ok(!hist.text.includes("Test Person") && !hist.text.includes("example.test"));
    const atFirst = await call(gitTool("code_history"), { repo: "demo", commit: commit1, path: "big.txt" });
    assert.equal(atFirst.outcome, "ok");
    assert.equal(atFirst.text, "");
  });

  it("[mac] code_read returns a file or range at a commit, and fails on a missing path", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const r = await call(gitTool("code_read"), {
      repo: "demo",
      commit: commit2,
      path: "src/app.ts",
      startLine: 2,
      endLine: 4,
    });
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.equal(r.text, "  return ErrQuotaExceeded;\n}\n// retry budget added\n");
    const old = await call(gitTool("code_read"), { repo: "demo", commit: commit1, path: "src/app.ts" });
    assert.equal(old.text, "export function handler() {\n  return ErrQuotaExceeded;\n}\n");
    const missing = await call(gitTool("code_read"), { repo: "demo", commit: commit1, path: "big.txt" });
    assert.equal(missing.outcome, "failed");
    assert.equal(missing.exitCode, 128);
    assert.match(missing.reason ?? "", /exited with code 128: .*big\.txt.*does not exist/s);
    assert.equal(missing.text, "");
  });

  it("code_search and code_read truncate output over their cap with a note, and select a deep line range", async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `${commit2}:big.txt:${i + 1}:needle ${i + 1}\n`).join(
      "",
    );
    const small = ToolSpec.parse({ ...gitTool("code_search"), cap: { bytes: 65536, lines: 10 } });
    const sr = await call(
      small,
      { repo: "demo", commit: commit2, pattern: "needle" },
      { sandbox: passSandbox(), spawn: fakeSpawn(() => ({ stdout: fifty })) },
    );
    assert.equal(sr.outcome, "ok");
    assert.equal(sr.truncated, true);
    assert.equal(sr.text.split("\n").filter(Boolean).length, 10);
    assert.match(sr.note ?? "", /output truncated: 10 of 50 lines, at most 10 lines/);

    const thousand = Array.from({ length: 1000 }, (_, i) => `needle ${i + 1}\n`).join("");
    const readOpts = { sandbox: passSandbox(), spawn: fakeSpawn(() => ({ stdout: thousand })) };
    const cr = await call(gitTool("code_read"), { repo: "demo", commit: commit2, path: "big.txt" }, readOpts);
    assert.equal(cr.truncated, true);
    assert.equal(cr.text.split("\n").filter(Boolean).length, 400);
    assert.match(cr.note ?? "", /output truncated: 400 of 1000 lines/);
    const deep = await call(
      gitTool("code_read"),
      { repo: "demo", commit: commit2, path: "big.txt", startLine: 900, endLine: 901 },
      readOpts,
    );
    assert.equal(deep.text, "needle 900\nneedle 901\n");
    assert.equal(deep.truncated, false);
  });

  it("an unregistered repo is refused, nothing runs, and the refusal is audited", async () => {
    const r = await call(gitTool("code_read"), { repo: "other", commit: commit1, path: "README.md" });
    assert.equal(r.outcome, "refused");
    assert.match(r.reason ?? "", /registered repo id \(demo\)/);
    assert.equal(r.exitCode, null);
    const row = auditRows().at(-1);
    assert.equal(row?.decision, "refused");
    assert.deepEqual(JSON.parse(row?.refs ?? "{}").argNames, ["repo", "commit", "path"]);
  });
});

const nodeTool = (over: Record<string, unknown>) =>
  ToolSpec.parse({
    name: "node_tool",
    description: "test tool",
    command: [process.execPath, "-e", "0"],
    timeoutMs: 5000,
    cap: { bytes: 65536, lines: 1000 },
    dataClass: "aggregate",
    profiles: ["owner"],
    ...over,
  });

describe("manifest runner", () => {
  it("[mac] kills a timed-out call and reports it", { skip: NO_REAL_SANDBOX }, async () => {
    const tool = nodeTool({
      command: [process.execPath, "-e", "process.on('SIGTERM',()=>0);setInterval(()=>0,1000)"],
      timeoutMs: 200,
    });
    const started = Date.now();
    const r = await call(tool, {}, { killGraceMs: 200 });
    assert.equal(r.outcome, "timedOut");
    assert.equal(r.timedOut, true);
    assert.equal(r.exitCode, null);
    assert.match(r.reason ?? "", /timed out after 200 ms and was killed/);
    assert.ok(Date.now() - started < 3000);
    assert.equal(JSON.parse(auditRows().at(-1)?.refs ?? "{}").timedOut, true);
  });

  it("[mac] passes only the basics plus declared variables; never a secret", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const print = [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.env))"];
    const plain = await call(nodeTool({ command: print }), {});
    const env = JSON.parse(plain.text) as Record<string, string>;
    assert.equal(env.NOT_ALLOWED, undefined);
    assert.equal(env.WANTED, undefined);
    assert.equal(env.HOME, home);

    const declared = await call(nodeTool({ command: print, env: ["WANTED", "LARK_APP_SECRET"] }), {});
    const env2 = JSON.parse(declared.text) as Record<string, string>;
    assert.equal(env2.WANTED, "yes");
    assert.equal(env2.NOT_ALLOWED, undefined);
    assert.ok(!declared.text.includes("LARK_APP_SECRET") && !declared.text.includes(SECRET_VALUE));
  });

  it("refuses loader-injection variables in a manifest's env", () => {
    for (const name of ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS"]) {
      assert.equal(
        ToolSpec.safeParse({
          name: "t",
          description: "d",
          command: ["prog"],
          timeoutMs: 1000,
          cap: { bytes: 10, lines: 1 },
          dataClass: "aggregate",
          profiles: ["owner"],
          env: [name],
        }).success,
        false,
        name,
      );
    }
  });

  it("[mac] a failing command and a program that can't start each write one row", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const failing = await call(
      nodeTool({ command: [process.execPath, "-e", "process.stderr.write('boom');process.exit(2)"] }),
      {},
    );
    assert.equal(failing.outcome, "failed");
    assert.equal(failing.reason, "exited with code 2: boom");
    assert.equal(auditRows().at(-1)?.reason, "exited with code 2"); // stderr stays out of the audit row
    const missing = await call(nodeTool({ command: ["fushi-no-such-program"] }), {});
    assert.equal(missing.outcome, "failed");
    assert.match(missing.reason ?? "", /could not start fushi-no-such-program: .*ENOENT/);
  });

  it("never writes a secret value to the audit log", async () => {
    const fake = { sandbox: passSandbox(), spawn: fakeSpawn(() => ({ stdout: "", exitCode: 1 })) };
    await call(gitTool("code_search"), { repo: "demo", commit: commit1, pattern: SECRET_VALUE }, fake);
    await call(gitTool("code_search"), { repo: "demo", commit: commit1, pattern: `${SECRET_VALUE}\n` }, fake);
    await call(gitTool("code_search"), { repo: "demo", commit: commit1, [SECRET_VALUE]: 1 }, fake);
    const all = JSON.stringify(db.prepare("SELECT * FROM audit").all());
    assert.ok(!all.includes(SECRET_VALUE));
  });
});

describe("manifest runner: what fushid saw of a call (tool health's signals)", () => {
  /** A pass-through sandbox named as macOS's: it records each try's tag and reports `denied` hosts. */
  const recording = (denied: string[] = []) => {
    const tags: Array<string | undefined> = [];
    const sandbox = passSandbox({
      kind: "sandbox-exec",
      writeScopes: true,
      denied,
      seen: (_argv, _hosts, o) => tags.push(o?.tag),
    });
    return { tags, sandbox };
  };
  const okSpawn = fakeSpawn(() => ({ exitCode: 0 }));

  it("each try's profile gets its own nonce; the hook hears them, the refused hosts and the outcome, once", async () => {
    const r = recording(["evil.example"]);
    const heard: RunSignals[] = [];
    const res = await call(
      nodeTool({ command: [process.execPath, "-e", "process.exit(3)"], hosts: ["api.example.com"] }),
      {},
      { sandbox: r.sandbox, spawn: fakeSpawn(() => ({ exitCode: 3 })), signals: (s) => heard.push(s) },
    );
    assert.equal(res.outcome, "failed");
    assert.equal(heard.length, 1);
    assert.equal(r.tags.length, 1);
    assert.match(r.tags[0] ?? "", /^[0-9a-f]{12}$/);
    const { built, ...rest } = heard[0] as RunSignals;
    assert.deepEqual(rest, {
      tool: "node_tool",
      outcome: "failed",
      nonces: [r.tags[0]],
      deniedHosts: ["evil.example"],
      stopped: false,
    });
    // The call as it ran, for a re-run of exactly it.
    assert.deepEqual(built?.argv, [process.execPath, "-e", "process.exit(3)"]);
    // A second call gets a new nonce.
    await call(nodeTool({}), {}, { sandbox: r.sandbox, spawn: okSpawn, signals: (s) => heard.push(s) });
    assert.notEqual(r.tags[1], r.tags[0]);
    assert.equal(heard[1]?.outcome, "ok");
  });

  it("a hook that throws never fails the call", async () => {
    const r = recording();
    const res = await call(
      nodeTool({}),
      {},
      {
        sandbox: r.sandbox,
        spawn: okSpawn,
        signals: () => {
          throw new Error("boom");
        },
      },
    );
    assert.equal(res.outcome, "ok");
  });

  it("a sandbox that isn't macOS's gets no nonce", async () => {
    const tags: Array<string | undefined> = [];
    const plain = passSandbox({ seen: (_argv, _hosts, o) => tags.push(o?.tag) });
    const heard: RunSignals[] = [];
    await call(nodeTool({}), {}, { sandbox: plain, spawn: okSpawn, signals: (s) => heard.push(s) });
    assert.deepEqual(tags, [undefined]);
    assert.deepEqual(heard[0]?.nonces, []);
  });

  it("a re-run runs the call exactly as it ran: its built argv, not one rebuilt from the arguments", async () => {
    const r = recording();
    const heard: RunSignals[] = [];
    const echoLast = fakeSpawn(({ argv }) => ({ stdout: argv.at(-1) ?? "" }));
    const tool = nodeTool({
      args: { n: { type: "string", maxLen: 10 } },
      command: ["fake-echo", "{n}"],
    });
    await call(tool, { n: "first" }, { sandbox: r.sandbox, spawn: echoLast, signals: (x) => heard.push(x) });
    const built = heard[0]?.built;
    assert.ok(built);
    const again = await call(tool, { n: "other" }, { sandbox: r.sandbox, spawn: echoLast, built });
    assert.equal(again.text, "first");
  });

  it("a program that ran and printed the wrapper's words among others isn't taken for one that never started", async () => {
    const r = recording();
    const heard: RunSignals[] = [];
    const fake = "sandbox-exec: execvp() of '/x' failed: Operation not permitted";
    const lying = await call(
      nodeTool({ command: ["fake-lying"] }),
      {},
      {
        sandbox: r.sandbox,
        spawn: fakeSpawn(() => ({ stderr: `hi\n${fake}\n`, exitCode: 71 })),
        signals: (x) => heard.push(x),
      },
    );
    assert.match(lying.reason ?? "", /^exited with code 71/);
    assert.equal(heard[0]?.startDenied, undefined);
    const withOutput = await call(
      nodeTool({ command: ["fake-with-output"] }),
      {},
      {
        sandbox: r.sandbox,
        spawn: fakeSpawn(() => ({ stdout: "out\n", stderr: `${fake}\n`, exitCode: 71 })),
        signals: (x) => heard.push(x),
      },
    );
    assert.match(withOutput.reason ?? "", /^exited with code 71/);
    assert.equal(heard[1]?.startDenied, undefined);
  });

  it("[mac] `security` as the program, the Keychain undeclared: the hook names the program the wrapper couldn't start", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const heard: RunSignals[] = [];
    const res = await call(
      nodeTool({ command: ["/usr/bin/security", "help"] }),
      {},
      { signals: (s) => heard.push(s) },
    );
    assert.match(res.reason ?? "", /could not start \/usr\/bin\/security: EPERM/);
    assert.equal(heard[0]?.startDenied, "Operation not permitted");
    assert.equal(heard[0]?.startProgram, "/usr/bin/security");
    // Named bare, it is found on the child's PATH as the wrapper finds it.
    const bare = await call(
      nodeTool({ command: ["security", "help"] }),
      {},
      { signals: (s) => heard.push(s) },
    );
    assert.match(bare.reason ?? "", /EPERM/);
    assert.equal(heard[1]?.startProgram, "/usr/bin/security");
  });

  it("[mac] a program the sandbox won't start (it is in FUSHI's home): EPERM, not ENOENT, and the hook says so", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const fushiHome = join(work, "fushi-home-exec");
    mkdirSync(fushiHome, { recursive: true });
    const prog = join(fushiHome, "acme-cli");
    writeFileSync(prog, "#!/bin/sh\necho hi\n");
    chmodSync(prog, 0o755);
    const heard: RunSignals[] = [];
    const res = await call(
      nodeTool({ command: [prog] }),
      {},
      {
        homes: { home: HOMES.home, fushiHome },
        signals: (s) => heard.push(s),
      },
    );
    assert.equal(res.outcome, "failed");
    assert.match(res.reason ?? "", /could not start .*acme-cli: EPERM \(Operation not permitted\)/);
    assert.equal(heard[0]?.startDenied, "Operation not permitted");
  });
});
