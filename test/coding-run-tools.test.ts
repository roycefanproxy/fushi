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
//   - Bash marking (`git status` marks; `run_in_background`, `dangerouslyDisableSandbox`, `timeout`, or any
//     extra Bash field marks; plain known-local Bash stays clean);
//   - `[mac]` real Seatbelt `macCheckRunner` confinement + `HostProxy` denied hosts.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import { ConfigRequests } from "../src/core/config/requests.ts";
import { RepoRegistry } from "../src/core/config/schema.ts";
import { HostProxy } from "../src/core/network/proxy.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { getSession } from "../src/core/registry/index.ts";
import { bashTrust } from "../src/core/risk/trust.ts";
import {
  CHECK_ENV,
  CHECK_OUTPUT_BYTES,
  CHECK_OUTPUT_LINES,
  type CheckRunner,
  type CheckRunRequest,
  checkCommandProblem,
  checkWorktreeGit,
  commitWorktree,
  executeRepoCheck,
  type GitToolSandbox,
  macCheckRunner,
  repoStatusWorktree,
  validateWorktreePath,
} from "../src/core/workspace/index.ts";
import { waitUntil } from "./support/clock.ts";
import { approve, brief, git, session, testGitToolRunner, world } from "./support/coding-world.ts";
import { init, success } from "./support/fake-sdk.ts";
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
      const scratch = join(root, "scratch");
      mkdirSync(tree, { recursive: true });
      mkdirSync(scratch, { recursive: true });
      const res = await executeRepoCheck({
        runner: directRunner,
        name: "env",
        spec: [
          process.execPath,
          "-e",
          "console.log(JSON.stringify({secret: process.env.SECRET_TOKEN ?? null, extra: process.env.UNEXPECTED_VAR ?? null, nosys: process.env.GIT_CONFIG_NOSYSTEM ?? null}))",
        ],
        tree,
        scratchDir: scratch,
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

  it("background, sandbox-off, timeout or any extra Bash field marks; plain known-local stays clean", async () => {
    // 1. Plain known-local Bash (even though Guard.#capBash injects `timeout`) stays clean!
    const wClean = await world({ checkRunner: directRunner });
    await approve(wClean, brief({ paths: ["pay/**"] }));
    const sClean = await session(wClean);
    sClean.q.emit(init("sdk-plain-bash"));
    const dPlain = await sClean.q.pre("Bash", { command: "ls", description: "list" }, "b-plain");
    assert.equal(dPlain.permissionDecision, "allow");
    assert.ok(typeof (dPlain.updatedInput as { timeout?: unknown }).timeout === "number");
    await postTool(sClean.q, "Bash", dPlain.updatedInput as Record<string, unknown>, "b-plain");
    assert.equal(getSession(wClean.db, sClean.sid)?.outsideContent, false);

    // 2. Each disallowed Bash input field marks the session end-to-end through Guard.
    for (const [label, input] of [
      ["run_in_background", { command: "ls", run_in_background: true }],
      ["dangerouslyDisableSandbox", { command: "ls", dangerouslyDisableSandbox: true }],
      ["model-supplied timeout", { command: "ls", timeout: 5000 }],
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
    assert.equal((await bashTrust({ command: "ls", run_in_background: true }, places)).trusted, false);
    assert.equal(
      (await bashTrust({ command: "ls", dangerouslyDisableSandbox: true }, places)).trusted,
      false,
    );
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
        scratchDir: scratch,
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
