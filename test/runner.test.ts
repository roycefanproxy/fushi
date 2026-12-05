import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { before, describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import { RepoRegistry } from "../src/core/config/schema.ts";
import {
  parseToolsYaml,
  type RunOptions,
  runTool,
  TOOL_AUDIT_KIND,
  type ToolResult,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { type Db, openRegistry } from "../src/core/registry/index.ts";
import { HOMES } from "./support/homes.ts";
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

const auditRows = () =>
  db
    .prepare("SELECT decision, reason, refs FROM audit WHERE kind = ? ORDER BY audit_id")
    .all(TOOL_AUDIT_KIND) as {
    decision: string;
    reason: string | null;
    refs: string;
  }[];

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
  it("[mac] code_search finds a match at the given commit, labelled code", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const r = await call(gitTool("code_search"), { repo: "demo", commit: commit1, pattern: "ErrQuota" });
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.equal(r.dataClass, "code");
    assert.equal(r.text, `${commit1}:src/app.ts:2:  return ErrQuotaExceeded;\n`);
    assert.equal(r.truncated, false);
  });

  it("[mac] code_search reads the commit, not the latest: a later line isn't there at the first commit", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const args = { repo: "demo", pattern: "retry budget", path: "src/*" };
    const later = await call(gitTool("code_search"), { ...args, commit: commit2 });
    assert.equal(later.text, `${commit2}:src/app.ts:4:// retry budget added\n`);
    const earlier = await call(gitTool("code_search"), { ...args, commit: commit1 });
    assert.equal(earlier.outcome, "ok"); // no match: git grep exits 1, declared as fine
    assert.equal(earlier.exitCode, 1);
    assert.equal(earlier.text, "");
  });

  it("[mac] code_search output over the cap is truncated with a note", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const small = ToolSpec.parse({ ...gitTool("code_search"), cap: { bytes: 65536, lines: 10 } });
    const r = await call(small, { repo: "demo", commit: commit2, pattern: "needle" });
    assert.equal(r.outcome, "ok");
    assert.equal(r.truncated, true);
    assert.equal(r.text.split("\n").filter(Boolean).length, 10);
    assert.match(r.note ?? "", /output truncated: 10 of 50 lines, at most 10 lines/);
  });

  it("[mac] code_read returns the file at a commit, with a line range", {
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
  });

  it("[mac] code_read of a path that doesn't exist fails with git's reason", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const r = await call(gitTool("code_read"), { repo: "demo", commit: commit1, path: "big.txt" });
    assert.equal(r.outcome, "failed");
    assert.equal(r.exitCode, 128);
    assert.match(r.reason ?? "", /exited with code 128: .*big\.txt.*does not exist/s);
    assert.equal(r.text, "");
  });

  it("[mac] code_read over the cap is truncated with a note; a range deep in the file still works", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const r = await call(gitTool("code_read"), { repo: "demo", commit: commit2, path: "big.txt" });
    assert.equal(r.truncated, true);
    assert.equal(r.text.split("\n").filter(Boolean).length, 400);
    assert.match(r.note ?? "", /output truncated: 400 of 1000 lines/);
    const deep = await call(gitTool("code_read"), {
      repo: "demo",
      commit: commit2,
      path: "big.txt",
      startLine: 900,
      endLine: 901,
    });
    assert.equal(deep.text, "needle 900\nneedle 901\n");
    assert.equal(deep.truncated, false);
  });

  it("[mac] code_history lists commits touching a path, without author names", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const r = await call(gitTool("code_history"), { repo: "demo", commit: commit2, path: "src/app.ts" });
    assert.equal(r.outcome, "ok", r.reason ?? "");
    const lines = r.text.trim().split("\n");
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? "", new RegExp(`^${commit2} \\d{4}-\\d{2}-\\d{2} second: retry budget$`));
    assert.match(lines[1] ?? "", new RegExp(`^${commit1} \\d{4}-\\d{2}-\\d{2} first: add handler$`));
    assert.ok(!r.text.includes("Test Person") && !r.text.includes("example.test"));
    const atFirst = await call(gitTool("code_history"), { repo: "demo", commit: commit1, path: "big.txt" });
    assert.equal(atFirst.outcome, "ok");
    assert.equal(atFirst.text, "");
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
    await call(gitTool("code_search"), { repo: "demo", commit: commit1, pattern: SECRET_VALUE });
    await call(gitTool("code_search"), { repo: "demo", commit: commit1, pattern: `${SECRET_VALUE}\n` });
    await call(gitTool("code_search"), { repo: "demo", commit: commit1, [SECRET_VALUE]: 1 });
    const all = JSON.stringify(db.prepare("SELECT * FROM audit").all());
    assert.ok(!all.includes(SECRET_VALUE));
  });
});
