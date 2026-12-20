// A repo's clean commands (owner decision 2026-12-20, "own build/test output stays clean"; coding walkthrough
// §2.12, safeguards §4): repos.yaml `cleanCommands`. A coding session's Bash call that is exactly one of them,
// run at its own worktree's root, doesn't mark the session; anything else marks as before. Each case fails
// with its mechanism reverted:
//   - the match (`bashTrust`'s clean branch): a declared command, and `go test *` with further plain words, stay
//     clean, where the same call marks with no clean commands;
//   - the rules: shell syntax, a leading `NAME=value`, a line break, an argument naming a place outside the
//     tree (in any part of the word, through a link too), a fetch, an `@file`, a variable, another program or
//     inline code, an extra Bash field or a background run, a working folder other than the tree's root, each
//     mark (the independent review's exploits, 2026-12-20, among them);
//   - the load-time refusals: a shell, a network tool, an interpreter with no script or test mode, a
//     subcommand that fetches or runs anything or one left to `*`, a variable that changes what runs, in any
//     case or version suffix, fail repos.yaml's load with the reason;
//   - the wiring: a coding session's guard reads its repo's list (a call through the hooks stays clean), but
//     not a `readsHome` repo's, nor while repos.yaml doesn't parse; its prompt lists them; other tools mark;
//   - the config card says it plainly.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type ConfigRequestInput, ConfigRequests } from "../src/core/config/requests.ts";
import { RepoRegistry } from "../src/core/config/schema.ts";
import { getSession } from "../src/core/registry/index.ts";
import { cleanCommandMatch, cleanCommandProblem } from "../src/core/risk/clean-commands.ts";
import { outsideSource } from "../src/core/risk/outside.ts";
import { bashTrust, knownLocal, type TrustedPlaces } from "../src/core/risk/trust.ts";
import { cleanCommandsBlock, systemPrompt } from "../src/core/sessions/prompt.ts";
import { toolSourceOf } from "../src/core/sessions/taint.ts";
import { approve, git, session, world } from "./support/coding-world.ts";
import { init } from "./support/fake-sdk.ts";

const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));

/** A tree with one tracked file, an ignored `node_modules` folder holding a file, and a link out of it. */
async function tree(): Promise<string> {
  const t = tmp("fushi-clean-tree-");
  const out = tmp("fushi-clean-out-");
  process.on("exit", () => {
    rmSync(t, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });
  await git(["init", "-q", "-b", "main", t]);
  mkdirSync(join(t, "pay"));
  mkdirSync(join(t, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(t, "pay", "retry.go"), "package pay\n");
  writeFileSync(join(t, ".gitignore"), "node_modules/\nout\n");
  writeFileSync(join(t, "node_modules", "dep", "index.js"), "// a dependency\n");
  writeFileSync(join(out, "planted.test.js"), "// outside the tree\n");
  symlinkSync(out, join(t, "out"));
  await git(["-C", t, "add", "."]);
  await git(["-C", t, "-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-qm", "init"]);
  return t;
}

const COMMANDS = [
  "go test *",
  "pnpm typecheck",
  "make lint",
  "make test *",
  "pnpm --filter=app test *",
  "node --test *",
  "python3 -m pytest *",
  "git commit *",
];

const places = (t: string, o: Partial<TrustedPlaces> = {}): TrustedPlaces => ({
  home: "/nonexistent-home",
  cwd: t,
  folders: [],
  repos: [t],
  gitDirs: [t],
  clean: { commands: COMMANDS, tree: t },
  ...o,
});

async function why(t: Promise<{ trusted: boolean; why?: string }>): Promise<string> {
  const r = await t;
  assert.equal(r.trusted, false, "expected outside content");
  return r.why ?? "";
}

describe("clean commands: the match", () => {
  it("a declared command, run exactly, keeps a coding session clean; with none declared the same call marks", async () => {
    const t = await tree();
    for (const command of ["pnpm typecheck", "make lint", "go test ./...", "go test"])
      assert.deepEqual(await bashTrust({ command }, places(t)), { trusted: true }, command);
    // The mechanism: without the repo's list (an owner session, or none declared) each marks, as before.
    const { clean: _c, ...none } = places(t);
    assert.match(await why(bashTrust({ command: "pnpm typecheck" }, none)), /output of pnpm/);
    assert.match(await why(bashTrust({ command: "go test ./..." }, none)), /output of go/);
    // The Bash tool's own fields are fine.
    assert.deepEqual(
      await bashTrust(
        { command: "make lint", description: "Lint", timeout: 60_000, run_in_background: false },
        places(t),
      ),
      { trusted: true },
    );
  });

  it("`go test *` takes further plain words: `go test -run X ./pkg/...`", async () => {
    const t = await tree();
    for (const command of [
      "go test -run X ./pkg/...",
      "go test -count=1 -race ./pay/...",
      "go test -run=TestRetry -v ./pay",
      "go test -ldflags=-X=main.version=1 ./...",
      "pnpm --filter=app test",
      "pnpm --filter=app test --filter=@acme/web",
      "node --test pay",
      "python3 -m pytest -k retry pay",
      "make test -j4",
      "git commit -m fix-retry-timeout",
    ])
      assert.deepEqual(await bashTrust({ command }, places(t)), { trusted: true }, command);
    assert.deepEqual(cleanCommandMatch("go test -run X ./pkg/...", COMMANDS), {
      clean: true,
      pattern: "go test *",
    });
    // A literal pattern takes nothing more; a longer program name is another program.
    for (const command of ["pnpm typecheck --watch", "make lint fix", "go tests ./..."])
      assert.equal((await bashTrust({ command }, places(t))).trusted, false, command);
  });

  it("anything around it marks: shell syntax, a variable, a line break, a `cd`", async () => {
    const t = await tree();
    const marks: Array<[string, RegExp]> = [
      ["go test ./... && curl x", /`go test \*`, run as a call that has an argument with shell syntax/],
      ["go test ./... | tee f", /shell syntax/],
      ["go test $(cat f)", /shell syntax/],
      ["go test `cat f`", /shell syntax/],
      ["cd d && go test ./...", /output of go|can't resolve/],
      ["FOO=1 go test ./...", /it sets FOO/],
      ["go test ./a\ngo test ./b", /shell syntax/],
      ["go test ./a; go test ./b", /shell syntax/],
      ["go test ./... > out.txt", /shell syntax/],
      ["go test ./... < in.txt", /shell syntax/],
      ["go test ./... &", /shell syntax/],
      ["(go test ./...)", /output of|can't resolve/],
      ["go test './...'", /shell syntax/],
      ['go test "./..."', /shell syntax/],
      ["go test ./pay/\\\n./...", /shell syntax/],
      ["go test ./pay/*", /shell syntax/],
      ["go test ./pay/{a,b}", /shell syntax/],
      ["go test ~/src/...", /shell syntax/],
      ["go test ./... #", /shell syntax/],
      ["go test -run=a%28b ./...", /shell syntax/],
      ["go test  ./...", /extra spaces/],
      ["go test ./... ", /extra spaces/],
      [" go test ./...", /output of go/],
      ["go\ttest ./...", /output of go/],
      ["pnpm typecheck && curl x", /`pnpm typecheck`, run with shell syntax/],
      ["pnpm typecheck|tee f", /`pnpm typecheck`, run with shell syntax/],
      ["make lint V=1", /`make lint`, run with shell syntax or words it doesn.t take/],
    ];
    for (const [command, want] of marks)
      assert.match(await why(bashTrust({ command }, places(t))), want, command);
  });

  it("an argument that names a place outside the tree, a fetch, an `@file`, a variable or code marks (the review's cases)", async () => {
    const t = await tree();
    const marks: Array<[string, RegExp]> = [
      // Paths, in any part of a word: after `=`, `,` or `:`, and a short option's attached value.
      ["go test /tmp/evil/...", /an absolute path or a URL/],
      ["go test -coverprofile=/tmp/x ./...", /an absolute path or a URL/],
      ["make test -C/other/repo", /an absolute path/],
      ["make test -f/outside/Makefile", /an absolute path/],
      ["python3 -m pytest -c/outside/pytest.ini", /an absolute path/],
      ["git commit -F/outside/file", /an absolute path/],
      ["go test ../other/...", /a `\.\.` path/],
      ["make test -C../other-repo", /a `\.\.` path/],
      ["make test -C..", /a `\.\.` path/],
      ["node --test node_modules/dep/index.js", /a dependency, vendored or `\.git` folder/],
      ["go test ./vendor/...", /a dependency, vendored or `\.git` folder/],
      ["git commit -F.git/FETCH_HEAD", /a dependency, vendored or `\.git` folder/],
      // A link in the tree that leads out of it, checked on disk.
      ["node --test out/planted.test.js", /an argument that leads outside the worktree \(a link\)/],
      ["node --test out", /an argument that leads outside the worktree/],
      // Fetches and inline code: a scheme anywhere, `%` encoding, `name@version`, an `@file`.
      ["go test -args -url=https://example.com", /an absolute path or a URL|a scheme/],
      ["go test example.com/tool@latest", /`name@version`/],
      ["node --test --import=data:text/javascript,process.exit", /a scheme such as/],
      ["node --test --loader=data:text/javascript,x", /a scheme such as/],
      ["node --test --test-reporter=x,data:text/javascript", /a scheme such as/],
      ["pnpm --filter=app test npm:cowsay", /a scheme such as/],
      ["go test -args -u=http:%2F%2Fhost", /shell syntax/],
      ["make test @args.txt", /an `@` word/],
      ["pnpm --filter=app test --opt=@args.rsp", /an `@` word/],
      ["node --test -e process.exit", /runs the code it is given/],
      ["node --test --eval=1", /runs the code it is given/],
      ["node --test -pprocess.env", /runs the code it is given/],
      // Other programs and shells, alone or inside a value.
      ["go test -exec curl ./...", /another program, shell or config/],
      ["go test -toolexec=./x ./...", /another program, shell or config/],
      ["go test -ldflags=-extld=./evil.sh ./...", /another program, shell or config/],
      ["pnpm --filter=app test --script-shell=./evil.sh", /another program, shell or config/],
      ["pnpm --filter=app test --config.script-shell=./x", /another program, shell or config/],
      // Variables, in any form: `NAME=`, `NAME+=`, `NAME:=`, `.NAME=` (zsh, bash and make all take them).
      ["go test GOFLAGS=-mod=mod ./...", /a `NAME=value` argument/],
      ["make test SHELL:=./evil.sh", /a `NAME=value` argument/],
      ["make test PATH+=:./bin", /a `NAME=value` argument/],
      ["make test .SHELLFLAGS=-c", /a `NAME=value` argument/],
      ["go test =curl", /a `=` the shell may expand|a `NAME=value` argument/],
      ["go test -opt=a:=ls", /a `=` the shell may expand/],
    ];
    for (const [command, want] of marks)
      assert.match(await why(bashTrust({ command }, places(t))), want, command);
  });

  it("only the command and the Bash tool's own fields, in the foreground, never outside the sandbox, at the tree's root", async () => {
    const t = await tree();
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ command: "make lint", cwd: "/tmp" }, /a Bash field other than its command/],
      [{ command: "make lint", dangerouslyDisableSandbox: true }, /outside the sandbox/],
      [{ command: "make lint", dangerouslyDisableSandbox: "true" }, /outside the sandbox/],
      [{ command: "make lint", run_in_background: true }, /in the background/],
      [{ command: "make lint", timeout: "60000" }, /a Bash field other than its command/],
    ];
    for (const [input, want] of bad)
      assert.match(await why(bashTrust(input, places(t))), want, JSON.stringify(input));
    // The working folder: the tree's root only (a subfolder could hold its own Makefile), never outside it.
    assert.match(
      await why(bashTrust({ command: "make lint" }, places(t, { cwd: join(t, "pay") }))),
      /in a subfolder of the worktree, not its root/,
    );
    assert.match(
      await why(bashTrust({ command: "make lint" }, places(t, { cwd: join(t, "node_modules", "dep") }))),
      /in a subfolder of the worktree/,
    );
    const other = tmp("fushi-clean-other-");
    assert.match(
      await why(bashTrust({ command: "make lint" }, places(t, { cwd: other }))),
      /outside the session's worktree/,
    );
    assert.match(
      await why(bashTrust({ command: "make lint" }, places(t, { cwd: join(t, "gone") }))),
      /where FUSHI can't place it/,
    );
  });

  it("other tools still mark, with clean commands declared", async () => {
    const t = await tree();
    writeFileSync(join(t, "pay", "notes.txt"), "untracked\n");
    const p = () => places(t);
    const marked = async (tool: string, input: unknown) =>
      outsideSource(await toolSourceOf(tool, input, p), {
        manifestTools: new Map([["mcp__acme__logs", { dataClass: "user-level" as const }]]),
      }).outside;
    assert.equal(await marked("WebFetch", { url: "https://example.com" }), true);
    assert.equal(await marked("WebSearch", { query: "x" }), true);
    assert.equal(await marked("mcp__acme__logs", { q: "x" }), true, "a pack tool's user-level data");
    assert.equal(await marked("Read", { file_path: join(t, "pay", "notes.txt") }), true, "an untracked file");
    assert.equal(await marked("BashOutput", { bash_id: "b1" }), true, "a background run's output");
    assert.equal(await marked("mcp__other__thing", {}), true, "an unknown tool");
    assert.equal(await marked("Bash", { command: "go test ./... | tee f" }), true);
    assert.equal(await marked("Bash", { command: "go test ./..." }), false);
  });
});

describe("clean commands: what repos.yaml may declare", () => {
  const load = (cleanCommands: unknown) =>
    RepoRegistry.safeParse({
      repos: [
        {
          id: "app",
          remote: "git@code.example.com:team/app.git",
          defaultBranch: "main",
          allow: "code",
          cleanCommands,
        },
      ],
    });
  const refusedWith = (pattern: string, want: RegExp) => {
    const r = load([pattern]);
    assert.equal(r.success, false, pattern);
    if (!r.success) {
      const issue = r.error.issues[0];
      assert.deepEqual(issue?.path, ["repos", 0, "cleanCommands", 0], pattern);
      assert.match(issue?.message ?? "", want, pattern);
    }
  };

  it("a shell, a network tool or an interpreter with no script fails the load, saying why", () => {
    refusedWith(
      "bash *",
      /clean command `bash \*`: `bash`: a shell or a command runner runs whatever it is given/,
    );
    refusedWith("curl *", /`curl`: it reaches the network/);
    refusedWith("python -c *", /`python`: `-c`: name the script, or `-m` and a test runner, first/);
    refusedWith("node -e *", /`-e` runs the code it is given/);
    refusedWith("node *", /an interpreter with no script/);
    refusedWith("python3 -m *", /`-m` with no module/);
    refusedWith("python3 -m pip install *", /`-m pip`: only a test or lint runner/);
    for (const p of ["sh -c *", "zsh *", "eval *", "env *", "xargs *", "ssh *", "wget *", "nc *", "npx *"])
      assert.equal(load([p]).success, false, p);
  });

  it("any case, a version suffix, a path or a zsh modifier doesn't hide a refused program (the review's cases)", () => {
    for (const p of [
      "BASH *",
      "SH *",
      "Curl *",
      "ENV *",
      "NPX *",
      "NODE *",
      "Python3 -c *",
      "Git fetch *",
      "bash5 *",
      "node20 -e *",
      "python3.12 -c *",
      "/bin/sh *",
      "./curl *",
      "- bash *",
      "noglob sh *",
      "nocorrect curl *",
      "coproc curl *",
      "repeat 1 curl *",
      "setsid curl *",
      "cross-env npm test *",
    ])
      assert.equal(load([p]).success, false, p);
    refusedWith("- bash *", /a command, not an option/);
    refusedWith("Git fetch *", /`fetch` fetches, installs, publishes, opens or runs/);
  });

  it("a leading variable is only one that changes how output looks or what it builds for (the review's cases)", () => {
    for (const p of [
      "A+=1 bash *",
      "A+=1 curl *",
      "PATH+=:./bin go test *",
      "LD_PRELOAD+=./x.so make test",
      "BASH_ENV+=./x.sh make lint",
      "PATH=bin go test *",
      "GOFLAGS=-toolexec=./evil go test *",
      "NODE_OPTIONS=--require=./x node --test *",
      "npm_config_script_shell=./evil.sh npm test",
      "PYTHONPATH=./evil python3 -m pytest *",
      "RUSTC_WRAPPER=./evil.sh cargo test *",
      "MAKEFLAGS=-fx make test",
      "HTTP_PROXY=proxy.example.com:8080 go test *",
      ".SHELLFLAGS=-c make test",
    ])
      assert.equal(load([p]).success, false, p);
    refusedWith("GOFLAGS=-mod=mod go test *", /a leading `NAME=value` sets only CI, NODE_ENV/);
    for (const p of ["CI=1 pnpm test *", "GOOS=linux GOARCH=arm64 go build ./...", "NO_COLOR=1 make lint"])
      assert.equal(load([p]).success, true, p);
  });

  it("a subcommand that fetches or runs anything, or one left to `*` or behind an option, fails too (the review's cases)", () => {
    refusedWith("git fetch", /`fetch` fetches, installs, publishes, opens or runs/);
    refusedWith("git pull *", /`pull`/);
    refusedWith("git clone *", /`clone`/);
    refusedWith("git -c core.pager=x commit *", /git's options before its subcommand/);
    refusedWith("go *", /name its subcommand in the pattern/);
    refusedWith("go get *", /`get`/);
    refusedWith("go mod *", /`mod`/);
    refusedWith("pnpm install", /`install`/);
    refusedWith("npm exec *", /`exec`/);
    refusedWith("npm view *", /`view`/);
    refusedWith("pnpm audit *", /`audit`/);
    refusedWith("yarn node *", /`node`/);
    refusedWith("pnpm --filter app *", /`--filter` before the subcommand: write it as `--option=value`/);
    refusedWith("npm --prefix sub *", /`--prefix` before the subcommand/);
    refusedWith("pnpm --filter=app *", /name its subcommand in the pattern/);
    refusedWith("uv run *", /`run` runs any program: name it/);
    refusedWith("uv run --frozen *", /`--frozen` before the program `run` runs/);
    refusedWith("uv run curl *", /the program it runs, `curl`: it reaches the network/);
    refusedWith("bundle exec sh *", /the program it runs, `sh`/);
    refusedWith("mvn test *", /maven runs every goal its arguments name/);
    refusedWith("python3 -u *", /`-u`: name the script, or `-m` and a test runner, first/);
    refusedWith("node --no-warnings *", /`--no-warnings`: name the script or --test or --run first/);
    refusedWith("python3 -mhttp.server *", /name the script, or `-m` and a test runner/);
    refusedWith("python3 -m timeit *", /`-m timeit`: only a test or lint runner/);
    refusedWith("python3 -m json.tool *", /`-m json.tool`/);
    refusedWith("go test ./... | tee f", /`\|`: shell syntax.*a word holds only letters/);
    refusedWith("go test * ./...", /`\*` only as the last word/);
    refusedWith("go  test", /single spaces/);
    refusedWith("cd sub", /FUSHI already judges it/);
    refusedWith("git log *", /FUSHI already judges it/);
    refusedWith("cat *", /FUSHI already judges it/);
    refusedWith("sed -n p *", /it prints files' contents/);
    // And what a repo's own build and test commands look like loads.
    for (const p of [
      "go test *",
      "go vet ./...",
      "pnpm typecheck",
      "pnpm test *",
      "pnpm --filter=app test *",
      "node --test *",
      "python3 -m pytest *",
      "python3 scripts/check.py *",
      "uv run pytest *",
      "cargo test *",
      "make test V=1",
      "mvn test",
      "./scripts/check.sh *",
      "git add *",
      "git commit *",
      "deno test *",
      "bun test *",
    ])
      assert.equal(load([p]).success, true, p);
    assert.equal(load(["make lint", "make lint"]).success, false, "unique");
    assert.equal(load(Array.from({ length: 21 }, (_, i) => `make t${i}`)).success, false, "at most 20");
  });

  it("every known-local command and git read is refused: FUSHI already judges them by where they read", () => {
    const k = knownLocal();
    for (const p of k.programs) assert.match(cleanCommandProblem(`${p} *`) ?? "", /already judges/, p);
    for (const s of k.gitReads) assert.match(cleanCommandProblem(`git ${s} *`) ?? "", /already judges/, s);
  });
});

describe("clean commands: a coding session", () => {
  const CLEAN = "    cleanCommands:\n      - go test *\n      - make lint\n";

  it("its guard reads the repo's list: a declared call through the hooks stays clean; run from elsewhere it marks", async () => {
    const w = await world({ monoExtra: CLEAN, codehost: false });
    await approve(w);
    const { q, sid, row } = await session(w);
    q.emit(init("sdk-clean1"));
    const call = async (id: string, command: string, extra: Record<string, unknown> = {}) => {
      const pre = await q.pre("Bash", { command }, id, { cwd: row.path, ...extra });
      assert.equal(pre.permissionDecision, "allow", `${command}: ${pre.permissionDecisionReason ?? ""}`);
      await q.hook(
        "PostToolUse",
        {
          tool_name: "Bash",
          tool_input: { command },
          tool_use_id: id,
          tool_response: "ok",
          cwd: row.path,
          ...extra,
        },
        id,
      );
    };
    await call("b1", "go test -run TestRetry ./pay/...");
    await call("b2", "make lint");
    assert.equal(getSession(w.db, sid)?.outsideContent, false, "clean commands keep it clean");
    // Run from outside its tree, it marks.
    await call("b3", "make lint", { cwd: w.root });
    assert.equal(getSession(w.db, sid)?.outsideContent, true);
    assert.deepEqual(getSession(w.db, sid)?.outsideSources, [
      "output of `make lint`, run outside the session's worktree",
    ]);
  });

  it("a call with shell syntax marks; and a repo with none declared marks at its first test, as before", async () => {
    const w = await world({ monoExtra: CLEAN, codehost: false });
    await approve(w);
    const s = await session(w);
    s.q.emit(init("sdk-clean2"));
    const pre = await s.q.pre("Bash", { command: "cd pay && go test ./..." }, "c1", { cwd: s.row.path });
    assert.equal(pre.permissionDecision, "allow");
    assert.equal(getSession(w.db, s.sid)?.outsideContent, true);
    const bare = await world({ codehost: false });
    await approve(bare);
    const b = await session(bare);
    b.q.emit(init("sdk-clean3"));
    await b.q.pre("Bash", { command: "go test ./..." }, "c2", { cwd: b.row.path });
    assert.equal(getSession(bare.db, b.sid)?.outsideContent, true);
    assert.deepEqual(getSession(bare.db, b.sid)?.outsideSources, ["output of go"]);
  });

  it("none for a repo whose sessions read the owner's home, and none while repos.yaml doesn't parse (the review's cases)", async () => {
    // readsHome: what a build reads there is the owner's, not the repo's.
    const home = await world({ monoExtra: `${CLEAN}    readsHome: true\n`, codehost: false });
    await approve(home);
    const h = await session(home);
    h.q.emit(init("sdk-clean4"));
    assert.doesNotMatch((h.q.options.systemPrompt as { append: string }).append, /clean commands/);
    await h.q.pre("Bash", { command: "make lint" }, "h1", { cwd: h.row.path });
    assert.equal(getSession(home.db, h.sid)?.outsideContent, true);
    // A repos.yaml that doesn't parse (the owner may have been taking one away): fail closed.
    const w = await world({ monoExtra: CLEAN, codehost: false });
    await approve(w);
    const s = await session(w);
    s.q.emit(init("sdk-clean5"));
    await s.q.pre("Bash", { command: "make lint" }, "r1", { cwd: s.row.path });
    assert.equal(getSession(w.db, s.sid)?.outsideContent, false);
    writeFileSync(w.paths.reposFile, "repos: [\n");
    await s.q.pre("Bash", { command: "make lint" }, "r2", { cwd: s.row.path });
    assert.equal(getSession(w.db, s.sid)?.outsideContent, true);
  });

  it("its prompt lists the repo's clean commands and how to run them; a repo with none, nothing", async () => {
    const w = await world({ monoExtra: CLEAN, codehost: false });
    await approve(w);
    const { q } = await session(w);
    const append = (q.options.systemPrompt as { append: string }).append;
    assert.ok(append.includes(cleanCommandsBlock(["go test *", "make lint"])), append.slice(-1500));
    assert.match(append, /^- `go test \*`$/m);
    assert.match(append, /^- `make lint`$/m);
    assert.match(append, /from your worktree's root/);
    const bare = await world({ codehost: false });
    await approve(bare);
    const b = await session(bare);
    assert.doesNotMatch((b.q.options.systemPrompt as { append: string }).append, /clean commands/);
    // Only the coding rules take it.
    const owner = systemPrompt("owner", { voiceSeed: "", styleEntries: [], cleanCommands: ["make lint"] });
    assert.doesNotMatch(JSON.stringify(owner), /clean commands/);
  });
});

const APP =
  "repos:\n  - id: app\n    remote: git@code.example.com:team/app.git\n    defaultBranch: main\n    allow: code\n";

describe("clean commands: the config card", () => {
  const requestsFor = (repos: string) => {
    const home = tmp("fushi-clean-cr-");
    const personaDir = join(home, "personas", "fushi");
    mkdirSync(personaDir, { recursive: true });
    const reposFile = join(home, "repos.yaml");
    writeFileSync(reposFile, repos, { mode: 0o600 });
    return new ConfigRequests({
      files: { config: join(personaDir, "config.yaml"), repos: reposFile },
      paths: {
        persona: "fushi",
        personaDir,
        home,
        reposDir: join(home, "repos"),
        worktreesDir: join(home, "worktrees"),
      },
      restart: () => {},
    });
  };
  const change = (ops: ConfigRequestInput["ops"]): ConfigRequestInput => ({
    action: "change",
    file: "repos",
    ...(ops ? { ops } : {}),
  });

  it("adding them says plainly that their output won't mark coding sessions", () => {
    const requests = requestsFor(APP);
    const r = requests.plan(
      change([{ op: "add", path: ["repos", "app", "cleanCommands"], value: "go test *" }]),
    );
    assert.ok(r.ok, !r.ok ? r.reason : "");
    assert.match(r.plan.shown.title, /It widens what FUSHI can do/);
    assert.match(
      r.plan.shown.detail,
      /⚠ The output of these commands won't mark `app`'s coding sessions: `go test \*`\./,
    );
    // A refused pattern is refused before any card, with the schema's reason.
    const bad = requests.plan(
      change([{ op: "add", path: ["repos", "app", "cleanCommands"], value: "bash *" }]),
    );
    assert.equal(bad.ok, false);
    assert.match(!bad.ok ? bad.reason : "", /a shell or a command runner/);
    // Dropping one widens nothing.
    const listed = requestsFor(`${APP}    cleanCommands: [make lint]\n`);
    const drop = listed.plan(
      change([{ op: "drop", path: ["repos", "app", "cleanCommands"], value: "make lint" }]),
    );
    assert.ok(drop.ok, !drop.ok ? drop.reason : "");
    assert.doesNotMatch(drop.plan.shown.detail, /won't mark/);
  });

  it("a repo turning to coding with a list it had shows the whole list (the review's case)", () => {
    const requests = requestsFor(
      `${APP.replace("allow: code", "allow: read")}    cleanCommands: [make lint]\n`,
    );
    const r = requests.plan(change([{ op: "set", path: ["repos", "app", "allow"], value: "code" }]));
    assert.ok(r.ok, !r.ok ? r.reason : "");
    assert.match(
      r.plan.shown.detail,
      /⚠ The output of these commands won't mark `app`'s coding sessions: `make lint`\./,
    );
  });
});
