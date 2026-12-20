// A repo's clean commands (owner decision 2026-12-20, "own build/test output stays clean"; coding walkthrough
// §2.12, safeguards §4): repos.yaml `cleanCommands`. A coding session's Bash call that is exactly one of them,
// run in its own worktree, doesn't mark the session; anything else marks as before. Each case fails with its
// mechanism reverted:
//   - the match (`bashTrust`'s clean branch): a declared command, and `go test *` with further plain words, stay
//     clean, where the same call marks with no clean commands;
//   - the rules: shell syntax, a leading `NAME=value`, a line break, a path out of the tree, an option that runs
//     another program, a refused subcommand in the arguments, an extra Bash field, a working folder outside the
//     tree each mark;
//   - the load-time refusals: a shell, a network tool, an interpreter with no script fail repos.yaml's load,
//     with the reason; known-local commands are refused too (FUSHI judges them by where they read);
//   - the wiring: a coding session's guard reads its repo's list (a call through the hooks stays clean), its
//     prompt lists them, and other tools still mark;
//   - the config card says it plainly.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

/** A tree with one tracked file and an ignored `node_modules` folder holding a file. */
async function tree(): Promise<string> {
  const t = tmp("fushi-clean-tree-");
  process.on("exit", () => rmSync(t, { recursive: true, force: true }));
  await git(["init", "-q", "-b", "main", t]);
  mkdirSync(join(t, "pay"));
  mkdirSync(join(t, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(t, "pay", "retry.go"), "package pay\n");
  writeFileSync(join(t, ".gitignore"), "node_modules/\n");
  writeFileSync(join(t, "node_modules", "dep", "index.js"), "// a dependency\n");
  await git(["-C", t, "add", "."]);
  await git(["-C", t, "-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-qm", "init"]);
  return t;
}

const COMMANDS = ["go test *", "pnpm typecheck", "make lint", "pnpm --filter app *"];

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
      "pnpm --filter app test",
      "pnpm --filter app test --filter=@acme/web",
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

  it("an argument that names something outside the tree, a variable, a fetch or another program marks", async () => {
    const t = await tree();
    const marks: Array<[string, RegExp]> = [
      ["go test /tmp/evil/...", /an absolute path or a URL/],
      ["go test -coverprofile=/tmp/x ./...", /an absolute path or a URL/],
      ["go test ../other/...", /a `\.\.` path/],
      ["go test -args -url=https://example.com", /an absolute path or a URL/],
      ["go test example.com/tool@latest", /`name@version`/],
      ["go test -exec curl ./...", /names another program to run/],
      ["go test -toolexec=./x ./...", /names another program to run/],
      ["go test -vettool ./x ./...", /names another program to run/],
      ["go test GOFLAGS=-mod=mod ./...", /a `NAME=value` argument/],
      ["go test =curl", /starting with `=`/],
      ["pnpm --filter app dlx cowsay", /has `dlx`/],
      ["pnpm --filter app exec curl", /has `exec`/],
      ["pnpm --filter app test npm:cowsay", /fetch scheme/],
    ];
    for (const [command, want] of marks)
      assert.match(await why(bashTrust({ command }, places(t))), want, command);
  });

  it("only the command and the Bash tool's own fields, never outside the sandbox, only in the session's own tree", async () => {
    const t = await tree();
    assert.match(
      await why(bashTrust({ command: "make lint", cwd: "/tmp" }, places(t))),
      /a Bash field other than its command/,
    );
    assert.match(
      await why(bashTrust({ command: "make lint", dangerouslyDisableSandbox: true }, places(t))),
      /outside the sandbox/,
    );
    // The working folder: in the tree (a subfolder too), never outside it or in a dependency's folder.
    assert.deepEqual(await bashTrust({ command: "make lint" }, places(t, { cwd: join(t, "pay") })), {
      trusted: true,
    });
    const other = tmp("fushi-clean-other-");
    assert.match(
      await why(bashTrust({ command: "make lint" }, places(t, { cwd: other }))),
      /outside the session's worktree/,
    );
    assert.match(
      await why(bashTrust({ command: "make lint" }, places(t, { cwd: join(t, "node_modules", "dep") }))),
      /vendored or dependency folder/,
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
    refusedWith("python -c *", /`python`: `-c` runs the code it is given/);
    refusedWith("node -e *", /`-e` runs the code it is given/);
    refusedWith("node *", /an interpreter with no script/);
    refusedWith("python3 -m *", /`-m` with no module/);
    refusedWith("python3 -m pip install *", /`-m pip` fetches/);
    for (const p of ["sh -c *", "zsh *", "eval *", "env *", "xargs *", "ssh *", "wget *", "nc *", "npx *"])
      assert.equal(load([p]).success, false, p);
  });

  it("fetching, installing and run-anything subcommands, a subcommand left to `*`, and shell syntax fail too", () => {
    refusedWith("git fetch", /`fetch` fetches, installs, publishes or runs/);
    refusedWith("git pull *", /`pull`/);
    refusedWith("git clone *", /`clone`/);
    refusedWith("git -c core.pager=x commit *", /git's options before its subcommand/);
    refusedWith("go *", /name its subcommand in the pattern/);
    refusedWith("go get *", /`get`/);
    refusedWith("pnpm install", /`install`/);
    refusedWith("npm exec *", /`exec`/);
    refusedWith("uv run *", /`run` followed by `\*` runs any program/);
    refusedWith("go test ./... | tee f", /`\|`: shell syntax.*a word holds only letters/);
    refusedWith("go test * ./...", /`\*` only as the last word/);
    refusedWith("PATH=bin go test *", /it sets PATH/);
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
      "node --test *",
      "python3 -m pytest *",
      "uv run pytest *",
      "cargo test *",
      "make test V=1",
      "CI=1 pnpm test *",
      "./scripts/check.sh *",
      "git commit *",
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

  it("its guard reads the repo's list: a declared call through the hooks stays clean; the same in a `cd` marks", async () => {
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

  it("its prompt lists the repo's clean commands and how to run them; a repo with none, nothing", async () => {
    const w = await world({ monoExtra: CLEAN, codehost: false });
    await approve(w);
    const { q } = await session(w);
    const append = (q.options.systemPrompt as { append: string }).append;
    assert.ok(append.includes(cleanCommandsBlock(["go test *", "make lint"])), append.slice(-1500));
    assert.match(append, /^- `go test \*`$/m);
    assert.match(append, /^- `make lint`$/m);
    assert.match(append, /no `cd … &&`, `;`, `&&`, pipe, redirect, quote, `\$` or `NAME=value` prefix/);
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
  it("adding them says plainly that their output won't mark coding sessions", () => {
    const home = tmp("fushi-clean-cr-");
    const personaDir = join(home, "personas", "fushi");
    mkdirSync(personaDir, { recursive: true });
    const reposFile = join(home, "repos.yaml");
    writeFileSync(reposFile, APP, { mode: 0o600 });
    const requests = new ConfigRequests({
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
    const change = (ops: ConfigRequestInput["ops"]): ConfigRequestInput => ({
      action: "change",
      file: "repos",
      ...(ops ? { ops } : {}),
    });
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
    writeFileSync(reposFile, `${APP}    cleanCommands: [make lint]\n`, { mode: 0o600 });
    const drop = requests.plan(
      change([{ op: "drop", path: ["repos", "app", "cleanCommands"], value: "make lint" }]),
    );
    assert.ok(drop.ok, !drop.ok ? drop.reason : "");
    assert.doesNotMatch(drop.plan.shown.detail, /won't mark/);
  });
});
