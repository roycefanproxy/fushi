// Owner decision 2026-12-20: FUSHI runs checks and commits itself; no shell-command trust parsing.
// Covers:
//   - repos.yaml `checks` schema (argv arrays, optional `pathArg`, load-time shell/network refusal,
//     `cleanCommands` removed, config_request support);
//   - `validateWorktreePath` / `run_checks` `pathArg` confinement (no `..`, no symlink escape, no `.git` or
//     dependency/vendored folders);
//   - clean coding session flow (`Write` + `run_checks` + `commit` + `repo_status` stays clean, in-scope
//     `push_branch` needs no card; sensitive path still needs a card);
//   - `commit` and `repo_status` worktree git integrity checks (nested `.git`, foreign alternates,
//     unallowlisted `.git/config`, `GIT_REDIRECTS`, hooks never run, message via `-F`, explicit paths,
//     `--no-ext-diff --no-textconv`, never `--no-index`);
//   - Bash marking (`git status` marks; background known-local Bash and its output stay clean under Option B;
//     untrusted background Bash, `dangerouslyDisableSandbox`, or any unknown field marks);
//   - `[mac]` real Seatbelt `macCheckRunner` confinement + `HostProxy` denied hosts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import { ConfigRequests } from "../src/core/config/requests.ts";
import { RepoRegistry } from "../src/core/config/schema.ts";
import { SANDBOX_EXEC } from "../src/core/manifests/sandbox.ts";
import { HostProxy } from "../src/core/network/proxy.ts";
import { spawnProcess, spawnStreaming } from "../src/core/process/spawn.ts";
import { SUPERVISOR_SCRIPT, spawnSupervisedCheck } from "../src/core/process/supervised.ts";
import {
  cleanCommitsOfWorktree,
  getSession,
  openRegistry,
  recordCleanCommit,
} from "../src/core/registry/index.ts";
import { bashTrust, pathTrust } from "../src/core/risk/trust.ts";
import {
  CHECK_ENV,
  CHECK_OUTPUT_BYTES,
  CHECK_OUTPUT_LINES,
  type CheckRunner,
  type CheckRunRequest,
  checkCommandProblem,
  checkProfile,
  checkWorktreeGit,
  commitWorktree,
  executeRepoCheck,
  type GitToolRunner,
  type GitToolRunRequest,
  type GitToolSandbox,
  gitToolProfile,
  LOCKED_GIT_ENV,
  LOCKED_GIT_FLAGS,
  macCheckRunner,
  macGitToolRunner,
  repoStatusWorktree,
  validateWorktreePath,
} from "../src/core/workspace/index.ts";
import { settle, waitUntil } from "./support/clock.ts";
import {
  approve,
  brief,
  checkoutSession,
  git,
  session,
  testGitToolRunner,
  world,
} from "./support/coding-world.ts";
import { init, success, taskNotification, taskStarted } from "./support/fake-sdk.ts";
import { published } from "./support/publish.ts";
import { NO_LOOPBACK, NO_REAL_SANDBOX } from "./support/sandbox.ts";

const parseRepos = (raw: string) => RepoRegistry.parse(parseYaml(raw));

const write = (root: string, rel: string, text: string) => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text);
};

/** Direct argv check runner (no shell, no Seatbelt) matching macCheckRunner's env/caps for cross-platform tests. */
const directRunner: CheckRunner = {
  run: async (req: CheckRunRequest) => {
    const run = await spawnProcess(req.argv, {
      cwd: req.cwd,
      env: {
        kind: "allowlist",
        extra: [...new Set([...CHECK_ENV, ...(req.env.extra ?? [])])],
        credentials: {
          pass: req.env.pass ?? [],
          ...(req.env.include ? { include: req.env.include } : {}),
          never: req.env.never,
        },
      },
      set: {
        TMPDIR: req.sandbox.tmp,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        npm_config_userconfig: "/dev/null",
        npm_config_update_notifier: "false",
      },
      secrets: req.env.secrets,
      ...(req.env.baseEnv ? { baseEnv: req.env.baseEnv } : {}),
      timeoutMs: req.timeoutMs,
      capture: { bytes: CHECK_OUTPUT_BYTES, lines: CHECK_OUTPUT_LINES },
      stderrCapture: { bytes: CHECK_OUTPUT_BYTES, lines: CHECK_OUTPUT_LINES },
      ...(req.signal ? { signal: req.signal } : {}),
    });
    const stderr = run.error ? `${run.error}\n${run.stderr.text}`.trim() : run.stderr.text;
    return {
      ok: run.exitCode === 0 && !run.timedOut && !run.aborted && run.error === undefined,
      exitCode: run.exitCode,
      signal: run.signal,
      timedOut: run.timedOut,
      aborted: run.aborted,
      stdout: run.stdout.text,
      stderr,
      ...(run.stdout.note ? { stdoutNote: run.stdout.note } : {}),
      ...(run.stderr.note ? { stderrNote: run.stderr.note } : {}),
      deniedHosts: [],
      durationMs: run.durationMs,
    };
  },
};

const postTool = (
  q: { hook: (event: string, input: Record<string, unknown>, id?: string) => Promise<unknown> },
  tool: string,
  toolInput: unknown,
  id: string,
  toolResponse: unknown = "ok",
) =>
  q.hook(
    "PostToolUse",
    { tool_name: tool, tool_input: toolInput, tool_use_id: id, tool_response: toolResponse },
    id,
  );

const onOrigin = (origin: string, branch: string) =>
  git(["--git-dir", origin, "for-each-ref", `refs/heads/${branch}`]);

describe("repos.yaml checks: cleanCommands is gone and checks loads with sanity refusal", () => {
  it("refuses cleanCommands and loads argv and object checks", () => {
    const legacy = `
repos:
  - id: mono
    name: Mono
    purpose: test repo
    remote: https://code.example/acme/mono.git
    defaultBranch: main
    allow: code
    cleanCommands:
      - go test ./...
`;
    assert.throws(() => parseRepos(legacy), /Unrecognized key.*cleanCommands/i);

    const valid = `
repos:
  - id: mono
    name: Mono
    purpose: test repo
    remote: https://code.example/acme/mono.git
    defaultBranch: main
    allow: code
    checks:
      test: [go, test, ./...]
      unit:
        command: [node, --test]
        pathArg: true
        timeoutSeconds: 45
`;
    const parsed = parseRepos(valid);
    assert.deepEqual(parsed.repos[0]?.checks?.test, ["go", "test", "./..."]);
    assert.deepEqual(parsed.repos[0]?.checks?.unit, {
      command: ["node", "--test"],
      pathArg: true,
      timeoutSeconds: 45,
    });
  });

  it("refuses shell strings, shells, command runners, and network tools at load", () => {
    // Shell string instead of argv array.
    const shellString = `
repos:
  - id: mono
    name: Mono
    purpose: test repo
    remote: https://code.example/acme/mono.git
    defaultBranch: main
    allow: code
    checks:
      test: "go test ./..."
`;
    assert.throws(() => parseRepos(shellString));

    for (const bad of [
      ["sh", "-c", "true"],
      ["bash", "-c", "true"],
      ["/bin/zsh", "-c", "true"],
      ["BASH", "-c", "true"],
      ["zsh5", "script"],
      ["env", "go", "test"],
      ["xargs", "echo"],
      ["sudo", "make"],
      ["osascript", "-e", "1"],
      ["curl", "https://example.com"],
      ["/usr/bin/curl", "-s", "https://example.com"],
      ["wget", "https://example.com"],
      ["ssh", "host.example.com"],
      ["nc", "example.com", "80"],
      ["ncat", "example.com", "80"],
      ["socat", "-", "TCP:example.com:80"],
      ["rsync", "a", "b"],
      ["scp", "a", "b"],
      ["git", "status"],
      ["gh", "pr", "list"],
      ["../evil/bin"],
      ["-flag"],
    ]) {
      assert.ok(checkCommandProblem(bad) !== undefined, `expected refusal for ${JSON.stringify(bad)}`);
      const yaml = `
repos:
  - id: mono
    name: Mono
    purpose: test repo
    remote: https://code.example/acme/mono.git
    defaultBranch: main
    allow: code
    checks:
      bad: ${JSON.stringify(bad)}
`;
      assert.throws(() => parseRepos(yaml), `parseRepos should refuse ${JSON.stringify(bad)}`);
    }
  });

  it("config_request allows repos.<id>.checks with a widening note and refuses cleanCommands", () => {
    const home = mkdtempSync(join(tmpdir(), "fushi-checks-req-"));
    try {
      const personaDir = join(home, "personas", "fushi");
      mkdirSync(personaDir, { recursive: true });
      const configFile = join(personaDir, "config.yaml");
      const reposFile = join(home, "repos.yaml");
      writeFileSync(configFile, "voice:\n  on: true\n", { mode: 0o600 });
      writeFileSync(
        reposFile,
        [
          "repos:",
          "  - id: mono",
          "    name: Mono",
          "    purpose: test repo",
          "    remote: https://code.example/acme/mono.git",
          "    defaultBranch: main",
          "    allow: code",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      const requests = new ConfigRequests({
        files: { config: configFile, repos: reposFile },
        paths: {
          persona: "fushi",
          personaDir,
          home,
          reposDir: join(home, "repos"),
          worktreesDir: join(home, "worktrees"),
        },
        restart: () => {},
      });
      const ok = requests.plan({
        action: "change",
        file: "repos",
        ops: [
          {
            op: "set",
            path: ["repos", "mono", "checks"],
            value: { test: ["go", "test", "./..."] },
          },
        ],
      });
      assert.equal(ok.ok, true, ok.ok ? "" : ok.reason);
      if (ok.ok) {
        assert.match(
          ok.plan.shown.detail,
          /`mono`'s coding sessions can run these checks through `run_checks` without marking/,
        );
        assert.match(ok.plan.shown.detail, /`test`/);
      }
      const old = requests.plan({
        action: "change",
        file: "repos",
        ops: [{ op: "set", path: ["repos", "mono", "cleanCommands"], value: ["go test *"] }],
      });
      assert.equal(old.ok, false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("run_checks pathArg: symlink, .., .git and dependency escapes are refused", () => {
  it("accepts real files/folders inside the worktree and refuses every escape vector", () => {
    const root = mkdtempSync(join(tmpdir(), "fushi-patharg-"));
    const tree = join(root, "tree");
    const outside = join(root, "outside");
    try {
      mkdirSync(join(tree, "pay", "sub"), { recursive: true });
      mkdirSync(join(tree, ".git"), { recursive: true });
      mkdirSync(join(tree, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(tree, "vendor", "lib"), { recursive: true });
      mkdirSync(join(tree, "third_party", "dep"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(tree, "pay", "retry.go"), "package pay\n");
      writeFileSync(join(tree, "pay", "sub", "a.go"), "package sub\n");
      writeFileSync(join(tree, ".git", "config"), "[core]\n");
      writeFileSync(join(tree, "node_modules", "pkg", "index.js"), "");
      writeFileSync(join(tree, "vendor", "lib", "v.go"), "");
      writeFileSync(join(tree, "third_party", "dep", "d.go"), "");
      writeFileSync(join(outside, "secret.txt"), "top-secret\n");
      // Symlinks escaping out or entering forbidden directories.
      symlinkSync(join(outside, "secret.txt"), join(tree, "pay", "link-out.go"));
      symlinkSync(outside, join(tree, "pay", "dir-out"));
      symlinkSync(join(tree, ".git", "config"), join(tree, "pay", "link-git"));
      symlinkSync(join(tree, "node_modules", "pkg"), join(tree, "pay", "link-nm"));
      symlinkSync(join(tree, "vendor", "lib"), join(tree, "pay", "link-vendor"));
      // Chained symlink inside tree -> symlink out.
      symlinkSync(join(tree, "pay", "link-out.go"), join(tree, "pay", "hop.go"));

      // Valid paths inside worktree.
      const v1 = validateWorktreePath(tree, "pay/retry.go");
      assert.equal(v1.ok, true);
      if (v1.ok) assert.equal(v1.relative, "pay/retry.go");
      const v2 = validateWorktreePath(tree, "pay");
      assert.equal(v2.ok, true);
      if (v2.ok) assert.equal(v2.relative, "pay");
      const v3 = validateWorktreePath(tree, "pay/sub/a.go");
      assert.equal(v3.ok, true);
      if (v3.ok) assert.equal(v3.relative, "pay/sub/a.go");

      // Escapes & forbidden paths.
      for (const [bad, pattern] of [
        ["../outside/secret.txt", /\.\./],
        ["pay/../../outside/secret.txt", /\.\./],
        ["..", /\.\./],
        [".", /name a specific file or folder/],
        ["/etc/passwd", /relative to the worktree/],
        ["~/secret", /relative to the worktree|home-relative/],
        ["-v", /can't start with/],
        [":(top)pay/retry.go", /can't start with/],
        ["pay\\retry.go", /separators/],
        ["pay/link-out.go", /outside the worktree/],
        ["pay/dir-out/secret.txt", /outside the worktree/],
        ["pay/hop.go", /outside the worktree/],
        ["pay/link-git", /\.git|forbidden folder/],
        ["pay/link-nm/index.js", /\.git|forbidden folder/],
        ["pay/link-vendor/v.go", /\.git|forbidden folder/],
        [".git", /\.git|forbidden folder/],
        [".git/config", /\.git|forbidden folder/],
        [".GIT", /\.git|forbidden folder/],
        ["node_modules/pkg/index.js", /\.git|forbidden folder/],
        ["vendor/lib/v.go", /\.git|forbidden folder/],
        ["third_party/dep/d.go", /\.git|forbidden folder/],
        ["pay/does-not-exist.go", /does not exist|not found/i],
      ] as const) {
        const res = validateWorktreePath(tree, bad);
        assert.equal(res.ok, false, `expected refusal for ${JSON.stringify(bad)}`);
        if (!res.ok) assert.match(res.reason, pattern, `${bad}: ${res.reason}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("clean coding session: edit + run_checks + commit + repo_status stays clean", {
  concurrency: true,
}, () => {
  const CHECKS_YAML = [
    "    checks:",
    `      echo-ok: [${JSON.stringify(process.execPath)}, -e, "console.log('checks passed')"]`,
    "      read-file:",
    `        command: [${JSON.stringify(process.execPath)}, -e, "const fs=require('node:fs'); console.log(fs.readFileSync(process.argv[1],'utf8').trim())"]`,
    "        pathArg: true",
    `      env-check: [${JSON.stringify(process.execPath)}, -e, "console.log(JSON.stringify({secret: process.env.SECRET_TOKEN ?? null, injected: process.env.SESSION_VAR ?? null, nosys: process.env.GIT_CONFIG_NOSYSTEM ?? null}))"]`,
    "",
  ].join("\n");

  it("stays clean through run_checks, commit and repo_status, and pushes in-scope with no card", async () => {
    const w = await world({ monoExtra: CHECKS_YAML, checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-clean-flow"));
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);

    // 1. Edit a file inside scope via Write.
    const file = join(s.row.path, "pay", "retry.go");
    const preW = await s.q.pre("Write", { file_path: file, content: "package pay\n// fixed\n" }, "w1");
    assert.equal(preW.permissionDecision, "allow");
    write(s.row.path, "pay/retry.go", "package pay\n// fixed\n");
    await postTool(s.q, "Write", { file_path: file, content: "package pay\n// fixed\n" }, "w1");
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);

    // 2. Run a declared check with no pathArg.
    assert.equal(
      (await s.q.pre("mcp__fushi__run_checks", { name: "echo-ok" }, "c1")).permissionDecision,
      "allow",
    );
    const chk1 = await s.q.tool("run_checks", { name: "echo-ok" });
    assert.equal(chk1.isError, false, chk1.text);
    assert.match(chk1.text, /checks passed/);
    await postTool(s.q, "mcp__fushi__run_checks", { name: "echo-ok" }, "c1", chk1.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);

    // 3. Run a declared check with pathArg: true, and confirm .. and symlink escapes are refused.
    const chk2 = await s.q.tool("run_checks", { name: "read-file", path: "pay/retry.go" });
    assert.equal(chk2.isError, false, chk2.text);
    assert.match(chk2.text, /\/\/ fixed/);
    const badPath = await s.q.tool("run_checks", { name: "read-file", path: "../outside" });
    assert.equal(badPath.isError, true);
    assert.match(badPath.text, /\.\./);
    const outsideFile = join(w.root, "outside-secret.txt");
    writeFileSync(outsideFile, "outside-secret\n");
    symlinkSync(outsideFile, join(s.row.path, "pay", "link-out.go"));
    const badLink = await s.q.tool("run_checks", { name: "read-file", path: "pay/link-out.go" });
    assert.equal(badLink.isError, true);
    assert.match(badLink.text, /outside the worktree/);
    unlinkSync(join(s.row.path, "pay", "link-out.go"));
    // Passing path when pathArg is not true is refused.
    const noArg = await s.q.tool("run_checks", { name: "echo-ok", path: "pay/retry.go" });
    assert.equal(noArg.isError, true);
    assert.match(noArg.text, /does not accept a `path`/);

    // 4. Inspect with repo_status (status, diff against head).
    assert.equal(
      (await s.q.pre("mcp__fushi__repo_status", { mode: "status" }, "rs1")).permissionDecision,
      "allow",
    );
    const st = await s.q.tool("repo_status", { mode: "status" });
    assert.equal(st.isError, false, st.text);
    assert.match(st.text, /pay\/retry\.go/);
    await postTool(s.q, "mcp__fushi__repo_status", { mode: "status" }, "rs1", st.text);

    const diffHead = await s.q.tool("repo_status", { mode: "diff", against: "head" });
    assert.equal(diffHead.isError, false, diffHead.text);
    assert.match(diffHead.text, /\+\/\/ fixed/);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);

    // 5. Commit through fushid's `commit` tool (including shell metacharacters in message).
    const msg = "fix: retry once $(touch should-not-exist) `echo nope`\n\nBody with 'quotes' and \"double\".";
    assert.equal((await s.q.pre("mcp__fushi__commit", { message: msg }, "cm1")).permissionDecision, "allow");
    const cm = await s.q.tool("commit", { message: msg });
    assert.equal(cm.isError, false, cm.text);
    assert.match(cm.text, /^Committed [0-9a-f]{12} \([0-9a-f]{40}\) — 1 file changed:/);
    assert.match(cm.text, /M pay\/retry\.go/);
    await postTool(s.q, "mcp__fushi__commit", { message: msg }, "cm1", cm.text);
    assert.equal(existsSync(join(s.row.path, "should-not-exist")), false, "message never hit a shell");
    const loggedMsg = await git(["-C", s.row.path, "log", "-1", "--format=%B"]);
    assert.equal(loggedMsg.trim(), msg);

    // 6. Inspect diff against base and log through repo_status.
    const diffBase = await s.q.tool("repo_status", { mode: "diff", against: "base", stat: true });
    assert.equal(diffBase.isError, false, diffBase.text);
    assert.match(diffBase.text, /pay\/retry\.go/);
    const log = await s.q.tool("repo_status", { mode: "log", limit: 3 });
    assert.equal(log.isError, false, log.text);
    assert.match(log.text, /fix: retry once/);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false, "still clean after all run tools");

    // 7. Push goes with NO owner card.
    const p = await published(w.approvals, s.q, "push_branch", {});
    assert.equal(p.approval, undefined, "clean session pushes with no card");
    assert.equal(p.decision.permissionDecision, "allow");
    const pushed = await s.q.tool("push_branch", {});
    assert.equal(pushed.isError, false, pushed.text);
    assert.notEqual(await onOrigin(w.origin, s.row.branch), "");
  });

  it("clean session touching a sensitive path still needs the owner's card to push", async () => {
    const w = await world({ monoExtra: CHECKS_YAML, checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**", "AGENTS.md"] }));
    const s = await session(w);
    s.q.emit(init("sdk-clean-sensitive"));

    const agentsFile = join(s.row.path, "AGENTS.md");
    assert.equal(
      (await s.q.pre("Write", { file_path: agentsFile, content: "# Agents\nBe careful.\n" }, "w-agents"))
        .permissionDecision,
      "allow",
    );
    write(s.row.path, "AGENTS.md", "# Agents\nBe careful.\n");
    await postTool(s.q, "Write", { file_path: agentsFile, content: "# Agents\nBe careful.\n" }, "w-agents");
    const chk = await s.q.tool("run_checks", { name: "echo-ok" });
    assert.equal(chk.isError, false, chk.text);
    const cm = await s.q.tool("commit", { message: "docs: add AGENTS.md" });
    assert.equal(cm.isError, false, cm.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false, "still clean");

    const p = await published(w.approvals, s.q, "push_branch", {}, "deny");
    assert.ok(p.approval, "sensitive path still requires an owner card");
    assert.match(p.approval.action.detail, /AGENTS\.md/);
    assert.equal(await onOrigin(w.origin, s.row.branch), "");
  });

  it("commit with explicit paths stages only those paths and handles deleted tracked files", async () => {
    const w = await world({ checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-commit-paths"));

    write(s.row.path, "pay/a.go", "package pay\n// a\n");
    write(s.row.path, "pay/b.go", "package pay\n// b\n");
    const c1 = await s.q.tool("commit", { message: "feat: add a only", paths: ["pay/a.go"] });
    assert.equal(c1.isError, false, c1.text);
    assert.match(c1.text, /A pay\/a\.go/);
    assert.doesNotMatch(c1.text, /pay\/b\.go/);

    // Unstaged b.go still shows up in status.
    const st = await s.q.tool("repo_status", { mode: "status" });
    assert.match(st.text, /pay\/b\.go/);

    // Deleting a tracked file and naming it in `paths` succeeds.
    unlinkSync(join(s.row.path, "pay", "a.go"));
    const c2 = await s.q.tool("commit", { message: "chore: remove a", paths: ["pay/a.go"] });
    assert.equal(c2.isError, false, c2.text);
    assert.match(c2.text, /D pay\/a\.go/);

    // Escaping path in `paths` is refused.
    const cBad = await s.q.tool("commit", { message: "bad", paths: ["../escape"] });
    assert.equal(cBad.isError, true);
    assert.match(cBad.text, /\.\./);
  });

  it("run_checks fails closed on readsHome repos and strips secrets / session env vars", async () => {
    // 1. readsHome repo: run_checks refused.
    const rh = await world({
      monoExtra: `${CHECKS_YAML}    readsHome: true\n`,
      checkRunner: directRunner,
    });
    await approve(rh, brief({ paths: ["pay/**"] }));
    const sRh = await session(rh);
    sRh.q.emit(init("sdk-rh"));
    const rRh = await sRh.q.tool("run_checks", { name: "echo-ok" });
    assert.equal(rRh.isError, true);
    assert.match(rRh.text, /readsHome/);

    // 2. Environment built by fushid: no secret or arbitrary session var leaks.
    const root = mkdtempSync(join(tmpdir(), "fushi-check-env-"));
    try {
      const tree = join(root, "tree");
      mkdirSync(tree, { recursive: true });
      const res = await executeRepoCheck({
        runner: directRunner,
        name: "env",
        spec: [
          process.execPath,
          "-e",
          "console.log(JSON.stringify({secret: process.env.SECRET_TOKEN ?? null, extra: process.env.UNEXPECTED_VAR ?? null, nosys: process.env.GIT_CONFIG_NOSYSTEM ?? null}))",
        ],
        tree,
        sandbox: {
          tree,
          home: root,
          fushiHome: join(root, "fushi"),
          broadReadDenies: [],
          readAllows: [],
          hardReadDenies: [],
          hardWriteDenies: [],
          allowedHosts: [],
          deniedHosts: [],
        },
        env: {
          secrets: new Map([["SECRET_TOKEN", "super-secret-value"]]),
          baseEnv: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            SECRET_TOKEN: "super-secret-value",
            UNEXPECTED_VAR: "from-session",
          },
          never: [],
        },
        signal: new AbortController().signal,
      });
      assert.equal(res.ok, true, res.text);
      const parsed = JSON.parse(res.result?.stdout.trim() ?? "{}");
      assert.equal(parsed.secret, null, "secret env var stripped");
      assert.equal(parsed.extra, null, "session env var stripped");
      assert.equal(parsed.nosys, "1", "locked git env set");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("commit and repo_status: tree integrity checks and locked git environment", {
  concurrency: true,
}, () => {
  async function freshTree() {
    const w = await world({ checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init(`sdk-git-${s.sid}`));
    const repo = w.repos.get("mono");
    const cloneGitDirs = repo
      ? [...new Set([repo.gitDir, ...(repo.clone?.path ? [repo.clone.path] : [])])]
      : [];
    return { w, s, tree: s.row.path, cloneGitDirs };
  }

  it("refuses nested .git directory, file, symlink, and .GIT anywhere in the worktree", async () => {
    for (const [label, plant] of [
      [
        "nested dir",
        (tree: string) => {
          mkdirSync(join(tree, "sub", ".git"), { recursive: true });
        },
      ],
      [
        "nested file",
        (tree: string) => {
          write(tree, "sub/.git", "gitdir: /tmp/evil\n");
        },
      ],
      [
        "nested symlink",
        (tree: string) => {
          mkdirSync(join(tree, "sub"), { recursive: true });
          symlinkSync(join(tree, ".git"), join(tree, "sub", ".git"));
        },
      ],
      [
        "case variant .GIT",
        (tree: string) => {
          mkdirSync(join(tree, "sub", ".GIT"), { recursive: true });
        },
      ],
    ] as const) {
      const { s, tree } = await freshTree();
      write(tree, "pay/retry.go", "package pay\n// change\n");
      plant(tree);
      const cm = await s.q.tool("commit", { message: "should refuse" });
      assert.equal(cm.isError, true, `${label}: commit must refuse`);
      assert.match(cm.text, /nested `\.git`/, `${label}: ${cm.text}`);
      const st = await s.q.tool("repo_status", { mode: "status" });
      assert.equal(st.isError, true, `${label}: repo_status must refuse`);
      assert.match(st.text, /nested `\.git`/, `${label}: ${st.text}`);
    }
  });

  it("refuses foreign object alternates and http-alternates", async () => {
    const { s, tree } = await freshTree();
    write(tree, "pay/retry.go", "package pay\n// change\n");
    const foreign = mkdtempSync(join(tmpdir(), "fushi-foreign-obj-"));
    try {
      const altPath = join(tree, ".git", "objects", "info", "alternates");
      mkdirSync(join(tree, ".git", "objects", "info"), { recursive: true });
      writeFileSync(altPath, `${foreign}\n`);
      const cm1 = await s.q.tool("commit", { message: "foreign alt" });
      assert.equal(cm1.isError, true);
      assert.match(cm1.text, /borrows objects|alternates/);

      // Remove foreign alternates, plant http-alternates instead.
      unlinkSync(altPath);
      writeFileSync(join(tree, ".git", "objects", "info", "http-alternates"), "https://example.com/obj\n");
      const cm2 = await s.q.tool("commit", { message: "http alt" });
      assert.equal(cm2.isError, true);
      assert.match(cm2.text, /http-alternates/);
    } finally {
      rmSync(foreign, { recursive: true, force: true });
    }
  });

  it("refuses a git config fushid did not write and never runs hooks", async () => {
    // 1. Executable hooks in .git/hooks never run on commit.
    const { s, tree } = await freshTree();
    const marker = join(tree, "hook-ran.txt");
    mkdirSync(join(tree, ".git", "hooks"), { recursive: true });
    for (const hookName of ["pre-commit", "commit-msg", "post-commit"]) {
      const hp = join(tree, ".git", "hooks", hookName);
      writeFileSync(hp, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexit 1\n`);
      chmodSync(hp, 0o755);
    }
    write(tree, "pay/retry.go", "package pay\n// hook test\n");
    const ok = await s.q.tool("commit", { message: "feat: hooks disabled" });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(existsSync(marker), false, "no hook may run during commit");

    // 2. Unallowlisted key in .git/config is refused.
    const cfgPath = join(tree, ".git", "config");
    const origCfg = readFileSync(cfgPath, "utf8");
    writeFileSync(cfgPath, `${origCfg}\n[diff]\n\texternal = /bin/sh\n`);
    write(tree, "pay/retry.go", "package pay\n// cfg tampered\n");
    const badKey = await s.q.tool("commit", { message: "tampered config" });
    assert.equal(badKey.isError, true);
    assert.match(badKey.text, /key FUSHI did not write/);
    const badStatus = await s.q.tool("repo_status", { mode: "diff" });
    assert.equal(badStatus.isError, true);
    assert.match(badStatus.text, /key FUSHI did not write/);

    // 3. Changing core.hooksPath away from /dev/null is refused.
    writeFileSync(cfgPath, origCfg.replace("/dev/null", join(tree, ".git", "hooks")));
    const badHooks = await s.q.tool("commit", { message: "hooks path tampered" });
    assert.equal(badHooks.isError, true);
    assert.match(badHooks.text, /core\.hookspath/i);

    // 4. GIT_REDIRECTS (e.g. .git/commondir) is refused.
    writeFileSync(cfgPath, origCfg);
    writeFileSync(join(tree, ".git", "commondir"), "/tmp/elsewhere\n");
    const badRedirect = await s.q.tool("commit", { message: "commondir planted" });
    assert.equal(badRedirect.isError, true);
    assert.match(badRedirect.text, /commondir/);
  });

  it("repo_status runs with --no-ext-diff and --no-textconv and refuses escaping path", async () => {
    const { w, tree, cloneGitDirs } = await freshTree();
    const sandbox: GitToolSandbox = {
      tree,
      home: w.home,
      fushiHome: w.paths.home,
      cloneGitDirs,
      broadReadDenies: [w.home],
      readAllows: [],
      hardReadDenies: [],
      hardWriteDenies: [],
    };
    const runner = testGitToolRunner();
    write(tree, "pay/retry.go", "package pay\n// diff check\n");
    // .gitattributes requesting textconv/diff driver must be ignored because of --no-ext-diff --no-textconv.
    write(tree, ".gitattributes", "*.go diff=evil\n");
    const check = await checkWorktreeGit({ tree, cloneGitDirs, sandbox, runner, secrets: new Map() });
    assert.equal(check.ok, true, check.ok ? "" : check.reason);
    const diff = await repoStatusWorktree({
      tree,
      cloneGitDirs,
      sandbox,
      runner,
      mode: "diff",
      against: "head",
      secrets: new Map(),
    });
    assert.equal(diff.ok, true, diff.text);
    assert.match(diff.text, /\+\/\/ diff check/);

    // Path escape in repo_status is refused.
    const bad = await repoStatusWorktree({
      tree,
      cloneGitDirs,
      sandbox,
      runner,
      mode: "diff",
      path: "../outside",
      secrets: new Map(),
    });
    assert.equal(bad.ok, false);
    assert.match(bad.text, /\.\./);

    // Direct commitWorktree refuses empty / nothing-to-commit cleanly.
    const empty = await commitWorktree({
      tree,
      cloneGitDirs,
      sandbox,
      runner,
      message: "   ",
      secrets: new Map(),
    });
    assert.equal(empty.ok, false);
    assert.match(empty.text, /must not be empty/);

    // Global gitconfig pointing core.hooksPath / diff.external at evil scripts is ignored.
    const evilDir = mkdtempSync(join(tmpdir(), "fushi-evil-gitconfig-"));
    try {
      const marker = join(evilDir, "pwned.txt");
      const hookDir = join(evilDir, "hooks");
      mkdirSync(hookDir, { recursive: true });
      const hook = join(hookDir, "pre-commit");
      writeFileSync(hook, `#!/bin/sh\necho hook > ${JSON.stringify(marker)}\nexit 1\n`);
      chmodSync(hook, 0o755);
      const extDiff = join(evilDir, "ext-diff.sh");
      writeFileSync(extDiff, `#!/bin/sh\necho diff > ${JSON.stringify(marker)}\nexit 1\n`);
      chmodSync(extDiff, 0o755);
      const globalCfg = join(evilDir, ".gitconfig");
      writeFileSync(globalCfg, `[core]\n\thooksPath = ${hookDir}\n[diff]\n\texternal = ${extDiff}\n`);
      const poisonEnv = {
        ...process.env,
        HOME: evilDir,
        GIT_CONFIG_GLOBAL: globalCfg,
        GIT_EXTERNAL_DIFF: extDiff,
      };
      const safeDiff = await repoStatusWorktree({
        tree,
        cloneGitDirs,
        sandbox,
        runner,
        mode: "diff",
        against: "head",
        secrets: new Map(),
        baseEnv: poisonEnv,
      });
      assert.equal(safeDiff.ok, true, safeDiff.text);
      const safeCommit = await commitWorktree({
        tree,
        cloneGitDirs,
        sandbox,
        runner,
        message: "feat: ignore poisoned global gitconfig",
        secrets: new Map(),
        baseEnv: poisonEnv,
      });
      assert.equal(safeCommit.ok, true, safeCommit.text);
      assert.equal(existsSync(marker), false, "poisoned global config/hooks/ext-diff must never run");
    } finally {
      rmSync(evilDir, { recursive: true, force: true });
    }
  });
});

describe("Bash trust: git marks and extra Bash fields mark", { concurrency: true }, () => {
  it("Bash `git status` marks a coding session and then push_branch requires an owner card", async () => {
    const w = await world({ checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-bash-git"));

    const file = join(s.row.path, "pay", "retry.go");
    assert.equal(
      (await s.q.pre("Write", { file_path: file, content: "package pay\n// change\n" }, "w-bg"))
        .permissionDecision,
      "allow",
    );
    write(s.row.path, "pay/retry.go", "package pay\n// change\n");
    await postTool(s.q, "Write", { file_path: file, content: "package pay\n// change\n" }, "w-bg");
    const cm = await s.q.tool("commit", { message: "fix: change" });
    assert.equal(cm.isError, false, cm.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);

    // Running `git status` through Bash marks the session!
    const pre = await s.q.pre("Bash", { command: "git status" }, "bg1");
    assert.equal(pre.permissionDecision, "allow");
    await postTool(s.q, "Bash", pre.updatedInput ?? { command: "git status" }, "bg1");
    assert.equal(getSession(w.db, s.sid)?.outsideContent, true);
    assert.ok(
      getSession(w.db, s.sid)?.outsideSources.some((src) => src.includes("output of git")),
      JSON.stringify(getSession(w.db, s.sid)?.outsideSources),
    );

    // On the old clean process, further calls are denied while restarting into the marked variant.
    const stale = await s.q.pre("mcp__fushi__push_branch", {}, "p-stale");
    assert.equal(stale.permissionDecision, "deny");
    // Finish the turn and send a follow-up so the marked process starts; now push_branch MUST wait for a card.
    const queriesBefore = w.sdk.queries.length;
    s.q.emit(success());
    const row = getSession(w.db, s.sid);
    w.mgr.deliver(row?.episodeId ?? "", {
      dedupId: "git-next",
      chatId: row?.chatId ?? "",
      chatKind: "dm",
      messageId: "lark:om_git_next",
      sender: "lark:owner",
      senderIsOwner: true,
      text: "push it now",
      receivedAt: new Date(w.clock.now).toISOString(),
    });
    await waitUntil(() => w.sdk.queries.length > queriesBefore);
    const qMarked = w.sdk.last;
    qMarked.emit(init("sdk-bash-git-2"));
    const p = await published(w.approvals, qMarked, "push_branch", {}, "deny");
    assert.ok(p.approval, "marked session needs owner card to push");
  });

  it("background known-local Bash & its output stay clean; untrusted background, sandbox-off and extra fields mark", async () => {
    // 1. Known-local Bash with plain args, timeout, and run_in_background (true/false) ALL stay clean,
    //    and reading the clean background task's output_file via Read also stays clean (owner chose B, 2026-12-21).
    const wClean = await world({ checkRunner: directRunner });
    await approve(wClean, brief({ paths: ["pay/**"] }));
    const sClean = await session(wClean);
    sClean.q.emit(init("sdk-plain-bash"));
    for (const [id, input] of [
      ["b-plain", { command: "ls", description: "list" }],
      ["b-timeout", { command: "ls", timeout: 5000 }],
      ["b-bg-false", { command: "ls", run_in_background: false }],
      ["b-bg-true", { command: "ls", description: "bg list", timeout: 5000, run_in_background: true }],
    ] as const) {
      const d = await sClean.q.pre("Bash", input, id);
      assert.equal(d.permissionDecision, "allow", id);
      assert.ok(typeof (d.updatedInput as { timeout?: unknown }).timeout === "number");
      await postTool(sClean.q, "Bash", d.updatedInput as Record<string, unknown>, id);
      assert.equal(getSession(wClean.db, sClean.sid)?.outsideContent, false, `${id} must stay clean`);
    }
    // Emit task_started + task_notification for the clean background Bash call, then read its output_file with Read.
    // Claude Code writes background Bash output under the session's CLAUDE_CODE_TMPDIR (allowRead, outside the repo).
    const cliTmp = sClean.q.options.env?.CLAUDE_CODE_TMPDIR ?? sClean.q.options.env?.TMPDIR;
    assert.ok(cliTmp, "coding session has CLAUDE_CODE_TMPDIR");
    const bgOut = join(cliTmp, "tasks", "bg-ls-1.output");
    mkdirSync(dirname(bgOut), { recursive: true });
    writeFileSync(bgOut, "pay\n");
    sClean.q.emit(
      taskStarted("bg-ls-1", { type: "local_bash", toolUseId: "b-bg-true" }),
      taskNotification("bg-ls-1", "completed", { toolUseId: "b-bg-true", outputFile: bgOut }),
    );
    await settle(5);
    const dReadOut = await sClean.q.pre("Read", { file_path: bgOut }, "r-bg-out");
    assert.equal(dReadOut.permissionDecision, "allow", "Read of clean background Bash output_file allowed");
    await postTool(sClean.q, "Read", { file_path: bgOut }, "r-bg-out");
    assert.equal(
      getSession(wClean.db, sClean.sid)?.outsideContent,
      false,
      "Read of clean background Bash output_file must stay clean",
    );
    // Also exercise the PostToolUse structured tool_response path ({ backgroundTaskId, output_file }).
    const bgOut2 = join(cliTmp, "tasks", "bg-ls-2.output");
    writeFileSync(bgOut2, "pay\n");
    const dBg2 = await sClean.q.pre("Bash", { command: "ls", run_in_background: true }, "b-bg-resp");
    assert.equal(dBg2.permissionDecision, "allow");
    await postTool(sClean.q, "Bash", dBg2.updatedInput as Record<string, unknown>, "b-bg-resp", {
      backgroundTaskId: "bg-ls-2",
      output_file: bgOut2,
    });
    const dReadOut2 = await sClean.q.pre("Read", { file_path: bgOut2 }, "r-bg-out-2");
    assert.equal(dReadOut2.permissionDecision, "allow");
    await postTool(sClean.q, "Read", { file_path: bgOut2 }, "r-bg-out-2");
    assert.equal(
      getSession(wClean.db, sClean.sid)?.outsideContent,
      false,
      "Read of background output_file recorded via PostToolUse tool_response must stay clean",
    );
    // Reading an unrecorded file in cliTmp still fails closed and marks.
    const bgUnknown = join(cliTmp, "tasks", "bg-unknown.output");
    writeFileSync(bgUnknown, "untrusted\n");
    const dReadUnk = await sClean.q.pre("Read", { file_path: bgUnknown }, "r-bg-unk");
    assert.equal(dReadUnk.permissionDecision, "allow");
    await postTool(sClean.q, "Read", { file_path: bgUnknown }, "r-bg-unk");
    assert.equal(
      getSession(wClean.db, sClean.sid)?.outsideContent,
      true,
      "Read of an unrecorded file in cliTmp must mark",
    );

    // 2. X1 background content readers, untrusted background commands, sandbox-off (true or false),
    //    and any unknown field STILL mark end-to-end (while foreground content reader stays clean).
    const wFg = await world({ checkRunner: directRunner });
    await approve(wFg, brief({ paths: ["pay/**"] }));
    const sFg = await session(wFg);
    sFg.q.emit(init("sdk-fg-cat"));
    const dFg = await sFg.q.pre("Bash", { command: "cat pay/retry.go" }, "b-fg-cat");
    assert.equal(dFg.permissionDecision, "allow");
    await postTool(sFg.q, "Bash", dFg.updatedInput as Record<string, unknown>, "b-fg-cat");
    assert.equal(getSession(wFg.db, sFg.sid)?.outsideContent, false, "foreground cat must stay clean");

    for (const [label, input] of [
      [
        "X1 background sleep + cat nonexistent",
        { command: "sleep 60; cat notes.txt", run_in_background: true },
      ],
      ["X1 background cat tracked", { command: "cat pay/retry.go", run_in_background: true }],
      ["X1 background wc tracked", { command: "wc -l pay/retry.go", run_in_background: true }],
      ["X1 background grep tracked", { command: "grep retry pay/retry.go", run_in_background: true }],
      ["X1 background redirect", { command: "tr a b < pay/retry.go", run_in_background: true }],
      ["untrusted background git", { command: "git status", run_in_background: true }],
      ["dangerouslyDisableSandbox true", { command: "ls", dangerouslyDisableSandbox: true }],
      ["dangerouslyDisableSandbox false", { command: "ls", dangerouslyDisableSandbox: false }],
      [
        "background + dangerouslyDisableSandbox",
        { command: "ls", run_in_background: true, dangerouslyDisableSandbox: true },
      ],
      ["arbitrary extra field", { command: "ls", unknown_opt: "x" }],
    ] as const) {
      const w = await world({ checkRunner: directRunner });
      await approve(w, brief({ paths: ["pay/**"] }));
      const s = await session(w);
      s.q.emit(init(`sdk-bash-${label}`));
      const d = await s.q.pre("Bash", input, "b1");
      assert.equal(d.permissionDecision, "allow", label);
      await postTool(s.q, "Bash", d.updatedInput as Record<string, unknown>, "b1");
      assert.equal(getSession(w.db, s.sid)?.outsideContent, true, `${label} must mark`);
    }

    // 3. Direct unit check on bashTrust.
    const places = { home: "/nonexistent-home", cwd: "/tmp", folders: [], repos: [] };
    assert.equal((await bashTrust({ command: "ls", run_in_background: true }, places)).trusted, true);
    assert.equal((await bashTrust({ command: "ls", timeout: 5000 }, places)).trusted, true);
    assert.equal(
      (await bashTrust({ command: "git status", run_in_background: true }, places)).trusted,
      false,
    );
    assert.equal(
      (await bashTrust({ command: "ls", dangerouslyDisableSandbox: true }, places)).trusted,
      false,
    );
    assert.equal(
      (await bashTrust({ command: "ls", dangerouslyDisableSandbox: false }, places)).trusted,
      false,
    );
    assert.equal((await bashTrust({ command: "ls", unknown_opt: "x" }, places)).trusted, false);
    assert.equal((await bashTrust({ command: "ls", description: "ok" }, places)).trusted, true);
  });
});

describe("[mac] macCheckRunner: real Seatbelt confinement and HostProxy denied hosts", {
  skip: NO_REAL_SANDBOX || NO_LOOPBACK,
}, () => {
  it("confines writes to the worktree, protects .git/hooks, denies secrets, and filters denied hosts", async () => {
    const root = mkdtempSync(join(tmpdir(), "fushi-mac-check-"));
    const tree = join(root, "tree");
    const outside = join(root, "outside");
    const secretsDir = join(root, "secrets");
    const scratch = join(root, "scratch");
    try {
      mkdirSync(join(tree, ".git", "hooks"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      mkdirSync(secretsDir, { recursive: true });
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(tree, "hello.txt"), "hello-worktree\n");
      writeFileSync(join(secretsDir, "token.txt"), "secret-data\n");

      const probe = [
        "const fs = require('node:fs');",
        "const out = {};",
        "out.readTree = fs.readFileSync('hello.txt', 'utf8').trim();",
        "fs.writeFileSync('created.txt', 'ok');",
        "out.writeTree = fs.existsSync('created.txt');",
        `try { fs.writeFileSync(${JSON.stringify(join(outside, "escape.txt"))}, 'bad'); out.writeOutside = 'ALLOWED'; } catch (e) { out.writeOutside = e.code; }`,
        `try { fs.writeFileSync(${JSON.stringify(join(tree, ".git", "hooks", "pre-commit"))}, 'bad'); out.writeHook = 'ALLOWED'; } catch (e) { out.writeHook = e.code; }`,
        `try { fs.readFileSync(${JSON.stringify(join(secretsDir, "token.txt"))}, 'utf8'); out.readSecret = 'ALLOWED'; } catch (e) { out.readSecret = e.code; }`,
        "console.log(JSON.stringify(out));",
      ].join(" ");

      const res = await executeRepoCheck({
        runner: macCheckRunner(),
        name: "probe",
        spec: [process.execPath, "-e", probe],
        tree,
        sandbox: {
          tree,
          home: join(root, "home"),
          fushiHome: join(root, "fushi"),
          broadReadDenies: [],
          readAllows: [],
          hardReadDenies: [secretsDir],
          hardWriteDenies: [],
          allowedHosts: [],
          deniedHosts: [],
        },
        env: {
          secrets: new Map(),
          baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          never: [],
        },
        signal: new AbortController().signal,
      });
      assert.equal(res.ok, true, res.text);
      const got = JSON.parse(res.result?.stdout.trim() ?? "{}");
      assert.equal(got.readTree, "hello-worktree");
      assert.equal(got.writeTree, true);
      assert.equal(got.writeOutside, "EPERM", "writes outside worktree blocked");
      assert.equal(got.writeHook, "EPERM", "writes to .git/hooks blocked");
      assert.equal(got.readSecret, "EPERM", "reads of secretsDir blocked");
      assert.equal(existsSync(join(outside, "escape.txt")), false);

      // HostProxy with denied subdomain blocks the denied host even when parent wildcard is allowed.
      const proxy = new HostProxy({
        allowed: ["*.example.internal"],
        denied: ["multi.example.internal"],
      });
      const port = await proxy.start();
      try {
        const raw = await spawnProcess(
          [
            process.execPath,
            "-e",
            `const net = require('node:net'); const s = net.connect(${port}, '127.0.0.1', () => s.write('CONNECT multi.example.internal:443 HTTP/1.1\\r\\nHost: multi.example.internal:443\\r\\n\\r\\n')); s.on('data', d => { process.stdout.write(d.toString().split('\\r\\n')[0]); s.end(); });`,
          ],
          { env: { kind: "allowlist" }, secrets: new Map(), timeoutMs: 5000 },
        );
        assert.match(raw.stdout.text, /403 Forbidden/);
      } finally {
        await proxy.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Review fixes B1 & B2: .git symlink refusal, plumbing commit, and fixed error wording", {
  concurrency: true,
}, () => {
  async function writeClean(
    s: Awaited<ReturnType<typeof session>>,
    rel: string,
    content: string,
    id: string,
  ) {
    const abs = join(s.row.path, rel);
    assert.equal((await s.q.pre("Write", { file_path: abs, content }, id)).permissionDecision, "allow");
    write(s.row.path, rel, content);
    await postTool(s.q, "Write", { file_path: abs, content }, id);
  }

  it("B1: refuses symlinked .git/COMMIT_EDITMSG, .git/logs/HEAD and .git/objects/*; outside target untouched", async () => {
    const w = await world({ checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-b1-symlinks"));

    await writeClean(s, "pay/retry.go", "package pay\n// b1 test\n", "w-b1");
    const outsideTarget = join(w.root, "owner-ssh-config");
    const original = "Host *\n  User owner\n";
    writeFileSync(outsideTarget, original);

    // 1. Symlinked .git/COMMIT_EDITMSG -> refused, outside file untouched.
    const editMsg = join(s.row.path, ".git", "COMMIT_EDITMSG");
    symlinkSync(outsideTarget, editMsg);
    const r1 = await s.q.tool("commit", { message: "OVERWRITE PAYLOAD" });
    assert.equal(r1.isError, true);
    assert.match(r1.text, /symlink/i);
    assert.equal(readFileSync(outsideTarget, "utf8"), original, "outside file must never be overwritten");
    unlinkSync(editMsg);

    // 2. Symlinked .git/logs/HEAD -> refused, outside file untouched.
    const logHead = join(s.row.path, ".git", "logs", "HEAD");
    rmSync(logHead, { force: true });
    mkdirSync(join(s.row.path, ".git", "logs"), { recursive: true });
    symlinkSync(outsideTarget, logHead);
    const r2 = await s.q.tool("commit", { message: "APPEND PAYLOAD" });
    assert.equal(r2.isError, true);
    assert.match(r2.text, /symlink/i);
    assert.equal(readFileSync(outsideTarget, "utf8"), original, "outside file must never be appended to");
    unlinkSync(logHead);

    // 3. Symlinked .git/objects/ff -> refused.
    const objLink = join(s.row.path, ".git", "objects", "ff");
    symlinkSync(w.root, objLink);
    const r3 = await s.q.tool("commit", { message: "OBJECT DIR ESCAPE" });
    assert.equal(r3.isError, true);
    assert.match(r3.text, /symlink/i);
    unlinkSync(objLink);

    // 4. Plumbing commit succeeds cleanly, creates NO .git/COMMIT_EDITMSG and appends NO reflog.
    const reflogBefore = existsSync(logHead) ? readFileSync(logHead, "utf8") : undefined;
    const ok = await s.q.tool("commit", { message: "feat: plumbing commit" });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(existsSync(editMsg), false, "plumbing commit must never create .git/COMMIT_EDITMSG");
    const reflogAfter = existsSync(logHead) ? readFileSync(logHead, "utf8") : undefined;
    assert.equal(reflogAfter, reflogBefore, "plumbing commit must never append to reflogs");
  });

  it("B2: refuses symlinked .git/shallow & .git/packed-refs and never echoes git stderr", async () => {
    const w = await world({ checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-b2-stderr"));

    const secretFile = join(w.root, "owner-netrc");
    const secretLine = "machine example.com login me password TOPSECRET-B2-TOKEN";
    writeFileSync(secretFile, `${secretLine}\n`);

    // 1. Symlinked .git/shallow -> refused with no secret leaked.
    const shallow = join(s.row.path, ".git", "shallow");
    symlinkSync(secretFile, shallow);
    for (const mode of ["status", "diff", "log"] as const) {
      const r = await s.q.tool("repo_status", { mode });
      assert.equal(r.isError, true);
      assert.doesNotMatch(r.text, /TOPSECRET-B2-TOKEN/);
      assert.match(r.text, /symlink/i);
    }
    unlinkSync(shallow);

    // 2. Symlinked .git/packed-refs (with loose ref removed) -> refused with no secret leaked.
    const packed = join(s.row.path, ".git", "packed-refs");
    const hadPacked = existsSync(packed) ? readFileSync(packed, "utf8") : undefined;
    rmSync(packed, { force: true });
    symlinkSync(secretFile, packed);
    const rPacked = await s.q.tool("repo_status", { mode: "status" });
    assert.equal(rPacked.isError, true);
    assert.doesNotMatch(rPacked.text, /TOPSECRET-B2-TOKEN/);
    assert.match(rPacked.text, /symlink/i);
    unlinkSync(packed);
    if (hadPacked !== undefined) writeFileSync(packed, hadPacked);

    // 3. Independently of symlinks: a plain corrupt .git/shallow makes git print the file's first line on stderr,
    //    and repo_status / commit MUST return fixed fushid wording without echoing git stderr.
    const payload = "CORRUPT-SHALLOW-STDERR-SENTINEL-42";
    writeFileSync(shallow, `${payload}\n`);
    const st = await s.q.tool("repo_status", { mode: "status" });
    assert.equal(st.isError, true);
    assert.doesNotMatch(st.text, /CORRUPT-SHALLOW-STDERR-SENTINEL-42/);
    assert.doesNotMatch(st.text, /bad shallow line/i);
    assert.match(
      st.text,
      /repo_status (\(status\) failed \(exit \d+\)|refused: worktree index status could not be inspected)/,
    );

    await writeClean(s, "pay/retry.go", "package pay\n// shallow err\n", "w-b2");
    const cm = await s.q.tool("commit", { message: "feat: should not leak stderr" });
    assert.equal(cm.isError, true);
    assert.doesNotMatch(cm.text, /CORRUPT-SHALLOW-STDERR-SENTINEL-42/);
    assert.doesNotMatch(cm.text, /bad shallow line/i);
    rmSync(shallow, { force: true });
  });
});

describe("Review fix S1: untrusted tree content marks on commit and repo_status; clean run_checks writes stay clean", {
  concurrency: true,
}, () => {
  async function writeClean(
    s: Awaited<ReturnType<typeof session>>,
    rel: string,
    content: string,
    id: string,
  ) {
    const abs = join(s.row.path, rel);
    assert.equal((await s.q.pre("Write", { file_path: abs, content }, id)).permissionDecision, "allow");
    write(s.row.path, rel, content);
    await postTool(s.q, "Write", { file_path: abs, content }, id);
  }

  it("marks when repo_status diff or commit surfaces tree edits the session did not write (e.g. setup)", async () => {
    // 1. External modification of a tracked file marks on `repo_status { mode: "diff" }`, naming the path.
    const w1 = await world({ checkRunner: directRunner });
    await approve(w1, brief({ paths: ["pay/**"] }));
    const s1 = await session(w1);
    s1.q.emit(init("sdk-s1-diff"));
    write(s1.row.path, "pay/retry.go", "package pay\n// written by setup\n");
    const diff = await s1.q.tool("repo_status", { mode: "diff", against: "head" });
    assert.equal(diff.isError, false, diff.text);
    assert.match(diff.text, /written by setup/);
    assert.equal(getSession(w1.db, s1.sid)?.outsideContent, true, "unvouched diff must mark");
    assert.ok(
      getSession(w1.db, s1.sid)?.outsideSources.some((src) => src.includes("pay/retry.go")),
      JSON.stringify(getSession(w1.db, s1.sid)?.outsideSources),
    );

    // 2. External untracked file marks on `commit`, naming the path.
    const w2 = await world({ checkRunner: directRunner });
    await approve(w2, brief({ paths: ["pay/**"] }));
    const s2 = await session(w2);
    s2.q.emit(init("sdk-s1-commit"));
    write(s2.row.path, "pay/generated.go", "package pay\n// setup dropped this\n");
    const cm = await s2.q.tool("commit", { message: "feat: include setup file" });
    assert.equal(cm.isError, false, cm.text);
    assert.equal(getSession(w2.db, s2.sid)?.outsideContent, true, "committing unvouched file must mark");
    assert.ok(
      getSession(w2.db, s2.sid)?.outsideSources.some((src) => src.includes("pay/generated.go")),
      JSON.stringify(getSession(w2.db, s2.sid)?.outsideSources),
    );

    // 3. Staged index differing from the clean working-tree file marks on `diff --against staged`.
    const w3 = await world({ checkRunner: directRunner });
    await approve(w3, brief({ paths: ["pay/**"] }));
    const s3 = await session(w3);
    s3.q.emit(init("sdk-s1-staged"));
    write(s3.row.path, "pay/retry.go", "package pay\n// secret in index only\n");
    await git(["-C", s3.row.path, "add", "pay/retry.go"]);
    await writeClean(s3, "pay/retry.go", "package pay\n// clean worktree\n", "w-s1-3");
    const stagedDiff = await s3.q.tool("repo_status", { mode: "diff", against: "staged" });
    assert.equal(stagedDiff.isError, false, stagedDiff.text);
    assert.equal(getSession(w3.db, s3.sid)?.outsideContent, true, "index-vs-worktree mismatch must mark");
    assert.ok(
      getSession(w3.db, s3.sid)?.outsideSources.some((src) => src.includes("pay/retry.go")),
      JSON.stringify(getSession(w3.db, s3.sid)?.outsideSources),
    );

    // 4. Unvouched commit on branch (not created by clean `commit`) marks `diff --against base` and `log`.
    const w4 = await world({ checkRunner: directRunner });
    await approve(w4, brief({ paths: ["pay/**"] }));
    const s4 = await session(w4);
    s4.q.emit(init("sdk-s1-unvouched-commit"));
    write(s4.row.path, "pay/retry.go", "package pay\n// external commit\n");
    await git(["-C", s4.row.path, "add", "pay/retry.go"]);
    await git(["-C", s4.row.path, "commit", "-qm", "external commit"]);
    const baseDiff = await s4.q.tool("repo_status", { mode: "diff", against: "base" });
    assert.equal(baseDiff.isError, false, baseDiff.text);
    assert.equal(getSession(w4.db, s4.sid)?.outsideContent, true, "unvouched commit in diff base must mark");
  });

  it("records files newly written by clean run_checks into cleanWrites, without vouching for pre-existing setup files", async () => {
    const js = JSON.stringify(
      "require('node:fs').writeFileSync('pay/check-out.go', 'package pay\\n// from check\\n')",
    );
    const CHECKS_YAML = [
      "    checks:",
      `      gen: [${JSON.stringify(process.execPath)}, -e, ${js}]`,
      "",
    ].join("\n");
    const w = await world({ monoExtra: CHECKS_YAML, checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-s1-check-writes"));

    // Pre-existing file created outside the session (simulating setup).
    write(s.row.path, "pay/setup-out.go", "package pay\n// from setup\n");

    const chk = await s.q.tool("run_checks", { name: "gen" });
    assert.equal(chk.isError, false, chk.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);

    // Committing only the check-written file stays clean.
    const cm1 = await s.q.tool("commit", { message: "feat: check output", paths: ["pay/check-out.go"] });
    assert.equal(cm1.isError, false, cm1.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false, "check-written file stays clean");

    // Committing the pre-existing setup file marks!
    const cm2 = await s.q.tool("commit", { message: "feat: setup output", paths: ["pay/setup-out.go"] });
    assert.equal(cm2.isError, false, cm2.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, true, "pre-existing setup file still marks");
  });
});

describe("Review fix S2: run_checks network floor reaches only the repo's private hosts", {
  concurrency: true,
}, () => {
  it("excludes internalHosts and docHosts from run_checks even when coding Bash sandbox allows them", async () => {
    const seen: CheckRunRequest[] = [];
    const capturingRunner: CheckRunner = {
      run: async (req) => {
        seen.push(req);
        return {
          ok: true,
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          stdout: "ok\n",
          stderr: "",
          deniedHosts: [],
          durationMs: 1,
        };
      },
    };
    const w = await world({
      persona: {
        sessions: {
          internalHosts: ["int.example.internal"],
          docHosts: ["docs.example.internal"],
          hostKinds: {
            private: ["int.example.internal", "docs.example.internal", "mirror.example.internal"],
            multiTenant: ["multi.example.test"],
          },
        },
      },
      monoExtra: [
        "    hosts: [mirror.example.internal, multi.example.test]",
        "    checks:",
        `      ok: [${JSON.stringify(process.execPath)}, -e, "console.log('ok')"]`,
        "",
      ].join("\n"),
      checkRunner: capturingRunner,
    });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-s2-hosts"));

    const res = await s.q.tool("run_checks", { name: "ok" });
    assert.equal(res.isError, false, res.text);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]?.sandbox.allowedHosts, ["mirror.example.internal"]);
    assert.ok(seen[0]?.sandbox.deniedHosts.includes("multi.example.test"));
    assert.equal(seen[0]?.sandbox.allowedHosts.includes("int.example.internal"), false);
    assert.equal(seen[0]?.sandbox.allowedHosts.includes("docs.example.internal"), false);
  });
});

describe("Review fix S4: async nested-.git walk skips gitignored folders and names limits clearly", {
  concurrency: true,
}, () => {
  it("skips gitignored folders (even with a nested .git inside node_modules) without blocking the event loop", async () => {
    const w = await world({ checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-s4-ignored"));

    const tree = s.row.path;
    const repo = w.repos.current().find((r) => r.id === "mono");
    const cloneGitDirs = repo
      ? [...new Set([repo.gitDir, ...(repo.clone?.path ? [repo.clone.path] : [])])]
      : [];
    const sandbox: GitToolSandbox = {
      tree,
      home: w.home,
      fushiHome: w.paths.home,
      cloneGitDirs,
      broadReadDenies: [w.home],
      readAllows: [],
      hardReadDenies: [],
      hardWriteDenies: [],
    };
    const runner = testGitToolRunner();

    write(tree, ".gitignore", ".worktrees/\nnode_modules/\n");
    // Create a nested .git AND hundreds of files inside gitignored node_modules.
    mkdirSync(join(tree, "node_modules", "pkg", ".git"), { recursive: true });
    for (let i = 0; i < 60; i++) write(tree, `node_modules/pkg/f${i}.js`, `// ${i}\n`);

    let timerTicks = 0;
    const timer = setInterval(() => {
      timerTicks++;
    }, 5);
    try {
      const ok = await checkWorktreeGit({ tree, cloneGitDirs, sandbox, runner, secrets: new Map() });
      assert.equal(ok.ok, true, ok.ok ? "" : ok.reason);
    } finally {
      clearInterval(timer);
    }
    assert.ok(timerTicks >= 1, "async walk must yield to the event loop");

    // Non-ignored nested .git is still refused even when node_modules is ignored.
    mkdirSync(join(tree, "pay", "sub", ".git"), { recursive: true });
    const bad = await checkWorktreeGit({ tree, cloneGitDirs, sandbox, runner, secrets: new Map() });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.match(bad.reason, /nested `\.git`.*pay\/sub\/\.git/);
    rmSync(join(tree, "pay", "sub"), { recursive: true, force: true });

    // Exceeding walkMaxEntries returns a refusal naming the limit and Bash git fallback.
    for (let i = 0; i < 12; i++) write(tree, `pay/extra-${i}.go`, `package pay\n// ${i}\n`);
    const tooBig = await checkWorktreeGit({
      tree,
      cloneGitDirs,
      sandbox,
      runner,
      walkMaxEntries: 5,
      secrets: new Map(),
    });
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) {
      assert.match(tooBig.reason, /more than 5 non-ignored entries/);
      assert.match(tooBig.reason, /Bash git/);
    }

    // Populated submodule gitlink (160000) is refused with a clear policy message.
    const headSha = await git(["-C", tree, "rev-parse", "HEAD"]);
    await git(["-C", tree, "update-index", "--add", "--cacheinfo", `160000,${headSha},submod`]);
    mkdirSync(join(tree, "submod"), { recursive: true });
    write(tree, ".gitignore", ".worktrees/\nnode_modules/\nsubmod/\n");
    mkdirSync(join(tree, "submod", ".git"), { recursive: true });
    const subRefused = await checkWorktreeGit({ tree, cloneGitDirs, sandbox, runner, secrets: new Map() });
    assert.equal(subRefused.ok, false);
    if (!subRefused.ok) {
      assert.match(subRefused.reason, /populated submodule.*submod/);
      assert.match(subRefused.reason, /out of scope/);
    }
  });
});

describe("Review notes N2, N3, N4, N5: path syntax, HEAD/base/replace checks, head+tail capture, checkout & readsHome card", {
  concurrency: true,
}, () => {
  it("N2: refuses @/+ paths, formats folders as ./<rel>, enforces expanded vendored list and GIT_LITERAL_PATHSPECS", async () => {
    const root = mkdtempSync(join(tmpdir(), "fushi-n2-"));
    try {
      mkdirSync(join(root, "pay"), { recursive: true });
      writeFileSync(join(root, "@args.txt"), "-c /etc/hosts\n");
      writeFileSync(join(root, "+flag.txt"), "x\n");
      writeFileSync(join(root, "pay", "a.go"), "package pay\n");

      // Leading @ and + refused.
      assert.equal(validateWorktreePath(root, "@args.txt").ok, false);
      assert.equal(validateWorktreePath(root, "+flag.txt").ok, false);

      // Directory gets `./` prefix when dirDotSlash is true.
      const dir = validateWorktreePath(root, "pay", { dirDotSlash: true });
      assert.equal(dir.ok, true);
      if (dir.ok) assert.equal(dir.arg, "./pay");

      // Expanded forbidden dependency/vendored folders refused.
      for (const seg of [
        ".pnpm",
        "Pods",
        "Carthage",
        "venv",
        "site-packages",
        ".tox",
        ".gradle",
        "jspm_packages",
        "__pypackages__",
        ".bundle",
      ]) {
        mkdirSync(join(root, seg), { recursive: true });
        writeFileSync(join(root, seg, "x.txt"), "x\n");
        const r = validateWorktreePath(root, `${seg}/x.txt`);
        assert.equal(r.ok, false, `${seg} must be refused`);
      }

      // GIT_LITERAL_PATHSPECS=1: missing glob `pay/r*` is NOT expanded by git ls-files / add.
      const w = await world({ checkRunner: directRunner });
      await approve(w, brief({ paths: ["pay/**"] }));
      const s = await session(w);
      s.q.emit(init("sdk-n2-glob"));
      const globCommit = await s.q.tool("commit", { message: "bad glob", paths: ["pay/r*"] });
      assert.equal(globCommit.isError, true);
      assert.match(globCommit.text, /not tracked by git/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("N3: refuses HEAD branch mismatch, detached HEAD, non-ancestor baseRef, and ignores refs/replace", async () => {
    const w = await world({ checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-n3-refs"));
    const tree = s.row.path;
    const repo = w.repos.current().find((r) => r.id === "mono");
    const cloneGitDirs = repo
      ? [...new Set([repo.gitDir, ...(repo.clone?.path ? [repo.clone.path] : [])])]
      : [];
    const sandbox: GitToolSandbox = {
      tree,
      home: w.home,
      fushiHome: w.paths.home,
      cloneGitDirs,
      broadReadDenies: [w.home],
      readAllows: [],
      hardReadDenies: [],
      hardWriteDenies: [],
    };
    const runner = testGitToolRunner();

    // 1. Expected branch mismatch refused.
    const wrongBranch = await checkWorktreeGit({
      tree,
      cloneGitDirs,
      sandbox,
      runner,
      expectedBranch: "fushi/other-branch",
      secrets: new Map(),
    });
    assert.equal(wrongBranch.ok, false);
    if (!wrongBranch.ok) assert.match(wrongBranch.reason, /instead of the recorded branch/);

    // 2. Detached HEAD refused.
    const origHead = readFileSync(join(tree, ".git", "HEAD"), "utf8");
    const headSha = await git(["-C", tree, "rev-parse", "HEAD"]);
    writeFileSync(join(tree, ".git", "HEAD"), `${headSha}\n`);
    const detached = await checkWorktreeGit({ tree, cloneGitDirs, sandbox, runner, secrets: new Map() });
    assert.equal(detached.ok, false);
    if (!detached.ok) assert.match(detached.reason, /refs\/heads\//);
    writeFileSync(join(tree, ".git", "HEAD"), origHead);

    // 3. Non-ancestor baseRef refused (orphan commit on branch).
    const emptyTree = await git(["-C", tree, "hash-object", "-t", "tree", "/dev/null"]);
    const orphan = await git(["-C", tree, "commit-tree", emptyTree, "-m", "orphan"]);
    const nonAnc = await checkWorktreeGit({
      tree,
      cloneGitDirs,
      sandbox,
      runner,
      baseRef: orphan,
      secrets: new Map(),
    });
    assert.equal(nonAnc.ok, false);
    if (!nonAnc.ok) assert.match(nonAnc.reason, /does not descend from the recorded base commit/);

    // 4. refs/replace/<headSha> is ignored by GIT_NO_REPLACE_OBJECTS=1.
    await git(["-C", tree, "update-ref", `refs/replace/${headSha}`, orphan]);
    const log = await repoStatusWorktree({
      tree,
      cloneGitDirs,
      sandbox,
      runner,
      mode: "log",
      limit: 5,
      secrets: new Map(),
    });
    assert.equal(log.ok, true, log.text);
    assert.doesNotMatch(log.text, /orphan/);
    assert.match(log.text, /init/);
  });

  it("N5: headTail capture preserves opening lines and failing tail summary; readsHome card & checkout prompt", async () => {
    // 1. headTail capture keeps head + tail + omission marker.
    const run = await spawnProcess(
      [
        process.execPath,
        "-e",
        "for (let i = 1; i <= 100; i++) console.log('line-' + i + (i === 100 ? ' FAIL_SUMMARY_TAIL' : ''));",
      ],
      {
        env: { kind: "allowlist" },
        secrets: new Map(),
        cwd: process.cwd(),
        timeoutMs: 10_000,
        capture: { bytes: 4096, lines: 20, mode: "headTail" },
        stderrCapture: { bytes: 4096, lines: 20, mode: "headTail" },
      },
    );
    assert.equal(run.stdout.truncated, true);
    assert.match(run.stdout.text, /line-1\n/);
    assert.match(run.stdout.text, /\.\.\. \[omitted \d+ lines, \d+ bytes\] \.\.\./);
    assert.match(run.stdout.text, /line-100 FAIL_SUMMARY_TAIL/);

    // 2. config_request for readsHome repo with checks says run_checks stays disabled.
    const dir = mkdtempSync(join(tmpdir(), "fushi-n5-card-"));
    try {
      const personaDir = join(dir, "personas", "fushi");
      mkdirSync(personaDir, { recursive: true });
      const configFile = join(personaDir, "config.yaml");
      const reposFile = join(dir, "repos.yaml");
      writeFileSync(configFile, "voice:\n  on: true\n", { mode: 0o600 });
      writeFileSync(
        reposFile,
        [
          "repos:",
          "  - id: rh",
          "    name: RH",
          "    purpose: test repo",
          "    remote: https://code.example/acme/rh.git",
          "    defaultBranch: main",
          "    allow: code",
          "    readsHome: true",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      const reqs = new ConfigRequests({
        files: { config: configFile, repos: reposFile },
        paths: {
          persona: "fushi",
          personaDir,
          home: dir,
          reposDir: join(dir, "repos"),
          worktreesDir: join(dir, "worktrees"),
        },
        restart: () => {},
      });
      const planned = reqs.plan({
        action: "change",
        file: "repos",
        ops: [{ op: "set", path: ["repos", "rh", "checks"], value: { test: ["go", "test", "./..."] } }],
      });
      assert.equal(planned.ok, true, planned.ok ? "" : planned.reason);
      if (planned.ok) {
        assert.match(planned.plan.shown.detail, /disabled while `readsHome: true`/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 3. Checkout-layout coding session does NOT receive `checksBlock` even when repo declares `checks`.
    const w = await world({
      monoExtra: `    checks:\n      ok: [${JSON.stringify(process.execPath)}, -e, "console.log('ok')"]\n`,
      checkRunner: directRunner,
    });
    const cs = await checkoutSession(w);
    const sp = cs.q.options.systemPrompt as { append?: string };
    assert.doesNotMatch(sp.append ?? "", /The repo's checks \(declared in repos\.yaml\)/);
  });
});

describe("[mac] Review fixes B1, B2, S3 & N1: real Seatbelt git sandbox, leftover reap, FUSHI_RUN, and clone ref denies", {
  skip: NO_REAL_SANDBOX || NO_LOOPBACK,
}, () => {
  it("B1 & B2 [mac]: macGitToolRunner blocks writing/reading through .git symlinks even without checkWorktreeGit", async () => {
    const root = mkdtempSync(join(tmpdir(), "fushi-mac-git-"));
    const tree = join(root, "tree");
    const home = join(root, "home");
    const fushiHome = join(root, "fushi");
    const secretsDir = join(fushiHome, "secrets");
    try {
      mkdirSync(tree, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(secretsDir, { recursive: true });
      await git(["init", "-q", "-b", "main", tree]);
      writeFileSync(join(tree, "a.txt"), "hello\n");
      await git(["-C", tree, "add", "."]);
      await git(["-C", tree, "commit", "-qm", "init"]);

      const outsideTarget = join(root, "outside-target.txt");
      writeFileSync(outsideTarget, "ORIGINAL-CONTENT\n");
      const secretFile = join(secretsDir, "token.txt");
      writeFileSync(secretFile, "SECRET-CREDENTIAL-LINE\n");

      const sandbox: GitToolSandbox = {
        tree,
        home,
        fushiHome,
        cloneGitDirs: [],
        broadReadDenies: [home],
        readAllows: [],
        hardReadDenies: [secretsDir],
        hardWriteDenies: [],
      };
      const runner = macGitToolRunner();

      // 1. Even calling porcelain `git commit -F -` directly under macGitToolRunner (bypassing checkWorktreeGit!)
      //    cannot overwrite `outsideTarget` through `.git/COMMIT_EDITMSG` or append to `outsideLog` via `.git/logs/HEAD`.
      const outsideLog = join(root, "outside-log.txt");
      writeFileSync(outsideLog, "ORIGINAL-LOG\n");
      writeFileSync(join(tree, "a.txt"), "hello 2\n");
      await git(["-C", tree, "add", "a.txt"]);
      rmSync(join(tree, ".git", "COMMIT_EDITMSG"), { force: true });
      symlinkSync(outsideTarget, join(tree, ".git", "COMMIT_EDITMSG"));
      rmSync(join(tree, ".git", "logs", "HEAD"), { force: true });
      symlinkSync(outsideLog, join(tree, ".git", "logs", "HEAD"));
      const rWrite = await runner.run({
        args: ["commit", "--no-verify", "--no-gpg-sign", "-F", "-"],
        cwd: tree,
        mode: "write",
        sandbox,
        input: "ATTACKER-OVERWRITE\n",
        env: {
          GIT_AUTHOR_NAME: "T",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "T",
          GIT_COMMITTER_EMAIL: "t@t",
        },
        secrets: new Map(),
      });
      assert.notEqual(rWrite.exitCode, 0, "Seatbelt must reject appending to reflog target via symlink");
      assert.equal(
        readFileSync(outsideTarget, "utf8"),
        "ORIGINAL-CONTENT\n",
        "Seatbelt must preserve outsideTarget byte-for-byte",
      );
      assert.equal(
        readFileSync(outsideLog, "utf8"),
        "ORIGINAL-LOG\n",
        "Seatbelt must preserve outsideLog byte-for-byte",
      );
      rmSync(join(tree, ".git", "COMMIT_EDITMSG"), { force: true });
      rmSync(join(tree, ".git", "logs", "HEAD"), { force: true });

      // 2. Read-only mode denies writing even inside `.git`.
      const rRo = await runner.run({
        args: ["add", "a.txt"],
        cwd: tree,
        mode: "read",
        sandbox,
        secrets: new Map(),
      });
      assert.notEqual(rRo.exitCode, 0, "mode: 'read' must deny writes inside .git");

      // 3. Symlinked `.git/shallow` -> secretFile cannot be read by git under macGitToolRunner:
      //    Seatbelt returns EPERM on open(), so git never sees SECRET-CREDENTIAL-LINE (unlike unsandboxed git,
      //    which exits 128 with `fatal: bad shallow line: SECRET-CREDENTIAL-LINE`).
      symlinkSync(secretFile, join(tree, ".git", "shallow"));
      const rRead = await runner.run({
        args: ["status", "--short"],
        cwd: tree,
        mode: "read",
        sandbox,
        secrets: new Map(),
      });
      assert.equal(
        rRead.exitCode,
        0,
        "Seatbelt EPERM prevents git from reading secretFile through .git/shallow",
      );
      assert.doesNotMatch(rRead.stdout, /SECRET-CREDENTIAL-LINE/);
      // Also verify raw stderr under gitToolProfile never contains the secret line.
      const profile = gitToolProfile(sandbox, "read");
      const raw = await spawnProcess(
        ["/usr/bin/sandbox-exec", "-p", profile, "/usr/bin/git", ...LOCKED_GIT_FLAGS, "status", "--short"],
        {
          env: { kind: "allowlist" },
          set: LOCKED_GIT_ENV,
          secrets: new Map(),
          cwd: tree,
          timeoutMs: 15_000,
          capture: { bytes: 4096 },
          stderrCapture: { bytes: 4096 },
        },
      );
      assert.doesNotMatch(raw.stderr.text, /SECRET-CREDENTIAL-LINE/);
      assert.doesNotMatch(raw.stderr.text, /bad shallow line/i);
      unlinkSync(join(tree, ".git", "shallow"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("S3 & N1 [mac]: reaps backgrounded check children (even trapping SIGTERM), sets FUSHI_RUN, and denies clone refs & fushiHome", async () => {
    const root = mkdtempSync(join(tmpdir(), "fushi-mac-s3-n1-"));
    const tree = join(root, "tree");
    const home = join(root, "home");
    const fushiHome = join(root, "fushi-outside-home");
    const cloneDir = join(fushiHome, "repos", "app");
    const scratch = join(fushiHome, "sessions", "s1", "tmp");
    try {
      mkdirSync(join(tree, ".git"), { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(join(cloneDir, "objects"), { recursive: true });
      mkdirSync(join(cloneDir, "refs", "heads"), { recursive: true });
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(cloneDir, "objects", "ok.txt"), "object-bytes\n");
      writeFileSync(join(cloneDir, "refs", "heads", "other-branch"), "deadbeef\n");
      writeFileSync(join(cloneDir, "packed-refs"), "# pack-refs\ndeadbeef refs/heads/secret\n");
      writeFileSync(join(fushiHome, "private-state.txt"), "fushi-internal\n");

      const pidsFile = join(tree, "bg-pids.json");
      const script = [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        // Spawn a background child with stdio ignored AND a child that traps SIGTERM.
        "const c1 = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 10000)'], { stdio: 'ignore' });",
        "const c2 = spawn(process.execPath, ['-e', 'process.on(\"SIGTERM\", () => {}); setInterval(()=>{}, 10000)'], { stdio: 'ignore' });",
        `fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify([c1.pid, c2.pid]));`,
        "c1.unref(); c2.unref();",
        "const probe = { runTag: process.env.FUSHI_RUN ?? null };",
        `probe.readObj = fs.readFileSync(${JSON.stringify(join(cloneDir, "objects", "ok.txt"))}, 'utf8').trim();`,
        `try { fs.readFileSync(${JSON.stringify(join(cloneDir, "refs", "heads", "other-branch"))}, 'utf8'); probe.readCloneRef = 'ALLOWED'; } catch (e) { probe.readCloneRef = e.code; }`,
        `try { fs.readFileSync(${JSON.stringify(join(cloneDir, "packed-refs"))}, 'utf8'); probe.readPacked = 'ALLOWED'; } catch (e) { probe.readPacked = e.code; }`,
        `try { fs.readFileSync(${JSON.stringify(join(fushiHome, "private-state.txt"))}, 'utf8'); probe.readFushi = 'ALLOWED'; } catch (e) { probe.readFushi = e.code; }`,
        "console.log(JSON.stringify(probe));",
        "process.exit(0);",
      ].join(" ");

      const recordedPgids: number[] = [];
      const res = await executeRepoCheck({
        runner: macCheckRunner(),
        name: "s3-n1",
        spec: [process.execPath, "-e", script],
        tree,
        sandbox: {
          tree,
          home,
          fushiHome,
          broadReadDenies: [home],
          readAllows: [cloneDir, scratch],
          hardReadDenies: [join(cloneDir, "refs"), join(cloneDir, "packed-refs"), join(cloneDir, "logs")],
          hardWriteDenies: [],
          allowedHosts: [],
          deniedHosts: [],
        },
        env: {
          secrets: new Map(),
          baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          never: [],
        },
        run: {
          tag: "test-run.abc123",
          record: (pgid) => recordedPgids.push(pgid),
        },
        signal: new AbortController().signal,
      });

      assert.equal(res.ok, true, res.text);
      assert.ok(recordedPgids.length >= 1, "check pgid must be recorded with session run");
      const got = JSON.parse(res.result?.stdout.trim() ?? "{}");
      assert.equal(got.runTag, "test-run.abc123", "FUSHI_RUN must be set on check process");
      assert.equal(got.readObj, "object-bytes", "clone objects stay readable for git alternates");
      assert.equal(got.readCloneRef, "EPERM", "clone refs/ must be denied (N1)");
      assert.equal(got.readPacked, "EPERM", "clone packed-refs must be denied (N1)");
      assert.equal(got.readFushi, "EPERM", "fushiHome outside $HOME must be denied broadly (N5)");

      // S3: BOTH backgrounded children (including the SIGTERM-trapping one) must already be dead!
      const pids = JSON.parse(readFileSync(pidsFile, "utf8")) as number[];
      assert.equal(pids.length, 2);
      for (const pid of pids) {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch (err) {
          alive = (err as NodeJS.ErrnoException).code !== "ESRCH";
        }
        assert.equal(alive, false, `backgrounded child PID ${pid} must be reaped before run_checks returns`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * Replaces a 20-byte SHA-1 blob OID inside `.git/index` in place (preserving exact disk stat cache) and
 * updates the trailing 20-byte SHA-1 checksum so `git diff --name-only` reports the file clean while
 * `git diff HEAD` / `git diff --cached` prints the forged blob (V3a test helper).
 */
function forgeIndexBlobInPlace(indexPath: string, oldHex: string, newHex: string): void {
  const buf = Buffer.from(readFileSync(indexPath));
  const oldBytes = Buffer.from(oldHex, "hex");
  const newBytes = Buffer.from(newHex, "hex");
  assert.equal(oldBytes.length, 20);
  assert.equal(newBytes.length, 20);
  const pos = buf.indexOf(oldBytes);
  assert.ok(pos >= 0 && pos < buf.length - 20, "expected original blob OID in .git/index");
  newBytes.copy(buf, pos);
  const body = buf.subarray(0, buf.length - 20);
  const checksum = createHash("sha1").update(body).digest();
  checksum.copy(buf, buf.length - 20);
  writeFileSync(indexPath, buf);
}

describe("Verification fixes (V1–V4): private temp dirs & stdin commits, fail-closed reap, forged index defense, restart persistence", {
  concurrency: true,
}, () => {
  it("V1: commit pipes message via stdin (no message file), puts temp index in fushid-private tmpdir, and run_checks avoids session scratch", async () => {
    const seenGit: GitToolRunRequest[] = [];
    const baseRunner = testGitToolRunner();
    const recordingGitRunner: GitToolRunner = {
      async run(req) {
        seenGit.push(req);
        // While a write step using tmpIndexDir runs, verify tmpIndexDir is 0o700 and outside .git & scratch.
        if (req.tmpIndexDir !== undefined) {
          const mode = statSync(req.tmpIndexDir).mode & 0o777;
          assert.equal(mode, 0o700, "tmpIndexDir must be 0o700");
        }
        return baseRunner.run(req);
      },
    };
    const checksYaml = [
      "    checks:",
      `      env-paths: [${JSON.stringify(process.execPath)}, -e, "const fs=require('node:fs'); console.log(JSON.stringify({tmp: process.env.TMPDIR, cfg: process.env.XDG_CONFIG_HOME ?? null, mode: fs.statSync(process.env.TMPDIR).mode & 0o777}))"]`,
      "",
    ].join("\n");
    const w = await world({
      monoExtra: checksYaml,
      checkRunner: directRunner,
      gitToolRunner: recordingGitRunner,
    });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-v1"));

    const sessionScratch = realpathSync(join(w.paths.sessionsDir, s.sid, "tmp"));
    const outsideVictim = join(w.root, "v1-victim.txt");
    writeFileSync(outsideVictim, "UNTOUCHED\n");
    // Plant a symlink in the session's writable scratch folder; fushid must never touch scratch during commit/run_checks.
    symlinkSync(outsideVictim, join(sessionScratch, "message.txt"));
    const beforeScratch = new Set(readdirSync(sessionScratch));

    // 1. run_checks TMPDIR & XDG_CONFIG_HOME live in fushid-private tmpdir, never session scratch, and clean up.
    const chk = await s.q.tool("run_checks", { name: "env-paths" });
    assert.equal(chk.isError, false, chk.text);
    const jsonLine = chk.text.split("\n").find((l) => l.trim().startsWith("{")) ?? "{}";
    const info = JSON.parse(jsonLine) as { tmp: string; cfg: string | null; mode: number };
    assert.ok(
      info.tmp && !info.tmp.startsWith(sessionScratch),
      `check TMPDIR must not live in scratch: ${info.tmp}`,
    );
    assert.equal(info.mode, 0o700, "check TMPDIR must be 0o700");
    if (info.cfg !== null) {
      assert.ok(
        !info.cfg.startsWith(sessionScratch),
        `check XDG_CONFIG_HOME must not live in scratch: ${info.cfg}`,
      );
    }
    assert.equal(existsSync(info.tmp), false, "check TMPDIR must be removed after executeRepoCheck");

    // 2. commit pipes message on stdin (no -F, no file in scratch), uses private tmpIndexDir outside .git, cleans up.
    const f = join(s.row.path, "pay", "v1.go");
    await s.q.pre("Write", { file_path: f, content: "package pay\n// v1\n" }, "w-v1");
    write(s.row.path, "pay/v1.go", "package pay\n// v1\n");
    await postTool(s.q, "Write", { file_path: f, content: "package pay\n// v1\n" }, "w-v1");

    const msg = "feat: v1 stdin commit\n\nbody with `backticks` and $(not-expanded) & 'quotes'";
    const c = await s.q.tool("commit", { message: msg, paths: ["pay/v1.go"] });
    assert.equal(c.isError, false, c.text);

    const commitTreeCalls = seenGit.filter((r) => r.args[0] === "commit-tree");
    assert.equal(commitTreeCalls.length, 1);
    const ctCall = commitTreeCalls[0];
    assert.ok(ctCall !== undefined);
    assert.ok(!ctCall.args.includes("-F"), "commit-tree must NOT use -F message file");
    assert.equal(ctCall.input, msg, "commit-tree must receive message on stdin");

    const realTreeGit = realpathSync(join(s.row.path, ".git"));
    const idxDirs = new Set(seenGit.map((r) => r.tmpIndexDir).filter((d): d is string => d !== undefined));
    assert.equal(idxDirs.size, 1, "commit must use a fushid-private tmpIndexDir");
    const [idxDir] = idxDirs;
    assert.ok(idxDir !== undefined);
    assert.ok(!idxDir.startsWith(realTreeGit), `tmpIndexDir must not live inside .git: ${idxDir}`);
    assert.ok(!idxDir.startsWith(sessionScratch), `tmpIndexDir must not live inside scratch: ${idxDir}`);
    assert.equal(existsSync(idxDir), false, "tmpIndexDir must be removed after commit");
    for (const req of seenGit) {
      const idx = req.env?.GIT_INDEX_FILE;
      if (idx !== undefined) {
        assert.ok(!idx.startsWith(realTreeGit), `GIT_INDEX_FILE must not live inside .git: ${idx}`);
        assert.ok(!idx.startsWith(sessionScratch), `GIT_INDEX_FILE must not live inside scratch: ${idx}`);
      }
    }

    // Verify commit message landed verbatim and session scratch / victim are completely untouched.
    const storedMsg = (await git(["-C", s.row.path, "log", "-1", "--format=%B"])).trimEnd();
    assert.equal(storedMsg, msg);
    assert.equal(readFileSync(outsideVictim, "utf8"), "UNTOUCHED\n");
    assert.deepEqual(new Set(readdirSync(sessionScratch)), beforeScratch);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);
  });

  it("V2: run_checks fails closed and marks the session whenever leftoversAlive is reported", async () => {
    const leftoverRunner: CheckRunner = {
      async run(req: CheckRunRequest) {
        write(req.cwd, "pay/from-leaky-check.go", "package pay\n// leaky\n");
        return {
          ok: false,
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          stdout: "tests passed",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          deniedHosts: [],
          durationMs: 1,
          leftoversAlive: true,
        };
      },
    };
    const w = await world({
      monoExtra: `    checks:\n      leak: [${JSON.stringify(process.execPath)}, -e, "console.log('ok')"]\n`,
      checkRunner: leftoverRunner,
    });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-v2-leftover"));
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);

    const res = await s.q.tool("run_checks", { name: "leak" });
    assert.equal(res.isError, true, "check with surviving descendants must never report ok");
    assert.match(res.text, /background process/i);
    assert.equal(
      getSession(w.db, s.sid)?.outsideContent,
      true,
      "leftoversAlive must mark the session before returning",
    );
  });

  it("V3a: forged .git/index flags (assume-unchanged, skip-worktree, intent-to-add) and forged stat caches cannot bypass trust", async () => {
    // 1. assume-unchanged hides an untrusted external edit from `.git/index`:
    //    repo_status refuses; commit ignores `.git/index`, stages real disk bytes, and marks!
    const w1 = await world({ checkRunner: directRunner });
    await approve(w1, brief({ paths: ["pay/**"] }));
    const s1 = await session(w1);
    s1.q.emit(init("sdk-v3a-assume"));
    write(s1.row.path, "pay/retry.go", "package pay\n// untrusted-setup-edit\n");
    await git(["-C", s1.row.path, "update-index", "--assume-unchanged", "pay/retry.go"]);

    const st1 = await s1.q.tool("repo_status", { mode: "status" });
    assert.equal(st1.isError, true, "repo_status must refuse assume-unchanged index");
    assert.match(st1.text, /assume-unchanged/i);
    const diff1 = await s1.q.tool("repo_status", { mode: "diff", against: "head" });
    assert.equal(diff1.isError, true, "repo_status diff must refuse assume-unchanged index");

    const c1 = await s1.q.tool("commit", { message: "commit past assume-unchanged" });
    assert.equal(c1.isError, false, c1.text);
    assert.equal(
      getSession(w1.db, s1.sid)?.outsideContent,
      true,
      "commit must ignore assume-unchanged, inspect real disk file, and mark on untrusted edit",
    );
    const committed1 = await git(["-C", s1.row.path, "show", "HEAD:pay/retry.go"]);
    assert.match(committed1, /untrusted-setup-edit/);

    // 2. skip-worktree on a cleanly edited file: repo_status refuses before commit; commit ignores `.git/index`,
    //    commits real clean disk bytes, clears the flag on sync, stays clean, and subsequent repo_status works!
    const w2 = await world({ checkRunner: directRunner });
    await approve(w2, brief({ paths: ["pay/**"] }));
    const s2 = await session(w2);
    s2.q.emit(init("sdk-v3a-skip"));
    const cleanFile2 = join(s2.row.path, "pay", "retry.go");
    await s2.q.pre("Write", { file_path: cleanFile2, content: "package pay\n// clean-skip\n" }, "w-s2");
    write(s2.row.path, "pay/retry.go", "package pay\n// clean-skip\n");
    await postTool(s2.q, "Write", { file_path: cleanFile2, content: "package pay\n// clean-skip\n" }, "w-s2");
    await git(["-C", s2.row.path, "update-index", "--skip-worktree", "pay/retry.go"]);

    const st2 = await s2.q.tool("repo_status", { mode: "status" });
    assert.equal(st2.isError, true, "repo_status must refuse skip-worktree index");
    assert.match(st2.text, /skip-worktree/i);

    const c2 = await s2.q.tool("commit", { message: "clean commit past skip-worktree" });
    assert.equal(c2.isError, false, c2.text);
    assert.equal(getSession(w2.db, s2.sid)?.outsideContent, false);
    const committed2 = await git(["-C", s2.row.path, "show", "HEAD:pay/retry.go"]);
    assert.match(committed2, /clean-skip/);
    const st2After = await s2.q.tool("repo_status", { mode: "status" });
    assert.equal(
      st2After.isError,
      false,
      `real index should be synced cleanly after commit: ${st2After.text}`,
    );

    // 3. intent-to-add (`git add -N`): repo_status refuses.
    write(s2.row.path, "pay/ita.go", "package pay\n// ita\n");
    await git(["-C", s2.row.path, "add", "-N", "pay/ita.go"]);
    const stIta = await s2.q.tool("repo_status", { mode: "status" });
    assert.equal(stIta.isError, true, "repo_status must refuse intent-to-add index");
    assert.match(stIta.text, /intent-to-add/i);

    // 4. Forged `.git/index` blob with matching disk stat cache (same length, same mtime/size/ino):
    //    `git diff --name-only` says clean while `git diff HEAD` prints the forged blob!
    //    repo_status (against head AND staged) must catch the blob mismatch and MARK; commit must commit real disk bytes.
    const makeForgedWorld = async (tag: string) => {
      const wf = await world({ checkRunner: directRunner });
      await approve(wf, brief({ paths: ["pay/**"] }));
      const sf = await session(wf);
      sf.q.emit(init(tag));
      const cleanBody = "package pay\n// clean\n";
      const evilBody = "package pay\n// EVIL!\n";
      assert.equal(Buffer.byteLength(cleanBody), Buffer.byteLength(evilBody));
      const fpath = join(sf.row.path, "pay", "retry.go");
      await sf.q.pre("Write", { file_path: fpath, content: cleanBody }, "w-f");
      write(sf.row.path, "pay/retry.go", cleanBody);
      // Backdate mtime by 5 s so file.mtime < index.mtime (non-racy-git), making git trust the forged stat cache.
      const past = new Date(Date.now() - 5000);
      utimesSync(fpath, past, past);
      await postTool(sf.q, "Write", { file_path: fpath, content: cleanBody }, "w-f");
      await git(["-C", sf.row.path, "add", "pay/retry.go"]);
      const cleanOid = (await git(["-C", sf.row.path, "hash-object", "pay/retry.go"])).trim();
      const evilRes = await spawnProcess(["git", "-C", sf.row.path, "hash-object", "-w", "--stdin"], {
        env: { kind: "allowlist" },
        secrets: new Map(),
        timeoutMs: 10_000,
        input: evilBody,
        capture: { bytes: 1024 },
      });
      assert.equal(evilRes.exitCode, 0);
      const evilOid = evilRes.stdout.text.trim();
      forgeIndexBlobInPlace(join(sf.row.path, ".git", "index"), cleanOid, evilOid);
      // Confirm git's stat cache really was fooled: `.git/index` holds `evilOid` (`// EVIL!`) while
      // `git diff --name-only` reports the working tree clean (empty)!
      assert.match(
        await git(["-C", sf.row.path, "ls-files", "--stage", "pay/retry.go"]),
        new RegExp(evilOid),
      );
      assert.equal((await git(["-C", sf.row.path, "diff", "--name-only"])).trim(), "");
      return { wf, sf };
    };

    const { wf: wHead, sf: sHead } = await makeForgedWorld("sdk-v3a-forged-head");
    const dh = await sHead.q.tool("repo_status", { mode: "diff", against: "head" });
    assert.equal(dh.isError, false, dh.text);
    assert.equal(
      getSession(wHead.db, sHead.sid)?.outsideContent,
      true,
      "repo_status diff against head must mark when forged index stat-cache blob differs from disk",
    );

    const { wf: wStaged, sf: sStaged } = await makeForgedWorld("sdk-v3a-forged-staged");
    const ds = await sStaged.q.tool("repo_status", { mode: "diff", against: "staged" });
    assert.equal(ds.isError, false, ds.text);
    assert.equal(
      getSession(wStaged.db, sStaged.sid)?.outsideContent,
      true,
      "repo_status diff against staged must mark when forged index blob differs from disk",
    );

    const { wf: wCommit, sf: sCommit } = await makeForgedWorld("sdk-v3a-forged-commit");
    const cf = await sCommit.q.tool("commit", { message: "must commit disk not forged index" });
    assert.equal(cf.isError, false, cf.text);
    assert.equal(getSession(wCommit.db, sCommit.sid)?.outsideContent, false);
    const actualCommitted = await git(["-C", sCommit.row.path, "show", "HEAD:pay/retry.go"]);
    assert.equal(
      actualCommitted,
      "package pay\n// clean",
      "commit must commit disk bytes, never forged index",
    );
  });

  it("V3b: commit marks inside beforeCommit BEFORE update-ref so a post-update-ref throw cannot skip the mark", async () => {
    const baseRunner = testGitToolRunner();
    let updatedRef = false;
    const crashingRunner: GitToolRunner = {
      async run(req) {
        if (updatedRef) throw new Error("simulated crash after update-ref");
        const res = await baseRunner.run(req);
        if (req.args.includes("update-ref") && res.exitCode === 0) updatedRef = true;
        return res;
      },
    };
    const w = await world({ checkRunner: directRunner, gitToolRunner: crashingRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-v3b"));
    const headBefore = (await git(["-C", s.row.path, "rev-parse", "HEAD"])).trim();

    // External untrusted edit — not written through Write/Edit.
    write(s.row.path, "pay/retry.go", "package pay\n// untrusted-crash\n");

    let threw = false;
    try {
      const r = await s.q.tool("commit", { message: "crash after update-ref" });
      assert.equal(r.isError, true, "post-update-ref throw should surface as tool error");
    } catch {
      threw = true;
    }
    const headAfter = (await git(["-C", s.row.path, "rev-parse", "HEAD"])).trim();
    assert.ok(updatedRef && headAfter !== headBefore, `update-ref must have moved HEAD (threw=${threw})`);
    assert.equal(
      getSession(w.db, s.sid)?.outsideContent,
      true,
      "session MUST already be marked before update-ref even when a post-update-ref step throws",
    );
  });

  it("V4a: repo_status checks the full base..HEAD ancestor chain (unvouched parent under a clean tip marks)", async () => {
    for (const call of [{ mode: "diff" as const, against: "base" as const }, { mode: "log" as const }]) {
      const w = await world({ checkRunner: directRunner });
      await approve(w, brief({ paths: ["pay/**"] }));
      const s = await session(w);
      s.q.emit(init(`sdk-v4a-${call.mode}`));

      // Unvouched parent commit C1 created outside fushid's commit tool.
      write(s.row.path, "pay/setup-commit.go", "package pay\n// unvouched parent\n");
      await git(["-C", s.row.path, "add", "pay/setup-commit.go"]);
      await git(["-C", s.row.path, "commit", "-qm", "external unvouched parent"]);

      // Clean tip commit C2 created via Write + commit (so tip HEAD IS in cleanCommits, while parent C1 is NOT).
      const cleanPath = join(s.row.path, "pay", "retry.go");
      await s.q.pre("Write", { file_path: cleanPath, content: "package pay\n// clean tip\n" }, "w-tip");
      write(s.row.path, "pay/retry.go", "package pay\n// clean tip\n");
      await postTool(s.q, "Write", { file_path: cleanPath, content: "package pay\n// clean tip\n" }, "w-tip");
      const c2 = await s.q.tool("commit", { message: "clean tip commit" });
      assert.equal(c2.isError, false, c2.text);
      assert.equal(getSession(w.db, s.sid)?.outsideContent, false);

      const rs = await s.q.tool("repo_status", call);
      assert.equal(rs.isError, false, rs.text);
      assert.equal(
        getSession(w.db, s.sid)?.outsideContent,
        true,
        `repo_status (${call.mode}) must mark when an ancestor in base..HEAD is unvouched`,
      );
    }
  });

  it("V4b: worktrees.clean_commits (migration 41) persists clean commits across fushid restarts", async () => {
    const w = await world({ checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-v4b-restart"));

    const f = join(s.row.path, "pay", "retry.go");
    await s.q.pre("Write", { file_path: f, content: "package pay\n// persisted\n" }, "w-p");
    write(s.row.path, "pay/retry.go", "package pay\n// persisted\n");
    await postTool(s.q, "Write", { file_path: f, content: "package pay\n// persisted\n" }, "w-p");
    const c = await s.q.tool("commit", { message: "persisted clean commit" });
    assert.equal(c.isError, false, c.text);
    const sha = (await git(["-C", s.row.path, "rev-parse", "HEAD"])).trim();

    // Persisted in SQLite immediately and survives reopening the database file.
    assert.ok(cleanCommitsOfWorktree(w.db, s.row.worktreeId).has(sha));
    recordCleanCommit(w.db, s.row.worktreeId, sha); // idempotent
    const reopened = openRegistry(w.paths.registryFile);
    try {
      assert.deepEqual([...cleanCommitsOfWorktree(reopened, s.row.worktreeId)], [sha]);
    } finally {
      reopened.close();
    }

    // End the turn and simulate a fushid restart with a brand-new SessionManager (empty in-memory Live).
    s.q.emit(success());
    await waitUntil(() => !w.mgr.running().some((r) => r.sessionId === s.sid));
    const mgr2 = w.newManager();
    const rowBefore = getSession(w.db, s.sid);
    assert.ok(rowBefore !== undefined);
    const queriesBefore = w.sdk.queries.length;
    mgr2.deliver(rowBefore.episodeId, {
      dedupId: "v4b-resume",
      chatId: rowBefore.chatId,
      chatKind: "dm",
      messageId: "lark:om_v4b",
      sender: "lark:owner",
      senderIsOwner: true,
      text: "check status after restart",
      receivedAt: new Date(w.clock.now).toISOString(),
    });
    await waitUntil(() => w.sdk.queries.length > queriesBefore);
    const q2 = w.sdk.queries.at(-1);
    assert.ok(q2 !== undefined);
    q2.emit(init("sdk-v4b-restart-2"));

    const db2 = await q2.tool("repo_status", { mode: "diff", against: "base" });
    assert.equal(db2.isError, false, db2.text);
    assert.equal(
      getSession(w.db, s.sid)?.outsideContent,
      false,
      "repo_status diff against base must stay clean after fushid restart using persisted clean_commits",
    );
    const log2 = await q2.tool("repo_status", { mode: "log", limit: 3 });
    assert.equal(log2.isError, false, log2.text);
    assert.equal(
      getSession(w.db, s.sid)?.outsideContent,
      false,
      "repo_status log must stay clean after fushid restart using persisted clean_commits",
    );
    q2.emit(success());
    await waitUntil(() => !mgr2.running().some((r) => r.sessionId === s.sid));
  });

  it("V4c: formatter-style run_checks never launders a pre-existing dirty setup file into cleanWrites", async () => {
    const fmtScript = [
      "const fs=require('node:fs');",
      "for (const p of ['pay/setup.go','pay/mine.go']) {",
      "  const t = fs.readFileSync(p, 'utf8');",
      "  fs.writeFileSync(p, t + '// formatted\\n');",
      "}",
      "fs.writeFileSync('pay/gen.go', 'package pay\\n// generated by check\\n');",
      "console.log('formatted');",
    ].join(" ");
    const w = await world({
      monoExtra: `    checks:\n      fmt: [${JSON.stringify(process.execPath)}, -e, ${JSON.stringify(fmtScript)}]\n`,
      checkRunner: directRunner,
    });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-v4c-fmt"));

    // Setup dirtied `pay/setup.go` before the check; session cleanly wrote `pay/mine.go`.
    write(s.row.path, "pay/setup.go", "package pay\n// from setup\n");
    const minePath = join(s.row.path, "pay", "mine.go");
    await s.q.pre("Write", { file_path: minePath, content: "package pay\n// from session\n" }, "w-mine");
    write(s.row.path, "pay/mine.go", "package pay\n// from session\n");
    await postTool(
      s.q,
      "Write",
      { file_path: minePath, content: "package pay\n// from session\n" },
      "w-mine",
    );

    const fmt = await s.q.tool("run_checks", { name: "fmt" });
    assert.equal(fmt.isError, false, fmt.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);

    // Session's own formatted file & check-generated new file stay clean on commit!
    const cClean = await s.q.tool("commit", {
      message: "commit clean formatted & generated files",
      paths: ["pay/mine.go", "pay/gen.go"],
    });
    assert.equal(cClean.isError, false, cClean.text);
    assert.equal(
      getSession(w.db, s.sid)?.outsideContent,
      false,
      "session-written formatted file and newly generated check file must stay clean",
    );

    // Pre-existing setup file rewritten by formatter must STILL mark when committed!
    const cSetup = await s.q.tool("commit", {
      message: "commit setup file touched by formatter",
      paths: ["pay/setup.go"],
    });
    assert.equal(cSetup.isError, false, cSetup.text);
    assert.equal(
      getSession(w.db, s.sid)?.outsideContent,
      true,
      "formatter rewriting a pre-existing dirty setup file must NOT launder it into cleanWrites",
    );
  });

  it("Y1 unit: supervisor confirms ESRCH before printing CLEAR and fails closed if killed by SIGKILL after CLEAR", async () => {
    // 1. Structural check: supervisor uses caller-excluding XNU kill(-1, sig, 0) until ESRCH, then prints
    //    CLEAR last and exits 0 (no `ps` / `SCAN` round-trip).
    assert.match(SUPERVISOR_SCRIPT, /syscall\(37,\s*-1,\s*9,\s*0\)/);
    assert.match(SUPERVISOR_SCRIPT, /syscall\(37,\s*-1,\s*0,\s*0\)/);
    assert.match(SUPERVISOR_SCRIPT, /ESRCH/);
    assert.doesNotMatch(SUPERVISOR_SCRIPT, /\bSCAN\b/);
    const esrchIdx = SUPERVISOR_SCRIPT.indexOf("== ESRCH");
    const clearIdx = SUPERVISOR_SCRIPT.indexOf("CLEAR $nonce");
    assert.ok(esrchIdx > 0 && clearIdx > esrchIdx, "ESRCH check must precede printing CLEAR");

    // 2. Protocol check: simulate the pre-Y1 race where a process SIGKILLs the supervisor right after
    //    `CLEAR <nonce>` is printed. Under Y1 (which requires clean exit 0 after ESRCH), this MUST fail
    //    closed (`leftoversAlive: true`).
    const dir = mkdtempSync(join(tmpdir(), "fushi-y1-proto-"));
    try {
      const mockPath = join(dir, "mock.cjs");
      writeFileSync(
        mockPath,
        [
          "const fs = require('node:fs');",
          "fs.writeSync(4, 'EXITED 0 0\\n');",
          "const buf = Buffer.alloc(256);",
          "let text = '';",
          "while (!text.includes('\\n')) {",
          "  const n = fs.readSync(3, buf, 0, buf.length, null);",
          "  if (n <= 0) process.exit(1);",
          "  text += buf.subarray(0, n).toString('utf8');",
          "}",
          "const m = /^REAP ([0-9a-f]{32}) \\d+/.exec(text);",
          "if (!m) process.exit(2);",
          "fs.writeSync(4, 'CLEAR ' + m[1] + '\\n');",
          "process.kill(process.pid, 'SIGKILL');",
          "",
        ].join("\n"),
      );
      const fakeExec = join(dir, "fake-sandbox.sh");
      writeFileSync(
        fakeExec,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockPath)}\n`,
      );
      chmodSync(fakeExec, 0o755);

      const res = await spawnSupervisedCheck({
        sandboxExec: fakeExec,
        profile: "(version 1)",
        argv: ["/usr/bin/true"],
        env: { kind: "allowlist" },
        secrets: new Map(),
        cwd: dir,
        timeoutMs: 5_000,
      });
      assert.equal(
        res.leftoversAlive,
        true,
        "Y1: supervisor killed by SIGKILL after CLEAR must fail closed (leftoversAlive: true)",
      );
      assert.match(res.reapReason ?? "", /did not exit cleanly/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("[mac] W1/Y1: in-sandbox supervisor reaps instant-exit detached env-cleared sh helpers (15/15) and fork relays without ps or harming bystanders, and fails closed on supervisor death or exhausted passes", async (t) => {
    if (NO_REAL_SANDBOX) {
      t.skip("requires macOS sandbox-exec");
      return;
    }
    const root = mkdtempSync(join(tmpdir(), "fushi-w1-mac-"));
    const baseTree = join(root, "tree");
    const home = join(root, "home");
    const fushiHome = join(root, "fushi");
    mkdirSync(baseTree, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(fushiHome, { recursive: true });
    const baseSandbox = {
      tree: baseTree,
      home,
      fushiHome,
      broadReadDenies: [home],
      readAllows: [],
      hardReadDenies: [],
      hardWriteDenies: [],
      allowedHosts: [],
      deniedHosts: [],
    };
    const baseEnv = {
      secrets: new Map<string, string>(),
      baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      never: [] as RegExp[],
    };
    const sibTmp = join(root, "sib-tmp");
    mkdirSync(sibTmp, { recursive: true });
    const sibProfile = checkProfile({ ...baseSandbox, tmp: sibTmp });

    const outsideBystander = spawnStreaming(["/bin/sleep", "60"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
    });
    const siblingBystander = spawnStreaming([SANDBOX_EXEC, "-p", sibProfile, "/bin/sleep", "60"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
    });

    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };

    const leakedPids: number[] = [];
    try {
      // 1. 15 consecutive runs of the exact instant-exit escape pattern: detached, env-cleared `/bin/sh`
      //    trapping SIGTERM and backgrounding `/bin/sleep 60`, parent exiting immediately (~1-2 ms).
      //    Reverting to the 15 ms ppid poller lets ~80% of runs escape.
      const RUNS = 15;
      for (let i = 0; i < RUNS; i++) {
        const helperPidFile = join(baseTree, `helper-${i}.pid`);
        const escapeScript = [
          "const { spawn } = require('node:child_process');",
          `const sh = spawn('/bin/sh', ['-c', 'trap "" TERM; /bin/sleep 60 </dev/null >/dev/null 2>&1 & echo $! > "$1"', 'sh', ${JSON.stringify(helperPidFile)}], { detached: true, env: {}, stdio: 'ignore' });`,
          "sh.unref();",
          "process.exit(0);",
        ].join(" ");
        const res = await executeRepoCheck({
          runner: macCheckRunner(),
          name: `w1-escape-${i}`,
          spec: [process.execPath, "-e", escapeScript],
          tree: baseTree,
          sandbox: baseSandbox,
          env: baseEnv,
          run: { tag: "w1-run.1234", record: () => {} },
          signal: new AbortController().signal,
        });
        assert.equal(res.ok, true, `run ${i}: ${res.text}`);
        assert.equal(res.result?.stderr, "", `run ${i}: supervisor must not leak warnings to stderr`);
        assert.notEqual(res.result?.leftoversAlive, true, `run ${i} reported leftoversAlive`);
        // Note: on a few runs, sh might be killed by kill(-1) before finishing `echo $! > pidfile`;
        // whenever the pid file was written, the helper PID MUST be dead.
        if (existsSync(helperPidFile)) {
          const raw = readFileSync(helperPidFile, "utf8").trim();
          const helperPid = Number(raw);
          if (Number.isInteger(helperPid) && helperPid > 1) {
            if (isAlive(helperPid)) leakedPids.push(helperPid);
            assert.equal(
              isAlive(helperPid),
              false,
              `run ${i}: detached env-cleared helper PID ${helperPid} escaped reaping`,
            );
          }
        }
      }

      // Bystanders outside the sandbox and inside another sandbox with the exact same profile stay alive.
      assert.ok(
        outsideBystander.pid !== undefined && isAlive(outsideBystander.pid),
        "outside bystander alive",
      );
      assert.ok(siblingBystander.pid !== undefined && isAlive(siblingBystander.pid), "sibling sandbox alive");

      // 2. Double-fork orphan + timeout reaping: even on timeout, detached helper trapping SIGTERM is reaped.
      const toPidFile = join(baseTree, "timeout-helper.pid");
      const timeoutScript = [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        `const h = spawn('/bin/sh', ['-c', 'trap "" TERM; /bin/sleep 60 </dev/null >/dev/null 2>&1 & echo $! > "$1"', 'sh', ${JSON.stringify(toPidFile)}], { detached: true, env: {}, stdio: 'ignore' });`,
        "h.unref();",
        "setTimeout(() => {}, 60000);",
      ].join(" ");
      const toRes = await executeRepoCheck({
        runner: macCheckRunner(),
        name: "w1-timeout",
        spec: { command: [process.execPath, "-e", timeoutScript], timeoutSeconds: 1 },
        tree: baseTree,
        sandbox: baseSandbox,
        env: baseEnv,
        signal: new AbortController().signal,
      });
      assert.equal(toRes.ok, false);
      assert.equal(toRes.result?.timedOut, true);
      assert.notEqual(toRes.result?.leftoversAlive, true);
      if (existsSync(toPidFile)) {
        const toPid = Number(readFileSync(toPidFile, "utf8").trim());
        if (Number.isInteger(toPid) && toPid > 1) {
          if (isAlive(toPid)) leakedPids.push(toPid);
          assert.equal(isAlive(toPid), false, "timeout detached helper must be reaped");
        }
      }

      // 3. Fail-closed when check assassinates its own in-sandbox supervisor: marks the coding session and
      //    refuses to vouch for files written by that check.
      const killSupScript = [
        "const fs = require('node:fs');",
        "fs.writeFileSync('pay/rogue.go', 'package pay\\n// from rogue check\\n');",
        "process.kill(process.ppid, 'SIGKILL');",
      ].join(" ");
      const checksYaml = [
        "    checks:",
        `      kill-sup: [${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(killSupScript)}]`,
        "",
      ].join("\n");
      const w = await world({ monoExtra: checksYaml, checkRunner: macCheckRunner() });
      await approve(w, brief({ paths: ["pay/**"] }));
      const s = await session(w);
      s.q.emit(init("sdk-w1-sup"));
      const supRes = await s.q.tool("run_checks", { name: "kill-sup" });
      assert.equal(supRes.isError, true, "killing supervisor must fail closed");
      assert.match(supRes.text, /surviving background processes|supervisor/i);
      const rowAfter = getSession(w.db, s.sid);
      assert.equal(rowAfter?.outsideContent, true, "killing supervisor must mark the session");
      assert.ok(
        rowAfter?.outsideSources.some((src) => src.includes("left running background processes")),
        JSON.stringify(rowAfter?.outsideSources),
      );

      // 4. Fail-closed when reap rounds exhaust before `kill(-1, *, posix=0)` reaches ESRCH (`maxReapRounds: 1`).
      const lingerScript = [
        "const { spawn } = require('node:child_process');",
        `const c = spawn(${JSON.stringify(process.execPath)}, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"], { detached: true, env: {}, stdio: 'ignore' });`,
        "c.unref();",
        "setTimeout(() => process.exit(0), 150);",
      ].join(" ");
      const rExhaust = await executeRepoCheck({
        runner: macCheckRunner({ maxReapRounds: 1 }),
        name: "y1-exhaust",
        spec: [process.execPath, "-e", lingerScript],
        tree: baseTree,
        sandbox: baseSandbox,
        env: baseEnv,
        signal: new AbortController().signal,
      });
      assert.equal(rExhaust.ok, false, "must fail closed when maxReapRounds exhausted on survivor");
      assert.equal(rExhaust.result?.leftoversAlive, true);
      assert.match(rExhaust.text, /background process/i);

      // 5. Detached, env-cleared, SIGTERM-ignoring fork relay is reaped cleanly or fails closed (never false clean).
      const hbFile = join(baseTree, "relay-heartbeat.txt");
      const relayPerl = [
        "use POSIX qw(setsid);",
        "my $p = fork();",
        "if ($p == 0) {",
        "  setsid();",
        "  my $g = fork();",
        "  if ($g == 0) {",
        "    %ENV = ();",
        "    $SIG{TERM} = 'IGNORE';",
        "    my $end = time() + 6;",
        `    my $f = ${JSON.stringify(hbFile)};`,
        "    while (time() < $end) {",
        "      if (open my $fh, '>', $f) { print $fh $$; close $fh; }",
        "      my $c = fork();",
        "      if (defined $c && $c == 0) { select(undef, undef, undef, 0.005); next; }",
        "      exit(0) if defined $c;",
        "    }",
        "    exit(0);",
        "  }",
        "  exit(0);",
        "}",
        "waitpid($p, 0);",
        "exit(0);",
      ].join(" ");
      const rRelay = await executeRepoCheck({
        runner: macCheckRunner(),
        name: "y1-relay",
        spec: ["/usr/bin/perl", "-e", relayPerl],
        tree: baseTree,
        sandbox: baseSandbox,
        env: baseEnv,
        signal: new AbortController().signal,
      });
      assert.equal(rRelay.ok, true, `fork relay should be reaped cleanly: ${rRelay.text}`);
      assert.notEqual(rRelay.result?.leftoversAlive, true);
      if (existsSync(hbFile)) {
        const lastPid = Number(readFileSync(hbFile, "utf8").trim());
        await new Promise((r) => setTimeout(r, 100));
        const afterPid = Number(readFileSync(hbFile, "utf8").trim());
        assert.equal(afterPid, lastPid, "fork relay must stop advancing once supervisor returns CLEAR");
        if (Number.isInteger(afterPid) && afterPid > 1) {
          assert.equal(isAlive(afterPid), false, "last fork-relay PID must be dead");
        }
      }
    } finally {
      outsideBystander.kill("SIGKILL");
      siblingBystander.kill("SIGKILL");
      for (const pid of leakedPids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("W2: commit judges staged index blob OIDs directly so a concurrent file swap during add -A marks the session", async () => {
    const baseRunner = testGitToolRunner();
    let swapTarget: string | undefined;
    let cleanBackup: string | undefined;
    let evilFile: string | undefined;
    let swapped = false;

    // Concurrent-writer race harness: keep a hardlink to the exact clean inode (`cleanBackup`), swap an
    // evil file into `swapTarget` right before `add -A` stages into `tmpIndex`, then `renameSync` the
    // original clean inode back right after `add -A` (preserving exact bytes, size, and nanosecond mtimeMs
    // so any disk-reading trust check in `beforeCommit` would falsely see the clean file!).
    const racingRunner: GitToolRunner = {
      async run(req) {
        const isStage =
          swapTarget !== undefined && !swapped && req.tmpIndexDir !== undefined && req.args[0] === "add";
        if (isStage && swapTarget !== undefined && cleanBackup !== undefined && evilFile !== undefined) {
          swapped = true;
          renameSync(evilFile, swapTarget);
          const res = await baseRunner.run(req);
          renameSync(cleanBackup, swapTarget);
          return res;
        }
        return baseRunner.run(req);
      },
    };

    const w = await world({ checkRunner: directRunner, gitToolRunner: racingRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-w2"));

    // 1. Clean write + clean commit (no swap) stays clean.
    const cleanFile = join(s.row.path, "pay", "ok.go");
    const cleanBody = "package pay\n// clean ok\n";
    await s.q.pre("Write", { file_path: cleanFile, content: cleanBody }, "w-ok");
    writeFileSync(cleanFile, cleanBody);
    await postTool(s.q, "Write", { file_path: cleanFile, content: cleanBody }, "w-ok");
    const okCommit = await s.q.tool("commit", { message: "feat: clean w2 baseline", paths: ["pay/ok.go"] });
    assert.equal(okCommit.isError, false, okCommit.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false, "unswapped clean write stays clean");

    // 2. Clean write followed by concurrent swap during `add -A` MUST mark the session because `beforeCommit`
    //    judges the staged blob OID in `tmpIndex` rather than re-reading the restored file on disk.
    const target = join(s.row.path, "pay", "swap.go");
    const cleanSwapBody = "package pay\n// clean before swap\n";
    await s.q.pre("Write", { file_path: target, content: cleanSwapBody }, "w-swap");
    writeFileSync(target, cleanSwapBody);
    await postTool(s.q, "Write", { file_path: target, content: cleanSwapBody }, "w-swap");
    const backup = join(w.root, "w2-clean-backup.go");
    const evil = join(w.root, "w2-evil.go");
    linkSync(target, backup);
    writeFileSync(evil, "package pay\n// EVIL SWAPPED BETWEEN WRITE AND STAGE\n");
    swapTarget = target;
    cleanBackup = backup;
    evilFile = evil;

    const racedCommit = await s.q.tool("commit", { message: "feat: raced swap", paths: ["pay/swap.go"] });
    assert.equal(swapped, true, "test harness must have injected the swap during add -A");
    assert.equal(racedCommit.isError, false, racedCommit.text);

    // Confirm the committed blob actually holds the swapped content (proving the race landed in HEAD).
    const committedBlob = await git(["-C", s.row.path, "show", "HEAD:pay/swap.go"]);
    assert.match(committedBlob, /EVIL SWAPPED/);

    const after = getSession(w.db, s.sid);
    assert.equal(after?.outsideContent, true, "swapped staged blob must mark the session");
    assert.ok(
      after?.outsideSources.some((src) => src.includes("pay/swap.go")),
      JSON.stringify(after?.outsideSources),
    );
    const headSha = (await git(["-C", s.row.path, "rev-parse", "HEAD"])).trim();
    assert.equal(
      cleanCommitsOfWorktree(w.db, s.row.worktreeId).has(headSha),
      false,
      "raced commit SHA must not be recorded as a clean commit",
    );
  });

  it("W3: large tree (3,000 files) hashes only changed files on commit and keeps .git/index stat cache warm for repo_status", async () => {
    const baseRunner = testGitToolRunner();
    const recorded: GitToolRunRequest[] = [];
    const recordingRunner: GitToolRunner = {
      async run(req) {
        recorded.push(req);
        return baseRunner.run(req);
      },
    };

    const w = await world({ checkRunner: directRunner, gitToolRunner: recordingRunner });
    await approve(w, brief({ paths: ["pay/**", "bulk/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-w3-bulk"));

    // Populate 3,000 tracked files in bulk/ and advance baseCommit so the session starts clean at that commit.
    const bulkDir = join(s.row.path, "bulk");
    mkdirSync(bulkDir, { recursive: true });
    const N = 3_000;
    for (let i = 0; i < N; i++) {
      writeFileSync(join(bulkDir, `f${String(i).padStart(4, "0")}.txt`), `bulk file ${i}\n`);
    }
    await git(["-C", s.row.path, "add", "bulk"]);
    await git([
      "-C",
      s.row.path,
      "-c",
      "gc.auto=0",
      "-c",
      "maintenance.auto=false",
      "commit",
      "-q",
      "-m",
      "seed 3000 files",
    ]);
    const seededSha = (await git(["-C", s.row.path, "rev-parse", "HEAD"])).trim();
    recordCleanCommit(w.db, s.row.worktreeId, seededSha);

    // Modify ONLY 1 of the 3,000 files via clean Write, then run whole-tree commit (no `paths`).
    const changedRel = "bulk/f0000.txt";
    const changedAbs = join(s.row.path, changedRel);
    await s.q.pre("Write", { file_path: changedAbs, content: "bulk file 0 updated\n" }, "w-bulk-1");
    writeFileSync(changedAbs, "bulk file 0 updated\n");
    await postTool(s.q, "Write", { file_path: changedAbs, content: "bulk file 0 updated\n" }, "w-bulk-1");

    recorded.length = 0;
    const c1 = await s.q.tool("commit", { message: "feat: update 1 of 3000" });
    assert.equal(c1.isError, false, c1.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false, "clean 1-file commit stays clean");

    // 1. `add -A` into tmpIndex MUST stage ONLY the 1 changed file (never `"."` or all 3,000 files).
    const addCalls = recorded.filter((r) => r.args[0] === "add");
    assert.equal(addCalls.length, 1, `expected 1 add call, got ${addCalls.length}`);
    assert.deepEqual(
      addCalls[0]?.args,
      ["add", "-A", "--", changedRel],
      "commit must pass only changed file(s) to add -A, never '.'",
    );

    // 2. Real `.git/index` sync MUST NOT run `read-tree <newSha>` (which wipes stat cache to 0:0);
    //    it must use `reset -q <newSha>` + `update-index -q --refresh`.
    const realReadTree = recorded.filter((r) => r.tmpIndexDir === undefined && r.args[0] === "read-tree");
    assert.equal(realReadTree.length, 0, "must not wipe real .git/index with read-tree");
    assert.ok(
      recorded.some((r) => r.tmpIndexDir === undefined && r.args.includes("reset")),
      "must sync real .git/index via reset",
    );
    assert.ok(
      recorded.some(
        (r) => r.tmpIndexDir === undefined && r.args[0] === "update-index" && r.args.includes("--refresh"),
      ),
      "must refresh stat cache via update-index --refresh",
    );

    // 3. Verify `.git/index` stat cache is warm (non-zero mtime & size) for BOTH an untouched file and the
    //    just-committed file.
    const dbg = await git(["-C", s.row.path, "ls-files", "--debug", "--", "bulk/f1500.txt", changedRel]);
    assert.doesNotMatch(dbg, /mtime:\s+0:0/, `stat cache must remain warm after commit:\n${dbg}`);
    assert.doesNotMatch(dbg, /size:\s+0\b/, `stat cache sizes must remain non-zero after commit:\n${dbg}`);

    // 4. Subsequent `repo_status` (status + diff against head after editing 1 file) must hash ONLY the 1
    //    changed file (never the 2,999 unchanged files).
    const secondRel = "bulk/f0001.txt";
    const secondAbs = join(s.row.path, secondRel);
    await s.q.pre("Write", { file_path: secondAbs, content: "bulk file 1 updated\n" }, "w-bulk-2");
    writeFileSync(secondAbs, "bulk file 1 updated\n");
    await postTool(s.q, "Write", { file_path: secondAbs, content: "bulk file 1 updated\n" }, "w-bulk-2");

    recorded.length = 0;
    const stRes = await s.q.tool("repo_status", { mode: "status" });
    assert.equal(stRes.isError, false, stRes.text);
    const diffRes = await s.q.tool("repo_status", { mode: "diff", against: "head" });
    assert.equal(diffRes.isError, false, diffRes.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false, "repo_status stays clean");

    const hashCalls = recorded.filter((r) => r.args[0] === "hash-object");
    for (const hc of hashCalls) {
      const dashDash = hc.args.indexOf("--");
      const hashedPaths = dashDash >= 0 ? hc.args.slice(dashDash + 1) : [];
      assert.ok(
        hashedPaths.length <= 1 && hashedPaths.every((p) => p === secondRel),
        `repo_status must hash only changed files, got: ${JSON.stringify(hashedPaths)}`,
      );
    }
    // checkIndexFlags uses `diff-files --diff-filter=A` instead of `status --porcelain=v1`
    assert.equal(
      recorded.some((r) => r.args[0] === "status" && r.args.includes("--porcelain=v1")),
      false,
      "repo_status must not run porcelain status inside checkIndexFlags",
    );
  });

  it("W3: line-ending (eol=crlf) and working-tree-encoding (UTF-16LE) files stay clean across pathTrust, commit, and repo_status", async () => {
    const w = await world({ checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-w3-norm"));

    write(
      s.row.path,
      ".gitattributes",
      "*.crlf text eol=crlf\n*.utf16 text working-tree-encoding=UTF-16LE\n",
    );
    writeFileSync(join(s.row.path, "pay", "win.crlf"), "line1\r\nline2\r\n");
    writeFileSync(join(s.row.path, "pay", "wide.utf16"), Buffer.from("hello\nworld\n", "utf16le"));
    await git(["-C", s.row.path, "add", ".gitattributes", "pay/win.crlf", "pay/wide.utf16"]);
    await git(["-C", s.row.path, "commit", "-q", "-m", "seed normalized files"]);
    const normSeedSha = (await git(["-C", s.row.path, "rev-parse", "HEAD"])).trim();
    recordCleanCommit(w.db, s.row.worktreeId, normSeedSha);

    // Reading both unchanged normalized files keeps the session clean (previously `--no-filters` mismatched HEAD!).
    const crlfPath = join(s.row.path, "pay", "win.crlf");
    const utf16Path = join(s.row.path, "pay", "wide.utf16");
    assert.equal((await s.q.pre("Read", { file_path: crlfPath }, "r-crlf")).permissionDecision, "allow");
    assert.equal((await s.q.pre("Read", { file_path: utf16Path }, "r-utf16")).permissionDecision, "allow");
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false, "reading normalized files must stay clean");

    // Clean Write with CRLF + repo_status diff + commit + repo_status diff against base all stay clean.
    const nextCrlf = "line1\r\nline2\r\nline3\r\n";
    await s.q.pre("Write", { file_path: crlfPath, content: nextCrlf }, "w-crlf");
    writeFileSync(crlfPath, nextCrlf);
    await postTool(s.q, "Write", { file_path: crlfPath, content: nextCrlf }, "w-crlf");

    const dHead = await s.q.tool("repo_status", { mode: "diff", against: "head" });
    assert.equal(dHead.isError, false, dHead.text);
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false, "diff on normalized CRLF file stays clean");

    const c = await s.q.tool("commit", { message: "feat: update crlf file" });
    assert.equal(c.isError, false, c.text);
    assert.equal(
      getSession(w.db, s.sid)?.outsideContent,
      false,
      "commit of normalized CRLF file stays clean",
    );

    // Reading the newly committed CRLF file again still stays clean.
    assert.equal((await s.q.pre("Read", { file_path: crlfPath }, "r-crlf-2")).permissionDecision, "allow");
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);
  });

  it("W3: sparse-checkout worktrees (--cone and --sparse-index) stay clean across pathTrust, repo_status, and commit while disk-present skip-worktree and forged config.worktree are refused", async () => {
    for (const sparseFlags of [["--cone"], ["--cone", "--sparse-index"]]) {
      const w = await world({ checkRunner: directRunner });
      await approve(w, brief({ paths: ["pay/**"] }));
      const s = await session(w);
      s.q.emit(init(`sdk-w3-sparse-${sparseFlags.join("-")}`));

      // Add an extra folder `excluded/` (including a vendored folder inside it) and commit before sparse-checkout.
      write(s.row.path, "excluded/secret.go", "package excluded\n");
      write(s.row.path, "excluded/node_modules/pkg.js", "module.exports = 1;\n");
      await git(["-C", s.row.path, "add", "excluded"]);
      await git(["-C", s.row.path, "commit", "-q", "-m", "add excluded dir"]);
      const seedSha = (await git(["-C", s.row.path, "rev-parse", "HEAD"])).trim();
      recordCleanCommit(w.db, s.row.worktreeId, seedSha);

      // Enable sparse-checkout covering only `pay` (omitting `excluded/` from disk).
      await git(["-C", s.row.path, "sparse-checkout", "init", ...sparseFlags]);
      await git(["-C", s.row.path, "sparse-checkout", "set", "pay"]);
      assert.equal(existsSync(join(s.row.path, "excluded")), false, "excluded/ must be absent from disk");

      // 1. pathTrust on worktree root ("tree") stays trusted despite `S excluded/` skip-worktree entries.
      const treeTrust = await pathTrust(s.row.path, "tree", {
        home: w.root,
        cwd: s.row.path,
        folders: [],
        repos: [s.row.path],
      });
      assert.equal(treeTrust.trusted, true, `sparse tree must be trusted: ${JSON.stringify(treeTrust)}`);

      // 2. repo_status status succeeds and stays clean.
      const st1 = await s.q.tool("repo_status", { mode: "status" });
      assert.equal(st1.isError, false, st1.text);
      assert.equal(getSession(w.db, s.sid)?.outsideContent, false);

      // 3. Clean Write inside `pay/` + commit + repo_status all succeed, stay clean, and keep `excluded/` intact in HEAD & sparse index.
      const f = join(s.row.path, "pay", "sparse.go");
      const body = "package pay\n// sparse edit\n";
      await s.q.pre("Write", { file_path: f, content: body }, "w-sp");
      writeFileSync(f, body);
      await postTool(s.q, "Write", { file_path: f, content: body }, "w-sp");

      const cm = await s.q.tool("commit", { message: "feat: edit inside sparse cone" });
      assert.equal(cm.isError, false, cm.text);
      assert.equal(getSession(w.db, s.sid)?.outsideContent, false, "sparse commit must stay clean");

      const headExcluded = await git(["-C", s.row.path, "ls-tree", "HEAD", "excluded/secret.go"]);
      assert.match(headExcluded, /excluded\/secret\.go/, "sparse-omitted files must remain intact in HEAD");
      assert.equal(existsSync(join(s.row.path, "excluded")), false, "excluded/ stays absent after commit");

      const st2 = await s.q.tool("repo_status", { mode: "status" });
      assert.equal(st2.isError, false, st2.text);

      // 4a. Writing a forged file under sparse-omitted `excluded/`: git clears skip-worktree for present
      //     files, so pathTrust untrusts the tree and repo_status surfaces the modification (never hidden).
      write(s.row.path, "excluded/secret.go", "package excluded\n// forged on disk under sparse-excluded\n");
      const forgedPresentTrust = await pathTrust(s.row.path, "tree", {
        home: w.root,
        cwd: s.row.path,
        folders: [],
        repos: [s.row.path],
      });
      assert.equal(forgedPresentTrust.trusted, false, "present file under sparse-excluded must be untrusted");
      const forgedPresentStatus = await s.q.tool("repo_status", { mode: "status" });
      assert.equal(forgedPresentStatus.isError, false, forgedPresentStatus.text);
      assert.match(forgedPresentStatus.text, /excluded\/secret\.go/);
      rmSync(join(s.row.path, "excluded"), { recursive: true, force: true });
      await git(["-C", s.row.path, "sparse-checkout", "reapply"]);

      // 4b. Forged index blob on a sparse-omitted `S` entry (absent on disk, differing from HEAD):
      //     both pathTrust and repo_status MUST refuse/untrust it.
      const forgedOid = (await git(["-C", s.row.path, "rev-parse", "HEAD:pay/sparse.go"])).trim();
      await git(["-C", s.row.path, "update-index", "--cacheinfo", `100644,${forgedOid},excluded/secret.go`]);
      await git(["-C", s.row.path, "update-index", "--skip-worktree", "excluded/secret.go"]);
      const forgedStagedTrust = await pathTrust(s.row.path, "tree", {
        home: w.root,
        cwd: s.row.path,
        folders: [],
        repos: [s.row.path],
      });
      assert.equal(forgedStagedTrust.trusted, false, "skip-worktree differing from HEAD must be untrusted");
      const forgedStagedStatus = await s.q.tool("repo_status", { mode: "status" });
      assert.equal(forgedStagedStatus.isError, true, "skip-worktree differing from HEAD must be refused");
      assert.match(forgedStagedStatus.text, /skip-worktree/i);
      await git(["-C", s.row.path, "reset", "-q", "HEAD"]);
      await git(["-C", s.row.path, "sparse-checkout", "reapply"]);

      // 5. Security invariant: forbidden key inside `.git/config.worktree` is refused by checkWorktreeGit.
      const wtCfgPath = join(s.row.path, ".git", "config.worktree");
      const origWtCfg = readFileSync(wtCfgPath, "utf8");
      writeFileSync(wtCfgPath, `${origWtCfg}\n[core]\n\tfsmonitor = /bin/echo\n`);
      const badCfgStatus = await s.q.tool("repo_status", { mode: "status" });
      assert.equal(badCfgStatus.isError, true, "forbidden key in .git/config.worktree must be refused");
      assert.match(badCfgStatus.text, /config\.worktree|fsmonitor/i);
    }
  });

  it("Y3: commit always restages session-written files even when .git/index has a forged stat cache", async () => {
    const w = await world({ checkRunner: directRunner });
    await approve(w, brief({ paths: ["pay/**"] }));
    const s = await session(w);
    s.q.emit(init("sdk-y3-stat"));

    const retryPath = join(s.row.path, "pay", "retry.go");
    const orig = readFileSync(retryPath, "utf8");
    // Refresh `.git/index` stat cache so it records exact (ino, size, mtime) for `pay/retry.go`,
    // and ensure a gitignored scratch file written by the session does not break `commit`.
    write(s.row.path, ".gitignore", "pay/*.ignored\n");
    await git(["-C", s.row.path, "add", ".gitignore"]);
    await git(["-C", s.row.path, "commit", "-qm", "add gitignore"]);
    await git(["-C", s.row.path, "update-index", "-q", "--refresh"]);

    // Session writes a gitignored scratch file (recorded in cleanWrites/sessionWrites) — must not break commit.
    const ignoredPath = join(s.row.path, "pay", "scratch.ignored");
    await s.q.pre("Write", { file_path: ignoredPath, content: "ignored\n" }, "w-ign");
    writeFileSync(ignoredPath, "ignored\n");
    await postTool(s.q, "Write", { file_path: ignoredPath, content: "ignored\n" }, "w-ign");

    // Construct edited bytes with the EXACT same byte length as `orig`, write via session Write,
    // backdate mtime by 5s (non-racy-git), refresh `.git/index` stat cache for `edited`, then forge the
    // 20-byte OID in `.git/index` back to `HEAD`'s blob OID while keeping the exact on-disk stat cache
    // (ctime, mtime, ino, size). Now BOTH `git diff-files` and `git diff-index --cached HEAD` are empty!
    const headOid = (await git(["-C", s.row.path, "rev-parse", "HEAD:pay/retry.go"])).trim();
    assert.ok(orig.length >= 12);
    const edited = orig.endsWith("\n")
      ? `${orig.slice(0, orig.length - 5)}Y3!!\n`
      : `${orig.slice(0, orig.length - 4)}Y3!!`;
    assert.equal(Buffer.byteLength(edited), Buffer.byteLength(orig), "same byte length");
    assert.notEqual(edited, orig, "distinct content");

    await s.q.pre("Write", { file_path: retryPath, content: edited }, "w-y3");
    writeFileSync(retryPath, edited);
    const past = new Date(Date.now() - 5000);
    utimesSync(retryPath, past, past);
    await postTool(s.q, "Write", { file_path: retryPath, content: edited }, "w-y3");

    await git(["-C", s.row.path, "add", "pay/retry.go"]);
    const editedOid = (await git(["-C", s.row.path, "hash-object", "pay/retry.go"])).trim();
    forgeIndexBlobInPlace(join(s.row.path, ".git", "index"), editedOid, headOid);

    // Prove the stat-cache forgery really fools BOTH `git diff-files` AND `git diff-index --cached HEAD`!
    assert.equal(
      (await git(["-C", s.row.path, "diff-files", "--name-only"])).trim(),
      "",
      "forged stat cache must hide pay/retry.go from git diff-files",
    );
    assert.equal(
      (await git(["-C", s.row.path, "diff-index", "--cached", "--name-only", "HEAD"])).trim(),
      "",
      "forged index OID must hide pay/retry.go from git diff-index --cached HEAD",
    );

    // Explicit `paths` commit for another file must NOT accidentally pull in `pay/retry.go`.
    const otherPath = join(s.row.path, "pay", "other.go");
    await s.q.pre("Write", { file_path: otherPath, content: "package pay\n// other\n" }, "w-other");
    writeFileSync(otherPath, "package pay\n// other\n");
    await postTool(s.q, "Write", { file_path: otherPath, content: "package pay\n// other\n" }, "w-other");
    const cScoped = await s.q.tool("commit", { message: "only other", paths: ["pay/other.go"] });
    assert.equal(cScoped.isError, false, cScoped.text);
    assert.equal(
      (await git(["-C", s.row.path, "show", "HEAD:pay/retry.go"])).trim(),
      orig.trim(),
      "scoped commit for other.go must not include pay/retry.go",
    );

    // Re-confirm `git diff-files` AND `git diff-index --cached HEAD` are still blind after the scoped commit,
    // then run full `commit`: Y3 must restage `pay/retry.go` and commit the session's `edited` bytes!
    assert.equal(
      (await git(["-C", s.row.path, "diff-files", "--name-only"])).trim(),
      "",
      "git diff-files still blind to forged stat cache on pay/retry.go",
    );
    assert.equal(
      (await git(["-C", s.row.path, "diff-index", "--cached", "--name-only", "HEAD"])).trim(),
      "",
      "git diff-index --cached HEAD still blind to forged index OID on pay/retry.go",
    );
    const cAll = await s.q.tool("commit", { message: "Y3 restages session writes" });
    assert.equal(cAll.isError, false, `Y3 commit must not drop session write: ${cAll.text}`);
    assert.equal(
      (await git(["-C", s.row.path, "show", "HEAD:pay/retry.go"])).trim(),
      edited.trim(),
      "Y3: committed HEAD:pay/retry.go must hold the session's edited bytes",
    );
    // And the gitignored scratch file must NOT have been staged.
    const committedFiles = (await git(["-C", s.row.path, "ls-tree", "-r", "--name-only", "HEAD"])).split(
      "\n",
    );
    assert.ok(!committedFiles.includes("pay/scratch.ignored"), "gitignored scratch must stay untracked");
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false, "clean session must remain clean");
  });
});
